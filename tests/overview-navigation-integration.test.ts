import { afterEach, expect, it, vi } from "vitest";
import {
  parseNavigationLanguage,
  NavigationBindings,
} from "../src/host/navigation/bindings";
import {
  navDocumentSchema,
  navLeaseSchema,
  navPointSchema,
} from "../src/shared/overview-navigation";
import { registerIPC } from "../src/main/ipc";
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
const temp: string[] = [];
afterEach(async () => {
  for (const p of temp.splice(0)) await rm(p, { recursive: true, force: true });
});
it("accepts only configured Goga keys; does not detect English, extensions or arbitrary stdout", () => {
  expect(parseNavigationLanguage("# language\n golang\n")).toBe("golang");
  expect(parseNavigationLanguage("python\n")).toBe("python");
  for (const raw of [
    "# language\nGo",
    "typescript",
    "null",
    "# language\ncpp",
    "# language\npython\nkotlin",
    ".kt",
  ])
    expect(parseNavigationLanguage(raw)).toBeNull();
});
it("does not admit path traversal, non-scalar ids, or invalid line and character values over IPC", () => {
  expect(navPointSchema.safeParse({ line: -1, character: 0 }).success).toBe(
    false,
  );
  expect(
    navDocumentSchema.safeParse({
      path: "../other.ts",
      version: 1,
      text: "",
      languageId: "typescript",
    }).success,
  ).toBe(false);
  expect(navLeaseSchema.safeParse("../../hello").success).toBe(false);
  const handlers = new Map<string, Function>();
  const service = {
    startOverviewNavigation: vi.fn(),
    stopOverviewNavigation: vi.fn(),
    overviewDefinition: vi.fn(),
  };
  registerIPC(
    { handle: (k: string, f: Function) => handlers.set(k, f) } as any,
    {
      service,
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
    } as any,
  );
  const evt = {
      sender: { id: 1 },
      senderFrame: { url: "file:///app/index.html", parent: null },
    },
    lease = randomUUID();
  const start = handlers.get("goga:start-overview-navigation")!,
    definition = handlers.get("goga:overview-definition")!;
  expect(() => start({ ...evt, sender: { id: 7 } }, "p", lease)).toThrow();
  expect(() =>
    definition(evt, "p", lease, [], "../escape", { line: 0, character: 0 }),
  ).toThrow();
  start(evt, "p", lease);
  expect(service.startOverviewNavigation).toHaveBeenCalledWith("p", lease);
});
it("coalesces config reads; rejects other owners and invalidates on config and settings changes", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "goga-navigation-bind-"));
  temp.push(root);
  await mkdir(path.join(root, ".goga"));
  const config = path.join(root, ".goga/config.yml");
  await writeFile(config, "language: python\n");
  const ctrl = {
    activate: vi.fn(async (_id: string, resolve: () => Promise<any>) => {
      await resolve();
    }),
    release: vi.fn(async () => {}),
    dispose: vi.fn(async () => {}),
    definition: vi.fn(async () => ({
      kind: "missing" as const,
      reason: "no-definition",
    })),
  };
  const bind = new NavigationBindings(ctrl);
  let settingsVersion = "v1";
  const read = vi.fn(async () => "python"),
    launch = vi.fn(async () => ({
      command: "test",
      args: [],
      env: {},
      root,
      language: "python" as const,
    }));
  const probe = async () => ({ root, settingsVersion, read, launch });
  const lease = randomUUID(),
    doc = { path: "x.py", version: 0, text: "", languageId: "python" };
  await Promise.all([
    bind.start("owner-a", lease, probe),
    bind.start("owner-a", lease, probe),
  ]);
  expect(read).toHaveBeenCalledTimes(1);
  expect(
    (
      await bind.definition("other", lease, probe, [doc], doc.path, {
        line: 0,
        character: 0,
      })
    ).kind,
  ).toBe("stale");
  expect(ctrl.definition).not.toHaveBeenCalled();
  await bind.definition("owner-a", lease, probe, [doc], doc.path, {
    line: 0,
    character: 0,
  });
  expect(read).toHaveBeenCalledTimes(1);
  settingsVersion = "v2";
  await bind.definition("owner-a", lease, probe, [doc], doc.path, {
    line: 0,
    character: 0,
  });
  expect(read).toHaveBeenCalledTimes(2);
  await writeFile(config, "language: javascript\n");
  await bind.definition("owner-a", lease, probe, [doc], doc.path, {
    line: 0,
    character: 0,
  });
  expect(read).toHaveBeenCalledTimes(3);
  await bind.stop(lease);
  expect(
    (
      await bind.definition("owner-a", lease, probe, [doc], doc.path, {
        line: 0,
        character: 0,
      })
    ).kind,
  ).toBe("stale");
});
it("uses the actual registered project's Goga command and working directory for language lookup, only on demand", async () => {
  const { HostService } = await import("../src/host/service");
  const { DesktopStateStore } = await import("../src/host/desktop-state");
  const dir = await realpath(
    await mkdtemp(path.join(tmpdir(), "goga-nav-project-")),
  );
  temp.push(dir);
  const home = path.join(dir, "home"),
    project = path.join(dir, "project"),
    dataDir = path.join(dir, "data");
  await Promise.all([mkdir(home), mkdir(project)]);
  const store = new DesktopStateStore(home, dataDir);
  await store.addProject({ id: "p", name: "synthetic", path: project });
  const settings = await store.read("p");
  const executable = path.join(dir, "configured-goga");
  await store.save(
    "p",
    {
      ...settings.value,
      executable,
      env: [
        {
          key: "NAV_FIXTURE",
          value: "isolated",
          runtime: false,
          secret: false,
        },
      ],
    },
    settings.version,
  );
  const command = vi.fn(
    async (
      _exe: string,
      _args: string[],
      _root: string,
      _env: NodeJS.ProcessEnv,
    ) => ({ stdout: "# language\npython\n", stderr: "separate diagnostic" }),
  );
  const host = new HostService({
    home,
    dataDir,
    runner: { command, start: vi.fn(), kill: vi.fn() } as any,
    navigationResources: path.join(dir, "empty-bundle"),
  });
  try {
    expect(command).not.toHaveBeenCalled();
    const lease = randomUUID();
    expect(await host.startOverviewNavigation("p", lease)).toEqual({
      kind: "unavailable",
      reason: "server-unavailable",
    });
    expect(command).toHaveBeenCalledTimes(1);
    expect(command.mock.calls[0].slice(0, 3)).toEqual([
      executable,
      ["config", "language"],
      project,
    ]);
    expect(command.mock.calls[0][3]).toMatchObject({ NAV_FIXTURE: "isolated" });
    await host.stopOverviewNavigation(lease);
    expect(
      (
        await host.overviewDefinition("p", lease, [], "x.py", {
          line: 0,
          character: 0,
        })
      ).kind,
    ).toBe("stale");
    expect(command).toHaveBeenCalledTimes(1);
  } finally {
    await host.dispose();
  }
});
it("requires the project Go toolchain on its own PATH rather than reporting a missing definition", async () => {
  const { bundledNavigationLaunch } =
    await import("../src/host/navigation/assets");
  const dir = await mkdtemp(path.join(tmpdir(), "goga-nav-prerequisites-"));
  temp.push(dir);
  await mkdir(path.join(dir, "golang"));
  await writeFile(path.join(dir, "golang/gopls"), "", { mode: 0o700 });
  expect(
    await bundledNavigationLaunch(dir, dir, "golang", { PATH: dir }).then(
      () => "available",
      (e) => e.reason,
    ),
  ).toBe("toolchain-unavailable");
});
async function goPrerequisites() {
  const { bundledNavigationLaunch } =
    await import("../src/host/navigation/assets");
  const dir = await realpath(
    await mkdtemp(path.join(tmpdir(), "goga-go-launch-")),
  );
  temp.push(dir);
  const root = path.join(dir, "project"),
    sdk = path.join(dir, "SDK with spaces"),
    bin = path.join(sdk, "bin");
  for (const sub of [root, bin, path.join(dir, "golang")])
    await mkdir(sub, { recursive: true });
  await writeFile(path.join(dir, "golang", "gopls"), "", { mode: 0o700 });
  await writeFile(path.join(bin, "go"), "", { mode: 0o700 });
  return {
    dir,
    root,
    sdk,
    bin,
    launch: (env: NodeJS.ProcessEnv) =>
      bundledNavigationLaunch(dir, root, "golang", env),
  };
}
it("uses the configured Go SDK binary even when the GUI PATH omits it", async () => {
  const { launch, sdk, bin, dir } = await goPrerequisites();
  const result = await launch({ GOROOT: sdk, PATH: "/usr/bin:/bin" });
  expect(result.env.PATH).toBe([bin, "/usr/bin", "/bin"].join(path.delimiter));
  expect(result.command).toBe(path.join(dir, "golang", "gopls"));
  expect(result.env.GOPROXY).toBe("off");
});
it("does not mix an invalid explicit Go SDK with the binary from a different SDK", async () => {
  const { launch, dir, bin } = await goPrerequisites();
  for (const invalid of [path.join(dir, "missing"), "relative"])
    await expect(launch({ GOROOT: invalid, PATH: bin })).rejects.toMatchObject({
      reason: "toolchain-unavailable",
    });
});
it("passes the selected in-project Go workspace and explicit off/auto modes", async () => {
  const { launch, root, bin } = await goPrerequisites();
  const work = path.join(root, "local.work");
  await writeFile(work, "go 1.23\nuse ./app\n");
  for (const selected of [work, "off", "auto"])
    expect((await launch({ PATH: bin, GOWORK: selected })).env.GOWORK).toBe(
      selected,
    );
});
it("never uses a workspace override from another copy or one reached by a symlink", async () => {
  const { launch, root, dir, bin } = await goPrerequisites();
  const external = path.join(dir, "sibling.work"),
    link = path.join(root, "alias.work");
  await writeFile(external, "go 1.23\nuse ./sibling\n");
  await symlink(external, link);
  for (const selected of [
    external,
    link,
    "relative.work",
    path.join(root, "missing.work"),
  ])
    await expect(launch({ PATH: bin, GOWORK: selected })).rejects.toMatchObject(
      {
        reason: "go-workspace-unavailable",
      },
    );
});
it("starts the semantic TypeScript service immediately for correct definitions on the first F12", async () => {
  const { bundledNavigationLaunch } =
    await import("../src/host/navigation/assets");
  const dir = await mkdtemp(path.join(tmpdir(), "goga-nav-typescript-"));
  temp.push(dir);
  for (const suffix of [
    "typescript-language-server/lib/cli.mjs",
    "typescript/lib/tsserver.js",
  ]) {
    const file = path.join(dir, "javascript", suffix);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, "");
  }
  const launch = await bundledNavigationLaunch(dir, dir, "javascript", {});
  expect(launch.initializationOptions?.tsserver).toMatchObject({
    useSyntaxServer: "never",
  });
  expect(launch.env.ELECTRON_RUN_AS_NODE).toBe("1");
});
it("distinguishes a missing SwiftPM index from a symbol not found in a prepared package", async () => {
  const { swiftIndexMissing } =
    await import("../src/host/navigation/swift-toolchain");
  const root = await mkdtemp(path.join(tmpdir(), "goga-nav-index-"));
  temp.push(root);
  expect(await swiftIndexMissing(root)).toBe(false);
  await writeFile(
    path.join(root, "Package.swift"),
    "// swift-tools-version:5.9\n",
  );
  expect(await swiftIndexMissing(root)).toBe(true);
  const units = path.join(
    root,
    ".build/arm64-apple-macosx/debug/index/store/v5/units",
  );
  await mkdir(units, { recursive: true });
  expect(await swiftIndexMissing(root)).toBe(true);
  await writeFile(path.join(units, "Caller.o-index-unit"), "index-data");
  expect(await swiftIndexMissing(root)).toBe(false);
});
it("gives Kotlin only its selected source set and a private, lease-owned model cache", async () => {
  const { KotlinVisits } = await import("../src/host/navigation/kotlin-visits");
  const { stat } = await import("node:fs/promises");
  const root = await realpath(
    await mkdtemp(path.join(tmpdir(), "goga-kt-visit-test-")),
  );
  temp.push(root);
  const assets = path.join(root, "assets", "kotlin");
  await mkdir(path.join(assets, "server", "bin"), { recursive: true });
  await writeFile(
    path.join(assets, "server", "bin", "kotlin-language-server"),
    "#!/bin/sh\n",
    { mode: 0o700 },
  );
  const cachePaths = new Set<string>();
  const model = vi.fn(
    async (params: { cache: string; env: NodeJS.ProcessEnv }) => {
      expect(params.env.GRADLE_RO_DEP_CACHE).toBe("/test/cache");
      expect("PRIVATE_EXAMPLE" in params.env).toBe(false);
      cachePaths.add(params.cache);
      return {
        key: "lib/main",
        javaHome: "/test/jdk",
        sandboxProfile: "(version 1)",
        environment: { HOME: params.cache },
        documentVisible: (p: string) => p.startsWith("lib/"),
      };
    },
  );
  const runtime = new KotlinVisits(path.dirname(assets), model);
  const env = {
    PRIVATE_EXAMPLE: "never pass",
    GRADLE_RO_DEP_CACHE: "/test/cache",
    PATH: "/usr/bin",
  };
  const signal = new AbortController().signal;
  for (const lease of ["first", "first", "second"]) {
    const scope = await runtime.resolve(
      lease,
      root,
      "lib/source.kt",
      env,
      signal,
    );
    const launch = await scope.launch();
    expect(launch.command).toBe("/usr/bin/sandbox-exec");
    expect(launch.documentVisible("unrelated/source.kt")).toBe(false);
    expect(scope.key).toBe("lib/main");
  }
  expect(cachePaths.size).toBe(2);
  await runtime.release("first");
  const [one, two] = [...cachePaths];
  expect(await stat(one).catch(() => null)).toBe(null);
  expect((await stat(two)).isDirectory()).toBe(true);
  await runtime.release("second");
  expect(await stat(two).catch(() => null)).toBe(null);
});
