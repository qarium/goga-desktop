import type { ClaudeTurnFailureReason } from "../../shared/assistant";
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

/** A trusted observation for the current native Claude turn. Never carry wire text. */
const claudeFailureMessages = {
  localImage:"assistantHost.customClaude.localImage", accountAuth:"assistantHost.claudeAccountAuthRequired",
  endpointAuth:"assistantHost.claudeEndpointAuthRequired", noAnswer:"assistantHost.claudeStop.noAnswer",
  max_tokens:"assistantHost.claudeStop.maxTokens", max_turn_requests:"assistantHost.claudeStop.maxRequests",
  refusal:"assistantHost.claudeStop.refusal", cancelled:"assistantHost.claudeStop.cancelled",
  runtimeClosed:"assistantHost.claudeStop.runtimeClosed", runtimeLimit:"assistantHost.claudeStop.runtimeLimit",
  runtimeStream:"assistantHost.claudeStop.runtimeStream",
} as const satisfies Record<ClaudeTurnFailureReason,string>;

export class ClaudeTurnFailure extends AssistantInferenceError {
  constructor(readonly reason: ClaudeTurnFailureReason) {
    super(t(claudeFailureMessages[reason]), false);
  }
}

export function nativeClaudeTurnFailure(stop:StopReason, visibleText:string):ClaudeTurnFailure|undefined {
  if (stop !== "end_turn") return new ClaudeTurnFailure(stop);
  if (!visibleText.trim()) return new ClaudeTurnFailure("noAnswer");
}
