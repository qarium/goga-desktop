import type { AssistantGitContextItem } from "./assistant-git-context";
import type { ScopeRef } from "./context";
import { isProjectWorkflowName } from "./project-documents";
import { isOverviewPath } from "./project-overview";

export const ASSISTANT_AGENTS = [
  "codex",
  "claude",
  "cursor",
  "opencode",
  "qwen",
] as const;
export type AssistantAgent = (typeof ASSISTANT_AGENTS)[number];
export const ASSISTANT_CODEX_REASONING_EFFORTS = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;
export type AssistantCodexReasoningEffort =
  (typeof ASSISTANT_CODEX_REASONING_EFFORTS)[number];
export const isAssistantCodexReasoningEffort = (value:unknown): value is AssistantCodexReasoningEffort =>
  ASSISTANT_CODEX_REASONING_EFFORTS.some(level => level === value);
export const ASSISTANT_CLAUDE_EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type AssistantClaudeEffort = (typeof ASSISTANT_CLAUDE_EFFORTS)[number];
export const isAssistantClaudeEffort = (value: unknown): value is AssistantClaudeEffort =>
  ASSISTANT_CLAUDE_EFFORTS.some(level => level === value);
/** A case-sensitive Custom server token, never a CLI argument or a local effort enum. */
export const isCustomReasoningEffortValue = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(value);
export const isClaudeCustomEffortValue = isCustomReasoningEffortValue;
export interface AssistantClaudeCustomEffortQuery {
  endpoint: string;
  model: string;
  claudeCustomAuth?: "bearer";
  connectionId?: string;
  /** Omit to reuse the same saved endpoint's credential, null for unauthenticated. */
  apiKey?: string | null;
}
export type AssistantClaudeCustomEffortCapabilities =
  | {status: "not-reported"}
  | {status: "failed"; reason: "http"; httpStatus: number}
  | {status: "failed"; reason: "server-error"; providerCode?: number}
  | {status: "failed"; reason: "timeout" | "network" | "invalid-response" | "too-large" | "invalid-request" | "unavailable" | "busy" | "cancelled"}
  | {status: "known"; levels: readonly AssistantClaudeEffort[]};
export type AssistantConnectionAuth = "chatgpt" | "codex-custom" | "claude-custom" | "claude-account";
export const LEGACY_CLAUDE_ACCOUNT_ID = "00000000-0000-4000-8000-000000000001";
export type AssistantSkillExclusions = Record<string, false | string[]>;
export interface AssistantSkillFolder {
  id: string; name: string; path: string;
  skills: {name: string}[]; unavailable?: boolean;
}
export interface AssistantConnection {
  /** Opaque model endpoint configuration identity, not a credential or credential hash. */
  providerRevision?: string;
  auth?: AssistantConnectionAuth;
  /** Claude Custom server only. Omit to use the Anthropic x-api-key header. */
  claudeCustomAuth?: "bearer";
  claudeNativeAccountId?: string;
  chatGPTAccountId?: string;
  /** ChatGPT uses its model catalog; Codex Custom may use a case-sensitive server token. */
  reasoningEffort?: string;
  /** Omitted: native Claude Code default. Account uses its catalog; Custom accepts a validated server token. */
  claudeEffort?: string;
  lifetime?: "session";
  chatGPTLinked?: boolean;
  id: string;
  name: string;
  agent: AssistantAgent;
  endpoint: string;
  model: string;
  /** Supplemental model instructions saved for this connection, not part of its identity. */
  systemPrompt?: string;
  skillExclusions?: AssistantSkillExclusions;
  envKeys: string[];
  /** Stored names marked Secret. Legacy connections without metadata protect every entry. */
  secretEnvKeys?: string[];
}
export interface AssistantConnectionInput {
  auth?: AssistantConnectionAuth;
  claudeCustomAuth?: "bearer";
  claudeNativeAccountId?: string;
  chatGPTAccountId?: string;
  /** ChatGPT uses its model catalog; Codex Custom may use a case-sensitive server token. */
  reasoningEffort?: string;
  /** Omitted: native Claude Code default. Account uses its catalog; Custom accepts a validated server token. */
  claudeEffort?: string;
  lifetime?: "session";
  id?: string;
  name: string;
  agent: AssistantAgent;
  endpoint: string;
  model: string;
  /** Omit to preserve. Empty or whitespace-only clears; otherwise preserve the exact text. */
  systemPrompt?: string;
  skillExclusions?: AssistantSkillExclusions;
  /** Omitting preserves existing entries. Supplying an object replaces them. */
  env?: Record<string, string>;
  /** Edit individual saved values without reading any of them into the UI. */
  envPatch?: Record<string, string | null>;
  /** Complete set of Secret marks for the resulting env. Omit to preserve existing marks. */
  secretEnvKeys?: string[];
}
export interface AssistantAttachment {
  kind: string;
  title: string;
  text: string;
}
export interface AssistantDraftRef {
  mode?: "profile-add";
  kind: "pipeline" | "workflow" | "config" | "dockerfile" | "profile" | "tool";
  path: string;
  version: string;
  digest: string;
}
export function assistantCatalogDocumentKind(intent: string) {
  if (intent === "project.document.catalog.pipeline") return "pipeline";
  if (intent === "project.document.catalog.workflow") return "workflow";
}
export function isAssistantCatalogDocumentName(value: unknown): value is string {
  return isProjectWorkflowName(value) && !/\.ya?ml$/i.test(value);
}
export type AssistantOperationMode = "plan" | "auto";
/** Live chat settings for a resumed stock question. Not tool permission. */
export type AssistantContinuationModes = {
  operationMode?: "review" | AssistantOperationMode;
  autonomous?: boolean;
};
/** An explicitly opened screen locator for a stock OpenCode send, never a grant. */
export type AssistantNativeSource =
  | { kind: "pipeline-catalog" }
  | { kind: "pipeline-file"; path: string };
/** Explicit data for this stock OpenCode send. Never a tool grant. */
export type AssistantTerminalOutput = {
  kind: "terminal-output";
  title: string;
  output: string;
  truncated?: true;
} & (
  // The command was still running at the time of capture; this is not live status.
  | { command: string; running: true; exitCode?: never }
  // Both boundaries were observed in the selected tab.
  | { command: string; exitCode: number; running?: never }
  // Explicit selection only; neither the command nor its outcome was observed.
  | { command?: never; exitCode?: never; running?: never }
);
export type AssistantNativeContextItem = AssistantNativeSource
  | { kind: "workflow-catalog" } | { kind: "profile-catalog" }
  | { kind: "workspace-file"; path: string }
  | { kind: "fragment"; title: string; text: string }
  | AssistantTerminalOutput
  | AssistantGitContextItem;
export interface AssistantPrompt {
  /** Passive navigation at submission; never a file or a tool permission. */
  screenContext?: import("./assistant-screen").AssistantScreenContext;
  draftRef?: AssistantDraftRef;
  nativeSource?: AssistantNativeSource;
  nativeContext?: readonly AssistantNativeContextItem[];
  /** One-shot reference to the exact Desktop error attachment. It is not persisted in the composer. */
  diagnosticRef?: string;
  /** A policy for this submitted turn, not a durable grant. */
  operationMode?: AssistantOperationMode;
  /** Disable interactive questions, independently of operation review. */
  autonomous?: boolean;
  question: string;
  intent: string;
  attachments: AssistantAttachment[];
  locale?: "en" | "ru";
}
export const ASSISTANT_PIPELINE_CREATE_FAILURES = [
  "invalid_input",
  "invalid_yaml",
  "denied",
  "cancelled",
  "already_exists",
  "unavailable",
] as const;
export type AssistantPipelineCreateFailure =
  (typeof ASSISTANT_PIPELINE_CREATE_FAILURES)[number];
export function isAssistantPipelineCreateFailure(
  value: unknown,
): value is AssistantPipelineCreateFailure {
  return (
    typeof value === "string" &&
    (ASSISTANT_PIPELINE_CREATE_FAILURES as readonly string[]).includes(value)
  );
}
export type AssistantToolState = "running" | "completed" | "failed" | "cancelled" | "unknown";
/** The public name of an installed OpenCode skill, not its result or filename. */
export function isAssistantSkillId(value: unknown): value is string {
  return typeof value === "string" && value.length <= 64 && /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value);
}
/** Activity may also carry the plugin-qualified skill ID reported by Claude. */
export function isAssistantActivitySkillId(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 129) return false;
  const ids = value.split(":");
  return ids.length <= 2 && ids.every(isAssistantSkillId);
}
export const CLAUDE_FILE_ACTIVITY_REASONS = [
  "outside-workspace", "review-unavailable", "not-approved", "invalid-input",
  "missing-write-arguments", "missing-file-path", "missing-write-content",
  "file-unread", "operation-failed", "review-changed",
] as const;
export type ClaudeFileActivityReason = typeof CLAUDE_FILE_ACTIVITY_REASONS[number];
export const ASSISTANT_WORKSPACE_TOOL_NAMES = ["read", "glob", "grep"] as const;
export const NATIVE_INSPECTION_TOOLS = [...ASSISTANT_WORKSPACE_TOOL_NAMES, "skill"] as const;
export type NativeInspectionTool = (typeof NATIVE_INSPECTION_TOOLS)[number];
export function isNativeInspectionTool(value: unknown): value is NativeInspectionTool {
  return (NATIVE_INSPECTION_TOOLS as readonly unknown[]).includes(value);
}
export type AssistantWorkspaceToolName = (typeof ASSISTANT_WORKSPACE_TOOL_NAMES)[number];
export function isAssistantWorkspaceToolName(value: unknown): value is AssistantWorkspaceToolName {
  return value === "read" || value === "glob" || value === "grep";
}
/** Display metadata only: one workspace-relative path or one search pattern. */
export function isAssistantWorkspaceToolArgument(name: AssistantWorkspaceToolName, value: unknown): value is string {
  return typeof value === "string" && value.length <= 512 && !!value.trim() &&
    !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}\uFFFD]/u.test(value) &&
    (name !== "read" || value === "." || (isOverviewPath(value) && isOverviewPath(value.normalize("NFKC"))));
}
export const NATIVE_ASSISTANT_INTERRUPTION = ["stopped", "disconnected", "interrupted"] as const;
export type NativeAssistantInterruption = (typeof NATIVE_ASSISTANT_INTERRUPTION)[number];
export const NATIVE_ASSISTANT_FAILURE = ["refresh", "account", "startup", "notSent"] as const;
export type NativeAssistantFailure = (typeof NATIVE_ASSISTANT_FAILURE)[number];
export const NATIVE_ASSISTANT_ISSUE_KINDS = [
  "requestRejected", "workspace", "authorization", "permission", "quota", "unsupported",
  "busy", "provider", "network", "stream",
  "streamIncomplete", "streamConnectionLost", "streamInvalid", "streamLimit",
  "worker", "empty", "checkpoint",
  "turnLimit", "replyLimit", "refused", "approvalDeclined", "agentCancelled", "toolUnconfirmed",
  "journal", "relay", "acpTransport", "acpProtocol", "acpRequest",
] as const;
export const NATIVE_ASSISTANT_MODEL_PHASES = ["notSeen", "gateway", "forwarded", "completed"] as const;
/** Outcome of the agent turn, independent of network responses and tool receipts. */
export const ASSISTANT_EXECUTION_OUTCOMES = ["succeeded", "failed", "interrupted", "unconfirmed"] as const;
export type AssistantExecutionOutcome = typeof ASSISTANT_EXECUTION_OUTCOMES[number];
export interface AssistantTurnOutcome {
  execution: AssistantExecutionOutcome;
  /** Whether the native state for continuing THIS turn was saved (not the visible transcript). */
  history: "saved" | "notSaved";
}
// Compatibility with existing OpenCode session records.
export const OPEN_CODE_EXECUTION_OUTCOMES = ASSISTANT_EXECUTION_OUTCOMES;
export type OpenCodeExecutionOutcome = AssistantExecutionOutcome;
export type OpenCodeOutcome = AssistantTurnOutcome;
export const NATIVE_CONTINUATION_STAGES = ["settle", "capture", "store"] as const;
export interface NativeAssistantIssue {
  /** Present only for an upstream rejection of this explicit custom-model choice. */
  rejectedClaudeEffort?: string;
  /** Only a confirmed Responses API rejection of the configured Custom value. */
  rejectedCodexEffort?: string;
  /** Last observed continuation step, independent of the model's HTTP status. */
  continuationStage?: (typeof NATIVE_CONTINUATION_STAGES)[number];
  kind: (typeof NATIVE_ASSISTANT_ISSUE_KINDS)[number];
  status?: number;
  round?: number;
  /** Transport attempts within this model request, not agent/tool replays. */
  attempts?: number;
  /** Response bytes were written toward the local agent, not necessarily shown or acted on. */
  streamForwarded?: boolean;
  requestId?: string;
  modelPhase?: (typeof NATIVE_ASSISTANT_MODEL_PHASES)[number];
}
export const ASSISTANT_WORKSPACE_READ_FAILURES = ["invalid_input", "not_found", "protected_content", "unavailable"] as const;
export type AssistantWorkspaceReadFailure = (typeof ASSISTANT_WORKSPACE_READ_FAILURES)[number];
export function isAssistantWorkspaceReadFailure(value: unknown): value is AssistantWorkspaceReadFailure {
  return typeof value === "string" && (ASSISTANT_WORKSPACE_READ_FAILURES as readonly string[]).includes(value);
}
/** Desktop display metadata, not input to a model or permission to execute. */
export interface AssistantBackgroundTask {
  output?: string;
  truncated?: true;
  id: string;
  state: "running" | "completed" | "failed" | "cancelled" | "unknown";
  exitCode?: number;
}
export interface AssistantToolActivity {
  background?: AssistantBackgroundTask;
  id: number;
  name: string;
  state: AssistantToolState;
  /** Bounded, verified tool argument, for live progress. */
  argument?: string;
  /** Bounded verified Desktop metadata, never the tool's raw result. */
  receipt?: string;
  /** Fixed failure code from the Desktop pipeline broker, never provider text. */
  pipelineCreateFailure?: AssistantPipelineCreateFailure;
  /** Stable Desktop diagnostic, not a raw tool exception. */
  readFailure?: AssistantWorkspaceReadFailure;
}
export interface AssistantTurnProgress {
  revision: number;
  text: string;
  /** Journaled follow-ups for the active turn only. */
  followUps?: AssistantFollowUp[];
  /** Host-verified, redacted attachment for this exact diagnostic turn. */
  errorDetails?: string;
  /** Presentation only: a proposal is streaming, not validated or actionable yet. */
  phase?: "preparing-draft";
  /** Live OpenCode reads/searches only. No arguments, results, or execution authority. */
  workspaceReads?: number;
  tools: AssistantToolActivity[];
}
export interface AssistantFollowUp {
  /** Captured at submission. Older rows may not have screen metadata. */
  screenContext?: AssistantPrompt["screenContext"];
  id: string;
  text: string;
  /** Absent after confirmed delivery. None of these states permits a replay. */
  delivery?: "waiting"|"notDelivered"|"unknown";
  attachments?: AssistantAttachment[];
  sentContext?: readonly AssistantNativeContextItem[];
}
export type ClaudeTurnFailureReason = "localImage" | "accountAuth" | "endpointAuth" | "noAnswer"
  | "max_tokens" | "max_turn_requests" | "refusal" | "cancelled" | "runtimeClosed" | "runtimeLimit" | "runtimeStream";
export interface AssistantMessage {
  /** Captured at submission. Older rows may not have screen metadata. */
  screenContext?: AssistantPrompt["screenContext"];
  /** Sanitized host observation about this failed native turn, not a retry grant. */
  claudeFailure?: ClaudeTurnFailureReason;
  /** User inputs actually accepted during this user row's native turn. Not replay instructions. */
  followUps?: AssistantFollowUp[];
  /** Main-recorded interruption. This is evidence, never a retry grant. */
  nativeInterruption?: NativeAssistantInterruption;
  /** Main-classified failure only. Never provider text, request payloads, or a retry grant. */
  nativeIssue?: NativeAssistantIssue;
  /** Absent in older chats and on ordinary parked questions. Not authority to rerun anything. */
  openCodeOutcome?: OpenCodeOutcome;
  /** Recorded execution and continuation state; absent for legacy rows and pending interactions. */
  assistantTurnOutcome?: AssistantTurnOutcome;
  /** Fixed Main-owned reason for a failure before any prompt was sent. */
  nativeFailure?: NativeAssistantFailure;
  profilePatch?: import("./assistant-profile-patch").AssistantProfilePatch;
  draftRef?: AssistantDraftRef;
  intent?: string;
  /** Provenance only: this answer may contain material read by workspace tools. */
  workspaceRead?: true;
  attachments?: AssistantAttachment[];
  /** OpenCode badge snapshot accepted with this user row; never delivery evidence or a replay source. */
  sentContext?: readonly AssistantNativeContextItem[];
  role: "assistant" | "user";
  text: string;
  /** Catalog authoring may suggest a validated basename, never a destination path. */
  proposal?: { text: string; name?: string };
  /** View-local identity for dismissing this exact named catalog draft. */
  catalogProposalId?: string;
  /** Basename of a dismissed catalog draft; no source or file action remains. */
  dismissedCatalogProposal?: string;
  sources?: string[];
  operations?: unknown[];
  receipts?: string[];
  toolActivity?: AssistantToolActivity[];
  /** Resolved questions and visible context, never another actionable card. */
  questionExchanges?: { context: string; prompt: string; answer?: string }[];
}
export interface AssistantChat {
  /** Display-only suggestions for this generation; never trusted back from the renderer. */
  skillCommands?: import("./assistant-skill-command").SkillSlashOption[];
  /** Host-selected experimental backend. Not a renderer preference or an authorization. */
  backend?: "opencode-native-exa";
  /** The current saved file may be included as a path hint, not an authorization. */
  nativeSelectedFile?: true;
  /** Display-only notification that tools are scoped to the eligible workspace. */
  nativeWorkspaceTools?: true;
  /** Host-selected native SDK supports the shared action modes and question cards. */
  nativeModes?: true;
  /** Host-selected Claude account with live action approvals. */
  claudeLiveActions?: true;
  /** Host-qualified Claude Custom workspace tools and live action modes. */
  claudeLiveDiagnostics?: true;
  /** The host qualified a review from stock OpenCode rather than a projected write. */
  nativeStockExecution?: true;
  /** An outstanding native question was produced in explicitly selected Plan. */
  nativeQuestionPlan?: true;
  /** The native route accepts a host-resolved Desktop error attachment. */
  nativeDiagnostics?: true;
  /** The host can attach one recorded Desktop error to a regular send. */
  desktopDiagnostics?: true;
  /** Display-only history during the undo window. Never part of the new model context. */
  resetUndo?: { token: string; expiresAt: number; previousMessages: AssistantMessage[] };
  /** Retryable only when Desktop proved that no request reached the agent. */
  retry?: { id: string; messageIndex: number; reason?: string };
  /** Only while this Desktop session holds evidence for this exact failed turn. */
  recovery?: { id: string; messageIndex: number; reason?: string };
  /** A Desktop-owned interaction, independent of the agent's live request. */
  interaction?: AssistantDeferredInteraction;
  handle: string;
  generation: number;
  messages: AssistantMessage[];
  composer?: AssistantPrompt;
}
export interface AssistantPermission {
  id: string;
  label: string;
  detail: string;
  /** Presentation only: identifies a qualified native shell detail. */
  bashPreview?: "command" | "pipeline-info";
  /** Presentation of the effective workspace Bash scope; not an execution grant. */
  nativeBashUserScope?: true;
  nativeBashBackground?: true;
  nativeBashAllowedDomains?: string[];
  nativeBashTimeoutMs?: number;
  /** Presentation only: a unified diff from a stock Claude Code edit. */
  nativePatch?: true;
  path?: string;
  /** Host-prepared follow-up included in the same write approval. */
  check?: "pipeline-info";
  /** An exact check of the same saved revision, called by the model after approval. */
  followUpCheck?: "pipeline-info" | "shell-syntax";
  mutates: boolean;
  /** The trusted renderer checks the current draft without asking for a click. */
  automatic?: true;
}
export interface AssistantQuestionSpec {
  prompt: string;
  /** Bounded Markdown the user needs to answer the question. */
  context?: string;
  mode: "text" | "single" | "multiple" | "binary";
  options: { id: string; label: string; description?: string }[];
  allowCustom: boolean;
}
export interface AssistantUserQuestion extends AssistantQuestionSpec {
  id: string;
}
export type AssistantQuestionAnswer =
  | { action: "accept"; optionIds?: string[]; text?: string }
  | { action: "decline" };
export type AssistantQuestionResolution =
  | AssistantQuestionAnswer
  | { action: "cancel" };
export type AssistantInteractionDecision =
  | { kind: "action"; allow: boolean }
  | { kind: "question"; answer: AssistantQuestionAnswer }
  | { kind: "cancel" };

export type AssistantDeferredInteraction = {
  id: string;
  status: "waiting" | "executing" | "ready" | "unknown";
  /** Existing assistant message to update on continuation, not a new turn. */
  messageIndex?: number;
} & (
  | { kind: "action"; permission: AssistantPermission }
  | { kind: "question"; question: AssistantUserQuestion; focusedDiagnostic?: true }
);

export type AssistantAccountStatus = { linked: boolean; label?: string };
export type AssistantChatGPTAccount = AssistantAccountStatus & { id: string };
export type AssistantChatGPTModel = {
  id: string;
  name: string;
  /** Default usable context reported by the provider; excludes experimental maxima. */
  contextWindowTokens?: number;
  reasoningEfforts?: readonly AssistantCodexReasoningEffort[];
};
export type PrivateClaudeRuntimeStatus =
  | { state: "unsupported" | "missing" | "checking" | "verifying" | "installing" | "installed" | "failed" | "cancelled" }
  | { state: "downloading"; downloadedBytes?: number; totalBytes?: number };
/** Native Claude Code owns the login and its storage, not the Desktop bridge. */
export type ClaudeNativeAccountStatus = {
  state: "unsupported" | "runtime-required" | "signed-out" | "signing-in" | "connected" | "failed";
  /** Optional display metadata reported by the matching signed-in profile. */
  email?: string;
};
export type AssistantClaudeNativeAccount = ClaudeNativeAccountStatus & {
  id: string;
};
export type AssistantClaudeNativeModel = {
  id: string; name: string;
  /** Absent: unprobed or unverifiable. Empty: explicitly unsupported. */
  efforts?: readonly AssistantClaudeEffort[];
};
export function isClaudeNativeModelId(value: unknown): value is string {
  return typeof value === "string" && value !== "default" && value.length <= 128 &&
    /^[\w][\w.:/-]*(?:\[1m\])?$/.test(value);
}
export type ClaudeNativeSignInRequest =
  | { accountId: string; add?: never }
  | { add: true; accountId?: never };
export interface AssistantAPI {
  assistantSkillFolders?(): Promise<AssistantSkillFolder[]>;
  assistantPickSkillFolder?(): Promise<AssistantSkillFolder|null>;
  assistantAddSkillFolder?(id:string, name:string): Promise<void>;
  assistantRemoveSkillFolder?(id:string): Promise<void>;
  verifyDiagnosticFailure?(value: {scope:ScopeRef|null; ref:string}): Promise<boolean>;
  savedConnectionsLocked?(): Promise<boolean>;
  unlockSavedConnections?(): Promise<AssistantConnection[]>;
  listChatGPTAccounts?(): Promise<AssistantChatGPTAccount[]>;
  signInChatGPTAccount?(id?: string): Promise<AssistantChatGPTAccount>;
  cancelChatGPTAccountSignIn?(): Promise<void>;
  signOutChatGPTAccount?(id: string): Promise<{ remoteRevoked: boolean }>;
  listChatGPTModels?(id: string): Promise<AssistantChatGPTModel[]>;
  importPrivateClaude?:()=>Promise<"installed"|"cancelled">;
  privateClaudeRuntimeStatus?(): Promise<PrivateClaudeRuntimeStatus>;
  installPrivateClaude?(): Promise<"installed"|"cancelled">;
  cancelPrivateClaudeInstall?(): Promise<void>;
  claudeNativeAccountStatus?(): Promise<ClaudeNativeAccountStatus>;
  listClaudeNativeAccounts?(): Promise<AssistantClaudeNativeAccount[]>;
  getClaudeCustomEffortCapabilities?(input: AssistantClaudeCustomEffortQuery): Promise<AssistantClaudeCustomEffortCapabilities>;
  listClaudeNativeModels?(accountId: string, model?: string): Promise<AssistantClaudeNativeModel[]>;
  signInClaudeNativeAccount?(request?: ClaudeNativeSignInRequest): Promise<ClaudeNativeAccountStatus>;
  cancelClaudeNativeAccountSignIn?(accountId?: string): Promise<ClaudeNativeAccountStatus>;
  signOutClaudeNativeAccount?(accountId?: string): Promise<ClaudeNativeAccountStatus>;
  listSavedArchives(): Promise<
    { id: string; ownerLabel: string; label: string; generation: number }[]
  >;
  readSavedArchive(id: string): Promise<AssistantChat>;
  clearSavedArchive(id: string, generation: number): Promise<void>;
  archives(
    scope: ScopeRef | null,
  ): Promise<{ id: string; label: string; generation: number }[]>;
  readArchive(scope: ScopeRef | null, id: string): Promise<AssistantChat>;
  clearArchive(
    scope: ScopeRef | null,
    id: string,
    generation: number,
  ): Promise<void>;
  pendingQuestion?(
    handle: string,
    generation: number,
  ): Promise<AssistantUserQuestion | null>;
  answerQuestion?(
    handle: string,
    generation: number,
    id: string,
    answer: AssistantQuestionAnswer,
  ): Promise<void>;
  /** Never starts another turn. idle means the native prompt did not consume this input. */
  steer?(handle:string, generation:number, turnToken:string, messageId:string, prompt:AssistantPrompt): Promise<"admitted"|"accepted"|"idle">;
  /** Applies to future permissions in the exact active turn; no stored approval is changed. */
  setLiveAuto?(handle: string, generation: number, turnToken: string, enabled: boolean): Promise<boolean>;
  backgroundTasks?(handle: string, generation: number): Promise<AssistantBackgroundTask[]>;
  stopBackgroundTask?(handle: string, generation: number, id: string): Promise<boolean>;
  permissions(
    handle: string,
    generation: number,
  ): Promise<AssistantPermission[]>;
  decide(
    handle: string,
    generation: number,
    id: string,
    allow: boolean,
  ): Promise<void>;
  listConnections(): Promise<AssistantConnection[]>;
  saveConnection(input: AssistantConnectionInput): Promise<AssistantConnection>;
  removeConnection(id: string): Promise<void>;
  checkConnection(id: string): Promise<{ available: boolean; message: string }>;
  /** The retired app-diagnostics argument is a compatibility alias for the normal general chat. */
  open(scope: ScopeRef | null, connectionId: string, purpose?: "app-diagnostics"): Promise<AssistantChat>;
  dismissCatalogProposal(handle: string, generation: number, messageIndex: number, proposalId: string): Promise<void>;
  clear(handle: string, generation: number): Promise<AssistantChat>;
  beginReset(handle: string, generation: number, immediate?: true): Promise<AssistantChat>;
  undoReset(handle: string, generation: number, token: string): Promise<AssistantChat>;
  cancel(handle: string, generation: number, turnToken?: string): Promise<void>;
  send(
    handle: string,
    generation: number,
    input: AssistantPrompt,
    turnToken?: string,
  ): Promise<AssistantChat>;
  finishFromEvidence?(handle: string, generation: number, recoveryId: string, turnToken?: string): Promise<AssistantChat>;
  retry?(handle: string, generation: number, retryId: string, turnToken?: string): Promise<AssistantChat>;
  resolveInteraction?(
    handle: string,
    generation: number,
    interactionId: string,
    decision: AssistantInteractionDecision,
  ): Promise<AssistantChat>;
  continueInteraction?(
    handle: string,
    generation: number,
    interactionId: string,
    turnToken?: string,
    modes?: AssistantContinuationModes,
  ): Promise<AssistantChat>;
  progress?(
    handle: string,
    generation: number,
    turnToken: string,
    lastRevision?: number,
  ): Promise<AssistantTurnProgress | null>;
  saveComposer(
    handle: string,
    generation: number,
    input: AssistantPrompt,
  ): Promise<void>;
}


/** Claude local/API/custom differ in model transport, not in the scope's harness. */
export const usesClaudeEndpoint = (row: { agent:string; auth?:string } | undefined) =>
  row?.agent === "claude" && (row.auth === undefined || row.auth === "claude-custom");

/** Mirrors the authoritative saved account identity, never connection name or model. */
export function isSavedLinkedChatGPTAccount(row: AssistantConnection | undefined) {
  return row?.agent === "codex" && row.auth === "chatgpt" &&
    row.chatGPTLinked === true && row.lifetime === undefined &&
    typeof row.chatGPTAccountId === "string" && !!row.chatGPTAccountId;
}

/** ACP can carry the route alongside an explicit source on a real Claude or saved Codex Account chat. */
export function usesLegacyScreenContext(row: AssistantConnection | undefined) {
  return row?.agent === "claude" || isSavedLinkedChatGPTAccount(row);
}

/** Native routes that accept a passive public screen locator on an actual turn. */
export function usesNativeScreenContext(row: Pick<AssistantConnection, "agent"> | undefined) {
  return row?.agent === "codex" || row?.agent === "qwen";
}

export function usesOpenCodeEndpoint(row: Pick<AssistantConnection,"agent"|"auth"> | undefined) {
  return row !== undefined && (
    (row.agent === "qwen" || row.agent === "opencode") && row.auth === undefined ||
    row.agent === "codex" && (row.auth === undefined || row.auth === "codex-custom")
  );
}
