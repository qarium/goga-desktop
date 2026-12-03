import { t as tr } from "../shared/i18n";
import { CommandExitError, type Runner } from "./process";
import { basename } from "node:path";
export { buildArchitectureIndex } from "../shared/project-architecture";
import { assertReadActive } from "./read-scope";
import { hasKnownAssistantCredential } from "./assistant/redaction";
import { annotateDesktopFailure, observeDesktopFailure, observedDesktopCommandStderr } from "./desktop-operation-evidence";
import {
  assertOverviewSchemaBounds,
  isNavigableArchitecturePath,
  OVERVIEW_ARCHITECTURE_LIMITS,
  overviewContractSchema,
  overviewSchemaSchema,
  type SchemaCell,
  type CellContract,
} from "../shared/project-architecture";

function overviewCommand(args: string[], env?: NodeJS.ProcessEnv) {
  const operand = args.length === 3 ? args[2] : undefined;
  const redact = operand !== undefined &&
    (!/^[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/.test(operand) ||
      hasKnownAssistantCredential(operand) ||
      Object.values(env ?? {}).some(value => value && operand.includes(value)));
  return {kind:"command" as const,program:"goga" as const,
    args:redact ? [...args.slice(0,2),"[redacted]"] : args,
    ...(redact && {redacted:true as const})};
}
function invalidResponse(message: string, command: ReturnType<typeof overviewCommand>) {
  return annotateDesktopFailure(Error(message),{command,failure:{code:"invalid-result"}});
}

async function readJson(
  runner: Runner,
  executable: string,
  root: string,
  args: string[],
  env?: NodeJS.ProcessEnv,
): Promise<unknown> {
  assertReadActive();
  const commandFact = overviewCommand(args,env);
  // NodeRunner owns process limits, timeout and request-local cancellation.
  // Never combine stderr (plugin diagnostics) with the public JSON stdout.
  let stdout: string;
  try {
    ({ stdout } = await (env === undefined
      ? runner.command(executable, args, root)
      : runner.command(executable, args, root, env)));
  } catch (error) {
    assertReadActive();
    // Only enrich a confirmed process exit, not cancellation, shutdown or
    // other lifecycle failures. Streams remain host-only diagnostic data.
    const failure = observeDesktopFailure(error);
    if (!(error instanceof CommandExitError)) {
      if (failure && error instanceof Error) annotateDesktopFailure(error,{failure,command:commandFact});
      throw error;
    }
    const word = (value: string) =>
      /^[\w./-]+$/.test(value) ? value : JSON.stringify(value);
    const command = [basename(executable), ...args].map(word).join(" ");
    const stderr = failure?.exitCode !== undefined ? observedDesktopCommandStderr(error, env) : undefined;
    throw annotateDesktopFailure(new CommandExitError(
      error.exitCode === null
        ? tr("host.theCommandCommandWasInterruptedByASignal", { command: command })
        : tr("host.theCommandCommandExitedWithCodeExitcode", { command: command, exitCode: error.exitCode }),
      error.exitCode,
      error.stdout,
      error.stderr,
    ),{failure:failure && { ...failure, ...(stderr && { stderr }) },command:commandFact});
  }
  assertReadActive();
  if (
    Buffer.byteLength(stdout, "utf8") > OVERVIEW_ARCHITECTURE_LIMITS.outputBytes
  )
    throw annotateDesktopFailure(Error(tr("host.theGogaResponseExceedsTheOverviewSizeLimit")),{
      command:commandFact,failure:{code:"output-limit"},
    });
  try {
    return JSON.parse(stdout);
  } catch {
    throw invalidResponse(tr("host.gogaReturnedInvalidOverviewJson"),commandFact);
  }
}

export async function readOverviewSchema(
  runner: Runner,
  executable: string,
  root: string,
  env?: NodeJS.ProcessEnv,
): Promise<SchemaCell[]> {
  const args = ["schema"];
  const raw = await readJson(runner, executable, root, args, env);
  try { assertOverviewSchemaBounds(raw); }
  catch (error) {
    if (error instanceof Error) annotateDesktopFailure(error,{command:overviewCommand(args,env),failure:{code:"invalid-result"}});
    throw error;
  }
  const parsed = overviewSchemaSchema.safeParse(raw);
  if (!parsed.success)
    throw invalidResponse(tr("host.gogaReturnedAnInvalidSchemaStructure"),overviewCommand(args,env));
  return parsed.data;
}

export async function readOverviewContract(
  runner: Runner,
  executable: string,
  root: string,
  cell: string,
  env?: NodeJS.ProcessEnv,
): Promise<CellContract> {
  if (!isNavigableArchitecturePath(cell))
    throw Error(tr("host.invalidContractPath"));
  const args = ["contract", "--", cell];
  const raw = await readJson(
    runner,
    executable,
    root,
    args,
    env,
  );
  const parsed = overviewContractSchema.safeParse(raw);
  if (!parsed.success || !Object.hasOwn(parsed.data, cell))
    throw invalidResponse(tr("host.gogaReturnedAnInvalidContractStructureForTheSelectedPath"),overviewCommand(args,env));
  return parsed.data[cell];
}
