import { z } from "zod";
import { isCustomReasoningEffortValue, NATIVE_CONTINUATION_STAGES, OPEN_CODE_EXECUTION_OUTCOMES, NATIVE_ASSISTANT_ISSUE_KINDS, NATIVE_ASSISTANT_MODEL_PHASES, type NativeAssistantIssue } from "../../shared/assistant";
import { assistantModelRoundLimit } from "./work-budget";

/** Fixed metadata only: no raw errors, file paths, prompts, or provider bodies. */
export const openCodeOutcomeSchema = z.strictObject({
  execution: z.enum(OPEN_CODE_EXECUTION_OUTCOMES),
  history: z.enum(["saved", "notSaved"]),
}).refine(value => value.history !== "saved" || value.execution === "succeeded");

export const nativeOpenCodeIssueSchema = z.strictObject({
  kind: z.enum(NATIVE_ASSISTANT_ISSUE_KINDS),
  rejectedCodexEffort: z.string().refine(isCustomReasoningEffortValue).optional(),
  continuationStage: z.enum(NATIVE_CONTINUATION_STAGES).optional(),
  status: z.number().int().min(100).max(599).optional(),
  round: z.number().int().min(1).max(assistantModelRoundLimit).optional(),
  attempts: z.number().int().positive().optional(),
  streamForwarded: z.boolean().optional(),
  modelPhase: z.enum(NATIVE_ASSISTANT_MODEL_PHASES).optional(),
  requestId: z.string().regex(/^req_[a-f0-9]{16,64}$/i).optional(),
}).refine(issue => issue.rejectedCodexEffort === undefined || (issue.kind === "unsupported" && (issue.status === 400 || issue.status === 422)))
.refine(issue => (issue.attempts === undefined && issue.streamForwarded === undefined) ||
  (issue.kind === "streamConnectionLost" && issue.attempts !== undefined && issue.streamForwarded !== undefined));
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

/** Only identify the measured boundary; never include exceptions, paths or
 * provider bodies in a persisted receipt. A more precise inner stage wins. */
export function continuationError(cause: unknown, stage: NonNullable<NativeAssistantIssue["continuationStage"]>) {
  const issue: NativeAssistantIssue = cause instanceof OpenCodeTurnError
    ? cause.issue : { kind: stage === "settle" ? "worker" : "checkpoint" };
  return new OpenCodeTurnError({ ...issue, continuationStage: issue.continuationStage ?? stage });
}

/** The sealed application resources are checked before contacting the model. */
export class OpenCodeBundledSkillsUnavailable extends Error {
  constructor() {
    super("Verified OpenCode SDK worker unavailable: bundled skills could not be verified");
  }
}
