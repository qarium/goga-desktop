import {
  useCallback,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { t } from "../../shared/i18n";
import type { ProjectDocument } from "../../shared/project-documents";
import type { ScopeRef } from "../../shared/context";
import type { ProcessSource } from "../../shared/processes";
import { documentScopeId, type DocumentDraft, type SettingsDocuments } from "../settings-documents";
import {
  sourceId,
  sourceOf,
  type DocumentKind,
} from "./ProcessesWorkspaceModel";
const asError = (e: unknown) => (e instanceof Error ? e.message : String(e));
export function useProcessDocument(
  kind: DocumentKind,
  file: ProcessSource | undefined,
  scope: ScopeRef,
  store: SettingsDocuments,
  active: boolean,
  revision: number,
) {
  const local =
    file?.origin === "project" && file.editable
      ? sourceOf(scope, kind, file.name)
      : undefined;
  const id = file
    ? JSON.stringify([documentScopeId(scope), kind, sourceId(file)])
    : "";
  const entry = useSyncExternalStore(store.subscribe, () =>
    local ? store.get(local) : null,
  );
  const [observed, setObserved] = useState<{
    id: string;
    external?: ProjectDocument;
    notice?: string;
  }>();
  const [refreshRequest, requestRefresh] = useState(0);
  const report = useCallback(
    (external?: ProjectDocument, notice?: string) =>
      setObserved((prev) =>
        prev?.id === id &&
        prev?.external?.version === external?.version &&
        prev?.notice === notice
          ? prev
          : { id, external, notice },
      ),
    [id],
  );
  // Use the same baseline and CAS as the regular file editor. Poll only the
  // selected sources in a visible view (also on focus); never overwrite a draft.
  const busy = useRef(false);
  const inspectNow = useRef<(() => Promise<void>) | null>(null);
  useEffect(() => {
    if (!file || !active) return;
    let alive = true,
      checking = false;
    const api = window.goga;
    const inspect = async () => {
      if (!alive || checking || document.visibilityState === "hidden") return;
      const before = local ? store.get(local) : null;
      if (before && (before.busy || (!before.document && !before.error)))
        return;
      checking = true;
      try {
        const disk = await api.readProcessSource(scope, {
          name: file.name,
          origin: file.origin,
          kind,
        });
        if (!alive) return;
        if (!local) {
          if (!disk.exists) throw Error(t("workspace.theFileNoLongerExistsOnDisk"));
          report(disk);
          return;
        }
        const current = store.get(local);
        if (current !== before || current.busy) return;
        if (current.document?.version === disk.version) {
          report();
          return;
        }
        if (
          current.document &&
          !current.memoryOnly &&
          current.text === current.document.text &&
          disk.exists
        ) {
          await store.reload(local, current);
          if (alive) report();
          return;
        }
        report(disk);
      } catch (e) {
        if (alive) {
          const notice = asError(e);
          // A failed library read should leave the last readable source on screen.
          setObserved(prev => ({id, external: prev?.id === id ? prev.external : undefined, notice}));
        }
      } finally {
        checking = false;
      }
    };
    inspectNow.current = inspect;
    if (local)
      void store.open(local).then(() => {
        if (alive && !store.get(local).memoryOnly) void inspect();
      });
    else void inspect();
    const timer = window.setInterval(inspect, 4000);
    window.addEventListener("focus", inspect);
    document.addEventListener("visibilitychange", inspect);
    return () => {
      alive = false;
      inspectNow.current = null;
      clearInterval(timer);
      window.removeEventListener("focus", inspect);
      document.removeEventListener("visibilitychange", inspect);
    };
  }, [id, active, revision, refreshRequest, store, report]);
  const snapshot = observed?.id === id ? observed : undefined;
  const disk = snapshot?.external;
  const conflict = !!(
    local &&
    entry?.document &&
    disk &&
    disk.version !== entry.document.version
  );
  const readOnly =
    !!file &&
    (!local || !!entry?.busy || (!!local && store.isPublicationLocked(local)));
  const boundDocument = local ? entry?.document : disk;
  const value =
    !file || !boundDocument
      ? undefined
      : {
          name: file.name,
          path: file.path,
          text: local ? entry!.text : boundDocument.text,
          readOnly,
        };
  const reload = async (reapply: boolean) => {
    if (
      !local ||
      !entry ||
      !conflict ||
      busy.current ||
      store.get(local) !== entry ||
      !disk?.exists ||
      entry.memoryOnly
    )
      return;
    if (store.reconcileProcessDocument(local, entry, disk, reapply)) report();
  };
  async function refresh(confirmed?: DocumentDraft) {
    if (!file || !active) return;
    if (!local) {
      // Start a new read for this source only. The effect retires any older response.
      requestRefresh(n => n + 1);
      return;
    }
    const current = store.get(local);
    if (current !== entry || current.memoryOnly || current.busy || current.deletion ||
        store.isPublicationLocked(local) || store.processGroupTargets(local).length > 1) return;
    if (current.document) await store.reload(local, confirmed);
    else await store.open(local);
    const result = store.get(local);
    if (result.document && !result.error && !result.reloadError && result.text === result.document.text)
      setObserved(prev => prev === snapshot ? undefined : prev);
  }
  return {
    refresh,
    inspect: () => { void inspectNow.current?.(); },
    file,
    value,
    local,
    entry,
    disk,
    conflict,
    reload,
    error: entry?.error || entry?.reloadError || snapshot?.notice || "",
    dirty:
      !!entry?.document &&
      (entry.memoryOnly || entry.text !== entry.document.text),
    canEdit: () =>
      !!local &&
      !store.isPublicationLocked(local) &&
      !store.get(local).busy &&
      !store.get(local).deletion,
  };
}
export type BoundDocument = ReturnType<typeof useProcessDocument>;
