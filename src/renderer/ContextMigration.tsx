import { t as trAssist } from "../shared/i18n";
import { contextRef } from "./topic-context";
import { FailureHelp } from "./assistant/FailureHelp";
import { t as msg } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { useEffect, useRef, useState } from "react";
import type { TopicContextRef, WorktreeRecord } from "../shared/worktrees";
import { TopicModal } from "./TopicsCommon";
/** Migration is an explicit new owned clone, never conversion or removal. */
export function ContextMigration({
  record,
  onMigrated,
}: {
  record: WorktreeRecord;
  onMigrated: (record: WorktreeRecord) => void;
}) {
  useLocale();
  const [confirm, setConfirm] = useState(false),
    [busy, setBusy] = useState(false),
    [failure, setFailure] = useState<{ owner: TopicContextRef; message: string; occurrenceId: string }>();
  const flight = useRef(false),
    mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  async function migrate() {
    if (flight.current || !confirm) return;
    flight.current = true;
    setBusy(true);
    setFailure(undefined);
    const owner = contextRef(record);
    try {
      const next = await window.goga.migrateTopicContext({
        projectId: record.projectId,
        year: record.year,
        topic: record.topic,
        branch: record.branch,
      });
      if (!mounted.current) return;
      if (next.storageKind !== "clone" || next.state !== "ready")
        throw Error(
          msg("workspace.theStandaloneCloneIsNotReadyThePreviousWorkingCopy"),
        );
      setConfirm(false);
      onMigrated(next);
    } catch (e) {
      if (mounted.current) setFailure({ owner, message: e instanceof Error ? e.message : String(e),
        occurrenceId: crypto.randomUUID() });
    } finally {
      flight.current = false;
      if (mounted.current) setBusy(false);
    }
  }
  return (
    <section
      className="context-compatibility"
      aria-label={msg("workspace.workingCopyCompatibility")}
    >
      <p className="topic-warning">{msg("workspace.thisIsALegacyLinkedWorktreeHistoryIsAvailableBut")}</p>
      <button
        type="button"
        disabled={busy || typeof window.goga.migrateTopicContext !== "function"}
        onClick={() => setConfirm(true)}
      >{msg("workspace.createStandaloneClone")}</button>
      {confirm && (
        <TopicModal
          title={msg("workspace.createASeparateStandaloneClone")}
          busy={busy}
          onClose={() => setConfirm(false)}
        >
          <p>{msg("workspace.aSeparateStandaloneCloneWillBeCreatedForTopic")}{record.topic}{msg("workspace.theOldLinkedWorktreeWillNotBeConvertedOrDeleted")}</p>
          <p className="hint">{msg("workspace.thePreviousContextAndDraftsWillBeKeptIfAn")}</p>
          {failure && (
            <p className="error" role="alert">
              {failure.message}<FailureHelp owner={failure.owner} occurrenceId={failure.occurrenceId}
                diagnosticOperation="topic.copy.migrate" action={trAssist("assistantErrors.migrateTopic")} error={failure.message}/>
            </p>
          )}
          <div className="form-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirm(false)}
            >{msg("workspace.cancel")}</button>
            <button
              type="button"
              className="primary"
              disabled={busy}
              onClick={() => void migrate()}
            >{msg("workspace.confirmCloneCreation")}</button>
          </div>
        </TopicModal>
      )}
    </section>
  );
}
