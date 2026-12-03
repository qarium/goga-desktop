import { t as msg } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { useEffect, useRef, useState } from "react";
import type { Project } from "../shared/types";
import type {
  HistoryPrunePreview,
  HistoryPruneResult,
} from "../shared/history";
import { readWithSignal } from "./read-request";
import { LoadingState } from "./LoadingBoundary";
import { TopicModal } from "./TopicsCommon";

import {FailureHelp} from "./assistant/FailureHelp";
export function HistoryPrune(props: HistoryPruneProps) {
  return <HistoryPruneOwner key={JSON.stringify([props.project.id, props.year])} {...props}/>;
}
type HistoryPruneProps = {
  project: Project;
  year: string;
  onClose(): void;
  onChanged(): void;
};
function HistoryPruneOwner({
  project,
  year,
  onClose,
  onChanged,
}: HistoryPruneProps) {
  useLocale();
  const [preview, setPreview] = useState<HistoryPrunePreview>();
  const [result, setResult] = useState<HistoryPruneResult>();
  const [pending, setPending] = useState(true);
  const live = useRef(true),
    applying = useRef(false);
  useEffect(() => {
    live.current = true;
    let current = true;
    const abort = new AbortController();
    readWithSignal(abort.signal, "prepareHistoryPrune", project.id, year)
      .then((p) => {
        if (current) {
          if (p.projectId !== project.id || p.year !== year)
            throw Error(msg("project.thePreviewBelongsToAnotherProjectOrYear"));
          setPreview(p);
        }
      })
      .catch((e) => {
        if (current)
          setResult({
            status: "error",
            changed: false,
            error: e.message,
            log: e.message,
          });
      })
      .finally(() => {
        if (current) setPending(false);
      });
    return () => {
      current = false;
      live.current = false;
      abort.abort();
    };
  }, [project.id, year]);
  const confirm = async () => {
    if (!preview?.token || applying.current || pending || result) return;
    applying.current = true;
    setPending(true);
    try {
      const r = await window.goga.pruneHistory(project.id, preview.token);
      // Writes cannot be cancelled on navigation. Always invalidate their original catalog.
      if (r.changed) onChanged();
      if (live.current) setResult(r);
    } catch (e) {
      onChanged();
      const message = e instanceof Error ? e.message : String(e);
      if (live.current)
        setResult({
          status: "error",
          changed: true,
          error: message,
          log: message,
        });
    } finally {
      if (live.current) setPending(false);
    }
  };
  const error = result?.error || preview?.error;
  return (
    <TopicModal
      title={msg("project.clearHistory", { year: String(year) })}
      className="history-prune-dialog"
      busy={applying.current && pending}
      onClose={onClose}
    >
      <p className="context-path">
        {project.name}{msg("project.noTopicGogaHistory")}{year}
      </p>
      {pending ? (
        <LoadingState
          label={
            applying.current
              ? msg("project.clearingHistory")
              : msg("project.preparingPreview")
          }
        />
      ) : (
        <>
          {error ? (
            <p className="error" role="alert">
              {error}<FailureHelp owner={project.id} diagnosticOperation="project.history.prune" action={msg("project.clearHistory",{year:String(year)})} error={error} log={result?.log}/>
            </p>
          ) : result?.status === "ok" ? (
            <h3>{msg("project.historyCleared")}</h3>
          ) : preview?.entries.length ? (
            <>
              <p>{msg("project.entriesWithoutAMatchingLocalOrRemoteTrackingBranchWill")}</p>
              <ul className="history-prune-entries">
                {preview.entries.map((entry) => (
                  <li key={entry}>{entry}</li>
                ))}
              </ul>
              <p className="history-prune-warning">{msg("project.theseEntriesAndTheirArtifactsWillBePermanentlyDeletedNot")}</p>
              <p className="hint">{msg("project.thisUsesLocalBranchInformationWithoutContactingTheRemoteDo")}</p>
            </>
          ) : (
            <>
              <h3>{msg("project.noEntriesToClear")}</h3>
              <p>{msg("project.everyEntryHasAMatchingBranchNothingWasDeleted")}</p>
            </>
          )}
          {(result?.log || preview?.log) && (
            <details open={!!error}>
              <summary>{msg("project.operationLog")}</summary>
              <pre className="history-prune-log">
                {[preview?.log, result?.log].filter(Boolean).join("\n")}
              </pre>
            </details>
          )}
        </>
      )}
      {!pending &&
        !result &&
        preview?.status === "ready" &&
        !!preview.token && (
          <div className="form-actions">
            <button type="button" autoFocus onClick={onClose}>{msg("project.cancel")}</button>
            <button
              type="button"
              className="danger"
              onClick={() => void confirm()}
            >{msg("project.deleteEntries")}</button>
          </div>
        )}
    </TopicModal>
  );
}
