import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { t } from "../../shared/i18n";
import { classifyOpenCodePipelineInfoCommand, type OpenCodePipelineInfoBash } from "./opencode-pipeline-info-bash";
import type { OpenCodeScopedShell } from "./opencode-runtime";
import type { AssistantWorkingDirectory } from "./domain";
import { openCodeShellRelay, spawnReadOnlyOpenCodeShell } from "./opencode-shell";

const denied = () => Error("Native OpenCode Bash approval unavailable");
const validId = /^[A-Za-z0-9_.:-]{1,256}$/;
const validRevision = /^[a-f0-9]{64}$/;
const workdir = "/lab/project";

/** The worker's verified non-executing SHELL binary can reach only this
 * private socket. Main owns the exact one-shot execution, either a fixed
 * project check or Bash reading the approved projection. */
export async function createOpenCodeSdkShell(input: {
  socket: string;
  sessionId(): string | undefined;
  lifetime: AbortSignal;
  owner(signal: AbortSignal): Promise<void>;
  pipelineInfo?: OpenCodePipelineInfoBash;
  scoped?: OpenCodeScopedShell;
  workspace?: AssistantWorkingDirectory;
  ripgrep?: string;
  relay?: typeof openCodeShellRelay;
  spawn?: typeof spawnReadOnlyOpenCodeShell;
}) {
  type Inspection = NonNullable<Awaited<ReturnType<OpenCodePipelineInfoBash["qualify"]>>>;
  type Plan = { inspection: Inspection } | { revision: string } | { workspace: AssistantWorkingDirectory };
  type Grant = { command: string; toolId: string; signal: AbortSignal; plan: Plan;
    assertCurrent(signal: AbortSignal): Promise<void>; active: boolean };
  let saved: Grant | undefined;
  let executing: Promise<void> | undefined;
  let closed = false;
  let failedCleanup = false;
  let closing: Promise<void> | undefined;
  const receipts = new Map<string, string>();

  async function revision(signal: AbortSignal) {
    if (!input.scoped || signal.aborted) return;
    const session = input.sessionId();
    if (!session || !validId.test(session)) return;
    try {
      await input.owner(signal);
      const pair = await input.scoped.revisionParity(Object.freeze({id:session,cwd:workdir}),signal);
      if (signal.aborted || !pair || !validRevision.test(pair.hostRevision) || pair.hostRevision !== pair.guestRevision)
        return;
      return pair.hostRevision;
    } catch { return; }
  }

  const relay = await (input.relay ?? openCodeShellRelay)({
    socketPath:input.socket,
    async launch(command, connection) {
      const grant = saved;
      if (closed || executing || !grant?.active || grant.command !== command || grant.signal.aborted)
        throw denied();
      const signal = AbortSignal.any([input.lifetime, grant.signal, connection]);
      let settle!: () => void;
      executing = new Promise<void>(resolve => { settle = resolve; });
      const releases: (()=>unknown)[] = [];
      async function finish() {
        if (saved === grant) saved = undefined;
        for (const release of releases.reverse()) {
          try { await release(); } catch { failedCleanup = true; }
        }
        executing = undefined;
        settle();
      }
      let childOwnsCleanup = false;
      try {
        await grant.assertCurrent(signal);
        if ("inspection" in grant.plan) {
          const result = await grant.plan.inspection.run(signal);
          await input.owner(signal);
          signal.throwIfAborted();
          if (receipts.size >= 16) receipts.delete(receipts.keys().next().value!);
          receipts.set(grant.toolId, result.receipt);
          return result.shell;
        }
        let projected: AssistantWorkingDirectory;
        const fullWorkspace = "workspace" in grant.plan;
        if ("workspace" in grant.plan) projected = grant.plan.workspace;
        else {
          const approved = grant.plan.revision;
          const pinned = await input.scoped?.pinHostRevision(approved,signal);
          if (!pinned) throw denied();
          releases.push(() => pinned.release());
          if (pinned.revision !== approved) throw denied();
          projected = pinned.workspace;
        }
        const root = await mkdtemp("/private/tmp/goga-oc-sdk-bash-");
        releases.push(() => rm(root,{recursive:true,force:true}));
        const scratch = path.join(root,"scratch");
        await mkdir(scratch,{mode:0o700});
        await grant.assertCurrent(signal);
        const child = await (input.spawn ?? spawnReadOnlyOpenCodeShell)(Object.freeze({...projected}),scratch,command,
          ...(fullWorkspace ? [{workspaceUtilities:true as const,
            ...(input.ripgrep !== undefined && {ripgrep:input.ripgrep})}] : []));
        childOwnsCleanup = true;
        child.on("error",() => {}); // Relay handles the error and reports failure.
        child.once("close",() => { void finish(); });
        // Even if aborted during spawn, return the owned handle immediately;
        // the relay kills it after a socket close, before releasing the lease.
        return child;
      } finally {
        if (!childOwnsCleanup) await finish();
      }
    },
  });
  const close = () => {
    closed = true;
    saved = undefined;
    input.lifetime.removeEventListener("abort", abort);
    return closing ??= (async () => {
      await relay.close();
      await executing;
      if (failedCleanup) throw denied();
    })();
  };
  const abort = () => { void close().catch(() => {}); };
  input.lifetime.addEventListener("abort", abort, {once:true});
  if (input.lifetime.aborted) {
    await close();
    throw denied();
  }
  return {
    async qualify(request: RequestPermissionRequest) {
      const call = request.toolCall;
      const raw = call.rawInput;
      if (closed || saved || executing || input.lifetime.aborted || !request.sessionId ||
          request.sessionId !== input.sessionId() ||
          call.kind !== "execute" || !validId.test(call.toolCallId) ||
          raw === null || typeof raw !== "object" || Array.isArray(raw) ||
          Object.keys(raw).length !== 2 || !Object.hasOwn(raw, "workdir") ||
          !Object.hasOwn(raw, "command")) return;
      const { command, workdir: requested } = raw as {command?: unknown; workdir?: unknown};
      if (typeof command !== "string" || !command.trim() || Buffer.byteLength(command) > 16_384 ||
          /[\x00-\x08\x0b-\x1f\x7f\p{Cs}]/u.test(command) || requested !== workdir) return;
      const pipeline = classifyOpenCodePipelineInfoCommand(command);
      if (pipeline ? !input.pipelineInfo : !input.scoped && !input.workspace) return;
      // A named check has no general Bash rights. If it is also selected,
      // compare native projection against the exact saved revision as well.
      const compareProjection = !input.workspace && (!pipeline || pipeline === input.scoped?.relative);
      const approvedRevision = compareProjection ? await revision(input.lifetime) : undefined;
      if (compareProjection && !approvedRevision) return;
      const inspection = pipeline ? await input.pipelineInfo?.qualify(pipeline,input.lifetime) : undefined;
      if (pipeline && !inspection) return;
      const plan: Plan = inspection ? { inspection }
        : input.workspace ? { workspace:Object.freeze({...input.workspace}) } : { revision:approvedRevision! };
      const toolId = call.toolCallId;
      async function assertCurrent(signal: AbortSignal) {
        signal.throwIfAborted();
        await input.owner(signal);
        await inspection?.assertCurrent(signal);
        if (compareProjection && await revision(signal) !== approvedRevision) throw denied();
        signal.throwIfAborted();
      }
      if (closed || saved || executing || input.lifetime.aborted) return;
      return {
        label:"shell" as const,
        bashPreview:inspection ? "pipeline-info" as const : "command" as const,
        detail:pipeline ? command + "\n\n" + t("assistant.pipelineInfoRuntime") : command,
        identity: inspection ? JSON.stringify(["pipeline-info",command,inspection.identity])
          : JSON.stringify(["local-shell",command,approvedRevision ?? null]),
        ...(!inspection && {local:true as const}),
        async prepare(approved: AbortSignal) {
          const signal = AbortSignal.any([input.lifetime,approved]);
          try { await assertCurrent(signal); } catch { return false as const; }
          if (closed || saved || executing || signal.aborted) return false as const;
          const grant: Grant = { command,toolId,signal,plan,assertCurrent,active:false };
          saved = grant;
          return { activate() {
            if (closed || saved !== grant || grant.active || signal.aborted) throw denied();
            relay.allow(command);
            grant.active = true;
          } };
        },
      };
    },
    takePipelineInfoReceipt(toolId: string) {
      const receipt = receipts.get(toolId);
      receipts.delete(toolId);
      return receipt;
    },
    close,
  };
}
