import type { ScopeRef } from "../../shared/context";
import { projectWorkflowAliasKey } from "../../shared/project-documents";
import { isOverviewPath } from "../../shared/project-overview";
import { topicContextRefSchema, type TopicContextRef } from "../../shared/worktrees";

type Reservation = { owner: string; paths: readonly string[] };
const ownerKey = ({ projectId, contextId }: TopicContextRef) =>
  JSON.stringify([projectId, contextId]);
const alias = projectWorkflowAliasKey;
const overlapsPath = (a: string, b: string) =>
  a === "" || b === "" || a === b || a.startsWith(b + "/") || b.startsWith(a + "/");
const overlaps = (a: Reservation, b: Reservation) =>
  a.owner === b.owner && a.paths.some(x => b.paths.some(y => overlapsPath(x, y)));
function hasOverlap(reservations: Iterable<Reservation>, wanted: Reservation): boolean {
  for (const item of reservations) if (overlaps(wanted, item)) return true;
  return false;
}

const noAction = () => {};

export class OpenCodeEditorLeaseUnavailable extends Error {
  constructor() {
    super("OpenCode editor lease is unavailable");
    this.name = "OpenCodeEditorLeaseUnavailable";
  }
}

/** A renderer-local building block, NOT a host authorization by itself.
 * All draft/file mutation entry points for an eligible target must acquire a
 * permit before beginning, and the host must tie publication to this shell
 * document's lifetime. Do not enable real publication without both bindings.
 */
export function createOpenCodeEditorLeaseGate() {
  const active = new Set<Reservation>();
  const editorMutations = new Set<Reservation>();

  return {
    isLocked(scope: ScopeRef, path: string): boolean {
      if (typeof scope === "string" || !active.size) return false;
      if (!isOverviewPath(path, true)) return true;
      const wanted = { owner: ownerKey(scope), paths: [alias(path)] };
      return hasOverlap(active, wanted);
    },

    /** For a rename, reserve both paths. For a directory command, reserve the
     * directory ("" reserves the whole workspace). Call release in finally,
     * after the operation actually completes, not on a UI dismissal. */
    beginEditorMutation(scope: ScopeRef, paths: readonly string[]): (() => void) | null {
      if (typeof scope === "string") return noAction;
      if (!paths.length || paths.some(path => !isOverviewPath(path, true))) return null;
      const wanted = { owner: ownerKey(scope), paths: [...new Set(paths.map(alias))] };
      if (hasOverlap(active, wanted)) return null;
      editorMutations.add(wanted);
      return () => { editorMutations.delete(wanted); };
    },

    /** isClean reads the live renderer stores synchronously after exclusion.
     * publish is one trusted IPC with an actual final settlement: no polling,
     * timeout, or fire-and-forget may release this lease early. */
    async withPublication<T>(
      input: unknown,
      path: string,
      isClean: () => boolean,
      publish: () => Promise<T>,
    ): Promise<T> {
      const scope = topicContextRefSchema.safeParse(input);
      if (!scope.success || !isOverviewPath(path)) throw new OpenCodeEditorLeaseUnavailable();
      const wanted = { owner: ownerKey(scope.data), paths: [alias(path)] };
      if (hasOverlap(active, wanted) ||
          hasOverlap(editorMutations, wanted))
        throw new OpenCodeEditorLeaseUnavailable();
      active.add(wanted);
      try {
        if (isClean() !== true) throw new OpenCodeEditorLeaseUnavailable();
        return await publish();
      } finally {
        active.delete(wanted);
      }
    },
  };
}
