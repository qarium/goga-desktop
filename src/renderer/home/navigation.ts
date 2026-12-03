import { t as msg } from "../../shared/i18n";
import type { Project } from "../../shared/types";
import {
  worktreeRecordSchema,
  type WorktreeRecord,
  type TopicContextRef,
} from "../../shared/worktrees";
import { contextKey, contextRef } from "../topic-context";
import type { WorkspaceAddress } from "./types";
/** Resolve only the captured working copy and revision; never replace it by a newer owner. */
export async function resolveExactTopicOwner(
  project: Project,
  ref: TopicContextRef,
  resolve: (ref: TopicContextRef) => Promise<WorktreeRecord>,
): Promise<WorktreeRecord> {
  if (ref.projectId !== project.id)
    throw Error(msg("shell.theWorkingCopyBelongsToADifferentProject"));
  return exactRecord(project, ref, await resolve(ref));
}

/** A detached rebase is admitted only by the dedicated, read-only host check. */
export async function resolveExactConflictOwner(
  project: Project,
  ref: TopicContextRef,
  resolve: (
    ref: TopicContextRef,
  ) => Promise<{ record: WorktreeRecord; operation: "merge" | "rebase" }>,
): Promise<WorktreeRecord> {
  if (ref.projectId !== project.id)
    throw Error(msg("shell.theWorkingCopyBelongsToADifferentProject"));
  const { record, operation } = await resolve(ref);
  if (operation !== "merge" && operation !== "rebase")
    throw Error(
      msg("shell.theWorkingCopyIsUnavailableTheOriginalFolderWasNot"),
    );
  return exactRecord(project, ref, record, operation === "rebase");
}

function exactRecord(
  project: Project,
  ref: TopicContextRef,
  value: WorktreeRecord,
  detachedRebase = false,
) {
  const row = worktreeRecordSchema.parse(value);
  if (
    contextKey(row) !== contextKey(ref) ||
    row.revision !== ref.revision ||
    row.projectPath !== project.path ||
    (detachedRebase
      ? row.state !== "conflict" || row.reason !== "branch"
      : row.state !== "ready") ||
    row.ownership !== "managed" ||
    row.storageKind !== "clone" ||
    row.compatibility === "legacy-linked" ||
    row.deletedAt ||
    row.preparation
  )
    throw Error(
      msg("shell.theWorkingCopyIsUnavailableTheOriginalFolderWasNot"),
    );
  return row;
}
/** An address saved for display is not permission to adopt another checkout. */
export async function resolveHomeOwner(
  project: Project,
  owner: WorkspaceAddress,
  resolve: (ref: TopicContextRef) => Promise<WorktreeRecord>,
  list: (id: string) => Promise<WorktreeRecord[]>,
  stillCurrent = () => true,
): Promise<WorktreeRecord | null> {
  if (owner.kind === "primary") {
    if (owner.projectId !== project.id)
      throw Error(msg("shell.theProjectForThisCardIsUnavailable"));
    return null;
  }
  const ref = owner.ref;
  if (ref.projectId !== project.id)
    throw Error(msg("shell.theWorkingCopyBelongsToADifferentProject"));
  try {
    return await resolveExactTopicOwner(project, ref, resolve);
  } catch (error) {
    if (!stillCurrent()) throw error;
    // Only explicit navigation may refresh a stale address, never the Home render.
    const same = (await list(project.id)).filter(
      (r) => contextKey(r) === contextKey(ref) && !r.deletedAt,
    );
    if (
      !stillCurrent() ||
      same.length !== 1 ||
      same[0].revision === ref.revision
    )
      throw error;
    const next = contextRef(same[0]);
    return resolveExactTopicOwner(project, next, resolve);
  }
}
