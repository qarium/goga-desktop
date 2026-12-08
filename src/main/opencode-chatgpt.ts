import type { BrowserWindow, IpcMain } from "electron";
import path from "node:path";
import { mkdir, lstat, realpath } from "node:fs/promises";
import type { AssistantAPI } from "../shared/assistant";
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
// requires packaged pinned assets and admits only a saved linked ChatGPT.
export const desktopOpenCodeChatGPTQualified = true;

export { desktopNativeOpenCodeManifestSHA } from "./opencode-native-build-seal";

/** Install only for a deliberately qualified, signed Desktop build. This is
 * the same AssistantAPI and panel. No other connection goes through OpenCode. */
export function mountOpenCodeChatGPT(input: {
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
  account: {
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
  const startSDK: OpenCodeRuntimeFactory = async (worker, signal) => {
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
    const staged = await staging;
    signal.throwIfAborted();
    return (direct ? startDirectOpenCodeSDKChat : startOpenCodeSDKChat)({
      ...worker, prepare:staged.prepare, exa:globalThis.fetch,
      web:(url, active) => fetchOpenCodePublicPage(url,{signal:active}),
    }, signal);
  };
  const mounted = composeOpenCodeAssistant(input.legacy, {
    home: input.home,
    crypto: input.crypto,
    nativeModes: runtime.type === "sdk",
    demoAccess: input.demoAccess,
    owner: scope => bindOpenCodeTopic(input.service, scope),
    accessToken: (id, signal) => input.account.accessToken(id, signal),
    accountLinked: async id => (await input.account.list()).some(row => row.id === id && row.connected && row.planPermission),
    // The composition checks managed topic + exact saved linked ChatGPT.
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
  return {
    assistant: mounted.assistant,
    dispose() {
      return disposal ??= (async () => {
        publication?.dispose();
        const closing = mounted.dispose();
        runtimeLifetime.abort();
        try { await closing; }
        finally { await staging?.then(runtime => runtime.close(), () => {}); }
      })();
    },
  };
}
