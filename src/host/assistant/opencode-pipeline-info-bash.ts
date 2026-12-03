import { createHash } from "node:crypto";
import type { HostService } from "../service";
import {
  pipelineBashCommandForPath,
  pipelineBashRequest,
} from "./pipeline-bash";
import { pipelineInfoResultSchema } from "./pipeline-info-result";
import type { bindOpenCodeTopic } from "./opencode-topic";
import type { OpenCodeCompletedShell } from "./opencode-shell";

type PipelineInfoHost = Pick<
  HostService,
  "assistantPipelineInfoBaseline" | "assistantPipelineInfo"
>;
type Topic = Pick<
  Awaited<ReturnType<typeof bindOpenCodeTopic>>,
  "scope" | "workdir" | "checkOwner"
>;
const changed = () => Error("OpenCode pipeline inspection unavailable");

export function classifyOpenCodePipelineInfoCommand(
  command: string,
): string | undefined {
  try {
    return pipelineBashRequest({ command }).path;
  } catch {
    return undefined;
  }
}

/** Trusted Main binding for one managed topic. A native shell carrier requests
 * this capability only for the exact fixed command, never arbitrary host Bash. */
export function createOpenCodePipelineInfoBash(
  host: PipelineInfoHost,
  topic: Topic,
) {
  const { scope, workdir } = topic;
  async function capture(path: string, signal: AbortSignal) {
    signal.throwIfAborted();
    await topic.checkOwner();
    signal.throwIfAborted();
    const { version, settingsVersion } =
      await host.assistantPipelineInfoBaseline(scope, path, workdir, signal);
    await topic.checkOwner();
    signal.throwIfAborted();
    if (!/^[a-f0-9]{64}$/.test(version) || typeof settingsVersion !== "string" || !settingsVersion ||
        settingsVersion.length > 4096) throw changed();
    return { version, settingsVersion };
  }
  return {
    async qualify(path: string, signal: AbortSignal) {
      if (!pipelineBashCommandForPath(path)) return;
      let baseline;
      try {
        baseline = await capture(path, signal);
      } catch {
        return;
      }
      const { version, settingsVersion } = baseline;
      let consumed = false;
      async function assertCurrent(active: AbortSignal) {
        const current = await capture(path, active);
        if (
          current.version !== version ||
          current.settingsVersion !== settingsVersion
        )
          throw changed();
      }
      return {
        // Machine identity for the executed check, never a localized warning
        // or the launch settings themselves. A later approved edit changes it.
        identity: JSON.stringify([version, createHash("sha256").update(settingsVersion).digest("hex")]),
        assertCurrent,
        async run(active: AbortSignal) {
          if (consumed) throw changed();
          consumed = true;
          await assertCurrent(active);
          // HostService uses the configured launcher and a fixed argv, with
          // owner/settings/file checks before and after. Do not pass "bash":
          // the stock ACP Bash transport already satisfies the tool contract.
          const info = pipelineInfoResultSchema.parse(
            await host.assistantPipelineInfo(
              scope,
              path,
              workdir,
              active,
              version,
              settingsVersion,
            ),
          );
          await topic.checkOwner();
          active.throwIfAborted();
          const receipt = JSON.stringify({
            operation: "pipeline_info",
            path,
            ...info,
          });
          const stdout = Buffer.from(receipt + "\n", "utf8");
          const accepted = info.exitCode === 0 && info.reason === undefined;
          const shell: OpenCodeCompletedShell = Object.freeze({
            kind: "completed",
            stdout: accepted ? stdout : Buffer.alloc(0),
            stderr: accepted ? Buffer.alloc(0) : stdout,
            // Unknown or unverifiable is not native Bash success; keep the
            // underlying process exit code intact inside the verified receipt.
            exitCode: accepted ? 0 : info.exitCode || 125,
          });
          return Object.freeze({ receipt, shell });
        },
      };
    },
  };
}

export type OpenCodePipelineInfoBash = ReturnType<
  typeof createOpenCodePipelineInfoBash
>;
