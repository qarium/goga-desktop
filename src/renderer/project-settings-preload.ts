import { useEffect, useMemo } from "react";
import type { ScopeRef } from "../shared/context";
import type { ProjectDockerfile } from "../shared/project-documents";
import { useReadScope } from "./read-request";
import {
  documentScopeId,
  type DocumentSource,
  type SettingsDocuments,
} from "./settings-documents";

// Share an in-flight read, including rapid tab switches. Once the first visit
// has used the result, reopening, refreshing or retrying must check disk again.
export type FirstRead<T> = () => { request: Promise<T>; value?: T } | undefined;
function firstRead<T>() {
  let take: FirstRead<T> | undefined;
  return {
    start(request: Promise<T>) {
      let used = false,
        settled = false;
      let value: T | undefined;
      request.then(
        (result) => {
          value = result;
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      take = () => {
        if (used && settled) return;
        used = true;
        return { request, value };
      };
    },
    take: () => take?.(),
  };
}

export interface ProjectSettingsPreload {
  image?: FirstRead<ProjectDockerfile>;
  years?: FirstRead<string[]>;
}

export function useProjectSettingsPreload(
  store: SettingsDocuments,
  scope: ScopeRef,
  active: boolean,
  tab: string,
  configRevision: number,
  launchRevision: number,
) {
  const key = documentScopeId(scope);
  const read = useReadScope(JSON.stringify([key, active, configRevision]));
  const readImage = useReadScope(
    JSON.stringify([key, active, configRevision, launchRevision]),
  );
  const years = useMemo(firstRead<string[]>, [read, store]);
  const image = useMemo(firstRead<ProjectDockerfile>, [readImage, store]);
  const project =
    typeof scope === "string"
      ? { projectId: scope }
      : { projectId: scope.projectId, context: scope };
  function warmFile(source: DocumentSource) {
    // open() already joins pending reads and preserves loaded drafts. Only
    // the visible Retry button may start another attempt after a file error.
    if (!store.get(source).error) void store.open(source);
  }
  // Sample the selected tab on entry, not on each switch. The visible tab
  // already owns its foreground request; never mount a hidden editor.
  useEffect(() => {
    if (!active) return;
    if (tab !== "config")
      warmFile({ scope: "project", ...project, target: { kind: "config" } });
    if (tab !== "history") years.start(read("listHistoryYears", scope));
  }, [years]);
  useEffect(() => {
    if (!active || tab === "image") return;
    let current = true;
    const request = readImage("resolveProjectDockerfile", scope);
    image.start(request);
    request.then(
      (metadata) => {
        if (!current || store.projectConfigRevision(scope) !== configRevision)
          return;
        // Only the foreground path check may replace a previous selection.
        const old = store.dockerfile(scope);
        if (
          old &&
          (old.relativePath !== metadata.relativePath ||
            old.configured !== metadata.configured)
        )
          return;
        if (!old) store.selectDockerfile(scope, metadata);
        warmFile({
          scope: "project",
          ...project,
          target: { kind: "dockerfile", path: metadata.relativePath },
        });
      },
      () => {},
    );
    return () => {
      current = false;
    };
  }, [image]);
  return { image: image.take, years: years.take };
}
