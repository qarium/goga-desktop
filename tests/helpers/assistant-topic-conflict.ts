import { expect } from "vitest";
import * as fs from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { HostService } from "../../src/host/service";
import { NodeRunner, type Runner } from "../../src/host/process";
import { CloneManager } from "../../src/host/clones";
import { worktreeContextRef } from "../../src/shared/worktrees";
import { assistantExecutor, type Grant } from "../../src/host/assistant/tools";
import type { ToolInvocation } from "../../src/host/assistant/tool-server";
import type { TopicContextRef } from "../../src/shared/worktrees";
export interface AssistantFixture {
  svc: HostService;
  home: string;
  ref: TopicContextRef;
  owner: string;
  askTools: (approve: Grant, receipt?: (s: string) => void, secrets?: readonly string[]) => ToolInvocation;
  assertUntouched: () => Promise<void>;
  staged: () => Promise<string>;
  unmerged: () => Promise<string>;
}
export async function withAssistantConflict<T>(
  run: (fixture: AssistantFixture) => Promise<T>,
  content = { file:"policy.txt", base:"base\n", current:"current\n", incoming:"incoming\n" },
) {
  const root = await fs.mkdtemp(
      path.join(await fs.realpath(tmpdir()), "assistant-host-spec-"),
    ),
    home = path.join(root, "home"),
    repo = path.join(root, "source");
  await Promise.all([fs.mkdir(home), fs.mkdir(repo)]);
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0",
    GIT_AUTHOR_NAME: "Test Fixture",
    GIT_AUTHOR_EMAIL: "test@example.invalid",
    GIT_COMMITTER_NAME: "Test Fixture",
    GIT_COMMITTER_EMAIL: "test@example.invalid",
  };
  for (const k of Object.keys(process.env))
    if (k.startsWith("GIT_") && !(k in env)) env[k] = undefined;
  // Use the same limit as the Desktop runner; ACP qualification may run in parallel
  // with the native Git suites on a shared runner.
  const node = new NodeRunner(120000, env);
  const git = async (cwd: string, args: string[]) =>
    (
      await node.command(
        "git",
        ["-c", "core.hooksPath=/dev/null", ...args],
        cwd,
        env,
      )
    ).stdout.trim();
  const runner: Runner = {
    commandBytes: (c) => {
      if (
        path.basename(c.executable) !== "git" ||
        !c.cwd.startsWith(root + path.sep)
      )
        throw Error("outside synthetic owner");
      return node.commandBytes(c);
    },
    command: (exe, args, cwd, over, stdin) => {
      if (exe !== "git" || !cwd.startsWith(root + path.sep))
        throw Error("outside synthetic owner");
      return node.command(exe, args, cwd, { ...env, ...over }, stdin);
    },
    start() {
      throw Error("no process launches");
    },
    kill() {
      throw Error("no owned processes");
    },
    dispose: () => node.dispose(),
  };
  const svc = new HostService({
    home,
    dataDir: path.join(root, "data"),
    runner,
    goga: "forbidden",
    shellPath: async () => "/usr/bin:/bin",
  });
  // Native Git creates an ephemeral verified index under os.tmpdir(). Give this
  // worker its own scratch area rather than permitting access outside the fixture.
  const oldTemp = process.env.TMPDIR;
  const scratch = path.join(root, "scratch");
  await fs.mkdir(scratch, { mode: 0o700 });
  process.env.TMPDIR = scratch;
  try {
    await git(repo, ["init", "-b", "main"]);
    await fs.writeFile(path.join(repo, content.file), content.base);
    await git(repo, ["add", "."]);
    await git(repo, ["commit", "-m", "base"]);
    await git(repo, ["branch", "alpha"]);
    await git(repo, ["branch", "beta"]);
    const project = await svc.addProject(repo),
      m = new CloneManager(home, runner),
      create = async (topic: string) =>
        m.ensure(project, {
          projectId: project.id,
          year: "2026",
          branch: topic,
          topic,
        });
    const a = await create("alpha"),
      b = await create("beta"),
      ref = worktreeContextRef(a),
      sib = worktreeContextRef(b),
      owner = await svc.assistantOwner(ref);
    expect(
      new Set(
        await Promise.all([
          svc.assistantOwner(project.id),
          svc.assistantOwner(sib),
          svc.assistantOwner(ref),
          svc.assistantOwner(null),
        ]),
      ).size,
    ).toBe(4);
    await git(a.path, ["checkout", "-b", "incoming"]);
    await fs.writeFile(path.join(a.path, content.file), content.incoming);
    await git(a.path, ["commit", "-am", "theirs"]);
    await git(a.path, ["checkout", "alpha"]);
    await fs.writeFile(path.join(a.path, content.file), content.current);
    await git(a.path, ["commit", "-am", "ours"]);
    await expect(
      git(a.path, ["merge", "--no-edit", "incoming"]),
    ).rejects.toThrow();
    const workdir = await svc.assistantWorkingDirectory(ref, owner);
    const askTools = (
      approve: Grant,
      receipt: (s: string) => void = () => {},
      secrets: readonly string[] = [],
    ) =>
      assistantExecutor(svc)(
        ref,
        approve,
        new AbortController().signal,
        async () => {
          expect(await svc.assistantOwner(ref)).toBe(owner);
        },
        receipt,
        workdir,
        undefined, secrets,
      );
    return await run({
      svc,
      home,
      ref,
      owner,
      askTools,
      assertUntouched: async () => {
        for (const src of [repo, b.path]) {
          expect(
            await fs.readFile(path.join(src, content.file), "utf8"),
          ).toEqual(content.base);
          expect(await git(src, ["status", "--porcelain"])).toBe("");
        }
      },
      staged: () => git(a.path, ["diff", "--cached", "--", content.file]),
      unmerged: () => git(a.path, ["ls-files", "-u"]),
    });
  } finally {
    try {
      await svc.dispose();
    } finally {
      if (oldTemp === undefined) delete process.env.TMPDIR;
      else process.env.TMPDIR = oldTemp;
      await fs.rm(root, { recursive: true, force: true });
    }
  }
}
