import type { QualifiedOpenCodeWorker } from "./opencode-native-replies";
import type { OpenCodeProjectedFile } from "./opencode-patch-controls";
import type { OpenCodePipelineInfoBash } from "./opencode-pipeline-info-bash";
import type { AssistantWorkingDirectory } from "./domain";
import type { AssistantDemoAccess } from "./demo-access";

/** Shell access is granted only for matching saved and projected content,
 * through a host-owned read lease. The runtime never supplies its own digest. */
export interface OpenCodeScopedShell {
  readonly relative?: string;
  pinHostRevision(revision: string, signal: AbortSignal): Promise<Readonly<{
    revision: string;
    workspace: AssistantWorkingDirectory;
    release(): void | Promise<void>;
  }> | undefined>;
  revisionParity(projection: Readonly<{ id: string; cwd: string }>, signal: AbortSignal):
    Promise<Readonly<{ hostRevision: string; guestRevision: string }> | undefined>;
}

/** Main-only runtime inputs. The account token is for the trusted host model
 * gateway, never for the child, renderer, projected files, or tool executor. */
export type OpenCodeWorkspace = Readonly<{
  source: AssistantWorkingDirectory;
  project(relative: string, signal: AbortSignal): Promise<OpenCodeProjectedFile | undefined>;
  create?(relative: string, text: string, signal: AbortSignal): ReturnType<OpenCodeProjectedFile["prepare"]>;
}>;

/** Main-only snapshot for the direct Bash child. Not model input or worker startup env. */
export type OpenCodeProjectShell = Readonly<{
  env: Readonly<Record<string, string>>;
  secrets: readonly string[];
}>;

export interface OpenCodeRuntimeInput {
  model: string;
  /** Host-owned connection preference, snapshotted per turn, never a permission or session ID. */
  systemPrompt?: string;
  externalSkills?: readonly import("./skill-library").ExternalChatSkill[];
  /** Omitted for ChatGPT/Responses. Endpoint and auth remain exclusively in Main. */
  provider?: Readonly<{kind:"qwen"|"opencode"|"codex";endpoint:string;custom?:boolean;reasoningEffort?:string}>;
  /** Effective provider catalogue window, qualified in Main for this exact
   * ChatGPT account and model. Omitted when the native SDK must use its default. */
  contextWindowTokens?: number;
  token: string;
  owner(): Promise<void>;
  /** Starting directory resolved in Main for a qualified direct runtime.
   * Not a claim that the shell is confined to this directory. */
  directWorkspace?: Readonly<AssistantWorkingDirectory>;
  /** Only direct execution, including protected direct Plan. */
  projectShell?: OpenCodeProjectShell;
  /** Validated by Main for the bound project or topic, fresh per direct turn. */
  demoAccess?: AssistantDemoAccess;
  /** An ordinary workspace-free chat has no file, shell or web tools. */
  applicationDiagnostics?: true;
  questions?: true;
  plan?: true;
  auto?: true;
  pipelineInfo?: OpenCodePipelineInfoBash;
  workspace?: OpenCodeWorkspace;
  projectedFile?: Readonly<OpenCodeProjectedFile>;
  shellForProjection?(projection: Readonly<{
    relative: string;
    read(signal: AbortSignal): Promise<string>;
  }>): OpenCodeScopedShell;
  nativeState?: {
    sessionId: string;
    bytes: Buffer;
  };
}

export type OpenCodeRuntimeWorker = QualifiedOpenCodeWorker & {
  // Only the quiescent, exact session checkpoint; never credentials or grants.
  captureNativeState(signal: AbortSignal): Promise<Buffer>;
};

export type OpenCodeRuntimeFactory = (
  input: OpenCodeRuntimeInput,
  signal: AbortSignal,
) => Promise<OpenCodeRuntimeWorker>;
