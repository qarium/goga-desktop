export const assistantToolCallLimit = 100;
// Sequential tool use can consume one model round per call. Leave room
// for the limit notice and final answer without removing the outer bound.
export const assistantModelRoundLimit = assistantToolCallLimit + 28;

// The broker's transport outlives the host's bounded human wait.
export const assistantQuestionMcpTimeoutMs = 10 * 60_000;
export const assistantQuestionWaitMs = assistantQuestionMcpTimeoutMs - 60_000;

export const assistantProbeMs = 30_000;

/** Live approval must present the whole Claude request. This is not the
 * smaller, display-only budget for command previews in persisted Tools. */
export const nativeClaudeApprovalDetailBytes = 192 * 1024;
