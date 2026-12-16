import { useLayoutEffect, useMemo, useRef, useState } from "react";
import type { AssistantConnection } from "../../shared/assistant";

// Store only a connection ID in this Desktop profile. The host remains the
// authority for available connections and for the contents of each chat.
export function useWorkspaceConnection(scope: string, rows: AssistantConnection[] | null, open: boolean) {
  const storageKey = "goga.desktop.assistantConnection.v1:" + scope;
  const saved = useMemo(() => {
    try { return window.localStorage.getItem(storageKey); } catch { return null; }
  }, [storageKey]);
  const [session, setSession] = useState<ReadonlyMap<string, string>>(() => new Map());
  const last = useRef("");
  // On the very first visit keep the previous picker behavior. After the
  // chat opens, this workspace has its own selection even without a click.
  const wanted = session.get(scope) ?? saved ?? last.current;
  const id = rows?.find(row => row.id === wanted)?.id ?? rows?.[0]?.id ?? "";

  function select(value: string) {
    setSession(current => current.get(scope) === value ? current : new Map(current).set(scope, value));
  }
  useLayoutEffect(() => {
    if (!open || !id) return; // A locked/empty/loading list must not erase the preference.
    last.current = id;
    setSession(current => current.get(scope) === id ? current : new Map(current).set(scope, id));
    try {
      if (window.localStorage.getItem(storageKey) !== id) window.localStorage.setItem(storageKey, id);
    } catch { /* Keep using this mount's selections if storage is unavailable. */ }
  }, [open, id, scope, storageKey]);
  return [id, select] as const;
}
