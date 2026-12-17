import { t as tr } from "./i18n";
/** File IO is distinct from CLI snapshots (the host already allows 120s/command). */
export const READ_BUDGETS = {
  listOverviewDirectory: 30000,
  scanOverviewContracts: 30000,
  searchOverviewFiles: 30000,
  readOverviewFile: 30000,
  readOverviewLineBase: 30000,
  readOverviewPage: 30000,
  searchOverviewFile: 300000,
  prepareOverviewFileAction: 30000,
  readOverviewSchema: 120000,
  readOverviewContract: 120000,

  readGitBranches: 30000,
  prepareGitBranch: 30000,
  prepareGitUpdateHandoff: 30000,
  prepareGitSequencerOperation: 30000,
  prepareGitRebaseOperation: 30000,
  prepareGitMergeOperation: 30000,
  prepareGitDiscard: 30000,
  inspectGitDiscardRecovery: 30000,
  prepareGitDiscardRecovery: 30000,
  prepareGitHunk: 30000,
  prepareGitHunkRollback: 30000,
  prepareGitCommit: 30000,
  prepareGitConflictSave: 30000,
  readGitHistoryRefs: 30000,
  readGitHistory: 30000,
  readGitCommit: 30000,
  readGitCommitDiff: 30000,
  readGitSummary: 30000,
  readGitWorkspace: 30000,
  readGitConflict: 30000,
  readGitDiff: 30000,
  readGitDiffBatch: 30000,
  prepareHistoryPrune: 300000,
  listProjectSpecifications: 30000,
  readProjectSpecification: 30000,
  listHistoryYears: 30000,
  listHistoryEntries: 30000,
  listHistoryArtifacts: 30000,
  readHistoryArtifact: 30000,
  contextDeletionRecovery: 30000,
  topicSyncStatus: 30000,
  prepareContextDeletion: 300000,
  listTopicContexts: 30000,
  resolveTopicContext: 300000,
  resolveTopicConflictContext: 30000,
  checkTopicContextReadiness: 300000,
  buildContext: 300000,
  readBuildPlan: 30000,
  listBuildFiles: 30000,
  discover: 300000,
  preview: 300000,
  checkoutBranch: 300000,
  readTopicCatalog: 300000,
  readTopicTable: 300000,
  readTopicOverview: 300000,
  readProjectBranches: 30000,
  readTopicBoard: 300000,
  readTopicDetails: 300000,
  readTopicTask: 300000,
  prepareTopicOperation: 300000,
  prepareTopicRemoval: 300000,
  prepareTopicCloneCleanup: 300000,
  prepareDocumentDeletion: 300000,
  readProjectSettings: 30000,
  readSharedEnvironment: 30000,
  listSettings: 30000,
  readSettings: 30000,
  listProjectTools: 30000,
  listProjectWorkflows: 30000,
  listProjectPipelines: 30000,
  resolveProjectDockerfile: 30000,
  listProjectProfiles: 30000,
  readProjectDocument: 30000,
  listWorkflowSuggestions: 300000,
  listProjects: 30000,
  runs: 30000,
} as const;
export type ReadMethod = keyof typeof READ_BUDGETS;
export const readChannel = (method: ReadMethod) =>
  method.replace(/[A-Z]/g, (c) => "-" + c.toLowerCase());
export const readTimeoutMessage = (budget: number) =>
  tr("host.readTimedOutValue1SCheckTheProjectGogaAnd", { value1: Math.ceil(budget / 1000) });
export const readCancelledMessage = () => tr("host.readCanceledYourDraftWasKept");
/** Physical calls stay counted after timeout until transport really settles.
 * A fresh retry gets its own result; non-cancellable broken transports cannot grow forever. */
export class ReadCoordinator {
  private physical = new Map<string, number>();
  private total = 0;
  run<T>(
    key: string,
    budget: number,
    invoke: () => Promise<T>,
    cancel: () => void,
    signal?: AbortSignal,
  ): Promise<T> {
    if (signal?.aborted) return Promise.reject(Error(readCancelledMessage()));
    if (this.total >= 64 || (this.physical.get(key) ?? 0) >= 2)
      return Promise.reject(
        Error(
          tr("host.waitingForPreviousReadsToFinishNewRequestsAreTemporarily"),
        ),
      );
    this.total++;
    this.physical.set(key, (this.physical.get(key) ?? 0) + 1);
    return new Promise<T>((resolve, reject) => {
      let done = false;
      const finish = (failed: boolean, error: unknown, value?: T) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (failed) reject(error);
        else resolve(value as T);
      };
      const stop = (message: string) => {
        if (done) return;
        finish(true, Error(message));
        try {
          cancel();
        } catch {
          /* cancellation is best effort; result is already invalidated */
        }
      };
      const abort = () => stop(readCancelledMessage());
      const timer = setTimeout(() => stop(readTimeoutMessage(budget)), budget);
      signal?.addEventListener("abort", abort, { once: true });
      let physical: Promise<T>;
      try {
        physical = Promise.resolve(invoke());
      } catch (error) {
        physical = Promise.reject(error);
      }
      physical
        .then(
          (value) => finish(false, null, value),
          (error) => finish(true, error),
        )
        .then(() => {
          this.total--;
          const count = (this.physical.get(key) ?? 1) - 1;
          if (count) this.physical.set(key, count);
          else this.physical.delete(key);
        });
    });
  }
}
