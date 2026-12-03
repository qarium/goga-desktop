import { afterEach, expect, it, vi } from "vitest";
import {
  mkdtemp,
  mkdir,
  chmod,
  writeFile,
  readFile,
  rm,
  readdir,
  symlink,
  unlink,
  rename,
  link,
  stat,
  lstat,
} from "node:fs/promises";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { ByteCommand, Runner } from "../src/host/process";
import { withAssistantConflict } from "./helpers/assistant-topic-conflict";
import { readSignal } from "../src/host/read-scope";
import path from "node:path";
import { renameProjectDocument, saveProjectDocument } from "../src/host/project-documents";
import { HostService } from "../src/host/service";
import { DesktopStateStore } from "../src/host/desktop-state";
import { AssistantDomain, type AgentTransport } from "../src/host/assistant/domain";
import { createToolServer } from "../src/host/assistant/tool-server";
import { assistantExecutor } from "../src/host/assistant/tools";
import { t } from "../src/shared/i18n";
import type { ProjectDocumentTarget } from "../src/shared/project-documents";
// Scheduling/race gates delegate to real filesystem operations; no safety checks are mocked away.
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rename: vi.fn(actual.rename),
    link: vi.fn(actual.link),
    lstat: vi.fn(actual.lstat),
  };
});
const dirs: string[] = [];
const services: HostService[] = [];
afterEach(async () => {
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  vi.mocked(rename).mockImplementation(actual.rename);
  vi.mocked(link).mockImplementation(actual.link);
  vi.mocked(lstat).mockImplementation(actual.lstat);
  await Promise.all(services.splice(0).map((s) => s.dispose()));
  await Promise.all(
    dirs.splice(0).map((d) => rm(d, { recursive: true, force: true })),
  );
});
const config = { kind: "config" } as const;
const tool = (
  p = "config.yml",
  name = "sample-tool",
): ProjectDocumentTarget => ({ kind: "tool", tool: name, path: p });
async function setup(goga = true, runner?: Runner) {
  const dir = await mkdtemp("/private/tmp/goga-project-documents-");
  dirs.push(dir);
  const root = path.join(dir, "project"),
    home = path.join(dir, "home"),
    data = path.join(dir, "data");
  await mkdir(root);
  await mkdir(home);
  const state = new DesktopStateStore(home, data);
  await state.addProject({ id: "registered", name: "Synthetic", path: root });
  if (goga)
    await mkdir(path.join(root, ".goga/tools/sample-tool"), {
      recursive: true,
    });
  const host = new HostService({ home, dataDir: data, ...(runner && { runner, shellPath: async () => "/usr/bin" }) });
  services.push(host);
  const file = async (relative: string, text: string | Buffer = "{}\n") => {
    const p = path.join(root, relative);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, text);
    return p;
  };
  return { dir, root, home, host, file, id: "registered" };
}
it("roundtrips project config exact BOM, CRLF, comments and Unicode bytes without touching home", async () => {
  const { host, id, file, home } = await setup();
  const text =
    '\ufeff# комментарий 🙂\r\ncustom: "quoted: value"\r\nunknown: [true, 42]\r\n';
  const p = await file(".goga/config.yml", text);
  const before = await host.readProjectDocument(id, config);
  expect(before).toMatchObject({
    text,
    exists: true,
    relativePath: ".goga/config.yml",
  });
  const saved = await host.saveProjectDocument(
    id,
    config,
    text + "# ещё\r\n",
    before.version,
  );
  expect(await readFile(p)).toEqual(Buffer.from(saved.text));
  expect(saved.text).toBe(text + "# ещё\r\n");
  expect(await readdir(path.join(home, ".goga"))).toEqual(["desktop"]);
  expect(await readdir(path.dirname(p))).toEqual(["config.yml", "tools"]);
});
it("lists real nested paths with duplicate basenames and roundtrips tool YAML without a shared schema", async () => {
  const { host, id, file } = await setup();
  await file(".goga/tools/sample-tool/a/common.yml", "- one\n- two\n");
  const p = await file(".goga/tools/sample-tool/b/common.yml", "true\n");
  await file(".goga/tools/other-tool/empty.yml", "# empty is valid YAML\n");
  expect(await host.listProjectTools(id)).toEqual([
    {
      name: "other-tool",
      entries: [{ path: "empty.yml", kind: "file", editable: true }],
    },
    {
      name: "sample-tool",
      entries: [
        { path: "a", kind: "directory", editable: false },
        { path: "a/common.yml", kind: "file", editable: true },
        { path: "b", kind: "directory", editable: false },
        { path: "b/common.yml", kind: "file", editable: true },
      ],
    },
  ]);
  const before = await host.readProjectDocument(id, tool("b/common.yml"));
  const text = "# preserve\r\n- string\r\n- 7\r\n";
  await host.saveProjectDocument(
    id,
    tool("b/common.yml"),
    text,
    before.version,
  );
  expect(await readFile(p, "utf8")).toBe(text);
  expect((await host.readProjectDocument(id, tool("a/common.yml"))).text).toBe(
    "- one\n- two\n",
  );
});
it("reads missing config without creating anything and creates only on explicit save", async () => {
  const { host, id, root } = await setup(false);
  const before = await host.readProjectDocument(id, config);
  expect(before).toMatchObject({
    exists: false,
    version: "missing",
    relativePath: ".goga/config.yml",
  });
  expect(await host.listProjectTools(id)).toEqual([]);
  expect(await readdir(root)).toEqual([]);
  await expect(
    host.saveProjectDocument(id, config, "{}\n", before.version),
  ).rejects.toThrow();
  expect(await readdir(root)).toEqual([]);
  await mkdir(path.join(root, ".goga"));
  const saved = await host.saveProjectDocument(
    id,
    config,
    "{}\n",
    before.version,
  );
  expect(saved.exists).toBe(true);
  expect(await readFile(path.join(root, ".goga/config.yml"), "utf8")).toBe(
    "{}\n",
  );
});
it("keeps missing tool reads strict and never creates missing parent directories or tools", async () => {
  const { host, id, root } = await setup();
  for (const target of [
    tool("missing/child.yml"),
    tool("config.yml", "absent-tool"),
  ]) {
    await expect(host.readProjectDocument(id, target)).rejects.toThrow();
    await expect(
      host.saveProjectDocument(id, target, "{}", "missing"),
    ).rejects.toThrow();
  }
  expect(await readdir(path.join(root, ".goga/tools/sample-tool"))).toEqual([]);
});
it("creates only an explicitly saved missing tool leaf with exact bytes and private mode", async () => {
  const { host, id, root } = await setup();
  const text = "\ufeff# exact 🙂\r\n- quoted: 'value'\r\n";
  await expect(host.readProjectDocument(id, tool())).rejects.toThrow();
  expect(await readdir(path.join(root, ".goga/tools/sample-tool"))).toEqual([]);
  const saved = await host.saveProjectDocument(id, tool(), text, "missing");
  expect(saved).toMatchObject({
    text,
    exists: true,
    relativePath: ".goga/tools/sample-tool/config.yml",
  });
  expect(saved.version).not.toBe("missing");
  const file = path.join(root, saved.relativePath);
  expect(await readFile(file)).toEqual(Buffer.from(text));
  expect((await stat(file)).mode & 0o777).toBe(0o600);
  expect(await readdir(path.dirname(file))).toEqual(["config.yml"]);
});
it("saves a missing nested leaf only inside existing validated directories", async () => {
  const { host, id, root } = await setup();
  await mkdir(path.join(root, ".goga/tools/sample-tool/nested"));
  const saved = await host.saveProjectDocument(
    id,
    tool("nested/new.yaml"),
    "",
    "missing",
  );
  expect(saved).toMatchObject({ text: "", exists: true });
  expect(await readFile(path.join(root, saved.relativePath), "utf8")).toBe("");
  await expect(
    host.saveProjectDocument(
      id,
      tool("nested/absent/child.yml"),
      "",
      "missing",
    ),
  ).rejects.toThrow();
  expect(
    await readdir(path.join(root, ".goga/tools/sample-tool/nested")),
  ).toEqual(["new.yaml"]);
});
it.each([0, 1, 2])(
  "does not overwrite a tool leaf appearing at save guard %s",
  async (appearance) => {
    const { root, file } = await setup();
    const leaf = path.join(root, ".goga/tools/sample-tool/config.yml");
    if (!appearance)
      await file(".goga/tools/sample-tool/config.yml", "external: true\n");
    let guards = 0;
    await expect(
      saveProjectDocument(
        root,
        tool(),
        "draft: true\n",
        "missing",
        async () => {
          if (++guards === appearance)
            await writeFile(leaf, "external: true\n");
        },
      ),
    ).rejects.toThrow(/Конфликт|измен/);
    expect(await readFile(leaf, "utf8")).toBe("external: true\n");
    expect(await readdir(path.dirname(leaf))).toEqual(["config.yml"]);
  },
);
it.each([1, 2])(
  "honors late authority failure at missing tool save guard %s and leaves no artifact",
  async (failure) => {
    const { root } = await setup();
    let guards = 0;
    await expect(
      saveProjectDocument(root, tool(), "true\n", "missing", async () => {
        if (++guards === failure) throw new Error("owner changed");
      }),
    ).rejects.toThrow("owner changed");
    expect(guards).toBe(failure);
    expect(await readdir(path.join(root, ".goga/tools/sample-tool"))).toEqual(
      [],
    );
  },
);
it("rejects a replaced parent identity during missing tool creation without writing to the replacement", async () => {
  const { root } = await setup();
  const parent = path.join(root, ".goga/tools/sample-tool");
  await expect(
    saveProjectDocument(root, tool(), "true\n", "missing", async () => {
      await rename(parent, parent + "-old");
      await mkdir(parent);
    }),
  ).rejects.toThrow(/измен/);
  expect(await readdir(parent)).toEqual([]);
  expect(await readdir(parent + "-old")).toEqual([]);
});
it.each([
  "../outside.yml",
  "/absolute.yml",
  "a/../../outside.yml",
  "a//b.yml",
  "a/./b.yml",
  "./a.yml",
  "a/",
  "",
  "a\\b.yml",
  "a\u0000.yml",
  "a\n.yml",
  "a\u007f.yml",
])("rejects malicious target path %j", async (p) => {
  const { host, id } = await setup();
  await expect(host.readProjectDocument(id, tool(p))).rejects.toThrow();
  await expect(
    host.saveProjectDocument(id, tool(p), "{}", "missing"),
  ).rejects.toThrow();
});
it.each(["../bad", "Bad", "a_b", "a--b", "-a", "", "a/b"])(
  "rejects invalid tool name %j",
  async (name) => {
    const { host, id } = await setup();
    await expect(
      host.readProjectDocument(id, tool("config.yml", name)),
    ).rejects.toThrow();
    await expect(
      host.saveProjectDocument(id, tool("config.yml", name), "{}", "missing"),
    ).rejects.toThrow();
  },
);
it("resolves only registered IDs, rejects malformed targets and ignores injected root", async () => {
  const { host, id, file, dir } = await setup();
  await file(".goga/config.yml", "actual: true\n");
  await expect(host.listProjectTools(dir)).rejects.toThrow(/проект/);
  await expect(host.readProjectDocument(dir, config)).rejects.toThrow(/проект/);
  await expect(
    host.saveProjectDocument(dir, config, "{}", "missing"),
  ).rejects.toThrow(/проект/);
  expect(
    (await host.readProjectDocument(id, { kind: "config", root: dir } as any))
      .text,
  ).toBe("actual: true\n");
  for (const target of [
    null,
    {},
    { kind: "profile" },
    { kind: "tool", path: 7, tool: "sample-tool" },
  ])
    await expect(host.readProjectDocument(id, target as any)).rejects.toThrow();
});
it("exposes unsupported files with reasons and rejects forged edit attempts", async () => {
  const { host, id, file, root } = await setup();
  await file(".goga/tools/sample-tool/readme.md");
  await file(".goga/tools/sample-tool/invalid.yml", Buffer.from([0xc3, 0x28]));
  await file(".goga/tools/sample-tool/binary.yml", "a: \0\n");
  await file(
    ".goga/tools/sample-tool/large.yaml",
    Buffer.alloc(1024 * 1024 + 1, 32),
  );
  await file(".goga/tools/sample-tool/broken.yml", "a: [\n");
  const outside = await file("outside.yml", "private: true\n");
  await symlink(outside, path.join(root, ".goga/tools/sample-tool/link.yml"));
  execFileSync("mkfifo", [path.join(root, ".goga/tools/sample-tool/pipe.yml")]);
  const entries = (await host.listProjectTools(id))[0]!.entries;
  expect(entries.find((e) => e.path === "broken.yml")).toMatchObject({
    editable: true,
  });
  for (const name of [
    "readme.md",
    "invalid.yml",
    "binary.yml",
    "large.yaml",
    "link.yml",
    "pipe.yml",
  ]) {
    expect(entries.find((e) => e.path === name)).toMatchObject({
      kind: "file",
      editable: false,
      reason: expect.any(String),
    });
    await expect(host.readProjectDocument(id, tool(name))).rejects.toThrow();
    await expect(
      host.saveProjectDocument(id, tool(name), "{}", "missing"),
    ).rejects.toThrow();
  }
  expect(await readFile(outside, "utf8")).toBe("private: true\n");
});
it.each(["root", "goga", "tools", "tool", "nested", "leaf"])(
  "rejects symlinks at %s without following them",
  async (level) => {
    const { host, id, root, file } = await setup();
    await file(".goga/tools/sample-tool/nested/file.yml", "{}\n");
    const relative = {
      root: "",
      goga: ".goga",
      tools: ".goga/tools",
      tool: ".goga/tools/sample-tool",
      nested: ".goga/tools/sample-tool/nested",
      leaf: ".goga/tools/sample-tool/nested/file.yml",
    }[level]!;
    const original = path.join(root, relative),
      moved = original + "-moved";
    await rename(original, moved);
    await symlink(moved, original);
    await expect(
      host.readProjectDocument(id, tool("nested/file.yml")),
    ).rejects.toThrow();
    await expect(
      host.saveProjectDocument(id, tool("nested/file.yml"), "{}", "missing"),
    ).rejects.toThrow();
    if (["root", "goga", "tools", "tool"].includes(level))
      await expect(host.listProjectTools(id)).rejects.toThrow();
    else
      expect(
        (await host.listProjectTools(id))[0]!.entries.some((e) => e.reason),
      ).toBe(true);
  },
);
it("rejects hard linked files", async () => {
  const { host, id, root, file } = await setup();
  const outside = await file("outside.yml");
  await link(outside, path.join(root, ".goga/tools/sample-tool/config.yml"));
  await expect(host.readProjectDocument(id, tool())).rejects.toThrow();
  expect((await host.listProjectTools(id))[0]!.entries[0]).toMatchObject({
    editable: false,
    reason: expect.any(String),
  });
});
it("validates YAML mapping for config but allows tool sequences, scalars and YAML streams", async () => {
  const { host, id, file } = await setup();
  await file(".goga/config.yml");
  await file(".goga/tools/sample-tool/config.yml");
  const before = await host.readProjectDocument(id, config);
  for (const text of [
    "a: [",
    "- x\n",
    "true\n",
    "",
    "{}\n---\n{}\n",
    "a: 1\na: 2\n",
    "a: \0",
    "a: \ud800",
    "#".repeat(1024 * 1024 + 1),
  ])
    await expect(
      host.saveProjectDocument(id, config, text, before.version),
    ).rejects.toThrow();
  for (const text of [
    "true\n",
    "- one\n- two\n",
    "# empty\n",
    "---\ntrue\n---\n- x\n",
  ]) {
    const previous = await host.readProjectDocument(id, tool());
    expect(
      (await host.saveProjectDocument(id, tool(), text, previous.version)).text,
    ).toBe(text);
  }
  const previous = await host.readProjectDocument(id, tool());
  await expect(
    host.saveProjectDocument(id, tool(), "a: [", previous.version),
  ).rejects.toThrow();
});
it.each(["edit", "delete", "replace-same-bytes"])(
  "detects external %s without overwriting or recreating",
  async (change) => {
    const { host, id, file } = await setup();
    const p = await file(".goga/config.yml", "old: true\n"),
      before = await host.readProjectDocument(id, config);
    if (change === "edit") await writeFile(p, "external: true\n");
    if (change === "delete") await unlink(p);
    if (change === "replace-same-bytes") {
      await writeFile(p + ".external", before.text);
      await rename(p + ".external", p);
    }
    await expect(
      host.saveProjectDocument(id, config, "draft: true\n", before.version),
    ).rejects.toThrow(/измен|удал/);
    if (change === "delete")
      await expect(readFile(p)).rejects.toMatchObject({ code: "ENOENT" });
    else
      expect(await readFile(p, "utf8")).toBe(
        change === "edit" ? "external: true\n" : before.text,
      );
  },
);
it("serializes concurrent saves per document and does not leave temporary files", async () => {
  const { host, id, file, root } = await setup();
  await file(".goga/config.yml");
  const before = await host.readProjectDocument(id, config);
  const result = await Promise.allSettled([
    host.saveProjectDocument(id, config, "first: true\n", before.version),
    host.saveProjectDocument(id, config, "second: true\n", before.version),
  ]);
  expect(result.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  expect(result.filter((r) => r.status === "rejected")).toHaveLength(1);
  const winner = result.find((r) => r.status === "fulfilled")!;
  if (winner.status === "fulfilled")
    expect(await readFile(path.join(root, ".goga/config.yml"), "utf8")).toBe(
      winner.value.text,
    );
  expect(await readdir(path.join(root, ".goga"))).toEqual([
    "config.yml",
    "tools",
  ]);
});
it("reports traversal depth and entry limits rather than silently truncating", async () => {
  const { host, id, root, file } = await setup();
  await file(".goga/tools/sample-tool/" + "nested/".repeat(17) + "file.yml");
  await expect(host.listProjectTools(id)).rejects.toThrow(/глубин|лимит/);
  await rm(path.join(root, ".goga/tools/sample-tool/nested"), {
    recursive: true,
  });
  for (let i = 0; i < 2050; i++)
    await file(`.goga/tools/sample-tool/file-${i}.md`);
  await expect(host.listProjectTools(id)).rejects.toThrow(/числ|лимит/);
});
it("a successful document save changes its file version without a launch capability cache", async () => {
  const { host, id, file } = await setup();
  await file(".goga/config.yml");
  const before = await host.readProjectDocument(id, config);
  await expect(
    host.saveProjectDocument(id, config, "a: [", before.version),
  ).rejects.toThrow();
  expect((await host.readProjectDocument(id, config)).version).toBe(
    before.version,
  );
  const saved = await host.saveProjectDocument(
    id,
    config,
    "updated: true\n",
    before.version,
  );
  expect(saved.text).toBe("updated: true\n");
  expect(saved.version).not.toBe(before.version);
  expect((await host.readProjectDocument(id, config)).version).toBe(
    saved.version,
  );
});

it.each(["C:/x.yml", "a\u0085.yml"])(
  "rejects non-POSIX or control-containing path even when the file exists: %j",
  async (name) => {
    const { host, id, file } = await setup();
    await file(`.goga/tools/sample-tool/${name}`);
    await expect(host.readProjectDocument(id, tool(name))).rejects.toThrow();
  },
);
it("surfaces real read and write permission errors without changing source or leaving temporary files", async () => {
  const { chmod } = await import("node:fs/promises");
  const { host, id, root, file } = await setup();
  const p = await file(".goga/config.yml", "original: true\n"),
    parent = path.dirname(p);
  const before = await host.readProjectDocument(id, config);
  await chmod(p, 0o000);
  try {
    await expect(host.readProjectDocument(id, config)).rejects.toThrow();
  } finally {
    await chmod(p, 0o600);
  }
  const current = await host.readProjectDocument(id, config);
  await chmod(parent, 0o500);
  try {
    await expect(
      host.saveProjectDocument(id, config, "new: true\n", current.version),
    ).rejects.toThrow();
  } finally {
    await chmod(parent, 0o700);
  }
  expect(await readFile(p, "utf8")).toBe(before.text);
  expect(await readdir(path.join(root, ".goga"))).toEqual([
    "config.yml",
    "tools",
  ]);
});
it("keeps catalog and direct host reads/saves aligned at the 255-character tool-name boundary", async () => {
  const { host, id, file } = await setup();
  const name = "a".repeat(255),
    target = tool("nested/config.yml", name);
  const p = await file(`.goga/tools/${name}/nested/config.yml`);
  expect(
    (await host.listProjectTools(id)).find((entry) => entry.name === name)
      ?.entries,
  ).toEqual([
    { path: "nested", kind: "directory", editable: false },
    { path: "nested/config.yml", kind: "file", editable: true },
  ]);
  const before = await host.readProjectDocument(id, target);
  await host.saveProjectDocument(id, target, "exact: true\r\n", before.version);
  expect(await readFile(p, "utf8")).toBe("exact: true\r\n");
  await expect(
    host.readProjectDocument(id, tool("config.yml", "a".repeat(256))),
  ).rejects.toThrow(/Недопустимый путь/);
});

it.for([
  ["File.yml", "file.yml"],
  ["café.yml", "cafe\u0301.yml"],
  ["Nested/File.yml", "nested/file.yml"],
])(
  "serializes filesystem aliases %s / %s before either replacement",
  async ([original, alias], context) => {
    const { host, id, file } = await setup();
    const p = await file(`.goga/tools/sample-tool/${original}`);
    const before = await host.readProjectDocument(id, tool(original));
    let aliasDocument;
    try {
      aliasDocument = await host.readProjectDocument(id, tool(alias));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        context.skip();
        return;
      }
      throw error;
    }
    expect(aliasDocument.version).toBe(before.version);
    const actual =
      await vi.importActual<typeof import("node:fs/promises")>(
        "node:fs/promises",
      );
    let release!: () => void, entered!: () => void, second!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const firstEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const secondEntered = new Promise<void>((resolve) => {
      second = resolve;
    });
    let attempts = 0;
    const destinations = new Set([
      p,
      path.join(p.slice(0, -original.length), alias),
    ]);
    vi.mocked(rename).mockImplementation(async (source, destination) => {
      if (
        !path.basename(String(source)).startsWith(".goga-document-") ||
        !destinations.has(String(destination))
      )
        return actual.rename(source, destination);
      if (++attempts === 1) entered();
      else second();
      await blocked;
      return actual.rename(source, destination);
    });
    const flights = Promise.allSettled([
      host.saveProjectDocument(
        id,
        tool(original),
        "first: true\n",
        before.version,
      ),
      host.saveProjectDocument(
        id,
        tool(alias),
        "second: true\n",
        before.version,
      ),
    ]);
    let attemptsBeforeRelease = 0;
    try {
      await Promise.race([
        firstEntered,
        new Promise((_, reject) =>
          setTimeout(() => reject(Error("No rename reached")), 2000),
        ),
      ]);
      await Promise.race([
        secondEntered,
        new Promise((resolve) => setTimeout(resolve, 100)),
      ]);
      attemptsBeforeRelease = attempts;
    } finally {
      release();
    }
    const result = await flights;
    vi.mocked(rename).mockImplementation(actual.rename);
    expect(attemptsBeforeRelease).toBe(1);
    expect(attempts).toBe(1);
    expect(result.filter((item) => item.status === "fulfilled")).toHaveLength(
      1,
    );
    expect(result.filter((item) => item.status === "rejected")).toHaveLength(1);
    const saved = result.find((item) => item.status === "fulfilled")!;
    if (saved.status === "fulfilled")
      expect(await readFile(p, "utf8")).toBe(saved.value.text);
  },
);

it("uses atomic no-clobber creation if an external tool file appears after the final snapshot", async () => {
  const { root } = await setup();
  const destination = path.join(root, ".goga/tools/sample-tool/config.yml");
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  let attempted = false;
  vi.mocked(link).mockImplementation(async (from, to) => {
    expect(String(to)).toBe(destination);
    attempted = true;
    await writeFile(destination, "external: true\r\n");
    return actual.link(from, to);
  });
  await expect(
    saveProjectDocument(root, tool(), "draft: true\n", "missing"),
  ).rejects.toMatchObject({ code: "EEXIST" });
  expect(attempted).toBe(true);
  expect(await readFile(destination, "utf8")).toBe("external: true\r\n");
  expect(await readdir(path.dirname(destination))).toEqual(["config.yml"]);
});
it("rechecks a queued missing tool leaf's parent identity before starting its save", async () => {
  const { root } = await setup();
  const parent = path.join(root, ".goga/tools/sample-tool");
  let entered!: () => void, release!: () => void;
  const inside = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const first = saveProjectDocument(
    root,
    tool(),
    "first: true\n",
    "missing",
    async () => {
      entered();
      await gate;
    },
  );
  await inside;
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  let queued!: () => void;
  const snapshotted = new Promise<void>((resolve) => {
    queued = resolve;
  });
  vi.mocked(lstat).mockImplementation((async (file, options) => {
    const result = await actual.lstat(file, options);
    if (String(file) === parent) queued();
    return result;
  }) as typeof lstat);
  const second = saveProjectDocument(
    root,
    tool("second.yml"),
    "second: true\n",
    "missing",
  );
  const results = Promise.allSettled([first, second]);
  // The second promise has captured its queue parent before the replacement.
  await snapshotted;
  await rename(parent, parent + "-old");
  await mkdir(parent);
  release();
  const finished = await results;
  expect(finished.map((result) => result.status)).toEqual([
    "rejected",
    "rejected",
  ]);
  expect(await readdir(parent)).toEqual([]);
  expect(await readdir(parent + "-old")).toEqual([]);
});
it("allows a missing tool leaf beside a symlink without following or changing its sibling", async () => {
  const { root, file } = await setup();
  const outside = await file("outside.yml", "private: true\n");
  await symlink(
    outside,
    path.join(root, ".goga/tools/sample-tool/sibling.yml"),
  );
  const saved = await saveProjectDocument(
    root,
    tool(),
    "new: true\n",
    "missing",
  );
  expect(saved.exists).toBe(true);
  expect(await readFile(outside, "utf8")).toBe("private: true\n");
  expect(await readdir(path.join(root, ".goga/tools/sample-tool"))).toEqual([
    "config.yml",
    "sibling.yml",
  ]);
});
it.each(["bad: [", "bad: \0", "bad: \ud800", "#".repeat(1024 * 1024 + 1)])(
  "rejects invalid new tool source without creating a leaf %#",
  async (text) => {
    const { root } = await setup();
    await expect(
      saveProjectDocument(root, tool(), text, "missing"),
    ).rejects.toThrow();
    expect(await readdir(path.join(root, ".goga/tools/sample-tool"))).toEqual(
      [],
    );
  },
);

it.each([
  ["workflow", "review", "audit"],
  ["pipeline", "build", "verify"],
  ["profile", "local", "ci"],
  ["tool", "checks/review.yaml", "audit.yml"],
] as const)(
  "renames an existing %s in place and returns its new editor version",
  async (kind, oldName, newName) => {
    const { host, id, file, root } = await setup();
    const target: ProjectDocumentTarget =
      kind === "tool" ? tool(oldName) : { kind, name: oldName };
    const renamed: ProjectDocumentTarget =
      kind === "tool" ? tool("checks/" + newName) : { kind, name: newName };
    const dir =
      kind === "tool" ? ".goga/tools/sample-tool" : ".goga/" + kind + "s";
    const old = await file(
      dir + "/" + oldName + (kind === "tool" ? "" : ".yml"),
      "\ufeff# примечание\r\nvalue: true\r\n",
    );
    const before = await host.readProjectDocument(id, target);
    const ino = (await lstat(old)).ino;
    const moved = await host.renameProjectDocument(
      id,
      target,
      newName,
      before.version,
    );
    expect(moved).toEqual(await host.readProjectDocument(id, renamed));
    expect(moved.text).toBe(before.text);
    expect((await lstat(path.join(root, moved.relativePath))).ino).toBe(ino);
    await expect(lstat(old)).rejects.toMatchObject({ code: "ENOENT" });
    expect(
      (
        await host.saveProjectDocument(
          id,
          renamed,
          "value: false\n",
          moved.version,
        )
      ).text,
    ).toBe("value: false\n");
  },
);

it("refuses changed sources, Unicode/case aliases, dangling links and crossing tool directories", async () => {
  const { host, id, file, root } = await setup();
  const old = await file(".goga/tools/sample-tool/checks/a.yml");
  const before = await host.readProjectDocument(id, tool("checks/a.yml"));
  const move = (name: string) =>
    host.renameProjectDocument(id, tool("checks/a.yml"), name, before.version);
  await file(".goga/tools/sample-tool/checks/É.yml", "protected");
  await symlink(
    path.join(root, "absent"),
    path.join(path.dirname(old), "link.yml"),
  );
  for (const name of [
    "../escape.yml",
    "nested/x.yml",
    "../.git/config.yml",
    "e\u0301.yml",
    "\ud800.yml",
    "link.yml",
    "a.yml",
    "x.md",
  ]) {
    await expect(move(name)).rejects.toThrow();
  }
  await writeFile(old, "external: true");
  await expect(move("fresh.yml")).rejects.toThrow(/изменил/);
  expect(await readFile(old, "utf8")).toBe("external: true");
  await expect(
    lstat(path.join(path.dirname(old), "fresh.yml")),
  ).rejects.toMatchObject({ code: "ENOENT" });
  expect(await readFile(path.join(path.dirname(old), "É.yml"), "utf8")).toBe(
    "protected",
  );
});

it("never clobbers a destination that races a rename", async () => {
  const { host, id, file } = await setup();
  const old = await file(".goga/tools/sample-tool/a.yml");
  const doc = await host.readProjectDocument(id, tool("a.yml"));
  const real =
    await vi.importActual<typeof import("node:fs/promises")>(
      "node:fs/promises",
    );
  vi.mocked(link).mockImplementationOnce(async (a, b) => {
    await writeFile(b, "external");
    return real.link(a, b);
  });
  await expect(
    host.renameProjectDocument(id, tool("a.yml"), "new.yml", doc.version),
  ).rejects.toThrow(/существует|занято/);
  expect(await readFile(old, "utf8")).toBe(doc.text);
  expect(await readFile(path.join(path.dirname(old), "new.yml"), "utf8")).toBe(
    "external",
  );
});

it("retains external edits to the old name if a writer races between link and unlink", async () => {
  const { root, host, id, file } = await setup();
  const old = await file(".goga/tools/sample-tool/a.yml");
  const current = await host.readProjectDocument(id, tool("a.yml"));
  let guards = 0;
  await expect(
    renameProjectDocument(
      root,
      tool("a.yml"),
      "b.yml",
      current.version,
      async () => {
        if (++guards === 2) await writeFile(old, "external contents");
      },
    ),
  ).rejects.toThrow(/изменил/);
  expect(await readFile(old, "utf8")).toBe("external contents");
  expect((await lstat(old)).nlink).toBe(1);
  await expect(
    lstat(path.join(path.dirname(old), "b.yml")),
  ).rejects.toMatchObject({ code: "ENOENT" });
});

it("does not remove either file if the source was replaced after exclusive publication", async () => {
  const { root, host, id, file } = await setup();
  const old = await file(".goga/tools/sample-tool/a.yml", "original");
  const current = await host.readProjectDocument(id, tool("a.yml"));
  let guards = 0;
  await expect(
    renameProjectDocument(
      root,
      tool("a.yml"),
      "b.yml",
      current.version,
      async () => {
        if (++guards === 2) {
          await unlink(old);
          await writeFile(old, "replacement");
        }
      },
    ),
  ).rejects.toThrow(/подтвердить результат/);
  expect(await readFile(old, "utf8")).toBe("replacement");
  expect(await readFile(path.join(path.dirname(old), "b.yml"), "utf8")).toBe(
    "original",
  );
});

const assistantPipelineText = "name: Debug\ndescription: Debug fixture\n---\n- name: first\n  title: First\n";
it("creates only a new pipeline in the assistant's verified registered workspace", async () => {
  const { host, id, root } = await setup(false);
  const directory = await host.assistantWorkingDirectory(id, await host.assistantOwner(id));
  const verify = vi.fn(async () => {});
  const result = await host.assistantCreatePipeline(
    id, "debug", assistantPipelineText, directory, new AbortController().signal, verify,
  );
  expect(result).toEqual({ path: ".goga/pipelines/debug.yml", created: true });
  expect(await readFile(path.join(root, result.path), "utf8")).toBe(assistantPipelineText);
  expect(verify.mock.calls.length).toBeGreaterThanOrEqual(2);
  expect((await host.listProjectPipelines(id)).map((item) => item.name)).toEqual(["debug"]);
  const another = await setup(false);
  const otherDirectory = await another.host.assistantWorkingDirectory(
    another.id, await another.host.assistantOwner(another.id),
  );
  await expect(host.assistantCreatePipeline(
    id, "wrong-owner", assistantPipelineText, otherDirectory, new AbortController().signal, verify,
  )).rejects.toThrow();
  await expect(lstat(path.join(root, ".goga/pipelines/wrong-owner.yml"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(path.join(another.root, ".goga"))).rejects.toMatchObject({ code: "ENOENT" });
});

it("publishes a real pipeline exactly once and finishes the reply without replay after disconnect and approval", async () => {
  const { host, id, root, home } = await setup(false);
  const create = vi.spyOn(host, "assistantCreatePipeline");
  const firstConnection = new AbortController();
  let notifyStopped!: () => void;
  const stopped = new Promise<void>((resolve) => { notifyStopped = resolve; });
  const ask = vi.fn(async (_profile: unknown, _prompt: unknown, _history: unknown,
    signal: AbortSignal, tools?: Parameters<typeof createToolServer>[0]) => {
    const broker = await createToolServer(tools!, signal);
    const headers = Object.fromEntries(broker.mcp.headers.map(({ name, value }) => [name, value]));
    const invoke = (reqId: number, method: string, params: object, requestSignal?: AbortSignal) =>
      fetch(broker.mcp.url, {
        method: "POST", headers, signal: requestSignal,
        body: JSON.stringify({ jsonrpc: "2.0", id: reqId, method, params }),
      });
    try {
      const init = await invoke(1, "initialize", {});
      expect(init.status).toBe(200);
      await init.json();
      const result = await invoke(2, "tools/call", {
        name: "create_project_pipeline", arguments: { name: "debug", text: assistantPipelineText },
      }, firstConnection.signal);
      await result.json();
      throw new Error("expected the test to close the adapter connection");
    } finally {
      await broker.close();
      notifyStopped();
    }
  });
  const finishFromEvidence = vi.fn<NonNullable<AgentTransport["finishFromEvidence"]>>(
    async () => "Finished the description without another tool call.",
  );
  const signedIn = { id: "10000000-0000-4000-8000-000000000099", connected: true, planPermission: true };
  const domain = new AssistantDomain(
    home, { seal: (s) => s, open: (s) => s },
    (scope) => host.assistantOwner(scope),
    { ask, finishFromEvidence, probe: async () => ({ available: true, message: "fixture" }) },
    assistantExecutor(host), undefined, {
      list: async () => [signedIn],
      models: async () => [{ id: "fixture", name: "Synthetic" }],
      signIn: async () => signedIn,
      signOut: async () => ({ remoteRevoked: false }),
    }, undefined,
    (scope, owner) => host.assistantWorkingDirectory(scope, owner),
  );
  const account = await domain.saveConnection({
    name: "Fixture", agent: "codex", auth: "chatgpt", endpoint: "", model: "fixture",
    chatGPTAccountId: signedIn.id,
  });
  const { handle, generation } = await domain.open(id, account.id);
  const chat = domain.send(handle, generation, {
    intent: "project.document.catalog.pipeline",
    question: "Create the debug pipeline.", attachments: [],
  });
  void chat.catch(() => {});
  try {
    const relative = ".goga/pipelines/debug.yml";
    const target = path.join(root, relative);
    const permission = await vi.waitFor(async () => {
      const pending = await domain.permissions(handle, generation);
      expect(pending).toHaveLength(1);
      return pending[0];
    }, { timeout: 5000 });
    expect(permission.path).toBe(relative);
    expect(create).not.toHaveBeenCalled();
    await expect(lstat(target)).rejects.toMatchObject({ code: "ENOENT" });
    firstConnection.abort();
    await stopped;

    expect(await domain.permissions(handle, generation)).toEqual([permission]);
    const decisions = await Promise.allSettled([
      domain.decide(handle, generation, permission.id, true),
      domain.decide(handle, generation, permission.id, true),
    ]);
    expect(decisions.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const interrupted = await chat;
    const reply = interrupted.messages.at(-1);
    expect(reply?.text).toBe(t("assistantHost.confirmedPipelineCreated", { path: relative }));
    expect(finishFromEvidence).not.toHaveBeenCalled();
    expect(interrupted.recovery).toBeDefined();
    expect(reply?.receipts?.map((receipt) => JSON.parse(receipt))).toEqual([
      { operation: "create_project_pipeline", path: relative, created: true },
    ]);
    const before = await lstat(target);
    const completed = await domain.finishFromEvidence(handle, generation, interrupted.recovery!.id);
    expect(completed.messages.at(-1)).toMatchObject({
      text: "Finished the description without another tool call.", receipts: reply?.receipts,
    });
    expect(finishFromEvidence).toHaveBeenCalledOnce();
    expect(finishFromEvidence.mock.calls[0][1].evidence).toContain(relative);
    expect(await readFile(target, "utf8")).toBe(assistantPipelineText);
    const after = await lstat(target);
    expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
    expect(create).toHaveBeenCalledOnce();
    expect(ask).toHaveBeenCalledOnce();
  } finally {
    firstConnection.abort();
    domain.dispose();
    await chat.catch(() => {});
  }
}, 15000);

it("refuses assistant pipeline traversal, extensions, and existing case aliases", async () => {
  const { host, id, root, file } = await setup(false);
  const existing = await file(".goga/pipelines/Debug.yml", "external");
  const dir = await host.assistantWorkingDirectory(id, await host.assistantOwner(id));
  for (const name of ["../escape", "extra.yml", "extra.YAML", "Debug", "debug"]) {
    await expect(host.assistantCreatePipeline(
      id, name, assistantPipelineText, dir, new AbortController().signal, async () => {},
    )).rejects.toThrow();
  }
  expect(await readFile(existing, "utf8")).toBe("external");
  expect(await readdir(path.join(root, ".goga/pipelines"))).toEqual(["Debug.yml"]);
});

it("does not write through a symlink or take over a leaf created during assistant publication", async () => {
  const { root, home, host, id } = await setup(false);
  await mkdir(path.join(root, ".goga"));
  const pipelines = path.join(root, ".goga/pipelines");
  await symlink(home, pipelines);
  const dir = await host.assistantWorkingDirectory(id, await host.assistantOwner(id));
  const invoke = () => host.assistantCreatePipeline(
    id, "raced", assistantPipelineText, dir, new AbortController().signal, async () => {},
  );
  await expect(invoke()).rejects.toThrow();
  await expect(lstat(path.join(home, "raced.yml"))).rejects.toMatchObject({ code: "ENOENT" });
  await unlink(pipelines);
  await mkdir(pipelines);
  const destination = path.join(pipelines, "raced.yml");
  const actual = await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let attempted = false;
  vi.mocked(link).mockImplementation(async (from, to) => {
    expect(String(to)).toBe(destination);
    attempted = true;
    await writeFile(destination, "external");
    return actual.link(from, to);
  });
  await expect(invoke()).rejects.toThrow();
  expect(attempted).toBe(true);
  expect(await readFile(destination, "utf8")).toBe("external");
  expect(await readdir(pipelines)).toEqual(["raced.yml"]);
});

it("rechecks an interrupted assistant turn before publishing and cleans its staged file", async () => {
  const { root, host, id } = await setup(false);
  const pipelines = path.join(root, ".goga/pipelines");
  await mkdir(pipelines, { recursive: true });
  const dir = await host.assistantWorkingDirectory(id, await host.assistantOwner(id));
  const controller = new AbortController();
  const actual =
    await vi.importActual<typeof import("node:fs/promises")>("node:fs/promises");
  let staged: string | undefined;
  let cancelledAfterLastGuard = false;
  const verify = async () => {
    const name = (await readdir(pipelines)).find((n) => n.endsWith(".tmp"));
    if (name) staged = path.join(pipelines, name);
  };
  vi.mocked(lstat).mockImplementation((async (file, options) => {
    const info = await actual.lstat(file, options);
    if (String(file) === staged && !cancelledAfterLastGuard) {
      cancelledAfterLastGuard = true;
      controller.abort();
    }
    return info;
  }) as typeof lstat);
  await expect(host.assistantCreatePipeline(
    id, "cancelled", assistantPipelineText, dir, controller.signal, verify,
  )).rejects.toThrow();
  expect(cancelledAfterLastGuard).toBe(true);
  expect(await readdir(pipelines)).toEqual([]);
});

async function pipelineInfoFixture() {
  const card = "name: Display name\ndescription: Internal text\n\n---\n\n* compile:\n    title: Internal stage name\n\n";
  const command = vi.fn(async (_: ByteCommand) => ({
    stdout: Buffer.from(card), stderr: Buffer.from("PRIVATE_HOOK_OUTPUT"), signal: null,
    exitCode: 0, processSettled: true as const,
  }));
  const runner: Runner = {
    commandBytes: command, command: () => { throw Error("Unexpected secondary command"); },
    start: () => { throw Error("Pipeline must not be launched"); }, kill: () => {},
  };
  const f = await setup(true, runner);
  const state = new DesktopStateStore(f.home, path.join(f.dir, "data"));
  const initial = await state.read(f.id);
  const exe = path.join(f.dir, "Custom Goga");
  const configured = await state.save(f.id, { executable: exe, profile: "", env: [{ key: "EXAMPLE", value: "PRIVATE_ENV" }] }, initial.version);
  const wd = await f.host.assistantWorkingDirectory(f.id, await f.host.assistantOwner(f.id));
  const rel = ".goga/pipelines/catalog.yml";
  const file = await f.file(rel, "name: Display name\ndescription: Internal text\n---\n- name: compile\n");
  const controller = new AbortController();
  const baseline = () => f.host.assistantPipelineInfoBaseline(f.id, rel, wd, controller.signal);
  const run = async (b: { version: string; settingsVersion: string }) => f.host.assistantPipelineInfo(
    f.id, rel, wd, controller.signal, b.version, b.settingsVersion,
  );
  return { ...f, wd, rel, file, exe, command, baseline, run, controller, configured, state, card };
}
it("inspects the saved pipeline with the exact configured launch argv, working folder and environment even without Git", async () => {
  const f = await pipelineInfoFixture();
  const b = await f.baseline();
  expect(f.command).not.toHaveBeenCalled();
  expect(b.version).toBe(createHash("sha256").update(await readFile(f.file)).digest("hex"));
  expect(b.settingsVersion).toBe(f.configured.version);
  expect(await f.run(b)).toEqual({ exitCode: 0, stageCount: 1, stageIds: ["compile"] });
  expect(f.command).toHaveBeenCalledTimes(1);
  expect(f.command.mock.calls[0][0]).toMatchObject({ executable: f.exe,
    args: ["pipeline", "catalog", "--info"], cwd: f.root, env: { EXAMPLE: "PRIVATE_ENV" } });
  expect(f.command.mock.calls[0][0].maxOutputBytes).toBeGreaterThan(0);
});
it("reviews only the fixed standalone Bash pipeline check and executes it with typed evidence", async () => {
  const { createDeferredActionExecutor, parsePreparedDeferredAction } = await import("../src/host/assistant/deferred-actions");
  const f = await pipelineInfoFixture();
  const executor = createDeferredActionExecutor(f.host);
  const signal = f.controller.signal, verify = async () => {};
  const action = await executor.prepare(f.id, f.wd, {
    kind: "pipeline.info", path: f.rel, launch: "bash",
  }, signal, verify);
  expect(action.permission).toMatchObject({
    label: "bash", path: f.rel, detail: "goga pipeline catalog --info", mutates: true,
  });
  expect(f.command).not.toHaveBeenCalled();
  const restored = parsePreparedDeferredAction(JSON.parse(JSON.stringify(action)));
  expect(() => parsePreparedDeferredAction({
    ...restored, permission: { ...restored.permission, label: "bash_check" },
  })).toThrow();
  const result = await executor.execute(f.id, f.wd, restored, signal, verify);
  expect(JSON.parse(result.receipt)).toEqual({
    operation: "bash", path: f.rel, check: "pipeline-info",
    exitCode: 0, stageCount: 1, stageIds: ["compile"],
  });
  expect(f.command).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    executable: "/bin/bash",
    args: ["--noprofile", "--norc", "-p", "-c", 'exec -- "$1" pipeline "$2" --info', "bash", f.exe, "catalog"],
    cwd: f.wd.path,
    env: expect.objectContaining({ EXAMPLE: "PRIVATE_ENV" }),
    maxOutputBytes: expect.any(Number),
  }));
});

it("defers a newly approved pipeline creation's exact Bash check until the later call", async () => {
  const { createDeferredActionExecutor, parsePreparedDeferredAction } = await import("../src/host/assistant/deferred-actions");
  const f = await pipelineInfoFixture();
  const executor = createDeferredActionExecutor(f.host);
  const signal = f.controller.signal, verify = async () => {};
  const rel = ".goga/pipelines/новый.yml";
  const request = { kind: "file.create", path: rel, text: assistantPipelineText, check: "pipeline-info" };
  await expect(executor.prepare(f.id, f.wd, { ...request, pipelineCreateCheckViaBash: true }, signal, verify))
    .rejects.toThrow();
  const action = await executor.prepare(f.id, f.wd, request, signal, verify,
    undefined, { pipelineCreateCheckViaBash: true });
  expect(action).toMatchObject({ pipelineCreateCheckViaBash: true, checkedVersion:
    createHash("sha256").update(request.text).digest("hex"), settingsVersion: f.configured.version });
  expect(action.permission.detail).toContain("[check] goga pipeline новый --info");
  expect(() => parsePreparedDeferredAction({ ...action, check: undefined })).toThrow();
  const restored = parsePreparedDeferredAction(JSON.parse(JSON.stringify(action)));
  expect(await executor.execute(f.id, f.wd, restored, signal, verify)).toEqual({
    value: { path: rel, created: true },
    receipt: JSON.stringify({ operation: "file.create", path: rel, created: true }),
  });
  expect(await readFile(path.join(f.root, rel), "utf8")).toBe(request.text);
  expect(f.command).not.toHaveBeenCalled();

  const check = await executor.prepare(f.id, f.wd, { kind: "pipeline.info", path: rel, launch: "bash" }, signal, verify);
  expect(check).toMatchObject({
    version: createHash("sha256").update(request.text).digest("hex"), settingsVersion: f.configured.version,
    permission: { label: "bash", detail: "goga pipeline новый --info" },
  });
  expect(JSON.parse((await executor.execute(f.id, f.wd, check, signal, verify)).receipt)).toMatchObject({
    operation: "bash", path: rel, exitCode: 0,
  });
  expect(f.command).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ executable: "/bin/bash" }));
});

it("publishes an approved repair without running the check before the later Bash call", async () => {
  const { createDeferredActionExecutor, deferPipelineEditCheck, parsePreparedDeferredAction } = await import("../src/host/assistant/deferred-actions");
  const f = await pipelineInfoFixture();
  const executor = createDeferredActionExecutor(f.host);
  const signal = f.controller.signal, verify = async () => {};
  const rel = ".goga/pipelines/каталог.yml";
  const file = path.join(f.root, rel);
  const before = await readFile(f.file, "utf8");
  await writeFile(file, before);
  const request = {
    kind: "file.edit", path: rel, check: "pipeline-info",
    edits: [{ oldText: "name: compile", newText: "name: repaired" }],
  };
  await expect(executor.prepare(f.id, f.wd, { ...request, deferPipelineCheck: true }, signal, verify)).rejects.toThrow();
  const edit = await executor.prepare(f.id, f.wd, request, signal, verify);
  if (edit.kind !== "file.edit") throw Error("Expected a prepared edit");
  const unchecked = await executor.prepare(f.id, f.wd, { ...request, check: undefined }, signal, verify);
  expect(() => parsePreparedDeferredAction({ ...unchecked, deferPipelineCheck: true })).toThrow();
  expect(edit).toHaveProperty("pipelineBaseVersion", createHash("sha256").update(before).digest("hex"));

  const reviewed = deferPipelineEditCheck(edit);
  expect(reviewed.permission.detail).toBe(edit.permission.detail.replace(
    "[check] goga pipeline 'каталог' --info", "[check] goga pipeline каталог --info",
  ));
  expect(reviewed.permission.detail).toContain("[check] goga pipeline каталог --info");
  expect(() => parsePreparedDeferredAction({ ...reviewed, permission: edit.permission })).toThrow();
  const restored = parsePreparedDeferredAction(JSON.parse(JSON.stringify(reviewed)));
  const result = await executor.execute(f.id, f.wd, restored, signal, verify);
  expect(result).toEqual({
    value: { path: rel, replaced: true },
    receipt: JSON.stringify({ operation: "workspace_replace", path: rel, written: true }),
  });
  expect(await readFile(file, "utf8")).toBe(before.replace("name: compile", "name: repaired"));
  expect(f.command).not.toHaveBeenCalled();

  const check = await executor.prepare(f.id, f.wd, { kind: "pipeline.info", path: rel, launch: "bash" }, signal, verify);
  expect(check).toMatchObject({
    version: edit.checkedVersion, settingsVersion: edit.settingsVersion,
    permission: { label: "bash", detail: "goga pipeline каталог --info" },
  });
  expect(JSON.parse((await executor.execute(f.id, f.wd, check, signal, verify)).receipt)).toMatchObject({
    operation: "bash", path: rel, exitCode: 0,
  });
  expect(f.command).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ executable: "/bin/bash" }));
});

it("keeps the automatic check for a restored checked edit from before Bash repair", async () => {
  const { createDeferredActionExecutor, parsePreparedDeferredAction } = await import("../src/host/assistant/deferred-actions");
  const f = await pipelineInfoFixture();
  const executor = createDeferredActionExecutor(f.host);
  const signal = f.controller.signal, verify = async () => {};
  const edit = await executor.prepare(f.id, f.wd, {
    kind: "file.edit", path: f.rel, check: "pipeline-info",
    oldText: "name: compile", newText: "name: repaired",
  }, signal, verify);
  if (edit.kind !== "file.edit") throw Error("Expected a prepared edit");
  const { pipelineBaseVersion: _unused, ...legacy } = edit;
  const restored = parsePreparedDeferredAction(JSON.parse(JSON.stringify(legacy)));
  const result = await executor.execute(f.id, f.wd, restored, signal, verify);
  expect(JSON.parse(result.checkReceipt!)).toMatchObject({ operation: "bash_check", path: f.rel, exitCode: 0 });
  expect(f.command).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ executable: f.exe }));
});

it("pins a failed shell syntax observation to a checked edit and rechecks only its saved text", async () => {
  const { createDeferredActionExecutor, parsePreparedDeferredAction } = await import("../src/host/assistant/deferred-actions");
  const { runScopedShellSyntaxCheck } = await import("../src/host/assistant/tools");
  const { host, id, file } = await setup(false);
  const wd = await host.assistantWorkingDirectory(id, await host.assistantOwner(id));
  const signal = new AbortController().signal, verify = async () => {};
  const path = "sample.sh";
  const script = "if true; then\n  exit 193\n";
  const saved = script + "fi\n";
  const physicalFile = await file(path, script);
  const baseline = await host.readOverviewFile(id, path);
  const observe = vi.fn<(
    value: { path: string; check: "shell-syntax"; version: string; exitCode: number }
  ) => void>();
  const tools = assistantExecutor(host)(id, async () => false, signal, verify, () => {}, wd, observe);
  await tools.call("bash_check", { path, check: "no-conflict-markers" });
  expect(observe).not.toHaveBeenCalled();
  await expect(tools.call("bash_check", { path, check: "shell-syntax" }))
    .resolves.toMatchObject({ path, check: "shell-syntax", exitCode: 2 });
  expect(observe).toHaveBeenCalledExactlyOnceWith({ path, check: "shell-syntax", exitCode: 2, version: baseline.version });

  const executor = createDeferredActionExecutor(host);
  const request = { kind: "file.edit", path, edits: [{ oldText: script, newText: saved }] };
  const observation = observe.mock.calls[0][0];
  await expect(executor.prepare(id, wd, request, signal, verify, { ...observation, version: "f".repeat(64) }))
    .rejects.toThrow();
  const edit = await executor.prepare(id, wd, request, signal, verify, observation);
  if (edit.kind !== "file.edit" || !edit.localRepairCheck) throw Error("Expected a checked edit");
  expect(edit.permission.detail).toContain("[check] bash -n");
  expect(edit.localRepairCheck.expectedSavedDigest).toBe(createHash("sha256").update(saved).digest("hex"));
  expect(() => parsePreparedDeferredAction({ ...edit, permission: { ...edit.permission, detail: path } })).toThrow();
  const { checkReceipt } = await executor.execute(id, wd, edit, signal, verify);
  expect(checkReceipt).toBeUndefined();

  expect(await runScopedShellSyntaxCheck(wd, path, signal, verify, edit.localRepairCheck.expectedSavedDigest))
    .toMatchObject({ exitCode: 0 });
  await writeFile(physicalFile, saved + "# Changed after approval\n");
  await expect(runScopedShellSyntaxCheck(wd, path, signal, verify, edit.localRepairCheck.expectedSavedDigest))
    .rejects.toThrow();
});

it("does not validate a missing, linked or stale project pipeline, or run a replacement executable after approval", async () => {
  const f = await pipelineInfoFixture();
  const b = await f.baseline();
  await writeFile(f.file, "changed");
  expect(await f.run(b)).toMatchObject({ reason: "changed" });
  const updated = await f.baseline();
  await f.state.save(f.id, { ...f.configured.value, executable: "different" }, f.configured.version);
  expect(await f.run(updated)).toMatchObject({ reason: "changed" });
  expect((await f.host.assistantPipelineInfoBaseline(f.id, ".goga/pipelines/not-present.yml", f.wd, f.controller.signal)).version).toBe("missing");
  for (const rel of [".goga/pipelines/--list.yml", ".goga/workflows/catalog.yml", ".goga/pipelines/a/b.yml"])
    await expect(f.host.assistantPipelineInfoBaseline(f.id, rel, f.wd, f.controller.signal)).rejects.toThrow();
  await unlink(f.file); const other = path.join(f.dir, "outside.yml"); await writeFile(other, "outside"); await symlink(other, f.file);
  await expect(f.baseline()).rejects.toThrow();
  expect(f.command).not.toHaveBeenCalled();
});
it("does not expose command text or claim validation of malformed output or a file changed during the check", async () => {
  const f = await pipelineInfoFixture();
  const result = { signal: null, processSettled: true as const, stderr: Buffer.from("PRIVATE_FAILURE"), stdout: Buffer.from("invalid output") };
  const b = await f.baseline();
  f.command.mockResolvedValueOnce({ ...result, exitCode: 17 });
  expect(await f.run(b)).toEqual({ exitCode: 17, reason: "command_failed", diagnostic: {code: "command_error"} });
  f.command.mockResolvedValueOnce({ ...result, stderr: Buffer.from("Error: while parsing a block mapping in SECRET.yml, line 9, column 2: SECRET_PAYLOAD"), exitCode: 1 });
  expect(await f.run(b)).toEqual({exitCode: 1, reason: "command_failed", diagnostic: {code: "invalid_yaml", line: 9, column: 2}});
  f.command.mockResolvedValueOnce({ ...result, stderr: Buffer.from("Error: interactive key is forbidden in stage body; use communication"), exitCode: 1 });
  expect(await f.run(b)).toEqual({exitCode: 1, reason: "command_failed", diagnostic: {code: "invalid_pipeline", hint: "use_communication"}});
  const withStages = (ids: string[]) => Buffer.from("name: X\ndescription: X\n\n---\n\n" + ids.map(id => "* " + id + ":\n    title: Internal " + id).join("\n") + "\n");
  f.command.mockResolvedValueOnce({ ...result, stdout: withStages(["first", "second", "третий"]), exitCode: 0 });
  expect(await f.run(b)).toEqual({exitCode: 0, stageCount: 3, stageIds: ["first", "second", "третий"]});
  f.command.mockResolvedValueOnce({ ...result, stdout: Buffer.from("name: X\ndescription: X\n\n---\n\n* multiline:\n    title: Line one\nline two\n* empty:\n    title: \n"), exitCode: 0 });
  expect(await f.run(b)).toEqual({exitCode: 0, stageCount: 2, stageIds: ["multiline", "empty"]});
  const manyStages = Array.from({ length: 250 }, (_, i) => "s" + i);
  f.command.mockResolvedValueOnce({ ...result, stdout: withStages(manyStages), exitCode: 0 });
  expect(await f.run(b)).toEqual({exitCode: 0, stageCount: manyStages.length, stageIds: manyStages});
  f.command.mockResolvedValueOnce({ ...result, stdout: withStages(Array.from({ length: 1500 }, (_, i) => "long-stage-" + i)), exitCode: 0 });
  expect(await f.run(b)).toEqual({exitCode: 0, reason: "output_limit"});
  f.command.mockResolvedValueOnce({ ...result, stdout: withStages(["first", "PRIVATE_ENV"]), exitCode: 0 });
  expect(await f.run(b)).toEqual({exitCode: 0, reason: "invalid_card"});
  f.command.mockResolvedValueOnce({ ...result, exitCode: 0 });
  expect(await f.run(b)).toMatchObject({ reason: "invalid_card" });
  f.command.mockImplementationOnce(async () => {
    expect(readSignal()).toBeDefined();
    await writeFile(f.file, "other");
    return { ...result, stdout: Buffer.from(f.card), exitCode: 0 };
  });
  expect(await f.run(b)).toMatchObject({ reason: "changed" });
  f.controller.abort();
  await expect(f.run(b)).rejects.toThrow();
});

it("runs a configured Bash launcher in the real synthetic topic and never selects its original or sibling", async () => {
  await withAssistantConflict(async f => {
    const dir = path.dirname(f.home);
    const dataDir = path.join(dir, "data");
    const wd = await f.svc.assistantWorkingDirectory(f.ref, f.owner);
    const rel = ".goga/pipelines/in-copy.yml";
    await mkdir(path.dirname(path.join(wd.path, rel)), { recursive: true });
    await writeFile(path.join(wd.path, rel), "topic-only source\n");
    const wrapper = path.join(dir, "configured $(printf unintended) launcher");
    const initializationFile = path.join(dir, "shell startup must not run");
    await writeFile(initializationFile, "printf unexpected > " + JSON.stringify(path.join(wd.path, "startup-ran")) + "\n");
    await writeFile(wrapper, [
      "#!/bin/bash", "set -eu",
      '[[ $# == 3 && $1 == pipeline && $2 == in-copy && $3 == --info ]]',
      '[[ "$TEST_OPTION" == ok && "$(cat .goga/pipelines/in-copy.yml)" == "topic-only source" ]]',
      "printf 'name: Topic\ndescription: Synthetic\n\n---\n\n* example:\n    title: Test\n\ntools: example\n'",
    ].join("\n"));
    await chmod(wrapper, 0o700);
    const state = new DesktopStateStore(f.home, dataDir);
    const prev = await state.read(f.ref.projectId);
    await state.save(f.ref.projectId, { executable: wrapper, profile: "", env: [
      { key: "TEST_OPTION", value: "ok" }, { key: "BASH_ENV", value: initializationFile },
      { key: "ENV", value: initializationFile },
    ] }, prev.version);
    const host = new HostService({ home: f.home, dataDir, shellPath: async () => "/usr/bin:/bin" });
    try {
      const signal = new AbortController().signal;
      const {version, settingsVersion} = await host.assistantPipelineInfoBaseline(f.ref, rel, wd, signal);
      expect(await host.assistantPipelineInfo(f.ref, rel, wd, signal, version, settingsVersion, "bash")).toEqual({exitCode: 0, stageCount: 1, stageIds: ["example"]});
      await expect(lstat(path.join(wd.path, "startup-ran"))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await host.assistantPipelineInfo(f.ref.projectId, rel, wd, signal, version, settingsVersion, "bash")).toMatchObject({reason: "changed"});
      await f.assertUntouched();
    } finally { await host.dispose(); }
  });
}, 60_000);

it("creates workflow, pipeline and regular text with one reviewed workspace-relative file action", async () => {
  const { createDeferredActionExecutor, parsePreparedDeferredAction } = await import("../src/host/assistant/deferred-actions");
  const { verifiedReceipt } = await import("../src/host/assistant/turn-tool-activity");
  const { host, id, root } = await setup(false);
  const wd = await host.assistantWorkingDirectory(id, await host.assistantOwner(id));
  const signal = new AbortController().signal, verify = async () => {};
  const executor = createDeferredActionExecutor(host);
  await mkdir(path.join(root, "notes"));
  const workflow = "{% if enabled %}\nworker:\n  agent: qwen\n{% endif %}\n";
  for (const [file, text] of [[".goga/workflows/report.yml", workflow], [".goga/pipelines/report.yml", assistantPipelineText], ["notes/process.md", "# Process\n"]]) {
    const prepared = await executor.prepare(id, wd, { kind: "file.create", path: file, text }, signal, verify);
    expect(prepared.permission).toMatchObject({ label: "file.create", path: file });
    expect(prepared.permission.detail).toContain(text);
    expect(() => parsePreparedDeferredAction({ ...prepared, path: "other.txt" })).toThrow();
    await expect(lstat(path.join(root, file))).rejects.toMatchObject({ code: "ENOENT" });
    const thawed = parsePreparedDeferredAction(JSON.parse(JSON.stringify(prepared)));
    const { receipt } = await executor.execute(id, wd, thawed, signal, verify);
    expect(verifiedReceipt(receipt, "file.create")).toBe(true);
    expect(JSON.parse(receipt)).toEqual({ operation: "file.create", path: file, created: true });
    await expect(executor.execute(id, wd, thawed, signal, verify)).rejects.toThrow();
    expect(await readFile(path.join(root, file), "utf8")).toBe(text);
  }
  for (const file of ["../outside", "/absolute", ".git/hooks/pre-commit", ".env.local", ".goga/profiles/demo.yml", ".goga/config.yml",
    ".goga/workflows/nested/hidden.yml", ".goga/pipelines/bad.yaml"]) {
    await expect(executor.prepare(id, wd, { kind: "file.create", path: file, text: "demo" }, signal, verify)).rejects.toThrow();
  }
  const other = await setup(false);
  await symlink(other.root, path.join(root, "linked"));
  await expect(executor.prepare(id, wd, { kind: "file.create", path: "linked/escaped", text: "never" }, signal, verify)).rejects.toThrow();
  const otherWd = await other.host.assistantWorkingDirectory(other.id, await other.host.assistantOwner(other.id));
  await expect(host.assistantCreateWorkspaceFile(id, "wrong-owner", "never", otherWd, signal, verify)).rejects.toThrow();
  await expect(lstat(path.join(other.root, "escaped"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(path.join(root, "wrong-owner"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(executor.prepare(id, wd, { kind: "file.create", path: "missing-parent/entry", text: "never" }, signal, verify)).rejects.toThrow();
  await expect(executor.prepare(id, wd, { kind: "file.create", path: "notes/innocent", text: "binary\u0000" }, signal, verify)).rejects.toThrow();
  await expect(executor.prepare(id, wd, { kind: "file.create", path: "notes/innocent", text: "ok", check: "pipeline-info" }, signal, verify)).rejects.toThrow();
  const pending = await executor.prepare(id, wd, { kind: "file.create", path: "notes/changed", text: "requested" }, signal, verify);
  await writeFile(path.join(root, "notes/changed"), "from another process");
  await expect(executor.execute(id, wd, pending, signal, verify)).rejects.toThrow();
  expect(await readFile(path.join(root, "notes/changed"), "utf8")).toBe("from another process");
});
