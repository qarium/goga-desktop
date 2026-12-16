import registry from "../../resources/assistant/skills/registry.json";

// Names from the shipped catalogue, never the renderer, user folders or workspace.
// Prefix alone must not make an arbitrary skill trusted.
export const assistantScreenSkillIds: readonly string[] = Object.freeze(
  registry.skills.map(row => row.id).filter(id => id.startsWith("goga-ui-")),
);
export const projectNavigationSkillId = "goga-ui-project-navigation";
const known = new Set(assistantScreenSkillIds);
export function isAssistantScreenSkillId(id: unknown): id is string {
  return typeof id === "string" && known.has(id);
}
