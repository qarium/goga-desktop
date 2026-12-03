import { z } from "zod";
import type { AssistantPermission } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { readOverviewFile } from "../project-overview-files";
import { readOptionalSourceFile } from "../project-documents";
import type { AssistantWorkingDirectory } from "./domain";
import { nativePatchReviewBytes, nativePatchTextBytes } from "./opencode-patch-limits";
import {
  assertAssistantUnredactedText,
  isAssistantWorkspacePath,
} from "./workspace-reader";

// Leave room for the tool message envelope, as well as for surrounding
// metadata in the saved approval. Measure JSON bytes, not JS string length.
const maxEditPayloadBytes = 48 * 1024;
export const maxWorkspaceEdits = 32;
const maxFileBytes = 1024 * 1024;
export const maxEditPreviewUnits = 66 * 1024;
const deny = () => Error(t("assistantHost.changed"));
// Reject invisible formatting that would make the review visually ambiguous.
// CR, LF and tabs are handled explicitly and are never silently hidden.
const invisible = /[\p{Cf}\u2028\u2029]/u;
const fragment = z
  .string()
  .max(maxEditPayloadBytes)
  .refine(
    (s) =>
      Buffer.from(s).toString("utf8") === s &&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/.test(s) &&
      !invisible.test(s),
  );
const path = z
  .string()
  .refine((p) => isAssistantWorkspacePath(p) && !invisible.test(p));
const editFields = { oldText: fragment.min(1), newText: fragment };
export const workspaceReplaceSingleShape = { path, ...editFields };
export const workspaceReplaceBatchShape = {
  path,
  edits: z.array(z.object(editFields).strict()).min(1).max(maxWorkspaceEdits),
};
const schema = z.union([
  z.object(workspaceReplaceSingleShape).strict(),
  z.object(workspaceReplaceBatchShape).strict(),
]);

export type WorkspaceReplaceRequest = z.output<typeof schema>;
/** Main-only contract for a native patch with an exact version and two
 * whole-file snapshots. It is not accepted by workspace_replace inputs. */
export type NativeWorkspaceReplacement = Readonly<{
  kind: "native-exact";
  path: string;
  oldText: string;
  newText: string;
}>;
export type WorkspaceReplaceGrant = (
  request: Omit<AssistantPermission, "id" | "automatic">,
) => Promise<boolean>;

export function workspaceReplaceRequest(input: unknown): WorkspaceReplaceRequest {
  const parsed = schema.safeParse(input);
  if (!parsed.success ||
      Buffer.byteLength(JSON.stringify(parsed.data)) > maxEditPayloadBytes)
    throw deny();
  return parsed.data;
}

export function assertNativeWorkspaceText(file: string, text: string) {
  if (!path.safeParse(file).success || !fragment.safeParse(text).success ||
      Buffer.byteLength(text) > nativePatchTextBytes || conflictMarker.test(text))
    throw deny();
  assertAssistantUnredactedText(file, text);
}

const editProperties = {
  oldText: {
    type: "string",
    minLength: 1,
    maxLength: maxEditPayloadBytes,
    description: "Exact existing text; must occur once in the original file.",
  },
  newText: {
    type: "string",
    maxLength: maxEditPayloadBytes,
    description: "Literal replacement. Use an empty string to delete the fragment.",
  },
};
export const workspaceReplaceTool = {
  name: "workspace_replace" as const,
  description: [
    "Only when the user asks to apply a change, edit one existing workspace text file through Desktop checks.",
    "Use path and edits (1–32 exact, non-overlapping replacements); use the original file for every oldText.",
    "A single large edit can replace an entire small document when oldText is the complete original.",
    "Combined arguments must fit in 48 KiB of UTF-8 JSON. Desktop can ask for review and writes the file once.",
    "Not for drafts, Git conflicts, credentials, file creation or deletion.",
  ].join(" "),
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Existing workspace-relative text file.",
      },
      ...editProperties,
      edits: {
        type: "array",
        minItems: 1,
        maxItems: maxWorkspaceEdits,
        description: "All replacements for this one file, compared with the same original text.",
        items: {
          type: "object",
          properties: editProperties,
          required: ["oldText", "newText"],
          additionalProperties: false,
        },
      },
    },
    additionalProperties: false,
    required: ["path"],
    oneOf: [
      { required: ["edits"] },
      { required: ["oldText", "newText"] },
    ],
  },
};

const conflictMarker =
  /(?:^|[\r\n])(?:<{7,}|\|{7,}|>{7,})(?:[ \t]|(?=[\r\n]|$))/;

/** The prior target was proved obsolete before publication began. */
export class WorkspaceReplaceVersionError extends Error {}

const lf = (s: string) => s.replace(/\r\n?|\n/g, "\n");

/** workspace_read emits LF. Match that view for a uniform file, but keep the
 * on-disk style. Mixed files require an exact single-line batch anchor; this
 * avoids normalizing away an ambiguity or rewriting unrelated newlines. */
function editCoordinates(text: string, request: WorkspaceReplaceRequest) {
  // Preserve the exact interpretation of already approved single-fragment records.
  if (!("edits" in request)) return { text, convert: (s: string) => s, output: (s: string) => s };
  const styles = new Set(text.match(/\r\n|\r|\n/g));
  if (styles.size > 1) {
    if (request.edits.some(({ oldText, newText }) => /[\r\n]/.test(oldText + newText))) throw deny();
    return { text, convert: (s: string) => s, output: (s: string) => s };
  }
  const style = styles.values().next().value ?? "\n";
  return { text: lf(text), convert: lf, output: (s: string) => s.replaceAll("\n", style) };
}

export async function prepareAssistantWorkspaceReplace(
  workdir: AssistantWorkingDirectory,
  input: WorkspaceReplaceRequest,
  assertCurrent: () => Promise<void>,
  expectedVersion?: string,
) {
  const request = workspaceReplaceRequest(input);
  const { path } = request;
  const edits = "edits" in request ? request.edits : [request];
  for (const { oldText, newText } of edits) {
    assertAssistantUnredactedText(path, oldText);
    assertAssistantUnredactedText(path, newText);
  }
  await assertCurrent();
  const current = await (expectedVersion === undefined
    ? readOverviewFile(workdir.path, path, workdir)
    : readOptionalSourceFile(workdir.path, path, workdir));
  if (expectedVersion !== undefined && (!current.exists || current.version !== expectedVersion))
    throw new WorkspaceReplaceVersionError(t("assistantHost.changed"));
  if (!current.exists || conflictMarker.test(current.text)) throw deny();
  assertAssistantUnredactedText(path, current.text);

  const coordinates = editCoordinates(current.text, request);
  const original = coordinates.text;
  const ranges = edits.map(({ oldText, newText }) => {
    const old = coordinates.convert(oldText);
    const replacement = coordinates.convert(newText);
    if (old === replacement) throw deny();
    const from = original.indexOf(old);
    // Starting at from + 1 also catches overlapping occurrences of a single anchor.
    if (from < 0 || original.indexOf(old, from + 1) >= 0) throw deny();
    return { from, to: from + old.length, replacement };
  });
  const ordered = ranges.map((range, i) => ({ ...range, i })).sort((a, b) => a.from - b.from);
  const parts: string[] = [];
  const lines = new Array<number>(edits.length);
  const lineBreak = /\r\n|\r|\n/g;
  let cursor = 0;
  let number = 1;
  let next = lineBreak.exec(original);
  for (const { from, to, replacement, i } of ordered) {
    if (from < cursor) throw deny();
    while (next && next.index < from) {
      number++;
      next = lineBreak.exec(original);
    }
    lines[i] = number;
    parts.push(original.slice(cursor, from), replacement);
    cursor = to;
  }
  parts.push(original.slice(cursor));
  const text = coordinates.output(parts.join(""));
  if (text === current.text || Buffer.byteLength(text) > maxFileBytes || conflictMarker.test(text))
    throw deny();
  assertAssistantUnredactedText(path, text);

  const permission = workspaceReplacePreview(request, lines);
  await assertCurrent();
  return { text, version: current.version, lines, permission };
}

function nativeReview(file: string, before: string, after: string) {
  // Compare exact line tokens including the original line endings. For a
  // local edit discard common exterior lines, but never hide changed bytes.
  const lines = (text: string) => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  const old = lines(before), next = lines(after);
  const shared = Math.min(old.length, next.length);
  let first = 0, tail = 0;
  while (first < shared && old[first] === next[first]) first++;
  while (tail < shared - first &&
    old[old.length - tail - 1] === next[next.length - tail - 1]) tail++;
  const removed = old.slice(first, old.length - tail);
  const added = next.slice(first, next.length - tail);
  const reviewLine = (line: string) => {
    const ending = /\r\n$|\r$|\n$/.exec(line)?.[0] ?? "";
    const visible = line.slice(0, line.length - ending.length).replace(/[\\\t]/g,
      ch => ch === "\t" ? "\\t" : "\\\\");
    if (ending === "\r\n") return visible + "\\r\\n";
    if (ending === "\r") return visible + "\\r";
    return ending ? visible : visible + "\n\\ No newline at end of file";
  };
  return [
    file,
    `@@ -${first + Number(removed.length > 0)},${removed.length} +${first + Number(added.length > 0)},${added.length} @@`,
    ...removed.map(line => "-" + reviewLine(line)),
    ...added.map(line => "+" + reviewLine(line)),
  ].join("\n");
}

export async function prepareNativeWorkspaceReplacement(
  workdir: AssistantWorkingDirectory,
  { path, oldText, newText }: NativeWorkspaceReplacement,
  assertCurrent: () => Promise<void>,
  expectedVersion?: string,
) {
  if (!expectedVersion || oldText === newText) throw deny();
  assertNativeWorkspaceText(path, oldText);
  assertNativeWorkspaceText(path, newText);
  await assertCurrent();
  const current = await readOptionalSourceFile(workdir.path, path, workdir);
  if (!current.exists || current.version !== expectedVersion || current.text !== oldText)
    throw new WorkspaceReplaceVersionError(t("assistantHost.changed"));
  const detail = nativeReview(path, oldText, newText);
  if (Buffer.byteLength(detail) > nativePatchReviewBytes) throw deny();
  await assertCurrent();
  return { text: newText, version: current.version,
    permission: { label: workspaceReplaceTool.name, path, detail, mutates: true as const } };
}

// One removed/added line per display line, preserving leading whitespace.
// Keep tabs and other accepted layout characters explicit for review.
function diffLines(marker: "-" | "+", text: string) {
  if (!text) return [];
  return lf(text).split("\n").map((line) =>
    marker + line.replace(/[\\\t]/g, (c) => c === "\t" ? "\\t" : "\\\\"),
  );
}

export function workspaceReplacePreview(request: WorkspaceReplaceRequest, lines: readonly number[]) {
  const { path } = request;
  let detail: string;
  if ("edits" in request) {
    if (request.edits.length !== lines.length) throw deny();
    const hunks = request.edits
      .map((edit, index) => ({ ...edit, line: lines[index] }))
      .sort((a, b) => a.line - b.line);
    detail = [
      path,
      ...hunks.flatMap(({ oldText, newText, line }) => [
        "@@ " + line + " @@",
        ...diffLines("-", oldText),
        ...diffLines("+", newText),
      ]),
    ].join("\n");
  } else {
    if (lines.length !== 1) throw deny();
    detail = [
      path + ":" + lines[0],
      "− " + JSON.stringify(request.oldText),
      "+ " + JSON.stringify(request.newText),
    ].join("\n");
  }
  if (detail.length > maxEditPreviewUnits) throw deny();
  return { label: workspaceReplaceTool.name, path, detail, mutates: true as const };
}

export async function replaceAssistantWorkspace(
  workdir: AssistantWorkingDirectory,
  request: WorkspaceReplaceRequest | NativeWorkspaceReplacement,
  approve: WorkspaceReplaceGrant,
  assertCurrent: () => Promise<void>,
  save: (path: string, text: string, version: string) => Promise<unknown>,
  expectedVersion?: string,
) {
  const prepared = await ("kind" in request && request.kind === "native-exact"
    ? prepareNativeWorkspaceReplacement(workdir, request, assertCurrent, expectedVersion)
    : prepareAssistantWorkspaceReplace(workdir, request, assertCurrent, expectedVersion));
  const { permission, text, version } = prepared;
  if ((await approve(permission)) !== true) throw deny();
  await assertCurrent();
  await save(permission.path, text, version);
  await assertCurrent();
  return { path: permission.path, replaced: true as const };
}
