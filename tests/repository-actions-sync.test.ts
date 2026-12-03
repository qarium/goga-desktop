import {
  fixtureExecFile,
  gitIntegrationBudget,
} from "./helpers/git-integration";
import { installGitFixtureScope } from "./helpers/git-test-scope";
const fixtureScope = installGitFixtureScope();
import { describe, expect, it, vi } from "vitest";
import * as fs from "node:fs/promises";
import path from "node:path";
import { ContextSyncManager } from "../src/host/context-sync";
import { DesktopDiagnosticsJournal, desktopDiagnosticOwner } from "../src/host/desktop-diagnostics";
import { HostService } from "../src/host/service";
import { ByteCommandError, CommandExitError } from "../src/host/process";
import { DesktopStateStore } from "../src/host/desktop-state";
import type { Run } from "../src/shared/types";

import { repositoryActionsFixture } from "./helpers/repository-actions-fixture";
const fixture = (diagnostics?: DesktopDiagnosticsJournal) =>
  repositoryActionsFixture(fixtureScope, diagnostics);

it(
  "manual sync merges the same local topic branch into clone before exporting, without touching primary checkout",
  fixtureScope.run(async () => {
    const f = await fixture();
    const cloneBefore = await f.git(["rev-parse", "HEAD"], f.owner.path);
    await f.git(["checkout", "alpha"]);
    await fs.writeFile(path.join(f.repo, "primary-topic"), "incoming\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "primary topic"]);
    const incoming = await f.git(["rev-parse", "HEAD"]);
    await f.git(["checkout", "main"]);
    const main = await f.git(["rev-parse", "HEAD"]);
    const otherRefs = await f.git(
      [
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/remotes",
        "refs/desktop/topic-sync",
      ],
      f.owner.path,
    );
    let beforePushRefs = "not observed";
    f.intercept(async (_exe, args, cwd) => {
      if (cwd === f.owner.path && args.includes("push"))
        beforePushRefs = await f.git(
          [
            "for-each-ref",
            "--format=%(refname) %(objectname)",
            "refs/remotes",
            "refs/desktop/topic-sync",
          ],
          f.owner.path,
        );
    });
    f.calls.length = 0;
    const result = await f.action("sync");
    expect(result.status, result.log).toBe("success");
    // The receive phase must not write tracking/scratch refs. The subsequent
    // ordinary push may legitimately advance its own origin/alpha tracking ref.
    expect(beforePushRefs).toBe(otherRefs);
    const head = await f.git(["rev-parse", "HEAD"], f.owner.path);
    expect(await f.git(["rev-parse", "alpha"])).toBe(head);
    expect(await f.git(["rev-parse", "HEAD"])).toBe(main);
    expect(await f.git(["merge-base", head, incoming], f.owner.path)).toBe(
      incoming,
    );
    expect(await f.git(["merge-base", head, cloneBefore], f.owner.path)).toBe(
      cloneBefore,
    );
    expect(
      await fs.readFile(path.join(f.owner.path, "primary-topic"), "utf8"),
    ).toBe("incoming\n");
    expect(await f.git(["status", "--porcelain"])).toBe("");
    const merge = f.calls.findIndex(
      (c) => c.cwd === f.owner.path && c.args.includes("merge"),
    );
    const push = f.calls.findIndex((c) => c.args.includes("push"));
    expect(merge).toBeGreaterThan(-1);
    expect(push).toBeGreaterThan(merge);
    expect(
      f.calls.some((c) =>
        c.args.some((a) => a === "--force" || a.startsWith("+")),
      ),
    ).toBe(false);
  }),
  gitIntegrationBudget(15000),
);

for (const action of ["abort", "continue"] as const)
  it(
    `incoming sync conflict stops export and supports Desktop ${action}`,
    fixtureScope.run(async () => {
      const f = await fixture();
      // An ignored cache larger than the journal's single-file allowance is
      // not part of either the incoming merge or its continuation/abort.
      const cache = path.join(f.owner.path, "unrelated.cache");
      await fs.appendFile(
        path.join(f.owner.path, ".git/info/exclude"),
        "\n/unrelated.cache\n",
      );
      await fs.writeFile(cache, "untouched");
      await fs.truncate(cache, 8 * 1024 * 1024 + 1);
      const before = await fs.stat(cache, { bigint: true });
      await fs.writeFile(path.join(f.owner.path, "base"), "clone-conflict\n");
      await f.git(["commit", "-am", "clone conflict"], f.owner.path);
      const cloneBefore = await f.git(["rev-parse", "HEAD"], f.owner.path);
      await f.git(["checkout", "alpha"]);
      await fs.writeFile(path.join(f.repo, "base"), "primary-conflict\n");
      await f.git(["commit", "-am", "primary conflict"]);
      const incoming = await f.git(["rev-parse", "HEAD"]);
      await f.git(["checkout", "main"]);
      const originalHead = await f.git(["rev-parse", "HEAD"]);
      f.calls.length = 0;
      const result = await f.action("sync");
      expect(result.status).toBe("error");
      expect(result).toMatchObject({
        conflict: { scope: f.ref, operation: "merge", paths: ["base"] },
      });
      expect(result.log).toMatch(/конфликт/i);
      expect(
        await f.git(
          ["for-each-ref", "--format=%(refname)", "refs/desktop/topic-sync"],
          f.owner.path,
        ),
      ).toBe("");
      expect(f.calls.some((c) => c.args.includes("push"))).toBe(false);
      expect(await f.git(["rev-parse", "alpha"])).toBe(incoming);
      expect(await f.git(["rev-parse", "HEAD"])).toBe(originalHead);
      expect(await f.git(["status", "--porcelain"])).toBe("");
      expect(await f.git(["rev-parse", "MERGE_HEAD"], f.owner.path)).toBe(incoming);
      expect(
        await f.git(["diff", "--name-only", "--diff-filter=U"], f.owner.path),
      ).toBe("base");
      const snapshot = await f.service.readGitWorkspace(f.ref);
      expect(snapshot.operation).toBe("merge");
      if (action === "continue") {
        await fs.writeFile(path.join(f.owner.path, "base"), "resolved both\n");
        await f.git(["add", "base"], f.owner.path);
      }
      const current = await f.service.readGitWorkspace(f.ref);
      const followup = await f.service.prepareGitMergeOperation({
        scope: f.ref,
        revision: current.revision,
        action,
      });
      expect(
        (await f.service.executeGitMergeOperation(followup.token)).status,
      ).toBe("success");
      if (action === "abort")
        expect(await f.git(["rev-parse", "HEAD"], f.owner.path)).toBe(
          cloneBefore,
        );
      else {
        const merged = await f.git(["rev-parse", "HEAD"], f.owner.path);
        expect(await f.git(["rev-parse", "alpha"])).toBe(incoming);
        expect((await f.action("sync")).status).toBe("success");
        expect(await f.git(["rev-parse", "alpha"])).toBe(merged);
        expect(await fs.readFile(path.join(f.owner.path, "base"), "utf8")).toBe(
          "resolved both\n",
        );
      }
      const after = await fs.stat(cache, { bigint: true });
      expect([after.ino, after.size, after.mtimeNs]).toEqual([
        before.ino,
        before.size,
        before.mtimeNs,
      ]);
    }),
    // Both cases perform a complete managed sync/conflict/follow-up lifecycle.
    // ARM CI measured abort >45s and continue 54.860s with three workers.
    // Keep the existing finite lifecycle budget (20s / 60s in slow-git).
    gitIntegrationBudget(20000),
  );

it(
  "Bash can stage a diff3 resolution before the user finishes the merge without replay or publication",
  fixtureScope.run(async () => {
    const f = await fixture();
    const rule = "goga ALL=(root) NOPASSWD: /usr/bin/true";
    const dockerfile = (comments: string[]) =>
      ["FROM scratch", ...comments, "# " + rule, ""].join("\n");
    const primaryDockerfile = path.join(f.repo, "Dockerfile");
    const topicDockerfile = path.join(f.owner.path, "Dockerfile");
    await fs.writeFile(primaryDockerfile, dockerfile(["# common"]));
    await f.git(["add", "--", "Dockerfile"]);
    await f.git(["commit", "-m", "add shared Dockerfile"]);
    await f.git(["checkout", "alpha"]);
    await f.git(["merge", "--ff-only", "main"]);
    await f.git(["fetch", f.repo, "alpha"], f.owner.path);
    await f.git(["merge", "--no-edit", "FETCH_HEAD"], f.owner.path);

    await fs.writeFile(primaryDockerfile, dockerfile(["# incoming docs"]));
    await f.git(["commit", "-am", "document incoming rule"]);
    const incoming = await f.git(["rev-parse", "HEAD"]);
    await f.git(["checkout", "main"]);
    await fs.writeFile(topicDockerfile, dockerfile(["# topic docs"]));
    await f.git(["commit", "-am", "document topic rule"], f.owner.path);
    const topicHead = await f.git(["rev-parse", "HEAD"], f.owner.path);

    const sibling = path.join(f.root, "sibling");
    await f.git([
      "clone",
      "--no-hardlinks",
      "--branch",
      "main",
      f.repo,
      sibling,
    ]);
    await fs.writeFile(
      path.join(sibling, "draft.txt"),
      "keep the sibling draft\n",
    );
    const refSnapshot = (cwd: string) =>
      f.git(["for-each-ref", "--format=%(refname) %(objectname)"], cwd);
    const outerRefs = await Promise.all(
      [f.repo, sibling, f.remote].map(refSnapshot),
    );

    f.calls.length = 0;
    const result = await f.action("sync");
    expect(result).toMatchObject({
      status: "error",
      conflict: { scope: f.ref, operation: "merge", paths: ["Dockerfile"] },
    });
    expect(f.calls.some(({ args }) => args.includes("push"))).toBe(false);
    const paused = await f.service.readGitWorkspace(f.ref);
    expect(paused.operation).toBe("merge");

    // Give the same unmerged index a diff3 representation, whatever the
    // user's Git conflictStyle would be. This uses an inert sudoers sample.
    await f.git(
      ["checkout", "--conflict=diff3", "--", "Dockerfile"],
      f.owner.path,
    );
    expect(await fs.readFile(topicDockerfile, "utf8")).toMatch(/^\|{7} /m);
    const resolved = dockerfile(["# topic docs", "# incoming docs"]);
    f.calls.length = 0;
    const { stdout } = await fixtureScope().track(
      fixtureExecFile(
        "/bin/bash",
        [
          "--noprofile",
          "--norc",
          "-p",
          "-euc",
          [
            'test "$(pwd -P)" = "$1"',
            'test "$(git show :1:Dockerfile)" = "$2"',
            'test "$(git show :2:Dockerfile)" = "$3"',
            'test "$(git show :3:Dockerfile)" = "$4"',
            'printf "%s" "$5" > Dockerfile',
            "git -c core.hooksPath=/dev/null add -- Dockerfile",
            "git diff --cached --check",
            'printf "%s\\n" "$(git diff --cached --name-only)"',
          ].join("\n"),
          "goga-merge-fixture",
          await fs.realpath(f.owner.path),
          dockerfile(["# common"]).trimEnd(),
          dockerfile(["# topic docs"]).trimEnd(),
          dockerfile(["# incoming docs"]).trimEnd(),
          resolved,
        ],
        {
          cwd: f.owner.path,
          env: {
            HOME: f.home,
            PATH: "/usr/bin:/bin",
            GIT_CONFIG_GLOBAL: "/dev/null",
            GIT_CONFIG_NOSYSTEM: "1",
            GIT_TERMINAL_PROMPT: "0",
          },
          signal: fixtureScope().signal,
          timeout: 10000,
        },
      ),
    );
    expect(stdout.trim()).toBe("Dockerfile");
    expect(await fs.readFile(topicDockerfile, "utf8")).toBe(resolved);
    expect(await f.git(["ls-files", "-u"], f.owner.path)).toBe("");
    expect(await f.git(["rev-parse", "HEAD"], f.owner.path)).toBe(topicHead);
    expect(await f.git(["rev-parse", "MERGE_HEAD"], f.owner.path)).toBe(
      incoming,
    );

    const current = await f.service.readGitWorkspace(f.ref);
    const { token } = await f.service.prepareGitMergeOperation({
      scope: f.ref,
      revision: current.revision,
      action: "continue",
    });
    expect(await f.service.executeGitMergeOperation(token)).toMatchObject({
      status: "success",
    });
    const finished = await f.git(["rev-parse", "HEAD"], f.owner.path);
    expect(
      await f.git(["show", "-s", "--format=%P", finished], f.owner.path),
    ).toBe(topicHead + " " + incoming);
    expect((await f.service.readGitWorkspace(f.ref)).operation).not.toBe(
      "merge",
    );
    await expect(f.service.executeGitMergeOperation(token)).rejects.toThrow();
    expect(await f.git(["rev-parse", "HEAD"], f.owner.path)).toBe(finished);
    expect(await f.git(["status", "--porcelain"], f.owner.path)).toBe("");
    expect(
      f.calls.some(
        ({ args, exe }) => args.includes("push") || exe === "FAKE-GOGA",
      ),
    ).toBe(false);
    expect(
      await Promise.all([f.repo, sibling, f.remote].map(refSnapshot)),
    ).toEqual(outerRefs);
    expect(await f.git(["status", "--porcelain"])).toBe("");
    expect(await f.git(["status", "--porcelain"], sibling)).toBe(
      "?? draft.txt",
    );
    expect(await fs.readFile(path.join(sibling, "draft.txt"), "utf8")).toBe(
      "keep the sibling draft\n",
    );
  }),
  // Includes conflict admission, Bash staging, native continuation and replay checks in one copy.
  gitIntegrationBudget(30000),
);

it(
  "update-base uses local base when its branch is absent on remote",
  fixtureScope.run(async () => {
    const f = await fixture();
    await f.git(["update-ref", "-d", "refs/heads/main"], f.remote);
    f.calls.length = 0;
    const result = await f.action("update-base");
    expect(result.status, result.log).toBe("success");
    expect(result.log).toMatch(/локальн/i);
    expect(f.calls.some((c) => c.args.includes("ls-remote"))).toBe(true);
    expect(f.calls.some((c) => c.args[0] === "topics")).toBe(true);
    expect(
      f.calls.some((c) => c.cwd === f.repo && c.args.includes("fetch")),
    ).toBe(false);
  }),
  gitIntegrationBudget(15000),
);

it.each(["merge", "rebase"] as const)(
  "update-base leaves overlapping commits in the configured topic %s without updating the original",
  fixtureScope.run(async (operation) => {
    const f = await fixture();
    f.config(`base_ref: main\nupdate:\n  strategy: ${operation}\n`);
    await fs.writeFile(path.join(f.repo, "base"), "base side\n");
    await f.git(["commit", "-am", "change base"]);
    await f.git(["push", "origin", "main"]);
    const base = await f.git(["rev-parse", "HEAD"]);
    const originalTopic = await f.git(["rev-parse", "alpha"]);
    await fs.writeFile(path.join(f.owner.path, "base"), "topic side\n");
    await f.git(["commit", "-am", "change topic"], f.owner.path);
    const topic = await f.git(["rev-parse", "HEAD"], f.owner.path);
    f.calls.length = 0;

    const result = await f.action("update-base");
    expect(result, result.log).toMatchObject({
      status: "error",
      conflict: { scope: f.ref, operation, paths: ["base"] },
    });
    if (operation === "merge") {
      expect(await f.git(["rev-parse", "HEAD"], f.owner.path)).toBe(topic);
      expect(await f.git(["rev-parse", "MERGE_HEAD"], f.owner.path)).toBe(base);
    } else {
      expect(await f.git(["rev-parse", "REBASE_HEAD"], f.owner.path)).toBe(topic);
      expect(
        await f.git(["merge-base", "--is-ancestor", base, "HEAD"], f.owner.path),
      ).toBe("");
    }
    expect(
      await f.git(["diff", "--name-only", "--diff-filter=U"], f.owner.path),
    ).toBe("base");
    expect(await f.git(["rev-parse", "HEAD"])).toBe(base);
    expect(await f.git(["rev-parse", "alpha"])).toBe(originalTopic);
    expect(await f.git(["status", "--porcelain"])).toBe("");
    expect(
      f.calls.some(({ args }) => args.includes("push") || args.includes("update")),
    ).toBe(false);

    await fs.writeFile(path.join(f.owner.path, "base"), "resolved\n");
    await f.git(["add", "base"], f.owner.path);
    const paused = await f.service.readGitWorkspace(f.ref);
    const followup = {
      scope: f.ref,
      revision: paused.revision,
      action: "continue" as const,
    };
    const resumed = operation === "merge"
      ? await f.service.executeGitMergeOperation(
          (await f.service.prepareGitMergeOperation(followup)).token,
        )
      : await f.service.executeGitRebaseOperation(
          (await f.service.prepareGitRebaseOperation(followup)).token,
        );
    expect(resumed).toMatchObject({ status: "success" });
    const retried = await f.action("update-base");
    expect(retried.status, retried.log).toBe("success");
    expect(
      await f.git(["merge-base", "--is-ancestor", base, "HEAD"], f.owner.path),
    ).toBe("");
    expect(await f.git(["rev-parse", "alpha"])).toBe(originalTopic);
    expect(await f.git(["rev-parse", "refs/heads/main"], f.remote)).toBe(base);
  }),
  // Native conflict, Continue and manual refresh use separate Git admissions.
  // The rebase case took 55s locally alongside other Git-heavy cases.
  gitIntegrationBudget(45000),
);

it(
  "update-base never treats remote authentication/transport failure as an absent branch",
  fixtureScope.run(async () => {
    const f = await fixture();
    f.intercept(async (exe, args) => {
      if (args.includes("ls-remote"))
        throw new CommandExitError(
          "Transport failed",
          128,
          "",
          "fixture auth failure",
        );
    });
    const before = await f.git(["rev-parse", "main"]);
    const result = await f.action("update-base");
    expect(result.status).toBe("error");
    expect(
      f.calls.some(
        (c) =>
          c.args[0] === "topics" ||
          (c.cwd === f.owner.path && c.args.includes("fetch")),
      ),
    ).toBe(false);
    expect(await f.git(["rev-parse", "main"])).toBe(before);
  }),
  gitIntegrationBudget(15000),
);

it(
  "update-remote can update clone from the original local topic before that branch is published",
  fixtureScope.run(async () => {
    const f = await fixture();
    // Original has no alpha on remote; first export creates/advances the local branch.
    expect((await f.action("publish")).status).toBe("success");
    await f.git(["update-ref", "-d", "refs/heads/alpha"], f.remote);
    await f.git(["checkout", "alpha"]);
    await fs.writeFile(path.join(f.repo, "from-primary"), "local only\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "local topic advance"]);
    const next = await f.git(["rev-parse", "HEAD"]);
    await f.git(["checkout", "main"]);
    f.calls.length = 0;
    const result = await f.action("update-remote");
    expect(result.status, result.log).toBe("success");
    expect(await f.git(["rev-parse", "HEAD"], f.owner.path)).toBe(next);
    expect(f.calls.some((c) => c.args.includes("push"))).toBe(false);
  }),
  gitIntegrationBudget(15000),
);

it.each(["dirty", "active"])(
  "incoming sync refuses a %s clone without exporting or overwriting edits",
  fixtureScope.run(async (mode) => {
    const f = await fixture();
    await f.git(["checkout", "alpha"]);
    await fs.writeFile(path.join(f.repo, "incoming"), "incoming\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "incoming"]);
    const primary = await f.git(["rev-parse", "HEAD"]);
    await f.git(["checkout", "main"]);
    const clone = await f.git(["rev-parse", "HEAD"], f.owner.path);
    if (mode === "dirty")
      await fs.writeFile(path.join(f.owner.path, "topic"), "unsaved\n");
    else
      (f.service as unknown as { runList: Run[] }).runList = [
        {
          id: "active",
          projectId: f.project.id,
          context: f.ref,
          status: "running",
        } as Run,
      ];
    f.calls.length = 0;
    const result = await f.action("sync");
    expect(result.status).toBe("error");
    expect(await f.git(["rev-parse", "alpha"])).toBe(primary);
    expect(await f.git(["rev-parse", "HEAD"], f.owner.path)).toBe(clone);
    expect(f.calls.some((c) => c.args.includes("push"))).toBe(false);
    if (mode === "dirty")
      expect(await fs.readFile(path.join(f.owner.path, "topic"), "utf8")).toBe(
        "unsaved\n",
      );
  }),
  gitIntegrationBudget(15000),
);

it(
  "incoming Sync merges and exports with a busy terminal in the same copy, without touching the terminal",
  fixtureScope.run(async () => {
    const f = await fixture();
    await f.git(["checkout", "alpha"]);
    await fs.writeFile(path.join(f.repo, "incoming"), "incoming\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "incoming"]);
    const incoming = await f.git(["rev-parse", "HEAD"]);
    await f.git(["checkout", "main"]);
    const primaryHead = await f.git(["rev-parse", "HEAD"]);
    const cloneBefore = await f.git(["rev-parse", "HEAD"], f.owner.path);
    const inspectIdleContext = vi.fn(() => {
      throw Error("Terminal has a foreground job");
    });
    const prepareContextDeletion = vi.fn(() => {
      throw Error("Terminal must not be stopped");
    });
    f.service.setTerminalDeletionController({
      inspectIdleContext,
      prepareContextDeletion,
    });
    const lease = await f.service.acquireTerminalContext(f.ref);
    try {
      f.calls.length = 0;
      const result = await f.action("sync");
      expect(result.status, result.log).toBe("success");
      expect(inspectIdleContext).not.toHaveBeenCalled();
      expect(prepareContextDeletion).not.toHaveBeenCalled();
      expect(
        await fs.readFile(path.join(f.owner.path, "incoming"), "utf8"),
      ).toBe("incoming\n");
      const merged = await f.git(["rev-parse", "HEAD"], f.owner.path);
      expect(await f.git(["merge-base", merged, incoming], f.owner.path)).toBe(
        incoming,
      );
      expect(
        await f.git(["merge-base", merged, cloneBefore], f.owner.path),
      ).toBe(cloneBefore);
      expect(await f.git(["rev-parse", "refs/heads/alpha"])).toBe(merged);
      expect(await f.git(["rev-parse", "HEAD"])).toBe(primaryHead);
    } finally {
      lease.release();
    }
  }),
  gitIntegrationBudget(20000),
);

it.each(["merge", "already-included", "absent"] as const)(
  "manual sync does not export a later terminal commit during the %s handoff",
  fixtureScope.run(async (scenario) => {
    const f = await fixture();
    if (scenario === "merge") {
      await f.git(["checkout", "alpha"]);
      await f.git(["commit", "--allow-empty", "-m", "incoming"]);
      await f.git(["checkout", "main"]);
    } else if (scenario === "absent") {
      await f.git(["branch", "-D", "alpha"]);
    }
    const refs = () =>
      f.git([
        "for-each-ref",
        "--format=%(refname) %(objectname)",
        "refs/heads",
        "refs/desktop/contexts",
      ]);
    const journal = () =>
      fs
        .readFile(path.join(f.home, ".goga/desktop/sync/journal.json"), "utf8")
        .catch((err) => {
          if (err.code !== "ENOENT") throw err;
          return null;
        });
    const beforeRefs = await refs(),
      beforeJournal = await journal();
    let external = "";
    const request = ContextSyncManager.prototype.request;
    const handoff = vi
      .spyOn(ContextSyncManager.prototype, "request")
      .mockImplementationOnce(async function (
        this: ContextSyncManager,
        ...args
      ) {
        await f.git(
          ["commit", "--allow-empty", "-m", "terminal after receipt"],
          f.owner.path,
        );
        external = await f.git(["rev-parse", "HEAD"], f.owner.path);
        return request.apply(this, args);
      });
    try {
      const result = await f.action("sync");
      expect(handoff).toHaveBeenCalledTimes(1);
      expect(result.status, result.log).toBe("error");
      expect(result.error).toMatch(/не отправлен/i);
      expect(external).not.toBe("");
      expect(await f.git(["rev-parse", "HEAD"], f.owner.path)).toBe(external);
      expect(await refs()).toBe(beforeRefs);
      expect(await journal()).toBe(beforeJournal);
      expect(f.calls.some((c) => c.args.includes("push"))).toBe(false);
    } finally {
      handoff.mockRestore();
    }
  }),
  gitIntegrationBudget(20000),
);

it(
  "manual sync refuses a source branch changed during fetch and records the partial attempt",
  fixtureScope.run(async () => {
    const journal = new DesktopDiagnosticsJournal();
    const f = await fixture(journal);
    await f.git(["checkout", "alpha"]);
    await fs.writeFile(path.join(f.repo, "incoming"), "incoming\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "incoming"]);
    await f.git(["checkout", "main"]);
    const main = await f.git(["rev-parse", "main"]);
    const clone = await f.git(["rev-parse", "HEAD"], f.owner.path);
    let changed = false;
    f.intercept(async (_exe, args, cwd) => {
      if (!changed && cwd === f.owner.path && args.includes("fetch")) {
        changed = true;
        await f.git(["update-ref", "refs/heads/alpha", main]);
      }
    });
    f.calls.length = 0;
    const result = await f.action("sync");
    expect(result.status).toBe("error");
    const topic = desktopDiagnosticOwner(f.ref, await f.service.assistantOwner(f.ref));
    const original = desktopDiagnosticOwner(f.project.id, await f.service.assistantOwner(f.project.id));
    expect(result.diagnosticRef).toMatchObject({ owner: topic, operationKey: "repo.sync", phase: "verify" });
    const evidence = journal.read(topic, { view: "focused" }, result.diagnosticRef?.errorRef);
    expect(evidence).toMatchObject({
      status: "ok",
      entries: [{
        kind: "error", scope: "topic", attemptId: result.diagnosticRef?.attemptId,
        outcome: "partial", phase: "verify", errorCode: "operation-failed",
        stages: [
          { scope: "topic", phase: "prepare", outcome: "succeeded" },
          { scope: "project", phase: "verify", outcome: "succeeded" },
          { scope: "topic", phase: "fetch", outcome: "succeeded" },
          { scope: "project", phase: "verify", outcome: "failed" },
        ],
      }],
    });
    expect(journal.read(original, { view: "focused" }, result.diagnosticRef?.errorRef))
      .toEqual({ status: "focus-unavailable" });
    expect(JSON.stringify(evidence)).not.toContain(f.owner.path);
    expect(changed).toBe(true);
    expect(await f.git(["rev-parse", "HEAD"], f.owner.path)).toBe(clone);
    expect(await f.git(["rev-parse", "alpha"])).toBe(main);
    expect(
      f.calls.some((c) => c.args.includes("push") || c.args.includes("merge")),
    ).toBe(false);
  }),
  gitIntegrationBudget(15000),
);

it(
  "topic refresh works without any server remote and never publishes",
  fixtureScope.run(async () => {
    const f = await fixture();
    const clone = await f.git(["rev-parse", "HEAD"], f.owner.path);
    await f.git(["remote", "remove", "origin"]);
    f.calls.length = 0;
    const result = await f.action("update-remote");
    expect(result.status, result.log).toBe("success");
    expect(await f.git(["rev-parse", "HEAD"], f.owner.path)).toBe(clone);
    expect(
      f.calls.some(
        (c) =>
          c.args.includes("push") ||
          c.args.includes("ls-remote") ||
          (c.cwd === f.repo && c.args.includes("fetch")),
      ),
    ).toBe(false);
  }),
  gitIntegrationBudget(15000),
);

it.each(["absent", "behind"])(
  "manual sync handles an %s original branch without losing commits",
  fixtureScope.run(async (mode) => {
    const f = await fixture();
    let expected = await f.git(["rev-parse", "HEAD"], f.owner.path);
    if (mode === "absent") await f.git(["branch", "-D", "alpha"]);
    else {
      expect((await f.action("sync")).status).toBe("success");
      await f.git(["checkout", "alpha"]);
      await fs.writeFile(path.join(f.repo, "incoming-only"), "incoming\n");
      await f.git(["add", "."]);
      await f.git(["commit", "-m", "advance"]);
      expected = await f.git(["rev-parse", "HEAD"]);
      await f.git(["checkout", "main"]);
    }
    const result = await f.action("sync");
    expect(result.status, result.log).toBe("success");
    expect(await f.git(["rev-parse", "HEAD"], f.owner.path)).toBe(expected);
    expect(await f.git(["rev-parse", "alpha"])).toBe(expected);
    expect(await f.git(["status", "--porcelain"], f.owner.path)).toBe("");
  }),
  gitIntegrationBudget(15000),
);

it(
  "incoming sync retains its native fence if clone lifecycle release fails after a completed merge",
  fixtureScope.run(async () => {
    const f = await fixture();
    await f.git(["checkout", "alpha"]);
    await fs.writeFile(path.join(f.repo, "incoming"), "incoming\n");
    await f.git(["add", "."]);
    await f.git(["commit", "-m", "incoming"]);
    const original = await f.git(["rev-parse", "HEAD"]);
    await f.git(["checkout", "main"]);
    let executed = false,
      faulted = false;
    f.intercept(async (_exe, args) => {
      if (args.includes("merge")) executed = true;
    });
    const { CloneStore } = await import("../src/host/clone-store");
    const real = CloneStore.prototype.withRepositoryLock;
    vi.spyOn(CloneStore.prototype, "withRepositoryLock").mockImplementation(
      async function (
        this: InstanceType<typeof CloneStore>,
        key,
        action,
        options,
      ) {
        const result = await real.call(this, key, action, options);
        if (executed && !faulted) {
          faulted = true;
          throw Error("fixture post-merge lifecycle release failure");
        }
        return result;
      },
    );
    f.calls.length = 0;
    expect((await f.action("sync")).status).toBe("error");
    expect(faulted).toBe(true);
    expect(f.calls.some((c) => c.args.includes("push"))).toBe(false);
    expect(await f.git(["rev-parse", "alpha"])).toBe(original);
    const directory = path.join(f.home, ".goga/desktop/git-operations");
    const records = (await fs.readdir(directory)).filter((n) =>
      n.endsWith(".json"),
    );
    expect(records).toHaveLength(1);
    const receipt = JSON.parse(
      await fs.readFile(path.join(directory, records[0]), "utf8"),
    );
    expect(receipt.recovery).not.toBeNull();
    expect(receipt.result.recovery).toBe("retained");
  }),
  gitIntegrationBudget(15000),
);
