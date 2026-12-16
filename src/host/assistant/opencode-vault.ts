import { assistantScreenContextSchema } from "../../shared/assistant-screen";
import { isAssistantGitContext } from "../../shared/assistant-git-context";
import { protectedAssistantGitContext } from "./git-context-evidence";
import { openCodeDiagnosticsReceipt, openCodeDiagnosticsTool } from "./opencode-responses";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { z } from "zod";
import { ASSISTANT_WORKSPACE_TOOL_NAMES, isAssistantSkillId, isAssistantWorkspaceToolName } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { isProjectPipelineName } from "../../shared/project-documents";
import {
  TERMINAL_COMMAND_BYTES, TERMINAL_EXCERPT_BYTES, TERMINAL_EXCERPT_LINES,
  TERMINAL_SELECTION_CHARS, TERMINAL_SELECTION_LINES,
} from "../../shared/terminal-screen";
import {
  PrivateFileError,
  TerminalPrivateFile,
} from "../terminal-private-file";
import type { TerminalPresetCrypto } from "../terminal-preset-store";
import { nativeOpenCodeIssueSchema, openCodeOutcomeSchema } from "./opencode-issue";
import type {
  OpenCodeFlight,
  OpenCodeInterruptedMessage,
  OpenCodeSnapshotStore,
} from "./opencode-native-replies";
import { isAssistantWorkspacePath, safeWorkspaceToolArgument } from "./workspace-reader";
import { hasKnownAssistantCredential, scrub } from "./redaction";
import { openCodeWaitingQuestionSchema, recordStockAnswer } from "./opencode-stock-question";
import { openCodeCheckpointBytes } from "./opencode-snapshot";

const chatBytes = 1024 * 1024;
const maxTextBytes = 120_000;
// A reset may temporarily hold the old composer and the newly typed draft.
// Reserve at most one escaped composer plus metadata in the encrypted record.
const resetExtraBytes = 6 * maxTextBytes + 4096;
const evidenceBytes = 192 * 1024;
// A durable user intent must leave room for bounded execution evidence plus
// an interruption marker. Do not start a tool turn that cannot be settled.
const userIntentBytes = chatBytes - evidenceBytes - 4096;
export const maxNativeProfileBytes = openCodeCheckpointBytes;
const base64Size = (bytes: number) => Math.ceil(bytes / 3) * 4;
const payloadBytes =
  chatBytes + resetExtraBytes + evidenceBytes + 6 * maxTextBytes +
  2 * base64Size(maxNativeProfileBytes) + 4096;
// Match outer's ciphertext bound and JSON overhead (including escaping the
// protected key). Do not apply the smaller settings-file limit to checkpoints.
const sealedRecordBytes = base64Size(payloadBytes) + 6 * 16_384 + 1024;
const storageKeyPattern = /^[0-9a-f]{64}$/;
const identifier = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/);
const phaseKey = z.string().uuid();
const diagnosticRef = z.uuidv4();
const text = z.string().refine((value) => Buffer.byteLength(value) <= maxTextBytes);
const executionReceipt=z.strictObject({execution:z.enum(["succeeded","failed","interrupted"]),text});
const desktopError = z.strictObject({
  kind: z.literal("desktop-error"),
  title: z.string().min(1).max(512),
  text: z.string().min(1).refine(value =>
    Buffer.byteLength(value) <= 12 * 1024 && !value.includes("\0") && !hasKnownAssistantCredential(value)),
});
const backgroundTaskSchema=z.strictObject({
  id:z.uuidv4(),state:z.enum(["running","completed","failed","cancelled","unknown"]),
  exitCode:z.number().int().optional(),output:z.string().refine(s=>Buffer.byteLength(s)<=2048).optional(),truncated:z.literal(true).optional(),
});
const toolEvidence = z
  .array(
    z.strictObject({
      id: z.number().int().min(1).max(100),
      name: z.enum(["shell", "websearch", "patch", "webfetch", "skill", openCodeDiagnosticsTool, ...ASSISTANT_WORKSPACE_TOOL_NAMES]),
      state: z.enum(["running", "completed", "failed", "cancelled", "unknown"]),
      argument: z.string().max(16_384).optional(),
      receipt: z.string().max(16_384).optional(),
      background:backgroundTaskSchema.optional(),
    }).refine((tool) => {
      if(tool.background && tool.name!=="shell") return false;
      if (isAssistantWorkspaceToolName(tool.name))
        return tool.receipt === undefined && (tool.argument === undefined ||
          safeWorkspaceToolArgument(tool.name, tool.argument) !== undefined) &&
          (tool.state === "completed" || tool.state === "failed" || tool.state === "cancelled" || tool.state === "unknown");
      if (tool.name === "skill")
        return isAssistantSkillId(tool.argument) && tool.receipt === undefined &&
          (tool.state === "completed" || tool.state === "failed" || tool.state === "cancelled" || tool.state === "unknown");
      return tool.name !== openCodeDiagnosticsTool ||
        (tool.state === "completed" && tool.argument === undefined && tool.receipt === openCodeDiagnosticsReceipt);
    }),
  )
  .max(100)
  .refine((rows) => new Set(rows.map((row) => row.id)).size === rows.length);
/** Desktop records the exact reviewed locator shape; no buffer or extra fields. */
export const openCodeNativeSourceSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("pipeline-catalog") }),
  z.strictObject({
    kind: z.literal("pipeline-file"),
    path: z.string().max(512).refine((value) =>
      isProjectPipelineName(/^\.goga\/pipelines\/([^/]+)\.yml$/.exec(value)?.[1]) &&
      isAssistantWorkspacePath(value) && !hasKnownAssistantCredential(value.normalize("NFKC"))),
  }),
]);
const unsupportedText = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\p{Cs}\uFFFD]/u;
const privateFragmentFields =
  /\b(?:[\w.-]*(?:access[_-]?key|credential)[\w.-]*|authorization|proxy-authorization|cookie|set-cookie)["']?[ \t]*[:=][ \t]*[^\r\n \t]/i;
function shareableFragment(value: string) {
  if (value.length > 16_000 || !value.trim() || unsupportedText.test(value)) return false;
  const normalized = value.normalize("NFKC");
  // Accept exact renderer placeholders, not a raw assignment or a value
  // hidden after the placeholder. Scrubbing must already be idempotent.
  const probe = normalized.replace(
    /\b[\w.-]+["']?[ \t]*[:=][ \t]*(?:(?:Bearer|Basic)[ \t]+)?\[redacted\](?=[ \t]*(?:$|[\r\n,}]))/gi,
    "[redacted]",
  );
  return scrub(value) === value && scrub(normalized) === normalized &&
    !hasKnownAssistantCredential(probe) && !privateFragmentFields.test(probe);
}
const workspaceFile = z.strictObject({
  kind: z.literal("workspace-file"),
  path: z.string().max(512).refine(value =>
    isAssistantWorkspacePath(value) && !hasKnownAssistantCredential(value.normalize("NFKC"))),
});
const snippetTitle = z.string().max(512).refine(value =>
  !/[\r\n\t\u2028\u2029]/.test(value) && Buffer.byteLength(value) <= 512 && shareableFragment(value));
const fragment = z.strictObject({
  kind: z.literal("fragment"),
  title: snippetTitle,
  text: z.string().max(16_000).refine(shareableFragment),
});
const terminalOutputBase = z.strictObject({
  kind: z.literal("terminal-output"),
  title: snippetTitle,
  truncated: z.literal(true).optional(),
});
const terminalCommandOutput = terminalOutputBase.extend({
  command: z.string().max(TERMINAL_COMMAND_BYTES)
    .refine(value => Buffer.byteLength(value) <= TERMINAL_COMMAND_BYTES && shareableFragment(value)),
  output: z.string().max(TERMINAL_EXCERPT_BYTES).refine(value =>
    value === "" || (Buffer.byteLength(value) <= TERMINAL_EXCERPT_BYTES &&
      value.split("\n").length <= TERMINAL_EXCERPT_LINES && shareableFragment(value))),
});
const terminalOutput = z.union([
  terminalCommandOutput.extend({ exitCode: z.number().int().min(0).max(255) }),
  terminalCommandOutput.extend({ running: z.literal(true) }),
  terminalOutputBase.extend({
    output: z.string().max(TERMINAL_SELECTION_CHARS)
      .refine(value => value.split("\n").length <= TERMINAL_SELECTION_LINES && shareableFragment(value)),
  }),
]);
export const openCodeNativeContextSchema = z.array(z.union([
  z.strictObject({ kind: z.literal("workflow-catalog") }), z.strictObject({ kind: z.literal("profile-catalog") }),
  openCodeNativeSourceSchema, workspaceFile, fragment, terminalOutput, protectedAssistantGitContext,
])).min(1).max(16).refine(items => {
  const seen = new Set<string>();
  let fragments = 0, fragmentBytes = 0;
  for (const item of items) {
    const id = item.kind === "fragment" ? JSON.stringify([item.kind, item.title, item.text])
      : isAssistantGitContext(item) ? "git-changes"
      : !("path" in item)
        ? item.kind : JSON.stringify(["file", item.path.normalize("NFC")]);
    if (seen.has(id)) return false;
    seen.add(id);
    if (item.kind === "fragment" || item.kind === "terminal-output") {
      const bytes = item.kind === "fragment" ? Buffer.byteLength(item.text)
        : ("command" in item ? Buffer.byteLength(item.command) : 0) + Buffer.byteLength(item.output);
      if (++fragments > 12 || (fragmentBytes += bytes) > 16_000) return false;
    }
  }
  return true;
});
export const openCodeFollowUpsSchema=z.array(z.strictObject({
  id:identifier,text,screenContext:assistantScreenContextSchema.optional(),sentContext:openCodeNativeContextSchema.optional(),attachments:z.tuple([desktopError]).optional(),
  delivery:z.enum(["waiting","notDelivered","unknown"]).optional(),
})).refine(items=>new Set(items.map(item=>item.id)).size===items.length);
const assistantText = z
  .strictObject({
    role: z.enum(["user", "assistant"]),
    text,
    attachments: z.tuple([desktopError]).optional(),
    sentContext: openCodeNativeContextSchema.optional(),
    screenContext: assistantScreenContextSchema.optional(),
    followUps:openCodeFollowUpsSchema.optional(),
    nativeInterruption: z
      .enum(["stopped", "disconnected", "interrupted"])
      .optional(),
    nativeFailure: z
      .enum(["refresh", "account", "startup", "notSent"])
      .optional(),
    nativeIssue: nativeOpenCodeIssueSchema.optional(),
    openCodeOutcome: openCodeOutcomeSchema.optional(),
    toolActivity: toolEvidence.optional(),
    questionExchanges: z.array(z.strictObject({
      context:z.string().max(16_384),prompt:z.string().min(1).max(600),answer:z.string().max(1500).optional(),
    })).max(1).optional(),
  })
  .refine(
    (message) =>
      ((!message.nativeInterruption && !message.nativeFailure) || message.role === "assistant") &&
      (!message.openCodeOutcome || (message.role==="assistant" && !message.nativeFailure &&
        !message.questionExchanges && (message.openCodeOutcome.history==="saved" ? !message.nativeInterruption :
          message.nativeInterruption==="disconnected" || message.nativeInterruption==="interrupted"))) &&
      (!message.nativeIssue || (message.role === "assistant" &&
        message.nativeInterruption === "disconnected" && !message.nativeFailure)) &&
      ((!message.attachments && !message.sentContext && !message.followUps && !message.screenContext) || message.role === "user") &&
      (!message.questionExchanges || message.role === "assistant"),
  );
const prepared = z.strictObject({
  screenContext: assistantScreenContextSchema.optional(),
  id: phaseKey,
  selectedFile: z
    .string()
    .max(512)
    .refine((value) => isAssistantWorkspacePath(value))
    .optional(),
  nativeSource: openCodeNativeSourceSchema.optional(),
  nativeContext: openCodeNativeContextSchema.optional(),
  failed: z.literal(true).optional(),
  noRetry: z.literal(true).optional(),
  diagnosticRef: diagnosticRef.optional(),
  plan: z.literal(true).optional(),
  autonomous: z.literal(true).optional(),
}).refine((intent) => Number(intent.nativeSource !== undefined) +
  Number(intent.nativeContext !== undefined) + Number(intent.selectedFile !== undefined) <= 1 &&
  (intent.diagnosticRef === undefined || (intent.noRetry === true &&
    intent.selectedFile === undefined && intent.nativeSource === undefined && intent.nativeContext === undefined)));
function preDispatchMarker(message: z.infer<typeof assistantText> | undefined) {
  return (
    message?.role === "assistant" &&
    !message.toolActivity &&
    (message.nativeFailure
      ? !message.nativeInterruption
      : message.nativeInterruption === "stopped")
  );
}
const composer = z
  .object({
    question: text,
    intent: z.string().max(256),
    attachments: z.tuple([]),
    locale: z.enum(["en", "ru"]).optional(),
  })
  .strict();
const view = z
  .object({
    version: z.literal(1),
    generation: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    sessionId: identifier.optional(),
    diagnosticLane: z.strictObject({ref:diagnosticRef,sessionId:identifier}).optional(),
    interrupted: z.boolean(),
    prepared: prepared.optional(),
    waitingQuestion: openCodeWaitingQuestionSchema.optional(),
    messages: z.array(assistantText).max(2000),
    composer: composer.optional(),
    reset: z.strictObject({
      token: phaseKey,
      expiresAt: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      nextComposer: composer.optional(),
    }).optional(),
  })
  .strict()
  .refine((snapshot) => {
    const intent = snapshot.prepared;
    const waiting = snapshot.waitingQuestion;
    const lane = snapshot.diagnosticLane;
    if (lane && (lane.sessionId === snapshot.sessionId || (!snapshot.interrupted && !waiting) ||
        (waiting && waiting.diagnosticRef !== lane.ref))) return false;
    if (waiting && (!(lane?.sessionId ?? snapshot.sessionId) || intent ||
        (snapshot.interrupted && !waiting.claimed) ||
        waiting.messageIndex !== snapshot.messages.length - 1 ||
        snapshot.messages[waiting.messageIndex]?.role !== "assistant")) return false;
    if (snapshot.reset && (snapshot.interrupted || !snapshot.messages.length ||
        (intent && !intent.failed))) return false;
    if (intent) {
      const unsent = snapshot.messages.at(intent.failed ? -2 : -1);
      if (snapshot.interrupted || (unsent?.screenContext !== undefined && !same(unsent.screenContext,intent.screenContext)) || (unsent?.sentContext !== undefined && (intent.noRetry ||
        !same(unsent.sentContext, intent.nativeContext ?? (intent.nativeSource && [intent.nativeSource])))))
        return false;
      if (intent.failed)
        return (
          snapshot.messages.at(-2)?.role === "user" &&
          preDispatchMarker(snapshot.messages.at(-1))
        );
      return snapshot.messages.at(-1)?.role === "user";
    }
    return (
      Boolean(lane?.sessionId ?? snapshot.sessionId) ||
      (!snapshot.interrupted &&
        (snapshot.messages.length === 0 || snapshot.messages.at(-1)?.role === "assistant"))
    );
  });
const nativeProfile = z.strictObject({
  sessionId: identifier,
  bytes: z.string().min(4).max(base64Size(maxNativeProfileBytes)),
  state: z.enum(["staged", "committed"]),
});
const record = z
  .object({
    chat: view.optional(),
    phase: phaseKey.optional(),
    evidence: toolEvidence.optional(),
    execution: executionReceipt.optional(),
    profile: nativeProfile.optional(),
    diagnosticProfile: nativeProfile.optional(),
    forgotten: identifier.optional(),
  })
  .strict();
const outer = z
  .object({
    version: z.literal(1),
    protectedKey: z.string().min(1).max(16_384),
    nonce: z.string().length(16),
    tag: z.string().length(24),
    ciphertext: z.string().min(4).max(base64Size(payloadBytes)),
  })
  .strict();

type RecordState = z.infer<typeof record>;
type View = z.infer<typeof view>;
type Stored = z.infer<typeof outer>;
const invalid = () => new PrivateFileError(t("assistantHost.invalid"));
const changed = () => new PrivateFileError(t("assistantHost.changed"));
const unavailable = () => new PrivateFileError(t("assistantHost.unavailable"));

/** Same certified scope/account/connection identity used by the native chat
 * manager. Caller must get each component from Main, never the renderer. */
export function openCodeStorageKey(
  owner: string,
  principal: string,
  connection: string,
) {
  for (const part of [owner, principal, connection])
    if (
      typeof part !== "string" ||
      !part ||
      Buffer.byteLength(part) > 16_384 ||
      /[\x00-\x1f\x7f]/.test(part)
    )
      throw invalid();
  return createHash("sha256")
    .update(
      JSON.stringify(["native-opencode-v1", owner, principal, connection]),
    )
    .digest("hex");
}
function aad(key: string) {
  return Buffer.from("goga-desktop:opencode-vault:1:" + key, "utf8");
}
function checkBytes(encoded: string, max: number, required?: number): Buffer {
  if (encoded.length > base64Size(max)) throw invalid();
  const bytes = Buffer.from(encoded, "base64");
  if (
    !bytes.length ||
    bytes.length > max ||
    (required !== undefined && bytes.length !== required) ||
    bytes.toString("base64") !== encoded
  )
    throw invalid();
  return bytes;
}
function parseView(input: unknown) {
  const parsed = view.safeParse(input);
  if (!parsed.success) throw invalid();
  const { reset, ...previous } = parsed.data;
  if (Buffer.byteLength(JSON.stringify(previous)) > chatBytes ||
      (reset &&
        (Buffer.byteLength(JSON.stringify(reset)) > resetExtraBytes ||
          Buffer.byteLength(JSON.stringify({
            ...previous, composer: reset.nextComposer ?? previous.composer,
          })) > chatBytes)))
    throw invalid();
  return parsed.data;
}
function decodeRecord(
  raw: string | undefined,
  key: string,
  crypto: TerminalPresetCrypto,
) {
  if (raw === undefined) return { state: {} as RecordState, proof: undefined };
  let envelope: Stored;
  try {
    envelope = outer.parse(JSON.parse(raw));
  } catch {
    throw invalid();
  }
  let opened: string;
  try {
    opened = crypto.open(envelope.protectedKey);
  } catch {
    throw unavailable();
  }
  const proof = checkBytes(opened, 32, 32);
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      proof,
      checkBytes(envelope.nonce, 12, 12),
    );
    decipher.setAAD(aad(key));
    decipher.setAuthTag(checkBytes(envelope.tag, 16, 16));
    const ciphertext = checkBytes(envelope.ciphertext, payloadBytes);
    const text = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]).toString("utf8");
    const decoded = record.parse(JSON.parse(text));
    if (decoded.chat) parseView(decoded.chat);
    for (const profile of [decoded.profile, decoded.diagnosticProfile])
      if (profile) checkBytes(profile.bytes, maxNativeProfileBytes);
    if (decoded.diagnosticProfile &&
        decoded.chat?.diagnosticLane?.sessionId !== decoded.diagnosticProfile.sessionId)
      throw invalid();
    if (decoded.chat?.diagnosticLane && !decoded.chat.interrupted && !decoded.forgotten &&
        decoded.diagnosticProfile?.state !== "committed")
      throw invalid();
    return {
      state: decoded,
      proof: { protectedKey: envelope.protectedKey, key: proof },
    };
  } catch {
    proof.fill(0);
    throw invalid();
  }
}
function encodeRecord(
  state: RecordState,
  key: string,
  secret: Buffer,
  protectedKey: string,
) {
  const plain = Buffer.from(JSON.stringify(state), "utf8");
  try {
    if (plain.length > payloadBytes) throw invalid();
    const nonce = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", secret, nonce);
    cipher.setAAD(aad(key));
    const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
    return {
      version: 1,
      protectedKey,
      nonce: nonce.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      ciphertext: ciphertext.toString("base64"),
    } satisfies Stored;
  } finally {
    plain.fill(0);
  }
}
const same = (left: unknown, right: unknown) =>
  JSON.stringify(left) === JSON.stringify(right);
const appends = (before: View, next: View, role: "user" | "assistant") =>
  next.messages.length === before.messages.length + 1 &&
  next.messages.at(-1)?.role === role &&
  same(next.messages.slice(0, -1), before.messages);

/** Project only the prepared user's exact context, or live Git at the
 * dispatch fence after the worker has checked the protected values. */
function preservesPreparedMessage(before: View, messages: View["messages"], dispatching: boolean) {
  if (same(before.messages, messages)) return true; // Older stored rows need no synthesis.
  const staged = before.prepared;
  const final = messages.at(-1);
  if (!staged || final?.role !== "user" || !final.sentContext) return false;
  const { sentContext, ...user } = final;
  const expected = staged.nativeContext ?? (staged.nativeSource && [staged.nativeSource]);
  const liveGit = dispatching && staged.noRetry && !staged.diagnosticRef && !expected &&
    staged.selectedFile === undefined && sentContext.some(isAssistantGitContext);
  return (liveGit || (!staged.noRetry && same(sentContext, expected))) &&
    same(before.messages, [...messages.slice(0, -1), user]);
}

type Staged = { phase: string; sessionId: string; bytes: string };
const committed = ({ sessionId, bytes }: Staged) => ({ sessionId, bytes, state: "committed" as const });
function assertFlight(state: RecordState, flight: OpenCodeFlight) {
  const prior = state.chat;
  if (
    !prior?.interrupted ||
    prior.sessionId !== flight.sessionId ||
    prior.generation !== flight.generation ||
    prior.messages.length !== flight.messageCount
  )
    throw changed();
  return prior;
}
function mergeEvidence(
  before: z.infer<typeof toolEvidence> = [],
  next: z.infer<typeof toolEvidence> = [],
) {
  const seen = new Map(before.map((row) => [row.id, row]));
  for (const row of next) {
    if (row.state === "running") throw changed();
    const old = seen.get(row.id);
    if (old && (old.name !== row.name || old.argument !== row.argument))
      throw changed();
    if (!old || old.state === "unknown") seen.set(row.id, row);
    else if (row.state !== "unknown" && !same(old, row)) throw changed();
  }
  return [...seen.values()].sort((a, b) => a.id - b.id);
}
/** Upgrade encrypted state from the retired diagnostic session. Do not load
 * its SDK image or answer a parked form. The ordinary session and chat stay. */
function retireLegacyDiagnosis(state: RecordState): RecordState {
  const { chat } = state;
  if (!chat) return state;
  if (!chat.diagnosticLane && !chat.waitingQuestion?.diagnosticRef) {
    if (!chat.prepared?.diagnosticRef) return state;
    const { diagnosticRef: _ref, ...prepared } = chat.prepared;
    return { ...state, chat: { ...chat, prepared } };
  }
  const { diagnosticLane: _lane, waitingQuestion: _question, sessionId: _session, ...normal } = chat;
  if (state.forgotten) {
    // Clear had already been claimed. Do not revive it while migrating.
    return {chat:parseView({version:1,generation:chat.generation + 1,interrupted:false,messages:[]})};
  }
  const profile = state.profile?.state === "committed" ? state.profile : undefined;
  const tools = mergeEvidence(state.evidence);
  const notice = {
    role:"assistant" as const, text:"", nativeInterruption:"interrupted" as const,
    ...(tools.length > 0 && { toolActivity:tools }),
  };
  return { ...(profile && {profile}), chat:parseView({
    ...normal, ...(profile && {sessionId:profile.sessionId}), interrupted:false,
    messages:chat.messages.length < 2000 ? [...chat.messages,notice] : chat.messages,
  }) };
}
function resettableChat(state: RecordState, generation: number) {
  const prior = state.chat;
  if (!prior || prior.generation !== generation || !Number.isSafeInteger(generation + 1) ||
      prior.reset || !prior.messages.length || prior.interrupted ||
      (prior.prepared && !prior.prepared.failed) || state.forgotten || state.phase || state.evidence)
    throw changed();
  return prior;
}
function advance(
  state: RecordState,
  next: View,
  staged: Staged | undefined,
): RecordState {
  const prior: View = state.chat ?? {
    version: 1,
    generation: 0,
    interrupted: false,
    messages: [],
  };
  if (prior.reset) {
    if (next.generation !== prior.generation ||
        state.forgotten || state.phase || state.evidence)
      throw changed();
    if (next.reset) {
      // The only editable state in the reservation is the new composer.
      const amended = {
        ...prior,
        reset: { ...prior.reset, nextComposer: next.reset.nextComposer },
      };
      if (!same(next, amended)) throw changed();
      return { ...state, chat: next };
    }
    const { reset, ...previous } = prior;
    const composer = reset.nextComposer ?? previous.composer;
    const cleared = {
      version: 1, generation: prior.generation, interrupted: false,
      messages: [], composer,
    };
    // Clear replaces both the history and the old SQLite image in one seal.
    if (same(next, cleared)) return { chat: next };
    if (!same(next, { ...previous, composer })) throw changed();
    return { ...state, chat: next };
  }
  if (next.reset) {
    const previous = resettableChat(state, next.generation - 1);
    if (next.reset.nextComposer !== undefined ||
        !same({ ...next, reset: undefined }, { ...previous, generation: next.generation }))
      throw changed();
    // The existing checkpoint stays encrypted but cannot be opened until Undo.
    return { ...state, chat: next };
  }
  if (next.generation === prior.generation + 1) {
    if (
      next.sessionId ||
      next.interrupted ||
      next.prepared ||
      next.messages.length ||
      next.composer ||
      (prior.sessionId && state.forgotten !== prior.sessionId)
    )
      throw changed();
    return { chat: next };
  }
  if (
    next.generation !== prior.generation ||
    state.forgotten ||
    (prior.sessionId !== undefined && next.sessionId !== prior.sessionId)
  )
    throw changed();

  if (!prior.interrupted && next.interrupted) {
    const resumesQuestion = !!prior.waitingQuestion?.claimed &&
      same(prior.waitingQuestion,next.waitingQuestion) && same(prior.messages,next.messages);
    if (
      !next.sessionId ||
      (prior.waitingQuestion ? !resumesQuestion : next.waitingQuestion || (prior.prepared
        ? prior.prepared.failed || !preservesPreparedMessage(prior, next.messages, true)
        : !appends(prior, next, "user") || next.messages.at(-1)?.sentContext)) ||
      next.messages.at(-1)?.nativeInterruption ||
      next.messages.at(-1)?.nativeFailure
    )
      throw changed();
    if (Buffer.byteLength(JSON.stringify(next)) > userIntentBytes)
      throw invalid();
    return { ...state, chat: next, phase: randomUUID() };
  }
  // Only append a follow-up or settle exactly one admission receipt. Never
  // allow transcript rewrites via a delivery transition.
  if (prior.interrupted && next.interrupted && state.phase) {
    const index=prior.messages.map(m=>m.role).lastIndexOf("user");
    const before=prior.messages[index], after=next.messages[index], added=after?.followUps?.at(-1);
    if(before && added && (added.delivery===undefined || added.delivery==="waiting") && !before.followUps?.some(item=>item.id===added.id) &&
       Buffer.byteLength(JSON.stringify(next))<=userIntentBytes &&
       same(next,{...prior,messages:prior.messages.map((m,i)=>i===index
         ? {...m,followUps:[...(m.followUps??[]),added]} : m)}))
      return {...state,chat:next};
    const rows=before?.followUps;
    if(rows && after?.followUps?.length===rows.length) {
      const j=rows.findIndex((r,n)=>!same(r,after.followUps![n]));
      const replacement=after.followUps[j], original=rows[j];
      if(original?.delivery==="waiting" && replacement && replacement.delivery!=="waiting") {
        const {delivery: _old,...fields}=original;
        if(same(replacement,{...fields,...(replacement.delivery&&{delivery:replacement.delivery})}) &&
           same(next,{...prior,messages:prior.messages.map((m,n)=>n===index?
             {...m,followUps:rows.map((r,k)=>k===j?replacement:r)}:m)})) return {...state,chat:next};
      }
    }
  }
  if (prior.interrupted && !next.interrupted) {
    const ending=next.messages.at(-1);
    if (
      !state.phase ||
      next.prepared ||
      !appends(prior, next, "assistant") ||
      next.messages.at(-1)?.nativeInterruption ||
      next.messages.at(-1)?.nativeFailure ||
      // A committed DB and the SDK's execution receipt are independent
      // facts. Neither can turn a failed execution into a completed reply.
      (state.execution || ending?.openCodeOutcome) &&
        (state.execution?.execution!=="succeeded" || ending?.openCodeOutcome?.history!=="saved" ||
          ending.text!==state.execution.text || !!next.waitingQuestion)
    )
      throw changed();
    const parked = next.waitingQuestion;
    if (parked && (parked.answer || parked.claimed ||
        parked.formId === prior.waitingQuestion?.formId ||
        prior.waitingQuestion?.effects.some(effect=>!parked.effects.includes(effect)) ||
        (prior.waitingQuestion?.plan && !parked.plan))) throw changed();
    if (state.phase !== staged?.phase || staged.sessionId !== next.sessionId) throw changed();
    // Tool receipts may catch up while the native image is being captured.
    // Keep the strongest observation per call, including absent/unknown
    // projections. Conflicting terminal receipts still fail closed.
    const tools = mergeEvidence(state.evidence, ending?.toolActivity);
    if (!parked && tools.some(row => row.state === "unknown") && state.execution?.execution !== "succeeded")
      throw changed();
    const chat = same(tools, ending?.toolActivity ?? []) ? next : parseView({
      ...next, messages: [...next.messages.slice(0,-1), {...ending, toolActivity:tools}],
    });
    return { chat, profile: committed(staged) };
  }
  if (!same(prior.waitingQuestion,next.waitingQuestion)) {
    const q = prior.waitingQuestion;
    const updated = next.waitingQuestion;
    const profile = state.profile;
    if (!q || prior.interrupted || next.interrupted || state.phase ||
        profile?.state !== "committed" || profile.sessionId !== prior.sessionId ||
        !same(prior.prepared,next.prepared))
      throw changed();
    if (!updated) {
      const stoppedBeforeDispatch = q.claimed && appends(prior, next, "assistant") &&
        same(next.messages.at(-1), { role: "assistant", text: "", nativeInterruption: "stopped" });
      if (!same(prior.messages,next.messages) && !stoppedBeforeDispatch) throw changed();
    } else if (!q.answer && updated.answer && !updated.claimed) {
      if (!same(updated,{...q,answer:updated.answer}) ||
          !same(next.messages,recordStockAnswer(prior.messages,q,updated.answer))) throw changed();
    } else if (!q.claimed && q.answer && updated.claimed) {
      if (!same(updated,{...q,claimed:true}) || !same(prior.messages,next.messages)) throw changed();
    } else throw changed();
    return { ...state, chat: next };
  }
  if (!same(prior.prepared, next.prepared)) {
    const previous = prior.prepared;
    const intent = next.prepared;
    if (
      !intent ||
      prior.interrupted ||
      next.interrupted ||
      state.phase ||
      next.sessionId !== prior.sessionId
    )
      throw changed();
    if (intent.failed) {
      // Only the currently reserved, unsent turn can become a retry row.
      if (
        !previous ||
        previous.failed ||
        intent.id !== previous.id ||
        intent.selectedFile !== previous.selectedFile ||
        !same(intent.nativeSource, previous.nativeSource) ||
        !same(intent.nativeContext, previous.nativeContext) ||
        !same(intent.screenContext, previous.screenContext) ||
        intent.plan !== previous.plan ||
        intent.autonomous !== previous.autonomous ||
        intent.noRetry !== previous.noRetry ||
        next.messages.length !== prior.messages.length + 1 ||
        next.messages.at(-1)?.role !== "assistant" ||
        !preservesPreparedMessage(prior, next.messages.slice(0, -1), false)
      )
        throw changed();
    } else {
      const newMessage =
        (!previous || previous.failed) && appends(prior, next, "user");
      const retry = Boolean(
        previous?.failed && !previous.noRetry && !intent.noRetry &&
        prior.messages.at(-1)?.nativeFailure &&
        previous.selectedFile === intent.selectedFile &&
        same(previous.nativeSource, intent.nativeSource) &&
        same(previous.nativeContext, intent.nativeContext) &&
        same(previous.screenContext, intent.screenContext) &&
        same(next.messages, prior.messages.slice(0, -1)),
      );
      if (previous?.id === intent.id || (!newMessage && !retry))
        throw changed();
      if (Buffer.byteLength(JSON.stringify(next)) > userIntentBytes)
        throw invalid();
    }
    return { ...state, chat: next };
  }
  // With the same state and transcript the only mutable field is the composer.
  if (
    next.sessionId !== prior.sessionId ||
    !same(prior.messages, next.messages)
  )
    throw changed();
  return { ...state, chat: next };
}

/** One atomic owner record, separate view and opaque native profile fields.
 * The vault never runs SQL, loads OAuth credentials, or sends anything. */
export function createOpenCodeVault(
  home: string,
  crypto: TerminalPresetCrypto,
) {
  const files = new Map<string, TerminalPrivateFile>();
  // A prospective image is never published over the last committed image
  // while the visible turn is still interrupted. Only the single atomic
  // save of the view and captured profile may promote it.
  const stagedProfiles = new Map<string, Staged>();
  let stagingBytes = 0;
  function forgetStage(key: string, expected: Staged | undefined) {
    if (expected && stagedProfiles.get(key) === expected) {
      stagedProfiles.delete(key);
      stagingBytes -= expected.bytes.length;
    }
  }
  const messages = {
    get invalid() {
      return t("assistantHost.invalid");
    },
    get conflict() {
      return t("assistantHost.changed");
    },
    get unavailable() {
      return t("assistantHost.unavailable");
    },
  };

  async function use<T>(
    key: string,
    action: (state: RecordState) => { value: T; next?: RecordState },
  ): Promise<T> {
    if (typeof key !== "string" || !storageKeyPattern.test(key))
      throw invalid();
    let file = files.get(key);
    if (!file) {
      file = new TerminalPrivateFile(
        home,
        `assistant-opencode-vault-${key}`,
        messages,
        sealedRecordBytes,
      );
      files.set(key, file);
    }
    return file.run((raw, externallyChanged) => {
      if (externallyChanged) throw changed();
      const { state, proof } = decodeRecord(raw, key, crypto);
      let secret = proof?.key;
      try {
        const migrated = retireLegacyDiagnosis(state);
        const { value, next = migrated === state ? undefined : migrated } = action(migrated);
        if (next === undefined) return { value };
        let protectedKey = proof?.protectedKey;
        if (!secret) {
          secret = randomBytes(32);
          try {
            protectedKey = crypto.seal(secret.toString("base64"));
          } catch {
            throw unavailable();
          }
        }
        if (!protectedKey || protectedKey.length > 16_384) throw unavailable();
        return { value, next: encodeRecord(next, key, secret, protectedKey) };
      } finally {
        secret?.fill(0);
      }
    });
  }
  function phase(state: RecordState, sessionId: string) {
    if (
      !identifier.safeParse(sessionId).success ||
      !state.chat?.interrupted ||
      state.chat.sessionId !== sessionId ||
      !state.phase ||
      state.forgotten
    )
      throw changed();
    return state.phase;
  }
  const snapshots: OpenCodeSnapshotStore = {
    load: (key) =>
      use(key, ({ chat, forgotten }) => {
        if (!chat || !forgotten) return { value: chat };
        const { prepared: _, ...tombstoned } = chat;
        return { value: { ...tombstoned, interrupted: true } };
      }),
    async settleBackground(key,generation,raw){
      const status=backgroundTaskSchema.parse(raw);
      if(status.state==="running") throw invalid();
      return use(key,state=>{
        const chat=state.chat;
        if(!chat || state.forgotten || chat.generation!==generation) return {value:false};
        const rows=chat.messages.flatMap(m=>(m.toolActivity??[]).filter(row=>row.background?.id===status.id));
        if(rows.length!==1 || rows[0].name!=="shell") return {value:false};
        if(rows[0].background?.state!=="running") return {value:same(rows[0].background,status)};
        rows[0].background=status;
        return {value:true,next:{...state,chat:parseView(chat)}};
      });
    },
    save: async (key, snapshot) => {
      const next = parseView(snapshot);
      if (next.diagnosticLane || next.prepared?.diagnosticRef || next.waitingQuestion?.diagnosticRef)
        throw invalid();
      let used: Staged | undefined;
      const merged = await use(key, (state) => {
        used = !next.interrupted ? stagedProfiles.get(key) : undefined;
        const advanced = advance(state, next, used);
        return { value: advanced.chat !== next ? advanced.chat : undefined, next: advanced };
      });
      forgetStage(key, used);
      return merged;
    },
    async resetHistory(key, generation, undo) {
      let used: Staged | undefined;
      const result = await use(key, state => {
        const prior = resettableChat(state, generation);
        if (undo) {
          const chat = parseView({ ...prior, generation: generation + 1,
            reset: { token: undo.token, expiresAt: undo.expiresAt } });
          // Keep the authenticated profile inaccessible until Undo.
          return { value: chat, next: { ...state, chat } };
        }
        used = stagedProfiles.get(key);
        const chat = parseView({ version: 1, generation: generation + 1, interrupted: false,
          messages: [], ...(prior.composer && { composer: prior.composer }) });
        // The saved composer stays, but history, recovery data and the old
        // checkpoint disappear together. A generic save cannot do this.
        return { value: chat, next: { chat } };
      });
      forgetStage(key, used);
      return result;
    },
    async recordToolEvidence(key, flight, tools) {
      const incoming = toolEvidence.parse(tools);
      await use(key, (state) => {
        assertFlight(state, flight);
        if (state.forgotten || !state.phase) throw changed();
        const evidence = mergeEvidence(state.evidence, incoming);
        // Durable bounded receipts, never output or a re-runnable grant.
        if (Buffer.byteLength(JSON.stringify(evidence)) > evidenceBytes)
          throw invalid();
        return {
          value: undefined,
          ...(same(state.evidence ?? [], evidence)
            ? {}
            : { next: { ...state, evidence } }),
        };
      });
    },
    async recordExecutionEvidence(key,flight,receipt) {
      const measured=executionReceipt.parse(receipt);
      await use(key,state=>{
        assertFlight(state,flight);
        if(state.forgotten || !state.phase || (state.execution && !same(state.execution,measured))) throw changed();
        return {value:undefined,...(!state.execution && {next:{...state,execution:measured}})};
      });
    },
    async recoverInterrupted(key, flight, message: OpenCodeInterruptedMessage) {
      const marker = assistantText.parse(message);
      if (!marker.nativeInterruption || marker.role !== "assistant")
        throw changed();
      let consumed: Staged | undefined;
      const result = await use(key, (state) => {
        const prior = assertFlight(state, flight);
        consumed = stagedProfiles.get(key);
        if (state.forgotten && state.forgotten === prior.sessionId) {
          // Crash after an explicit Clear. Never revive tombstoned state.
          const chat = parseView({
            version: 1,
            generation: prior.generation + 1,
            interrupted: false,
            messages: [],
          });
          return { value: chat, next: { chat } };
        }
        if (
          !state.phase ||
          state.forgotten ||
          (!prior.waitingQuestion?.claimed && prior.messages.at(-1)?.role !== "user")
        )
          throw changed();
        const { toolActivity, openCodeOutcome:liveOutcome, ...plain } = marker;
        const tools = mergeEvidence(state.evidence, toolActivity);
        const committed =
          state.profile?.state === "committed" ? state.profile : undefined;
        if (committed && committed.sessionId !== flight.sessionId)
          throw changed();
        const { sessionId: _, waitingQuestion: _question, ...old } = prior;
        const receipt=state.execution;
        if(liveOutcome?.history==="saved" ||
            (receipt && liveOutcome?.execution && liveOutcome.execution!=="unconfirmed" &&
              liveOutcome.execution!==receipt.execution)) throw changed();
        const declined=plain.nativeIssue?.kind==="approvalDeclined" || plain.nativeIssue?.kind==="refused" ||
          plain.nativeIssue?.kind==="agentCancelled";
        const stoppedBeforeReceipt=plain.nativeInterruption==="stopped" && !receipt;
        const openCodeOutcome=stoppedBeforeReceipt || declined ? undefined :
          receipt ? {execution:receipt.execution,history:"notSaved" as const} : liveOutcome;
        const ending = {
          ...plain,
          ...(plain.nativeInterruption==="stopped" && receipt && {nativeInterruption:"interrupted" as const}),
          ...(openCodeOutcome && {openCodeOutcome}),
          ...(receipt && {text:receipt.text}),
          ...(tools.length && { toolActivity: tools }),
        };
        const candidate = {
          ...old,
          interrupted: false,
          ...(committed && { sessionId: committed.sessionId }),
          // A persisted admission survives a process crash. Without a delivery
          // receipt, never turn it into either success or a replay instruction.
          messages: [...prior.messages.map(m=>m.followUps?.some(row=>row.delivery==="waiting")
            ? {...m,followUps:m.followUps.map(row=>row.delivery==="waiting"?{...row,delivery:"unknown" as const}:row)}
            : m), ending],
        };
        const size = () => Buffer.byteLength(JSON.stringify(candidate));
        if (size() > chatBytes) {
          // Recovery must fit safely even if a partial model answer escaped
          // heavily; only shorten the uncommitted prose, not prior history.
          const original = Array.from(ending.text);
          let low = 0;
          let high = original.length;
          while (low < high) {
            const mid = Math.ceil((low + high) / 2);
            ending.text = original.slice(0, mid).join("") + "…";
            if (size() <= chatBytes) low = mid;
            else high = mid - 1;
          }
          ending.text = original.slice(0, low).join("") + "…";
        }
        const chat = parseView(candidate);
        return {
          value: chat,
          next: { chat, ...(committed && { profile: committed }) },
        };
      });
      forgetStage(key, consumed);
      return result;
    },
  };
  return {
    ...snapshots,
    /** Resume only a committed checkpoint from the matching native session. */
    loadNativeProfile: (key: string, sessionId: string) =>
      use(key, (state) => {
        const profile = state.profile;
        if (
          !identifier.safeParse(sessionId).success ||
          !state.chat ||
          state.chat.interrupted ||
          state.chat.reset ||
          state.chat.sessionId !== sessionId ||
          state.phase ||
          state.forgotten ||
          profile?.state !== "committed" ||
          profile.sessionId !== sessionId
        )
          throw changed();
        return {
          value: checkBytes(profile.bytes, maxNativeProfileBytes),
        };
      }),
    /** Capture after the in-flight view is durably saved; Main only. */
    nativeCheckpoint: (key: string, sessionId: string) =>
      use(key, (state) => ({ value: phase(state, sessionId) })),
    /** Same phase only, once, and only after the worker quiesces. */
    stageNativeProfile: async (
      key: string,
      sessionId: string,
      checkpoint: string,
      bytes: Buffer,
    ) => {
      if (
        !Buffer.isBuffer(bytes) ||
        !bytes.length ||
        bytes.length > maxNativeProfileBytes
      )
        throw invalid();
      const captured = bytes.toString("base64");
      return use(key, (state) => {
        if (
          phase(state, sessionId) !== checkpoint ||
          stagedProfiles.has(key) ||
          stagingBytes + captured.length > 2 * base64Size(maxNativeProfileBytes)
        )
          throw changed();
        stagedProfiles.set(key, {
          phase: checkpoint,
          sessionId,
          bytes: captured,
        });
        stagingBytes += captured.length;
        return { value: undefined };
      });
    },
    /** Idempotent; crash before clearing the view shows interrupted, never resume. */
    forgetNativeProfile: (key: string, sessionId: string) =>
      use(key, (state) => {
        if (
          !identifier.safeParse(sessionId).success ||
          state.chat?.sessionId !== sessionId ||
          state.chat.reset
        )
          throw changed();
        if (state.forgotten === sessionId) return { value: undefined };
        return {
          value: undefined,
          next: { chat: state.chat, forgotten: sessionId },
        };
      }),
  };
}
