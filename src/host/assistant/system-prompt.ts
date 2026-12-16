import guides from "../../../resources/assistant/guidance.json";
import rules from "../../../resources/assistant/system-prompt.json";
import { codexToolNamespace, flatAssistantToolName } from "./tool-names";
import type { AssistantAgent } from "../../shared/assistant";
import type { ToolInvocation } from "./tool-server";

export const commitAuthorshipInstructions = "Do not add the assistant or model as a co-author of Git commits. Keep Git's configured author and any human co-authors explicitly supplied by the user.";
// Host-owned operating rules and reference, independent of the model or its
// tool names. No screen values, attachments, credentials or capability grants.
export const assistantDesktopInstructions = [
  ...[rules.role, rules.task, rules.tools].map(section => section.join("\n")),
  commitAuthorshipInstructions, guides.base, guides["screen.help"],
].join("\n\n");

/** Build from host-owned tool definitions only, never from attachments or model text.
 * The same filtered definitions (including schema variants) go to the actual tool server. */
export function assistantSystemPrompt(
  list: readonly ToolInvocation["list"][number][] = [],
  nativeQuestions = false,
): string {
  const entries = list.map(tool => `- ${tool.name}: ${tool.description}`);
  if (nativeQuestions)
    entries.push("- request_user_input: Ask an ordinary non-secret clarification; not an operation approval.");
  return assistantDesktopInstructions + "\n\nAvailable tools for this turn:\n" + (entries.join("\n") || "(none)");
}

/** The MCP server takes logical IDs, but the bundled adapters expose different
 * callable names to the model. Translate instructional text, never user input,
 * tool results, MCP arguments, or permissions. Unknown names are not aliases. */
export function modelFacingAssistantInstructions(
  system: string,
  list: readonly ToolInvocation["list"][number][],
  agent: AssistantAgent,
): string {
  if (!list.length) return system;
  const heading = "Available tools for this turn:";
  if (agent === "codex")
    return system.replace(heading, `Call Desktop functions in the ${codexToolNamespace} namespace; use the listed child name, not a flattened name.\n` + heading);
  if (agent !== "opencode" && agent !== "claude" && agent !== "qwen") return system;
  const names = new Set(list.map(tool => tool.name));
  return system.replace(/\b[A-Za-z_][A-Za-z0-9_]*\b/g, word => names.has(word) ? flatAssistantToolName(agent, word) : word);
}
