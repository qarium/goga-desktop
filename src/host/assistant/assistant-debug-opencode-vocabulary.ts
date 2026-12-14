import { NATIVE_ASSISTANT_ISSUE_KINDS } from "../../shared/assistant";

// Only product-defined enum values are eligible for persistence. SDK-provided
// tool names are categorized by the worker; raw SDK payloads are never traces.
export const opencodeWorkerStages = [
  "requested", "native_result", "history_reconcile", "background_observed",
] as const;
export const opencodeWorkerTools = [
  "shell", "read", "grep", "glob", "patch", "edit", "write", "skill",
  "webfetch", "websearch", "question", "other",
] as const;
export const opencodeWorkerReasons = [
  "read_error", "message_mismatch", "call_missing", "call_ambiguous", "wrong_tool",
  "not_local", "nonterminal", "invalid_job", "missing_exit", "matched", "untracked",
  "native_success", "native_failure", "exited", "killed", "timeout", "unknown", "background_handoff",
] as const;
export const opencodeTraceEvents = [
  "opencode.tool.requested", "opencode.tool.native_result", "opencode.history.reconcile",
  "opencode.background.observed", "opencode.background.started", "opencode.background.result",
  "opencode.approval.requested", "opencode.approval.decided", "opencode.tool.receipt",
  "opencode.tool.unconfirmed", "opencode.reply.result", "opencode.session.save",
  "opencode.turn.started", "opencode.transport.closed", "opencode.background.persist",
] as const;
export const opencodeTraceValues = [
  ...opencodeWorkerTools, ...opencodeWorkerReasons, ...NATIVE_ASSISTANT_ISSUE_KINDS,
  "opencode", "codex-account", "codex-custom", "qwen", "auto", "approval", "plan", "autonomous", "started", "bound",
  "completed", "failed", "cancelled", "succeeded", "interrupted", "saved", "checkpoint", "chat_store",
  "native", "end_turn", "authorized", "rejected", "unavailable", "refused", "no_receipt", "received", "applied",
  "ignored", "recovery", "control", "transport", "protocol", "worker", "relay", "journal", "moved_generation", "missing_row", "stale",
] as const;
