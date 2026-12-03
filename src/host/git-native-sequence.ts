import { t as gitMessage } from "../shared/i18n";
import {
  withNativeGitCompletion,
  deferNativeGitRecovery,
} from "./git-native-completion";
import { noSymlinks } from "./settings";
import { NativeGitPreflightRejection } from "./git-native-journal";
import { ByteCommandError, CommandExitError } from "./process";
import {
  inspectNativeRebasePlan,
  nativeMergeFootprint,
  nativeRebaseConflicts,
  mergeDeltaArgs,
  verifyNativeAutoMerge,
  verifyNativeConflictStages,
} from "./git-native-result-verifier";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { z } from "zod";
import type { ScopeRef } from "../shared/context";
import { scopeRefSchema } from "../shared/context";
import { gitRevisionSchema, gitFilePathSchema } from "../shared/git-workspace";
import {
  GitMergeSafety,
  GitMetadataLockCleanupError,
  auditMetadata,
  oid,
  stale,
  stat,
  type GitMergeContext,
  type State,
} from "./git-merge-safety";
import { nativeIntent } from "./git-native-context";
import { assertNativeGitState, type NativeGitState } from "./git-native-state";
import type { NativeGitRequest } from "./git-native-policy";
import { sanitizeRepositoryLog } from "./repository-actions";

const operation = z.enum(["rebase", "cherry-pick", "revert", "merge"]);
type Operation = z.infer<typeof operation>;
const requestSchema = z
  .object({
    scope: scopeRefSchema,
    operation: z.enum(["rebase", "cherry-pick", "revert"]),
    action: z.enum(["continue", "abort"]),
    revision: gitRevisionSchema,
  })
  .strict();
const objectId = z.string().regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/);
const startSchema = z.discriminatedUnion("operation", [
  z.object({ operation: z.literal("merge"), source: objectId }).strict(),
  z
    .object({
      operation: z.literal("rebase"),
      source: objectId,
      backend: z.enum(["merge", "apply"]),
    })
    .strict(),
  z
    .object({
      operation: z.literal("cherry-pick"),
      commits: z.array(objectId).min(1).max(256),
    })
    .strict(),
  z
    .object({
      operation: z.literal("revert"),
      commits: z.array(objectId).min(1).max(256),
    })
    .strict(),
]);
export type NativeSequenceStart = z.infer<typeof startSchema>;
export type NativeConflictGateStart = Extract<
  NativeSequenceStart,
  { operation: "merge" | "rebase" }
>;
const intentDetailsSchema = z.tuple([
  scopeRefSchema,
  startSchema,
  gitRevisionSchema,
  z
    .object({
      policy: z.literal("local-write"),
      command: operation,
      args: z.array(z.string().max(256)).max(256),
    })
    .strict(),
  z.literal("only-current-branch-and-protected-paths;no-hooks;no-publication"),
]);
function startCommand(start: NativeSequenceStart): NativeGitRequest {
  if (start.operation === "merge")
    return {
      policy: "local-write",
      command: "merge",
      args: [
        "--ff",
        "--commit",
        "--no-edit",
        "--no-squash",
        "--no-autostash",
        "--no-overwrite-ignore",
        "--no-verify-signatures",
        "--no-stat",
        "--strategy=ort",
        "--",
        start.source,
      ],
    };
  return start.operation === "rebase"
    ? {
        policy: "local-write",
        command: "rebase",
        args: [
          `--${start.backend}`,
          "--no-autostash",
          "--no-update-refs",
          "--no-fork-point",
          "--no-verify",
          start.source,
        ],
      }
    : {
        policy: "local-write",
        command: start.operation,
        args: [...start.commits],
      };
}

const external = () =>
  Error(
    gitMessage("gitHost.theDesktopJournalCannotVerifyTheOriginOfThe2"),
  );
const equal = (a: unknown, b: unknown) =>
  JSON.stringify(a) === JSON.stringify(b);
function entries(state: NativeGitState) {
  const result = new Map<string, string[]>();
  for (const row of new TextDecoder("utf-8", { fatal: true })
    .decode(Buffer.from(state.indexData, "base64"))
    .split("\0")
    .filter(Boolean)) {
    const m = /^(\d{6}) ([a-f0-9]{40}|[a-f0-9]{64}) ([0-3])\t(.+)$/s.exec(row);
    if (!m) throw stale();
    const name = gitFilePathSchema.parse(m[4]);
    result.set(name, [...(result.get(name) ?? []), m.slice(1, 4).join(" ")]);
  }
  return result;
}
const files = (s: NativeGitState) => new Map(s.files.map((f) => [f.path, f]));
const dataEqual = (
  a: NativeGitState["files"][number] | undefined,
  b: NativeGitState["files"][number] | undefined,
) => equal(a ?? null, b ?? null);
interface Ticket {
  scope: ScopeRef;
  operation: Operation;
  action: "start" | "continue" | "abort";
  token: string;
  intent: string;
  expires: number;
  paths: string[];
  original: string;
  branch: string;
  command: NativeGitRequest;
  start?: NativeSequenceStart;
  expectedConflicts?: string[];
  /** Only native merge has a single, knowable write footprint; replays retain
   * their conservative multi-step policy. Attribute files are read dependencies. */
  mergeScope?: {
    fastForward: boolean;
    destinations: string[];
    attributes: string[];
  };
}
/** Host-only sequencer handler. Native Git owns replay/author/message/backend.
 * A start is a fixed command with durable recovery BEFORE mutation. Follow-ups
 * require that receipt and an opaque control seal; no Git todo/patch parser,
 * temporary Git directory, manual index/ref publication or external adoption. */
export class NativeGitSequence extends GitMergeSafety {
  private tickets = new Map<string, Ticket>();
  constructor(
    private options: {
      context<T>(
        scope: ScopeRef,
        fn: (ctx: GitMergeContext) => Promise<T>,
      ): Promise<T>;
      now?: () => number;
      /** Nested handoffs must not extend the original confirmation deadline. */
      confirmationExpiresAt?: number;
    },
  ) {
    super();
  }
  private now() {
    return this.options.now?.() ?? Date.now();
  }
  private client(ctx: GitMergeContext, state: State, branch: string) {
    return ctx.native!.client([
      ...state.config,
      [`branch.${branch}.mergeOptions`, ""],
      ["merge.autoStash", "false"],
      ["rerere.enabled", "false"],
      ["rerere.autoupdate", "false"],
      ["rebase.autoStash", "false"],
      ["rebase.updateRefs", "false"],
      ["rebase.autoSquash", "false"],
      ["rebase.rebaseMerges", "false"],
      ["rebase.rescheduleFailedExec", "false"],
      ["rebase.instructionFormat", "%s"],
    ]);
  }
  private issue<T extends object = object>(ticket: Ticket, extra: T = {} as T) {
    for (const [key, value] of this.tickets)
      if (value.expires <= this.now()) this.tickets.delete(key);
    if (this.tickets.size >= 64)
      throw Error(gitMessage("gitHost.tooManyPendingGitPreviews"));
    const token = randomBytes(32).toString("hex");
    this.tickets.set(token, structuredClone(ticket));
    return {
      token,
      scope: ticket.scope,
      operation: ticket.operation,
      action: ticket.action,
      original: ticket.original,
      branch: ticket.branch,
      paths: ticket.paths,
      expiresAt: ticket.expires,
      requiresCommitWarning:
        ticket.operation === "revert" && ticket.action === "continue",
      ...extra,
    };
  }
  private async policy(ctx: GitMergeContext, state: State) {
    await auditMetadata(ctx.root);
    if (!ctx.native || !state.snapshot.head) throw external();
    if (
      (
        await this.git(ctx, [
          "config",
          "--type=bool",
          "--default=false",
          "--get",
          "commit.gpgsign",
        ])
      ).stdout.trim() === "true"
    )
      throw Error(
        gitMessage("gitHost.signingCommitsRequiresSeparateAuthorizationContinueInTerminal"),
      );
    // Rewriting notes would mutate refs outside the confirmed branch.
    // Signature verification may invoke an external signer not shown here.
    if (
      state.config.some(([key]) => /^notes\.rewriteref$/i.test(key)) ||
      (
        await this.git(ctx, [
          "config",
          "--type=bool",
          "--default=false",
          "--get",
          "merge.verifySignatures",
        ])
      ).stdout.trim() === "true"
    )
      throw Error(
        gitMessage("gitHost.rewritingNotesOrVerifyingSignaturesRequiresTerminal"),
      );
    if (state.config.some(([key]) => /^include(?:if\..*)?\.path$/i.test(key)))
      throw Error(
        gitMessage("gitHost.externalConfigurationIncludesAreNotAllowedDuringThisNative"),
      );
    if (
      state.config.some(([key]) =>
        /^(filter\..+\.(clean|smudge|process|required)|merge\..+\.driver)$/i.test(
          key,
        ),
      )
    )
      throw Error(
        gitMessage("gitHost.externalFiltersAndMergeDriversAreNotAllowedDuring"),
      );
    if (
      (await this.git(ctx, ["ls-files", "-v", "-z"])).stdout
        .split("\0")
        .some((s) => /^[a-z] |^S /.test(s))
    )
      throw Error(gitMessage("gitHost.theIndexHidesChangesTheOperationIsNotAllowed"));
    if (await stat(path.join(ctx.root, ".git/BISECT_START"))) throw external();
  }
  private async others(ctx: GitMergeContext) {
    return (await this.git(ctx, ["ls-files", "--others", "-z"])).stdout
      .split("\0")
      .filter(Boolean)
      .map((p) => gitFilePathSchema.parse(p));
  }
  private async mergeAttributeFiles(
    ctx: GitMergeContext,
    treePaths: Iterable<string>,
  ) {
    const attributes: string[] = [];
    for (const name of this.treeAttributePaths(treePaths)) {
      const file = path.join(ctx.root, name);
      try {
        await noSymlinks(file);
        if (await stat(file)) attributes.push(name);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOTDIR") throw error;
      }
    }
    return attributes;
  }
  private async mergeScope(
    ctx: GitMergeContext,
    state: State,
    head: string,
    source: string,
    envelope: Set<string>,
  ) {
    const attributes = await this.mergeAttributeFiles(ctx, envelope);
    let files: NativeGitState["files"] = [];
    if (attributes.length) {
      const guard = await this.nativeGuard(ctx, state, attributes, source);
      files = (await guard.capture()).files;
    }
    const footprint = await nativeMergeFootprint(
      await ctx.native!.client(state.config),
      head,
      source,
      files,
    );
    return { ...footprint, attributes };
  }
  private async refs(ctx: GitMergeContext, branch: string) {
    return (
      await this.git(ctx, [
        "for-each-ref",
        "--sort=refname",
        "--format=%(refname)%00%(objectname)%00%(symref)",
      ])
    ).stdout
      .split("\n")
      .filter((line) => line && line.split("\0")[0] !== `refs/heads/${branch}`);
  }
  private guard(
    ctx: GitMergeContext,
    state: State,
    paths: string[],
    original: string,
  ) {
    // Pin the policy domain to the original tree across detached HEAD/stops.
    // Current public index paths and external attribute sources are also sealed.
    return this.nativeGuard(
      ctx,
      { ...state, snapshot: { ...state.snapshot, head: original } },
      paths,
      original,
    );
  }
  private async protectEmptyParents(
    ctx: GitMergeContext,
    destinations: readonly string[],
    originalIndex: Map<string, string[]>,
  ) {
    // Git does not retain empty directories. Existing parents with no original
    // tracked descendants are user state, not disposable checkout directories.
    const trackedParents = new Set<string>();
    for (const p of originalIndex.keys()) {
      let parent = path.posix.dirname(p);
      while (parent !== ".") {
        trackedParents.add(parent);
        parent = path.posix.dirname(parent);
      }
    }
    const checkedParents = new Set<string>();
    for (const p of destinations) {
      let parent = path.posix.dirname(p);
      while (parent !== "." && !checkedParents.has(parent)) {
        checkedParents.add(parent);
        if (
          !trackedParents.has(parent) &&
          (await stat(path.join(ctx.root, parent)))?.isDirectory()
        )
          throw Error(
            gitMessage("gitHost.aDirectoryOccupiesAPathTheOperationWillNeed"),
          );
        parent = path.posix.dirname(parent);
      }
    }
  }
  /** Private admission for a separately confirmed Desktop/Goga handoff. Never
   * expose arbitrary argv, backend or object lists directly to the renderer. */
  async prepareStart(scope: ScopeRef, input: NativeSequenceStart) {
    const preview = await this.prepareStartWith(scope, input, false);
    if (!preview) throw stale();
    return preview;
  }
  private async prepareStartWith(
    scope: ScopeRef,
    input: NativeSequenceStart,
    onlyConflicts: boolean,
  ) {
    scope = scopeRefSchema.parse(scope);
    const start = startSchema.parse(input);
    return this.options.context(scope, async (ctx) => {
      const state = await this.capture(ctx, scope);
      if (!ctx.native) throw external();
      await ctx.native.journal.assertAdmission(
        ctx.root,
        await ctx.native.owner(),
      );
      const dirty = state.snapshot.files.some((f) => f.kind !== "untracked");
      const requiresClean = () =>
        Error(
          gitMessage("gitHost.startingThisOperationRequiresCleanTrackedFilesAndA"),
        );
      if (
        state.snapshot.operation !== "none" ||
        !state.snapshot.branch ||
        (typeof scope !== "string" && state.snapshot.branch !== scope.branch)
      )
        throw requiresClean();
      const head = oid(state.snapshot.head!),
        branch = state.snapshot.branch;
      const verifyRead = async () => {
        if ((await this.capture(ctx, scope)).fingerprint !== state.fingerprint)
          throw stale();
      };
      if (onlyConflicts && "source" in start) {
        // A contained source or fast-forward never has a content conflict.
        // In particular, do not require a clean worktree merely to publish
        // commits whose incoming source is already included.
        const ancestor = async (a: string, b: string) => {
          try {
            await this.git(ctx, ["merge-base", "--is-ancestor", a, b]);
            return true;
          } catch (error) {
            if (error instanceof CommandExitError && error.exitCode === 1)
              return false;
            throw error;
          }
        };
        if (
          (await this.git(ctx, ["cat-file", "-t", start.source])).stdout.trim() !==
          "commit"
        )
          throw stale();
        if (await ancestor(start.source, head) || await ancestor(head, start.source)) {
          await verifyRead();
          return null;
        }
      }
      await this.policy(ctx, state);
      if (dirty && (!onlyConflicts || start.operation !== "merge"))
        throw requiresClean();
      let commits: string[];
      if (start.operation === "merge") {
        if (
          (
            await this.git(ctx, ["cat-file", "-t", start.source])
          ).stdout.trim() !== "commit"
        )
          throw stale();
        commits = [];
      } else if (start.operation === "rebase") {
        if (
          (
            await this.git(ctx, ["cat-file", "-t", start.source])
          ).stdout.trim() !== "commit"
        )
          throw stale();
        commits = (
          await this.git(ctx, [
            "rev-list",
            "--reverse",
            `${start.source}..${head}`,
          ])
        ).stdout
          .trim()
          .split("\n")
          .filter(Boolean)
          .map(oid);
      } else commits = start.commits;
      if (commits.length > 256)
        throw Error(gitMessage("gitHost.theSequenceExceedsTheSafeVerificationLimit"));
      const trees = new Set([
        head,
        ...("source" in start ? [start.source] : []),
        ...commits,
      ]);
      for (const commit of commits) {
        const parents = (
          await this.git(ctx, ["rev-list", "--parents", "-n", "1", commit])
        ).stdout
          .trim()
          .split(" ");
        if (parents.length > 2)
          throw Error(
            gitMessage("gitHost.mergeCommitsRequireAMainlineSelectionUseTerminal"),
          );
        parents.slice(1).forEach((v) => trees.add(oid(v)));
      }
      await this.assertNoGitlinks(ctx, [...trees]);
      const envelope = new Set<string>();
      for (const tree of trees)
        for (const p of await this.treePaths(ctx, tree)) envelope.add(p);
      // Preserve the existing bounded rebase admission; do not promise support
      // for attributes/filter transitions merely because native Git is used.
      if (
        [...envelope].some(
          (p) => path.posix.basename(p).toLowerCase() === ".gitattributes",
        )
      )
        throw Error(
          gitMessage("gitHost.thisSequenceChangesGitattributesUseTerminal"),
        );
      // Validate every source-tree prefix, not only paths already materialized
      // on this volume. Native checkout must not collapse case/Unicode aliases.
      const portable = (p: string) => p.normalize("NFC").toLowerCase();
      const spellings = new Map<string, string>();
      const fileNames = new Set([...envelope].map(portable));
      for (const p of envelope) {
        let prefix = p;
        while (prefix !== ".") {
          const key = portable(prefix),
            previous = spellings.get(key);
          if (previous !== undefined && previous !== prefix)
            throw Error(
              gitMessage("gitHost.ambiguousFileOrDirectoryNamesRequireTerminal"),
            );
          spellings.set(key, prefix);
          const parent = path.posix.dirname(prefix);
          if (fileNames.has(portable(parent)))
            throw Error(
              gitMessage("gitHost.replacingAFileWithADirectoryInThisSequence"),
            );
          prefix = parent;
        }
      }
      const mergeScope =
        start.operation === "merge"
          ? await this.mergeScope(ctx, state, head, start.source, envelope)
          : undefined;
      if (onlyConflicts && mergeScope?.conflicts.length === 0) {
        await verifyRead();
        return null;
      }
      if (dirty) throw requiresClean();
      const destinations = mergeScope
        ? new Set(mergeScope.destinations)
        : envelope;
      const untracked = mergeScope
        ? mergeScope.attributes
        : await this.others(ctx);
      if (!mergeScope) {
        for (const p of untracked)
          if (
            [...envelope].some(
              (q) => q === p || q.startsWith(p + "/") || p.startsWith(q + "/"),
            )
          )
            throw Error(
              gitMessage(
                "gitHost.anUntrackedOrIgnoredFileOccupiesAnOperationPath",
              ),
            );
      } else {
        const current = new Set(await this.indexPaths(ctx));
        await this.checkMergeDestinations(ctx, {
          current,
          tracked: current,
          incoming: [...destinations],
        });
      }
      const paths = [...new Set([...destinations, ...untracked])].sort();
      const guard =
          start.operation === "merge"
            ? await this.nativeGuard(ctx, state, paths, start.source)
            : await this.guard(ctx, state, paths, head),
        snapshot = await guard.capture();
      const originalIndex = entries(snapshot),
        protectedFiles = files(snapshot);
      // Probe the destination itself, not only string equality with ls-files.
      // On case-insensitive filesystems an ignored `name` also occupies `NAME`.
      for (const p of destinations)
        if (!originalIndex.has(p) && protectedFiles.get(p)?.data !== null)
          throw Error(
            gitMessage("gitHost.anUntrackedOrIgnoredFileOccupiesAPathThe"),
          );
      await this.protectEmptyParents(ctx, [...destinations], originalIndex);
      if ((await this.capture(ctx, scope)).fingerprint !== state.fingerprint)
        throw stale();
      const command = startCommand(start);
      let expectedConflicts: string[] | undefined;
      if (onlyConflicts) {
        if (mergeScope) expectedConflicts = mergeScope.conflicts;
        else {
          if (start.operation !== "rebase" || command.policy !== "local-write" ||
              command.command !== "rebase" || !command.args) throw stale();
          expectedConflicts = await nativeRebaseConflicts(
            await this.client(ctx, state, branch), head, command.args, snapshot.files,
          );
        }
        // Bind the isolated calculation to the exact sealed live state. A
        // no-conflict result must never authorize a write or register a ticket.
        assertNativeGitState(snapshot, await guard.capture());
        if (!expectedConflicts.length) return null;
      }
      const details = intentDetailsSchema.parse([
        scope,
        start,
        snapshot.revision,
        command,
        "only-current-branch-and-protected-paths;no-hooks;no-publication",
      ]);
      const intent = nativeIntent(details);
      return this.issue({
        scope,
        operation: start.operation,
        action: "start",
        token: guard.journal.prepare(
          start.operation,
          snapshot,
          intent,
          JSON.stringify(details),
        ),
        intent,
        expires: Math.min(
          this.now() + 300000,
          this.options.confirmationExpiresAt ?? Infinity,
        ),
        paths,
        original: head,
        branch,
        command,
        start,
        mergeScope,
        expectedConflicts,
      });
    });
  }
  /** A user-issued topic action may stop in a real Git conflict. Run the
   * isolated witness first; only a witnessed stop permits the live command. */
  async leaveIfConflicting(
    scope: ScopeRef,
    start: NativeConflictGateStart,
    verify?: () => Promise<void>,
  ): Promise<
    | { outcome: "clean" }
    | { outcome: "conflicts"; conflicts: string[]; log: string }
    | { outcome: "blocked"; log: string }
  > {
    scope = scopeRefSchema.parse(scope);
    if (start.operation !== "merge" && start.operation !== "rebase")
      throw stale();
    const result = await withNativeGitCompletion(() =>
      this.options.context(scope, async (ctx) => {
        if (!equal(scopeRefSchema.parse(ctx.scope), scope)) throw stale();
        // Keep one owner lease around the witness, write and verification.
        // The ordinary sequencer remains responsible for journal admission.
        const engine = new NativeGitSequence({
          ...this.options,
          context: async (_scope, action) => action(ctx),
        });
        const preview = await engine.prepareStartWith(scope, start, true);
        if (!preview) {
          await ctx.verify();
          return { outcome: "clean" as const, log: "" };
        }
        return engine.executeInCompletion(preview.token, verify);
      }),
    );
    if (result.outcome === "clean") return { outcome: "clean" };
    if (
      result.outcome === "conflicts" &&
      "conflicts" in result &&
      !result.lockRetained
    )
      return { outcome: "conflicts", conflicts: result.conflicts, log: result.log };
    return { outcome: "blocked", log: result.log };
  }
  private async admit(
    ctx: GitMergeContext,
    state: State,
    op: Operation,
    action: "continue" | "abort",
  ) {
    await this.policy(ctx, state);
    if (state.snapshot.operation !== op) throw external();
    const probe = await this.nativeGuard(ctx, state, []),
      observed = await probe.capture();
    const record = await probe.journal.inspect(observed);
    if (
      !record ||
      record.operation !== op ||
      !["conflicts", "stopped"].includes(record.state) ||
      !record.controlMatches ||
      !record.recovery ||
      !record.checkpoint ||
      !record.result?.processSettled ||
      (record.state === "stopped" && action !== "abort") ||
      !record.recovery.headRef?.startsWith("refs/heads/")
    )
      throw external();
    // Only our own durable command descriptor grants continuation. Old/external
    // markers and an error from Goga cannot manufacture this receipt.
    const details = intentDetailsSchema.safeParse(
      record.intentDetails ? JSON.parse(record.intentDetails) : null,
    );
    if (
      !details.success ||
      !equal(details.data[0], ctx.scope) ||
      details.data[1].operation !== op ||
      details.data[2] !== record.baselineRevision ||
      !equal(details.data[3], startCommand(details.data[1]))
    )
      throw external();
    const original = oid(record.recovery.head!),
      branch = record.recovery.headRef.slice(11);
    if (typeof ctx.scope !== "string" && branch !== ctx.scope.branch)
      throw external();
    if (op !== "rebase" && state.snapshot.branch !== branch) throw external();
    if (op === "rebase" && state.snapshot.branch !== null) throw external();
    const paths = [
      ...new Set([
        ...record.recovery.files.map((f) => f.path),
        ...record.checkpoint.files.map((f) => f.path),
        ...(await this.others(ctx)),
      ]),
    ].sort();
    const guard = await this.guard(ctx, state, paths, original),
      current = await guard.capture();
    if (
      current.policyFingerprint !== record.recovery.policyFingerprint ||
      current.head !== record.checkpoint.head ||
      current.headRef !== record.checkpoint.headRef ||
      current.refs !== record.checkpoint.refs
    )
      throw external();
    const beforeIndex = entries(record.checkpoint),
      nowIndex = entries(current),
      conflicts = new Set(record.result.conflicts);
    for (const p of new Set([...beforeIndex.keys(), ...nowIndex.keys()]))
      if (!equal(beforeIndex.get(p), nowIndex.get(p)) && !conflicts.has(p))
        throw Error(
          gitMessage("gitHost.unrelatedStagedChangesDoNotBelongToTheOriginal2"),
        );
    const previous = files(record.checkpoint),
      actual = files(current),
      originalFiles = files(record.recovery);
    for (const p of beforeIndex.keys())
      if (!conflicts.has(p) && !dataEqual(previous.get(p), actual.get(p)))
        throw Error(
          gitMessage("gitHost.saveUnrelatedWorkingChangesBeforeContinuingOrAborting"),
        );
    // Conflict text/staging may be a user resolution; permission changes are
    // independent edits and must not be discarded by a native checkout/abort.
    // Only an explicitly saved Desktop side resolution may authorize its mode.
    for (const p of conflicts) {
      const before = previous.get(p),
        now = actual.get(p);
      if (
        before?.mode != null &&
        now?.mode != null &&
        before.mode !== now.mode &&
        !record.resolvedModes?.some((f) => f.path === p && f.mode === now.mode)
      )
        throw Error(
          gitMessage("gitHost.thePermissionsOfTheConflictedFileChangedPreserveThem"),
        );
    }
    const originalIndex = entries(record.recovery);
    for (const f of record.recovery.files)
      if (
        !nowIndex.has(f.path) &&
        actual.get(f.path)?.data !== null &&
        (originalIndex.has(f.path) || f.data === null)
      )
        throw Error(gitMessage("gitHost.anUntrackedFileOccupiesAPathTheOperationWill"));
    if (
      action === "continue" &&
      state.snapshot.files.some((f) => f.kind === "conflict")
    )
      throw Error(gitMessage("gitHost.resolveAllConflictsFirst"));
    return {
      guard,
      current,
      record,
      original,
      branch,
      paths,
      start: details.data[1],
    };
  }
  async prepare(input: z.infer<typeof requestSchema>) {
    const request = requestSchema.parse(input);
    return this.options.context(request.scope, async (ctx) => {
      const state = await this.capture(ctx, request.scope);
      if (state.snapshot.revision !== request.revision) throw stale();
      const ready = await this.admit(
        ctx,
        state,
        request.operation,
        request.action,
      );
      const intent = nativeIntent([request, ready.current.revision]);
      return this.issue(
        {
          scope: request.scope,
          operation: request.operation,
          action: request.action,
          intent,
          token: await ready.guard.journal.prepareFollowup(
            request.operation,
            ready.current,
            intent,
          ),
          expires: this.now() + 300000,
          paths: ready.paths,
          original: ready.original,
          branch: ready.branch,
          command: {
            policy: "local-write",
            command: request.operation,
            args: [`--${request.action}`],
          },
        },
        {
          root: ctx.root,
          head: state.snapshot.head!,
          current:
            request.operation === "rebase"
              ? state.snapshot.head!
              : oid(
                  (
                    await this.git(ctx, [
                      "rev-parse",
                      "--verify",
                      `${request.operation === "revert" ? "REVERT_HEAD" : "CHERRY_PICK_HEAD"}^{commit}`,
                    ])
                  ).stdout.trim(),
                ),
          paths: ready.record.result!.conflicts,
          discardedResolutionPaths:
            request.action === "abort" ? ready.record.result!.conflicts : [],
          backend:
            request.operation === "rebase"
              ? (await stat(path.join(ctx.root, ".git/rebase-apply")))
                ? "apply"
                : "merge"
              : undefined,
        },
      );
    });
  }
  async execute(input: string) {
    return withNativeGitCompletion(() => this.executeInCompletion(input));
  }
  private async executeInCompletion(
    input: string,
    verifySource?: () => Promise<void>,
  ) {
    const token = z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(input),
      ticket = this.tickets.get(token);
    this.tickets.delete(token);
    if (!ticket || ticket.expires <= this.now()) throw stale();
    return this.options.context(ticket.scope, async (ctx) => {
      const state = await this.capture(ctx, ticket.scope);
      await this.policy(ctx, state);
      const ready =
        ticket.action === "start"
          ? null
          : await this.admit(ctx, state, ticket.operation, ticket.action);
      if (ready && !equal(ready.paths, ticket.paths)) throw stale();
      const guard =
        ticket.start?.operation === "merge"
          ? await this.nativeGuard(
              ctx,
              state,
              ticket.paths,
              ticket.start.source,
            )
          : await this.guard(ctx, state, ticket.paths, ticket.original);
      const baseline = ready?.record.recovery;
      const othersBefore =
          ticket.mergeScope?.attributes ?? (await this.others(ctx)),
        refsBefore = await this.refs(ctx, ticket.branch);
      if (othersBefore.some((p) => !ticket.paths.includes(p))) throw stale();
      const lines: string[] = [];
      const client = await this.client(ctx, state, ticket.branch);
      const origin = ticket.start ?? ready?.start;
      let validatedControls: string | undefined,
        expectedMergeTree: string | undefined;
      let cleanup: GitMetadataLockCleanupError | undefined;
      const result = await guard.journal.execute({
        deferRecoveryCleanup: deferNativeGitRecovery,
        token: ticket.token,
        operation: ticket.operation,
        intentFingerprint: ticket.intent,
        capture: guard.capture,
        run: (confirmed) =>
          this.withMetadataLock(ctx, "config.lock", async () => {
            await ctx.verify();
            if (ticket.expires <= this.now())
              throw Error(
                gitMessage("gitHost.confirmationExpiredAfterTheOperationIntentWasRecordedThe"),
              );
            if (ticket.start?.operation === "merge") {
              // Native merge-tree's destination discovery occurs AFTER durable
              // intent, and never supplies a hand-written index or ref result.
              try {
                const destinations = await this.protectMergeDestinations(
                  ctx, state, ticket.start.source, client,
                );
                if (
                  ticket.expectedConflicts &&
                  !equal([...destinations.conflicts].sort(), ticket.expectedConflicts)
                )
                  throw stale();
                expectedMergeTree = destinations.tree;
                // Bind the planned recovery files to the actual native result, including
                // conflicts created by a directory rename. Never write an unsealed path.
                const affected = new Set(ticket.mergeScope!.destinations);
                const diff = (
                  await this.git(ctx, [
                    "diff",
                    ...mergeDeltaArgs(ticket.original, destinations.tree),
                  ])
                ).stdout;
                for (const p of [
                  ...diff.split("\0").filter(Boolean),
                  ...destinations.conflicts,
                ])
                  if (!affected.has(gitFilePathSchema.parse(p))) throw stale();
                await this.checkMergeDestinations(ctx, {
                  ...destinations,
                  tracked: new Set([
                    ...destinations.current,
                    ...(await this.indexPaths(ctx)),
                  ]),
                });
              } catch (error) {
                if (error instanceof ByteCommandError) throw error;
                const message =
                  error instanceof Error
                    ? error.message
                    : gitMessage("gitHost.preMergeChecksFailed");
                lines.push(message);
                throw new NativeGitPreflightRejection(message);
              }
            }
            // Re-check the public plan inside the confirmed operation, never
            // inside read-only prepare. The previous durable seal is still required.
            if (
              ticket.action === "continue" &&
              origin?.operation === "rebase" &&
              origin.backend === "merge"
            )
              await inspectNativeRebasePlan(
                client,
                ctx.root,
                origin.source,
                ticket.original,
              );
            // All awaited admission/plan checks above may yield to a writer.
            // Compare with the journal's confirmed snapshot once more at the
            // final native boundary, including user bytes and opaque controls.
            if (ticket.action === "start") {
              const originalIndex = entries(confirmed);
              await this.protectEmptyParents(
                ctx,
                confirmed.files
                  .filter((f) => originalIndex.has(f.path) || f.data === null)
                  .map((f) => f.path),
                originalIndex,
              );
            }
            if (verifySource) {
              try {
                await verifySource();
              } catch (error) {
                if (error instanceof ByteCommandError) throw error;
                const message = error instanceof Error
                  ? error.message
                  : gitMessage("gitHost.preMergeChecksFailed");
                lines.push(message);
                throw new NativeGitPreflightRejection(message);
              }
            }
            assertNativeGitState(confirmed, await guard.capture());
            if (ticket.expires <= this.now()) throw stale();
            const out = await client.run(ticket.command);
            lines.push(
              out.stdout.toString("utf8"),
              out.stderr.toString("utf8"),
            );
            return out;
          }).catch((error) => {
            if (error instanceof GitMetadataLockCleanupError) cleanup = error;
            throw error;
          }),
        afterSettled: async (command) => {
          if (
            command.exitCode === 1 &&
            ticket.action !== "abort" &&
            origin?.operation === "rebase" &&
            origin.backend === "merge" &&
            (await ctx.snapshot()).operation === "rebase"
          )
            validatedControls = await inspectNativeRebasePlan(
              client,
              ctx.root,
              origin.source,
              ticket.original,
            );
        },
        verify: async (before, after, command) => {
          if (
            validatedControls &&
            after.controlFingerprint !== validatedControls
          )
            throw stale();
          const actual = await ctx.snapshot();
          if (!equal(refsBefore, await this.refs(ctx, ticket.branch)))
            throw stale();
          const beforeFiles = files(before),
            afterFiles = files(after);
          for (const p of othersBefore)
            if (!dataEqual(beforeFiles.get(p), afterFiles.get(p)))
              throw stale();
          if (ticket.mergeScope) {
            const affected = new Set(ticket.mergeScope.destinations);
            const baselineIndex = entries(before),
              observedIndex = entries(after);
            for (const p of new Set([
              ...baselineIndex.keys(),
              ...observedIndex.keys(),
            ]))
              if (
                !affected.has(p) &&
                !equal(baselineIndex.get(p), observedIndex.get(p))
              )
                throw stale();
          } else if (
            [...entries(after).keys()].some((p) => !ticket.paths.includes(p))
          )
            throw stale();
          // A public workspace classification is not sufficient evidence that
          // no second operation appeared after the child settled. Keep foreign
          // markers intact, retain recovery, and refuse to certify the result.
          for (const [marker, owner] of [
            ["MERGE_HEAD", "merge"],
            ["CHERRY_PICK_HEAD", "cherry-pick"],
            ["REVERT_HEAD", "revert"],
            ["rebase-merge", "rebase"],
            ["rebase-apply", "rebase"],
            ["BISECT_START", "unsupported"],
          ] as const)
            if (await stat(path.join(ctx.root, ".git", marker))) {
              if (owner !== ticket.operation || actual.operation !== owner)
                throw stale();
              if (
                marker === "rebase-merge" &&
                (await stat(path.join(ctx.root, ".git/rebase-apply")))
              )
                throw stale();
            }
          if (
            (await stat(path.join(ctx.root, ".git/sequencer"))) &&
            !["cherry-pick", "revert"].includes(actual.operation)
          )
            throw stale();
          const conflicts = actual.files
            .filter((f) => f.kind === "conflict")
            .map((f) => f.path);
          if (
            ticket.expectedConflicts &&
            !equal([...conflicts].sort(), ticket.expectedConflicts)
          )
            throw stale();
          if (
            command.exitCode !== 0 &&
            actual.operation === ticket.operation &&
            conflicts.length
          ) {
            if (ticket.action === "abort") throw stale();
            if (
              ticket.operation === "rebase"
                ? after.headRef !== null
                : after.headRef !== `refs/heads/${ticket.branch}`
            )
              throw stale();
            if (
              actual.files.some(
                (f) =>
                  f.kind !== "conflict" &&
                  f.kind !== "untracked" &&
                  ![".", " "].includes(f.worktreeStatus),
              )
            )
              throw stale();
            // Git diff honors these flags. Recheck after the native child so
            // an external writer cannot hide edits from the result witness.
            if (
              (await this.git(ctx, ["ls-files", "-v", "-z"])).stdout
                .split("\0")
                .some((row) => /^[a-z] |^S /.test(row))
            )
              throw stale();
            if (!origin) throw stale();
            if (
              origin.operation === "merge" &&
              (
                await this.git(ctx, [
                  "rev-parse",
                  "--verify",
                  "MERGE_HEAD^{commit}",
                ])
              ).stdout.trim() !== origin.source
            )
              throw stale();
            const independentConflicts = await verifyNativeConflictStages(
              client,
              after,
              before,
              origin,
              ticket.original,
              othersBefore,
            );
            if (!equal([...conflicts].sort(), independentConflicts))
              throw stale();
            const witnessed = await verifyNativeAutoMerge(
              client,
              after,
              independentConflicts,
            );
            if (
              !witnessed &&
              !(origin?.operation === "rebase" && origin.backend === "apply")
            )
              throw stale();
            // Public result probes must describe this exact checkpoint. Do not
            // certify bytes or controls changed while Git's witness was read.
            assertNativeGitState(after, await guard.capture());
            return {
              outcome: "conflicts",
              afterHead: after.head,
              conflicts,
              verifiedUnrelatedData: true,
            };
          }
          // A managed empty resolution may stop native Git without changing
          // any public/user/control state. Preserve only explicit abort authority;
          // never skip it, call it completed, or adopt changed opaque controls.
          if (
            ticket.action === "continue" &&
            command.exitCode === 1 &&
            command.signal === null &&
            actual.operation === ticket.operation &&
            conflicts.length === 0 &&
            equal(before, after)
          )
            return {
              outcome: "stopped",
              afterHead: after.head,
              conflicts: [],
              verifiedUnrelatedData: true,
            };
          if (
            command.exitCode !== 0 &&
            actual.operation === "none" &&
            equal(before, after)
          )
            return {
              outcome: "rejected",
              afterHead: after.head,
              conflicts: [],
              verifiedUnrelatedData: true,
            };
          if (
            command.exitCode !== 0 ||
            actual.operation !== "none" ||
            conflicts.length ||
            after.headRef !== `refs/heads/${ticket.branch}`
          )
            throw stale();
          if (ticket.action === "abort") {
            if (
              !baseline ||
              after.head !== baseline.head ||
              after.index !== baseline.index
            )
              throw stale();
            const originalIndex = entries(baseline);
            for (const f of baseline.files)
              if (
                (originalIndex.has(f.path) || f.data === null) &&
                !dataEqual(f, afterFiles.get(f.path))
              )
                throw stale();
          } else if (actual.files.some((f) => f.kind !== "untracked"))
            throw stale();
          if (ticket.start?.operation === "merge" && ticket.mergeScope) {
            // A clean tree alone is not evidence that the requested commits
            // were joined: a terminal can move the branch to a different commit.
            if (!after.head || !expectedMergeTree) throw stale();
            const [tree, parents] = (
              await this.git(ctx, [
                "show",
                "-s",
                "--no-show-signature",
                "--format=%T%x00%P",
                after.head,
                "--",
              ])
            ).stdout
              .trimEnd()
              .split("\0");
            if (tree !== expectedMergeTree) throw stale();
            if (ticket.mergeScope.fastForward) {
              if (after.head !== ticket.start.source) throw stale();
            } else if (after.head === ticket.original) {
              await this.git(ctx, [
                "merge-base",
                "--is-ancestor",
                ticket.start.source,
                ticket.original,
              ]);
            } else if (parents !== `${ticket.original} ${ticket.start.source}`)
              throw stale();
          }
          return {
            outcome: "completed",
            afterHead: after.head,
            conflicts: [],
            verifiedUnrelatedData: true,
          };
        },
      });
      return {
        ...result,
        lockRetained: !!cleanup && (cleanup.retained || cleanup.unchecked),
        retainedLocks: cleanup?.retained ? [cleanup.lock] : [],
        uncheckedLocks: cleanup?.unchecked ? [cleanup.lock] : [],
        log: (ctx.sanitizeDiagnostics ?? sanitizeRepositoryLog)(
          [...lines, ...(cleanup ? [cleanup.message] : [])].join("\n"),
        ),
      };
    });
  }
}
