import { DOCUMENT_SAVE_CONFLICT_PREFIX } from "../src/shared/project-documents";
import { it, expect, vi } from "vitest";
import { createOverviewStore } from "../src/renderer/overview/store";
function setup() {
  const document = (p: string, text: string) => ({
    relativePath: p,
    text,
    version: "v-" + p,
    exists: true,
  });
  const api = {
    listOverviewDirectory: vi.fn(async (_s: any, p: string) => ({
      path: p,
      entries: [],
      truncated: false,
    })),
    readOverviewFile: vi.fn(async (_s: any, p: string) => document(p, "disk")),
    readOverviewSchema: vi.fn(async () => []),
    readOverviewContract: vi.fn(async () => ({})),
    saveOverviewFile: vi.fn(),
    createOverviewEntry: vi.fn(
      async (_s: any, p: string, _k: any, text: string) => document(p, text),
    ),
  };
  return { store: createOverviewStore(api as any, "p"), api };
}
it("remaps renamed folder tabs with fresh baselines while preserving drafts and editor memory", async () => {
  const { store, api } = setup();
  await store.open("src/a.ts");
  await store.open("src/b.ts");
  store.edit("src/a.ts", "draft");
  const memory = store.getSnapshot().files["src/a.ts"].memory;
  memory.scrollTop = 42;
  await store.applyFileAction("rename", ["src"], "next");
  const s = store.getSnapshot();
  expect(s.order).toEqual(["next/a.ts", "next/b.ts"]);
  expect(s.active).toBe("next/b.ts");
  expect(s.files["next/a.ts"].text).toBe("draft");
  expect(s.files["next/a.ts"].document.relativePath).toBe("next/a.ts");
  expect(s.files["next/a.ts"].memory).toBe(memory);
  expect(s.files["src/a.ts"]).toBeUndefined();
  expect(api.readOverviewFile).toHaveBeenCalledWith("p", "next/a.ts");
});
it("closes clean trashed tabs, retains dirty text as unavailable, and permits save copy", async () => {
  const { store, api } = setup();
  await store.open("src/a.ts");
  await store.open("src/b.ts");
  store.edit("src/a.ts", "draft");
  await store.applyFileAction("trash", ["src"]);
  const s = store.getSnapshot();
  expect(s.order).toEqual(["src/a.ts"]);
  expect(s.files["src/a.ts"].text).toBe("draft");
  expect(s.files["src/a.ts"].document.exists).toBe(false);
  expect(await store.save("src/a.ts")).toBe(false);
  expect(api.saveOverviewFile).not.toHaveBeenCalled();
  expect(await store.saveCopy("src/a.ts", "copy.ts")).toBe(true);
  expect(api.createOverviewEntry).toHaveBeenCalledWith(
    "p",
    "copy.ts",
    "file",
    "draft",
  );
});
it("retains an unreadable renamed destination draft without enabling stale saves", async () => {
  const { store, api } = setup();
  await store.open("src/a.ts");
  store.edit("src/a.ts", "draft");
  api.readOverviewFile.mockRejectedValueOnce(Error("unavailable"));
  await store.applyFileAction("rename", ["src/a.ts"], "src/new.ts");
  expect(store.getSnapshot().files["src/new.ts"].text).toBe("draft");
  expect(await store.save("src/new.ts")).toBe(false);
  expect(api.saveOverviewFile).not.toHaveBeenCalled();
});
it("never replaces an existing destination draft after trash and a rename into the same disk path", async () => {
  const { store } = setup();
  await store.open("a.ts");
  store.edit("a.ts", "original draft");
  await store.applyFileAction("trash", ["a.ts"]);
  await store.open("b.ts");
  store.edit("b.ts", "second draft");
  await expect(
    store.applyFileAction("rename", ["b.ts"], "a.ts"),
  ).rejects.toThrow(/черновик/i);
  const s = store.getSnapshot();
  expect(s.files["a.ts"].text).toBe("original draft");
  expect(s.files["b.ts"].text).toBe("second draft");
  expect(new Set(s.order).size).toBe(s.order.length);
  expect(await store.save("b.ts")).toBe(false);
});
it("preserves an existing destination child draft during a late folder rename collision", async () => {
  const { store } = setup();
  await store.open("next/a.ts");
  store.edit("next/a.ts", "destination draft");
  await store.applyFileAction("trash", ["next"]);
  await store.open("old/a.ts");
  store.edit("old/a.ts", "source draft");
  await expect(
    store.applyFileAction("rename", ["old"], "next"),
  ).rejects.toThrow(/черновик/i);
  expect(store.getSnapshot().files["next/a.ts"].text).toBe("destination draft");
  expect(store.getSnapshot().files["old/a.ts"].text).toBe("source draft");
  expect(new Set(store.getSnapshot().order).size).toBe(
    store.getSnapshot().order.length,
  );
});

it("keeps source text, baseline and editor memory after a readable save conflict", async () => {
  const { store, api } = setup();
  await store.open("src/a.ts");
  store.edit("src/a.ts", "unsaved source");
  const memory = store.getSnapshot().files["src/a.ts"].memory;
  memory.scrollTop = 42;
  const reason =
    "Конфликт сохранения: файл изменился после открытия. Файл не перезаписан. Обновите файл перед повторным сохранением.";
  api.saveOverviewFile.mockRejectedValueOnce(
    Error(
      `Error invoking remote method 'goga:save-overview-file': Error: ${DOCUMENT_SAVE_CONFLICT_PREFIX}${reason}`,
    ),
  );
  expect(await store.save("src/a.ts")).toBe(false);
  const file = store.getSnapshot().files["src/a.ts"];
  expect(file.text).toBe("unsaved source");
  expect(file.document.text).toBe("disk");
  expect(file.document.version).toBe("v-src/a.ts");
  expect(file.memory).toBe(memory);
  expect(file.memory.scrollTop).toBe(42);
  expect(file.error).toBe(reason + " Ваш черновик остался в редакторе.");
  expect(api.saveOverviewFile).toHaveBeenCalledTimes(1);
  store.dispose();
});
it("refreshes pasted paths and invalidates in-flight reads without changing open draft memory", async () => {
  const { store, api } = setup();
  await store.loadDirectory("");
  await store.open("open.ts");
  store.edit("open.ts", "unsaved");
  const memory = store.getSnapshot().files["open.ts"].memory;
  let release!: (value: any) => void;
  api.listOverviewDirectory.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const old = store.loadDirectory("");
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  expect((store as any).applyPaste).toBeTypeOf("function");
  await store.applyPaste(["new/a"], "p");
  release({
    path: "",
    entries: [{ path: "stale", name: "stale", kind: "file" }],
    truncated: false,
  });
  await old;
  const state = store.getSnapshot();
  expect(state.directories[""].entries).toEqual([]);
  expect(state.files["open.ts"].text).toBe("unsaved");
  expect(state.files["open.ts"].memory).toBe(memory);
  expect(api.listOverviewDirectory).toHaveBeenCalledWith("p", "new");
});
it("ignores paste completion for an old revision of the SAME store, retaining new revision state", async () => {
  const { api } = setup();
  const owner = {
    projectId: "p",
    year: "2026",
    topic: "t",
    branch: "t",
    contextId: "ctx",
    revision: "old",
  };
  const mutation = vi.fn();
  const store = createOverviewStore(api as any, owner, mutation);
  await store.loadDirectory("");
  await store.open("open.ts");
  store.edit("open.ts", "draft");
  store.setScope({ ...owner, revision: "new" });
  const snapshot = store.getSnapshot();
  api.listOverviewDirectory.mockClear();
  api.readOverviewSchema.mockClear();
  await (store as any).applyPaste(["late/new"], owner);
  expect(store.getSnapshot()).toBe(snapshot);
  expect(api.listOverviewDirectory).not.toHaveBeenCalled();
  expect(api.readOverviewSchema).not.toHaveBeenCalled();
  expect(mutation).not.toHaveBeenCalled();
});
it("does not start later paste refresh reads in a new revision if scope changes during refresh", async () => {
  const { api } = setup();
  const owner = {
    projectId: "p",
    year: "2026",
    topic: "t",
    branch: "t",
    contextId: "ctx",
    revision: "old",
  };
  const store = createOverviewStore(api as any, owner);
  let release!: (value: any) => void;
  api.listOverviewDirectory.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        release = resolve;
      }),
  );
  const pending = (store as any).applyPaste(["first/a", "second/b"], owner);
  await vi.waitFor(() => expect(release).toBeTypeOf("function"));
  store.setScope({ ...owner, revision: "new" });
  api.listOverviewDirectory.mockClear();
  api.readOverviewSchema.mockClear();
  release({ path: "first", entries: [], truncated: false });
  await pending;
  expect(api.listOverviewDirectory).not.toHaveBeenCalled();
  expect(api.readOverviewSchema).not.toHaveBeenCalled();
});

it("flushes current-text versions on edit, reload, rename, trash and close, never saving for a query", async () => {
  const { store, api } = setup();
  const docs = () => store.navigationDocuments(path => path.endsWith(".ts") ? "typescript" : null);
  await store.open("src/a.ts"); await store.open("readme.md");
  const first = docs()[0];
  store.edit("src/a.ts", "// hidden draft\n");
  const edited = docs()[0];
  expect(edited).toMatchObject({ path: first.path, languageId: "typescript", text: "// hidden draft\n" });
  expect(edited.version).toBeGreaterThan(first.version);
  await store.applyFileAction("rename", ["src"], "next");
  expect(docs()).toHaveLength(1);
  expect(docs()[0]).toMatchObject({ path: "next/a.ts", text: edited.text });
  await store.refreshFile("next/a.ts", true);
  expect(docs()[0].version).toBeGreaterThan(edited.version);
  expect(docs()[0].text).toBe("disk");
  await store.open("b.ts"); store.edit("b.ts", "retained after trash");
  await store.applyFileAction("trash", ["b.ts"]);
  expect(docs().map(d => d.path)).toEqual(["next/a.ts"]);
  store.close(["next/a.ts"]);
  expect(docs()).toEqual([]);
  expect(api.saveOverviewFile).not.toHaveBeenCalled();
});

it("only previews large Overview files, including after switching tabs and refreshing", async () => {
  const {store,api} = setup();
  const name = "logs/pytest.log";
  const document = {relativePath:name,text:"disk log",version:"large",exists:true};
  api.readOverviewFile.mockImplementationOnce(async () => ({...document,readOnly:true}));
  await store.open(name);
  await store.open("main.go");
  store.activate(name);
  store.edit(name,"new content");
  expect(store.getSnapshot().files[name].text).toBe("disk log");
  expect(await store.save(name)).toBe(false);
  expect(api.saveOverviewFile).not.toHaveBeenCalled();
  expect(store.navigationDocuments(() => "python").map(d => d.path)).not.toContain(name);
  await store.refreshFile(name, false);
  store.edit(name,"now editable");
  expect(store.getSnapshot().files[name].text).toBe("now editable");
});

it("keeps the host preview error without Electron details or a nonexistent draft on initial open", async () => {
  const {store,api} = setup();
  api.readOverviewFile.mockRejectedValueOnce(Error("Error invoking remote method 'goga:read-request': Error: Not a UTF-8 text file"));
  await store.open("logs/pytest.log");
  const file = store.getSnapshot().files["logs/pytest.log"];
  expect(file.error).toBe("Not a UTF-8 text file");
  expect(file.changedExternally).toBeFalsy();
  expect(file.failureSource?.diagnosticOperation).toBe("file.read");
});

function pageMetadata(version: string) {
  return { relativePath: "pytest.log", text: "", version, exists: true,
    readOnly: true, paged: { size: 25 * 1024 * 1024 } };
}

it("publishes a new paged file version even when its byte count does not change", async () => {
  const { api, store } = setup();
  api.readOverviewFile.mockResolvedValueOnce(pageMetadata("first"));
  await store.open("pytest.log");
  const previous = store.getPresentation().files["pytest.log"];
  expect(previous.paged).toEqual({ version: "first", size: 25 * 1024 * 1024 });
  api.readOverviewFile.mockResolvedValueOnce(pageMetadata("next"));
  await store.refreshFile("pytest.log");
  expect(store.getPresentation().files["pytest.log"].paged).toEqual({ ...previous.paged, version: "next" });
  store.edit("pytest.log", "overwritten");
  expect(store.getSnapshot().files["pytest.log"].text).toBe("");
  expect(await store.saveCopy("pytest.log", "empty-copy.log")).toBe(false);
  expect(api.createOverviewEntry).not.toHaveBeenCalled();
});

it("does not hand a paged file's empty placeholder to code navigation", async () => {
  const { api, store } = setup();
  const beforeReveal = vi.fn(() => true);
  await store.open("source.ts");
  api.readOverviewFile.mockResolvedValueOnce(pageMetadata("large"));
  expect(await store.revealNavigationFile("pytest.log", () => true, beforeReveal)).toBe(false);
  expect(store.getSnapshot().active).toBe("source.ts");
  api.readOverviewFile.mockResolvedValueOnce(pageMetadata("large"));
  await store.open("pytest.log");
  store.activate("source.ts");
  expect(await store.revealNavigationFile("pytest.log", () => true, beforeReveal)).toBe(false);
  expect(beforeReveal).not.toHaveBeenCalled();
  expect(store.getSnapshot().active).toBe("source.ts");
});

it("preserves a draft if the on-disk file grows into a paged file, even for an empty draft", async () => {
  const { api, store } = setup();
  await store.open("pytest.log");
  store.edit("pytest.log", "");
  api.readOverviewFile.mockResolvedValue(pageMetadata("large"));
  await store.refreshAll();
  expect(store.getPresentation().files["pytest.log"]).toMatchObject({ changedExternally: true, dirty: true, readOnly: false });
  await expect(store.verifyDiskForLeave("pytest.log", true)).rejects.toThrow();
  expect(store.getPresentation().files["pytest.log"].dirty).toBe(true);
  expect(api.saveOverviewFile).not.toHaveBeenCalled();
});

it("keeps a draft editable after rename if the disk version now opens in pages", async () => {
  const { api, store } = setup();
  await store.open("pytest.log");
  store.edit("pytest.log", "my draft");
  api.readOverviewFile.mockResolvedValue({ ...pageMetadata("large"), relativePath: "out.log" });
  await store.applyFileAction("rename", ["pytest.log"], "out.log");
  expect(store.getSnapshot().files["out.log"].text).toBe("my draft");
  expect(store.getPresentation().files["out.log"]).toMatchObject({ dirty: true, readOnly: false, changedExternally: true });
  expect(api.saveOverviewFile).not.toHaveBeenCalled();
});
