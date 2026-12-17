import type { BuildRepeatSnapshot } from "./build-repeat";
import type { PipelineRepeatSnapshot } from "./pipeline-repeat";
import type { TopicContextRef } from "./worktrees";
import type { BuildSummary } from "./build";
export interface Project {
  id: string;
  name: string;
  path: string;
}
export interface Pipeline {
  id: string;
  name: string;
  description: string;
  project: boolean;
}
export interface Topic {
  topic: string;
  branch: string;
  current: boolean;
  remote: boolean;
  todo: string;
  statuses: string[];
}
export interface ProjectEnvironment {
  key: string;
  value: string;
  secret: boolean;
  runtime: boolean;
}
export interface ProjectSettings {
  /** IDs of inherited variables explicitly enabled for this project's runtime. */
  sharedRuntime?: string[];
  startupTimeoutMinutes?: number;
  executable: string;
  profile: string;
  env: ProjectEnvironment[];
}
export interface ProjectSettingsDocument {
  value: ProjectSettings;
  version: string;
}
/** Only a CAS refusal is retryable; transport errors remain failures. */
export type ProjectSettingsSaveResponse = ProjectSettingsView | { code: "settings-version-conflict" };
export interface ProjectSettingsView extends ProjectSettingsDocument {
  sharedEnv?: import("./shared-environment").InheritedEnvironmentVariable[];
  profiles: { name: string; source: "home" | "project" }[];
}
export interface LaunchDiscoveryOptions {
  forLaunchForm: true;
}
export interface Discovery {
  /** Optional hint for this opening's reads. Never a receipt for a launch or write. */
  formReadId?: string;
  repository?: "missing" | "ready";
  projectSettings?: { version: string; profile: string; executable: string };
  pipelines: Pipeline[];
  topics: Topic[];
  branches: string[];
  currentBranch: string;
  baseRef?: string;
  workflows: string[];
  profiles: {
    name: string;
    source: "home" | "project";
  }[];
}
export interface PipelineRequest {
  context?: TopicContextRef;
  projectId: string;
  pipeline: string;
  workflow: string;
  profile: string;
  profileMode?: "project" | "auto";
  skips: string[];
}
export interface PipelinePreviewRequest extends PipelineRequest {
  formReadId?: string;
}
export interface Stage {
  id: string;
  title: string;
}
export interface Preview {
  token: string;
  stages: Stage[];
  workflow: string | null;
  profile: string | null;
}
export type TopicSelection =
  | { mode: "none" }
  | {
      mode: "existing";
      branch: string;
      topic: string;
    }
  | {
      mode: "new";
      name: string;
      baseRef: string;
    };
export interface LaunchRequest extends PipelineRequest {
  /** Optional captured catalog labels, display/history only; never command authority. */
  pipelineName?: string;
  pipelineDescription?: string;
  expectedBranch: string;
  confirmBranchSwitch: boolean;
  clean: boolean;
  update?: boolean;
  topic: TopicSelection;
  task: string;
  /** Existing topic: present only to save an edited task; absent uses current disk
   * content without writing cached `task`. This is a same-file content version. */
  taskVersion?: string;
  confirmEmptyTask: boolean;
  /** Informational UI correlation only, never permission or freshness for launch. */
  previewToken?: string;
}
export interface RunOutput {
  text: string;
  truncated: boolean;
}
/** Offsets are UTF-16 positions in the already masked stream, not raw pipe bytes. */
export interface RunJournalSlice extends RunOutput {
  id: string;
  sequence: number;
  start: number; // first position still retained by the host
  from: number; // first position returned in text (can exceed start on a continuation)
  end: number;
}
export interface Run {
  /** Private host journal only; stripped from all renderer responses. */
  process?: {
    version: 1;
    runId: string;
    ownerHash: string;
    cwd: string;
    nonce: string;
    rootHash: string;
  };
  buildRepeat?: BuildRepeatSnapshot;
  pipelineRepeat?: PipelineRepeatSnapshot;
  recovery?: "unverified" | "confirmed";
  syncPending?: boolean;
  persistenceError?: string;
  recoveryMessage?: string;
  context?: TopicContextRef & { path?: string; repositoryKey?: string };
  pipelineName?: string;
  pipelineDescription?: string;
  kind?: "pipeline" | "build";
  build?: BuildSummary;
  taskSnapshot?: { text: string; year: string; topic: string; branch: string };
  output?: RunOutput;
  startupTimeoutMs?: number;
  /** Live UI metadata only; raw diagnostics are not written to the Desktop journal. */
  failureReason?: import("./run-failure").RunFailureReason;
  /** Main-issued reference for this live failure only; omitted from run history. */
  diagnosticRef?: string;
  update?: boolean;
  /** Opt-in set only for launches created with durable dashboard recovery. */
  dashboardRecoveryVersion?: 1;
  dashboardReconnect?: boolean;
  dashboardRunId?: string;
  dashboardMessage?: string;
  dashboardOpened?: boolean;
  id: string;
  projectId: string;
  pipeline: string;
  topic: string;
  branch: string;
  status: "starting" | "running" | "exited" | "failed" | "stopped";
  url?: string;
  error?: string;
  workflow: string | null;
  profile: string | null;
  startedAt: string;
  endedAt?: string;
}
export type SettingsKind = "config" | "profile";
export interface SettingsDocument {
  text: string;
  version: string;
}
export interface SettingsMetadata {
  configExists: boolean;
  profiles: string[];
}

export interface TopicTaskRequest {
  formReadId?: string;
  context?: TopicContextRef;
  projectId: string;
  branch: string;
  topic: string;
}
export interface TopicTaskDocument {
  catalogState?: "missing-local-metadata";
  text: string;
  exists: boolean;
  version: string;
  path: string;
}
