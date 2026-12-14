/** Process workspace v1: text is always source. Compiled fields are not a write target. */
export type ProcessKind = "pipeline" | "workflow" | "profile";
export type ProcessOrigin = "project" | "home";
export interface ProcessSourceRequest {
  kind: ProcessKind;
  name: string;
  origin: ProcessOrigin;
}
export interface ProcessSource extends ProcessSourceRequest {
  path: string;
  title?: string;
  editable: boolean;
}
export interface ProcessCatalog {
  pipelines: ProcessSource[];
  workflows: ProcessSource[];
  profiles: ProcessSource[];
}
export interface ProcessPreviewRequest {
  pipeline: string;
  /** null discovers the namesake, "" selects none; an explicit name is always applied. */
  workflow: string | null;
  profile: string | null;
  drafts?: { pipeline?: string; workflow?: string; profile?: string };
  /** Catalog selection, not an absolute path. Defaults to native project-before-home. */
  pipelineOrigin?: ProcessOrigin;
  profileOrigin?: ProcessOrigin;
  draftProfileName?: string;
  draftWorkflowName?: string;
}
export interface ProcessStageResult {
  id: string;
  title: string;
  type: "agent" | "script";
  dependsOn: string[];
  fields: Record<string, unknown>;
}
export interface ProcessPreviewResult {
  status: "ready" | "unavailable" | "error";
  stages: ProcessStageResult[];
  /** Original, pre-expansion stage names from the native pipeline parser. */
  baseStageIds?: string[];
  /** Zero-based, end-exclusive source line runs emitted outside Jinja
   * blocks. Not a mapping from generated output back into the template. */
  workflowLiteralLines?: [number, number][];
  renderedWorkflow: string | null;
  appliedWorkflow: string | null;
  profileName: string | null;
  profileSource: ProcessOrigin | null;
  profileActivation?: "explicit" | "environment" | "workflow";
  diagnostic?: {
    phase: string;
    message: string;
    line?: number;
    space?: string;
  };
  /** Workflow attachments whose declaration may be supplied at run time.
   * The stage key belongs to the rendered workflow, not a generated graph id.
   * References remain in renderedWorkflow; this is not an execution result. */
  deferredAssistants?: { stage: string; name: string; stageIds?: string[] }[];
  pipelinePrompt?: string;
  completeness: "static-no-hooks";
  engineVersion?: string;
}
