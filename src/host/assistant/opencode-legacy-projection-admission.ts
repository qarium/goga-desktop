import { hasKnownAssistantCredential, scrub } from "./redaction";
import { assertAssistantUnredactedText } from "./workspace-reader";

/** Compatibility only for the older projected-copy runtime, whose input may
 * be copied to a guest before its local tool-result boundary is available.
 * Do not use on normal workspace reads or direct native tool results. */
export function assertLegacyOpenCodeProjectionText(path: string, text: string): void {
  assertAssistantUnredactedText(path, text);
  if (hasKnownAssistantCredential(text) || scrub(text) !== text)
    throw Error("OpenCode projection is unavailable");
}
