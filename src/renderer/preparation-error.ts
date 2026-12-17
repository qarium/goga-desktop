import { DOCUMENT_SAVE_CONFLICT_PREFIX } from "../shared/project-documents";
import { t as tr } from "../shared/i18n";

/** An editor-side rename precondition, before a write has been requested. */
export class DocumentRenameNotReady extends Error {}
/** Strip only Electron's known transport wrapper, never a meaningful host reason. */
export function preparationErrorMessage(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.replace(
    /^Error invoking remote method 'goga:(?:clear-run-history|attach-dashboard|attached-dashboards|cancel-dashboard-attach|select-attached-dashboard|detach-dashboard|refresh-dashboard|restore-dashboard|terminal-presets|terminal-request|create-project|cancel-project-creation|choose-project-location|remove-project|choose-project|repeat-pipeline|launch|save-project-settings|save-project-document|save-process-group|rename-project-document|save-overview-file|read-overview-file|prepare-git-hunk|prepare-git-hunk-rollback|execute-git-commit|execute-git-discard|save-settings|read-request|read-overview-schema|read-overview-contract|ensure-topic-context|resolve-topic-context|check-topic-context-readiness|create-topic-context|copy-overview-entries|paste-overview-entries|copy-overview-paths|copy-topic-context-path|copy-project-path|prepare-overview-paste|execute-overview-paste)': (?:Error: )?/,
    "",
  );
}

/** Save failures never clear source text, its baseline or editor history. */
export function documentSaveErrorMessage(error: unknown): string {
  const reason = preparationErrorMessage(error);
  // The marker survives Electron's remote Error serialization. Preserve older
  // messages from journals or mixed-version hosts without rewriting their text.
  if (reason.startsWith(DOCUMENT_SAVE_CONFLICT_PREFIX)) {
    return tr("topics.reasonYourDraftIsStillInTheEditor", { reason: tr("host.saveConflictTheFileChangedAfterItWasOpenedThe") });
  }
  return reason;
}
