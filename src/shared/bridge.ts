import type { EnvironmentGroup, SharedEnvironmentDocument, SharedEnvironmentDraft } from "./shared-environment";
import type { DemoCommand, DemoState, DemoStreamFrame } from "./demonstrations";
import type { ClearRunHistoryRequest, ClearRunHistoryResult } from "./run-history";
import type { ProjectRemovalRequest } from "./project-registration";
import type { ProjectCreationRequest, ProjectCreationResult, ProjectCreationProgress } from "./project-creation";
import type { SpecificationCatalog, SpecificationDocument } from "./project-specifications";
import type { TopicRemovalRequest, TopicRemovalPreview, TopicRemovalResult, TopicCloneCleanupRequest } from "./topic-removal";
import type { AttachedDashboard } from "./attached-dashboard";
import type { DashboardViewport } from "./dashboard-viewport";
import type {
  OverviewContractBatch,
  OverviewDirectory,
  OverviewFile, OverviewPage, OverviewSearchResult, OverviewPageAnchor, OverviewSearchDirection,
  OverviewFileActionRequest,
  OverviewFileActionPreview,
  OverviewFileActionResult,
  OverviewPasteResult,
  OverviewPastePreview,
  OverviewPasteDecision,
} from "./project-overview";
import type { SchemaCell, CellContract } from "./project-architecture";
import type {
  GitHistoryRefs,
  GitHistoryRequest,
  GitHistoryPage,
  GitCommitReadRequest,
  GitCommitDetails,
  GitCommitDiffRequest,
  GitCommitDiff,
} from "./git-history";
import type {
  GitDiscardRequest,
  GitDiscardRecovery,
  GitDiscardRecoveryRequest,
  GitDiscardRecoveryPreview,
  GitDiscardRecoveryResult,
  GitDiscardPreview,
  GitDiscardResult,
} from "./git-discard";
import type {
  GitUpdateHandoffRequest,
  GitUpdateHandoffPreview,
  GitUpdateHandoffResult,
} from "./git-update-handoff";
import type {
  GitSequencerOperationRequest,
  GitSequencerOperationPreview,
  GitSequencerOperationResult,
} from "./git-sequencer-operations";
import type {
  GitRebaseOperationRequest,
  GitRebaseOperationPreview,
  GitRebaseOperationResult,
} from "./git-rebase-operations";
import type {
  GitMergeOperationRequest,
  GitMergeOperationPreview,
  GitMergeOperationResult,
} from "./git-operations";
import type {
  GitConflictSaveRequest,
  GitConflictSavePreview,
  GitConflictSaveResult,
} from "./git-conflict-save";
import type {
  GitConflictDocument,
  GitConflictReadRequest,
} from "./git-conflicts";
import type {
  GitBranchRequest,
  GitBranchInventory,
  GitBranchPreview,
  GitBranchResult,
} from "./git-branches";
import type {
  GitCommitRequest,
  GitCommitPreview,
  GitCommitResult,
} from "./git-commit";
import type {
  GitDiffBatchRequest,
  GitDiffRequest,
  GitWorkspaceDiff,
  GitWorkspaceSnapshot,
  GitWorkspaceSummary,
} from "./git-workspace";
import type {
  ContextDeletionPreview,
  ContextDeletionResult,
} from "./context-deletion";
import type {
  HistoryArtifact,
  HistoryDocument,
  HistoryPrunePreview,
  HistoryPruneResult,
} from "./history";
import type { TerminalAPI } from "./terminal-control";
import type { TopicPopupBounds } from "./topic-popup";
import type {
  RepositoryActionRequest,
  RepositoryActionResult,
} from "./repository-actions";
import type { BuildRepeatPreparation } from "./build-repeat";
import type { ScopeRef } from "./context";
import type {
  ContextSyncState,
  ContextApplyPreview,
  ContextApplyResult,
} from "./context-sync";
import type {
  TopicContextIdentity,
  TopicContextRef,
  WorktreeRecord,
} from "./worktrees";
import type { ReadMethod } from "./read-deadlines";
import type {
  BuildContext,
  BuildFileList,
  BuildPlanDocument,
  BuildRequest,
  BuildOptions,
  BuildContextSelection,
} from "./build";
import type {
  TopicBoardSnapshot,
  ProjectBranches,
  TopicCatalogSnapshot,
  TopicDetails,
  TopicTarget,
  TopicOperationRequest,
  TopicOperationPlan,
  TopicOperationResult,
} from "./topics";
import type {
  DeletableDocument,
  DeletionTicket,
  DeletionResult,
} from "./document-deletion";
import type {
  ProjectDocumentTarget,
  ProjectDocument,
  ProjectTool,
  ProjectWorkflow,
  ProjectDockerfile,
  ProjectPipeline,
  ProjectProfile,
} from "./project-documents";
import type {
  Project,
  Pipeline,
  ProjectSettings,
  ProjectSettingsView,
  ProjectSettingsSaveResponse,
  Discovery,
  Preview,
  Run,
  RunJournalSlice,
  PipelinePreviewRequest,
  LaunchDiscoveryOptions,
  LaunchRequest,
  TopicTaskRequest,
  TopicTaskDocument,
} from "./types";
export type SettingsKind = "config" | "profile";
export interface SettingsFile {
  text: string;
  version: string;
}
/** Electron strips custom fields from thrown errors. Main explicitly projects only this reference. */
export type DiagnosticFailureResult = {
  diagnosticFailure: { message: string; ref: string; scope?: ScopeRef };
};

export interface DesktopAPI {
  reportAssistantTraceObservation?(value:import("./assistant-trace-observation").AssistantTraceObservation):void;
  openCodeEditorPublication?: import("./opencode-editor-publication").OpenCodeEditorPublicationAPI;
  assistant?: import("./assistant").AssistantAPI;
  readonly initialInterfaceLanguage?: string;
  getInterfaceLanguage?(): Promise<string>;
  setInterfaceLanguage?(tag: string): Promise<string>;
  onInterfaceLanguageChanged?(listener: (tag: string) => void): () => void;
  demoState(): Promise<DemoState>;
  demoExecute(command: DemoCommand): Promise<void>;
  demoNextFrame(showId: string, tabId: string, after: string | null): Promise<DemoStreamFrame | null>;
  demoFrame(showId: string): Promise<Uint8Array>;
  demoOpenBrowser(showId: string): Promise<void>;
  demoCopyURL(showId: string, tabId: string): Promise<void>;
  demoCopySelection(showId: string, tabId: string, requestId: string): Promise<boolean>;
  demoCancelSelectionCopy(requestId: string): Promise<void>;
  notifications(page?: import("./notifications").NotificationPageRequest): Promise<import("./notifications").NotificationSnapshot>;
  markNotificationRead(id: string, expectedSequence?: number): Promise<import("./notifications").NotificationSnapshot>;
  setNotificationView(runId: string | null): Promise<void>;
  markAllNotificationsRead(throughSequence: number): Promise<import("./notifications").NotificationSnapshot>;
  clearNotifications(throughSequence: number): Promise<import("./notifications").NotificationSnapshot>;
  setSystemNotifications(enabled: boolean): Promise<import("./notifications").NotificationSnapshot>;
  prepareNotificationOpen(id: string): Promise<{ticket:string;run:Run;stageId?:string}>;
  completeNotificationOpen(ticket: string): Promise<import("./notifications").NotificationSnapshot>;
  onNotifications(callback:(value:import("./notifications").NotificationSnapshot)=>void):()=>void;
  onOpenNotification(callback:(id:string)=>void):()=>void;
  reportOverviewCloseState(paths: string[], busy: boolean): Promise<void>;
  listOverviewDirectory(
    scope: ScopeRef,
    path: string,
  ): Promise<OverviewDirectory>;
  scanOverviewContracts(scope: ScopeRef, directories: string[]): Promise<OverviewContractBatch>;
  searchOverviewFiles(
    scope: ScopeRef,
    path: string,
    query: string,
  ): Promise<OverviewDirectory>;
  startOverviewNavigation(scope: ScopeRef, lease: string): Promise<import("./overview-navigation").NavActivation>;
  stopOverviewNavigation(lease: string): Promise<void>;
  overviewDefinition(scope: ScopeRef, lease: string, docs: import("./overview-navigation").NavDocument[], path: string, point: import("./overview-navigation").NavPoint): Promise<import("./overview-navigation").NavResult>;
  readOverviewFile(scope: ScopeRef, path: string): Promise<OverviewFile>;
  /** Committed text for line markers. Empty for new files, null if no reliable comparison is available. */
  readOverviewLineBase(scope: ScopeRef, path: string): Promise<string | null>;
  readOverviewPage(scope: ScopeRef, path: string, version: string, offset: number, anchor: OverviewPageAnchor): Promise<OverviewPage>;
  searchOverviewFile(scope: ScopeRef, path: string, version: string, query: string, from: number, direction: OverviewSearchDirection): Promise<OverviewSearchResult>;
  prepareOverviewFileAction(
    scope: ScopeRef,
    request: OverviewFileActionRequest,
  ): Promise<OverviewFileActionPreview>;
  executeOverviewFileAction(token: string): Promise<OverviewFileActionResult>;
  revealOverviewEntry(scope: ScopeRef, path: string): Promise<void>;
  copyOverviewPaths(
    scope: ScopeRef,
    paths: string[],
    absolute: boolean,
  ): Promise<void>;
  prepareOverviewPaste(
    scope: ScopeRef,
    directory: string,
  ): Promise<OverviewPastePreview>;
  executeOverviewPaste(
    token: string,
    decisions: OverviewPasteDecision[],
  ): Promise<OverviewPasteResult>;
  copyOverviewEntries(scope: ScopeRef, paths: string[]): Promise<void>;
  pasteOverviewEntries(scope: ScopeRef, destinationDirectory: string): Promise<OverviewPasteResult>;

  saveOverviewFile(
    scope: ScopeRef,
    path: string,
    text: string,
    version: string,
  ): Promise<OverviewFile>;
  createOverviewEntry(
    scope: ScopeRef,
    path: string,
    kind: "file" | "directory",
    text?: string,
  ): Promise<OverviewFile | null>;
  readOverviewSchema(scope: ScopeRef): Promise<SchemaCell[]>;
  readOverviewContract(scope: ScopeRef, cell: string): Promise<CellContract>;

  prepareGitRebaseOperation(
    request: GitRebaseOperationRequest,
  ): Promise<GitRebaseOperationPreview>;
  executeGitRebaseOperation(token: string): Promise<GitRebaseOperationResult>;
  prepareGitUpdateHandoff(
    request: GitUpdateHandoffRequest,
  ): Promise<GitUpdateHandoffPreview>;
  executeGitUpdateHandoff(token: string): Promise<GitUpdateHandoffResult>;
  prepareGitSequencerOperation(
    request: GitSequencerOperationRequest,
  ): Promise<GitSequencerOperationPreview>;
  executeGitSequencerOperation(
    token: string,
  ): Promise<GitSequencerOperationResult>;
  prepareGitConflictSave(
    request: GitConflictSaveRequest,
  ): Promise<GitConflictSavePreview>;
  executeGitConflictSave(token: string): Promise<GitConflictSaveResult>;
  readGitBranches(projectId: string): Promise<GitBranchInventory>;
  prepareGitBranch(request: GitBranchRequest): Promise<GitBranchPreview>;
  executeGitBranch(token: string): Promise<GitBranchResult>;
  prepareGitMergeOperation(
    request: GitMergeOperationRequest,
  ): Promise<GitMergeOperationPreview>;
  executeGitMergeOperation(token: string): Promise<GitMergeOperationResult>;
  inspectGitDiscardRecovery(scope: ScopeRef): Promise<GitDiscardRecovery>;
  prepareGitDiscardRecovery(
    request: GitDiscardRecoveryRequest,
  ): Promise<GitDiscardRecoveryPreview>;
  executeGitDiscardRecovery(token: string): Promise<GitDiscardRecoveryResult>;
  prepareGitDiscard(request: GitDiscardRequest): Promise<GitDiscardPreview>;
  executeGitDiscard(token: string): Promise<GitDiscardResult>;
  prepareGitHunk(request: import("./git-hunk").GitHunkRequest): Promise<{token: string}>;
  prepareGitHunkRollback(request: import("./git-hunk").GitHunkRequest): Promise<{token: string}>;
  prepareGitCommit(request: GitCommitRequest): Promise<GitCommitPreview>;
  executeGitCommit(token: string): Promise<GitCommitResult>;
  readGitConflict(
    request: GitConflictReadRequest,
  ): Promise<GitConflictDocument>;
  readGitHistoryRefs(scope: ScopeRef): Promise<GitHistoryRefs>;
  readGitHistory(request: GitHistoryRequest): Promise<GitHistoryPage>;
  readGitCommit(request: GitCommitReadRequest): Promise<GitCommitDetails>;
  readGitCommitDiff(request: GitCommitDiffRequest): Promise<GitCommitDiff>;
  readGitSummary(scope: ScopeRef): Promise<GitWorkspaceSummary>;
  readGitWorkspace(scope: ScopeRef): Promise<GitWorkspaceSnapshot>;
  readGitDiff(request: GitDiffRequest): Promise<GitWorkspaceDiff>;
  readGitDiffBatch(request: GitDiffBatchRequest): Promise<GitWorkspaceDiff[]>;
  /** Optional for compatibility with older hosts and isolated fixtures. */
  terminal?: TerminalAPI;
  terminalPresets?: import("./terminal-preset-control").TerminalPresetAPI;
  runRepositoryAction(
    request: RepositoryActionRequest,
  ): Promise<RepositoryActionResult>;
  setTopicPopupBounds?(id: string, bounds: TopicPopupBounds): Promise<void>;
  closeTopicPopup?(id: string): Promise<void>;
  onTopicPopupClosed?(callback: (id: string) => void): () => void;
  prepareBuildRepeat?(runId: string): Promise<BuildRepeatPreparation>;
  repeatPipeline?(runId: string): Promise<Run>;
  reconcileRun?(runId: string): Promise<Run>;
  createTopicContext(input: {
    projectId: string;
    year: string;
    branch: string;
    baseRef: string;
  }): Promise<WorktreeRecord>;
  migrateTopicContext(input: TopicContextIdentity): Promise<WorktreeRecord>;
  selectTopicContext(ref: TopicContextRef | null): Promise<void>;
  syncTopicContext(ref: TopicContextRef): Promise<ContextSyncState>;
  topicSyncStatus(ref: TopicContextRef): Promise<ContextSyncState>;
  retryContextSync(ref: TopicContextRef): Promise<ContextSyncState>;
  prepareContextApply(ref: TopicContextRef): Promise<ContextApplyPreview>;
  applyContext(input: {
    projectId: string;
    token: string;
    confirmed: true;
  }): Promise<ContextApplyResult>;
  contextDeletionRecovery(
    ref: TopicContextRef,
  ): Promise<ContextDeletionPreview | null>;
  prepareContextDeletion(
    ref: TopicContextRef,
    branch?: string,
  ): Promise<ContextDeletionPreview>;
  deleteContext(input: {
    projectId: string;
    token: string;
    allowAhead?: true;
  }): Promise<ContextDeletionResult>;
  finishContextDeletion(input: {
    projectId: string;
    token: string;
  }): Promise<ContextDeletionResult>;

  ensureTopicContext(identity: TopicContextIdentity): Promise<WorktreeRecord>;
  resolveTopicContext(ref: TopicContextRef): Promise<WorktreeRecord>;
  /** Display-only: does not grant normal topic, file, or launch admission. */
  resolveTopicConflictContext(ref: TopicContextRef): Promise<{
    record: WorktreeRecord;
    operation: "merge" | "rebase";
  }>;
  copyProjectPath(projectId: string): Promise<void>;
  copyTopicContextPath(ref: TopicContextRef): Promise<void>;
  checkTopicContextReadiness(
    request: TopicContextIdentity | TopicContextRef,
  ): Promise<WorktreeRecord | null>;
  listTopicContexts(projectId: string): Promise<WorktreeRecord[]>;
  readRequest?(
    id: string,
    method: ReadMethod,
    args: unknown[],
  ): Promise<unknown>;
  cancelRead?(id: string): Promise<void>;
  buildContext(
    projectId: ScopeRef,
    selection?: BuildContextSelection,
  ): Promise<BuildContext>;
  listBuildFiles(
    projectId: ScopeRef,
    directory: string,
  ): Promise<BuildFileList>;
  readBuildPlan(projectId: ScopeRef, path: string): Promise<BuildPlanDocument>;
  launchBuild(request: BuildRequest): Promise<Run | DiagnosticFailureResult>;
  repeatBuild(runId: string, confirmClean: boolean): Promise<Run>;
  prepareHistoryPrune(
    projectId: string,
    year: string,
  ): Promise<HistoryPrunePreview>;
  pruneHistory(projectId: string, token: string): Promise<HistoryPruneResult>;
  listProjectSpecifications(scope: ScopeRef): Promise<SpecificationCatalog>;
  readProjectSpecification(scope: ScopeRef, path: string): Promise<SpecificationDocument>;
  listHistoryYears(scope: ScopeRef): Promise<string[]>;
  listHistoryEntries(scope: ScopeRef, year: string): Promise<string[]>;
  listHistoryArtifacts(
    scope: ScopeRef,
    year: string,
    entry: string,
    target?: TopicTarget,
  ): Promise<HistoryArtifact[]>;
  readHistoryArtifact(
    scope: ScopeRef,
    year: string,
    entry: string,
    path: string,
    target?: TopicTarget,
  ): Promise<HistoryDocument>;
  readTopicCatalog(
    projectId: string,
    year: string,
  ): Promise<TopicCatalogSnapshot>;
  /** Display-only snapshot; its revision cannot authorize operations. */
  readTopicTable(projectId: string, year: string): Promise<TopicBoardSnapshot>;
  /** Checked task-only read. No mutation authority or full board is loaded. */
  readTopicOverview(
    scope: ScopeRef,
    year: string,
    target: TopicTarget,
  ): Promise<TopicDetails>;
  readProjectBranches(projectId: string): Promise<ProjectBranches>;
  readTopicBoard(
    projectId: ScopeRef,
    year: string,
  ): Promise<TopicBoardSnapshot>;
  readTopicDetails(
    projectId: ScopeRef,
    year: string,
    target: TopicTarget,
  ): Promise<TopicDetails>;
  prepareTopicRemoval(request: TopicRemovalRequest): Promise<TopicRemovalPreview>;
  executeTopicRemoval(input: { projectId: string; token: string }): Promise<TopicRemovalResult>;
  prepareTopicCloneCleanup(input: TopicCloneCleanupRequest): Promise<ContextDeletionPreview>;
  prepareTopicOperation(
    request: TopicOperationRequest,
  ): Promise<TopicOperationPlan>;
  executeTopicOperation(token: string): Promise<TopicOperationResult>;
  prepareDocumentDeletion(
    source: DeletableDocument,
    expectedVersion?: string,
  ): Promise<DeletionTicket>;
  deleteDocument(token: string): Promise<DeletionResult>;
  listProjects(): Promise<Project[]>;
  removeProject(project: ProjectRemovalRequest): Promise<Project[]>;
  listProjectProfiles(projectId: ScopeRef): Promise<ProjectProfile[]>;
  listProjectTools(projectId: ScopeRef): Promise<ProjectTool[]>;
  listProjectWorkflows(projectId: ScopeRef): Promise<ProjectWorkflow[]>;
  listProcessSources(scope:ScopeRef):Promise<import("./processes").ProcessCatalog>;
  readProcessSource(scope:ScopeRef, source:import("./processes").ProcessSourceRequest):Promise<ProjectDocument>;
  previewProcess(scope:ScopeRef, request:import("./processes").ProcessPreviewRequest):Promise<import("./processes").ProcessPreviewResult>;
  saveProcessGroup(scope:ScopeRef, changes:import("./process-group").ProcessChange[]):Promise<ProjectDocument[]>;
  listWorkflowSuggestions(projectId: ScopeRef): Promise<Pipeline[]>;
  resolveProjectDockerfile(projectId: ScopeRef): Promise<ProjectDockerfile>;
  listProjectPipelines(projectId: ScopeRef): Promise<ProjectPipeline[]>;
  readProjectDocument(
    projectId: ScopeRef,
    target: ProjectDocumentTarget,
  ): Promise<ProjectDocument>;
  saveProjectDocument(
    projectId: ScopeRef,
    target: ProjectDocumentTarget,
    text: string,
    version: string,
  ): Promise<ProjectDocument>;
  renameProjectDocument(
    projectId: ScopeRef,
    target: ProjectDocumentTarget,
    newName: string,
    expectedVersion: string,
  ): Promise<ProjectDocument>;
  chooseProject(): Promise<Project | null>;
  chooseProjectLocation(): Promise<string | null>;
  createProject(request: ProjectCreationRequest): Promise<ProjectCreationResult>;
  cancelProjectCreation(id: string): Promise<ProjectCreationResult>;
  onProjectCreation(callback: (progress: ProjectCreationProgress) => void): () => void;
  readProjectSettings(projectId: ScopeRef): Promise<ProjectSettingsView>;
  saveProjectSettings(
    projectId: ScopeRef,
    value: ProjectSettings,
    version: string,
  ): Promise<ProjectSettingsSaveResponse>;
  discover(projectId: ScopeRef, options?: LaunchDiscoveryOptions): Promise<Discovery | DiagnosticFailureResult>;
  checkoutBranch(projectId: ScopeRef): Promise<string>;
  readTopicTask(request: TopicTaskRequest): Promise<TopicTaskDocument>;
  preview(request: PipelinePreviewRequest): Promise<Preview | DiagnosticFailureResult>;
  launch(request: LaunchRequest): Promise<Run | DiagnosticFailureResult>;
  runs(): Promise<Run[]>;
  readRunJournal?(id: string, after?: number): Promise<RunJournalSlice>;
  onRunOutputChanged?(callback: (change: { id: string; sequence: number }) => void): () => void;
  closeRun(id: string): Promise<boolean>;
  clearRunHistory(request: ClearRunHistoryRequest): Promise<ClearRunHistoryResult>;
  stopRun(id: string): Promise<void>;
  listAttachedDashboards?():Promise<AttachedDashboard[]>;
  attachDashboard?(scope:ScopeRef,url:string,requestId:string):Promise<{kind:"managed";id:string}|{kind:"attached";panel:AttachedDashboard}|DiagnosticFailureResult>;
  cancelDashboardAttach?(requestId:string):Promise<void>;
  detachDashboard?(scope:ScopeRef,id:string):Promise<void>;
  selectAttachedDashboard?(scope:ScopeRef,id:string):Promise<void>;
  refreshDashboard?(id:string,scope?:ScopeRef,recover?:boolean):Promise<void | DiagnosticFailureResult>;
  onDashboardRefresh?(callback:(id:string)=>void):()=>void;
  onAttachedDashboards?(callback:(rows:AttachedDashboard[])=>void):()=>void;
  restoreDashboard?(id: string): Promise<void | DiagnosticFailureResult>;
  selectRun(id: string | null): Promise<void>;
  setDashboardViewport?(bounds: DashboardViewport): Promise<void>;
  readSharedEnvironment(): Promise<SharedEnvironmentDocument>;
  saveSharedEnvironment(variables: SharedEnvironmentDraft[], version: string): Promise<SharedEnvironmentDocument>;
  syncEnvironmentGroups(groups: EnvironmentGroup[] | null): Promise<void>;
  listSettings(): Promise<{ profiles: string[] }>;
  readSettings(kind: SettingsKind, name?: string): Promise<SettingsFile>;
  saveSettings(
    kind: SettingsKind,
    name: string | undefined,
    text: string,
    version: string,
  ): Promise<SettingsFile>;
  onRuns(callback: (runs: Run[]) => void): () => void;
  onFocusRun(callback: (id: string) => void): () => void;
  onDesktopDiagnosticFailure?(callback: (data:{ref:string;operation:import("./desktop-diagnostics").DesktopDiagnosticOperation;message:string})=>void):()=>void;
  getStartupDiagnostic?(): Promise<{ref:string;message:string}|undefined>;
  acknowledgeStartupDiagnostic?(ref:string): Promise<void>;
  onViewError(
    callback: (data: { id: string; error: string; diagnosticRef?: string }) => void,
  ): () => void;
}
declare global {
  interface Window {
    goga: DesktopAPI;
  }
}
