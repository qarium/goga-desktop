import { expect, test, vi } from "vitest";
import { createOpenCodeEditorLeaseGate } from "../src/renderer/assistant/opencode-editor-leases";
import { createOverviewStore, type OverviewAPI } from "../src/renderer/overview/store";
const scope = {
  projectId: "project", year: "2026", topic: "work", branch: "work",
  contextId: "ctx-" + "a".repeat(64), revision: "92e3dc5c-a7d9-40c1-8971-f03db8a74884",
};
const file = ".goga/pipelines/verify.yml";
const doc = { exists: true, version: "a".repeat(64), relativePath: file, text: "initial\n" };
const dir = (path: string) => ({ path, entries: [], truncated: false });
function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(done => { resolve = done; }), resolve };
}
function fixture() {
  const save = deferred<typeof doc>();
  const api = {
    readOverviewFile: vi.fn(async () => doc),
    saveOverviewFile: vi.fn(() => save.promise),
    createOverviewEntry: vi.fn(async () => ({ ...doc })),
    listOverviewDirectory: vi.fn(async (_scope, path: string) => dir(path)),
  };
  const gate = createOpenCodeEditorLeaseGate();
  const store = createOverviewStore(api as unknown as OverviewAPI, scope, undefined, gate);
  return { store, gate, api, save };
}

test("Overview does not admit an edit, save, file copy or folder create overlapping a live publication", async () => {
  const { store, gate, api } = fixture();
  await store.open(file);
  const pending = deferred<void>();
  const publishing = gate.withPublication(scope, file, () => true, () => pending.promise);
  expect(store.isPublicationLocked(file)).toBe(true);
  store.edit(file, "must not edit");
  expect(store.getSnapshot().files[file].text).toBe(doc.text);
  await expect(store.save(file)).resolves.toBe(false);
  await expect(store.create(".goga/pipelines", "directory")).resolves.toBe(false);
  await expect(store.saveCopy(file, file)).resolves.toBe(false);
  expect(api.saveOverviewFile).not.toHaveBeenCalled();
  expect(api.createOverviewEntry).not.toHaveBeenCalled();
  pending.resolve();
  await publishing;
  store.edit(file, "accepted");
  expect(store.getSnapshot().files[file].text).toBe("accepted");
});

test("Overview tracks queued saves and explicit multiple tree destinations before starting publication", async () => {
  const { store, gate, api, save } = fixture();
  await store.open(file);
  const saving = store.save(file);
  const publish = vi.fn(async () => {});
  // The save is queued on its editor's promise; ownership must be held now.
  await expect(gate.withPublication(scope, file, () => true, publish)).rejects.toThrow();
  save.resolve(doc);
  await expect(saving).resolves.toBe(true);
  expect(api.saveOverviewFile).toHaveBeenCalledTimes(1);
  const rename = store.beginEditorMutation(scope, [".goga/new", ".goga/pipelines"]);
  expect(rename).not.toBeNull();
  await expect(gate.withPublication(scope, file, () => true, publish)).rejects.toThrow();
  rename?.();
  await expect(gate.withPublication(scope, file, () => true, publish)).resolves.toBeUndefined();
});
