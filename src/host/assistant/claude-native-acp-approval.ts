import path from "node:path";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { gitFilePathSchema } from "../../shared/git-workspace";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { isAssistantActivitySkillId, type ClaudeFileActivityReason, type AssistantPermission } from "../../shared/assistant";
import type { AssistantTurnInteraction } from "./domain";
import type { AcpElicitationResult } from "./codex-elicitation";
import { nativeClaudeApprovalDetailBytes } from "./work-budget";
import { nativePatchReviewBytes, nativePatchTextBytes } from "./opencode-patch-limits";
import { claudeAcpToolNameKey } from "./private-stream";
import { parseAssistantQuestion, parseAssistantQuestionAnswer } from "./question-input";
import { hasAssistantSecret, maskAssistantSecrets } from "./env-secret-values";

const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);
const only = (value: unknown, names: readonly string[]): value is Record<string, unknown> =>
  object(value) && Object.keys(value).every(name => names.includes(name));
const visible = (value: unknown, maximum: number): value is string =>
  typeof value === "string" &&
  Buffer.byteLength(value) <= maximum && !/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value);
// Node 24 / the bundled Electron support Unicode string properties. Do not
// whitelist U+200D in general: in a command it must belong to a complete,
// standardized emoji. The original command is never normalized or rewritten.
const emojiWithJoiner = new RegExp("\\p{RGI_Emoji_ZWJ_Sequence}", "gv");
const graphemes = new Intl.Segmenter(undefined,{granularity:"grapheme"});
const visibleBashText = (value: string, maximum: number): boolean =>
  value.includes("\u200D") ? Buffer.byteLength(value) <= maximum &&
    visible(value.replace(emojiWithJoiner,"x"),maximum) : visible(value,maximum);
function graphemePrefix(value: string, end: number): string {
  if (end >= value.length) return value;
  return value.slice(0,graphemes.segment(value).containing(end)?.index ?? end);
}
const identifier = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,160}$/u.test(value);

/** Keep native Plan semantics; Auto is decided by Desktop under default mode. */
export function claudeNativeConsentMode(plan?: boolean): "plan" | "default" {
  return plan ? "plan" : "default";
}

function relativePath(root: string, input: unknown): string | undefined {
  if (!visible(input, 4096) || !input.trim() || /[\r\n\t\\]/.test(input)) return;
  if (input !== path.normalize(input)) return;
  const file = path.isAbsolute(input) ? path.relative(root, input) : input;
  if (!file || file === "." || file === ".." || path.isAbsolute(file) ||
      file.split("/").some(segment => !segment || segment === ".." || segment === ".")) return;
  return file;
}

// Display only: never grant access or reveal an external directory in the receipt.
function fileActivityLocator(root: string, raw: unknown) {
  if (!object(raw) || (raw.file_path !== undefined && raw.path !== undefined && raw.file_path !== raw.path)) return;
  const input = raw.file_path ?? raw.path;
  if (!visible(input, 4096) || /[\r\n\t\\]/.test(input) || path.normalize(input) !== input) return;
  const relative = relativePath(root,input);
  if (relative !== undefined) return {path:relative, outside:false};
  const resolved = path.relative(root,path.resolve(root,input));
  if (resolved.startsWith("../") && gitFilePathSchema.safeParse(path.basename(input)).success)
    return {path:path.basename(input), outside:true};
}

function unifiedReview(file: string, before: string | null, after: string) {
  const lines = (text: string) => text.match(/[^\r\n]*(?:\r\n|\r|\n)|[^\r\n]+$/g) ?? [];
  const old = lines(before ?? ""), next = lines(after);
  let first = 0, tail = 0;
  while (first < old.length && first < next.length && old[first] === next[first]) first++;
  while (tail < old.length - first && tail < next.length - first &&
      old[old.length - tail - 1] === next[next.length - tail - 1]) tail++;
  const removed = old.slice(first,old.length-tail), added = next.slice(first,next.length-tail);
  const layout = (line: string) => {
    if (line.endsWith("\r\n")) return line.slice(0,-2) + "\\r\\n";
    if (line.endsWith("\r")) return line.slice(0,-1) + "\\r";
    if (line.endsWith("\n")) return line.slice(0,-1);
    return line + "\n\\ No newline at end of file";
  };
  const result = [
    JSON.stringify([file]), "",
    ...(before === null ? [] : ["Index: " + file, "==================================================================="]),
    "--- " + (before === null ? "/dev/null" : file), "+++ " + file,
    `@@ -${first + Number(removed.length > 0)},${removed.length} +${first + Number(added.length > 0)},${added.length} @@`,
    ...removed.map(line => "-" + layout(line)), ...added.map(line => "+" + layout(line)),
  ].join("\n") + "\n";
  return Buffer.byteLength(result) <= nativePatchReviewBytes && (removed.length || added.length) ? result : undefined;
}
type NativeFileRequest =
  | { kind: "edit"; path: string; oldText: string; newText: string; replaceAll: boolean }
  | { kind: "write"; path: string; newText: string };
const changedEdit = () => Error("The file shown in the Claude approval has changed or is unavailable");
const vnode = (s: BigIntStats) => `${s.dev}:${s.ino}`;
const fileRevision = (s: BigIntStats) =>
  `${vnode(s)}:${s.mode}:${s.nlink}:${s.size}:${s.mtimeNs}:${s.ctimeNs}`;

async function hasExactEntry(folder: string, name: string, signal?: AbortSignal) {
  // On case-insensitive volumes lstat("foo") can open "Foo". The preview
  // and draft veto must refer to the actual spelling of the same file.
  for await (const entry of await opendir(folder)) {
    signal?.throwIfAborted();
    if (entry.name === name) return true;
  }
  return false;
}

async function observeNativeEditFile(root: string, filePath: string, signal?: AbortSignal) {
  if (!gitFilePathSchema.safeParse(filePath).success) throw changedEdit();
  signal?.throwIfAborted();
  if (await realpath(root) !== root) throw changedEdit();
  const start = await lstat(root, { bigint: true });
  if (!start.isDirectory()) throw changedEdit();
  const trail = [vnode(start)];
  const parts = filePath.split("/");
  let folder = root;
  for (const [index, name] of parts.entries()) {
    signal?.throwIfAborted();
    const target = path.join(folder, name);
    const leaf = index === parts.length - 1;
    const stat = await lstat(target, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (leaf && error.code === "ENOENT") return undefined;
      throw error;
    });
    if (stat === undefined) return { revision: trail.join("/") + "/missing", text: null };
    if (stat.isSymbolicLink() || !await hasExactEntry(folder, name, signal)) throw changedEdit();
    if (!leaf) {
      if (!stat.isDirectory()) throw changedEdit();
      trail.push(vnode(stat));
      folder = target;
      continue;
    }
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(nativePatchTextBytes) ||
        await realpath(target) !== target) throw changedEdit();
    const file = await open(target, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const descriptor = await file.stat({ bigint: true });
      const revision = fileRevision(stat);
      if (!descriptor.isFile() || fileRevision(descriptor) !== revision) throw changedEdit();
      const bytes = Buffer.alloc(Number(stat.size) + 1);
      let count = 0;
      while (count < bytes.length) {
        signal?.throwIfAborted();
        const { bytesRead } = await file.read(bytes, count, bytes.length - count, count);
        if (!bytesRead) break;
        count += bytesRead;
      }
      if (BigInt(count) !== stat.size ||
          fileRevision(await file.stat({ bigint: true })) !== revision) throw changedEdit();
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes.subarray(0, count));
      if (!visible(text, nativePatchTextBytes)) throw changedEdit();
      return { revision: [...trail, revision].join("/"), text };
    } finally { await file.close(); }
  }
  throw changedEdit();
}

function checkNativeEditStillCurrent(
  root: string, path: string, baseline: Awaited<ReturnType<typeof observeNativeEditFile>>, signal?: AbortSignal,
) {
  return async () => {
    const latest = await observeNativeEditFile(root, path, signal);
    if (latest.revision !== baseline.revision || latest.text !== baseline.text) throw changedEdit();
  };
}

function nativeEditPreview(before: string | null, requested: NativeFileRequest) {
  const { newText } = requested;
  if (requested.kind === "write") return newText;
  const { oldText, replaceAll } = requested;
  // Pinned Claude exposes fragments rather than the entire file.
  // Only project literal, bounded replacements on an unambiguous UTF-8
  // baseline; the preview never changes the native arguments.
  if (before?.startsWith("\uFEFF") || before?.includes("\r") || oldText.includes("\r") || newText.includes("\r"))
    throw changedEdit();
  if (!oldText) {
    if (before !== null && before.trim() !== "") throw changedEdit();
    return newText;
  }
  if (before === null) throw changedEdit();
  const occurrences = before.split(oldText).length - 1;
  const growth = Math.max(0, Buffer.byteLength(newText) - Buffer.byteLength(oldText));
  if (!occurrences || (!replaceAll && occurrences !== 1) ||
      Buffer.byteLength(before) + occurrences * growth > nativePatchTextBytes) throw changedEdit();
  // Deleting a whole line also removes the next LF, as the pinned native Edit does.
  const target = !newText && !oldText.endsWith("\n") && before.includes(oldText + "\n")
    ? oldText + "\n" : oldText;
  return replaceAll ? before.split(target).join(newText) : before.replace(target, () => newText);
}

/** Construct the displayed patch from the rooted disk snapshot, then
 * verify the same physical file (or absence) just before the ACP vote.
 * Goga observes these bytes but never writes them. */
export async function prepareClaudeNativeEdit(
  root: string, requested: NativeFileRequest, secrets: readonly string[], signal?: AbortSignal,
) {
  const baseline = await observeNativeEditFile(root, requested.path, signal);
  const next = nativeEditPreview(baseline.text, requested);
  if (!visible(next, nativePatchTextBytes) || hasAssistantSecret(baseline.text ?? "", secrets) ||
      hasAssistantSecret(next, secrets) || hasAssistantSecret(requested.path, secrets)) throw changedEdit();
  const detail = unifiedReview(requested.path, baseline.text, next);
  if (!detail || hasAssistantSecret(detail, secrets)) throw changedEdit();
  const permission: Omit<AssistantPermission, "id" | "automatic"> = {
    label: "file.edit", path: requested.path, detail, mutates: true, nativePatch: true,
  };
  return { permission, assertCurrent: checkNativeEditStillCurrent(root, requested.path, baseline, signal) };
}

type Review = { toolCallId: string; optionId: string } & (
  | { permission: Omit<AssistantPermission, "id" | "automatic">; edit?: never }
  | { edit: NativeFileRequest; permission?: never }
);

/** Project the exact stock Claude request into a Desktop review. No tool
 * execution is available here; Desktop returns only the native one-time vote. */
export function claudeNativeWorkspaceReview(
  expectedSession: string,
  root: string,
  request: RequestPermissionRequest,
  plan: boolean,
  secrets: readonly string[],
  onFailure?: (reason: "bashReviewTooLarge" | "bashReviewUnsafeText" | ClaudeFileActivityReason) => void,
): Review | undefined {
  if (!expectedSession || request.sessionId !== expectedSession) return;
  const call = request.toolCall;
  if (!identifier(call.toolCallId) || call.status !== "pending") return;
  const once = request.options.filter(option => option.kind === "allow_once");
  if (once.length !== 1 || !identifier(once[0].optionId)) return;
  const reviewed = { toolCallId: call.toolCallId, optionId: once[0].optionId };
  const name = call._meta?.[claudeAcpToolNameKey];
  if (name === "Bash" && call.kind === "execute" && only(call.rawInput,
      ["command", "description", "timeout", "run_in_background", "dangerouslyDisableSandbox"])) {
    const {command,timeout,run_in_background,dangerouslyDisableSandbox} = call.rawInput;
    if (typeof command !== "string" || !command.trim() ||
        (timeout !== undefined && (!Number.isSafeInteger(timeout) || Number(timeout) < 1 || Number(timeout) > 600_000)) ||
        (run_in_background !== undefined && run_in_background !== false) ||
        (dangerouslyDisableSandbox !== undefined && dangerouslyDisableSandbox !== false)) return;
    const detail = "Working directory: " + JSON.stringify(root) + "\n\n" + command;
    // The vote covers the original ACP input, not the bounded history preview.
    if (Buffer.byteLength(detail) > nativeClaudeApprovalDetailBytes) {
      onFailure?.("bashReviewTooLarge");
      return;
    }
    if (command.includes("\r") || !visibleBashText(command,nativeClaudeApprovalDetailBytes)) {
      onFailure?.("bashReviewUnsafeText");
      return;
    }
    if (hasAssistantSecret(detail,secrets)) return;
    return { ...reviewed, permission: { label: "bash", detail, bashPreview: "command", mutates: !plan } };
  }
  if ((name === "Edit" || name === "Write") && call.kind === "edit" && fileActivityLocator(root,call.rawInput)?.outside) {
    onFailure?.("outside-workspace");
    return;
  }
  if (!plan && (name === "Edit" || name === "Write") && call.kind === "edit" &&
      object(call.rawInput) && call.content?.length === 1 && call.content[0].type === "diff") {
    const cell = call.content[0];
    const raw = call.rawInput;
    const file = relativePath(root,cell.path);
    const rawPath = typeof raw.file_path === "string" ? raw.file_path : name === "Write" ? raw.path : undefined;
    if (!file || file !== relativePath(root,rawPath) ||
        !gitFilePathSchema.safeParse(file).success || hasAssistantSecret(file,secrets) ||
        !visible(cell.newText,nativePatchTextBytes) || hasAssistantSecret(cell.newText,secrets)) {
      onFailure?.("review-unavailable"); return;
    }
    if (name === "Edit") {
      if (!only(raw, ["file_path", "old_string", "new_string", "replace_all"]) ||
          !visible(raw.old_string,nativePatchTextBytes) || raw.old_string === raw.new_string ||
          raw.old_string !== (cell.oldText ?? "") || raw.new_string !== cell.newText ||
          (raw.replace_all !== undefined && typeof raw.replace_all !== "boolean") ||
          hasAssistantSecret(raw.old_string,secrets)) {
        onFailure?.("review-unavailable"); return;
      }
      return { ...reviewed, edit: { kind: "edit", path: file, oldText: raw.old_string,
        newText: cell.newText, replaceAll: raw.replace_all === true } };
    }
    if (!only(raw, ["file_path", "path", "content", "file_text", "file_content"]) ||
        (raw.path !== undefined && raw.path !== rawPath) ||
        (raw.file_path !== undefined && raw.file_path !== rawPath) ||
        (raw.content ?? raw.file_text ?? raw.file_content) !== cell.newText ||
        [raw.content, raw.file_text, raw.file_content].some(value => value !== undefined && value !== cell.newText)) {
      onFailure?.("review-unavailable"); return;
    }
    // Stock ACP initially renders Write as a creation even if the file exists.
    // The rooted disk snapshot, never the wire's optimistic null, decides that.
    return { ...reviewed, edit: { kind: "write", path: file, newText: cell.newText } };
  }
  if (name === "Edit" || name === "Write") onFailure?.("review-unavailable");
}

const activity: Readonly<Record<string, string>> = {
  Bash:"bash", Read:"read", Glob:"glob", Grep:"grep", Skill:"skill",
  Edit:"file.edit", Write:"file.edit", WebSearch:"web_search", WebFetch:"web_fetch",
};
export function claudeNativeActivityName(value: unknown) {
  return typeof value === "string" && Object.hasOwn(activity,value) ? activity[value] : undefined;
}
export function claudeNativeActivityArgument(name: string, root: string, raw: unknown, secrets: readonly string[]) {
  if (!object(raw)) return;
  if (name === "skill") {
    const skill = raw.skill;
    if (!isAssistantActivitySkillId(skill) || hasAssistantSecret(skill,secrets)) return;
    return skill.replace(/^goga-desktop:/,"");
  }
  const value = name === "file.edit" ? fileActivityLocator(root,raw)?.path
    : name === "read" ? relativePath(root,raw.file_path)
    : name === "bash" ? raw.command
      : name === "web_search" ? raw.query : name === "web_fetch" ? raw.url
        : raw.pattern;
  if (name === "bash" && typeof value === "string") {
    // Only the activity projection may be redacted or shortened. Mask first,
    // including any secret spanning the end of the retained UTF-8 prefix.
    const masked = maskAssistantSecrets(value,secrets);
    const bytes = Buffer.from(masked);
    if (bytes.length <= 16_384) return visibleBashText(masked,16_384) ? masked : undefined;
    let end = 16_384 - Buffer.byteLength("…");
    while ((bytes[end] & 0xC0) === 0x80) end--;
    const preview = graphemePrefix(masked,bytes.toString("utf8",0,end).length) + "…";
    return visibleBashText(preview,16_384) && !hasAssistantSecret(preview,secrets) ? preview : undefined;
  }
  return visible(value,2048) && !hasAssistantSecret(value,secrets) ? value : undefined;
}
export function claudeNativeActivityResult(raw: unknown, secrets: readonly string[]) {
  const value = typeof raw === "string" ? raw : Array.isArray(raw)
    ? raw.flatMap(item => object(item) && item.type === "content" && object(item.content) &&
      item.content.type === "text" && typeof item.content.text === "string" ? [item.content.text] : []).join("\n")
    : "";
  if (!value) return;
  const masked = maskAssistantSecrets(value,secrets);
  const safe = graphemePrefix(masked,8192);
  return visibleBashText(safe,32 * 1024) ? safe : undefined;
}

/** Never retain arbitrary SDK errors: they can quote the submitted file contents. */
export function claudeNativeFileFailure(raw: unknown, content: unknown): ClaudeFileActivityReason {
  const error = typeof raw === "string" ? raw : Array.isArray(content) && content.length === 1 &&
    object(content[0]) && content[0].type === "content" && object(content[0].content) &&
    content[0].content.type === "text" ? content[0].content.text : undefined;
  if (typeof error !== "string") return "operation-failed";
  const message = error.slice(0,256).replace(/^<tool_use_error>/,"");
  if (/^(?:File has not been read yet|You must read the file before)/i.test(message)) return "file-unread";
  if (/^(?:InputValidationError|Input validation failed)/i.test(message)) return "invalid-input";
  if (/^Tool permission request failed:/i.test(message)) return "review-unavailable";
  return "operation-failed";
}

/** Adapt Claude's form extension to the existing question card; it never
 * returns a permission vote and does not accept arbitrary ACP form schemas. */
export function claudeNativeElicitation(
  ask: AssistantTurnInteraction["ask"],
  activeSession: () => string | undefined,
  secrets: readonly string[],
) {
  let busy = false;
  const handled = new Set<string>();
  return async (raw: unknown, signal?: AbortSignal): Promise<AcpElicitationResult> => {
    const invalid = () => Error("Question form unsupported");
    if (!object(raw) || raw.mode !== "form" || !identifier(raw.sessionId) || !identifier(raw.toolCallId) ||
        raw.sessionId !== activeSession() || busy || handled.has(raw.toolCallId) || handled.size >= 64 || signal?.aborted ||
        !object(raw.requestedSchema) || raw.requestedSchema.type !== "object" ||
        !object(raw.requestedSchema.properties) || hasAssistantSecret(JSON.stringify(raw),secrets))
      throw invalid();
    const session = raw.sessionId;
    const props = raw.requestedSchema.properties;
    const ids = Object.keys(props).filter(key => /^question_[0-9]{1,2}$/.test(key));
    if (!ids.length || ids.length > 4 ||
        Object.keys(props).some(key => !ids.includes(key) && !ids.some(id => key === id + "_custom")))
      throw invalid();
    const fields = ids.map(id => {
      const field = props[id], custom = props[id + "_custom"];
      if (!object(field) || !visible(field.title,600) || !["string","array"].includes(String(field.type)) ||
          (custom !== undefined && (!object(custom) || custom.type !== "string")))
        throw invalid();
      const multiple = field.type === "array";
      const carrier = multiple ? field.items : field;
      if (!object(carrier)) throw invalid();
      const choices = carrier.enum !== undefined ? carrier.enum : Array.isArray(carrier.oneOf)
        ? carrier.oneOf.map(item => object(item) && item.const === item.title ? item.const : undefined)
        : [];
      if (!Array.isArray(choices) || choices.some(value => !visible(value,120)) ||
          new Set(choices).size !== choices.length) throw invalid();
      const spec = parseAssistantQuestion({
        prompt: field.title,
        mode: multiple ? "multiple" : choices.length ? "single" : "text",
        allowCustom: custom !== undefined || !choices.length,
        options: choices.map((label,index) => {
          const option = Array.isArray(carrier.oneOf) ? carrier.oneOf[index] : undefined;
          const description = object(option) && visible(option.description,240) ? option.description : undefined;
          return {id:"option-" + (index + 1),label,...(description && {description})};
        }),
      });
      return {id, spec, choices, custom: custom !== undefined};
    });
    busy = true;
    handled.add(raw.toolCallId);
    try {
      const content: Record<string,string|string[]> = {};
      for (const field of fields) {
        if (signal?.aborted || activeSession() !== session) return {action:"cancel"};
        const answer = await ask(field.spec,signal);
        if (signal?.aborted || activeSession() !== session || answer.action === "cancel") return {action:"cancel"};
        const parsed = parseAssistantQuestionAnswer(field.spec,answer);
        if (parsed.action === "decline") return {action:"decline"};
        if (parsed.text !== undefined) {
          if (hasAssistantSecret(parsed.text,secrets)) return {action:"decline"};
          content[field.custom ? field.id + "_custom" : field.id] = parsed.text;
        } else {
          const values = (parsed.optionIds ?? []).map(id => field.choices[Number(id.slice(7))-1] as string);
          content[field.id] = field.spec.mode === "multiple" ? values : values[0];
        }
      }
      return {action:"accept",content};
    } finally { busy = false; }
  };
}
