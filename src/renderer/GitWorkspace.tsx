import { ToolbarActions } from "./ToolbarActions";
import { t as trAssist } from "../shared/i18n";
import type { EditorView } from "@codemirror/view";
import { CommitHelp, ConflictHelp } from "./assistant/GitHelp";
import type { FailureSource } from "./assistant/failure-evidence";
import { FailureHelp } from "./assistant/FailureHelp";
import { RefreshCw, X } from "lucide-react";
import { HintButton } from "./ActionHint";
import type { MessageKey } from "../shared/locale-packs.generated";
import { t as msg } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { GitDiffView as DiffPart, PageControls } from "./GitDiffView";
import { useGitSummary } from "./useGitSummary";
import {
  useGitSequencerOperation,
  GitSequencerOperationFooter,
  GitSequencerOperationDialogs,
} from "./GitSequencerOperation";
import {
  GitRebaseOperationDialogs,
  GitRebaseOperationFooter,
  useGitRebaseOperation,
} from "./GitRebaseOperation";
import { contextKey } from "./topic-context";
import {
  GitMergeOperationDialogs,
  GitMergeOperationFooter,
  useGitMergeOperation,
} from "./GitMergeOperation";
import { GitBranchPicker } from "./GitBranchPicker";
import { createPortal } from "react-dom";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { scopeProjectId, type ScopeRef } from "../shared/context";
import { useGitConflicts, type GitConflictEditorLeaseGate } from "./useGitConflicts";
import {
  GitConflictEditor,
  GitConflictFooter,
  GitConflictDialogs,
} from "./GitConflictEditor";
import {
  GitWorkspaceChangedError,
  type GitWorkspaceSnapshot,
  type GitWorkspaceDiff,
} from "../shared/git-workspace";
import { documentScopeId } from "./settings-documents";
import { readWithSignal } from "./read-request";
import { useViewActive } from "./RetainedViews";
import { LoadingState } from "./LoadingBoundary";
import { TopicModal, topicError } from "./TopicsCommon";
import { TooltipButton } from "./RepositoryActions";
import { GitCommitAction, GitCommitForm, useGitCommit } from "./GitCommit";
import { GitDiscardFooter, useGitDiscard } from "./GitDiscard";
import "./GitWorkspace.css";
export interface GitWorkspaceProps {
  scope: ScopeRef;
  open: boolean;
  bodyContainer: HTMLElement | null;
  onOpen(): void;
  onClose(): void;
  historyOpen?: boolean;
  onHistoryOpen?(): void;
  onHistoryClose?(): void;
  onCurrentBranchChanged?(scope: ScopeRef): void;
  onRepositoryStateChange?(
    scope: ScopeRef,
    state: "missing" | "ready" | "unknown",
  ): void;
  /** Ref-only imports do not invalidate documents or topic ownership. */
  onChanged?(
    projectId: string,
    scope?: ScopeRef,
    change?: "references-only",
  ): void;
  onOverlayChange?(projectId: string, visible: boolean, owner?: string): void;
  onBranchBusyChange?(projectId: string, busy: boolean, owner?: string): void;
  editorLeases?: GitConflictEditorLeaseGate;
  onConflictDraftGuard?(
    scope: ScopeRef,
    blocks: (path?: string) => boolean,
  ): () => void;
  revision: number;
  disabled?: boolean;
}
/** App retains this owner; the key also protects consumers that replace scope in place. */
export function GitWorkspace(props: GitWorkspaceProps) {
  useLocale();
  const scope = props.scope;
  // Freshness is not ownership: keep drafts when the same context is refreshed.
  const key =
    typeof scope === "string"
      ? JSON.stringify([scope])
      : JSON.stringify([
          scope.projectId,
          scope.year,
          scope.topic,
          scope.branch,
          scope.contextId,
        ]);
  return <GitWorkspaceOwner key={key} {...props} />;
}
const operations = {
  merge: "git.unfinishedMerge",
  rebase: "git.unfinishedRebase",
  "cherry-pick": "git.unfinishedCherryPick",
  revert: "git.unfinishedRevert",
  unknown: "git.unfinishedGitOperation",
} as const satisfies Record<Exclude<GitWorkspaceSnapshot["operation"], "none">, MessageKey>;
const FILE_PAGE_SIZE = 200;
function GitWorkspaceOwner({
  scope,
  open,
  bodyContainer,
  onOpen,
  onClose,
  historyOpen = false,
  onHistoryOpen,
  onHistoryClose,
  revision,
  onChanged,
  onCurrentBranchChanged,
  onRepositoryStateChange,
  onOverlayChange,
  onBranchBusyChange,
  onConflictDraftGuard,
  editorLeases,
  disabled = false,
}: GitWorkspaceProps) {
  useLocale();
  const active = useViewActive();
  const summarySupported = typeof window.goga.readGitSummary === "function";
  const owner = documentScopeId(scope);
  const assistantView = useRef<EditorView | undefined>(undefined);
  const [snapshot, setSnapshot] = useState<GitWorkspaceSnapshot | null>(null);
  const [snapshotPending, setSnapshotPending] = useState(true);
  const [snapshotFailed, setSnapshotFailed] = useState(false);
  const [file, setFile] = useState("");
  const [filePage, setFilePage] = useState(0);
  const [linePages, setLinePages] = useState<Record<string, number>>({});
  const [diff, setDiff] = useState<GitWorkspaceDiff | null>(null);
  const [diffPending, setDiffPending] = useState(false);
  const [diffFailed, setDiffFailed] = useState(false);
  const [failure, setFailure] = useState<{ text: string; source: FailureSource } | null>(null);
  const [showFailure, setShowFailure] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [readRecovery, setReadRecovery] = useState(0);
  const [changesStillChanging, setChangesStillChanging] = useState(false);
  const readIntent = JSON.stringify([owner, active, open, disabled, revision, refresh, file]);
  const recovery = useRef({ intent: readIntent, tried: false });
  useLayoutEffect(() => {
    recovery.current = { intent: readIntent, tried: false };
  }, [readIntent]);
  const [branchPending, setBranchPending] = useState(false);
  const [branchOverlay, setBranchOverlay] = useState(false);
  // Synchronous start ordering is independent of React's batched renders.
  const issuedReadVersion = useRef(0);
  const [readVersion, setReadVersion] = useState(0);
  const commit = useGitCommit(scope, () => {
    setRefresh((n) => n + 1);
    onChanged?.(scopeProjectId(scope), scope);
  });
  const discardRefreshRequested = useRef<number | null>(null);
  const discard = useGitDiscard(scope, (paths) => {
    commit.removePaths(paths);
    setRefresh((n) => n + 1);
    onChanged?.(scopeProjectId(scope), scope);
  });
  const snapshotConflict =
    snapshot?.files.some(
      (entry) => entry.path === file && entry.kind === "conflict",
    ) ?? false;
  const conflictState = useGitConflicts({
    scope,
    editorLeases,
    snapshot,
    file,
    visible: active && open && !disabled,
    enabled:
      active &&
      open &&
      !disabled &&
      !snapshotPending &&
      !snapshotFailed &&
      snapshotConflict,
    onSaved: (issuedScope) => {
      setRefresh((n) => n + 1);
      onChanged?.(scopeProjectId(issuedScope), issuedScope);
    },
  });
  const conflictDraftGuard = conflictState.blocksAssistantWrite;
  useLayoutEffect(
    () => onConflictDraftGuard?.(scope, conflictDraftGuard),
    [owner, onConflictDraftGuard, conflictDraftGuard],
  );
  const merge = useGitMergeOperation({
    scope,
    snapshot,
    visible: active && open && !disabled,
    ready: !snapshotPending && !snapshotFailed,
    blocked:
      branchPending ||
      discard.locked ||
      !!commit.pending ||
      !!commit.preview ||
      conflictState.locked ||
      conflictState.modalOpen,
    unresolved:
      !!snapshot?.files.some((entry) => entry.kind === "conflict") ||
      conflictState.retainedPaths.length > 0,
    freshness: JSON.stringify([
      owner,
      revision,
      refresh,
      snapshot?.revision,
      readVersion,
    ]),
    readVersion,
    getIssuedReadVersion: () => issuedReadVersion.current,
    onSucceeded: (issuedScope) => {
      conflictState.clearCompletedOperation();
      setRefresh((n) => n + 1);
      onChanged?.(scopeProjectId(issuedScope), issuedScope);
    },
  });
  const rebase = useGitRebaseOperation({
    scope,
    snapshot,
    visible: active && open && !disabled,
    ready: !snapshotPending && !snapshotFailed,
    blocked:
      branchPending ||
      discard.locked ||
      !!commit.pending ||
      !!commit.preview ||
      conflictState.locked ||
      conflictState.modalOpen ||
      merge.locked ||
      merge.modalOpen,
    unresolved:
      !!snapshot?.files.some((entry) => entry.kind === "conflict") ||
      conflictState.retainedPaths.length > 0,
    freshness: JSON.stringify([
      owner,
      revision,
      refresh,
      snapshot?.revision,
      readVersion,
    ]),
    readVersion,
    getIssuedReadVersion: () => issuedReadVersion.current,
    onSucceeded: (issuedScope) => {
      conflictState.clearCompletedOperation();
      setRefresh((n) => n + 1);
      onChanged?.(scopeProjectId(issuedScope), issuedScope);
    },
  });
  const sequencer = useGitSequencerOperation({
    scope,
    snapshot,
    visible: active && open && !disabled,
    ready: !snapshotPending && !snapshotFailed,
    blocked:
      branchPending ||
      discard.locked ||
      !!commit.pending ||
      !!commit.preview ||
      conflictState.locked ||
      conflictState.modalOpen ||
      merge.locked ||
      merge.modalOpen ||
      rebase.locked ||
      rebase.modalOpen,
    unresolved:
      !!snapshot?.files.some((entry) => entry.kind === "conflict") ||
      conflictState.retainedPaths.length > 0,
    freshness: JSON.stringify([
      owner,
      revision,
      refresh,
      snapshot?.revision,
      readVersion,
    ]),
    readVersion,
    getIssuedReadVersion: () => issuedReadVersion.current,
    onSucceeded: (issuedScope) => {
      conflictState.clearCompletedOperation();
      setRefresh((n) => n + 1);
      onChanged?.(scopeProjectId(issuedScope), issuedScope);
    },
  });
  const rebaseMutationBlocked =
    rebase.locked ||
    rebase.needsRefresh ||
    sequencer.locked ||
    sequencer.needsRefresh;
  const conflictPresentation = {
    ...conflictState,
    locked:
      conflictState.locked ||
      merge.locked ||
      rebaseMutationBlocked ||
      discard.locked,
  };
  const stableOwner = typeof scope === "string" ? scope : contextKey(scope);
  const projectId = scopeProjectId(scope);
  const presentation = useRef({
    onOverlayChange,
    onBranchBusyChange,
    onRepositoryStateChange,
  });
  presentation.current = {
    onOverlayChange,
    onBranchBusyChange,
    onRepositoryStateChange,
  };
  const overlay =
    active &&
    (branchOverlay ||
      (open &&
        (discard.modalOpen ||
          rebase.modalOpen ||
          sequencer.modalOpen ||
          merge.modalOpen ||
          conflictState.modalOpen ||
          !!commit.preview ||
          !!commit.result ||
          showFailure)));
  const busy =
    branchPending ||
    !!rebase.pending ||
    !!sequencer.pending ||
    !!merge.pending ||
    !!conflictState.pending ||
    !!commit.pending ||
    !!discard.pending;
  useLayoutEffect(() => {
    presentation.current.onOverlayChange?.(projectId, overlay, stableOwner);
    return () =>
      presentation.current.onOverlayChange?.(projectId, false, stableOwner);
  }, [projectId, stableOwner, overlay]);
  useEffect(() => {
    presentation.current.onBranchBusyChange?.(projectId, busy, stableOwner);
    return () =>
      presentation.current.onBranchBusyChange?.(projectId, false, stableOwner);
  }, [projectId, stableOwner, busy]);
  const summary = useGitSummary(
    scope,
    summarySupported && active && !disabled && !busy,
    revision + refresh,
  );
  const gitMissing =
    summarySupported && summary.value?.repository === "missing";
  const repositoryState = summary.value
    ? gitMissing
      ? "missing"
      : "ready"
    : "unknown";
  useLayoutEffect(() => {
    if (!active) return;
    presentation.current.onRepositoryStateChange?.(scope, repositoryState);
    return () =>
      presentation.current.onRepositoryStateChange?.(scope, "unknown");
  }, [active, stableOwner, repositoryState]);
  const observedBranch = useRef<{ branch: string | null } | null>(null);
  const currentBranch = summarySupported
    ? summary.value?.branch
    : snapshot?.branch;
  useEffect(() => {
    if (currentBranch === undefined) return;
    const previous = observedBranch.current;
    observedBranch.current = { branch: currentBranch };
    if (previous && previous.branch !== currentBranch)
      onCurrentBranchChanged?.(scope);
  }, [currentBranch, scope, onCurrentBranchChanged]);
  const isConflict =
    snapshotConflict || (!!conflictState.entry && !conflictState.entry.saved);
  const requested = useRef<{ revision: number; refresh: number; recovery: number } | null>(null);
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const scroll = useRef<Record<string, number>>({});
  const preview = useRef<HTMLDivElement>(null);
  const viewedFileButton = useRef<HTMLButtonElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  function recoverChangedRead() {
    setShowFailure(false);
    setDiff(null);
    if (recovery.current.tried) {
      // The last observation must not grant a write while Git is changing.
      setSnapshotFailed(true);
      setSnapshotPending(false);
      setChangesStillChanging(true);
      return false;
    }
    recovery.current.tried = true;
    setSnapshotPending(true);
    setReadRecovery((attempt) => attempt + 1);
    return true;
  }
  useEffect(() => {
    if (!active || disabled || (summarySupported && !open)) return;
    if (gitMissing) {
      // Keep the last observation for already-issued result/recovery dialogs,
      // but never treat it as fresh authority for a new Git operation.
      setSnapshotPending(false);
      setSnapshotFailed(true);
      setShowFailure(false);
      return;
    }
    if (
      !open &&
      requested.current?.revision === revision &&
      requested.current.refresh === refresh &&
      requested.current.recovery === readRecovery
    )
      return;
    requested.current = { revision, refresh, recovery: readRecovery };
    const controller = new AbortController();
    const requestReadVersion = ++issuedReadVersion.current;
    setSnapshotPending(true);
    setSnapshotFailed(false);
    setChangesStillChanging(false);
    setShowFailure(false);
    let rescheduled = false;
    const issuedScope = scopeRef.current;
    void readWithSignal(controller.signal, "readGitWorkspace", issuedScope)
      .then((value) => {
        if (controller.signal.aborted) return;
        if (documentScopeId(value.scope) !== owner)
          throw Error(msg("git.theGitResponseBelongsToAnotherContext"));
        setSnapshot(value);
        if (open) commit.initializeSelection(value);
        setReadVersion(requestReadVersion);
        if (
          discardRefreshRequested.current !== null &&
          requestReadVersion > discardRefreshRequested.current
        ) {
          discard.manualRefresh();
          discardRefreshRequested.current = null;
        }
        setFile((current) =>
          value.files.some((f) => f.path === current) ||
          conflictState.hasRetained(current)
            ? current
            : "",
        );
      })
      .catch((error) => {
        if (controller.signal.aborted) return;
        if (error instanceof GitWorkspaceChangedError) {
          rescheduled = recoverChangedRead();
          return;
        }
        setSnapshotFailed(true);
        setFailure({ text: topicError(error), source: { owner: issuedScope,
          diagnosticOperation: "git.workspace.read-changes", action: trAssist("assistantErrors.git"),
          occurrenceId: crypto.randomUUID(),
        }});
        setShowFailure(true);
      })
      .finally(() => {
        if (!controller.signal.aborted && !rescheduled) setSnapshotPending(false);
      });
    return () => controller.abort();
  }, [
    active,
    disabled,
    open,
    owner,
    revision,
    refresh,
    readRecovery,
    summarySupported,
    gitMissing,
  ]);
  useEffect(() => {
    if (
      !active ||
      !open ||
      disabled ||
      !snapshot ||
      snapshotPending ||
      snapshotFailed ||
      !file ||
      isConflict
    )
      return;
    const controller = new AbortController();
    setDiffPending(true);
    setDiffFailed(false);
    const issuedScope = scopeRef.current;
    const current = () => !controller.signal.aborted && recovery.current.intent === readIntent;
    void readWithSignal(controller.signal, "readGitDiff", {
      scope: issuedScope,
      path: file,
      revision: snapshot.revision,
    })
      .then((value) => {
        if (!current()) return;
        if (
          documentScopeId(value.scope) !== owner ||
          value.path !== file ||
          value.revision !== snapshot.revision
        )
          throw Error(msg("git.theGitResponseIsOutOfDateRefreshChanges"));
        recovery.current.tried = false;
        setDiff(value);
      })
      .catch((error) => {
        if (!current()) return;
        if (error instanceof GitWorkspaceChangedError) {
          recoverChangedRead();
          return;
        }
        setDiffFailed(true);
        setFailure({ text: topicError(error), source: { owner: issuedScope,
          diagnosticOperation: "git.workspace.read-changes", action: trAssist("assistantErrors.git"),
          occurrenceId: crypto.randomUUID(),
        }});
        setShowFailure(true);
      })
      .finally(() => {
        if (current()) setDiffPending(false);
      });
    return () => controller.abort();
  }, [
    active,
    open,
    disabled,
    owner,
    file,
    snapshot,
    snapshotPending,
    snapshotFailed,
    isConflict,
  ]);
  useEffect(() => {
    if (active && open) closeButton.current?.focus({ preventScroll: true });
  }, [active, open]);
  useEffect(() => {
    if (preview.current)
      preview.current.scrollTop = scroll.current[JSON.stringify([file])] ?? 0;
  }, [open, active, file, diff]);
  const conflicts =
    snapshot?.files.filter((f) => f.kind === "conflict").length ?? 0;
  const branch = gitMissing
    ? msg("git.gitIsNotInitialized")
    : summarySupported
      ? summary.value
        ? (summary.value.branch ?? msg("git.headNoBranch"))
        : typeof scope === "string"
          ? "—"
          : scope.branch
      : (snapshot?.branch ??
        (snapshot?.head
          ? `HEAD · ${snapshot.head.slice(0, 8)}`
          : typeof scope === "string"
            ? "—"
            : scope.branch));
  const currentDiff =
    diff?.path === file && diff.revision === snapshot?.revision ? diff : null;
  const files = [
    ...(snapshot?.files ?? []),
    ...conflictState.retainedPaths
      .filter((path) => !snapshot?.files.some((entry) => entry.path === path))
      .map((path) => ({
        path,
        kind: "conflict" as const,
        indexStatus: "U",
        worktreeStatus: "U",
        submodule: false,
        originalPath: undefined,
      })),
  ];
  const visibleFilePage = Math.min(
    filePage,
    Math.max(0, Math.ceil(files.length / FILE_PAGE_SIZE) - 1),
  );
  const fileStart = visibleFilePage * FILE_PAGE_SIZE;
  const linePageKey = JSON.stringify([file]);
  const body = active && open;
  const refreshBlocked = snapshotPending || !!discard.pending || !!discard.preview ||
    !!commit.pending || conflictState.locked || merge.locked || rebase.locked || sequencer.locked;
  const selectedPaths = new Set(commit.paths);
  const selectableFiles = (snapshot?.files ?? []).filter(
    (entry) => !entry.submodule && entry.kind !== "conflict",
  );
  const selectedFileCount = selectableFiles.filter((entry) =>
    selectedPaths.has(entry.path),
  ).length;
  // Attaching the checked diffs is a read, not a request to commit or discard.
  // In particular, a discard recovery inspection must not block the assistant.
  const commitEvidenceBlocked = !body || disabled || gitMissing || snapshotPending ||
    snapshotFailed || !snapshot || documentScopeId(snapshot.scope) !== owner || busy || overlay;
  const changesBlocked = disabled || snapshotPending || snapshotFailed || branchPending ||
    merge.locked || rebaseMutationBlocked;
  const commitDisabled = changesBlocked || discard.draftLocked;
  const selectionBlocked =
    !body ||
    disabled ||
    snapshotPending ||
    snapshotFailed ||
    !snapshot ||
    documentScopeId(snapshot.scope) !== owner ||
    snapshot.operation !== "none" ||
    conflicts > 0 ||
    branchPending ||
    branchOverlay ||
    discard.draftLocked ||
    !!commit.pending ||
    !!commit.preview ||
    conflictState.locked ||
    conflictState.modalOpen ||
    merge.locked ||
    merge.modalOpen ||
    rebaseMutationBlocked ||
    rebase.modalOpen ||
    sequencer.modalOpen;
  return (
    <>
      <div className="git-workspace-controls">
        {typeof scope === "string" &&
        typeof window.goga.readGitBranches === "function" ? (
          <GitBranchPicker
            projectId={scope}
            onOverlayChange={(_id, visible) => setBranchOverlay(visible)}
            onBusyChange={(busy) => {
              setBranchPending(busy);
            }}
            branch={branch}
            operation={
              !snapshotPending && !snapshotFailed
                ? snapshot?.operation
                : undefined
            }
            onShowChanges={onOpen}
            revision={revision + refresh}
            disabled={
              disabled ||
              gitMissing ||
              !!discard.pending ||
              !!discard.preview ||
              !!commit.pending ||
              !!commit.preview ||
              conflictState.locked ||
              merge.locked ||
              merge.modalOpen ||
              rebase.locked ||
              sequencer.locked ||
              rebase.modalOpen
            }
            mutationBlockedReason={
              rebase.needsRefresh || sequencer.needsRefresh
                ? msg("git.refreshGitChangesBeforeModifyingBranches")
                : discard.uncertain
                  ? msg("git.reviewPreviousGitOperationInChanges")
                  : undefined
            }
            onChanged={(id, change) => {
              setRefresh((n) => n + 1);
              if (change === "references-only") onChanged?.(id, scope, change);
              else onChanged?.(id);
            }}
          />
        ) : (
          <span
            className="git-workspace-branch"
            title={branch}
            aria-label={gitMissing ? branch : msg("git.branch", { branch: String(branch) })}
          >
            <span aria-hidden="true">⑂</span> {branch}
          </span>
        )}
        <TooltipButton
          buttonClassName={`git-workspace-trigger${(summarySupported ? summary.value?.conflicts : conflicts) ? " has-conflicts" : ""}`}
          disabled={disabled || gitMissing}
          busy={false}
          tabProps={{ "aria-pressed": open }}
          label={
            gitMissing
              ? msg("git.changesGitIsNotInitialized")
              : summarySupported
                ? msg("git.changes", { value1: String(summary.error ? msg("git.couldNotRefresh") : summary.value ? msg("git.files2", { changedFiles: String(summary.value.changedFiles), value2: String(summary.value.conflicts ? msg("git.conflicts", { conflicts: String(summary.value.conflicts) }) : "") }) : msg("git.checking")) })
                : conflicts
                  ? msg("git.conflicts2", { conflicts: String(conflicts) })
                  : msg("git.changes2")
          }
          tooltipLabel={msg("git.workingDirectoryChanges")}
          description={
            gitMissing
              ? msg("git.gitIsNotInitializedFilesAndTheEditorAreAvailable")
              : summarySupported
                ? summary.error
                  ? msg("git.couldNotRefreshTheNumberOfChangesIsUnknownOpen")
                  : summary.value
                    ? msg("git.changedFilesConflictsTheCountUpdatesAutomatically", { changedFiles: String(summary.value.changedFiles), conflicts: String(summary.value.conflicts) })
                    : msg("git.checkingChangesYouCanOpenTheSectionWithoutWaitingFor")
                : msg("git.viewChangesForTheSelectedContext")
          }
          tooltipEnabled={active}
          onClick={() => (open ? onClose() : onOpen())}
        >
          <svg
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
            aria-hidden="true"
          >
            <path d="M6 3H3v12a2 2 0 0 0 2 2h1M16 3H9v18h12V8zM16 3v5h5" />
          </svg>
          <span className="git-control-label">
            {!summarySupported && conflicts ? msg("git.conflicts3") : msg("git.changes2")}
          </span>
          <span
            className={`git-changes-count${(summarySupported ? summary.error || !summary.value || summary.value.changedFiles === 0 : !snapshot || snapshotFailed || snapshot.files.length === 0) ? " quiet" : ""}`}
            aria-hidden="true"
          >
            {gitMissing
              ? "—"
              : summarySupported
                ? summary.error
                  ? "—"
                  : (summary.value?.changedFiles ?? "…")
                : snapshotFailed
                  ? "—"
                  : (snapshot?.files.length ?? "…")}
          </span>
          {(summarySupported
            ? summary.error || !!summary.value?.conflicts
            : !!conflicts) && (
            <span className="git-changes-warning" aria-hidden="true">
              ⚠
            </span>
          )}
        </TooltipButton>
        {onHistoryOpen && (
          <TooltipButton
            buttonClassName="git-workspace-trigger"
            disabled={disabled || gitMissing}
            busy={false}
            tabProps={{ "aria-pressed": historyOpen }}
            label={msg("git.commits")}
            tooltipLabel={msg("git.commitHistory")}
            description={msg("git.viewCommitsFilesAndDiffsWithoutSwitchingTheWorkingBranch")}
            tooltipEnabled={active}
            onClick={() => (historyOpen ? onHistoryClose?.() : onHistoryOpen())}
          >
            <svg
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="1.8"
              strokeLinecap="round"
              strokeLinejoin="round"
              aria-hidden="true"
            >
              <path d="M3 12a9 9 0 1 0 3-6.7M3 3v6h6M12 7v5l3 2" />
            </svg>
            <span className="git-control-label">{msg("git.commits")}</span>
          </TooltipButton>
        )}
      </div>
      {bodyContainer &&
        active &&
        createPortal(
          <section
            className={`git-workspace${isConflict ? " git-workspace-conflicts" : ""}`}
            aria-label={msg("git.gitChanges")}
            hidden={!body}
            inert={!body}
            onKeyDown={(event) => {
              if (
                event.key === "Escape" &&
                !showFailure &&
                !discard.modalOpen &&
                !commit.preview &&
                !commit.result &&
                !conflictState.modalOpen &&
                !merge.modalOpen &&
                !(rebase.modalOpen || sequencer.modalOpen)
              ) {
                event.stopPropagation();
                event.preventDefault();
                closeRef.current();
              }
            }}
          >
            <header className="git-workspace-heading">
              <div>
                <h2>{msg("git.changes2")}</h2>
                <p>{msg("git.fromTheLastCommitToTheCurrentWorkingFiles")}</p>
              </div>
              <div className="git-workspace-heading-actions">
                <ToolbarActions
                  assistant={
                    <span className="git-assistant-slot">
                      {snapshot && (snapshot.operation !== "none" || conflicts > 0 || isConflict) ? (
                        <ConflictHelp visible={body} owner={scope} snapshot={snapshot} file={file} conflicts={conflictPresentation}
                          view={() => assistantView.current} blocked={!body || disabled || snapshotPending || snapshotFailed ||
                            documentScopeId(snapshot.scope) !== owner || branchPending || !!commit.pending || !!commit.preview} />
                      ) : <CommitHelp visible={body} owner={scope} snapshot={snapshot} commit={commit}
                        blocked={commitEvidenceBlocked}/>}
                    </span>
                  }
                  refresh={
                    <TooltipButton
                      label={msg("git.refreshChanges")}
                      tooltipLabel={msg("git.refreshChanges")}
                      description={msg("git.rereadLocalFileChanges")}
                      busy={snapshotPending}
                      disabled={refreshBlocked}
                      onClick={() => {
                        commit.manualRefresh();
                        if (discard.uncertain)
                          discardRefreshRequested.current =
                            issuedReadVersion.current;
                        setRefresh((n) => n + 1);
                      }}
                      buttonClassName="icon-button"
                    >
                      <RefreshCw size={16} aria-hidden="true" />
                    </TooltipButton>
                  }
                  close={
                    <button
                      ref={closeButton}
                      type="button"
                      className="icon-button"
                      aria-label={msg("git.closeChanges")}
                      onClick={onClose}
                    >
                      ×
                    </button>
                  }
                />
              </div>
            </header>
            {snapshot?.operation !== undefined &&
              snapshot.operation !== "none" && (
                <div className="git-workspace-notice" role="note">
                  {msg(operations[snapshot.operation])}.{" "}
                  {conflicts ? msg("git.conflicts4", { conflicts: String(conflicts) }) : ""}{msg("git.closingTheViewDoesNotAbortTheOperationSaveEach")}{snapshot.operation !== "merge" &&
                    (snapshot.operation !== "rebase" || !rebase.supported) &&
                    (!["cherry-pick", "revert"].includes(snapshot.operation) ||
                      !sequencer.supported) &&
                    msg("git.thisViewDoesNotSupportContinuingOrAbortingThisOperation")}
                </div>
              )}
            <div className="git-workspace-content">
              {disabled ? (
                <div className="git-workspace-empty">{msg("git.theSelectedContextIsUnavailableTheOriginalFolderWillNot")}</div>
              ) : gitMissing ? (
                <div className="git-workspace-empty">{msg("git.gitIsNotInitializedFilesAndTheEditorAreAvailable")}</div>
              ) : snapshotPending ? (
                <LoadingState label={msg("git.loadingChanges")} />
              ) : changesStillChanging ? (
                <div className="git-workspace-empty">
                  <span role="status">{msg("git.workingCopyStillChanging")}</span>
                  <button
                    type="button"
                    disabled={refreshBlocked}
                    onClick={() => setRefresh((n) => n + 1)}
                  >{msg("git.retryChangesRead")}</button>
                </div>
              ) : snapshotFailed ? (
                <div className="git-workspace-empty">{msg("git.couldNotLoadChangesRefreshTheListOrCloseThis")}</div>
              ) : !files.length ? (
                <div className="git-workspace-empty">
                  <strong>{msg("git.noChangesToView")}</strong>
                  <span>{msg("git.noChangesToRegularFilesWereFoundSubmoduleWorkingCopies")}</span>
                </div>
              ) : (
                <>
                  <nav
                    className="git-workspace-files"
                    aria-label={msg("git.changedFiles")}
                  >
                    <PageControls
                      total={files.length}
                      page={visibleFilePage}
                      size={FILE_PAGE_SIZE}
                      label={msg("git.files3")}
                      previous={msg("git.previousFiles")}
                      next={msg("git.nextFiles")}
                      onPage={setFilePage}
                    />
                    {(commit.supported || discard.supported) && !isConflict && (
                      <label
                        className="git-file-select-all"
                        title={msg("git.selectOrDeselectAllAvailableFilesAcrossAllPages")}
                      >
                        <input
                          type="checkbox"
                          aria-label={msg("git.selectAllFiles")}
                          checked={
                            selectableFiles.length > 0 &&
                            selectedFileCount === selectableFiles.length
                          }
                          ref={(input) => {
                            if (input)
                              input.indeterminate =
                                selectedFileCount > 0 &&
                                selectedFileCount < selectableFiles.length;
                          }}
                          disabled={selectionBlocked || !selectableFiles.length}
                          onChange={() => {
                            if (!selectionBlocked && snapshot)
                              commit.toggleAll(snapshot);
                          }}
                        />
                        <span>{msg("git.selectAllFiles")}</span>
                      </label>
                    )}
                    {files
                      .slice(fileStart, fileStart + FILE_PAGE_SIZE)
                      .map((entry) => (
                        <div className="git-file-row" key={entry.path}>
                          {(commit.supported || discard.supported) &&
                            !isConflict && (
                              <input
                                type="checkbox"
                                aria-label={msg("git.selectFile", { path: String(entry.path) })}
                                checked={selectedPaths.has(entry.path)}
                                disabled={
                                  selectionBlocked ||
                                  entry.kind === "conflict" ||
                                  entry.submodule
                                }
                                onChange={() => commit.toggle(entry.path)}
                              />
                            )}
                          <button
                            type="button"
                            key={entry.path}
                            aria-label={entry.path}
                            ref={file === entry.path ? viewedFileButton : undefined}
                            disabled={
                              conflictState.locked ||
                              merge.locked ||
                              rebase.locked ||
                              sequencer.locked
                            }
                            aria-pressed={file === entry.path}
                            className={file === entry.path ? "active" : ""}
                            onClick={() => {
                              setFile(entry.path);
                            }}
                          >
                            <span
                              className={`git-file-status${entry.kind === "conflict" ? " conflict" : ""}`}
                            >
                              {entry.kind === "untracked"
                                ? "?"
                                : entry.kind === "conflict"
                                  ? "!"
                                  : entry.indexStatus !== "."
                                    ? entry.indexStatus
                                    : entry.worktreeStatus}
                            </span>
                            <span
                              className="git-file-name"
                              title={
                                entry.originalPath
                                  ? `${entry.originalPath} → ${entry.path}`
                                  : entry.path
                              }
                            >
                              {entry.path}
                              {entry.originalPath && (
                                <small>{msg("git.originalFilePath", { path: entry.originalPath })}</small>
                              )}
                            </span>
                          </button>
                          {isConflict && file === entry.path && (
                            <HintButton
                              type="button"
                              className="git-file-close"
                              aria-label={msg("git.closeFile2", { path: String(entry.path) })}
                              hint={msg("git.closeFile3")}
                              disabled={
                                conflictState.locked ||
                                merge.locked ||
                                rebase.locked ||
                                sequencer.locked
                              }
                              onClick={() => setFile("")}
                            >
                              ×
                            </HintButton>
                          )}
                        </div>
                      ))}
                  </nav>
                  {isConflict ? (
                    <GitConflictEditor
                      key={file}
                      conflicts={conflictPresentation}
                      onResultView={view => { assistantView.current = view; }}
                    />
                  ) : (
                    <div className="git-workspace-file">
                      <div className="git-workspace-file-heading">
                        <strong title={file}>{file || msg("git.selectAFile")}</strong>
                        {file && (
                          <HintButton
                            type="button"
                            className="icon-button"
                            aria-label={msg("git.closeFile2", { path: file })}
                            hint={msg("git.closeFile3")}
                            onClick={() => {
                              (viewedFileButton.current ?? closeButton.current)?.focus({ preventScroll: true });
                              setFile("");
                            }}
                          >
                            <X size={16} aria-hidden="true" />
                          </HintButton>
                        )}
                      </div>
                      <div
                        className="git-diff-preview"
                        ref={preview}
                        onScroll={(event) => {
                          scroll.current[JSON.stringify([file])] =
                            event.currentTarget.scrollTop;
                        }}
                      >
                        {!file ? (
                          <div className="git-workspace-empty">{msg("git.selectAFileOnTheLeftToViewItsChanges")}</div>
                        ) : diffPending ? (
                          <LoadingState label={msg("git.loadingDiff")} />
                        ) : diffFailed ? (
                          <div className="git-workspace-empty">{msg("git.couldNotReadTheFileRefreshChanges")}</div>
                        ) : currentDiff?.changes.kind === "empty" ? (
                          <div className="git-workspace-empty">{msg("git.noNetChangesSinceTheLastCommit")}</div>
                        ) : currentDiff ? (
                          <DiffPart
                            part={currentDiff.changes}
                            page={linePages[linePageKey] ?? 0}
                            onPage={(page) => {
                              setLinePages((pages) => ({
                                ...pages,
                                [linePageKey]: page,
                              }));
                              if (preview.current)
                                preview.current.scrollTop = 0;
                            }}
                          />
                        ) : null}
                      </div>
                    </div>
                  )}
                </>
              )}
            </div>
            <footer className="git-workspace-footer">
              {isConflict ? (
                <GitConflictFooter
                  conflicts={conflictPresentation}
                  disabled={
                    disabled ||
                    snapshotPending ||
                    snapshotFailed ||
                    branchPending ||
                    merge.locked ||
                    rebaseMutationBlocked
                  }
                />
              ) : snapshot?.operation === "none" ? (
                <>
                  {commit.supported ? (
                    <GitCommitForm commit={commit} snapshot={snapshot} disabled={commitDisabled} />
                  ) : (
                    msg("git.viewingDoesNotModifyFilesTheIndexBranchesOrThe")
                  )}
                  {(commit.supported || discard.supported) && (
                    <div className="git-changes-actions">
                      {discard.supported && (
                        <GitDiscardFooter
                          discard={discard}
                          snapshot={snapshot}
                          selectedPaths={commit.paths}
                          disabled={
                            changesBlocked ||
                            !!commit.pending ||
                            !!commit.preview ||
                            commit.uncertain ||
                            conflictState.locked
                          }
                          visible={body}
                          ready={!snapshotPending && !snapshotFailed}
                          refreshSnapshot={() => setRefresh((n) => n + 1)}
                        />
                      )}
                      {commit.supported && (
                        <GitCommitAction
                          commit={commit}
                          snapshot={snapshot}
                          recoveryBlocked={discard.commitBlocked}
                          disabled={commitDisabled}
                          visible={body}
                        />
                      )}
                    </div>
                  )}
                </>
              ) : null}
              {snapshot?.operation === "merge" && (
                <GitMergeOperationFooter
                  merge={{
                    ...merge,
                    canStart:
                      merge.canStart &&
                      !rebaseMutationBlocked &&
                      !(rebase.modalOpen || sequencer.modalOpen),
                    canExecute:
                      merge.canExecute &&
                      !rebaseMutationBlocked &&
                      !(rebase.modalOpen || sequencer.modalOpen),
                  }}
                  unresolved={
                    conflicts > 0 || conflictState.retainedPaths.length > 0
                  }
                />
              )}
              {(snapshot?.operation === "cherry-pick" ||
                snapshot?.operation === "revert") && (
                <GitSequencerOperationFooter
                  sequencer={sequencer}
                  unresolved={
                    conflicts > 0 || conflictState.retainedPaths.length > 0
                  }
                />
              )}
              {snapshot?.operation === "rebase" && (
                <GitRebaseOperationFooter
                  rebase={rebase}
                  unresolved={
                    conflicts > 0 || conflictState.retainedPaths.length > 0
                  }
                />
              )}
            </footer>
            {body && <GitRebaseOperationDialogs rebase={rebase} />}
            {body && <GitSequencerOperationDialogs sequencer={sequencer} />}
            {body && <GitMergeOperationDialogs merge={merge} />}
            {body && <GitConflictDialogs conflicts={conflictState} />}
            {body && showFailure && (
              <TopicModal
                title={msg("git.couldNotReadChanges")}
                closeLabel={msg("git.dismissGitError")}
                className="git-workspace-error"
                onClose={() => setShowFailure(false)}
              >
                {failure && <><pre>{failure.text}</pre><FailureHelp {...failure.source} error={failure.text}/></>}
              </TopicModal>
            )}
          </section>,
          bodyContainer,
        )}
    </>
  );
}
