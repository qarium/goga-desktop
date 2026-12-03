import type { AssistantTerminalOutput } from "../../shared/assistant";
import {
  TERMINAL_COMMAND_BYTES, TERMINAL_EXCERPT_BYTES, TERMINAL_EXCERPT_LINES, TERMINAL_SELECTION_LINES,
  type TerminalCommandExcerpt,
} from "../../shared/terminal-screen";
import type { AssistantSource } from "./compose";
import { diagnosticExcerpt, redactDiagnosticText } from "./failure-evidence";

const unsafeTerminalText = /[\x80-\x9f\u202a-\u202e\u2066-\u2069\p{Cs}\ufffd]/gu;
const credentialArgument = /(?:^|[\s;&|])--(?:access[-_]key|api[-_]key|auth(?:orization)?|credential|pass(?:word|wd)?|secret|token)(?=[\s=]|$)/i;
const shortCredentialArgument = /(?:^|[\s;&|])(?:[^\s;&|]+\/)?(?:curl\b[^\r\n]*\s(?:-u|--(?:proxy-)?user(?=[\s=]|$))|sshpass\b[^\r\n]*\s-p)/i;
const extraPrivateField = /^.*\b(?:api[ -]+key|otp|(?:2fa|mfa)(?:[ -]+code)?|(?:verification|recovery|backup)[ -]+code|[\w.-]*(?:access[_-]?key|credential)[\w.-]*)["']?[ \t]*[:=][ \t]*\S.*$/gim;
const extraPrivateToken = /\b(?:(?:AKIA|ASIA)[A-Z0-9]{16}\b|(?:glpat|xox[baprs])-[A-Za-z0-9_-]{12,})/g;
const utf8 = new TextEncoder();

function safe(value: string, redact = diagnosticExcerpt) {
  return redact(value.replace(unsafeTerminalText,"").replaceAll("\r","")
    .replace(extraPrivateField,"[redacted]").replace(extraPrivateToken,"[redacted]"));
}

function safeCommand(value: string): string {
  if (credentialArgument.test(value) || shortCredentialArgument.test(value)) return "[redacted]";
  const command = safe(value, redactDiagnosticText);
  return command && utf8.encode(command).length <= TERMINAL_COMMAND_BYTES ? command : "[redacted]";
}

/** Prepare exactly what the user will preview and send. The terminal capture
 * is evidence, not permission; a legacy selection cannot invent a command. */
export function terminalAssistantSource(tab: string, raw: string | TerminalCommandExcerpt): AssistantSource | null {
  const structured = typeof raw !== "string";
  const sample = structured ? raw.output : raw;
  const prepared = safe(sample, structured ? redactDiagnosticText : diagnosticExcerpt);
  const lines = prepared.split("\n");
  const lineLimit = structured ? TERMINAL_EXCERPT_LINES : TERMINAL_SELECTION_LINES;
  let output = lines.slice(-lineLimit).join("\n").trim();
  let clipped = lines.length > lineLimit || (structured ? !!raw.truncated :
    prepared.includes("\n…\n") && !sample.includes("\n…\n"));
  if (structured) {
    // Redaction can make the text longer; keep the newest complete UTF-8 characters.
    const bytes = utf8.encode(output);
    if (bytes.length > TERMINAL_EXCERPT_BYTES) {
      let start = bytes.length - TERMINAL_EXCERPT_BYTES;
      while ((bytes[start]! & 0xc0) === 0x80) start++;
      output = new TextDecoder("utf-8", { ignoreBOM: true }).decode(bytes.subarray(start)).trim();
      clipped = true;
    }
  } else if (!output) return null;

  const title = safe(tab).replace(/[\t\r\n\u2028\u2029]/gu, " ") || "Terminal";
  const base = { kind: "terminal-output" as const, title, output, ...(clipped && { truncated: true as const }) };
  let terminalOutput: AssistantTerminalOutput = base;
  if (structured) {
    const snapshot = { ...base, command: safeCommand(raw.command) };
    terminalOutput = "exitCode" in raw ? { ...snapshot, exitCode: raw.exitCode } : { ...snapshot, running: true };
  }
  return {
    title, kind: "terminal", terminalOutput,
    text: terminalOutput.command === undefined ? output : [
      terminalOutput.command,
      terminalOutput.running ? "Still running" : `Exit code: ${terminalOutput.exitCode}`,
      output,
      clipped && "Only part of the output is attached.",
    ].filter(Boolean).join("\n\n"),
  };
}
