import { FailureHelp } from "./assistant/FailureHelp";
import { t as msg } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { useViewActive } from "./RetainedViews";
import { useEffect, useLayoutEffect, useState, useSyncExternalStore } from "react";
import type { Project } from "../shared/types";
import type { TopicContextRef } from "../shared/worktrees";
import type { ProjectDockerfile as Metadata } from "../shared/project-documents";
import { contextRef } from "./topic-context";
import {
  documentScopeId,
  type DocumentSource,
  type SettingsDocuments,
} from "./settings-documents";
import { useReadScope } from "./read-request";
import { LoadingBoundary } from "./LoadingBoundary";
import { SettingsDocument } from "./SettingsDocument";
import type { FirstRead } from "./project-settings-preload";
export function ProjectDockerfile({
  project,
  owner,
  store,
  firstPath,
}: {
  project: Project;
  owner?: TopicContextRef;
  store: SettingsDocuments;
  firstPath?: FirstRead<Metadata>;
}) {
  useLocale();
  const viewActive = useViewActive();
  const scope = owner ? contextRef(owner) : project.id,
    key = documentScopeId(scope);
  const active = useSyncExternalStore(store.subscribe, () =>
    store.dockerfile(scope),
  );
  const revision = useSyncExternalStore(store.subscribe, () =>
    store.projectRevision(scope),
  );
  // Retain the visible source during rechecks; settled/loadKey still gates writes.
  const [metadataState, setLatest] = useState<{
    revision: number;
    loadKey: string;
    key: string;
    value: Metadata;
  }>();
  const metadataLoaded = metadataState?.key === key;
  const latest = metadataLoaded ? metadataState.value : undefined;
  const [attempt, setAttempt] = useState(0);
  const loadKey = JSON.stringify([key, revision, attempt]);
  const [settled, setSettled] = useState("");
  const [error, setError] = useState(""),
    [pending, setPending] = useState(true);
  const read = useReadScope(loadKey);
  const sourceFor = (metadata: Metadata): DocumentSource => ({
    scope: "project",
    projectId: project.id,
    ...(owner ? { context: contextRef(owner) } : {}),
    target: { kind: "dockerfile", path: metadata.relativePath },
  });
  useEffect(() => {
    if (!viewActive) return;
    let current = true;
    setPending(true);
    setError("");
    const apply = (metadata: Metadata) => {
      if (!current) return;
      setLatest({ loadKey, revision, key, value: metadata });
      setSettled(loadKey);
      setPending(false);
    };
    const initial = firstPath?.();
    if (initial?.value) apply(initial.value);
    else (initial?.request ?? read("resolveProjectDockerfile", scope)).then(
      apply,
      (error) => {
        if (current) {
          setPending(false);
          setSettled(loadKey);
          setError(error instanceof Error ? error.message : String(error));
        }
      },
    );
    return () => {
      current = false;
    };
  }, [key, revision, attempt, viewActive]);
  const refreshing = pending || settled !== loadKey;
  const postSaveRefresh =
    viewActive &&
    refreshing &&
    !error &&
    metadataLoaded &&
    metadataState.loadKey === settled &&
    store.onlyDocumentSavesSince(scope, metadataState.revision);
  const stale =
    !!active &&
    !!latest &&
    (active.relativePath !== latest.relativePath ||
      active.configured !== latest.configured);
  const draft = useSyncExternalStore(store.subscribe, () =>
    active ? store.get(sourceFor(active)) : undefined,
  );
  // A config save can overtake a background read of the old path. Revisit
  // selection when that read drains, never turning a clean snapshot into a
  // draft conflict or discarding an edit that arrived in the meantime.
  useLayoutEffect(() => {
    if (!viewActive || !latest || refreshing || error || (active && !stale)) return;
    if (active) {
      const old = sourceFor(active);
      const previous = store.get(old);
      if (previous.busy || (previous.document && previous.text !== previous.document.text)) return;
      store.discard(old);
      // The fingerprint may change even when the configured path is identical.
      void store.open(sourceFor(latest));
    }
    store.selectDockerfile(scope, latest);
  }, [viewActive, latest, refreshing, error, active, stale, draft?.busy, store, key]);
  const waitingForOldRead = stale && !!draft?.busy && !draft.document && !error;
  return (
    <LoadingBoundary
      pending={(refreshing && !metadataLoaded) || waitingForOldRead}
      label={msg("project.checkingDockerfilePath")}
    >
      {error && (
        <>
          <p className="error" role="alert">{error}<FailureHelp owner={scope} diagnosticOperation="file.read" action="Dockerfile" error={error}/></p>
          <button onClick={() => setAttempt((value) => value + 1)}>{msg("project.retryLoading")}</button>
        </>
      )}
      {stale && !waitingForOldRead && (
        <div role="alert">
          <p>{msg("project.theDockerfileConfigurationChangedYourOldDraftWasKeptAnd")}</p>
          <button
            disabled={draft?.busy || refreshing || !!error}
            onClick={() => {
              if (draft?.busy || refreshing || error || !active || !latest)
                return;
              store.discard(sourceFor(active));
              store.selectDockerfile(scope, latest!);
              void store.open(sourceFor(latest!));
            }}
          >{msg("project.discardDraftAndOpenCurrentFile")}</button>
        </div>
      )}
      {active && (
        <SettingsDocument
          key={active.relativePath}          store={store}
          source={sourceFor(active)}
          path={active.relativePath}
          title={msg("project.image")}
          saveDisabled={refreshing || stale || !!error}
          postSaveRefresh={postSaveRefresh && !stale}
          description={
            active.configured
              ? msg("project.dockerfileForTheSelectedContextSaveToCreateAMissing")
              : msg("project.noDockerfilePathIsConfiguredOpenAnExistingFileOr")
          }
        />
      )}
    </LoadingBoundary>
  );
}
