import type { ScopeRef } from "../../shared/context";

export type FailureHelpKind =
  "errors.visible" | "topics.operation-error" | "runs.failure";
export interface FailureSource {
  owner: ScopeRef | null;
  /** Short name of the producing operation; never scrape a dialog or its page. */
  action: string;
  kind?: FailureHelpKind;
  occurrenceId?: string;
  diagnosticRef?: string;
  diagnosticOperation?: import("../../shared/desktop-diagnostics").DesktopDiagnosticOperation;
}

/** Redact before applying the output bounds appropriate to the source. */
export function redactDiagnosticText(value: string): string {
  return value
    .replace(
      /-----BEGIN [^-\n]+KEY-----[\s\S]*?(?:-----END [^-\n]+KEY-----|$)/gi,
      "[redacted]",
    )
    .replace(/\x1B(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\|$))/g, "")
    .replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "")
    .replace(/\b(?:https?|ssh|git):\/\/[^\s<>"']+/gi, "[URL]")
    .replace(/\b[\w.+-]+@[\w.-]+:[^\s<>"']+/g, "[remote]")
    .replace(
      /(?:\/Users\/|\/home\/|[A-Z]:[\\/]Users[\\/])[^\s"'<>]*/gi,
      "[local path]",
    )
    .replace(/^.*\b[A-Z][A-Z_0-9]{2,}\s*=.*$/gm, "[redacted]")
    .replace(
      /^.*(?:authorization|cookie|[\w.-]*(?:api[_-]?key|secret|token|password|passwd|private[_-]?key)[\w.-]*)["']?\s*[:=]\s*.+$/gim,
      "[redacted]",
    )
    .replace(/\b(?:Bearer|Basic)\s+[\w.+/=:-]+/gi, "[redacted]")
    .replace(
      /\b(?:sk-[\w-]{8,}|gh[pousr]_[\w-]{8,}|github_pat_[\w-]+|eyJ[\w-]+\.[\w-]+\.[\w-]+)\b/g,
      "[redacted]",
    )
    .trim();
}

/** The local log remains intact. Only this bounded, reviewed excerpt may be sent. */
export function diagnosticExcerpt(value: string): string {
  const s = redactDiagnosticText(value);
  return s.length <= 3000 ? s : s.slice(0, 980) + "\n…\n" + s.slice(-2017);
}
export function failureText(error: string, log?: string) {
  if (!log || log.trim() === error.trim()) return diagnosticExcerpt(error);
  const diagnostic = diagnosticExcerpt(error);
  const details = diagnosticExcerpt(log);
  return !details || diagnostic.includes(details)
    ? diagnostic
    : diagnosticExcerpt(diagnostic + "\n\n" + details);
}
