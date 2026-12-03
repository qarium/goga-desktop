import { expect, test, vi } from "vitest";
import { createOpenCodeEditorLeaseGate } from "../src/renderer/assistant/opencode-editor-leases";

const scope = {
  projectId: "project", year: "2026", topic: "work", branch: "work",
  contextId: "ctx-" + "a".repeat(64), revision: "92e3dc5c-a7d9-40c1-8971-f03db8a74884",
};
const other = { ...scope, contextId: "ctx-" + "b".repeat(64) };
const revision = { ...scope, revision: "201a5b44-0337-487d-afb3-24f303637b17" };
const file = ".goga/pipelines/Résumé.yml";
const alias = ".GOGA/Pipelines/RE\u0301SUME\u0301.yml";
const parent = ".goga/pipelines";
function defer<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return { promise, resolve, reject };
}

test("holds a clean path through real async completion; only matching topic or directory mutations are blocked", async () => {
  const gate = createOpenCodeEditorLeaseGate();
  const pending = defer<number>();
  const check = vi.fn(() => {
    expect(gate.isLocked(scope, file)).toBe(true);
    return true;
  });
  const work = vi.fn(() => pending.promise);
  const saving = gate.withPublication(scope, file, check, work);
  expect(work).toHaveBeenCalledTimes(1);
  expect(check).toHaveBeenCalledTimes(1);
  expect(gate.isLocked(revision, alias)).toBe(true);
  expect(gate.isLocked(other, alias)).toBe(false);
  expect(gate.beginEditorMutation(scope, [parent])).toBeNull();
  expect(gate.beginEditorMutation(scope, [".goga/elsewhere.yml", alias])).toBeNull();
  expect(gate.beginEditorMutation(scope, [".goga/elsewhere.yml"])).not.toBeNull();
  expect(gate.beginEditorMutation(other, [alias])).not.toBeNull();
  expect(gate.beginEditorMutation(scope.projectId, [alias])).not.toBeNull();
  await expect(gate.withPublication(revision, alias, () => true, work)).rejects.toThrow();
  pending.resolve(42);
  await expect(saving).resolves.toBe(42);
  expect(gate.isLocked(revision, alias)).toBe(false);
  expect(gate.beginEditorMutation(scope, [alias])).not.toBeNull();
});

test("existing saves/renames block leasing until their permits settle", async () => {
  const gate = createOpenCodeEditorLeaseGate();
  const finish1 = gate.beginEditorMutation(scope, ["not-related", parent]);
  const finish2 = gate.beginEditorMutation(scope, [file]);
  expect(finish1).not.toBeNull();
  expect(finish2).not.toBeNull();
  const check = vi.fn(() => true);
  const write = vi.fn(async () => {});
  await expect(gate.withPublication(scope, file, check, write)).rejects.toThrow();
  finish1?.();
  finish1?.();
  await expect(gate.withPublication(scope, file, check, write)).rejects.toThrow();
  expect(check).not.toHaveBeenCalled();
  expect(write).not.toHaveBeenCalled();
  finish2?.();
  await expect(gate.withPublication(scope, file, check, write)).resolves.toBeUndefined();
});

test("dirty, missing proof, invalid scope, or host rejection never leaves a stuck lease", async () => {
  const gate = createOpenCodeEditorLeaseGate();
  const write = vi.fn(async () => {});
  await expect(gate.withPublication(scope.projectId, file, () => true, write)).rejects.toThrow();
  await expect(gate.withPublication(scope, "../outside", () => true, write)).rejects.toThrow();
  await expect(gate.withPublication(scope, file, () => false, write)).rejects.toThrow();
  await expect(gate.withPublication(scope, file, () => { throw Error("renderer vanished"); }, write)).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  expect(gate.isLocked(scope, file)).toBe(false);
  await expect(gate.withPublication(scope, file, () => true, async () => { throw Error("host rejected"); })).rejects.toThrow("host rejected");
  expect(gate.isLocked(scope, file)).toBe(false);
});
