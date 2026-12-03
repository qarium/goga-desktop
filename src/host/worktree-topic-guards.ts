import { t as tr } from "../shared/i18n";
import path from "node:path";
import { lstat, open, realpath } from "node:fs/promises";
import { constants } from "node:fs";
import type { TopicOperationRequest } from "../shared/topics";
import { noSymlinks } from "./settings";

interface Worktree {
  path: string;
  branch?: string;
  bare: boolean;
}
const invalidInventory = () =>
  Error(tr("host.couldNotVerifyTheGitWorkingCopyCatalogOperationStopped"));

// -z preserves spaces, newlines and non-ASCII paths without Git's quoting.
// An empty/truncated/unknown inventory must never mean 'no occupied branches'.
function parseWorktrees(raw: string): Worktree[] {
  if (!raw || !raw.endsWith("\0\0")) throw invalidInventory();
  const result: Worktree[] = [],
    paths = new Set<string>();
  for (const record of raw.slice(0, -2).split("\0\0")) {
    const [first, ...fields] = record.split("\0");
    if (!first?.startsWith("worktree ")) throw invalidInventory();
    const directory = first.slice(9);
    if (!path.isAbsolute(directory) || paths.has(directory))
      throw invalidInventory();
    paths.add(directory);
    const seen = new Set<string>();
    let head = false,
      bare = false,
      detached = false,
      branch: string | undefined;
    for (const field of fields) {
      const space = field.indexOf(" "),
        key = space < 0 ? field : field.slice(0, space),
        value = space < 0 ? "" : field.slice(space + 1);
      if (seen.has(key)) throw invalidInventory();
      seen.add(key);
      if (key === "HEAD") {
        if (
          !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(value) ||
          /^0+$/.test(value)
        )
          throw invalidInventory();
        head = true;
      } else if (key === "branch") {
        if (
          !value.startsWith("refs/heads/") ||
          value.length <= 11 ||
          /[\x00-\x20\x7f]/.test(value)
        )
          throw invalidInventory();
        branch = value.slice(11);
      } else if (key === "bare" || key === "detached") {
        if (value) throw invalidInventory();
        if (key === "bare") bare = true;
        else detached = true;
      } else if (key !== "locked" && key !== "prunable") {
        throw invalidInventory();
      }
    }
    if (
      bare
        ? head || branch !== undefined || detached
        : !head || (branch !== undefined) === detached
    )
      throw invalidInventory();
    result.push({
      path: directory,
      bare,
      ...(branch !== undefined ? { branch } : {}),
    });
  }
  return result;
}

const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/;
const headPrefix = "refs/heads/";

async function optionalInfo(file: string) {
  await noSymlinks(file);
  try {
    return await lstat(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
}

async function controlText(file: string) {
  const expected = await optionalInfo(file);
  if (!expected) return;
  if (!expected.isFile() || expected.nlink !== 1 || expected.size > 1024 * 1024)
    throw invalidInventory();
  const handle = await open(
    file,
    constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW,
  );
  try {
    const data = Buffer.alloc(expected.size + 1);
    const { bytesRead } = await handle.read(data, 0, data.length, 0);
    const actual = await handle.stat();
    if (
      !actual.isFile() ||
      actual.nlink !== 1 ||
      bytesRead !== expected.size ||
      actual.size !== expected.size ||
      actual.dev !== expected.dev ||
      actual.ino !== expected.ino ||
      actual.mtimeMs !== expected.mtimeMs ||
      actual.ctimeMs !== expected.ctimeMs
    )
      throw invalidInventory();
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true })
      .decode(data.subarray(0, bytesRead))
      .replace(/\n+$/, "");
  } finally {
    await handle.close();
  }
}

function gitPath(output: string) {
  const value = output.slice(0, -1);
  if (!output.endsWith("\n") || !path.isAbsolute(value) || value.includes("\0"))
    throw invalidInventory();
  return realpath(value);
}

// Native `git branch -D` protects these refs even while HEAD is detached.
// The taskless compare-and-delete path uses update-ref and must preserve that
// protection explicitly. A normal detached checkout claims no branch.
async function reservedBranches(
  git: (args: string[]) => Promise<string>,
  worktree: Worktree,
  commonDir: string,
  main: boolean,
  seen: Set<string>,
) {
  const directory = await gitPath(
    await git(["-C", worktree.path, "rev-parse", "--absolute-git-dir"]),
  );
  if (
    seen.has(directory) ||
    (main
      ? directory !== commonDir
      : path.dirname(directory) !== path.join(commonDir, "worktrees"))
  )
    throw invalidInventory();
  if (!main) {
    const backlink = await controlText(path.join(directory, "gitdir"));
    if (
      !backlink ||
      (await realpath(path.resolve(directory, backlink))) !==
        path.join(await realpath(worktree.path), ".git")
    )
      throw invalidInventory();
  }
  seen.add(directory);
  const found: string[] = [];
  const add = (value: string, localRef: boolean) => {
    if (value === "detached HEAD" || oid.test(value)) return;
    if (!value || /[\x00-\x20\x7f]/.test(value)) throw invalidInventory();
    if (value.startsWith(headPrefix))
      found.push(value.slice(headPrefix.length));
    else if (!localRef) found.push(value);
    else throw invalidInventory();
  };
  for (const kind of ["rebase-merge", "rebase-apply"] as const) {
    const dir = path.join(directory, kind);
    const state = await optionalInfo(dir);
    if (!state) continue;
    if (!state.isDirectory()) throw invalidInventory();
    if (
      kind === "rebase-apply" &&
      (await optionalInfo(path.join(dir, "applying")))
    )
      continue; // git am does not reserve a rebase branch
    add((await controlText(path.join(dir, "head-name"))) ?? "", true);
    if (kind === "rebase-merge") {
      const updates = await controlText(path.join(dir, "update-refs"));
      if (!updates) continue;
      const lines = updates.split("\n");
      if (lines.length % 3) throw invalidInventory();
      for (let i = 0; i < lines.length; i += 3) {
        if (!oid.test(lines[i + 1]!) || !oid.test(lines[i + 2]!))
          throw invalidInventory();
        add(lines[i]!, true);
      }
    }
  }
  const bisect = await controlText(path.join(directory, "BISECT_START"));
  if (bisect !== undefined) add(bisect, false);
  return found;
}

/** Read-only safety gate; caller retains the repository mutation lock. */
export async function assertTopicBranchesAvailable(
  git: (args: string[]) => Promise<string>,
  cwd: string,
  branches: string[],
  operation: TopicOperationRequest["action"],
  includeReservedBranches = false,
): Promise<void> {
  if (!branches.length) return;
  let inventory: Worktree[], current: string;
  try {
    inventory = parseWorktrees(
      await git(["worktree", "list", "--porcelain", "-z"]),
    );
    current = await realpath(cwd);
  } catch {
    throw invalidInventory();
  }
  const targets = new Set(branches);
  const occupied = async (
    worktree: Worktree,
    branch: string,
    reserved = false,
  ) => {
    let owner: string;
    try {
      owner = await realpath(worktree.path);
    } catch {
      throw invalidInventory();
    }
    if (!reserved && operation !== "delete" && owner === current) return;
    throw Error(
      tr("host.branchBranchIsCheckedOutValue2SwitchThatCopyTo", {
        branch,
        value2:
          owner === current
            ? tr("host.inTheWorkingCopy")
            : tr("host.inAnotherWorkingCopy"),
      }),
    );
  };
  for (const worktree of inventory) {
    if (worktree.branch && targets.has(worktree.branch))
      await occupied(worktree, worktree.branch);
  }
  if (includeReservedBranches) {
    const seen = new Set<string>();
    let commonDir: string;
    try {
      commonDir = await gitPath(
        await git(["rev-parse", "--path-format=absolute", "--git-common-dir"]),
      );
    } catch {
      throw invalidInventory();
    }
    // Git lists the main worktree first, including for a bare common repo.
    for (const [index, worktree] of inventory.entries()) {
      if (worktree.bare) continue;
      let reserved: string[];
      try {
        reserved = await reservedBranches(
          git,
          worktree,
          commonDir,
          index === 0,
          seen,
        );
      } catch {
        throw invalidInventory();
      }
      const branch = reserved.find((name) => targets.has(name));
      if (branch) await occupied(worktree, branch, true);
    }
  }
}
