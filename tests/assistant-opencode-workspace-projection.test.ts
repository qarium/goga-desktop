import { link, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { stageOpenCodeWorkspace } from "../src/host/assistant/opencode-workspace-projection";

async function setup() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "goga-projection-test-")));
  const source = path.join(root, "topic");
  const destination = path.join(root, "owned");
  const neighbor = path.join(root, "neighbor.txt");
  await mkdir(source, { mode: 0o700 });
  await mkdir(destination, { mode: 0o700 });
  await writeFile(neighbor, "neighbor-only\n");
  const { dev, ino } = await lstat(source, { bigint: true });
  const controller = new AbortController();
  const owner = vi.fn(async (_signal: AbortSignal) => {});
  async function put(relative: string, text: string) {
    const file = path.join(source, relative);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  return {
    root, source, destination, neighbor, put, owner, controller,
    stage: () => stageOpenCodeWorkspace({ source: { path: source, dev, ino }, destination, owner }, controller.signal),
    close: () => rm(root, { recursive: true, force: true }),
  };
}

it("copies eligible workspace text without a selected file and never copies credentials, aliases or nested repositories", async () => {
  const f = await setup();
  try {
    await Promise.all([
      f.put(".goga/pipelines/example.yml", "name: example\r\n"),
      f.put("docs/guide.md", "topic documentation\n"),
      f.put(".env.local", "API_TOKEN=hidden-sample\n"),
      f.put("hidden.md", "API_TOKEN=hidden-sample\n"),
      f.put(".goga/profiles/demo.yml", "connection info\n"),
      f.put("nested/.git/config", "private git config\n"),
      f.put("nested/file.md", "other repository\n"),
      f.put("nested-worktree/.git", "gitdir: forbidden\n"),
      f.put("nested-worktree/file.md", "other worktree\n"),
    ]);
    await symlink(f.neighbor, path.join(f.source, "symlink.md"));
    await link(f.neighbor, path.join(f.source, "hardlink.md"));
    const projected = await f.stage();
    expect([...projected.files].sort()).toEqual([".goga/pipelines/example.yml","docs/guide.md"]);
    expect(await readFile(path.join(f.destination, ".goga/pipelines/example.yml"), "utf8")).toBe("name: example\r\n");
    expect(await readFile(path.join(f.destination, "docs/guide.md"), "utf8")).toBe("topic documentation\n");
    expect((await readdir(f.destination)).sort()).toEqual([".goga", "docs"]);
    expect(await readdir(path.join(f.destination, ".goga"))).toEqual(["pipelines"]);
    expect(f.owner.mock.calls.length).toBeGreaterThanOrEqual(2);
    expect(await readFile(f.neighbor, "utf8")).toBe("neighbor-only\n");
  } finally { await f.close(); }
});

it("rejects a nonempty projection and cannot follow a replaced workspace root", async () => {
  const f = await setup();
  try {
    await writeFile(path.join(f.destination, "existing"), "not ours\n");
    await expect(f.stage()).rejects.toThrow();
    expect(await readFile(path.join(f.destination, "existing"), "utf8")).toBe("not ours\n");
    await rm(path.join(f.destination, "existing"));
    await rename(f.source, f.source + "-retired");
    await mkdir(f.source);
    await f.put("new-owner.md", "different working copy\n");
    await expect(f.stage()).rejects.toThrow();
    expect(await readdir(f.destination)).toEqual([]);
  } finally { await f.close(); }
});

it("does not stage anything after an aborted owner check", async () => {
  const f = await setup();
  try {
    await f.put("guide.md", "not copied\n");
    f.owner.mockImplementationOnce(async () => { f.controller.abort(); });
    await expect(f.stage()).rejects.toThrow();
    expect(await readdir(f.destination)).toEqual([]);
  } finally { await f.close(); }
});

it("keeps the whole projection within the workspace byte budget", async () => {
  const f = await setup();
  try {
    const data = "ordinary text\n".repeat(65_000);
    for (let i = 0; i < 11; i++) await f.put("file-" + i + ".txt", data);
    await f.stage();
    const files = await readdir(f.destination);
    expect(files.length).toBeGreaterThan(0);
    expect(files.length).toBeLessThan(11);
    const sizes = await Promise.all(files.map(async name => (await lstat(path.join(f.destination, name))).size));
    expect(sizes.reduce((total, size) => total + size, 0)).toBeLessThanOrEqual(8 * 1024 * 1024);
  } finally { await f.close(); }
});
