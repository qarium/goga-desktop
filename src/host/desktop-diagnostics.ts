import { createHash, randomUUID } from "node:crypto";
import { constants, type Stats } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import path from "node:path";
import { z } from "zod";

import { scopeRefSchema, type ScopeRef } from "../shared/context";
import {
  desktopDiagnosticErrorCodeSchema,
  desktopDiagnosticFailureSchema,
  desktopDiagnosticInvocationSchema,
  desktopDiagnosticIdSchema,
  desktopDiagnosticOperationSchema,
  desktopDiagnosticOriginSchema,
  desktopDiagnosticOutcomeSchema,
  desktopDiagnosticOwnerSchema,
  desktopDiagnosticPhaseSchema,
  desktopDiagnosticJournalReadRequestSchema,
  desktopPipelinePreparationEvidenceSchema,
  desktopObservedFailureSchema,
  type DesktopPipelinePreparationEvidence,
  type DesktopDiagnosticEntry,
  type DesktopDiagnosticErrorRef,
  type DesktopDiagnosticInvocation,
  type DesktopDiagnosticOperation,
  type DesktopDiagnosticOwner,
  type DesktopDiagnosticJournalReadRequest,
  type DesktopDiagnosticReadResult,
  type DesktopDiagnosticStageView,
} from "../shared/desktop-diagnostics";
import { noSymlinks } from "./settings";

const actionsLimit = 50;
const errorsLimit = 25;
const stagesLimit = 16;
const defaultPageLimit = 8;
const pageBytesLimit = 12 * 1024;

/** Resolve only the selected attempt for an ordinary assistant attachment.
 * No journal browsing, related records or conversation are exposed here. */
export function createFocusedDesktopDiagnosticReader(journal: DesktopDiagnosticsJournal) {
  return async (scope: ScopeRef | null, verifiedOwner: string, ref: string | undefined, signal: AbortSignal) => {
    await journal.ready();
    signal.throwIfAborted();
    if (!ref) return;
    const boundOwner = desktopDiagnosticOwner(scope, verifiedOwner);
    const snapshot = () => {
      const entry = journal.focusedForAssistant(boundOwner, ref);
      if (!entry) return;
      const text = JSON.stringify(entry);
      return Buffer.byteLength(text) <= pageBytesLimit ? text : undefined;
    };
    const generation = journal.generation, revision = journal.revision;
    const text = snapshot();
    if (text === undefined) return;
    return {
      text,
      isCurrent: () => !signal.aborted && journal.generation === generation &&
        (journal.revision === revision || snapshot() === text),
    };
  };
}
const cursorLimit = 32;
const plainBytesLimit = 384 * 1024;
const fileBytesLimit = 768 * 1024;
const id = desktopDiagnosticIdSchema;
const phase = desktopDiagnosticPhaseSchema;
const outcome = desktopDiagnosticOutcomeSchema;
const owner = desktopDiagnosticOwnerSchema;
const time = z.number().int().nonnegative();

const digest = (data: unknown) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");

const assistantProjectIdentity = [
  z.literal("local"),
  z.string().min(1).max(256),
  z.union([z.literal("legacy"), id]),
  z.string().regex(/^\d{1,30}$/),
  z.string().regex(/^\d{1,30}$/),
] as const;
const assistantIdentity = z.union([
  z.tuple([z.literal("local"), z.literal("general")]),
  z.tuple([...assistantProjectIdentity, z.literal("primary")]),
  z.tuple([
    ...assistantProjectIdentity,
    z.literal("topic"),
    z.string().regex(/^ctx-[a-f0-9]{64}$/),
    id,
  ]),
]);

/** Derive a stable owner only after HostService verified assistant ownership.
 * Digests bind registration and physical incarnation without retaining the
 * branch, topic, registration details or the copy's nonce. */
export function desktopDiagnosticOwner(
  scope: ScopeRef | null,
  verifiedOwner: string,
): DesktopDiagnosticOwner | undefined {
  if (typeof verifiedOwner !== "string" || verifiedOwner.length > 2048) return;
  try {
    const identity = assistantIdentity.parse(JSON.parse(verifiedOwner));
    if (identity.length === 2)
      return scope === null ? { kind: "app" } : undefined;
    if (
      scope === null ||
      identity[1] !== (typeof scope === "string" ? scope : scope.projectId)
    )
      return;
    if (identity.length === 6 && typeof scope !== "string") return;
    if (
      identity.length === 8 &&
      (typeof scope === "string" || identity[6] !== scope.contextId)
    )
      return;
    return {
      kind: identity.length === 6 ? "project" : "topic",
      projectIdentity: digest([
        "desktop-diagnostic-project",
        ...identity.slice(0, 5),
      ]),
      workspaceIdentity: digest(["desktop-diagnostic-workspace", ...identity]),
    };
  } catch {
    return;
  }
}

const popupReportSchema = z.strictObject({
  scope: scopeRefSchema.nullable(),
  occurrence: id,
  operation: desktopDiagnosticOperationSchema,
});
const permitsAppOwner = (operation: DesktopDiagnosticOperation) =>
  operation.startsWith("app.") || operation.startsWith("project-group.") ||
  ["project.add", "project.create", "project.clone", "workspace.topic-picker.open",
    "terminal.link.open", "demo.start", "demo.catalog.read", "demo.settings.save",
    "terminal.catalog.read", "terminal.screen.present", "terminal.menu.open", "run.catalog.read"].includes(operation);

/** Trusted shell UI reports only a typed occurrence. Main determines its
 * actual owner; neither renderer messages nor arbitrary logs enter the store. */
export function createDesktopDiagnosticReports(
  journal: DesktopDiagnosticsJournal,
  resolveOwner: (scope: ScopeRef | null) => Promise<string>,
) {
  const seen = new Map<string, string>();
  let revision = journal.generation;
  return { async report(raw: unknown): Promise<string | undefined> {
    const checked = popupReportSchema.safeParse(raw);
    if (!checked.success) return;
    const { scope, operation, occurrence } = checked.data;
    if (scope === null ? !permitsAppOwner(operation) : operation.startsWith("app.")) return;
    const generation = journal.generation;
    try {
      const owner = desktopDiagnosticOwner(scope, await resolveOwner(scope));
      if (!owner || journal.generation !== generation) return;
      if (revision !== generation) {
        revision = generation;
        seen.clear();
      }
      const key = JSON.stringify([owner,operation,occurrence]);
      const old = seen.get(key);
      if (old) return old;
      const attempt = journal.begin({owner,operationKey:operation,
        origin:operation === "app.startup" ? "background" : "user"},generation);
      const result = journal.finish(attempt,{
        outcome:"failed", errorCode:"operation-failed",
        phase:operation === "app.startup" ? "startup" : operation.endsWith(".prepare") ? "prepare" : "execute",
      });
      if (!result) return;
      seen.set(key,result.errorRef);
      if (seen.size > 128) seen.delete(seen.keys().next().value!);
      return result.errorRef;
    } catch { return; }
  } };
}

const sameOwner = (a: DesktopDiagnosticOwner, b: DesktopDiagnosticOwner) =>
  a.kind === b.kind &&
  (a.kind === "app" ||
    (b.kind !== "app" &&
      a.projectIdentity === b.projectIdentity &&
      a.workspaceIdentity === b.workspaceIdentity));
const canLink = (a: DesktopDiagnosticOwner, b: DesktopDiagnosticOwner) =>
  a.kind !== "app" &&
  b.kind !== "app" &&
  a.kind !== b.kind &&
  a.projectIdentity === b.projectIdentity;

const startSchema = z.strictObject({
  owner,
  operationKey: desktopDiagnosticOperationSchema,
  origin: desktopDiagnosticOriginSchema,
  attemptId: id.optional(),
  relatedOwner: owner.optional(),
});
const stageInputSchema = z.strictObject({
  owner: owner.optional(),
  phase,
  outcome,
});
const finishSchema = z.union([
  z.strictObject({
    phase,
    outcome: z.literal("succeeded"),
    resolves: id.optional(),
    invocation: desktopDiagnosticInvocationSchema.optional(),
  }),
  z.strictObject({ phase, outcome: z.literal("unconfirmed"), invocation: desktopDiagnosticInvocationSchema.optional() }),
  z.strictObject({
    phase,
    outcome: desktopDiagnosticFailureSchema,
    errorCode: desktopDiagnosticErrorCodeSchema,
    pipelinePreparation: desktopPipelinePreparationEvidenceSchema.optional(),
    observedFailure: desktopObservedFailureSchema.optional(),
    invocation: desktopDiagnosticInvocationSchema.optional(),
  }),
]);
type Start = z.input<typeof startSchema>;
type StageInput = z.input<typeof stageInputSchema>;
type Finish = z.input<typeof finishSchema>;

const stageSchema = z.strictObject({ owner, phase, outcome, time });
const baseRecord = stageSchema.extend({
  attemptId: id,
  // A separate, host-issued linkage prevents late callbacks (or reused
  // caller-supplied UUIDs) from attaching stages of an unrelated attempt.
  linkId: id,
  order: z.number().int().positive(),
  operationKey: desktopDiagnosticOperationSchema,
  origin: desktopDiagnosticOriginSchema,
  invocation: desktopDiagnosticInvocationSchema.optional(),
});
function matchesInvocation(row: { operationKey: DesktopDiagnosticOperation; invocation?: DesktopDiagnosticInvocation }) {
  return row.invocation?.kind === "request" ? row.operationKey === "desktop.request"
    : row.invocation?.kind !== "operation" || row.invocation.operation === row.operationKey;
}
const actionSchema = baseRecord
  .extend({
    origin: z.literal("user"),
    relatedOwner: owner.optional(),
    stages: z.array(stageSchema).max(stagesLimit),
  })
  .refine(
    (row) =>
      matchesInvocation(row) && (!row.relatedOwner || canLink(row.owner, row.relatedOwner)) &&
      row.stages.every(
        (stage) =>
          sameOwner(stage.owner, row.owner) ||
          (row.relatedOwner && sameOwner(stage.owner, row.relatedOwner)),
      ),
  );
function matchesPipelinePreparationDetail(row: {
  owner: DesktopDiagnosticOwner;
  operationKey: DesktopDiagnosticOperation;
  phase: z.infer<typeof phase>;
  outcome: z.infer<typeof desktopDiagnosticFailureSchema>;
  errorCode: z.infer<typeof desktopDiagnosticErrorCodeSchema>;
  pipelinePreparation?: DesktopPipelinePreparationEvidence;
}) {
  if (!row.pipelinePreparation) return true;
  const result = row.pipelinePreparation.result;
  return row.owner.kind !== "app" && row.operationKey === "run.pipeline.prepare" &&
    row.phase === "prepare" && row.outcome === "failed" &&
    row.errorCode === (result === "exited" ? "command-failed"
      : result === "spawn-failed" ? "start-failed" : "operation-failed");
}
const errorSchema = baseRecord.extend({
  errorRef: id,
  outcome: desktopDiagnosticFailureSchema,
  errorCode: desktopDiagnosticErrorCodeSchema,
  resolvedByAttemptId: id.optional(),
  resolvedByLinkId: id.optional(),
  pipelinePreparation: desktopPipelinePreparationEvidenceSchema.optional(),
  observedFailure: desktopObservedFailureSchema.optional(),
}).refine(row => matchesInvocation(row) && matchesPipelinePreparationDetail(row) &&
  (!row.observedFailure || row.invocation?.kind === "request") &&
  (!row.resolvedByLinkId || !!row.resolvedByAttemptId));
type Action = z.infer<typeof actionSchema>;
type JournalError = z.infer<typeof errorSchema>;

export interface DesktopDiagnosticsSnapshot {
  version: 1;
  actions: Action[];
  errors: JournalError[];
}

export interface DesktopDiagnosticsPersistence {
  load(): Promise<unknown>;
  save(snapshot: DesktopDiagnosticsSnapshot): Promise<void>;
  clear(): Promise<void>;
}

export type DesktopDiagnosticsStorageStatus =
  "loading" | "persistent" | "session-only";

const attemptBrand: unique symbol = Symbol("DesktopDiagnosticAttempt");
export type DesktopDiagnosticAttempt = Readonly<{ [attemptBrand]: true }>;

interface ActiveAttempt {
  generation: symbol;
  start: z.output<typeof startSchema>;
  data: Action | { attemptId: string; linkId: string };
  finished: boolean;
  error?: DesktopDiagnosticErrorRef;
}

const allQueues = z.strictObject({
  version: z.literal(1),
  actions: z.array(z.unknown()),
  errors: z.array(z.unknown()),
  pendingStartup: id.optional(),
});

function restoreRows<T>(
  rows: unknown[],
  limit: number,
  schema: z.ZodType<T>,
  key: (row: T) => string,
): T[] {
  const seen = new Set<string>();
  const result: T[] = [];
  for (let i = rows.length - 1; i >= 0 && result.length < limit; i--) {
    const checked = schema.safeParse(rows[i]);
    if (!checked.success) continue;
    const rowKey = key(checked.data);
    if (seen.has(rowKey)) continue;
    seen.add(rowKey);
    result.push(checked.data);
  }
  return result.reverse();
}

const stageView = (
  record: z.infer<typeof stageSchema>,
): DesktopDiagnosticStageView => ({
  scope: record.owner.kind,
  phase: record.phase,
  outcome: record.outcome,
  time: record.time,
});

export class DesktopDiagnosticsJournal {
  private epoch = Symbol();
  private visibleRevision = Symbol();
  private attempts = new WeakMap<DesktopDiagnosticAttempt, ActiveAttempt>();
  private actions: Action[] = [];
  private errors: JournalError[] = [];
  private order = 0;
  private cursors = new Map<
    string,
    {
      owner: DesktopDiagnosticOwner;
      operation?: DesktopDiagnosticOperation;
      offset: number;
    }
  >();
  private loaded: Promise<void>;
  private status: DesktopDiagnosticsStorageStatus;
  private persistence?: DesktopDiagnosticsPersistence;
  private writing?: Promise<void>;
  private changed = false;
  private removePending = false;
  private startupNotice?: string;

  constructor(options: { persistence?: DesktopDiagnosticsPersistence } = {}) {
    this.persistence = options.persistence;
    this.status = this.persistence ? "loading" : "session-only";
    this.loaded = this.load();
  }

  /** Main-only revision for operations that await owner validation before admission. */
  get generation(): symbol {
    return this.epoch;
  }

  /** Main-only token for rejecting reads made stale before transport egress. */
  get revision(): symbol {
    return this.visibleRevision;
  }

  get storageStatus(): DesktopDiagnosticsStorageStatus {
    return this.status;
  }

  ready(): Promise<void> {
    return this.loaded;
  }

  private async load(): Promise<void> {
    if (!this.persistence) return;
    const generation = this.epoch;
    try {
      const raw = await this.persistence.load();
      if (generation === this.epoch && raw != null) {
        const saved = allQueues.parse(raw);
        const actions = restoreRows(
          saved.actions,
          actionsLimit,
          actionSchema,
          (row) => row.attemptId,
        );
        const errors = restoreRows(
          saved.errors,
          errorsLimit,
          errorSchema,
          (row) => row.errorRef,
        );
        // The wall clock can tie or change. Keep a single admission order for
        // both queues and put actions admitted during load after saved entries.
        const savedOrder = [...actions, ...errors].sort(
          (a, b) => a.order - b.order,
        );
        savedOrder.forEach((row, index) => {
          row.order = index + 1;
        });
        for (const row of [...this.actions, ...this.errors])
          row.order += savedOrder.length;
        this.order += savedOrder.length;
        const pendingIds = new Set(this.actions.map((row) => row.attemptId));
        this.actions = [
          ...actions.filter((row) => !pendingIds.has(row.attemptId)),
          ...this.actions,
        ].slice(-actionsLimit);
        this.errors = [...errors, ...this.errors].slice(-errorsLimit);
        this.startupNotice ??= saved.pendingStartup;
        this.invalidateReads();
      }
      this.status = "persistent";
    } catch {
      this.status = "session-only";
    }
  }

  begin(
    input: Start,
    expectedGeneration = this.epoch,
  ): DesktopDiagnosticAttempt | undefined {
    if (expectedGeneration !== this.epoch) return;
    const checked = startSchema.safeParse(input);
    if (!checked.success) return;
    const start = checked.data;
    if (start.relatedOwner && !canLink(start.owner, start.relatedOwner)) return;
    const attempt: DesktopDiagnosticAttempt = Object.freeze({
      [attemptBrand]: true as const,
    });
    const useId =
      start.attemptId &&
      !this.actions.some((row) => row.attemptId === start.attemptId) &&
      !this.errors.some((row) => row.attemptId === start.attemptId);
    const attemptId = useId ? start.attemptId! : randomUUID();
    const linkId = randomUUID();
    let data: ActiveAttempt["data"] = { attemptId, linkId };
    if (start.origin === "user") {
      data = {
        attemptId,
        linkId,
        order: ++this.order,
        owner: start.owner,
        relatedOwner: start.relatedOwner,
        operationKey: start.operationKey,
        origin: "user",
        phase: "prepare",
        outcome: "unconfirmed",
        time: Date.now(),
        stages: [],
      };
      this.actions.push(data);
      if (this.actions.length > actionsLimit) this.actions.shift();
      this.markChanged();
    }
    this.attempts.set(attempt, {
      generation: this.epoch,
      start,
      data,
      finished: false,
    });
    return attempt;
  }

  stage(
    attempt: DesktopDiagnosticAttempt | undefined,
    input: StageInput,
  ): void {
    const current = attempt && this.attempts.get(attempt);
    if (!current || current.generation !== this.epoch || current.finished)
      return;
    const checked = stageInputSchema.safeParse(input);
    if (
      !checked.success ||
      !("stages" in current.data) ||
      !this.actions.includes(current.data)
    )
      return;
    const { start, data } = current;
    const { phase, outcome } = checked.data;
    const stageOwner = checked.data.owner ?? start.owner;
    if (
      !sameOwner(stageOwner, start.owner) &&
      (!start.relatedOwner || !sameOwner(stageOwner, start.relatedOwner))
    )
      return;
    const action = data as Action;
    if (
      action.stages.some(
        (row) =>
          row.phase === phase &&
          row.outcome === outcome &&
          sameOwner(row.owner, stageOwner),
      )
    )
      return;
    action.stages.push({ owner: stageOwner, phase, outcome, time: Date.now() });
    if (action.stages.length > stagesLimit) action.stages.shift();
    action.phase = phase;
    this.markChanged();
  }

  finish(
    attempt: DesktopDiagnosticAttempt | undefined,
    input: Finish,
  ): DesktopDiagnosticErrorRef | undefined {
    const current = attempt && this.attempts.get(attempt);
    if (!current || current.generation !== this.epoch) return;
    if (current.finished)
      return current.error && structuredClone(current.error);
    const checked = finishSchema.safeParse(input);
    if (!checked.success || !matchesInvocation({ ...current.start, ...checked.data })) return;
    if ("errorCode" in checked.data &&
        (!matchesPipelinePreparationDetail({ ...current.start, ...checked.data }) ||
          (checked.data.observedFailure && checked.data.invocation?.kind !== "request")))
      return;
    current.finished = true;
    const { start, data } = current;
    const { phase, outcome } = checked.data;
    let changed = false;
    if ("stages" in data && this.actions.includes(data)) {
      data.phase = phase;
      data.outcome = outcome;
      if (checked.data.invocation) data.invocation = checked.data.invocation;
      changed = true;
    }
    if ("errorCode" in checked.data) {
      const error: JournalError = {
        errorRef: randomUUID(),
        attemptId: data.attemptId,
        linkId: data.linkId,
        order: ++this.order,
        owner: start.owner,
        operationKey: start.operationKey,
        origin: start.origin,
        phase,
        outcome: checked.data.outcome,
        errorCode: checked.data.errorCode,
        ...(checked.data.invocation && { invocation:checked.data.invocation }),
        ...(checked.data.pipelinePreparation && {pipelinePreparation: checked.data.pipelinePreparation}),
        ...(checked.data.observedFailure && {observedFailure:checked.data.observedFailure}),
        time: Date.now(),
      };
      this.errors.push(error);
      if (this.errors.length > errorsLimit) this.errors.shift();
      if (start.operationKey === "app.startup" && start.owner.kind === "app")
        this.startupNotice = error.errorRef;
      current.error = {
        owner: start.owner,
        errorRef: error.errorRef,
        attemptId: data.attemptId,
        operationKey: start.operationKey,
        phase,
        promptPresetId: start.operationKey,
      };
      changed = true;
    } else if ("resolves" in checked.data && checked.data.resolves) {
      // The producer supplies resolves only after verifying the same target.
      const { resolves } = checked.data;
      const prior = this.errors.find(
        (row) =>
          row.errorRef === resolves &&
          row.operationKey === start.operationKey &&
          sameOwner(row.owner, start.owner) &&
          !row.resolvedByAttemptId &&
          row.linkId !== data.linkId,
      );
      if (prior) {
        prior.resolvedByAttemptId = data.attemptId;
        prior.resolvedByLinkId = data.linkId;
        changed = true;
      }
    }
    if (changed) this.markChanged();
    return current.error && structuredClone(current.error);
  }

  private project(row: Action | JournalError, includeStderr = false): DesktopDiagnosticEntry {
    const isError = "errorRef" in row;
    const action = isError
      ? this.actions.find(
          (candidate) =>
            candidate.linkId === row.linkId &&
            candidate.attemptId === row.attemptId &&
            candidate.operationKey === row.operationKey &&
            sameOwner(candidate.owner, row.owner),
        )
      : row;
    const base = {
      ...stageView(row),
      attemptId: row.attemptId,
      operationKey: row.operationKey,
      origin: row.origin,
      ...(row.invocation && {invocation:structuredClone(row.invocation)}),
      stages: action?.stages.map(stageView) ?? [],
    };
    const observed = isError ? row.observedFailure : undefined;
    return isError
      ? {
          ...base,
          kind: "error",
          outcome: row.outcome,
          errorCode: row.errorCode,
          ...(row.pipelinePreparation && {pipelinePreparation: { ...row.pipelinePreparation }}),
          ...(observed && {observedFailure: {
            code: observed.code,
            ...(observed.exitCode !== undefined && {exitCode:observed.exitCode}),
            ...(includeStderr && observed.stderr && {stderr:{...observed.stderr}}),
          }}),
          ...(row.resolvedByAttemptId
            ? { resolvedByAttemptId: row.resolvedByAttemptId }
            : {}),
        }
      : { ...base, kind: "action" };
  }

  /** Neither owner nor focused reference is accepted from model arguments. */
  canDiagnose(currentOwner: DesktopDiagnosticOwner | undefined, ref: string): boolean {
    if (!currentOwner || !id.safeParse(ref).success) return false;
    const row = this.errors.find(candidate => candidate.errorRef === ref && sameOwner(candidate.owner,currentOwner));
    if (!row?.invocation) return false;
    if (row.invocation.kind === "request")
      return !!row.observedFailure &&
        (row.observedFailure.code !== "command-exit" ||
          (!!row.invocation.command && row.observedFailure.exitCode !== undefined));
    if (row.invocation.kind === "command") {
      const fact = row.pipelinePreparation;
      return !!fact && (fact.result === "spawn-failed" || fact.result === "invalid-output" ||
        (fact.result === "exited" && !!fact.reportedReason));
    }
    return row.errorCode === "dashboard-load-failed" ||
      row.errorCode === "dashboard-timeout" || row.errorCode === "dashboard-not-opened" ||
      row.errorCode === "conflicts" || row.errorCode === "recovery-required";
  }

  /** The stderr excerpt is never returned by normal journal reads, even
   * focused reads. Only the explicitly selected, host-bound assistant turn
   * gets this private projection. */
  focusedForAssistant(currentOwner: DesktopDiagnosticOwner | undefined, ref: string): DesktopDiagnosticEntry | undefined {
    if (!currentOwner || !this.canDiagnose(currentOwner, ref)) return;
    const row = this.errors.find(candidate =>
      candidate.errorRef === ref && sameOwner(candidate.owner, currentOwner));
    return row && this.project(row, true);
  }

  read(
    currentOwner: DesktopDiagnosticOwner | undefined,
    request: DesktopDiagnosticJournalReadRequest,
    focusRef?: string,
  ): DesktopDiagnosticReadResult {
    const checked = desktopDiagnosticJournalReadRequestSchema.safeParse(request);
    if (!checked.success) return { status: "invalid-request" };
    const live = owner.safeParse(currentOwner);
    if (!live.success) return { status: "owner-unavailable" };
    if (checked.data.view === "focused" || checked.data.view === "related") {
      if (focusRef === undefined) return { status: "focus-missing" };
      if (!id.safeParse(focusRef).success)
        return { status: "focus-unavailable" };
      const error = this.errors.find(
        (row) => row.errorRef === focusRef && sameOwner(row.owner, live.data),
      );
      if (!error) return {status:"focus-unavailable"};
      if (checked.data.view === "focused") return {status:"ok",entries:[this.project(error)]};
      // These are stored relationships, never inferred from chronology or a
      // matching operation name. Public entries never contain another stderr.
      const peers = this.actions.filter(row => sameOwner(row.owner,error.owner) && row.operationKey === error.operationKey);
      const sameAttempt = peers.find(row => row.attemptId === error.attemptId && row.linkId === error.linkId);
      const resolution = error.resolvedByAttemptId && error.resolvedByLinkId && peers.find(row =>
        row.attemptId === error.resolvedByAttemptId && row.linkId === error.resolvedByLinkId &&
        row.linkId !== error.linkId && row.outcome === "succeeded");
      const entries: DesktopDiagnosticEntry[] = [
        ...(sameAttempt ? [{...this.project(sameAttempt), relation:"same-attempt" as const}] : []),
        ...(resolution ? [{...this.project(resolution), relation:"resolved-by" as const}] : []),
      ];
      return {status:"ok",entries};
    }
    const { operation, cursor } = checked.data;
    const marker = cursor ? this.cursors.get(cursor) : undefined;
    if (
      cursor &&
      (!marker ||
        !sameOwner(marker.owner, live.data) ||
        marker.operation !== operation)
    ) {
      return { status: "cursor-unavailable" };
    }
    const recent = [
      ...this.errors.slice().reverse(),
      ...this.actions.slice().reverse(),
    ]
      .filter(
        (row) =>
          sameOwner(row.owner, live.data) &&
          (!operation || row.operationKey === operation),
      )
      .sort((a, b) => b.order - a.order);
    let offset = marker?.offset ?? 0;
    const entries: DesktopDiagnosticEntry[] = [];
    // Keep space for a potential cursor inside the encoded result.
    const next = randomUUID();
    while (offset < recent.length && entries.length < defaultPageLimit) {
      const entry = this.project(recent[offset]);
      const bytes = Buffer.byteLength(
        JSON.stringify({
          status: "ok",
          entries: [...entries, entry],
          cursor: next,
        }),
      );
      if (bytes > pageBytesLimit) break;
      entries.push(entry);
      offset++;
    }
    if (offset >= recent.length) return { status: "ok", entries };
    this.cursors.set(next, { owner: live.data, operation, offset });
    if (this.cursors.size > cursorLimit)
      this.cursors.delete(this.cursors.keys().next().value!);
    return { status: "ok", entries, cursor: next };
  }

  private invalidateReads(): void {
    this.visibleRevision = Symbol();
    this.cursors.clear();
  }

  private markChanged(): void {
    this.invalidateReads();
    if (!this.persistence || this.status === "session-only") return;
    this.changed = true;
    void this.flush();
  }

  pendingStartupNotice(): string | undefined {
    return this.errors.find(error => error.errorRef === this.startupNotice &&
      error.owner.kind === "app" && error.operationKey === "app.startup")?.errorRef;
  }

  acknowledgeStartupNotice(ref:string) {
    if (this.pendingStartupNotice() !== ref) return;
    this.startupNotice = undefined;
    this.markChanged();
  }

  /** Synchronous in-memory revocation; disk removal follows all in-flight writes. */
  clear(): Promise<void> {
    this.epoch = Symbol();
    this.attempts = new WeakMap();
    this.order = 0;
    this.actions = [];
    this.errors = [];
    this.startupNotice = undefined;
    this.invalidateReads();
    this.changed = false;
    this.removePending = !!this.persistence;
    return this.flush();
  }

  /** Wait for pending batched writes, including a serialized clear. */
  flush(): Promise<void> {
    if (!this.writing) {
      this.writing = Promise.resolve().then(async () => {
        await this.ready();
        const persistence = this.persistence;
        while (persistence && (this.removePending || this.changed)) {
          if (this.removePending) {
            this.removePending = false;
            try {
              await persistence.clear();
            } catch {
              this.status = "session-only";
            }
          } else {
            this.changed = false;
            if (this.status !== "persistent") continue;
            try {
              await persistence.save(
                structuredClone({
                  version: 1,
                  actions: this.actions,
                  errors: this.errors,
                  ...(this.startupNotice && {pendingStartup:this.startupNotice}),
                }),
              );
            } catch {
              this.status = "session-only";
            }
          }
        }
        this.writing = undefined;
      });
    }
    return this.writing;
  }
}

interface DesktopDiagnosticsCrypto {
  seal(plain: string): string;
  open(sealed: string): string;
}

const envelopeSchema = z.strictObject({
  version: z.literal(1),
  // The native adapter returns canonical base64, never serialized plaintext.
  sealed: z
    .string()
    .min(1)
    .max(fileBytesLimit)
    .refine(
      (value) => Buffer.from(value, "base64").toString("base64") === value,
    ),
});

const invalidFile = () => Error("Invalid diagnostics file");
const mine = (info: Stats) => !process.getuid || process.getuid() === info.uid;
const sameNode = (a: Stats, b: Stats) => a.dev === b.dev && a.ino === b.ino;
const sameFile = (a: Stats | undefined, b: Stats | undefined) =>
  a && b
    ? sameNode(a, b) &&
      a.size === b.size &&
      a.mtimeMs === b.mtimeMs &&
      a.ctimeMs === b.ctimeMs
    : a === b;
function privateFile(info: Stats): Stats {
  if (
    !info.isFile() ||
    !mine(info) ||
    info.nlink !== 1 ||
    (info.mode & 0o7777) !== 0o600 ||
    info.size > fileBytesLimit
  )
    throw invalidFile();
  return info;
}
function ifMissing(error: NodeJS.ErrnoException): undefined {
  if (error.code !== "ENOENT") throw error;
}

/** Private, single-profile adapter. The platform key and file never leave Main.
 * Pack only sealed bytes; refused encryption has no plaintext fallback. */
export function createDesktopDiagnosticsFilePersistence(
  file: string,
  crypto: DesktopDiagnosticsCrypto,
): DesktopDiagnosticsPersistence {
  const directory = path.dirname(file);
  let initialDirectory: Stats | undefined;
  async function assertDirectory(create = false): Promise<boolean> {
    if (!path.isAbsolute(file) || path.resolve(file) !== file)
      throw invalidFile();
    await noSymlinks(directory);
    if (create) {
      await mkdir(directory, { recursive: true, mode: 0o700 });
      await noSymlinks(directory);
    }
    const handle = await open(
      directory,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
    ).catch(ifMissing);
    if (!handle) {
      if (initialDirectory) throw invalidFile();
      return false;
    }
    try {
      const info = await handle.stat();
      if (
        !info.isDirectory() ||
        !mine(info) ||
        (info.mode & 0o022) !== 0 ||
        (initialDirectory && !sameNode(info, initialDirectory))
      )
        throw invalidFile();
      initialDirectory = info;
      return true;
    } finally {
      await handle.close();
    }
  }
  const currentFile = () => lstat(file).then(privateFile).catch(ifMissing);
  return {
    async load() {
      if (!(await assertDirectory())) return;
      const handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      ).catch(ifMissing);
      if (!handle) return;
      try {
        const info = privateFile(await handle.stat());
        const bytes = Buffer.alloc(fileBytesLimit + 1);
        let length = 0;
        while (length < bytes.length) {
          const { bytesRead } = await handle.read(
            bytes,
            length,
            bytes.length - length,
          );
          if (bytesRead === 0) break;
          length += bytesRead;
        }
        await assertDirectory();
        if (length > fileBytesLimit || !sameFile(info, await currentFile()))
          throw invalidFile();
        const { sealed } = envelopeSchema.parse(
          JSON.parse(bytes.toString("utf8", 0, length)),
        );
        const plain = crypto.open(sealed);
        if (Buffer.byteLength(plain) > plainBytesLimit)
          throw Error("Invalid diagnostics snapshot");
        return JSON.parse(plain);
      } finally {
        await handle.close();
      }
    },
    async save(snapshot) {
      const plain = JSON.stringify(snapshot);
      if (Buffer.byteLength(plain) > plainBytesLimit)
        throw Error("Invalid diagnostics snapshot");
      const envelope = envelopeSchema.parse({
        version: 1,
        sealed: crypto.seal(plain),
      });
      const content = JSON.stringify(envelope);
      if (Buffer.byteLength(content) > fileBytesLimit) throw invalidFile();
      await assertDirectory(true);
      const expected = await currentFile();
      const temporary = file + "." + randomUUID() + ".tmp";
      try {
        const handle = await open(
          temporary,
          constants.O_WRONLY |
            constants.O_CREAT |
            constants.O_EXCL |
            constants.O_NOFOLLOW,
          0o600,
        );
        let staged: Stats;
        try {
          await handle.writeFile(content, "utf8");
          await handle.sync();
          staged = privateFile(await handle.stat());
        } finally {
          await handle.close();
        }
        // Recheck the parent and both paths, as Node has no openat-style rename.
        await assertDirectory();
        if (
          !sameFile(expected, await currentFile()) ||
          !sameFile(staged, privateFile(await lstat(temporary)))
        )
          throw invalidFile();
        await rename(temporary, file);
      } finally {
        try {
          if (await assertDirectory()) await rm(temporary, { force: true });
        } catch {
          /* Do not follow a replaced directory to clean up ciphertext. */
        }
      }
    },
    async clear() {
      if (!(await assertDirectory()) || !(await currentFile())) return;
      await rm(file);
    },
  };
}
