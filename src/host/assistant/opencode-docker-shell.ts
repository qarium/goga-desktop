import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { t } from "../../shared/i18n";
import type { AssistantWorkingDirectory } from "./domain";
import type { OpenCodeScopedShell } from "./opencode-runtime";
import {
  classifyOpenCodePipelineInfoCommand,
  type OpenCodePipelineInfoBash,
} from "./opencode-pipeline-info-bash";
import { startOpenCodeGuestShellCarrier } from "./opencode-shell-carrier";
import {
  openCodeShellRelay,
  spawnReadOnlyOpenCodeShell,
  type OpenCodeShellLaunch,
} from "./opencode-shell";

const guestCwd = "/lab/project" as const;
const validRevision = /^[a-f0-9]{64}$/;
const refused = () => Error("OpenCode shell workspace revision changed");

export type OpenCodeDockerShellInput = OpenCodeScopedShell;

function shellCommand(request: RequestPermissionRequest) {
  const { kind, rawInput } = request.toolCall;
  if (
    kind !== "execute" ||
    rawInput === null ||
    typeof rawInput !== "object" ||
    Array.isArray(rawInput) ||
    Object.keys(rawInput).length !== 2 ||
    !Object.hasOwn(rawInput, "command") ||
    !Object.hasOwn(rawInput, "workdir")
  )
    return;
  const { command, workdir } = rawInput as {
    command?: unknown;
    workdir?: unknown;
  };
  if (
    workdir !== guestCwd ||
    typeof command !== "string" ||
    !command.trim() ||
    Buffer.byteLength(command) > 16_384 ||
    /[\x00-\x08\x0b-\x1f\x7f\p{Cs}]/u.test(command)
  )
    return;
  return command;
}

export async function createOpenCodeDockerShell(
  input: OpenCodeDockerShellInput | undefined,
  guest: { id: string; assertReady(): Promise<void> },
  worker: {
    startShell(): Promise<
      Pick<ChildProcessWithoutNullStreams, "stdin" | "stdout" | "kill">
    >;
  },
  owner: () => Promise<void>,
  lifetime: AbortSignal,
  pipelineInfo?: OpenCodePipelineInfoBash,
) {
  const scope = Object.freeze({ id: guest.id, cwd: guestCwd });
  const pin = input?.pinHostRevision.bind(input);
  const parity = input?.revisionParity.bind(input);
  async function revision(signal: AbortSignal) {
    try {
      signal.throwIfAborted();
      await owner();
      await guest.assertReady();
      const pair = await parity?.(scope, signal);
      if (
        signal.aborted ||
        !pair ||
        typeof pair.hostRevision !== "string" ||
        !validRevision.test(pair.hostRevision) ||
        pair.hostRevision !== pair.guestRevision
      )
        return;
      return pair.hostRevision;
    } catch {
      return;
    }
  }
  const generic = !!(await revision(lifetime));
  if ((!generic && !pipelineInfo) || lifetime.aborted) return;
  const receipts = new Map<string, string>();
  const nonce = randomBytes(32).toString("hex");
  let retired = false;
  let active: { release(): Promise<void> } | undefined;

  return {
    nonce,
    async qualify(request: RequestPermissionRequest) {
      if (retired || lifetime.aborted || active) return;
      const command = shellCommand(request);
      if (!command) return;
      const pipeline = classifyOpenCodePipelineInfoCommand(command);
      const toolId = request.toolCall.toolCallId;
      if (typeof toolId !== "string" || !toolId || toolId.length > 256) return;
      receipts.delete(toolId);
      if (pipeline ? !pipelineInfo : !generic) return;
      // If this file is also projected, the native editor's bytes must agree.
      // Other saved pipelines never acquire a general shell or project mount.
      const checkProjection = !pipeline || input?.relative === pipeline;
      const approvedRevision = checkProjection
        ? await revision(lifetime)
        : undefined;
      if (checkProjection && !approvedRevision) return;
      const inspection = pipeline
        ? await pipelineInfo?.qualify(pipeline, lifetime)
        : undefined;
      if (pipeline && !inspection) return;
      async function assertCurrent(signal: AbortSignal) {
        signal.throwIfAborted();
        await owner();
        await guest.assertReady();
        await inspection?.assertCurrent(signal);
        if (checkProjection && (await revision(signal)) !== approvedRevision)
          throw refused();
        signal.throwIfAborted();
      }
      if (active || retired || lifetime.aborted) return;
      return {
        label: "shell" as const,
        bashPreview: pipeline ? "pipeline-info" as const : "command" as const,
        detail: pipeline
          ? command + "\n\n" + t("assistant.pipelineInfoRuntime")
          : command,
        async prepare(approvalSignal: AbortSignal) {
          const signal = AbortSignal.any([approvalSignal, lifetime]);
          if (active || retired || signal.aborted) return false as const;
          try {
            await assertCurrent(signal);
          } catch {
            return false as const;
          }
          if (active || retired || signal.aborted) return false as const;

          let closing: Promise<void> | undefined;
          const releases: Array<() => unknown> = [];
          const release = () => {
            if (!closing) {
              signal.removeEventListener("abort", abort);
              closing = (async () => {
                for (const cleanup of releases.splice(0).reverse()) {
                  try {
                    await cleanup();
                  } catch {
                    /* only owned handles */
                  }
                }
                if (active === lease) active = undefined;
              })();
            }
            return closing;
          };
          const abort = () => {
            void release();
          };
          const lease = { release };
          active = lease;
          signal.addEventListener("abort", abort, { once: true });
          async function track(close: () => unknown) {
            if (closing || signal.aborted || retired) {
              try {
                await close();
              } catch {
                /* only owned handles */
              }
              throw refused();
            }
            releases.push(close);
          }

          try {
            let workspace: AssistantWorkingDirectory | undefined;
            if (!inspection) {
              if (!approvedRevision || !pin) throw refused();
              const pinned = await pin(approvedRevision, signal);
              if (!pinned) throw refused();
              await track(() => pinned.release());
              if (pinned.revision !== approvedRevision) throw refused();
              await assertCurrent(signal);
              workspace = Object.freeze({ ...pinned.workspace });
            }
            const root = await mkdtemp("/private/tmp/goga-oc-bash-");
            await track(() => rm(root, { recursive: true, force: true }));
            const scratch = path.join(root, "scratch");
            if (!inspection) await mkdir(scratch, { mode: 0o700 });
            if (signal.aborted || retired || closing) throw refused();
            let activated = false;
            let launch: Promise<OpenCodeShellLaunch> | undefined;
            let reaped: Promise<void> | undefined;
            const relay = await openCodeShellRelay({
              socketPath: path.join(root, "shell.sock"),
              launch(exact, carrierSignal) {
                // Re-read ownership and any selected projection after the
                // one-shot admission and immediately before launch.
                if (launch || !activated) throw refused();
                const execution = AbortSignal.any([signal, carrierSignal]);
                launch = (async () => {
                  if (exact !== command || active !== lease) throw refused();
                  await assertCurrent(execution);
                  if (active !== lease || execution.aborted || retired)
                    throw refused();
                  if (inspection) {
                    const { receipt, shell } = await inspection.run(execution);
                    if (active !== lease || execution.aborted || retired)
                      throw refused();
                    if (receipts.size >= 16)
                      receipts.delete(receipts.keys().next().value!);
                    receipts.set(toolId, receipt);
                    return shell;
                  }
                  if (!workspace) throw refused();
                  const child = await spawnReadOnlyOpenCodeShell(
                    workspace,
                    scratch,
                    exact,
                  );
                  reaped = new Promise<void>((done) =>
                    child.once("close", () => done()),
                  );
                  return child;
                })();
                return launch;
              },
            });
            await track(async () => {
              await relay.close();
              await launch?.catch(() => {});
              await reaped;
            });
            await assertCurrent(signal);
            const process = await worker.startShell();
            await track(() => process.kill("SIGTERM"));
            const carrier = startOpenCodeGuestShellCarrier({
              command,
              nonce,
              socketPath: relay.path,
              authorizeHost: (exact) => relay.allow(exact),
              stdio: {
                stdin: process.stdin,
                stdout: process.stdout,
                stop: () => {},
              },
            });
            await track(() => carrier.close());
            void carrier.done.finally(release).catch(() => {});
            await carrier.ready;
            await assertCurrent(signal);
            if (active !== lease || signal.aborted || retired) throw refused();
            return {
              activate() {
                if (activated || signal.aborted || retired || active !== lease)
                  throw refused();
                try {
                  carrier.activate();
                  activated = true;
                } catch (error) {
                  void release();
                  throw error;
                }
              },
            };
          } catch {
            await release();
            return false as const;
          }
        },
      };
    },
    takePipelineInfoReceipt(toolCallId: string) {
      const receipt = receipts.get(toolCallId);
      receipts.delete(toolCallId);
      return receipt;
    },
    async close() {
      retired = true;
      receipts.clear();
      await active?.release();
    },
  };
}
