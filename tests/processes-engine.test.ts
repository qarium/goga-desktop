import { beforeEach, afterEach, describe, it, expect, vi } from "vitest";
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
  listProcessSources,
  readProcessSource,
} from "../src/host/processes-preview";
import { DesktopStateStore } from "../src/host/desktop-state";
import { HostService } from "../src/host/service";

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
  it.each(["2.1.7", "9.9.9", "wrapper", "missing"])(
    "resolves preview sources without consulting the project CLI (%s)",
    async (installation) => {
      const bin = path.join(temp, "bin/goga");
      const marker = path.join(temp, "must-not-exist");
      await mkdir(path.dirname(bin));
      if (installation === "wrapper") {
        await writeFile(bin, '#!/bin/sh\ntouch "' + marker + '"\n', { mode: 0o755 });
      } else if (installation !== "missing") {
        await writeFile(
          bin,
          "#!" + path.join(temp, "bin/python") + "\nfrom goga.cli import app\n",
          { mode: 0o755 },
        );
        const meta = path.join(
          temp, "lib/python3.13/site-packages", "goga-" + installation + ".dist-info",
        );
        await mkdir(meta, { recursive: true });
        await writeFile(path.join(meta, "METADATA"), "Name: goga\nVersion: " + installation + "\n");
      }

      const dataDir = path.join(temp, "data");
      const state = new DesktopStateStore(home, dataDir);
      await state.addProject({ id: "sample", name: "Sample", path: root });
      const shellPath = vi.fn(async () => path.dirname(bin));
      const host = new HostService({ home, dataDir, goga: bin, shellPath });
      try {
        // Missing input must be diagnosed before any packaged worker is needed.
        const result = await host.previewProcess("sample", {
          pipeline: "missing",
          workflow: null,
          profile: null,
        });
        expect(result).toMatchObject({
          status: "error",
          diagnostic: { phase: "source", message: expect.stringContaining("missing") },
          stages: [],
        });
        expect(shellPath).not.toHaveBeenCalled();
        await expect(access(marker)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await host.dispose();
      }
    },
  );
});
