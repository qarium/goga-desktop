// Test the packaged app with its actual pinned ACP/CLI. No real profile, credentials or external model.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import {
  chmod,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  realpath,
} from "node:fs/promises";
import path from "node:path";
import { isolatedEnvironment } from "./packaged-app-smoke.mjs";
import { runSmokeCommand } from "./smoke-command.mjs";

export async function qualifyClaudeModelFixture(script, scenario) {
  const [appArg, runtimeArg, mode, ...rest] = process.argv.slice(2);
  if (
    !appArg ||
    !runtimeArg ||
    (mode && mode !== "--owned") ||
    rest.length !== (mode ? 1 : 0)
  )
    throw Error(
      "Usage: node " +
        path.basename(script) +
        " APP VERIFIED_CLAUDE_RUNTIME_DIRECTORY",
    );
  const bundle = await realpath(appArg),
    source = await realpath(runtimeArg);
  assert.equal(process.platform, "darwin");
  assert.equal(process.arch, "arm64");
  const executable = path.join(bundle, "Contents/MacOS/Goga Desktop");
  if (!mode) {
    const root = await mkdtemp("/private/tmp/goga-claude-packaged-contract-");
    try {
      for (const dir of ["app-home", "app-data", "app-tmp"])
        await mkdir(path.join(root, dir), { mode: 0o700 });
      const result = await runSmokeCommand(
        executable,
        [script, bundle, source, "--owned", root],
        {
          cwd: root,
          env: { ...isolatedEnvironment(root), ELECTRON_RUN_AS_NODE: "1" },
          timeout: 240000,
          maxBuffer: 24000,
          onStderr: (chunk) => process.stderr.write(chunk),
        },
      );
      process.stdout.write(result.stdout);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  } else {
    const root = await realpath(rest[0]);
    assert.match(
      root,
      /^\/private\/tmp\/goga-claude-packaged-contract-[A-Za-z0-9]{6}$/,
    );
    const home = path.join(root, "app-home"),
      userData = path.join(root, "app-data"),
      privateRuntimeRoot = path.join(userData, "assistant-private-runtimes");
    assert.equal(process.env.HOME, home);
    assert.equal(await realpath(process.execPath), executable);
    const resourcesPath = path.join(bundle, "Contents/Resources"),
      appPath = path.join(resourcesPath, "app.asar");
    const {
      createDesktopAssistant,
      HostService,
      DesktopStateStore,
      createPrivateClaudeInstaller,
    } = createRequire(import.meta.url)(
      path.join(appPath, "dist-electron/claude-contract-host.cjs"),
    );
    const pin = JSON.parse(
      await readFile(
        new URL(
          "../resources/assistant/distributions/private-claude-standalone.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const slot = path.join(privateRuntimeRoot, pin.id);
    await mkdir(slot, { recursive: true, mode: 0o700 });
    for (const { name } of pin.files) {
      await copyFile(path.join(source, name), path.join(slot, name));
      await chmod(path.join(slot, name), 0o500);
    }
    const installer = createPrivateClaudeInstaller(privateRuntimeRoot);
    try {
      assert.equal((await installer.status()).state, "installed");
    } finally {
      await installer.close();
    }
    const scope = "long-context-test",
      project = path.join(root, "project");
    await mkdir(project, { mode: 0o700 });
    assert.equal(
      spawnSync("/usr/bin/git", ["init", "-q", "-b", "main", project]).status,
      0,
    );
    await new DesktopStateStore(home, userData).addProject({
      id: scope,
      name: "Fixture",
      path: project,
    });
    const service = new HostService({ home, dataDir: userData });
    try {
      return await scenario({
        root,
        home,
        userData,
        service,
        resourcesPath,
        appPath,
        executable,
        privateRuntimeRoot,
        scope,
        project,
        createDesktopAssistant,
        entry: path.join(slot, "claude-agent-acp"),
      });
    } finally {
      await service.dispose();
    }
  }
}
