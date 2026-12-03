import { assistantHomePath } from "../../shared/assistant-evidence-redaction";
import { isAssistantApiCredentialName } from "../../shared/assistant-environment";

/** Connection values are classified by explicit marks, not by names or bytes.
 * When metadata is missing every existing value stays private on upgrade. */
export function assistantConnectionSecretValues(
  env: Readonly<Record<string, string>>,
  secretEnvKeys?: readonly string[],
): string[] {
  const marked = new Set(secretEnvKeys ?? Object.keys(env));
  return [...new Set(Object.entries(env).flatMap(([key, value]) =>
    value && (marked.has(key) || isAssistantApiCredentialName(key)) ? [value] : []))];
}

const privateKey =
  /(-----BEGIN [^\r\n]*PRIVATE KEY-----)[\s\S]*?(-----END [^\r\n]*PRIVATE KEY-----|$)/g;
const credentialSetting =
  /\b([\w.-]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API[_-]?KEY)[\w.-]*)(["']?\s*[:=]\s*)("[^"\n]*"|'[^'\n]*'|[^\s,}]+)/gi;
const recognizedToken =
  /\b(?:sk-(?:proj-|ant-)?[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|eyJ[A-Za-z0-9_-]+\.eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g;
const urlUserInfo = /(https?:\/\/)[^\s/?@]+@/gi;

export function scrub(text: string): string {
  return text
    .replace(privateKey, "[redacted]")
    .replace(/\b(Bearer|Basic)\s+[^\s"']+/gi, "$1 [redacted]")
    .replace(credentialSetting, "$1$2[redacted]")
    .replace(recognizedToken, "[redacted]")
    .replace(urlUserInfo, "$1")
    .replace(/(https?:\/\/[^\s?#]+)[?#][^\s]*/gi, "$1")
    .replace(assistantHomePath, "~");
}

export function hasKnownAssistantCredential(text: string): boolean {
  return (
    text.search(privateKey) !== -1 ||
    text.search(credentialSetting) !== -1 ||
    text.search(recognizedToken) !== -1 ||
    /\b(?:api[ -]+key|otp|(?:2fa|mfa)(?:[ -]+code)?|(?:verification|recovery|backup)[ -]+code)\s*[:=]\s*(?:["'][^"'\r\n]+["']|[^\s,}]+)/i.test(
      text,
    ) ||
    text.search(urlUserInfo) !== -1 ||
    /\bauthorization\s*[:=]\s*(?:basic|bearer)\s+[^\s"']+/i.test(text) ||
    /\b(?:bearer|basic)\s+(?=[A-Za-z0-9._/+=-]*[0-9_./+=-])[A-Za-z0-9._/+=-]{8,}/i.test(
      text,
    ) ||
    /\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}\b|github_pat_[A-Za-z0-9_]{12,}|(?:glpat|xox[baprs])-[A-Za-z0-9_-]{12,})/.test(
      text,
    )
  );
}

/** A connection can store credentials under arbitrary names. Exempt only
 * recognizable non-secret settings with expected public values. In particular
 * DEBUG=1 must not swallow numbered answers, while TOKEN_DEBUG=1 is private. */
export function protectedAssistantEnvValues(
  env: Readonly<Record<string, string>>,
): string[] {
  const protectedValues = new Set<string>();
  for (const [name, value] of Object.entries(env)) {
    if (!value) continue;
    const sensitive =
      /token|secret|pass(?:word|wd)|key|auth|credential|cookie|otp/i.test(name);
    if (
      !sensitive &&
      ((/(?:^|_)(?:DEBUG|VERBOSE|TRACE|CI|COLOR)$/i.test(name) &&
        /^(?:0|1|true|false|yes|no|on|off)$/i.test(value)) ||
        (/(?:^|_)LOG_LEVEL$/i.test(name) &&
          /^(?:trace|debug|info|warn|warning|error|fatal|off)$/i.test(value)) ||
        (/^(?:LANG|LANGUAGE|LC_ALL|LC_MESSAGES)$/i.test(name) &&
          /^(?:C|POSIX|[a-z]{2}(?:[-_][A-Z]{2})?)(?:\.UTF-?8)?$/i.test(
            value,
          )) ||
        (name === "TZ" && /^(?:UTC|GMT|Etc\/UTC)$/i.test(value)))
    )
      continue;
    protectedValues.add(value);
  }
  return [...protectedValues];
}
