import { z } from "zod";
import type { ByteCommand } from "../process";
import type { ToolInvocation } from "./tool-server";
import { isCreatedProjectPipelinePath } from "./workspace-create-pipeline";

const prefix = "goga pipeline ", suffix = " --info";
const folder = ".goga/pipelines/", extension = ".yml";
const maxCommandLength = prefix.length + 180 + suffix.length;
// A single unquoted catalog stem, with an absolute end-of-input check.
const bashStem = /^[\p{L}\p{N}_][\p{L}\p{N}\p{M}_.-]*(?![\s\S])/u;
const commandInput = z.object({ command: z.string().max(maxCommandLength) }).strict();
const allowedCommand = (stem: string) => prefix + stem + suffix;

export const pipelineBash = {
  name: "bash",
  description: "Inspect a saved pipeline in the current workspace. The only allowed command is goga pipeline <name> --info, with one unquoted pipeline name; no other commands, options, shell operators, or workspace overrides. Desktop authorizes the check and returns verified findings. Waiting is not success.",
  inputSchema: {
    type: "object", additionalProperties: false, required: ["command"],
    properties: { command: {
      type: "string", maxLength: maxCommandLength,
      description: "A single fixed Goga inspection command, for example: goga pipeline demo --info.",
    } },
  },
} as const satisfies ToolInvocation["list"][number];

function checkableStem(stem: string) {
  return bashStem.test(stem) && isCreatedProjectPipelinePath(folder + stem + extension);
}

export function pipelineBashCommandForPath(path: string): string | undefined {
  if (!isCreatedProjectPipelinePath(path)) return undefined;
  const stem = path.slice(folder.length, -extension.length);
  return checkableStem(stem) ? allowedCommand(stem) : undefined;
}

export function pipelineBashRequest(input: unknown) {
  const { command } = commandInput.parse(input);
  const stem = command.slice(prefix.length, -suffix.length);
  if (command !== allowedCommand(stem) || !checkableStem(stem))
    throw Error("Unsupported Bash inspection command.");
  return { kind: "pipeline.info", path: folder + stem + extension, launch: "bash" } as const;
}

export function assistantPipelineBashInvocation(
  executable: string, stem: string, env: NodeJS.ProcessEnv,
): Pick<ByteCommand, "executable" | "args" | "env"> {
  if (!checkableStem(stem)) throw Error("Unsupported Bash inspection command.");
  // NodeRunner merges the inherited environment before spawning. Explicitly
  // unset loader and shell startup inputs from either source, including for
  // a configured launcher that is itself a shell script.
  const childEnv = { ...env };
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)]))
    if (/^(?:BASH_|DYLD_|LD_)/.test(key) || ["ENV", "SHELLOPTS", "PS4"].includes(key))
      childEnv[key] = undefined;
  return {
    executable: "/bin/bash",
    // Bash is only a fixed trampoline. Neither the text from the tool nor the
    // configured executable can change the script; both CLI values are argv.
    args: ["--noprofile", "--norc", "-p", "-c", 'exec -- "$1" pipeline "$2" --info', "bash", executable, stem],
    env: childEnv,
  };
}
