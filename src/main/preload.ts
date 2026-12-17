import { createTerminalControlAPI,createTerminalPresetAPI } from "./terminal-control-preload";
import { contextBridge, ipcRenderer } from "electron";
import { setLocale, isSupportedLocale } from "../shared/i18n";
import type { DesktopAPI } from "../shared/bridge";
import {desktopDiagnosticsArgument} from "../shared/desktop-diagnostics";
import {
  openCodePublicationArgument,
  openCodePublicationChallenge,
  openCodePublicationInvoke,
  openCodePublicationOffer,
  openCodePublicationOfferSchema,
  type OpenCodeEditorTicket,
  type OpenCodeEditorPublicationAPI,
} from "../shared/opencode-editor-publication";
const invoke = (name: string, ...args: unknown[]) =>
  ipcRenderer.invoke(`goga:${name}`, ...args);
function listen<T>(name: string, callback: (value: T) => void) {
  const fn = (_event: Electron.IpcRendererEvent, value: T) => callback(value);
  ipcRenderer.on(`goga:${name}`, fn);
  return () => ipcRenderer.removeListener(`goga:${name}`, fn);
}
const initialInterfaceLanguage = process.argv.find(value => value.startsWith("--goga-interface-language="))?.slice("--goga-interface-language=".length);
function applyLanguage(tag: string) {
  if (isSupportedLocale(tag)) setLocale(tag);
  return tag;
}
if (initialInterfaceLanguage) applyLanguage(initialInterfaceLanguage);
function connectPublication(): OpenCodeEditorPublicationAPI {
  // Keep the Main-issued challenge in the isolated preload world.
  const challenge = new Promise<string>(resolve => {
    const accept = (_event: Electron.IpcRendererEvent, raw: unknown) => {
      if (typeof raw === "string" && /^[0-9a-f-]{36}$/.test(raw)) {
        ipcRenderer.removeListener(openCodePublicationChallenge, accept);
        resolve(raw);
      }
    };
    ipcRenderer.on(openCodePublicationChallenge, accept);
  });
  let enrolled: Promise<true> | undefined;
  const enroll = () => enrolled ??= challenge.then(async value => {
    const ok = await ipcRenderer.invoke(openCodePublicationInvoke, { kind: "enroll", challenge: value });
    if (ok !== true) throw Error("OpenCode editor publication unavailable");
    return true as const;
  });
  let sequence = 0;
  let listener: { subscription: number; callback(ticket: OpenCodeEditorTicket): Promise<unknown> } | undefined;
  ipcRenderer.on(openCodePublicationOffer, (_event, raw: unknown) => {
    const parsed = openCodePublicationOfferSchema.safeParse(raw);
    if (!parsed.success) return;
    const { data } = parsed;
    void challenge.then(async value => {
      if (data.challenge !== value) return;
      const active = listener;
      try {
        if (!active || active.subscription !== data.subscription) throw Error();
        await active.callback(data.ticket);
      } catch {
        // Dirty App state or refusal before submission is a definitive no-write.
        // If the host already consumed the ticket, decline cannot retry it.
        await ipcRenderer.invoke(openCodePublicationInvoke, { kind: "decline", ...data }).catch(() => {});
      }
    });
  });
  return { enroll, async submit(ticket) {
    await enroll();
    return ipcRenderer.invoke(openCodePublicationInvoke, { kind: "submit", challenge: await challenge, ticket });
  }, onApprovedTicket(callback) {
    const active = { subscription: ++sequence, callback };
    listener = active;
    const installed = enroll().then(async () => {
      if (listener !== active) return;
      await ipcRenderer.invoke(openCodePublicationInvoke, {
        kind: "listen", challenge: await challenge, subscription: active.subscription,
      });
    });
    void installed.catch(() => {
      if (listener === active) listener = undefined;
    });
    return () => {
      if (listener === active) listener = undefined;
      void installed.then(async () => {
        await ipcRenderer.invoke(openCodePublicationInvoke, {
          kind: "unlisten", challenge: await challenge, subscription: active.subscription,
        });
      }).catch(() => {});
    };
  } };
}
const publication = process.argv.includes(openCodePublicationArgument) ? connectPublication() : undefined;
const api: DesktopAPI = {
  ...(process.argv.includes("--goga-assistant-debug-ui") && {reportAssistantTraceObservation:(value:import("../shared/assistant-trace-observation").AssistantTraceObservation)=>ipcRenderer.send("goga:assistant-trace-ui",value)}),
  ...(publication && { openCodeEditorPublication: publication }),
  assistant: {
    ...(process.argv.includes(desktopDiagnosticsArgument) && {
      verifyDiagnosticFailure:value=>invoke("assistant-verify-diagnostic",value),
    }),
    importPrivateClaude:()=>invoke("assistant-import-private-claude"),
    privateClaudeRuntimeStatus:()=>invoke("assistant-private-claude-status"),
    installPrivateClaude:()=>invoke("assistant-private-claude-install"),
    cancelPrivateClaudeInstall:()=>invoke("assistant-private-claude-cancel"),
    claudeNativeAccountStatus:()=>invoke("assistant-native-claude-status"),
    listClaudeNativeAccounts:()=>invoke("assistant-native-claude-accounts"),
    getClaudeCustomEffortCapabilities:query=>invoke("assistant-custom-claude-effort", query),
    listClaudeNativeModels:(accountId, model)=>model === undefined ? invoke("assistant-native-claude-models", accountId) : invoke("assistant-native-claude-models", accountId, model),
    signInClaudeNativeAccount:(request)=>request === undefined
      ? invoke("assistant-native-claude-sign-in")
      : invoke("assistant-native-claude-sign-in", request),
    cancelClaudeNativeAccountSignIn:(id)=>id === undefined
      ? invoke("assistant-native-claude-cancel")
      : invoke("assistant-native-claude-cancel", id),
    signOutClaudeNativeAccount:(id)=>id === undefined
      ? invoke("assistant-native-claude-sign-out")
      : invoke("assistant-native-claude-sign-out", id),
    assistantSkillFolders:()=>invoke("assistant-skill-folders"),
    assistantPickSkillFolder:()=>invoke("assistant-pick-skill-folder"),
    assistantAddSkillFolder:(id,name)=>invoke("assistant-add-skill-folder",id,name),
    assistantRemoveSkillFolder:id=>invoke("assistant-remove-skill-folder",id),
    listConnections:()=>invoke("assistant-list-connections"),
    savedConnectionsLocked:()=>invoke("assistant-saved-connections-locked"),
    unlockSavedConnections:()=>invoke("assistant-unlock-saved-connections"),
    ...(process.platform==="darwin" && process.arch==="arm64" ? {
      listChatGPTAccounts: () => invoke("assistant-chatgpt-accounts"),
      signInChatGPTAccount: (id?: string) =>
        id === undefined
          ? invoke("assistant-chatgpt-account-sign-in")
          : invoke("assistant-chatgpt-account-sign-in", id),
      cancelChatGPTAccountSignIn: () => invoke("assistant-chatgpt-account-cancel"),
      signOutChatGPTAccount: (id: string) =>
        invoke("assistant-chatgpt-account-sign-out", id),
      listChatGPTModels: (id: string) => invoke("assistant-chatgpt-models", id),
    } : {}),
    saveConnection:p=>invoke("assistant-save-connection",p),
    removeConnection:id=>invoke("assistant-remove-connection",id),
    checkConnection:id=>invoke("assistant-check-connection",id),
    listSavedArchives:()=>invoke("assistant-saved-archives"),readSavedArchive:id=>invoke("assistant-read-saved-archive",id),clearSavedArchive:(id,g)=>invoke("assistant-clear-saved-archive",id,g),
    archives:scope=>invoke("assistant-archives",scope),readArchive:(scope,id)=>invoke("assistant-read-archive",scope,id),clearArchive:(scope,id,g)=>invoke("assistant-clear-archive",scope,id,g),
    open:(scope,id,purpose)=>purpose === undefined ? invoke("assistant-open",scope,id) : invoke("assistant-open",scope,id,purpose),
    dismissCatalogProposal:(h,g,index,id)=>invoke("assistant-dismiss-catalog-proposal",h,g,index,id),
    cancel:(h,g,token)=>token === undefined
      ? invoke("assistant-cancel",h,g)
      : invoke("assistant-cancel",h,g,token),
    clear:(h,g)=>invoke("assistant-clear",h,g),
    beginReset:(h,g,immediate)=>immediate === undefined
      ? invoke("assistant-begin-reset",h,g)
      : invoke("assistant-begin-reset",h,g,immediate),
    undoReset:(h,g,token)=>invoke("assistant-undo-reset",h,g,token),
    send:(h,g,p,token)=>token === undefined
      ? invoke("assistant-send",h,g,p)
      : invoke("assistant-send",h,g,p,token),
    finishFromEvidence:(h,g,id,token)=>token === undefined
      ? invoke("assistant-finish-from-evidence",h,g,id)
      : invoke("assistant-finish-from-evidence",h,g,id,token),
    retry:(h,g,id,token)=>token === undefined
      ? invoke("assistant-retry",h,g,id)
      : invoke("assistant-retry",h,g,id,token),
    resolveInteraction:(h,g,id,decision)=>invoke("assistant-resolve-interaction",h,g,id,decision),
    continueInteraction:(h,g,id,token,modes)=>modes !== undefined
      ? invoke("assistant-continue-interaction",h,g,id,token ?? null,modes)
      : token === undefined
        ? invoke("assistant-continue-interaction",h,g,id)
        : invoke("assistant-continue-interaction",h,g,id,token),
    progress:(h,g,token,revision)=>invoke("assistant-progress",h,g,token,revision),
    saveComposer:(h,g,p)=>invoke("assistant-composer",h,g,p),
    pendingQuestion:(h,g)=>invoke("assistant-pending-question",h,g),
    answerQuestion:(h,g,id,answer)=>invoke("assistant-answer-question",h,g,id,answer),
    backgroundTasks:(h,g)=>invoke("assistant-background-tasks",h,g),
    stopBackgroundTask:(h,g,id)=>invoke("assistant-stop-background-task",h,g,id),
    steer:(h,g,token,id,prompt)=>invoke("assistant-steer",h,g,token,id,prompt),
    setLiveAuto:(h,g,token,enabled)=>invoke("assistant-set-live-auto",h,g,token,enabled),
    permissions:(h,g)=>invoke("assistant-permissions",h,g),decide:(h,g,id,allow)=>invoke("assistant-decide",h,g,id,allow)
  },
  initialInterfaceLanguage,
  getInterfaceLanguage: () => invoke("get-interface-language").then(applyLanguage),
  setInterfaceLanguage: (tag) => invoke("set-interface-language", tag).then(applyLanguage),
  onInterfaceLanguageChanged: (callback) => listen<string>("interface-language-changed", tag => callback(applyLanguage(tag))),
  demoState: () => invoke("demo-state"),
  demoExecute: cmd => invoke("demo-execute", cmd),
  demoNextFrame: (showId, tabId, after) => invoke("demo-next-frame", { showId, tabId, after }),
  demoFrame: id => invoke("demo-frame", id),
  demoOpenBrowser: id => invoke("demo-browser", id),
  demoCopyURL: (showId, tabId) => invoke("demo-copy-url", {showId, tabId}),
  demoCopySelection: (showId, tabId, requestId) => invoke("demo-copy-selection", {showId, tabId, requestId}),
  demoCancelSelectionCopy: requestId => invoke("demo-cancel-selection-copy", requestId),
  notifications: (page) => invoke("notifications", page),
  markNotificationRead: (id, sequence) => invoke("mark-notification-read", id, sequence),
  setNotificationView: (id) => invoke("set-notification-view", id),
  markAllNotificationsRead: (seq) => invoke("mark-all-notifications-read", seq),
  clearNotifications: (seq) => invoke("clear-notifications", seq),
  setSystemNotifications: (enabled) => invoke("set-system-notifications", enabled),
  prepareNotificationOpen: (id) => invoke("prepare-notification-open", id),
  completeNotificationOpen: (ticket) => invoke("complete-notification-open", ticket),
  onNotifications: (callback) => listen("notifications", callback),
  onOpenNotification: (callback) => listen("open-notification", callback),
  prepareGitRebaseOperation: (request) =>
    invoke("prepare-git-rebase-operation", request),
  executeGitRebaseOperation: (token) =>
    invoke("execute-git-rebase-operation", token),
  prepareGitUpdateHandoff: (request) =>
    invoke("prepare-git-update-handoff", request),
  executeGitUpdateHandoff: (token) =>
    invoke("execute-git-update-handoff", token),
  prepareGitSequencerOperation: (request) =>
    invoke("prepare-git-sequencer-operation", request),
  executeGitSequencerOperation: (token) =>
    invoke("execute-git-sequencer-operation", token),
  prepareGitMergeOperation: (request) =>
    invoke("prepare-git-merge-operation", request),
  executeGitMergeOperation: (token) =>
    invoke("execute-git-merge-operation", token),
  prepareGitConflictSave: (request) =>
    invoke("prepare-git-conflict-save", request),
  executeGitConflictSave: (token) => invoke("execute-git-conflict-save", token),
  readGitBranches: (projectId) => invoke("read-git-branches", projectId),
  prepareGitBranch: (request) => invoke("prepare-git-branch", request),
  executeGitBranch: (token) => invoke("execute-git-branch", token),
  readGitHistoryRefs: (scope) => invoke("read-git-history-refs", scope),
  readGitHistory: (request) => invoke("read-git-history", request),
  readGitCommit: (request) => invoke("read-git-commit", request),
  readGitCommitDiff: (request) => invoke("read-git-commit-diff", request),
  readGitSummary: (scope) => invoke("read-git-summary", scope),
  readGitWorkspace: (scope) => invoke("read-git-workspace", scope),
  readGitConflict: (request) => invoke("read-git-conflict", request),
  readGitDiff: (request) => invoke("read-git-diff", request),
  readGitDiffBatch: (request) => invoke("read-git-diff-batch", request),
  inspectGitDiscardRecovery: (scope) =>
    invoke("inspect-git-discard-recovery", scope),
  prepareGitDiscardRecovery: (request) =>
    invoke("prepare-git-discard-recovery", request),
  executeGitDiscardRecovery: (token) =>
    invoke("execute-git-discard-recovery", token),
  prepareGitDiscard: (request) => invoke("prepare-git-discard", request),
  executeGitDiscard: (token) => invoke("execute-git-discard", token),
  prepareGitHunk: (request) => invoke("prepare-git-hunk", request),
  prepareGitHunkRollback: (request) => invoke("prepare-git-hunk-rollback", request),
  prepareGitCommit: (request) => invoke("prepare-git-commit", request),
  executeGitCommit: (token) => invoke("execute-git-commit", token),
  terminalPresets: createTerminalPresetAPI((channel,...args)=>ipcRenderer.invoke(channel,...args)),
  terminal: createTerminalControlAPI(
    (channel, value) =>
      ipcRenderer.invoke(channel, ...(value === undefined ? [] : [value])),
    (channel, callback) => {
      const listener = (_event: Electron.IpcRendererEvent, value: unknown) =>
        callback(value);
      ipcRenderer.on(channel, listener);
      return () => ipcRenderer.removeListener(channel, listener);
    },
  ),
  runRepositoryAction: (request) => invoke("run-repository-action", request),
  setTopicPopupBounds: (id, bounds) =>
    invoke("set-topic-popup-bounds", id, bounds),
  closeTopicPopup: (id) => invoke("close-topic-popup", id),
  onTopicPopupClosed: (callback) => listen("topic-popup-closed", callback),
  prepareBuildRepeat: (id) => invoke("prepare-build-repeat", id),
  repeatPipeline: (id) => invoke("repeat-pipeline", id),
  reconcileRun: (id) => invoke("reconcile-run", id),
  createTopicContext: (v) => invoke("create-topic-context", v),
  migrateTopicContext: (v) => invoke("migrate-topic-context", v),
  selectTopicContext: (v) => invoke("select-topic-context", v),
  syncTopicContext: (v) => invoke("sync-topic-context", v),
  topicSyncStatus: (v) => invoke("topic-sync-status", v),
  retryContextSync: (v) => invoke("retry-context-sync", v),
  prepareContextApply: (v) => invoke("prepare-context-apply", v),
  applyContext: (v) => invoke("apply-context", v),
  contextDeletionRecovery: (v) => invoke("context-deletion-recovery", v),
  prepareContextDeletion: (v, branch) =>
    branch === undefined
      ? invoke("prepare-context-deletion", v)
      : invoke("prepare-context-deletion", v, branch),
  deleteContext: (v) => invoke("delete-context", v),
  finishContextDeletion: (v) => invoke("finish-context-deletion", v),
  ensureTopicContext: (identity) => invoke("ensure-topic-context", identity),
  resolveTopicContext: (ref) => invoke("resolve-topic-context", ref),
  resolveTopicConflictContext: (ref) => invoke("resolve-topic-conflict-context", ref),
  copyProjectPath: (projectId) => invoke("copy-project-path", projectId),
  copyTopicContextPath: (ref) => invoke("copy-topic-context-path", ref),
  checkTopicContextReadiness: (ref) =>
    invoke("check-topic-context-readiness", ref),
  listTopicContexts: (projectId) => invoke("list-topic-contexts", projectId),
  readRequest: (id, method, args) => invoke("read-request", id, method, args),
  cancelRead: (id) => invoke("cancel-read", id),
  buildContext: (id, selection) => invoke("build-context", id, selection),
  listBuildFiles: (id, directory) => invoke("list-build-files", id, directory),
  readBuildPlan: (id, path) => invoke("read-build-plan", id, path),
  launchBuild: (request) => invoke("launch-build", request),
  repeatBuild: (id, confirmClean) => invoke("repeat-build", id, confirmClean),
  prepareHistoryPrune: (projectId, year) =>
    invoke("prepare-history-prune", projectId, year),
  pruneHistory: (projectId, token) => invoke("prune-history", projectId, token),
  listProjectSpecifications: scope => invoke("list-project-specifications", scope),
  readProjectSpecification: (scope, p) => invoke("read-project-specification", scope, p),
  listHistoryYears: (scope) => invoke("list-history-years", scope),
  listHistoryEntries: (scope, year) =>
    invoke("list-history-entries", scope, year),
  listHistoryArtifacts: (scope, year, entry, target) =>
    invoke("list-history-artifacts", scope, year, entry, target),
  readHistoryArtifact: (scope, year, entry, path, target) =>
    invoke("read-history-artifact", scope, year, entry, path, target),
  readTopicCatalog: (id, year) => invoke("read-topic-catalog", id, year),
  readTopicTable: (id, year) => invoke("read-topic-table", id, year),
  readTopicOverview: (id, year, target) =>
    invoke("read-topic-overview", id, year, target),
  readProjectBranches: (id) => invoke("read-project-branches", id),
  readTopicBoard: (id, year) => invoke("read-topic-board", id, year),
  readTopicDetails: (id, year, target) =>
    invoke("read-topic-details", id, year, target),
  prepareTopicRemoval: (request) => invoke("prepare-topic-removal", request),
  executeTopicRemoval: (input) => invoke("execute-topic-removal", input),
  prepareTopicCloneCleanup: (input) => invoke("prepare-topic-clone-cleanup", input),
  prepareTopicOperation: (request) =>
    invoke("prepare-topic-operation", request),
  executeTopicOperation: (token) => invoke("execute-topic-operation", token),
  prepareDocumentDeletion: (source, version) =>
    invoke("prepare-document-deletion", source, version),
  deleteDocument: (token) => invoke("delete-document", token),
  listProjects: () => invoke("list-projects"),
  removeProject: (project) => invoke("remove-project", project),
  listProjectProfiles: (id) => invoke("list-project-profiles", id),
  listProjectTools: (id) => invoke("list-project-tools", id),
  resolveProjectDockerfile: (id) => invoke("resolve-project-dockerfile", id),
  listProjectPipelines: (id) => invoke("list-project-pipelines", id),
  listProjectWorkflows: (id) => invoke("list-project-workflows", id),
  listProcessSources: (scope) => invoke("list-process-sources",scope),
  readProcessSource: (scope,source) => invoke("read-process-source",scope,source),
  previewProcess: (scope,request) => invoke("preview-process",scope,request),
  saveProcessGroup: (scope,changes) => invoke("save-process-group",scope,changes),
  listWorkflowSuggestions: (id) => invoke("list-workflow-suggestions", id),
  reportOverviewCloseState: (paths, busy) =>
    invoke("overview-close-state", paths, busy),
  listOverviewDirectory: (scope, path) =>
    invoke("list-overview-directory", scope, path),
  scanOverviewContracts: (scope, directories) =>
    invoke("scan-overview-contracts", scope, directories),
  searchOverviewFiles: (scope, path, query) =>
    invoke("search-overview-files", scope, path, query),
  startOverviewNavigation: (scope, lease) => invoke("start-overview-navigation", scope, lease),
  stopOverviewNavigation: lease => invoke("stop-overview-navigation", lease),
  overviewDefinition: (scope, lease, docs, file, point) => invoke("overview-definition", scope, lease, docs, file, point),
  readOverviewFile: (scope, path) => invoke("read-overview-file", scope, path),
  readOverviewLineBase: (scope, path) => invoke("read-overview-line-base", scope, path),
  readOverviewPage: (scope, path, version, offset, anchor) =>
    invoke("read-overview-page", scope, path, version, offset, anchor),
  searchOverviewFile: (scope, path, version, query, from, direction) =>
    invoke("search-overview-file", scope, path, version, query, from, direction),
  saveOverviewFile: (scope, path, text, version) =>
    invoke("save-overview-file", scope, path, text, version),
  createOverviewEntry: (scope, path, kind, text) =>
    invoke("create-overview-entry", scope, path, kind, text),
  prepareOverviewFileAction: (scope, request) =>
    invoke("prepare-overview-file-action", scope, request),
  executeOverviewFileAction: (token) =>
    invoke("execute-overview-file-action", token),
  revealOverviewEntry: (scope, path) =>
    invoke("reveal-overview-entry", scope, path),
  copyOverviewPaths: (scope, paths, absolute) =>
    invoke("copy-overview-paths", scope, paths, absolute),
  prepareOverviewPaste: (scope, directory) =>
    invoke("prepare-overview-paste", scope, directory),
  executeOverviewPaste: (token, decisions) =>
    invoke("execute-overview-paste", token, decisions),
  copyOverviewEntries: (scope, paths) => invoke("copy-overview-entries", scope, paths),
  pasteOverviewEntries: (scope, directory) => invoke("paste-overview-entries", scope, directory),
  readOverviewSchema: (scope) => invoke("read-overview-schema", scope),
  readOverviewContract: (scope, cell) =>
    invoke("read-overview-contract", scope, cell),
  readProjectDocument: (id, target) =>
    invoke("read-project-document", id, target),
  saveProjectDocument: (id, target, text, version) =>
    invoke("save-project-document", id, target, text, version),
  renameProjectDocument: (id, target, newName, version) =>
    invoke("rename-project-document", id, target, newName, version),
  chooseProject: () => invoke("choose-project"),
  chooseProjectLocation: () => invoke("choose-project-location"),
  createProject: (request) => invoke("create-project", request),
  cancelProjectCreation: (id) => invoke("cancel-project-creation", id),
  onProjectCreation: (callback) => listen("project-creation", callback),
  readProjectSettings: (id) => invoke("read-project-settings", id),
  saveProjectSettings: (id, value, version) =>
    invoke("save-project-settings", id, value, version),
  discover: (id, options) => options === undefined ? invoke("discover", id) : invoke("discover", id, options),
  checkoutBranch: (id) => invoke("checkout-branch", id),
  readTopicTask: (r) => invoke("read-topic-task", r),
  preview: (r) => invoke("preview", r),
  launch: (r) => invoke("launch", r),
  runs: () => invoke("runs"),
  readRunJournal: (id, after) => invoke("run-journal", id, after),
  onRunOutputChanged: (callback) => listen("run-output", callback),
  closeRun: (id) => invoke("close-run", id),
  clearRunHistory: (request) => invoke("clear-run-history", request),
  stopRun: (id) => invoke("stop-run", id),
  listAttachedDashboards:()=>invoke("attached-dashboards"),
  attachDashboard:(scope,url,key)=>invoke("attach-dashboard",scope,url,key),
  cancelDashboardAttach:key=>invoke("cancel-dashboard-attach",key),
  detachDashboard:(scope,id)=>invoke("detach-dashboard",scope,id),
  selectAttachedDashboard:(scope,id)=>invoke("select-attached-dashboard",scope,id),
  refreshDashboard:(id,scope,recover)=>invoke("refresh-dashboard",id,scope,recover),
  onAttachedDashboards:cb=>listen("attached-dashboards",cb),
  onDashboardRefresh:cb=>listen("dashboard-refresh",cb),
  restoreDashboard: (id) => invoke("restore-dashboard", id),
  selectRun: (id) => invoke("select-run", id),
  setDashboardViewport: (bounds) => invoke("set-dashboard-viewport", bounds),
  readSharedEnvironment: () => invoke("read-shared-environment"),
  saveSharedEnvironment: (variables, version) => invoke("save-shared-environment", variables, version),
  syncEnvironmentGroups: groups => invoke("sync-environment-groups", groups),
  listSettings: () => invoke("list-settings"),
  readSettings: (kind, name) => invoke("read-settings", kind, name),
  saveSettings: (kind, name, text, version) =>
    invoke("save-settings", kind, name, text, version),
  onRuns: (callback) => listen("runs", callback),
  onFocusRun: (callback) => listen("focus-run", callback),
  onViewError: (callback) => listen("view-error", callback),
  onDesktopDiagnosticFailure:cb=>listen("desktop-diagnostic-failure",cb),
  getStartupDiagnostic:()=>invoke("assistant-startup-diagnostic"),
  acknowledgeStartupDiagnostic:ref=>invoke("assistant-ack-startup-diagnostic",ref),
};
contextBridge.exposeInMainWorld("goga", api);
