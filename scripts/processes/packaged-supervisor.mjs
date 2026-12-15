import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runSmokeCommand } from "../smoke-command.mjs";

const stages = new Set(["fixture", "app-launch", "cdp-port", "cdp-connect", "first-page", "preload",
  "settings", "settings-read-before", "settings-add-blank", "settings-leave-blank", "settings-check-blank", "settings-reopen", "settings-fill", "settings-save", "settings-leave-saved", "settings-check-saved", "settings-global", "settings-global-profiles", "settings-global-back",
  "diagram", "workflow", "toolbar", "yaml", "save", "library", "reorder", "long-diagram", "shutdown"]);
export function checkpoint(stage) {
  if (!stages.has(stage)) throw Error("Unknown Processes smoke stage");
  process.stderr.write("processes-stage:" + stage + "\n");
}

// Both standalone CI and the mounted release use exactly one process-group owner.
// The private directory belongs to the supervisor, even when the worker is killed.
export async function runPackagedProcesses(app, { command = runSmokeCommand, options = {},
  base = tmpdir(), report = stage => console.error("Processes smoke:", stage) } = {}) {
  const root = await realpath(await mkdtemp(path.join(base, "goga-processes-ui-")));
  let stage = "fixture", pending = "", cause;
  const observe = chunk => {
    const lines = (pending + chunk.toString("utf8")).split("\n");
    pending = lines.pop().slice(-128);
    for (const line of lines) {
      const failure = /^processes-failure:(action-timeout|assertion|worker)$/.exec(line);
      if (failure && !cause) { cause = failure[1]; report(stage + " (" + cause + ")"); }
      const next = line.slice("processes-stage:".length);
      if (line.startsWith("processes-stage:") && stages.has(next)) {
        stage = next;
        report(stage);
      }
    }
  };
  try {
    const result = await command(process.execPath, [
      fileURLToPath(new URL("./packaged.mjs", import.meta.url)), app, "--owned", root,
    ], { ...options, timeout: 90_000, onStderr: observe });
    return result.stdout;
  } catch (error) {
    const timeout = error instanceof Error && error.message.startsWith("Smoke command timed out");
    throw Error("Processes smoke " + (timeout ? "timed out" : "failed") + " at stage: " + stage + (cause ? " (" + cause + ")" : ""));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
