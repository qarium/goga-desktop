/** Only protect values supplied by the owning configuration, never guessed names
 * or patterns in source text. Match the longest value first in a single pass. */
export function maskAssistantSecrets(
  text: string,
  secrets: readonly string[],
  preserveLines = false,
): string {
  const values = [...new Set(secrets.filter(value => value && text.includes(value)))];
  if (!values.length) return text;
  values.sort((a, b) => b.length - a.length);
  const pattern = new RegExp(values.map(value => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  const placeholder = ["[redacted]", "[hidden]", "•••"].find(value => !hasAssistantSecret(value, secrets)) ?? "";
  const breaks = (value: string) => (value.match(/\r\n|\r|\n/g) ?? []).join("");
  const result = text.replace(pattern, value => placeholder + (preserveLines ? breaks(value) : ""));
  // Do not let adjacent text + the placeholder accidentally recreate a value.
  if (!hasAssistantSecret(result, secrets)) return result;
  const blank = preserveLines ? breaks(text) : "";
  return hasAssistantSecret(blank, secrets) ? "" : blank;
}

export function hasAssistantSecret(text: string, secrets: readonly string[]): boolean {
  return secrets.some(value => !!value && text.includes(value));
}
