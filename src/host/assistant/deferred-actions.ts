import { dirname, isAbsolute, normalize } from "node:path";
import { createHash } from "node:crypto";
import { pipelineInfoResultSchema } from "./pipeline-info-result";
import { pipelineBash, pipelineBashCommandForPath } from "./pipeline-bash";
import { z } from "zod";
import type { ScopeRef } from "../../shared/context";
import { gitFilePathSchema, gitRevisionSchema } from "../../shared/git-workspace";
import { t } from "../../shared/i18n";
import { DOCUMENT_SAVE_CONFLICT_PREFIX } from "../../shared/project-documents";
import { readOptionalSourceFile, sourceDirectories } from "../project-documents";
import type { HostService } from "../service";
import type { AssistantWorkingDirectory } from "./domain";
import { hasAssistantSecret, maskAssistantSecrets } from "./env-secret-values";
import { isClaudeWorkspaceBashCommand, runClaudeWorkspaceBash } from "./claude-workspace-bash";
import { nativeStockExecReviewBytes } from "./opencode-patch-limits";
import type { ToolInvocation } from "./tool-server";
import {
  createProjectPipelineToolName,
  isCreatedProjectPipelinePath,
  projectPipelineCreateRequest,
} from "./workspace-create-pipeline";
import { fileCreateOperation, fileCreateSchema, isCreatedWorkspacePath, workspaceCreateRequest } from "./workspace-create";
import { isAssistantWorkspacePath } from "./workspace-reader";
import {
  WorkspaceReplaceVersionError,
  maxEditPreviewUnits,
  maxWorkspaceEdits,
  prepareAssistantWorkspaceReplace,
  workspaceReplaceBatchShape,
  workspaceReplacePreview,
  workspaceReplaceRequest,
  workspaceReplaceSingleShape,
  workspaceReplaceTool,
} from "./workspace-write";

const deny = () => Error(t("assistantHost.changed"));
/** Used only when validation proves that no publication of this attempt began. */
export class DeferredActionStaleError extends Error {
  constructor() {
    super(t("assistantHost.changed"));
    this.name = "DeferredActionStaleError";
  }
}

export const deferredMutationToolNames: ReadonlySet<string> = new Set([
  createProjectPipelineToolName,
  workspaceReplaceTool.name,
]);
const conflictArgs = {
  path: gitFilePathSchema.refine((value) => isAssistantWorkspacePath(value)),
  blockId: z.string().min(1).max(128),
  replacement: z.string().max(16_384).refine((value) => !value.includes("\0")),
};
const checkSchema = z.literal("pipeline-info").optional();
const infoArgs = {
  kind: z.literal("pipeline.info"), path: z.string().refine(isCreatedProjectPipelinePath),
  launch: z.literal("bash").optional(),
};
const legacyCreateArgs = {
  check: checkSchema,
  kind: z.literal("file.create"),
  name: z.string().min(1).max(180),
  text: z.string().min(1).max(64 * 1024),
};
const createArgs = {
  check: checkSchema, kind: z.literal(fileCreateOperation), path: z.string().refine(isCreatedWorkspacePath), text: z.string().max(64 * 1024),
};
const editKind = z.literal("file.edit");
const editSingleArgs = { kind: editKind, check: checkSchema, ...workspaceReplaceSingleShape };
const editBatchArgs = { kind: editKind, check: checkSchema, ...workspaceReplaceBatchShape };
const resolveArgs = { kind: z.literal("git.resolve_conflict"), ...conflictArgs };
const shellCommand = z.string().refine(isClaudeWorkspaceBashCommand);
const shellArgs = { kind: z.literal("shell.exec"), command: shellCommand };
const proposalSchema = z.union([
  z.object(infoArgs).strict(),
  z.object(createArgs).strict(),
  z.object(editSingleArgs).strict(),
  z.object(editBatchArgs).strict(),
  z.object(shellArgs).strict(),
]);
const permissionSchema = z.object({
  label: z.enum([fileCreateOperation, createProjectPipelineToolName, workspaceReplaceTool.name, "resolve_git_conflict", "bash_check", pipelineBash.name]),
  check: checkSchema,
  path: z.string().refine((value) => isAssistantWorkspacePath(value)),
  detail: z.string().min(1).max(maxEditPreviewUnits),
  mutates: z.literal(true),
}).strict();
const shellPermissionSchema = z.strictObject({
  label: z.literal("bash"),
  // These omit-by-construction fields retain the common permission interface.
  check: z.never().optional(),
  path: z.never().optional(),
  detail: z.string().min(1).refine((value) => Buffer.byteLength(value) <= nativeStockExecReviewBytes),
  bashPreview: z.literal("command"),
  mutates: z.literal(true),
});
const shellWorkingDirectory = z.string().refine((value) =>
  isAbsolute(value) && normalize(value) === value && value !== "/" && Buffer.byteLength(value) <= 4096 &&
  !/["\\\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value));
const directoryNumber = z.string().regex(/^\d{1,20}$/);
const shellDirectorySchema = z.strictObject({
  path: shellWorkingDirectory, dev: directoryNumber, ino: directoryNumber,
});
const lineNumber = z.number().int().min(1).max(1024 * 1024 + 1);
const checkState = { checkedVersion: gitRevisionSchema.optional(), settingsVersion: gitRevisionSchema.optional() };
const localRepairCheckSchema = z.object({
  check: z.literal("shell-syntax"), expectedSavedDigest: gitRevisionSchema,
}).strict();
const editState = {
  permission: permissionSchema, version: gitRevisionSchema, ...checkState,
  // Internal evidence; none of these fields is allowed in a model proposal.
  pipelineBaseVersion: gitRevisionSchema.optional(),
  deferPipelineCheck: z.literal(true).optional(),
  localRepairCheck: localRepairCheckSchema.optional(),
};
const sha256 = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
const preparedSchema = z.union([
  z.object({ ...infoArgs, permission: permissionSchema, version: gitRevisionSchema, settingsVersion: gitRevisionSchema }).strict(),
  z.object({
    ...createArgs, permission: permissionSchema, ...checkState,
    pipelineCreateCheckViaBash: z.literal(true).optional(),
  }).strict(),
  z.object({ ...legacyCreateArgs, permission: permissionSchema, ...checkState }).strict(),
  // Keep the scalar record and its exact preview for restored approvals.
  z.object({ ...editSingleArgs, ...editState, line: lineNumber }).strict(),
  z.object({
    ...editBatchArgs, ...editState, lines: z.array(lineNumber).min(1).max(maxWorkspaceEdits),
  }).strict(),
  z.object({
    ...resolveArgs, permission: permissionSchema, revision: gitRevisionSchema,
    fingerprint: gitRevisionSchema,
  }).strict(),
  z.strictObject({
    ...shellArgs,
    permission: shellPermissionSchema,
    directory: shellDirectorySchema,
    ownerFingerprint: gitRevisionSchema,
    settingsVersion: gitRevisionSchema,
    readOnly: z.literal(true).optional(),
  }),
]);

/** Only the reviewed edits, their exact precondition, and the card shown to
 * the user are serialized. The unchanged parts of the file stay on disk. */
export type PreparedDeferredAction = z.output<typeof preparedSchema>;
type PreparedFileEdit = Extract<PreparedDeferredAction, {kind: "file.edit"}>;

function deferredPipelineLaunch(action: PreparedDeferredAction) {
  if ((action.kind === "file.edit" && action.deferPipelineCheck) ||
      (action.kind === "file.create" && "pipelineCreateCheckViaBash" in action && action.pipelineCreateCheckViaBash))
    return "bash" as const;
}

function createPreview(path: string, text: string, label: typeof fileCreateOperation | typeof createProjectPipelineToolName) {
  return {
    label,
    path,
    detail: path + "\n\n" + text,
    mutates: true as const,
  };
}
export function pipelineInfoPermission(path: string, launch?: "bash") {
  if (!isCreatedProjectPipelinePath(path)) throw deny();
  if (launch === "bash") {
    const command = pipelineBashCommandForPath(path);
    if (!command) throw deny();
    return { label: pipelineBash.name, path, detail: command, mutates: true as const };
  }
  const name = path.slice(".goga/pipelines/".length, -4);
  const display = /^[a-zA-Z0-9_.-]+$/.test(name) ? name : "'" + name.replaceAll("'", "'\\''") + "'";
  return { label: "bash_check" as const, path, detail: "goga pipeline " + display + " --info", mutates: true as const };
}
function checkedPreview<T extends { path: string; detail: string }>(preview: T, launch?: "bash") {
  const detail = preview.detail + "\n\n[check] " + pipelineInfoPermission(preview.path, launch).detail;
  if (detail.length > maxEditPreviewUnits) throw deny();
  return { ...preview, check: "pipeline-info" as const, detail };
}
function localRepairPreview<T extends { detail: string }>(preview: T) {
  const detail = preview.detail + "\n\n[check] bash -n (syntax only; does not run the file)";
  if (detail.length > maxEditPreviewUnits) throw deny();
  return { ...preview, detail };
}
function fileEditPreview(action: PreparedFileEdit) {
  const { path } = action;
  const request = workspaceReplaceRequest("edits" in action
    ? { path, edits: action.edits }
    : { path, oldText: action.oldText, newText: action.newText });
  return workspaceReplacePreview(request, "lines" in action ? action.lines : [action.line]);
}

/** Freeze the exact Bash check in the edit approval, while leaving its actual
 * invocation to the next model request. Only the host may opt into this. */
export function deferPipelineEditCheck(action: PreparedFileEdit) {
  parsePreparedDeferredAction(action);
  const { check, checkedVersion, settingsVersion, pipelineBaseVersion } = action;
  if (!check || !checkedVersion || !settingsVersion || !pipelineBaseVersion) throw deny();
  return {
    ...action, check, checkedVersion, settingsVersion, pipelineBaseVersion,
    permission: checkedPreview(fileEditPreview(action), "bash"),
    deferPipelineCheck: true as const,
  };
}
function conflictPreview(path: string, replacement: string) {
  return {
    label: "resolve_git_conflict" as const,
    path,
    detail: "Git: replace the selected conflict block and stage this file.\n" + path + "\n\n" + replacement,
    mutates: true as const,
  };
}
function shellDirectory(workdir: AssistantWorkingDirectory) {
  return shellDirectorySchema.parse({
    path: workdir.path, dev: workdir.dev.toString(), ino: workdir.ino.toString(),
  });
}
function shellPreview(directory: string, command: string) {
  return shellPermissionSchema.parse({
    label: "bash", bashPreview: "command", mutates: true,
    detail: "Working directory: " + JSON.stringify(directory) + "\n\n" + command,
  });
}

export const maxClaudeWorkspaceBashReceiptBytes = 48 * 1024;
const maxClaudeWorkspaceBashOutputBytes = 12 * 1024;
function jsonStringBytes(value: string) {
  return Buffer.byteLength(JSON.stringify(value)) - 2;
}
function takeJsonStringBytes(value: string, limit: number) {
  if (jsonStringBytes(value) <= limit) return value;
  let bytes = 0, result = "";
  for (const char of value) {
    bytes += jsonStringBytes(char);
    if (bytes > limit) break;
    result += char;
  }
  return result;
}
function shellResult(action: Extract<PreparedDeferredAction, { kind: "shell.exec" }>,
  result: Awaited<ReturnType<typeof runClaudeWorkspaceBash>>, secrets: readonly string[]) {
  if (!Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255) throw deny();
  const base = {
    operation: "bash" as const,
    command: maskAssistantSecrets(action.command, secrets),
    workingDirectory: maskAssistantSecrets(action.directory.path, secrets),
    exitCode: result.exitCode,
  };
  const stdout = maskAssistantSecrets(result.stdout, secrets);
  const stderr = maskAssistantSecrets(result.stderr, secrets);
  const remaining = maxClaudeWorkspaceBashReceiptBytes -
    Buffer.byteLength(JSON.stringify({ ...base, stdout: "", stderr: "", truncated: true }));
  if (remaining < 0) throw deny();
  const budget = Math.min(remaining, maxClaudeWorkspaceBashOutputBytes);
  // Reserve space for both actual streams; neither can crowd out the other.
  const keepStdout = takeJsonStringBytes(stdout, budget - Math.min(jsonStringBytes(stderr), Math.floor(budget / 2)));
  const keepStderr = takeJsonStringBytes(stderr, budget - jsonStringBytes(keepStdout));
  const value = {
    ...base, stdout: keepStdout, stderr: keepStderr,
    ...(result.truncated || keepStdout !== stdout || keepStderr !== stderr ? { truncated: true as const } : {}),
  };
  return { value, receipt: JSON.stringify(value) };
}

export function parsePreparedDeferredAction(value: unknown): PreparedDeferredAction {
  const parsed = preparedSchema.safeParse(value);
  if (!parsed.success) throw deny();
  const action = parsed.data;
  let preview: z.output<typeof permissionSchema>;
  switch (action.kind) {
    case "pipeline.info":
      preview = pipelineInfoPermission(action.path, action.launch);
      break;
    case "file.create": {
      const legacy = "name" in action;
      const { path, text } = legacy ? projectPipelineCreateRequest({ name: action.name, text: action.text })
        : workspaceCreateRequest({ path: action.path, text: action.text });
      if (action.check && (!isCreatedProjectPipelinePath(path) || action.checkedVersion !== sha256(text))) throw deny();
      preview = createPreview(path, text, legacy ? createProjectPipelineToolName : fileCreateOperation);
      break;
    }
    case "file.edit": {
      if ((action.pipelineBaseVersion && !action.check) || (action.deferPipelineCheck && !action.pipelineBaseVersion))
        throw deny();
      if (action.localRepairCheck && action.check) throw deny();
      preview = fileEditPreview(action);
      if (action.localRepairCheck) preview = localRepairPreview(preview);
      break;
    }
    case "git.resolve_conflict":
      preview = conflictPreview(action.path, action.replacement);
      break;
    case "shell.exec": {
      if (shellPreview(action.directory.path, action.command).detail !== action.permission.detail)
        throw deny();
      return action;
    }
  }
  if (action.kind === "file.create" || action.kind === "file.edit") {
    if (Boolean(action.check) !== Boolean(action.settingsVersion) || Boolean(action.check) !== Boolean(action.checkedVersion))
      throw deny();
    const launch = deferredPipelineLaunch(action);
    if (launch && !action.check) throw deny();
    if (action.check)
      preview = checkedPreview(preview, launch);
  }
  if (preview.check !== action.permission.check || preview.label !== action.permission.label ||
      preview.path !== action.permission.path ||
      preview.detail !== action.permission.detail)
    throw deny();
  return action;
}

const alternative = (
  tool: { properties: object; required: string[]; oneOf?: object[] },
  kind: string,
) => ({
  type: "object",
  properties: { kind: { type: "string", enum: [kind] }, ...tool.properties },
  required: ["kind", ...tool.required],
  additionalProperties: false,
  ...(tool.oneOf && { oneOf: tool.oneOf }),
});

/** Describes the workspace, not the screen from which it is accessed. */
export function actionToolForWorkspace(
  withPipelineCheck: boolean,
): ToolInvocation["list"][number] {
  const check = withPipelineCheck ? { check: { type: "string", enum: ["pipeline-info"],
    description: "Only for .goga/pipelines/<name>.yml: inspect the saved pipeline after publication." } } : {};
  const createProps = fileCreateSchema.properties;
  const editProps = workspaceReplaceTool.inputSchema.properties;
  const variants = [
    alternative({ ...fileCreateSchema, properties: { ...createProps, ...check } }, fileCreateOperation),
    alternative({ ...workspaceReplaceTool.inputSchema, properties: { ...editProps, ...check } }, "file.edit"),
  ];
  return {
    name: "propose_action",
    description: [
      "Choose ONE argument shape. The property list covers several operations; omit every unused field rather than filling it with an empty string, array or null. Desktop validates the target for the unfinished task.",
      "file.create: supply ONLY kind, path, text for a normal new file. Give the exact workspace-relative path and complete text. This is the same action for an ordinary file, workflow or pipeline. Do not overwrite an existing file. An ordinary file needs an existing parent directory.",
      "file.edit: supply kind, path, edits (1–32 {oldText, newText} pairs); no text field.",
      "Every oldText must be unique in the same original snapshot and cannot overlap another edit.",
      "Include surrounding text for insertions and use empty newText for deletion. The whole input must fit in 48 KiB of UTF-8 JSON; not for editor drafts.",
      ...(withPipelineCheck ? ["When creating or editing a pipeline with validation, add the optional check field with the literal value pipeline-info in the SAME proposal. Omit check for every other target, including workflows. A failed check is not a failed write."] : []),
      "Desktop returns an action ID and pauses for review when needed; this is not an approval or a completed write.",
      "Do not repeat the action, poll the ID or claim that it ran. Desktop will continue with the decision/result.",
    ].join(" "),
    inputSchema: {
      type: "object",
      // Some adapters normalize away oneOf. Advertise the same subset at both levels.
      properties: {
        kind: { type: "string", enum: variants.map(branch => branch.properties.kind.enum[0]) },
        ...editProps, ...createProps, ...check,
        path: { type: "string", description: "Workspace-relative file path for the chosen operation." },
      },
      required: ["kind", "path"],
      additionalProperties: false,
      oneOf: variants,
    },
  };
}
export const deferredActionTool = actionToolForWorkspace(false);
export const pipelineCheckActionTool = actionToolForWorkspace(true);

export type AssistantLocalRepairCheckObservation = {
  path: string; check: "shell-syntax"; version: string; exitCode: number;
};
type Verify = () => Promise<void>;
export interface DeferredActionExecutor {
  prepare(
    scope: ScopeRef,
    workdir: AssistantWorkingDirectory,
    input: unknown,
    signal: AbortSignal,
    verify: Verify,
    observedLocalCheck?: AssistantLocalRepairCheckObservation,
    options?: { pipelineCreateCheckViaBash?: true; claudeShell?: true; claudeShellReadOnly?: true; secrets?: readonly string[] },
  ): Promise<PreparedDeferredAction>;
  execute(
    scope: ScopeRef,
    workdir: AssistantWorkingDirectory,
    prepared: PreparedDeferredAction,
    signal: AbortSignal,
    verify: Verify,
    secrets?: readonly string[],
  ): Promise<{ receipt: string; checkReceipt?: string; value: unknown }>;
}

export function createDeferredActionExecutor(
  service: Pick<HostService,
    "assistantCreateWorkspaceFile" | "assistantCreatePipeline" | "assistantReplaceWorkspace" |
    "assistantPipelineInfo" | "assistantPipelineInfoBaseline" | "assistantOwner" | "assistantProjectShell"
  >,
  runBash = runClaudeWorkspaceBash,
): DeferredActionExecutor {
  const live = (signal: AbortSignal, verify: Verify) => async () => {
    signal.throwIfAborted();
    await verify();
    signal.throwIfAborted();
  };
  const assertAbsent = async (path: string, workdir: AssistantWorkingDirectory) => {
    if ((await readOptionalSourceFile(workdir.path, path, workdir)).exists)
      throw new DeferredActionStaleError();
  };
  const bindShell = async (scope: ScopeRef, workdir: AssistantWorkingDirectory,
    signal: AbortSignal, expectedOwner?: string) => {
    let settingsVersion: string | undefined;
    try {
      const owner = await service.assistantOwner(scope);
      const ownerFingerprint = sha256(owner);
      if (expectedOwner && ownerFingerprint !== expectedOwner) throw deny();
      const shell = await service.assistantProjectShell(scope, owner, workdir, signal, (version) => {
        settingsVersion = version;
      });
      signal.throwIfAborted();
      return { shell, ownerFingerprint, settingsVersion: gitRevisionSchema.parse(settingsVersion) };
    } catch {
      // Everything above is read-only. The reviewed command did not start.
      signal.throwIfAborted();
      throw new DeferredActionStaleError();
    }
  };
  const assertPublicShellReview = (command: string, directory: string, secrets: readonly string[]) => {
    if (hasAssistantSecret(command, secrets) || hasAssistantSecret(directory, secrets))
      throw deny();
  };
  return {
    async prepare(scope, workdir, input, signal, verify, observedLocalCheck, options) {
      const assertCurrent = live(signal, verify);
      const action = proposalSchema.safeParse(input);
      if (!action.success) throw deny();
      const proposed = action.data;
      await assertCurrent();
      const bindCheck = async (permission: z.output<typeof permissionSchema>, text: string, creating: boolean, launch?: "bash") => {
        if (!("check" in proposed) || !proposed.check) return { permission };
        const preview = checkedPreview(permission, launch);
        const baseline = await service.assistantPipelineInfoBaseline(scope, permission.path, workdir, signal);
        if ((baseline.version === "missing") !== creating) throw new DeferredActionStaleError();
        await assertCurrent();
        return { permission: preview, check: proposed.check, checkedVersion: sha256(text), settingsVersion: baseline.settingsVersion };
      };
      switch (proposed.kind) {
        case "pipeline.info": {
          const permission = pipelineInfoPermission(proposed.path, proposed.launch);
          const baseline = await service.assistantPipelineInfoBaseline(scope, proposed.path, workdir, signal);
          if (baseline.version === "missing") throw deny();
          await assertCurrent();
          return { ...proposed, ...baseline, permission };
        }
        case "file.create": {
          const { path, text, target } = workspaceCreateRequest({ path: proposed.path, text: proposed.text });
          if (proposed.check && target.kind !== "pipeline") throw deny();
          if (target.kind === "source") await sourceDirectories(workdir.path, dirname(path), false, workdir);
          await assertAbsent(path, workdir);
          await assertCurrent();
          const launch = options?.pipelineCreateCheckViaBash && proposed.check && pipelineBashCommandForPath(path)
            ? "bash" : undefined;
          const bound = await bindCheck(createPreview(path, text, fileCreateOperation), text, true, launch);
          return {
            kind: proposed.kind, path, text, ...bound,
            ...(launch && { pipelineCreateCheckViaBash: true as const }),
          };
        }
        case "file.edit": {
          const { kind, check, ...request } = proposed;
          if (check && !isCreatedProjectPipelinePath(request.path)) throw deny();
          const { permission, version, lines, text } = await prepareAssistantWorkspaceReplace(workdir, request, assertCurrent);
          if (observedLocalCheck) {
            if (check || observedLocalCheck.path !== request.path || observedLocalCheck.check !== "shell-syntax" ||
                !Number.isInteger(observedLocalCheck.exitCode) || observedLocalCheck.exitCode === 0) throw deny();
            if (observedLocalCheck.version !== version) throw new DeferredActionStaleError();
          }
          const local = observedLocalCheck ? {
            permission: localRepairPreview(permission),
            localRepairCheck: { check: "shell-syntax" as const, expectedSavedDigest: sha256(text) },
          } : {};
          const bound = await bindCheck(permission, text, false);
          const pipelineBase = check ? await readOptionalSourceFile(workdir.path, request.path, workdir) : undefined;
          if (pipelineBase && (!pipelineBase.exists || pipelineBase.version !== version)) throw new DeferredActionStaleError();
          const source = pipelineBase ? { pipelineBaseVersion: sha256(pipelineBase.text) } : {};
          if (pipelineBase) await assertCurrent();
          return "edits" in request
            ? { kind, ...request, ...bound, ...source, ...local, version, lines }
            : { kind, ...request, ...bound, ...source, ...local, version, line: lines[0] };
        }
        case "shell.exec": {
          if (!options?.claudeShell) throw deny();
          const directory = shellDirectory(workdir);
          const permission = shellPreview(directory.path, proposed.command);
          const { shell, ownerFingerprint, settingsVersion } = await bindShell(scope, workdir, signal);
          assertPublicShellReview(proposed.command, directory.path, [...shell.secrets, ...(options.secrets ?? [])]);
          await assertCurrent();
          return { ...proposed, directory, ownerFingerprint, settingsVersion, permission,
            ...(options.claudeShellReadOnly === true && { readOnly: true as const }) };
        }
      }
    },
    async execute(scope, workdir, prepared, signal, verify, secrets = []) {
      const assertCurrent = live(signal, verify);
      const action = parsePreparedDeferredAction(prepared);
      await assertCurrent();
      const check = async (path: string, version: string, settings: string, launch?: "bash") => {
        // Publish only typed findings; never let raw output or launch secrets enter chat history.
        const common = [scope, path, workdir, signal, version, settings] as const;
        const result = launch === "bash" ? await service.assistantPipelineInfo(...common, launch) :
          await service.assistantPipelineInfo(...common);
        const value = pipelineInfoResultSchema.parse(result);
        return { value, receipt: JSON.stringify({ operation: launch ?? "bash_check", path, check: "pipeline-info", ...value }) };
      };
      const writeResult = async (path: string, value: unknown, evidence: object) => {
        const receipt = JSON.stringify(evidence);
        if ((action.kind !== "file.create" && action.kind !== "file.edit") || !action.check)
          return { value, receipt };
        if (deferredPipelineLaunch(action)) return { value, receipt };
        let checkReceipt: string;
        try {
          await assertCurrent();
          checkReceipt = (await check(path, action.checkedVersion!, action.settingsVersion!)).receipt;
        } catch {
          // The write has already completed. An interrupted check must never cause its replay.
          checkReceipt = JSON.stringify({ operation: "bash_check", path, check: "pipeline-info", exitCode: null, reason: "unavailable" });
        }
        return { value, receipt, checkReceipt };
      };
      switch (action.kind) {
        case "pipeline.info":
          return check(action.path, action.version, action.settingsVersion, action.launch);
        case "file.create": {
          const legacy = "name" in action;
          const { text, path } = workspaceCreateRequest({
            path: action.permission.path, text: action.text,
          });
          await assertAbsent(path, workdir);
          await assertCurrent();
          const value = legacy
            ? await service.assistantCreatePipeline(scope, action.name, text, workdir, signal, assertCurrent)
            : await service.assistantCreateWorkspaceFile(scope, path, text, workdir, signal, assertCurrent);
          if (value.path !== path || value.created !== true) throw deny();
          return writeResult(path, value, { operation: action.permission.label, path, created: true });
        }
        case "file.edit": {
          const { path, version } = action;
          const request = "edits" in action
            ? { path, edits: action.edits }
            : { path, oldText: action.oldText, newText: action.newText };
          // The current renderer decision applies only to the exact frozen
          // preview, never to an equivalent fragment in a changed file.
          const value = await service.assistantReplaceWorkspace(
            scope, request, workdir,
            async (preview) => {
              if (preview.path !== path) throw new DeferredActionStaleError();
              const current = action.check
                ? checkedPreview({ path, detail: preview.detail }, deferredPipelineLaunch(action))
                : action.localRepairCheck ? localRepairPreview(preview) : preview;
              if (current.detail !== action.permission.detail)
                throw new DeferredActionStaleError();
              return true;
            },
            signal, assertCurrent, version,
          ).catch((error: unknown) => {
            // Both version checks fail before publication. Keep all other
            // failures conservative: the outcome may be unknown.
            if (error instanceof WorkspaceReplaceVersionError ||
                (error instanceof Error && error.message.startsWith(DOCUMENT_SAVE_CONFLICT_PREFIX)))
              throw new DeferredActionStaleError();
            throw error;
          });
          return writeResult(path, value, { operation: workspaceReplaceTool.name, path, written: true });
        }
        // Older transcripts still decode this record, but it never writes again.
        case "git.resolve_conflict":
          throw new DeferredActionStaleError();
        case "shell.exec": {
          const directory = shellDirectory(workdir);
          if (directory.path !== action.directory.path || directory.dev !== action.directory.dev ||
              directory.ino !== action.directory.ino) throw new DeferredActionStaleError();
          const { shell, settingsVersion } = await bindShell(scope, workdir, signal, action.ownerFingerprint);
          if (settingsVersion !== action.settingsVersion) throw new DeferredActionStaleError();
          // Connection values are only a redaction input in Main, never part
          // of the project environment supplied to the independent Bash child.
          const allSecrets = [...new Set([...shell.secrets, ...secrets])];
          const launch = { env: shell.env, secrets: allSecrets };
          assertPublicShellReview(action.command, directory.path, allSecrets);
          await assertCurrent();
          // The caller durably claimed the exact proposal and approved it. The
          // authenticated Claude adapter never owns this independent child.
          const result = action.readOnly
            ? await runBash(workdir, launch, action.command, signal, true)
            : await runBash(workdir, launch, action.command, signal);
          await assertCurrent();
          return shellResult(action, result, allSecrets);
        }
      }
    },
  };
}
