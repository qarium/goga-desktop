import { profileShape } from "../../shared/assistant-profile-evidence";
import { isAssistantWorkspaceLocatorPath } from "../../shared/assistant-workspace-path";
import type { LineHunk } from "../../shared/line-changes";
import { cleanEvidence, type AssistantSource } from "./compose";
import type { EditorState } from "@codemirror/state";
import {
  isOverviewPath,
  type OverviewEntry,
} from "../../shared/project-overview";
import { t } from "../../shared/i18n";
import { resources } from "../../shared/locale-packs.generated";

const rangeError = () => Error(t("assistantPlaces.selectRange"));
const sourceError = () => Error(t("assistantPlaces.scopeError"));
export type Excerpt = { title: string; text: string; kind: string };
type Range = { from: number; to: number };
const privatePath = (path: string) =>
  /(?:^|\/)(?:\.env(?:\.[^/]+)?|auth\.json|credentials(?:\.json)?|id_(?:rsa|ed25519)|[^/]+\.(?:pem|p12|pfx|key))$/i.test(
    path,
  );
export const isAssistantDocumentPath = (path: string) =>
  isOverviewPath(path) && !privatePath(path);
function visiblePath(path: string) {
  if (!isAssistantDocumentPath(path)) throw sourceError();
}
// Locate sensitive context using whole source lines, including when the user
// selects only the value and not its identifying key. Never export nearby lines.
function maskedSourceLines(count: number, line: (index: number) => string) {
  const hidden = new Set<number>();
  let indent: number | null = null,
    privateKey = false;
  for (let i = 0; i < count; i++) {
    const row = line(i),
      spaces = row.match(/^\s*/)?.[0].length ?? 0;
    if (indent !== null && row.trim() && spaces <= indent) indent = null;
    if (/^\s*(?:env|environment|secrets|credentials)\s*:/i.test(row)) {
      indent = spaces;
      if (/:\s*[^#\s]/.test(row)) hidden.add(i);
    } else if (indent !== null && row.trim()) hidden.add(i);
    if (/-----BEGIN [^-]*PRIVATE KEY-----/i.test(row)) privateKey = true;
    if (
      privateKey ||
      /^\s*(?:ENV|ARG)\s+\w+\s*[= ]/i.test(row) ||
      !safeDocumentBody(row)
    )
      hidden.add(i);
    if (/-----END [^-]*PRIVATE KEY-----/i.test(row)) privateKey = false;
  }
  return hidden;
}
function fragmentTitle(
  path: string,
  first: number,
  last: number,
  from: number,
  to: number,
  whole: boolean,
) {
  return (
    path +
    ":" +
    first +
    "–" +
    last +
    " [" +
    from +
    ":" +
    to +
    "]" +
    (whole ? " · " + t("assistantPlaces.whole") : "")
  );
}
const wholeFileSuffixes = Object.values(resources).map(
  ({ translation }) => " · " + translation["assistantPlaces.whole"],
);

/** Read the whole-buffer marker written by fragmentTitle, even after a locale switch.
 * Presentation only: this remains captured text, never a locator for reading the file. */
export function wholeFileCapture(title: string) {
  const suffix = wholeFileSuffixes.find(marker => title.endsWith(marker));
  if (!suffix) return;
  const match = /^(.+):1–([1-9]\d*) \[0:([1-9]\d*)\]$/u.exec(title.slice(0, -suffix.length));
  if (!match || !isAssistantDocumentPath(match[1])) return;
  const last = Number(match[2]), end = Number(match[3]);
  if (!Number.isSafeInteger(end) || last > end) return;
  return { path: match[1], range: { lines: { from: 1, to: last }, offsets: { from: 0, to: end } } };
}
export function wholeCapturedFilePath(title: string): string | undefined {
  return wholeFileCapture(title)?.path;
}

// The title carries the unified diff coordinates, including a zero-length
// side at the beginning of a file. This is a snapshot, not a file locator.
export function changeBlockCapture(title: string) {
  const match = /^(.+) @@ -(\d+),(\d+) \+(\d+),(\d+) @@$/u.exec(title);
  if (!match || !isAssistantDocumentPath(match[1])) return;
  const [, path, previous, removed, start, added] = match;
  const first = Number(start), count = Number(added);
  const suffix = count ? ":" + first + (count === 1 ? "" : "–" + (first + count - 1)) : " · −" + removed;
  return { path, suffix, oldStart: Number(previous), newStart: first, removed: Number(removed), added: count };
}

export function captureChangeBlock(
  path: string, base: string, current: string, hunk: LineHunk,
): AssistantSource {
  if (!isAssistantDocumentPath(path) || !isAssistantWorkspaceLocatorPath(path) || cleanEvidence(path) !== path)
    throw Error("context-path");
  const {a, b, old, now} = hunk;
  if (!old.length && !now.length) throw sourceError();
  const header = (start: number, count: number) => (count ? start + 1 : start) + "," + count;
  const title = path + " @@ -" + header(a, old.length) + " +" + header(b, now.length) + " @@";
  function side(doc: string, start: number, rows: readonly string[], sign: "-" | "+") {
    const source = doc.split(/\r?\n/);
    if (source.at(-1) === "") source.pop();
    const end = start + rows.length;
    if (!Number.isSafeInteger(start) || start < 0 || end > source.length ||
        rows.some((row, i) => source[start + i] !== row)) throw sourceError();
    if (!rows.length) return [];
    // Look above each side for enclosing secrets (env sections, PEM blocks).
    // Never include those surrounding lines or the complete editor buffers.
    const hidden = maskedSourceLines(end, i => source[i]);
    const output = rows.map((row, i) => sign + (hidden.has(start + i) ? "[redacted]" : cleanEvidence(row)));
    if (end === source.length && !doc.endsWith("\n")) output.push("\\ No newline at end of file");
    return output;
  }
  const text = [...side(base, a, old, "-"), ...side(current, b, now, "+")].join("\n");
  const encoder = new TextEncoder();
  if (encoder.encode(title).length > 512 || encoder.encode(text).length > 16_000)
    throw Error("fragment-limit");
  return { title, text: "", fragments: [{kind: "fragment", title, text}], shareFragments: true };
}

export function captureRanges(
  path: string,
  state: EditorState | undefined,
): Excerpt[] {
  visiblePath(path);
  if (!state?.selection.ranges.length) throw sourceError();
  const selected = state.selection.ranges.filter((r) => !r.empty);
  const ranges: readonly Range[] = selected.length
    ? selected
    : [{ from: 0, to: state.doc.length }];
  if (
    !state.doc.length ||
    ranges.length > 12 ||
    ranges.reduce((n, r) => n + r.to - r.from, 0) > 16_000
  )
    throw rangeError();
  const maxLine = Math.max(
    ...ranges.map((r) => state.doc.lineAt(Math.max(r.from, r.to - 1)).number),
  );
  const line = state.doc.iterLines(1, maxLine + 1);
  const hidden = maskedSourceLines(maxLine, () => line.next().value);
  return ranges.map(({ from, to }) => {
    const first = state.doc.lineAt(from).number,
      last = state.doc.lineAt(Math.max(from, to - 1)).number;
    const profile = /^\.goga\/profiles\/[^/]+\.ya?ml$/i.test(path);
    if (profile && state.doc.length > 16_000) throw rangeError();
    const text = profile
      ? JSON.stringify(profileShape(state.sliceDoc(), { from, to }))
      : state
          .sliceDoc(from, to)
          .split(/\r?\n/)
          .map((v, i) => (hidden.has(first + i - 1) ? "[redacted]" : v))
          .join("\n");
    return {
      title: fragmentTitle(path, first, last, from, to, !selected.length),
      text,
      kind: "fragment",
    };
  });
}
export function captureMarkdown(
  path: string,
  source: string,
  selected: string,
): Excerpt[] {
  visiblePath(path);
  const value = selected || source;
  if (!value || value.length > 16_000) throw rangeError();
  const i = source.indexOf(value);
  if (i < 0 || (selected && source.indexOf(value, i + 1) !== -1))
    throw Error(t("assistantPlaces.ambiguous"));
  const from = source.slice(0, i).split("\n").length,
    to = from + value.replace(/\n$/, "").split("\n").length - 1;
  const lines = source.split(/\r?\n/),
    hidden = maskedSourceLines(to, (i) => lines[i]);
  return [
    {
      title: fragmentTitle(path, from, to, i, i + value.length, !selected),
      text: value
        .split(/\r?\n/)
        .map((v, n) => (hidden.has(from - 1 + n) ? "[redacted]" : v))
        .join("\n"),
      kind: "fragment",
    },
  ];
}
/** No filesystem traversal: the tree evidence only projects already-disclosed entries. */
export function treeEvidence(
  directory: string,
  selected: readonly string[],
  entries: readonly Pick<OverviewEntry, "path" | "kind">[],
) {
  if (!isOverviewPath(directory, true)) throw sourceError();
  const inside = (p: string) =>
    isOverviewPath(p) &&
    (!directory || p === directory || p.startsWith(directory + "/"));
  const keys = new Set<string>(),
    files: Pick<OverviewEntry, "path" | "kind">[] = [];
  let chars = 0,
    partial = false;
  for (const { path, kind } of entries) {
    if (!inside(path) || kind === "unsupported" || keys.has(path)) continue;
    if (files.length === 512 || chars + path.length > 32_000) {
      partial = true;
      break;
    }
    keys.add(path);
    chars += path.length;
    files.push({ path, kind });
  }
  const paths = selected.filter(inside);
  if (paths.length > 64) throw Error(t("assistantPlaces.tooMany"));
  return { directory, selected: paths, entries: files, partial };
}
export function safeDocumentBody(text: string): boolean {
  // Do not offer a full-document replacement when the original contains values
  // that cannot be shared. The host also independently minimizes the wire payload.
  return !/-----BEGIN [A-Z ]*PRIVATE KEY-----|(?:\b\w*(?:password|passwd|token|secret|api[_-]?key)\w*\b|authorization)\s*[:=]\s*[^\s#]|(?:\bsk-[a-zA-Z0-9_-]{12,}|\beyJ[A-Z0-9a-z_-]{12,}\.)/im.test(
    text,
  );
}
export function maskDocument(text: string): string {
  const lines = text.split(/\r?\n/),
    hidden = maskedSourceLines(lines.length, (i) => lines[i]);
  if (hidden.size)
    return lines.map((v, i) => (hidden.has(i) ? "[redacted]" : v)).join("\n");
  return text
    .replace(
      /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
      "[redacted]",
    )
    .replace(
      /^.*(?:\b\w*(?:password|passwd|token|secret|api[_-]?key)\w*\b|authorization)\s*[:=]\s*[^\s#].*$/gim,
      "[redacted]",
    )
    .replace(
      /\bsk-[a-zA-Z0-9_-]{12,}|\beyJ[A-Z0-9a-z_-]{12,}\.[A-Za-z0-9_.-]+/g,
      "[redacted]",
    );
}
export async function searchPassages(
  question: string,
  paths: readonly string[],
  read: (path: string) => Promise<string | undefined>,
): Promise<Excerpt[]> {
  const words = Array.from(
    new Set(question.toLocaleLowerCase().match(/[\p{L}\p{N}_-]{2,}/gu) ?? []),
  ).slice(0, 24);
  if (!words.length) return [];
  const hits: { score: number; entry: Excerpt }[] = [];
  // Rank catalog names first, then search a bounded number of same-owner documents.
  const valid = paths.filter((p) => isOverviewPath(p) && !privatePath(p)),
    ranked = valid
      .map((p, i) => ({
        p,
        i,
        n: words.filter((w) => p.toLocaleLowerCase().includes(w)).length,
      }))
      .sort((a, b) => b.n - a.n || a.i - b.i)
      .slice(0, 24);
  for (let i = 0; i < ranked.length; i += 3) {
    const docs = await Promise.all(
      ranked.slice(i, i + 3).map(async ({ p }) => ({ p, text: await read(p) })),
    );
    for (const { p, text } of docs) {
      if (!text) continue;
      let n = 0;
      for (const [idx, line] of maskDocument(text.slice(0, 96_000))
        .split("\n")
        .entries()) {
        const score = words.filter((w) =>
          line.toLocaleLowerCase().includes(w),
        ).length;
        if (!score || !line.trim() || !safeDocumentBody(line)) continue;
        hits.push({
          score,
          entry: {
            title: p + ":" + (idx + 1),
            text: maskDocument(line.slice(0, 384)),
            kind: "source",
          },
        });
        if (++n === 6) break;
      }
    }
  }
  return hits
    .sort((a, b) => b.score - a.score)
    .slice(0, 12)
    .map((h) => h.entry);
}
