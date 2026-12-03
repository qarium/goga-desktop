import { assistantGitContextSchema, type AssistantGitContextItem } from "../../shared/assistant-git-context";
import { hasKnownAssistantCredential, scrub } from "./redaction";

// Sources are data. Reject secrets even in forged renderer payloads; allow
// the renderer's exact redaction placeholder, never text hidden after it.
function shareable(value: string) {
  // The UI explicitly marks masked URL userinfo; inspect the rest of the
  // string without treating that placeholder as a second credential.
  const inspect = value.replace(/(https?:\/\/)\[redacted\]@/gi, "$1");
  const normalized = inspect.normalize("NFKC");
  const probe = normalized.replace(
    /\b[\w.-]+["']?[ \t]*[:=][ \t]*(?:(?:Bearer|Basic)[ \t]+)?\[redacted\](?=[ \t]*(?:$|[\r\n,}]))/gi,
    "[redacted]",
  );
  return scrub(inspect) === inspect && scrub(normalized) === normalized && !hasKnownAssistantCredential(probe) &&
    !/\b(?:[\w.-]*(?:access[_-]?key|credential)[\w.-]*|authorization|proxy-authorization|cookie|set-cookie)["']?[ \t]*[:=][ \t]*[^\r\n \t]/i.test(probe);
}

function fields(item: AssistantGitContextItem) {
  return item.kind === "git-commit" ? item.files.flatMap(file => [file.path, file.text ?? ""])
    : [...item.paths, ...(item.focus ? [item.focus.path] : []), ...(item.focus?.block
      ? Object.values(item.focus.block).filter((value): value is string => value !== null) : [])];
}
export const protectedAssistantGitContext = assistantGitContextSchema.refine(item => fields(item).every(shareable));
export const assistantGitEvidenceAvoids = (item: AssistantGitContextItem, secrets: readonly string[]) =>
  fields(item).every(value => secrets.every(secret => !secret || !value.includes(secret)));

export function parseAssistantGitAttachment(kind: string, text: string) {
  try {
    const parsed = protectedAssistantGitContext.safeParse(JSON.parse(text));
    return parsed.success && parsed.data.kind === kind ? parsed.data : undefined;
  } catch { return undefined; }
}
