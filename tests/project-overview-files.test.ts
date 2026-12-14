import { afterEach, expect, it } from "vitest";
import {
  mkdtemp,
  mkdir,
  chmod,
  writeFile,
  readFile,
  symlink,
  link,
  rm,
  stat,
  readdir,
  rename,
} from "node:fs/promises";
import * as files from "../src/host/project-overview-files";
const roots: string[] = [];
async function setup() {
  const root = await mkdtemp("/private/tmp/goga-overview-files-");
  roots.push(root);
  return root;
}
afterEach(() =>
  Promise.all(
    roots.splice(0).map((p) => rm(p, { recursive: true, force: true })),
  ),
);
it("lists dotfiles and folders lazily, not .git internals or symlink targets", async () => {
  const root = await setup();
  await mkdir(root + "/.git");
  await mkdir(root + "/src");
  await writeFile(root + "/.env", "hidden");
  await symlink("/private/tmp", root + "/outside");
  const d = await files.listOverviewDirectory(root, "");
  expect(d.entries.map((e) => e.path)).toEqual(["src", ".env", "outside"]);
  expect(d.entries.find((e) => e.path === "outside")?.kind).toBe("unsupported");
});
it("discovers only real contract artifacts, including unexpanded folders, without following links or truncating a wide directory", async () => {
  const root = await setup();
  for (const p of ["src/api/.usages/examples", "other/.usages", "lib", ".git", "unrelated"])
    await mkdir(root + "/" + p, { recursive: true });
  for (const p of ["src/api/CODEMANIFEST", "src/api/routes.py", "src/api/.usages/example.md",
    "src/api/.usages/examples/call.swift", "lib/.usages", "CODEMANIFEST.bak", ".git/CODEMANIFEST", "unrelated/readme.md"])
    await writeFile(root + "/" + p, p);
  await symlink(root + "/src/api", root + "/linked");
  // All matching names count, not just those on the ordinary tree's first 2048 rows.
  for (let group = 0; group < 33; group++)
    await Promise.all(Array.from({ length: 64 }, (_, i) => writeFile(root + "/unrelated/f" + (group * 64 + i), "")));
  await writeFile(root + "/unrelated/CODEMANIFEST", "late");
  const paths: string[] = [], queue = [""];
  while (queue.length) {
    const batch = await files.scanOverviewContracts(root, queue.splice(0, 32));
    expect(batch.partial).toBe(false);
    paths.push(...batch.entries.map(e => e.path));
    queue.push(...batch.directories);
  }
  expect(paths.sort()).toEqual(["lib/.usages", "other/.usages", "src/api/.usages",
    "src/api/.usages/example.md", "src/api/.usages/examples", "src/api/.usages/examples/call.swift",
    "src/api/CODEMANIFEST", "unrelated/CODEMANIFEST"].sort());
  for (const unsafe of [".git", "../escape", "linked"])
    await expect(files.scanOverviewContracts(root, [unsafe])).rejects.toThrow();
});
it("roundtrips exact source bytes and executable mode without YAML validation or archives", async () => {
  const root = await setup();
  const text = "\ufeffpackage main\r\n// hi\n";
  await writeFile(root + "/main.go", text, { mode: 0o755 });
  const before = await files.readOverviewFile(root, "main.go");
  const saved = await files.saveOverviewFile(
    root,
    "main.go",
    text + "func main() {}\r\n",
    before.version,
  );
  expect(await readFile(root + "/main.go")).toEqual(Buffer.from(saved.text));
  expect((await stat(root + "/main.go")).mode & 0o777).toBe(0o755);
  expect(await readdir(root)).toEqual(["main.go"]);
});
it("rejects traversal, .git, hardlinks, links and external changes without overwriting", async () => {
  const root = await setup();
  await writeFile(root + "/a", "first");
  for (const p of ["../a", "/etc/passwd", ".git/config", "foo/../a", "a\\b"])
    await expect(files.readOverviewFile(root, p)).rejects.toThrow();
  await symlink(root + "/a", root + "/sym");
  await expect(files.readOverviewFile(root, "sym")).rejects.toThrow();
  await link(root + "/a", root + "/hard");
  await expect(files.readOverviewFile(root, "hard")).rejects.toThrow();
  await writeFile(root + "/b", "one");
  const doc = await files.readOverviewFile(root, "b");
  await writeFile(root + "/b", "two");
  await expect(
    files.saveOverviewFile(root, "b", "three", doc.version),
  ).rejects.toThrow(/измен/);
  expect(await readFile(root + "/b", "utf8")).toBe("two");
});
it("creates only explicitly, does not overwrite or create missing parents, and preserves sibling files", async () => {
  const root = await setup();
  await files.createOverviewEntry(root, "src", "directory");
  const created = await files.createOverviewEntry(
    root,
    "src/CODEMANIFEST",
    "file",
    "not: [valid yaml",
  );
  expect(created).toMatchObject({ text: "not: [valid yaml", exists: true });
  await expect(
    files.createOverviewEntry(root, "src/CODEMANIFEST", "file", "lost"),
  ).rejects.toThrow();
  await expect(
    files.createOverviewEntry(root, "missing/nested.txt", "file"),
  ).rejects.toThrow();
  expect(await readFile(root + "/src/CODEMANIFEST", "utf8")).toBe(
    "not: [valid yaml",
  );
});
it("searches relative names without following symlinks or revealing .git and checks mutation guard", async () => {
  const root = await setup();
  await mkdir(root + "/src");
  await mkdir(root + "/.git");
  await writeFile(root + "/src/main.ts", "hi");
  await writeFile(root + "/.git/main.ts", "private");
  await symlink(root + "/src", root + "/linked");
  const found = await files.searchOverviewFiles(root, "", "main");
  expect(found.entries.map((e) => e.path)).toEqual(["src/main.ts"]);
  const before = await files.readOverviewFile(root, "src/main.ts");
  await expect(
    files.saveOverviewFile(
      root,
      "src/main.ts",
      "changed",
      before.version,
      async () => {
        throw Error("owner changed");
      },
    ),
  ).rejects.toThrow("owner changed");
  expect(await readFile(root + "/src/main.ts", "utf8")).toBe("hi");
});
it("refuses binary and oversized content without corrupting bytes", async () => {
  const root = await setup();
  await writeFile(root + "/bin", Buffer.from([0, 1, 2]));
  await writeFile(root + "/large", "x".repeat(1024 * 1024 + 1));
  await expect(files.readOverviewFile(root, "bin")).rejects.toThrow();
  await expect(files.readOverviewFile(root, "large")).rejects.toThrow(/МиБ/);
});
it("opens complete Overview previews through 20 MiB without raising save or assistant limits", async () => {
  const { HostService } = await import("../src/host/service");
  const { DesktopStateStore } = await import("../src/host/desktop-state");
  const root = await setup();
  const project = root + "/project";
  await mkdir(root + "/home");
  await mkdir(project);
  const store = new DesktopStateStore(root + "/home", root + "/data");
  await store.addProject({ id: "p", name: "Fixture", path: project });
  const host = new HostService({ home: root + "/home", dataDir: root + "/data" });
  const mib = 1024 * 1024, name = "pytest.log", target = project + "/" + name;
  try {
    for (const bytes of [mib, mib + 1, 20 * mib]) {
      const text = "Ж".repeat(Math.floor(bytes / 2)) + "x".repeat(bytes % 2);
      await writeFile(target, text);
      const document = await host.readOverviewFile("p", name);
      expect(document.text === text).toBe(true);
      expect(document.readOnly).toBe(bytes > mib ? true : undefined);
      if (bytes > mib) {
        await expect(host.saveOverviewFile("p", name, "replacement", document.version)).rejects.toThrow(/1 МиБ/);
        await expect(host.readOverviewFile("p", name, "document")).rejects.toThrow(/1 МиБ/);
        expect(await stat(target).then(s => s.size)).toBe(bytes);
      } else {
        await host.saveOverviewFile("p", name, "editable", document.version);
        expect(await readFile(target, "utf8")).toBe("editable");
      }
    }
    const size = 20 * mib + 1;
    await writeFile(target, Buffer.alloc(size, 65));
    const doc = await host.readOverviewFile("p", name);
    expect(doc).toMatchObject({ text: "", paged: { size }, readOnly: true });
    await expect(host.saveOverviewFile("p", name, "short", doc.version)).rejects.toThrow(/1 МиБ/);
    await expect(host.readOverviewFile("p", name, "document")).rejects.toThrow(/1 МиБ/);
  } finally {
    await host.dispose();
  }
});
it("binds Host file methods to a registered primary project and refuses unknown owners", async () => {
  const { HostService } = await import("../src/host/service");
  const { DesktopStateStore } = await import("../src/host/desktop-state");
  const root = await setup();
  await mkdir(root + "/home");
  await mkdir(root + "/project");
  const store = new DesktopStateStore(root + "/home", root + "/data");
  await store.addProject({ id: "p", name: "Fixture", path: root + "/project" });
  const host = new HostService({
    home: root + "/home",
    dataDir: root + "/data",
  });
  try {
    await host.createOverviewEntry("p", "a.txt", "file", "one");
    const d = await host.readOverviewFile("p", "a.txt");
    await host.saveOverviewFile("p", "a.txt", "two", d.version);
    expect(await readFile(root + "/project/a.txt", "utf8")).toBe("two");
    await expect(host.readOverviewFile("unknown", "a.txt")).rejects.toThrow();
    await expect(
      host.readOverviewFile(
        { projectId: "p", contextId: "unknown", revision: 1 } as any,
        "a.txt",
      ),
    ).rejects.toThrow();
  } finally {
    await host.dispose();
  }
});

it("preserves existing permissions even under a restrictive current umask", async () => {
  const root = await setup();
  await writeFile(root + "/script", "one");
  await chmod(root + "/script", 0o770);
  const d = await files.readOverviewFile(root, "script");
  const mask = process.umask(0o077);
  try {
    await files.saveOverviewFile(root, "script", "two", d.version);
    expect((await stat(root + "/script")).mode & 0o777).toBe(0o770);
  } finally {
    process.umask(mask);
  }
});
it("refuses a parent swapped by the writer guard before any file replacement", async () => {
  const root = await setup(),
    outside = await setup();
  await mkdir(root + "/dir");
  await writeFile(root + "/dir/a", "owned");
  await writeFile(outside + "/a", "outside");
  const d = await files.readOverviewFile(root, "dir/a");
  const { rename } = await import("node:fs/promises");
  await expect(
    files.saveOverviewFile(root, "dir/a", "lost", d.version, async () => {
      await rename(root + "/dir", root + "/original");
      await symlink(outside, root + "/dir");
    }),
  ).rejects.toThrow();
  expect(await readFile(outside + "/a", "utf8")).toBe("outside");
  expect(await readFile(root + "/original/a", "utf8")).toBe("owned");
});
it("marks a search incomplete when the total entry budget is exhausted", async () => {
  const root = await setup();
  for (let d = 0; d < 20; d++) {
    await mkdir(root + "/d" + d);
    for (let b = 0; b < 10; b++)
      await Promise.all(
        Array.from({ length: 50 }, (_, i) =>
          writeFile(root + "/d" + d + "/f" + (b * 50 + i), ""),
        ),
      );
  }
  const result = await files.searchOverviewFiles(root, "", "does-not-exist");
  expect(result.entries).toEqual([]);
  expect(result.truncated).toBe(true);
});

it("seeks and searches a large pytest.log, retaining UTF-8 characters and CRLF at page and scan boundaries", async () => {
  const root = await setup(), path = "pytest.log";
  const page = 64 * 1024, scan = 256 * 1024, size = 22 * 1024 * 1024;
  const bytes = Buffer.alloc(size, 0x61);
  bytes.write("雪", page - 1);
  bytes.write("\r\n", 2 * page - 2);
  const query = "💥 ОШИБКА", last = size - Buffer.byteLength(query);
  bytes.write(query, scan - 2);
  bytes.write(query, last);
  const split = 16 * 1024 * 1024 - 1;
  const boundaryQuery = "грань🪄";
  bytes.write(boundaryQuery, split);
  const revSplit = size - 16 * 1024 * 1024 - 1, revNeedle = "обратно🎯";
  bytes.write(revNeedle, revSplit);
  await writeFile(root + "/" + path, bytes);
  const {version} = await files.readOverviewPreview(root, path);
  const at = (offset: number, anchor: "start" | "end") => files.readOverviewPage(root, path, version, offset, anchor);
  const first = await at(0, "start"), next = await at(first.end, "start"), follow = await at(next.end, "start");
  expect(first.end).toBe(page - 1);
  expect(next.start).toBe(first.end); expect(next.text.startsWith("雪")).toBe(true);
  expect(follow.start).toBe(next.end); expect(follow.text.startsWith("\r\n")).toBe(true);
  expect(Buffer.from(first.text + next.text + follow.text).equals(bytes.subarray(0, follow.end))).toBe(true);
  const end = await at(size, "end"), prev = await at(end.start, "end");
  expect(end.text.endsWith(query)).toBe(true); expect(end.end).toBe(size); expect(prev.end).toBe(end.start);
  const step = (q: string, from: number, direction: "forward" | "backward") => files.searchOverviewFile(root, path, version, q, from, direction);
  const find = async (from: number, direction: "forward" | "backward") => {
    let result = await step(query, from, direction);
    while (result && "resumeFrom" in result) result = await step(query, result.resumeFrom, direction);
    return result;
  };
  const window = 16 * 1024 * 1024;
  expect(await step(boundaryQuery, 0, "forward")).toEqual({start:split,end:split+Buffer.byteLength(boundaryQuery)});
  // Candidate starts precisely one byte before the backwards continuation. The
  // second call still sees the trailing bytes on the already scanned side.
  expect(await step(revNeedle, size, "backward")).toEqual({resumeFrom:revSplit+1});
  expect(await step(revNeedle, revSplit+1, "backward")).toEqual({start:revSplit,end:revSplit+Buffer.byteLength(revNeedle)});
  expect(await step(query, scan-1, "forward")).toEqual({resumeFrom: scan - 1 + window});
  expect(await step("absent", size, "backward")).toEqual({resumeFrom: size - window});
  expect(await step("absent", size - window, "backward")).toBeNull();
  expect(await step("absent", 0, "forward")).toEqual({resumeFrom: window});
  expect(await step("absent", window, "forward")).toBeNull();
  expect(await find(0, "forward")).toEqual({start:scan-2,end:scan-2+Buffer.byteLength(query)});
  expect(await find(scan-1, "forward")).toEqual({start:last,end:size});
  expect(await find(last, "backward")).toEqual({start:scan-2,end:scan-2+Buffer.byteLength(query)});
  expect(await find(last+1, "forward")).toBeNull();
  expect(await find(size, "backward")).toEqual({start:last,end:size});
  expect((await at(last, "start")).text).toBe(query);
  await expect(files.searchOverviewFile(root,path,version,"absent",window,"forward",AbortSignal.abort())).rejects.toThrow();
  await expect(at(size+1, "start")).rejects.toThrow();
  await symlink(root + "/" + path, root + "/sym");
  await expect(files.readOverviewPage(root, "sym", version, 0, "start")).rejects.toThrow();
  await writeFile(root + "/" + path, "replacement");
  await expect(at(0, "start")).rejects.toThrow();
  await expect(find(0, "forward")).rejects.toThrow();
});

it("physically stops a search already reading the file (not just its pending UI promise)", async () => {
  const { open } = await import("node:fs/promises");
  const { findText } = await import("../src/host/overview-text-paging");
  const root = await setup(), path = root + "/pytest.log", size = 2 * 1024 * 1024;
  await writeFile(path, Buffer.alloc(size, 65));
  const fd = await open(path, "r"), controller = new AbortController();
  let reads = 0;
  const tracked = {
    async read(buffer: Buffer, offset: number, length: number, position: number) {
      const result = await fd.read(buffer, offset, length, position);
      if (++reads === 2) controller.abort(Error("panel closed"));
      return result;
    },
  };
  try {
    await expect(findText(tracked as typeof fd, size, "missing", 0, "forward", controller.signal))
      .rejects.toThrow("panel closed");
    expect(reads).toBe(2);
  } finally { await fd.close(); }
});

it("never decodes corrupt binary data as a valid page, and invalidates old large-file snapshots", async () => {
  const { open } = await import("node:fs/promises");
  const root = await setup(), name = "pytest.log", path = root + "/" + name, size = 21 * 1024 * 1024;
  const bytes = Buffer.alloc(size, 0x61);
  bytes.writeUInt8(0xff, size - 2);
  await writeFile(path, bytes);
  const doc = await files.readOverviewPreview(root, name);
  await expect(files.readOverviewPage(root, name, doc.version, size, "end")).rejects.toThrow(/UTF-8/);
  const handle = await open(path, "r+");
  try { await handle.write(Buffer.from("OK"), 0, 2, size - 2); }
  finally { await handle.close(); }
  await expect(files.searchOverviewFile(root, name, doc.version, "OK", 0, "forward")).rejects.toThrow();
  const fresh = await files.readOverviewPreview(root, name);
  expect((await files.readOverviewPage(root, name, fresh.version, size, "end")).text.endsWith("OK")).toBe(true);
});


it("reports a moved tree folder without hiding missing roots or unsafe paths", async () => {
  const root = await setup();
  await mkdir(root + "/old/child", {recursive: true});
  await rename(root + "/old", root + "/moved");
  expect(await files.listOverviewTreeDirectory(root, "old/child")).toEqual({
    path: "old/child", entries: [], truncated: false, missing: true,
  });
  expect((await files.listOverviewTreeDirectory(root, "")).entries.map(e => e.path)).toEqual(["moved"]);
  await expect(files.listOverviewDirectory(root, "old/child")).rejects.toMatchObject({code: "ENOENT"});
  await expect(files.listOverviewTreeDirectory(root + "/nonexistent", "child")).rejects.toMatchObject({code: "ENOENT"});
  await symlink(root + "/moved", root + "/link");
  await expect(files.listOverviewTreeDirectory(root, "link/absent")).rejects.toThrow();
});
