import type { AssistantOperationMode } from "../../shared/assistant";
import { createProjectPipelineToolName } from "./workspace-create-pipeline";

export const pipelineAuthoringGuideToolName = "read_pipeline_authoring_guide";

const readOnly = new Set([
  pipelineAuthoringGuideToolName,
  "workspace_list",
  "workspace_find",
  "workspace_search",
  "workspace_read",
  "git_status",
  "git_diff",
  "bash_check",
  "web_search",
  "web_fetch",
]);
const automaticMutations = new Set([
  "workspace_replace",
  createProjectPipelineToolName,
]);

export function isAutomaticAssistantMutation(operation: string): boolean {
  return automaticMutations.has(operation);
}

/** Old transcripts may mention these tools, but no runtime can offer them. */
export function isRetiredAssistantTool(operation: string): boolean {
  return operation === "git_conflict" || operation === "resolve_git_conflict";
}

/** Restricted modes fail closed if a new workspace tool is added. */
export function mayUseAssistantTool(
  mode: AssistantOperationMode | undefined,
  operation: string,
): boolean {
  return !isRetiredAssistantTool(operation) && (mode === undefined || readOnly.has(operation) ||
    (mode === "auto" && isAutomaticAssistantMutation(operation)));
}
