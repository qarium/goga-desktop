import { t as tr } from "../shared/i18n";
import {
  deletionSwitchSchema,
  type DeletionSwitch,
  executeDeletionSwitch,
  verifyDeletionSwitch,
  verifyAppliedDeletionSwitch,
} from "./deletion-branch-switch";
import { constants } from "node:fs";
import {
  lstat,
  mkdir,
  open,
  realpath,
  readdir,
  rename,
  unlink,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID, createHash } from "node:crypto";
import { z } from "zod";
import type { Project } from "../shared/types";
import {
  topicContextIdentitySchema,
  topicContextRefSchema,
  worktreeRecordSchema,
  worktreeContextRef,
  type TopicContextIdentity,
  type TopicContextRef,
  type WorktreeRecord,
} from "../shared/worktrees";
import { RunnerShutdownError, type Runner } from "./process";
import { CloneStore, managedCloneLocation } from "./clone-store";
import { withCloneGitSettings } from "./clone-git-settings";
import { noSymlinks } from "./settings";
import { assertReadActive, withOfflineGitReadScope } from "./read-scope";
import { readRebaseBinding } from "./git-rebase-read-binding";
import { assertClonePublicationOrigin } from "./context-exchange";
const unavailable = () =>
  Error(
    tr("host.theTopicCloneIsUnavailableOrInConflictRefreshThe"),
  );
const changed = () =>
  Error(tr("host.theContextChangedOrItsRevisionIsStaleSelectThe"));
const deleted = () =>
  Error(
    tr("host.theCloneForThisTopicWasDeletedRecreatingItRequires"),
  );
const ambiguous = () =>
  Error(
    tr("host.clonePreparationHasAnUncertainOutcomeVerifyItBeforeRetrying"),
  );
const legacy = () =>
  Error(
    tr("host.thisLinkedCopyRequiresExplicitMigrationToAnIndependentClone"),
  );
const sameIdentity = (a: TopicContextIdentity, b: TopicContextIdentity) =>
  a.projectId === b.projectId &&
  a.year === b.year &&
  a.topic === b.topic &&
  a.branch === b.branch;
const normalize = (name: string) =>
  name
    .toLowerCase()
    .replace(/[^\x00-\x7f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "");
/** Goga recognizes a current topic by its directory, even without a todo or
 * commit. Git does not carry empty directories when creating a clone. Call
 * only after resolving this owner and its currently checked-out branch. */
export async function ensureCloneTopicDirectory(owner: WorktreeRecord) {
  if (
    owner.storageKind !== "clone" ||
    owner.ownership !== "managed" ||
    owner.state !== "ready" ||
    !/^\d{4}$/.test(owner.year) ||
    !owner.topic ||
    owner.topic !== normalize(owner.branch)
  )
    throw Error(
      tr("host.cannotPrepareTheHistoryFolderTheTopicDoesNotMatch"),
    );

  let dir = owner.path;
  for (const part of [".goga", "history", owner.year, owner.topic]) {
    dir = path.join(dir, part);
    await noSymlinks(dir);
    try {
      await mkdir(dir, { mode: 0o700 });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    if (!(await lstat(dir)).isDirectory())
      throw Error(tr("host.theTopicHistoryPathIsNotADirectory"));
  }
  await noSymlinks(dir);
}
const createSchema = z
  .object({
    year: z.string().regex(/^\d{4}$/),
    branch: topicContextIdentitySchema.shape.branch,
    baseRef: topicContextIdentitySchema.shape.branch,
  })
  .strict();
const guardsSchema = z
  .object({ active: z.boolean(), current: z.boolean() })
  .strict();
const inodeSchema = z
  .object({ dev: z.number().int(), ino: z.number().int() })
  .strict();
const oidSchema = z.string().regex(/^[a-f0-9]{40}(?:[a-f0-9]{24})?$/);
const deletionSchema = z
  .object({
    schemaVersion: z.literal(1),
    token: z.string().uuid(),
    owner: topicContextRefSchema,
    path: z.string(),
    projectPath: z.string(),
    sourceCommonDir: z.string(),
    sourceRoot: inodeSchema,
    sourceGit: inodeSchema,
    head: oidSchema,
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    archives: z
      .array(
        z
          .object({
            oid: oidSchema,
            destination: z.string(),
            verified: z.boolean(),
          })
          .strict(),
      )
      .max(100000),
    stage: z.enum([
      "prepared",
      "archiving",
      "archived",
      "removing-topic",
      "topic-removed",
      "trashing",
      "trashed",
      "completed",
    ]),
    expiresAt: z.number().int(),
    recordRevision: z.string().uuid(),
    deletionRevision: z.string().uuid(),
    tombstoneRevision: z.string().uuid(),
    deletedAt: z.string().datetime().optional(),
  })
  .strict();
const trashFirstDeletionSchema = deletionSchema
  .omit({ archives: true })
  .extend({
    schemaVersion: z.literal(2),
    flow: z.literal("trash-first"),
    primarySwitch: deletionSwitchSchema.optional(),
    aheadCount: z.number().int().nonnegative(),
    primaryHead: oidSchema.nullable(),
    primaryTopicAbsent: z.boolean(),
    primaryFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    primarySurvivorsFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    primaryHistoryFingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable(),
    stage: z.enum([
      "prepared",
      "trashing",
      "clone-trashed",
      "removing-topic",
      "completed",
    ]),
  })
  .strict();
const contextDeletionSchema = z.discriminatedUnion("schemaVersion", [
  trashFirstDeletionSchema,
  trashFirstDeletionSchema.extend({
    schemaVersion: z.literal(3),
    flow: z.literal("clone-after-topic"),
    primarySwitch: z.never().optional(),
  }),
  // A separate, persisted authorization: the exact owned directory as a
  // whole, *only* after native removal. It is not a clean-copy snapshot.
  trashFirstDeletionSchema
    .omit({
      head: true,
      fingerprint: true,
      primaryFingerprint: true,
      primarySurvivorsFingerprint: true,
      primaryHistoryFingerprint: true,
    })
    .extend({
      schemaVersion: z.literal(4),
      flow: z.literal("clone-after-topic"),
      primaryTopicAbsent: z.literal(true),
      primaryHead: z.null(),
      primarySwitch: z.never().optional(),
      aheadCount: z.literal(0),
      cloneRoot: inodeSchema,
      cloneGit: inodeSchema,
    }),
]);
export interface WholeCopyIdentity {
  kind: "whole-copy";
  owner: TopicContextRef;
  path: string;
  cloneRoot: z.infer<typeof inodeSchema>;
  cloneGit: z.infer<typeof inodeSchema>;
  sourceRoot: z.infer<typeof inodeSchema>;
  sourceGit: z.infer<typeof inodeSchema>;
}
export interface CloneRemovalBaseline {
  owner: TopicContextRef;
  path: string;
  head: string;
  fingerprint: string;
  sourceRoot: { dev: number; ino: number };
  sourceGit: { dev: number; ino: number };
  primaryHead: string | null;
  aheadCount: number;
}
export type ContextDeletionPlan = z.infer<typeof contextDeletionSchema>;
export interface ContextCloneDeletionResult {
  token: string;
  owner: TopicContextRef;
  status: "success" | "partial" | "failed";
  stage: ContextDeletionPlan["stage"];
  message: string;
  cloneRemoved?: boolean;
}
export type CloneDeletionPlan = z.infer<typeof deletionSchema>;
export interface CloneDeletionResult {
  token: string;
  owner: TopicContextRef;
  status: "success" | "partial" | "failed";
  stage: CloneDeletionPlan["stage"];
  message: string;
}
export interface CloneDeletionCallbacks {
  /** Must address this prepared owner and be safe to retry after an uncertain result. */
  removeTopic?: () => Promise<void>;
  /** Must move this exact owned directory to recoverable trash, never rm recursively. */
  trashItem: (canonicalOwnedClonePath: string) => Promise<void>;
}
type Repository = { projectPath: string; sourceCommonDir: string };

/** Standalone owned repositories; never resolve a topic to the primary checkout. */
export class CloneManager {
  readonly store: CloneStore;
  private readonly env: NodeJS.ProcessEnv;
  private readonly readStore: CloneStore;
  constructor(
    private readonly home: string,
    readonly runner: Pick<Runner, "command">,
  ) {
    this.store = new CloneStore(home);
    this.readStore = new CloneStore(home, "read-only");
    this.env = {
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GIT_OPTIONAL_LOCKS: "0",
    };
    for (const key of Object.keys(process.env))
      if (key.startsWith("GIT_") && !(key in this.env))
        this.env[key] = undefined;
    for (const key of [
      "GIT_DIR",
      "GIT_WORK_TREE",
      "GIT_COMMON_DIR",
      "GIT_INDEX_FILE",
      "GIT_OBJECT_DIRECTORY",
      "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "GIT_CONFIG",
      "GIT_CONFIG_COUNT",
    ])
      this.env[key] = undefined;
  }
  private async git(
    args: string[],
    cwd: string,
    owner?: WorktreeRecord,
    beforeCommand?: () => void,
    store = this.store,
  ) {
    await store.assertRoot();
    await noSymlinks(cwd);
    await noSymlinks(path.join(cwd, ".git"));
    if (owner) await store.assertOwned(owner);
    beforeCommand?.();
    const result = await this.runner.command(
      "git",
      ["-c", "core.hooksPath=/dev/null", ...args],
      cwd,
      this.env,
    );
    await store.assertRoot();
    await noSymlinks(cwd);
    await noSymlinks(path.join(cwd, ".git"));
    if (owner) await store.assertOwned(owner);
    return result.stdout;
  }
  /** One Git process observes all repository paths; malformed output fails closed. */
  private async gitPaths(
    cwd: string,
    owner?: WorktreeRecord,
    store = this.store,
  ) {
    const raw = await this.git(
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
        "--absolute-git-dir",
      ],
      cwd,
      owner,
      undefined,
      store,
    );
    const values = raw.replace(/\n$/, "").split("\n");
    if (values.length !== 3 || values.some((value) => !path.isAbsolute(value)))
      throw Error(tr("host.couldNotVerifyTheGitRepositoryPaths"));
    return { top: values[0]!, common: values[1]!, git: values[2]! };
  }
  /** Single command, one observation: checkout paths, peeled commit and branch.
   * Display only. The independent branch check at the end remains mandatory. */
  private async formGitIdentity(git: (args: string[]) => Promise<string>) {
    const raw = await git([
      "rev-parse",
      "--path-format=absolute",
      "--show-toplevel",
      "--git-common-dir",
      "--absolute-git-dir",
      "HEAD^{commit}",
      "--abbrev-ref",
      "HEAD",
    ]);
    const parts = raw.replace(/\n$/, "").split("\n");
    if (
      parts.length !== 5 ||
      parts.slice(0, 3).some((value) => !path.isAbsolute(value)) ||
      !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(parts[3]) ||
      !parts[4]
    )
      throw unavailable();
    return { top: parts[0], common: parts[1], git: parts[2], branch: parts[4] };
  }
  private async repository(
    project: Project,
    store = this.store,
  ): Promise<Repository> {
    if (!project || !path.isAbsolute(project.path)) throw unavailable();
    const canonical = await realpath(project.path);
    await noSymlinks(canonical);
    const paths = await this.gitPaths(canonical, undefined, store);
    if ((await realpath(paths.top)) !== canonical)
      throw Error(tr("host.selectTheRootFolderOfTheGitProject"));
    const common = await realpath(paths.common);
    const git = await realpath(paths.git);
    await noSymlinks(common);
    if (common !== git)
      throw Error(
        tr("host.theProjectPointsToAnExternalLinkedWorktreeInsteadOf"),
      );
    return { projectPath: canonical, sourceCommonDir: common };
  }
  private async legacyRecords(projectId?: string): Promise<WorktreeRecord[]> {
    const file = path.join(this.home, ".goga/desktop/worktrees/registry.json");
    await noSymlinks(file);
    let handle;
    try {
      handle = await open(
        file,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > 16 * 1024 * 1024 ||
        (info.mode & 0o077) !== 0
      )
        throw unavailable();
      const doc = z
        .object({
          schemaVersion: z.literal(1),
          revision: z.string().uuid(),
          records: z.array(worktreeRecordSchema).max(100000),
        })
        .strict()
        .parse(JSON.parse(await handle.readFile("utf8")));
      return doc.records
        .filter((r) => projectId === undefined || r.projectId === projectId)
        .map((r) => ({
          ...r,
          storageKind: "linked",
          compatibility: "legacy-linked",
          state: "conflict",
          reason: "legacy-linked",
        }));
    } finally {
      await handle.close();
    }
  }
  private async validate(
    record: WorktreeRecord,
    readStore?: CloneStore,
    mode: "standard" | "physical" | "launch-form" = "standard",
  ): Promise<{
    state: "ready" | "missing" | "conflict";
    reason?: WorktreeRecord["reason"];
    operationBinding?: string;
  }> {
    const store = readStore ?? this.store;
    const git = (args: string[]) =>
      this.git(args, record.path, record, undefined, store);
    try {
      await store.assertRoot();
      try {
        await lstat(record.path);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT")
          return { state: "missing", reason: "missing" };
        throw error;
      }
      await store.assertOwned(record);
      const source = await this.repository(
        {
          id: record.projectId,
          name: "",
          path: record.projectPath,
        },
        store,
      );
      if (source.sourceCommonDir !== record.sourceCommonDir)
        return { state: "conflict", reason: "repository" };
      for (const relative of ["objects", "objects/info", "config", "index"])
        await noSymlinks(path.join(record.gitCommonDir, relative));
      const config = await lstat(path.join(record.gitCommonDir, "config"));
      if (!config.isFile() || config.nlink !== 1)
        return { state: "conflict", reason: "repository" };
      const alternates = path.join(
        record.gitCommonDir,
        "objects/info/alternates",
      );
      await noSymlinks(alternates);
      try {
        const h = await open(
          alternates,
          constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
        );
        try {
          if (!(await h.stat()).isFile() || (await h.readFile("utf8")).trim())
            return { state: "conflict", reason: "repository" };
        } finally {
          await h.close();
        }
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const formIdentity =
        mode === "launch-form" ? await this.formGitIdentity(git) : undefined;
      const {
        top,
        common,
        git: gitDir,
      } = formIdentity ?? (await this.gitPaths(record.path, record, store));
      if (
        (await realpath(top)) !== record.path ||
        (await realpath(common)) !== record.gitCommonDir ||
        (await realpath(gitDir)) !== record.gitCommonDir
      )
        return { state: "conflict", reason: "repository" };
      const branch =
        formIdentity?.branch ??
        (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim();
      let operationBinding: string | undefined;
      if (mode === "physical") {
        // Physical ownership is not continuation authority. The caller must
        // independently admit the durable native journal before any write.
      } else if (branch === "HEAD" && readStore)
        operationBinding = await readRebaseBinding(record, git);
      else if (branch !== record.branch)
        return { state: "conflict", reason: "branch" };
      if (!formIdentity) await git(["rev-parse", "--verify", "HEAD^{commit}"]);
      const index = await lstat(path.join(record.gitCommonDir, "index"));
      if (!index.isFile() || index.nlink !== 1)
        return { state: "conflict", reason: "repository" };
      if (
        record.preparation &&
        (await git(["status", "--porcelain", "--untracked-files=all"])).trim()
      )
        return { state: "conflict", reason: "ambiguous-add" };
      const remote = (
        await git(["remote", "get-url", "desktop-source"])
      ).trim();
      const remotes = (await git(["remote"])).trim().split("\n");
      const pushUrl = (
        await git(["remote", "get-url", "--push", "desktop-source"])
      ).trim();
      if (remote !== record.projectPath || pushUrl !== "/dev/null")
        return { state: "conflict", reason: "repository" };
      // Discovery validates persisted physical trust, not a guessed native env.
      // Exchange prepare/verify checks effective endpoints under the final child env.
      if (remotes.includes("origin"))
        await assertClonePublicationOrigin(
          this.home,
          this.runner,
          record,
          mode === "launch-form",
        );
      await store.assertOwned(record);
      if (readStore && mode !== "physical") {
        if (operationBinding) {
          if (operationBinding !== (await readRebaseBinding(record, git)))
            throw unavailable();
        } else if (
          (await git(["rev-parse", "--abbrev-ref", "HEAD"])).trim() !==
          record.branch
        )
          throw unavailable();
      }
      return {
        state: "ready",
        ...(operationBinding ? { operationBinding } : {}),
      };
    } catch (error) {
      if (error instanceof RunnerShutdownError) throw error;
      assertReadActive();
      return { state: "conflict", reason: "ownership" };
    }
  }
  private async refresh(record: WorktreeRecord): Promise<WorktreeRecord> {
    if (record.state === "deleting" || record.deletedAt) return record;
    const actual = await this.validate(record);
    assertReadActive();
    if (
      !record.preparation &&
      actual.state === "conflict" &&
      actual.reason === "branch"
    ) {
      const display = await this.validate(record, this.readStore);
      if (display.state === "ready" && display.operationBinding) {
        // A stopped rebase is a temporary detached context, not a new owner.
        // Keep strict launch/save admission unavailable, but do NOT rewrite the
        // durable registry revision that the native journal is bound to.
        return { ...record, state: "conflict", reason: "branch" };
      }
    }

    if (actual.state !== "ready" && record.preparation) {
      actual.state = "conflict";
      actual.reason = "ambiguous-add";
    }
    const preparation =
      actual.state === "ready"
        ? undefined
        : record.preparation
          ? ("ambiguous" as const)
          : undefined;
    if (
      actual.state === record.state &&
      actual.reason === record.reason &&
      preparation === record.preparation
    )
      return record;
    return this.store.update(
      {
        ...record,
        ...actual,
        reason: actual.reason,
        preparation,
        revision: randomUUID(),
      },
      record.revision,
    );
  }
  private async prepare(
    project: Project,
    identity: TopicContextIdentity,
    repository: Repository,
    oid: string,
    isNew: boolean,
  ): Promise<WorktreeRecord> {
    const location = managedCloneLocation(
      this.home,
      { id: project.id, path: repository.projectPath },
      repository.sourceCommonDir,
      identity,
    );
    const existing = (await this.store.read()).records.find(
      (r) => r.contextId === location.contextId,
    );
    if (existing) {
      if (existing.deletedAt) throw deleted();
      const current = await this.refresh(existing);
      if (current.state === "ready") return current;
      // Recreating a missing clone may lose the sole copy of unique commits.
      // Only explicit recovery can remove/reuse its ownership reservation.
      throw ambiguous();
    }
    const pending: WorktreeRecord = {
      ...identity,
      ...repository,
      ...location,
      gitCommonDir: path.join(location.path, ".git"),
      storageKind: "clone",
      ownership: "managed",
      state: "missing",
      preparation: "pending",
      revision: randomUUID(),
    };
    return withCloneGitSettings(
      {
        root: repository.projectPath,
        gitDir: repository.sourceCommonDir,
        git: (args) => this.git(args, repository.projectPath),
      },
      async (settings) => {
        await this.store.reserve(pending);
        try {
          await this.store.assertOwned(pending, false);
          await settings.verify();
          await this.git(
            [
              "clone",
              ...settings.args,
              "--no-local",
              "--no-hardlinks",
              "--no-checkout",
              "--origin",
              "desktop-source",
              ...(!isNew ? ["--branch", identity.branch] : []),
              "--",
              repository.projectPath,
              pending.path,
            ],
            repository.projectPath,
          );
          await this.store.assertOwned(pending, false);
          await this.store.claimGit(pending);
          // desktop-source is transport-only, never a publication destination.
          await this.git(
            ["config", "--local", "remote.desktop-source.pushurl", "/dev/null"],
            pending.path,
            pending,
          );
          await this.git(
            ["remote", "add", "origin", repository.projectPath],
            pending.path,
            pending,
          );
          if (isNew)
            await this.git(
              ["checkout", "--no-track", "-b", identity.branch, oid, "--"],
              pending.path,
              pending,
            );
          else {
            const actual = (
              await this.git(
                [
                  "rev-parse",
                  "--verify",
                  `refs/heads/${identity.branch}^{commit}`,
                ],
                pending.path,
                pending,
              )
            ).trim();
            if (actual !== oid) throw changed();
            await this.git(
              ["checkout", identity.branch, "--"],
              pending.path,
              pending,
            );
          }
        } catch {
          const reconciled = await this.refresh(pending);
          if (reconciled.state === "ready") return reconciled;
          throw ambiguous();
        }
        const ready = await this.refresh(pending);
        if (ready.state !== "ready") throw unavailable();
        return ready;
      },
    );
  }

  async ensure(
    project: Project,
    input: TopicContextIdentity,
  ): Promise<WorktreeRecord> {
    return this.ensureInternal(project, input, false);
  }
  /** Explicit opt-in only: keep the legacy linked checkout and its registry intact. */
  async migrateLegacy(
    project: Project,
    input: TopicContextIdentity,
  ): Promise<WorktreeRecord> {
    return this.ensureInternal(project, input, true);
  }
  private async ensureInternal(
    project: Project,
    input: TopicContextIdentity,
    migrate: boolean,
  ): Promise<WorktreeRecord> {
    const identity = topicContextIdentitySchema.parse(input);
    if (identity.projectId !== project.id) throw unavailable();
    const repository = await this.repository(project);
    const location = managedCloneLocation(
      this.home,
      { id: project.id, path: repository.projectPath },
      repository.sourceCommonDir,
      identity,
    );
    return this.store.withRepositoryLock(location.repositoryKey, async () => {
      const existing = (await this.store.read()).records.find(
        (r) => r.contextId === location.contextId,
      );
      if (existing) {
        if (existing.deletedAt) throw deleted();
        const row = await this.refresh(existing);
        if (row.state !== "ready") throw ambiguous();
        return row;
      }
      const hasLegacy = (await this.legacyRecords(project.id)).some(
        (r) =>
          sameIdentity(r, identity) && r.projectPath === repository.projectPath,
      );
      if ((!migrate && hasLegacy) || (migrate && !hasLegacy)) throw legacy();
      await this.git(
        ["check-ref-format", `refs/heads/${identity.branch}`],
        repository.projectPath,
      );
      const oid = (
        await this.git(
          ["rev-parse", "--verify", `refs/heads/${identity.branch}^{commit}`],
          repository.projectPath,
        )
      ).trim();
      return this.prepare(project, identity, repository, oid, false);
    });
  }
  async create(
    project: Project,
    input: { year: string; branch: string; baseRef: string },
  ): Promise<WorktreeRecord> {
    const request = createSchema.parse(input),
      topic = normalize(request.branch);
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(topic) || topic.length > 180)
      throw Error(tr("host.theBranchNameDoesNotFormAValidTopic"));
    const identity = {
      projectId: project.id,
      year: request.year,
      topic,
      branch: request.branch,
    };
    const repository = await this.repository(project);
    const location = managedCloneLocation(
      this.home,
      { id: project.id, path: repository.projectPath },
      repository.sourceCommonDir,
      identity,
    );
    return this.store.withRepositoryLock(location.repositoryKey, async () => {
      const records = [
        ...(await this.store.read()).records,
        ...(await this.legacyRecords(project.id)),
      ];
      if (
        records.some(
          (r) =>
            r.projectId === project.id &&
            r.year === request.year &&
            normalize(r.topic) === topic &&
            r.deletedAt,
        )
      )
        throw deleted();
      if (
        records.some(
          (r) =>
            r.projectId === project.id &&
            r.year === request.year &&
            normalize(r.topic) === topic,
        )
      )
        throw Error(
          tr("host.aTopicWithTheSameNormalizedNameAlreadyExists"),
        );
      await this.git(
        ["check-ref-format", `refs/heads/${request.branch}`],
        repository.projectPath,
      );
      const refs = (
        await this.git(
          [
            "for-each-ref",
            "--format=%(refname:short)",
            "refs/heads",
            "refs/remotes",
          ],
          repository.projectPath,
        )
      )
        .trim()
        .split("\n")
        .filter(Boolean);
      if (
        refs.some(
          (ref) =>
            normalize(ref) === topic ||
            (ref.includes("/") &&
              normalize(ref.slice(ref.indexOf("/") + 1)) === topic),
        )
      )
        throw Error(tr("host.theTopicOrBranchAlreadyExists"));
      const history = path.join(
        repository.projectPath,
        ".goga/history",
        request.year,
        topic,
      );
      await noSymlinks(history);
      try {
        await lstat(history);
        throw Error(tr("host.theTopicDirectoryAlreadyExists"));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      }
      const oid = (
        await this.git(
          [
            "rev-parse",
            "--verify",
            "--end-of-options",
            `${request.baseRef}^{commit}`,
          ],
          repository.projectPath,
        )
      ).trim();
      const record = await this.prepare(
        project,
        identity,
        repository,
        oid,
        true,
      );
      await ensureCloneTopicDirectory(record);
      return record;
    });
  }
  async resolve(input: TopicContextRef): Promise<WorktreeRecord> {
    const ref = topicContextRefSchema.parse(input);
    const initial = (await this.store.read()).records.find(
      (r) => r.contextId === ref.contextId,
    );
    if (!initial || !sameIdentity(initial, ref)) {
      if (
        (await this.legacyRecords(ref.projectId)).some(
          (r) => r.contextId === ref.contextId,
        )
      )
        throw legacy();
      throw unavailable();
    }
    return this.store.withRepositoryLock(initial.repositoryKey, async () => {
      const row = (await this.store.read()).records.find(
        (r) => r.contextId === ref.contextId,
      );
      if (!row || !sameIdentity(row, ref)) throw unavailable();
      if (row.revision !== ref.revision) throw changed();
      const current = await this.refresh(row);
      if (current.state !== "ready") throw unavailable();
      if (current.revision !== ref.revision) throw changed();
      return current;
    });
  }
  /** Host-only display admission. Never refreshes a row, takes a lifecycle lock,
   * or makes this owner available to the ordinary resolver and write operations. */
  resolveGitRead(input: TopicContextRef) {
    return this.readOwner(input, "standard");
  }
  /** Initial form reads only; do not use this resolver for writes or launch. */
  resolveFormGitRead(input: TopicContextRef) {
    return this.readOwner(input, "launch-form");
  }
  private async readOwner(
    input: TopicContextRef,
    mode: "standard" | "launch-form",
  ): Promise<{
    record: WorktreeRecord;
    operationBinding?: string;
  }> {
    return withOfflineGitReadScope(async () => {
      const ref = topicContextRefSchema.parse(input);
      const initial = (await this.readStore.read()).records.find(
        (r) => r.contextId === ref.contextId,
      );
      if (!initial || !sameIdentity(initial, ref)) throw unavailable();
      if (initial.revision !== ref.revision) throw changed();
      if (
        initial.preparation ||
        initial.deletedAt ||
        !(
          (initial.state === "ready" && initial.reason === undefined) ||
          (initial.state === "conflict" && initial.reason === "branch")
        )
      )
        throw unavailable();
      const result = await this.validate(initial, this.readStore, mode);
      if (
        result.state !== "ready" ||
        (initial.state !== "ready" && !result.operationBinding)
      )
        throw unavailable();
      const current = (await this.readStore.read()).records.find(
        (r) => r.contextId === ref.contextId,
      );
      if (JSON.stringify(current) !== JSON.stringify(initial)) throw changed();
      await this.readStore.assertOwned(initial);
      assertReadActive();
      return {
        record: initial,
        ...(result.operationBinding
          ? { operationBinding: result.operationBinding }
          : {}),
      };
    });
  }
  /** Assistant chat identity: verify the physical copy without a Git command or write. */
  // Archive eligibility must not mistake a routine revision/HEAD change for
  // deletion. Ask the private registry for the current reference; only a
  // recorded deletion/absence is authoritative. I/O or owner doubt throws.
  async assistantArchiveRef(ref:TopicContextRef):Promise<TopicContextRef|null>{
    const record=(await this.readStore.read()).records.find(r=>r.contextId===ref.contextId);
    if(!record||record.deletedAt)return null;
    if(!sameIdentity(record,ref))throw changed();
    return worktreeContextRef(record);
  }
  async assistantWorkspace(ref: TopicContextRef, primaryPath: string) {
    const first = (await this.readStore.read()).records.find(
      (r) => r.contextId === ref.contextId,
    );
    if (
      !first ||
      !sameIdentity(first, ref) ||
      first.projectPath !== primaryPath ||
      first.revision !== ref.revision ||
      first.storageKind !== "clone" ||
      first.ownership !== "managed" ||
      first.preparation ||
      first.deletedAt ||
      !["ready", "conflict"].includes(first.state)
    ) throw unavailable();
    const { nonce, root } = await this.readStore.assertOwnedIdentity(first);
    const current = (await this.readStore.read()).records.find(
      (r) => r.contextId === ref.contextId,
    );
    if (JSON.stringify(first) !== JSON.stringify(current)) throw changed();
    return {
      nonce,
      workdir: { path: first.path, dev: BigInt(root.dev), ino: BigInt(root.ino) },
    };
  }
  /** Host-only physical capability. No registry repair and no operation parsing.
   * Not a resolved launch/save context: native handlers still require a receipt. */
  async resolveNativeOperationOwner(
    input: TopicContextRef,
  ): Promise<WorktreeRecord> {
    return withOfflineGitReadScope(async () => {
      const ref = topicContextRefSchema.parse(input);
      const initial = (await this.readStore.read()).records.find(
        (r) => r.contextId === ref.contextId,
      );
      if (
        !initial ||
        !sameIdentity(initial, ref) ||
        initial.revision !== ref.revision ||
        initial.preparation ||
        initial.deletedAt ||
        !(
          (initial.state === "ready" && initial.reason === undefined) ||
          (initial.state === "conflict" && initial.reason === "branch")
        )
      )
        throw unavailable();
      if (
        (await this.validate(initial, this.readStore, "physical")).state !==
        "ready"
      )
        throw unavailable();
      const current = (await this.readStore.read()).records.find(
        (r) => r.contextId === ref.contextId,
      );
      if (JSON.stringify(current) !== JSON.stringify(initial)) throw changed();
      await this.readStore.assertOwned(initial);
      return initial;
    });
  }
  /** Revalidate a previously admitted native owner without Git, registry repair
   * or registry locks. This is not standalone launch/write authority: callers
   * retain entry/exit physical Git admission and the durable operation journal. */
  async assertNativeOperationOwnerRecord(
    expected: WorktreeRecord,
  ): Promise<void> {
    const current = (await this.readStore.read()).records.find(
      (record) => record.contextId === expected.contextId,
    );
    if (JSON.stringify(current) !== JSON.stringify(expected)) throw changed();
    await this.readStore.assertOwned(expected);
  }
  /** Host-only completion check for an already-authorized operation. This grants
   * no resolved context and never repairs the persisted conflict/branch row. */
  async verifyGitOperationOwner(
    input: TopicContextRef,
    expected: WorktreeRecord,
  ): Promise<void> {
    return withOfflineGitReadScope(async () => {
      const ref = topicContextRefSchema.parse(input);
      const initial = (await this.readStore.read()).records.find(
        (r) => r.contextId === ref.contextId,
      );
      if (!initial || !sameIdentity(initial, ref)) throw unavailable();
      if (
        initial.revision !== ref.revision ||
        JSON.stringify(initial) !== JSON.stringify(expected)
      )
        throw changed();
      if (
        initial.preparation ||
        initial.deletedAt ||
        !(
          (initial.state === "ready" && initial.reason === undefined) ||
          (initial.state === "conflict" && initial.reason === "branch")
        )
      )
        throw unavailable();
      const assertNoOperation = async () => {
        for (const name of [
          "MERGE_HEAD",
          "CHERRY_PICK_HEAD",
          "REVERT_HEAD",
          "REBASE_HEAD",
          "AUTO_MERGE",
          "rebase-merge",
          "rebase-apply",
          "sequencer",
          "BISECT_START",
        ]) {
          let present = false;
          try {
            await lstat(path.join(initial.gitCommonDir, name));
            present = true;
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          }
          if (present) throw unavailable();
        }
      };
      await assertNoOperation();
      const result = await this.validate(initial, this.readStore);
      if (result.state !== "ready" || result.operationBinding)
        throw unavailable();
      const current = (await this.readStore.read()).records.find(
        (r) => r.contextId === ref.contextId,
      );
      if (JSON.stringify(current) !== JSON.stringify(initial)) throw changed();
      await this.readStore.assertOwned(initial);
      await assertNoOperation();
      assertReadActive();
    });
  }
  async list(projectId?: string): Promise<WorktreeRecord[]> {
    return [
      ...(await this.store.read()).records.filter(
        (r) => projectId === undefined || r.projectId === projectId,
      ),
      ...(await this.legacyRecords(projectId)),
    ];
  }
  async reconcile(projectId?: string): Promise<WorktreeRecord[]> {
    for (const record of (await this.store.read()).records.filter(
      (r) => projectId === undefined || r.projectId === projectId,
    ))
      await this.store.withRepositoryLock(record.repositoryKey, async () => {
        const latest = (await this.store.read()).records.find(
          (r) => r.contextId === record.contextId,
        );
        if (latest) await this.refresh(latest);
      });
    return this.list(projectId);
  }

  private deletionFile(token: string) {
    z.string().uuid().parse(token);
    return path.join(this.store.root, `.deletion-${token}.json`);
  }
  private async readDeletion(token: string): Promise<CloneDeletionPlan> {
    await this.store.assertRoot();
    const file = this.deletionFile(token);
    await noSymlinks(file);
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > 16 * 1024 * 1024 ||
        (info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid())
      )
        throw unavailable();
      const plan = deletionSchema.parse(
        JSON.parse(await handle.readFile("utf8")),
      );
      if (
        plan.token !== token ||
        plan.archives.some(
          (entry, index) =>
            entry.destination !==
            `refs/desktop/archive/${plan.owner.contextId}/${token}/${index}`,
        )
      )
        throw unavailable();
      return plan;
    } finally {
      await handle.close();
    }
  }
  private async writeDeletion(
    plan: CloneDeletionPlan | ContextDeletionPlan,
    create = false,
  ) {
    (plan.schemaVersion === 1 ? deletionSchema : contextDeletionSchema).parse(
      plan,
    );
    await this.store.assertRoot();
    const file =
        plan.schemaVersion === 1
          ? this.deletionFile(plan.token)
          : this.contextDeletionFile(plan.token),
      temp = `${file}.${randomUUID()}.tmp`;
    await noSymlinks(file);
    if (create) {
      const handle = await open(file, "wx", 0o600);
      try {
        await handle.writeFile(JSON.stringify(plan));
        await handle.sync();
      } finally {
        await handle.close();
      }
    } else {
      try {
        const handle = await open(temp, "wx", 0o600);
        try {
          await handle.writeFile(JSON.stringify(plan));
          await handle.sync();
        } finally {
          await handle.close();
        }
        await this.store.assertRoot();
        await noSymlinks(file);
        await rename(temp, file);
      } finally {
        await unlink(temp).catch(() => {});
      }
    }
    const directory = await open(
      this.store.root,
      constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW,
    );
    try {
      await directory.sync();
    } finally {
      await directory.close();
    }
  }
  private deletionGuards(input: { active: boolean; current: boolean }) {
    const guards = guardsSchema.parse(input);
    if (guards.active)
      throw Error(tr("host.cannotDeleteTheCloneWhileAProcessIsRunningIn"));
    if (guards.current)
      throw Error(tr("host.selectAnotherTopicFirstTheCurrentTopicCannotBeDeleted"));
  }
  private async inode(target: string) {
    await noSymlinks(target);
    const info = await lstat(target);
    if (!info.isDirectory()) throw unavailable();
    return { dev: info.dev, ino: info.ino };
  }
  private async deletionSnapshot(record: WorktreeRecord) {
    if ((await this.validate(record)).state !== "ready") throw unavailable();
    const status = await this.git(
      [
        "status",
        "--porcelain=v1",
        "--untracked-files=all",
        "--ignored=matching",
      ],
      record.path,
      record,
    );
    if (status.trim())
      throw Error(
        tr("host.theCloneContainsLocalChangesOrFilesToPreserveIncluding"),
      );
    const head = oidSchema.parse(
      (
        await this.git(
          ["rev-parse", "--verify", "HEAD^{commit}"],
          record.path,
          record,
        )
      ).trim(),
    );
    const refs = (
      await this.git(
        ["for-each-ref", "--format=%(refname)%00%(objectname)", "refs"],
        record.path,
        record,
      )
    ).trim();
    const reflog = (
      await this.git(
        ["reflog", "show", "--all", "--format=%H"],
        record.path,
        record,
      )
    ).trim();
    const tips = new Set([head]);
    for (const line of refs.split("\n").filter(Boolean))
      tips.add(oidSchema.parse(line.slice(line.indexOf("\0") + 1)));
    for (const line of reflog.split("\n").filter(Boolean))
      tips.add(oidSchema.parse(line));
    const fingerprint = createHash("sha256")
      .update(JSON.stringify([head, refs, reflog]))
      .digest("hex");
    return {
      head,
      fingerprint,
      tips: [...tips].sort(),
      sourceRoot: await this.inode(record.projectPath),
      sourceGit: await this.inode(record.sourceCommonDir!),
    };
  }
  async prepareDeletion(
    ref: TopicContextRef,
    guards: { active: boolean; current: boolean },
  ): Promise<CloneDeletionPlan> {
    this.deletionGuards(guards);
    const initial = await this.resolve(ref);
    return this.store.withRepositoryLock(initial.repositoryKey, async () => {
      const row = (await this.store.read()).records.find(
        (r) => r.contextId === initial.contextId,
      );
      if (!row || row.revision !== ref.revision || row.state !== "ready")
        throw changed();
      const snapshot = await this.deletionSnapshot(row),
        token = randomUUID();
      const plan: CloneDeletionPlan = {
        schemaVersion: 1,
        token,
        owner: worktreeContextRef(row),
        path: row.path,
        projectPath: row.projectPath,
        sourceCommonDir: row.sourceCommonDir!,
        sourceRoot: snapshot.sourceRoot,
        sourceGit: snapshot.sourceGit,
        head: snapshot.head,
        fingerprint: snapshot.fingerprint,
        recordRevision: row.revision,
        archives: snapshot.tips.map((oid, index) => ({
          oid,
          destination: `refs/desktop/archive/${row.contextId}/${token}/${index}`,
          verified: false,
        })),
        stage: "prepared",
        expiresAt: Date.now() + 120000,
        deletionRevision: randomUUID(),
        tombstoneRevision: randomUUID(),
      };
      await this.writeDeletion(plan, true);
      return plan;
    });
  }
  private async assertDeletionSnapshot(
    plan: CloneDeletionPlan,
    row: WorktreeRecord,
  ) {
    if (
      row.revision !== plan.recordRevision ||
      row.path !== plan.path ||
      row.projectPath !== plan.projectPath ||
      row.sourceCommonDir !== plan.sourceCommonDir ||
      !sameIdentity(row, plan.owner)
    )
      throw changed();
    const fresh = await this.deletionSnapshot(row);
    if (
      fresh.head !== plan.head ||
      fresh.fingerprint !== plan.fingerprint ||
      JSON.stringify(fresh.sourceRoot) !== JSON.stringify(plan.sourceRoot) ||
      JSON.stringify(fresh.sourceGit) !== JSON.stringify(plan.sourceGit)
    )
      throw changed();
  }
  private async finishDeletion(plan: CloneDeletionPlan, row: WorktreeRecord) {
    if (!plan.deletedAt) throw changed();
    if (
      !sameIdentity(row, plan.owner) ||
      row.path !== plan.path ||
      row.projectPath !== plan.projectPath ||
      row.sourceCommonDir !== plan.sourceCommonDir
    )
      throw changed();
    if (
      JSON.stringify(await this.inode(row.projectPath)) !==
        JSON.stringify(plan.sourceRoot) ||
      JSON.stringify(await this.inode(row.sourceCommonDir!)) !==
        JSON.stringify(plan.sourceGit)
    )
      throw changed();
    try {
      await lstat(row.path);
      throw changed();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    for (const archive of plan.archives)
      if (
        !archive.verified ||
        (
          await this.git(
            ["rev-parse", "--verify", archive.destination],
            row.projectPath,
          )
        ).trim() !== archive.oid
      )
        throw changed();
    if (row.state === "deleting" && row.revision === plan.deletionRevision)
      row = await this.store.update(
        {
          ...row,
          state: "missing",
          reason: "missing",
          revision: plan.tombstoneRevision,
          deletedAt: plan.deletedAt,
        },
        row.revision,
      );
    else if (
      row.state !== "missing" ||
      row.revision !== plan.tombstoneRevision ||
      row.deletedAt !== plan.deletedAt
    )
      throw changed();
    plan.recordRevision = row.revision;
    plan.stage = "completed";
    await this.writeDeletion(plan);
  }
  async executeDeletion(
    token: string,
    guards: { active: boolean; current: boolean },
    callbacks: CloneDeletionCallbacks,
  ): Promise<CloneDeletionResult> {
    this.deletionGuards(guards);
    const initial = await this.readDeletion(token);
    const initialRecord = (await this.store.read()).records.find(
      (r) => r.contextId === initial.owner.contextId,
    );
    if (!initialRecord) throw unavailable();
    return this.store.withRepositoryLock(
      initialRecord.repositoryKey,
      async () => {
        const plan = await this.readDeletion(token);
        let row = (await this.store.read()).records.find(
          (r) => r.contextId === plan.owner.contextId,
        );
        if (!row) throw unavailable();
        const result = (
          status: CloneDeletionResult["status"],
          message: string,
        ): CloneDeletionResult => ({
          token,
          owner: plan.owner,
          stage: plan.stage,
          status,
          message,
        });
        if (plan.stage === "completed")
          return result(
            "success",
            tr("host.theCloneWasMovedToTrashAllGitTipsAre"),
          );
        if (plan.stage === "prepared" && Date.now() >= plan.expiresAt)
          throw changed();
        if (plan.stage === "trashed") {
          try {
            await this.finishDeletion(plan, row);
            return result(
              "success",
              tr("host.theCloneWasMovedToTrashArchiveRefsWereVerified"),
            );
          } catch {
            return result(
              "partial",
              tr("host.theMoveWasConfirmedButTheRegistryUpdateDidNot"),
            );
          }
        }
        if (
          plan.stage === "archiving" &&
          row.state === "deleting" &&
          row.revision === plan.deletionRevision &&
          plan.recordRevision !== row.revision
        ) {
          plan.recordRevision = row.revision;
          await this.writeDeletion(plan);
        }
        // A missing source after an uncertain trash callback is not proof of a
        // recoverable move. Preserve the journal; never invent success or retry rm.
        if (plan.stage === "trashing") {
          try {
            await lstat(row.path);
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT")
              return result(
                "partial",
                tr("host.theMoveToTrashHasAnUncertainOutcomeVerifyIt"),
              );
            throw error;
          }
        }
        await this.assertDeletionSnapshot(plan, row);
        try {
          if (plan.stage === "prepared") {
            plan.stage = "archiving";
            await this.writeDeletion(plan);
          }
          if (
            plan.stage === "archiving" &&
            row.state === "ready" &&
            row.revision === plan.recordRevision
          ) {
            row = await this.store.update(
              { ...row, state: "deleting", revision: plan.deletionRevision },
              row.revision,
            );
            plan.recordRevision = row.revision;
            await this.writeDeletion(plan);
          } else if (
            row.state !== "deleting" ||
            row.revision !== plan.deletionRevision
          )
            throw changed();
          if (plan.stage === "archiving") {
            for (const archive of plan.archives) {
              await this.assertDeletionSnapshot(plan, row);
              const old = (
                await this.git(
                  [
                    "for-each-ref",
                    "--format=%(objectname)",
                    archive.destination,
                  ],
                  row.projectPath,
                )
              ).trim();
              if (old && old !== archive.oid) throw changed();
              if (!old)
                await this.git(
                  [
                    "-c",
                    "gc.auto=0",
                    "fetch",
                    "--no-tags",
                    "--no-write-fetch-head",
                    "--no-auto-maintenance",
                    "--",
                    row.path,
                    `${archive.oid}:${archive.destination}`,
                  ],
                  row.projectPath,
                );
              const verified = (
                await this.git(
                  ["rev-parse", "--verify", archive.destination],
                  row.projectPath,
                )
              ).trim();
              if (verified !== archive.oid) throw changed();
              archive.verified = true;
              await this.writeDeletion(plan);
            }
            plan.stage = "archived";
            await this.writeDeletion(plan);
          }
          if (plan.stage === "archived" || plan.stage === "removing-topic") {
            await this.assertDeletionSnapshot(plan, row);
            plan.stage = "removing-topic";
            await this.writeDeletion(plan);
            await callbacks.removeTopic?.();
            plan.stage = "topic-removed";
            await this.writeDeletion(plan);
          }
          if (plan.stage === "topic-removed" || plan.stage === "trashing") {
            await this.assertDeletionSnapshot(plan, row);
            // Re-verify ALL archive destinations immediately before sole-owner loss.
            for (const archive of plan.archives)
              if (
                (
                  await this.git(
                    ["rev-parse", "--verify", archive.destination],
                    row.projectPath,
                  )
                ).trim() !== archive.oid
              )
                throw changed();
            plan.stage = "trashing";
            await this.writeDeletion(plan);
            await callbacks.trashItem(row.path);
            try {
              await lstat(row.path);
              throw Error(tr("host.trashDidNotRemoveTheOriginalDirectory"));
            } catch (error) {
              if ((error as NodeJS.ErrnoException).code !== "ENOENT")
                throw error;
            }
            plan.stage = "trashed";
            plan.deletedAt = new Date().toISOString();
            await this.writeDeletion(plan);
            await this.finishDeletion(plan, row);
          }
          return result(
            "success",
            tr("host.theCloneWasMovedToTrashAllGitTipsAre"),
          );
        } catch {
          assertReadActive();
          return result(
            "partial",
            tr("host.deletionWasPartiallyCompletedTheStepLogAndArchiveRefs"),
          );
        }
      },
    );
  }
  private contextDeletionFile(token: string) {
    z.string().uuid().parse(token);
    return path.join(this.store.root, `.context-deletion-${token}.json`);
  }
  /** New journals have a separate filename and strict version; legacy archive-first
   * journals can never enter the trash-first state machine. */
  async readContextDeletion(token: string): Promise<ContextDeletionPlan> {
    await this.store.assertRoot();
    const file = this.contextDeletionFile(token);
    await noSymlinks(file);
    const handle = await open(
      file,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const info = await handle.stat();
      if (
        !info.isFile() ||
        info.nlink !== 1 ||
        info.size > 1024 * 1024 ||
        (info.mode & 0o077) !== 0 ||
        (process.getuid && info.uid !== process.getuid())
      )
        throw unavailable();
      const plan = contextDeletionSchema.parse(
        JSON.parse(await handle.readFile("utf8")),
      );
      if (plan.token !== token) throw changed();
      return plan;
    } finally {
      await handle.close();
    }
  }
  async contextDeletionRecovery(
    projectId: string,
  ): Promise<ContextDeletionPlan[]> {
    await this.store.assertRoot();
    const result: ContextDeletionPlan[] = [];
    for (const name of await readdir(this.store.root)) {
      const match = /^\.context-deletion-([a-f0-9-]{36})\.json$/.exec(name);
      if (!match) continue;
      const plan = await this.readContextDeletion(match[1]);
      if (
        plan.owner.projectId === projectId &&
        plan.stage !== "completed" &&
        (plan.stage !== "prepared" || plan.expiresAt > Date.now())
      )
        result.push(plan);
    }
    return result;
  }
  private async primaryDeletionHead(
    row: WorktreeRecord,
  ): Promise<string | null> {
    const refs = (
      await this.git(
        [
          "for-each-ref",
          "--format=%(refname)%00%(objectname)",
          `refs/heads/${row.branch}`,
        ],
        row.projectPath,
      )
    ).trim();
    const exact = refs
      .split("\n")
      .find((line) => line.startsWith(`refs/heads/${row.branch}\0`));
    return exact ? oidSchema.parse(exact.slice(exact.indexOf("\0") + 1)) : null;
  }
  private async primaryDeletionFingerprint(
    row: WorktreeRecord,
    survivors = false,
    expectedBranch?: string,
  ) {
    const refs = await this.git(
      [
        "for-each-ref",
        "--format=%(refname)%00%(objectname)",
        "refs/heads",
        "refs/remotes",
      ],
      row.projectPath,
    );
    const head = await this.git(
      ["rev-parse", "--symbolic-full-name", "HEAD"],
      row.projectPath,
    );
    return createHash("sha256")
      .update(
        JSON.stringify([
          survivors
            ? refs
                .split("\n")
                .filter(
                  (line) => !line.startsWith(`refs/heads/${row.branch}\0`),
                )
                .join("\n")
            : refs,
          expectedBranch ? `refs/heads/${expectedBranch}\n` : head,
        ]),
      )
      .digest("hex");
  }
  private async primaryHistoryFingerprint(
    row: WorktreeRecord,
  ): Promise<string | null> {
    const root = path.join(
      row.projectPath,
      ".goga/history",
      row.year,
      row.topic,
    );
    const parts: unknown[] = [];
    const visit = async (target: string, depth = 0): Promise<void> => {
      if (depth > 32 || parts.length > 100000)
        throw Error(tr("host.theTopicDirectoryIsTooLargeToCheckSafely"));
      await noSymlinks(target);
      const info = await lstat(target);
      if (!info.isDirectory() && !info.isFile()) throw unavailable();
      parts.push([
        path.relative(root, target),
        info.ino,
        info.dev,
        info.size,
        info.mtimeMs,
        info.ctimeMs,
        info.mode,
      ]);
      if (info.isDirectory()) {
        for (const entry of (await readdir(target)).sort())
          await visit(path.join(target, entry), depth + 1);
      }
    };
    await noSymlinks(root);
    try {
      await lstat(root);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
    await visit(root);
    return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
  }
  async captureRemovalBaseline(
    ref: TopicContextRef,
  ): Promise<CloneRemovalBaseline> {
    const row = await this.resolve(ref),
      snapshot = await this.deletionSnapshot(row);
    const primaryHead = await this.primaryDeletionHead(row);
    const primary = new Set(
      primaryHead
        ? (await this.git(["rev-list", primaryHead], row.projectPath))
            .trim()
            .split("\n")
        : [],
    );
    const commits = (await this.git(["rev-list", snapshot.head], row.path, row))
      .trim()
      .split("\n");
    return {
      owner: worktreeContextRef(row),
      path: row.path,
      ...snapshot,
      primaryHead,
      aheadCount: commits.filter((oid) => !primary.has(oidSchema.parse(oid)))
        .length,
    };
  }
  private async wholeCopyIdentity(
    row: WorktreeRecord,
  ): Promise<WholeCopyIdentity> {
    if (
      row.ownership !== "managed" ||
      row.storageKind !== "clone" ||
      row.preparation ||
      row.deletedAt ||
      !row.sourceCommonDir
    )
      throw changed();
    // The private owner record binds the deterministic clone path and both
    // physical repositories. No path below the worktree is enumerated.
    await this.readStore.assertOwned(row);
    // A second registered worktree is outside the selected directory, but
    // depends on its .git. Consent for this copy must not break that other one.
    const worktrees = path.join(row.gitCommonDir, "worktrees");
    await noSymlinks(worktrees);
    let entries: string[];
    try {
      entries = await readdir(worktrees);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      entries = [];
    }
    for (const entry of entries) {
      const admin = path.join(worktrees, entry);
      await noSymlinks(admin);
      const handle = await open(
        path.join(admin, "gitdir"),
        constants.O_RDONLY | constants.O_NOFOLLOW,
      );
      let gitdir: string;
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 65536) throw changed();
        gitdir = (await handle.readFile("utf8")).replace(/\n$/, "");
      } finally {
        await handle.close();
      }
      if (!path.isAbsolute(gitdir) || path.basename(gitdir) !== ".git")
        throw changed();
      const directory = path.dirname(gitdir);
      const locked = await lstat(path.join(admin, "locked")).then(
        () => true,
        (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        },
      );
      // Git keeps registrations after temporary folders disappear. They live
      // inside the selected clone and need neither pruning nor user action.
      // A locked registration may instead refer to an offline drive; retain it.
      if (!locked) {
        try {
          await lstat(directory);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
          throw error;
        }
      }
      throw Error(
        tr("host.anotherWorkingDirectoryValue1UsesThisCopyDirectoryRemovingIt", { value1: locked ? tr("host.gitLocked") : "", directory: directory }),
      );
    }
    const identity = await this.git(
      [
        "rev-parse",
        "--path-format=absolute",
        "--show-toplevel",
        "--git-common-dir",
        "--absolute-git-dir",
        "--symbolic-full-name",
        "HEAD",
      ],
      row.path,
      row,
      undefined,
      this.readStore,
    );
    if (
      identity !==
      [
        row.path,
        row.gitCommonDir,
        row.gitCommonDir,
        `refs/heads/${row.branch}`,
        "",
      ].join("\n")
    )
      throw changed();
    return {
      kind: "whole-copy",
      owner: worktreeContextRef(row),
      path: row.path,
      cloneRoot: await this.inode(row.path),
      cloneGit: await this.inode(row.gitCommonDir),
      sourceRoot: await this.inode(row.projectPath),
      sourceGit: await this.inode(row.sourceCommonDir),
    };
  }
  async captureWholeCopyIdentity(
    input: TopicContextRef,
  ): Promise<WholeCopyIdentity> {
    const ref = topicContextRefSchema.parse(input);
    const row = (await this.readStore.read()).records.find(
      (r) => r.contextId === ref.contextId,
    );
    if (
      !row ||
      !sameIdentity(row, ref) ||
      row.revision !== ref.revision ||
      row.state !== "ready"
    )
      throw changed();
    return this.wholeCopyIdentity(row);
  }
  async prepareContextCleanup(
    ref: TopicContextRef,
    guards: { active: boolean; current: boolean },
    baseline?: CloneRemovalBaseline | WholeCopyIdentity,
    explicitWholeCopy = false,
  ): Promise<ContextDeletionPlan> {
    if (explicitWholeCopy) {
      this.deletionGuards({ ...guardsSchema.parse(guards), current: false });
      if (!baseline || !("kind" in baseline) || baseline.kind !== "whole-copy")
        throw changed();
      const initial = (await this.readStore.read()).records.find(
        (r) => r.contextId === ref.contextId,
      );
      if (!initial) throw changed();
      return this.store.withRepositoryLock(initial.repositoryKey, async () => {
        const fresh = await this.captureWholeCopyIdentity(ref);
        if (
          JSON.stringify(fresh) !== JSON.stringify(baseline) ||
          (await this.primaryDeletionHead(initial)) !== null
        )
          throw changed();
        const plan = contextDeletionSchema.parse({
          schemaVersion: 4,
          flow: "clone-after-topic",
          token: randomUUID(),
          owner: fresh.owner,
          path: fresh.path,
          projectPath: initial.projectPath,
          sourceCommonDir: initial.sourceCommonDir,
          sourceRoot: fresh.sourceRoot,
          sourceGit: fresh.sourceGit,
          cloneRoot: fresh.cloneRoot,
          cloneGit: fresh.cloneGit,
          primaryTopicAbsent: true,
          primaryHead: null,
          aheadCount: 0,
          stage: "prepared",
          expiresAt: Date.now() + 120000,
          recordRevision: fresh.owner.revision,
          deletionRevision: randomUUID(),
          tombstoneRevision: randomUUID(),
        });
        await this.writeDeletion(plan, true);
        return plan;
      });
    }
    if (baseline && "kind" in baseline) throw changed();
    return this.prepareContextDeletion(ref, guards, true, undefined, {
      baseline,
    });
  }
  async prepareContextDeletion(
    ref: TopicContextRef,
    guards: { active: boolean; current: boolean },
    primaryTopicAbsent = false,
    primarySwitch?: DeletionSwitch,
    cleanup?: { baseline?: CloneRemovalBaseline },
  ): Promise<ContextDeletionPlan> {
    this.deletionGuards({ ...guardsSchema.parse(guards), current: false });
    const initial = await this.resolve(ref);
    return this.store.withRepositoryLock(initial.repositoryKey, async () => {
      const row = (await this.store.read()).records.find(
        (r) => r.contextId === ref.contextId,
      );
      if (!row || row.revision !== ref.revision || row.state !== "ready")
        throw changed();
      const snapshot = await this.deletionSnapshot(row);
      const primaryHead = await this.primaryDeletionHead(row);
      if (cleanup) {
        if (primaryHead !== null || primarySwitch) throw changed();
        const baseline = cleanup.baseline;
        if (
          baseline &&
          (JSON.stringify(baseline.owner) !==
            JSON.stringify(worktreeContextRef(row)) ||
            baseline.path !== row.path ||
            baseline.head !== snapshot.head ||
            baseline.fingerprint !== snapshot.fingerprint ||
            JSON.stringify(baseline.sourceRoot) !==
              JSON.stringify(snapshot.sourceRoot) ||
            JSON.stringify(baseline.sourceGit) !==
              JSON.stringify(snapshot.sourceGit))
        )
          throw changed();
      }
      // Compare commit identities from the two local repositories. No fetch,
      // temporary refs, publication, or object writes are needed for this preview.
      const primaryCommits = new Set(
        primaryHead
          ? (await this.git(["rev-list", primaryHead], row.projectPath))
              .trim()
              .split("\n")
          : [],
      );
      const cloneCommits = (
        await this.git(["rev-list", snapshot.head], row.path, row)
      )
        .trim()
        .split("\n");
      const plan = contextDeletionSchema.parse({
        schemaVersion: cleanup ? 3 : 2,
        flow: cleanup ? "clone-after-topic" : "trash-first",
        token: randomUUID(),
        owner: worktreeContextRef(row),
        path: row.path,
        projectPath: row.projectPath,
        sourceCommonDir: row.sourceCommonDir!,
        sourceRoot: snapshot.sourceRoot,
        sourceGit: snapshot.sourceGit,
        head: snapshot.head,
        fingerprint: snapshot.fingerprint,
        primaryHead,
        primaryTopicAbsent,
        ...(primarySwitch ? { primarySwitch } : {}),
        primaryFingerprint: await this.primaryDeletionFingerprint(row),
        primarySurvivorsFingerprint: await this.primaryDeletionFingerprint(
          row,
          true,
        ),
        primaryHistoryFingerprint: await this.primaryHistoryFingerprint(row),
        aheadCount:
          cleanup?.baseline?.aheadCount ??
          cloneCommits.filter(
            (oid) => !primaryCommits.has(oidSchema.parse(oid)),
          ).length,
        stage: "prepared",
        expiresAt: Date.now() + 120000,
        recordRevision: row.revision,
        deletionRevision: randomUUID(),
        tombstoneRevision: randomUUID(),
      });
      await this.assertContextDeletionSnapshot(plan, row);
      await this.writeDeletion(plan, true);
      return plan;
    });
  }
  private assertContextDeletionOwner(
    plan: ContextDeletionPlan,
    row: WorktreeRecord,
  ) {
    if (
      row.contextId !== plan.owner.contextId ||
      !sameIdentity(row, plan.owner) ||
      row.path !== plan.path ||
      row.projectPath !== plan.projectPath ||
      row.sourceCommonDir !== plan.sourceCommonDir ||
      row.storageKind !== "clone" ||
      row.ownership !== "managed"
    )
      throw changed();
  }
  private async assertContextDeletionSource(
    plan: ContextDeletionPlan,
    row: WorktreeRecord,
  ) {
    this.assertContextDeletionOwner(plan, row);
    if (
      JSON.stringify(await this.inode(row.projectPath)) !==
        JSON.stringify(plan.sourceRoot) ||
      JSON.stringify(await this.inode(row.sourceCommonDir!)) !==
        JSON.stringify(plan.sourceGit)
    )
      throw changed();
  }
  private async assertContextDeletionSnapshot(
    plan: ContextDeletionPlan,
    row: WorktreeRecord,
  ) {
    this.assertContextDeletionOwner(plan, row);
    if (
      row.revision !== plan.recordRevision ||
      row.deletedAt ||
      (row.state !== "ready" && row.state !== "deleting")
    )
      throw changed();
    if (plan.schemaVersion === 4) {
      const physical = await this.wholeCopyIdentity(row);
      if (
        JSON.stringify([
          physical.cloneRoot,
          physical.cloneGit,
          physical.sourceRoot,
          physical.sourceGit,
        ]) !==
          JSON.stringify([
            plan.cloneRoot,
            plan.cloneGit,
            plan.sourceRoot,
            plan.sourceGit,
          ]) ||
        (await this.primaryDeletionHead(row)) !== null
      )
        throw changed();
      return;
    }
    if (plan.primarySwitch)
      await verifyDeletionSwitch(
        (args) => this.git(args, row.projectPath),
        row.projectPath,
        plan.primarySwitch,
      );
    const fresh = await this.deletionSnapshot(row);
    if (
      fresh.head !== plan.head ||
      fresh.fingerprint !== plan.fingerprint ||
      JSON.stringify(fresh.sourceRoot) !== JSON.stringify(plan.sourceRoot) ||
      JSON.stringify(fresh.sourceGit) !== JSON.stringify(plan.sourceGit) ||
      (await this.primaryDeletionHead(row)) !== plan.primaryHead ||
      (plan.primaryTopicAbsent && plan.primaryHead !== null) ||
      (await this.primaryDeletionFingerprint(row)) !==
        plan.primaryFingerprint ||
      (await this.primaryHistoryFingerprint(row)) !==
        plan.primaryHistoryFingerprint
    )
      throw changed();
  }
  private async recordContextTrash(
    plan: ContextDeletionPlan,
    row: WorktreeRecord,
  ) {
    await this.assertContextDeletionSource(plan, row);
    if (!plan.deletedAt) throw changed();
    try {
      await lstat(row.path);
      throw changed();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (row.state === "deleting" && row.revision === plan.deletionRevision)
      row = await this.store.update(
        {
          ...row,
          state: "missing",
          reason: "missing",
          revision: plan.tombstoneRevision,
          deletedAt: plan.deletedAt,
        },
        row.revision,
      );
    else if (
      row.state !== "missing" ||
      row.revision !== plan.tombstoneRevision ||
      row.deletedAt !== plan.deletedAt
    )
      throw changed();
    plan.recordRevision = row.revision;
    await this.writeDeletion(plan);
    return row;
  }
  private contextDeletionResult(
    plan: ContextDeletionPlan,
    status: ContextCloneDeletionResult["status"],
    message: string,
  ): ContextCloneDeletionResult {
    return {
      token: plan.token,
      owner: plan.owner,
      stage: plan.stage,
      status,
      message,
      ...(["clone-trashed", "removing-topic", "completed"].includes(
        plan.stage,
      ) && plan.deletedAt
        ? { cloneRemoved: true }
        : {}),
    };
  }
  async trashContext(
    token: string,
    guards: { active: boolean; current: boolean },
    callbacks: {
      trashItem: (root: string) => Promise<void>;
      beforeTrash: (plan: ContextDeletionPlan) => Promise<void>;
      stopIdleTerminals?: () => Promise<void>;
    },
    allowAhead?: true,
  ): Promise<ContextCloneDeletionResult> {
    this.deletionGuards({ ...guardsSchema.parse(guards), current: false });
    const initial = await this.readContextDeletion(token);
    const initialRow = (await this.store.read()).records.find(
      (r) => r.contextId === initial.owner.contextId,
    );
    if (!initialRow) throw unavailable();
    return this.store.withRepositoryLock(initialRow.repositoryKey, async () => {
      const plan = await this.readContextDeletion(token);
      let row = (await this.store.read()).records.find(
        (r) => r.contextId === plan.owner.contextId,
      );
      if (!row) throw unavailable();
      this.assertContextDeletionOwner(plan, row);
      if (
        ["clone-trashed", "removing-topic", "completed"].includes(plan.stage)
      ) {
        try {
          await this.recordContextTrash(plan, row);
          return this.contextDeletionResult(
            plan,
            "success",
            tr("host.theWorkingCopyHasAlreadyBeenMovedToTrashFinish"),
          );
        } catch {
          return this.contextDeletionResult(
            plan,
            "partial",
            tr("host.theMoveToTrashWasConfirmedButRegistryReconciliationDid"),
          );
        }
      }
      if (plan.stage === "prepared" && Date.now() >= plan.expiresAt)
        throw changed();
      if (plan.stage === "prepared" && plan.aheadCount && allowAhead !== true)
        throw Error(
          tr("host.confirmRemovalOfCommitsThatAreNotInTheMatching"),
        );
      // Lost acknowledgement is not evidence of a recoverable move.
      if (plan.stage === "trashing") {
        try {
          await lstat(row.path);
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          return this.contextDeletionResult(
            plan,
            "partial",
            tr("host.theMoveToTrashHasAnUncertainOutcomeVerifyIt2"),
          );
        }
        if (row.state === "deleting" && row.revision === plan.deletionRevision)
          plan.recordRevision = row.revision;
      }
      await this.assertContextDeletionSnapshot(plan, row);
      try {
        await callbacks.beforeTrash(plan);
        await this.assertContextDeletionSnapshot(plan, row);
        if (plan.stage === "prepared") {
          plan.stage = "trashing";
          await this.writeDeletion(plan);
        }
        if (row.state === "ready") {
          row = await this.store.update(
            { ...row, state: "deleting", revision: plan.deletionRevision },
            row.revision,
          );
          plan.recordRevision = row.revision;
          await this.writeDeletion(plan);
        } else if (
          row.state !== "deleting" ||
          row.revision !== plan.deletionRevision
        )
          throw changed();
        // Feasibility and immutable snapshot are checked once more at the destructive boundary.
        await callbacks.beforeTrash(plan);
        await this.assertContextDeletionSnapshot(plan, row);
        await callbacks.stopIdleTerminals?.();
        // Shell exit hooks/history may change files. Never trash unchecked new data.
        await this.assertContextDeletionSnapshot(plan, row);
        await callbacks.trashItem(row.path);
        try {
          await lstat(row.path);
          throw Error(tr("host.trashDidNotRemoveTheOriginalDirectory"));
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        plan.stage = "clone-trashed";
        plan.deletedAt = new Date().toISOString();
        await this.writeDeletion(plan);
        await this.recordContextTrash(plan, row);
        return this.contextDeletionResult(
          plan,
          "success",
          tr("host.theEntireWorkingCopyIncludingGitWasMovedToTrash"),
        );
      } catch (error) {
        assertReadActive();
        return this.contextDeletionResult(
          plan,
          plan.stage === "prepared" ? "failed" : "partial",
          tr("host.value1ALogWasSavedForASafeRetry", { value1: error instanceof Error ? error.message : tr("host.removalDidNotFinish") }),
        );
      }
    });
  }
  async finishContextDeletion(
    token: string,
    removeTopic: (
      plan: ContextDeletionPlan,
      validatePrimarySnapshot: () => Promise<void>,
    ) => Promise<void>,
    beforePrimarySwitch?: () => void,
  ): Promise<ContextCloneDeletionResult> {
    const initial = await this.readContextDeletion(token);
    const initialRow = (await this.store.read()).records.find(
      (r) => r.contextId === initial.owner.contextId,
    );
    if (!initialRow) throw unavailable();
    return this.store.withRepositoryLock(initialRow.repositoryKey, async () => {
      const plan = await this.readContextDeletion(token);
      const row = (await this.store.read()).records.find(
        (r) => r.contextId === plan.owner.contextId,
      );
      if (
        !row ||
        !["clone-trashed", "removing-topic", "completed"].includes(plan.stage)
      )
        throw changed();
      await this.recordContextTrash(plan, row);
      if (plan.stage === "completed")
        return this.contextDeletionResult(
          plan,
          "success",
          tr("host.theTopicWasRemovedItsWorkingCopyIsInTrash"),
        );
      try {
        if (plan.flow === "clone-after-topic") {
          await this.assertContextDeletionSource(plan, row);
          if (
            (await this.primaryDeletionHead(row)) !== null ||
            (plan.schemaVersion !== 4 &&
              ((await this.primaryDeletionFingerprint(row)) !==
                plan.primaryFingerprint ||
                (await this.primaryHistoryFingerprint(row)) !==
                  plan.primaryHistoryFingerprint))
          )
            throw changed();
          plan.stage = "completed";
          await this.writeDeletion(plan);
          return this.contextDeletionResult(
            plan,
            "success",
            tr("host.theTopicWasAlreadyDeletedTheCopyWasMovedTo"),
          );
        }
        const validatePrimarySnapshot = async () => {
          await this.assertContextDeletionSource(plan, row);
          if (plan.primarySwitch?.state === "applied") {
            await verifyAppliedDeletionSwitch(
              (args) => this.git(args, row.projectPath),
              plan.primarySwitch,
            );
            if (
              (
                await this.git(
                  [
                    "ls-files",
                    "--others",
                    "--ignored",
                    "--exclude-standard",
                    "-z",
                    "--",
                    `.goga/history/${row.year}/${row.topic}`,
                  ],
                  row.projectPath,
                )
              ).length
            )
              throw Error(
                tr("host.theOriginalFolderSHistoryContainsIgnoredFilesRemovalStopped"),
              );
          }
          const history = await this.primaryHistoryFingerprint(row);
          const primaryHead = await this.primaryDeletionHead(row);
          if (
            (history !== null && history !== plan.primaryHistoryFingerprint) ||
            (primaryHead !== null && primaryHead !== plan.primaryHead) ||
            (await this.primaryDeletionFingerprint(row, true)) !==
              plan.primarySurvivorsFingerprint
          )
            throw Error(
              tr("host.theOriginalFolderChangedAfterYouConfirmedRemovalNewData"),
            );
          if (plan.primarySwitch?.state === "applied")
            await verifyAppliedDeletionSwitch(
              (args) => this.git(args, row.projectPath),
              plan.primarySwitch,
            );
        };
        if (plan.primarySwitch?.state === "switching")
          throw Error(
            tr("host.thePreviousBranchSwitchCouldNotBeVerifiedCheckThe"),
          );
        await validatePrimarySnapshot();
        plan.stage = "removing-topic";
        await this.writeDeletion(plan);
        if (plan.primarySwitch?.state === "pending") {
          const selected = { ...plan.primarySwitch };
          await verifyDeletionSwitch(
            (args) => this.git(args, row.projectPath),
            row.projectPath,
            selected,
          );
          plan.primarySwitch.state = "switching";
          await this.writeDeletion(plan);
          let switchIssued = false;
          try {
            await executeDeletionSwitch(
              (args) =>
                this.git(
                  args,
                  row.projectPath,
                  undefined,
                  args[0] === "switch"
                    ? () => {
                        beforePrimarySwitch?.();
                        switchIssued = true;
                      }
                    : undefined,
                ),
              row.projectPath,
              selected,
            );
          } catch (error) {
            // A known pre-switch refusal is retryable, unlike a lost Git acknowledgement.
            if (!switchIssued) {
              plan.primarySwitch.state = "pending";
              await this.writeDeletion(plan);
            }
            throw error;
          }
          // Only the authorized checkout may rebase the working-history snapshot.
          // All refs (including the destination OID) must remain pinned.
          const previousHead = selected.from;
          const refsAfter = await this.primaryDeletionFingerprint(
            row,
            true,
            previousHead,
          );
          if (
            refsAfter !== plan.primarySurvivorsFingerprint ||
            (await this.primaryDeletionHead(row)) !== plan.primaryHead
          )
            throw changed();
          // Checkout changes tracked history legitimately; ignored additions are
          // not part of the selected commit and must never gain deletion consent.
          if (
            (
              await this.git(
                [
                  "ls-files",
                  "--others",
                  "--ignored",
                  "--exclude-standard",
                  "-z",
                  "--",
                  `.goga/history/${row.year}/${row.topic}`,
                ],
                row.projectPath,
              )
            ).length
          )
            throw Error(
              tr("host.theOriginalFolderSHistoryContainsIgnoredFilesRemovalStopped"),
            );
          plan.primarySurvivorsFingerprint =
            await this.primaryDeletionFingerprint(row, true);
          plan.primaryHistoryFingerprint =
            await this.primaryHistoryFingerprint(row);
          plan.primarySwitch.state = "applied";
          // Do not grant consent to concurrent working-tree changes when
          // adopting the tracked history changed by our checkout.
          await validatePrimarySnapshot();
          await this.writeDeletion(plan);
        }
        await removeTopic(plan, validatePrimarySnapshot);
        plan.stage = "completed";
        await this.writeDeletion(plan);
        return this.contextDeletionResult(
          plan,
          "success",
          tr("host.topicDeletedTheEntireWorkingCopyWasMovedToTrash"),
        );
      } catch (error) {
        assertReadActive();
        return this.contextDeletionResult(
          plan,
          "partial",
          plan.flow === "clone-after-topic"
            ? tr("host.theWorkingCopyIsInTrashButCleanupNeedsVerification")
            : tr("host.theWorkingCopyIsInTrashButTheTopicWas", { value1: error instanceof Error ? error.message : tr("host.error") }),
        );
      }
    });
  }
  async deletionRecovery(projectId?: string): Promise<CloneDeletionPlan[]> {
    await this.store.assertRoot();
    const result: CloneDeletionPlan[] = [];
    for (const name of await readdir(this.store.root)) {
      const match = /^\.deletion-([a-f0-9-]{36})\.json$/.exec(name);
      if (!match) continue;
      const plan = await this.readDeletion(match[1]);
      if (
        plan.stage !== "completed" &&
        (projectId === undefined || plan.owner.projectId === projectId)
      )
        result.push(plan);
    }
    return result;
  }
}
