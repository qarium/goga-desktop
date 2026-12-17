import { isPassiveClaudeSkillInvocation } from "./bundled-skill-reader";
import { nativeReadActivityArgument } from "./workspace-reader";
import path from "node:path";
import { constants, type BigIntStats } from "node:fs";
import { lstat, open, opendir, realpath } from "node:fs/promises";
import { gitFilePathSchema } from "../../shared/git-workspace";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { isAssistantActivitySkillId, type ClaudeFileActivityReason, type AssistantPermission } from "../../shared/assistant";
import type { AssistantTurnInteraction } from "./domain";
import type { AcpElicitationResult } from "./codex-elicitation";
import { nativeClaudeApprovalDetailBytes } from "./work-budget";
import { nativePatchReviewBytes } from "./opencode-patch-limits";
import { escapePatchText } from "./native-patch-display";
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

// A filename is an authority boundary; the file body is not a UI label.
// The existing ACP frame bound limits incoming tool data, while an existing
// file is read with a separate bounded, revision-checked snapshot.
const fileText = (v:unknown):v is string => typeof v==="string" &&
  !/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\p{Cs}]/u.test(v);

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

// The wire may use an absolute path for either an in-topic or an external
// file. Do not resolve an ambiguous "../..." or grant a different spelling.
function reviewPath(root: string, input: unknown): string | undefined {
  const local = relativePath(root, input);
  if (local) return local;
  if (visible(input,4096) && path.isAbsolute(input) && path.normalize(input) === input &&
      !/[\r\n\t\\]/.test(input) && gitFilePathSchema.safeParse(input.slice(1)).success) return input;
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
    line = escapePatchText(line);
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

async function observeNativeEditFile(root: string, filePath: string, allowMissingParents: boolean, signal?: AbortSignal) {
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
      // Native creation can make the parent directories. The trail pins
      // every existing ancestor and the depth of the first missing entry.
      if ((leaf || allowMissingParents) && error.code === "ENOENT") return undefined;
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
    if (!stat.isFile() || stat.nlink !== 1n || stat.size > BigInt(nativePatchReviewBytes) ||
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
      if (!fileText(text)) throw changedEdit();
      return { revision: [...trail, revision].join("/"), text };
    } finally { await file.close(); }
  }
  throw changedEdit();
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
      Buffer.byteLength(before) + occurrences * growth > nativePatchReviewBytes) throw changedEdit();
  // Deleting a whole line also removes the next LF, as the pinned native Edit does.
  const target = !newText && !oldText.endsWith("\n") && before.includes(oldText + "\n")
    ? oldText + "\n" : oldText;
  return replaceAll ? before.split(target).join(newText) : before.replace(target, () => newText);
}

/** Construct the displayed patch from the rooted disk snapshot, then
 * verify the same physical file (or absence) just before the ACP vote.
 * Goga observes these bytes but never writes them. */
export async function prepareClaudeNativeEditVote(
  root: string, requested: NativeFileRequest, secrets: readonly string[], signal?: AbortSignal,
  protectedRoots?: readonly string[],
) {
  let physicalRoot = root, relative = requested.path;
  if (path.isAbsolute(requested.path)) {
    // External previews are host reads. Apply the trusted launch's credential
    // exclusions BEFORE reading any baseline. Never accept paths from the UI.
    const key = (value:string) => value.normalize("NFD").toLowerCase();
    const target = key(requested.path);
    if (!protectedRoots?.length || reviewPath(root,requested.path) !== requested.path ||
        protectedRoots.some(dir => target === key(dir) || target.startsWith(key(dir) + "/"))) throw changedEdit();
    physicalRoot = path.parse(requested.path).root;
    relative = requested.path.slice(physicalRoot.length);
  }
  const allowMissingParents = !path.isAbsolute(requested.path) && (requested.kind === "write" || !requested.oldText);
  const observe = () => observeNativeEditFile(physicalRoot, relative, allowMissingParents, signal);
  const baseline = await observe();
  const assertCurrent = async () => {
    const latest = await observe();
    if (latest.revision !== baseline.revision || latest.text !== baseline.text) throw changedEdit();
  };
  const next = nativeEditPreview(baseline.text, requested);
  if (!fileText(next) || hasAssistantSecret(baseline.text ?? "", secrets) ||
      hasAssistantSecret(next, secrets) || hasAssistantSecret(requested.path, secrets)) throw changedEdit();
  // Auto needs the exact path for the editor veto and the same revision
  // check, not a human diff. Never present this path-only ticket to a person.
  const permission: Omit<AssistantPermission, "id" | "automatic"> = {
    label: "file.edit", path: requested.path, detail:requested.path, mutates: true, nativePatch: true,
  };
  const manual = () => {
    const detail = unifiedReview(requested.path, baseline.text, next);
    if (!detail || hasAssistantSecret(detail, secrets)) throw changedEdit();
    return {...permission,detail};
  };
  return { permission, manual, assertCurrent };
}

/** Eager human preview for callers that explicitly request a review. */
export async function prepareClaudeNativeEdit(...args:Parameters<typeof prepareClaudeNativeEditVote>) {
  const vote=await prepareClaudeNativeEditVote(...args);
  return {permission:vote.manual(),assertCurrent:vote.assertCurrent};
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
  reviewedShell = false,
  canOwnBackground = false,
  exactExternalRead = false,
): Review | undefined {
  if (!expectedSession || request.sessionId !== expectedSession) return;
  const call = request.toolCall;
  if (!identifier(call.toolCallId) || call.status !== "pending") return;
  const once = request.options.filter(option => option.kind === "allow_once");
  if (once.length !== 1 || !identifier(once[0].optionId)) return;
  const reviewed = { toolCallId: call.toolCallId, optionId: once[0].optionId };
  const name = call._meta?.[claudeAcpToolNameKey];
  if ((!plan || exactExternalRead && name === "Read" || name === "Skill" && isPassiveClaudeSkillInvocation(call.rawInput)) && typeof name === "string" && ["Read","Grep","Glob","Skill"].includes(name) && object(call.rawInput)) {
    // The input comes from the pinned ACP frame. Display the entire invocation,
    // including ranges, file filters, and skill arguments; never trust a title.
    const detail = JSON.stringify(call.rawInput, null, 2);
    if (visible(detail,nativeClaudeApprovalDetailBytes) && !hasAssistantSecret(detail,secrets))
      return {...reviewed, permission:{label:name.toLowerCase(),detail,mutates:false}};
  }
  if (name === "Bash" && call.kind === "execute" && only(call.rawInput,
      ["command", "description", "timeout", "run_in_background", "dangerouslyDisableSandbox", "allowed_domains"])) {
    const {command,timeout,run_in_background,dangerouslyDisableSandbox,allowed_domains} = call.rawInput;
    // Reviewed production sessions normalize Bash input in a mandatory
    // PreToolUse hook. Do not vote on a different, unnormalized request.
    if (reviewedShell && !plan && (dangerouslyDisableSandbox !== true || allowed_domains !== undefined)) return;
    if (allowed_domains !== undefined && (!Array.isArray(allowed_domains) ||
        !allowed_domains.every((d):d is string=>typeof d==="string" && visible(d,nativeClaudeApprovalDetailBytes) &&
          !/[\r\n\t]/u.test(d) && !hasAssistantSecret(d,secrets)))) return;
    if (typeof command !== "string" || !command.trim() ||
        (timeout !== undefined && (typeof timeout !== "number" || !Number.isFinite(timeout) || timeout < 0)) ||
        (run_in_background !== undefined && run_in_background !== false && !(canOwnBackground && run_in_background === true)) ||
        (dangerouslyDisableSandbox !== undefined && dangerouslyDisableSandbox !== false && !(reviewedShell && !plan && dangerouslyDisableSandbox === true))) return;
    const detail = "Working directory: " + JSON.stringify(root) + "\n\n" + command;
    // The vote covers the original ACP input, not the bounded history preview.
    if (Buffer.byteLength(detail) + (allowed_domains ? Buffer.byteLength(JSON.stringify(allowed_domains)) : 0) > nativeClaudeApprovalDetailBytes) {
      onFailure?.("bashReviewTooLarge");
      return;
    }
    if (command.includes("\r") || !visibleBashText(command,nativeClaudeApprovalDetailBytes)) {
      onFailure?.("bashReviewUnsafeText");
      return;
    }
    if (hasAssistantSecret(detail,secrets)) return;
    return { ...reviewed, permission: { label: "bash", detail, bashPreview: "command", mutates: !plan,
      ...(typeof timeout === "number" && {nativeBashTimeoutMs:timeout}),
      ...(allowed_domains !== undefined && {nativeBashAllowedDomains:[...allowed_domains]}),
      ...(run_in_background === true && {nativeBashBackground:true as const}), ...(dangerouslyDisableSandbox === true && {nativeBashUserScope:true as const}) } };
  }
  if (!plan && (name === "Edit" || name === "Write") && call.kind === "edit" &&
      object(call.rawInput) && call.content?.length === 1 && call.content[0].type === "diff") {
    const cell = call.content[0];
    const raw = call.rawInput;
    const file = reviewPath(root,cell.path);
    const rawPath = typeof raw.file_path === "string" ? raw.file_path : name === "Write" ? raw.path : undefined;
    if (!file || file !== reviewPath(root,rawPath) ||
        !gitFilePathSchema.safeParse(file.replace(/^\//,"")).success || hasAssistantSecret(file,secrets) ||
        !fileText(cell.newText) || hasAssistantSecret(cell.newText,secrets)) {
      onFailure?.("review-unavailable"); return;
    }
    if (name === "Edit") {
      if (!only(raw, ["file_path", "old_string", "new_string", "replace_all"]) ||
          !fileText(raw.old_string) || raw.old_string === raw.new_string ||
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
export function claudeNativeActivityArgument(name: string, root: string, raw: unknown, secrets: readonly string[], locations?:unknown) {
  if (name === "read") {
    // Prefer the native argument, even when its value cannot safely be shown.
    // A location is not the invocation if there are multiple possible files.
    if (object(raw) && Object.hasOwn(raw,"file_path"))
      return nativeReadActivityArgument(root,raw.file_path,secrets);
    if (!Array.isArray(locations) || locations.length !== 1 || !object(locations[0])) return;
    return nativeReadActivityArgument(root,locations[0].path,secrets);
  }
  if (!object(raw)) return;
  if (name === "skill") {
    const skill = raw.skill;
    if (!isAssistantActivitySkillId(skill) || hasAssistantSecret(skill,secrets)) return;
    return skill.replace(/^goga-desktop:/,"");
  }
  const value = name === "file.edit" ? fileActivityLocator(root,raw)?.path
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

/** ACP v1 sends the complete display output first, then a separate status
 * with terminal_exit. Only retain bounded, masked text for the matching call. */
export function claudeBashTerminalOutput(update: {toolCallId:string; _meta?:unknown}, secrets:readonly string[]) {
  const meta=object(update._meta) ? update._meta : undefined;
  const out=meta?.terminal_output;
  return object(out) && out.terminal_id === update.toolCallId && typeof out.data === "string"
    ? claudeNativeActivityResult(out.data,secrets) : undefined;
}

/** In the pinned ACP display-terminal extension an exit belongs to a tool
 * call, not to a command string. A null exit, interruption, or refusal is
 * not success; a command can also legitimately print "Exit code N". */
export function claudeBashTerminalResult(update: {
  toolCallId:string; status?:string|null; _meta?:unknown; rawOutput?:unknown; content?:unknown;
}, secrets: readonly string[], priorOutput?:string, nativeAir=false) {
  const meta = object(update._meta) ? update._meta : undefined;
  const call = update.toolCallId;
  const exit = meta?.terminal_exit;
  const matches = (entry:unknown): entry is Record<string,unknown> =>
    object(entry) && entry.terminal_id === call;
  const result = claudeBashTerminalOutput(update,secrets) ?? priorOutput ??
    claudeNativeActivityResult(update.rawOutput,secrets) ?? claudeNativeActivityResult(update.content,secrets);
  const code = matches(exit) && exit.signal == null ? exit.exit_code : undefined;
  if (nativeAir && update.status === "failed" && code===1) {
    // In AIR, 1 means only "tool failed" (even a refusal or cancellation).
    // The pinned CLI prepends the actual process status before user output.
    // Match its first header only, and only on the same failed terminal.
    const header=/^Exit code ([1-9]\d{0,2})(?:\r?\n|$)/u.exec(priorOutput??"");
    return {result,exitCode:header && Number(header[1])<=255 ? Number(header[1]) : undefined};
  }
  if (typeof code === "number" && Number.isInteger(code) && code >= 0 && code <= 255)
    return {result,exitCode:code};
  // The vendor may omit the number from its structured stderr for a failed
  // command, but still report it in the SDK-generated raw error header.
  // Never parse successful stdout or apply this fallback to another terminal.
  const header = update.status === "failed" && typeof update.rawOutput === "string" &&
    (exit === undefined || (matches(exit) && exit.signal == null)) &&
    /^Exit code ([1-9]\d{0,2})(?:\r?\n|$)/u.exec(update.rawOutput);
  return {result,exitCode:header && Number(header[1]) <= 255 ? Number(header[1]) : undefined};
}

/** Never retain arbitrary SDK errors: they can quote the submitted file contents. */
export function claudeNativeFileFailure(raw: unknown, content: unknown): ClaudeFileActivityReason {
  const error = typeof raw === "string" ? raw : Array.isArray(content) && content.length === 1 &&
    object(content[0]) && content[0].type === "content" && object(content[0].content) &&
    content[0].content.type === "text" ? content[0].content.text : undefined;
  if (typeof error !== "string") return "operation-failed";
  // The Messages error is bare text; the stock ACP adapter displays that
  // same error inside a Markdown fence. Classify, never persist either text.
  const message = error.slice(0,4096).replace(/^```\r?\n/,"").replace(/^<tool_use_error>/,"");
  if (/^(?:File has not been read yet|You must read the file before)/i.test(message)) return "file-unread";
  if (/^InputValidationError: Write failed due to the following issues?:\r?\n/.test(message)) {
    const missing=(field:"file_path"|"content")=>message.split(/\r?\n|<\/tool_use_error>/)
      .includes("The required parameter `"+field+"` is missing");
    const path=missing("file_path"), content=missing("content");
    if (path && content) return "missing-write-arguments";
    if (path) return "missing-file-path";
    if (content) return "missing-write-content";
  }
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
      if (!object(field) || !["string","array"].includes(String(field.type)) ||
          (custom !== undefined && (!object(custom) || custom.type !== "string")))
        throw invalid();
      const multiple = field.type === "array";
      const carrier = multiple ? field.items : field;
      if (!object(carrier)) throw invalid();
      // Claude ACP uses message for a single prompt and field.description
      // for grouped prompts. The field title is normally only a short header.
      const prompt = (ids.length === 1 ? raw.message : undefined) ?? field.description ?? field.title;
      const options = multiple ? carrier.anyOf ?? carrier.oneOf : carrier.oneOf;
      const choices = carrier.enum !== undefined ? carrier.enum : Array.isArray(options)
        ? options.map(item => object(item) && item.const === item.title ? item.const : undefined)
        : [];
      if (!Array.isArray(choices) || choices.some(value => !visible(value,120)) ||
          new Set(choices).size !== choices.length) throw invalid();
      const spec = parseAssistantQuestion({
        prompt,
        mode: multiple ? "multiple" : choices.length ? "single" : "text",
        allowCustom: custom !== undefined || !choices.length,
        options: choices.map((label,index) => {
          const option = Array.isArray(options) ? options[index] : undefined;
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
