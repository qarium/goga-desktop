import type { AssistantDraftRef } from "../../shared/assistant";
import { profileShape } from "../../shared/assistant-profile-evidence";
import { cleanEvidence } from "./compose";
import { isAssistantDocumentPath, maskDocument } from "./document-context";

// Local comparison is read-only; use the same privacy boundary even though
// the editor itself is visible. Never build a preview from partial unmasked YAML.
export function sanitizedReviewText(
  ref: AssistantDraftRef,
  text: string,
): string {
  if (
    !isAssistantDocumentPath(ref.path) ||
    typeof text !== "string" ||
    text.length > 65536 ||
    text.includes("\0")
  )
    return "[redacted]";
  if (ref.kind === "profile" && text.trim())
    return JSON.stringify(profileShape(text), null, 2);
  return cleanEvidence(maskDocument(text));
}
export function changedLine(a: string, b: string) {
  const left = a.split(/\r?\n/),
    right = b.split(/\r?\n/);
  let at = 0;
  while (at < left.length && at < right.length && left[at] === right[at]) at++;
  return at === left.length && at === right.length ? null : at + 1;
}
