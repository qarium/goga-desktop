import { t as gitMessage } from "../shared/i18n";
import {
  withNativeGitCompletion,
  deferNativeGitRecovery,
} from "./git-native-completion";
import { NativeGitPreflightRejection } from "./git-native-journal";
import { NativeGitMergeOperations } from "./git-native-merge";
import { nativeIntent } from "./git-native-context";
import { randomBytes } from "node:crypto";
import path from "node:path";
import * as fs from "node:fs/promises";
import os from "node:os";
import { regular } from "./git-conflict-state";
import { gitFilePathSchema } from "../shared/git-workspace";
import {
  gitBranchProjectSchema,
  gitBranchRequestSchema,
  gitBranchTokenSchema,
  type GitBranchInventory,
  type GitBranchPreview,
  type GitBranchRequest,
  type GitBranchResult,
} from "../shared/git-branches";
import {
  GitMergeSafety,
  type GitMergeContext,
  type State,
  stale,
  oid,
  stat,
  auditMetadata,
  mixedOperations,
  belongsToBranchConfig,
} from "./git-merge-safety";
import { sanitizeRepositoryLog } from "./repository-actions";
import { noSymlinks } from "./settings";
import { ByteCommandError, CommandExitError } from "./process";
export interface GitBranchContext extends GitMergeContext {
  scope: string;
  /** Host-bound online capability, used exclusively for an explicit fetch. */
  remoteGit(args: string[]): Promise<{ stdout: string; stderr: string }>;
}
interface Plan {
  preview: GitBranchPreview;
  request: GitBranchRequest;
  state: State;
  ownerKey: string;
  mergeToken?: string;
  attributes?: string;
  native?: { token: string; intent: string; paths: string[] };
  remote?: {
    name: string;
    endpoint: string;
    source: string;
    destination: string;
    force: boolean;
  };
}
export class GitBranchActions extends GitMergeSafety {
  private tickets = new Map<string, Plan>();
  private nativeMerges: NativeGitMergeOperations;
  constructor(
    private readonly options: {
      context: <T>(
        projectId: string,
        fn: (ctx: GitBranchContext) => Promise<T>,
      ) => Promise<T>;
      now?: () => number;
    },
  ) {
    super();
    this.nativeMerges = new NativeGitMergeOperations({
      context: (scope, action) => {
        if (typeof scope !== "string") throw stale();
        return this.options.context(scope, action);
      },
      now: options.now,
    });
  }
  private now() {
    return this.options.now?.() ?? Date.now();
  }
  async inventory(input: string): Promise<GitBranchInventory> {
    const projectId = gitBranchProjectSchema.parse(input);
    return this.options.context(
      projectId,
      async (ctx) => (await this.capture(ctx, projectId)).inventory,
    );
  }
  private async remote(
    ctx: GitBranchContext,
    state: State,
    name: string,
    source = "refs/heads/*",
  ): Promise<NonNullable<Plan["remote"]>> {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(name) || name === ".")
      throw Error(gitMessage("gitHost.upstreamRemoteIsMissingOrAmbiguous"));
    const prefix = `remote.${name}.`,
      entries = state.config.filter(([key]) => key.startsWith(prefix));
    if (
      !entries.length ||
      entries.some(
        ([key]) =>
          !["url", "pushurl", "fetch"].includes(key.slice(prefix.length)),
      )
    )
      throw Error(
        gitMessage("gitHost.theRemoteContainsUnsupportedOrUnsafeSettings"),
      );
    const get = (key: string) =>
      entries.filter(([k]) => k === prefix + key).map(([, v]) => v);
    if (
      get("url").length !== 1 ||
      get("fetch").length !== 1 ||
      get("pushurl").length > 1
    )
      throw Error(gitMessage("gitHost.theRemoteOrRefspecIsAmbiguous"));
    // Do not infer custom mappings from an apparently familiar short name.
    if (
      ![
        `+refs/heads/*:refs/remotes/${name}/*`,
        `refs/heads/*:refs/remotes/${name}/*`,
      ].includes(get("fetch")[0])
    )
      throw Error(gitMessage("gitHost.unsupportedOrAmbiguousRemoteRefspec"));
    const endpoint = (
      await this.git(ctx, ["remote", "get-url", "--all", name])
    ).stdout.trim();
    if (
      !endpoint ||
      endpoint.startsWith("-") ||
      /[\x00-\x20\x7f]/.test(endpoint) ||
      endpoint.includes("::")
    )
      throw Error(gitMessage("gitHost.theRemoteContainsAnInvalidAddress"));
    const url = /^(https|ssh):\/\//.test(endpoint),
      scp = /^(?:[A-Za-z0-9._-]+@)?[A-Za-z0-9.-]+:[^/].+/.test(endpoint),
      local = path.isAbsolute(endpoint);
    if (!url && !scp && !local)
      throw Error(
        gitMessage("gitHost.onlyHttpsSshAndAbsoluteLocalRemotePathsAre"),
      );
    if (local) await noSymlinks(endpoint);
    if (
      state.config.some(([key]) =>
        /^(core\.(sshcommand|gitproxy)|remote\..+\.(uploadpack|proxy)|url\..+\.(insteadof|pushinsteadof))$/i.test(
          key,
        ),
      )
    )
      throw Error(
        gitMessage("gitHost.externalTransportHelpersAndRemoteRedirectsAreNotSupported"),
      );
    if (!source.startsWith("refs/heads/"))
      throw Error(gitMessage("gitHost.theUpstreamMustUnambiguouslyIdentifyABranchUnderRefs"));
    if (source !== "refs/heads/*")
      await this.git(ctx, ["check-ref-format", source]);
    return {
      name,
      endpoint,
      source,
      force: get("fetch")[0].startsWith("+"),
      destination: `refs/remotes/${name}/${source.slice(11)}`,
    };
  }
  private async isAncestor(
    ctx: GitBranchContext,
    ancestor: string,
    descendant: string,
  ): Promise<boolean> {
    try {
      await this.git(ctx, [
        "merge-base",
        "--is-ancestor",
        oid(ancestor),
        oid(descendant),
      ]);
      return true;
    } catch (error) {
      if (error instanceof CommandExitError && error.exitCode === 1)
        return false;
      throw error;
    }
  }
  private async validate(
    ctx: GitBranchContext,
    request: GitBranchRequest,
    state: State,
    configLocked = false,
  ): Promise<Omit<Plan, "ownerKey" | "state" | "request">> {
    const s = state.snapshot;
    const merging =
      request.action === "merge" || request.action === "abort-merge";
    if (
      request.action !== "abort-merge" &&
      request.action !== "delete-local" &&
      (s.operation !== "none" || s.files.some((f) => f.kind === "conflict"))
    )
      throw Error(
        gitMessage("gitHost.finishTheCurrentGitOperationAndResolveConflictsFirst"),
      );
    await auditMetadata(ctx.root);
    if (
      request.action === "merge" &&
      s.files.some((f) => ![".", " ", "?"].includes(f.indexStatus))
    )
      throw Error(
        gitMessage("gitHost.unstageUnrelatedChangesBeforeMergingSoTheyDoNot"),
      );
    if (merging) {
      if (!s.branch || !s.head)
        throw Error(
          gitMessage("gitHost.mergingRequiresACheckedOutLocalBranchWithA"),
        );
      if (
        state.worktrees
          .split("\0")
          .filter((row) => row === `branch refs/heads/${s.branch}`).length !== 1
      )
        throw Error(gitMessage("gitHost.theCurrentBranchIsAlreadyCheckedOutInAnother"));
      // REBASE_HEAD may survive a completed native rebase; it is sealed as
      // metadata, but is not proof of a running sequencer on its own.
      for (const name of [
        ...mixedOperations.filter((n) => n !== "REBASE_HEAD"),
        "MERGE_AUTOSTASH",
      ])
        if (await stat(path.join(ctx.root, ".git", name)))
          throw Error(
            gitMessage("gitHost.cannotMergeSafelyDuringAMixedGitOperationOr"),
          );
      if (state.config.some(([key]) => /^merge\..+\.driver$/i.test(key)))
        throw Error(gitMessage("gitHost.externalMergeDriversAreNotSupportedYet"));
      if (request.action === "abort-merge") {
        if (!ctx.privateGit)
          throw Error(
            gitMessage("gitHost.theExecutorCannotUseAPrivateIndexToAbort"),
          );
        await this.mergeState(ctx, state);
      }
    }
    for (const name of [
      "index.lock",
      "HEAD.lock",
      ...(configLocked ? [] : ["config.lock"]),
      "packed-refs.lock",
    ])
      if (await stat(path.join(ctx.root, ".git", name)))
        throw Error(gitMessage("gitHost.anotherGitOperationIsUsingTheRepository"));
    const switches =
      request.action === "switch-local" ||
      request.action === "switch-remote" ||
      (request.action === "create" && request.switch);
    if (switches && state.inventory.dirty)
      throw Error(
        gitMessage("gitHost.switchingRequiresACleanWorkingTreeSaveAllChanges"),
      );
    if (
      (switches || request.action === "pull" || merging) &&
      state.config.some(([key]) =>
        /^filter\..+\.(clean|smudge|process|required)$/i.test(key),
      )
    )
      throw Error(
        gitMessage("gitHost.switchPullAndMergeDoNotYetSupportExternal"),
      );
    if (switches || request.action === "pull" || merging) {
      const flags = (await this.git(ctx, ["ls-files", "-v", "-z"])).stdout;
      if (
        flags
          .split("\0")
          .some((row) => row && (/^[a-z] /.test(row) || row.startsWith("S ")))
      )
        throw Error(
          gitMessage("gitHost.theIndexHidesChangesAssumeUnchangedOrSparseSkip"),
        );
    }
    let sourceOid: string | null = null;
    let toRef: string | null = null,
      toOid: string | null = null,
      remote: Plan["remote"];
    if (request.action === "create") {
      await this.git(ctx, ["check-ref-format", "--branch", request.name]);
      if (request.name.startsWith("refs/") || request.name.includes("@{"))
        throw Error(gitMessage("gitHost.enterAValidLocalBranchName"));
      if (!s.head)
        throw Error(gitMessage("gitHost.createTheFirstCommitFirstHeadDoesNotExist"));
      toRef = `refs/heads/${request.name}`;
      toOid = s.head;
      if (
        state.inventory.local.some((r) => r.ref === toRef) ||
        state.config.some(([key]) => key.startsWith(`branch.${request.name}.`))
      )
        throw Error(
          gitMessage("gitHost.theLocalBranchOrItsConfigurationAlreadyExistsUse"),
        );
    } else if (request.action === "switch-local" || request.action === "delete-local") {
      const target = state.inventory.local.find((r) => r.ref === request.ref);
      if (!target) throw stale();
      toRef = target.ref;
      toOid = target.oid;
      if (
        request.action === "delete-local" &&
        (target.checkedOut || target.name === s.branch)
      )
        throw Error(gitMessage("gitHost.cannotDeleteCheckedOutBranch"));
      if (target.checkedOut && s.branch !== target.name)
        throw Error(gitMessage("gitHost.theBranchIsAlreadyCheckedOutInAnotherWorking"));
    } else if (request.action === "switch-remote") {
      const target = state.inventory.remote.find((r) => r.ref === request.ref);
      if (!target) throw stale();
      const matching = state.config
        .filter(([key]) => key.startsWith("remote.") && key.endsWith(".fetch"))
        .map(([key]) => key.slice(7, -6))
        .filter((name) => target.ref.startsWith(`refs/remotes/${name}/`));
      if (new Set(matching).size !== 1)
        throw Error(gitMessage("gitHost.theSelectedBranchSRemoteIsAmbiguous"));
      const name = matching[0],
        branch = target.ref.slice(`refs/remotes/${name}/`.length);
      remote = await this.remote(ctx, state, name, `refs/heads/${branch}`);
      toRef = `refs/heads/${branch}`;
      toOid = target.oid;
      await this.git(ctx, ["check-ref-format", "--branch", branch]);
      if (
        state.inventory.local.some((r) => r.ref === toRef) ||
        state.config.some(([key]) => key.startsWith(`branch.${branch}.`))
      )
        throw Error(
          gitMessage("gitHost.theLocalBranchOrItsConfigurationAlreadyExistsUse"),
        );
    } else if (request.action === "merge") {
      await this.git(ctx, ["check-ref-format", request.ref]);
      const source = [...state.inventory.local, ...state.inventory.remote].find(
        (r) => r.ref === request.ref,
      );
      if (!source) throw stale();
      sourceOid = source.oid;
      if (
        (await this.git(ctx, ["cat-file", "-t", sourceOid])).stdout.trim() !==
        "commit"
      )
        throw Error(
          gitMessage("gitHost.theMergeSourceMustPointDirectlyToACommit"),
        );
      toRef = `refs/heads/${s.branch!}`;
      toOid = s.head;
    } else if (request.action === "abort-merge") {
      sourceOid = (await this.mergeState(ctx, state)).source;
      toRef = `refs/heads/${s.branch!}`;
      toOid = s.head;
    } else if (request.action === "fetch")
      remote = await this.remote(ctx, state, "origin");
    else if (request.action === "pull") {
      if (!s.branch || !s.head)
        throw Error(
          gitMessage("gitHost.pullRequiresACheckedOutLocalBranchWithA"),
        );
      const get = (key: string) =>
        state.config
          .filter(([k]) => k === `branch.${s.branch}.${key}`)
          .map(([, v]) => v);
      if (get("remote").length !== 1 || get("merge").length !== 1)
        throw Error(gitMessage("gitHost.theConfiguredUpstreamIsMissingOrAmbiguous"));
      remote = await this.remote(ctx, state, get("remote")[0], get("merge")[0]);
      const local = state.inventory.local.find(
        (r) => r.ref === `refs/heads/${s.branch}`,
      );
      if (local?.upstream && local.upstream !== remote.destination)
        throw Error(
          gitMessage("gitHost.theConfiguredUpstreamDoesNotMatchTheVerifiedRefspec"),
        );
      toRef = local!.ref;
      toOid =
        state.inventory.remote.find((r) => r.ref === remote!.destination)
          ?.oid ?? null;
    }
    if (switches || request.action === "pull" || merging)
      await this.assertNoGitlinks(ctx, [s.head, toOid, sourceOid]);
    return {
      remote,
      attributes: merging
        ? await this.mergeAttributes(ctx, s.head!, sourceOid!)
        : undefined,
      preview: {
        token: "",
        projectId: request.projectId,
        root: ctx.root,
        action: request.action,
        fromRef: s.branch ? `refs/heads/${s.branch}` : null,
        fromOid: s.head,
        sourceRef:
          request.action === "merge"
            ? request.ref
            : request.action === "pull"
              ? remote!.destination
              : request.action === "switch-local" ||
                  request.action === "switch-remote"
                ? request.ref
                : request.action === "create" && s.branch
                  ? `refs/heads/${s.branch}`
                  : null,
        ...(merging
          ? {
              sourceOid,
              mergeMode:
                request.action === "merge"
                  ? ("ff-or-commit" as const)
                  : ("abort" as const),
              autoCommit: request.action === "merge",
            }
          : {}),
        toRef,
        toOid,
        remote: remote?.name ?? null,
        createsBranch:
          request.action === "create" || request.action === "switch-remote",
        switchesBranch: switches,
        hooks: "disabled",
        expiresAt: this.now() + 300000,
      },
    };
  }
  async prepare(input: GitBranchRequest): Promise<GitBranchPreview> {
    const request = gitBranchRequestSchema.parse(input);
    if (request.action === "abort-merge") {
      const state = await this.options.context(
        request.projectId,
        async (ctx) => {
          const state = await this.capture(ctx, request.projectId);
          if (state.fingerprint !== request.revision) throw stale();
          return { state, ownerKey: ctx.ownerKey };
        },
      );
      const pending = await this.nativeMerges.prepare({
        scope: request.projectId,
        action: "abort",
        revision: state.state.snapshot.revision,
      });
      const preview: GitBranchPreview = {
        token: pending.token,
        projectId: request.projectId,
        root: pending.root,
        action: "abort-merge",
        fromRef: `refs/heads/${pending.branch}`,
        fromOid: pending.head,
        sourceRef: null,
        sourceOid: pending.sourceOid,
        toRef: `refs/heads/${pending.branch}`,
        toOid: pending.head,
        remote: null,
        createsBranch: false,
        switchesBranch: false,
        hooks: "disabled",
        expiresAt: pending.expiresAt,
        mergeMode: "abort",
        autoCommit: false,
      };
      this.tickets.set(preview.token, {
        preview,
        request,
        ...state,
        mergeToken: pending.token,
      });
      return preview;
    }
    return this.options.context(request.projectId, async (ctx) => {
      const state = await this.capture(ctx, request.projectId);
      if (ctx.native)
        await ctx.native.journal.assertAdmission(
          ctx.root,
          await ctx.native.owner(),
        );
      if (state.fingerprint !== request.revision) throw stale();
      const plan = await this.validate(ctx, request, state);
      const again = await this.capture(ctx, request.projectId);
      if (again.fingerprint !== state.fingerprint) throw stale();
      if (
        plan.attributes !== undefined &&
        (await this.mergeAttributes(
          ctx,
          state.snapshot.head!,
          plan.preview.sourceOid!,
        )) !== plan.attributes
      )
        throw stale();
      for (const [token, ticket] of this.tickets)
        if (ticket.preview.expiresAt <= this.now()) this.tickets.delete(token);
      while (this.tickets.size >= 64)
        this.tickets.delete(this.tickets.keys().next().value!);
      plan.preview.token = randomBytes(32).toString("hex");
      let native: Plan["native"];
      if (
        request.action === "create" ||
        request.action === "delete-local" ||
        request.action === "switch-local" ||
        request.action === "merge" ||
        request.action === "fetch" ||
        request.action === "pull" ||
        request.action === "switch-remote"
      ) {
        const paths = [
          ...new Set(
            state.snapshot.files.flatMap((f) => [
              f.path,
              ...(f.originalPath ? [f.originalPath] : []),
            ]),
          ),
        ];
        if (plan.preview.switchesBranch && plan.preview.fromOid && plan.preview.toOid)
          paths.push(...await this.newlyVisibleOnSwitch(ctx, plan.preview.fromOid, plan.preview.toOid));
        const guard = await this.nativeGuard(
          ctx,
          state,
          paths,
          request.action === "merge" ? plan.preview.sourceOid! : undefined,
          request.action === "switch-remote"
            ? this.trackingConfig(plan.preview, plan.remote!)
            : [],
          request.action === "delete-local" ? request.ref.slice(11) : undefined,
        );
        const snapshot = await guard.capture();
        const record = await guard.journal.inspect(snapshot, true);
        if (
          record &&
          (!["completed", "rejected"].includes(record.state) ||
            record.recovery !== null)
        )
          throw Error(
            gitMessage("gitHost.thePreviousGitOperationNeedsReviewFurtherWritesAre"),
          );
        const intent = nativeIntent([request, plan.preview, ctx.ownerKey]);
        native = {
          token: guard.journal.prepare(
            request.action === "merge"
              ? "merge"
              : request.action === "fetch" || request.action === "pull"
                ? request.action
                : plan.preview.switchesBranch
                  ? "switch"
                  : "branch",
            snapshot,
            intent,
          ),
          intent,
          paths,
        };
      }
      this.tickets.set(plan.preview.token, {
        ...plan,
        native,
        request,
        state,
        ownerKey: ctx.ownerKey,
      });
      return plan.preview;
    });
  }
  /** A clean source can contain ignored drafts that the target makes visible.
   * Ask Git about the target's ignore rules before checkout; keep only the
   * exposed regular files in the ordinary byte/mode-verified recovery set. */
  private async newlyVisibleOnSwitch(ctx: GitBranchContext, before: string, after: string) {
    if (before === after) return [];
    const changes = (await this.git(ctx, [
      "diff-tree", "--no-ext-diff", "--no-textconv", "--no-renames", "--name-only", "-z", "-r", before, after,
    ])).stdout.split("\0").filter(n => path.posix.basename(n) === ".gitignore");
    if (!changes.length) return [];
    const changed = new Set(changes.map(n => gitFilePathSchema.parse(n)));
    const parents = new Set([...changed].map(n => path.posix.dirname(n)));
    const frontier = (await this.git(ctx, [
      "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z",
      ...(parents.has(".") ? [] : ["--", ...parents]),
    ])).stdout.split("\0").filter(Boolean);
    if (!frontier.length) return [];
    // This private tree holds only ignore rules, never a copy of the worktree.
    // Use the existing repository's standard global/info exclusions. No Git
    // command writes to its index or installs an ignore file in the checkout.
    const base = await fs.realpath(os.tmpdir());
    if (base === ctx.root || base.startsWith(ctx.root + path.sep))
      throw Error(gitMessage("gitHost.unsafeTemporaryGitDirectoryItIsInsideTheWorking"));
    const tmp = await fs.mkdtemp(path.join(base, "goga-switch-ignore-"));
    const owned = await fs.lstat(tmp);
    const verifyTmp = async () => {
      await noSymlinks(tmp);
      const now = await fs.lstat(tmp);
      if (!now.isDirectory() || now.ino !== owned.ino || now.dev !== owned.dev) throw stale();
    };
    try {
      const initialized = new Set<string>();
      const seed = async (dir: string): Promise<void> => {
        if (initialized.has(dir)) return;
        if (dir !== ".") await seed(path.posix.dirname(dir));
        if (initialized.size >= 4096) throw stale();
        initialized.add(dir);
        await fs.mkdir(path.join(tmp, dir), { recursive: true });
        const name = path.posix.join(dir, ".gitignore");
        let bytes: Buffer | undefined;
        if (changed.has(name)) {
          const row = (await this.git(ctx, ["ls-tree", "-z", after, "--", name])).stdout;
          const match = /^(?:100644|100755) blob ([a-f0-9]{40,64})\t/.exec(row);
          if (match) {
            const size = Number((await this.git(ctx, ["cat-file", "-s", match[1]])).stdout.trim());
            if (!Number.isSafeInteger(size) || size > 1024 * 1024) throw stale();
            const text = (await this.git(ctx, ["cat-file", "blob", match[1]])).stdout;
            bytes = Buffer.from(text);
            if (bytes.length !== size || text.includes("\uFFFD")) throw stale();
          }
        } else {
          const real = path.join(ctx.root, name);
          await noSymlinks(path.dirname(real));
          // Git does not follow a worktree .gitignore symlink.
          if (!(await stat(real))?.isSymbolicLink()) bytes = regular(real, 1024 * 1024)?.bytes;
        }
        if (bytes) await fs.writeFile(path.join(tmp, name), bytes, { mode: 0o600 });
      };
      let layer = frontier, visits = 0;
      const protectedNames = new Set<string>();
      while (layer.length) {
        await verifyTmp();
        if ((visits += layer.length) > 16384) throw stale();
        for (const raw of layer) {
          const name = gitFilePathSchema.parse(raw.replace(/\/$/, ""));
          await seed(path.posix.dirname(name));
        }
        // check-ignore rejects --literal-pathspecs; ./ keeps a leading colon
        // from being treated as magic. NUL framing preserves arbitrary names.
        const ignored = new Set<string>();
        try {
          const result = await ctx.git([
            ...this.args(ctx, []).filter(a => a !== "--literal-pathspecs"),
            `--work-tree=${tmp}`, "check-ignore", "--no-index", "--stdin", "-z",
          ], layer.map(n => "./" + n).join("\0") + "\0");
          for (const row of result.stdout.split("\0").filter(Boolean)) {
            if (!row.startsWith("./")) throw stale();
            ignored.add(row.slice(2));
          }
        } catch (error) {
          if (!(error instanceof CommandExitError && error.exitCode === 1)) throw error;
        }
        const next: string[] = [];
        for (const raw of layer) {
          if (ignored.has(raw)) continue; // Do not enter caches that stay ignored.
          const name = raw.replace(/\/$/, ""), real = path.join(ctx.root, name);
          await noSymlinks(real);
          if (raw.endsWith("/")) {
            if (!(await stat(real))?.isDirectory() || await stat(path.join(real, ".git"))) throw stale();
            for await (const item of await fs.opendir(real)) {
              next.push(name + "/" + item.name + (item.isDirectory() ? "/" : ""));
              if (visits + next.length > 16384) throw stale();
            }
          } else {
            if (!(await stat(real))?.isFile() || protectedNames.size >= 4096) throw stale();
            protectedNames.add(name);
          }
        }
        layer = next;
      }
      const candidates = [...protectedNames].sort();
      // An existing ignored file at a tracked destination is a collision,
      // not an unrelated draft. Never adopt its bytes as checkout evidence.
      for (let i = 0; i < candidates.length; i += 64)
        if ((await this.git(ctx, ["ls-tree", "-z", after, "--", ...candidates.slice(i, i + 64)])).stdout)
          throw Error(gitMessage("gitHost.anUntrackedOrIgnoredFileOccupiesAnOperationPath"));
      return candidates;
    } finally {
      await verifyTmp();
      await fs.rm(tmp, { recursive: true });
    }
  }
  private matchesTrackingConfig(
    actual: [string, string][],
    original: [string, string][],
    additions: [string, string][],
  ) {
    return (
      JSON.stringify(
        actual.filter(([key]) => !additions.some(([k]) => key === k)),
      ) === JSON.stringify(original) &&
      additions.every(([key, value]) => {
        const found = actual.filter(([k]) => k === key);
        return found.length === 1 && found[0][1] === value;
      })
    );
  }
  private trackingConfig(
    preview: GitBranchPreview,
    remote: NonNullable<Plan["remote"]>,
  ): [string, string][] {
    const name = preview.toRef!.slice(11);
    return [
      [`branch.${name}.remote`, remote.name],
      [`branch.${name}.merge`, remote.source],
    ];
  }
  private async switchRemote(
    ctx: GitBranchContext,
    ticket: Plan,
    before: State,
    client: Awaited<
      ReturnType<NonNullable<GitBranchContext["native"]>["client"]>
    >,
    lines: string[],
    attempted: () => void,
  ) {
    const p = ticket.preview,
      additions = this.trackingConfig(p, ticket.remote!);
    return this.withRefLock(
      ctx,
      ticket.request.action === "switch-remote" ? ticket.request.ref : "",
      async () => {
        if (
          (await this.capture(ctx, ticket.request.projectId)).fingerprint !==
          before.fingerprint
        )
          throw stale();
        attempted();
        const run = async (args: string[]) => {
          const output = await client.run({
            policy: "local-write",
            command: "branch",
            args,
          });
          lines.push(
            output.stdout.toString("utf8"),
            output.stderr.toString("utf8"),
          );
          return output;
        };
        // No checkout while config is writable. Native branch config owns config.lock.
        const createdOutput = await this.withMetadataLock(
          ctx,
          "config.lock",
          () => run(["--no-track", "--", p.toRef!.slice(11), p.toOid!]),
        );
        if (createdOutput.exitCode !== 0 || createdOutput.signal)
          return createdOutput;
        const created = await this.capture(ctx, ticket.request.projectId);
        if (
          created.anchor !== before.anchor ||
          JSON.stringify(created.inventory.remote) !==
            JSON.stringify(before.inventory.remote) ||
          JSON.stringify(
            created.inventory.local.filter((r) => r.ref !== p.toRef),
          ) !== JSON.stringify(before.inventory.local) ||
          created.inventory.local.find((r) => r.ref === p.toRef)?.oid !==
            p.toOid
        )
          throw stale();
        const trackingOutput = await run([
          `--set-upstream-to=${ticket.remote!.destination}`,
          "--",
          p.toRef!.slice(11),
        ]);
        if (trackingOutput.exitCode !== 0 || trackingOutput.signal)
          return trackingOutput;
        return this.withMetadataLock(ctx, "config.lock", () =>
          this.withRefLock(ctx, p.toRef!, async () => {
            const ready = await this.capture(ctx, ticket.request.projectId);
            if (
              ready.workspace !== created.workspace ||
              !this.matchesTrackingConfig(
                ready.config,
                before.config,
                additions,
              ) ||
              ready.inventory.local.find((r) => r.ref === p.toRef)?.oid !==
                p.toOid ||
              JSON.stringify(ready.inventory.remote) !==
                JSON.stringify(before.inventory.remote)
            )
              throw stale();
            const output = await client.run({
              policy: "local-write",
              command: "switch",
              args: ["--no-guess", "--no-overwrite-ignore", p.toRef!.slice(11)],
            });
            lines.push(
              output.stdout.toString("utf8"),
              output.stderr.toString("utf8"),
            );
            return output;
          }),
        );
      },
    );
  }
  private async executeNativeLocal(ticket: Plan): Promise<GitBranchResult> {
    const { request, preview } = ticket;
    let attempted = false;
    const lines: string[] = [];
    try {
      return await this.options.context(request.projectId, async (ctx) => {
        if (ctx.ownerKey !== ticket.ownerKey || !ticket.native) throw stale();
        const before = await this.capture(ctx, request.projectId);
        if (before.fingerprint !== ticket.state.fingerprint) throw stale();
        await this.validate(ctx, request, before);
        const additions =
          request.action === "switch-remote"
            ? this.trackingConfig(preview, ticket.remote!)
            : [];
        const guard = await this.nativeGuard(
          ctx,
          before,
          ticket.native.paths,
          undefined,
          additions,
          request.action === "delete-local" ? request.ref.slice(11) : undefined,
        );
        const result = await guard.journal.execute({
          deferRecoveryCleanup: deferNativeGitRecovery,
          token: ticket.native.token,
          intentFingerprint: ticket.native.intent,
          operation: preview.switchesBranch ? "switch" : "branch",
          capture: guard.capture,
          run: async () => {
            if (request.action === "delete-local") {
              // Git itself checks all worktrees and takes ref/config locks. Never
              // switch, reset, inspect merge ancestry or contact a remote here.
              const latest = await this.capture(ctx, request.projectId);
              if (latest.fingerprint !== before.fingerprint) throw stale();
              attempted = true;
              const output = await guard.client.run({
                policy: "local-write",
                command: "branch",
                args: ["-D", "--", request.ref.slice(11)],
              });
              lines.push(
                output.stdout.toString("utf8"),
                output.stderr.toString("utf8"),
              );
              return output;
            }
            return request.action === "switch-remote"
              ? this.switchRemote(
                  ctx,
                  ticket,
                  before,
                  guard.client,
                  lines,
                  () => {
                    attempted = true;
                  },
                )
              : this.withMetadataLock(ctx, "config.lock", async () => {
                  // The journal and recovery are durable; Git owns its own native locks.
                  if (
                    (await this.capture(ctx, request.projectId)).fingerprint !==
                    before.fingerprint
                  )
                    throw stale();
                  attempted = true;
                  const command = preview.switchesBranch
                    ? ("switch" as const)
                    : ("branch" as const);
                  const args = preview.switchesBranch
                    ? [
                        "--no-guess",
                        "--no-overwrite-ignore",
                        ...(preview.createsBranch
                          ? [
                              "--no-track",
                              "--create",
                              preview.toRef!.slice(11),
                              preview.toOid!,
                            ]
                          : [preview.toRef!.slice(11)]),
                      ]
                    : [
                        "--no-track",
                        "--",
                        preview.toRef!.slice(11),
                        preview.toOid!,
                      ];
                  const execute = () =>
                    guard.client.run({ policy: "local-write", command, args });
                  const output =
                    preview.switchesBranch && !preview.createsBranch
                      ? await this.withRefLock(ctx, preview.toRef!, execute)
                      : await execute();
                  lines.push(
                    output.stdout.toString("utf8"),
                    output.stderr.toString("utf8"),
                  );
                  return output;
                });
          },
          verify: async (baseline, after, command) => {
            const actual = await this.capture(ctx, request.projectId);
            if (request.action === "delete-local") {
              if (command.exitCode !== 0 && actual.fingerprint === before.fingerprint) {
                return {
                  outcome: "rejected",
                  afterHead: after.head,
                  conflicts: [],
                  verifiedUnrelatedData: true,
                };
              }
              // Git can exit zero after deleting the ref even if updating its
              // config was blocked. Check the actual local config (not inherited
              // options, nor subsections of similarly named dotted branches).
              const keys = await this.git(ctx, [
                "config", "--local", "--no-includes", "--name-only", "--null", "--list",
              ]);
              if (keys.stdout.split("\0").some((key) => belongsToBranchConfig(key, request.ref.slice(11))))
                throw stale();
              const expectedLocal = before.inventory.local.filter(
                (r) => r.ref !== request.ref,
              );
              if (
                actual.workspace !== before.workspace ||
                baseline.index !== after.index ||
                JSON.stringify(actual.inventory.local) !== JSON.stringify(expectedLocal) ||
                JSON.stringify(actual.inventory.remote) !== JSON.stringify(before.inventory.remote)
              ) throw stale();
              return {
                outcome: "completed",
                afterHead: after.head,
                conflicts: [],
                verifiedUnrelatedData: true,
              };
            }
            if (
              actual.snapshot.operation !== "none" ||
              actual.snapshot.head !== preview.toOid ||
              actual.snapshot.branch !==
                (preview.switchesBranch
                  ? preview.toRef!.slice(11)
                  : before.snapshot.branch) ||
              actual.inventory.local.find((r) => r.ref === preview.toRef)
                ?.oid !== preview.toOid ||
              !this.matchesTrackingConfig(
                actual.config,
                before.config,
                additions,
              ) ||
              JSON.stringify(actual.inventory.remote) !==
                JSON.stringify(before.inventory.remote)
            )
              throw stale();
            // checkedOut is expected to change on switch, no other ref/OID/upstream is.
            const refs = (state: State) =>
              state.inventory.local
                .filter(
                  (r) => !preview.createsBranch || r.ref !== preview.toRef,
                )
                .map(({ checkedOut: _, ...r }) => r);
            if (JSON.stringify(refs(actual)) !== JSON.stringify(refs(before)))
              throw stale();
            if (JSON.stringify(baseline.files) !== JSON.stringify(after.files))
              throw stale();
            const exposed = new Map(baseline.files.filter(f => f.data !== null).map(f => [f.path, f.checksum]));
            if (
              preview.switchesBranch
                ? actual.snapshot.files.length !== exposed.size ||
                  actual.snapshot.files.some(f => f.kind !== "untracked" || !exposed.has(f.path)) ||
                  actual.content.some(([name, sum]) => exposed.get(name) !== sum)
                : baseline.index !== after.index ||
                  baseline.status !== after.status
            )
              throw stale();
            return {
              outcome: "completed",
              afterHead: after.head,
              conflicts: [],
              verifiedUnrelatedData: true,
            };
          },
        });
        return {
          projectId: request.projectId,
          action: request.action,
          native: result,
          status: result.outcome === "completed" ? "success"
            : result.outcome === "rejected" ? "error" : "uncertain",
          changed: attempted && result.outcome !== "rejected",
          ...(result.recoveryPath ? { recoveryPath: result.recoveryPath } : {}),
          message:
            result.outcome === "completed"
              ? gitMessage("gitHost.gitOperationCompletedAndVerified")
              : result.outcome === "rejected"
                ? gitMessage("gitHost.gitRejectedTheUpdateTheExistingStateWasPreserved")
                : gitMessage("gitHost.theGitResultCouldNotBeVerifiedRecoveryData"),
          log: (ctx.sanitizeDiagnostics ?? sanitizeRepositoryLog)(
            lines.join("\n"),
          ),
        };
      });
    } catch (error) {
      return {
        projectId: request.projectId,
        action: request.action,
        status: attempted ? "uncertain" : "error",
        changed: attempted,
        message: sanitizeRepositoryLog(
          error instanceof Error ? error.message : gitMessage("gitHost.gitOperationFailed"),
        ),
        log: gitMessage("gitHost.theOperationSExternalContextFailedEnvironmentDiagnosticsAre"),
      };
    }
  }
  private async executeNativeFetch(ticket: Plan): Promise<GitBranchResult> {
    const { request } = ticket;
    let attempted = false;
    const lines: string[] = [];
    try {
      return await this.options.context(request.projectId, async (ctx) => {
        if (
          ctx.ownerKey !== ticket.ownerKey ||
          !ticket.native ||
          !ticket.remote
        )
          throw stale();
        const before = await this.capture(ctx, request.projectId);
        if (before.fingerprint !== ticket.state.fingerprint) throw stale();
        const validated = await this.validate(ctx, request, before);
        if (JSON.stringify(validated.remote) !== JSON.stringify(ticket.remote))
          throw stale();
        const guard = await this.nativeGuard(ctx, before, ticket.native.paths);
        const remote = ticket.remote;
        const client = await ctx.native!.client([
          ...before.config,
          ["protocol.file.allow", "always"],
          ["protocol.https.allow", "always"],
          ["protocol.ssh.allow", "always"],
          ["http.followRedirects", "false"],
          ["credential.helper", ""],
          ["fetch.pruneTags", "false"],
          ["fetch.writeCommitGraph", "false"],
        ]);
        // Inspect all public refs, not just the branch inventory (tags included).
        const refs = async () => {
          const result = await guard.client.run({
            policy: "local-read",
            command: "for-each-ref",
            args: ["--format=%(refname) %(objectname)"],
          });
          if (result.exitCode !== 0) throw stale();
          return result.stdout
            .toString("utf8")
            .split("\n")
            .filter(Boolean)
            .sort();
        };
        const beforeRefs = await refs();
        const pull = request.action === "pull";
        let expectedHead: string | null = before.snapshot.head;
        let fetchedRefs: string[] | undefined;
        const prefix = `refs/remotes/${remote.name}/`;
        const unrelated = (rows: string[]) =>
          rows.filter(
            (row) =>
              !(pull
                ? row.startsWith(remote.destination + " ") ||
                  row.startsWith(`refs/heads/${before.snapshot.branch} `)
                : row.startsWith(prefix)),
          );
        const applyClient = await ctx.native!.client([
          ...before.config,
          [`branch.${before.snapshot.branch}.mergeOptions`, ""],
          ["merge.autoStash", "false"],
        ]);
        const result = await guard.journal.execute({
          deferRecoveryCleanup: deferNativeGitRecovery,
          token: ticket.native.token,
          intentFingerprint: ticket.native.intent,
          operation: pull ? "pull" : "fetch",
          capture: guard.capture,
          run: () =>
            this.withMetadataLock(ctx, "config.lock", async () => {
              if (
                (await this.capture(ctx, request.projectId)).fingerprint !==
                  before.fingerprint ||
                JSON.stringify(await refs()) !== JSON.stringify(beforeRefs)
              )
                throw new NativeGitPreflightRejection(
                  gitMessage("gitHost.theGitStateChangedBeforeFetch"),
                );
              attempted = true;
              const output = await client.run({
                policy: "remote",
                command: "fetch",
                args: [
                  "--atomic",
                  "--no-tags",
                  "--no-prune",
                  "--no-write-fetch-head",
                  "--no-recurse-submodules",
                  "--no-auto-maintenance",
                  "--no-write-commit-graph",
                  "--",
                  remote.endpoint,
                  `${remote.force ? "+" : ""}${remote.source}:${remote.destination}`,
                ],
              });
              lines.push(
                output.stdout.toString("utf8"),
                output.stderr.toString("utf8"),
              );
              if (!pull || output.exitCode !== 0 || output.signal)
                return output;
              const fetched = await this.capture(ctx, request.projectId);
              fetchedRefs = await refs();
              if (
                fetched.anchor !== before.anchor ||
                JSON.stringify(unrelated(fetchedRefs)) !==
                  JSON.stringify(unrelated(beforeRefs))
              )
                throw stale();
              const target = fetched.inventory.remote.find(
                (r) => r.ref === remote.destination,
              );
              if (!target)
                throw Error(gitMessage("gitHost.theUpstreamBranchWasNotFoundAfterFetching"));
              await this.validate(ctx, request, fetched, true);
              if (await this.isAncestor(ctx, before.snapshot.head!, target.oid))
                expectedHead = target.oid;
              else if (
                !(await this.isAncestor(ctx, target.oid, before.snapshot.head!))
              )
                throw Error(
                  gitMessage("gitHost.theBranchesDivergedFetchSucceededButFastForwardIs"),
                );
              if (
                (await this.capture(ctx, request.projectId)).fingerprint !==
                fetched.fingerprint
              )
                throw stale();
              const applied = await applyClient.run({
                policy: "local-write",
                command: "merge",
                args: [
                  "--ff-only",
                  "--no-overwrite-ignore",
                  "--no-squash",
                  "--no-edit",
                  "--no-autostash",
                  "--",
                  target.oid,
                ],
              });
              lines.push(
                applied.stdout.toString("utf8"),
                applied.stderr.toString("utf8"),
              );
              return applied;
            }),
          verify: async (baseline, after, command) => {
            const actual = await this.capture(ctx, request.projectId);
            const afterRefs = await refs();
            if (
              after.head !==
                (pull && command.exitCode === 0
                  ? expectedHead
                  : baseline.head) ||
              after.headRef !== baseline.headRef ||
              (!pull &&
                (after.index !== baseline.index ||
                  after.status !== baseline.status ||
                  after.controlFingerprint !== baseline.controlFingerprint)) ||
              actual.snapshot.operation !== "none" ||
              JSON.stringify(actual.snapshot.files) !==
                JSON.stringify(before.snapshot.files) ||
              JSON.stringify(after.files) !== JSON.stringify(baseline.files) ||
              (!pull && actual.anchor !== before.anchor) ||
              JSON.stringify(actual.config) !== JSON.stringify(before.config) ||
              JSON.stringify(unrelated(afterRefs)) !==
                JSON.stringify(unrelated(beforeRefs)) ||
              beforeRefs.some(
                (row) =>
                  !afterRefs.some(
                    (next) => next.split(" ")[0] === row.split(" ")[0],
                  ),
              )
            )
              throw stale();
            if (pull) {
              const protectedIndex = (data: string) =>
                Buffer.from(data, "base64")
                  .toString("utf8")
                  .split("\0")
                  .filter((row) =>
                    ticket.native!.paths.includes(
                      row.slice(row.indexOf("\t") + 1),
                    ),
                  );
              if (
                JSON.stringify(protectedIndex(baseline.indexData)) !==
                JSON.stringify(protectedIndex(after.indexData))
              )
                throw stale();
              // A nonzero command after successful fetch is a partial result,
              // never unchanged rejection. Keep recovery and prevent replay.
              if (command.exitCode !== 0 && fetchedRefs) throw stale();
            }
            return {
              outcome: command.exitCode === 0 ? "completed" : "rejected",
              afterHead: after.head,
              conflicts: [],
              verifiedUnrelatedData: true,
            };
          },
        });
        return {
          projectId: request.projectId,
          action: request.action,
          native: result,
          status:
            result.outcome === "completed"
              ? "success"
              : result.outcome === "rejected"
                ? "error"
                : "uncertain",
          changed: attempted && result.outcome !== "rejected",
          ...(result.recoveryPath ? { recoveryPath: result.recoveryPath } : {}),
          message:
            result.outcome === "completed"
              ? pull
                ? gitMessage("gitHost.gitPulledTheChangesTheFastForwardAndPreservation")
                : gitMessage("gitHost.remoteTrackingBranchesRefreshedWorkingFilesIndexAndLocal")
              : result.outcome === "rejected"
                ? gitMessage("gitHost.gitRejectedTheUpdateTheExistingStateWasPreserved")
                : gitMessage("gitHost.theUpdateCouldNotBeVerifiedRecoveryDataWas"),
          log: sanitizeRepositoryLog(lines.join("\n"), [remote.endpoint]),
        };
      });
    } catch (error) {
      return {
        projectId: request.projectId,
        action: request.action,
        status: attempted ? "uncertain" : "error",
        changed: attempted,
        message: sanitizeRepositoryLog(
          error instanceof Error ? error.message : gitMessage("gitHost.updateFailed"),
          ticket.remote ? [ticket.remote.endpoint] : [],
        ),
        log: gitMessage("gitHost.theOperationSExternalContextFailedEnvironmentDiagnosticsAre"),
      };
    }
  }
  private async executeNativeMerge(ticket: Plan): Promise<GitBranchResult> {
    const { request, preview } = ticket;
    let attempted = false;
    const lines: string[] = [];
    try {
      return await this.options.context(request.projectId, async (ctx) => {
        if (ctx.ownerKey !== ticket.ownerKey || !ticket.native) throw stale();
        const before = await this.capture(ctx, request.projectId);
        if (before.fingerprint !== ticket.state.fingerprint) throw stale();
        const admitted = await this.validate(ctx, request, before);
        if (admitted.attributes !== ticket.attributes) throw stale();
        const guard = await this.nativeGuard(
          ctx,
          before,
          ticket.native.paths,
          preview.sourceOid!,
        );
        const expectedHead = (await this.isAncestor(
          ctx,
          before.snapshot.head!,
          preview.sourceOid!,
        ))
          ? preview.sourceOid!
          : (await this.isAncestor(
                ctx,
                preview.sourceOid!,
                before.snapshot.head!,
              ))
            ? before.snapshot.head
            : null;
        const overrides = [
          [`branch.${before.snapshot.branch!}.mergeOptions`, ""],
          ["rerere.enabled", "false"],
          ["rerere.autoupdate", "false"],
          ["merge.autoStash", "false"],
        ] as [string, string][];
        const client = await ctx.native!.client([
          ...before.config,
          ...overrides,
        ]);
        const result = await guard.journal.execute({
          deferRecoveryCleanup: deferNativeGitRecovery,
          token: ticket.native.token,
          intentFingerprint: ticket.native.intent,
          operation: "merge",
          capture: guard.capture,
          run: () =>
            this.withMetadataLock(ctx, "config.lock", async () => {
              // Native merge-tree may write immutable objects: it too is after the
              // durable intent, not an unjournalled trial mutation during prepare.
              try {
                const destinations = await this.protectMergeDestinations(
                  ctx, before, preview.sourceOid!, client,
                );
                if (
                  (await this.capture(ctx, request.projectId)).fingerprint !==
                    before.fingerprint ||
                  (await this.mergeAttributes(
                    ctx,
                    before.snapshot.head!,
                    preview.sourceOid!,
                    destinations.incoming,
                  )) !== ticket.attributes
                )
                  throw stale();
                await this.checkMergeDestinations(ctx, {
                  ...destinations,
                  tracked: new Set([
                    ...destinations.current,
                    ...(await this.indexPaths(ctx)),
                  ]),
                });
              } catch (error) {
                if (error instanceof ByteCommandError) throw error;
                lines.push(
                  error instanceof Error
                    ? error.message
                    : gitMessage("gitHost.preMergeChecksFailed"),
                );
                throw new NativeGitPreflightRejection(lines.at(-1));
              }
              attempted = true;
              const output = await client.run({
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
                  preview.sourceOid!,
                ],
              });
              lines.push(
                output.stdout.toString("utf8"),
                output.stderr.toString("utf8"),
              );
              return output;
            }),
          verify: async (baseline, after, command) => {
            const actual = await this.capture(ctx, request.projectId);
            if (
              actual.snapshot.branch !== before.snapshot.branch ||
              JSON.stringify(baseline.files) !== JSON.stringify(after.files)
            )
              throw stale();
            const unaffectedRefs = (s: State) => [
              s.inventory.local.filter(
                (r) => r.ref !== `refs/heads/${before.snapshot.branch}`,
              ),
              s.inventory.remote,
            ];
            if (
              JSON.stringify(unaffectedRefs(actual)) !==
              JSON.stringify(unaffectedRefs(before))
            )
              throw stale();
            const conflicts = actual.snapshot.files
              .filter((f) => f.kind === "conflict")
              .map((f) => f.path);
            if (
              command.exitCode === 1 &&
              conflicts.length &&
              actual.snapshot.operation === "merge" &&
              after.head === baseline.head
            ) {
              if (
                oid(
                  (
                    await this.git(ctx, [
                      "rev-parse",
                      "--verify",
                      "MERGE_HEAD^{commit}",
                    ])
                  ).stdout.trim(),
                ) !== preview.sourceOid
              )
                throw stale();
              return {
                outcome: "conflicts",
                afterHead: after.head,
                conflicts,
                verifiedUnrelatedData: true,
              };
            }
            if (
              command.exitCode !== 0 &&
              actual.snapshot.operation === "merge" &&
              conflicts.length === 0 &&
              after.head === baseline.head
            ) {
              if (
                oid(
                  (
                    await this.git(ctx, [
                      "rev-parse",
                      "--verify",
                      "MERGE_HEAD^{commit}",
                    ])
                  ).stdout.trim(),
                ) !== preview.sourceOid
              )
                throw stale();
              return {
                outcome: "stopped",
                afterHead: after.head,
                conflicts: [],
                verifiedUnrelatedData: true,
              };
            }
            if (
              command.exitCode !== 0 &&
              actual.snapshot.operation === "none" &&
              conflicts.length === 0 &&
              after.head === baseline.head &&
              after.index === baseline.index &&
              after.refs === baseline.refs
            )
              return {
                outcome: "rejected",
                afterHead: after.head,
                conflicts: [],
                verifiedUnrelatedData: true,
              };
            if (
              actual.snapshot.operation !== "none" ||
              conflicts.length ||
              !after.head
            )
              throw stale();
            if (
              expectedHead
                ? after.head !== expectedHead
                : (
                    await this.git(ctx, [
                      "rev-list",
                      "--parents",
                      "-n",
                      "1",
                      after.head,
                    ])
                  ).stdout.trim() !==
                  [after.head, baseline.head, preview.sourceOid].join(" ")
            )
              throw stale();
            return {
              outcome: "completed",
              afterHead: after.head,
              conflicts: [],
              verifiedUnrelatedData: true,
            };
          },
        });
        return {
          projectId: request.projectId,
          action: request.action,
          native: result,
          status:
            result.outcome === "completed"
              ? "success"
              : result.outcome === "conflicts"
                ? "conflict"
                : result.outcome === "rejected"
                  ? "error"
                  : "uncertain",
          changed: attempted && result.outcome !== "rejected",
          conflictCount: result.conflicts.length,
          ...(result.recoveryPath ? { recoveryPath: result.recoveryPath } : {}),
          message:
            result.outcome === "completed"
              ? gitMessage("gitHost.mergeCompletedAndVerifiedNothingWasPublished")
              : result.outcome === "rejected"
                ? gitMessage("gitHost.gitRejectedTheMergeTheBranchAndEditsWere")
                : result.outcome === "conflicts"
                  ? gitMessage("gitHost.theMergeStoppedAtConflictsOriginalDataWasKept")
                  : gitMessage("gitHost.theMergeResultCouldNotBeVerifiedRecoveryData"),
          log: (ctx.sanitizeDiagnostics ?? sanitizeRepositoryLog)(
            lines.join("\n"),
          ),
        };
      });
    } catch (error) {
      return {
        projectId: request.projectId,
        action: request.action,
        status: attempted ? "uncertain" : "error",
        changed: attempted,
        message: sanitizeRepositoryLog(
          error instanceof Error ? error.message : gitMessage("gitHost.mergeFailed"),
        ),
        log: gitMessage("gitHost.theOperationSExternalContextFailedEnvironmentDiagnosticsAre"),
      };
    }
  }
  /** Existing-branch switch does not write that branch ref. Holding its native
   * .lock freezes the selected exact OID against cooperative Git ref writers.
   * This does not claim protection from direct uncooperative .git tampering. */
  private async withRefLock<T>(
    ctx: GitBranchContext,
    ref: string,
    fn: () => Promise<T>,
  ): Promise<T> {
    if (!ref.startsWith("refs/heads/") && !ref.startsWith("refs/remotes/"))
      throw stale();
    await this.git(ctx, ["check-ref-format", ref]);
    return this.withMetadataLock(ctx, `${ref}.lock`, fn);
  }
  async execute(input: string): Promise<GitBranchResult> {
    return withNativeGitCompletion(() => this.executeInCompletion(input));
  }
  private async executeInCompletion(input: string): Promise<GitBranchResult> {
    const token = gitBranchTokenSchema.parse(input),
      ticket = this.tickets.get(token);
    this.tickets.delete(token);
    if (!ticket || ticket.preview.expiresAt <= this.now()) throw stale();
    const { request, preview } = ticket;
    if (
      request.action === "create" ||
      request.action === "delete-local" ||
      request.action === "switch-local" ||
      request.action === "switch-remote"
    )
      return this.executeNativeLocal(ticket);
    if (request.action === "merge") return this.executeNativeMerge(ticket);
    if (request.action === "fetch" || request.action === "pull")
      return this.executeNativeFetch(ticket);
    if (request.action === "abort-merge") {
      if (!ticket.mergeToken) throw stale();
      const result = await this.nativeMerges.execute(ticket.mergeToken);
      return { ...result, projectId: request.projectId, action: "abort-merge" };
    }
    throw stale();
  }
}
