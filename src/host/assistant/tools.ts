import { z } from "zod";
import { pipelineAuthoringSections, readPipelineAuthoringSection } from "./pipeline-authoring";
import { DOCUMENT_SAVE_CONFLICT_PREFIX } from "../../shared/project-documents";
import { AssistantPipelineCreateError } from "./pipeline-create-error";
import { pipelineAuthoringGuideToolName } from "./execution-policy";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { gitFilePathSchema } from "../../shared/git-workspace";
import type { HostService } from "../service";
import type { ScopeRef } from "../../shared/context";
import type { AssistantPermission } from "../../shared/assistant";
import type { ToolInvocation } from "./tool-server";
import type { AssistantWorkingDirectory } from "./domain";
import { hasAssistantSecret, maskAssistantSecrets } from "./env-secret-values";
import { readOverviewFile } from "../project-overview-files";
import {
  assertAssistantUnredactedText,
  isAssistantWorkspacePath,
  isWorkspaceTool,
  workspaceRequest,
  workspaceTools,
} from "./workspace-reader";
import { t } from "../../shared/i18n";
import { workspaceReplaceRequest, workspaceReplaceTool } from "./workspace-write";
import { createProjectPipelineTool, projectPipelineCreateRequest } from "./workspace-create-pipeline";
import type { AssistantLocalRepairCheckObservation } from "./deferred-actions";
export type { AssistantLocalRepairCheckObservation } from "./deferred-actions";
export type Grant = (
  request: Omit<AssistantPermission, "id" | "automatic">,
  signal?: AbortSignal,
) => Promise<boolean>;
export type ToolFactory = (
  scope: ScopeRef,
  approve: Grant,
  signal: AbortSignal,
  verify: () => Promise<void>,
  record: (s: string) => unknown,
  workdir?: AssistantWorkingDirectory,
  observeLocalCheck?: (observation: AssistantLocalRepairCheckObservation) => void,
  secrets?: readonly string[],
) => ToolInvocation;
const deny = () => Error(t("assistantHost.changed"));
const guideRequest = z.object({ section: z.enum(pipelineAuthoringSections).optional() }).strict().optional();
const inputSchema = {
  type: "object",
  properties: { path: { type: "string" } },
  additionalProperties: false,
  required: ["path"],
};
const scopedTools = [
  {
    name: pipelineAuthoringGuideToolName,
    description: "Read bundled Goga pipeline guidance by section. NEW pipeline: interview (default; syntax), stages, topology, delivery. EXISTING pipeline: edit (baseline and scoped edits), feature-design (new behavior and supporting assistants), review (check a candidate against its request). No project access or changes.",
    inputSchema: {
      type: "object",
      properties: { section: { type: "string", enum: pipelineAuthoringSections } },
      additionalProperties: false,
    },
  },
  {
    name: "git_status",
    description: "Read local Git status in the current workspace. No Git changes or network.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "git_diff",
    description:
      "Read the local staged and unstaged Git diff for one eligible workspace-relative path.",
    inputSchema,
  },
  {
    name: "bash_check",
    description:
      "Run a fixed read-only Bash check on an eligible file. Choose no-conflict-markers or shell-syntax. Never runs the file.",
    inputSchema: {
      ...inputSchema,
      properties: {
        ...inputSchema.properties,
        check: { enum: ["no-conflict-markers", "shell-syntax"] },
      },
      required: ["path", "check"],
    },
  },
];
const action = z.object({ path: gitFilePathSchema }).strict();
const checkInput = action.extend({
  check: z.enum(["no-conflict-markers", "shell-syntax"]),
});
export async function bashCheck(
  check: "shell-syntax" | "no-conflict-markers",
  text: string,
  signal: AbortSignal,
  secrets: readonly string[] = [],
) {
  if (signal.aborted || Buffer.byteLength(text) > 1024 * 1024) throw deny();
  const args =
    check === "shell-syntax"
      ? ["--noprofile", "--norc", "-n"]
      : [
          "--noprofile",
          "--norc",
          "-c",
          "while IFS= read -r x || [[ -n $x ]]; do case \"$x\" in '<<<<<<< '*|'======='|'>>>>>>> '*) printf '%s\\n' 'Unresolved conflict markers'; exit 1;; esac; done; exit 0",
        ];
  return new Promise<{ exitCode: number | null; output: string }>(
    (res, rej) => {
      const child = spawn("/bin/bash", args, {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const stop = () => child.kill("SIGKILL");
      const timer = setTimeout(stop, 5000);
      signal.addEventListener("abort", stop, { once: true });
      const end = () => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
      };
      if (signal.aborted) stop();
      // Retain enough extra bytes/characters to recognize a marked value
      // starting before the visible truncation boundary.
      const capture = 4096 + Math.max(0, ...secrets.map(value => value.length));
      let output = "";
      for (const s of [child.stdout, child.stderr]) {
        s.setEncoding("utf8");
        s.on("data", (chunk: string) => {
          if (output.length < capture)
            output += chunk.slice(0, capture - output.length);
        });
      }
      child.once("error", () => {
        end();
        rej(deny());
      });
      child.once("close", (exitCode) => {
        end();
        if (signal.aborted) rej(deny());
        else res({ exitCode, output: maskAssistantSecrets(output, secrets).slice(0, 4096) });
      });
      child.stdin.on("error", () => {});
      child.stdin.end(text);
    },
  );
}

/** Check stdin only, pinned to the same approved workspace and saved bytes.
 * File identities are host evidence and are never sent to the model. */
export async function runScopedShellSyntaxCheck(
  workdir: AssistantWorkingDirectory,
  path: string,
  signal: AbortSignal,
  verify: () => Promise<void>,
  expectedSavedDigest?: string,
  onRun?: () => void,
  secrets: readonly string[] = [],
) {
  if (!gitFilePathSchema.safeParse(path).success || !isAssistantWorkspacePath(path)) throw deny();
  const live = async () => {
    signal.throwIfAborted();
    await verify();
    signal.throwIfAborted();
  };
  await live();
  const read = () => readOverviewFile(workdir.path, path, workdir);
  const before = await read();
  if (!before.exists || (expectedSavedDigest !== undefined &&
      createHash("sha256").update(before.text, "utf8").digest("hex") !== expectedSavedDigest)) throw deny();
  assertAssistantUnredactedText(path, before.text);
  await live();
  onRun?.();
  const result = await bashCheck("shell-syntax", before.text, signal, secrets);
  const after = await read();
  if (!after.exists || after.version !== before.version) throw deny();
  await live();
  return { ...result, version: before.version };
}

export function assistantExecutor(
  service: Pick<
    HostService,
    | "assistantGitStatus"
    | "assistantGitDiff"
    | "readGitWorkspace"
    | "readGitConflict"
    | "prepareGitConflictSave"
    | "executeGitConflictSave"
    | "readOverviewFile"
    | "assistantReadWorkspace"
    | "assistantReplaceWorkspace"
    | "assistantCreatePipeline"
  >,
): ToolFactory {
  return (scope, approve, turnSignal, verify, durableReceipt, workdir, observeLocalCheck, secrets = []) => {
    const declined = new Set<string>();
    const reviewing = new Set<string>();
    let attemptedPipelineCreation = false;
    return {
      list: [
        ...workspaceTools,
        ...scopedTools,
        ...(workdir ? [workspaceReplaceTool, createProjectPipelineTool] : []),
      ],
      call: async (op, input, requestSignal, onReceipt) => {
        const receipt = async (value: string) => {
          const persisted = durableReceipt(value);
          try {
            onReceipt?.(value);
          } catch {
            // The live projection cannot change the tool outcome.
          }
          await persisted;
        };
        const signal = requestSignal
          ? AbortSignal.any([turnSignal, requestSignal])
          : turnSignal;
        const requireLive = async () => {
          signal.throwIfAborted();
          await verify();
          signal.throwIfAborted();
        };
        const confirmAction: Grant = async (requested) => {
          const path = requested.path;
          if (!requested.mutates || !path || declined.has(path) || reviewing.has(path))
            return false;
          reviewing.add(path);
          try {
            await requireLive();
            const accepted = requestSignal
              ? await approve(requested, requestSignal)
              : await approve(requested);
            if (!accepted) declined.add(path);
            return accepted;
          } finally {
            reviewing.delete(path);
          }
        };
        const readResult = async <T>(operation: string, result: T, path?: string) => {
          await requireLive();
          // Keep only operation metadata, not discovered paths or source text.
          await receipt(JSON.stringify({ operation, ...(path !== undefined && { path }), read: true }));
          signal.throwIfAborted();
          return result;
        };
        if (op === createProjectPipelineTool.name) {
          try {
            if (!workdir || attemptedPipelineCreation)
              throw new AssistantPipelineCreateError("unavailable");
            await requireLive();
            const { name, text, path } = projectPipelineCreateRequest(input);
            // Reserve the one creation before crossing an asynchronous boundary.
            // A decline, cancellation or a repeated model call is not a new turn.
            attemptedPipelineCreation = true;
            if (!(await confirmAction({
              label: op, path, detail: path + "\n\n" + text, mutates: true,
            }))) throw new AssistantPipelineCreateError("denied");
            await requireLive();
            const result = await service.assistantCreatePipeline(
              scope, name, text, workdir, signal, requireLive,
            );
            if (result.path !== path || result.created !== true)
              throw new AssistantPipelineCreateError("unavailable");
            // A published write remains a success even if the adapter
            // disconnects before receiving the result.
            await receipt(JSON.stringify({ operation: op, path, created: true })).catch(() => {
              // An audit-storage failure must not encourage a second write.
            });
            return { path, created: true as const };
          } catch (error) {
            if (signal.aborted) throw new AssistantPipelineCreateError("cancelled");
            if (error instanceof AssistantPipelineCreateError) throw error;
            // A guarded create always expects a missing destination. The
            // filesystem's own no-clobber link may also race a competing create.
            if ((error as NodeJS.ErrnoException | undefined)?.code === "EEXIST" ||
                (error instanceof Error && error.message.startsWith(DOCUMENT_SAVE_CONFLICT_PREFIX)))
              throw new AssistantPipelineCreateError("already_exists");
            throw new AssistantPipelineCreateError("unavailable");
          }
        }
        await requireLive();
        if (op === pipelineAuthoringGuideToolName) {
          return readPipelineAuthoringSection(guideRequest.parse(input)?.section);
        }
        if (isWorkspaceTool(op)) {
          const request = workspaceRequest(op, input);
          const result = await service.assistantReadWorkspace(scope, request, signal, workdir, ...(secrets.length ? [secrets] as const : []));
          return readResult(op, result, request.path);
        }
        if (op === "git_status") {
          z.object({}).strict().parse(input);
          const result = await service.assistantGitStatus(scope, signal, workdir);
          const safe = secrets.length ? {
            ...result,
            branch: result.branch === null ? null : maskAssistantSecrets(result.branch, secrets),
            files: result.files.filter(row => !hasAssistantSecret(row.path, secrets)),
          } : result;
          return readResult(op, safe);
        }
        if (op === workspaceReplaceTool.name) {
          if (!workdir) throw deny();
          const result = await service.assistantReplaceWorkspace(
            scope, workspaceReplaceRequest(input), workdir, confirmAction, signal, requireLive,
          );
          await receipt(JSON.stringify({ operation: op, path: result.path, written: true }));
          return result;
        }
        if (!scopedTools.some((tool) => tool.name === op)) throw deny();
        const { path: file } = (op === "bash_check" ? checkInput : action).parse(input);
        if (!isAssistantWorkspacePath(file) || hasAssistantSecret(file, secrets)) throw deny();
        if (op === "git_diff") {
          return readResult(op, await service.assistantGitDiff(scope, file, signal, workdir, ...(secrets.length ? [secrets] as const : [])), file);
        }
        if (op === "bash_check") {
          const { check } = checkInput.parse(input);
          if (check === "shell-syntax" && workdir) {
            const { exitCode, output, version } = await runScopedShellSyntaxCheck(workdir, file, signal, requireLive, undefined, undefined, secrets);
            await receipt(JSON.stringify({ path: file, operation: op, check, exitCode }));
            await requireLive();
            if (exitCode !== null) observeLocalCheck?.({ path: file, check, exitCode, version });
            return { path: file, check, exitCode, output };
          }
          const before = await service.readOverviewFile(scope, file, "document");
          if (!before.exists) throw deny();
          assertAssistantUnredactedText(file, before.text);
          await requireLive();
          const r = await bashCheck(check, before.text, signal, secrets);
          await requireLive();
          await receipt(JSON.stringify({ path: file, operation: op, check, exitCode: r.exitCode }));
          signal.throwIfAborted();
          return { ...r, path: file, check };
        }
        throw deny();
      },
    };
  };
}
