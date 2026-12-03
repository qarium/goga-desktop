import { z } from "zod";
import { NATIVE_ASSISTANT_ISSUE_KINDS, NATIVE_ASSISTANT_MODEL_PHASES, type NativeAssistantIssue } from "../../shared/assistant";
import { assistantModelRoundLimit } from "./work-budget";

/** Fixed metadata only: no raw errors, file paths, prompts, or provider bodies. */
export const nativeOpenCodeIssueSchema = z.strictObject({
  kind: z.enum(NATIVE_ASSISTANT_ISSUE_KINDS),
  status: z.number().int().min(100).max(599).optional(),
  round: z.number().int().min(1).max(assistantModelRoundLimit).optional(),
  modelPhase: z.enum(NATIVE_ASSISTANT_MODEL_PHASES).optional(),
  requestId: z.string().regex(/^req_[a-f0-9]{16,64}$/i).optional(),
});
export function nativeOpenCodeIssue(value: unknown): NativeAssistantIssue | undefined {
  const parsed = nativeOpenCodeIssueSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}
export class OpenCodeTurnError extends Error {
  readonly issue: NativeAssistantIssue;
  constructor(issue: NativeAssistantIssue) {
    super("OpenCode request did not complete");
    this.issue = nativeOpenCodeIssue(issue) ?? { kind: "worker" };
  }
}

/** The sealed application resources are checked before contacting the model. */
export class OpenCodeBundledSkillsUnavailable extends Error {
  constructor() {
    super("Verified OpenCode SDK worker unavailable: bundled skills could not be verified");
  }
}
