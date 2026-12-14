// Only fixed protocol phases and categories enter diagnostic logs.
// Native IDs are separately pseudonymized by the sink; never include ACP payloads.
export const claudeTraceEvents = [
  "claude.session", "claude.permission", "claude.tool", "claude.background",
  "claude.reply", "claude.checkpoint", "claude.history", "claude.transport",
] as const;
export const claudeTraceValues = [
  "claude-account","claude-custom","claude-api","claude-local","other",
  "bash","file.edit","read","glob","grep","skill","web_search","web_fetch",
  "outside-workspace","review-unavailable","not-approved","invalid-input","missing-write-arguments",
  "missing-file-path","missing-write-content","file-unread","operation-failed","review-changed",
  "bashReviewTooLarge","bashReviewUnsafeText",
  "opened","requested","allowed","not-granted","received","emitted","ledger","registered",
  "grant","auto","starting","running","completed","failed","cancelled","unknown","interrupted",
  "pending","in_progress","succeeded","unconfirmed","closed","end_turn",
  "saved","notSaved","verified","unverified","staged","replay-mismatch","missing-checkpoint",
  "not-saved","verification-error","owner-changed","unknown-tool","no-terminal-receipt",
  "interrupted-reply","omitted-history","storage-error","native","host",
  "accountAuth","endpointAuth","noAnswer","max_tokens","max_turn_requests","refusal",
  "localImage","runtimeClosed","runtimeStream","runtimeLimit","transport-error",
] as const;
