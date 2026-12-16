import { claudeFailureMessages } from "../../shared/claude-turn-failure";
import { isClaudeCustomEffortValue, type ClaudeTurnFailureReason, type NativeAssistantIssue } from "../../shared/assistant";
import type {StopReason} from "@agentclientprotocol/sdk";
import { t } from "../../shared/i18n";

// Only Desktop-authored, localized diagnostics go into this error. Never pass
// raw provider messages, response bodies or third-party exception text.
export class AssistantInferenceError extends Error {
  constructor(
    message: string,
    readonly allowFinish = true,
    readonly model?: string,
  ) {
    super(message);
  }
}


// A host-authored preflight failure, emitted before sending an inference
// request or starting an agent with tool access. Never infer this from text.
export class AssistantRequestNotSentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AssistantRequestNotSentError";
  }
}

/** Status alone is safe to persist. Do not inspect upstream error text. */
export function modelHttpIssueKind(status: number): NativeAssistantIssue["kind"] {
  if (status === 401) return "authorization";
  if (status === 403) return "permission";
  if (status === 429 || status === 503) return "busy";
  if (status === 400) return "unsupported";
  return "provider";
}

/** Only the gateway supplies the measured status and, on explicit rejection, the validated connection effort. */
export class ClaudeModelHttpError extends Error {
  readonly issue: NativeAssistantIssue;
  constructor(status: number, selected?: string) {
    const rejectedEffort = isClaudeCustomEffortValue(selected) ? selected : undefined;
    super(rejectedEffort ? t("assistantHost.claudeCustomEffortRejected", { effort:rejectedEffort, status })
      : t("assistantHost.customHttp", { status }));
    this.issue = { kind: rejectedEffort ? "unsupported" : modelHttpIssueKind(status), status,
      ...(rejectedEffort && {rejectedClaudeEffort:rejectedEffort}) };
  }
}

/** A trusted observation for the current native Claude turn. Never carry wire text. */
export class ClaudeTurnFailure extends AssistantInferenceError {
  constructor(readonly reason: ClaudeTurnFailureReason) {
    super(t(claudeFailureMessages[reason]), false);
  }
}

export function nativeClaudeTurnFailure(stop:StopReason, visibleText:string):ClaudeTurnFailure|undefined {
  if (stop !== "end_turn") return new ClaudeTurnFailure(stop);
  if (!visibleText.trim()) return new ClaudeTurnFailure("noAnswer");
}
