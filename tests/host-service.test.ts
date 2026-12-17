import { it, expect, afterEach, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  writeFile,
  rm,
  readFile,
  symlink,
  stat,
  rename,
} from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { DesktopDiagnosticsJournal, desktopDiagnosticOwner } from "../src/host/desktop-diagnostics";
import { HostService, PipelineLaunchDiagnosticError } from "../src/host/service";
import { CommandExitError, NodeRunner, type Runner } from "../src/host/process";
import { withReadScope } from "../src/host/read-scope";
import type { FileClipboard } from "../src/shared/project-overview";
import { worktreeContextRef } from "../src/shared/worktrees";
import { gitIntegrationBudget } from "./helpers/git-integration";
const dirs: string[] = [];
const services: HostService[] = [];
afterEach(async () => {
  await Promise.all(services.splice(0).map((s) => s.dispose()));
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
async function setup(
  own = false,
  fileClipboard?: FileClipboard,
  diagnostics?: DesktopDiagnosticsJournal,
  environmentCrypto?: ConstructorParameters<typeof HostService>[0]["environmentCrypto"],
) {
  const dir = await mkdtemp("/private/tmp/goga-service-");
  dirs.push(dir);
  const repo = path.join(dir, "repo"),
    home = path.join(dir, "home");
  await mkdir(repo);
  await mkdir(home);
  const node = new NodeRunner();
  for (const args of [
    ["init", "-b", "main"],
    ["config", "user.email", "test@example.com"],
    ["config", "user.name", "Test"],
    ["commit", "--allow-empty", "-m", "initial"],
  ])
    await node.command("git", args, repo);
  await mkdir(path.join(repo, ".goga/workflows"), { recursive: true });
  await writeFile(
    path.join(repo, ".goga/workflows/build.yml"),
    "prompt: hi\nprofile: base\n",
  );
  await mkdir(path.join(repo, ".goga/profiles"));
  await writeFile(path.join(repo, ".goga/profiles/local.yml"), "{}");
  await mkdir(path.join(home, ".goga/profiles"), { recursive: true });
  await writeFile(path.join(home, ".goga/profiles/local.yml"), "{}");
  await node.command("git", ["add", "."], repo);
  await node.command("git", ["commit", "-m", "config"], repo);
  const calls: string[][] = [];
  const runner: Runner = {
    ...node,
    kill: node.kill.bind(node),
    start: (_exe, args, cwd) => {
      calls.push(args);
      return node.start(
        process.execPath,
        [
          "-e",
          `require('http').createServer((q,s)=>s.end(JSON.stringify({flow_name:'fixture',stages:[]}))).listen(0,'127.0.0.1',function(){console.log('dashboard: http://127.0.0.1:'+this.address().port)})`,
        ],
        cwd,
      );
    },
    command: async (exe, args, cwd) => {
      if (exe === "git") return node.command(exe, args, cwd);
      calls.push(args);
      if (args.includes("--list"))
        return {
          stdout: "* build\n    name: Build\n    description: Real\n",
          stderr: "",
        };
      if (args.includes("board") && cwd !== repo) {
        const branch = (
          await node.command("git", ["branch", "--show-current"], cwd)
        ).stdout.trim();
        const topic = branch
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "");
        const todo = await readFile(
          path.join(
            cwd,
            `.goga/history/${new Date().getFullYear()}/${topic}/todo.md`,
          ),
          "utf8",
        ).catch(() => null);
        return {
          stdout: JSON.stringify(
            todo === null
              ? []
              : [
                  {
                    topic,
                    branch,
                    current: true,
                    remote: false,
                    todo,
                    statuses: ["todo"],
                  },
                ],
          ),
          stderr: "",
        };
      }
      if (args.includes("board"))
        return {
          stdout: JSON.stringify([
            {
              topic: own ? "main" : "existing",
              branch: "main",
              current: true,
              remote: false,
              todo: "old",
              statuses: ["todo"],
            },
          ]),
          stderr: "",
        };
      if (args.includes("--info"))
        return {
          stdout: `name: Build\n---\n${args.includes("plan") ? "" : "* plan:\n    title: Plan\n"}* work:\n    title: Work\n`,
          stderr: "",
        };
      throw new Error("unexpected mutation");
    },
  };
  const service = new HostService({
    home,
    dataDir: path.join(dir, "data"),
    goga: "fake",
    runner,
    fileClipboard,
    diagnostics,
    environmentCrypto,
  });
  services.push(service);
  const project = await service.addProject(repo);
  return { service, project, repo, home, calls, node, runner };
}
it("copies the registered original folder as plain text without reading Git or accepting a supplied path", async () => {
  const clipboard = {
    readFiles: vi.fn(async () => []), writeFiles: vi.fn(async () => {}),
    writeText: vi.fn(async (_text: string) => {}),
  };
  const { service, project, calls } = await setup(false, clipboard);
  calls.length = 0;
  await expect(service.copyProjectPath("/some/other/project")).rejects.toThrow();
  expect(clipboard.writeText).not.toHaveBeenCalled();
  await service.copyProjectPath(project.id);
  expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith(project.path);
  expect(clipboard.writeFiles).not.toHaveBeenCalled();
  expect(clipboard.readFiles).not.toHaveBeenCalled();
  expect(calls).toEqual([]);
}, gitIntegrationBudget(20000));

it(
  "copies the verified absolute topic working copy path, not the project's path",
  async () => {
    const clipboard = {
      readFiles: vi.fn(async () => []),
      writeFiles: vi.fn(async () => {}),
      writeText: vi.fn(async (_text: string) => {}),
    };
    const { service, project, repo, calls } = await setup(false, clipboard);
    const owner = await service.createTopicContext({
      projectId: project.id,
      year: "2026",
      branch: "copyable-path",
      baseRef: "HEAD",
    });
    const ref = worktreeContextRef(owner);
    calls.length = 0;
    expect(path.isAbsolute(owner.path)).toBe(true);
    expect(owner.path).not.toBe(repo);
    await service.copyTopicContextPath(ref);
    expect(clipboard.writeText).toHaveBeenCalledExactlyOnceWith(owner.path);
    expect(clipboard.readFiles).not.toHaveBeenCalled();
    expect(clipboard.writeFiles).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
  },
  gitIntegrationBudget(20000),
);

it(
  "leaves the clipboard unchanged for stale, mismatched, or redirected working copies",
  async () => {
    const clipboard = {
      readFiles: vi.fn(async () => []),
      writeFiles: vi.fn(async () => {}),
      writeText: vi.fn(async (_text: string) => {}),
    };
    const { service, project, repo } = await setup(false, clipboard);
    const owner = await service.createTopicContext({
      projectId: project.id,
      year: "2026",
      branch: "exact-owner",
      baseRef: "HEAD",
    });
    const ref = worktreeContextRef(owner);
    for (const invalid of [
      { ...ref, revision: "66aab33a-89e0-4f65-a85a-be0a1de90c01" },
      { ...ref, topic: "different-topic" },
    ])
      await expect(service.copyTopicContextPath(invalid)).rejects.toThrow();
    await rename(owner.path, owner.path + "-moved");
    await expect(service.copyTopicContextPath(ref)).rejects.toThrow();
    await symlink(repo, owner.path);
    await expect(service.copyTopicContextPath(ref)).rejects.toThrow();
    expect(clipboard.writeText).not.toHaveBeenCalled();
  },
  gitIntegrationBudget(20000),
);

const noTopicDiagnosticRequest = (projectId: string) => ({
  projectId,
  pipeline: "build",
  workflow: "auto",
  profile: "",
  skips: [],
  topic: { mode: "none" as const },
  task: "",
  confirmEmptyTask: false,
  expectedBranch: "main",
  confirmBranchSwitch: false,
  clean: false,
});

function fakeDiagnosticDashboard(runner: Runner) {
  const origin = "http://127.0.0.1:8648";
  const stdout = new PassThrough(),
    stderr = new PassThrough(),
    stdin = new PassThrough();
  const child = Object.assign(new EventEmitter(), {
    stdout, stderr, stdin, pid: 12031,
  }) as unknown as ChildProcessWithoutNullStreams;
  runner.start = () => child;
  runner.kill = async () => { stdout.destroy(); stderr.destroy(); stdin.destroy(); };
  const syntheticGet = (url: string, _options: http.RequestOptions, done: (response: http.IncomingMessage) => void) => {
    if (url !== origin + "/api/status") throw Error("Unexpected synthetic Dashboard URL");
    const response = Object.assign(new PassThrough(), { statusCode: 200 });
    done(response as unknown as http.IncomingMessage);
    response.end(JSON.stringify({ flow_name: "fixture", stages: [] }));
    return new EventEmitter();
  };
  const probe = vi.spyOn(http, "get").mockImplementation(syntheticGet as unknown as typeof http.get);
  return {
    publish: () => stdout.write(`dashboard: ${origin}\n`),
    exit: (code: number) => child.emit("close", code),
    restore: () => probe.mockRestore(),
  };
}

it("records a verified pre-run pipeline preparation failure without allocating a run", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project, runner } = await setup(false, undefined, journal);
  const command = runner.command.bind(runner);
  const syntheticSecret = "synthetic Goga preparation failure";
  runner.command = (exe, args, cwd, env, stdin) => {
    if (exe === "fake" && args.includes("--info"))
      throw Error(syntheticSecret);
    return command(exe, args, cwd, env, stdin);
  };
  const result = await service.launch(noTopicDiagnosticRequest(project.id)).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(PipelineLaunchDiagnosticError);
  if (!(result instanceof PipelineLaunchDiagnosticError)) return;
  expect(result.scope).toBe(project.id);
  const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
  const evidence = journal.read(owner, { view: "focused" }, result.diagnosticRef.errorRef);
  expect(evidence).toMatchObject({
    status: "ok",
    entries: [{
      kind: "error", operationKey: "run.pipeline.launch",
      outcome: "failed", phase: "prepare", errorCode: "operation-failed",
    }],
  });
  expect(JSON.stringify(evidence)).not.toContain(syntheticSecret);
  expect(service.runs()).toEqual([]);
});

it("binds a preparation failure after clone creation to the new topic, not primary", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project, repo, runner } = await setup(true, undefined, journal);
  const command = runner.command.bind(runner);
  runner.command = (exe, args, cwd, env, stdin) => {
    if (exe === "fake" && args.includes("--info") && cwd !== repo)
      throw Error("synthetic clone-scoped preparation failure");
    return command(exe, args, cwd, env, stdin);
  };
  const result = await service.launch({
    ...noTopicDiagnosticRequest(project.id),
    topic: { mode: "new", name: "new-diagnostic-owner", baseRef: "HEAD" },
    confirmBranchSwitch: true,
  }).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(PipelineLaunchDiagnosticError);
  if (!(result instanceof PipelineLaunchDiagnosticError)) return;
  const [copy] = await service.listTopicContexts(project.id);
  const ref = worktreeContextRef(copy);
  expect(result.scope).toEqual(ref);
  const topicOwner = desktopDiagnosticOwner(ref, await service.assistantOwner(ref));
  const primaryOwner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
  expect(journal.read(topicOwner, { view: "focused" }, result.diagnosticRef.errorRef)).toMatchObject({
    status: "ok", entries: [{ scope: "topic", outcome: "partial", phase: "prepare" }],
  });
  expect(journal.read(primaryOwner, { view: "focused" }, result.diagnosticRef.errorRef))
    .toEqual({ status: "focus-unavailable" });
  expect(service.runs()).toEqual([]);
}, gitIntegrationBudget(20000));

it("records an unsuccessful spawn apart from a prepared run and keeps the run failure", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project, runner } = await setup(false, undefined, journal);
  runner.start = () => { throw Error("synthetic spawn failure"); };
  const result = await service.launch(noTopicDiagnosticRequest(project.id)).catch((error: unknown) => error);
  expect(result).toBeInstanceOf(PipelineLaunchDiagnosticError);
  if (!(result instanceof PipelineLaunchDiagnosticError)) return;
  const [run] = service.runs();
  expect(run?.status).toBe("failed");
  expect(result.diagnosticRef.attemptId).toBe(run.id);
  expect(service.pipelineLaunchFailure(run.id)).toEqual(result.diagnosticRef);
  const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
  expect(journal.read(owner, { view: "focused" }, result.diagnosticRef.errorRef)).toMatchObject({
    status: "ok", entries: [{
      kind: "error", outcome: "failed", phase: "spawn", errorCode: "start-failed",
      stages: [{ phase: "prepare", outcome: "succeeded" }],
    }],
  });
});

it("does not journal an expected launch admission rejection", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project } = await setup(false, undefined, journal);
  const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
  await expect(service.launch({
    ...noTopicDiagnosticRequest(project.id), expectedBranch: "stale-selection",
  })).rejects.toThrow();
  expect(journal.read(owner, { view: "recent" })).toEqual({ status: "ok", entries: [] });
  expect(service.runs()).toEqual([]);
});

it("does not restore cleared diagnostics when an active pipeline launch fails", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project, runner } = await setup(false, undefined, journal);
  const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
  const command = runner.command.bind(runner);
  let reachedPreparation = false;
  let release = () => {};
  const blocker = new Promise<void>((resolve) => { release = resolve; });
  runner.command = async (exe, args, cwd, env, stdin) => {
    if (exe === "fake" && args.includes("--info")) {
      reachedPreparation = true;
      await blocker;
      throw Error("synthetic delayed preparation failure");
    }
    return command(exe, args, cwd, env, stdin);
  };
  const failure = service.launch(noTopicDiagnosticRequest(project.id)).catch((error: unknown) => error);
  try {
    await vi.waitFor(() => expect(reachedPreparation).toBe(true));
    await journal.clear();
  } finally { release(); }
  const error = await failure;
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(PipelineLaunchDiagnosticError);
  expect(journal.read(owner, { view: "recent" })).toEqual({ status: "ok", entries: [] });
});

it("keeps the pipeline launch unconfirmed until trusted Dashboard load, not endpoint readiness", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project, runner } = await setup(false, undefined, journal);
  const dashboard = fakeDiagnosticDashboard(runner);
  try {
    const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
    const run = await service.launch(noTopicDiagnosticRequest(project.id));
    const assertUnconfirmed = () => expect(journal.read(owner, { view: "recent" })).toMatchObject({
      status: "ok", entries: [{ kind: "action", attemptId: run.id, outcome: "unconfirmed" }],
    });
    assertUnconfirmed();
    dashboard.publish();
    await vi.waitFor(() => expect(service.runs()[0]?.url).toBeTruthy());
    assertUnconfirmed();
    const url = service.runs()[0].url!;
    expect(service.markDashboardOpened(run.id, url)).toBe(true);
    expect(journal.read(owner, { view: "recent" })).toMatchObject({
      status: "ok", entries: [{ kind: "action", attemptId: run.id, outcome: "succeeded", phase: "dashboard" }],
    });
  } finally { dashboard.restore(); }
});

it("records a Dashboard load failure separately from pipeline startup", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project, runner } = await setup(false, undefined, journal);
  const dashboard = fakeDiagnosticDashboard(runner);
  try {
    const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
    const run = await service.launch(noTopicDiagnosticRequest(project.id));
    dashboard.publish();
    await vi.waitFor(() => expect(service.runs()[0]?.url).toBeTruthy());
    const ref = await service.dashboardFailed(run.id, "synthetic page URL or error");
    expect(ref).toMatchObject({ attemptId: run.id, phase: "dashboard" });
    expect(service.pipelineLaunchFailure(run.id)).toEqual(ref);
    expect(service.runCatalog()[0].diagnosticRef).toBe(ref?.errorRef);
    const evidence = journal.read(owner, { view: "focused" }, ref?.errorRef);
    expect(evidence).toMatchObject({
      status: "ok", entries: [{
        kind: "error", attemptId: run.id, outcome: "partial", phase: "dashboard",
        errorCode: "dashboard-load-failed",
        stages: [
          { phase: "prepare", outcome: "succeeded" },
          { phase: "startup", outcome: "succeeded" },
        ],
      }],
    });
    expect(JSON.stringify(evidence)).not.toContain("synthetic page URL or error");
    expect(service.runs()[0].status).toBe("failed");
  } finally { dashboard.restore(); }
});


it("keeps a running Dashboard load error separate from the later pipeline exit", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project, runner } = await setup(false, undefined, journal);
  const dashboard = fakeDiagnosticDashboard(runner);
  try {
    const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
    const run = await service.launch(noTopicDiagnosticRequest(project.id));
    dashboard.publish();
    await vi.waitFor(() => expect(service.runs()[0]?.url).toBeTruthy());
    expect(service.markDashboardOpened(run.id, service.runs()[0].url!)).toBe(true);
    const ref = await service.dashboardFailed(run.id, "private page detail");
    expect(ref).toMatchObject({ operationKey: "run.dashboard.load", phase: "dashboard" });
    expect(service.runCatalog()[0]).toMatchObject({ status: "running" });
    expect(service.runCatalog()[0].diagnosticRef).toBeUndefined();
    const load = journal.read(owner, { view: "focused" }, ref?.errorRef);
    expect(load).toMatchObject({ status: "ok", entries: [{ errorCode: "dashboard-load-failed" }] });
    expect(JSON.stringify(load)).not.toContain("private page detail");

    dashboard.exit(7);
    await vi.waitFor(() => expect(service.runCatalog()[0].status).toBe("failed"));
    const executionRef = service.runCatalog()[0].diagnosticRef;
    expect(executionRef).toBeDefined();
    expect(executionRef).not.toBe(ref?.errorRef);
    expect(journal.read(owner, { view: "focused" }, executionRef)).toMatchObject({
      status: "ok",
      entries: [{ kind: "error", operationKey: "run.pipeline.execute", errorCode: "command-failed" }],
    });
    const recent = journal.read(owner, { view: "recent", operation: "run.pipeline.launch" });
    expect(recent).toMatchObject({ status: "ok", entries: [{ kind: "action", outcome: "succeeded" }] });
  } finally { dashboard.restore(); }
});

it("loads pipeline discovery in a local folder without invoking Git-only metadata", async () => {
  const { service, project, repo, calls } = await setup();
  await rename(path.join(repo, ".git"), repo + "-saved-git");
  calls.splice(0);
  const data = await service.discover(project.id);
  expect(data).toMatchObject({
    repository: "missing",
    currentBranch: "",
    branches: [],
    topics: [],
  });
  expect(data.pipelines).toHaveLength(1);
  const optIn = await service.discover(project.id, {forLaunchForm: true});
  expect(optIn).toMatchObject({repository: "missing", topics: [], branches: [], pipelines: data.pipelines});
  expect(calls.some(args => args[0] === "topics")).toBe(false);
});
it("registers canonical git root, persists projects and resolves profile precedence", async () => {
  const { service, project, repo } = await setup();
  await mkdir(path.join(repo, "nested"));
  expect((await service.addProject(path.join(repo, "nested"))).id).toBe(
    project.id,
  );
  expect(await service.listProjects()).toHaveLength(1);
  const d = await service.discover(project.id);
  expect(d.profiles).toEqual([{ name: "local", source: "project" }]);
  expect(d.workflows).toEqual(["build"]);
  expect(d.pipelines[0]?.name).toBe("Build");
});
it("previews filtered cards using same flags and still refuses a dirty new-topic checkout", async () => {
  const { service, project, repo, calls } = await setup();
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: ["plan"],
  };
  const p = await service.preview(req);
  expect(p.stages.map((s) => s.id)).toEqual(["work"]);
  expect(p.workflow).toBe("build");
  expect(p.profile).toBe("base");
  expect(calls.at(-1)).toContain("--skip");
  const launch = {
    ...req,
    previewToken: p.token,
    topic: { mode: "new" as const, name: "feat-x", baseRef: "HEAD" },
    task: "Task",
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: true,
    clean: false,
  };
  await writeFile(path.join(repo, "dirty"), "x");
  await expect(
    service.launch({ ...launch, previewToken: "discarded-preview" }),
  ).rejects.toThrow(/изменения|dirty/i);
  expect(calls.some((c) => c.includes("create"))).toBe(false);
});
it("definition edits do not invalidate launch; the selected command uses current definitions", async () => {
  const { service, project, repo } = await setup(true);
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(req);
  await writeFile(
    path.join(repo, ".goga/workflows/build.yml"),
    "prompt: changed\n",
  );
  const run = await service.launch({
    ...req,
    previewToken: preview.token,
    topic: { mode: "existing", branch: "main", topic: "main" },
    task: "cached text is not a write",
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    clean: false,
  });
  expect(run.workflow).toBe("build");
  expect(run.profile).toBeNull();
  expect(run.taskSnapshot?.text).toBe("");
  await service.stop(run.id);
});
it("filters merged topic hosts because Goga uses current branch slug as work identity", async () => {
  const { service, project } = await setup();
  expect((await service.discover(project.id)).topics).toEqual([]);
});
it("starts independent process, holds checkout lock until stop, preserves run context", async () => {
  const { service, project, calls } = await setup(true);
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const p = await service.preview(req);
  const request = {
    ...req,
    previewToken: p.token,
    topic: { mode: "existing" as const, branch: "main", topic: "main" },
    task: "",
    confirmEmptyTask: false,
    taskVersion: (
      await service.readTopicTask({
        projectId: project.id,
        branch: "main",
        topic: "main",
      })
    ).version,
    expectedBranch: "main",
    confirmBranchSwitch: true,
    clean: false,
  };
  const run = await service.launch(request);
  expect(run.status).toBe("starting");
  const sibling = await service.launch(request);
  expect(sibling.id).not.toBe(run.id);
  await service.stop(sibling.id);
  expect(service.runs().find((row) => row.id === run.id)?.status).not.toBe(
    "stopped",
  );
  await new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timeout);
      service.off("runs", onRuns);
    };
    const onRuns = (runs: ReturnType<HostService["runs"]>) => {
      if (runs[0]?.status === "starting" && runs[0].url)
        service.markDashboardOpened(runs[0].id, runs[0].url);
      if (runs[0]?.status === "running") {
        cleanup();
        resolve();
      }
    };
    const timeout = setTimeout(() => {
      cleanup();
      reject(Error("readiness"));
    }, 3000);
    service.on("runs", onRuns);
    // The child may publish its URL while the stale-launch check is awaited.
    onRuns(service.runs());
  });
  expect(service.runs()[0]).toMatchObject({
    branch: "main",
    topic: "main",
    status: "running",
  });
  expect(calls.at(-1)).toEqual(["pipeline", "build"]);
  await service.stop(run.id);
  expect(service.runs()[0]?.status).toBe("stopped");
  await service.dispose();
});
it.each(["HEAD", "source"])(
  "uses %s for a new clone, leaves primary unchanged and preserves literal task bytes",
  async (baseRef) => {
    const { service, project, repo, calls, node, runner } = await setup(true);
    if (baseRef === "source") {
      await node.command("git", ["switch", "-c", "source"], repo);
      await writeFile(path.join(repo, "only-in-source"), "chosen base");
      await node.command("git", ["add", "only-in-source"], repo);
      await node.command("git", ["commit", "-m", "chosen base"], repo);
      await node.command("git", ["switch", "main"], repo);
    }
    const expectedHead = (
      await node.command("git", ["rev-parse", baseRef], repo)
    ).stdout.trim();
    const primaryHead = (await node.command("git", ["rev-parse", "HEAD"], repo))
      .stdout;
    let startedIn = "";
    const start = runner.start.bind(runner);
    runner.start = (exe, args, cwd, env) => {
      startedIn = cwd;
      return start(exe, args, cwd, env);
    };
    const req = {
      projectId: project.id,
      pipeline: "build",
      workflow: "none",
      profile: "",
      skips: ["plan"],
    };
    const p = await service.preview(req);
    const task = "literal $(touch unsafe)\nsecond line";
    const run = await service.launch({
      ...req,
      previewToken: p.token,
      topic: { mode: "new", name: "feat/One", baseRef },
      task,
      confirmEmptyTask: false,
      expectedBranch: "main",
      confirmBranchSwitch: true,
      clean: false,
    });
    expect(run.context?.path).toBeTruthy();
    expect(run.context?.path).not.toBe(repo);
    expect(startedIn).toBe(run.context!.path);
    expect(
      (
        await node.command("git", ["rev-parse", "HEAD"], run.context!.path!)
      ).stdout.trim(),
    ).toBe(expectedHead);
    expect(
      (await node.command("git", ["rev-parse", "HEAD"], repo)).stdout,
    ).toBe(primaryHead);
    expect(
      (await node.command("git", ["status", "--porcelain"], repo)).stdout,
    ).toBe("");
    expect(
      await stat(path.join(run.context!.path!, "unsafe")).catch(() => null),
    ).toBeNull();
    expect(
      (
        await node.command("git", ["branch", "--show-current"], repo)
      ).stdout.trim(),
    ).toBe("main");
    expect(calls.some((c) => c[1] === "create")).toBe(false);
    expect(
      await readFile(
        path.join(
          run.context!.path!,
          `.goga/history/${new Date().getFullYear()}/feat-one/todo.md`,
        ),
        "utf8",
      ),
    ).toBe(task);
    expect(
      await stat(
        path.join(repo, `.goga/history/${new Date().getFullYear()}/feat-one`),
      ).catch(() => null),
    ).toBeNull();
    expect(run.taskSnapshot).toEqual({
      text: task,
      year: String(new Date().getFullYear()),
      topic: "feat-one",
      branch: "feat/One",
    });
    expect(run).toMatchObject({
      branch: "feat/One",
      topic: "feat-one",
      workflow: null,
      profile: null,
    });
    expect(calls.at(-1)).toEqual([
      "pipeline",
      "build",
      "--no-workflow",
      "--skip",
      "plan",
    ]);
    await service.stop(run.id);
    const { projectId, year, topic, branch, contextId, revision } =
      run.context!;
    const scoped = {
      ...req,
      context: { projectId, year, topic, branch, contextId, revision },
    };
    const scopedPreview = await service.preview(scoped);
    const denyStart = vi.spyOn(runner, "start");
    await expect(
      service.launch({
        ...scoped,
        previewToken: scopedPreview.token,
        topic: { mode: "none" },
        task: "",
        confirmEmptyTask: false,
        expectedBranch: branch,
        confirmBranchSwitch: false,
        clean: false,
      } as any),
    ).rejects.toThrow(/принадлежит клон/);
    expect(denyStart).not.toHaveBeenCalled();
    await service.dispose();
  },
  // Native runner: 15.079 s (HEAD) / 14.784 s (source) against the generic 15 s.
  // Only these clone integration cases use the existing finite Git profile.
  gitIntegrationBudget(20000),
);
it(
  "launches a new topic in its own clone without requiring or creating a task",
  async () => {
    const { service, project, repo, node, runner } = await setup(true);
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const { ContextSyncManager } = await import("../src/host/context-sync");
    vi.spyOn(ContextSyncManager.prototype, "afterRun").mockResolvedValue(
      {} as any,
    );
    const start = vi.spyOn(runner, "start").mockImplementation(
      () =>
        Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        }) as any,
    );
    try {
      const params = {
        projectId: project.id,
        pipeline: "build",
        workflow: "none",
        profile: "",
        skips: [],
      };
      const preview = await service.preview(params);
      const run = await service.launch({
        ...params,
        previewToken: preview.token,
        topic: { mode: "new", name: "empty-task", baseRef: "HEAD" },
        task: "",
        confirmEmptyTask: false,
        expectedBranch: "main",
        confirmBranchSwitch: true,
        clean: false,
      });
      expect(run.context?.path).toBeTruthy();
      expect(run.context?.path).not.toBe(repo);
      expect(start).toHaveBeenCalledOnce();
      expect(start.mock.calls[0][2]).toBe(run.context!.path);
      await expect(
        stat(
          path.join(
            run.context!.path!,
            `.goga/history/${new Date().getFullYear()}/empty-task/todo.md`,
          ),
        ),
      ).rejects.toMatchObject({ code: "ENOENT" });
      expect(
        (
          await node.command("git", ["branch", "--show-current"], repo)
        ).stdout.trim(),
      ).toBe("main");
      expect(
        (await node.command("git", ["status", "--porcelain"], repo)).stdout,
      ).toBe("");
      await service.stop(run.id);
    } finally {
      vi.restoreAllMocks();
    }
  },
  gitIntegrationBudget(20000),
);
it("existing task saves exact editor text with matching version", async () => {
  const { service, project, repo } = await setup(true);
  const dir = path.join(
    repo,
    ".goga/history",
    String(new Date().getFullYear()),
    "main",
  );
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "todo.md"), "Old task\n");
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const p = await service.preview(req);
  const launch = {
    ...req,
    previewToken: p.token,
    topic: { mode: "existing" as const, branch: "main", topic: "main" },
    task: "New task",
    confirmEmptyTask: false,
    taskVersion: (
      await service.readTopicTask({
        projectId: project.id,
        branch: "main",
        topic: "main",
      })
    ).version,
    expectedBranch: "main",
    confirmBranchSwitch: true,
    clean: false,
  };
  await expect(
    service.launch({ ...launch, taskVersion: "stale" }),
  ).rejects.toThrow(/верси/i);
  expect(await readFile(path.join(dir, "todo.md"), "utf8")).toBe("Old task\n");
  const run = await service.launch(launch);
  expect(await readFile(path.join(dir, "todo.md"), "utf8")).toBe("New task");
  await service.stop(run.id);
  await service.dispose();
});
it("requires renewed branch-switch consent when the displayed checkout actually changed", async () => {
  const { service, project, repo, node } = await setup(true);
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const p = await service.preview(req);
  await node.command("git", ["switch", "-c", "other"], repo);
  await expect(
    service.launch({
      ...req,
      previewToken: p.token,
      topic: { mode: "existing", branch: "main", topic: "main" },
      task: "",
      confirmEmptyTask: false,
      taskVersion: (
        await service.readTopicTask({
          projectId: project.id,
          branch: "main",
          topic: "main",
        })
      ).version,
      expectedBranch: "main",
      confirmBranchSwitch: true,
      clean: false,
    }),
  ).rejects.toThrow(/Текущая ветка изменилась/);
});
it("launches a new topic using the actual clone composition without touching primary", async () => {
  const { service, project, repo, node, runner } = await setup(true);
  const previous = runner.command.bind(runner);
  runner.command = async (exe, args, cwd) => {
    if (
      exe === "fake" &&
      args.includes("--info") &&
      cwd !== repo &&
      !args.includes("--list")
    )
      return { stdout: "* different:\n    title: Changed\n", stderr: "" };
    return previous(exe, args, cwd);
  };
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const p = await service.preview(req);
  const request = {
    ...req,
    previewToken: p.token,
    topic: { mode: "new" as const, name: "different", baseRef: "HEAD" },
    task: "Task",
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: true,
    clean: false,
  };
  const run = await service.launch(request);
  expect(run.context?.topic).toBe("different");
  expect(run.taskSnapshot?.text).toBe("Task");
  await service.stop(run.id);
  const copies = await service.listTopicContexts(project.id);
  expect(copies).toHaveLength(1);
  expect(copies[0]).toMatchObject({
    topic: "different",
    storageKind: "clone",
    state: "ready",
  });
  expect(
    (
      await node.command("git", ["branch", "--show-current"], repo)
    ).stdout.trim(),
  ).toBe("main");
  expect(
    (await node.command("git", ["status", "--porcelain"], repo)).stdout,
  ).toBe("");
  await expect(service.launch(request)).rejects.toThrow(
    /уже существует|уже занят/,
  );
  expect(await service.listTopicContexts(project.id)).toHaveLength(1);
});
it("does not reject an unrelated definition edit while resolving the current command", async () => {
  const { service, project, repo, runner } = await setup(true);
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const p = await service.preview(req);
  const previous = runner.command.bind(runner);
  runner.command = async (exe, args, cwd) => {
    const result = await previous(exe, args, cwd);
    if (exe === "fake" && args.includes("--info"))
      await writeFile(
        path.join(repo, ".goga/workflows/build.yml"),
        "prompt: changed\nprofile: base\n",
      );
    return result;
  };
  const run = await service.launch({
    ...req,
    previewToken: p.token,
    topic: { mode: "existing", branch: "main", topic: "main" },
    task: "",
    confirmEmptyTask: false,
    taskVersion: (
      await service.readTopicTask({
        projectId: project.id,
        branch: "main",
        topic: "main",
      })
    ).version,
    expectedBranch: "main",
    confirmBranchSwitch: true,
    clean: false,
  });
  expect(run.pipeline).toBe("build");
  await service.stop(run.id);
});
it.each([
  ["none", "explicit"],
  ["none", "project"],
  ["none", "missing-project-profile"],
  ["auto", "explicit"],
  ["auto", "project"],
  ["auto", "missing-project-profile"],
])(
  "previews a workflow-less pipeline (%s, %s) without activating its profile",
  async (workflow, source) => {
    const { service, project, repo, home, calls } = await setup(true);
    if (workflow === "auto")
      await rm(path.join(repo, ".goga/workflows/build.yml"));
    if (source !== "explicit") {
      const settings = await service.readProjectSettings(project.id);
      await service.saveProjectSettings(
        project.id,
        {
          ...settings.value,
          profile: "local",
        },
        settings.version,
      );
    }
    if (source === "missing-project-profile") {
      await rm(path.join(repo, ".goga/profiles/local.yml"));
      await rm(path.join(home, ".goga/profiles/local.yml"));
    }
    const preview = await service.preview({
      projectId: project.id,
      pipeline: "build",
      workflow,
      profile: source === "explicit" ? "local" : "",
      skips: [],
    });
    expect(preview).toMatchObject({ workflow: null, profile: null });
    expect(preview.stages.map((stage) => stage.id)).toEqual(["plan", "work"]);
    expect(calls.at(-1)).toEqual([
      "pipeline",
      "build",
      ...(workflow === "none" ? ["--no-workflow"] : []),
      "--profile",
      "local",
      "--info",
    ]);
  },
);
it("rejects occupied branch before create and never claims a mutation", async () => {
  const { service, project, calls } = await setup(true);
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const p = await service.preview(req);
  let error = "";
  try {
    await service.launch({
      ...req,
      previewToken: p.token,
      topic: { mode: "new", name: "main", baseRef: "HEAD" },
      task: "Task",
      confirmEmptyTask: false,
      expectedBranch: "main",
      confirmBranchSwitch: true,
      clean: false,
    });
  } catch (e) {
    error = (e as Error).message;
  }
  expect(error).toMatch(/занято/);
  expect(error).not.toMatch(/уже изменена/);
  expect(calls.some((c) => c[1] === "create")).toBe(false);
});
it("keeps a failed clone preparation visible and never falls back to primary or repeats creation", async () => {
  const { service, project, runner, node, repo } = await setup(true);
  const prev = runner.command.bind(runner);
  let clones = 0;
  runner.command = async (exe, args, cwd) => {
    if (exe === "git" && args.includes("clone")) clones++;
    if (exe === "git" && args.includes("checkout") && cwd !== repo)
      throw new Error("Creation failed");
    return prev(exe, args, cwd);
  };
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const p = await service.preview(req);
  const request = {
    ...req,
    previewToken: p.token,
    topic: { mode: "new" as const, name: "partial", baseRef: "HEAD" },
    task: "Task",
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: true,
    clean: false,
  };
  await expect(service.launch(request)).rejects.toThrow(
    /Подготовка клона неоднозначна/,
  );
  expect(service.runs()).toEqual([]);
  expect(clones).toBe(1);
  const copies = await service.listTopicContexts(project.id);
  expect(copies).toHaveLength(1);
  expect(copies[0]).toMatchObject({
    topic: "partial",
    state: "conflict",
    preparation: "ambiguous",
  });
  expect(
    (
      await node.command("git", ["branch", "--show-current"], repo)
    ).stdout.trim(),
  ).toBe("main");
  expect(
    (await node.command("git", ["status", "--porcelain"], repo)).stdout,
  ).toBe("");
  await expect(service.launch(request)).rejects.toThrow(/уже существует/);
  expect(clones).toBe(1);
});

it.each(["starting", "running"] as const)(
  "dispose keeps intentional %s shutdown stopped without error",
  async (status) => {
    const { service, project, runner, node } = await setup(true);
    runner.dispose = node.dispose.bind(node);
    if (status === "starting")
      runner.start = (_exe, _args, cwd) =>
        node.start(process.execPath, ["-e", "setInterval(()=>{},1000)"], cwd);
    const req = {
      projectId: project.id,
      pipeline: "build",
      workflow: "auto",
      profile: "",
      skips: [],
    };
    const preview = await service.preview(req);
    await service.launch({
      ...req,
      previewToken: preview.token,
      topic: { mode: "existing", branch: "main", topic: "main" },
      task: "",
      confirmEmptyTask: false,
      taskVersion: (
        await service.readTopicTask({
          projectId: project.id,
          branch: "main",
          topic: "main",
        })
      ).version,
      expectedBranch: "main",
      confirmBranchSwitch: true,
      clean: false,
    });
    if (status === "running") {
      for (let i = 0; i < 60 && service.runs()[0]?.status !== "running"; i++) {
        const candidate = service.runs()[0];
        if (candidate?.url)
          service.markDashboardOpened(candidate.id, candidate.url);
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    expect(service.runs()[0]?.status).toBe(status);
    await service.dispose();
    expect(service.runs()[0]?.status).toBe("stopped");
    expect(service.runs()[0]?.error).toBeUndefined();
  },
);

it("does not report stopped or release the run when termination fails", async () => {
  const { service, project, runner, node } = await setup(true);
  runner.dispose = node.dispose.bind(node);
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(req);
  const run = await service.launch({
    ...req,
    previewToken: preview.token,
    topic: { mode: "existing", branch: "main", topic: "main" },
    task: "",
    confirmEmptyTask: false,
    taskVersion: (
      await service.readTopicTask({
        projectId: project.id,
        branch: "main",
        topic: "main",
      })
    ).version,
    expectedBranch: "main",
    confirmBranchSwitch: true,
    clean: false,
  });
  const kill = runner.kill;
  runner.kill = async () => {
    throw new Error("termination failed");
  };
  await expect(service.dispose()).rejects.toThrow("termination failed");
  expect(service.runs()[0]?.status).not.toBe("stopped");
  runner.kill = kill;
  await service.stop(run.id);
});

it.each([false, true])(
  "forwards clean=%s only to the final run while preserving composition and topic",
  async (clean) => {
    const { service, project, calls } = await setup(true);
    const req = {
      projectId: project.id,
      pipeline: "build",
      workflow: "file:build",
      profile: "local",
      skips: ["plan"],
    };
    const preview = await service.preview(req);
    const run = await service.launch({
      ...req,
      clean,
      previewToken: preview.token,
      topic: { mode: "existing", branch: "main", topic: "main" },
      task: "",
      confirmEmptyTask: false,
      taskVersion: (
        await service.readTopicTask({
          projectId: project.id,
          branch: "main",
          topic: "main",
        })
      ).version,
      expectedBranch: "main",
      confirmBranchSwitch: true,
    });
    expect(calls.at(-1)).toEqual([
      "pipeline",
      "build",
      "--workflow",
      "build",
      "--profile",
      "local",
      "--skip",
      "plan",
      ...(clean ? ["--clean"] : []),
    ]);
    expect(calls.slice(0, -1).every((args) => !args.includes("--clean"))).toBe(
      true,
    );
    expect(run).toMatchObject({
      topic: "main",
      branch: "main",
      pipeline: "build",
      workflow: "build",
      profile: "local",
    });
    await service.stop(run.id);
  },
);
it("rejects invalid clean without running commands or consuming preview", async () => {
  const { service, project, calls } = await setup(true);
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(req);
  const version = (
    await service.readTopicTask({
      projectId: project.id,
      branch: "main",
      topic: "main",
    })
  ).version;
  const count = calls.length;
  for (const clean of [undefined, null, "true", 1, {}, []]) {
    await expect(
      service.launch({
        ...req,
        clean,
        previewToken: preview.token,
        topic: { mode: "existing", branch: "main", topic: "main" },
        task: "",
        confirmEmptyTask: false,
        taskVersion: version,
        expectedBranch: "main",
        confirmBranchSwitch: true,
      } as any),
    ).rejects.toThrow(/clean|очист|состояни/i);
  }
  expect(calls).toHaveLength(count);
  expect(service.runs()).toHaveLength(0);
});

async function closeFixture() {
  const f = await setup(true);
  const req = {
    projectId: f.project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const p = await f.service.preview(req);
  const run = await f.service.launch({
    ...req,
    clean: false,
    previewToken: p.token,
    topic: { mode: "existing", branch: "main", topic: "main" },
    task: "",
    confirmEmptyTask: false,
    taskVersion: (
      await f.service.readTopicTask({
        projectId: f.project.id,
        branch: "main",
        topic: "main",
      })
    ).version,
    expectedBranch: "main",
    confirmBranchSwitch: true,
  });
  return { ...f, run };
}
it.each(["stopped", "exited", "failed"])(
  "closes terminal %s without confirmation or runtime deletion",
  async (status) => {
    const { service, run, repo } = await closeFixture();
    await service.stop(run.id);
    (service as any).runList[0].status = status;
    const marker = path.join(repo, "keep-history");
    await writeFile(marker, "keep");
    let asked = 0;
    expect(
      await service.closeRun(run.id, async () => {
        asked++;
        return true;
      }),
    ).toBe(true);
    expect(asked).toBe(0);
    expect(service.runs()).toEqual([]);
    expect(await readFile(marker, "utf8")).toBe("keep");
  },
);
it.each(["starting", "running", "failed"])(
  "uses authoritative child ownership for %s cancel/confirm",
  async (status) => {
    const { service, run } = await closeFixture();
    (service as any).runList[0].status = status;
    let asked = 0;
    expect(
      await service.closeRun(run.id, async () => {
        asked++;
        return false;
      }),
    ).toBe(false);
    expect(service.runs()).toHaveLength(1);
    expect((service as any).children.has(run.id)).toBe(true);
    expect(
      await service.closeRun(run.id, async () => {
        asked++;
        return true;
      }),
    ).toBe(true);
    expect(asked).toBe(2);
    expect(service.runs()).toEqual([]);
    expect((service as any).children.has(run.id)).toBe(false);
  },
);
it("coalesces duplicate closes, tolerates completion during confirmation and leaves other runs alone", async () => {
  const { service, run } = await closeFixture();
  const other = { ...service.runs()[0], id: "other", status: "exited" };
  (service as any).runList.push(other);
  let resolve!: (v: boolean) => void;
  let asked = 0;
  const confirm = () => {
    asked++;
    return new Promise<boolean>((r) => (resolve = r));
  };
  const a = service.closeRun(run.id, confirm),
    b = service.closeRun(run.id, confirm);
  await Promise.resolve();
  expect(asked).toBe(1);
  await service.stop(run.id);
  resolve(true);
  expect(await a).toBe(true);
  expect(await b).toBe(true);
  expect(service.runs().map((r) => r.id)).toEqual(["other"]);
});
it("preserves tab and checkout lock on close-stop failure and allows retry", async () => {
  const { service, run, runner } = await closeFixture();
  const kill = runner.kill;
  runner.kill = async () => {
    throw new Error("Cannot stop selected process");
  };
  await expect(service.closeRun(run.id, async () => true)).rejects.toThrow(
    "Cannot stop",
  );
  expect(service.runs()[0]?.error).toContain("Cannot stop");
  expect((service as any).activeKeys.size).toBe(1);
  runner.kill = kill;
  await service.closeRun(run.id, async () => true);
  expect(service.runs()).toEqual([]);
});
it("rejects unknown close ids without asking or changing other runs", async () => {
  const { service, run } = await closeFixture();
  let asked = false;
  await expect(
    service.closeRun("unknown", async () => {
      asked = true;
      return true;
    }),
  ).rejects.toThrow(/Неизвестный/);
  expect(asked).toBe(false);
  expect(service.runs()[0]?.id).toBe(run.id);
});

it("cancel after natural exit retains the terminal tab and does not kill again", async () => {
  const { service, run, node } = await closeFixture();
  let resolve!: (v: boolean) => void;
  const closing = service.closeRun(
    run.id,
    () => new Promise((r) => (resolve = r)),
  );
  await Promise.resolve();
  const child = (service as any).children.get(run.id).child;
  await node.kill(child);
  for (let i = 0; i < 60 && (service as any).children.has(run.id); i++)
    await new Promise((r) => setTimeout(r, 25));
  expect((service as any).children.has(run.id)).toBe(false);
  resolve(false);
  expect(await closing).toBe(false);
  expect(service.runs()[0]?.status).toBe("failed");
});
it("coalesces concurrent explicit stop and confirmed close", async () => {
  const { service, run, runner } = await closeFixture();
  const kill = runner.kill;
  let kills = 0;
  runner.kill = async (child) => {
    kills++;
    await kill(child);
  };
  await Promise.all([
    service.stop(run.id),
    service.closeRun(run.id, async () => true),
  ]);
  expect(kills).toBe(1);
  expect(service.runs()).toEqual([]);
});

it("requires explicit branch-switch consent for another target but not the current branch", async () => {
  const { service, project, node, repo, calls } = await setup(true);
  const params = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  await node.command("git", ["switch", "-c", "other"], repo);
  const preview = await service.preview(params);
  const request = {
    ...params,
    previewToken: preview.token,
    topic: { mode: "existing" as const, branch: "main", topic: "main" },
    task: "",
    confirmEmptyTask: false,
    taskVersion: (
      await service.readTopicTask({
        projectId: project.id,
        branch: "main",
        topic: "main",
      })
    ).version,
    clean: false,
    expectedBranch: "other",
    confirmBranchSwitch: false,
  };
  await expect(service.launch(request)).rejects.toThrow(
    /Подтвердите переключение/,
  );
  expect(
    (
      await node.command("git", ["branch", "--show-current"], repo)
    ).stdout.trim(),
  ).toBe("other");
  expect(service.runs()).toEqual([]);
  const run = await service.launch({ ...request, confirmBranchSwitch: true });
  await service.stop(run.id);
  const currentPreview = await service.preview(params);
  const currentRun = await service.launch({
    ...request,
    previewToken: currentPreview.token,
    expectedBranch: "main",
    confirmBranchSwitch: false,
  });
  expect(currentRun.branch).toBe("main");
  await service.stop(currentRun.id);
});
it("blocks stale displayed branch even with a fresh pipeline preview without changing checkout or task", async () => {
  const { service, project, node, repo, calls } = await setup(true);
  await node.command("git", ["switch", "-c", "other"], repo);
  const params = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(params);
  await expect(
    service.launch({
      ...params,
      previewToken: preview.token,
      topic: { mode: "existing", branch: "main", topic: "main" },
      task: "Do not write",
      confirmEmptyTask: true,
      taskVersion: (
        await service.readTopicTask({
          projectId: project.id,
          branch: "main",
          topic: "main",
        })
      ).version,
      clean: true,
      expectedBranch: "main",
      confirmBranchSwitch: true,
    }),
  ).rejects.toThrow(/Текущая ветка изменилась/);
  expect(
    (
      await node.command("git", ["branch", "--show-current"], repo)
    ).stdout.trim(),
  ).toBe("other");
  expect(service.runs()).toEqual([]);
  expect(calls.some((args) => args.includes("--clean"))).toBe(false);
});
it.each(["HEAD", "main"])(
  "new topic from %s always requires switch consent",
  async (baseRef) => {
    const { service, project, calls } = await setup(true);
    const params = {
      projectId: project.id,
      pipeline: "build",
      workflow: "auto",
      profile: "",
      skips: [],
    };
    const preview = await service.preview(params);
    await expect(
      service.launch({
        ...params,
        previewToken: preview.token,
        topic: { mode: "new", name: "new-topic", baseRef },
        task: "",
        confirmEmptyTask: false,
        clean: false,
        expectedBranch: "main",
        confirmBranchSwitch: false,
      }),
    ).rejects.toThrow(/Подтвердите переключение/);
    expect(calls.some((args) => args[1] === "create")).toBe(false);
  },
);
it("reads actual checkout branch without trusting topic.current", async () => {
  const { service, project, node, repo } = await setup(true);
  expect(await service.checkoutBranch(project.id)).toBe("main");
  await node.command("git", ["switch", "-c", "changed"], repo);
  expect(await service.checkoutBranch(project.id)).toBe("changed");
});

it("rechecks the branch immediately before creating a new topic after slow validation", async () => {
  const { service, project, node, repo, runner, calls } = await setup(true);
  const params = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(params);
  const previous = runner.command.bind(runner);
  let changed = false;
  runner.command = async (exe, args, cwd) => {
    const result = await previous(exe, args, cwd);
    if (exe === "git" && args[0] === "ls-tree" && !changed) {
      changed = true;
      await node.command("git", ["switch", "-c", "external"], repo);
    }
    return result;
  };
  await expect(
    service.launch({
      ...params,
      previewToken: preview.token,
      topic: { mode: "new", name: "new-topic", baseRef: "HEAD" },
      task: "",
      confirmEmptyTask: false,
      clean: false,
      expectedBranch: "main",
      confirmBranchSwitch: true,
    }),
  ).rejects.toThrow(/Текущая ветка изменилась/);
  expect(calls.some((args) => args[1] === "create")).toBe(false);
  expect(
    (
      await node.command("git", ["branch", "--show-current"], repo)
    ).stdout.trim(),
  ).toBe("external");
  expect(service.runs()).toEqual([]);
});

it("reads current actual task, distinguishes missing/empty, validates selection and never switches", async () => {
  const { service, project, repo, node } = await setup(true);
  const selection = { projectId: project.id, branch: "main", topic: "main" };
  const absent = await service.readTopicTask(selection);
  expect(absent).toMatchObject({
    text: "",
    exists: false,
    path: `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  });
  const file = path.join(repo, absent.path);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "");
  const empty = await service.readTopicTask(selection);
  expect(empty.exists).toBe(true);
  expect(empty.version).not.toBe(absent.version);
  const text = "Полная задача\n\n" + "detail\n".repeat(1000);
  await writeFile(file, text);
  const before = await stat(file);
  expect((await service.readTopicTask(selection)).text).toBe(text);
  expect(await readFile(file, "utf8")).toBe(text);
  const after = await stat(file);
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  for (const forged of [
    { ...selection, projectId: "unknown" },
    { ...selection, topic: "../main" },
    { ...selection, branch: "other" },
  ])
    await expect(service.readTopicTask(forged)).rejects.toThrow();
  expect(
    (
      await node.command("git", ["branch", "--show-current"], repo)
    ).stdout.trim(),
  ).toBe("main");
});
it("reads noncurrent committed task without using current ignored text or changing checkout", async () => {
  const { service, project, repo, node } = await setup(true);
  const file = path.join(
    repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "committed exact");
  await node.command("git", ["add", "."], repo);
  await node.command("git", ["commit", "-m", "task"], repo);
  await node.command("git", ["switch", "-c", "other"], repo);
  await writeFile(file, "different current text");
  const before = await stat(file);
  expect(
    (
      await service.readTopicTask({
        projectId: project.id,
        branch: "main",
        topic: "main",
      })
    ).text,
  ).toBe("committed exact");
  expect(await readFile(file, "utf8")).toBe("different current text");
  const after = await stat(file);
  expect(after.ino).toBe(before.ino);
  expect(after.mtimeMs).toBe(before.mtimeMs);
  expect(
    (
      await node.command("git", ["branch", "--show-current"], repo)
    ).stdout.trim(),
  ).toBe("other");
});
it("rejects filesystem symlinks, directories, invalid utf8 and oversized tasks rather than showing empty", async () => {
  const { service, project, repo } = await setup(true);
  const selection = { projectId: project.id, branch: "main", topic: "main" };
  const file = path.join(
    repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await symlink(path.join(repo, ".goga/workflows/build.yml"), file);
  await expect(service.readTopicTask(selection)).rejects.toThrow(/ссыл/i);
  await rm(file);
  await mkdir(file);
  await expect(service.readTopicTask(selection)).rejects.toThrow();
  await rm(file, { recursive: true });
  await writeFile(file, Buffer.from([255]));
  await expect(service.readTopicTask(selection)).rejects.toThrow();
  await writeFile(file, "x".repeat(100001));
  await expect(service.readTopicTask(selection)).rejects.toThrow();
});
it("unchanged task does not write and blank replacement requires specific confirmation", async () => {
  const { service, project, repo } = await setup(true);
  const selection = { projectId: project.id, branch: "main", topic: "main" };
  const file = path.join(
    repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "keep exact");
  const params = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const before = await stat(file);
  const doc = await service.readTopicTask(selection);
  const request = {
    ...params,
    previewToken: (await service.preview(params)).token,
    topic: { mode: "existing" as const, branch: "main", topic: "main" },
    task: doc.text,
    taskVersion: doc.version,
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    clean: false,
  };
  const run = await service.launch(request);
  expect(run.taskSnapshot).toEqual({
    text: request.task,
    year: String(new Date().getFullYear()),
    topic: "main",
    branch: "main",
  });
  expect((await stat(file)).mtimeMs).toBe(before.mtimeMs);
  await writeFile(file, "changed after launch");
  expect(run.taskSnapshot?.text).toBe(request.task);
  await writeFile(file, request.task);
  await service.stop(run.id);
  expect((await stat(file)).ino).toBe(before.ino);
  // Snapshot remains independent of later working-copy writes.
  request.previewToken = (await service.preview(params)).token;
  await expect(service.launch({ ...request, task: "" })).rejects.toThrow(
    /пуст/i,
  );
  expect(await readFile(file, "utf8")).toBe("keep exact");
  const cleared = await service.launch({
    ...request,
    task: "",
    confirmEmptyTask: true,
  });
  await service.stop(cleared.id);
  expect(await readFile(file, "utf8")).toBe("");
});
it("rejects changes during final composition before saving editor text", async () => {
  const { service, project, repo, runner } = await setup(true);
  const file = path.join(
    repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "original");
  const params = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(params);
  const doc = await service.readTopicTask({
    projectId: project.id,
    branch: "main",
    topic: "main",
  });
  const previous = runner.command.bind(runner);
  runner.command = async (exe, args, cwd) => {
    const result = await previous(exe, args, cwd);
    if (exe === "fake" && args.includes("--info"))
      await writeFile(file, "external");
    return result;
  };
  await expect(
    service.launch({
      ...params,
      previewToken: preview.token,
      topic: { mode: "existing", branch: "main", topic: "main" },
      task: "edited",
      taskVersion: doc.version,
      confirmEmptyTask: false,
      expectedBranch: "main",
      confirmBranchSwitch: false,
      clean: false,
    }),
  ).rejects.toThrow(/измен|устарел/i);
  expect(await readFile(file, "utf8")).toBe("external");
  expect(service.runs()).toEqual([]);
});

async function switchTaskFixture() {
  const f = await setup(true);
  const file = path.join(
    f.repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "original");
  await f.node.command("git", ["add", "."], f.repo);
  await f.node.command("git", ["commit", "-m", "task"], f.repo);
  await f.node.command("git", ["switch", "-c", "other"], f.repo);
  const params = {
    projectId: f.project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const doc = await f.service.readTopicTask({
    projectId: f.project.id,
    branch: "main",
    topic: "main",
  });
  const request = {
    ...params,
    previewToken: (await f.service.preview(params)).token,
    topic: { mode: "existing" as const, branch: "main", topic: "main" },
    task: "edited",
    taskVersion: doc.version,
    confirmEmptyTask: false,
    expectedBranch: "other",
    confirmBranchSwitch: true,
    clean: false,
  };
  return { ...f, file, params, doc, request };
}
it("rejects stale task before any checkout mutation", async () => {
  const { service, project, repo, node, runner, request } =
    await switchTaskFixture();
  const previous = runner.command.bind(runner);
  const switches: string[][] = [];
  runner.command = async (exe, args, cwd) => {
    if (exe === "git" && args[0] === "switch") switches.push(args);
    return previous(exe, args, cwd);
  };
  await expect(
    service.launch({ ...request, taskVersion: "a".repeat(64) }),
  ).rejects.toThrow(/измен|устарел/i);
  expect(switches).toEqual([]);
  expect(await service.checkoutBranch(project.id)).toBe("other");
  expect(service.runs()).toEqual([]);
});
it("rejects task changed during checkout without overwriting external text", async () => {
  const { service, project, file, runner, request } = await switchTaskFixture();
  const previous = runner.command.bind(runner);
  runner.command = async (exe, args, cwd) => {
    const result = await previous(exe, args, cwd);
    if (exe === "git" && args[0] === "switch")
      await writeFile(file, "external checkout");
    return result;
  };
  await expect(service.launch(request)).rejects.toThrow(
    /измен.*автоматического отката нет/i,
  );
  expect(await readFile(file, "utf8")).toBe("external checkout");
  expect(await service.checkoutBranch(project.id)).toBe("main");
  expect(service.runs()).toEqual([]);
});
it("does not overwrite ignored collisions when checking out the target task", async () => {
  const { service, project, repo, node, file, params, request } =
    await switchTaskFixture();
  await node.command("git", ["rm", file], repo);
  await writeFile(path.join(repo, ".gitignore"), ".goga/history/\n");
  await node.command("git", ["add", "."], repo);
  await node.command("git", ["commit", "-m", "ignore history"], repo);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "ignored local secret task");
  request.previewToken = (await service.preview(params)).token;
  await expect(service.launch(request)).rejects.toThrow();
  expect(await readFile(file, "utf8")).toBe("ignored local secret task");
  expect(await service.checkoutBranch(project.id)).toBe("other");
  expect(service.runs()).toEqual([]);
});
it("rejects committed symlinks, invalid utf8 and tree leaf instead of treating them as missing", async () => {
  const { service, project, repo, node } = await setup(true);
  const file = path.join(
    repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  const select = { projectId: project.id, branch: "main", topic: "main" };
  for (const kind of ["link", "utf8", "directory", "ancestor"]) {
    await rm(path.join(repo, ".goga/history"), {
      recursive: true,
      force: true,
    });
    await mkdir(path.dirname(file), { recursive: true });
    if (kind === "link") await symlink("/tmp/secret", file);
    if (kind === "utf8") await writeFile(file, Buffer.from([255]));
    if (kind === "directory") {
      await mkdir(file);
      await writeFile(path.join(file, "child"), "x");
    }
    if (kind === "ancestor") {
      await rm(path.dirname(file), { recursive: true });
      await symlink("/tmp/secret", path.dirname(file));
    }
    await node.command("git", ["add", "-A"], repo);
    await node.command("git", ["commit", "-m", kind], repo);
    await node.command("git", ["switch", "-C", "other"], repo);
    await expect(service.readTopicTask(select)).rejects.toThrow();
    await node.command("git", ["switch", "main"], repo);
  }
});
it("rechecks target revision after slow validation before checkout", async () => {
  const { service, project, repo, node, runner, params, request } =
    await switchTaskFixture();
  await writeFile(path.join(repo, "other-only"), "x");
  await node.command("git", ["add", "."], repo);
  await node.command("git", ["commit", "-m", "other commit"], repo);
  const other = (
    await node.command("git", ["rev-parse", "HEAD"], repo)
  ).stdout.trim();
  request.previewToken = (await service.preview(params)).token;
  const previous = runner.command.bind(runner);
  let moved = false;
  runner.command = async (exe, args, cwd) => {
    const result = await previous(exe, args, cwd);
    if (exe === "git" && args[0] === "status" && !moved) {
      moved = true;
      await node.command("git", ["update-ref", "refs/heads/main", other], repo);
    }
    return result;
  };
  await expect(service.launch(request)).rejects.toThrow(/измен|устарел/i);
  expect(await service.checkoutBranch(project.id)).toBe("other");
  expect(service.runs()).toEqual([]);
});
it("checks actual branch again after writing and refuses to start in an externally switched checkout", async () => {
  const { service, repo, node, runner, file, request } =
    await switchTaskFixture();
  const previous = runner.command.bind(runner);
  let changed = false;
  runner.command = async (exe, args, cwd) => {
    if (
      exe === "git" &&
      args[0] === "branch" &&
      (await readFile(file, "utf8")) === "edited" &&
      !changed
    ) {
      changed = true;
      await node.command("git", ["switch", "other"], repo);
    }
    return previous(exe, args, cwd);
  };
  await expect(service.launch(request)).rejects.toThrow(/ветка.*изменилась/i);
  expect(changed).toBe(true);
  expect(service.runs()).toEqual([]);
});

it("invalidates editor snapshot at local year rollover", async () => {
  const { service, project, request } = await switchTaskFixture();
  const year = new Date().getFullYear();
  const spy = vi.spyOn(Date.prototype, "getFullYear").mockReturnValue(year + 1);
  try {
    await expect(service.launch(request)).rejects.toThrow(/измен|устарел/i);
    expect(await service.checkoutBranch(project.id)).toBe("other");
    expect(service.runs()).toEqual([]);
  } finally {
    spy.mockRestore();
  }
});
it("refuses registered project path replaced by symlink", async () => {
  const { service, project, repo } = await setup(true);
  await rename(repo, repo + "-moved");
  await symlink(repo + "-moved", repo);
  await expect(
    service.readTopicTask({
      projectId: project.id,
      branch: "main",
      topic: "main",
    }),
  ).rejects.toThrow(/ссыл/i);
});
it("noncurrent missing task is distinct from empty committed file", async () => {
  const { service, project, repo, node } = await setup(true);
  const file = path.join(
    repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await node.command("git", ["switch", "-c", "other"], repo);
  const missing = await service.readTopicTask({
    projectId: project.id,
    branch: "main",
    topic: "main",
  });
  expect(missing.exists).toBe(false);
  await node.command("git", ["switch", "main"], repo);
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "");
  await node.command("git", ["add", "."], repo);
  await node.command("git", ["commit", "-m", "empty task"], repo);
  await node.command("git", ["switch", "other"], repo);
  const empty = await service.readTopicTask({
    projectId: project.id,
    branch: "main",
    topic: "main",
  });
  expect(empty.exists).toBe(true);
  expect(empty.text).toBe("");
  expect(empty.version).not.toBe(missing.version);
});
it("keeps existing task untouched when final composition fails", async () => {
  const { service, runner, file, request } = await switchTaskFixture();
  const previous = runner.command.bind(runner);
  runner.command = async (exe, args, cwd) =>
    exe === "fake" && args.includes("--info")
      ? Promise.reject(Error("Goga: invalid current pipeline definition"))
      : previous(exe, args, cwd);
  await expect(service.launch(request)).rejects.toThrow(
    /fake pipeline build --info.*не выполнена/s,
  );
  expect(await readFile(file, "utf8")).toBe("original");
  expect(service.runs()).toEqual([]);
});
it("rejects replaced project root before executing any launch command", async () => {
  const { service, repo, runner, request } = await switchTaskFixture();
  await rename(repo, repo + "-moved");
  await symlink(repo + "-moved", repo);
  runner.command = async () => {
    throw new Error("unexpected command after project replacement");
  };
  await expect(service.launch(request)).rejects.toThrow(/ссыл/i);
});
it.each(["text", "missing", "commit"] as const)(
  "protects task content after save without rejecting an unrelated %s change",
  async (kind) => {
    const { service, repo, node, runner, file, request } =
      await switchTaskFixture();
    const previous = runner.command.bind(runner);
    let changed = false;
    let starts = 0;
    const start = runner.start.bind(runner);
    runner.start = (...args) => {
      starts++;
      return start(...args);
    };
    const other = (
      await node.command("git", ["rev-parse", "HEAD^"], repo)
    ).stdout.trim();
    runner.command = async (exe, args, cwd) => {
      const result = await previous(exe, args, cwd);
      if (
        exe === "git" &&
        args[0] === "branch" &&
        !changed &&
        (await readFile(file, "utf8")) === "edited"
      ) {
        changed = true;
        if (kind === "text") await writeFile(file, "external after save");
        if (kind === "missing") await rm(file);
        if (kind === "commit")
          await node.command(
            "git",
            ["update-ref", "refs/heads/main", other],
            repo,
          );
      }
      return result;
    };
    if (kind === "commit") {
      const run = await service.launch(request);
      expect(changed).toBe(true);
      expect(starts).toBe(1);
      expect(await readFile(file, "utf8")).toBe("edited");
      await service.stop(run.id);
      return;
    }
    await expect(service.launch(request)).rejects.toThrow(/измен|устарел/i);
    expect(changed).toBe(true);
    expect(starts).toBe(0);
    expect(service.runs()).toEqual([]);
    if (kind === "text")
      expect(await readFile(file, "utf8")).toBe("external after save");
  },
);
const setupSharedEnvironment = () => setup(false, undefined, undefined, {
  seal: (value) => Buffer.from(value).toString("base64"),
  open: (value) => Buffer.from(value, "base64").toString(),
});
it.each([false, true])(
  "keeps shared values out of editable settings and passes only project opt-ins to pipeline -e (enabled: %s)",
  async (enabled) => {
    const { service, project, runner } = await setupSharedEnvironment();
    const secret = "synthetic-shared-pipeline-token";
    const shared = await service.saveSharedEnvironment(
      [
        { key: "SHARED_URL", value: "service.test", secret: false },
        { key: "SHARED_TOKEN", value: secret, secret: true },
      ],
      (await service.readSharedEnvironment()).version,
    );
    const id = shared.variables.find((row) => row.key === "SHARED_TOKEN")!.id;
    const document = await service.readProjectSettings(project.id);
    expect(document.value.env).toEqual([]);
    expect(document.value.sharedRuntime ?? []).toEqual([]);
    expect(document.sharedEnv).toHaveLength(2);
    expect(document.sharedEnv).toEqual(expect.arrayContaining([
      expect.objectContaining({ key: "SHARED_URL", value: "service.test" }),
      expect.objectContaining({ id, key: "SHARED_TOKEN", secret: true }),
    ]));
    const saved = enabled
      ? await service.saveProjectSettings(
          project.id, { ...document.value, sharedRuntime: [id] }, document.version,
        )
      : document;
    const reopened = await service.readProjectSettings(project.id);
    expect(reopened.value.env).toEqual([]);
    expect(reopened.value.sharedRuntime ?? []).toEqual(enabled ? [id] : []);
    expect(JSON.stringify([
      shared, await service.readSharedEnvironment(), document, saved, reopened,
    ])).not.toContain(secret);

    const dashboard = fakeDiagnosticDashboard(runner);
    try {
      const command = vi.spyOn(runner, "command");
      const start = vi.spyOn(runner, "start");
      const catalog = await service.discover(project.id, { forLaunchForm: true });
      const request = noTopicDiagnosticRequest(project.id);
      const preview = await service.preview({
        projectId: project.id, pipeline: request.pipeline, workflow: request.workflow,
        profile: "", skips: [], formReadId: catalog.formReadId,
      });
      const run = await service.launch({ ...request, previewToken: preview.token });
      const metadata = command.mock.calls.filter(([exe]) => exe === "fake");
      expect(metadata.some(([, args]) => args.includes("--list"))).toBe(true);
      expect(metadata.some(([, args]) => args.includes("--info"))).toBe(true);
      expect(start).toHaveBeenCalledTimes(1);
      for (const [, , , env] of [...metadata, ...start.mock.calls])
        expect(env).toMatchObject({ SHARED_URL: "service.test", SHARED_TOKEN: secret });
      const args = start.mock.calls[0][1];
      expect(args.flatMap((arg, i) => arg === "-e" ? [args[i + 1]] : []))
        .toEqual(enabled ? [`SHARED_TOKEN=${secret}`] : []);
      await service.stop(run.id);
      expect(JSON.stringify([catalog, preview, run, service.runs()])).not.toContain(secret);
    } finally {
      dashboard.restore();
    }
  },
  gitIntegrationBudget(20000),
);
it("scopes shared terminal and assistant environments and redaction to the owning project", async () => {
  const { service, project, home, runner } = await setupSharedEnvironment();
  const otherRoot = path.join(path.dirname(home), "other");
  await mkdir(otherRoot);
  const other = await service.addProject(otherRoot);
  const start = vi.spyOn(runner, "start").mockImplementation(() => {
    throw Error("Environment preparation must not start a process");
  });
  const secret = "synthetic-project-private-value";
  await service.syncEnvironmentGroups([{ id: "team", projectIds: [project.id] }]);
  await service.saveSharedEnvironment(
    [
      { key: "SHARED_COLOR", secret: false, value: "blue" },
      { key: "TEAM_COLOR", secret: true, value: secret, groupIds: ["team"] },
    ],
    (await service.readSharedEnvironment()).version,
  );
  for (const current of [project, other]) {
    const expected = current === project ? [secret] : [];
    const owner = await service.assistantOwner(current.id);
    const cwd = await service.assistantWorkingDirectory(current.id, owner);
    const signal = new AbortController().signal;
    const shell = await service.assistantProjectShell(current.id, owner, cwd, signal);
    expect(shell.secrets).toEqual(expected);
    expect(await service.assistantProjectSecretValues(current.id, owner, cwd, signal)).toEqual(expected);
    const terminal = await service.prepareTerminalLaunch(current.id, {
      accountShell: () => "/bin/bash",
      inherited: { HOME: home, PATH: "/usr/bin:/bin" },
    });
    try {
      for (const env of [terminal.env, shell.env]) {
        expect(env.SHARED_COLOR).toBe("blue");
        expect(env.TEAM_COLOR).toBe(expected[0]);
      }
    } finally {
      terminal.dispose?.();
    }
  }
  expect(start).not.toHaveBeenCalled();
});
it("invalidates an in-flight preview when a project leaves a shared variable's group", async () => {
  const { service, project, runner } = await setupSharedEnvironment();
  const group = "engineering";
  await service.syncEnvironmentGroups([{ id: group, projectIds: [project.id] }]);
  const secret = "synthetic-engineering-only";
  await service.saveSharedEnvironment(
    [{ key: "TEAM_TOKEN", value: secret, secret: true, groupIds: [group] }],
    (await service.readSharedEnvironment()).version,
  );
  const before = await service.readProjectSettings(project.id);
  const request = {
    projectId: project.id, pipeline: "build", workflow: "auto", profile: "", skips: [],
  };
  const command = runner.command;
  const observations: (string | undefined)[] = [];
  runner.command = async (exe, args, cwd, env, stdin) => {
    if (exe === "fake" && args.includes("--info")) {
      observations.push(env?.TEAM_TOKEN);
      if (observations.length === 1)
        await service.syncEnvironmentGroups([{ id: group, projectIds: [] }]);
    }
    return command(exe, args, cwd, env, stdin);
  };
  await expect(service.preview(request)).rejects.toThrow();
  expect(observations[0]).toBe(secret);
  const moved = await service.readProjectSettings(project.id);
  expect(moved.version).not.toBe(before.version);
  expect(moved.sharedEnv ?? []).toEqual([]);
  await service.preview(request);
  expect(observations.at(-1)).toBeUndefined();
  // Removing the last link makes the variable available to all projects again.
  await service.syncEnvironmentGroups([]);
  await service.preview(request);
  expect(observations.at(-1)).toBe(secret);
}, gitIntegrationBudget(20000));
it("uses project binary/env for all Goga metadata and sends only runtime rows to pipeline argv", async () => {
  const { service, project, runner, calls } = await setup(true);
  const oldCommand = runner.command,
    oldStart = runner.start;
  const seen: { exe: string; args: string[]; env: any }[] = [];
  runner.command = async (exe, args, cwd, env) => {
    if (exe !== "git") seen.push({ exe, args, env });
    return oldCommand(exe, args, cwd, env);
  };
  runner.start = (exe, args, cwd, env) => {
    seen.push({ exe, args, env });
    return oldStart(exe, args, cwd, env);
  };
  const before = await service.readProjectSettings(project.id);
  await service.saveProjectSettings(
    project.id,
    {
      executable: "/tmp/fake binary with spaces",
      profile: "local",
      env: [
        { key: "DEMO_HOST", value: "host only", secret: false, runtime: false },
        { key: "DEMO_RUNTIME", value: "a=b c", secret: true, runtime: true },
        { key: "DEMO_EMPTY", value: "", secret: false, runtime: true },
        {
          key: "HTTP_PROXY",
          value: "http://127.0.0.1:9",
          secret: false,
          runtime: true,
        },
        {
          key: "HTTPS_PROXY",
          value: "http://127.0.0.1:10",
          secret: true,
          runtime: true,
        },
        {
          key: "NO_PROXY",
          value: "localhost,127.0.0.1",
          secret: false,
          runtime: true,
        },
      ],
    },
    before.version,
  );
  const discovery = await service.discover(project.id);
  expect(discovery.projectSettings?.profile).toBe("local");
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(req);
  expect(preview.profile).toBe("local");
  const task = await service.readTopicTask({
    projectId: project.id,
    branch: "main",
    topic: "main",
  });
  await service.launch({
    ...req,
    previewToken: preview.token,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    clean: false,
    confirmEmptyTask: false,
    topic: { mode: "existing", branch: "main", topic: "main" },
    task: task.text,
    taskVersion: task.version,
  });
  for (const call of seen) {
    expect(call.exe).toBe("/tmp/fake binary with spaces");
    expect(call.env.DEMO_HOST).toBe("host only");
    expect(call.env.DEMO_RUNTIME).toBe("a=b c");
    expect(call.env.HTTP_PROXY).toBe("http://127.0.0.1:9");
    expect(call.env.HTTPS_PROXY).toBe("http://127.0.0.1:10");
    expect(call.env.NO_PROXY).toBe("localhost,127.0.0.1");
  }
  const run = seen.at(-1)!;
  expect(run.args).toContain("--profile");
  expect(run.args).toContain("local");
  expect(run.args.slice(-10)).toEqual([
    "-e",
    "DEMO_RUNTIME=a=b c",
    "-e",
    "DEMO_EMPTY=",
    "-e",
    "HTTP_PROXY=http://127.0.0.1:9",
    "-e",
    "HTTPS_PROXY=http://127.0.0.1:10",
    "-e",
    "NO_PROXY=localhost,127.0.0.1",
  ]);
  expect(run.args.join("|")).not.toContain("DEMO_HOST");
  for (const c of seen.slice(0, -1)) expect(c.args).not.toContain("-e");
  const runningSnapshot = service.runs();
  const stored = await service.readProjectSettings(project.id);
  await service.saveProjectSettings(
    project.id,
    { ...stored.value, executable: "future-goga", profile: "", env: [] },
    stored.version,
  );
  expect(service.runs()[0]?.profile).toBe(runningSnapshot[0]?.profile);
  expect(service.runs()[0]?.id).toBe(runningSnapshot[0]?.id);
  expect(run.exe).toBe("/tmp/fake binary with spaces");
  expect(run.env.DEMO_RUNTIME).toBe("a=b c");
  expect(process.env.DEMO_HOST).toBeUndefined();
  expect(calls.some((c) => c.includes("board"))).toBe(true);
});
it("launch reads current project settings; explicit automatic bypasses the project default", async () => {
  const { service, project, runner } = await setup(true);
  const req = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(req);
  const settings = await service.readProjectSettings(project.id);
  await service.saveProjectSettings(
    project.id,
    { ...settings.value, profile: "local" },
    settings.version,
  );
  const run = await service.launch({
    ...req,
    previewToken: preview.token,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    clean: false,
    confirmEmptyTask: false,
    topic: { mode: "existing", branch: "main", topic: "main" },
    task: "",
  });
  expect(run.profile).toBe("local");
  await service.stop(run.id);
  expect((await service.preview({ ...req, profileMode: "auto" })).profile).toBe(
    "base",
  );
  expect((await service.preview(req)).profile).toBe("local");
  const updated = await service.readProjectSettings(project.id);
  await expect(
    service.saveProjectSettings(
      project.id,
      { ...updated.value, profile: "deleted" },
      updated.version,
    ),
  ).rejects.toThrow(/профил/i);
});
it("isolates settings across two projects and keeps saved profile missing errors explicit", async () => {
  const a = await setup(true),
    b = await setup(true);
  const second = await a.service.addProject(b.repo);
  const doc = await a.service.readProjectSettings(a.project.id);
  await a.service.saveProjectSettings(
    a.project.id,
    {
      ...doc.value,
      executable: "versioned-goga",
      profile: "local",
      env: [
        {
          key: "CANARY",
          value: "canary-not-a-secret",
          secret: true,
          runtime: false,
        },
      ],
    },
    doc.version,
  );
  expect(
    (await a.service.readProjectSettings(second.id)).value.executable,
  ).toBe("goga");
  const seen: any[] = [];
  const old = a.runner.command;
  a.runner.command = async (exe, args, cwd, env) => {
    if (exe !== "git") seen.push({ exe, env, cwd });
    return old(exe, args, cwd, env);
  };
  await Promise.all([
    a.service.discover(a.project.id),
    a.service.discover(second.id),
  ]);
  expect(
    seen
      .filter((x) => x.cwd === a.repo)
      .every(
        (x) =>
          x.exe === "versioned-goga" && x.env.CANARY === "canary-not-a-secret",
      ),
  ).toBe(true);
  expect(
    seen
      .filter((x) => x.cwd === b.repo)
      .every((x) => x.exe === "fake" && !x.env.CANARY),
  ).toBe(true);
  await rm(path.join(a.repo, ".goga/profiles/local.yml"));
  await rm(path.join(a.home, ".goga/profiles/local.yml"));
  await expect(
    a.service.preview({
      projectId: a.project.id,
      pipeline: "build",
      workflow: "auto",
      profile: "",
      skips: [],
    }),
  ).rejects.toThrow(/профиль отсутствует/);
});
it.each(["none", "auto"])(
  "launches a workflow-less pipeline (%s) with a configured project profile",
  async (workflow) => {
    const { service, project, repo, calls } = await setup(true);
    if (workflow === "auto")
      await rm(path.join(repo, ".goga/workflows/build.yml"));
    const settings = await service.readProjectSettings(project.id);
    await service.saveProjectSettings(
      project.id,
      {
        ...settings.value,
        profile: "local",
      },
      settings.version,
    );
    const req = {
      projectId: project.id,
      pipeline: "build",
      workflow,
      profile: "",
      skips: [],
    };
    const preview = await service.preview(req);
    const run = await service.launch({
      ...req,
      previewToken: preview.token,
      topic: { mode: "existing", branch: "main", topic: "main" },
      task: "",
      confirmEmptyTask: false,
      taskVersion: (
        await service.readTopicTask({
          projectId: project.id,
          branch: "main",
          topic: "main",
        })
      ).version,
      expectedBranch: "main",
      confirmBranchSwitch: true,
      clean: false,
    });
    expect(run).toMatchObject({
      status: "starting",
      workflow: null,
      profile: null,
    });
    expect(calls.at(-1)).toEqual([
      "pipeline",
      "build",
      ...(workflow === "none" ? ["--no-workflow"] : []),
      "--profile",
      "local",
    ]);
    await service.stop(run.id);
  },
);
it.each(["discover", "buildContext"] as const)(
  "%s drains parallel metadata before returning its first sanitized error",
  async (method) => {
    const { service, project, runner } = await setup();
    const settings = await service.readProjectSettings(project.id);
    await service.saveProjectSettings(
      project.id,
      {
        ...settings.value,
        env: [
          {
            key: "DRAIN_CANARY",
            value: "fixture-drain-canary",
            secret: true,
            runtime: false,
          },
        ],
      },
      settings.version,
    );
    let release!: () => void, entered!: () => void, failed!: () => void;
    let boardEntered!: () => void;
    const boardStarted = new Promise<void>((resolve) => {
      boardEntered = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const started = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const rejected = new Promise<void>((resolve) => {
      failed = resolve;
    });
    const old = runner.command;
    let heldCalls = 0,
      failedCalls = 0,
      settled = false;
    runner.command = async (exe, args, cwd, env) => {
      if (
        exe !== "git" &&
        (args.includes("--list") || args.includes("--help"))
      ) {
        heldCalls++;
        entered();
        await held;
        throw Error("later peer error");
      }
      if (exe !== "git" && args.includes("board") && method === "discover") {
        boardEntered();
        await held;
      }
      if (exe === "git" && args.includes("for-each-ref")) {
        failedCalls++;
        await started;
        if (method === "discover") await boardStarted;
        failed();
        throw Error("first metadata failure fixture-drain-canary");
      }
      return old(exe, args, cwd, env);
    };
    const flight = service[method](project.id).then(
      () => {
        settled = true;
        return { error: undefined };
      },
      (error: Error) => {
        settled = true;
        return { error };
      },
    );
    try {
      await rejected;
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(settled).toBe(false);
    } finally {
      release();
      await flight;
    }
    expect((await flight).error?.message).toBe(
      "first metadata failure [скрыто]",
    );
    expect(heldCalls).toBe(1);
    expect(failedCalls).toBe(1);
  },
);

it("rejects metadata finishing with changed settings and strips configured values from failures", async () => {
  const { service, project, runner } = await setup();
  const first = await service.readProjectSettings(project.id);
  const doc = await service.saveProjectSettings(
    project.id,
    {
      ...first.value,
      env: [
        {
          key: "CANARY",
          value: "private-canary-123",
          secret: true,
          runtime: false,
        },
      ],
    },
    first.version,
  );
  const old = runner.command;
  let changed = false;
  runner.command = async (exe, args, cwd, env) => {
    if (exe !== "git" && !changed) {
      changed = true;
      await service.saveProjectSettings(
        project.id,
        { ...doc.value, executable: "another" },
        doc.version,
      );
    }
    return old(exe, args, cwd, env);
  };
  await expect(service.discover(project.id)).rejects.toThrow(
    /изменились|устарел/,
  );
  runner.command = async (exe, args, cwd, env) => {
    if (exe !== "git") throw Error("oops private-canary-123");
    return old(exe, args, cwd, env);
  };
  await expect(service.discover(project.id)).rejects.not.toThrow(
    "private-canary-123",
  );
});
it("executes distinct real fake executables with space paths and exact per-project child env", async () => {
  const a = await setup(true),
    b = await setup(true);
  const second = await a.service.addProject(b.repo);
  const directory = path.dirname(a.repo);
  const script = path.join(directory, "fake goga executable");
  await writeFile(
    script,
    `#!${process.execPath}\nconst fs=require('node:fs');const args=process.argv.slice(2);fs.appendFileSync(process.cwd()+'/fixture-argv.jsonl',JSON.stringify({args,env:process.env.ONLY_CANARY})+'\\n');if(args.includes('--list'))console.log('* build\\n    name: Build');else if(args.includes('board'))console.log('[]');else console.log('* check:\\n    title: Check');\n`,
    { mode: 0o700 },
  );
  const script2 = path.join(directory, "other executable");
  await writeFile(script2, await readFile(script), { mode: 0o700 });
  // Real spawned commands, using only temporary repos and fake sentinel values.
  const node = a.node;
  const old = a.runner.command;
  a.runner.command = (exe, args, cwd, env) =>
    exe === "git"
      ? old(exe, args, cwd, env)
      : node.command(exe, args, cwd, env);
  for (const [p, exe, value] of [
    [a.project, script, "one=space value"],
    [second, script2, "two"],
  ] as const) {
    const doc = await a.service.readProjectSettings(p.id);
    await a.service.saveProjectSettings(
      p.id,
      {
        ...doc.value,
        executable: exe,
        env: [{ key: "ONLY_CANARY", value, secret: true, runtime: false }],
      },
      doc.version,
    );
    await a.service.discover(p.id);
    await a.service.preview({
      projectId: p.id,
      pipeline: "build",
      workflow: "none",
      profile: "",
      skips: [],
    });
  }
  for (const [repo, value] of [
    [a.repo, "one=space value"],
    [b.repo, "two"],
  ]) {
    const entries = (
      await readFile(path.join(repo, "fixture-argv.jsonl"), "utf8")
    )
      .trim()
      .split("\n")
      .map((x) => JSON.parse(x));
    expect(entries).toHaveLength(3);
    expect(entries.every((x) => x.env === value)).toBe(true);
    expect(entries.some((x) => x.args.includes("board"))).toBe(true);
    expect(entries.every((x) => !x.args.includes("-e"))).toBe(true);
  }
  expect(process.env.ONLY_CANARY).toBeUndefined();
});

it.each(["x".repeat(50000), "я".repeat(12000), "a\ud800b"])(
  "rejects external unsafe environment before any command or launch side effect %#",
  async (value) => {
    const { service, project, repo, home, runner, node } = await setup();
    const req = {
      projectId: project.id,
      pipeline: "build",
      workflow: "auto",
      profile: "",
      skips: [],
    };
    const preview = await service.preview(req);
    const { createHash } = await import("node:crypto");
    const file = path.join(
      home,
      ".goga/desktop/settings",
      createHash("sha256").update(project.id).digest("hex") + ".json",
    );
    const disk = JSON.parse(await readFile(file, "utf8"));
    disk.value.env = [{ key: "AUDIT_BIG", value, secret: true, runtime: true }];
    const externalRaw = JSON.stringify(disk);
    await writeFile(file, externalRaw);
    const before = (await node.command("git", ["status", "--porcelain"], repo))
      .stdout;
    const command = vi.spyOn(runner, "command"),
      start = vi.spyOn(runner, "start");
    await expect(
      service.launch({
        ...req,
        previewToken: preview.token,
        topic: { mode: "new", name: "must-not-exist", baseRef: "HEAD" },
        task: "Must not write",
        confirmEmptyTask: false,
        expectedBranch: "main",
        confirmBranchSwitch: true,
        clean: false,
      }),
    ).rejects.toThrow();
    expect(command).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
    expect(service.runs()).toEqual([]);
    expect(await readFile(file, "utf8")).toBe(externalRaw);
    expect(
      (await node.command("git", ["status", "--porcelain"], repo)).stdout,
    ).toBe(before);
    expect(
      (
        await node.command("git", ["branch", "--show-current"], repo)
      ).stdout.trim(),
    ).toBe("main");
  },
);

it.each(["x".repeat(50000), "a\ud800b", "a\nb"])(
  "rejects unsafe environment through real IPC and host without save or command %#",
  async (value) => {
    const { registerIPC } = await import("../src/main/ipc");
    const { service, project, runner } = await setup();
    const before = await service.readProjectSettings(project.id);
    const handlers = new Map<string, Function>();
    registerIPC(
      { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
      {
        service,
        window: { webContents: { id: 1 } },
        shellURL: "file:///app/index.html",
      } as any,
    );
    const command = vi.spyOn(runner, "command"),
      start = vi.spyOn(runner, "start");
    await expect(
      Promise.resolve().then(() =>
        handlers.get("goga:save-project-settings")!(
          {
            sender: { id: 1 },
            senderFrame: { url: "file:///app/index.html", parent: null },
          },
          project.id,
          {
            ...before.value,
            env: [{ key: "AUDIT_BIG", value, secret: true, runtime: true }],
          },
          before.version,
        ),
      ),
    ).rejects.toThrow();
    expect(await service.readProjectSettings(project.id)).toEqual(before);
    expect(command).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  },
);

it.each([
  { update: undefined, clean: false },
  { update: false, clean: false },
  { update: true, clean: false },
  { update: undefined, clean: true },
  { update: false, clean: true },
  { update: true, clean: true },
])(
  "forwards update=$update and clean=$clean only to the final run",
  async ({ update, clean }) => {
    const { service, project, calls } = await setup(true);
    const params = {
      projectId: project.id,
      pipeline: "build",
      workflow: "file:build",
      profile: "local",
      skips: ["plan"],
    };
    await service.discover(project.id);
    // Even a direct caller's extra launch flag must not reach preview/info argv.
    const preview = await service.preview({ ...params, update: true } as any);
    const run = await service.launch({
      ...params,
      ...(update === undefined ? {} : { update }),
      clean,
      previewToken: preview.token,
      topic: { mode: "existing", branch: "main", topic: "main" },
      task: "",
      confirmEmptyTask: false,
      taskVersion: (
        await service.readTopicTask({
          projectId: project.id,
          branch: "main",
          topic: "main",
        })
      ).version,
      expectedBranch: "main",
      confirmBranchSwitch: false,
    });
    expect(calls.at(-1)).toEqual([
      "pipeline",
      "build",
      "--workflow",
      "build",
      "--profile",
      "local",
      "--skip",
      "plan",
      ...(clean ? ["--clean"] : []),
      ...(update ? ["--update"] : []),
    ]);
    expect(
      calls
        .slice(0, -1)
        .every(
          (args) => !args.includes("--update") && !args.includes("--clean"),
        ),
    ).toBe(true);
    expect(run).toMatchObject({
      topic: "main",
      branch: "main",
      workflow: "build",
      profile: "local",
    });
    await service.stop(run.id);
    // The choice belongs to one launch, not the next request or saved preview.
    const next = await service.preview(params);
    const nextRun = await service.launch({
      ...params,
      clean: false,
      previewToken: next.token,
      topic: { mode: "existing", branch: "main", topic: "main" },
      task: "",
      confirmEmptyTask: false,
      taskVersion: (
        await service.readTopicTask({
          projectId: project.id,
          branch: "main",
          topic: "main",
        })
      ).version,
      expectedBranch: "main",
      confirmBranchSwitch: false,
    });
    expect(calls.at(-1)).not.toContain("--update");
    expect(calls.at(-1)).not.toContain("--clean");
    await service.stop(nextRun.id);
  },
);

it("rejects invalid update before commands or task writes without consuming preview", async () => {
  const { service, project, runner } = await setup(true);
  const params = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(params);
  const selection = { projectId: project.id, branch: "main", topic: "main" };
  const task = await service.readTopicTask(selection);
  const request = {
    ...params,
    clean: false,
    previewToken: preview.token,
    topic: { mode: "existing" as const, branch: "main", topic: "main" },
    task: "Must not be written",
    taskVersion: task.version,
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: false,
  };
  const command = vi.spyOn(runner, "command");
  const start = vi.spyOn(runner, "start");
  for (const update of [null, "true", "false", 0, 1, {}, []]) {
    await expect(service.launch({ ...request, update } as any)).rejects.toThrow(
      /update|обновлен/i,
    );
  }
  expect(command).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  expect(service.runs()).toEqual([]);
  expect(await service.readTopicTask(selection)).toEqual(task);
  const run = await service.launch({ ...request, task: task.text });
  expect(start).toHaveBeenCalledOnce();
  await service.stop(run.id);
});

it.each(["existing", "new"] as const)(
  "update does not bypass switch confirmation for %s topic",
  async (mode) => {
    const { service, project, runner, node, repo } = await setup(true);
    await node.command("git", ["switch", "-c", "other"], repo);
    const params = {
      projectId: project.id,
      pipeline: "build",
      workflow: "auto",
      profile: "",
      skips: [],
    };
    const preview = await service.preview(params);
    const start = vi.spyOn(runner, "start");
    await expect(
      service.launch({
        ...params,
        clean: false,
        update: true,
        previewToken: preview.token,
        topic:
          mode === "existing"
            ? { mode, branch: "main", topic: "main" }
            : { mode, name: "new-topic", baseRef: "main" },
        task: "",
        ...(mode === "existing"
          ? {
              taskVersion: (
                await service.readTopicTask({
                  projectId: project.id,
                  branch: "main",
                  topic: "main",
                })
              ).version,
            }
          : {}),
        confirmEmptyTask: false,
        expectedBranch: "other",
        confirmBranchSwitch: false,
      }),
    ).rejects.toThrow(/Подтвердите переключение/);
    expect(start).not.toHaveBeenCalled();
    expect(service.runs()).toEqual([]);
    expect(
      (
        await node.command("git", ["branch", "--show-current"], repo)
      ).stdout.trim(),
    ).toBe("other");
    expect(
      (
        await node.command("git", ["branch", "--list", "new-topic"], repo)
      ).stdout.trim(),
    ).toBe("");
  },
);

it("no-topic pipeline uses the primary checkout without topic metadata, clone or file writes", async () => {
  const { service, project, repo, node, runner, calls } = await setup();
  const params = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  expect((await service.discover(project.id)).topics).toEqual([]);
  await writeFile(path.join(repo, "unsaved.txt"), "keep my changes\n");
  const before = (await node.command("git", ["status", "--porcelain"], repo))
    .stdout;
  const head = (await node.command("git", ["rev-parse", "HEAD"], repo)).stdout;
  const preview = await service.preview(params);
  const start = vi.spyOn(runner, "start");
  const command = vi.spyOn(runner, "command");
  const request = {
    ...params,
    topic: { mode: "none" },
    task: "",
    confirmEmptyTask: false,
    clean: false,
    update: true,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    previewToken: preview.token,
  } as any;
  const run = await service.launch(request);
  expect(run).toMatchObject({
    topic: "",
    branch: "main",
    projectId: project.id,
    update: true,
  });
  expect(run.context).toBeUndefined();
  expect(run.taskSnapshot).toBeUndefined();
  expect(start).toHaveBeenCalledOnce();
  expect(start.mock.calls[0]![2]).toBe(repo);
  expect(calls.at(-1)).toEqual(["pipeline", "build", "--update"]);
  expect(
    command.mock.calls.some(([, args]) =>
      ["switch", "checkout", "clone", "create"].includes(args[0]!),
    ),
  ).toBe(false);
  expect(
    (await node.command("git", ["status", "--porcelain"], repo)).stdout,
  ).toBe(before);
  expect((await node.command("git", ["rev-parse", "HEAD"], repo)).stdout).toBe(
    head,
  );
  expect(await readFile(path.join(repo, "unsaved.txt"), "utf8")).toBe(
    "keep my changes\n",
  );
  await expect(stat(path.join(repo, ".goga/history"))).rejects.toMatchObject({
    code: "ENOENT",
  });
  expect(await service.listTopicContexts(project.id)).toEqual([]);
  const sibling = await service.launch(request);
  expect(sibling.id).not.toBe(run.id);
  expect(sibling.taskSnapshot).toBeUndefined();
  await service.stop(sibling.id);
  await service.stop(run.id);
});

it("no-topic launch rejects hidden writes and stale branch consent but allows current definitions", async () => {
  const { service, project, repo, node, runner } = await setup(true);
  const params = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(params);
  const request = {
    ...params,
    topic: { mode: "none" },
    task: "",
    confirmEmptyTask: false,
    clean: false,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    previewToken: preview.token,
  } as any;
  const start = vi.spyOn(runner, "start");
  for (const patch of [
    { task: "hidden write" },
    { taskVersion: "a".repeat(64) },
    { confirmEmptyTask: true },
    { confirmBranchSwitch: true },
    { topic: { mode: "none", branch: "other" } },
  ])
    await expect(service.launch({ ...request, ...patch })).rejects.toThrow();
  await node.command("git", ["switch", "-c", "other"], repo);
  await expect(service.launch(request)).rejects.toThrow(
    /предпросмотр|ветка.*измени|Текущая ветка/i,
  );
  await node.command("git", ["switch", "main"], repo);
  await writeFile(
    path.join(repo, ".goga/workflows/build.yml"),
    "prompt: external change\n",
  );
  expect(start).not.toHaveBeenCalled();
  const run = await service.launch(request);
  expect(start).toHaveBeenCalledOnce();
  expect(run.workflow).toBe("build");
  expect(run.taskSnapshot).toBeUndefined();
  await service.stop(run.id);
  await expect(stat(path.join(repo, ".goga/history"))).rejects.toMatchObject({
    code: "ENOENT",
  });
});

it.each([false, true])(
  "launches an immediately edited task with update in primary/clone (clone=%s)",
  async (clone) => {
    const { service, project, repo, runner } = await setup(true);
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const { ContextSyncManager } = await import("../src/host/context-sync");
    vi.spyOn(ContextSyncManager.prototype, "afterRun").mockResolvedValue(
      {} as any,
    );
    const starts = vi.spyOn(runner, "start").mockImplementation(
      () =>
        Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        }) as any,
    );
    try {
      const owner = clone
        ? await service.createTopicContext({
            projectId: project.id,
            year: String(new Date().getFullYear()),
            branch: "edited-task",
            baseRef: "HEAD",
          })
        : undefined;
      const { worktreeContextRef } = await import("../src/shared/worktrees");
      const context = owner ? worktreeContextRef(owner) : undefined;
      const params = {
        projectId: project.id,
        ...(context ? { context } : {}),
        pipeline: "build",
        workflow: "auto",
        profile: "",
        skips: [],
      };
      const selected = {
        projectId: project.id,
        ...(context ? { context } : {}),
        branch: owner?.branch ?? "main",
        topic: owner?.topic ?? "main",
      };
      const preview = await service.preview(params);
      const document = await service.readTopicTask(selected);
      const text = "Typed after selecting pipeline\nLiteral $(not-a-command)";
      const run = await service.launch({
        ...params,
        previewToken: preview.token,
        taskVersion: document.version,
        task: text,
        clean: false,
        update: true,
        confirmEmptyTask: false,
        expectedBranch: selected.branch,
        confirmBranchSwitch: false,
        topic: {
          mode: "existing",
          branch: selected.branch,
          topic: selected.topic,
        },
      });
      expect(starts).toHaveBeenCalledOnce();
      expect(starts.mock.calls[0][2]).toBe(owner?.path ?? repo);
      expect(starts.mock.calls[0][1]).toContain("--update");
      expect(run.taskSnapshot?.text).toBe(text);
      expect(
        await readFile(path.join(owner?.path ?? repo, document.path), "utf8"),
      ).toBe(text);
      await service.stop(run.id);
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it.each([
  ...(["none", "existing", "clone", "new"] as const).flatMap((mode) =>
    [false, true].map((update) => ({ mode, update, otherPreview: true })),
  ),
  { mode: "existing" as const, update: true, otherPreview: false },
  { mode: "clone" as const, update: true, otherPreview: false },
])(
  "launches after a long-open form ($mode, update=$update, otherPreview=$otherPreview)",
  async ({ mode, update, otherPreview }) => {
    const { service, project, repo, node, runner } = await setup(true);
    const { EventEmitter } = await import("node:events");
    const { PassThrough } = await import("node:stream");
    const { ContextSyncManager } = await import("../src/host/context-sync");
    vi.spyOn(ContextSyncManager.prototype, "afterRun").mockResolvedValue(
      {} as any,
    );
    const starts = vi.spyOn(runner, "start").mockImplementation(
      () =>
        Object.assign(new EventEmitter(), {
          stdout: new PassThrough(),
          stderr: new PassThrough(),
        }) as any,
    );
    try {
      const owner =
        mode === "clone"
          ? await service.createTopicContext({
              projectId: project.id,
              year: String(new Date().getFullYear()),
              branch: "long-open",
              baseRef: "HEAD",
            })
          : undefined;
      const { worktreeContextRef } = await import("../src/shared/worktrees");
      const context = owner ? worktreeContextRef(owner) : undefined;
      const params = {
        projectId: project.id,
        ...(context ? { context } : {}),
        pipeline: "build",
        workflow: "auto",
        profile: "",
        skips: [],
      };
      const selected = {
        projectId: project.id,
        ...(context ? { context } : {}),
        branch: owner?.branch ?? "main",
        topic: owner?.topic ?? "main",
      };
      const { registerIPC } = await import("../src/main/ipc");
      const handlers = new Map<string, Function>();
      registerIPC(
        { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
        {
          service,
          window: { webContents: { id: 1 } },
          shellURL: "file:///app/index.html",
        } as any,
      );
      const sender = {
        sender: { id: 1 },
        senderFrame: { url: "file:///app/index.html", parent: null },
      };
      const preview = otherPreview
        ? await service.preview(params)
        : await handlers.get("goga:read-request")!(
            sender,
            "long-open",
            "preview",
            [params],
          );
      const document =
        mode === "existing" || mode === "clone"
          ? await service.readTopicTask(selected)
          : undefined;
      // Advance only the wall clock: no real wait, fake timers or real Goga.
      const now = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(
        () => now() + 24 * 60 * 60 * 1000,
      );
      // A preview in another form must not purge this idle form's token.
      if (otherPreview) await service.preview({ ...params, skips: ["plan"] });
      const text =
        mode === "none"
          ? ""
          : "Task written over a long session\nLiteral $(not-a-command)";
      const request = {
        ...params,
        previewToken: preview.token,
        task: text,
        ...(document ? { taskVersion: document.version } : {}),
        clean: false,
        update,
        confirmEmptyTask: false,
        expectedBranch: selected.branch,
        confirmBranchSwitch: mode === "new",
        topic:
          mode === "none"
            ? { mode: "none" as const }
            : mode === "new"
              ? { mode: "new" as const, name: "long-open", baseRef: "HEAD" }
              : {
                  mode: "existing" as const,
                  branch: selected.branch,
                  topic: selected.topic,
                },
      };
      const run = otherPreview
        ? await service.launch(request)
        : await handlers.get("goga:launch")!(sender, request);
      expect(starts).toHaveBeenCalledOnce();
      const root = run.context?.path ?? repo;
      expect(starts.mock.calls[0][2]).toBe(root);
      expect(starts.mock.calls[0][1].includes("--update")).toBe(update);
      if (mode === "none") expect(run.taskSnapshot).toBeUndefined();
      else {
        expect(run.taskSnapshot?.text).toBe(text);
        expect(
          await readFile(
            path.join(
              root,
              ".goga/history",
              run.taskSnapshot!.year,
              run.taskSnapshot!.topic,
              "todo.md",
            ),
            "utf8",
          ),
        ).toBe(text);
      }
      expect(
        (
          await node.command("git", ["branch", "--show-current"], repo)
        ).stdout.trim(),
      ).toBe("main");
      await service.stop(run.id);
      if (mode === "new") {
        await expect(service.launch(request)).rejects.toThrow(
          /уже существует|уже занят/,
        );
        expect(starts).toHaveBeenCalledOnce();
      } else {
        const repeated = await service.launch(request);
        expect(starts).toHaveBeenCalledTimes(2);
        expect(starts.mock.calls[1][2]).toBe(root);
        await service.stop(repeated.id);
      }
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it.each([
  "definitions",
  "branch",
  "task",
  "request",
  "settings",
  "context",
] as const)(
  "long-open form only blocks real task writes or owner/branch violations ($0)",
  async (changed) => {
    const { service, project, repo, node, runner } = await setup(true);
    const start = vi.spyOn(runner, "start").mockImplementation(() => {
      throw Error("Unexpected synthetic launch");
    });
    try {
      const owner =
        changed === "context"
          ? await service.createTopicContext({
              projectId: project.id,
              year: String(new Date().getFullYear()),
              branch: "long-open",
              baseRef: "HEAD",
            })
          : undefined;
      const { worktreeContextRef } = await import("../src/shared/worktrees");
      const context = owner ? worktreeContextRef(owner) : undefined;
      const params = {
        projectId: project.id,
        ...(context ? { context } : {}),
        pipeline: "build",
        workflow: "auto",
        profile: "",
        skips: [] as string[],
      };
      const selected = {
        projectId: project.id,
        ...(context ? { context } : {}),
        branch: owner?.branch ?? "main",
        topic: owner?.topic ?? "main",
      };
      const preview = await service.preview(params);
      const document = await service.readTopicTask(selected);
      const now = Date.now.bind(Date);
      vi.spyOn(Date, "now").mockImplementation(
        () => now() + 24 * 60 * 60 * 1000,
      );
      const root = owner?.path ?? repo;
      const taskFile = path.join(root, document.path);
      if (changed === "definitions")
        await writeFile(
          path.join(repo, ".goga/workflows/build.yml"),
          "prompt: external change\n",
        );
      if (changed === "branch")
        await node.command("git", ["switch", "-c", "external"], repo);
      if (changed === "task") {
        await mkdir(path.dirname(taskFile), { recursive: true });
        await writeFile(taskFile, "External task must survive");
      }
      if (changed === "request") params.skips = ["plan"];
      if (changed === "settings") {
        const settings = await service.readProjectSettings(project.id);
        await service.saveProjectSettings(
          project.id,
          { ...settings.value, profile: "local" },
          settings.version,
        );
      }
      if (changed === "context") {
        const { randomUUID } = await import("node:crypto");
        params.context = { ...context!, revision: randomUUID() };
      }
      const launch = service.launch({
        ...params,
        previewToken: preview.token,
        task: "Draft must not be written",
        taskVersion: document.version,
        clean: false,
        update: true,
        confirmEmptyTask: false,
        expectedBranch: selected.branch,
        confirmBranchSwitch: false,
        topic: {
          mode: "existing",
          branch: selected.branch,
          topic: selected.topic,
        },
      });
      if (["definitions", "request", "settings"].includes(changed)) {
        await expect(launch).rejects.toThrow("Unexpected synthetic launch");
        expect(start).toHaveBeenCalledOnce();
        expect(await readFile(taskFile, "utf8")).toBe(
          "Draft must not be written",
        );
        expect(start.mock.calls[0][1].includes("--skip")).toBe(
          changed === "request",
        );
        if (changed === "settings")
          expect(start.mock.calls[0][1]).toContain("local");
        return;
      }
      await expect(launch).rejects.toThrow(
        changed === "task"
          ? /задач.*измен|задач.*устарел/i
          : changed === "context"
            ? /контекст|ревиз|копи|измен/i
            : /предпросмотр|измен/i,
      );
      expect(start).not.toHaveBeenCalled();
      expect(service.runs()).toEqual([]);
      if (changed === "task")
        expect(await readFile(taskFile, "utf8")).toBe(
          "External task must survive",
        );
      else
        await expect(stat(taskFile)).rejects.toMatchObject({ code: "ENOENT" });
    } finally {
      vi.restoreAllMocks();
    }
  },
);

it("new dashboard reconnect checks the saved pin without starting or stopping Goga", async () => {
  const f = await closeFixture();
  await vi.waitFor(() => expect(f.service.runs()[0].url).toBeTruthy());
  const live = (f.service as any).runList[0];
  f.service.markDashboardOpened(live.id, live.url);
  live.dashboardRecoveryVersion = 1;
  live.process = {
    version: 1,
    runId: live.id,
    ownerHash: (f.service as any).runOwnerHash(live),
    cwd: f.repo,
    nonce: "a".repeat(32),
    rootHash: "b".repeat(64),
  };
  const { RunRecoveryManager } = await import("../src/host/run-recovery");
  const recovery = new RunRecoveryManager(f.home);
  vi.spyOn(recovery, "reconcile").mockResolvedValue({ state: "alive" });
  vi.spyOn(recovery, "readDashboard").mockResolvedValue({
    origin: live.url.replace(/\/$/, ""),
    serverRunId: "fixture-run",
  });
  const save = vi.spyOn(recovery, "saveDashboard").mockResolvedValue();
  (f.service as any).recovery = recovery;
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockResolvedValue(
      new Response(JSON.stringify({ run_id: "fixture-run", stages: [] })),
    );
  try {
    const before = f.calls.length;
    expect(await f.service.dashboardLoaded(live.id, live.url)).toBe(true);
    expect(save).toHaveBeenCalledWith(live.process, live.url, "fixture-run");
    expect(f.service.runs()[0]).toMatchObject({
      dashboardReconnect: true,
      dashboardRunId: "fixture-run",
      status: "running",
    });
    expect(f.service.runs()[0].process).toBeUndefined();
    fetcher.mockResolvedValue(
      new Response(JSON.stringify({ run_id: "fixture-run", stages: [] })),
    );
    expect(await f.service.prepareDashboardReconnect(live.id)).toBe(
      live.url.replace(/\/$/, ""),
    );
    expect(f.calls.length).toBe(before);
    expect(live.status).toBe("running");
    fetcher.mockResolvedValue(
      new Response(JSON.stringify({ run_id: "foreign-run", stages: [] })),
    );
    await expect(f.service.prepareDashboardReconnect(live.id)).rejects.toThrow(
      /Источник|панел/,
    );
    expect(live.status).toBe("running");
  } finally {
    fetcher.mockRestore();
    (f.service as any).recovery = undefined;
  }
});

it("old runs cannot acquire a reconnect claim from an arbitrary retry", async () => {
  const f = await closeFixture();
  await vi.waitFor(() => expect(f.service.runs()[0].url).toBeTruthy());
  const source = (f.service as any).runList[0];
  const { dashboardRecoveryVersion, ...live } = {
    ...source,
    id: "legacy-fixture",
  };
  (f.service as any).runList.push(live);
  try {
    await expect(f.service.prepareDashboardReconnect(live.id)).rejects.toThrow(
      /нов|сохран|связ/,
    );
  } finally {
    (f.service as any).runList.pop();
  }
});

it("leave-running refuses unsupported runs before detaching and never falls back to stopping", async () => {
  const f = await closeFixture();
  const lease = await f.service.prepareShutdown();
  try {
    await expect(lease.validateKeep!()).rejects.toThrow();
    expect(f.service.runs()[0].status).toBe("starting");
    expect(lease.remaining()).toHaveLength(1);
  } finally {
    lease.release();
  }
});

it("rejects a terminal receipt that arrives while dashboard identity is being read", async () => {
  const f = await closeFixture();
  await vi.waitFor(() => expect(f.service.runs()[0].url).toBeTruthy());
  const live = (f.service as any).runList[0];
  f.service.markDashboardOpened(live.id, live.url);
  const { RunRecoveryManager } = await import("../src/host/run-recovery");
  const recovery = new RunRecoveryManager(f.home);
  live.process = {
    version: 1,
    runId: live.id,
    ownerHash: (f.service as any).runOwnerHash(live),
    cwd: f.repo,
    nonce: "a".repeat(32),
    rootHash: "b".repeat(64),
  };
  const terminal = {
    state: "terminal" as const,
    status: "exited" as const,
    endedAt: new Date().toISOString(),
    code: 0,
    syncPending: true as const,
  };
  vi.spyOn(recovery, "reconcile")
    .mockResolvedValueOnce({ state: "alive" })
    .mockResolvedValue(terminal);
  vi.spyOn(recovery, "readDashboard").mockResolvedValue({
    origin: live.url,
    serverRunId: "fixture-run",
  });
  (f.service as any).recovery = recovery;
  const fetcher = vi
    .spyOn(globalThis, "fetch")
    .mockImplementation(
      async () =>
        new Response(JSON.stringify({ run_id: "fixture-run", stages: [] })),
    );
  try {
    await expect(f.service.prepareDashboardReconnect(live.id)).rejects.toThrow(
      /Процесс|состояние|подключ/,
    );
  } finally {
    fetcher.mockRestore();
    (f.service as any).recovery = undefined;
  }
});

// Launch intent is durable; only an explicit task write can conflict.
it("launches an unchanged cached task from current disk even after its preview is lost", async () => {
  const { service, project, repo } = await setup(true);
  const file = path.join(
    repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "cached task");
  const cached = await service.readTopicTask({
    projectId: project.id,
    branch: "main",
    topic: "main",
  });
  await writeFile(file, "current external task");
  const stamp = await stat(file);
  const run = await service.launch({
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
    previewToken: "discarded-preview",
    topic: { mode: "existing", branch: "main", topic: "main" },
    task: cached.text,
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    clean: false,
  });
  expect(run.taskSnapshot?.text).toBe("current external task");
  expect(await readFile(file, "utf8")).toBe("current external task");
  expect((await stat(file)).ino).toBe(stamp.ino);
  expect((await stat(file)).mtimeMs).toBe(stamp.mtimeMs);
  await service.stop(run.id);
});
it("task write version survives unrelated commits and launch uses current composition", async () => {
  const { service, project, repo, node } = await setup(true);
  const file = path.join(
    repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "original");
  const params = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const preview = await service.preview(params);
  const doc = await service.readTopicTask({
    projectId: project.id,
    branch: "main",
    topic: "main",
  });
  await writeFile(
    path.join(repo, "unrelated.txt"),
    "unrelated edit and commit",
  );
  await node.command("git", ["add", "unrelated.txt"], repo);
  await node.command("git", ["commit", "-m", "unrelated"], repo);
  expect(
    (
      await service.readTopicTask({
        projectId: project.id,
        branch: "main",
        topic: "main",
      })
    ).version,
  ).toBe(doc.version);
  await writeFile(
    path.join(repo, ".goga/workflows/build.yml"),
    "profile: changed-profile\n",
  );
  const run = await service.launch({
    ...params,
    previewToken: preview.token,
    topic: { mode: "existing", branch: "main", topic: "main" },
    task: "my edited task",
    taskVersion: doc.version,
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    clean: false,
  });
  expect(run.profile).toBe("changed-profile");
  expect(await readFile(file, "utf8")).toBe("my edited task");
  await service.stop(run.id);
});
it("only a real edited-task content conflict blocks a write and can retry without recreating preview", async () => {
  const { service, project, repo } = await setup(true);
  const file = path.join(
    repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "original");
  const selection = { projectId: project.id, branch: "main", topic: "main" };
  const doc = await service.readTopicTask(selection);
  const request = {
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
    previewToken: "old-preview",
    topic: { mode: "existing" as const, branch: "main", topic: "main" },
    task: "preserved draft",
    taskVersion: doc.version,
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    clean: false,
  };
  await writeFile(file, "external");
  await expect(service.launch(request)).rejects.toThrow(
    /задач.*измен.*файл не перезаписан/i,
  );
  expect(await readFile(file, "utf8")).toBe("external");
  expect(request.task).toBe("preserved draft");
  expect(service.runs()).toEqual([]);
  const current = await service.readTopicTask(selection);
  const run = await service.launch({
    ...request,
    taskVersion: current.version,
  });
  expect(await readFile(file, "utf8")).toBe("preserved draft");
  await service.stop(run.id);
});
it("launch task ownership does not depend on a catalog row surviving after the form was opened", async () => {
  const { service, project, repo, runner } = await setup(true);
  const file = path.join(
    repo,
    `.goga/history/${new Date().getFullYear()}/main/todo.md`,
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "current task");
  const doc = await service.readTopicTask({
    projectId: project.id,
    topic: "main",
    branch: "main",
  });
  const command = runner.command.bind(runner);
  runner.command = async (exe, args, ...rest) =>
    exe === "fake" && args.includes("board")
      ? { stdout: "[]", stderr: "" }
      : command(exe, args, ...rest);
  const run = await service.launch({
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
    topic: { mode: "existing", topic: "main", branch: "main" },
    task: doc.text,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    confirmEmptyTask: false,
    clean: false,
  });
  expect(run.taskSnapshot?.text).toBe("current task");
  await service.stop(run.id);
});
it("exact managed owner launches without metadata and does not initialize an unchanged missing task", async () => {
  const { service, project, repo, runner } = await setup(true);
  const owner = await service.createTopicContext({
    projectId: project.id,
    year: String(new Date().getFullYear()),
    branch: "no-task-metadata",
    baseRef: "HEAD",
  });
  const { worktreeContextRef } = await import("../src/shared/worktrees");
  const context = worktreeContextRef(owner);
  const document = await service.readTopicTask({
    projectId: project.id,
    context,
    topic: owner.topic,
    branch: owner.branch,
  });
  expect(document).toMatchObject({
    exists: false,
    text: "",
    catalogState: "missing-local-metadata",
  });
  const command = runner.command.bind(runner);
  runner.command = async (exe, args, ...rest) => {
    if (exe === "fake" && args.includes("board"))
      throw Error("Catalog is presentation, not launch authority");
    return command(exe, args, ...rest);
  };
  const run = await service.launch({
    projectId: project.id,
    context,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
    topic: { mode: "existing", topic: owner.topic, branch: owner.branch },
    task: "ignored cached text",
    expectedBranch: owner.branch,
    confirmBranchSwitch: false,
    confirmEmptyTask: false,
    clean: false,
  });
  expect(run.context).toMatchObject(context);
  expect(run.taskSnapshot?.text).toBe("");
  await expect(
    stat(path.join(owner.path, document.path)),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await service.checkoutBranch(project.id)).toBe("main");
  expect((await service.listProjects())[0]?.path).toBe(repo);
  await service.stop(run.id);
});
it.each([true, false])(
  "task save detects an external write during staging (existing=%s) and preserves both texts",
  async (exists) => {
    const { service, project, repo } = await setup(true);
    const file = path.join(
      repo,
      `.goga/history/${new Date().getFullYear()}/main/todo.md`,
    );
    await mkdir(path.dirname(file), { recursive: true });
    if (exists) await writeFile(file, "original");
    const document = await service.readTopicTask({
      projectId: project.id,
      topic: "main",
      branch: "main",
    });
    const { readdir } = await import("node:fs/promises");
    const original = (service as any).assertSettings.bind(service);
    let changed = false;
    (service as any).assertSettings = async (...args: any[]) => {
      if (
        !changed &&
        (await readdir(path.dirname(file))).some(
          (name) => name.startsWith("todo.md.") && name.endsWith(".tmp"),
        )
      ) {
        changed = true;
        await writeFile(file, "external during staging");
      }
      return original(...args);
    };
    const request = {
      projectId: project.id,
      pipeline: "build",
      workflow: "auto",
      profile: "",
      skips: [],
      topic: { mode: "existing" as const, topic: "main", branch: "main" },
      task: "preserved draft",
      taskVersion: document.version,
      expectedBranch: "main",
      confirmBranchSwitch: false,
      confirmEmptyTask: false,
      clean: false,
    };
    await expect(service.launch(request)).rejects.toThrow(
      /задач.*измен.*файл не перезаписан/i,
    );
    expect(changed).toBe(true);
    expect(await readFile(file, "utf8")).toBe("external during staging");
    expect(request.task).toBe("preserved draft");
    expect(service.runs()).toEqual([]);
    expect(
      (await readdir(path.dirname(file))).filter((name) =>
        name.endsWith(".tmp"),
      ),
    ).toEqual([]);
  },
);
it.each([false, true])(
  "an unrelated commit during working-task launch read is not a task conflict (edited=%s)",
  async (edited) => {
    const { service, project, repo, node, runner } = await setup(true);
    const file = path.join(
      repo,
      `.goga/history/${new Date().getFullYear()}/main/todo.md`,
    );
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "original task");
    const document = await service.readTopicTask({
      projectId: project.id,
      branch: "main",
      topic: "main",
    });
    const original = runner.command.bind(runner);
    let changed = false;
    runner.command = async (exe, args, ...rest) => {
      const result = await original(exe, args, ...rest);
      if (
        !changed &&
        exe === "git" &&
        args[0] === "rev-parse" &&
        args.includes("refs/heads/main^{commit}")
      ) {
        changed = true;
        await node.command(
          "git",
          [
            "commit",
            "--allow-empty",
            "-m",
            "unrelated commit during launch task read",
          ],
          repo,
        );
      }
      return result;
    };
    const run = await service.launch({
      projectId: project.id,
      pipeline: "build",
      workflow: "auto",
      profile: "",
      skips: [],
      topic: { mode: "existing", topic: "main", branch: "main" },
      task: edited ? "edited task" : "old cached text",
      ...(edited ? { taskVersion: document.version } : {}),
      expectedBranch: "main",
      confirmBranchSwitch: false,
      confirmEmptyTask: false,
      clean: false,
    });
    expect(changed).toBe(true);
    expect(run.taskSnapshot?.text).toBe(
      edited ? "edited task" : "original task",
    );
    expect(await readFile(file, "utf8")).toBe(
      edited ? "edited task" : "original task",
    );
    await service.stop(run.id);
  },
);
it("a failed display pipeline catalog cannot block the chosen command in its exact managed owner", async () => {
  const { service, project, runner } = await setup(true);
  const owner = await service.createTopicContext({
    projectId: project.id,
    year: String(new Date().getFullYear()),
    branch: "catalog-independent",
    baseRef: "HEAD",
  });
  const { worktreeContextRef } = await import("../src/shared/worktrees");
  const context = worktreeContextRef(owner);
  const original = runner.command.bind(runner);
  runner.command = async (exe, args, ...rest) => {
    if (exe === "fake" && args.includes("--list"))
      throw Error("Display catalog unavailable");
    return original(exe, args, ...rest);
  };
  const run = await service.launch({
    projectId: project.id,
    context,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
    topic: { mode: "existing", topic: owner.topic, branch: owner.branch },
    task: "",
    expectedBranch: owner.branch,
    confirmBranchSwitch: false,
    confirmEmptyTask: false,
    clean: false,
  });
  expect(run.context).toMatchObject(context);
  expect(run.pipeline).toBe("build");
  await service.stop(run.id);
});

it("retains supplied catalog labels only for run presentation, never command selection or arguments", async () => {
  const { service, project, runner } = await setup(true);
  const start = vi.spyOn(runner, "start");
  const run = await service.launch({
    projectId: project.id,
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
    pipelineName: "Редактор $(display-only)",
    pipelineDescription: "Понятное описание",
    topic: { mode: "none" },
    task: "",
    expectedBranch: "main",
    confirmBranchSwitch: false,
    confirmEmptyTask: false,
    clean: false,
  });
  expect(run).toMatchObject({
    pipeline: "build",
    pipelineName: "Редактор $(display-only)",
    pipelineDescription: "Понятное описание",
  });
  expect(start.mock.calls[0][1]).toEqual(["pipeline", "build"]);
  await service.stop(run.id);
});

it("cold launch form shares exactly one primary board but reads the current file; a lost hint cannot expire the form", async () => {
  const { service, project, repo, calls } = await setup(true);
  const dir = path.join(
    repo,
    ".goga/history",
    String(new Date().getFullYear()),
    "main",
  );
  await mkdir(dir, { recursive: true });
  const file = path.join(dir, "todo.md");
  await writeFile(file, "one");
  calls.length = 0;
  const catalog = await service.discover(project.id, { forLaunchForm: true });
  expect(catalog.formReadId).toEqual(expect.any(String));
  expect(catalog.topics.map((t) => t.topic)).toContain("main");
  const target = { projectId: project.id, topic: "main", branch: "main" };
  await writeFile(file, "two");
  const [, task] = await Promise.all([
    service.preview({
      projectId: project.id,
      pipeline: "build",
      workflow: "none",
      profile: "",
      skips: [],
      formReadId: catalog.formReadId,
    }),
    service.readTopicTask({ ...target, formReadId: catalog.formReadId }),
  ]);
  expect(task.text).toBe("two");
  expect(calls.filter((argv) => argv.includes("board"))).toHaveLength(1);
  await writeFile(file, "three");
  const lost = "00000000-0000-4000-8000-000000000003";
  expect(
    (await service.readTopicTask({ ...target, formReadId: lost })).text,
  ).toBe("three");
  expect((await service.discover(project.id)).formReadId).toBeUndefined();
});

it(
  "cold launch form reads only its pinned topic, while ordinary readers and other owners stay independent",
  async () => {
    const { service, project, repo, calls, runner } = await setup(true);
    const year = String(new Date().getFullYear());
    const owner = await service.createTopicContext({
      projectId: project.id,
      year,
      branch: "case/topic",
      baseRef: "HEAD",
    });
    const { worktreeContextRef } = await import("../src/shared/worktrees");
    const ref = worktreeContextRef(owner),
      topic = ref.topic;
    const relative = path.join(".goga/history", year, topic);
    await mkdir(path.join(repo, relative), { recursive: true });
    await writeFile(path.join(repo, relative, "todo.md"), "original only");
    const file = path.join(owner.path, relative, "todo.md");
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "pinned only");
    calls.length = 0;
    const commands = vi.spyOn(runner, "command");
    const catalog = await service.discover(ref, { forLaunchForm: true });
    expect(catalog.formReadId).toEqual(expect.any(String));
    expect(catalog.branches).toEqual([]);
    const req = {
      projectId: project.id,
      context: ref,
      topic,
      branch: ref.branch,
      formReadId: catalog.formReadId,
    };
    const [task, stages] = await Promise.all([
      service.readTopicTask(req),
      service.preview({
        projectId: project.id,
        context: ref,
        pipeline: "build",
        workflow: "none",
        profile: "",
        skips: [],
        formReadId: catalog.formReadId,
      }),
    ]);
    expect(task.text).toBe("pinned only");
    expect(task.catalogState).toBeUndefined();
    expect(stages.stages.length).toBeGreaterThan(0);
    expect(calls.filter((argv) => argv.includes("board"))).toHaveLength(0);
    // Cold opening with a local origin must keep the three reads independent
    // without paying repeatedly for Git facts within each admission.
    expect(commands.mock.calls.filter(([exe]) => exe === "git").length)
      .toBeLessThanOrEqual(46);
    commands.mockRestore();
    // A managed copy may legitimately have a directory with no todo, or no directory at all.
    await rm(file);
    const emptyDirectory = await service.discover(ref, { forLaunchForm: true });
    expect(
      await service.readTopicTask({
        ...req,
        formReadId: emptyDirectory.formReadId,
      }),
    ).toMatchObject({ text: "", exists: false });
    await rename(path.dirname(file), path.dirname(file) + "-moved");
    const missing = await service.discover(ref, { forLaunchForm: true });
    expect(
      await service.readTopicTask({ ...req, formReadId: missing.formReadId }),
    ).toMatchObject({ exists: false, catalogState: "missing-local-metadata" });
    // A foreign hint does not confer the authority to use its registered path.
    const other = await service.readTopicTask({
      projectId: project.id,
      topic: "main",
      branch: "main",
      formReadId: missing.formReadId,
    });
    expect(other.text).not.toBe("pinned only");
    calls.length = 0;
    expect((await service.discover(ref)).branches.length).toBeGreaterThan(0);
    expect(calls.filter((argv) => argv.includes("board"))).toHaveLength(1);
  },
  gitIntegrationBudget(20000),
);

it(
  "cold launch form never delivers a pinned preview after the checkout changes during Goga --info",
  async () => {
    const { service, project, runner, node } = await setup();
    const branch = "other-test",
      owner = await service.createTopicContext({
        projectId: project.id,
        year: String(new Date().getFullYear()),
        branch,
        baseRef: "HEAD",
      });
    const { worktreeContextRef } = await import("../src/shared/worktrees");
    const context = worktreeContextRef(owner);
    const { formReadId } = await service.discover(context, {
      forLaunchForm: true,
    });
    const command = runner.command.bind(runner);
    vi.spyOn(runner, "command").mockImplementation(async (...args) => {
      const result = await command(...args);
      if (
        args[0] !== "git" &&
        args[1][0] === "pipeline" &&
        args[1].includes("--info") &&
        !args[1].includes("--list")
      )
        await node.command(
          "git",
          ["switch", "-c", "outside-scope"],
          owner.path,
        );
      return result;
    });
    await expect(
      service.preview({
        projectId: project.id,
        context,
        formReadId,
        pipeline: "build",
        workflow: "none",
        profile: "",
        skips: [],
      }),
    ).rejects.toThrow();
  },
  gitIntegrationBudget(20000),
);

it(
  "cold launch form keeps a custom CLI authoritative for missing or duplicate pinned metadata",
  async () => {
    const { service, project, runner } = await setup(true);
    const settings = await service.readProjectSettings(project.id);
    await service.saveProjectSettings(
      project.id,
      { ...settings.value, executable: "/custom/goga-adapter" },
      settings.version,
    );
    const owner = await service.createTopicContext({
      projectId: project.id,
      year: String(new Date().getFullYear()),
      branch: "work/topic",
      baseRef: "HEAD",
    });
    const { worktreeContextRef } = await import("../src/shared/worktrees");
    const context = worktreeContextRef(owner);
    const req = {
      projectId: project.id,
      context,
      topic: context.topic,
      branch: context.branch,
    };
    const row = {
      topic: req.topic,
      branch: req.branch,
      current: true,
      remote: false,
    };
    const command = runner.command.bind(runner);
    let duplicates = false;
    vi.spyOn(runner, "command").mockImplementation(async (...args) =>
      args[0] === "/custom/goga-adapter" && args[1].includes("board")
        ? { stdout: JSON.stringify(duplicates ? [row, row] : []), stderr: "" }
        : command(...args),
    );
    const a = await service.discover(context, { forLaunchForm: true });
    expect(
      (await service.readTopicTask({ ...req, formReadId: a.formReadId }))
        .catalogState,
    ).toBe("missing-local-metadata");
    duplicates = true;
    const b = await service.discover(context, { forLaunchForm: true });
    await expect(
      service.readTopicTask({ ...req, formReadId: b.formReadId }),
    ).rejects.toThrow(/неоднозначен/i);
  },
  gitIntegrationBudget(20000),
);

it("cold launch form expiring a display hint never expires or overwrites the task", async () => {
  const { service, project, repo } = await setup(true);
  const dir = path.join(
    repo,
    ".goga/history",
    String(new Date().getFullYear()),
    "main",
  );
  await mkdir(dir, { recursive: true });
  const { formReadId } = await service.discover(project.id, {
    forLaunchForm: true,
  });
  const file = path.join(dir, "todo.md");
  await writeFile(file, "external edit");
  const now = Date.now();
  const clock = vi.spyOn(Date, "now").mockReturnValue(now + 86400000);
  try {
    const result = await service.readTopicTask({
      projectId: project.id,
      branch: "main",
      topic: "main",
      formReadId,
    });
    expect(result.text).toBe("external edit");
    expect(await readFile(file, "utf8")).toBe("external edit");
  } finally {
    clock.mockRestore();
  }
});

it(
  "cold launch form cancelling preview does not cancel the independent pinned task",
  async () => {
    const { service, project, runner } = await setup();
    const owner = await service.createTopicContext({
      projectId: project.id,
      year: String(new Date().getFullYear()),
      branch: "cancel-safe",
      baseRef: "HEAD",
    });
    const { worktreeContextRef } = await import("../src/shared/worktrees");
    const { withReadScope } = await import("../src/host/read-scope");
    const context = worktreeContextRef(owner);
    const { formReadId } = await service.discover(context, {
      forLaunchForm: true,
    });
    const ctrl = new AbortController();
    let entered!: () => void, release!: () => void;
    const waiting = new Promise<void>((r) => {
        entered = r;
      }),
      blocker = new Promise<void>((r) => {
        release = r;
      });
    const command = runner.command.bind(runner);
    vi.spyOn(runner, "command").mockImplementation(async (...args) => {
      if (
        args[0] !== "git" &&
        args[1][0] === "pipeline" &&
        args[1].includes("--info") &&
        !args[1].includes("--list")
      ) {
        entered();
        await blocker;
      }
      return command(...args);
    });
    const preview = withReadScope(ctrl.signal, () =>
      service.preview({
        projectId: project.id,
        context,
        formReadId,
        pipeline: "build",
        workflow: "none",
        profile: "",
        skips: [],
      }),
    );
    try {
      await waiting;
      ctrl.abort();
      const task = await service.readTopicTask({
        projectId: project.id,
        context,
        formReadId,
        topic: context.topic,
        branch: context.branch,
      });
      expect(task.text).toBe("");
    } finally {
      release();
      await expect(preview).rejects.toThrow();
    }
  },
  gitIntegrationBudget(20000),
);

it(
  "cold launch form refuses a changed clone transport before invoking the stage lookup",
  async () => {
    const { service, project, node, calls } = await setup();
    const owner = await service.createTopicContext({
      projectId: project.id, year: String(new Date().getFullYear()),
      branch: "transport-change", baseRef: "HEAD",
    });
    const { worktreeContextRef } = await import("../src/shared/worktrees");
    const context = worktreeContextRef(owner);
    const { formReadId } = await service.discover(context, { forLaunchForm: true });
    await node.command("git", ["config", "--local", "remote.desktop-source.pushurl", owner.path], owner.path);
    calls.length = 0;
    await expect(service.preview({
      projectId: project.id, context, formReadId, pipeline: "build",
      workflow: "none", profile: "", skips: [],
    })).rejects.toThrow();
    // The batching optimization changes only how live facts are obtained,
    // not whether the initial task read must verify its owner before returning.
    await expect(service.readTopicTask({
      projectId: project.id, context, formReadId, topic: context.topic, branch: context.branch,
    })).rejects.toThrow();
    expect(calls.some(argv => argv[0] === "pipeline" && argv.includes("--info"))).toBe(false);
  },
  gitIntegrationBudget(20000),
);

// Git reads are real, but Goga, its Python helper and pipeline execution are synthetic.
async function indexedPrimaryFixture() {
  const { repo, home, calls, node, runner: original } = await setup(true);
  const git = (...args: string[]) => node.command("git", args, repo);
  const branch = "feature/alpha",
    topic = "feature-alpha";
  await git("switch", "-qc", branch);
  const file = path.join(
    repo,
    ".goga/history",
    String(new Date().getFullYear()),
    topic,
    "todo.md",
  );
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, "committed task");
  await git("add", ".goga");
  await git("commit", "-qm", "topic");
  await git("switch", "-q", "main");
  const venv = path.join(home, "venv"),
    bin = path.join(venv, "bin"),
    python = path.join(bin, "python"),
    executable = path.join(bin, "goga");
  await mkdir(bin, { recursive: true });
  await writeFile(
    path.join(venv, "pyvenv.cfg"),
    "home = /usr/bin\ninclude-system-site-packages = false\n",
  );
  await writeFile(python, "#!/bin/false\n", { mode: 0o755 });
  await writeFile(
    executable,
    [
      "#!" + python,
      "import sys",
      "from goga.cli import app",
      "if __name__ == '__main__':",
      "    sys.argv[0] = sys.argv[0].removesuffix('.exe')",
      "    sys.exit(app())",
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  const rank = vi.fn(async (groups: string[][]) => groups.map(() => 0));
  const start = vi.fn(() => {
    throw Error("run must not start");
  });
  const runner: Runner = {
    ...original,
    start,
    command: (exe, args, cwd, env, stdin) =>
      exe === "git"
        ? node.command(exe, args, cwd, env, stdin)
        : original.command(exe, args, cwd, env, stdin),
    commandBytes: async (cmd) => {
      if (cmd.executable === python) {
        if (cmd.args.at(-1) === "--check-version")
          return { stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), processSettled: true, signal: null, exitCode: 0 };
        const ranks = await rank(JSON.parse(String(cmd.stdin)));
        return {
          stdout: Buffer.from(JSON.stringify(ranks)),
          stderr: Buffer.alloc(0),
          processSettled: true,
          signal: null,
          exitCode: 0,
        };
      }
      if (cmd.executable !== "git") throw Error("unexpected executable");
      return node.commandBytes(cmd);
    },
  };
  const service = new HostService({
    home,
    dataDir: path.join(home, "indexed-state"),
    goga: executable,
    shellPath: async () => bin + path.delimiter + process.env.PATH,
    runner,
  });
  services.push(service);
  const project = await service.addProject(repo);
  return {
    repo,
    service,
    project,
    calls,
    rank,
    git,
    start,
    executable,
    branch,
    topic,
    runner,
    home,
  };
}

it(
  "primary launch index prepares an off-branch task without either full-board traversal",
  async () => {
    const { service, project, calls, rank, start, branch, topic } =
      await indexedPrimaryFixture();
    expect(rank).not.toHaveBeenCalled();
    calls.length = 0;
    const catalog = await service.discover(project.id, { forLaunchForm: true });
    expect(catalog.topics.map((t) => [t.topic, t.branch])).toEqual([
      [topic, branch],
    ]);
    expect(catalog).not.toHaveProperty("byBranch");
    expect(
      await service.readTopicTask({
        projectId: project.id,
        branch,
        topic,
        formReadId: catalog.formReadId,
      }),
    ).toMatchObject({ text: "committed task", exists: true });
    expect(calls.some((args) => args.includes("board"))).toBe(false);
    expect(rank).toHaveBeenCalledTimes(1);
    expect(start).not.toHaveBeenCalled();
    expect((await service.discover(project.id)).formReadId).toBeUndefined();
    expect(calls.filter((args) => args.includes("board"))).toHaveLength(1);
  },
  gitIntegrationBudget(20000),
);

it(
  "primary launch index never reuses membership after its branch tip changes",
  async () => {
    const { service, project, calls, rank, git, branch, topic } =
      await indexedPrimaryFixture();
    const catalog = await service.discover(project.id, { forLaunchForm: true });
    expect(catalog.topics.map((t) => t.branch)).toContain(branch);
    const old = (await git("rev-parse", branch)).stdout.trim();
    await git("update-ref", "refs/heads/" + branch, "HEAD", old);
    await expect(
      service.readTopicTask({
        projectId: project.id,
        formReadId: catalog.formReadId,
        branch,
        topic,
      }),
    ).rejects.toThrow(/не найдены/);
    expect(rank).toHaveBeenCalled();
    expect(calls.some((args) => args.includes("board"))).toBe(false);
  },
  gitIntegrationBudget(20000),
);

it(
  "primary launch index preserves the tool-ranked topic order, slug collisions, live working tree and remote base choices",
  async () => {
    const { service, project, repo, git, rank, calls } =
      await indexedPrimaryFixture();
    const year = String(new Date().getFullYear());
    for (const [branch, slug, y, leaf] of [
      ["case-item", "case-item", year, "todo.md"],
      ["case/item", "case-item", year, "todo.md"],
      ["another", "another", year, "nested/extension.marker"],
      ["archived", "archived", "1999", "todo.md"],
      ["only-other", "unrelated", year, "todo.md"],
    ]) {
      await git("switch", "-qc", branch, "main");
      const file = path.join(repo, ".goga/history", y, slug, leaf);
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, "topic");
      await git("add", ".goga");
      await git("commit", "-qm", "test");
    }
    await git("switch", "-q", "main");
    await git("update-ref", "refs/remotes/origin/remote-only", "HEAD");
    const own = path.join(repo, ".goga/history", year, "main");
    await mkdir(own, { recursive: true }); // empty and untracked, nevertheless an own topic
    rank.mockImplementation(async (groups) =>
      groups.map((files) =>
        files.includes("nested/extension.marker") ? 10 : files.length ? 3 : 0,
      ),
    );
    const before = await service.discover(project.id, { forLaunchForm: true });
    expect(before.topics.map((t) => [t.topic, t.branch, t.current])).toEqual([
      ["main", "main", true],
      ["case-item", "case-item", false],
      ["case-item", "case/item", false],
      ["feature-alpha", "feature/alpha", false],
      ["another", "another", false],
    ]);
    expect(before.branches).toContain("origin/remote-only");
    await rm(own, { recursive: true });
    const next = await service.discover(project.id, { forLaunchForm: true });
    expect(next.topics.map((t) => t.branch)).not.toContain("main");
    expect(rank).toHaveBeenCalledTimes(2);
    expect(calls.some((args) => args.includes("board"))).toBe(false);
  },
  gitIntegrationBudget(20000),
);

it("primary launch index delegates wrappers to their own catalog without running Python", async () => {
  const { service, project, executable, rank, calls } =
    await indexedPrimaryFixture();
  await writeFile(executable, '#!/bin/sh\nexec unknown-wrapper "$@"\n');
  const catalog = await service.discover(project.id, { forLaunchForm: true });
  expect(catalog.topics.map((t) => t.branch)).toEqual(["main"]);
  expect(calls.filter((args) => args.includes("board"))).toHaveLength(1);
  expect(rank).not.toHaveBeenCalled();
});

it("primary launch index does not hide rank/config hook errors by running the board a second time", async () => {
  const { service, project, rank, calls } = await indexedPrimaryFixture();
  rank.mockRejectedValueOnce(Error("synthetic rank failure"));
  await expect(
    service.discover(project.id, { forLaunchForm: true }),
  ).rejects.toThrow();
  expect(rank).toHaveBeenCalledTimes(1);
  expect(calls.some((args) => args.includes("board"))).toBe(false);
});

it("primary launch index cancellation does not retry the board or change the next form", async () => {
  const { service, project, rank, calls } = await indexedPrimaryFixture();
  const ctrl = new AbortController();
  const { withReadScope } = await import("../src/host/read-scope");
  rank.mockImplementationOnce(async (groups) => {
    ctrl.abort();
    return groups.map(() => 0);
  });
  await expect(
    withReadScope(ctrl.signal, () =>
      service.discover(project.id, { forLaunchForm: true }),
    ),
  ).rejects.toThrow();
  expect(calls.some((args) => args.includes("board"))).toBe(false);
  expect(
    (await service.discover(project.id, { forLaunchForm: true })).topics,
  ).toHaveLength(1);
  expect(rank).toHaveBeenCalledTimes(2);
});

it("primary launch index delegates redirected working tree metadata before calling rank", async () => {
  const { service, project, repo, home, rank, calls } =
    await indexedPrimaryFixture();
  const dir = path.join(
    repo,
    ".goga/history",
    String(new Date().getFullYear()),
  );
  await mkdir(dir, { recursive: true });
  await symlink(home, path.join(dir, "main")); // both sides private to fixture
  const d = await service.discover(project.id, { forLaunchForm: true });
  expect(d.topics.map((t) => t.branch)).toEqual(["main"]);
  expect(calls.filter((args) => args.includes("board"))).toHaveLength(1);
  expect(rank).not.toHaveBeenCalled();
});

it.each([
  ["2.1.1", true],
  ["2.1.2.dev21+gf71c19ed0", true],
  ["2.1.2.dev21+g000000000", false],
  ["2.1.2", false],
] as const)("primary launch index probes the exact Goga build before any index Git reads: %s", async (version, supported) => {
  const { service, project, calls, runner, rank, branch } = await indexedPrimaryFixture();
  const node = new NodeRunner(), commandBytes = runner.commandBytes!.bind(runner);
  const steps: string[] = [];
  vi.spyOn(runner, "commandBytes").mockImplementation(async cmd => {
    if (cmd.args.at(-1) !== "--check-version") {
      steps.push(cmd.executable === "git" ? "git" : "rank");
      return commandBytes(cmd);
    }
    steps.push("probe");
    // Execute the actual probe with synthetic distribution metadata. Importing
    // Goga in probe mode would dispatch project code too early.
    const guard = [
      "import sys, importlib.metadata",
      `importlib.metadata.version = lambda name: ${JSON.stringify(version)} if name == 'goga' else None`,
      "def no_goga(event, args):",
      "    if event == 'import' and args[0].split('.')[0] == 'goga': raise AssertionError('early import')",
      "sys.addaudithook(no_goga)",
    ].join("\n");
    return node.commandBytes({
      ...cmd, executable: "/usr/bin/python3",
      args: ["-IB", "-c", guard + "\n" + cmd.args[2], "--check-version"],
    });
  });
  try {
    const result = await service.discover(project.id, { forLaunchForm: true });
    expect(steps[0]).toBe("probe");
    expect(steps.filter(step => step === "probe")).toHaveLength(1);
    expect(result.topics.map(t => t.branch)).toEqual([supported ? branch : "main"]);
    expect(calls.filter(args => args.includes("board"))).toHaveLength(supported ? 0 : 1);
    if (!supported) expect(steps).toEqual(["probe"]); // no wasted refs or tree reads
    expect(rank).toHaveBeenCalledTimes(supported ? 1 : 0);
  } finally {
    await node.dispose();
  }
});

it("primary launch index falls back once if the provider changes between admission and ranking", async () => {
  const { service, project, rank, calls, runner } = await indexedPrimaryFixture();
  const commandBytes = runner.commandBytes!.bind(runner);
  const steps: string[] = [];
  vi.spyOn(runner, "commandBytes").mockImplementation(async cmd => {
    if (cmd.executable === "git") return commandBytes(cmd);
    if (cmd.args.at(-1) === "--check-version") {
      steps.push("probe");
      return commandBytes(cmd);
    }
    steps.push("rank");
    return {
      stdout: Buffer.alloc(0), stderr: Buffer.alloc(0),
      exitCode: 74, signal: null, processSettled: true,
    };
  });
  const result = await service.discover(project.id, { forLaunchForm: true });
  expect(steps).toEqual(["probe", "rank"]);
  expect(result.topics.map(t => t.branch)).toEqual(["main"]);
  expect(calls.filter(args => args.includes("board"))).toHaveLength(1);
  expect(rank).not.toHaveBeenCalled();
});

it("primary launch index rejects refs changing during hooked rank without dispatching the hooks twice", async () => {
  const { service, project, git, rank, calls } = await indexedPrimaryFixture();
  rank.mockImplementationOnce(async (groups) => {
    await git("branch", "side-change");
    return groups.map(() => 0);
  });
  await expect(
    service.discover(project.id, { forLaunchForm: true }),
  ).rejects.toThrow();
  expect(rank).toHaveBeenCalledTimes(1);
  expect(calls.some((args) => args.includes("board"))).toBe(false);
});

it.each([true, false])(
  "primary launch index bounds ref output and only falls back when both Git reads settled (settled=%s)",
  async (canFallback) => {
    const { ByteCommandError } = await import("../src/host/process");
    const { service, project, rank, calls, runner } =
      await indexedPrimaryFixture();
    const commandBytes = runner.commandBytes!.bind(runner);
    vi.spyOn(runner, "commandBytes").mockImplementation(async (cmd) => {
      if (cmd.executable === "git" && cmd.args[0] === "for-each-ref") {
        throw new ByteCommandError(
          "output-limit",
          true,
          Buffer.alloc(0),
          Buffer.alloc(0),
        );
      }
      if (
        !canFallback &&
        cmd.executable === "git" &&
        cmd.args[0] === "branch"
      ) {
        throw new ByteCommandError(
          "process-unsettled",
          false,
          Buffer.alloc(0),
          Buffer.alloc(0),
        );
      }
      return commandBytes(cmd);
    });
    const read = service.discover(project.id, { forLaunchForm: true });
    if (canFallback)
      expect((await read).topics.map((t) => t.branch)).toEqual(["main"]);
    else await expect(read).rejects.toThrow();
    expect(calls.filter((args) => args.includes("board"))).toHaveLength(
      canFallback ? 1 : 0,
    );
    expect(rank).not.toHaveBeenCalled();
  },
);

it("primary launch index keeps a separate project Git configuration home on the CLI path", async () => {
  const { service, project, calls, rank, repo } = await indexedPrimaryFixture();
  const settings = await service.readProjectSettings(project.id);
  await service.saveProjectSettings(project.id, {
    ...settings.value,
    env: [...settings.value.env, {key: "XDG_CONFIG_HOME", value: path.join(repo, "config-home"), secret: false, runtime: false}],
  }, settings.version);
  calls.length = 0;
  await service.discover(project.id, {forLaunchForm: true});
  expect(calls.filter(args => args.includes("board"))).toHaveLength(1);
  expect(rank).not.toHaveBeenCalled();
});

it.each(["preview", "catalog"] as const)(
  "records and admits only typed, attempt-scoped evidence for a launch form %s CLI failure",
  async (method) => {
    const journal = new DesktopDiagnosticsJournal();
    const { service, project, repo, runner } = await setup(false, undefined, journal);
    await writeFile(path.join(repo, ".goga/workflows/review.yml"), "extend: -\n  update-docs:\n    title: Update documentation\n");
    await writeFile(path.join(repo, ".goga/profiles/goga.yml"), "{}");
    const run = runner.command.bind(runner);
    const raw = [
      "unknown stage outside the diagnostic byte budget",
      "я".repeat(8_192),
      ...(method === "preview" ? ["invalid YAML while parsing /private/fixture-secret.yml at line 123, column 987"] : []),
      "TOKEN=synthetic-secret-do-not-persist",
    ].join("\n");
    const request = { projectId: project.id, pipeline: "review", workflow:"auto", profile:"goga", skips:[] };
    const exitCode = method === "preview" ? 1 : 17;
    const actualCommands: string[][] = [];
    runner.command = (exe, args, cwd, env, stdin) => {
      if (exe === "fake" && args[0] === "pipeline" && args.includes("--info") &&
          (method === "catalog" ? args.includes("--list") : args.includes("review"))) {
        actualCommands.push([...args]);
        throw new CommandExitError("Synthetic", exitCode, "invalid YAML stdout-canary-do-not-persist", raw);
      }
      if (exe === "fake" && args[0] === "pipeline" && args[1] === "neighbor" && args.includes("--info"))
        throw new CommandExitError("Synthetic neighboring failure", 29, "", "unrecognized error with private text");
      return run(exe, args, cwd, env, stdin);
    };
    const result = await (method === "preview" ? service.preview(request)
      : service.discover(project.id, { forLaunchForm:true })).catch((error: unknown) => error);
    expect(result).toMatchObject({ scope: project.id, diagnosticRef: { operationKey: "run.pipeline.prepare" } });
    const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
    const { attemptId, errorRef: ref } = (result as PipelineLaunchDiagnosticError).diagnosticRef;
    const focused = journal.read(owner, { view: "focused" }, ref);
    expect(focused).toMatchObject({
      status:"ok", entries:[{attemptId,kind:"error",operationKey:"run.pipeline.prepare",origin:"background",phase:"prepare",errorCode:"command-failed",outcome:"failed",
        pipelinePreparation: {check:method === "preview" ? "composition" : "catalog", result:"exited",exitCode,
          ...(method === "preview" && {reportedReason:"invalid_yaml"})},
      }],
    });
    if (focused.status === "ok" && focused.entries[0]?.kind === "error") {
      expect(focused.entries[0].pipelinePreparation).toEqual(method === "preview"
        ? {check:"composition",result:"exited",exitCode,reportedReason:"invalid_yaml"}
        : {check:"catalog",result:"exited",exitCode});
    }
    expect(actualCommands).toEqual([method === "preview"
      ? ["pipeline", "review", "--profile", "goga", "--info"]
      : ["pipeline", "--list", "--info"]]);
    expect(focused).toMatchObject({ entries:[{
      invocation: { kind:"command", program:"goga", args:actualCommands[0] },
    }] });
    expect(JSON.stringify(focused)).not.toMatch(/synthetic-secret|stdout-canary|fixture-secret|unknown stage|я|"line"|"column"|"redacted"/);
    expect(await service.verifyDesktopFailure(project.id, ref)).toBe(method === "preview");
    if (method === "preview") {
      const newer = await service.preview({...request, pipeline:"neighbor", profile:""}).catch((error: unknown) => error);
      expect(newer).toBeInstanceOf(PipelineLaunchDiagnosticError);
      const { errorRef: newerRef } = (newer as PipelineLaunchDiagnosticError).diagnosticRef;
      expect(newerRef).not.toBe(ref);
      expect(journal.read(owner, {view:"focused"}, newerRef)).toMatchObject({status:"ok", entries:[{
        invocation:{args:["pipeline","neighbor","--info"]},
        pipelinePreparation:{check:"composition",result:"exited",exitCode:29},
      }]});
      expect(await service.verifyDesktopFailure(project.id, newerRef)).toBe(false);
      expect(await service.verifyDesktopFailure(project.id, ref)).toBe(true);
      expect(journal.read(owner, {view:"focused"}, ref)).toEqual(focused);
    }
    expect(service.runs()).toEqual([]);
  },
);


it("masks unsafe preparation operands and bounds the actual argv without changing the command", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project, repo, runner } = await setup(false, undefined, journal);
  const secret = "fixture-private-profile-operand";
  const token = "ghp_fixturecredentialcanary0123456789";
  const settings = await service.readProjectSettings(project.id);
  await service.saveProjectSettings(project.id, {
    ...settings.value,
    env:[...settings.value.env,{key:"PRIVATE_FIXTURE",value:secret,secret:true,runtime:false}],
  }, settings.version);
  await writeFile(path.join(repo, `.goga/profiles/${secret}.yml`), "{}");
  const skips = [token, ...Array.from({length:18}, (_, i) => `safe-${i}`)];
  const calls: string[][] = [];
  const run = runner.command.bind(runner);
  runner.command = (exe,args,cwd,env,stdin) => {
    if (exe === "fake" && args[0] === "pipeline" && args.includes("--info")) {
      calls.push([...args]);
      throw new CommandExitError("Synthetic", 17);
    }
    return run(exe,args,cwd,env,stdin);
  };
  const error = await service.preview({projectId:project.id,pipeline:"обзор",workflow:"file:build",
    profile:secret,skips}).catch((err: unknown) => err) as PipelineLaunchDiagnosticError;
  const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
  const prefix = ["pipeline", "обзор", "--workflow", "build", "--profile", secret];
  const actual = [...prefix, ...skips.flatMap(skip => ["--skip", skip]), "--info"];
  expect(calls).toEqual([actual]);
  const focused = journal.read(owner,{view:"focused"},error.diagnosticRef.errorRef);
  expect(focused).toMatchObject({ entries:[{ invocation:{kind:"command",program:"goga",redacted:true,
    args:["pipeline", "[redacted]", "--workflow", "build", "--profile", "[redacted]", "--skip", "[redacted]",
      ...skips.slice(1,8).flatMap(skip => ["--skip",skip]), "--info"],
  }}] });
  expect(JSON.stringify(focused)).not.toContain(secret);
  expect(JSON.stringify(focused)).not.toContain(token);
});

it("reports the actual preparation argv when successful execution returned an invalid stage card", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project, runner } = await setup(false, undefined, journal);
  const run = runner.command.bind(runner);
  runner.command = async (exe,args,cwd,env,stdin) => {
    if (exe === "fake" && args[0] === "pipeline" && args.includes("--info"))
      return {stdout:"* duplicated-output-canary:\n* duplicated-output-canary:\n",stderr:"never-a-command"};
    return run(exe,args,cwd,env,stdin);
  };
  const error = await service.preview({projectId:project.id,pipeline:"build",workflow:"none",
    profile:"local",skips:[]}).catch((err: unknown) => err) as PipelineLaunchDiagnosticError;
  const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
  const focused = journal.read(owner,{view:"focused"},error.diagnosticRef.errorRef);
  expect(focused).toMatchObject({entries:[{
    pipelinePreparation:{check:"composition",result:"invalid-output"},
    invocation:{kind:"command",program:"goga",args:["pipeline","build","--no-workflow","--profile","local","--info"]},
  }]});
  expect(JSON.stringify(focused)).not.toMatch(/duplicated-output-canary|never-a-command/);
});

it("does not journal a missing profile or a cancelled physical pipeline info read", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const { service, project, runner } = await setup(false, undefined, journal);
  const request = { projectId: project.id, pipeline:"build", workflow:"auto", profile:"missing", skips:[] };
  const owner = desktopDiagnosticOwner(project.id, await service.assistantOwner(project.id));
  const validate = await service.preview(request).catch((error: unknown) => error);
  expect(validate).toBeInstanceOf(Error);
  expect(validate).not.toBeInstanceOf(PipelineLaunchDiagnosticError);
  const cancel = new AbortController();
  const run = runner.command.bind(runner);
  runner.command = (exe,args,cwd,env,stdin) => {
    if (exe === "fake" && args[0] === "pipeline" && args.includes("--info")) {
      cancel.abort();
      throw new CommandExitError("Cancelled", 1);
    }
    return run(exe,args,cwd,env,stdin);
  };
  const aborted = await withReadScope(cancel.signal, () => service.preview({...request,profile:"local"}))
    .catch((error: unknown) => error);
  expect(aborted).toBeInstanceOf(Error);
  expect(aborted).not.toBeInstanceOf(PipelineLaunchDiagnosticError);
  expect(journal.read(owner,{view:"recent",operation:"run.pipeline.prepare"}))
    .toEqual({status:"ok",entries:[]});
});
