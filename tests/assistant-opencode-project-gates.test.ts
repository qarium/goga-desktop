import { afterEach, expect, test, vi } from "vitest";
import { createOpenCodeEditorLeaseGate } from "../src/renderer/assistant/opencode-editor-leases";
import { createSettingsDocuments, type DocumentSource } from "../src/renderer/settings-documents";

const scope = {
  projectId: "project", year: "2026", topic: "work", branch: "work",
  contextId: "ctx-" + "a".repeat(64), revision: "92e3dc5c-a7d9-40c1-8971-f03db8a74884",
};
const other = { ...scope, contextId: "ctx-" + "b".repeat(64) };
const file = ".goga/pipelines/verify.yml";
const source = (context = scope): DocumentSource => ({
  scope: "project", projectId: context.projectId, context,
  target: { kind: "pipeline", name: "verify" },
});
const doc = { exists: true, version: "a".repeat(64), relativePath: file, text: "initial\n" };
function deferred<T>() {
  let resolve!: (value: T) => void;
  return { promise: new Promise<T>(done => { resolve = done; }), resolve };
}
afterEach(() => vi.unstubAllGlobals());

test("Project draft/rename/save do not start against a leased path, unrelated topics are unaffected", async () => {
  const gate = createOpenCodeEditorLeaseGate();
  const docs = createSettingsDocuments(gate);
  const api = {
    saveProjectDocument: vi.fn(async () => doc),
    renameProjectDocument: vi.fn(async () => ({ ...doc, relativePath: ".goga/pipelines/renamed.yml" })),
  };
  vi.stubGlobal("window", { goga: api });
  for (const context of [scope, other]) {
    docs.createPipeline(context, "verify", []);
    await docs.save(source(context));
  }
  const publication = deferred<void>();
  const waiting = gate.withPublication(scope, file, () => !docs.hasUnsavedFile(scope, file), () => publication.promise);
  expect(docs.isPublicationLocked(source())).toBe(true);
  expect(docs.isPublicationLocked(source(other))).toBe(false);
  docs.edit(source(), "must not change");
  docs.edit(source(other), "may change");
  expect(docs.get(source()).text).toBe(doc.text);
  expect(docs.get(source(other)).text).toBe("may change");
  await expect(docs.save(source())).resolves.toBe(false);
  await expect(docs.rename(source(), "renamed")).rejects.toThrow();
  expect(api.saveProjectDocument).toHaveBeenCalledTimes(2);
  expect(api.renameProjectDocument).not.toHaveBeenCalled();
  publication.resolve();
  await waiting;
  docs.edit(source(), "unlocked");
  expect(docs.get(source()).text).toBe("unlocked");
});

test("an already running Project rename guards both endpoints until the host finishes", async () => {
  const gate = createOpenCodeEditorLeaseGate();
  const docs = createSettingsDocuments(gate);
  const completeRename = deferred<typeof doc>();
  const api = {
    saveProjectDocument: vi.fn(async () => doc),
    renameProjectDocument: vi.fn(() => completeRename.promise),
  };
  vi.stubGlobal("window", { goga: api });
  docs.createPipeline(scope, "verify", []);
  await docs.save(source());
  const dest = ".goga/pipelines/renamed.yml";
  const rename = docs.rename(source(), "renamed");
  const publish = vi.fn(async () => {});
  await expect(gate.withPublication(scope, file, () => true, publish)).rejects.toThrow();
  await expect(gate.withPublication(scope, dest, () => true, publish)).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
  completeRename.resolve({ ...doc, relativePath: dest });
  await rename;
  await expect(gate.withPublication(scope, dest, () => true, publish)).resolves.toBeUndefined();
});
