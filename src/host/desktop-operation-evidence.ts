import { CommandExitError, CommandOutputLimitError, CommandSpawnError } from "./process";
import { stripVTControlCharacters } from "node:util";
import { hasKnownAssistantCredential, protectedAssistantEnvValues, scrub } from "./assistant/redaction";
import { desktopDiagnosticCommandSchema, desktopDiagnosticStderrBytes, desktopDiagnosticStderrSchema,
  type DesktopDiagnosticInvocation, type DesktopObservedFailure } from "../shared/desktop-diagnostics";

type ObservedExecution = { failure?: DesktopObservedFailure;
  command?: Extract<DesktopDiagnosticInvocation,{kind:"command"}> };
const executions = new WeakMap<Error, ObservedExecution>();
const maxRawCommandStderr = 256 * 1024;
const printable = (value: string) => stripVTControlCharacters(value).replace(/\r\n?/g, "\n")
  .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "");

/** Run at the command boundary while its environment is still known. Truncate
 * only after redaction so the tail cannot contain half of a known credential. */
export function observedDesktopCommandStderr(
  error: CommandExitError, env: NodeJS.ProcessEnv = {},
): DesktopObservedFailure["stderr"] {
  const raw = error.stderr;
  if (!raw || raw.length > maxRawCommandStderr || Buffer.byteLength(raw) > maxRawCommandStderr) return;
  const secrets = protectedAssistantEnvValues(Object.fromEntries(
    Object.entries({ ...process.env, ...env }).filter((row): row is [string,string] => typeof row[1] === "string"),
  ));
  if (secrets.length > 512 || secrets.reduce((n, value) => n + value.length, 0) > 128 * 1024) return;
  const masks = [...new Set(secrets.flatMap(value => {
    const clean = printable(value);
    return [value, clean, JSON.stringify(value).slice(1, -1), encodeURIComponent(clean)];
  }).filter(Boolean))].sort((left, right) => right.length - left.length);
  const hide = (value: string) => {
    for (const mask of masks) value = value.replaceAll(mask, "\ue000");
    return value;
  };
  // Mask both before and after removing formatting escapes. The temporary
  // marker isn't passed to scrub or to the journal.
  let safe = hide(printable(hide(raw)));
  safe = scrub(safe.replace(/\ue000/g, "[redacted]")).split("\n")
    .map(line => hasKnownAssistantCredential(line) ? "[redacted]" : line).join("\n").trim();
  if (!safe || hasKnownAssistantCredential(safe)) return;
  const bytes = Buffer.from(safe);
  const truncated = bytes.length > desktopDiagnosticStderrBytes;
  const text = truncated
    ? bytes.subarray(bytes.length - desktopDiagnosticStderrBytes).toString().replace(/^\ufffd+/, "").trimStart()
    : safe;
  const result = desktopDiagnosticStderrSchema.safeParse({ text, ...(truncated && { truncated: true as const }) });
  return result.success ? result.data : undefined;
}

const systemReason: Readonly<Record<string, DesktopObservedFailure["code"]>> = Object.freeze({
  EACCES:"permission-denied", EPERM:"permission-denied", ENOENT:"not-found",
  ENOTDIR:"not-directory", EISDIR:"is-directory", ENOSPC:"disk-full", EROFS:"read-only-filesystem",
  EEXIST:"path-conflict", ENOTEMPTY:"directory-not-empty", ELOOP:"symbolic-link-loop",
  EBUSY:"resource-busy", EIO:"io-error", ECONNREFUSED:"connection-refused",
  ECONNRESET:"connection-reset", ETIMEDOUT:"timed-out",
});

/** Closed facts from an actual producer boundary, never descriptions mined
 * from an error string, subprocess output or a renderer's chosen label. */
export function observeDesktopFailure(error: unknown): DesktopObservedFailure | undefined {
  if (error instanceof Error) {
    const found = executions.get(error)?.failure;
    if (found) return found;
  }
  if (error instanceof CommandOutputLimitError) return {code:"output-limit"};
  if (error instanceof CommandExitError) {
    const code = error.exitCode;
    return {code:"command-exit", ...(code !== null && Number.isInteger(code) && code >= 1 && code <= 255 && {exitCode:code})};
  }
  if (!(error instanceof Error)) return;
  const code = (error as NodeJS.ErrnoException).code;
  if (typeof code === "string" && Object.hasOwn(systemReason,code)) return {code:systemReason[code]!};
  if (error instanceof CommandSpawnError) return {code:"command-spawn"};
}

export function observedDesktopCommand(error: unknown): ObservedExecution["command"] {
  return error instanceof Error ? executions.get(error)?.command : undefined;
}

/** Attach reviewed cause/call at the actual executor or parser. Passing
 * through a redaction boundary copies only these facts to the new Error. */
export function annotateDesktopFailure<T extends Error>(error:T, facts: ObservedExecution): T {
  const command = desktopDiagnosticCommandSchema.safeParse(facts.command);
  executions.set(error,{...facts, command:command.success ? command.data : undefined});
  return error;
}
export function preserveDesktopFailure<T extends Error>(source:unknown, visible:T): T {
  const failure = observeDesktopFailure(source);
  const command = observedDesktopCommand(source);
  return failure || command ? annotateDesktopFailure(visible,{failure,command}) : visible;
}
