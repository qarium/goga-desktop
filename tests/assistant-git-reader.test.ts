import { createHash } from "node:crypto";
import * as fs from "node:fs/promises";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import * as assistantGit from "../src/host/assistant/git-reader";
import { GitWorkspaceReader } from "../src/host/git-workspace-reader";
import { withNativeGitPolicy } from "../src/host/git-native-policy";
import { NodeRunner } from "../src/host/process";
import { withAssistantConflict } from "./helpers/assistant-topic-conflict";

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const dispose of cleanup.splice(0).reverse()) await dispose();
});

async function fixture() {
  const root = await fs.realpath(await fs.mkdtemp("/private/tmp/goga-assistant-git-test-"));
  cleanup.push(() => fs.rm(root, { recursive: true, force: true }));
  const git = new NodeRunner(10_000);
  cleanup.push(() => git.dispose());
  const setup = async (...args: string[]) => (
    await git.command("git", [
      "-c", "core.hooksPath=/dev/null", "-c", "gc.auto=0",
      "-c", "maintenance.auto=false", "-c", "user.name=Fixture",
      "-c", "user.email=fixture@example.invalid", ...args,
    ], root, { HOME: root, GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1" })
  ).stdout;
  await setup("init", "-b", "main");
  const calls: string[][] = [];
  const reader = new GitWorkspaceReader({
    scope: "project",
    root,
    verify: async () => {},
    git: (args) => {
      calls.push(args);
      return withNativeGitPolicy("local-read", async () =>
        (await git.command("git", args, root, { HOME: root })).stdout);
    },
  });
  const { dev, ino } = await fs.lstat(root, { bigint: true });
  return {
    setup, root, calls, reader, workdir: { path: root, dev, ino },
    write: (p: string, data: string) => fs.writeFile(path.join(root, p), data),
    hashIndex: async () => createHash("sha256").update(
      await fs.readFile(path.join(root, ".git/index")),
    ).digest("hex"),
  };
}

describe("assistant-only Git reads", () => {
  it("lists changed safe paths only, with separate index and worktree status and no rename sources", async () => {
    const f = await fixture();
    await f.write("tracked.txt", "old\n");
    await f.write(".env.local", "PRIVATE_FIXTURE\n");
    await f.setup("add", "--", "tracked.txt", ".env.local");
    await f.setup("commit", "-m", "fixture");
    await f.write("tracked.txt", "stage\n");
    await f.setup("add", "--", "tracked.txt");
    await f.write("tracked.txt", "work\n");
    await f.write(".env.local", "other\n");
    await f.write("new.txt", "new\n");
    const index = await f.hashIndex();
    expect(typeof assistantGit.readAssistantGitStatus).toBe("function");
    const result = await assistantGit.readAssistantGitStatus(f.reader);
    expect(result).toEqual({
      repository: "ready", branch: "main",
      files: expect.arrayContaining([
        { path: "new.txt", indexStatus: "?", worktreeStatus: "?" },
        { path: "tracked.txt", indexStatus: "M", worktreeStatus: "M" },
      ]),
      truncated: false,
    });
    expect(result.files).toHaveLength(2);
    expect(await f.hashIndex()).toBe(index);
    expect(f.calls.filter((args) => args.includes("status"))).toHaveLength(1);
    expect(f.calls.every((args) => args.includes("--no-optional-locks"))).toBe(true);
  });

  it("masks only configured credentials in all three versions of exactly one literal path", async () => {
    const f = await fixture();
    const name = "-one[1].txt";
    const secrets = ["HEAD_FIXTURE_VALUE", "INDEX_FIXTURE_VALUE", "WORKTREE_FIXTURE_VALUE"];
    const version = (text: string, value: string) =>
      text + "\ntoken = literal documentation\nsample = " + value + "\n";
    await f.write(name, version("base", secrets[0]));
    await f.write("-one1.txt", "neighbor\n");
    await f.setup("add", "--", name, "-one1.txt");
    await f.setup("commit", "-m", "fixture");
    await f.write(name, version("staged", secrets[1]));
    await f.setup("add", "--", name);
    await f.write(name, version("working", secrets[2]));
    await f.write("-one1.txt", "NEIGHBOR_FIXTURE_VALUE\n");
    const index = await f.hashIndex();
    expect(typeof assistantGit.readAssistantGitDiff).toBe("function");
    const result = await assistantGit.readAssistantGitDiff(f.reader, f.workdir, name, secrets);
    expect(result).toMatchObject({ path: name, truncated: false });
    expect(result.staged).toContain("-base");
    expect(result.staged).toContain("+staged");
    expect(result.unstaged).toContain("-staged");
    expect(result.unstaged).toContain("+working");
    for (const diff of [result.staged, result.unstaged]) {
      expect(diff).toContain(" token = literal documentation\n");
      expect(diff).toContain(" sample = [redacted]\n");
    }
    expect(JSON.stringify(result)).not.toContain("FIXTURE_VALUE");
    expect(await f.hashIndex()).toBe(index);
  });

  it("masks a configured multiline credential before extracting Git diff context", async () => {
    const f = await fixture();
    const before = "HEAD_FIXTURE_FIRST\n  HEAD_FIXTURE_SECOND";
    const after = "WORKTREE_FIXTURE_FIRST\n  WORKTREE_FIXTURE_SECOND";
    await f.write("policy.yml", "note: |\n  " + before + "\nstate: pending\n");
    await f.setup("add", "--", "policy.yml");
    await f.setup("commit", "-m", "fixture");
    await f.write("policy.yml", "note: |\n  " + after + "\nstate: ready\n");
    expect(typeof assistantGit.readAssistantGitDiff).toBe("function");
    const result = await assistantGit.readAssistantGitDiff(
      f.reader, f.workdir, "policy.yml", [before, after],
    );
    expect(result).toMatchObject({ path: "policy.yml", staged: "", truncated: false });
    expect(result.unstaged).toContain(" note: |\n   [redacted]\n \n-state: pending\n+state: ready\n");
    expect(result.unstaged).not.toMatch(/(?:HEAD|WORKTREE)_FIXTURE_(?:FIRST|SECOND)/);
  });

  it("never admits secret paths or links into an adjacent folder", async () => {
    const f = await fixture();
    await f.write(".env.local", "PRIVATE_FIXTURE\n");
    await fs.symlink(".env.local", path.join(f.root, "link.txt"));
    expect(typeof assistantGit.readAssistantGitDiff).toBe("function");
    await expect(assistantGit.readAssistantGitDiff(f.reader, f.workdir, ".env.local")).rejects.toThrow();
    await expect(assistantGit.readAssistantGitDiff(f.reader, f.workdir, "link.txt")).rejects.toThrow();
  });
  it("represents deleted working files and unstaged additions without inspecting adjacent paths", async () => {
    const f = await fixture();
    await fs.mkdir(path.join(f.root, "nested"));
    await f.write("nested/removed.txt", "deleted working content\n");
    await f.setup("add", "--", "nested/removed.txt");
    await f.setup("commit", "-m", "fixture");
    await fs.rm(path.join(f.root, "nested"), { recursive: true });
    await f.write("new.txt", "new working content\n");
    const removed = await assistantGit.readAssistantGitDiff(f.reader, f.workdir, "nested/removed.txt");
    expect(removed.unstaged).toContain("-deleted working content");
    expect(removed.staged).toBe("");
    const added = await assistantGit.readAssistantGitDiff(f.reader, f.workdir, "new.txt");
    expect(added.unstaged).toContain("+new working content");
    expect(added.staged).toBe("");
  });

  it("provides bounded result sizes", async () => {
    const f = await fixture();
    await Promise.all(Array.from({ length: 100 }, (_, i) => f.write(`new-${i}.txt`, "x\n")));
    const status = await assistantGit.readAssistantGitStatus(f.reader);
    expect(status.files.length).toBeLessThanOrEqual(80);
    expect(status.truncated).toBe(true);
    await f.write("new-1.txt", Array.from({ length: 10_000 }, () => "long normal line\n").join(""));
    const result = await assistantGit.readAssistantGitDiff(f.reader, f.workdir, "new-1.txt");
    expect(Buffer.byteLength(result.unstaged)).toBeLessThanOrEqual(8_000);
    expect(result.truncated).toBe(true);
  });

  it("proves a large untracked file is eligible for editing without reading Git blob contents", async () => {
    const f = await fixture();
    const file = "pipeline.yml";
    const unchanged = "steps:\n" + "  - name: sample\n".repeat(700);
    await f.write(file, unchanged);
    expect((await assistantGit.readAssistantGitDiff(f.reader, f.workdir, file)).truncated).toBe(true);
    f.calls.length = 0;
    expect(typeof assistantGit.verifyAssistantEditableGitPath).toBe("function");
    await expect(assistantGit.verifyAssistantEditableGitPath(f.reader, f.workdir, file)).resolves.toBeUndefined();
    expect(f.calls.some(argv => argv.includes("ls-files") && argv.includes(file))).toBe(true);
    expect(f.calls.some(argv => argv.includes("cat-file") || argv.includes("diff"))).toBe(false);
    expect(await fs.readFile(path.join(f.root, file), "utf8")).toBe(unchanged);
  });

  it("keeps ignored, linked, non-file, and wrong-root paths ineligible for an edit", async () => {
    const f = await fixture();
    await f.write(".gitignore", "ignored.yml\n");
    await f.write("ignored.yml", "contents: ignored\n");
    await fs.mkdir(path.join(f.root, "directory"));
    await f.write("directory/regular.yml", "contents: regular\n");
    await fs.symlink("directory/regular.yml", path.join(f.root, "symlink.yml"));
    await fs.link(path.join(f.root, "directory/regular.yml"), path.join(f.root, "hardlink.yml"));
    expect(typeof assistantGit.verifyAssistantEditableGitPath).toBe("function");
    for (const file of ["ignored.yml", "directory", "symlink.yml", "hardlink.yml", "missing.yml"])
      await expect(assistantGit.verifyAssistantEditableGitPath(f.reader, f.workdir, file)).rejects.toThrow();
    await fs.unlink(path.join(f.root, "hardlink.yml"));
    await expect(assistantGit.verifyAssistantEditableGitPath(
      f.reader, { ...f.workdir, ino: f.workdir.ino + 1n }, "directory/regular.yml",
    )).rejects.toThrow();
  });

  it("ignores included configuration, external diff and executable clean filters", async () => {
    const f = await fixture();
    await f.write("feature.txt", "base\n");
    await f.write(".gitattributes", "*.txt filter=fixture diff=fixture\n");
    await f.setup("add", "--", "feature.txt", ".gitattributes");
    await f.setup("commit", "-m", "fixture");
    await f.write("feature.txt", "changed\n");
    await f.setup("config", "filter.fixture.clean", "false");
    await f.setup("config", "filter.fixture.required", "true");
    await f.setup("config", "diff.fixture.command", "false");
    await f.setup("config", "diff.fixture.textconv", "false");
    await f.write("bad-config", "[not-valid\n");
    await f.setup("config", "include.path", path.join(f.root, "bad-config"));
    try {
      const status = await assistantGit.readAssistantGitStatus(f.reader);
      expect(status.files).toContainEqual({
        path: "feature.txt", indexStatus: ".", worktreeStatus: "M",
      });
      const diff = await assistantGit.readAssistantGitDiff(f.reader, f.workdir, "feature.txt");
      expect(diff.unstaged).toContain("+changed");
    } finally {
      // The fixture runner still needs normal Git semantics for other tests.
      await fs.rm(path.join(f.root, "bad-config"));
    }
  });

  it("uses the physical managed topic and never falls back to its primary or sibling", async () => {
    await withAssistantConflict(async ({ svc, ref, owner, assertUntouched }) => {
      const signal = new AbortController().signal;
      const expected = await svc.assistantWorkingDirectory(ref, owner);
      const primary = await svc.assistantWorkingDirectory(
        ref.projectId, await svc.assistantOwner(ref.projectId),
      );
      await fs.writeFile(path.join(expected.path, "only-in-topic.txt"), "topic file\n");
      const status = await svc.assistantGitStatus(ref, signal, expected);
      expect(status.branch).toBe("alpha");
      expect(status.files).toContainEqual({
        path: "only-in-topic.txt", indexStatus: "?", worktreeStatus: "?",
      });
      const diff = await svc.assistantGitDiff(ref, "only-in-topic.txt", signal, expected);
      expect(diff.unstaged).toContain("+topic file");
      await expect(svc.assistantGitStatus(ref, signal, primary)).rejects.toThrow();
      await expect(svc.assistantGitDiff(
        ref.projectId, "only-in-topic.txt", signal, primary,
      )).rejects.toThrow();
      expect(typeof svc.assistantVerifyEditableGitPath).toBe("function");
      await expect(svc.assistantVerifyEditableGitPath(
        ref, "only-in-topic.txt", signal, expected,
      )).resolves.toBeUndefined();
      await expect(svc.assistantVerifyEditableGitPath(
        ref, "only-in-topic.txt", signal, primary,
      )).rejects.toThrow();
      // Even without conflict markers on disk, non-stage-0 index entries
      // cannot be used by the ordinary OpenCode edit pipeline.
      await fs.writeFile(path.join(expected.path, "policy.txt"), "normal working text\n");
      await expect(svc.assistantVerifyEditableGitPath(
        ref, "policy.txt", signal, expected,
      )).rejects.toThrow();
      await fs.rename(expected.path, expected.path + ".moved");
      try {
        await expect(svc.assistantGitStatus(ref, signal, expected)).rejects.toThrow();
      } finally {
        await fs.rename(expected.path + ".moved", expected.path);
      }
      await assertUntouched();
    });
  }, 90_000);

});
