import { isSavedLinkedChatGPTAccount, usesClaudeEndpoint, usesLegacyScreenContext, usesNativeScreenContext, usesOpenCodeEndpoint } from "../../shared/assistant";
import { assistantScreenContextSchema } from "../../shared/assistant-screen";
import { openCodeDiagnosticsReceipt, openCodeDiagnosticsTool } from "./opencode-responses";
import { randomUUID } from "node:crypto";
import { isNativeInspectionTool, isAssistantSkillId, isAssistantWorkspaceToolName, NATIVE_ASSISTANT_FAILURE, NATIVE_ASSISTANT_INTERRUPTION } from "../../shared/assistant";
import type {
  AssistantAPI,
  AssistantChat,
  AssistantConnection,
  AssistantMessage,
  AssistantPermission,
  AssistantPrompt,
  AssistantToolActivity,
  AssistantUserQuestion,
} from "../../shared/assistant";
import { scopeRefSchema, type ScopeRef } from "../../shared/context";
import { t } from "../../shared/i18n";
import { parseAssistantQuestion } from "./question-input";
import { hasKnownAssistantCredential } from "./redaction";
import { nativeOpenCodeIssue, openCodeOutcomeSchema } from "./opencode-issue";
import { openCodeNativeContextSchema,openCodeFollowUpsSchema } from "./opencode-vault";
import { nativePatchReviewBytes, nativeDirectExecReviewBytes } from "./opencode-patch-limits";
import { isAssistantWorkspacePath, safeWorkspaceToolArgument } from "./workspace-reader";

export type VerifiedOpenCodeReplies = Pick<
  AssistantAPI,
  | "send"
  | "steer"
  | "cancel"
  | "clear"
  | "beginReset"
  | "undoReset"
  | "saveComposer"
  | "permissions"
  | "setLiveAuto"
  | "backgroundTasks"
  | "stopBackgroundTask"
  | "decide"
  | "retry"
  | "pendingQuestion"
  | "answerQuestion"
  | "resolveInteraction"
  | "continueInteraction"
> &
  Required<Pick<AssistantAPI, "progress">> & {
    // Main pins the profile selected by the router at the authoritative open,
    // not merely before and after it (the account could change in between).
    open(scope: ScopeRef | null, connection: string, expectedPrincipal?: string): Promise<AssistantChat>;
  };

export type SavedChatGPT = AssistantConnection & {
  agent: "codex";
  auth: "chatgpt";
  chatGPTAccountId: string;
  chatGPTLinked: true;
  lifetime?: undefined;
};

export type SavedEndpointProvider = AssistantConnection & { agent: "qwen"|"opencode"|"codex"; auth?: "codex-custom"; lifetime?: undefined };
export type SavedOpenCodeProvider = SavedChatGPT | SavedEndpointProvider;
export function savedOpenCodeEndpoint(row: AssistantConnection | undefined): row is SavedEndpointProvider {
  return !!row && usesOpenCodeEndpoint(row) && row.lifetime === undefined && !!row.model && !!row.endpoint;
}

export interface OpenCodeReplyRoute {
  /** Main must only inject a qualified native backend. The backend still
   * independently authorizes the connection and workspace at every boundary. */
  backend: VerifiedOpenCodeReplies;
  /** Main-only qualification; still requires one exact manual ticket. */
  projectedEdits?: boolean;
  stockExecution?: boolean;
  workspaceTools?: boolean;
  /** Display modes/stock questions only for the qualified native SDK. */
  nativeModes?: boolean;
  /** Host-only opt-in, not a health check; false cannot undo a selection. */
  select(
    scope: ScopeRef | null,
    connection: Readonly<SavedOpenCodeProvider>,
    purpose?: "app-diagnostics",
  ): Promise<boolean> | boolean;
}

type Kind = "legacy" | "opencode";
type NativeConsent = {
  readonly raw: string;
  readonly ballot: string;
  readonly label: string;
  readonly detail: string;
  readonly bashPreview?: AssistantPermission["bashPreview"];
  readonly path?: string;
  readonly mutates: boolean;
  readonly automatic?: true;
};
type Binding = {
  kind: Kind;
  screenContext: boolean;
  logical: string;
  connection: string;
  principal?: string;
  revision: string | undefined;
  raw: string;
  public: string;
  generation: number;
  /** A read has observed a reset's successor, but no mutation has used it yet. */
  observedResetGeneration?: number;
  projectedEdits: boolean;
  stockExecution: boolean;
  workspaceTools: boolean;
  nativeModes: boolean;
  desktopDiagnostics: boolean;
  claudeLiveActions: boolean;
  claudeLiveDiagnostics: boolean;
  consents: Map<string, NativeConsent>;
  retiredConsents: Set<string>;
  poll?: symbol;
};
const changed = () => Error(t("assistantHost.changed"));
const viewExpired = () => Error(t("assistantHost.conversationViewExpired"));
const connectionChanged = () => Error(t("assistantHost.nativeConnectionChanged"));
const approvalExpired = () => Error(t("assistantHost.nativeApprovalExpired"));
const unsupported = () => Error(t("assistantHost.unsupported"));
const allowedNativeTools = new Set(["shell", "websearch", "webfetch"]);
const allowedNativeStates = new Set([
  "running",
  "completed",
  "failed",
  "cancelled",
  "unknown",
]);
const maxNativeConsents = 4096;
const nativeDetail = (value: unknown, maxBytes = 16_384): value is string =>
  typeof value === "string" &&
  value.trim().length > 0 &&
  Buffer.byteLength(value) <= maxBytes &&
  !/[\x00-\x08\x0b-\x1f\x7f]/.test(value);


function nativeToolActivity(tools: AssistantToolActivity[], { projectedEdits, stockExecution }: Binding) {
  return tools
    .filter(
      (tool) =>
        Number.isSafeInteger(tool.id) &&
        tool.id >= 0 &&
        (allowedNativeTools.has(tool.name) || ((projectedEdits || stockExecution) && tool.name === "patch") ||
          (stockExecution && isAssistantWorkspaceToolName(tool.name)) ||
          (stockExecution && tool.name === "skill" && isAssistantSkillId(tool.argument) &&
            tool.state !== "unknown") ||
          (tool.name === openCodeDiagnosticsTool && tool.state === "completed" && tool.receipt === openCodeDiagnosticsReceipt)) &&
        allowedNativeStates.has(tool.state),
    )
    .map(({ id, name, state, argument, receipt, background }) => {
      if (isAssistantWorkspaceToolName(name)) {
        const detail = safeWorkspaceToolArgument(name, argument);
        return { id, name, state, ...(detail === undefined ? {} : { argument: detail }) };
      }
      return {
        id, name, state,
        ...(name==="shell" && background && {background}),
        ...(name !== openCodeDiagnosticsTool && nativeDetail(argument) && { argument }),
        ...(name !== "skill" && nativeDetail(receipt) && { receipt }),
      };
    });
}

function nativeConsentRows(rows: AssistantPermission[], binding: Binding) {
  const { projectedEdits, stockExecution, nativeModes } = binding;
  const accepted = new Map<string, AssistantPermission>();
  const seen = new Set<string>();
  if (!Array.isArray(rows) || rows.length > 16) return accepted;
  for (const row of rows) {
    if (
      !row ||
      typeof row.id !== "string" ||
      !/^[A-Za-z0-9_.:-]{1,256}$/.test(row.id)
    )
      continue;
    if (seen.has(row.id)) {
      accepted.delete(row.id);
      continue;
    }
    seen.add(row.id);
    if (
      ((row.mutates === false && (allowedNativeTools.has(row.label) || (stockExecution && isNativeInspectionTool(row.label)))) ||
        (projectedEdits && row.label === "patch" && row.mutates === true &&
          typeof row.path === "string" && isAssistantWorkspacePath(row.path)) ||
        (stockExecution && row.mutates === true && row.path === undefined &&
          (row.label === "stock_edit" || row.label === "stock_exec"))) &&
      nativeDetail(row.detail, row.label === "patch" || row.label === "stock_edit" ? nativePatchReviewBytes :
        row.label === "stock_exec" || (stockExecution && row.label === "shell") ? nativeDirectExecReviewBytes : undefined)
    )
      accepted.set(row.id, {
        id: row.id, label: row.label, detail: row.detail, mutates: row.mutates,
        ...(row.label === "shell" &&
          (row.bashPreview === "command" || row.bashPreview === "pipeline-info") &&
          { bashPreview: row.bashPreview }),
        ...(row.mutates && { path: row.path }),
        ...(nativeModes && row.label === "patch" && row.mutates && row.automatic === true && { automatic: true }),
      });
  }
  return accepted;
}

function sameConsent(
  row: AssistantPermission | undefined,
  ballot: NativeConsent,
) {
  return !!row && row.label === ballot.label && row.detail === ballot.detail &&
    row.bashPreview === ballot.bashPreview &&
    row.mutates === ballot.mutates && row.automatic === ballot.automatic &&
    (!row.mutates || row.path === ballot.path);
}

export function savedOpenCodeChatGPT(row: AssistantConnection | undefined): row is SavedChatGPT {
  return isSavedLinkedChatGPTAccount(row);
}
export function openCodeChatGPTPrincipal(row: SavedChatGPT) {
  return JSON.stringify([
    row.chatGPTAccountId,
    row.model,
    row.reasoningEffort ?? null,
  ]);
}
export function savedOpenCodeProvider(row: AssistantConnection | undefined): row is SavedOpenCodeProvider {
  return savedOpenCodeChatGPT(row) || savedOpenCodeEndpoint(row);
}
export function openCodePrincipal(row: SavedOpenCodeProvider) {
  // Preserve the exact prior ChatGPT principal so installed users keep their sessions.
  if (row.auth === "chatgpt") return openCodeChatGPTPrincipal(row);
  if (row.agent === "qwen") return JSON.stringify(["qwen",row.id,row.endpoint,row.model,row.providerRevision ?? null]);
  return JSON.stringify([row.agent,row.auth ?? null,row.id,row.endpoint,row.model,row.providerRevision ?? null]);
}
function logicalKey(scope: ScopeRef | null, connection: string) {
  const address =
    scope === null
      ? null
      : typeof scope === "string"
        ? scope
        : [
            scope.projectId,
            scope.year,
            scope.topic,
            scope.branch,
            scope.contextId,
          ];
  return JSON.stringify([address, connection]);
}
function replyPrompt({
  question,
  intent,
  attachments,
  locale,
  draftRef,
  nativeSource,
  nativeContext,
  operationMode,
  autonomous,
  diagnosticRef, screenContext,
}: AssistantPrompt, includeFileHint = false, nativeModes = false, stockExecution = false,
  sending = false, allowScreen = false): AssistantPrompt {
  const includeNativeSource = stockExecution && nativeSource !== undefined;
  const includeNativeContext = stockExecution && nativeContext !== undefined;
  return {
    question,
    intent,
    attachments,
    ...(locale === undefined ? {} : { locale }),
    ...(sending && allowScreen && screenContext !== undefined && {screenContext}),
    ...(includeNativeContext ? { nativeContext } : {}),
    ...(includeNativeSource ? { nativeSource } : {}),
    // Keep conflicting fields alongside a collection so the stock validator
    // can reject it, rather than forwarding a partially different request.
    ...(includeNativeContext ? draftRef === undefined ? {} : { draftRef }
      : !includeNativeSource && includeFileHint && draftRef ? { draftRef } : {}),
    ...(nativeModes && (operationMode === "plan" || operationMode === "auto") && { operationMode }),
    ...(nativeModes && autonomous === true && { autonomous: true }),
    ...(sending && diagnosticRef !== undefined && { diagnosticRef }),
  };
}
function withoutNativeContext(prompt: AssistantPrompt, allowDiagnostic = false, allowScreen = false): AssistantPrompt {
  if (prompt.screenContext === undefined && prompt.nativeSource === undefined && prompt.nativeContext === undefined &&
      (prompt.diagnosticRef === undefined || allowDiagnostic)) return prompt;
  const { nativeSource: _, nativeContext: _context, screenContext: _screen, diagnosticRef, ...rest } = prompt;
  return { ...rest, ...(allowDiagnostic && diagnosticRef !== undefined && { diagnosticRef }),
    ...(allowScreen && _screen !== undefined && { screenContext: assistantScreenContextSchema.parse(_screen) }) };
}
function nativeQuestionHistory(value: AssistantMessage["questionExchanges"]) {
  if (!Array.isArray(value) || value.length !== 1) return;
  const row = value[0];
  if (!row || typeof row !== "object" || typeof row.context !== "string" ||
      Object.keys(row).some(key => !["context", "prompt", "answer"].includes(key))) return;
  const { context, prompt, answer } = row;
  if (answer !== undefined && (typeof answer !== "string" || !answer.trim() ||
      answer.length > 1500 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(answer.replaceAll("\n", "")) ||
      hasKnownAssistantCredential(answer.normalize("NFKC")))) return;
  try {
    // Reuse the question boundary even for read-only history. Never expose
    // an actionable ID or a permission as part of a saved exchange.
    const valid = parseAssistantQuestion({
      prompt, ...(context && { context }), mode: "text", options: [], allowCustom: true,
    });
    return [{ context, prompt: valid.prompt, ...(answer !== undefined && { answer }) }];
  } catch { return; }
}
function replyMessage({
  role,
  text,
  attachments,
  sentContext,
  screenContext,
  toolActivity,
  nativeInterruption,
  nativeFailure,
  nativeIssue,
  openCodeOutcome,
  questionExchanges,
  followUps,
}: AssistantMessage, binding: Binding): AssistantMessage {
  const tools = Array.isArray(toolActivity)
    ? nativeToolActivity(toolActivity, binding)
    : [];
  const issue = role === "assistant" && nativeInterruption === "disconnected"
    ? nativeOpenCodeIssue(nativeIssue) : undefined;
  const outcome = role === "assistant" && !nativeFailure && openCodeOutcome && openCodeOutcomeSchema.safeParse(openCodeOutcome);
  const questions = binding.nativeModes && role === "assistant" ? nativeQuestionHistory(questionExchanges) : undefined;
  const screen = role === "user" && screenContext !== undefined ? assistantScreenContextSchema.safeParse(screenContext) : undefined;
  const badges = role === "user" && binding.stockExecution && sentContext !== undefined
    ? openCodeNativeContextSchema.safeParse(sentContext) : undefined;
  const steered=role==="user" && followUps && openCodeFollowUpsSchema.safeParse(followUps);
  return {
    role,
    text,
    ...(steered && steered.success && {followUps:steered.data}),
    ...(issue && { nativeIssue: issue }),
    ...(outcome && outcome.success && {openCodeOutcome: outcome.data}),
    ...(attachments === undefined ? {} : { attachments }),
    ...(badges?.success && { sentContext: badges.data }),
    ...(screen?.success && { screenContext: screen.data }),
    ...(tools.length > 0 && { toolActivity: tools }),
    ...(questions && { questionExchanges: questions }),
    ...(role === "assistant" && nativeInterruption && NATIVE_ASSISTANT_INTERRUPTION.includes(nativeInterruption) && { nativeInterruption }),
    ...(role === "assistant" && nativeFailure && NATIVE_ASSISTANT_FAILURE.includes(nativeFailure) && { nativeFailure }),
  };
}
function nativeQuestion(value: AssistantUserQuestion | null | undefined): AssistantUserQuestion | undefined {
  if (!value || typeof value.id !== "string" || !/^[A-Za-z0-9_.:-]{1,256}$/.test(value.id)) return;
  const { id, ...spec } = value;
  try { return { id, ...parseAssistantQuestion(spec) }; }
  catch { return; }
}
function nativeQuestionInteraction(chat: AssistantChat) {
  const item = chat.interaction;
  if (!item || item.kind !== "question" ||
      !["waiting", "ready", "unknown"].includes(item.status) ||
      item.messageIndex !== chat.messages.length - 1 ||
      chat.messages[item.messageIndex]?.role !== "assistant")
    return;
  const question = nativeQuestion(item.question);
  if (!question || item.id !== question.id) return;
  return { id: item.id, kind: item.kind, status: item.status, question, messageIndex: item.messageIndex };
}

function expose(chat: AssistantChat, binding: Binding): AssistantChat {
  if (binding.kind === "legacy") {
    const { desktopDiagnostics: _desktopDiagnostics, claudeLiveActions: _claudeLiveActions,
      claudeLiveDiagnostics: _claudeLiveDiagnostics, ...snapshot } = chat;
    return { ...snapshot, handle: binding.public,
      ...(binding.desktopDiagnostics && { desktopDiagnostics: true as const }),
      ...(binding.claudeLiveActions && { claudeLiveActions: true as const }),
      ...(binding.claudeLiveDiagnostics && { claudeLiveDiagnostics: true as const }),
    };
  }
  // A native retry is owned by the native store, never the legacy executor.
  const { generation, messages, composer, resetUndo, retry } = chat;
  const interaction = binding.nativeModes && !resetUndo ? nativeQuestionInteraction(chat) : undefined;
  const nativeRetry = retry && retry.messageIndex === messages.length - 1 &&
    messages[retry.messageIndex]?.role === "assistant" &&
    NATIVE_ASSISTANT_FAILURE.includes(messages[retry.messageIndex].nativeFailure!) &&
    messages[retry.messageIndex - 1]?.role === "user" &&
    typeof retry.id === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(retry.id)
    ? { id: retry.id, messageIndex: retry.messageIndex }
    : undefined;
  return {
    handle: binding.public,
    backend: "opencode-native-exa",
    ...(binding.stockExecution && chat.skillCommands && {skillCommands: chat.skillCommands.map(({command,label,folder}) =>
      ({command,label,...(folder && {folder})}))}),
    ...((binding.projectedEdits || binding.stockExecution) && { nativeSelectedFile: true as const }),
    ...(binding.workspaceTools && { nativeWorkspaceTools: true as const }),
    ...(binding.nativeModes && { nativeModes: true as const }),
    ...(binding.stockExecution && { nativeStockExecution: true as const }),
    ...(binding.stockExecution && chat.nativeDiagnostics === true && { nativeDiagnostics: true as const }),
    ...(binding.stockExecution && interaction && chat.nativeQuestionPlan === true && {nativeQuestionPlan:true as const}),
    generation,
    messages: messages.map(message => replyMessage(message, binding)),
    ...(nativeRetry && !resetUndo && !interaction && { retry: nativeRetry }),
    ...(interaction && { interaction }),
    ...(composer && { composer: replyPrompt(composer) }),
    ...(resetUndo && {
      resetUndo: {
        token: resetUndo.token,
        expiresAt: resetUndo.expiresAt,
        previousMessages: resetUndo.previousMessages.map(message => replyMessage(message, binding)),
      },
    }),
  };
}
function validSnapshot(chat: AssistantChat) {
  return (
    typeof chat.handle === "string" &&
    chat.handle.length > 0 &&
    chat.handle.length <= 512 &&
    Number.isSafeInteger(chat.generation) &&
    chat.generation >= 0
  );
}

/** Routes chat lifecycle only. Transport selection never comes from IPC, an
 * attachment, a model, or a renderer-supplied handle. */
export function createAssistantReplyRouter(
  legacy: AssistantAPI,
  route: OpenCodeReplyRoute,
): AssistantAPI {
  const native = route.backend;
  const choices = new Map<string, string>();
  const current = new Map<string, Binding>();
  const byHandle = new Map<string, Binding>();
  const opening = new Map<string, symbol>();
  const issuedNativeBallots = new Set<string>();
  // Distinguish equal raw handles from different backends; reject a backend
  // reusing one raw handle for two logical conversations or principals.
  const owners = new Map<Kind, Map<string, string>>([
    ["legacy", new Map()],
    ["opencode", new Map()],
  ]);
  const connectionProfile = async (id: string) =>
    (await legacy.listConnections()).find((item) => item.id === id);
  const selectedProfile = async (id: string) => {
    const row = await connectionProfile(id);
    return savedOpenCodeProvider(row) ? row : undefined;
  };
  const live = (binding: Binding, generation: number) =>
    current.get(binding.logical) === binding &&
    binding.generation === generation;
  function retire(binding: Binding | undefined) {
    if (!binding) return;
    if (current.get(binding.logical) === binding) current.delete(binding.logical);
    if (byHandle.get(binding.public) === binding) byHandle.delete(binding.public);
  }
  function retireConsent(binding: Binding, consent: NativeConsent) {
    binding.consents.delete(consent.raw);
    if (binding.retiredConsents.size < maxNativeConsents)
      binding.retiredConsents.add(consent.raw);
  }
  function setGeneration(binding: Binding, generation: number, observed = false) {
    if (binding.generation !== generation) {
      for (const current of binding.consents.values())
        retireConsent(binding, current);
      delete binding.poll;
      if (observed && binding.kind === "opencode" && generation === binding.generation + 1)
        binding.observedResetGeneration = generation;
      else delete binding.observedResetGeneration;
      binding.generation = generation;
    }
  }
  function consumeResetObservation(binding: Binding, generation: number) {
    if (binding.observedResetGeneration === generation)
      delete binding.observedResetGeneration;
  }
  async function assertPrincipal(binding: Binding) {
    if (binding.kind !== "opencode") return;
    const profile = await selectedProfile(binding.connection);
    if (!profile || openCodePrincipal(profile) !== binding.principal)
      throw connectionChanged();
  }
  async function bindingOf(handle: string, generation: number) {
    const binding = byHandle.get(handle);
    if (!binding || !live(binding, generation)) throw viewExpired();
    if (binding.kind === "opencode") {
      await assertPrincipal(binding);
      if (!live(binding, generation)) throw viewExpired();
    }
    return binding;
  }
  async function authorized<T>(
    handle: string,
    generation: number,
    call: (binding: Binding) => Promise<T>,
  ) {
    const binding = await bindingOf(handle, generation);
    if (!live(binding, generation)) throw viewExpired();
    return call(binding);
  }
  async function chatOperation(
    handle: string,
    generation: number,
    call: (binding: Binding) => Promise<AssistantChat>,
    nativeReset = false,
  ) {
    return authorized(handle, generation, async (binding) => {
      consumeResetObservation(binding, generation);
      const chat = await call(binding);
      if (
        !validSnapshot(chat) ||
        chat.handle !== binding.raw ||
        chat.generation < generation
      )
        throw changed();
      // A concurrent read may observe this successful reset before its IPC
      // reply arrives. Both report the same native handle and exact successor;
      // no old request may use that exception to act on the new generation.
      const currentCompletion = () => live(binding, generation) ||
        (nativeReset && binding.kind === "opencode" &&
          chat.generation === generation + 1 && live(binding, chat.generation) &&
          binding.observedResetGeneration === chat.generation);
      if (!currentCompletion()) throw viewExpired();
      if (binding.kind === "opencode") {
        await assertPrincipal(binding);
        if (!currentCompletion()) throw viewExpired();
      }
      setGeneration(binding, chat.generation);
      if (nativeReset) consumeResetObservation(binding, chat.generation);
      return expose(chat, binding);
    });
  }
  const engine = (binding: Binding) =>
    binding.kind === "opencode" ? native : legacy;
  const original = (binding: Binding) => {
    if (binding.kind !== "legacy") throw unsupported();
    return legacy;
  };
  const unavailable = async (): Promise<never> => {
    throw unsupported();
  };

  return {
    async open(rawScope, connection, purpose) {
      const scope = rawScope === null ? null : scopeRefSchema.parse(rawScope);
      if (purpose !== undefined && (purpose !== "app-diagnostics" || scope !== null)) throw unsupported();
      if (scope !== null && typeof scope === "object") Object.freeze(scope);
      // The former app-diagnostics parameter is only a compatibility alias.
      // A source icon must not create another session or an alternate binding.
      const logical = logicalKey(scope, connection);
      const revision =
        typeof scope === "object" && scope !== null
          ? scope.revision
          : undefined;
      const attempt = Symbol();
      opening.set(logical, attempt);
      const latest = () => opening.get(logical) === attempt;
      try {
        const row = await connectionProfile(connection);
        const profile = savedOpenCodeProvider(row) ? row : undefined;
        if (usesOpenCodeEndpoint(row) && !profile) throw unsupported();
        if (!latest()) throw viewExpired();
        const previous = choices.get(logical);
        const wanted = profile && openCodePrincipal(profile);
        if (previous !== undefined && !profile) throw connectionChanged();
        if (profile && wanted !== undefined && wanted !== previous) {
          const choice = Object.freeze({ ...profile });
          const admitted = await route.select(scope, choice);
          if (!latest()) throw viewExpired();
          if (admitted) {
            // An explicit open is the only place that can qualify a different
            // principal. The native store is keyed by its full identity and
            // the old public handle (including all ballots) is never reused.
            const old = current.get(logical);
            choices.set(logical, wanted);
            retire(old);
            if (old?.kind === "opencode")
              void native.cancel(old.raw, old.generation).catch(() => {});
          } else if (profile.auth !== "chatgpt") {
            throw unsupported();
          } else if (previous !== undefined) {
            // Losing qualification is not permission to fall back to Legacy.
            throw connectionChanged();
          }
        }
        const selected = choices.get(logical);
        const kind: Kind = selected === undefined ? "legacy" : "opencode";
        const chat = selected === undefined
          ? await legacy.open(scope, connection)
          : await native.open(scope, connection, selected);
        if (selected !== undefined) {
          const now = await selectedProfile(connection);
          if (!now || openCodePrincipal(now) !== selected) throw connectionChanged();
        }
        if (!latest()) throw viewExpired();
        if (!validSnapshot(chat) || choices.get(logical) !== selected) throw changed();
        const screenContext = kind === "opencode" ? usesNativeScreenContext(row) : usesLegacyScreenContext(row);
        const desktopDiagnostics = kind === "legacy" && row?.agent === "claude" && chat.desktopDiagnostics === true;
        const claudeLiveActions = kind === "legacy" && row?.agent === "claude" &&
          row.auth === "claude-account" && chat.claudeLiveActions === true;
        const claudeLiveDiagnostics = kind === "legacy" && scope !== null && usesClaudeEndpoint(row) &&
          chat.claudeLiveDiagnostics === true;
        if (purpose && kind === "legacy" && !desktopDiagnostics) throw unsupported();
        const rawOwners = owners.get(kind)!;
        const seen = rawOwners.get(chat.handle);
        const ownership = JSON.stringify([logical, selected]);
        if (seen !== undefined && seen !== ownership) throw changed();

        let binding = current.get(logical);
        if (
          binding?.kind === kind &&
          binding.raw === chat.handle &&
          binding.revision === revision &&
          binding.principal === selected
        ) {
          if (chat.generation < binding.generation) throw viewExpired();
          setGeneration(binding, chat.generation, true);
          binding.screenContext = screenContext;
          binding.desktopDiagnostics = desktopDiagnostics;
          binding.claudeLiveActions = claudeLiveActions;
          binding.claudeLiveDiagnostics = claudeLiveDiagnostics;
        } else {
          retire(binding);
          rawOwners.set(chat.handle, ownership);
          binding = {
            kind,
            screenContext,
            logical,
            connection,
            principal: selected,
            revision,
            raw: chat.handle,
            public: randomUUID(),
            generation: chat.generation,
            projectedEdits: kind === "opencode" && route.projectedEdits === true,
            stockExecution: kind === "opencode" && route.stockExecution === true,
            workspaceTools: kind === "opencode" && route.workspaceTools === true,
            nativeModes: kind === "opencode" && route.nativeModes === true,
            desktopDiagnostics,
            claudeLiveActions,
            claudeLiveDiagnostics,
            consents: new Map(),
            retiredConsents: new Set(),
          };
          current.set(logical, binding);
          byHandle.set(binding.public, binding);
        }
        return expose(chat, binding);
      } finally {
        if (latest()) opening.delete(logical);
      }
    },
    send: (h, g, p, token) =>
      chatOperation(h, g, (b) => {
        if (b.kind === "legacy" && p.diagnosticRef !== undefined &&
            (!b.desktopDiagnostics || p.nativeSource !== undefined || p.nativeContext !== undefined))
          throw unsupported();
        return engine(b).send(
          b.raw,
          g,
          b.kind === "opencode"
            ? replyPrompt(p, b.projectedEdits || b.stockExecution, b.nativeModes, b.stockExecution, true, b.screenContext)
            : withoutNativeContext(p, b.desktopDiagnostics, b.screenContext),
          token,
        );
      }),
    steer: (h,g,token,id,prompt) => authorized(h,g,async b=>{
      const host=engine(b);
      if (!host.steer) return "idle";
      return host.steer(b.raw,g,token,id,b.kind==="opencode"
        ? replyPrompt(prompt,b.projectedEdits||b.stockExecution,b.nativeModes,b.stockExecution,true,b.screenContext)
        : withoutNativeContext(prompt,b.desktopDiagnostics,b.screenContext));
    }),
    clear: (h, g) => chatOperation(h, g, (b) => engine(b).clear(b.raw, g), true),
    beginReset: (h, g, immediate) =>
      chatOperation(h, g, (b) => immediate === undefined
        ? engine(b).beginReset(b.raw, g)
        : engine(b).beginReset(b.raw, g, immediate), true),
    undoReset: (h, g, token) =>
      chatOperation(h, g, (b) => engine(b).undoReset(b.raw, g, token)),
    cancel: (h, g, token) =>
      authorized(h, g, (b) => engine(b).cancel(b.raw, g, token)),
    saveComposer: (h, g, p) =>
      authorized(h, g, (b) => {
        consumeResetObservation(b, g);
        return engine(b).saveComposer(
          b.raw,
          g,
          b.kind === "opencode" ? replyPrompt(p) : withoutNativeContext(p),
        );
      }),
    progress: (h, g, token, rev) =>
      authorized(h, g, async (b) => {
        const snapshot =
          (await engine(b).progress?.(b.raw, g, token, rev)) ?? null;
        if (
          (b.kind === "opencode" && (await bindingOf(h, g)) !== b) ||
          !live(b, g)
        )
          throw viewExpired();
        const followUps = b.stockExecution && snapshot?.followUps && openCodeFollowUpsSchema.safeParse(snapshot.followUps);
        return b.kind === "opencode" && snapshot
          ? {
              revision: snapshot.revision,
              text: snapshot.text,
              ...(followUps && followUps.success && { followUps: followUps.data }),
              // Same validated attachment as the sent row. Not a tool result.
              ...(b.stockExecution && snapshot.errorDetails && { errorDetails: snapshot.errorDetails }),
              ...(typeof snapshot.workspaceReads === "number" &&
                Number.isSafeInteger(snapshot.workspaceReads) &&
                snapshot.workspaceReads > 0 && snapshot.workspaceReads <= 32_768 &&
                { workspaceReads: snapshot.workspaceReads }),
              tools: Array.isArray(snapshot.tools)
                ? nativeToolActivity(snapshot.tools, b)
                : [],
            }
          : snapshot;
      }),
    backgroundTasks:(h,g)=>authorized(h,g,b=>engine(b).backgroundTasks?.(b.raw,g) ?? Promise.resolve([])),
    stopBackgroundTask:(h,g,id)=>authorized(h,g,b=>engine(b).stopBackgroundTask?.(b.raw,g,id) ?? Promise.resolve(false)),
    setLiveAuto: (h, g, token, enabled) =>
      authorized(h, g, (b) => {
        if (b.kind === "opencode" ? !b.nativeModes || !b.stockExecution : !b.claudeLiveActions && !b.claudeLiveDiagnostics)
          return Promise.resolve(false);
        return engine(b).setLiveAuto?.(b.raw, g, token, enabled) ?? Promise.resolve(false);
      }),
    permissions: (h, g) =>
      authorized(h, g, async (b) => {
        if (b.kind === "legacy") return legacy.permissions(b.raw, g);
        const poll = Symbol();
        b.poll = poll;
        const rows = nativeConsentRows(await native.permissions(b.raw, g), b);
        if ((await bindingOf(h, g)) !== b || b.poll !== poll) throw viewExpired();
        for (const ballot of b.consents.values()) {
          if (!sameConsent(rows.get(ballot.raw), ballot))
            retireConsent(b, ballot);
        }
        const visible: AssistantPermission[] = [];
        for (const [raw, row] of rows) {
          if (
            b.retiredConsents.has(raw) ||
            b.retiredConsents.size >= maxNativeConsents
          )
            continue;
          let consent = b.consents.get(raw);
          if (!consent) {
            const ballot = randomUUID();
            consent = { raw, ballot, label: row.label, detail: row.detail, mutates: row.mutates,
              ...(row.bashPreview && { bashPreview: row.bashPreview }),
              ...(row.mutates && { path: row.path }), ...(row.automatic === true && { automatic: true }),
            };
            b.consents.set(raw, consent);
            issuedNativeBallots.add(ballot);
          }
          // Only the qualified SDK may signal that the trusted draft guard
          // can decide a native Patch. Never forward legacy follow-up grants.
          visible.push({
            id: consent.ballot,
            label: consent.label,
            detail: consent.detail,
            mutates: consent.mutates,
            ...(consent.bashPreview && { bashPreview: consent.bashPreview }),
            ...(consent.path !== undefined && { path: consent.path }),
            ...(consent.automatic === true && { automatic: true }),
          });
        }
        return visible;
      }),
    decide: (h, g, id, allow) =>
      authorized(h, g, async (b) => {
        if (b.kind === "legacy") {
          if (issuedNativeBallots.has(id)) throw approvalExpired();
          return legacy.decide(b.raw, g, id, allow);
        }
        const consent = [...b.consents.values()].find(
          (row) => row.ballot === id,
        );
        if (!consent || typeof allow !== "boolean") throw approvalExpired();
        const fresh = nativeConsentRows(await native.permissions(b.raw, g), b).get(
          consent.raw,
        );
        if (
          (await bindingOf(h, g)) !== b ||
          b.consents.get(consent.raw) !== consent
        )
          throw approvalExpired();
        retireConsent(b, consent);
        if (!sameConsent(fresh, consent)) throw approvalExpired();
        // Consume before awaiting the backend. Unknown execution is not retried.
        return native.decide(b.raw, g, consent.raw, allow);
      }),
    dismissCatalogProposal: (h, g, i, id) =>
      authorized(h, g, (b) =>
        original(b).dismissCatalogProposal(b.raw, g, i, id),
      ),
    ...((legacy.pendingQuestion || (route.nativeModes && native.pendingQuestion)) && {
      pendingQuestion: (h, g) =>
        authorized(h, g, async (b) => {
          if (b.kind === "legacy") return legacy.pendingQuestion?.(b.raw, g) ?? null;
          if (!b.nativeModes || !native.pendingQuestion) return null;
          const question = await native.pendingQuestion(b.raw, g);
          if ((await bindingOf(h, g)) !== b) throw changed();
          return nativeQuestion(question) ?? null;
        }),
    }),
    ...((legacy.answerQuestion || (route.nativeModes && native.answerQuestion)) && {
      answerQuestion: (h, g, id, answer) =>
        authorized(h, g, (b) => {
          const backend = engine(b);
          if ((b.kind === "opencode" && !b.nativeModes) || !backend.answerQuestion)
            throw unsupported();
          return backend.answerQuestion(b.raw, g, id, answer);
        }),
    }),
    ...(legacy.finishFromEvidence && {
      finishFromEvidence: (h, g, id, token) =>
        chatOperation(h, g, (b) =>
          original(b).finishFromEvidence!(b.raw, g, id, token),
        ),
    }),
    ...((legacy.retry || native.retry) && {
      retry: (h, g, id, token) =>
        chatOperation(h, g, (b) => {
          const backend = b.kind === "opencode" ? native : legacy;
          if (!backend.retry) throw unsupported();
          return backend.retry(b.raw, g, id, token);
        }),
    }),
    ...((legacy.resolveInteraction || (route.nativeModes && native.resolveInteraction)) && {
      resolveInteraction: (h, g, id, decision) =>
        chatOperation(h, g, (b) => {
          const backend = engine(b);
          // A decision on a stock question is never an approval for Patch,
          // Bash or web. Those keep their one-use permission route.
          if (!backend.resolveInteraction ||
              (b.kind === "opencode" && (!b.nativeModes || !["question", "cancel"].includes(decision?.kind))))
            throw unsupported();
          return backend.resolveInteraction(b.raw, g, id, decision);
        }),
    }),
    ...((legacy.continueInteraction || (route.nativeModes && native.continueInteraction)) && {
      continueInteraction: (h, g, id, token, modes) =>
        chatOperation(h, g, (b) => {
          const backend = engine(b);
          if ((b.kind === "opencode" && !b.nativeModes) || !backend.continueInteraction)
            throw unsupported();
          if (modes !== undefined) {
            if (b.kind === "opencode" ? !b.stockExecution : !b.claudeLiveActions && !b.claudeLiveDiagnostics) throw unsupported();
            return backend.continueInteraction(b.raw,g,id,token,modes);
          }
          return backend.continueInteraction(b.raw, g, id, token);
        }),
    }),

    // Old account settings and archives do not migrate through this router.
    listConnections: legacy.listConnections.bind(legacy),
    saveConnection: legacy.saveConnection.bind(legacy),
    removeConnection: legacy.removeConnection.bind(legacy),
    checkConnection: legacy.checkConnection.bind(legacy),
    listSavedArchives: legacy.listSavedArchives.bind(legacy),
    readSavedArchive: legacy.readSavedArchive.bind(legacy),
    clearSavedArchive: legacy.clearSavedArchive.bind(legacy),
    archives: legacy.archives.bind(legacy),
    readArchive: legacy.readArchive.bind(legacy),
    clearArchive: legacy.clearArchive.bind(legacy),
    savedConnectionsLocked: legacy.savedConnectionsLocked?.bind(legacy),
    unlockSavedConnections: legacy.unlockSavedConnections?.bind(legacy),
    listChatGPTAccounts: legacy.listChatGPTAccounts?.bind(legacy),
    signInChatGPTAccount: legacy.signInChatGPTAccount?.bind(legacy),
    cancelChatGPTAccountSignIn: legacy.cancelChatGPTAccountSignIn?.bind(legacy),
    signOutChatGPTAccount: legacy.signOutChatGPTAccount?.bind(legacy),
    listChatGPTModels: legacy.listChatGPTModels?.bind(legacy),
    listClaudeNativeModels: legacy.listClaudeNativeModels?.bind(legacy),
    getClaudeCustomEffortCapabilities: legacy.getClaudeCustomEffortCapabilities?.bind(legacy),
    importPrivateClaude: legacy.importPrivateClaude?.bind(legacy),
  };
}
