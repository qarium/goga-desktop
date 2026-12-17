import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import type { Project } from "../shared/types";
import {
  createOrganizationStore,
  organizationKey,
} from "./project-organization-preferences";
export function useProjectOrganization(
  projects: readonly Pick<Project, "id">[],
  catalogReady: boolean,
  onSyncError?: (error: unknown) => void,
) {
  const [store] = useState(() =>
    createOrganizationStore(() => window.localStorage),
  );
  const [sharedEnvironmentRevision, setRevision] = useState(0);
  const environmentChanged = useCallback(() => setRevision((n) => n + 1), []);
  const lastMembership = useRef<string | undefined>(undefined);
  const snapshot = useSyncExternalStore(store.subscribe, store.getSnapshot);
  useLayoutEffect(() => {
    store.setCatalog(
      projects.map((p) => p.id),
      catalogReady,
    );
  }, [store, projects, catalogReady]);
  // Only send IDs, never names, order or collapse state. A failed read or
  // cleared preferences are not evidence that the user dissolved a group.
  useLayoutEffect(() => {
    if (!catalogReady || !window.goga?.syncEnvironmentGroups) return;
    const current = store.getSnapshot();
    const groups =
      current.issue || !store.hasRecord()
        ? null
        : current.organization.groups
            .map(({ id, projectIds }) => ({
              id,
              projectIds: [...projectIds].sort(),
            }))
            .sort((a, b) => a.id.localeCompare(b.id));
    const key = JSON.stringify(groups);
    if (key === lastMembership.current) return;
    const initial = lastMembership.current === undefined;
    lastMembership.current = key;
    void window.goga.syncEnvironmentGroups(groups).then(
      () => {
        if (!initial || groups?.length) environmentChanged();
      },
      (error) => {
        if (lastMembership.current === key) lastMembership.current = undefined;
        environmentChanged();
        onSyncError?.(error);
      },
    );
  }, [catalogReady, snapshot, store, onSyncError, environmentChanged]);
  useEffect(() => {
    function changed(e: StorageEvent) {
      if (e.key === organizationKey || e.key === null) store.reload();
    }
    window.addEventListener("storage", changed);
    return () => window.removeEventListener("storage", changed);
  }, [store]);
  return {
    ...snapshot,
    environmentGroups:
      catalogReady && !snapshot.issue && store.hasRecord()
        ? snapshot.organization.groups
        : undefined,
    sharedEnvironmentRevision,
    environmentChanged,
    ready: catalogReady,
    dispatch: store.dispatch,
    retry: store.retry,
    recover: store.recover,
  };
}
export type ProjectOrganizationController = ReturnType<
  typeof useProjectOrganization
>;
