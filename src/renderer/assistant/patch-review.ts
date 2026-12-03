import { isAssistantCatalogDocumentName } from "../../shared/assistant";

export interface PatchReviewLine {
  kind: "context" | "added" | "removed" | "meta";
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface PatchReviewHunk {
  header: string;
  lines: PatchReviewLine[];
}

export interface PatchReviewFile {
  path: string;
  previousPath?: string;
  status: "modified" | "added" | "deleted" | "renamed";
  added: number;
  removed: number;
  hunks: PatchReviewHunk[];
}

export interface PatchReview {
  files: PatchReviewFile[];
  added: number;
  removed: number;
  raw: string;
  checkCommand?: string;
}

const previewBytes = 128 * 1024;
const noNewline = "\\ No newline at end of file";
const emptyFile = "/dev/null";
const underline = "===================================================================";
const hunkHeader = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?: .*)?$/;
const unifiedTimestamp = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)? [+-]\d{4}$/;
const invisible = /[\p{Cf}\p{Cs}\p{Zl}\p{Zp}\x00-\x08\x0b-\x1f\x7f-\x9f]/u;

function pathText(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 2048 || value !== value.trim() ||
      /[\\"\t\n*?]/.test(value) || invisible.test(value)) return false;
  const relative = value.startsWith("/") ? value.slice(1) : value;
  return !/^[a-z][a-z\d+.-]*:/i.test(relative) && relative.split("/").every(part =>
    part && part !== "." && part !== ".." && part.toLowerCase() !== ".git");
}

interface HunkPosition { old: number; new: number; oldEof: boolean; newEof: boolean }

function range(startText: string, countText = "1") {
  const start = Number(startText);
  const count = Number(countText);
  const offset = count === 0 ? start : start - 1;
  const end = offset + count;
  return offset >= 0 && Number.isSafeInteger(end) ? { offset, end } : null;
}

function parseHunk(input: readonly string[], start: number, position: HunkPosition) {
  const header = input[start];
  const match = hunkHeader.exec(header);
  if (!match) return null;
  const old = range(match[1], match[2]);
  const next = range(match[3], match[4]);
  if (!old || !next || position.oldEof || position.newEof || old.offset < position.old ||
      next.offset < position.new || old.offset - position.old !== next.offset - position.new) return null;

  let oldLine = old.offset;
  let newLine = next.offset;
  let index = start + 1;
  let added = 0;
  let removed = 0;
  const lines: PatchReviewLine[] = [];
  while (oldLine < old.end || newLine < next.end) {
    const line = input[index++];
    const sign = line?.[0];
    if (sign !== " " && sign !== "-" && sign !== "+") return null;
    const hasOld = sign !== "+";
    const hasNew = sign !== "-";
    if ((hasOld && (oldLine >= old.end || position.oldEof)) ||
        (hasNew && (newLine >= next.end || position.newEof))) return null;

    const item: PatchReviewLine = {
      kind: sign === "+" ? "added" : sign === "-" ? "removed" : "context",
      text: line.slice(1),
    };
    if (hasOld) item.oldLine = ++oldLine;
    if (hasNew) item.newLine = ++newLine;
    if (sign === "+") added++;
    if (sign === "-") removed++;
    lines.push(item);

    if (input[index] === noNewline) {
      if ((hasOld && oldLine !== old.end) || (hasNew && newLine !== next.end)) return null;
      position.oldEof ||= hasOld;
      position.newEof ||= hasNew;
      lines.push({ kind: "meta", text: noNewline });
      index++;
    }
  }
  if (added + removed === 0) return null;
  position.old = old.end;
  position.new = next.end;
  return { index, added, removed, hunk: { header, lines } };
}

function fileHeader(line: string | undefined, prefix: string, allowTimestamp = false): string | undefined {
  if (!line?.startsWith(prefix)) return undefined;
  const name = line.slice(prefix.length).split("\t");
  // Unquoted paths, with the optional timestamp field used by unified diff.
  if (!pathText(name[0]) || (name.length > 1 && (!allowTimestamp || name.length > 2 ||
      (name[1] !== "" && !unifiedTimestamp.test(name[1]))))) return undefined;
  return name[0];
}

function parseFileHeaders(lines: readonly string[], start: number) {
  let index = start;
  let indexPath: string | undefined;
  let renamedFrom: string | undefined;
  let renamedTo: string | undefined;
  let mode: "added" | "deleted" | undefined;
  let git: string | undefined;

  if (lines[index].startsWith("Index: ")) {
    indexPath = lines[index++].slice("Index: ".length);
    if (!pathText(indexPath) || lines[index++] !== underline) return null;
  } else if (lines[index].startsWith("diff --git ")) {
    git = lines[index++];
    if (/^new file mode 100(?:644|755)$/.test(lines[index])) { mode = "added"; index++; }
    else if (/^deleted file mode 100(?:644|755)$/.test(lines[index])) { mode = "deleted"; index++; }
    if (/^similarity index (?:\d{1,2}|100)%$/.test(lines[index])) {
      index++;
      renamedFrom = fileHeader(lines[index++], "rename from ");
      renamedTo = fileHeader(lines[index++], "rename to ");
      if (!renamedFrom || !renamedTo) return null;
    }
    if (/^index [0-9a-f]+\.\.[0-9a-f]+(?: 100(?:644|755))?$/.test(lines[index])) index++;
  }

  let before = fileHeader(lines[index++], "--- ", true);
  let after = fileHeader(lines[index++], "+++ ", true);
  if (!before || !after || (before === emptyFile && after === emptyFile)) return null;
  if (indexPath !== undefined && (before !== indexPath || after !== indexPath)) return null;
  if (git) {
    if ((before !== emptyFile && !before.startsWith("a/")) ||
        (after !== emptyFile && !after.startsWith("b/"))) return null;
    if (before !== emptyFile) before = before.slice(2);
    if (after !== emptyFile) after = after.slice(2);
    const oldPath = before === emptyFile ? after : before;
    const newPath = after === emptyFile ? before : after;
    if (git !== `diff --git a/${oldPath} b/${newPath}` ||
        (mode === "added" && before !== emptyFile) || (mode === "deleted" && after !== emptyFile) ||
        ((renamedFrom || renamedTo) && (renamedFrom !== before || renamedTo !== after || before === after ||
          before === emptyFile || after === emptyFile))) return null;
  }
  if (!pathText(before) || !pathText(after)) return null;
  const status: PatchReviewFile["status"] = before === emptyFile ? "added" : after === emptyFile ? "deleted" :
    before === after ? "modified" : "renamed";
  // Differing file headers alone are not evidence of a rename (e.g. ordinary diff of two files).
  if (status === "renamed" && (!renamedFrom || !renamedTo)) return null;
  return { index, before, after, status };
}

/** Display-only projection of the stock request. A failure leaves the caller's exact detail intact. */
export function parsePatchReview(detail: string): PatchReview | null {
  if (detail.length > previewBytes || new TextEncoder().encode(detail).length > previewBytes || invisible.test(detail))
    return null;
  const divider = detail.indexOf("\n\n");
  if (divider < 0) return null;
  let metadata: unknown;
  try { metadata = JSON.parse(detail.slice(0, divider)); } catch { return null; }
  if (!Array.isArray(metadata) || metadata.length === 0 || metadata.length > 100 ||
      !metadata.every((path): path is string => pathText(path) && !path.startsWith("/"))) return null;
  const paths = new Set<string>(metadata);
  if (paths.size !== metadata.length) return null;

  let absoluteRoot: string | undefined;
  const matched = new Set<string>();
  function resource(name: string) {
    if (!name.startsWith("/")) return paths.has(name) ? name : undefined;
    // Native Patch uses absolute headers even for relative permission resources.
    // Use only the supplied relative name, with a unique suffix and one common
    // prefix for the preview. This is not a workspace or ownership check.
    let path: string | undefined;
    for (const candidate of paths) {
      if (!name.endsWith("/" + candidate)) continue;
      if (path !== undefined) return undefined;
      path = candidate;
    }
    if (path === undefined) return undefined;
    const root = name.slice(0, -(path.length + 1));
    if (!root || (absoluteRoot !== undefined && absoluteRoot !== root)) return undefined;
    absoluteRoot = root;
    return path;
  }

  const raw = detail.slice(divider + 2);
  const lines = raw.split("\n");
  const files: PatchReviewFile[] = [];
  let index = 0;
  let added = 0;
  let removed = 0;
  while (index < lines.length) {
    const header = parseFileHeaders(lines, index);
    if (!header) return null;
    const path = resource(header.status === "deleted" ? header.before : header.after);
    if (!path || matched.has(path)) return null;
    matched.add(path);
    let previousPath: string | undefined;
    if (header.status === "renamed") {
      previousPath = resource(header.before);
      if (!previousPath || matched.has(previousPath)) return null;
      matched.add(previousPath);
    }

    const file: PatchReviewFile = { path, status: header.status, added: 0, removed: 0, hunks: [],
      ...(previousPath && { previousPath }) };
    const position: HunkPosition = { old: 0, new: 0, oldEof: false, newEof: false };
    index = header.index;
    while (lines[index]?.startsWith("@@")) {
      const result = parseHunk(lines, index, position);
      if (!result) return null;
      file.hunks.push(result.hunk);
      file.added += result.added;
      file.removed += result.removed;
      index = result.index;
    }
    if (file.hunks.length === 0 || (file.status === "added" && position.old !== 0) ||
        (file.status === "deleted" && position.new !== 0)) return null;
    files.push(file);
    added += file.added;
    removed += file.removed;
    while (lines[index] === "") index++;
  }

  return matched.size === paths.size ? { files, added, removed, raw } : null;
}

const workspaceCheckMarker = "\n\n[check] ";
const shellSyntaxCheck = "bash -n (syntax only; does not run the file)";
const workspaceHunk = /^@@ ([1-9]\d*) @@$/;
const maxWorkspaceHunks = 32;

function workspaceAnchor(text: string): number | undefined {
  if (!/^[1-9]\d{0,6}$/.test(text)) return undefined;
  const number = Number(text);
  return number <= 1_048_577 ? number : undefined; // Host bounds the original source to 1 MiB.
}

function workspacePipelineCheck(path: string, command: string): boolean {
  const stem = /^\.goga\/pipelines\/([^/]+)\.yml$/.exec(path)?.[1];
  if (!isAssistantCatalogDocumentName(stem)) return false;
  const legacyName = /^[a-zA-Z0-9_.-]+$/.test(stem)
    ? stem : "'" + stem.replaceAll("'", "'\\''") + "'";
  return command === "goga pipeline " + legacyName + " --info" ||
    (/^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_.-]*$/u.test(stem) && command === "goga pipeline " + stem + " --info");
}

function workspaceJsonText(encoded: string): string[] | undefined {
  try {
    const value: unknown = JSON.parse(encoded);
    if (typeof value !== "string" || JSON.stringify(value) !== encoded) return undefined;
    const lines = value === "" ? [] : value.split(/\r\n|\r|\n/);
    return lines.every(line => !invisible.test(line)) ? lines : undefined;
  } catch {
    return undefined;
  }
}

function workspaceBatchText(line: string): string | undefined {
  // The host escapes real tabs and backslashes before its compact batch
  // serialization. Reverse only those two escapes, not JavaScript syntax.
  if (!/^(?:[^\\\t]|\\[\\t])*$/.test(line)) return undefined;
  return line.replace(/\\([\\t])/g, (_escape, char: string) => char === "t" ? "\t" : "\\");
}

function workspaceReplacementHunk(
  oldAnchor: number,
  removed: string[],
  added: string[],
): PatchReviewHunk {
  // A fragment can start or end mid-line, and several fragments may start
  // on the same line. Only the recorded original anchor is trustworthy.
  return {
    header: "@@ " + oldAnchor + " @@",
    lines: [
      ...removed.map((text, index): PatchReviewLine =>
        index === 0 ? { kind: "removed", text, oldLine: oldAnchor } : { kind: "removed", text }),
      ...added.map((text): PatchReviewLine => ({ kind: "added", text })),
    ],
  };
}

/** Read the exact preview produced by Desktop for a one-file workspace
 * replacement. Pure presentation: no permission, file read or patch apply. */
export function parseWorkspaceEditReview(
  detail: string,
  path: string,
  check?: "pipeline-info" | "shell-syntax",
): PatchReview | null {
  if (!pathText(path) || path.startsWith("/") || detail.length > previewBytes ||
      new TextEncoder().encode(detail).length > previewBytes || invisible.test(detail)) return null;
  const divider = detail.indexOf(workspaceCheckMarker);
  const checkCommand = divider >= 0 ? detail.slice(divider + workspaceCheckMarker.length) : undefined;
  if (checkCommand !== undefined && !(checkCommand === shellSyntaxCheck && check !== "pipeline-info") &&
      !(check === "pipeline-info" && workspacePipelineCheck(path, checkCommand))) return null;
  const body = (divider < 0 ? detail : detail.slice(0, divider)).split("\n");
  const file: PatchReviewFile = { path, status: "modified", added: 0, removed: 0, hunks: [] };
  const append = (oldAnchor: number, removed: string[], added: string[]) => {
    file.hunks.push(workspaceReplacementHunk(oldAnchor, removed, added));
    file.added += added.length;
    file.removed += removed.length;
  };

  if (body[0] === path) {
    let index = 1;
    let previousAnchor = 0;
    while (index < body.length) {
      const match = workspaceHunk.exec(body[index++]);
      const anchor = match && workspaceAnchor(match[1]);
      if (!anchor || anchor < previousAnchor || file.hunks.length >= maxWorkspaceHunks) return null;
      previousAnchor = anchor;
      const removed: string[] = [];
      const added: string[] = [];
      while (index < body.length && body[index][0] === "-") {
        const text = workspaceBatchText(body[index++].slice(1));
        if (text === undefined) return null;
        removed.push(text);
      }
      while (index < body.length && body[index][0] === "+") {
        const text = workspaceBatchText(body[index++].slice(1));
        if (text === undefined) return null;
        added.push(text);
      }
      if (!removed.length || (removed.length === 1 && removed[0] === "")) return null;
      append(anchor, removed, added);
    }
  } else if (body[0].startsWith(path + ":") &&
      body.length === 3 && body[1].startsWith("− ") && body[2].startsWith("+ ")) {
    const anchor = workspaceAnchor(body[0].slice(path.length + 1));
    const removed = workspaceJsonText(body[1].slice(2));
    const added = workspaceJsonText(body[2].slice(2));
    if (!anchor || !removed?.length || !added) return null;
    // The exact legacy JSON shows CR/LF. If only those bytes changed,
    // the normalized colored lines would hide the entire edit.
    if (removed.length === added.length && removed.every((text, i) => text === added[i])) return null;
    append(anchor, removed, added);
  } else {
    return null;
  }
  return file.hunks.length
    ? { raw: detail, files: [file], added: file.added, removed: file.removed, ...(checkCommand !== undefined && { checkCommand }) }
    : null;
}
