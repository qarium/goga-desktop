import { usesOpenCodeEndpoint } from "../shared/assistant";
import type { BrowserWindow, IpcMain } from "electron";
import path from "node:path";
import { mkdir, lstat, realpath } from "node:fs/promises";
import type { AssistantAPI } from "../shared/assistant";
import { savedOpenCodeEndpoint, type SavedEndpointProvider } from "../host/assistant/opencode-reply-routing";
import { validOpenCodeEndpointConnection } from "../host/assistant/model-gateway";
import { t } from "../shared/i18n";
import type { ScopeRef } from "../shared/context";
import type { AssistantDemoAccess } from "../host/assistant/demo-access";
import type { HostService } from "../host/service";
import { createFocusedDesktopDiagnosticReader, type DesktopDiagnosticsJournal } from "../host/desktop-diagnostics";
import type { TerminalPresetCrypto } from "../host/terminal-preset-store";
import { readOptionalSourceFile } from "../host/project-documents";
import { bindOpenCodeAdminProjection, prepareOpenCodeAdminCreation } from "../host/assistant/opencode-admin-projection";
import { composeOpenCodeAssistant } from "../host/assistant/opencode-main-composition";
import { bindOpenCodeContext, bindOpenCodeTopic } from "../host/assistant/opencode-topic";
import { startOpenCodeDockerChat } from "../host/assistant/opencode-docker-chat";
import { createOpenCodePipelineInfoBash } from "../host/assistant/opencode-pipeline-info-bash";
import { createSelectedOpenCodeShell } from "../host/assistant/opencode-selected-shell";
import { createOpenCodeEgressTrust } from "../host/assistant/opencode-egress-trust";
import { startDirectOpenCodeSDKChat, startOpenCodeSDKChat } from "../host/assistant/opencode-sdk-chat";
import type { OpenCodeRuntimeFactory } from "../host/assistant/opencode-runtime";
import { stageOpenCodeSDKRuntime } from "../host/assistant/opencode-sdk-launcher";
import { fetchOpenCodePublicPage } from "../host/assistant/opencode-public-page";
import { registerOpenCodePublicationIPC } from "./opencode-publication-ipc";

// Qualified by the combined signed Desktop managed-topic acceptance for Bash,
// reviewed edits, Exa, page reads and interrupted session recovery. Main still
// requires packaged pinned assets; only the direct shared SDK admits endpoint providers.
export const desktopOpenCodeChatGPTQualified = true;

export { desktopNativeOpenCodeManifestSHA } from "./opencode-native-build-seal";

/** Install only for a deliberately qualified, signed Desktop build. This is
 * the same AssistantAPI, panel and runtime for every admitted model provider. */
export function mountDesktopOpenCode(input: {
  skillLibrary?:import("../host/assistant/skill-library").AssistantSkillLibrary;
  ipc: IpcMain;
  window: BrowserWindow;
  shellURL: string;
  legacy: AssistantAPI;
  home: string;
  crypto: TerminalPresetCrypto;
  service: HostService;
  diagnostics?: DesktopDiagnosticsJournal;
  diagnosticsWorkspace?: string;
  demoAccess?(scope: ScopeRef): Promise<AssistantDemoAccess | undefined>;
  runtime: { type:"docker"; resources:string } |
    { type:"sdk"; resources:string; manifestSha256:string; direct?:true };
  /** Main-only injectable network transport (never IPC). Defaults to the endpoint-specific pinned fetch. */
  providerUpstream?: typeof fetch;
  providerCredential?(profile: Readonly<SavedEndpointProvider>, signal: AbortSignal): Promise<string | undefined>;
  /** @deprecated use providerCredential */
  qwenCredential?(profile: Readonly<SavedEndpointProvider>, signal: AbortSignal): Promise<string | undefined>;
  account?: {
    accessToken(id: string, signal: AbortSignal): Promise<string>;
    list(): Promise<readonly { id: string; connected: boolean; planPermission: boolean }[]>;
  };
}) {
  const runtime = input.runtime;
  const diagnostics = input.diagnostics;
  const readDesktopDiagnostics = diagnostics && createFocusedDesktopDiagnosticReader(diagnostics);
  const diagnosticsWorkspace = input.diagnosticsWorkspace;
  async function bindApplication() {
    if (!diagnosticsWorkspace) throw Error("Application diagnostics unavailable");
    await mkdir(diagnosticsWorkspace, {mode:0o700}).catch((error:NodeJS.ErrnoException)=>{
      if (error.code !== "EEXIST") throw error;
    });
    const target = await realpath(diagnosticsWorkspace);
    async function identify() {
      const info = await lstat(diagnosticsWorkspace!,{bigint:true});
      if (target !== diagnosticsWorkspace || !info.isDirectory() ||
          (process.getuid && info.uid !== BigInt(process.getuid())) || (info.mode & 0o077n))
        throw Error("Application diagnostics unavailable");
      return {path:target,dev:info.dev,ino:info.ino};
    }
    const workdir = await identify();
    const owner = await input.service.assistantOwner(null);
    return {owner,workdir,async checkOwner() {
      const actual = await identify();
      if (actual.dev !== workdir.dev || actual.ino !== workdir.ino || await input.service.assistantOwner(null) !== owner)
        throw Error("Application diagnostics unavailable");
    }};
  }
  const direct = runtime.type === "sdk" && runtime.direct === true;
  const publication = direct ? undefined : registerOpenCodePublicationIPC(input.ipc, input);
  const runtimeLifetime = new AbortController();
  let staging: ReturnType<typeof stageOpenCodeSDKRuntime> | undefined;
  let disposal: Promise<void> | undefined;
  const prepareRuntime = () => {
    if (runtime.type !== "sdk") throw Error("Native OpenCode runtime unavailable");
    // Verify and stage one immutable worker bundle per window lifetime.
    if (!staging) {
      const attempt = stageOpenCodeSDKRuntime({
        resources:runtime.resources,
        expectedManifestSha256:runtime.manifestSha256,
        signal:runtimeLifetime.signal,
      });
      staging = attempt;
      void attempt.catch(() => { if (staging === attempt) staging = undefined; });
    }
    return staging;
  };
  const startSDK: OpenCodeRuntimeFactory = async (worker, signal) => {
    const staged = await prepareRuntime();
    signal.throwIfAborted();
    return (direct ? startDirectOpenCodeSDKChat : startOpenCodeSDKChat)({
      ...worker, prepare:staged.prepare, exa:globalThis.fetch,
      ...(input.providerUpstream && worker.provider && {inference:input.providerUpstream}),
      web:(url, active) => fetchOpenCodePublicPage(url,{signal:active,reviewedQuery:direct}),
    }, signal);
  };
  const mounted = composeOpenCodeAssistant(input.legacy, {
    skillLibrary:input.skillLibrary,
    home: input.home,
    crypto: input.crypto,
    nativeModes: runtime.type === "sdk",
    demoAccess: input.demoAccess,
    owner: scope => bindOpenCodeTopic(input.service, scope),
    providerCredential: input.providerCredential ?? input.qwenCredential,
    accessToken: (id, signal) => {
      if (!input.account) throw Error(t("assistantHost.unsupported"));
      return input.account.accessToken(id,signal);
    },
    accountLinked: async id => !!input.account && (await input.account.list()).some(row => row.id === id && row.connected && row.planPermission),
    // The projected runtime only admits a saved linked ChatGPT profile.
    select: () => true,
    ...(direct && {direct: {
      bind: scope => bindOpenCodeContext(input.service, scope),
      projectShell: (scope, owner, workdir, signal) =>
        input.service.assistantProjectShell(scope, owner, workdir, signal),
      ...(diagnostics && readDesktopDiagnostics && {
        ...(diagnosticsWorkspace && {bindApplication}),
        loadDiagnostic: readDesktopDiagnostics,
      }),
      select: () => true,
      start: startSDK,
    }}),
    ...(publication && {
      async topicTools(scope, signal) {
        signal.throwIfAborted();
        const context = await bindOpenCodeTopic(input.service, scope);
        signal.throwIfAborted();
        return { pipelineInfo: createOpenCodePipelineInfoBash(input.service, context) };
      },
      ...(runtime.type === "sdk" && {
        async workspace(scope, signal) {
          signal.throwIfAborted();
          const context = await bindOpenCodeTopic(input.service, scope);
          signal.throwIfAborted();
          return Object.freeze({
            source: context.workdir,
            async project(relative, active) {
              return bindOpenCodeAdminProjection(input.service, context, relative, publication.dispatchApprovedPatch, active);
            },
            async create(relative, text, active) {
              return prepareOpenCodeAdminCreation(input.service, context, relative, text, publication.dispatchApprovedPatch, active);
            },
          });
        },
      }),
      async project(scope, relative, signal) {
        const context = await bindOpenCodeTopic(input.service, scope);
        const selected = await bindOpenCodeAdminProjection(input.service, context, relative,
          publication.dispatchApprovedPatch, signal);
        return {
          projectedFile: selected,
          shellForProjection(projected) {
            return createSelectedOpenCodeShell(projected.relative, {
              async saved(active) {
                active.throwIfAborted();
                await context.checkOwner();
                const { exists, text } = await readOptionalSourceFile(context.workdir.path, relative, context.workdir);
                if (!exists) throw Error("Selected OpenCode file unavailable");
                await context.checkOwner();
                active.throwIfAborted();
                return text;
              },
              guest: projected.read,
            });
          },
        };
      },
    }),
    async start(worker, signal) {
      if (runtime.type === "sdk") return startSDK(worker, signal);
      const trust = await createOpenCodeEgressTrust(signal);
      try {
        const leaf = await trust.leaf("mcp.exa.ai");
        return await startOpenCodeDockerChat({ ...worker,
          socket: path.join(input.home, ".docker", "run", "docker.sock"),
          resources: runtime.resources,
          exa: async () => ({ ...leaf, publicCa: trust.publicCa, fetch: globalThis.fetch, close: trust.close }),
          web: { leaf: trust.leaf, read: (url, requestSignal) => fetchOpenCodePublicPage(url, { signal: requestSignal }) },
        }, signal);
      } catch (error) {
        await trust.close().catch(() => {});
        throw error;
      }
    },
  });
  const legacyCheck = mounted.assistant.checkConnection;
  mounted.assistant.checkConnection = async (id) => {
    const row = (await input.legacy.listConnections()).find(p => p.id === id);
    if (!usesOpenCodeEndpoint(row)) return legacyCheck(id);
    try {
      const credential=input.providerCredential ?? input.qwenCredential;
      if (!direct || !credential) throw Error("Direct OpenCode unavailable");
      if (!savedOpenCodeEndpoint(row) || !validOpenCodeEndpointConnection(row.model, {kind:row.agent, endpoint:row.endpoint,custom:row.auth === "codex-custom"},
          await credential(row, runtimeLifetime.signal) ?? ""))
        return {available:false,message:t("assistantHost.openCodeProviderConfiguration")};
      await prepareRuntime(); // Same pinned app bits as Send; no inference and no legacy fallback.
      return {available:true,message:t("assistantHost.openCodeComponentReady")};
    } catch {return {available:false,message:t("assistantHost.unsupported")};}
  };
  return {
    assistant: mounted.assistant,
    dispose() {
      return disposal ??= (async () => {
        publication?.dispose();
        // An approved native job can outlive its turn. Keep its worker and
        // event channel alive until it confirms Stop and persists the receipt.
        await mounted.dispose();
        runtimeLifetime.abort();
        await staging?.then(runtime => runtime.close(), () => {});
      })().catch(error => {
        // A failed quit leaves the window open; retry must observe the job
        // again, not replay a command or reuse the previous rejected Promise.
        disposal=undefined;
        throw error;
      });
    },
  };
}

// Backwards-compatible import name for existing build qualification scripts.
export { mountDesktopOpenCode as mountOpenCodeChatGPT };
