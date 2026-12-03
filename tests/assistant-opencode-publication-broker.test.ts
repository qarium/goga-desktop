import { expect, it, vi } from "vitest";
import { createOpenCodePublicationBroker } from "../src/main/opencode-publication-broker";
import { createOpenCodeEditorLeaseGate } from "../src/renderer/assistant/opencode-editor-leases";
import { publishOpenCodeEditorTicket } from "../src/renderer/assistant/opencode-publication-client";

const scope = {
  projectId: "p",
  year: "2026",
  topic: "topic",
  branch: "topic",
  contextId: "ctx-" + "1".repeat(64),
  revision: "e88a47f5-e7dc-4e48-9dfd-ecb3f45c4f53",
};
const path = ".goga/pipelines/development.yml";
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { resolve, promise };
}

it("accepts one exact renderer ticket and holds the editor lock through final host settlement", async () => {
  const host = createOpenCodePublicationBroker();
  const doc = host.enroll();
  const renderer = createOpenCodeEditorLeaseGate();
  const entered = deferred<void>(),
    finish = deferred<void>();
  const write = vi.fn(async () => {});
  const offer = host.issue(
    doc,
    scope,
    path,
    async ({ acquire, beforePublish }) => {
      expect(await acquire(scope, "other.yml")).toBeNull();
      const lease = (await acquire(scope, path))!;
      entered.resolve();
      await finish.promise;
      lease.assertActive();
      beforePublish();
      await write();
      lease.release();
      return "complete";
    },
  );
  const submit = (ticket: typeof offer) => host.submit(doc, ticket);
  await expect(submit({ ...offer, path: "other.yml" })).rejects.toThrow();
  expect(write).not.toHaveBeenCalled();
  const publication = publishOpenCodeEditorTicket(
    renderer,
    offer,
    () => true,
    submit,
  );
  await entered.promise;
  expect(renderer.beginEditorMutation(scope, [".goga/pipelines"])).toBeNull();
  await expect(submit(offer)).rejects.toThrow();
  finish.resolve();
  expect(await publication).toBe("complete");
  expect(renderer.beginEditorMutation(scope, [path])).toBeTypeOf("function");
  expect(write).toHaveBeenCalledTimes(1);
});

it("blocks a dirty editor and active same-path renderer mutation without IPC", async () => {
  const host = createOpenCodePublicationBroker();
  const renderer = createOpenCodeEditorLeaseGate();
  const ticket = host.issue(host.enroll(), scope, path, async () => "never");
  const submit = vi.fn(async () => "never");
  await expect(
    publishOpenCodeEditorTicket(renderer, ticket, () => false, submit),
  ).rejects.toThrow();
  const mutation = renderer.beginEditorMutation(scope, [".goga/pipelines"])!;
  await expect(
    publishOpenCodeEditorTicket(renderer, ticket, () => true, submit),
  ).rejects.toThrow();
  mutation();
  expect(submit).not.toHaveBeenCalled();
});

it("invalidates navigation/death before the last synchronous file publication and drains before enrolling the next document", async () => {
  const host = createOpenCodePublicationBroker();
  const old = host.enroll();
  const entered = deferred<void>(),
    finish = deferred<void>();
  const disk = vi.fn();
  const ticket = host.issue(
    old,
    scope,
    path,
    async ({ acquire, beforePublish, signal }) => {
      const lease = (await acquire(scope, path))!;
      entered.resolve();
      await finish.promise;
      expect(signal.aborted).toBe(true);
      beforePublish();
      disk();
      lease.release();
    },
  );
  const request = host.submit(old, ticket);
  const rejected = expect(request).rejects.toThrow();
  await entered.promise;
  host.invalidate(old);
  expect(() => host.enroll()).toThrow();
  finish.resolve();
  await rejected;
  expect(disk).not.toHaveBeenCalled();
  const next = host.enroll();
  await expect(host.submit(next, ticket)).rejects.toThrow();
});

it("does not let a reload open editable state while an already issued atomic write settles", async () => {
  const host = createOpenCodePublicationBroker();
  const old = host.enroll();
  const linearized = deferred<void>(),
    completion = deferred<void>();
  const ticket = host.issue(
    old,
    scope,
    path,
    async ({ acquire, beforePublish }) => {
      const lease = (await acquire(scope, path))!;
      beforePublish();
      linearized.resolve();
      await completion.promise;
      lease.release();
      return "was already committed";
    },
  );
  const request = host.submit(old, ticket);
  await linearized.promise;
  host.invalidate(old);
  expect(() => host.enroll()).toThrow();
  completion.resolve();
  expect(await request).toBe("was already committed");
  const now = host.enroll();
  expect(now).not.toBe(old);
});

it("rejects a mismatched shell document and a host publication that never acquired its exact lease", async () => {
  const host = createOpenCodePublicationBroker();
  const doc = host.enroll();
  const ticket = host.issue(doc, scope, path, async ({ beforePublish }) =>
    beforePublish(),
  );
  const foreign = {} as ReturnType<typeof host.enroll>;
  await expect(host.submit(foreign, ticket)).rejects.toThrow();
  await expect(host.submit(doc, ticket)).rejects.toThrow();
  await expect(host.submit(doc, ticket)).rejects.toThrow();
});
