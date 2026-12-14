import type { ClaudeTurnFailureReason } from "./assistant";

export const claudeFailureMessages = {
  localImage:"assistantHost.customClaude.localImage", accountAuth:"assistantHost.claudeAccountAuthRequired",
  endpointAuth:"assistantHost.claudeEndpointAuthRequired", noAnswer:"assistantHost.claudeStop.noAnswer",
  max_tokens:"assistantHost.claudeStop.maxTokens", max_turn_requests:"assistantHost.claudeStop.maxRequests",
  refusal:"assistantHost.claudeStop.refusal", cancelled:"assistantHost.claudeStop.cancelled",
  runtimeClosed:"assistantHost.claudeStop.runtimeClosed", runtimeLimit:"assistantHost.claudeStop.runtimeLimit",
  runtimeStream:"assistantHost.claudeStop.runtimeStream",
} as const satisfies Record<ClaudeTurnFailureReason,string>;
