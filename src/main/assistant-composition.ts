import path from "node:path";
import { lstat, realpath } from "node:fs/promises";
import { AssistantDomain } from "../host/assistant/domain";
import type { AssistantDemoResolution } from "../host/assistant/demo-access";
import type { ClaudeNativeAccountContext } from "../host/assistant/claude-native-account";
import { createDeferredActionExecutor } from "../host/assistant/deferred-actions";
import { ManagedACP, type ClaudeSessionToolObserver } from "../host/assistant/transport";
import { assistantExecutor } from "../host/assistant/tools";
import type { ChatGPTSignIn } from "../host/assistant/siwc";
import { createFocusedDesktopDiagnosticReader, type DesktopDiagnosticsJournal } from "../host/desktop-diagnostics";
import type { HostService } from "../host/service";
import type { TerminalPresetCrypto } from "../host/terminal-preset-store";
import type { ScopeRef } from "../shared/context";

type DesktopAssistantDependencies = {
  skillLibrary?:import("../host/assistant/skill-library").AssistantSkillLibrary;
  home: string;
  userData: string;
  appPath: string;
  resourcesPath: string;
  packaged: boolean;
  executable: string;
  translatedIntelBuild?: boolean;
  privateRuntimeRoot: string;
  service: HostService;
  crypto: TerminalPresetCrypto;
  nativeClaude: {
    has(id: string): Promise<boolean>;
    assertConnected(id: string, signal?: AbortSignal): Promise<ClaudeNativeAccountContext>;
  };
  chatGPT?: ChatGPTSignIn;
  diagnostics?: DesktopDiagnosticsJournal;
  demoAccess?: (scope: ScopeRef) => Promise<AssistantDemoResolution | undefined>;
  observeClaudeSession?: ClaudeSessionToolObserver;
  customUpstream?: typeof fetch;
};

/** Ordinary Desktop/packaged acceptance share the entire production construction.
 * Callers do not select a tool profile or supply a replacement tool factory. */
export async function createDesktopAssistant(deps: DesktopAssistantDependencies) {
  const { home, userData, privateRuntimeRoot, service, crypto, nativeClaude, chatGPT, diagnostics,
    appPath, resourcesPath, packaged, executable, translatedIntelBuild, observeClaudeSession } = deps;
  const browserSupported = process.platform === "darwin" && process.arch === "arm64";
  const claudeProfile = browserSupported ? await realpath(userData) : undefined;
  return new AssistantDomain(
    home, crypto, (scope) => service.assistantOwner(scope),
    new ManagedACP(
      packaged ? path.join(resourcesPath, "assistant-runtimes", "qwen")
        : path.join(appPath, "node_modules", "@qwen-code", "qwen-code"),
      executable, privateRuntimeRoot, undefined,
      process.platform === "darwin" && process.arch === "x64" && translatedIntelBuild,
      chatGPT, undefined, deps.customUpstream, nativeClaude,
      claudeProfile ? path.join(claudeProfile, "claude-session-workspaces") : undefined,
      claudeProfile ? path.join(claudeProfile, "claude-custom-session-workspaces") : undefined,
      claudeProfile ? { executable, runner: path.join(appPath, "dist-electron", "claude-stock-shell.cjs") } : undefined,
      observeClaudeSession,
    ),
    assistantExecutor(service),
    (scope) => service.assistantArchiveSource(scope),
    chatGPT,
    browserSupported ? {
      // Inspect presence without decrypting: a saved account can exist before
      // any Codex connection has been created.
      hasSaved: async () => {
        for (const name of ["assistant-connections.json", "assistant-chatgpt.json"]) {
          try {
            await lstat(path.join(home, ".goga", "desktop", name));
            return true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
        }
        return false;
      },
    } : undefined,
    (scope, owner) => service.assistantWorkingDirectory(scope, owner),
    undefined,
    createDeferredActionExecutor(service),
    diagnostics && createFocusedDesktopDiagnosticReader(diagnostics),
    (id) => nativeClaude.has(id),
    (scope, owner, directory, signal) => service.assistantProjectSecretValues(scope, owner, directory, signal),
    { shell: (scope, owner, directory, signal, observe) => service.assistantProjectShell(scope, owner, directory, signal, observe),
      demo: deps.demoAccess ?? (async () => undefined) },
    true, // The shared SDK owns Qwen chat. Never execute it via the legacy ACP domain.
    deps.skillLibrary,
    deps.customUpstream,
  );
}
