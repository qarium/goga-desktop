/** The stock worker carries two complete UTF-8 snapshots, at most 48 KiB
 * each. A human review may have to show both in full. Budget for sign
 * prefixes and visible escapes without truncating an approval. */
export const nativePatchTextBytes = 48 * 1024;
export const nativePatchReviewBytes = 6 * nativePatchTextBytes + 4 * 1024;

/** Exact display of the qualified command and its working directory. */
export const nativeStockExecReviewBytes = 24_576;

/** Direct OpenCode accepts a complete command up to the model-transport body
 * budget. The review also carries a quoted OS path and exact SDK options. */
export const nativeDirectShellCommandBytes = 2 * 1024 * 1024;
export const nativeDirectExecReviewBytes = nativeDirectShellCommandBytes + 32 * 1024;
