import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { describe, expect, it, vi } from "vitest";
import { bindOpenCodeContext } from "../src/host/assistant/opencode-topic";
import { CloneStore, managedCloneLocation } from "../src/host/clone-store";
import { DesktopStateStore } from "../src/host/desktop-state";
import { HostService } from "../src/host/service";
import { worktreeContextRef, type WorktreeRecord } from "../src/shared/worktrees";

const run = promisify(execFile);
const active = () => new AbortController().signal;
const marker = "synthetic-marked-secret-violet";

async function fixture<T>(fn: (f: Awaited<ReturnType<typeof setup>>) => Promise<T>) {
  const temp = await realpath(await mkdtemp(path.join(os.tmpdir(), "goga-project-shell-")));
  try {
    const f = await setup(temp);
    try { return await fn(f); } finally { await f.service.dispose(); }
  } finally { await rm(temp, { recursive: true, force: true }); }
}

async function setup(temp: string) {
  const home = path.join(temp, "home"), dataDir = path.join(home, "data");
  const primary = path.join(temp, "project"), git = path.join(primary, ".git");
  await mkdir(home);
  await mkdir(git, { recursive: true });
  const store = new DesktopStateStore(home, dataDir);
  const project = await store.addProject({ id: "project", name: "Project", path: primary });
  const identity = { projectId: project.id, year: "2026", topic: "check", branch: "topic-check" };
  const workspace = managedCloneLocation(home, project, git, identity);
  const record: WorktreeRecord = {
    ...identity, ...workspace, revision: randomUUID(), gitCommonDir: path.join(workspace.path, ".git"),
    projectPath: project.path, sourceCommonDir: git, storageKind: "clone", ownership: "managed", state: "ready",
  };
  const clones = new CloneStore(home);
  await clones.reserve(record);
  await mkdir(record.gitCommonDir);
  await clones.claimGit(record);
  const fakeBin = path.join(temp, "login-bin");
  await mkdir(fakeBin);
  const shellPath = vi.fn(async () => fakeBin);
  const service = new HostService({ home, dataDir, shellPath, goga: "configured-goga" });
  return { service, store, project, home, primary, topic: record.path, ref: worktreeContextRef(record), record, clones, shellPath, fakeBin };
}

async function writeFakeGoga(bin: string, tag: string, mode = 0o700) {
  await writeFile(bin, `#!/bin/sh
[ "$1 $2 $3" = "pipeline fixture --info" ] || exit 2
[ "$NON_OBVIOUS_MARKER" = '${marker}' ] || exit 3
printf '%s %s %s %s\\n' '${tag}' "$PROJECT_COLOR" "$PWD" "$HOME"
`, { mode });
}

describe("OpenCode's direct project shell snapshot", () => {
  it("binds the effective executable and shell environment to each real project/topic directory", () =>
    fixture(async f => {
      const version = (await f.store.read(f.project.id)).version;
      await f.store.save(f.project.id, { executable: "goga", profile: "", env: [
        { key: "PATH", value: "local bin:/usr/bin:/bin", secret: false, runtime: false },
        { key: "PROJECT_COLOR", value: "indigo", secret: false, runtime: false },
        { key: "NON_OBVIOUS_MARKER", value: marker, secret: true, runtime: true },
        { key: "GD_GOGA_BIN", value: "/impersonated", secret: false, runtime: false },
        { key: "GD_RESERVED", value: "not exposed", secret: false, runtime: false },
      ] }, version);
      await writeFakeGoga(path.join(f.fakeBin, "configured-goga"), "incorrect-login-path");
      const scopeList = [f.project.id, f.ref] as const;
      for (const [index, cwd] of [f.primary, f.topic].entries()) {
        const scope = scopeList[index];
        const dir = path.join(cwd, "local bin");
        await mkdir(dir);
        const executable = path.join(dir, "configured-goga");
        await writeFakeGoga(path.join(dir, "target tool"), "stage-" + index);
        await symlink("target tool", executable);
        const bound = await bindOpenCodeContext(f.service, scope);
        const shell = await f.service.assistantProjectShell(scope, bound.owner, bound.workdir, active());
        expect(shell).toEqual({ env: {
          HOME: f.home, PATH: "local bin:/usr/bin:/bin", PROJECT_COLOR: "indigo", NON_OBVIOUS_MARKER: marker, GD_GOGA_BIN: executable,
        }, secrets: [marker] });
        expect(bound.workdir.path).toBe(cwd);
        const result = await run("/bin/bash", ["-c", '"$GD_GOGA_BIN" pipeline fixture --info'], { cwd, env: shell.env });
        expect(result.stdout.trim()).toBe(`stage-${index} indigo ${cwd} ${f.home}`);
        expect(result.stderr).toBe("");
      }
      expect(f.shellPath).not.toHaveBeenCalled();
    }));

  it("does not fall back to a different program if the configured one is missing or is not executable", () =>
    fixture(async f => {
      await writeFakeGoga(path.join(f.fakeBin, "goga"), "incorrect");
      const notExecutable = path.join(f.fakeBin, "not executable");
      await writeFakeGoga(notExecutable, "incorrect", 0o600);
      const bound = await bindOpenCodeContext(f.service, f.project.id);
      for (const executable of ["missing-configured", notExecutable, f.fakeBin]) {
        const version = (await f.store.read(f.project.id)).version;
        await f.store.save(f.project.id, { executable, profile: "", env: [
          { key: "PROJECT_COLOR", value: "plum", secret: false, runtime: false },
        ] }, version);
        const shell = await f.service.assistantProjectShell(f.project.id, bound.owner, bound.workdir, active());
        expect(shell).toEqual({ env: { HOME: f.home, PATH: f.fakeBin, PROJECT_COLOR: "plum" }, secrets: [] });
      }
    }));

  it("reads only marked values for a bound project or topic without resolving launch PATH", () =>
    fixture(async f => {
      const version = (await f.store.read(f.project.id)).version;
      const rows = [
        { key: "MARKED", value: marker, secret: true, runtime: false },
        { key: "ALSO_MARKED", value: marker, secret: true, runtime: true },
        { key: "PASSWORD_POLICY", value: "public-form", secret: false, runtime: true },
        { key: "GD_RESERVED", value: "synthetic-filtered-secret", secret: true, runtime: false },
        { key: "EMPTY_MARKED", value: "", secret: true, runtime: true },
      ];
      await f.store.save(f.project.id, { executable: "missing", profile: "", env: rows }, version);
      for (const scope of [f.project.id, f.ref]) {
        const bound = await bindOpenCodeContext(f.service, scope);
        await expect(f.service.assistantProjectSecretValues(scope, bound.owner, bound.workdir, active()))
          .resolves.toEqual([marker, "synthetic-filtered-secret"]);
        await expect(f.service.assistantProjectSecretValues(scope, "wrong owner", bound.workdir, active()))
          .rejects.toThrow();
        await expect(f.service.assistantProjectSecretValues(scope, bound.owner, {
          ...bound.workdir, ino: bound.workdir.ino + 1n,
        }, active())).rejects.toThrow();
      }
      expect(f.shellPath).not.toHaveBeenCalled();
      const bound = await bindOpenCodeContext(f.service, f.ref);
      const shell = await f.service.assistantProjectShell(f.ref, bound.owner, bound.workdir, active());
      expect(shell.env).toMatchObject({ PASSWORD_POLICY: "public-form", MARKED: marker });
      expect(shell.env).not.toHaveProperty("GD_RESERVED");
      expect(shell.secrets).toEqual([marker]);
    }));

  it("rejects a snapshot when launch settings change during PATH resolution", () => fixture(async f => {
    let markStarted!: () => void;
    let finishPath!: (path: string) => void;
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    const waiting = new Promise<string>(resolve => { finishPath = resolve; });
    f.shellPath.mockImplementationOnce(() => { markStarted(); return waiting; });
    const bound = await bindOpenCodeContext(f.service, f.project.id);
    const pending = f.service.assistantProjectShell(f.project.id, bound.owner, bound.workdir, active());
    const stale = expect(pending).rejects.toThrow();
    try {
      await started;
      const version = (await f.store.read(f.project.id)).version;
      await f.store.save(f.project.id, { executable: "missing", profile: "", env: [] }, version);
    } finally { finishPath(f.fakeBin); }
    await stale;
  }));

  it("does not resolve a stale topic owner to the original project", () => fixture(async f => {
    const bound = await bindOpenCodeContext(f.service, f.ref);
    await f.clones.update({ ...f.record, revision: randomUUID(), state: "conflict" }, f.record.revision);
    await expect(f.service.assistantProjectShell(f.ref, bound.owner, bound.workdir, active())).rejects.toThrow();
    expect(f.shellPath).not.toHaveBeenCalled();
  }));
});
