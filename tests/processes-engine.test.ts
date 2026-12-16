import { beforeEach, afterEach, describe, it, expect } from "vitest";
import {
  mkdtemp,
  mkdir,
  realpath,
  rm,
  writeFile,
  symlink,
  access,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  runProcessPreview,
  processEngineVersion,
  listProcessSources,
  readProcessSource,
} from "../src/host/processes-preview";
describe("Processes sources and preview capabilities", () => {
  let temp: string, root: string, home: string;
  beforeEach(async () => {
    temp = await mkdtemp(
      path.join(await realpath(tmpdir()), "goga-processes-engine-"),
    );
    root = path.join(temp, "scope");
    home = path.join(temp, "home");
    for (const r of [root, home])
      for (const k of ["pipelines", "workflows", "profiles"])
        await mkdir(path.join(r, ".goga", k), { recursive: true });
  });
  afterEach(async () => {
    await rm(temp, { recursive: true, force: true });
  });
  it("resolves the library, keeps same-named files distinct, uses id as primary and labels titles from YAML", async () => {
    const name = "namespaced:review";
    for (const [r, title] of [
      [home, "Home title"],
      [root, "Project title"],
    ])
      await writeFile(
        path.join(r, ".goga/pipelines", name + ".yml"),
        "name: " +
          title +
          "\ndescription: test\n---\n- name: build\n  prompt: text\n",
      );
    await writeFile(
      path.join(root, ".goga/pipelines", "bad.yml"),
      "name: [broken\n---\n",
    );
    await writeFile(
      path.join(home, ".goga/workflows", "unowned.yml"),
      "prompt: unused\n",
    );
    const { pipelines, workflows } = await listProcessSources({ root, home });
    expect(
      pipelines
        .filter((p) => p.name === name)
        .map((p) => [p.origin, p.title, p.editable]),
    ).toEqual([
      ["project", "Project title", true],
      ["home", "Home title", false],
    ]);
    expect(pipelines.find((p) => p.name === "bad")).toBeDefined();
    expect(workflows).toHaveLength(0);
    expect(
      (
        await readProcessSource(
          { root, home },
          { kind: "pipeline", origin: "home", name },
        )
      ).text,
    ).toContain("Home title");
  });
  it("rejects noncatalog paths and does not follow a profile link outside its owning root", async () => {
    expect(() =>
      readProcessSource(
        { root, home },
        { kind: "profile", origin: "project", name: "../../elsewhere" },
      ),
    ).toThrow();
    const secret = path.join(temp, "sentinel");
    await writeFile(secret, "private: true");
    await symlink(secret, path.join(home, ".goga/profiles", "user.yml"));
    await expect(
      readProcessSource(
        { root, home },
        { kind: "profile", origin: "home", name: "user" },
      ),
    ).rejects.toThrow();
    expect(() =>
      readProcessSource(
        { root, home },
        { kind: "workflow", origin: "home", name: "workflow" },
      ),
    ).toThrow();
  });
  it("never launches a wrapper to discover its version and keeps a version mismatch honest", async () => {
    const marker = path.join(temp, "must-not-exist"),
      bin = path.join(temp, "goga");
    await writeFile(bin, '#!/bin/sh\ntouch "' + marker + '"\n', {
      mode: 0o755,
    });
    const ctx = { root, home, gogaBin: bin };
    expect(await processEngineVersion(ctx)).toBeNull();
    const unresolved = await runProcessPreview(ctx, {
      pipeline: "sample",
      workflow: null,
      profile: null,
    });
    expect(unresolved).toMatchObject({
      status: "unavailable",
      diagnostic: { phase: "runtime" },
      stages: [],
    });
    await expect(access(marker)).rejects.toThrow();
    const fake = path.join(temp, "installed");
    const lib = path.join(
      fake,
      "lib",
      "python3.13",
      "site-packages",
      "goga-9.9.9.dist-info",
    );
    await mkdir(lib, { recursive: true });
    await writeFile(path.join(lib, "METADATA"), "Name: goga\nVersion: 9.9.9\n");
    await writeFile(
      bin,
      "#!" + path.join(fake, "bin/python") + "\nfrom goga.cli import app\n",
    );
    const r = await runProcessPreview(ctx, {
      pipeline: "sample",
      workflow: null,
      profile: null,
    });
    expect(r.status).toBe("unavailable");
    expect(r.diagnostic?.message).toContain("9.9.9");
  });
  it("allows a verified compiler-equivalent development revision, not its version family or a similar SHA", async () => {
    const prefix = path.join(temp, "install");
    const bin = path.join(prefix, "bin/goga");
    const site = path.join(prefix, "lib/python3.13/site-packages");
    const ctx = { root, home, gogaBin: bin };
    const request = { pipeline: "missing", workflow: null, profile: null };
    await mkdir(path.dirname(bin), { recursive: true });
    await writeFile(
      bin,
      "#!" + path.join(prefix, "bin/python") + "\nfrom goga.cli import app\n",
    );
    const candidate = async (version: string) => {
      const meta = path.join(site, "goga-" + version + ".dist-info");
      await mkdir(meta, { recursive: true });
      await writeFile(
        path.join(meta, "METADATA"),
        "Name: goga\nVersion: " + version + "\n",
      );
      try {
        return await runProcessPreview(ctx, request);
      } finally {
        await rm(meta, { recursive: true, force: true });
      }
    };
    // An accepted installation proceeds to source resolution; the fixture has no pipeline.
    for (const version of [
      "2.1.6",
      "2.1.5.dev24+gc2dd9814e",
      "2.1.5.dev24+gc2dd9814e91dd25b2e74317448f966a3429fe788",
    ])
      expect((await candidate(version)).diagnostic?.phase, version).toBe(
        "source",
      );
    for (const version of [
      "2.1.5",
      "2.1.7",
      "2.1.5.dev24+gc2dd9814",
      "2.1.5.dev24+gc2dd9814f",
      "2.1.5.dev24+gc2dd9814e91dd25b2e74317448f966a3429fe789",
      "2.1.5.dev25+gc2dd9814e",
      "2.1.5.dev24+gc2dd9814e.d20261215",
    ])
      expect((await candidate(version)).diagnostic?.phase, version).toBe(
        "runtime",
      );
  });
});
