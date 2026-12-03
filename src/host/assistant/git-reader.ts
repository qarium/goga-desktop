import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import { t } from "../../shared/i18n";
import type { AssistantWorkingDirectory } from "./domain";
import type { PrivateGitRead } from "../git-private-read";
import type { GitWorkspaceReader } from "../git-workspace-reader";
import { readOptionalSourceFile, sourceDirectories, verifySourceDirectories } from "../project-documents";
import { CommandExitError, CommandOutputLimitError } from "../process";
import {
  isAssistantWorkspacePath,
  maskAssistantWorkspaceText,
} from "./workspace-reader";

const deny = () => Error(t("assistantHost.changed"));
const statusBytes = 16_000;
const maxFiles = 80;
const maxBlobBytes = 1024 * 1024;
const maxPatchBytes = 8000;
const oid = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/;
const exclusions = ["-c", "core.excludesFile=/dev/null"];
const restricted = { restrictConfig: true } as const;

export interface AssistantGitStatus {
  repository: "ready" | "missing";
  branch: string | null;
  files: { path: string; indexStatus: string; worktreeStatus: string }[];
  truncated: boolean;
}
export interface AssistantGitDiff {
  path: string;
  staged: string;
  unstaged: string;
  truncated: boolean;
}

function records(value: string) {
  if (value && !value.endsWith("\0")) throw deny();
  return value.split("\0").slice(0, -1);
}

export function readAssistantGitStatus(reader: GitWorkspaceReader): Promise<AssistantGitStatus> {
  return reader.readObjects(async ({ git }) => {
    const status: AssistantGitStatus = {
      repository: "ready", branch: null, files: [], truncated: false,
    };
    let raw: string;
    try {
      raw = await git([
        ...exclusions, "status", "--porcelain=v2", "-z", "--branch",
        "--no-ahead-behind", "--untracked-files=all", "--ignore-submodules=all",
        "--no-renames",
      ]);
    } catch (error) {
      if (error instanceof CommandOutputLimitError)
        return { ...status, truncated: true };
      throw error;
    }
    let bytes = 0;
    for (const record of records(raw)) {
      if (record.startsWith("# branch.head ")) {
        const name = record.slice(14);
        if (name !== "(detached)" && isAssistantWorkspacePath(name))
          status.branch = name;
        continue;
      }
      if (record.startsWith("# ")) continue;
      let file: string, xy: string;
      if (record.startsWith("? ")) {
        file = record.slice(2);
        xy = "??";
      } else {
        // Without renames, only the ordinary and unmerged v2 records occur.
        const fields = record[0] === "1" ? 8 : record[0] === "u" ? 10 : 0;
        if (!fields) throw deny();
        const parts = record.split(" ", fields);
        const nameOffset = parts.join(" ").length + 1;
        if (parts.length !== fields || nameOffset >= record.length ||
            !/^[.MADRCUT?!]{2}$/.test(parts[1]))
          throw deny();
        // Never publish symlink/submodule entries or nonsensical path types.
        if (parts[2] !== "N..." ||
            parts.slice(3, fields === 8 ? 6 : 7).some((m) =>
              !/^(?:000000|100644|100755)$/.test(m))) continue;
        file = record.slice(nameOffset);
        xy = parts[1];
      }
      if (!isAssistantWorkspacePath(file)) continue;
      const entry = { path: file, indexStatus: xy[0], worktreeStatus: xy[1] };
      bytes += Buffer.byteLength(JSON.stringify(entry)) + 1;
      if (status.files.length === maxFiles || bytes > statusBytes) {
        status.truncated = true;
        break;
      }
      status.files.push(entry);
    }
    return status;
  }, restricted);
}

// The user path never becomes a revision, option, or pathspec expression.
// Git may still interpret a literal directory as a prefix; compare the
// returned name exactly, and accept only one ordinary stage-0 blob.
function objectAt(value: string, file: string, format: "index" | "head") {
  const rows = records(value);
  if (!rows.length) return null;
  if (rows.length !== 1) throw deny();
  const end = rows[0].indexOf("\t");
  if (end < 0 || rows[0].slice(end + 1) !== file) throw deny();
  const header = rows[0].slice(0, end);
  const match = (
    format === "index" ? /^(100644|100755) ([a-f0-9]+) 0$/ :
      /^(100644|100755) blob ([a-f0-9]+)$/
  ).exec(header);
  if (!match || !oid.test(match[2])) throw deny();
  return { mode: match[1], id: match[2] };
}
async function currentHead(git: PrivateGitRead["git"]) {
  let head: string;
  try {
    head = (await git(["rev-parse", "--verify", "--quiet", "HEAD"])).trim();
  } catch (error) {
    if (error instanceof CommandExitError && error.exitCode === 1) return null;
    throw error;
  }
  if (!oid.test(head)) throw deny();
  return head;
}

async function literalGitPath(git: PrivateGitRead["git"], file: string) {
  const head = await currentHead(git);
  const index = objectAt(await git(["ls-files", "--stage", "-z", "--", file]), file, "index");
  const committed = head
    ? objectAt(await git(["ls-tree", "-z", "--full-tree", head, "--", file]), file, "head")
    : null;
  // A path absent from both pinned versions has to be an actual untracked
  // entry, not a directory prefix, ignored file, or file inside a submodule.
  if (!index && !committed) {
    const untracked = records(await git([
      ...exclusions, "ls-files", "--others", "--exclude-standard", "-z", "--", file,
    ]));
    if (untracked.length !== 1 || untracked[0] !== file) throw deny();
  }
  return { index, committed };
}

/** Host-only file eligibility: prove the Git index/path and physical target
 * without loading historical blobs or applying a display budget. The
 * publisher independently checks the working bytes and exact file version. */
export async function verifyAssistantEditableGitPath(
  reader: GitWorkspaceReader, workspace: AssistantWorkingDirectory, file: string,
): Promise<void> {
  if (!isAssistantWorkspacePath(file)) throw deny();
  await reader.readObjects(async ({ git }) => {
    await literalGitPath(git, file);
    const parent = await sourceDirectories(workspace.path, dirname(file), false, workspace);
    const target = join(workspace.path, file);
    const before = await lstat(target, { bigint: true });
    if (!before.isFile() || before.nlink !== 1n) throw deny();
    await verifySourceDirectories(parent.identities);
    const after = await lstat(target, { bigint: true });
    if (!after.isFile() || after.nlink !== 1n || after.dev !== before.dev ||
        after.ino !== before.ino || after.mode !== before.mode || after.size !== before.size ||
        after.mtimeNs !== before.mtimeNs || after.ctimeNs !== before.ctimeNs) throw deny();
  }, restricted);
}

function source(file: string, text: string, mode: string, secrets: readonly string[]) {
  const safe = maskAssistantWorkspaceText(file, text, secrets);
  return {
    lines: safe.lines,
    newline: /[\r\n]$/.test(text),
    mode,
  };
}
type Source = ReturnType<typeof source> | null;
async function blob(
  git: PrivateGitRead["git"],
  file: string,
  object: ReturnType<typeof objectAt>,
  secrets: readonly string[],
): Promise<Source> {
  if (!object) return null;
  const size = (await git(["cat-file", "-s", object.id])).trim();
  if (!/^\d+$/.test(size)) throw deny();
  if (Number(size) > maxBlobBytes) throw new CommandOutputLimitError();
  const value = await git(["cat-file", "blob", object.id]);
  if (Buffer.byteLength(value) !== Number(size)) throw deny();
  return source(file, value, object.mode, secrets);
}

/**
 * Render one bounded, text-only hunk from fully masked versions. Comparing
 * masked lines (not masking an existing hunk) avoids disclosing private edited
 * values through context, removed lines, or multiline hunk boundaries.
 * A preview is not a patch an agent can apply or use as a mutation revision.
 */
function patch(file: string, before: Source, after: Source) {
  const a = before?.lines ?? [], b = after?.lines ?? [];
  const aNewline = before?.newline ?? true, bNewline = after?.newline ?? true;
  const same = (i: number, j: number) =>
    a[i] === b[j] &&
    ((i !== a.length - 1 || aNewline) === (j !== b.length - 1 || bNewline));
  let start = 0, tail = 0;
  while (start < Math.min(a.length, b.length) && same(start, start)) start++;
  while (tail < Math.min(a.length, b.length) - start &&
      same(a.length - tail - 1, b.length - tail - 1)) tail++;
  let text = "";
  if (before?.mode !== after?.mode)
    text += before && after ? `old mode ${before.mode}\nnew mode ${after.mode}\n`
      : before ? `deleted file mode ${before.mode}\n` : `new file mode ${after!.mode}\n`;
  if (start === a.length && start === b.length) return { text, truncated: false };
  const first = Math.max(0, start - 3);
  const ae = a.length - tail, be = b.length - tail;
  const context = Math.min(3, tail);
  const countA = ae - first + context, countB = be - first + context;
  text += `--- ${before ? `a/${file}` : "/dev/null"}\n+++ ${after ? `b/${file}` : "/dev/null"}\n`;
  text += `@@ -${first + Number(countA !== 0)},${countA} +${first + Number(countB !== 0)},${countB} @@\n`;
  let bytes = Buffer.byteLength(text);
  function append(sign: string, line: string, finalWithoutNewline = false) {
    const value = sign + line + "\n" + (finalWithoutNewline ? "\\ No newline at end of file\n" : "");
    bytes += Buffer.byteLength(value);
    if (bytes > maxPatchBytes) return false;
    text += value;
    return true;
  }
  for (let i = first; i < start; i++)
    if (!append(" ", a[i])) return { text, truncated: true };
  for (let i = start; i < ae; i++)
    if (!append("-", a[i], i === a.length - 1 && !aNewline)) return { text, truncated: true };
  for (let i = start; i < be; i++)
    if (!append("+", b[i], i === b.length - 1 && !bNewline)) return { text, truncated: true };
  for (let i = ae; i < ae + context; i++)
    if (!append(" ", a[i], i === a.length - 1 && !aNewline)) return { text, truncated: true };
  return { text, truncated: false };
}

export async function readAssistantGitDiff(
  reader: GitWorkspaceReader, workspace: AssistantWorkingDirectory, file: string,
  secrets: readonly string[] = [],
): Promise<AssistantGitDiff> {
  if (!isAssistantWorkspacePath(file)) throw deny();
  return reader.readObjects(async ({ configuration, git }) => {
    const { index, committed } = await literalGitPath(git, file);
    const live = await readOptionalSourceFile(workspace.path, file, workspace);
    if (!live.exists && !index && !committed) throw deny();
    try {
      const a = await blob(git, file, committed, secrets);
      const b = index?.id === committed?.id && index && a
        ? { ...a, mode: index.mode }
        : await blob(git, file, index, secrets);
      const fileMode = configuration.split("\0").filter((item) =>
        item.startsWith("core.filemode\n")).at(-1)?.slice(14);
      const liveMode = index && /^(?:false|no|off|0)$/i.test(fileMode ?? "")
        ? index.mode : live.executable ? "100755" : "100644";
      const c = live.exists ? source(file, live.text, liveMode, secrets) : null;
      const staged = patch(file, a, b), unstaged = patch(file, b, c);
      if ((await readOptionalSourceFile(workspace.path, file, workspace)).version !== live.version)
        throw deny();
      return { path: file, staged: staged.text, unstaged: unstaged.text,
        truncated: staged.truncated || unstaged.truncated };
    } catch (error) {
      if (error instanceof CommandOutputLimitError)
        return { path: file, staged: "", unstaged: "", truncated: true };
      throw error;
    }
  }, restricted);
}
