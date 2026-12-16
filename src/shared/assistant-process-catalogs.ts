import registry from "../../resources/assistant/skills/registry.json";

// Fixed locators only. A catalog never contains filenames, editor buffers,
// profile values, or a grant to enumerate or write a directory.
export const processCatalogs = [
  { kind: "pipeline-catalog", path: ".goga/pipelines/", label: "project.pipelines" },
  { kind: "workflow-catalog", path: ".goga/workflows/", label: "project.workflows" },
  { kind: "profile-catalog", path: ".goga/profiles/", label: "project.profiles" },
] as const;
export type ProcessCatalogKind = (typeof processCatalogs)[number]["kind"];
export function isProcessCatalogKind(kind: string): kind is ProcessCatalogKind {
  return processCatalogs.some(row => row.kind === kind);
}
export function catalogSkillIds(kind: ProcessCatalogKind) {
  return registry.skills.filter(row => row.relatedSources?.includes(kind)).map(row => row.id);
}

/** Display the bundled registry's actual source associations, not a claim that a skill was loaded. */
export function suggestedSourceSkills(kind: string) {
  return registry.skills.filter(row => row.relatedSources?.includes(kind)).map(({id, when}) => ({id, when}));
}
