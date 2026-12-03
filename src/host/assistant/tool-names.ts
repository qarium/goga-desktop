/** Names the bundled adapters actually register with the model. MCP calls to
 * Desktop itself always use the unqualified logical name. Codex uses children
 * of a Responses namespace, not flat function names. */
export const codexToolNamespace = "mcp__goga_desktop";
export function flatAssistantToolName(adapter: "qwen" | "claude" | "opencode", name: string) {
  return (adapter === "opencode" ? "goga_desktop_" : codexToolNamespace + "__") + name;
}
