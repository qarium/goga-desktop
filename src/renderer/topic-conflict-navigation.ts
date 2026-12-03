import {
  topicRepositoryConflictSchema,
  type TopicRepositoryConflict,
} from "../shared/repository-actions";
import type { ScopeRef } from "../shared/context";
import { documentScopeId } from "./settings-documents";

export type OpenTopicConflict = (
  scope: TopicRepositoryConflict["scope"],
) => void;

/** A failed command or a matching slug alone is not evidence of a retained conflict. */
export function retainedTopicConflict(
  owner: ScopeRef | undefined,
  result:
    | {
        projectId: string;
        status: string;
        conflict?: TopicRepositoryConflict;
      }
    | null
    | undefined,
) {
  if (
    !owner ||
    typeof owner === "string" ||
    !result ||
    result.projectId !== owner.projectId ||
    !["error", "failed", "partial"].includes(result.status)
  )
    return;
  const parsed = topicRepositoryConflictSchema.safeParse(result.conflict);
  if (
    parsed.success &&
    documentScopeId(parsed.data.scope) === documentScopeId(owner)
  )
    return parsed.data;
}
