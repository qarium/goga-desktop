import type { ProjectDocumentTarget } from "./project-documents";
export type ProcessTarget = Extract<
  ProjectDocumentTarget,
  { kind: "pipeline" | "workflow" | "profile" }
>;
export type ProcessChange = {
  target: ProcessTarget;
  text: string;
  version: string;
};
