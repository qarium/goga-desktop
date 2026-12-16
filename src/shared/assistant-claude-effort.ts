import { z } from "zod";
import {
  ASSISTANT_CLAUDE_EFFORTS, isClaudeNativeModelId,
  type AssistantClaudeCustomEffortCapabilities, type AssistantClaudeEffort, type AssistantClaudeNativeModel,
} from "./assistant";
import { isClaudeCustomModelId } from "./assistant-model-id";

export { ASSISTANT_CLAUDE_EFFORTS, isAssistantClaudeEffort, isClaudeCustomEffortValue, type AssistantClaudeEffort } from "./assistant";

export const claudeCustomEffortQuerySchema = z.strictObject({
  endpoint: z.string().min(1).max(512),
  model: z.string().refine(isClaudeCustomModelId),
  claudeCustomAuth: z.literal("bearer").optional(),
  connectionId: z.uuid().optional(),
  apiKey: z.string().regex(/^[!-~]{1,4096}$/).nullable().optional(),
});

/** Account choices must be acknowledged by the native catalog. For Custom these are
 * standard suggestions only; validate a manually entered token with isClaudeCustomEffortValue. */
export function claudeModelEfforts(
  mode: string, model: string, catalogRows?: readonly AssistantClaudeNativeModel[],
  custom?: AssistantClaudeCustomEffortCapabilities,
): readonly AssistantClaudeEffort[] {
  if (mode === "claude-account" && isClaudeNativeModelId(model)) {
    const efforts = catalogRows?.find(row => row.id === model)?.efforts;
    return Array.isArray(efforts) ? ASSISTANT_CLAUDE_EFFORTS.filter(level => efforts.includes(level)) : [];
  }
  if (mode !== "claude-custom" || !isClaudeCustomModelId(model)) return [];
  return custom?.status === "known"
    ? ASSISTANT_CLAUDE_EFFORTS.filter(level => custom.levels.includes(level))
    : ASSISTANT_CLAUDE_EFFORTS;
}
