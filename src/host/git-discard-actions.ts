import { t as gitMessage } from "../shared/i18n";
import type { GitHunkRequest } from "../shared/git-hunk";
import { prepareHunkTexts } from "./git-hunk";
import { randomBytes } from "node:crypto";
import { readdirSync } from "node:fs";
import path from "node:path";
import type { ScopeRef } from "../shared/context";
import {
  gitDiscardRequestSchema,
  gitDiscardTokenSchema,
  type GitDiscardPreview,
  type GitDiscardRequest,
  type GitDiscardResult,
} from "../shared/git-discard";
import { gitFilePathSchema } from "../shared/git-workspace";
import {
  assertParents,
  assertPolicySupported,
  directory,
  hash,
  identity,
  metadata,
  parents,
  policy,
  regular,
  safe,
  stat,
  type File,
  type Policy,
} from "./git-conflict-state";
import type { GitCommitContext } from "./git-workspace-actions";

const FILE_LIMIT = 8 * 1024 * 1024,
  TOTAL_LIMIT = 32 * 1024 * 1024,
  TTL = 5 * 60 * 1000;
// Over-conservative Unicode/case collision key; never used to access a path.
const collisionKey = (name: string) =>
  name.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
const stale = () =>
  Error(
    gitMessage("gitHost.theDiscardPreviewExpiredOrItsOwnerChangedRefresh"),
  );
interface Entry {
  mode: string;
  oid: string;
}
interface State {
  root: string;
  owner: string;
  scope: string;
  head: string;
  branch: string | null;
  parents: [string, string][];
  metadata: string;
  attributes: [string, string][];
  index: File;
  work: Map<string, File | null>;
  policies: Map<string, Policy>;
  entries: Map<string, Entry>;
  staged: Map<string, Entry>;
}
interface Ticket {
  hunk?: { working: Buffer; index?: Entry & { bytes: Buffer } };
  preview: GitDiscardPreview;
  fingerprint: string;
}
function fingerprint(s: State) {
  return hash(
    JSON.stringify({
      root: s.root,
      owner: s.owner,
      scope: s.scope,
      head: s.head,
      branch: s.branch,
      parents: s.parents,
      metadata: s.metadata,
      attributes: s.attributes,
      index: s.index.identity,
      work: [...s.work].map(([n, f]) => [n, f?.identity ?? "missing"]),
      policies: [...s.policies],
      entries: [...s.entries],
      staged: [...s.staged],
    }),
  );
}
function audit(root: string) {
  directory(root);
  const gd = path.join(root, ".git");
  directory(gd);
  for (const name of [
    "commondir",
    "objects/info/alternates",
    "objects/info/http-alternates",
    "info/sparse-checkout",
  ])
    if (stat(path.join(gd, name)))
      throw Error(
        gitMessage("gitHost.safeDiscardDoesNotSupportExternalGitStorageOr"),
      );
  if (readdirSync(gd).some((n) => n.toLowerCase().startsWith("sharedindex.")))
    throw Error(gitMessage("gitHost.safeDiscardDoesNotSupportGitSplitIndexes"));
  for (const name of [
    "MERGE_HEAD",
    "CHERRY_PICK_HEAD",
    "REVERT_HEAD",
    "REBASE_HEAD",
    "rebase-merge",
    "rebase-apply",
    "sequencer",
  ])
    if (stat(path.join(gd, name)))
      throw Error(
        gitMessage("gitHost.finishTheCurrentGitOperationBeforeDiscardingSelectedFiles"),
      );
  let count = 0;
  const visit = (filename: string, depth: number) => {
    if (++count > 100000 || depth > 16)
      throw Error(gitMessage("gitHost.tooMuchGitMetadata"));
    const s = stat(filename);
    if (!s) return;
    if (
      s.isSymbolicLink() ||
      (!s.isDirectory() && (!s.isFile() || s.nlink !== 1n))
    )
      throw Error(gitMessage("gitHost.unsafeLinkInGitMetadata"));
    if (s.isDirectory()) {
      directory(filename);
      for (const n of readdirSync(filename))
        visit(path.join(filename, n), depth + 1);
    }
  };
  directory(path.join(gd, "objects"));
  visit(path.join(gd, "objects"), 0);
  visit(path.join(gd, "info"), 0);
}
function stableMetadata(root: string) {
  // Validate the entire tree first, including links and lock file types. Native
  // read-only HEAD transactions can create both ref locks and previously absent
  // parent directories for packed refs. Empty ref directories are bookkeeping,
  // not state; retain the refs root, nonempty directory identities and every
  // real ref/packed-refs identity. Native admission still rejects foreign locks.
  const rows: [string, string][] = JSON.parse(metadata(root));
  const refs = path.join(root, ".git/refs") + path.sep;
  const directories = new Set<string>(),
    contentParents = new Set<string>();
  for (const [name, id] of rows) {
    if (!name.startsWith(refs) || name.endsWith(".lock")) continue;
    if (stat(name)?.isDirectory()) {
      if (directory(name) !== id) throw stale();
      directories.add(name);
    } else {
      for (
        let parent = path.dirname(name);
        parent.startsWith(refs);
        parent = path.dirname(parent)
      )
        contentParents.add(parent);
    }
  }
  return JSON.stringify(
    rows.filter(
      ([name]) =>
        !(
          name.startsWith(refs) &&
          (name.endsWith(".lock") ||
            (directories.has(name) && !contentParents.has(name)))
        ),
    ),
  );
}
function assertRawRestore(p: Policy) {
  assertPolicySupported(p);
  // Raw object publication must never pretend to implement a checkout filter or
  // Git's platform-sensitive CRLF heuristics. Refuse any conversion ambiguity.
  if (
    p.values.text !== "unset" &&
    (p.autocrlf === "true" ||
      p.eol === "crlf" ||
      p.values.eol === "crlf" ||
      p.values.crlf === "set")
  )
    throw Error(
      gitMessage("gitHost.discardWithCrlfConversionIsNotSupportedYetFiles"),
    );
}

/** Whole selected files or one host-recomputed text interval. The host supplies owner validation, exclusive
 * lifecycle locking and offline Git. Not an atomic multi-file transaction: every
 * moved original and old index remain recoverable until final success verification. */
export abstract class GitDiscardActions {
  private readonly tickets = new Map<string, Ticket>();
  constructor(
    protected readonly options: {
      context: <T>(
        scope: ScopeRef,
        fn: (context: GitCommitContext) => Promise<T>,
      ) => Promise<T>;
      trashItem?: (path: string) => Promise<void>;
      now?: () => number;
      /** Synchronous host-only failure/race seams; never IPC inputs. */
      beforePublishWork?: () => void;
      afterPublishWork?: () => void;
      beforePublishIndex?: () => void;
      afterPublishIndex?: () => void;
    },
  ) {}
  protected now() {
    return this.options.now?.() ?? Date.now();
  }
  protected git(
    c: GitCommitContext,
    args: string[],
    options?: { stdin?: string; indexFile?: string },
  ) {
    return c.git(
      [
        ...safe,
        `--git-dir=${path.join(c.root, ".git")}`,
        `--work-tree=${c.root}`,
        ...args,
      ],
      options,
    );
  }
  protected disk(root: string, names: string[]) {
    const ps = new Map<string, string>(),
      attrs = new Map<string, string>(),
      work = new Map<string, File | null>();
    let total = 0;
    const inodes = new Set<string>(),
      normalizedPaths = new Set<string>();
    for (const name of names) {
      gitFilePathSchema.parse(name);
      // Conservative on every filesystem: absent endpoints have no inode to
      // compare, and macOS may fold Unicode normalization as well as case.
      // This is collision detection only, never path rewriting.
      const normalized = collisionKey(name);
      if (normalizedPaths.has(normalized))
        throw Error(
          gitMessage("gitHost.selectedPathsCollideAfterNormalizationOrCaseFoldingSafe"),
        );
      normalizedPaths.add(normalized);
      let rows: [string, string][];
      try {
        rows = parents(root, name);
      } catch {
        throw Error(
          gitMessage("gitHost.aParentDirectoryIsMissingWasReplacedOrContains"),
        );
      }
      for (const [p, id] of rows) ps.set(p, id);
      for (const [p] of rows.filter(([p]) => p !== path.join(root, ".git"))) {
        const attr = path.join(p, ".gitattributes");
        if (!attrs.has(attr))
          attrs.set(attr, regular(attr)?.identity ?? "missing");
      }
      const file = regular(path.join(root, name), FILE_LIMIT);
      if (file) {
        const inode = file.identity.split(":").slice(0, 2).join(":");
        if (inodes.has(inode))
          throw Error(
            gitMessage("gitHost.selectedPathsPointToTheSameFileCaseOnly"),
          );
        inodes.add(inode);
      }
      work.set(name, file);
      total += file?.bytes.length ?? 0;
      if (total > TOTAL_LIMIT)
        throw Error(
          gitMessage("gitHost.selectedFilesExceedThe32MibSafeDiscardLimit"),
        );
    }
    const index = regular(path.join(root, ".git/index"));
    if (!index)
      throw Error(gitMessage("gitHost.theGitIndexIsMissingSafeDiscardIsUnavailable"));
    assertParents([...ps]);
    return {
      parents: [...ps] as [string, string][],
      attributes: [...attrs] as [string, string][],
      work,
      index,
      metadata: stableMetadata(root),
    };
  }
  protected async capture(
    c: GitCommitContext,
    names: string[],
  ): Promise<State> {
    await c.verify();
    audit(c.root);
    const root = c.root,
      owner = c.ownerKey,
      scope = JSON.stringify(c.scope),
      initial = this.disk(root, names);
    const rawHead =
      regular(path.join(root, ".git/HEAD"))?.bytes.toString("utf8") ?? "";
    const ref =
      /^ref: (refs\/heads\/[^\0\r\n]+)\n?$/.exec(rawHead)?.[1] ?? null;
    if (!ref && !/^(?:[a-f0-9]{40}|[a-f0-9]{64})\n?$/.test(rawHead))
      throw stale();
    const branch = ref?.slice("refs/heads/".length) ?? null;
    if (typeof c.scope !== "string" && branch !== c.scope.branch) throw stale();
    const head = (
      await this.git(c, ["rev-parse", "--verify", "HEAD"])
    ).stdout.trim();
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(head)) throw stale();
    if (
      ref &&
      (await this.git(c, ["symbolic-ref", "--quiet", "HEAD"])).stdout.trim() !==
        ref
    )
      throw stale();
    const selectedNames = new Map(
      names.map((name) => [collisionKey(name), name]),
    );
    // Also protect unselected entries: a case-colliding tree can exist even on
    // a filesystem unable to materialize both names. Never overwrite its alias.
    for (const args of [
      ["ls-files", "-z"],
      ["ls-tree", "-r", "--name-only", "-z", head],
    ]) {
      const inventory = (await this.git(c, args)).stdout;
      for (const name of inventory.split("\0").filter(Boolean)) {
        const selected = selectedNames.get(collisionKey(name));
        if (selected !== undefined && selected !== name)
          throw Error(
            gitMessage("gitHost.aSelectedPathCollidesWithAnotherGitPathAfter"),
          );
      }
    }
    const entries = new Map<string, Entry>();
    const rows = (await this.git(c, ["ls-tree", "-z", head, "--", ...names]))
      .stdout;
    for (const row of rows.split("\0").filter(Boolean)) {
      const m =
        /^(100644|100755) blob ([a-f0-9]{40}|[a-f0-9]{64})\t([\s\S]+)$/.exec(
          row,
        );
      if (!m || !names.includes(m[3]) || entries.has(m[3]))
        throw Error(
          gitMessage("gitHost.theSelectedHeadVersionIsALinkSubmoduleOr"),
        );
      entries.set(m[3], { mode: m[1], oid: m[2] });
    }
    const stagedEntries = new Map<string, Entry>();
    const staged = (
      await this.git(c, ["ls-files", "--stage", "-z", "--", ...names])
    ).stdout;
    for (const row of staged.split("\0").filter(Boolean)) {
      const m = /^(100644|100755) ([a-f0-9]{40}|[a-f0-9]{64}) 0\t([\s\S]+)$/.exec(row);
      if (!m || !names.includes(m[3]) || stagedEntries.has(m[3]))
        throw Error(
          gitMessage("gitHost.theIndexContainsAConflictLinkOrSubmoduleDiscard"),
        );
      stagedEntries.set(m[3], { mode: m[1], oid: m[2] });
    }
    const flags = (await this.git(c, ["ls-files", "-v", "-z", "--", ...names]))
      .stdout;
    if (
      flags
        .split("\0")
        .filter(Boolean)
        .some((row) => !row.startsWith("H "))
    )
      throw Error(
        gitMessage("gitHost.specialFlagsOnTheSelectedIndexEntriesAreNot"),
      );
    const policies = new Map<string, Policy>();
    for (const name of names) {
      const p = await policy(c, name);
      if (entries.has(name)) assertRawRestore(p);
      policies.set(name, p);
    }
    await c.verify();
    audit(root);
    const final = this.disk(root, names);
    const state = {
      root,
      owner,
      scope,
      head,
      branch,
      entries,
      staged: stagedEntries,
      policies,
      ...initial,
    };
    if (
      c.root !== root ||
      c.ownerKey !== owner ||
      JSON.stringify(c.scope) !== scope ||
      fingerprint(state) !== fingerprint({ ...state, ...final })
    )
      throw stale();
    return state;
  }
  protected async sources(c: GitCommitContext, s: State) {
    const result = new Map<string, Buffer>();
    let total = 0;
    for (const [name, e] of s.entries) {
      const size = (await this.git(c, ["cat-file", "-s", e.oid])).stdout;
      if (
        !/^(0|[1-9]\d*)\n$/.test(size) ||
        Number(size) > FILE_LIMIT ||
        (total += Number(size)) > TOTAL_LIMIT
      )
        throw Error(
          gitMessage("gitHost.headVersionsExceedTheSafeSizeLimit8Mib"),
        );
      const bytes = Buffer.from(
        (await this.git(c, ["cat-file", "blob", e.oid])).stdout,
      );
      // String-only transport is acceptable only when it reproduces the exact
      // raw Git blob. NUL/binary UTF8 is safe; non-UTF8 is explicitly refused.
      if (
        bytes.length !== Number(size) ||
        identity(bytes, e.oid.length) !== e.oid
      )
        throw Error(
          gitMessage("gitHost.theHeadVersionContainsNonUtf8BytesSafe"),
        );
      result.set(name, bytes);
    }
    return result;
  }
  async prepare(input: GitDiscardRequest): Promise<GitDiscardPreview> {
    return this.prepareSelection(gitDiscardRequestSchema.parse(input));
  }

  protected async prepareSelection(input: GitDiscardRequest | GitHunkRequest): Promise<GitDiscardPreview> {
    return this.options.context(input.scope, async (c) => {
      const snapshot = await c.snapshot();
      const hunk = "index" in input ? input : undefined;
      const req = "paths" in input ? input : {
        scope: input.scope, paths: [input.path], revision: snapshot.revision,
      };
      if (
        snapshot.revision !== req.revision ||
        JSON.stringify(snapshot.scope) !== JSON.stringify(req.scope)
      )
        throw stale();
      if (!snapshot.head)
        throw Error(
          gitMessage("gitHost.thisRepositoryHasNoHeadFirstCommitYetDiscarding"),
        );
      if (snapshot.operation !== "none")
        throw Error(gitMessage("gitHost.finishTheCurrentGitOperationFirst"));
      const paths = new Set(req.paths);
      for (const name of req.paths)
        if (
          !snapshot.files.some(
            (f) => f.path === name || f.originalPath === name,
          )
        )
          throw Error(
            gitMessage("gitHost.theSelectedFileIsNoLongerInTheCurrent"),
          );
      for (const f of snapshot.files)
        if (
          f.originalPath &&
          (paths.has(f.path) || paths.has(f.originalPath))
        ) {
          paths.add(f.path);
          paths.add(f.originalPath);
        }
      const names = [...paths];
      if (hunk && names.length !== 1) throw Error(gitMessage("gitHost.hunkRenameUnsupported"));
      gitDiscardRequestSchema.parse({ ...req, paths: names });
      const s = await this.capture(c, names);
      if (s.head !== snapshot.head || s.branch !== snapshot.branch)
        throw stale();
      const items: GitDiscardPreview["items"] = names.map((name) => ({
        path: name,
        action: hunk || s.entries.has(name) ? "restore" : "trash",
      }));
      if (
        !this.options.trashItem &&
        items.some((i) => i.action === "trash" && s.work.get(i.path))
      )
        throw Error(
          gitMessage("gitHost.systemTrashIsUnavailableNewFilesWillNotBe"),
        );
      const sources = await this.sources(c, s);
      let plan: Ticket["hunk"];
      if (hunk) {
        const { path: name, current, head, base } = hunk;
        if (head !== s.head || !s.work.get(name)?.bytes.equals(Buffer.from(current)) ||
            !(sources.get(name) ?? Buffer.alloc(0)).equals(Buffer.from(base))) {
          throw Error(gitMessage("gitHost.hunkChanged"));
        }
        const entry = s.staged.get(name);
        if (!entry && s.entries.has(name)) throw Error(gitMessage("gitHost.hunkIndexConflict"));
        const bytes = (await this.sources(c, { ...s, entries: s.staged })).get(name) ?? Buffer.alloc(0);
        const result = prepareHunkTexts(hunk, bytes, "rollback");
        const index = Buffer.from(result.index);
        // Undoing all added lines is not permission to delete a new file.
        plan = { working: Buffer.from(result.working) };
        if (entry && (s.entries.has(name) || index.length || !bytes.length))
          plan.index = { bytes: index, mode: entry.mode, oid: identity(index, s.head.length) };
      }
      if (fingerprint(await this.capture(c, names)) !== fingerprint(s))
        throw stale();
      const preview: GitDiscardPreview = {
        token: randomBytes(32).toString("hex"),
        scope: structuredClone(req.scope),
        root: s.root,
        head: s.head,
        branch: s.branch,
        paths: names,
        items,
        expiresAt: this.now() + TTL,
      };
      for (const [token, t] of this.tickets)
        if (t.preview.expiresAt <= this.now()) this.tickets.delete(token);
      while (this.tickets.size >= 32)
        this.tickets.delete(this.tickets.keys().next().value!);
      this.tickets.set(preview.token, {
        preview: structuredClone(preview),
        fingerprint: fingerprint(s),
        hunk: plan,
      });
      return preview;
    });
  }
  async execute(input: string): Promise<GitDiscardResult> {
    const token = gitDiscardTokenSchema.parse(input),
      ticket = this.tickets.get(token);
    this.tickets.delete(token);
    if (!ticket || ticket.preview.expiresAt <= this.now())
      throw Error(gitMessage("gitHost.thisConfirmationHasExpiredOrWasAlreadyUsed"));
    let completed: GitDiscardResult | undefined;
    let cleanupRecovery: (() => Promise<void>) | undefined;
    try {
      const result = await this.options.context(
        ticket.preview.scope,
        async (c) => {
          const s = await this.capture(c, ticket.preview.paths);
          if (
            ticket.fingerprint !== fingerprint(s) ||
            ticket.preview.expiresAt <= this.now()
          )
            throw stale();
          completed = await this.transact(c, ticket, s, (cleanup) => {
            cleanupRecovery = cleanup;
          });
          return completed;
        },
      );
      // Keep recovery if even the outer lifecycle lock failed to release.
      if (result.status !== "uncertain" && cleanupRecovery) {
        try {
          await cleanupRecovery();
          delete result.recoveryPath;
        } catch (error) {
          return {
            ...result,
            status: "uncertain",
            message:
              gitMessage("gitHost.cleanupCouldNotBeVerifiedDoNotRetryDiscard"),
            log: gitMessage("gitHost.couldNotCleanUpTemporaryDataEnvironmentDiagnosticsAre", { log: result.log }),
          };
        }
      }
      return result;
    } catch (error) {
      if (!completed) throw error;
      return {
        ...completed,
        status:
          completed.worktreePublished || completed.indexPublished
            ? "uncertain"
            : "not-discarded",
        message:
          gitMessage("gitHost.lockReleaseCouldNotBeVerifiedDoNotRetry"),
        // The throwing context never returned its sanitized result copy.
        log: gitMessage("gitHost.finalDiscardVerificationOrContextReleaseFailedEnvironmentDiagnostics"),
      };
    }
  }
  protected abstract transact(
    c: GitCommitContext,
    t: Ticket,
    s: State,
    onVerified: (cleanup: () => Promise<void>) => void,
  ): Promise<GitDiscardResult>;
}
export { fingerprint as gitDiscardStateFingerprint };
export type { State as GitDiscardState, Ticket as GitDiscardTicket };
