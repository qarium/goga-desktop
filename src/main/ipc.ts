import { navDocumentSchema, navPointSchema, navLeaseSchema } from "../shared/overview-navigation";
import { environmentGroupsSchema, sharedEnvironmentDraftsSchema, sharedRuntimeSchema } from "../shared/shared-environment";
import { ProjectSettingsVersionConflict } from "../host/desktop-state";
import { t } from "../shared/i18n";
import { isClaudeNativeModelId } from "../shared/assistant";
import { claudeCustomEffortQuerySchema } from "../shared/assistant-claude-effort";
import { projectRemovalRequestSchema } from "../shared/project-registration";
import { clearRunHistoryRequestSchema } from "../shared/run-history";
import { projectCreationRequestSchema, projectCreationIdSchema } from "../shared/project-creation";
import { specificationPathSchema } from "../shared/project-specifications";
import { PIPELINE_DISPLAY_LIMITS } from "../shared/pipeline-display";
import { topicRemovalRequestSchema, topicRemovalTokenSchema, topicCloneCleanupRequestSchema } from "../shared/topic-removal";
import {
  dashboardViewportSchema,
  type DashboardViewport,
} from "../shared/dashboard-viewport";
import {
  overviewContractDirectoriesSchema,
  overviewDirectorySchema,
  overviewPathSchema, overviewPageVersionSchema, overviewOffsetSchema, overviewPageAnchorSchema, overviewSearchQuerySchema, overviewSearchDirectionSchema,
  overviewTextSchema,
  overviewVersionSchema,
  overviewKindSchema,
  overviewFileActionRequestSchema,
  overviewFileActionTokenSchema,
  overviewCopyPathsSchema,
  overviewPasteDecisionsSchema,
} from "../shared/project-overview";
import {
  gitHistoryRequestSchema,
  gitCommitReadRequestSchema,
  gitCommitDiffRequestSchema,
} from "../shared/git-history";
import {
  gitDiscardRequestSchema,
  gitDiscardRecoveryRequestSchema,
  gitDiscardTokenSchema,
} from "../shared/git-discard";
import {
  gitUpdateHandoffRequestSchema,
  gitUpdateHandoffTokenSchema,
} from "../shared/git-update-handoff";
import {
  gitSequencerOperationRequestSchema,
  gitSequencerOperationTokenSchema,
} from "../shared/git-sequencer-operations";
import {
  gitRebaseOperationRequestSchema,
  gitRebaseOperationTokenSchema,
} from "../shared/git-rebase-operations";
import {
  gitMergeOperationRequestSchema,
  gitMergeOperationTokenSchema,
} from "../shared/git-operations";
import {
  gitConflictSaveRequestSchema,
  gitConflictSaveTokenSchema,
} from "../shared/git-conflict-save";
import { gitConflictReadRequestSchema } from "../shared/git-conflicts";
import {
  gitBranchProjectSchema,
  gitBranchRequestSchema,
  gitBranchTokenSchema,
} from "../shared/git-branches";
import { GitWorkspaceChangedError, gitDiffBatchRequestSchema, gitDiffRequestSchema, gitWorkspaceReadChanged } from "../shared/git-workspace";
import {
  gitCommitRequestSchema,
  gitCommitTokenSchema,
} from "../shared/git-commit";
import { gitHunkSchema, gitHunkRollbackSchema } from "../shared/git-hunk";
import {
  historyYearSchema,
  historyEntrySchema,
  historyPathSchema,
} from "../shared/history";
import {
  topicPopupBoundsSchema,
  topicPopupIdSchema,
  type TopicPopupBounds,
} from "../shared/topic-popup";
import { IPC_SCOPES } from "../shared/operation-scopes";
import { repositoryActionRequestSchema } from "../shared/repository-actions";
import type {WindowDashboards} from "./dashboard-window";
import { scopeRefSchema, type ScopeRef } from "../shared/context";
import { desktopOperationFailure } from "../shared/desktop-operation-failure";
import {
  topicContextIdentitySchema,
  topicContextReadinessSchema,
  topicContextRefSchema,
} from "../shared/worktrees";
import {
  READ_BUDGETS,
  readChannel,
  readTimeoutMessage,
  readCancelledMessage,
  type ReadMethod,
} from "../shared/read-deadlines";
import { readSignal, withReadScope } from "../host/read-scope";
import { RunnerShutdownError } from "../host/process";
import { buildRequestSchema, buildSelectionSchema } from "../shared/build";
import {
  topicYearSchema,
  topicTargetSchema,
  topicOperationSchema,
  topicTokenSchema,
} from "../shared/topics-schema";
import { isStartupTimeoutMinutes } from "../shared/startup-timeout";
import {
  isDeletableDocument,
  isDeletionToken,
  isDeletionVersion,
  type DeletableDocument,
} from "../shared/document-deletion";
import {
  renamedProjectDocumentTarget,
  isProjectToolName,
  isProjectWorkflowName,
  isProjectPipelineName,
  isProjectProfileName,
  isProjectDockerfilePath,
  isProjectToolPath,
} from "../shared/project-documents";
import type { Run } from "../shared/types";
import type { IpcMain, BrowserWindow, IpcMainInvokeEvent } from "electron";
import { z } from "zod";
import { PipelineLaunchDiagnosticError, type HostService } from "../host/service";
import type { SettingsStore } from "../host/settings";
import { validShellSender } from "./security";
const id = z.string().min(1).max(256);
const documentTarget = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("dockerfile"),
      path: z.string().refine(isProjectDockerfilePath),
    })
    .strict(),
  z
    .object({
      kind: z.literal("profile"),
      name: z.string().refine(isProjectProfileName),
    })
    .strict(),
  z.object({ kind: z.literal("config") }).strict(),
  z
    .object({
      kind: z.literal("pipeline"),
      name: z.string().refine(isProjectPipelineName),
    })
    .strict(),
  z
    .object({
      kind: z.literal("workflow"),
      name: z.string().refine(isProjectWorkflowName),
    })
    .strict(),
  z
    .object({
      kind: z.literal("tool"),
      tool: z.string().refine(isProjectToolName),
      path: z.string().refine(isProjectToolPath),
    })
    .strict(),
]);
const documentText = z
  .string()
  .max(1024 * 1024)
  .refine((value) => Buffer.byteLength(value, "utf8") <= 1024 * 1024);
const pipeline = z
  .object({
    projectId: id,
    context: topicContextRefSchema.optional(),
    pipeline: id,
    workflow: id,
    profile: z.string().max(180),
    profileMode: z.enum(["project", "auto"]).optional(),
    skips: z.array(id).max(1000),
  })
  .strict();
const launchFormOptions = z.object({forLaunchForm: z.literal(true)}).strict();
const formReadId = z.string().uuid().optional();
const displayPreview = pipeline.extend({formReadId});
const taskReader = z
  .object({
    formReadId,
    projectId: id,
    context: topicContextRefSchema.optional(),
    branch: id.refine(
      (value) => !value.startsWith("-") && !/[\x00-\x20]/.test(value),
    ),
    topic: z
      .string()
      .max(180)
      .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/),
  })
  .strict();
const launch = pipeline
  .extend({
    clean: z.boolean(),
    update: z.boolean().optional(),
    expectedBranch: z.string().max(256),
    confirmBranchSwitch: z.boolean(),
    previewToken: id.optional(),
    pipelineName: z.string().max(PIPELINE_DISPLAY_LIMITS.name).refine(value => !value.includes("\0")).optional(),
    pipelineDescription: z.string().max(PIPELINE_DISPLAY_LIMITS.description).refine(value => !value.includes("\0")).optional(),
    task: z.string().max(100000),
    taskVersion: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    confirmEmptyTask: z.boolean(),
    topic: z.discriminatedUnion("mode", [
      z.object({ mode: z.literal("none") }).strict(),
      z.object({ mode: z.literal("existing"), branch: id, topic: id }).strict(),
      z.object({ mode: z.literal("new"), name: id, baseRef: id }).strict(),
    ]),
  })
  .refine(
    (value) =>
      // A version denotes an actual task edit, not a launch admission ticket.
      value.topic.mode === "existing" || value.taskVersion === undefined,
    {
      error: () => t("native.topicVersionInvalid"),
      path: ["taskVersion"],
    },
  )
  .refine(
    (value) =>
      value.topic.mode !== "none" ||
      (value.task === "" &&
        !value.confirmEmptyTask &&
        !value.confirmBranchSwitch),
    { error: () => t("native.noTopicInvalid") },
  );
interface Dependencies {
  skillLibrary?:import("../host/assistant/skill-library").AssistantSkillLibrary;
  pickSkillDirectory?:()=>Promise<string|null>;
  importPrivateClaude?:()=>Promise<"installed"|"cancelled">;
  privateClaudeRuntime?: Pick<ReturnType<typeof import("../host/assistant/private-claude").createPrivateClaudeInstaller>, "status" | "install" | "cancel">;
  nativeClaudeAccount?: Pick<ReturnType<typeof import("../host/assistant/claude-native-accounts").createClaudeNativeAccounts>, "list" | "status" | "signIn" | "cancel" | "signOut">;
  assistant?: import("../shared/assistant").AssistantAPI;
  getStartupDiagnostic?: ()=>Promise<{ref:string;message:string}|undefined>;
  acknowledgeStartupDiagnostic?: (ref:string)=>void;
  interfaceLanguage?: { get(): string; set(tag: unknown): string };
  overviewCloseState?: (paths: string[], busy: boolean) => void;
  topicPopup?: {
    setBounds(id: string, bounds: TopicPopupBounds): void;
    close(id: string): void;
  };
  service: HostService;
  settings: SettingsStore;
  window: BrowserWindow;
  shellURL: string;
  choose: () => Promise<string | null>;
  chooseProjectLocation?: () => Promise<string | null>;
  panels?:WindowDashboards;
  refreshDashboard?:(id:string)=>Promise<void | import("../shared/bridge").DiagnosticFailureResult>;
  restoreDashboard?: (id:string)=>Promise<void | import("../shared/bridge").DiagnosticFailureResult>;
  select: (id: string | null) => void;
  viewport?: (bounds: DashboardViewport) => void;
  confirmClose: (run: Run) => Promise<boolean>;
  stop: (id: string) => Promise<void>;
}
type ValidatedRead = {
  scope: ScopeRef | null | undefined;
  run: () => unknown;
  target?: string;
};

function readCall(scope: ValidatedRead["scope"], run: () => unknown, target?: string): ValidatedRead {
  // Main supplies only bounded, schema-valid relative selectors; Host applies
  // its stricter allowlist before anything can enter the journal.
  return { scope, run, target: target !== undefined && overviewPathSchema.safeParse(target).success ? target : undefined };
}

function requestOwner({context, projectId}: { context?: Exclude<ScopeRef, string>; projectId: string }) {
  return context && context.projectId !== projectId ? undefined : context ?? projectId;
}

export function registerIPC(ipc: Pick<IpcMain, "handle">, d: Dependencies) {
  const readHandlers = new Map<ReadMethod, (...args: any[]) => unknown>();
  const diagnostics: Partial<Pick<HostService, "recordDesktopFailure" | "desktopDiagnosticGeneration" | "assistantOwner">> = d.service;
  let ownerChecks = 0;
  function handle(name: string, fn: (...args: any[]) => unknown) {
    if (!Object.hasOwn(IPC_SCOPES, name))
      throw Error("IPC operation has no explicit scope classification");
    ipc.handle(
      `goga:${name}`,
      (event: IpcMainInvokeEvent, ...args: unknown[]) => {
        if (
          !validShellSender(
            event.sender.id,
            d.window.webContents.id,
            event.senderFrame?.url ?? "",
            d.shellURL,
            event.senderFrame?.parent === null,
          )
        )
          throw new Error(t("native.ipcDenied"));
        return fn(...args);
      },
    );
  }
  function handleRead(method: ReadMethod, parse: (...args: any[]) => ValidatedRead) {
    if (readHandlers.has(method)) throw Error(`Duplicate read method: ${method}`);
    // The old direct API keeps its value/rejection contract. All production
    // callers needing an exact diagnostics reference use the bounded transport.
    handle(readChannel(method), (...args) => parse(...args).run());
    readHandlers.set(method, (...args) => {
      const {scope, run, target} = parse(...args); // validation errors are not observed
      const signal = readSignal();
      const runBounded = method === "readGitWorkspace" || method === "readGitDiff" ? () => {
        const changed = (error: unknown) => {
          if (error instanceof GitWorkspaceChangedError && !signal?.aborted) return gitWorkspaceReadChanged;
          throw error;
        };
        // An expected repository race is a passive refresh signal, not an
        // operation failure. Keep its typed result even without diagnostics.
        try { return Promise.resolve(run()).catch(changed); }
        catch (error) { return changed(error); }
      } : run;
      const record = diagnostics.recordDesktopFailure;
      if (scope === undefined || !record) return runBounded();
      const generation = diagnostics.desktopDiagnosticGeneration?.();
      if (diagnostics.desktopDiagnosticGeneration && generation === undefined) return runBounded();
      // Verification is best effort and independent from a successful read.
      // A slow filesystem must not accumulate unbounded orphan lookups.
      if (ownerChecks >= 64) return runBounded();
      let owner: Promise<string | undefined> | undefined;
      if (generation !== undefined && diagnostics.assistantOwner) {
        ownerChecks++;
        owner = (async () => diagnostics.assistantOwner?.(scope))()
          .catch(() => undefined).finally(() => { ownerChecks--; });
      }
      const failure = async (error: unknown) => {
        if (!(error instanceof Error) || error instanceof RunnerShutdownError || signal?.aborted) throw error;
        if (error instanceof PipelineLaunchDiagnosticError) return pipelineDiagnostic(error);
        const expected = await owner;
        if (signal?.aborted || (owner && !expected)) throw error;
        let ref: string | undefined;
        try {
          ref = await record.call(d.service, scope, method, error, target, undefined, generation, expected);
        } catch { /* Never replace the operation's own visible failure. */ }
        if (!ref || signal?.aborted) throw error;
        return desktopOperationFailure(error.message, ref, scope);
      };
      try { return Promise.resolve(runBounded()).catch(failure); }
      catch (error) { return failure(error); }
    });
  }
  function assistant(){if(!d.assistant)throw Error(t("assistantHost.unavailable"));return d.assistant;}
  handle("assistant-import-private-claude",(...args:unknown[])=>{
    if(args.length||!d.importPrivateClaude)throw Error(t("assistantRuntime.invalid"));
    return d.importPrivateClaude();
  });
  for (const [channel, method] of [
    ["assistant-private-claude-status", "status"],
    ["assistant-private-claude-install", "install"],
    ["assistant-private-claude-cancel", "cancel"],
  ] as const) {
    handle(channel, (...args: unknown[]) => {
      if (args.length || !d.privateClaudeRuntime) throw Error(t("assistantRuntime.invalid"));
      return d.privateClaudeRuntime[method]();
    });
  }
  const noArgs = z.tuple([]);
  const claudeId = z.string().uuid();
  const claudeAccountArgs = z.union([noArgs, z.tuple([claudeId])]);
  const claudeSignInArgs = z.union([
    noArgs,
    z.tuple([z.union([
      z.strictObject({ accountId: claudeId }),
      z.strictObject({ add: z.literal(true) }),
    ])]),
  ]);
  const claudeUnsupported = { state: "unsupported" as const };
  handle("assistant-native-claude-status", (...args: unknown[]) => {
    noArgs.parse(args);
    return d.nativeClaudeAccount?.status() ?? claudeUnsupported;
  });
  handle("assistant-native-claude-accounts", (...args: unknown[]) => {
    noArgs.parse(args);
    return d.nativeClaudeAccount?.list() ?? [];
  });
  const customEffortArgs = z.tuple([claudeCustomEffortQuerySchema]);
  handle("assistant-custom-claude-effort", (...args: unknown[]) => {
    const parsed = customEffortArgs.safeParse(args);
    if (!parsed.success) throw Error(t("assistantHost.invalid"));
    const api = assistant();
    return api.getClaudeCustomEffortCapabilities
      ? api.getClaudeCustomEffortCapabilities(parsed.data[0])
      : {status:"failed", reason:"unavailable"} as const;
  });
  const claudeModelArgs = z.union([z.tuple([claudeId]), z.tuple([claudeId, z.string().refine(isClaudeNativeModelId)])]);
  handle("assistant-native-claude-models", (...args: unknown[]) => {
    const [accountId, model] = claudeModelArgs.parse(args);
    const api = assistant();
    if (!api.listClaudeNativeModels) throw Error(t("assistantHost.unsupported"));
    return model === undefined ? api.listClaudeNativeModels(accountId) : api.listClaudeNativeModels(accountId, model);
  });
  handle("assistant-native-claude-sign-in", (...args: unknown[]) => {
    const parsed = claudeSignInArgs.parse(args);
    return d.nativeClaudeAccount?.signIn(...parsed) ?? claudeUnsupported;
  });
  handle("assistant-native-claude-cancel", (...args: unknown[]) => {
    const parsed = claudeAccountArgs.parse(args);
    return d.nativeClaudeAccount?.cancel(...parsed) ?? claudeUnsupported;
  });
  handle("assistant-native-claude-sign-out", (...args: unknown[]) => {
    const parsed = claudeAccountArgs.parse(args);
    return d.nativeClaudeAccount?.signOut(...parsed) ?? claudeUnsupported;
  });
  const skills=()=>{if(!d.skillLibrary)throw Error(t("assistantHost.unavailable"));return d.skillLibrary};
  handle("assistant-skill-folders",(...args)=>{z.tuple([]).parse(args);return skills().list()});
  let choosingSkills=false;
  handle("assistant-pick-skill-folder",async(...args)=>{
    z.tuple([]).parse(args);const library=skills();if(!d.pickSkillDirectory||choosingSkills)throw Error(t("assistantHost.busy"));
    choosingSkills=true;try{const chosen=await d.pickSkillDirectory();return chosen===null?null:await library.pick(chosen)}finally{choosingSkills=false}
  });
  handle("assistant-add-skill-folder",(...args)=>{const [id,name]=z.tuple([z.uuid(),z.string().trim().min(1).max(96)]).parse(args);return skills().add(id,name)});
  handle("assistant-remove-skill-folder",(...args)=>{const [id]=z.tuple([z.uuid()]).parse(args);return skills().remove(id)});
  handle("assistant-list-connections",()=>assistant().listConnections());
  handle("assistant-saved-connections-locked",()=>assistant().savedConnectionsLocked?.()??false);
  handle("assistant-unlock-saved-connections",()=>assistant().unlockSavedConnections?.()??[]);
  const noChatGPTArgs = z.tuple([]);
  const chatGPTAccountId = z.tuple([z.string().uuid()]);
  const optionalChatGPTAccountId = z.union([noChatGPTArgs, chatGPTAccountId]);
  const unsupportedChatGPT = () => {
    throw Error(t("assistantHost.unsupported"));
  };
  handle("assistant-chatgpt-accounts", (...args: unknown[]) => {
    noChatGPTArgs.parse(args);
    return assistant().listChatGPTAccounts?.() ?? unsupportedChatGPT();
  });
  handle("assistant-chatgpt-account-sign-in", (...args: unknown[]) =>
    assistant().signInChatGPTAccount?.(...optionalChatGPTAccountId.parse(args)) ??
    unsupportedChatGPT(),
  );
  handle("assistant-chatgpt-account-cancel", (...args: unknown[]) => {
    noChatGPTArgs.parse(args);
    return assistant().cancelChatGPTAccountSignIn?.() ?? unsupportedChatGPT();
  });
  handle("assistant-chatgpt-account-sign-out", (...args: unknown[]) =>
    assistant().signOutChatGPTAccount?.(...chatGPTAccountId.parse(args)) ??
    unsupportedChatGPT(),
  );
  handle("assistant-chatgpt-models", (...args: unknown[]) =>
    assistant().listChatGPTModels?.(...chatGPTAccountId.parse(args)) ??
    unsupportedChatGPT(),
  );
  handle("assistant-save-connection",input=>assistant().saveConnection(input));
  handle("assistant-remove-connection",id=>assistant().removeConnection(id));
  handle("assistant-check-connection",id=>assistant().checkConnection(id));
  handle("assistant-saved-archives",()=>assistant().listSavedArchives());
  handle("assistant-read-saved-archive",(id)=>assistant().readSavedArchive(id));
  handle("assistant-clear-saved-archive",(id,g)=>assistant().clearSavedArchive(id,g));
  handle("assistant-archives",(scope)=>assistant().archives(scope));
  handle("assistant-read-archive",(scope,id)=>assistant().readArchive(scope,id));
  handle("assistant-clear-archive",(scope,id,g)=>assistant().clearArchive(scope,id,g));
  handle("assistant-open",(scope,id,purpose)=>purpose === undefined ? assistant().open(scope,id)
    : assistant().open(z.null().parse(scope),id,z.literal("app-diagnostics").parse(purpose)));
  handle("assistant-verify-diagnostic",(input)=>{
    const {scope,ref}=z.strictObject({scope:scopeRefSchema.nullable(),ref:z.uuidv4()}).parse(input);
    return d.service.verifyDesktopFailure(scope,ref);
  });
  handle("assistant-startup-diagnostic", () => d.getStartupDiagnostic?.());
  handle("assistant-ack-startup-diagnostic", (ref) => d.acknowledgeStartupDiagnostic?.(z.uuidv4().parse(ref)));
  handle("assistant-clear",(h,g)=>assistant().clear(h,g));
  handle("assistant-send", (h, g, p, token) =>
    token === undefined
      ? assistant().send(h, g, p)
      : assistant().send(h, g, p, z.string().uuid().parse(token)),
  );
  handle("assistant-composer",(h,g,p)=>assistant().saveComposer(h,g,p));
  const questionId = z.string().uuid();
  const questionGeneration = z.number().int().nonnegative();
  const dismissCatalogArgs = z.tuple([
    questionId, questionGeneration, z.number().int().nonnegative(), z.string().regex(/^[0-9a-f]{64}$/),
  ]);
  handle("assistant-dismiss-catalog-proposal", (...raw: unknown[]) =>
    assistant().dismissCatalogProposal(...dismissCatalogArgs.parse(raw)),
  );
  const beginResetArgs = z.tuple([questionId, questionGeneration, z.literal(true).optional()]);
  const undoResetArgs = z.tuple([questionId, questionGeneration, questionId]);
  handle("assistant-begin-reset", (...raw: unknown[]) =>
    assistant().beginReset(...beginResetArgs.parse(raw)),
  );
  handle("assistant-undo-reset", (...raw: unknown[]) =>
    assistant().undoReset(...undoResetArgs.parse(raw)),
  );
  const finishEvidenceArgs = z.tuple([
    questionId, questionGeneration, questionId, questionId.optional(),
  ]);
  handle("assistant-finish-from-evidence", (...raw: unknown[]) => {
    const [handle, generation, recovery, token] = finishEvidenceArgs.parse(raw);
    const service = assistant();
    if (!service.finishFromEvidence) throw Error(t("assistantHost.unavailable"));
    return token === undefined
      ? service.finishFromEvidence(handle, generation, recovery)
      : service.finishFromEvidence(handle, generation, recovery, token);
  });
  handle("assistant-retry", (...raw: unknown[]) => {
    const [handle, generation, id, token] = finishEvidenceArgs.parse(raw);
    const service = assistant();
    if (!service.retry) throw Error(t("assistantHost.unavailable"));
    return token === undefined
      ? service.retry(handle, generation, id)
      : service.retry(handle, generation, id, token);
  });
  const cancelArgs = z.tuple([questionId, questionGeneration, questionId.optional()]);
  handle("assistant-cancel", (...raw: unknown[]) => {
    const [handle, generation, token] = cancelArgs.parse(raw);
    return token === undefined
      ? assistant().cancel(handle, generation)
      : assistant().cancel(handle, generation, token);
  });
  const pendingQuestionArgs = z.tuple([questionId, questionGeneration]);
  const progressArgs = z.tuple([
    questionId, questionGeneration, questionId, z.number().int().nonnegative().optional(),
  ]);
  handle("assistant-progress", (...raw: unknown[]) => {
    const [handle, generation, token, revision] = progressArgs.parse(raw);
    return assistant().progress?.(handle, generation, token, revision) ?? null;
  });
  const answerQuestionArgs = z.tuple([
    questionId,
    questionGeneration,
    questionId,
    z.unknown(),
  ]);
  handle("assistant-pending-question", (...raw: unknown[]) => {
    const [h, g] = pendingQuestionArgs.parse(raw);
    return assistant().pendingQuestion?.(h, g) ?? null;
  });
  handle("assistant-answer-question", (...raw: unknown[]) => {
    const [h, g, id, answer] = answerQuestionArgs.parse(raw);
    const service = assistant();
    if (!service.answerQuestion) throw Error(t("assistantHost.changed"));
    // The host checks the answer against the currently outstanding question.
    return service.answerQuestion(
      h, g, id,
      answer as Parameters<NonNullable<typeof service.answerQuestion>>[3],
    );
  });
  const interactionDecision = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("action"), allow: z.boolean() }),
    z.strictObject({
      kind: z.literal("question"),
      answer: z.discriminatedUnion("action", [
        z.strictObject({ action: z.literal("decline") }),
        z.strictObject({
          action: z.literal("accept"),
          optionIds: z.array(z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/)).min(1).max(5).optional(),
          text: z.string().min(1).max(600).optional(),
        }).refine(({ optionIds, text }) => !!optionIds?.length || !!text?.trim()),
      ]),
    }),
    z.strictObject({ kind: z.literal("cancel") }),
  ]);
  const resolveInteractionArgs = z.tuple([
    questionId, questionGeneration, questionId, interactionDecision,
  ]);
  handle("assistant-resolve-interaction", (...raw: unknown[]) => {
    const [h, g, id, decision] = resolveInteractionArgs.parse(raw);
    const service = assistant();
    if (!service.resolveInteraction) throw Error(t("assistantHost.changed"));
    return service.resolveInteraction(h, g, id, decision);
  });
  const continuationModes = z.strictObject({
    operationMode: z.enum(["review","auto","plan"]).optional(),
    autonomous: z.boolean().optional(),
  });
  const continueWithModes = z.tuple([questionId,questionGeneration,questionId,questionId.nullable(),continuationModes]);
  handle("assistant-continue-interaction", (...raw: unknown[]) => {
    const service = assistant();
    if (!service.continueInteraction) throw Error(t("assistantHost.changed"));
    if (raw.length === 5) {
      const [h,g,id,token,modes] = continueWithModes.parse(raw);
      return service.continueInteraction(h,g,id,token ?? undefined,modes);
    }
    const [h,g,id,token] = finishEvidenceArgs.parse(raw);
    return token === undefined
      ? service.continueInteraction(h, g, id)
      : service.continueInteraction(h, g, id, token);
  });
  handle("assistant-background-tasks",(...raw:unknown[])=>{
    const [h,g]=pendingQuestionArgs.parse(raw);return assistant().backgroundTasks?.(h,g) ?? [];
  });
  handle("assistant-stop-background-task",(...raw:unknown[])=>{
    const [h,g,id]=z.tuple([questionId,questionGeneration,questionId]).parse(raw);
    return assistant().stopBackgroundTask?.(h,g,id) ?? false;
  });
  const steerAddress = z.tuple([questionId, questionGeneration, questionId, questionId]);
  handle("assistant-steer", (...raw: unknown[]) => {
    if (raw.length !== 5) throw Error(t("assistantHost.invalid"));
    const address = steerAddress.parse(raw.slice(0,4));
    // Each engine validates its own native prompt shape, just like assistant-send.
    return assistant().steer?.(...address,raw[4] as import("../shared/assistant").AssistantPrompt) ?? "idle";
  });
  const liveAutoArgs = z.tuple([questionId, questionGeneration, questionId, z.boolean()]);
  handle("assistant-set-live-auto", (...raw: unknown[]) => {
    const [h, g, token, enabled] = liveAutoArgs.parse(raw);
    return assistant().setLiveAuto?.(h, g, token, enabled) ?? false;
  });
  handle("assistant-permissions",(h,g)=>assistant().permissions(h,g));
  handle("assistant-decide",(h,g,id,allow)=>assistant().decide(h,g,id,allow));
  handle("get-interface-language", () => d.interfaceLanguage?.get() ?? "en");
  handle("set-interface-language", (tag: unknown) => {
    if (!d.interfaceLanguage) throw Error(t("native.missingPreference"));
    return d.interfaceLanguage.set(tag);
  });
  handle("set-topic-popup-bounds", (id, bounds) => {
    const popupId = topicPopupIdSchema.parse(id);
    const parsedBounds = topicPopupBoundsSchema.parse(bounds);
    d.topicPopup?.setBounds(popupId, parsedBounds);
  });
  handle("close-topic-popup", (id) => {
    const popupId = topicPopupIdSchema.parse(id);
    d.topicPopup?.close(popupId);
  });
  handle("prepare-build-repeat", (runId) =>
    d.service.prepareBuildRepeat(id.parse(runId)),
  );
  handle("repeat-pipeline", (runId) => d.service.repeatPipeline(id.parse(runId)));
  const panels=()=>{if(!d.panels)throw Error(t("native.dashboardBridgeUnavailable"));return d.panels};
  handle("attached-dashboards",()=>panels().list());
  handle("attach-dashboard",(scope,url,key)=>panels().connect(scopeRefSchema.parse(scope),z.string().trim().min(1).max(256).parse(url),z.string().uuid().parse(key)));
  handle("cancel-dashboard-attach",key=>panels().cancel(z.string().uuid().parse(key)));
  handle("detach-dashboard",(scope,key)=>panels().detach(scopeRefSchema.parse(scope),id.parse(key)));
  handle("select-attached-dashboard",(scope,key)=>panels().select(scopeRefSchema.parse(scope),id.parse(key)));
  handle("refresh-dashboard",(key,scope,recover)=>{
    const value=id.parse(key);
    if(scope!==undefined)return panels().refresh(scopeRefSchema.parse(scope),value,z.boolean().optional().parse(recover)??false);
    if(!d.service.hasRun(value)||!d.refreshDashboard)throw Error(t("native.runDashboardUnavailable"));
    return d.refreshDashboard(value);
  });
  handle("restore-dashboard", (runId) => {
    const value=id.parse(runId);
    if(!d.service.hasRun(value)||!d.restoreDashboard)throw Error(t("native.runDashboardUnavailable"));
    return d.restoreDashboard(value);
  });
  handle("reconcile-run", (runId) => d.service.reconcileRun(id.parse(runId)));
  const reads = new Map<string, { controller: AbortController }>();
  const requestId = z.string().regex(/^[a-zA-Z0-9-]{1,80}$/);
  handle("cancel-read", (value) => {
    const request = reads.get(requestId.parse(value));
    request?.controller.abort();
  });
  handle("read-request", (value, rawMethod, rawArgs) => {
    const id = requestId.parse(value);
    const method = z
      .string()
      .refine((v) => Object.hasOwn(READ_BUDGETS, v))
      .parse(rawMethod) as ReadMethod;
    const args = z.array(z.unknown()).max(8).parse(rawArgs);
    const handler = readHandlers.get(method);
    if (!handler || reads.has(id) || reads.size >= 64)
      throw Error(
        t("native.readBusy"),
      );
    const controller = new AbortController();
    reads.set(id, { controller });
    const budget = READ_BUDGETS[method];
    let abort!: () => void;
    const aborted = new Promise<never>((_resolve, reject) => {
      abort = () => reject(Error(readCancelledMessage()));
      controller.signal.addEventListener("abort", abort, { once: true });
    });
    const timer = setTimeout(() => controller.abort(), budget);
    const physical = Promise.resolve().then(() =>
      withReadScope(controller.signal, () => {
        if (controller.signal.aborted) throw Error(readCancelledMessage());
        return handler(...args);
      }),
    );
    // Keep physically blocked filesystem work counted even after the UI deadline.
    void physical.then(
      () => reads.delete(id),
      () => reads.delete(id),
    );
    return Promise.race([physical, aborted])
      .catch((error) => {
        if (controller.signal.aborted) throw Error(readTimeoutMessage(budget));
        throw error;
      })
      .finally(() => {
        clearTimeout(timer);
        controller.signal.removeEventListener("abort", abort);
      });
  });
  d.window.webContents.once?.("destroyed", () => {
    for (const request of reads.values()) request.controller.abort();
  });
  handle("ensure-topic-context", (identity) =>
    d.service.ensureTopicContext(topicContextIdentitySchema.parse(identity)),
  );
  handleRead("resolveTopicContext", (ref) => {
    const input = topicContextRefSchema.parse(ref);
    return readCall(input, () => d.service.resolveTopicContext(input));
  });
  handleRead("resolveTopicConflictContext", (ref) => {
    const input = topicContextRefSchema.parse(ref);
    return readCall(input, () => d.service.resolveTopicConflictContext(input));
  });
  handle("copy-project-path", (projectId) => d.service.copyProjectPath(id.parse(projectId)));
  handle("copy-topic-context-path", (ref) =>
    d.service.copyTopicContextPath(topicContextRefSchema.parse(ref)),
  );
  handleRead("checkTopicContextReadiness", (ref) => {
    const input = topicContextReadinessSchema.parse(ref);
    return readCall("contextId" in input ? input : input.projectId, () => d.service.checkTopicContextReadiness(input));
  });
  handleRead("listTopicContexts", (projectId) => {
    const input = id.parse(projectId);
    return readCall(input, () => d.service.listTopicContexts(input));
  });
  handle("create-topic-context", (input) =>
    d.service.createTopicContext(
      z
        .object({
          projectId: id,
          year: z.string().regex(/^\d{4}$/),
          branch: topicContextIdentitySchema.shape.branch,
          baseRef: topicContextIdentitySchema.shape.branch,
        })
        .strict()
        .parse(input),
    ),
  );
  handle("migrate-topic-context", (input) =>
    d.service.migrateTopicContext(topicContextIdentitySchema.parse(input)),
  );
  handle("select-topic-context", (ref) =>
    d.service.selectTopicContext(topicContextRefSchema.nullable().parse(ref)),
  );
  handleRead("readGitBranches", (projectId) => {
    const input = gitBranchProjectSchema.parse(projectId);
    return readCall(input, () => d.service.readGitBranches(input));
  });
  handleRead("prepareGitBranch", (request) => {
    const input = gitBranchRequestSchema.parse(request);
    return readCall(input.projectId, () => d.service.prepareGitBranch(input));
  });
  handle("execute-git-branch", (token) =>
    d.service.executeGitBranch(gitBranchTokenSchema.parse(token)),
  );
  handleRead("readGitHistoryRefs", (scope) => {
    const input = scopeRefSchema.parse(scope);
    return readCall(input, () => d.service.readGitHistoryRefs(input));
  });
  handleRead("readGitHistory", (request) => {
    const input = gitHistoryRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.readGitHistory(input));
  });
  handleRead("readGitCommit", (request) => {
    const input = gitCommitReadRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.readGitCommit(input));
  });
  handleRead("readGitCommitDiff", (request) => {
    const input = gitCommitDiffRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.readGitCommitDiff(input));
  });
  handleRead("readGitSummary", (scope) => {
    const input = scopeRefSchema.parse(scope);
    return readCall(input, () => d.service.readGitSummary(input));
  });
  handleRead("readGitWorkspace", (scope) => {
    const input = scopeRefSchema.parse(scope);
    return readCall(input, () => d.service.readGitWorkspace(input));
  });
  handleRead("readGitConflict", (request: unknown) => {
    const input = gitConflictReadRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.readGitConflict(input));
  });
  handleRead("readGitDiff", (request) => {
    const input = gitDiffRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.readGitDiff(input));
  });
  handleRead("readGitDiffBatch", (request) => {
    const input = gitDiffBatchRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.readGitDiffBatch(input));
  });
  handleRead("prepareGitConflictSave", (request) => {
    const input = gitConflictSaveRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.prepareGitConflictSave(input));
  });
  handle("execute-git-conflict-save", (token) =>
    d.service.executeGitConflictSave(gitConflictSaveTokenSchema.parse(token)),
  );
  handleRead("prepareGitRebaseOperation", (request) => {
    const input = gitRebaseOperationRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.prepareGitRebaseOperation(input));
  });
  handle("execute-git-rebase-operation", (token) =>
    d.service.executeGitRebaseOperation(
      gitRebaseOperationTokenSchema.parse(token),
    ),
  );
  handleRead("prepareGitUpdateHandoff", (request) => {
    const input = gitUpdateHandoffRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.prepareGitUpdateHandoff(input));
  });
  handle("execute-git-update-handoff", (token) =>
    d.service.executeGitUpdateHandoff(gitUpdateHandoffTokenSchema.parse(token)),
  );
  handleRead("prepareGitSequencerOperation", (request) => {
    const input = gitSequencerOperationRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.prepareGitSequencerOperation(input));
  });
  handle("execute-git-sequencer-operation", (token) =>
    d.service.executeGitSequencerOperation(
      gitSequencerOperationTokenSchema.parse(token),
    ),
  );
  handleRead("prepareGitMergeOperation", (request) => {
    const input = gitMergeOperationRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.prepareGitMergeOperation(input));
  });
  handle("execute-git-merge-operation", (token) =>
    d.service.executeGitMergeOperation(
      gitMergeOperationTokenSchema.parse(token),
    ),
  );
  handleRead("inspectGitDiscardRecovery", (scope) => {
    const input = scopeRefSchema.parse(scope);
    return readCall(input, () => d.service.inspectGitDiscardRecovery(input));
  });
  handleRead("prepareGitDiscardRecovery", (request) => {
    const input = gitDiscardRecoveryRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.prepareGitDiscardRecovery(input));
  });
  handle("execute-git-discard-recovery", (token) =>
    d.service.executeGitDiscardRecovery(gitDiscardTokenSchema.parse(token)),
  );
  handleRead("prepareGitDiscard", (request) => {
    const input = gitDiscardRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.prepareGitDiscard(input));
  });
  handle("execute-git-discard", (token) =>
    d.service.executeGitDiscard(gitDiscardTokenSchema.parse(token)),
  );
  handleRead("prepareGitHunk", (request) => {
    const input = gitHunkSchema.parse(request);
    return readCall(input.scope, () => d.service.prepareGitHunk(input));
  });
  handleRead("prepareGitHunkRollback", (request) => {
    const input = gitHunkRollbackSchema.parse(request);
    return readCall(input.scope, () => d.service.prepareGitHunkRollback(input));
  });
  handleRead("prepareGitCommit", (request) => {
    const input = gitCommitRequestSchema.parse(request);
    return readCall(input.scope, () => d.service.prepareGitCommit(input));
  });
  handle("execute-git-commit", (token) =>
    d.service.executeGitCommit(gitCommitTokenSchema.parse(token)),
  );
  handle("run-repository-action", (request) =>
    d.service.runRepositoryAction(repositoryActionRequestSchema.parse(request)),
  );
  handle("sync-topic-context", (ref) =>
    d.service.syncTopicContext(topicContextRefSchema.parse(ref)),
  );
  handleRead("topicSyncStatus", (ref) => {
    const input = topicContextRefSchema.parse(ref);
    return readCall(input, () => d.service.topicSyncStatus(input));
  });
  handle("retry-context-sync", (ref) =>
    d.service.retryContextSync(topicContextRefSchema.parse(ref)),
  );
  handle("prepare-context-apply", (ref) =>
    d.service.prepareContextApply(topicContextRefSchema.parse(ref)),
  );
  handle("apply-context", (input) =>
    d.service.applyContext(
      z
        .object({
          projectId: id,
          token: z.string().uuid(),
          confirmed: z.literal(true),
        })
        .strict()
        .parse(input),
    ),
  );
  handleRead("contextDeletionRecovery", (ref) => {
    const input = topicContextRefSchema.parse(ref);
    return readCall(input, () => d.service.contextDeletionRecovery(input));
  });
  handleRead("prepareContextDeletion", (ref, branch) => {
    const owner = topicContextRefSchema.parse(ref);
    const selected = z.string().min(1).max(1024).optional().parse(branch);
    return readCall(owner, () => selected === undefined
      ? d.service.prepareContextDeletion(owner)
      : d.service.prepareContextDeletion(owner, selected));
  });
  handle("delete-context", (input) =>
    d.service.deleteContext(
      z
        .object({
          projectId: id,
          token: z.string().uuid(),
          allowAhead: z.literal(true).optional(),
        })
        .strict()
        .parse(input),
    ),
  );
  handle("finish-context-deletion", (input) =>
    d.service.finishContextDeletion(
      z
        .object({ projectId: id, token: z.string().uuid() })
        .strict()
        .parse(input),
    ),
  );
  const buildPath = z
    .string()
    .max(4096)
    .refine((v) => !/[\x00-\x1f\x7f]/.test(v));
  handleRead("buildContext", (projectId, selection) => {
    const result = buildSelectionSchema.optional().safeParse(selection);
    if (!result.success) throw new Error(t("native.invalidBuildSelection"));
    const scope = scopeRefSchema.parse(projectId);
    return readCall(scope, () => d.service.buildContext(scope, result.data));
  });
  handleRead("listBuildFiles", (projectId, directory) => {
    const input = scopeRefSchema.parse(projectId);
    const directoryPath = buildPath.parse(directory);
    return readCall(input, () => d.service.listBuildFiles(input, directoryPath));
  });
  handleRead("readBuildPlan", (projectId, path) => {
    const input = scopeRefSchema.parse(projectId);
    const planPath = buildPath.min(1).parse(path);
    return readCall(input, () => d.service.readBuildPlan(input, planPath));
  });
  handle("launch-build", (request) => {
    const result = buildRequestSchema.safeParse(request);
    if (!result.success) throw new Error(t("native.invalidBuildRequest"));
    return Promise.resolve(d.service.launchBuild(result.data)).catch(error => {
      if (!(error instanceof PipelineLaunchDiagnosticError)) throw error;
      return { diagnosticFailure: { message: error.message, ref: error.diagnosticRef.errorRef } };
    });
  });
  handle("repeat-build", (runId, confirmClean) =>
    d.service.repeatBuild(id.parse(runId), z.boolean().parse(confirmClean)),
  );
  handleRead("prepareHistoryPrune", (projectId, year) => {
    const input = id.parse(projectId);
    const selectedYear = historyYearSchema.parse(year);
    return readCall(input, () => d.service.prepareHistoryPrune(input, selectedYear));
  });
  handle("prune-history", (projectId, token) =>
    d.service.pruneHistory(id.parse(projectId), z.uuid().parse(token)),
  );
  handleRead("listProjectSpecifications", scope => {
    const input = scopeRefSchema.parse(scope);
    return readCall(input, () => d.service.listProjectSpecifications(input));
  });
  handleRead("readProjectSpecification", (scope, p) => {
    const input = scopeRefSchema.parse(scope);
    const relativePath = specificationPathSchema.parse(p);
    return readCall(input, () => d.service.readProjectSpecification(input, relativePath), relativePath);
  });
  handleRead("listHistoryYears", (scope) => {
    const input = scopeRefSchema.parse(scope);
    return readCall(input, () => d.service.listHistoryYears(input));
  });
  handleRead("listHistoryEntries", (scope, year) => {
    const input = scopeRefSchema.parse(scope);
    const selectedYear = historyYearSchema.parse(year);
    return readCall(input, () => d.service.listHistoryEntries(input, selectedYear));
  });
  handleRead("listHistoryArtifacts", (scope, year, entry, target) => {
    const input = scopeRefSchema.parse(scope);
    const selectedYear = historyYearSchema.parse(year);
    const entryName = historyEntrySchema.parse(entry);
    const topic = topicTargetSchema.optional().parse(target);
    return readCall(input, () => d.service.listHistoryArtifacts(input, selectedYear, entryName, topic));
  });
  handleRead("readHistoryArtifact", (scope, year, entry, path, target) => {
    const input = scopeRefSchema.parse(scope);
    const selectedYear = historyYearSchema.parse(year);
    const entryName = historyEntrySchema.parse(entry);
    const artifactPath = historyPathSchema.parse(path);
    const topic = topicTargetSchema.optional().parse(target);
    return readCall(input, () => d.service.readHistoryArtifact(input, selectedYear, entryName, artifactPath, topic), artifactPath);
  });
  handleRead("readTopicCatalog", (projectId, year) => {
    const input = id.parse(projectId);
    const selectedYear = topicYearSchema.parse(year);
    return readCall(input, () => d.service.readTopicCatalog(input, selectedYear));
  });
  handleRead("readTopicTable", (projectId, year) => {
    const input = id.parse(projectId);
    const selectedYear = topicYearSchema.parse(year);
    return readCall(input, () => d.service.readTopicTable(input, selectedYear));
  });
  handleRead("readTopicOverview", (scope, year, target) => {
    const input = scopeRefSchema.parse(scope);
    const selectedYear = topicYearSchema.parse(year);
    const selection = topicTargetSchema.parse(target);
    return readCall(input, () => d.service.readTopicOverview(input, selectedYear, selection));
  });
  handleRead("readProjectBranches", (projectId) => {
    const input = id.parse(projectId);
    return readCall(input, () => d.service.readProjectBranches(input));
  });
  handleRead("readTopicBoard", (projectId, year) => {
    const input = scopeRefSchema.parse(projectId);
    const selectedYear = topicYearSchema.parse(year);
    return readCall(input, () => d.service.readTopicBoard(input, selectedYear));
  });
  handleRead("readTopicDetails", (projectId, year, target) => {
    const input = scopeRefSchema.parse(projectId);
    const selectedYear = topicYearSchema.parse(year);
    const selection = topicTargetSchema.parse(target);
    return readCall(input, () => d.service.readTopicDetails(input, selectedYear, selection));
  });
  handleRead("prepareTopicRemoval", (request) => {
    const input = topicRemovalRequestSchema.parse(request);
    return readCall(input.projectId, () => d.service.prepareTopicRemoval(input));
  });
  handle("execute-topic-removal", (input) => d.service.executeTopicRemoval(topicRemovalTokenSchema.parse(input)));
  handleRead("prepareTopicCloneCleanup", (request) => {
    const input = topicCloneCleanupRequestSchema.parse(request);
    return readCall(input.owner, () => d.service.prepareTopicCloneCleanup(input));
  });
  handleRead("prepareTopicOperation", (request) => {
    const input = topicOperationSchema.parse(request);
    return readCall(requestOwner(input), () => d.service.prepareTopicOperation(input));
  });
  handle("execute-topic-operation", (token) =>
    d.service.executeTopicOperation(topicTokenSchema.parse(token)),
  );
  handleRead("prepareDocumentDeletion", (source, version) => {
    const input = z.custom<DeletableDocument>(isDeletableDocument).parse(source);
    const expectedVersion = z.string().refine(isDeletionVersion).optional().parse(version);
    return readCall(input.scope === "home" ? null : requestOwner(input), () => d.service.prepareDocumentDeletion(input, expectedVersion));
  });
  handle("delete-document", (token) =>
    d.service.deleteDocument(z.string().refine(isDeletionToken).parse(token)),
  );
  handleRead("listProjects", () => readCall(null, () => d.service.listProjects()));
  handle("remove-project", project=>{
    const target=projectRemovalRequestSchema.parse(project);
    return d.service.removeProject(target).then(remaining=>{d.panels?.forgetProject(target.id);return remaining});
  });
  handleRead("listProjectProfiles", (projectId) => {
    const input = scopeRefSchema.parse(projectId);
    return readCall(input, () => d.service.listProjectProfiles(input));
  });
  handleRead("listProjectTools", (projectId) => {
    const input = scopeRefSchema.parse(projectId);
    return readCall(input, () => d.service.listProjectTools(input));
  });
  handleRead("resolveProjectDockerfile", (projectId) => {
    const input = scopeRefSchema.parse(projectId);
    return readCall(input, () => d.service.resolveProjectDockerfile(input));
  });
  handleRead("listProjectPipelines", (projectId) => {
    const input = scopeRefSchema.parse(projectId);
    return readCall(input, () => d.service.listProjectPipelines(input));
  });
  handleRead("listProjectWorkflows", (projectId) => {
    const input = scopeRefSchema.parse(projectId);
    return readCall(input, () => d.service.listProjectWorkflows(input));
  });
  handleRead("listWorkflowSuggestions", (projectId) => {
    const input = scopeRefSchema.parse(projectId);
    return readCall(input, () => d.service.listWorkflowSuggestions(input));
  });
  handle("start-overview-navigation", (scope, lease) =>
    d.service.startOverviewNavigation(
      scopeRefSchema.parse(scope),
      navLeaseSchema.parse(lease),
    ),
  );
  handle("stop-overview-navigation", (lease) =>
    d.service.stopOverviewNavigation(navLeaseSchema.parse(lease)),
  );
  handle("overview-definition", (scope, lease, docs, file, point) =>
    d.service.overviewDefinition(
      scopeRefSchema.parse(scope),
      navLeaseSchema.parse(lease),
      z.array(navDocumentSchema).parse(docs),
      overviewPathSchema.parse(file),
      navPointSchema.parse(point),
    ),
  );
  handle("overview-close-state", (paths, busy) =>
    d.overviewCloseState?.(
      z.array(z.string().max(4096)).max(500).parse(paths),
      z.boolean().parse(busy),
    ),
  );
  handleRead("listOverviewDirectory", (scope, p) => {
    const input = scopeRefSchema.parse(scope);
    const directoryPath = overviewDirectorySchema.parse(p);
    return readCall(input, () => d.service.listOverviewDirectory(input, directoryPath), directoryPath);
  });
  handleRead("scanOverviewContracts", (scope, directories) => {
    const input = scopeRefSchema.parse(scope);
    const paths = overviewContractDirectoriesSchema.parse(directories);
    return readCall(input, () => d.service.scanOverviewContracts(input, paths), paths[0]);
  });
  handleRead("searchOverviewFiles", (scope, p, query) => {
    const input = scopeRefSchema.parse(scope);
    const directoryPath = overviewDirectorySchema.parse(p);
    const searchQuery = z.string().min(1).max(256).parse(query);
    return readCall(input, () => d.service.searchOverviewFiles(input, directoryPath, searchQuery), directoryPath);
  });
  handleRead("readOverviewFile", (scope, p) => {
    const input = scopeRefSchema.parse(scope);
    const relativePath = overviewPathSchema.parse(p);
    return readCall(input, () => d.service.readOverviewFile(input, relativePath), relativePath);
  });
  handleRead("readOverviewLineBase", (scope, p) => {
    const input = scopeRefSchema.parse(scope);
    const relativePath = overviewPathSchema.parse(p);
    return readCall(input, () => d.service.readOverviewLineBase(input, relativePath), relativePath);
  });
  handleRead("readOverviewPage", (scope, p, v, start, side) => {
    const input = scopeRefSchema.parse(scope);
    const file = overviewPathSchema.parse(p), version = overviewPageVersionSchema.parse(v);
    const offset = overviewOffsetSchema.parse(start), anchor = overviewPageAnchorSchema.parse(side);
    return readCall(input, () => d.service.readOverviewPage(input, file, version, offset, anchor), file);
  });
  handleRead("searchOverviewFile", (scope, p, v, q, from, dir) => {
    const input = scopeRefSchema.parse(scope);
    const file = overviewPathSchema.parse(p), version = overviewPageVersionSchema.parse(v);
    const query = overviewSearchQuerySchema.parse(q), offset = overviewOffsetSchema.parse(from), direction = overviewSearchDirectionSchema.parse(dir);
    return readCall(input, () => d.service.searchOverviewFile(input, file, version, query, offset, direction), file);
  });
  handle("save-overview-file", (scope, p, text, version) =>
    d.service.saveOverviewFile(
      scopeRefSchema.parse(scope),
      overviewPathSchema.parse(p),
      overviewTextSchema.parse(text),
      overviewVersionSchema.parse(version),
    ),
  );
  handle("create-overview-entry", (scope, p, kind, text) =>
    d.service.createOverviewEntry(
      scopeRefSchema.parse(scope),
      overviewPathSchema.parse(p),
      overviewKindSchema.parse(kind),
      text === undefined ? "" : overviewTextSchema.parse(text),
    ),
  );
  handleRead("prepareOverviewFileAction", (scope, request) => {
    const input = scopeRefSchema.parse(scope);
    const selection = overviewFileActionRequestSchema.parse(request);
    return readCall(input, () => d.service.prepareOverviewFileAction(input, selection));
  });
  handle("execute-overview-file-action", (token) =>
    d.service.executeOverviewFileAction(
      overviewFileActionTokenSchema.parse(token),
    ),
  );
  handle("reveal-overview-entry", (scope, p) =>
    d.service.revealOverviewEntry(
      scopeRefSchema.parse(scope),
      overviewPathSchema.parse(p),
    ),
  );
  handle("copy-overview-paths", (scope, paths, absolute) =>
    d.service.copyOverviewPaths(
      scopeRefSchema.parse(scope),
      overviewCopyPathsSchema.parse(paths),
      z.boolean().parse(absolute),
    ),
  );
  handle("prepare-overview-paste", (scope, directory) =>
    d.service.prepareOverviewPaste(
      scopeRefSchema.parse(scope),
      overviewDirectorySchema.parse(directory),
    ),
  );
  handle("execute-overview-paste", (token, decisions) =>
    d.service.executeOverviewPaste(
      overviewFileActionTokenSchema.parse(token),
      overviewPasteDecisionsSchema.parse(decisions),
    ),
  );
  handle("copy-overview-entries", (scope, paths) =>
    d.service.copyOverviewEntries(scopeRefSchema.parse(scope), overviewCopyPathsSchema.parse(paths)),
  );
  handle("paste-overview-entries", (scope, directory) =>
    d.service.pasteOverviewEntries(scopeRefSchema.parse(scope), overviewDirectorySchema.parse(directory)),
  );
  handleRead("readOverviewSchema", (scope) => {
    const input = scopeRefSchema.parse(scope);
    return readCall(input, () => d.service.readOverviewSchema(input));
  });
  handleRead("readOverviewContract", (scope, cell) => {
    const input = scopeRefSchema.parse(scope);
    const cellPath = z.string().min(1).max(4096).parse(cell);
    return readCall(input, () => d.service.readOverviewContract(input, cellPath), cellPath);
  });
  handleRead("readProjectDocument", (projectId, target) => {
    const input = scopeRefSchema.parse(projectId);
    const document = documentTarget.parse(target);
    return readCall(input, () => d.service.readProjectDocument(input, document));
  });
  // Validate all five inputs before resolving the working copy in Main. The
  // renderer never supplies a filesystem path or executable for this feature.
  const processSourceTarget=z.discriminatedUnion("kind",[
    z.object({kind:z.literal("pipeline"),name:z.string().refine(isProjectPipelineName)}).strict(),
    z.object({kind:z.literal("workflow"),name:z.string().refine(isProjectWorkflowName)}).strict(),
    z.object({kind:z.literal("profile"),name:z.string().refine(isProjectProfileName)}).strict()
  ]);
  const origin=z.enum(["project","home"]);
  handle("list-process-sources",scope=>d.service.listProcessSources(scopeRefSchema.parse(scope)));
  handle("read-process-source",(scope,value)=>{
    const source=z.object({kind:z.enum(["pipeline","workflow","profile"]),name:z.string(),origin}).strict().parse(value);
    const target=processSourceTarget.parse({kind:source.kind,name:source.name});return d.service.readProcessSource(scopeRefSchema.parse(scope),{...target,origin:source.origin});
  });
  handle("preview-process",(scope,value)=>d.service.previewProcess(scopeRefSchema.parse(scope),z.object({
    pipeline:z.string().refine(isProjectPipelineName),workflow:z.union([z.literal(""),z.string().refine(isProjectWorkflowName)]).nullable(),
    profile:z.union([z.literal(""),z.string().refine(isProjectProfileName)]).nullable(),
    drafts:z.object({pipeline:documentText.optional(),workflow:documentText.optional(),profile:documentText.optional()}).strict().optional(),
    pipelineOrigin:origin.optional(),profileOrigin:origin.optional(),draftProfileName:z.string().refine(isProjectProfileName).optional(),
    draftWorkflowName:z.string().refine(isProjectWorkflowName).optional()
  }).strict().parse(value)));
  handle("save-process-group",(scope,value)=>d.service.saveProcessGroup(scopeRefSchema.parse(scope),z.array(z.object({target:processSourceTarget,text:documentText,version:id}).strict()).nonempty().parse(value)));
  handle("save-project-document", (projectId, target, text, version) =>
    d.service.saveProjectDocument(
      scopeRefSchema.parse(projectId),
      documentTarget.parse(target),
      documentText.parse(text),
      id.parse(version),
    ),
  );
  handle("rename-project-document", (scope, source, name, version) => {
    const target = documentTarget.parse(source);
    const newName = z.string().min(1).max(255).parse(name);
    renamedProjectDocumentTarget(target, newName);
    return d.service.renameProjectDocument(
      scopeRefSchema.parse(scope),
      target,
      newName,
      z
        .string()
        .regex(/^[0-9a-f]{64}$/)
        .parse(version),
    );
  });
  handle("choose-project", async () => {
    const folder = await d.choose();
    return folder ? d.service.addProject(folder) : null;
  });
  handle("choose-project-location", () => {
    if (!d.chooseProjectLocation) throw Error(t("native.locationUnavailable"));
    return d.chooseProjectLocation();
  });
  handle("create-project", (request) => d.service.createProject(projectCreationRequestSchema.parse(request)));
  handle("cancel-project-creation", (id) => d.service.cancelProjectCreation(projectCreationIdSchema.parse(id)));
  handleRead("checkoutBranch", (value) => {
    const input = scopeRefSchema.parse(value);
    return readCall(input, () => d.service.checkoutBranch(input));
  });
  handleRead("readProjectSettings", (value) => {
    const input = scopeRefSchema.parse(value);
    return readCall(input, () => d.service.readProjectSettings(input));
  });
  handle("save-project-settings", (projectId, value, version) => {
    const schema = z
      .object({
        startupTimeoutMinutes: z
          .custom<number>(isStartupTimeoutMinutes)
          .optional(),
        sharedRuntime: sharedRuntimeSchema.optional(),
        executable: z.string().max(4096),
        profile: z.string().max(180),
        env: z
          .array(
            z
              .object({
                key: z.string().max(128),
                value: z.string().max(65536),
                secret: z.boolean().default(false),
                runtime: z.boolean().default(false),
              })
              .strict(),
          )
          .max(256),
      })
      .strict();
    const result = schema.safeParse(value);
    if (!result.success) throw new Error(t("native.invalidProjectSettings"));
    return Promise.resolve(d.service.saveProjectSettings(
      scopeRefSchema.parse(projectId),
      result.data,
      id.parse(version),
    )).catch((error: unknown) => {
      // Electron strips custom fields from thrown errors. Only a verified host
      // CAS rejection authorizes a fresh read and reconciliation.
      if (error instanceof ProjectSettingsVersionConflict)
        return { code: "settings-version-conflict" } as const;
      throw error;
    });
  });
  const pipelineDiagnostic = (error: unknown) => {
    if (!(error instanceof PipelineLaunchDiagnosticError)) throw error;
    return { diagnosticFailure: { message: error.message, ref: error.diagnosticRef.errorRef,
      ...(error.scope !== undefined && {scope: error.scope}) } };
  };
  handleRead("discover", (value, options) => {
    const scope = scopeRefSchema.parse(value);
    const parsed = launchFormOptions.optional().parse(options);
    return readCall(scope, () => parsed === undefined
      ? d.service.discover(scope)
      : Promise.resolve(d.service.discover(scope, parsed)).catch(pipelineDiagnostic));
  });
  handleRead("readTopicTask", (value) => {
    const input = taskReader.parse(value);
    return readCall(requestOwner(input), () => d.service.readTopicTask(input));
  });
  handleRead("preview", value => {
    const input = displayPreview.parse(value);
    return readCall(requestOwner(input), () => Promise.resolve(d.service.preview(input)).catch(pipelineDiagnostic));
  });
  handle("launch", (value) => {
    const input = launch.parse(value);
    return Promise.resolve(d.service.launch(input)).catch(pipelineDiagnostic);
  });
  handleRead("runs", () => readCall(null, () => d.service.runCatalog()));
  handle("run-journal", (value, after) =>
    d.service.readRunJournal(id.parse(value), z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional().parse(after)),
  );
  handle("set-dashboard-viewport", (value) => {
    d.viewport?.(dashboardViewportSchema.parse(value));
  });
  handle("select-run", (value) => {
    const runId = id.nullable().parse(value);
    if (runId !== null && !d.service.hasRun(runId))
      throw new Error(t("native.unknownRun"));
    d.select(runId);
  });
  handle("close-run", (value) =>
    d.service.closeRun(id.parse(value), d.confirmClose),
  );
  handle("clear-run-history", (value) =>
    d.service.clearRunHistory(clearRunHistoryRequestSchema.parse(value)),
  );
  handle("stop-run", (value) => d.stop(id.parse(value)));
  handleRead("readSharedEnvironment", (...args) => {
    if (args.length) throw new Error(t("native.invalidProjectSettings"));
    return readCall(null, () => d.service.readSharedEnvironment());
  });
  handle("save-shared-environment", (...args) => {
    const input = z.tuple([sharedEnvironmentDraftsSchema, id]).safeParse(args);
    if (!input.success) throw new Error(t("native.invalidProjectSettings"));
    return d.service.saveSharedEnvironment(...input.data);
  });
  handle("sync-environment-groups", (...args) => {
    const input = z.tuple([environmentGroupsSchema.nullable()]).safeParse(args);
    if (!input.success) throw new Error(t("native.invalidProjectSettings"));
    return d.service.syncEnvironmentGroups(input.data[0]);
  });
  handleRead("listSettings", () => readCall(null, () => d.settings.listSettings()));
  handleRead("readSettings", (kind, name) => {
    const input = z.enum(["config", "profile"]).parse(kind);
    const profileName = id.optional().parse(name);
    return readCall(null, () => d.settings.readSettings(input, profileName));
  });
  handle("save-settings", (kind, name, text, version) =>
    d.settings.saveSettings(
      z.enum(["config", "profile"]).parse(kind),
      id.optional().parse(name),
      z
        .string()
        .max(1024 * 1024)
        .parse(text),
      id.parse(version),
    ),
  );
  if (readHandlers.size !== Object.keys(READ_BUDGETS).length)
    throw Error("A bounded read has no validated handler");
}
