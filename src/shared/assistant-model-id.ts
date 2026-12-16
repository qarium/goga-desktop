// The account model picker has its own catalogue and rules. Non-Claude custom
// connections keep their existing model-id syntax (no context modifiers).
export function isStandardAssistantModelId(value: unknown): value is string {
  return typeof value === "string" && /^(?:[\w][\w.:/-]{0,180})?$/.test(value);
}

// Claude Code accepts a context modifier on the configured model name. The
// Anthropic Messages request identifies the provider model without the modifier.
const longContextSuffix = "[1m]";
export function claudeCustomWireModel(model: string): string {
  return model.endsWith(longContextSuffix) ? model.slice(0, -longContextSuffix.length) : model;
}

export function isClaudeCustomModelId(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 128) return false;
  const base = claudeCustomWireModel(value);
  return base.length > 0 && isStandardAssistantModelId(base);
}
