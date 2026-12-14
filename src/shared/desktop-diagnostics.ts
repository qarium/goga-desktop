import { z } from "zod";

/** Presentation capability; authorization always stays in Main. */
export const desktopDiagnosticsArgument = "--goga-desktop-diagnostics";

export const desktopDiagnosticOperationSchema = z.enum([
  "desktop.request",
  "repo.sync",
  "repo.publish",
  "repo.update-base",
  "repo.update-remote",
  "repo.propagate",
  "run.pipeline.launch",
  "run.pipeline.prepare",
  "git.branch.list",
  "git.branch.create",
  "git.branch.switch-local",
  "git.branch.delete-local",
  "git.branch.switch-remote",
  "git.branch.fetch",
  "git.branch.pull",
  "git.branch.merge",
  "git.branch.abort-merge",
  "git.commit",
  "git.revert",
  "git.cherry-pick",
  "git.merge",
  "git.rebase",
  "git.discard",
  "git.recovery",
  "git.conflict.read",
  "git.conflict.prepare",
  "git.conflict.apply-block",
  "git.conflict.save",
  "git.workspace.read-changes",
  "git.workspace.read-commits",
  "git.update-handoff.prepare",
  "git.update-handoff.execute",
  "topic.create",
  "topic.switch",
  "topic.save-task",
  "topic.update",
  "topic.publish",
  "topic.propagate",
  "topic.delete",
  "topic.clear",
  "topic.card.read",
  "topic.board.read",
  "topic.overview.task",
  "topic.overview.placements",
  "topic.overview.branches",
  "topic.copy.migrate",
  "topic.copy.deletion-recovery",
  "topic.copy.delete",
  "topic.copy.cleanup",
  "workspace.topic-picker.open",
  "project.create",
  "project.clone",
  "project.remove",
  "project.add",
  "project.restore",
  "project-group.create",
  "project-group.rename",
  "project-group.dissolve",
  "project-group.reorder",
  "project-group.save",
  "file.create",
  "file.rename",
  "file.copy",
  "file.move",
  "file.trash",
  "file.save",
  "file.read",
  "overview.read",
  "workspace.leave.save",
  "project.history.read",
  "project.history.link",
  "project.history.prune",
  "project.usages.read",
  "project.usages.link",
  "run.pipeline.execute",
  "run.build.prepare",
  "run.build.launch",
  "run.dashboard.attach",
  "run.dashboard.detach",
  "run.dashboard.load",
  "run.dashboard.restore",
  "run.dashboard.refresh",
  "run.history.save",
  "run.output.read",
  "run.history.clear",
  "run.stop",
  "run.close",
  "run.repeat",
  "run.catalog.read",
  "run.workspace.verify",
  "demo.start",
  "demo.stop",
  "demo.navigate",
  "demo.reload",
  "demo.settings.save",
  "terminal.link.open",
  "terminal.start",
  "terminal.restart",
  "terminal.close",
  "terminal.preset.run",
  "app.startup",
  "app.shutdown",
  "app.notification.open",
  "app.notifications.read",
  "app.dashboard.viewport",
  "demo.catalog.read",
  "demo.tab.create",
  "demo.tab.select",
  "demo.tab.close",
  "demo.browser.open",
  "demo.access.change",
  "demo.url.copy",
  "demo.input",
  "demo.selection.copy",
  "terminal.catalog.read",
  "terminal.tab.select",
  "terminal.tab.save",
  "terminal.screen.present",
  "terminal.menu.open",
  "app.notifications.mark-read",
  "app.notifications.clear",
  "app.notifications.settings",
  "app.project-catalog.read",
  "workspace.path.copy",
]);
export type DesktopDiagnosticOperation = z.infer<
  typeof desktopDiagnosticOperationSchema
>;

// This validates a producer's already-qualified projection, not arbitrary
// argv. The producer must omit secrets, URLs, paths and unqualified operands.
const desktopDiagnosticArgument = z.string().max(128).refine(value =>
  value === "[redacted]" || (/^[A-Za-z0-9._:@+/-]+$/.test(value) &&
    !value.startsWith("/") && !/^[a-z]:\//i.test(value) &&
    !value.includes("://") && !value.split("/").includes("..")),
);
export const desktopDiagnosticRequestMethodSchema = z.string().max(80).regex(/^[a-z][A-Za-z0-9]*(?:\.[a-z][a-z0-9]*)?$/);
export const desktopDiagnosticTargetSchema = z.string().max(256)
  .regex(/^[\p{L}\p{N}_. -]+(?:\/[\p{L}\p{N}_. -]+)*$/u)
  .refine(value => value.split("/").every(segment => segment.trim() !== "" && segment !== "." && segment !== ".."));
export const desktopDiagnosticCommandSchema = z.strictObject({
    kind: z.literal("command"),
    program: z.enum(["goga", "git", "docker"]),
    args: z.array(desktopDiagnosticArgument).max(24),
    redacted: z.literal(true).optional(),
});
export const desktopDiagnosticInvocationSchema = z.discriminatedUnion("kind", [
  desktopDiagnosticCommandSchema,
  z.strictObject({
    kind: z.literal("operation"),
    operation: desktopDiagnosticOperationSchema,
  }),
  z.strictObject({
    kind: z.literal("request"),
    method: desktopDiagnosticRequestMethodSchema,
    target: desktopDiagnosticTargetSchema.optional(),
    command: desktopDiagnosticCommandSchema.optional(),
  }),
]);
export type DesktopDiagnosticInvocation = z.infer<typeof desktopDiagnosticInvocationSchema>;
export const desktopDiagnosticStderrBytes = 2048;
export const desktopDiagnosticStderrSchema = z.strictObject({
  text: z.string().min(1).max(desktopDiagnosticStderrBytes)
    .refine(value => new TextEncoder().encode(value).byteLength <= desktopDiagnosticStderrBytes &&
      !/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(value)),
  truncated: z.literal(true).optional(),
});
export const desktopObservedFailureSchema = z.strictObject({
  code: z.enum([
    "permission-denied", "not-found", "not-directory", "is-directory", "disk-full",
    "read-only-filesystem", "path-conflict", "directory-not-empty", "symbolic-link-loop",
    "resource-busy", "io-error", "connection-refused", "connection-reset", "timed-out",
    "command-spawn", "command-exit", "output-limit", "invalid-result",
  ]),
  exitCode: z.number().int().min(1).max(255).optional(),
  stderr: desktopDiagnosticStderrSchema.optional(),
}).refine(failure => (failure.exitCode === undefined || failure.code === "command-exit") &&
  (!failure.stderr || (failure.code === "command-exit" && failure.exitCode !== undefined)));
export type DesktopObservedFailure = z.infer<typeof desktopObservedFailureSchema>;

export const desktopDiagnosticPhaseSchema = z.enum([
  "prepare",
  "fetch",
  "update-local",
  "export",
  "update-base",
  "update-topic",
  "publish",
  "propagate",
  "restore",
  "verify",
  "spawn",
  "startup",
  "dashboard",
  "execute",
]);
export type DesktopDiagnosticPhase = z.infer<
  typeof desktopDiagnosticPhaseSchema
>;

export const desktopDiagnosticErrorCodeSchema = z.enum([
  "operation-failed",
  "command-failed",
  "conflicts",
  "not-confirmed",
  "recovery-required",
  "start-failed",
  "dashboard-not-opened",
  "dashboard-timeout",
  "dashboard-load-failed",
]);
export type DesktopDiagnosticErrorCode = z.infer<
  typeof desktopDiagnosticErrorCodeSchema
>;

/**
 * Host-observed preparation detail. Reported reasons are closed classifications
 * of command output, not independently verified causes or output excerpts.
 */
const pipelinePreparationCheck = z.enum(["catalog", "composition"]);
export const desktopPipelinePreparationEvidenceSchema = z.discriminatedUnion("result", [
  z.strictObject({
    check: pipelinePreparationCheck,
    result: z.literal("exited"),
    exitCode: z.number().int().min(1).max(255).optional(),
    reportedReason: z.enum([
      "unknown_stage", "duplicate_stage", "invalid_dependency", "invalid_workflow",
      "invalid_yaml", "pipeline_missing", "invalid_pipeline", "template_error",
      "environment", "unsupported_profile_option",
    ]).optional(),
    hint: z.enum([
      "missing_body_separator", "missing_name_description", "missing_stage_name_title",
      "stage_mapping_required", "dependency_list_required", "use_communication",
      "use_roles", "use_manual_trigger", "use_workflow_stages",
    ]).optional(),
  }),
  z.strictObject({
    check: pipelinePreparationCheck,
    result: z.enum(["spawn-failed", "invalid-output", "other-failure"]),
  }),
]);
export type DesktopPipelinePreparationEvidence = z.infer<typeof desktopPipelinePreparationEvidenceSchema>;

export const desktopDiagnosticFailureSchema = z.enum(["failed", "partial"]);
export const desktopDiagnosticOutcomeSchema = z.enum([
  "succeeded",
  "failed",
  "partial",
  "unconfirmed",
]);
export type DesktopDiagnosticOutcome = z.infer<
  typeof desktopDiagnosticOutcomeSchema
>;

export const desktopDiagnosticOriginSchema = z.enum(["user", "background"]);
export type DesktopDiagnosticOrigin = z.infer<
  typeof desktopDiagnosticOriginSchema
>;

export const desktopDiagnosticScopeSchema = z.enum(["app", "project", "topic"]);
const identity = z.string().regex(/^[a-f0-9]{64}$/);
/** Main-owned identity only. Never build an owner from a displayed name or an
 * unverified IPC scope. The safe read projection carries the kind alone. */
export const desktopDiagnosticOwnerSchema = z.union([
  z.strictObject({ kind: z.literal("app") }),
  z.strictObject({
    kind: z.enum(["project", "topic"]),
    projectIdentity: identity,
    workspaceIdentity: identity,
  }),
]);
export type DesktopDiagnosticOwner = z.infer<
  typeof desktopDiagnosticOwnerSchema
>;

export const desktopDiagnosticIdSchema = z.uuidv4();
export const desktopDiagnosticErrorRefSchema = z
  .strictObject({
    owner: desktopDiagnosticOwnerSchema,
    errorRef: desktopDiagnosticIdSchema,
    attemptId: desktopDiagnosticIdSchema,
    operationKey: desktopDiagnosticOperationSchema,
    phase: desktopDiagnosticPhaseSchema,
    // Each accepted operation supplies exactly one fixed prompt preset key.
    promptPresetId: desktopDiagnosticOperationSchema,
  })
  .refine((ref) => ref.operationKey === ref.promptPresetId);
export type DesktopDiagnosticErrorRef = z.infer<
  typeof desktopDiagnosticErrorRefSchema
>;

const recentDiagnosticRequest = z.strictObject({
  view: z.literal("recent"),
  operation: desktopDiagnosticOperationSchema.optional(),
  cursor: desktopDiagnosticIdSchema.optional(),
});
const focusedDiagnosticRequest = z.strictObject({ view: z.literal("focused") });
const relatedDiagnosticRequest = z.strictObject({ view: z.literal("related") });
const conversationSearchRequest = z.strictObject({
  view: z.literal("conversation-search"),
  query: z.string().min(1).max(256).refine(query => !!query.trim() && !/[\x00-\x1f\x7f]/.test(query)),
});
const safeOrdinal = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const conversationItemRequest = z.strictObject({
  view: z.literal("conversation-item"), source: safeOrdinal.min(1),
  offset: safeOrdinal.optional(), part: safeOrdinal.optional(),
});
export const desktopDiagnosticJournalReadRequestSchema = z.discriminatedUnion("view", [
  recentDiagnosticRequest, focusedDiagnosticRequest, relatedDiagnosticRequest,
]);
/** Decode retired tool calls in saved sessions; never advertised to the model. */
export const desktopDiagnosticReadRequestSchema = z.discriminatedUnion("view", [
  recentDiagnosticRequest, focusedDiagnosticRequest, relatedDiagnosticRequest, conversationSearchRequest, conversationItemRequest,
]);
export type DesktopDiagnosticJournalReadRequest = z.infer<typeof desktopDiagnosticJournalReadRequestSchema>;
export const desktopDiagnosticToolName = "read_desktop_diagnostics";
/** Historical declaration retained for the rejection regression fixture. */
export const desktopDiagnosticTool = {
  name: desktopDiagnosticToolName,
  description: "Read evidence in the current Desktop chat and workspace. Use focused for the selected error, related for explicitly linked operations, recent for recent operations, conversation-search to find prior dialogue, and conversation-item to read a source returned by search. It never reruns or modifies anything.",
  inputSchema: {
    type: "object",
    properties: {
      view: { type: "string", enum: ["focused", "recent", "related", "conversation-search", "conversation-item"] },
      operation: { type: "string", maxLength: 64, pattern: "^[a-z][a-z0-9-]*(?:[.][a-z][a-z0-9-]*)+$" },
      cursor: { type: "string", minLength: 36, maxLength: 36 },
      query: { type: "string", minLength: 1, maxLength: 256 },
      source: { type: "integer", minimum: 1, maximum: Number.MAX_SAFE_INTEGER },
      offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      part: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
    },
    required: ["view"], additionalProperties: false,
  },
};

export interface DesktopDiagnosticStageView {
  scope: DesktopDiagnosticOwner["kind"];
  phase: DesktopDiagnosticPhase;
  outcome: DesktopDiagnosticOutcome;
  /** Milliseconds since Unix epoch. */
  time: number;
}

interface DesktopDiagnosticEntryView extends DesktopDiagnosticStageView {
  attemptId: string;
  operationKey: DesktopDiagnosticOperation;
  origin: DesktopDiagnosticOrigin;
  invocation?: DesktopDiagnosticInvocation;
  stages: DesktopDiagnosticStageView[];
  relation?: "same-attempt" | "resolved-by";
}

export type DesktopDiagnosticEntry =
  | (DesktopDiagnosticEntryView & { kind: "action" })
  | (DesktopDiagnosticEntryView & {
      kind: "error";
      outcome: z.infer<typeof desktopDiagnosticFailureSchema>;
      errorCode: DesktopDiagnosticErrorCode;
      pipelinePreparation?: DesktopPipelinePreparationEvidence;
      observedFailure?: DesktopObservedFailure;
      resolvedByAttemptId?: string;
    });

export type DesktopDiagnosticReadResult =
  | { status: "ok"; entries: DesktopDiagnosticEntry[]; cursor?: string }
  | {
      status:
        | "invalid-request"
        | "owner-unavailable"
        | "focus-missing"
        | "focus-unavailable"
        | "cursor-unavailable"
        | "journal-changed";
    };
