import { ToolbarActions } from "../ToolbarActions";
import { changeBlockCapture, wholeCapturedFilePath } from "./document-context";
import { isAssistantPublicScreenHint } from "../../shared/assistant-memory";
import { ActiveScreenView, useActiveScreenRegistration } from "./active-screen-view";
import { assistantScreenContext, assistantScreenContextSchema, assistantScreenPlace, assistantProjectSection } from "../../shared/assistant-screen";
import { SkillCommandInput } from "./SkillCommandInput";
import { isProcessCatalogKind } from "../../shared/assistant-process-catalogs";
import { claudeFailureMessages } from "../../shared/claude-turn-failure";
import { assistantGitContextSchema, isAssistantGitContext, type AssistantGitContextItem } from "../../shared/assistant-git-context";
import {
  ConversationHistory,
  HistoryQuoteAction,
  historyQuote,
  QUOTE_KIND,
} from "./ConversationHistory";
import { DraftConflictReview } from "./DraftConflictReview";
import { ProfilePatchReview } from "./ProfilePatchReview";
import { createdWorkspacePath, StopBackgroundButton, ToolActivity } from "./ToolReceipt";
import { QuestionExchangeHistory, UserQuestionCard, questionAnswerLabel } from "./UserQuestionCard";
import type { AssistantBackgroundTask, AssistantPrompt } from "../../shared/assistant";
import {
  createContext,
  createElement,
  Fragment,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  canRebindDraft,
  rebindDraft,
  useDraftRegistryVersion,
} from "./draft-rebind";
import { AssistantMarkdown } from "./AssistantMarkdown";
import { AssistantContextBadge, AssistantScreenBadge } from "./AssistantContextBadge";
import { AssistantApprovalCard } from "./AssistantApprovalCard";
import { parseStockBashReview } from "./AssistantBashReview";
import { ConversationResetControl, FollowUpMessages, PreviousConversation } from "./ConversationReset";
import { AssistantSmoothReply } from "./AssistantSmoothReply";
import { PipelineAssistantHint } from "./PipelineAssistantHint";
import { AssistantModePicker, type ActionMode } from "./AssistantModePicker";
import { Sparkles, X, Settings2, FilePenLine, Globe2 } from "lucide-react";
import { t, getLocale } from "../../shared/i18n";
import { isAssistantWorkspaceLocatorPath } from "../../shared/assistant-workspace-path";
import { gitFilePathSchema } from "../../shared/git-workspace";
import type { ScopeRef } from "../../shared/context";
import {
  usesLegacyScreenContext, usesNativeScreenContext,
  assistantCatalogDocumentKind,
  isAssistantCatalogDocumentName,
  NATIVE_ASSISTANT_ISSUE_KINDS, NATIVE_ASSISTANT_MODEL_PHASES, isCustomReasoningEffortValue,
} from "../../shared/assistant";
import type {
  AssistantChat,
  AssistantConnection,
  AssistantContinuationModes,
  AssistantDeferredInteraction,
  AssistantInteractionDecision,
  AssistantMessage,
  AssistantNativeContextItem,
  AssistantPermission,
  AssistantQuestionAnswer,
  AssistantTurnProgress,
  AssistantUserQuestion,
} from "../../shared/assistant";
import { HintButton } from "../ActionHint";
import { ReloadConfirmation } from "../TaskReloadConfirmation";
import {
  addFragments,
  asEvidence,
  cleanEvidence,
  checkNativeContextLocators,
  explicitNativeContext,
  mergeNativeContext,
  nativeContextItemKey,
  withProcessCatalogs,
  PIPELINE_PATH_KIND,
  scopeKey,
  type Evidence,
  type AssistantSource,
  type CaptureOptions,
  type PipelineHint,
} from "./compose";
import { useLocale } from "../useLocale";
import { useWorkspaceConnection } from "./use-workspace-connection";
import { AssistantSendQueue, type AssistantQueuedMessage } from "./SendQueue";
import {
  assistantComposerKey,
  AssistantQueuePanel,
  AssistantSendControls,
} from "./ComposerControls";
import "./assistant.css";
export type { AssistantSource, CaptureOptions } from "./compose";

type Composer = { question: string; intent: string; attachments: Evidence[] };
type ResetPlacement = "header" | "hint";
// Help is UI-only. Anchor it to a count of real messages without inserting
// anything into the agent transcript, queue, saved drafts or host history.
type HelpRows = ReadonlyMap<number, PipelineHint>;
type PipelineHelpView = { tail?: PipelineHint; rows: HelpRows; beforeReset?: HelpRows };
const emptyHelpView = (): PipelineHelpView => ({ rows: new Map() });
function helpAt(rows: HelpRows | undefined, count: number) {
  const hint = rows?.get(count);
  return hint && <PipelineAssistantHint hint={hint} />;
}
const isSelectionAttachment = (a: Evidence) =>
  a.kind === "fragment" && !wholeCapturedFilePath(a.title) && !changeBlockCapture(a.title);
const retainedEvidence = (a: Evidence) =>
  a.kind === "fragment" || a.kind === QUOTE_KIND || isProcessCatalogKind(a.kind ?? "");
const empty = (): Composer => ({
  question: "",
  intent: "screen.help",
  attachments: [],
});
type PublishOpenCodeFile = (ticket: import("../../shared/opencode-editor-publication").OpenCodeEditorTicket) => Promise<unknown>;
type Panel = {
  isOpen: boolean;
  close: () => void;
  toggle: () => void;
  capture: (opts: CaptureOptions) => Promise<boolean>;
  overviewDirty?: (scope: ScopeRef, path: string) => boolean;
  /** Invoke only after the active UI has approved a typed Main offer. */
  publishOpenCodeFile?: PublishOpenCodeFile;
};
const Context = createContext<Panel | null>(null);
// Only contextual Help icons subscribe. Typing, countdown ticks and reply updates
// cannot change this primitive key or rerender the project editors.
const ActivePipelineHint = createContext<string | null>(null);
const PipelineCatalogAttached = createContext(false);
const pipelineHintKey = (owner: ScopeRef | null, hint: PipelineHint) =>
  JSON.stringify([keyOf(owner), hint]);
const detached: Panel = {
  isOpen: false,
  close: () => {},
  toggle: () => {},
  capture: async () => false,
};
export const useAssistant = () => useContext(Context) ?? detached;
export function AssistantIcon({
  whenPipelineCatalogAttached,
  ...props
}: CaptureOptions & { whenPipelineCatalogAttached?: CaptureOptions | null }) {
  const ctrl = useContext(Context);
  if (!ctrl || !window.goga?.assistant) return null;
  const button = (options: CaptureOptions, pressed?: boolean) => (
    <HintButton
      type="button"
      className={"assistant-icon " + (options.className ?? "")}
      disabled={options.disabled}
      aria-label={options.label}
      aria-pressed={pressed}
      hint={options.label}
      onMouseDown={(e) => {
        e.preventDefault();
      }}
      onClick={(e) => {
        e.stopPropagation();
        void ctrl.capture(options);
      }}
    >
      <Sparkles size={16} aria-hidden="true" />
    </HintButton>
  );
  const icon = (options: CaptureOptions) => {
    if (!options.pipelineHint) return button(options);
    const key = pipelineHintKey(options.owner, options.pipelineHint);
    return <ActivePipelineHint.Consumer>{active => button(options, key === active)}</ActivePipelineHint.Consumer>;
  };
  if (whenPipelineCatalogAttached === undefined) return icon(props);
  return (
    <PipelineCatalogAttached.Consumer>
      {attached => icon(attached && whenPipelineCatalogAttached ? whenPipelineCatalogAttached : props)}
    </PipelineCatalogAttached.Consumer>
  );
}
export function AssistantHeader() {
  const ctx = useAssistant();
  useLocale();
  return !window.goga?.assistant ? null : (
    <button
      className="assistant-header"
      type="button"
      aria-expanded={ctx.isOpen}
      onClick={ctx.toggle}
    >
      <Sparkles size={16} />
      {t("assistant.name")}
    </button>
  );
}
type BoundSource = { source: AssistantSource; intent: string; pipelineHint?: PipelineHint };
type Proposal = NonNullable<AssistantMessage["proposal"]>;
function canApplyProposal(proposal: Proposal, source: AssistantSource) {
  return !!source.applyDraft && (
    assistantCatalogDocumentKind(source.intent ?? "")
      ? isAssistantCatalogDocumentName(proposal.name)
      : proposal.name === undefined
  );
}
type Choice = {
  owner: ScopeRef | null;
  id: number;
  opts: CaptureOptions;
  resolve: (ok: boolean) => void;
};
type TurnModes = Pick<AssistantPrompt, "operationMode" | "autonomous">;
type ChatModes = TurnModes & { autoGrant?: object; modeSelected?: true };
const standardModes: ChatModes = {};
const nativeExa = (chat?: AssistantChat | null) => chat?.backend === "opencode-native-exa";
const canAttachDesktopError = (chat: AssistantChat) =>
  (nativeExa(chat) ? chat.nativeDiagnostics : chat.desktopDiagnostics) === true;
function nativeTextPrompt(
  question: string, locale?: AssistantPrompt["locale"],
  draftRef?: AssistantPrompt["draftRef"], modes?: TurnModes, nativeContext?: AssistantPrompt["nativeContext"],
): AssistantPrompt {
  return { question, intent: "screen.help", attachments: [],
    ...(locale && { locale }),
    ...(nativeContext?.length ? { nativeContext: nativeContext.map(item => ({ ...item })) }
      : draftRef ? { draftRef: { ...draftRef } } : {}),
    ...(modes?.operationMode && { operationMode: modes.operationMode }),
    ...(modes?.autonomous && { autonomous: true }),
  };
}
/** Never persisted: a reopened confirmation needs its own user decision. */
type CheckedRepairGrant = { key: string; at: number; id: string; epoch: number; token: object; path: string };
function pipelineCheckPath(p: AssistantPermission): string | undefined {
  const stem = /^\.goga\/pipelines\/([^/]+)\.yml$/.exec(p.path ?? "")?.[1];
  if (!p.mutates || !isAssistantCatalogDocumentName(stem)) return undefined;
  return p.label === "bash_check" || p.label === "bash" ||
    (p.check === "pipeline-info" && ["create_project_pipeline", "file.create", "workspace_replace", "file.edit"].includes(p.label))
    ? p.path : undefined;
}
/** Native OpenCode owns these requests; a review can cover multiple files
 * or an arbitrary Bash command. Only projected mutations have a single
 * Desktop-managed target and use the selected-file editor veto. */
function isStockPermission(chat: AssistantChat | null | undefined, p: AssistantPermission) {
  return nativeExa(chat) && chat?.nativeStockExecution === true &&
    (p.label === "stock_edit" || p.label === "stock_exec");
}

/** The subscription runner's exact deferred command has no single file to
 * check for drafts. Its host-owned action still requires scoped approval. */
function isClaudeSubscriptionBash(connection: AssistantConnection | undefined, permission: AssistantPermission) {
  return connection?.agent === "claude" && connection.auth === "claude-account" &&
    permission.mutates && permission.automatic !== true && isExactClaudeBash(permission);
}

function isLiveBashCandidate(p: AssistantPermission) {
  // A legacy named pipeline check carries its exact file. A command review
  // may never borrow that file-based route or skip the workspace binding.
  return p.label === "bash" && (p.bashPreview === "command" || p.path === undefined);
}

function isExactClaudeBash(permission: AssistantPermission) {
  return permission.label === "bash" && permission.bashPreview === "command" &&
    permission.path === undefined && permission.check === undefined &&
    permission.followUpCheck === undefined && !!parseStockBashReview(permission.detail);
}

// A native Auto edit carries just the host-validated target, not a human
// diff or a generic workspace locator (which excludes project profiles).
function isExactClaudeAutoPatch(p: AssistantPermission) {
  return p.label === "file.edit" && p.nativePatch === true && p.automatic === true && p.mutates === true &&
    p.detail === p.path && gitFilePathSchema.safeParse(p.path).success && !/[\r\n\t\\]/.test(p.detail) &&
    p.check === undefined && p.followUpCheck === undefined && p.bashPreview === undefined &&
    p.nativeBashUserScope === undefined && p.nativeBashBackground === undefined &&
    p.nativeBashAllowedDomains === undefined && p.nativeBashTimeoutMs === undefined;
}

function usesClaudeLiveActions(chat: AssistantChat | null | undefined,
  connection: AssistantConnection | undefined, owner: ScopeRef | null) {
  return !!owner && connection?.agent === "claude" &&
    (connection.auth === "claude-account" && chat?.claudeLiveActions === true ||
      (connection.auth === "claude-custom" || connection.auth === undefined) && chat?.claudeLiveDiagnostics === true);
}

function canReviewLivePermission(p: AssistantPermission, mode: TurnModes["operationMode"],
  nativeModes: boolean, claudeLive: boolean, scopedOwner: boolean) {
  if (p.automatic === true || (mode === "plan" && p.mutates)) return false;
  if (claudeLive && !p.mutates && ["read", "grep", "glob", "skill"].includes(p.label))
    return scopedOwner; // A pending manual vote remains visible after a live switch to Auto.
  if (isLiveBashCandidate(p))
    // Only the host can mark the exact permission read-only.
    return claudeLive && scopedOwner && isExactClaudeBash(p);
  if (claudeLive && mode === "auto" && p.label === "file.edit" && p.nativePatch === true)
    return scopedOwner && p.mutates && isAssistantWorkspaceLocatorPath(p.path);
  if (claudeLive && mode === "auto" && p.label === "bash_check")
    return scopedOwner && p.mutates === true && isAssistantWorkspaceLocatorPath(p.path);
  return !mode || nativeModes || (claudeLive && p.mutates === false &&
    (p.label === "web_search" || p.label === "web_fetch"));
}

function checkedRepairPath(p: AssistantPermission): string | undefined {
  return p.mutates && p.followUpCheck === "shell-syntax" &&
    (p.label === "workspace_replace" || p.label === "file.edit") ? p.path : pipelineCheckPath(p);
}
type SubmittedComposer = {
  readonly route: string;
  readonly key: string;
  readonly draft: Composer;
  readonly source: BoundSource | null;
  readonly contextItems: readonly AssistantNativeContextItem[];
  readonly preparedFor: string | null;
};
type PreparedSend = {
  prompt: AssistantPrompt;
  source: BoundSource | null;
  submittedComposer?: SubmittedComposer;
  /** A queue may be resumed after a reset, but its old source cannot move generations. */
  nativeContextView?: { readonly route: string; readonly key: string };
  gitContext?: { readonly route: string; readonly key: string; readonly verify: readonly (() => Promise<void>)[] };
  autoGrant?: object;
};
function queuedModes(prepared: PreparedSend, current: ChatModes): TurnModes {
  const sent = prepared.prompt;
  // Turning Auto off before dispatch revokes automatic approval for any
  // queued operation. Enabling Auto later is not a grant for an old message.
  const operationMode =
    sent.operationMode === "plan" || current.operationMode === "plan"
      ? "plan"
      : sent.operationMode === "auto" && current.operationMode === "auto" &&
          prepared.autoGrant && prepared.autoGrant === current.autoGrant
        ? "auto"
        : undefined;
  return {
    ...(operationMode ? { operationMode } : {}),
    ...(sent.autonomous ? { autonomous: true } : {}),
  };
}
function outboundPrompt(
  prepared: PreparedSend, current: AssistantChat, route: string, key: string, modes: ChatModes,
): AssistantPrompt {
  const { operationMode: _oldMode, autonomous: _oldAutonomy, ...base } = prepared.prompt;
  const queued = { ...base, ...queuedModes(prepared, modes) };
  if (!nativeExa(current)) return queued;
  const sentContext = current.nativeStockExecution && prepared.nativeContextView?.route === route &&
    prepared.nativeContextView.key === key ? queued.nativeContext : undefined;
  return {
    ...nativeTextPrompt(queued.question, queued.locale,
      current.nativeSelectedFile ? queued.draftRef : undefined, current.nativeModes ? queued : undefined, sentContext),
    ...(queued.screenContext && {screenContext:queued.screenContext}),
    ...(queued.diagnosticRef && { diagnosticRef: queued.diagnosticRef }),
  };
}
type FollowUp = NonNullable<AssistantMessage["followUps"]>[number];

// A progress receipt can arrive before the admission reply across IPC. Keep one
// row per message and never downgrade a known terminal delivery to waiting.
function mergeFollowUps(current: FollowUp[] = [], incoming: FollowUp[]): FollowUp[] {
  const rows = new Map(current.map(row => [row.id, row]));
  for (const row of incoming) {
    const known = rows.get(row.id);
    if (!known || known.delivery === "waiting" || row.delivery !== "waiting") rows.set(row.id, row);
  }
  return [...rows.values()];
}

type SendFlight = {
  done: Promise<void>;
  reply?: AssistantChat;
  cancellation?: Promise<void>;
  pendingComposer?: { snapshot: AssistantPrompt };
  recoveryIndex?: number;
  claudeQuestionContinuation?: true;
  messageId: string;
  diagnosticRef?: string;
  sentContext?: AssistantMessage["sentContext"];
  screenContext?: AssistantPrompt["screenContext"];
  attachments?: AssistantMessage["attachments"];
  route: string;
  ownerKey: string;
  modes: TurnModes;
  liveAutoSwitchable?: true;
  steerIdle?: true;
  followUps?: FollowUp[];
  followUpDiagnostics?: Set<string>;
  liveAutoRequest?: { enabled: boolean; applied: boolean };
  syncingLiveAuto?: Promise<void>;
  submittedPermissions: Set<string>;
  visiblePermissionPoll?: true;
  voteAutomatic?: (permission: AssistantPermission, visible: () => boolean) => Promise<void>;
  dispatched: boolean;
  cancelled: boolean;
  latestQuestionId?: string;
  answeredQuestionId?: string;
  turnToken?: string;
  question: string;
};
function flightAutoEnabled(flight: SendFlight) {
  return flight.liveAutoRequest ? flight.liveAutoRequest.enabled && flight.liveAutoRequest.applied
    : flight.modes.operationMode === "auto";
}
function manualApprovalMode(flight: SendFlight) {
  // A live-capable host can leave manual cards open or issue new ones in
  // either mode. Its per-card automatic flag, not the old prompt, controls them.
  return flight.liveAutoSwitchable ? undefined : flight.modes.operationMode;
}
type ClearConfirmation = {
  key: string;
  epoch: number;
  flight?: SendFlight;
  interactionId?: string;
};
type QuestionView =
  | { flight: SendFlight; question: AssistantUserQuestion }
  | { flight: SendFlight; summary: string | null };
function TurnStatus({ label }: { label: string }) {
  return (
    <p className="assistant-thinking" role="status">
      {label}
      <span className="assistant-thinking-dots" aria-hidden="true">
        <i /><i /><i />
      </span>
    </p>
  );
}
function MessageBadges({ message, pending }: {
  message: Pick<AssistantMessage, "attachments" | "sentContext" | "screenContext">;
  pending?: boolean;
}) {
  const badges = [];
  const saved = message.screenContext && assistantScreenContextSchema.safeParse(message.screenContext);
  if (saved?.success) badges.push(<AssistantScreenBadge key="sent-screen" context={saved.data} />);
  for (const item of message.sentContext ?? [])
    badges.push(<AssistantContextBadge key={nativeContextItemKey(item)} item={item} />);
  for (const [i, attachment] of (message.attachments ?? []).entries()) {
    if (attachment.kind === "screen") continue; // Automatic screen hint, not a pinned badge.
    if (attachment.kind === "desktop-error") {
      badges.push(<AssistantContextBadge key={"attachment:" + i}
        item={{ kind: "desktop-error", text: attachment.text, pending }} />);
    } else if (attachment.kind === "git-commit" || attachment.kind === "git-conflict") {
      // Legacy Claude stores the snapshot as a serialized attachment. It is
      // read-only here: never reconstruct the source binding or verifier.
      try {
        const item = assistantGitContextSchema.parse(JSON.parse(attachment.text));
        if (item.kind === attachment.kind)
          badges.push(<AssistantContextBadge key={"attachment:" + i} item={item} />);
      } catch { /* An unreadable historical snapshot is not a live Git source. */ }
    } else {
      badges.push(<AssistantContextBadge key={"attachment:" + i}
        item={{ kind: "composer-attachment", attachment }} />);
    }
  }
  return badges.length > 0 ? <div className="assistant-context-badges assistant-sent-badges">{badges}</div> : null;
}
const localViewKey = (c: AssistantChat) => c.handle + ":" + c.generation;
function keyOf(owner: ScopeRef | null) {
  return JSON.stringify([
    scopeKey(owner),
    typeof owner === "object" && owner !== null ? owner.revision : "",
  ]);
}
function failure(err: unknown) {
  const message = (err instanceof Error ? err.message : String(err))
    .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "")
    .replace(/^(?:Error:\s*)?ChatGPTSignInError:\s*/, "");
  return cleanEvidence(message).slice(0, 800);
}
const nativeRequestReference = /^(?:req_[a-f0-9]{16,64}|[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})$/i;
const verifiedFileSave = (tools?: AssistantMessage["toolActivity"]) =>
  tools?.some(tool => tool.name === "patch" && tool.state === "completed") === true;
function NativeTurnOutcomeNotice({ message, agent, chatGPTAccount, codexCustom }: {
  message: AssistantMessage; agent: "Claude Code" | "OpenCode"; chatGPTAccount: boolean; codexCustom: boolean;
}) {
  const state = message.nativeInterruption;
  const outcome = message.assistantTurnOutcome ?? message.openCodeOutcome;
  if (!state && !outcome) return null;
  if (outcome?.execution === "succeeded") {
    if (outcome.history === "saved") return null;
    // The reply and tool receipts are final; only continuation failed.
    const stage = message.nativeIssue?.continuationStage;
    return <p className="assistant-native-interruption" role="status">
      {stage ? <>{t("assistant.turnOutcome.finished", {agent})} {t(`assistant.continuationStage.${stage}`)}</>
        : t("assistant.turnOutcome.succeeded", {agent})}
      {message.nativeIssue?.kind === "toolUnconfirmed" &&
        <span className="assistant-native-error-meta">{t("assistant.nativeIssue.toolUnconfirmed")}</span>}
    </p>;
  }
  const stopped = state === "stopped";
  const issue = message.nativeIssue;
  const specific = !stopped && issue && NATIVE_ASSISTANT_ISSUE_KINDS.includes(issue.kind) ? issue : undefined;
  const effortNotice = specific?.status === 400 || specific?.status === 422
    ? agent === "Claude Code" && isCustomReasoningEffortValue(specific.rejectedClaudeEffort)
      ? t("assistantHost.claudeCustomEffortRejected", {effort:specific.rejectedClaudeEffort, status:specific.status})
      : codexCustom && specific.kind === "unsupported" && isCustomReasoningEffortValue(specific.rejectedCodexEffort)
        ? t("assistantHost.codexCustomEffortRejected", {effort:specific.rejectedCodexEffort, status:specific.status})
        : undefined
    : undefined;
  const details = specific ? [
    specific.modelPhase && NATIVE_ASSISTANT_MODEL_PHASES.includes(specific.modelPhase) &&
      t(`assistant.nativeModelPhase.${specific.modelPhase}`),
    !effortNotice && typeof specific.status === "number" && Number.isInteger(specific.status) && specific.status >= 100 &&
      specific.status <= 599 && t("assistant.nativeIssue.http", { status: specific.status }),
    typeof specific.round === "number" && Number.isSafeInteger(specific.round) && specific.round > 0 &&
      t("assistant.nativeIssue.round", { round: specific.round }),
    specific.kind === "streamConnectionLost" && typeof specific.attempts === "number" &&
      Number.isSafeInteger(specific.attempts) && specific.attempts > 0 &&
      t("assistant.nativeIssue.attempts", { count: specific.attempts }),
    specific.kind === "streamConnectionLost" && typeof specific.streamForwarded === "boolean" &&
      t(specific.streamForwarded ? "assistant.nativeIssue.responseForwarded" : "assistant.nativeIssue.responseNotForwarded"),
    typeof specific.requestId === "string" && nativeRequestReference.test(specific.requestId) &&
      t("assistant.nativeIssue.reference", { id: specific.requestId }),
  ].filter(Boolean).join(" · ") : "";
  const claudeReason = message.assistantTurnOutcome && message.claudeFailure
    ? t(claudeFailureMessages[message.claudeFailure]) : undefined;
  const reason = specific && !(outcome && specific.kind === "worker")
    ? effortNotice ?? t(specific.kind === "authorization" && chatGPTAccount
      ? "assistant.nativeIssue.chatGPTAuthorization" : `assistant.nativeIssue.${specific.kind}`)
    : undefined;
  return (
    <p className={stopped ? "assistant-native-interruption" : "assistant-native-interruption assistant-native-error"}
      role={stopped ? "status" : "alert"}>
      {!stopped && outcome ? <>
        {t(`assistant.turnOutcome.${outcome.execution}`, {agent})}{" "}
        {claudeReason ?? <>{reason && <>{reason}{" "}</>}{t("assistant.nativeIssue.noReplay")}</>}
      </> : reason
        ? <>{reason}{" "}{t("assistant.nativeIssue.noReplay")}</>
        : state && t(`assistant.nativeInterruption.${state}`)}
      {!stopped && outcome?.history === "notSaved" &&
        specific?.kind !== "checkpoint" &&
        <span className="assistant-native-error-meta">{t("assistant.turnOutcome.notSaved")}</span>}
      {details && <span className="assistant-native-error-meta">{details}</span>}
      {verifiedFileSave(message.toolActivity) &&
        <span className="assistant-native-error-meta">{t("assistant.fileSavedBeforeInterruption")}</span>}
    </p>
  );
}
export function AssistantProvider({
  owner,
  label,
  screen,
  section,
  navigate,
  settings,
  dirty,
  workspaceDirty,
  overviewDirty,
  onFileCreated,
  publishOpenCodeFile,
  children,
}: {
  owner: ScopeRef | null;
  label: string;
  screen: string;
  section?: string;
  navigate: (
    to: ScopeRef | null,
    admit: () => void,
    decline: () => void,
  ) => void;
  settings: () => void;
  dirty?: (scope: ScopeRef, path: string) => boolean;
  workspaceDirty?: (scope: ScopeRef) => boolean;
  overviewDirty?: (scope: ScopeRef, path: string) => boolean;
  onFileCreated?: (scope: ScopeRef, path: string) => void;
  publishOpenCodeFile?: PublishOpenCodeFile;
  children: ReactNode;
}) {
  const api = window.goga?.assistant;
  useLocale();
  useDraftRegistryVersion();
  const headerResetButton = useRef<HTMLButtonElement>(null);
  const hintResetButton = useRef<HTMLButtonElement>(null);
  const headerClearDuringUndo = useRef<HTMLButtonElement>(null);
  const transferResetFocus = useRef<ResetPlacement | "composer" | null>(null);
  function focusedResetPlacement(): ResetPlacement | null {
    const active = document.activeElement;
    if (active === headerResetButton.current || active === headerClearDuringUndo.current) return "header";
    if (active === hintResetButton.current) return "hint";
    return null;
  }
  const resetting = useRef(new Map<string, "clear" | "undo">());
  const [confirmClear, setConfirmClear] = useState<ClearConfirmation | null>(null);
  const [resetWindow, setResetWindow] = useState<{
    key: string; undo: NonNullable<AssistantChat["resetUndo"]>;
  } | null>(null);
  const [, tickResetClock] = useState(0);
  const [resetNotice, setResetNotice] = useState<"clearStarted" | "clearUndone" | "clearExpired" | null>(null);
  const [chatModes, setChatModes] = useState(new Map<string, ChatModes>());
  const [permissions, setPermissions] = useState<AssistantPermission[]>([]);
  const [questionView, setQuestionView] = useState<QuestionView | null>(null);
  const [progressView, setProgressView] = useState<{
    flight: SendFlight;
    snapshot: AssistantTurnProgress;
  } | null>(null);
  const transcript = useRef<HTMLElement>(null);
  const followTranscript = useRef(true);
  const [open, setOpen] = useState(false),
    [catalog, setCatalog] = useState<{ rows: AssistantConnection[]; revision: number } | null>(null),
    [reload, setReload] = useState(0),
    [savedAccessBlocked, setSavedAccessBlocked] = useState(false);
  const connectionList = catalog?.rows ?? null;
  const catalogRevision = catalog?.revision;
  const catalogReady = catalogRevision === reload;
  const connections = connectionList ?? [];
  const workspaceKey = scopeKey(owner);
  const [connection, setConnection] = useWorkspaceConnection(workspaceKey, connectionList, open && catalogReady);
  const [chat, setChat] = useState<AssistantChat | null>(null),
    [composer, paintComposer] = useState<Composer>(empty),
    [bound, setBound] = useState<BoundSource | null>(null);
  const [historyLoad, setHistoryLoad] = useState<"loading" | "slow" | { reason: string } | null>(null);
  const [historyAttempt, retryHistory] = useState(0);
  const [contextItems, setContextItems] = useState<readonly AssistantNativeContextItem[]>([]);
  const contextRef = useRef(contextItems);
  // The evidence can follow the same in-memory chat across navigation; live
  // source verification is never serialized into saved drafts or IPC.
  const verifyGit = useRef(new WeakMap<AssistantGitContextItem, () => Promise<void>>());
  function updateContextItems(items: readonly AssistantNativeContextItem[]) {
    contextRef.current = items;
    setContextItems(items);
  }
  const [helpView, setHelpView] = useState(emptyHelpView);
  function offerHelp(hint: PipelineHint) {
    setHelpView(previous => {
      const current = previous.tail;
      if (current === hint || (typeof current === "object" && typeof hint === "object" &&
          current.filename === hint.filename)) return previous;
      return { ...previous, tail: hint };
    });
  }
  const [reportedError, setError] = useState<string | {
    kind: "recovery" | "retry"; id: string; text: string;
  }>(""),
    [working, setWorking] = useState(false),
    [sending, setSending] = useState(false);
  const error = typeof reportedError === "string" ? reportedError : "";
  const attemptError = typeof reportedError === "string" ? null : reportedError;
  const retryCheckpoint = api?.retry && !chat?.interaction && !chat?.recovery
    ? chat?.retry : undefined;
  const retryReason = retryCheckpoint?.reason ? failure(retryCheckpoint.reason) : undefined;
  const hasRecoveryErrorInReply = attemptError?.kind === "recovery" &&
    attemptError.id === chat?.recovery?.id;
  const hasRetryErrorInReply = attemptError?.kind === "retry" &&
    attemptError.id === retryCheckpoint?.id;
  const [choice, setChoice] = useState<Choice | null>(null),
    [preparedFor, setPreparedFor] = useState<string | null>(null);
  const [diagnosisLaunch, setDiagnosisLaunch] = useState<{
    ownerKey: string; connection: string; ref: string; question: string;
  } | null>(null);
  const diagnosticReturn = useRef<(() => void) | undefined>(undefined);
  const submittedReturn = useRef<{ route: string; callback: () => void } | null>(null);
  type Result = {
    at: number;
    handle: string;
    gen: number;
    source: AssistantSource;
  };
  const [result, setResult] = useState<Result | null>(null);
  const [applied, setApplied] = useState(false);
  const [compare, setCompare] = useState<string | null>(null);
  const latestResult = useRef(result);
  latestResult.current = result;
  const [, repaintProposal] = useState(0);
  const proposalDecisions = useRef(new WeakMap<Result, "create" | "reject">());
  const createsComplete = useRef(new WeakSet<Result>());
  const inFlight = useRef(new Map<string, SendFlight>());
  // An interrupted continuation still has a host-owned ready checkpoint.
  // Its error belongs to that exact chat and checkpoint, not the open panel.
  const continuationFailures = useRef(new Map<string, { id: string; text: string }>());
  const chatViewEpoch = useRef(0);
  // A persisted question has no renderer callback or Auto grant. Carry these
  // only between adjacent questions of the same original turn in this view.
  const interviewBinding = useRef<{
    key: string; id: string; at: number; source: Result | null; autoGrant?: object;
  } | null>(null);
  const resolvingInteractions = useRef(new Set<string>());
  const [, updateInteractionButtons] = useState(0);
  const interaction = api?.resolveInteraction && api.continueInteraction
    ? chat?.interaction : undefined;
  const readyInteraction = interaction?.status === "ready" ? interaction : undefined;
  const continuationFailure = chat && continuationFailures.current.get(localViewKey(chat));
  const continuationRecovery = readyInteraction && chat?.recovery && chat.recovery.messageIndex === readyInteraction.messageIndex
    ? chat.recovery : undefined;
  const continuationError = continuationFailure && continuationFailure.id === readyInteraction?.id
    ? continuationFailure.text : continuationRecovery?.reason;
  const resolvingInteraction = !!(
    chat && interaction && resolvingInteractions.current.has(localViewKey(chat) + ":" + interaction.id)
  );
  const [queueRevision, refreshQueue] = useState(0);
  const steering = useRef(new Map<string, string>());
  const unconfirmedSteering = useRef(new Map<string, FollowUp[]>());
  const [sendQueue] = useState(
    () => new AssistantSendQueue<PreparedSend>(() => refreshQueue((version) => version + 1)),
  );
  const queueKey = chat ? localViewKey(chat) : "";
  const queue = sendQueue.get(queueKey);
  const visibleReset = resetWindow?.key === queueKey ? resetWindow.undo : null;
  const resetSeconds = visibleReset ? Math.max(0, Math.ceil((visibleReset.expiresAt - Date.now()) / 1000)) : 0;
  const resetPending = resetSeconds > 0;

  const nextMessageId = useRef(0);
  const routeChats = useRef(new Map<string, string>());
  const composerWrites = useRef(new Map<string, Promise<void>>());
  const localViews = useRef(
    new Map<
      string,
      {
        draft: Composer;
        saved: BoundSource | null;
        last: Result | null;
        prepared: string | null;
        applied: boolean;
        contextItems: readonly AssistantNativeContextItem[];
      }
    >(),
  );
  function moveResetView(before: string, next: AssistantChat) {
    const key = localViewKey(next), saved = localViews.current.get(before);
    continuationFailures.current.delete(before);
    unconfirmedSteering.current.delete(before);
    if (saved) {
      if (!localViews.current.has(key))
        localViews.current.set(key, { ...saved, last: null, applied: false });
      localViews.current.delete(before);
    }
    sendQueue.movePaused(before, key);
    return !!saved;
  }
  const navigationVersion = useRef(0);
  const selectedConnection = connections.find(({ id }) => id === connection);
  const openCurrentChat = () => api!.open(owner,connection);
  const ownerId = keyOf(owner),
    route = JSON.stringify([ownerId, connection]),
    // The current host chat handle changes if a workspace or account is
    // replaced. Keep Auto in this chat, even when the same IDs are reused.
    nativeOpenCode = nativeExa(chat),
    nativeModes = nativeOpenCode && chat?.nativeModes === true,
    modeKey = chat && (!nativeOpenCode || nativeModes)
      ? JSON.stringify([scopeKey(owner), connection, chat.handle, ...(nativeModes ? [chat.generation] : [])]) : null,
    savedModes = (modeKey && chatModes.get(modeKey)) || standardModes,
    active = useRef(route);
  const previousSelection = useRef({ workspaceKey, connection });
  const restoredQuestionPlan = !!modeKey && chat?.nativeQuestionPlan === true && !savedModes.modeSelected;
  const modes = useMemo<ChatModes>(() => restoredQuestionPlan
    ? {...savedModes,operationMode:"plan"} : savedModes,[restoredQuestionPlan,savedModes]);
  const continuationSelection = useRef({key:modeKey,modes});
  useLayoutEffect(() => { continuationSelection.current = {key:modeKey,modes}; },[modeKey,modes]);
  active.current = route;
  const claudeLiveActions = usesClaudeLiveActions(chat, selectedConnection, owner);
  const mutationContext = useRef({ owner, ownerId, dirty, workspaceDirty });
  useLayoutEffect(() => {
    mutationContext.current = { owner, ownerId, dirty, workspaceDirty };
  }, [owner, ownerId, dirty, workspaceDirty]);
  function syncLiveAuto(view: AssistantChat, flight: SendFlight): Promise<void> | undefined {
    const key = localViewKey(view), request = flight.liveAutoRequest, token = flight.turnToken;
    if (!api?.setLiveAuto || !request || request.applied || !flight.dispatched || !token ||
        !currentFlight(key, flight)) return;
    if (flight.syncingLiveAuto) return flight.syncingLiveAuto;
    const pending = Promise.resolve().then(async () => {
      try {
        // A click just after Send can beat host registration. A false response
        // is retried by the ordinary permission poll, with the same turn token.
        if (currentFlight(key, flight) && flight.liveAutoRequest === request) {
          request.applied = await api.setLiveAuto!(view.handle, view.generation, token, request.enabled);
          // A queued clarification may have been waiting for this exact
          // acknowledgement. The native turn need not emit another event.
          if (request.applied && mounted.current && currentFlight(key, flight) && flight.liveAutoRequest === request)
            refreshQueue(version => version + 1);
        }
      } catch {
        if (currentFlight(key, flight) && flight.liveAutoRequest === request)
          setError(t("assistant.modeLiveAutoUnavailable"));
      } finally {
        delete flight.syncingLiveAuto;
      }
      // Serialize rapid changes, including disabling Auto while enable crosses
      // the bridge. The latest requested setting goes last.
      if (flight.liveAutoRequest !== request) await syncLiveAuto(view, flight);
    });
    return flight.syncingLiveAuto = pending;
  }
  function changeMode(update: { mode: ActionMode } | { autonomous: boolean }) {
    if (!modeKey || !chat || working || currentChat.current !== chat) return;
    const flight = inFlight.current.get(localViewKey(chat));
    if ("mode" in update && update.mode !== "plan" && flight?.liveAutoSwitchable &&
        currentFlight(localViewKey(chat), flight)) {
      const enabled = update.mode === "auto";
      if ((flight.liveAutoRequest?.enabled ?? (flight.modes.operationMode === "auto")) !== enabled) {
        flight.liveAutoRequest = { enabled, applied: false };
        void syncLiveAuto(chat, flight);
      }
    }
    const autoGrant = {};
    setChatModes((previous) => {
      const saved = { ...previous.get(modeKey) };
      if ("autonomous" in update) {
        if (Boolean(saved.autonomous) === update.autonomous) return previous;
        if (update.autonomous) saved.autonomous = true;
        else delete saved.autonomous;
      } else {
        const selected = !saved.modeSelected && chat.nativeQuestionPlan ? "plan" : saved.operationMode ?? "review";
        if (selected === update.mode) return previous;
        saved.modeSelected = true;
        delete saved.autoGrant;
        if (update.mode === "review") delete saved.operationMode;
        else {
          saved.operationMode = update.mode;
          if (update.mode === "auto") saved.autoGrant = autoGrant;
        }
      }
      const next = new Map(previous);
      if (saved.modeSelected || saved.operationMode || saved.autonomous) next.set(modeKey, saved);
      else next.delete(modeKey);
      return next;
    });
  }
  const holder = useRef<Composer>(composer),
    currentChat = useRef(chat),
    currentSource = useRef(bound),
    serial = useRef(0),
    takeover = useRef<Choice | null>(null);
  // Preserve even an intentionally empty edit while reading this account’s stored composer.
  const earlyQuestion = useRef<{
    key: string;
    account: string;
    text: string;
  } | null>(null);
  const unassigned = useRef(
    new Map<string, { data: Composer; source: BoundSource | null }>(),
  );
  const [restoreLocal, setRestoreLocal] = useState(false);
  const pending = useRef<{
    key: string;
    data: Composer;
    source: BoundSource | null;
    contextItems?: readonly AssistantNativeContextItem[];
  } | null>(null);
  const write = useRef<ReturnType<typeof setTimeout> | null>(null),
    flush = useRef<(() => void) | null>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const cancelTurn = useCallback(async () => {
    const current = currentChat.current;
    if (!current) return;
    const flight = inFlight.current.get(localViewKey(current));
    if (!flight) return;
    if (flight.cancelled) return flight.cancellation;
    flight.cancelled = true;
    setQuestionView(null);
    setProgressView(null);
    if (flight.dispatched && api)
      flight.cancellation = flight.turnToken
        ? api.cancel(current.handle, current.generation, flight.turnToken)
        : api.cancel(current.handle, current.generation);
    await flight.cancellation;
  }, [api]);
  const leaveTurn = useCallback((keepActive = false) => {
    const departing = currentChat.current;
    if (departing) {
      const key = localViewKey(departing);
      // The already accepted first message is still physically in the queue
      // while its draft is saving. Pause follow-ups, not that active send.
      const preparing = keepActive ? inFlight.current.get(key) : undefined;
      if (sendQueue.get(key).items.some(item => item.id !== preparing?.messageId))
        sendQueue.pause(key);
      if (keepActive) return;
    }
    void cancelTurn().catch(() => {});
  }, [cancelTurn, sendQueue]);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      leaveTurn();
    };
  }, [leaveTurn]);
  function saveDraft(live: AssistantChat, draft: AssistantPrompt | (() => AssistantPrompt), after?: Promise<void>): Promise<void> {
    if (!api) return Promise.resolve();
    const key = localViewKey(live);
    const previous = composerWrites.current.get(key);
    const perform = async () => {
      if (after) await after;
      const snapshot = typeof draft === "function" ? draft() : draft;
      const wire = nativeExa(live) ? nativeTextPrompt(snapshot.question, snapshot.locale) : snapshot;
      await api.saveComposer(live.handle, live.generation, wire);
    };
    const job = previous ? previous.catch(() => {}).then(perform) : perform();
    composerWrites.current.set(key, job);
    const release = () => {
      if (composerWrites.current.get(key) === job) composerWrites.current.delete(key);
    };
    void job.then(release, release);
    return job;
  }
  const persist = (
    c: Composer,
    live: AssistantChat | null = currentChat.current,
  ) => {
    if (!api || !live) return;
    if (write.current) clearTimeout(write.current);
    const snapshot = { ...c, attachments: c.attachments.map(asEvidence) };
    const save = () => {
      flush.current = null;
      // Saving after the exact turn also covers the IPC window before the
      // native host admits a send. Never let a typing autosave preempt it.
      const flight = nativeExa(live) ? inFlight.current.get(localViewKey(live)) : undefined;
      if (flight?.pendingComposer) {
        flight.pendingComposer.snapshot = snapshot;
        return;
      }
      const deferred = flight && { snapshot };
      if (flight) flight.pendingComposer = deferred;
      void saveDraft(live, deferred ? () => deferred.snapshot : snapshot, flight?.done).catch((e) => {
        if (
          currentChat.current?.handle === live.handle &&
          currentChat.current?.generation === live.generation &&
          // A staged clear may have advanced the host before its reply.
          // The still-editable draft will be saved to the successor.
          resetting.current.get(localViewKey(live)) !== "clear"
        )
          setError(failure(e));
      });
    };
    flush.current = save;
    write.current = setTimeout(save, 160);
  };
  const update = (value: Composer, save = true) => {
    // Old saved composers may still contain fields other than draft text and attachments.
    const next = {
      question: value.question,
      intent: value.intent,
      attachments: value.attachments,
    };
    holder.current = next;
    paintComposer(next);
    if (save) persist(next);
  };
  const editQuestion = (text: string) => {
    if (!currentChat.current)
      earlyQuestion.current = { key: ownerId, account: connection, text };
    update({ ...holder.current, question: text });
  };
  const bind = (s: BoundSource | null) => {
    currentSource.current = s;
    setBound(s);
  };
  const cancelWrite = () => {
    if (write.current) clearTimeout(write.current);
    write.current = null;
    flush.current = null;
  };
  const reloadConnections = useCallback((revision: number) => {
    if (!api) return;
    let live = true;
    void api
      .listConnections()
      .then(async (rows) => {
        if (!live) return;
        const blocked =
          !rows.length && (await api.savedConnectionsLocked?.()) === true;
        if (!live) return;
        setSavedAccessBlocked(blocked);
        setCatalog({ rows, revision });
      })
      .catch((e) => {
        if (live) setError(failure(e));
      });
    return () => {
      live = false;
    };
  }, [api]);
  useEffect(() => {
    if (!open) return;
    return reloadConnections(reload);
  }, [open, reloadConnections, reload]);
  useEffect(() => {
    const wake = () => setReload((x) => x + 1);
    window.addEventListener("goga-assistant-connections", wake);
    return () => window.removeEventListener("goga-assistant-connections", wake);
  }, []);
  useLayoutEffect(() => {
    chatViewEpoch.current++;
    interviewBinding.current = null;
    const previous = previousSelection.current;
    previousSelection.current = { workspaceKey, connection };
    const navigating = previous.workspaceKey !== workspaceKey;
    // Changing or refreshing the visible workspace does not cancel an active
    // turn, including its already-accepted draft save before the host send.
    // Stop, closing this panel, and changing connections still cancel it.
    leaveTurn(open && (navigating || previous.connection === connection));
    followTranscript.current = true;
    if (write.current) clearTimeout(write.current);
    flush.current?.();
    cancelWrite();
    const departing = currentChat.current;
    if (departing)
      localViews.current.set(localViewKey(departing), {
        draft: holder.current,
        saved: currentSource.current,
        last: result,
        prepared: preparedFor,
        applied,
        contextItems: contextRef.current,
      });
    if (pending.current?.key !== ownerId) pending.current = null;
    setRestoreLocal(false);
    setApplied(false);
    setCompare(null);
    const preserve = pending.current?.key === ownerId ? pending.current : null;
    const recent = () => {
      const q = earlyQuestion.current;
      return q && q.key === ownerId && (!q.account || q.account === connection)
        ? q
        : null;
    };
    if (!recent()) earlyQuestion.current = null;
    const epoch = ++serial.current;
    let alive = true;
    let slowRead: ReturnType<typeof setTimeout> | undefined;
    const valid = () => alive && active.current === route;
    setPermissions([]);
    setQuestionView(null);
    setProgressView(null);
    currentChat.current = null;
    setChat(null);
    const shouldRead = open && !!api && !!connection;
    setHistoryLoad(shouldRead ? "loading" : null);
    updateContextItems([]);
    setHelpView(emptyHelpView);
    setResult(null);
    setResetWindow(null);
    setResetNotice(null);
    setConfirmClear(null);
    setWorking(false);
    setSending(false);
    setError("");
    setPreparedFor(null);
    bind(preserve?.source ?? null);
    update(
      {
        ...(preserve?.data ?? empty()),
        ...(recent() ? { question: recent()!.text } : {}),
      },
      false,
    );
    // A settings refresh may remove a connection: keep the current view until
    // the list arrives, and never start a new history read from a stale list.
    if (shouldRead && catalogReady) {
      // Opening a conversation reads local history, never sends a prompt.
      // A navigation-time failure gets one fresh read of this exact route.
      // Do not keep trying once the user has left or the source was replaced.
      const readHistory = async () => {
        try {
          return await openCurrentChat();
        } catch (error) {
          if (!navigating || !valid()) throw error;
          return openCurrentChat();
        }
      };
      // A slow local read can be replaced by another read without closing the
      // assistant. This is not a limit on the request or on an agent turn.
      slowRead = setTimeout(() => { if (valid()) setHistoryLoad("slow"); }, 2_000);
      const reopeningKey = routeChats.current.get(route);
      const reopeningFlight = reopeningKey ? inFlight.current.get(reopeningKey) : undefined;
      void readHistory()
        .then(async (loaded) => {
          if (!valid()) return;
          if (reopeningKey && reopeningFlight?.dispatched &&
              localViewKey(loaded) === reopeningKey && inFlight.current.get(reopeningKey) !== reopeningFlight) {
            // The first read may have captured the old transcript before the
            // background turn finished. Prefer its exact result, or read the
            // host again on failure so a recorded interruption is not lost.
            loaded = reopeningFlight.reply && !reopeningFlight.cancelled
              ? { ...reopeningFlight.reply, composer: loaded.composer }
              : await openCurrentChat();
          }
          if (!valid()) return;
          const { resetUndo, ...value } = loaded;
          const edited = recent();
          earlyQuestion.current = null;
          const viewKey = localViewKey(value);
          setResetWindow(resetUndo && resetUndo.expiresAt > Date.now() ? { key: viewKey, undo: resetUndo } : null);
          const retired = routeChats.current.get(route);
          let movedResetDraft = false;
          if (retired && retired !== viewKey) {
            // open() can observe the reset before its response returns. Move
            // local state only to the exact successor of this pending reset.
            if (resetting.current.get(retired) === "clear" &&
                retired === localViewKey({ ...value, generation: value.generation - 1 })) {
              movedResetDraft = moveResetView(retired, value);
            } else {
              sendQueue.clear(retired);
              localViews.current.delete(retired);
              continuationFailures.current.delete(retired);
            }
          }
          routeChats.current.set(route, viewKey);
          const lastFailure = continuationFailures.current.get(viewKey);
          if (lastFailure && value.interaction?.id !== lastFailure.id)
            continuationFailures.current.delete(viewKey);
          currentChat.current = value;
          setChat(value);
          setHistoryLoad(null);
          setSending(inFlight.current.has(viewKey));
          setWorking(resetting.current.has(viewKey));
          const saved = localViews.current.get(viewKey);
          const stock = nativeExa(value) && value.nativeStockExecution === true;
          if (saved) updateContextItems(stock ? saved.contextItems : saved.contextItems.filter(isAssistantGitContext));
          // Local edits win if returning to a chat races with a pending write.
          // Ignore the retired selector's synthetic attachments in old drafts.
          const old = saved?.draft ?? (value.composer && {
            ...value.composer,
            attachments: value.composer.attachments.filter(
              (a) => !a.kind.startsWith("skill.") && !isAssistantPublicScreenHint(a),
            ),
          });
          const pre = pending.current?.key === ownerId ? pending.current : null;
          if (pre) {
            pending.current = null;
            try {
              const add = pre.data.attachments;
              // A folder removed before the first connection must not be
              // reintroduced by an older draft or by its native locator.
              const keepFolder = ({kind}: {kind?: string}) => !pre.source?.source.processCatalogs ||
                !isProcessCatalogKind(kind ?? "") || add.some(item => item.kind === kind);
              const merged = old
                  ? {
                      ...pre.data,
                      question: pre.data.question || old.question,
                      attachments: pre.source?.source.processCatalogs ? withProcessCatalogs([
                        ...old.attachments,
                        ...add.filter(item => !old.attachments.some(previous => previous.kind === item.kind &&
                          previous.title === item.title && previous.text === item.text)),
                      ]).filter(keepFolder) : [
                        ...old.attachments.filter(
                          (x) =>
                            x.kind === QUOTE_KIND &&
                            !add.some(
                              (y) =>
                                y.kind === QUOTE_KIND &&
                                y.title === x.title &&
                                y.text === x.text,
                            ),
                        ),
                        ...add.filter((x) => x.kind !== "fragment"),
                        ...addFragments(
                          old.attachments.filter(
                            (x) => x.kind === "fragment",
                          ),
                          add.filter((x) => x.kind === "fragment"),
                        ),
                      ],
                    }
                  : pre.data;
              if (pre.contextItems) {
                if (nativeExa(value) && !stock && pre.contextItems.some(isAssistantGitContext))
                  throw Error(t("assistantErrors.unavailable"));
                const available = stock ? pre.contextItems : pre.contextItems.filter(isAssistantGitContext);
                updateContextItems(mergeNativeContext((saved?.contextItems ?? []).filter(item => stock || isAssistantGitContext(item)),
                  checkNativeContextLocators(available)).filter(keepFolder));
              }
              bind(pre.source);
              if (pre.source?.pipelineHint) offerHelp(pre.source.pipelineHint);
              const prepared = edited
                ? { ...merged, question: edited.text }
                : merged;
              const localDraft = stock ? { ...prepared, attachments: [] } : prepared;
              update(localDraft, false);
              persist(localDraft, value);
            } catch (e) {
              update(old ?? empty(), false);
              bind(null);
              setError(t(e instanceof Error && e.message === "context-path"
                ? "assistant.contextFileUnavailable" : "assistant.tooLarge"));
            }
            return;
          } else if (serial.current === epoch) {
            const restored = old ?? empty();
            update(
              edited ? { ...restored, question: edited.text } : restored,
              !!edited || movedResetDraft,
            );
            setRestoreLocal(unassigned.current.has(ownerId));
            if (saved) {
              bind(saved.saved);
              setResult(saved.last);
              setPreparedFor(saved.prepared);
              setApplied(saved.applied);
            }
          }
        })
        .catch((e) => {
          if (!valid()) return;
          if (currentChat.current) setError(failure(e));
          else setHistoryLoad({ reason: failure(e) });
        })
        .finally(() => clearTimeout(slowRead));
    }
    return () => {
      alive = false;
      clearTimeout(slowRead);
    };
  }, [route, workspaceKey, connection, open, api, catalogRevision, historyAttempt, leaveTurn, sendQueue]);
  useEffect(
    () => () => {
      if (write.current) clearTimeout(write.current);
      flush.current?.();
      takeover.current?.resolve(false);
    },
    [],
  );
  const close = () => {
    leaveTurn();
    navigationVersion.current++;
    earlyQuestion.current = null;
    takeover.current?.resolve(false);
    takeover.current = null;
    choice?.resolve(false);
    setChoice(null);
    pending.current = null;
    setDiagnosisLaunch(null);
    setOpen(false);
    const restore = diagnosticReturn.current ?? currentSource.current?.source.returnToSource ??
      (submittedReturn.current?.route === route ? submittedReturn.current.callback : undefined);
    diagnosticReturn.current = undefined;
    submittedReturn.current = null;
    restore?.();
  };
  async function accept(opts: CaptureOptions): Promise<boolean> {
    const ticket = ++serial.current,
      key = keyOf(opts.owner),
      where = active.current;
    if (opts.disabled || key !== ownerId) return false;
    try {
      const live = currentChat.current;
      const stock = nativeExa(live) && live?.nativeStockExecution === true;
      const source = await opts.prepare({
        hasFragments: holder.current.attachments.some((x) => x.kind === "fragment"),
        ...(stock && { stockContext: true }),
      });
      if (!source || ticket !== serial.current || where !== active.current) return false;
      if (source.title.length > 512 || source.text.length > 65536)
        throw Error(t("assistant.tooLarge"));
      await opts.onPrepared?.();
      if (ticket !== serial.current || where !== active.current) return false;
      const diagnosis = source.diagnosis ?? opts.diagnosis;
      if (diagnosis) {
        diagnosticReturn.current = source.returnToSource;
        setDiagnosisLaunch({ ...diagnosis, ownerKey:key, connection });
        setOpen(true);
        return true;
      }
      // Keep edits made while preparing the new source.
      const old = holder.current;
      const intent = source.intent ?? opts.intent,
        isBatch =
          source.fragments !== undefined || intent === "editor.fragments";
      let attachments: Evidence[];
      if (stock) {
        attachments = [];
      } else if (source.processCatalogs) {
        attachments = withProcessCatalogs(old.attachments);
      } else if (source.gitContext) {
        attachments = old.attachments.filter(item => item.kind !== "retrieved");
      } else if (isBatch) {
        const parts = (source.fragments ?? [source]).map((a) => ({
          ...asEvidence(a),
          kind: "fragment",
        }));
        attachments = [
          ...old.attachments.filter((x) => x.kind !== "fragment" &&
            !(x.kind === PIPELINE_PATH_KIND && x.title === source.title)),
          ...addFragments(
            old.attachments.filter((x) => x.kind === "fragment"),
            parts,
          ),
        ];
      } else {
        attachments = [
          ...old.attachments.filter(retainedEvidence),
          asEvidence(source),
        ];
      }
      const safeSource = { ...source, ...asEvidence(source), intent };
      if (cleanEvidence(source.text) !== source.text) {
        delete safeSource.applyDraft;
        delete safeSource.draftRef;
      }
      const b = { intent, source: safeSource, pipelineHint: opts.pipelineHint };
      if (source.gitContext && (nativeExa(live) && !stock || !source.validateGitContext))
        throw Error(t("assistantErrors.unavailable"));
      const captured = stock || !currentChat.current || source.gitContext ? explicitNativeContext(source) : [];
      for (const item of captured)
        if (isAssistantGitContext(item) && source.validateGitContext) verifyGit.current.set(item, source.validateGitContext);
      const additions = stock ? checkNativeContextLocators(captured) : captured;
      const existingPending = pending.current?.key === key ? pending.current.contextItems : undefined;
      const nextItems = open && currentChat.current
        ? mergeNativeContext(contextRef.current, additions)
        : mergeNativeContext(existingPending ?? [], additions);
      if (b.pipelineHint) followTranscript.current = true;
      const next = { question: old.question, intent, attachments };
      if (!open || !currentChat.current)
        pending.current = { key, data: next, source: b, contextItems: nextItems };
      else {
        if (stock || source.gitContext) updateContextItems(nextItems);
        if (b.pipelineHint) offerHelp(b.pipelineHint);
      }
      bind(b);
      update(next);
      setPreparedFor(null);
      setResult(null);
      setError("");
      setOpen(true);
      setTimeout(() => input.current?.focus(), 0);
      return true;
    } catch (e) {
      if (where !== active.current || ticket !== serial.current) return false;
      setOpen(true);
      setError(
        e instanceof Error && e.message === "fragment-limit"
          ? t("assistant.tooLarge")
          : e instanceof Error && e.message === "context-path"
            ? t("assistant.contextFileUnavailable") : failure(e),
      );
      return false;
    }
  }
  const acceptRef = useRef(accept);
  acceptRef.current = accept;
  useEffect(() => {
    const x = takeover.current;
    if (x && keyOf(x.owner) === ownerId) {
      takeover.current = null;
      setChoice(null);
      void acceptRef.current(x.opts).then(x.resolve);
    }
  }, [ownerId]);
  async function capture(opts: CaptureOptions): Promise<boolean> {
    if (!api || opts.disabled) return Promise.resolve(false);
    if (keyOf(opts.owner) === ownerId) return accept(opts);
    // Freeze evidence while its producer still exists. Release native/modal layers before
    // asking to navigate. Cancellation restores that exact attempt instead of consuming it.
    const eventVersion = ++serial.current,
      routeAtClick = active.current;
    let s: AssistantSource;
    try {
      const prepared = await opts.prepare({ hasFragments: false });
      if (!prepared) return false;
      s = prepared;
      if (eventVersion !== serial.current || routeAtClick !== active.current)
        return false;
      await opts.onPrepared?.();
    } catch (e) {
      if (eventVersion === serial.current && routeAtClick === active.current)
        setError(failure(e));
      return false;
    }
    if (eventVersion !== serial.current || routeAtClick !== active.current) {
      s.returnToSource?.();
      return false;
    }
    return new Promise((resolve) => {
      choice?.resolve(false);
      setChoice({
        id: eventVersion,
        owner: opts.owner,
        opts: { ...opts, prepare: () => s, onPrepared: undefined },
        resolve: (ok) => {
          if (!ok) s.returnToSource?.();
          resolve(ok);
        },
      });
    });
  }
  const visibleQuestion =
    sending &&
    chat &&
    questionView &&
    questionView.flight.route === route &&
    !questionView.flight.cancelled &&
    inFlight.current.get(localViewKey(chat)) === questionView.flight
      ? questionView
      : null;
  function currentFlight(key: string, flight: SendFlight) {
    return (
      !flight.cancelled &&
      active.current === flight.route &&
      currentChat.current !== null &&
      localViewKey(currentChat.current) === key &&
      inFlight.current.get(key) === flight
    );
  }
  const candidate = chat && inFlight.current.get(localViewKey(chat));
  const visibleFlight =
    sending && chat && candidate && currentFlight(localViewKey(chat), candidate)
      ? candidate : null;
  // A message remains in the FIFO until dispatch, but shouldn't appear
  // both as the pending response and as a removable queued item.
  const steeringMessage = steering.current.get(queueKey);
  const recordedFollowUp = (id: string) =>
    visibleFlight?.followUps?.some(row => row.id === id) ||
    chat?.messages.some(message => message.followUps?.some(row => row.id === id));
  const waitingMessages = queue.items.filter(item =>
    !(visibleFlight && !visibleFlight.dispatched && item.id === visibleFlight.messageId) &&
    !(item.id === steeringMessage && recordedFollowUp(item.id)));
  const unconfirmedFollowUps = unconfirmedSteering.current.get(queueKey)
    ?.filter(row => !recordedFollowUp(row.id));
  const turnPending = sending || !!chat?.interaction || (!queue.paused && queue.items.length > 0);
  const liveFlight = visibleFlight?.turnToken ? visibleFlight : null;
  const visibleProgress = progressView?.flight === liveFlight ? progressView.snapshot : null;
  const workspaceReads = visibleProgress?.workspaceReads ?? 0;
  const savedFile = verifiedFileSave(visibleProgress?.tools);
  // Preview text is not a completed reply. Only a host phase identifies a
  // draft; a catalog source, the user's request or an answer about a file cannot.
  const turnStatus = !visibleFlight || (visibleQuestion && "question" in visibleQuestion) || permissions.length > 0
    ? null
    : visibleProgress?.phase === "preparing-draft" ? "assistant.preparingDraft"
    : savedFile ? (workspaceReads > 0 ? "assistant.savedWorkspaceReads" : "assistant.fileSavedContinuing")
    : workspaceReads > 0 ? "assistant.workspaceReads"
    : visibleProgress?.text.trim() ? "assistant.stillWorking"
    : "assistant.waiting";
  const turnStatusLabel = turnStatus ? t(turnStatus, { count: String(workspaceReads) }) : null;
  const liveFollowUps = liveFlight?.followUps;
  const displayed = useMemo<AssistantMessage[]>(() => {
    const messages = chat?.messages ?? [];
    if (!liveFlight) return messages;
    if (liveFlight.recoveryIndex !== undefined) {
      let userIndex = liveFlight.recoveryIndex - 1;
      while (userIndex >= 0 && messages[userIndex]?.role !== "user") userIndex--;
      return messages.map((m, i) => {
        if (i === userIndex && liveFollowUps)
          return { ...m, followUps: mergeFollowUps(m.followUps, liveFollowUps) };
        if (i === liveFlight.recoveryIndex)
          return { ...m, text: visibleProgress?.text ?? "",
            ...(nativeOpenCode && { toolActivity: visibleProgress?.tools }) };
        return m;
      });
    }
    // Keep the provisional pair at its eventual absolute positions so the
    // final text and confirmed Tools replace them without remounting the reply.
    return [
      ...messages,
      { role: "user", text: liveFlight.question, screenContext: liveFlight.screenContext, sentContext: liveFlight.sentContext, followUps: liveFollowUps,
        attachments: liveFlight.diagnosticRef ? [
          ...(liveFlight.attachments ?? []),
          {kind:"desktop-error",title:t("assistantErrors.diagnosisAttachment"),text:visibleProgress?.errorDetails ?? ""},
        ] : liveFlight.attachments },
      { role: "assistant", text: visibleProgress?.text ?? "", toolActivity: visibleProgress?.tools },
    ];
  }, [chat?.messages, liveFlight, visibleProgress, nativeOpenCode, liveFollowUps]);
  const backgroundIds=displayed.flatMap(m=>(m.toolActivity??[]).flatMap(tool=>tool.background?[tool.background.id]:[]));
  const backgroundKey=backgroundIds.join(":");
  const [backgroundView,setBackgroundView]=useState<{handle:string;generation:number;tasks:AssistantBackgroundTask[]}|null>(null);
  const [backgroundRefresh,refreshBackground]=useState(0);
  const handle=chat?.handle, generation=chat?.generation;
  useEffect(()=>{
    if(!open || !api?.backgroundTasks || !handle || generation===undefined) return;
    let active=true,timer:ReturnType<typeof setTimeout>|undefined;
    const read=async()=>{
      try {
        const tasks=await api.backgroundTasks!(handle,generation);
        if(!active) return;
        setBackgroundView({handle,generation,tasks});
        if(tasks.some(task=>task.state==="running")) timer=setTimeout(read,800);
      }catch {if(active && backgroundKey) timer=setTimeout(read,2000);}
    };
    void read();
    return ()=>{active=false; clearTimeout(timer);};
  },[open,api,handle,generation,backgroundKey,backgroundRefresh]);
  const backgroundTasks=backgroundView?.handle===handle && backgroundView?.generation===generation
    ? backgroundView?.tasks : undefined;
  const stopBackground=api?.stopBackgroundTask && handle && generation!==undefined ? async(id:string)=>{
    try {return await api.stopBackgroundTask!(handle,generation,id);} finally {refreshBackground(n=>n+1);}
  }:undefined;
  const followNewest = useCallback(() => {
    const pane = transcript.current;
    if (pane && followTranscript.current) pane.scrollTop = pane.scrollHeight;
  }, []);
  // During a turn, only the latest requested hint waits here, not in the
  // send queue. A deliberately paused queue does not block Help forever.
  // Without a connection there is no host conversation to open. The selected
  // source still belongs to this local composer and can explain itself.
  const localHint = connectionList?.length === 0 && !chat ? bound?.pipelineHint : undefined;
  const pipelineHint = !turnPending ? helpView.tail ?? localHint : undefined;
  const visibleAttachments = chat ? composer.attachments : localHint === "processes"
    ? composer.attachments.filter(a => isProcessCatalogKind(a.kind ?? "")) : [];
  const canResetConversation = !!chat && !resolvingInteraction &&
    (!chat.interaction || (!!api?.resolveInteraction && chat.interaction.status !== "executing")) &&
    (chat.messages.length > 0 || !!candidate || !!chat.interaction);
  function resetControl(placement: ResetPlacement, clearDuringUndo = false) {
    const seconds = clearDuringUndo ? 0 : resetSeconds;
    if (placement === "hint" && !seconds && !(canResetConversation && chat?.messages.length)) return null;
    return (
      <ConversationResetControl
        placement={placement}
        seconds={seconds}
        disabled={working || (!seconds && !canResetConversation)}
        onClick={() => void toggleReset(placement, undefined, clearDuringUndo)}
        button={clearDuringUndo ? headerClearDuringUndo : placement === "header" ? headerResetButton : hintResetButton}
      />
    );
  }
  useLayoutEffect(() => {
    const placement = transferResetFocus.current;
    if (placement) {
      transferResetFocus.current = null;
      const button = placement === "header" ? headerResetButton.current :
        placement === "hint" ? hintResetButton.current : null;
      const target = button && !button.disabled ? button : input.current;
      target?.focus({ preventScroll: true });
    }
  }, [resetPending, queueKey, confirmClear]);
  useLayoutEffect(followNewest, [
    displayed, bound, helpView.rows, pipelineHint, visibleQuestion, permissions.length, interaction?.id, interaction?.status, turnStatus, followNewest,
  ]);

  useEffect(() => {
    if (!sending || !open || !chat || !api) return;
    const { handle, generation } = chat,
      key = localViewKey(chat),
      flight = inFlight.current.get(key);
    if (!flight) return;
    let live = true,
      readingPermissions = false,
      readingQuestion = false,
      readingProgress = false,
      revision: number | undefined,
      token: ReturnType<typeof setTimeout>,
      previewToken: ReturnType<typeof setTimeout> | undefined;
    const current = () => live && currentFlight(key, flight);
    flight.visiblePermissionPoll = true;
    const pollPermissions = async () => {
      readingPermissions = true;
      try {
        const list = await api.permissions(handle, generation);
        if (!current()) return;
        if (flightAutoEnabled(flight)) {
          for (const permission of list) void flight.voteAutomatic?.(permission,current);
        }
        const context = mutationContext.current;
        const scopedOwner = !!context.owner && context.ownerId === flight.ownerKey;
        setPermissions(list.filter((permission) =>
          !flight.submittedPermissions.has(permission.id) && canReviewLivePermission(permission,
            manualApprovalMode(flight), chat.nativeModes === true, claudeLiveActions, scopedOwner),
        ));
      } catch {
        if (current()) setPermissions([]);
      } finally {
        readingPermissions = false;
      }
    };
    const pollQuestion = async () => {
      if (flight.modes.autonomous || !api.pendingQuestion || !api.answerQuestion)
        return;
      readingQuestion = true;
      try {
        const question = await api.pendingQuestion(handle, generation);
        if (
          !current() ||
          (question && question.id === flight.answeredQuestionId)
        )
          return;
        if (question) flight.latestQuestionId = question.id;
        setQuestionView((previous) => {
          const priorQuestion =
            previous?.flight === flight && "question" in previous
              ? previous.question
              : null;
          if (!question) return priorQuestion ? null : previous;
          if (
            question.id === flight.answeredQuestionId ||
            question.id === priorQuestion?.id
          )
            return previous;
          return { flight, question };
        });
      } catch {
        // Keep the current draft on transient polling failures. The host still
        // verifies that this exact question is pending before accepting it.
      } finally {
        readingQuestion = false;
      }
    };
    const pollProgress = async () => {
      if (!api.progress || !flight.turnToken) return;
      readingProgress = true;
      try {
        const snapshot = await api.progress(handle, generation, flight.turnToken, revision);
        if (!current() || !snapshot || (revision !== undefined && snapshot.revision <= revision))
          return;
        revision = snapshot.revision;
        if (snapshot.followUps?.length)
          flight.followUps = mergeFollowUps(flight.followUps, snapshot.followUps);
        setProgressView({ flight, snapshot });
      } catch {
        // An unavailable preview never prevents the final response from loading.
      } finally {
        readingProgress = false;
      }
    };
    const poll = () => {
      if (!current()) return;
      if (flight.dispatched) {
        if (flight.liveAutoRequest && !flight.liveAutoRequest.applied) void syncLiveAuto(chat, flight);
        if (!readingPermissions) void pollPermissions();
        if (!readingQuestion) void pollQuestion();
      }
      token = setTimeout(poll, 300);
    };
    const pollPreview = () => {
      if (!current()) return;
      // Empty preview reads are in-memory on the host. Keep the livelier
      // cadence separate from the permissions/question reads that touch storage.
      if (flight.dispatched && !readingProgress) void pollProgress();
      previewToken = setTimeout(pollPreview, 125);
    };
    // Native recovery and a qualified Claude question resume a model turn,
    // unlike a legacy evidence-only recovery. New actions still need review.
    if (flight.recoveryIndex === undefined || nativeOpenCode || flight.claudeQuestionContinuation) poll();
    if (flight.turnToken && api.progress) pollPreview();
    return () => {
      live = false;
      delete flight.visiblePermissionPoll;
      clearTimeout(token);
      clearTimeout(previewToken);
    };
  }, [sending, open, chat?.handle, chat?.generation, route, api, nativeOpenCode, claudeLiveActions]);
  async function answerQuestion(
    question: AssistantUserQuestion,
    answer: AssistantQuestionAnswer,
  ) {
    if (
      !api?.answerQuestion ||
      !chat ||
      !visibleQuestion ||
      !("question" in visibleQuestion) ||
      visibleQuestion.question !== question
    )
      return;
    const key = localViewKey(chat),
      flight = visibleQuestion.flight;
    if (
      !flight.dispatched ||
      flight.modes.autonomous ||
      !currentFlight(key, flight) ||
      flight.latestQuestionId !== question.id ||
      flight.answeredQuestionId === question.id
    )
      return;
    await api.answerQuestion(chat.handle, chat.generation, question.id, answer);
    // The host can ask its next question before the previous IPC acknowledgement.
    if (!currentFlight(key, flight) || flight.latestQuestionId !== question.id)
      return;
    flight.answeredQuestionId = question.id;
    const summary = questionAnswerLabel(question, answer);
    setQuestionView((previous) =>
      previous?.flight === flight &&
      "question" in previous &&
      previous.question.id !== question.id
        ? previous
        : { flight, summary },
    );
  }
  async function decide(p: AssistantPermission, allow: boolean) {
    if (!api || !chat) return;
    const key = localViewKey(chat);
    const flight = inFlight.current.get(key);
    const context = mutationContext.current;
    const scopedOwner = !!context.owner && context.ownerId === flight?.ownerKey;
    if (
      !flight?.dispatched ||
      !canReviewLivePermission(p, manualApprovalMode(flight), chat.nativeModes === true, claudeLiveActions, scopedOwner) ||
      flight.submittedPermissions.has(p.id) ||
      !currentFlight(key, flight)
    ) return;
    flight.submittedPermissions.add(p.id);
    try {
      // If the reviewer just switched modes, let the new policy reach the
      // host before resolving this still-manual card and letting the agent run.
      const policy = syncLiveAuto(chat, flight);
      if (policy) await policy;
      if (!currentFlight(key, flight)) return;
      let blocked = false;
      try {
        const latest = mutationContext.current;
        blocked = p.mutates && !isStockPermission(chat, p) && !isExactClaudeBash(p) &&
          (!latest.owner || latest.ownerId !== flight.ownerKey || !p.path ||
            latest.dirty?.(latest.owner, p.path) !== false);
      } catch { blocked = true; }
      await api.decide(chat.handle, chat.generation, p.id, allow && !blocked);
      if (currentFlight(key, flight)) {
        setPermissions((list) => list.filter(({ id }) => id !== p.id));
        if (allow && blocked) setError(t("assistant.stale"));
      }
    } catch (e) {
      flight.submittedPermissions.delete(p.id);
      if (currentFlight(key, flight)) setError(failure(e));
    }
  }
  async function resolveDeferred(
    current: AssistantChat,
    decision: AssistantInteractionDecision,
    automatic = false,
    checkGrant?: CheckedRepairGrant,
  ) {
    const expected = current.interaction;
    if (!api?.resolveInteraction || !expected || currentChat.current !== current ||
        active.current !== route || expected.status === "executing" ||
        (decision.kind !== "cancel" &&
          (expected.kind !== decision.kind || expected.status !== "waiting"))) return;
    const key = localViewKey(current);
    const submission = key + ":" + expected.id;
    if (resolvingInteractions.current.has(submission) || inFlight.current.has(key) ||
        resetting.current.has(key)) return;
    const epoch = chatViewEpoch.current;
    const sameChat = () => {
      const live = currentChat.current;
      return active.current === route && live && localViewKey(live) === key &&
        live.interaction?.id === expected.id;
    };
    let blocked = false;
    if (decision.kind === "action" && decision.allow && expected.kind === "action") {
      const p = expected.permission;
      const context = mutationContext.current;
      try {
        blocked = p.mutates && (!context.owner || context.ownerId !== ownerId ||
          (!isClaudeSubscriptionBash(selectedConnection, p) &&
            (!p.path || context.dirty?.(context.owner, p.path) !== false)));
      } catch {
        blocked = true;
      }
      if (blocked && !automatic) {
        setError(t("assistant.stale"));
        return;
      }
    }
    const validated = blocked ? { kind: "action", allow: false } as const : decision;
    resolvingInteractions.current.add(submission);
    updateInteractionButtons((v) => v + 1);
    setError("");
    if (sendQueue.get(key).items.length) sendQueue.pause(key);
    try {
      const reply = await api.resolveInteraction(current.handle, current.generation, expected.id, validated);
      if (localViewKey(reply) === key && reply.interaction?.id !== expected.id)
        continuationFailures.current.delete(key);
      if (!sameChat() || localViewKey(reply) !== key) return;
      if (decision.kind === "question" && decision.answer.action === "decline" &&
          interviewBinding.current?.id === expected.id)
        delete interviewBinding.current.autoGrant;
      // A continuation may replace the same bubble; only resolution is
      // authorized to add a write receipt. Do not consume historical receipts.
      if (owner && onFileCreated && validated.kind === "action" && validated.allow &&
          expected.messageIndex !== undefined) {
        const seen = new Set(current.messages[expected.messageIndex]?.receipts ?? []);
        // Undo may have prepended an old transcript during the local write.
        const at = reply.interaction?.id === expected.id ? reply.interaction.messageIndex : undefined;
        for (const receipt of at !== undefined ? reply.messages[at]?.receipts ?? [] : []) {
          if (seen.has(receipt)) continue;
          seen.add(receipt);
          const path = createdWorkspacePath(receipt);
          if (path) onFileCreated(owner, path);
        }
      }
      currentChat.current = reply;
      setChat(reply);
      if (blocked) setError(t("assistant.autoBlocked"));
      // If this is a reopened view, put the result on screen but don't send
      // it without the user being present in the view that confirmed it.
      if (!blocked && chatViewEpoch.current === epoch && decision.kind !== "cancel" &&
          reply.interaction?.id === expected.id && reply.interaction.status === "ready")
        await execute({ continuation: reply.interaction,
          ...(automatic && validated.kind === "action" && validated.allow && checkGrant && { checkGrant }) }, reply);
    } catch (e) {
      if (sameChat()) {
        setError(failure(e));
        // The host may already have stored a result before delivery failed.
        // Do not overwrite a later resolution with this read's snapshot.
        const atRefresh = currentChat.current;
        void openCurrentChat().then((next) => {
          if (!sameChat() || currentChat.current !== atRefresh ||
              resolvingInteractions.current.has(submission) || localViewKey(next) !== key) return;
          currentChat.current = next;
          setChat(next);
        }, () => {});
      }
      // UserQuestionCard keeps the typed answer after an IPC rejection.
      if (decision.kind === "question") throw e;
    } finally {
      resolvingInteractions.current.delete(submission);
      updateInteractionButtons((v) => v + 1);
    }
  }

  function interactionApproval(
    p: AssistantPermission,
    decideOnce: (allow: boolean) => void,
    busy = false,
  ) {
    const pipeline = p.label === "create_project_pipeline" ||
      (p.label === "file.create" && p.path?.startsWith(".goga/pipelines/"));
    const info = (p.label === "bash_check" || p.label === "bash") && !!pipelineCheckPath(p);
    const edit = p.label === "file.edit" || p.label === "workspace_replace" || p.label === "patch" || p.label === "stock_edit";
    const checkAfterSave = (pipeline || edit) && p.check === "pipeline-info";
    const shellCheckAfterSave = edit && p.followUpCheck === "shell-syntax";
    const claudeBash = (interaction?.kind === "action" && interaction.permission === p &&
      isClaudeSubscriptionBash(selectedConnection, p)) ||
      (sending && claudeLiveActions && !!owner && isExactClaudeBash(p));
    const previewLabel = pipeline ? t("assistant.toolPipelinePreview")
      : p.label === "file.create" ? t("assistant.toolFileCreatePreview")
      : edit ? t("assistant.toolFileEditPreview")
      : undefined;
    const title = info ? t("assistant.checkSavedPipeline")
      : pipeline ? t("assistant.toolCreatePipeline")
      : p.label === "file.create" ? t("assistant.interactionCreateFile")
      : (p.label === "shell" || p.label === "stock_exec" || claudeBash) ? t("assistant.toolNativeBash")
      : edit ? t("assistant.interactionEditFile")
      : p.label === "git.resolve_conflict" || p.label === "resolve_git_conflict" ? t("assistant.interactionResolveConflict")
      : p.label;
    const stock = isStockPermission(chat, p);
    const nativeShell = nativeExa(chat) && p.label === "shell" && !p.mutates;
    const bashPreview = (nativeShell ? p.bashPreview : undefined) ??
      ((stock && p.label === "stock_exec") || (nativeShell && chat?.nativeStockExecution === true) || claudeBash
        ? "stock" : undefined);
    return (
      <AssistantApprovalCard
        key={p.id} permission={p} scopeLabel={label} title={title} previewLabel={previewLabel}
        stockPatch={(stock && p.label === "stock_edit") || p.nativePatch === true} busy={busy}
        bashPreview={bashPreview}
        approveDisabled={busy || (p.mutates && !stock &&
          (!owner || (!claudeBash && (!p.path || dirty?.(owner, p.path) !== false))))}
        decide={decideOnce}
        inspection={(info || checkAfterSave || shellCheckAfterSave) && (
          <div className="assistant-approval-inspection">
            {checkAfterSave && <p>{t(p.followUpCheck === "pipeline-info"
              ? "assistant.pipelineBashAfterSave" : "assistant.pipelineInfoAfterSave")}</p>}
            {shellCheckAfterSave && <p>{t("assistant.shellSyntaxAfterSave")}</p>}
            {(info || checkAfterSave) && <p>{t("assistant.pipelineInfoRuntime")}</p>}
          </div>
        )}
      />
    );
  }
  // An executing record can have started before this panel was reopened.
  // Refresh only that local in-progress write, never a human-waiting card.
  useEffect(() => {
    if (!open || !api || !chat || interaction?.status !== "executing" || resolvingInteraction)
      return;
    const epoch = chatViewEpoch.current;
    let disposed = false;
    let timer: ReturnType<typeof setTimeout>;
    const current = () => !disposed && epoch === chatViewEpoch.current &&
      currentChat.current === chat;
    const check = async () => {
      try {
        const next = await openCurrentChat();
        if (!current() || localViewKey(next) !== localViewKey(chat)) return;
        if (next.interaction?.id !== interaction.id || next.interaction.status !== "executing") {
          currentChat.current = next;
          setChat(next);
          return;
        }
      } catch { /* Retry while a local write is still being verified. */ }
      if (current()) timer = setTimeout(() => void check(), 500);
    };
    timer = setTimeout(() => void check(), 500);
    return () => { disposed = true; clearTimeout(timer); };
  }, [api, chat, connection, open, owner, interaction?.id, interaction?.status, resolvingInteraction]);
  const canCompose =
    !!chat && !working && (nativeOpenCode || !bound?.source.choices?.length);
  const canTalk = canCompose && !sending && !interaction;
  const isNativeOutcome = (message?: AssistantMessage) =>
    nativeOpenCode && message?.role === "assistant" &&
    (message.assistantTurnOutcome ?? message.openCodeOutcome)?.execution !== "succeeded" &&
    !!(message.nativeFailure || message.nativeInterruption);
  const nativeDraftFor = (assistantIndex: number) => {
    if (!canTalk || !chat || chat.recovery || chat.interaction || composer.question ||
        chat.retry?.messageIndex === assistantIndex || !isNativeOutcome(chat.messages[assistantIndex])) return;
    const previous = chat.messages[assistantIndex - 1];
    if (previous?.role === "user" && previous.text.trim()) return previous;
  };
  let draftMessageIndex = -1;
  if (canTalk && chat && !chat.interaction && !chat.recovery && !chat.retry &&
      !composer.question && (nativeOpenCode || !composer.attachments.length)) {
    for (let i = chat.messages.length - 1; i >= 0; i--) {
      if (chat.messages[i].role === "user") {
        if (chat.messages[i].text.trim() && !isNativeOutcome(chat.messages[i + 1])) draftMessageIndex = i;
        break;
      }
    }
  }
  function useMessageAsDraft(message: AssistantMessage, index: number, fromNativeOutcome = false) {
    const live = currentChat.current;
    const draft = holder.current;
    if (
      !canTalk || !live || live !== chat || active.current !== route ||
      inFlight.current.has(localViewKey(live)) || live.interaction ||
      live.recovery || draft.question ||
      (!nativeOpenCode && draft.attachments.length) ||
      (fromNativeOutcome ? nativeDraftFor(index + 1) !== message : !!live.retry || index !== draftMessageIndex) ||
      live.messages[index] !== message || message.role !== "user" || !message.text.trim()
    ) return;
    // A saved transcript does not prove that an interrupted turn is safe to resend.
    // Restore only editable text and evidence, not the old source binding or any grant.
    bind(null);
    setPreparedFor(null);
    setResult(null);
    update(nativeOpenCode ? { ...draft, question: message.text } : {
      question: message.text,
      intent: message.intent ?? "screen.help",
      // A new editable message follows navigation. Retrying the original turn
      // takes a different path and keeps its original screen and evidence.
      attachments: (message.attachments ?? []).filter(a =>
        a.kind !== "git-commit" && a.kind !== "git-conflict" && !isAssistantPublicScreenHint(a)).map(asEvidence),
    });
    input.current?.focus({ preventScroll: true });
  }
  async function prepareLookup() {
    const b = currentSource.current,
      c = holder.current;
    if (!b?.source.lookup || !c.question.trim() || !canCompose) return;
    const key = active.current,
      seq = ++serial.current;
    setWorking(true);
    setError("");
    try {
      const extra = await b.source.lookup(c.question);
      if (key !== active.current || seq !== serial.current) return;
      const filtered = extra.map(asEvidence);
      if (
        filtered.length > 28 ||
        filtered.some((x) => x.text.length > 65536) ||
        filtered.reduce((n, x) => n + x.text.length, 0) > 80000
      )
        throw Error(t("assistant.tooLarge"));
      update({
        ...c,
        attachments: [
          ...c.attachments.filter((x) => x.kind !== "retrieved"),
          ...filtered.map((x) => ({ ...x, kind: "retrieved" })),
        ],
      });
      setPreparedFor(c.question);
    } catch (e) {
      if (key === active.current && seq === serial.current)
        setError(failure(e));
    } finally {
      if (key === active.current) setWorking(false);
    }
  }
  const screenView = useActiveScreenRegistration();
  const screenContext = assistantScreenContext(screen, section,
    screenView.current?.screen === screen ? screenView.current.view : undefined);
  const place = screenContext ? assistantScreenPlace(screenContext,t) : t("assistant.screen");
  // The composer and outgoing message must describe the same passive context.
  // Keep legacy screen.help evidence intact; a source-specific ACP prompt
  // carries the route separately so it does not alter the attached file.
  function screenDelivery(c: Composer) {
    if (!screenContext || !selectedConnection) return;
    if (c.attachments.some(a => a.kind === "screen")) return;
    if (nativeOpenCode) return usesNativeScreenContext(selectedConnection) ? "metadata" : undefined;
    if (c.intent === "screen.help") return "attachment";
    if (usesLegacyScreenContext(selectedConnection)) return "metadata";
  }
  const showScreenBadge = !!chat && !!screenDelivery(composer);
  const nativeBadges = !chat ? [] : nativeOpenCode
    ? chat.nativeStockExecution ? contextItems : [] : contextItems.filter(isAssistantGitContext);
  const attachmentBadges = nativeOpenCode ? [] : visibleAttachments;
  function composePreview(c: Composer): AssistantPrompt {
    const sent = c.attachments.map(asEvidence);
    if (screenDelivery(c) === "attachment")
      sent.unshift({
        kind: "screen",
        title: t("assistant.screen"),
        text: [
          place,
          owner
            ? typeof owner === "string"
              ? t("assistant.original")
              : t("assistant.topicCopy")
            : t("assistant.general"),
        ].join(" · "),
      });
    return {
      question: c.question,
      intent:
        c.intent === "screen.help" && screen === "project-settings" && section && assistantProjectSection(section)
          ? (section === "launch" ? "project.launch-settings" : `project.${section}.help`)
          : c.intent,
      attachments: sent,
    };
  }
  function submit() { enqueueComposerTurn(); }
  function enqueueComposerTurn(errorSource?: { ref: string; question: string }) {
    if (!api || !chat || (!errorSource && !canCompose) || currentChat.current !== chat) return;
    const current = holder.current;
    // The error icon supplies the message, not a new composer or session.
    // Keep the draft and existing context. A prior editor binding is not an
    // instruction to apply this answer as a draft or a file change.
    const draft = errorSource ? { ...current, question: errorSource.question, intent: "screen.help" } : current;
    const source = nativeExa(chat) || errorSource ? null : currentSource.current;
    if (!draft.question.trim() || source?.source.choices?.length) return;
    if (source?.source.lookup && preparedFor !== draft.question) {
      void prepareLookup();
      return;
    }
    const locale = getLocale() === "ru" ? "ru" : "en";
    const selected = !errorSource && chat.nativeSelectedFile ? currentSource.current?.source.draftRef : undefined;
    const activeEvidence = contextRef.current;
    // The diagnostic icon is independently actionable. A stale Git badge
    // stays in the composer, but does not block or hitchhike on that click.
    const gitItems = errorSource ? [] : activeEvidence.filter(isAssistantGitContext);
    const checks = gitItems.map(item => verifyGit.current.get(item));
    if (checks.some(check => !check)) { setError(t("assistantErrors.gitContextStale")); return; }
    const sentContext = chat.nativeStockExecution
      ? errorSource ? activeEvidence.filter(item => !isAssistantGitContext(item)) : activeEvidence : undefined;
    const preview = nativeExa(chat) ? undefined : composePreview(draft);
    const prompt: AssistantPrompt = nativeExa(chat) ? nativeTextPrompt(
      draft.question, locale, selected?.mode === "profile-add" ? undefined : selected, nativeModes ? modes : undefined,
      sentContext,
    ) : {
      ...preview!,
      attachments: [...preview!.attachments, ...gitItems.map(item => ({
        kind:item.kind, title:item.kind === "git-commit" ? t("assistantErrors.selected") : t("assistantErrors.conflict"),
        text:JSON.stringify(item),
      }))],
      ...(source?.source.draftRef &&
      (source.source.applyDraft || source.source.draftRef.mode === "profile-add")
        ? { draftRef: { ...source.source.draftRef } }
        : {}),
      ...(modes.operationMode ? { operationMode: modes.operationMode } : {}),
      ...(modes.autonomous ? { autonomous: true } : {}),
      locale,
    };
    const delivery = screenDelivery(draft);
    if (delivery === "metadata" || (delivery === "attachment" && usesLegacyScreenContext(selectedConnection)))
      prompt.screenContext = screenContext;
    if (errorSource) {
      // Main resolves the reference against this chat's current owner. No
      // renderer error text, log, or selected secret substitutes for evidence.
      prompt.diagnosticRef = errorSource.ref;
      prompt.intent = "screen.help";
    }
    const key = localViewKey(chat);
    const previousQueue = sendQueue.get(key);
    const activeFlight = inFlight.current.get(key);
    if (errorSource && (activeFlight?.diagnosticRef === errorSource.ref ||
        activeFlight?.followUpDiagnostics?.has(errorSource.ref) ||
        previousQueue.items.some(item => item.payload.prompt.diagnosticRef === errorSource.ref))) return;
    const enqueue = !!chat.interaction || working || confirmClear?.key === key || !!activeFlight ||
      steering.current.has(key) || previousQueue.paused || previousQueue.items.length > 0;
    const message: AssistantQueuedMessage<PreparedSend> = {
      id: globalThis.crypto?.randomUUID?.() ?? String(++nextMessageId.current),
      text: prompt.question,
      payload: { prompt, source, autoGrant: modes.autoGrant,
        ...(!errorSource && { submittedComposer: {
          route, key, draft: current, source: currentSource.current, contextItems: activeEvidence, preparedFor,
        } }),
        ...(prompt.nativeContext && { nativeContextView: { route, key } }),
        ...(gitItems.length && { gitContext: { route, key, verify: checks.filter(check => check !== undefined) } }),
      },
    };
    if (!sendQueue.add(key, message)) {
      setError(t("assistant.queueFull"));
      return;
    }
    // This live region reports the Clear action, not the outcome of the new turn.
    setResetNotice(null);
    if (errorSource) {
      setError("");
      if (!enqueue) void execute(message, chat);
      return;
    }
    if (pipelineHint)
      setHelpView(previous => ({
        ...previous,
        tail: undefined,
        rows: new Map(previous.rows).set(chat.messages.length, pipelineHint),
      }));
    // The FIFO now owns the exact prompt and the live source (if any).
    // Detach from the next draft, not from the already accepted message.
    const sentItems = new Set(sentContext ?? gitItems);
    const remaining = empty();
    const returnToSource = currentSource.current?.source.returnToSource;
    if (returnToSource) submittedReturn.current = { route, callback: returnToSource };
    cancelWrite();
    bind(null);
    updateContextItems(activeEvidence.filter(item => !sentItems.has(item)));
    update(remaining, false);
    setPreparedFor(null);
    setError("");
    if (enqueue) persist(remaining, chat);
    else void execute(message, chat, remaining);
    input.current?.focus({ preventScroll: true });
  }
  async function execute(
    job: AssistantQueuedMessage<PreparedSend> |
      { recovery: NonNullable<AssistantChat["recovery"]> } |
      { retry: NonNullable<AssistantChat["retry"]> } |
      { continuation: AssistantDeferredInteraction; checkGrant?: CheckedRepairGrant },
    current: AssistantChat,
    saveBeforeDispatch?: Composer,
  ) {
    if (!api || currentChat.current !== current || active.current !== route) return;
    const { handle: h, generation: g } = current,
      where = active.current,
      flightKey = localViewKey(current);
    if (inFlight.current.has(flightKey) || resetting.current.has(flightKey) ||
        ("payload" in job && steering.current.has(flightKey))) return;
    const recovery = "recovery" in job ? job.recovery : undefined;
    const retry = "retry" in job ? job.retry : undefined;
    const continuation = "continuation" in job ? job.continuation : undefined;
    if (recovery && (!api.finishFromEvidence || current.recovery?.id !== recovery.id || current.interaction)) return;
    if (retry && (!api.retry || current.retry?.id !== retry.id || current.interaction || current.recovery)) return;
    if (continuation && (!api.continueInteraction || current.interaction?.id !== continuation.id ||
        current.interaction.status !== "ready")) return;
    const liveSelection = continuationSelection.current;
    const claudeQuestion = continuation?.kind === "question" && usesClaudeLiveActions(current, selectedConnection, owner);
    const scopedQuestion = continuation?.kind === "question" && modeKey &&
      (claudeQuestion || (current.nativeStockExecution && nativeModes));
    // Persisting a question can yield to the UI. Read the scoped picker at
    // dispatch, not the render that began saving the answer.
    if (scopedQuestion && liveSelection.key !== modeKey) return;
    const continuationModes: AssistantContinuationModes | undefined =
      scopedQuestion
        ? { operationMode:liveSelection.modes.operationMode ?? "review", autonomous:!!liveSelection.modes.autonomous }
        : undefined;
    // This authority follows only the live promise chain that approved the
    // original check or scoped edit. It cannot be rebuilt from a persisted permission/receipt.
    const carried = "continuation" in job ? job.checkGrant : undefined;
    const repairGrant = carried && continuation?.kind === "action" &&
      carried.key === flightKey && carried.id === continuation.id &&
      carried.at === continuation.messageIndex && carried.epoch === chatViewEpoch.current &&
      carried.token === modes.autoGrant && modes.operationMode === "auto" &&
      checkedRepairPath(continuation.permission) === carried.path ? carried : undefined;
    const flightEpoch = chatViewEpoch.current;
    const prepared = "payload" in job ? job.payload : undefined;
    if (prepared && current.interaction) return;
    if (prepared?.prompt.diagnosticRef && !canAttachDesktopError(current)) {
      if ("id" in job) sendQueue.remove(flightKey, job.id);
      setError(t("assistantErrors.diagnoseUnavailable"));
      return;
    }
    const b = nativeExa(current) ? undefined : prepared?.source;
    const origin = latestResult.current;
    // A live retry can preserve its original editor callback for proposals,
    // not the currently selected source or a binding reconstructed from history.
    const retrySource = retry && origin?.at === retry.messageIndex &&
      origin.handle === h && origin.gen === g ? origin : null;
    const outbound = prepared && outboundPrompt(prepared, current, where, flightKey, modes);
    const parked = interviewBinding.current;
    const interview = continuation?.kind === "question" && parked?.key === flightKey &&
      parked.id === continuation.id && parked.at === continuation.messageIndex &&
      parked.at === current.messages.length - 1 ? parked : null;
    const autoGrant = continuationModes
      ? continuationModes.operationMode === "auto" ? liveSelection.modes.autoGrant : undefined
      : outbound?.operationMode === "auto" ? prepared?.autoGrant : interview?.autoGrant;
    const draftWrite = nativeExa(current) && composerWrites.current.get(flightKey);
    let settle!: () => void;
    const sentMode = continuationModes?.operationMode ?? outbound?.operationMode;
    const liveAutoSwitchable = api.setLiveAuto && (prepared || scopedQuestion) && owner &&
      sentMode !== "plan" &&
      (nativeModes && current.nativeStockExecution === true || usesClaudeLiveActions(current, selectedConnection, owner));
    const flight: SendFlight = {
      done: new Promise<void>(resolve => { settle = resolve; }),
      messageId: "id" in job ? job.id : "recovery" in job ? job.recovery.id :
        "retry" in job ? job.retry.id : job.continuation.id,
      ...(outbound?.diagnosticRef && {diagnosticRef:outbound.diagnosticRef}),
      screenContext: outbound?.screenContext,
      sentContext: outbound?.nativeContext,
      attachments: outbound?.attachments,
      ...(recovery && { recoveryIndex: recovery.messageIndex }),
      ...(retry && { recoveryIndex: retry.messageIndex }),
      ...(continuation && { recoveryIndex: continuation.messageIndex ?? current.messages.length - 1 }),
      ...(claudeQuestion && { claudeQuestionContinuation: true as const }),
      route: where,
      ownerKey: ownerId,
      modes: continuationModes
        ? {operationMode:continuationModes.operationMode === "review" ? undefined : continuationModes.operationMode,
            autonomous:continuationModes.autonomous}
        : { operationMode: outbound?.operationMode, autonomous: outbound?.autonomous },
      ...(liveAutoSwitchable && { liveAutoSwitchable: true as const }),
      submittedPermissions: new Set(),
      question: outbound?.question ?? "",
      ...((api.progress || liveAutoSwitchable || api.steer) &&
        typeof globalThis.crypto?.randomUUID === "function"
        ? { turnToken: globalThis.crypto.randomUUID() } : {}),
      dispatched: false,
      cancelled: false,
    };
    if (continuation) continuationFailures.current.delete(flightKey);
    inFlight.current.set(flightKey, flight);
    const ticket = ++serial.current;
    const sameChat = () =>
      active.current === where &&
      currentChat.current?.handle === h &&
      currentChat.current.generation === g;
    const liveFlight = () => mounted.current && !flight.cancelled && inFlight.current.get(flightKey) === flight;
    const claudePermissions = usesClaudeLiveActions(current,selectedConnection,owner);
    // The chat owns the veto for this exact host ticket. Ask the current editor
    // store about its ORIGINAL project/topic, not the route currently visible.
    flight.voteAutomatic = async (p,visible) => {
      const bash = isLiveBashCandidate(p);
      if (!liveFlight() || !flightAutoEnabled(flight) || p.automatic !== true || !p.id ||
          flight.submittedPermissions.has(p.id) || (claudePermissions && p.label === "bash_check") ||
          (bash && (!claudePermissions || !p.mutates || !isExactClaudeBash(p))) ||
          (!visible() && !(bash && p.nativeBashUserScope === true) &&
            !(claudePermissions && isExactClaudeAutoPatch(p)))) return;
      flight.submittedPermissions.add(p.id);
      const editors = mutationContext.current;
      let allow = false;
      try {
        allow = !!(p.mutates && owner && (bash
          ? editors.workspaceDirty?.(owner) === false
          : p.path && editors.dirty?.(owner,p.path) === false));
      } catch { /* No reliable editor state: reject, never silently allow. */ }
      if (!liveFlight()) return;
      try {
        await api.decide(h,g,p.id,allow);
        if (!allow && visible()) setError(t("assistant.autoBlocked"));
      } catch (error) {
        // An automatic ticket revoked by a manual mode switch is stale.
        if (visible() && flightAutoEnabled(flight)) setError(failure(error));
      }
    };
    let checkingHidden = false;
    const hiddenClaudePoll = claudePermissions && owner && setInterval(async () => {
      if (checkingHidden || !liveFlight() || !flight.dispatched || flight.visiblePermissionPoll || !flightAutoEnabled(flight)) return;
      checkingHidden = true;
      try {
        for (const p of await api.permissions(h,g))
          await flight.voteAutomatic?.(p,()=>false);
      } catch { /* A subsequent poll can still find an unsettled ticket. */ }
      finally { checkingHidden = false; }
    },300);
    function notRecorded(next: AssistantChat) {
      return next.handle === h && next.generation === g &&
        next.messages.length >= current.messages.length &&
        current.messages.every((message, index) => message.role === next.messages[index]?.role &&
          message.text === next.messages[index]?.text) &&
        !next.messages.slice(current.messages.length).some(message => message.role === "user" &&
          message.text === outbound?.question);
    }
    function restoreUnsent() {
      if (!("payload" in job) || flight.cancelled || resetting.current.get(flightKey) === "clear") return;
      const snapshot = job.payload.submittedComposer;
      if (!snapshot || snapshot.key !== flightKey || snapshot.route !== where) return;
      const draft = holder.current;
      const otherFlight = inFlight.current.get(flightKey);
      if (sameChat() && (!otherFlight || otherFlight === flight) &&
          !draft.question && !draft.attachments.length && !contextRef.current.length && !currentSource.current) {
        sendQueue.remove(flightKey, job.id);
        if (!sendQueue.get(flightKey).items.length) sendQueue.resume(flightKey);
        bind(snapshot.source);
        updateContextItems(snapshot.contextItems);
        setPreparedFor(snapshot.preparedFor);
        update(snapshot.draft);
      } else {
        // A later draft must never receive context from a different question.
        // Keep the original intact in the paused FIFO for an explicit resume.
        sendQueue.hold(flightKey, job);
      }
    }
    const created = new Set<string>();
    const refreshCreatedFiles = (reply: AssistantChat) => {
      // Use only fresh durable receipts for this exact send, never the
      // assistant's text, live tool progress, or historical/recovery rows.
      if (!owner || !onFileCreated || recovery || retry || continuation ||
          !sameChat() || reply.handle !== h || reply.generation !== g) return;
      // A direct send appends just one user/reply pair. Undo may have
      // prepended an old transcript while this request was running.
      const message = reply.messages.at(-1);
      if (reply.messages.length > current.messages.length && message?.role === "assistant" &&
          reply.messages.at(-2)?.role === "user" && reply.messages.at(-2)?.text === flight.question) {
        for (const receipt of message.receipts ?? []) {
          const path = createdWorkspacePath(receipt);
          if (!path || created.has(path)) continue;
          created.add(path);
          onFileCreated(owner, path);
        }
      }
    };
    setSending(true);
    setPermissions([]);
    setQuestionView(null);
    setProgressView(null);
    setApplied(false);
    setCompare(null);
    setError("");
    let rejected = false;
    let nativeTransportError = "";
    let nextCheckGrant: CheckedRepairGrant | undefined;
    let resolveAutomatically: AssistantChat | undefined;
    try {
      // Remove the consumed text/one-shot attachments before dispatching a
      // direct submit. A queued submit never rewrites the current composer.
      if (saveBeforeDispatch) {
        await saveDraft(current, {
          ...saveBeforeDispatch,
          attachments: saveBeforeDispatch.attachments.map(asEvidence),
        });
      } else if (draftWrite) {
        // Queue dispatch and continuations must not race a save that was
        // waiting for the previous native turn to release its snapshot.
        await draftWrite;
      }
      // The accepted turn belongs to its original host handle and generation,
      // not the currently visible panel. The host still validates that scope.
      if (flight.cancelled || !mounted.current || inFlight.current.get(flightKey) !== flight)
        return;
      let reply: AssistantChat;
      if ("recovery" in job) {
        if (!api.finishFromEvidence) return;
        // The host owns the evidence and verifies the checkpoint. Never fall back
        // to a normal send or apply the current composer, source or Auto grant.
        flight.dispatched = true;
        reply = flight.turnToken
          ? await api.finishFromEvidence(h, g, job.recovery.id, flight.turnToken)
          : await api.finishFromEvidence(h, g, job.recovery.id);
      } else if ("retry" in job) {
        if (!api.retry) return;
        // The checkpoint belongs to the host. Do not rebuild a prompt with
        // this view's draft, new attachments or a current Auto grant.
        flight.dispatched = true;
        reply = flight.turnToken
          ? await api.retry(h, g, job.retry.id, flight.turnToken)
          : await api.retry(h, g, job.retry.id);
      } else if ("continuation" in job) {
        if (!api.continueInteraction) return;
        flight.dispatched = true;
        reply = continuationModes
          ? await api.continueInteraction(h,g,job.continuation.id,flight.turnToken,continuationModes)
          : flight.turnToken
            ? await api.continueInteraction(h, g, job.continuation.id, flight.turnToken)
            : await api.continueInteraction(h, g, job.continuation.id);
      } else {
        if (!outbound) return;
        if (prepared?.gitContext) {
          try {
            const evidence = prepared.gitContext;
            if (evidence.route !== where || evidence.key !== flightKey) throw Error("changed");
            for (const verify of evidence.verify) await verify();
          } catch {
            throw Error(t("assistantErrors.gitContextStale"));
          }
        }
        if (flight.cancelled || !mounted.current || inFlight.current.get(flightKey) !== flight ||
          !sendQueue.remove(flightKey, job.id)) return;
        flight.dispatched = true;
        if (nativeExa(current) && sameChat()) setResetWindow(null);
        reply = flight.turnToken
          ? await api.send(h, g, outbound, flight.turnToken)
          : await api.send(h, g, outbound);
      }
      if ((flight.cancelled && !nativeExa(current)) || reply.handle !== h || reply.generation !== g) return;
      flight.reply = reply;
      // A write can succeed while its answer is interrupted. A queued send
      // would discard the checkpoint before the user could finish that answer.
      if ((reply.recovery || reply.retry || reply.interaction || reply.messages.at(-1)?.claudeFailure ||
          (nativeExa(current) &&
            (reply.messages.at(-1)?.nativeInterruption || reply.messages.at(-1)?.nativeFailure))) &&
          sendQueue.get(flightKey).items.length)
        sendQueue.pause(flightKey);
      if (!sameChat()) return;
      const next = reply.interaction;
      const sameInterviewRow = !!interview && interview.at === reply.messages.length - 1 &&
        reply.messages[interview.at]?.role === "assistant";
      // Only an original, still-live Auto grant can cover file creation
      // after the interview. An answer never grants an unrelated operation.
      if (next?.kind === "action" && next.status === "waiting" && next.permission.automatic === true) {
        const path = checkedRepairPath(next.permission);
        const original = outbound?.operationMode === "auto" ||
          (sameInterviewRow && next.messageIndex === interview.at &&
            (next.permission.label === "create_project_pipeline" || next.permission.label === "file.create") && next.permission.mutates &&
            !!autoGrant && autoGrant === modes.autoGrant);
        const sameRepair = repairGrant && repairGrant.epoch === chatViewEpoch.current &&
          path === repairGrant.path &&
          next.messageIndex === repairGrant.at && next.id !== repairGrant.id &&
          (next.permission.label === "workspace_replace" || next.permission.label === "file.edit");
        if (original || sameRepair) {
          resolveAutomatically = reply;
          const token = sameRepair ? repairGrant.token : autoGrant;
          if (path && token && token === modes.autoGrant && flightEpoch === chatViewEpoch.current &&
              next.messageIndex === reply.messages.length - 1 && reply.messages[next.messageIndex]?.role === "assistant")
            nextCheckGrant = { key: flightKey, at: next.messageIndex, id: next.id, epoch: flightEpoch, token, path };
        }
      }
      refreshCreatedFiles(reply);
      const replySource = b
        ? { at: reply.messages.length - 1, handle: h, gen: g, source: b.source }
        : retrySource && reply.messages[retrySource.at]?.role === "assistant" ? retrySource
        : sameInterviewRow ? interview.source : null;
      const boundDraft = replySource?.source?.applyDraft ? replySource : null;
      interviewBinding.current = next?.kind === "question" && next.status === "waiting" &&
        next.messageIndex === reply.messages.length - 1 && (boundDraft || autoGrant)
        ? { key: flightKey, id: next.id, at: next.messageIndex, source: boundDraft, autoGrant }
        : null;
      if (serial.current !== ticket) {
        const saved = localViews.current.get(flightKey);
        if (saved && replySource) saved.last = replySource;
        currentChat.current = reply;
        setChat(reply);
        if (saved?.last) setResult(saved.last);
        return;
      }
      currentChat.current = reply;
      setChat(reply);
      setResult(replySource);
      // The textarea already belongs to the next draft, even if it was
      // entered while this request was still thinking.
    } catch (e) {
      rejected = true;
      if (sendQueue.get(flightKey).items.length) sendQueue.pause(flightKey);
      if (!flight.dispatched) restoreUnsent();
      if (!flight.cancelled && continuation && inFlight.current.get(flightKey) === flight) {
        continuationFailures.current.set(flightKey, { id: continuation.id, text: failure(e) });
      } else if (!flight.cancelled && sameChat() && serial.current === ticket) {
        const reason = failure(e);
        if (nativeExa(current) && (outbound || retry) && flight.dispatched) {
          // The saved assistant row is the error surface if Main recorded one.
          // Defer the transport fallback until we have checked that journal.
          nativeTransportError = reason;
        } else setError(recovery
          ? {
              kind: "recovery", id: recovery.id,
              text: t("assistant.finishFromEvidenceError", { reason }),
            }
          : retry
            ? { kind: "retry", id: retry.id, text: t("assistant.retryError", { reason }) }
            : reason);
      }
    } finally {
      if (hiddenClaudePoll) clearInterval(hiddenClaudePoll);
      if (inFlight.current.get(flightKey) === flight) {
        if ((recovery || retry || continuation) && sendQueue.get(flightKey).items.length) sendQueue.pause(flightKey);
        inFlight.current.delete(flightKey);
        if (sameChat()) {
          setPermissions([]);
          setQuestionView(null);
          setProgressView(null);
          setSending(false);
          // A newly attached source may change the composer ticket during
          // this turn. Refresh only the transcript, never the user's draft.
          const refreshTicket = serial.current;
          const unchanged = () =>
            serial.current === refreshTicket && sameChat() && !inFlight.current.has(flightKey);
          const showNativeTransportError = () => {
            if (!nativeTransportError || !unchanged()) return;
            setError(retry ? {
              kind: "retry", id: retry.id, text: t("assistant.retryError", { reason: nativeTransportError }),
            } : nativeTransportError);
          };
          if ((nativeExa(current) || flight.turnToken || api.finishFromEvidence || api.retry ||
              api.continueInteraction || (prepared?.submittedComposer && rejected && !flight.cancelled)) &&
              (flight.dispatched || (nativeExa(current) && rejected)) &&
              (rejected || flight.cancelled) && unchanged() && resetting.current.get(flightKey) !== "clear") {
            void openCurrentChat().then((value) => {
              if (!unchanged()) {
                if (flight.dispatched && rejected && notRecorded(value)) restoreUnsent();
                return;
              }
              if (acceptNewNativeGeneration(current, value, where)) return;
              if (value.handle !== h || value.generation !== g) {
                showNativeTransportError();
                return;
              }
              const { resetUndo, ...next } = value;
              refreshCreatedFiles(next);
              if (nativeExa(next))
                setResetWindow(resetUndo && resetUndo.expiresAt > Date.now()
                  ? { key: flightKey, undo: resetUndo } : null);
              currentChat.current = next;
              setChat(next);
              if (retry && (next.retry?.id === retry.id || next.messages[retry.messageIndex]?.role !== "assistant"))
                showNativeTransportError();
              if (flight.dispatched && rejected && !flight.cancelled && outbound) {
                const appended = next.messages.slice(current.messages.length);
                const recorded = appended.some(message => message.role === "user" &&
                  message.text === outbound.question);
                if (!recorded && notRecorded(next)) restoreUnsent();
                if (!recorded || appended.at(-1)?.role !== "assistant") showNativeTransportError();
              }
            }).catch(showNativeTransportError);
          }
          if (resolveAutomatically && resetting.current.get(flightKey) !== "clear")
            void resolveDeferred(resolveAutomatically, { kind: "action", allow: true }, true, nextCheckGrant);
        } else if (mounted.current && flight.dispatched && rejected && !flight.cancelled && prepared?.submittedComposer) {
          // Query only the original owner. Its failed send must not touch the
          // transcript, badges or draft being displayed in another workspace.
          void openCurrentChat().then(value => {
            if (mounted.current && notRecorded(value)) restoreUnsent();
          }).catch(() => { /* Unknown delivery is not safe to retry. */ });
        }
      }
      settle();
    }
  }
  useEffect(() => {
    if (!diagnosisLaunch) return;
    if (diagnosisLaunch.ownerKey !== ownerId ||
        (diagnosisLaunch.connection && diagnosisLaunch.connection !== connection)) {
      setDiagnosisLaunch(null);
      return;
    }
    if (!open || !api || !chat || currentChat.current !== chat) return;
    setDiagnosisLaunch(null);
    if (!canAttachDesktopError(chat)) {
      setError(t("assistantErrors.diagnoseUnavailable"));
      return;
    }
    enqueueComposerTurn(diagnosisLaunch);
  }, [diagnosisLaunch, ownerId, open, api, chat, connection, queueKey, route, sendQueue, modes, working]);
  async function steerActive(
    queued: AssistantQueuedMessage<PreparedSend>, view: AssistantChat, flight: SendFlight,
    prompt: AssistantPrompt,
  ) {
    const key = localViewKey(view);
    const token = flight.turnToken;
    if (!api?.steer || !token || steering.current.has(key)) return;
    // A normal send cannot pass this lock, even if the active turn settles
    // while the bridge is still deciding whether it accepted this message.
    steering.current.set(key, queued.id);
    refreshQueue(version => version + 1);
    try {
      const evidence = queued.payload.gitContext;
      if (evidence) {
        try {
          if (evidence.route !== flight.route || evidence.key !== key) throw Error("changed");
          for (const verify of evidence.verify) await verify();
        } catch {
          if (currentFlight(key, flight)) {
            sendQueue.pause(key);
            setError(t("assistantErrors.gitContextStale"));
          }
          return;
        }
      }
      if (!mounted.current || !currentFlight(key, flight) || sendQueue.peek(key)?.id !== queued.id) return;
      const followUp = { id: queued.id, text: queued.text, attachments: prompt.attachments,
        sentContext: prompt.nativeContext, screenContext: prompt.screenContext };
      try {
        const status = await api.steer(view.handle, view.generation, token, queued.id, prompt);
        if (status === "idle") {
          // This exact turn cannot accept another message. Keep the head in
          // the queue, respecting a pause that occurred while we waited.
          flight.steerIdle = true;
          return;
        }
        if (status !== "accepted" && status !== "admitted") throw Error("Unconfirmed steering");
        if (sendQueue.remove(key, queued.id)) {
          flight.followUps = mergeFollowUps(flight.followUps, [
            status === "admitted" ? { ...followUp, delivery: "waiting" } : followUp,
          ]);
          if (prompt.diagnosticRef)
            (flight.followUpDiagnostics ??= new Set()).add(prompt.diagnosticRef);
        }
      } catch {
        // Disconnection does not prove the runtime never saw this prompt.
        // Preserve its text locally, but never replay it as a new turn.
        if (mounted.current && sendQueue.remove(key, queued.id)) {
          const previous = unconfirmedSteering.current.get(key) ?? [];
          unconfirmedSteering.current.set(key, [...previous, followUp]);
          if (sendQueue.get(key).items.length) sendQueue.pause(key);
        }
      }
    } finally {
      steering.current.delete(key);
      if (mounted.current) refreshQueue(version => version + 1);
    }
  }
  useEffect(() => {
    if (!open || !api || !chat || chat.interaction || working ||
        confirmClear?.key === queueKey || active.current !== route || currentChat.current !== chat ||
        steering.current.has(queueKey))
      return;
    const next = sendQueue.peek(queueKey);
    if (!next) return;
    const flight = inFlight.current.get(queueKey);
    if (!flight) {
      if (!sending) void execute(next, chat);
      return;
    }
    if (!api.steer || !flight.dispatched || !flight.turnToken || flight.steerIdle ||
        !currentFlight(queueKey, flight) || (visibleQuestion && "question" in visibleQuestion))
      return;
    const outbound = outboundPrompt(next.payload, chat, route, queueKey, modes);
    // Steering adds the user's text and captured evidence to the running
    // turn. An editor that supplied a badge may also support applying a
    // future draft: that callback/binding belongs only to an independent
    // send, not to the message delivered through the native inbox.
    const { operationMode, autonomous, draftRef, ...prompt } = outbound;
    const liveMode = flight.liveAutoRequest?.applied
      ? flight.liveAutoRequest.enabled ? "auto" : undefined
      : flight.modes.operationMode;
    if (operationMode !== liveMode || Boolean(autonomous) !== Boolean(flight.modes.autonomous))
      return;
    // On OpenCode's selected-file route this is an existing saved-file
    // locator; its host validates it and sends only the path to the model.
    void steerActive(next, chat, flight, nativeExa(chat) && draftRef ? { ...prompt, draftRef } : prompt);
  }, [api, open, chat, sending, working, confirmClear, queueKey, queue, queueRevision, route, modes, sendQueue,
    visibleQuestion]);
  function stop() {
    const stopping = currentChat.current;
    if (!stopping || !inFlight.current.has(localViewKey(stopping))) return;
    sendQueue.pause(localViewKey(stopping));
    setPermissions([]);
    void cancelTurn().catch((e) => {
      const current = currentChat.current;
      if (current && stopping && localViewKey(current) === localViewKey(stopping))
        setError(failure(e));
    });
  }
  // The host starts the new model context immediately; only the old display
  // stays around for five seconds. Its timer never dispatches a destructive IPC.
  useEffect(() => {
    if (!visibleReset) return;
    let timer: ReturnType<typeof setTimeout>;
    const tick = () => {
      const remaining = visibleReset.expiresAt - Date.now();
      if (remaining <= 0) {
        const placement = focusedResetPlacement();
        // Do not turn a focused Undo into a destructive keyboard target
        // while a reply is running. A separately focused trash keeps focus.
        transferResetFocus.current = placement && inFlight.current.has(queueKey) &&
          document.activeElement !== headerClearDuringUndo.current ? "composer" : placement;
        setResetWindow(null);
        setHelpView(previous => previous.beforeReset ? { ...previous, beforeReset: undefined } : previous);
        setResetNotice(notice => notice === "clearStarted" ? "clearExpired" : null);
      } else {
        tickResetClock(v => v + 1);
        timer = setTimeout(tick, remaining % 1000 || 1000);
      }
    };
    tick();
    return () => clearTimeout(timer);
  }, [queueKey, visibleReset]);

  // Recover an out-of-date view by reading the host. Never retry Clear/Send
  // as part of this recovery, and never carry a queue to another owner/handle.
  function acceptNewNativeGeneration(old: AssistantChat, value: AssistantChat, oldRoute: string) {
    if (!nativeExa(old) || !nativeExa(value) || old.handle !== value.handle ||
        value.generation <= old.generation || active.current !== oldRoute ||
        currentChat.current !== old) return false;
    const before = localViewKey(old);
    const { resetUndo, ...next } = value;
    const key = localViewKey(next);
    sendQueue.movePaused(before, key);
    routeChats.current.set(oldRoute, key);
    localViews.current.delete(before);
    interviewBinding.current = null;
    setResult(null);
    setApplied(false);
    setCompare(null);
    setHelpView(emptyHelpView);
    setResetNotice(null);
    setResetWindow(resetUndo && resetUndo.expiresAt > Date.now() ? { key, undo: resetUndo } : null);
    currentChat.current = next;
    setChat(next);
    setError("");
    cancelWrite();
    persist(holder.current, next);
    return true;
  }

  async function toggleReset(placement = focusedResetPlacement(), confirmed?: ClearConfirmation, clearDuringUndo = false) {
    const old = currentChat.current;
    if (!api || !old || old !== chat || working || resetting.current.has(queueKey)) return;
    const undo = confirmed || clearDuringUndo ? null : visibleReset;
    if (undo ? undo.expiresAt <= Date.now() : !placement || !canResetConversation) return;
    const flight = inFlight.current.get(queueKey);
    const expectedInteraction = old.interaction;
    if (expectedInteraction && resolvingInteractions.current.has(queueKey + ":" + expectedInteraction.id)) return;
    if (confirmed) {
      // Do not stop a follow-up that began while the dialog was open or
      // dismiss a different interaction that the current turn just acquired.
      if (confirmed.key !== queueKey || confirmed.epoch !== chatViewEpoch.current ||
          (flight && confirmed.flight !== flight) || expectedInteraction?.id !== confirmed.interactionId) {
        setError(t("assistant.clearStateChanged"));
        return;
      }
    } else if (!undo && (flight || expectedInteraction || (queue.items.length && !queue.paused))) {
      setConfirmClear({ key: queueKey, epoch: chatViewEpoch.current,
        flight, interactionId: expectedInteraction?.id });
      return;
    }
    const immediate = !undo && placement === "header";
    const oldRoute = route, epoch = chatViewEpoch.current;
    const sameGenerationView = () => active.current === oldRoute &&
      !!currentChat.current && localViewKey(currentChat.current) === queueKey;
    const here = () => epoch === chatViewEpoch.current && sameGenerationView();
    const draftBeforeReset = holder.current;
    resetting.current.set(queueKey, undo ? "undo" : "clear");
    let appliedToView = false;
    setWorking(true);
    setError("");
    try {
      if (!undo) {
        if (confirmed) {
          if (flight || queue.items.length) sendQueue.pause(queueKey);
          if (flight) {
            setPermissions([]);
            await Promise.all([cancelTurn(), flight.done]);
          }
          if (!here()) return;
          if (flight) {
            // The owner-validated reread observes the settled journal even
            // if Stop won before there was a reply or a tool had completed.
            const stopped = await openCurrentChat();
            if (!here() || localViewKey(stopped) !== queueKey) return;
            const { resetUndo: _expired, ...settled } = stopped;
            currentChat.current = settled;
            setChat(settled);
          }
          if (currentChat.current?.interaction?.id !== expectedInteraction?.id) {
            setError(t("assistant.clearStateChanged"));
            return;
          }
        }
        // Drain the old-generation draft before branching; keep its selection
        // and local callbacks intact, even if the host call fails.
        cancelWrite();
        await saveDraft(old, { ...holder.current, attachments: holder.current.attachments.map(asEvidence) });
        if (!here() || inFlight.current.has(queueKey)) return;
        if (confirmed && expectedInteraction) {
          if (!api.resolveInteraction || currentChat.current?.interaction?.id !== expectedInteraction.id) return;
          const dismissed = await api.resolveInteraction(old.handle, old.generation,
            expectedInteraction.id, { kind: "cancel" });
          if (!here() || localViewKey(dismissed) !== queueKey) return;
          currentChat.current = dismissed;
          setChat(dismissed);
        }
        if (currentChat.current?.interaction || !currentChat.current?.messages.length) return;
      }
      const { resetUndo, ...next } = undo
        ? await api.undoReset(old.handle, old.generation, undo.token)
        : immediate ? await api.beginReset(old.handle, old.generation, true)
        : await api.beginReset(old.handle, old.generation);
      if (next.handle !== old.handle || next.generation !== old.generation + (undo ? 0 : 1)) return;
      if (!undo) {
        // Navigation may have opened the successor before this response.
        if (routeChats.current.get(oldRoute) === queueKey) {
          moveResetView(queueKey, next);
          routeChats.current.set(oldRoute, localViewKey(next));
        }
      } else {
        // A new proposal can already be cached by navigation. Preserve its
        // identity (including its pending/applied callback) and move it once.
        const entries = new Set([localViews.current.get(queueKey)?.last, here() && latestResult.current]);
        for (const r of entries) {
          if (r && r.handle === old.handle && r.gen === old.generation) r.at += undo.previousMessages.length;
        }
      }
      if (!here() && !(!undo && sameGenerationView())) {
        // Never reload an already refreshed chat: it may be running a new request.
        if (active.current === oldRoute && (undo || !currentChat.current ||
          (currentChat.current.handle === old.handle && currentChat.current.generation < next.generation)))
          setReload(v => v + 1);
        return;
      }
      // Keep keyboard focus on the decision (or composer when it disappears),
      // but never steal it after the user has left this view.
      transferResetFocus.current = here() && focusedResetPlacement() === placement ? placement : null;
      if (undo) {
        const count = undo.previousMessages.length, flight = inFlight.current.get(queueKey);
        if (flight?.recoveryIndex !== undefined) flight.recoveryIndex += count;
        if (interviewBinding.current?.key === queueKey) interviewBinding.current.at += count;
        setCompare(null);
        setResetWindow(null);
        setHelpView(previous => ({
          tail: previous.tail,
          rows: new Map([
            ...(previous.beforeReset ?? []),
            ...Array.from(previous.rows, ([at, hint]) => [at + count, hint] as const),
          ]),
        }));
        setResetNotice("clearUndone");
      } else {
        interviewBinding.current = null;
        setResult(null);
        setApplied(false);
        setCompare(null);
        const nextKey = localViewKey(next);
        setResetWindow(!immediate && resetUndo ? { key: nextKey, undo: resetUndo } : null);
        // Keep the actionable tail in place while Undo shows old read-only
        // rows. An immediate clear drops the old rows instead.
        setHelpView(previous => ({
          tail: previous.tail,
          rows: new Map(),
          ...(resetUndo && !immediate && { beforeReset: previous.rows }),
        }));
        setResetNotice(immediate ? "clearExpired" : "clearStarted");
        if (holder.current !== draftBeforeReset) persist(holder.current, next);
      }
      currentChat.current = next;
      setChat(next);
      appliedToView = true;
    } catch (e) {
      if (!here()) return;
      if (nativeExa(old)) {
        const refreshed = await openCurrentChat().catch(() => null);
        if (!here() || (refreshed && acceptNewNativeGeneration(old, refreshed, oldRoute))) return;
      }
      setError(failure(e));
      if (!undo && holder.current !== draftBeforeReset) persist(holder.current, old);
    } finally {
      resetting.current.delete(queueKey);
      if (active.current === oldRoute && (epoch === chatViewEpoch.current || sameGenerationView() || appliedToView))
        setWorking(false);
    }
  }
  async function decideCatalogProposal(
    entry: Result,
    proposal: Proposal,
    decision: "create" | "reject",
    proposalId?: string,
  ) {
    if (
      !entry.source.applyDraft ||
      sending ||
      !isAssistantCatalogDocumentName(proposal.name) ||
      !assistantCatalogDocumentKind(entry.source.intent ?? "") ||
      proposalDecisions.current.has(entry) ||
      createsComplete.current.has(entry)
    )
      return;
    const current = () =>
      active.current === route &&
      latestResult.current === entry &&
      currentChat.current?.handle === entry.handle &&
      currentChat.current.generation === entry.gen;
    const original = currentChat.current?.messages[entry.at];
    if (!current() || !original?.proposal || original.catalogProposalId !== proposalId ||
        original.proposal.name !== proposal.name) return;
    proposalDecisions.current.set(entry, decision);
    repaintProposal((revision) => revision + 1);
    setError("");
    try {
      if (decision === "reject") {
        // This is a transcript decision, not a file operation or a new turn.
        if (!api || !proposalId) return;
        await api.dismissCatalogProposal(entry.handle, entry.gen, entry.at, proposalId);
        const view = currentChat.current;
        if (active.current !== route || view?.handle !== entry.handle || view.generation !== entry.gen) return;
        const found = view.messages[entry.at];
        if (found?.catalogProposalId !== proposalId) return;
        const { proposal: _discarded, catalogProposalId: _id, ...kept } = found;
        const messages = view.messages.slice();
        messages[entry.at] = { ...kept, dismissedCatalogProposal: proposal.name };
        const next = { ...view, messages };
        currentChat.current = next;
        setChat(next);
      } else if (await entry.source.applyDraft(proposal.text, proposal.name))
        createsComplete.current.add(entry);
      else if (current()) setError(t("assistant.stale"));
    } catch (e) {
      if (current()) setError(failure(e));
    } finally {
      proposalDecisions.current.delete(entry);
      repaintProposal((revision) => revision + 1);
    }
  }
  // Typing in the dock must not re-render every contextual icon in the workspace.
  const controls = useRef({ close, capture, overviewDirty, toggleReset });
  useLayoutEffect(() => {
    controls.current = { close, capture, overviewDirty, toggleReset };
  });
  // Escape must work as soon as Undo is visible, including on chat switches.
  useLayoutEffect(() => {
    if (!open || !resetPending || choice) return;
    const escape = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing || e.defaultPrevented ||
          (e.target instanceof Element && e.target.closest('dialog[open], [role="dialog"], [role="alertdialog"]'))) return;
      e.preventDefault();
      e.stopPropagation(); // Do not also stop a new request or leave its editor.
      void controls.current.toggleReset();
    };
    window.addEventListener("keydown", escape, true);
    return () => window.removeEventListener("keydown", escape, true);
  }, [open, resetPending, choice]);
  const apiValue = useMemo<Panel>(
    () => ({
      isOpen: open,
      close: () => controls.current.close(),
      toggle: () => (open ? controls.current.close() : setOpen(true)),
      capture: (opts) => controls.current.capture(opts),
      overviewDirty: (scope, path) =>
        controls.current.overviewDirty?.(scope, path) ?? false,
      ...(publishOpenCodeFile && { publishOpenCodeFile }),
    }),
    [open, publishOpenCodeFile],
  );
  return (
    <Context.Provider value={apiValue}>
      <ActivePipelineHint.Provider value={open && pipelineHint ? pipelineHintKey(owner, pipelineHint) : null}>
        <PipelineCatalogAttached.Provider value={open && nativeOpenCode && chat?.nativeStockExecution === true &&
          contextItems.some(item => item.kind === "pipeline-catalog")}>
          <ActiveScreenView.Provider value={screenView.register}>{children}</ActiveScreenView.Provider>
        </PipelineCatalogAttached.Provider>
      </ActivePipelineHint.Provider>
      {choice && (
        <div
          className="assistant-owner-layer"
          role="dialog"
          aria-modal="true"
          aria-label={t("assistant.switchOwner")}
        >
          <section>
            <h3>{t("assistant.switchOwner")}</h3>
            <p>
              {typeof choice.owner === "object" && choice.owner !== null
                ? choice.owner.topic
                : choice.owner === null
                  ? t("assistant.general")
                  : t("assistant.original")}
            </p>
            <button
              onClick={() => {
                choice.resolve(false);
                takeover.current = null;
                setChoice(null);
              }}
            >
              {t("assistant.cancel")}
            </button>{" "}
            <button
              onClick={() => {
                const event = ++navigationVersion.current,
                  target = choice;
                setChoice(null);
                navigate(
                  target.owner,
                  () => {
                    if (event === navigationVersion.current)
                      takeover.current = target;
                    else target.resolve(false);
                  },
                  () => {
                    if (event === navigationVersion.current)
                      takeover.current = null;
                    target.resolve(false);
                  },
                );
              }}
            >
              {t("assistant.switch")}
            </button>
          </section>
        </div>
      )}
      {open && confirmClear && confirmClear.key === queueKey && confirmClear.epoch === chatViewEpoch.current && (
        <ReloadConfirmation
          title={t("assistant.clearWhileActiveTitle")}
          description={t("assistant.clearWhileActiveNote")}
          confirmLabel={t(confirmClear.flight ? "assistant.clearStopAndClear" : "assistant.clearNow")}
          destructive
          onCancel={() => {
            transferResetFocus.current = "header";
            setConfirmClear(null);
          }}
          onConfirm={() => {
            setConfirmClear(null);
            void toggleReset("header", confirmClear);
          }}
        />
      )}
      {open && (
        <aside className="assistant-dock" aria-label={t("assistant.name")}>
          <header className="assistant-heading">
            <div className="assistant-heading-picker">
              <Sparkles size={16} aria-hidden="true" />
              <select
                aria-label={t("assistant.connection")}
                title={selectedConnection?.name ?? t("assistant.noConnection")}
                value={connection}
                disabled={working}
                onChange={(e) => {
                  leaveTurn();
                  pending.current = null;
                  earlyQuestion.current = null;
                  setConnection(e.target.value);
                }}
              >
                <button type="button" tabIndex={-1} aria-hidden="true">{createElement("selectedcontent")}</button>
                {!connections.length && (
                  <option value="">{t("assistant.noConnection")}</option>
                )}
                {connections.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
            <ToolbarActions
              settings={
                <HintButton
                  aria-label={t("assistant.configure")}
                  hint={t("assistant.configure")}
                  onClick={() => {
                    if (
                      !connection &&
                      !chat &&
                      (holder.current.attachments.length || holder.current.question)
                    ) {
                      unassigned.current.set(ownerId, {
                        data: holder.current,
                        source: currentSource.current,
                      });
                    }
                    close();
                    settings();
                  }}
                >
                  <Settings2 size={16} aria-hidden="true" />
                </HintButton>
              }
              undoRemove={resetPending && candidate && resetControl("header", true)}
              remove={resetControl("header")}
              close={
                <HintButton
                  hint={t("assistant.close")}
                  aria-label={t("assistant.close")}
                  onClick={close}
                >
                  <X size={16} aria-hidden="true" />
                </HintButton>
              }
            />
          </header>
          {owner === null && <div className="assistant-general-context">
            <Globe2 size={13} aria-hidden="true" />
            {t("assistant.generalChat")}
          </div>}
          {restoreLocal && chat && (
            <div className="assistant-confirm">
              {t("assistant.restoreLocal", {
                account:
                  connections.find((x) => x.id === connection)?.name ?? "",
              })}{" "}
              <button
                onClick={() => {
                  unassigned.current.delete(ownerId);
                  setRestoreLocal(false);
                }}
              >
                {t("assistant.discardLocal")}
              </button>{" "}
              <button
                disabled={
                  !!composer.question || composer.attachments.length > 0
                }
                onClick={() => {
                  const draft = unassigned.current.get(ownerId);
                  if (!draft) return;
                  unassigned.current.delete(ownerId);
                  setRestoreLocal(false);
                  bind(draft.source);
                  if (chat.nativeStockExecution && draft.source?.source.processCatalogs) {
                    const folders = draft.data.attachments.flatMap(({kind}) =>
                      kind && isProcessCatalogKind(kind) ? [{kind}] : []);
                    updateContextItems(mergeNativeContext(contextRef.current, folders));
                    update({...draft.data, attachments: draft.data.attachments.filter(a => !isProcessCatalogKind(a.kind ?? ""))});
                  } else update(draft.data);
                }}
              >
                {t("assistant.restore")}
              </button>
            </div>
          )}
          <section
            ref={transcript}
            className="assistant-transcript"
            aria-live={liveFlight ? "off" : "polite"}
            onScroll={(e) => {
              const pane = e.currentTarget;
              followTranscript.current = pane.scrollHeight - pane.scrollTop - pane.clientHeight <= 32;
            }}
          >
            {!chat && historyLoad && (
              <div className="assistant-history-load">
                {typeof historyLoad === "object" ? (
                  <>
                    <p role="alert" className="assistant-native-error">{t("assistant.historyLoadFailed")}</p>
                    {historyLoad.reason && <p>{historyLoad.reason}</p>}
                  </>
                ) : <p role="status">{t("assistant.historyLoading")}</p>}
                {historyLoad !== "loading" && (
                  <button type="button" onClick={() => {
                    if (!currentChat.current && active.current === route)
                      retryHistory(attempt => attempt + 1);
                  }}>
                    {t("assistant.historyLoadRetry")}
                  </button>
                )}
              </div>
            )}
            {stopBackground && backgroundTasks?.filter(task=>task.state==="running" && !backgroundIds.includes(task.id)).map(task=>
              <div key={task.id} className="assistant-tool-details">
                <span>{t("assistant.backgroundCommand")} · {task.id.slice(0,8)}</span>
                <StopBackgroundButton taskId={task.id} stop={stopBackground}/>
              </div>)}
            {resetPending && visibleReset && (
              <PreviousConversation key={visibleReset.token} messages={visibleReset.previousMessages}
                atBoundary={count => helpAt(helpView.beforeReset, count)} />
            )}
            {chat && (
              <ConversationHistory
                key={JSON.stringify([route, chat.handle, chat.generation])}
                messages={displayed}
                atBoundary={count => !(pipelineHint && count === chat.messages.length)
                  && helpAt(helpView.rows, count)}
              >
                {(m, i) => (
                  <Fragment key={i}>
                  <article className={"assistant-message " + m.role}>
                    <header className="assistant-message-heading">
                      <small>
                        {m.role === "user"
                          ? t("assistant.you")
                          : t("assistant.name")}
                      </small>
                      <HistoryQuoteAction
                        message={m}
                        disabled={!canTalk}
                        pick={(index) => {
                          const live = currentChat.current;
                          if (
                            active.current !== route ||
                            !live ||
                            live.handle !== chat.handle ||
                            live.generation !== chat.generation ||
                            live.messages[i] !== m ||
                            !canTalk
                          )
                            return;
                          const quote = historyQuote(m, index);
                          if (!quote) return;
                          const c = holder.current;
                          if (
                            !c.attachments.some(
                              (a) =>
                                a.kind === QUOTE_KIND &&
                                a.title === quote.title &&
                                a.text === quote.text,
                            )
                          ) {
                            const attachments = [...c.attachments, quote];
                            const preview = composePreview({
                              ...c,
                              attachments,
                            }).attachments;
                            if (
                              preview.length > 32 ||
                              preview.reduce(
                                (n, a) => n + a.title.length + a.text.length,
                                0,
                              ) > 96000
                            ) {
                              setError(t("assistant.tooLarge"));
                              return;
                            }
                            update({ ...c, attachments });
                          }
                          input.current?.focus();
                        }}
                      />
                      {i === draftMessageIndex && (
                        <button
                          type="button"
                          className="assistant-history-action"
                          aria-label={t("assistant.useAsDraft")}
                          title={t("assistant.useAsDraft")}
                          onClick={() => useMessageAsDraft(m, i)}
                        >
                          <FilePenLine size={13} aria-hidden="true" />
                        </button>
                      )}
                    </header>
                    <QuestionExchangeHistory exchanges={m.questionExchanges} />
                    {liveFlight && (i >= chat.messages.length || i === liveFlight.recoveryIndex) && m.role === "assistant" ? (
                      <>
                        {m.text && (
                          <AssistantSmoothReply
                            key={liveFlight.turnToken}
                            text={m.text}
                            onReveal={followNewest}
                          />
                        )}
                        {turnStatusLabel && !m.proposal && !m.profilePatch && <TurnStatus label={turnStatusLabel} />}
                      </>
                    ) : m.role === "assistant" && m.claudeFailure && !m.assistantTurnOutcome ? (
                      <p className="assistant-native-error" role="alert">{m.text}</p>
                    ) : !(nativeOpenCode && m.nativeFailure) && <AssistantMarkdown text={continuationError && readyInteraction?.kind === "question" &&
                      readyInteraction.messageIndex === i && m.role === "assistant"
                      ? t("assistant.interactionAnswerSaved") : m.text} />}
                    {m.role === "user" && <MessageBadges message={m} pending={i >= chat.messages.length} />}
                    {nativeOpenCode && m.role === "assistant" && m.nativeFailure &&
                      visibleFlight?.recoveryIndex !== i && (
                      <p className="assistant-native-error" role="alert">
                        {m.text || t(`assistant.nativeFailure.${m.nativeFailure}`)}
                      </p>
                    )}
                    {m.role === "assistant" && (m.assistantTurnOutcome || m.nativeInterruption || m.openCodeOutcome) && (
                      <NativeTurnOutcomeNotice message={m} agent={selectedConnection?.agent === "claude" ? "Claude Code" : "OpenCode"} chatGPTAccount={selectedConnection?.auth === "chatgpt"} codexCustom={selectedConnection?.auth === "codex-custom"} />
                    )}
                    <ToolActivity debug={window.goga?.reportAssistantTraceObservation ? {chatId:chat.handle,generation:chat.generation,messageIndex:i,report:window.goga.reportAssistantTraceObservation} : undefined} activity={m.toolActivity} receipts={m.receipts} backgroundTasks={backgroundTasks} onStopBackground={stopBackground} />
                    {nativeDraftFor(i) && (
                      <div className="assistant-recovery">
                        <button type="button"
                          onClick={() => useMessageAsDraft(chat.messages[i - 1], i - 1, true)}>
                          {t("assistant.useAsDraft")}
                        </button>
                      </div>
                    )}
                    {chat.recovery && chat.recovery.messageIndex === i && m.role === "assistant" &&
                      visibleFlight?.recoveryIndex !== i && (
                        <div className="assistant-recovery">
                          {chat.recovery.reason && !continuationRecovery &&
                            <p role="alert">{chat.recovery.reason}</p>}
                          {hasRecoveryErrorInReply && <p role="alert">{attemptError.text}</p>}
                          {!!api?.finishFromEvidence && <HintButton
                            type="button"
                            hint={t("assistant.finishFromEvidenceHint")}
                            disabled={sending || working}
                            onClick={() => chat.recovery && void execute({ recovery: chat.recovery }, chat)}
                          >{t("assistant.finishFromEvidence")}</HintButton>}
                        </div>
                      )}
                    {retryCheckpoint && retryCheckpoint.messageIndex === i && m.role === "assistant" &&
                      visibleFlight?.recoveryIndex !== i && (
                        <div className="assistant-recovery">
                          {retryReason && !(nativeOpenCode && m.nativeFailure) && <p role="alert">{retryReason}</p>}
                          {hasRetryErrorInReply && <p role="alert">{attemptError.text}</p>}
                          <HintButton
                            type="button"
                            hint={t(nativeOpenCode ? "assistant.nativeRetryHint" : "assistant.retryHint")}
                            disabled={sending || working}
                            onClick={() => void execute({ retry: retryCheckpoint }, chat)}
                          >{t("assistant.retryRequest")}</HintButton>
                        </div>
                      )}
                    {m.profilePatch && m.draftRef?.mode === "profile-add" && (
                      <ProfilePatchReview
                        owner={owner}
                        draftRef={m.draftRef}
                        patch={m.profilePatch}
                      />
                    )}
                    {m.dismissedCatalogProposal && (
                      <p className="assistant-proposal-outcome">
                        {t("assistant.proposalRejected", { name: m.dismissedCatalogProposal + ".yml" })}
                      </p>
                    )}
                    {m.proposal && m.proposal.name === undefined && m.draftRef && (
                      <button
                        onClick={() =>
                          setCompare(
                            compare === localViewKey(chat) + ":" + i
                              ? null
                              : localViewKey(chat) + ":" + i,
                          )
                        }
                      >
                        {t("assistant.compare")}
                      </button>
                    )}
                    {m.proposal && m.proposal.name === undefined &&
                      compare === localViewKey(chat) + ":" + i && (
                      <DraftConflictReview
                        owner={owner}
                        draftRef={m.draftRef ?? result?.source.draftRef}
                        proposal={m.proposal.text}
                        base={
                          result?.at === i &&
                          result.handle === chat.handle &&
                          result.gen === chat.generation
                            ? result.source.text
                            : undefined
                        }
                      />
                    )}
                    {m.proposal &&
                      !(
                        result?.at === i &&
                        result.handle === chat.handle &&
                        result.gen === chat.generation &&
                        canApplyProposal(m.proposal, result.source)
                      ) && (
                        <details>
                          <summary>
                            {isAssistantCatalogDocumentName(m.proposal.name)
                              ? m.proposal.name + ".yml"
                              : t("assistant.proposal")}
                          </summary>
                          <pre>{m.proposal.text}</pre>
                          {m.proposal.name === undefined && m.draftRef && (
                            <button
                              disabled={!canRebindDraft(owner, m.draftRef)}
                              title={t("assistant.reopenDraft")}
                              onClick={async () => {
                                try {
                                  if (
                                    !(await rebindDraft(
                                      owner,
                                      m.draftRef!,
                                      m.proposal!.text,
                                    ))
                                  )
                                    setError(t("assistant.stale"));
                                } catch (e) {
                                  setError(failure(e));
                                }
                              }}
                            >
                              {t("assistant.apply")}
                            </button>
                          )}
                        </details>
                      )}
                    {result &&
                      result.at === i &&
                      result.handle === chat.handle &&
                      result.gen === chat.generation && (
                        <div className="assistant-result">
                          {m.proposal && canApplyProposal(m.proposal, result.source) && (
                            <>
                              {m.proposal.name && (
                                <code className="assistant-proposal-name">{m.proposal.name + ".yml"}</code>
                              )}
                              <pre>{m.proposal.text}</pre>
                              {m.proposal.name ? (
                                <div className="assistant-proposal-actions">
                                  {!createsComplete.current.has(result) && m.catalogProposalId && (
                                    <button
                                      type="button"
                                      disabled={sending || proposalDecisions.current.has(result)}
                                      onClick={() => void decideCatalogProposal(result, m.proposal!, "reject", m.catalogProposalId)}
                                    >
                                      {t("assistant.rejectAction")}
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    className="primary"
                                    disabled={sending || proposalDecisions.current.has(result) ||
                                      createsComplete.current.has(result)}
                                    onClick={() => void decideCatalogProposal(result, m.proposal!, "create", m.catalogProposalId)}
                                  >
                                    {createsComplete.current.has(result)
                                      ? t("assistant.fileCreated")
                                      : proposalDecisions.current.get(result) === "create"
                                        ? t("assistant.creatingFile")
                                        : t("project.createFile")}
                                  </button>
                                </div>
                              ) : <button
                                disabled={applied}
                                onClick={async () => {
                                  try {
                                    if (
                                      await result.source.applyDraft!(
                                        m.proposal!.text,
                                      )
                                    )
                                      setApplied(true);
                                    else {
                                      setError(t("assistant.stale"));
                                      if (m.draftRef || result.source.draftRef)
                                        setCompare(
                                          localViewKey(chat) + ":" + i,
                                        );
                                    }
                                  } catch (e) {
                                    setError(failure(e));
                                  }
                                }}
                              >
                                {applied
                                  ? t("assistant.applied")
                                  : t("assistant.apply")}
                              </button>}
                            </>
                          )}
                          {m.sources?.map((id) => (
                            <button
                              key={id}
                              disabled={!result.source.reveal}
                              onClick={() => {
                                if (!result.source.reveal?.(id))
                                  setError(t("assistant.stale"));
                              }}
                            >
                              {id}
                            </button>
                          ))}
                          {m.operations?.length && result.source.reviewPlan ? (
                            <button
                              onClick={() => {
                                if (!result.source.reviewPlan!(m.operations))
                                  setError(t("assistant.stale"));
                              }}
                            >
                              {t("assistant.review")}
                            </button>
                          ) : null}
                        </div>
                      )}
                  </article>
                    <FollowUpMessages messages={m.followUps}
                      badges={followUp => <MessageBadges message={followUp} />} />
                  </Fragment>
                )}
              </ConversationHistory>
            )}
            {sending && permissions.map((p) =>
              interactionApproval(p, (allow) => void decide(p, allow)),
            )}
            {!!chat && !sending && interaction?.kind === "action" &&
              interaction.status === "waiting" && interactionApproval(
                interaction.permission,
                (allow) => void resolveDeferred(chat, { kind: "action", allow }),
                resolvingInteraction,
              )}
            {!!chat && !sending && interaction?.kind === "question" && interaction.status === "waiting" && (
              <UserQuestionCard
                key={localViewKey(chat) + ":" + interaction.id}
                question={interaction.question}
                answer={(answer) => resolveDeferred(chat, { kind: "question", answer })}
              />
            )}
            {!!chat && !sending && interaction && interaction.status !== "waiting" && (
              <section className="assistant-confirm assistant-continuation">
                {interaction.status === "executing" ? (
                  <p role="status">{t("assistant.interactionExecuting")}</p>
                ) : (
                  <>
                    {continuationError && <p role="alert" className="assistant-native-error">{continuationError}</p>}
                    {interaction.status === "unknown" && (
                      <p role="alert">{t("assistant.interactionUnknown")}</p>
                    )}
                    <div className="assistant-confirm-actions">
                      <button type="button" disabled={resolvingInteraction || working}
                        onClick={() => void resolveDeferred(chat, { kind: "cancel" })}>
                        {t("assistant.interactionDismiss")}
                      </button>
                      {interaction.status === "ready" && (
                        <button type="button" disabled={resolvingInteraction || working}
                          onClick={() => void execute({ continuation: interaction }, chat)}>
                          {t(continuationError ? "assistant.interactionRetry" : "assistant.interactionContinue")}
                        </button>
                      )}
                    </div>
                  </>
                )}
              </section>
            )}
            {visibleQuestion && "question" in visibleQuestion ? (
              <UserQuestionCard
                key={JSON.stringify([
                  route,
                  chat?.handle,
                  chat?.generation,
                  visibleQuestion.question.id,
                ])}
                question={visibleQuestion.question}
                answer={(answer) =>
                  answerQuestion(visibleQuestion.question, answer)
                }
              />
            ) : (
              sending && (
                <>
                  {visibleQuestion && "summary" in visibleQuestion && (
                    <p className="assistant-question-summary" role="status">
                      {visibleQuestion.summary === null
                        ? t("assistant.clarificationSkipped")
                        : t("assistant.clarificationSummary", {
                            answer: visibleQuestion.summary,
                          })}
                    </p>
                  )}
                  {!liveFlight && turnStatusLabel && <TurnStatus label={turnStatusLabel} />}
                </>
              )
            )}
            {pipelineHint && (
              <PipelineAssistantHint hint={pipelineHint}>
                {resetControl("hint")}
              </PipelineAssistantHint>
            )}
          </section>
          <span className="sr-only" role="status">{resetNotice ? t(`assistant.${resetNotice}`) : ""}</span>
          <div className="assistant-compose-shell">
            <div className="assistant-compose">
              {error && error !== chat?.recovery?.reason && error !== retryReason && <p role="alert">{error}</p>}
              {attemptError && !hasRecoveryErrorInReply && !hasRetryErrorInReply &&
                <p role="alert">{attemptError.text}</p>}
              {!!unconfirmedFollowUps?.length && (
                <section className="assistant-queue">
                  <p role="alert">{t("assistant.steerDeliveryUnknown")}</p>
                  <FollowUpMessages messages={unconfirmedFollowUps}
                    badges={followUp => <MessageBadges message={followUp} />} />
                  <button type="button" onClick={() => {
                    unconfirmedSteering.current.delete(queueKey);
                    refreshQueue(version => version + 1);
                  }}>{t("assistant.steerDismissNotice")}</button>
                </section>
              )}
              <AssistantQueuePanel
                items={waitingMessages.map(({ id, text, payload }) => ({
                  id, text, locked: id === steeringMessage,
                  context: <MessageBadges message={{
                    screenContext: payload.prompt.screenContext, sentContext: payload.prompt.nativeContext, attachments: payload.prompt.attachments,
                  }} />,
                }))}
                paused={queue.paused}
                busy={sending || working || !!interaction}
                onRemove={(id) => {
                  if (steering.current.get(queueKey) === id) return;
                  if (sendQueue.remove(queueKey, id) && !sendQueue.get(queueKey).items.length)
                    sendQueue.resume(queueKey);
                }}
                onResume={() => sendQueue.resume(queueKey)}
              />
              {!nativeOpenCode && bound?.source.alternative && (
                <button
                  onClick={() => {
                    try {
                      const s = bound.source.alternative!.select();
                      bind({ intent: s.intent ?? bound.intent, source: s });
                      update({
                        ...composer,
                        intent: s.intent ?? bound.intent,
                        attachments: [
                          ...composer.attachments.filter(retainedEvidence),
                          asEvidence(s),
                        ],
                      });
                      setResult(null);
                      setPreparedFor(null);
                    } catch (e) {
                      setError(failure(e));
                    }
                  }}
                >
                  {bound.source.alternative.title}
                </button>
              )}
              {!nativeOpenCode && bound?.source.choices?.length && (
                <section>
                  <p>{t("assistant.chooseBlock")}</p>
                  {bound.source.choices.map((ch, i) => (
                    <button
                      key={i}
                      onClick={() => {
                        try {
                          const s = ch.select();
                          bind({ intent: bound.intent, source: s });
                          update({
                            ...composer,
                            attachments: [
                              ...composer.attachments.filter(retainedEvidence),
                              asEvidence(s),
                            ],
                          });
                        } catch (e) {
                          setError(failure(e));
                        }
                      }}
                    >
                      {ch.title}
                    </button>
                  ))}
                </section>
              )}
              {(diagnosticReturn.current || bound?.source.returnToSource || submittedReturn.current?.route === route) && (
                <button onClick={close}>{t("assistant.details")}</button>
              )}
              {(showScreenBadge || nativeBadges.length > 0 || attachmentBadges.length > 0) && (
                <div className="assistant-attachments">
                  <div className="assistant-context-badges assistant-composer-context">
                    {showScreenBadge && screenContext && <AssistantScreenBadge key={JSON.stringify(screenContext)} context={screenContext} />}
                    {nativeBadges.map(item => {
                      const key = nativeContextItemKey(item);
                      return <AssistantContextBadge key={key} item={item}
                        onRemove={() => {
                          updateContextItems(contextRef.current.filter(row => nativeContextItemKey(row) !== key));
                          if (!isAssistantGitContext(item)) return;
                          // Removing the visible badge also removes its callback:
                          // a later answer must not write into that Git draft.
                          if (currentSource.current?.source.gitContext) {
                            bind(null);
                            setPreparedFor(null);
                            update({ ...holder.current, intent: "screen.help" });
                          }
                          if (latestResult.current?.source.gitContext) setResult(null);
                        }} />;
                    })}
                    {attachmentBadges.map(a => (
                      <AssistantContextBadge key={JSON.stringify([a.kind, a.title, a.text])}
                        item={{ kind: "composer-attachment", attachment: a }}
                        onRemove={() => {
                          if (!retainedEvidence(a)) {
                            bind(null);
                            setResult(null);
                          }
                          const next = {...composer, attachments: composer.attachments.filter(item => item !== a)};
                          if (!chat && pending.current?.key === ownerId) {
                            pending.current.data = next;
                            pending.current.contextItems = pending.current.contextItems?.filter(item => item.kind !== a.kind);
                          }
                          update(next);
                        }} />
                    ))}
                  </div>
                  {attachmentBadges.filter(isSelectionAttachment).length > 1 && (
                    <button
                      onClick={() =>
                        update({
                          ...composer,
                          attachments: composer.attachments.filter(
                            (a) => !isSelectionAttachment(a),
                          ),
                        })
                      }
                    >
                      {t("assistant.removeAll")}
                    </button>
                  )}
                </div>
              )}
              {!nativeOpenCode && composer.attachments.some(a => a.kind === PIPELINE_PATH_KIND) && (
                <small className="hint">{t("assistantPlaces.pipelinePathOnly")}</small>
              )}
              {!chat && !connections.length && (
                <p role={savedAccessBlocked ? "status" : undefined}>
                  {t(
                    savedAccessBlocked
                      ? "assistant.savedConnectionsLockedNotice"
                      : "assistant.configureHint",
                  )}
                </p>
              )}
            </div>
            <div className="assistant-writing">
              <SkillCommandInput
                inputRef={input}
                commands={chat?.skillCommands}
                chatKey={chat ? localViewKey(chat) : undefined}
                disabled={working && !resetting.current.has(queueKey)}
                value={composer.question}
                placeholder={
                  nativeOpenCode ? t("assistant.nativeExaQuestion") :
                  bound?.pipelineHint ? t("assistantPlaces.pipelineQuestion") :
                  bound?.source.suggestion ??
                  (showScreenBadge ? t("assistant.messagePlaceholder") : t("assistant.hint", { screen: place }))
                }
                onEdit={editQuestion}
                onKeyDown={(e) => {
                  const action = assistantComposerKey(e);
                  if (action === "suggest" && !nativeOpenCode && !composer.question && bound?.source.suggestion) {
                    e.preventDefault();
                    editQuestion(bound.source.suggestion);
                  } else if (action === "send" || action === "suppress") {
                    e.preventDefault();
                    if (action === "send" && canCompose && composer.question.trim()) submit();
                  } else if (
                    action === "stop" && visibleFlight && !choice &&
                    permissions.length === 0 && !(visibleQuestion && "question" in visibleQuestion)
                  ) {
                    e.preventDefault();
                    stop();
                  }
                }}
              />
            </div>
            <div className="assistant-footer">
              {modeKey && (
                <AssistantModePicker key={modeKey}
                  mode={modes.operationMode ?? "review"} autonomous={!!modes.autonomous}
                  disabled={working} nextTurn={sending || !!interaction}
                  liveAuto={visibleFlight?.liveAutoSwitchable === true && !!visibleFlight.turnToken}
                  onMode={mode => changeMode({ mode })}
                  onAutonomous={autonomous => changeMode({ autonomous })}
                />
              )}
              <AssistantSendControls
                sending={sending}
                stopping={sending && candidate?.cancelled === true}
                canSend={canCompose && !!composer.question.trim()}
                prepare={!nativeOpenCode && !!bound?.source.lookup && preparedFor !== composer.question}
                queued={sending || !!interaction || queue.paused || queue.items.length > 0}
                onStop={stop}
                onSend={submit}
              />
            </div>
          </div>
        </aside>
      )}
    </Context.Provider>
  );
}
