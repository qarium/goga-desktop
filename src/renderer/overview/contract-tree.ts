import { useEffect, useMemo, useState } from "react";
import type { ScopeRef } from "../../shared/context";
import { CONTRACT_DIRECTORY_BATCH_SIZE, type OverviewDirectory, type OverviewEntry } from "../../shared/project-overview";
import type { createOverviewTransport } from "./transport";

type Directories = Record<string, OverviewDirectory>;
const empty: Directories = Object.create(null);
const noRows = { directories: empty, loading: true, partial: false, error: "" };

// Only confirmed matches and their ancestors enter the displayed tree. Build
// listings incrementally; walking thousands of unrelated folders costs no UI renders.
function projection(base: string) {
  const children = new Map<string, Map<string, OverviewEntry>>();
  let directories = empty;
  return (entries: OverviewEntry[]) => {
    if (!entries.length) return directories;
    const changed = new Set<string>();
    for (let entry of entries) {
      while (entry.path !== base) {
        const cut = entry.path.lastIndexOf("/");
        const parent = cut < 0 ? "" : entry.path.slice(0, cut);
        let rows = children.get(parent);
        if (!rows) children.set(parent, rows = new Map());
        if (rows.has(entry.path)) break;
        rows.set(entry.path, entry);
        changed.add(parent);
        if (parent === base || !parent) break;
        entry = { path: parent, name: parent.slice(parent.lastIndexOf("/") + 1), kind: "directory" };
      }
    }
    directories = Object.assign(Object.create(null), directories);
    for (const path of changed) {
      const entries = [...children.get(path)!.values()].sort((a, b) =>
        Number(b.kind === "directory") - Number(a.kind === "directory") || a.name.localeCompare(b.name));
      directories[path] = { path, entries, truncated: false };
    }
    return directories;
  };
}

export function useContractTree(
  transport: ReturnType<typeof createOverviewTransport>, scope: ScopeRef, directory: string,
  enabled: boolean, revision: number, createdRevision?: number,
) {
  const ticket = useMemo(() => ({}), [transport, JSON.stringify(scope), directory, enabled, revision, createdRevision]);
  const [state, setState] = useState<(typeof noRows & { ticket: object }) | null>(null);
  useEffect(() => {
    if (!enabled) { setState(null); return; }
    let live = true;
    const append = projection(directory);
    const todo = [directory];
    let directories = empty, partial = false;
    const scan = async () => {
      try {
        // A rolling breadth-first queue, not recursive per-row renderer requests.
        for (let offset = 0; offset < todo.length;) {
          const batch = todo.slice(offset, offset + CONTRACT_DIRECTORY_BATCH_SIZE);
          offset += batch.length;
          const result = await transport.api.scanOverviewContracts(scope, batch);
          if (!live) return;
          for (const p of result.directories) todo.push(p);
          partial ||= result.partial;
          if (result.entries.length) {
            directories = append(result.entries);
            setState({ticket, directories, partial, loading: true, error: ""});
          }
          if (offset > 1024) { todo.splice(0, offset); offset = 0; }
        }
        setState({ticket, directories, partial, loading: false, error: ""});
      } catch (error) {
        if (live) setState({ticket, directories, partial: true, loading: false,
          error: error instanceof Error ? error.message : String(error)});
      }
    };
    void scan();
    return () => { live = false; transport.cancel("contracts-tree"); };
  }, [ticket]);
  return state?.ticket === ticket ? state : noRows;
}

export function searchContractTree(directories: Directories, query: string) {
  const needle = query.trim().toLocaleLowerCase();
  if (!needle) return null;
  const entries: OverviewEntry[] = [];
  for (const folder of Object.values(directories)) {
    for (const row of folder.entries) {
      if (!row.name.toLocaleLowerCase().includes(needle)) continue;
      // Match the ordinary results panel's rendering budget. The tree retains all hits.
      if (entries.length === 2048) return { entries, truncated: true };
      entries.push(row);
    }
  }
  return { entries, truncated: false };
}
