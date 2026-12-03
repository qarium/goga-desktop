import { EventEmitter } from "node:events";
import type { BrowserWindow, IpcMain, IpcMainInvokeEvent } from "electron";
import { expect, it, vi } from "vitest";
import { registerOpenCodePublicationIPC } from "../src/main/opencode-publication-ipc";

const shellURL = "file:///synthetic/index.html";
const scope = {
  projectId: "p",
  year: "2026",
  topic: "topic",
  branch: "topic",
  contextId: "ctx-" + "1".repeat(64),
  revision: "e88a47f5-e7dc-4e48-9dfd-ecb3f45c4f53",
};
const path = ".goga/pipelines/development.yml";
function fixture() {
  let handler!: (
    event: IpcMainInvokeEvent,
    request: unknown,
  ) => Promise<unknown>;
  const frame = {
    parent: null,
    url: shellURL,
    frameToken: "same-frame",
    processId: 8,
    routingId: 9,
    detached: false,
    send: vi.fn(),
  };
  const webContents = Object.assign(new EventEmitter(), {
    id: 5,
    mainFrame: frame,
    isDestroyed: () => false,
  });
  const window = Object.assign(new EventEmitter(), { webContents });
  const ipc = {
    handle: vi.fn((_kind, cb) => {
      handler = cb;
    }),
    removeHandler: vi.fn(),
  };
  const admin = registerOpenCodePublicationIPC(
    ipc as unknown as Pick<IpcMain, "handle" | "removeHandler">,
    {
      window: window as unknown as BrowserWindow,
      shellURL,
    },
  );
  const loaded = () => {
    webContents.emit("did-frame-finish-load", {}, true, 8, 9);
    return frame.send.mock.calls.at(-1)?.[1] as string;
  };
  const invoke = (
    request: unknown,
    senderFrame: unknown = frame,
    sender: unknown = webContents,
  ) => handler({ sender, senderFrame } as IpcMainInvokeEvent, request);
  return { admin, loaded, invoke, frame, webContents, window, ipc };
}

it("requires Main-issued document challenge, rejects child/foreign frames and stale reload requests", async () => {
  const f = fixture();
  const old = f.loaded();
  await expect(
    f.invoke({ kind: "enroll", challenge: old }, { ...f.frame, parent: {} }),
  ).rejects.toThrow();
  await expect(
    f.invoke({ kind: "enroll", challenge: old }, f.frame, { id: 5 }),
  ).rejects.toThrow();
  await expect(
    f.invoke({ kind: "enroll", challenge: "stolen" }),
  ).rejects.toThrow();
  await expect(f.invoke({ kind: "enroll", challenge: old })).resolves.toBe(
    true,
  );
  f.webContents.emit("did-start-navigation", {
    isMainFrame: true,
    isSameDocument: true,
  });
  const ticket = f.admin.offer(
    scope,
    path,
    async ({ acquire, beforePublish }) => {
      const lease = (await acquire(scope, path))!;
      beforePublish();
      lease.release();
      return "ok";
    },
  );
  f.webContents.emit("did-start-navigation", {
    isMainFrame: true,
    isSameDocument: false,
  });
  const latest = f.loaded();
  expect(latest).not.toBe(old);
  await expect(f.invoke({ kind: "enroll", challenge: old })).rejects.toThrow();
  await expect(f.invoke({ kind: "enroll", challenge: latest })).resolves.toBe(
    true,
  );
  await expect(
    f.invoke({ kind: "submit", challenge: latest, ticket }),
  ).rejects.toThrow();
  f.admin.dispose();
  expect(f.ipc.removeHandler).toHaveBeenCalledTimes(1);
});

it("blocks new shell readiness until a navigated document's in-flight write drains", async () => {
  const f = fixture();
  let entered!: () => void, finish!: () => void;
  const waiting = new Promise<void>((done) => {
    entered = done;
  });
  const ending = new Promise<void>((done) => {
    finish = done;
  });
  const old = f.loaded();
  await f.invoke({ kind: "enroll", challenge: old });
  const disk = vi.fn();
  const ticket = f.admin.offer(
    scope,
    path,
    async ({ acquire, beforePublish }) => {
      const lease = (await acquire(scope, path))!;
      entered();
      await ending;
      beforePublish();
      disk();
      lease.release();
    },
  );
  const write = f.invoke({ kind: "submit", challenge: old, ticket });
  const rejected = expect(write).rejects.toThrow();
  await waiting;
  f.webContents.emit("render-process-gone");
  const fresh = f.loaded();
  const known = vi.fn();
  const ready = f.invoke({ kind: "enroll", challenge: fresh }).then(known);
  await Promise.resolve();
  expect(known).not.toHaveBeenCalled();
  finish();
  await rejected;
  await ready;
  expect(disk).not.toHaveBeenCalled();
  expect(known).toHaveBeenCalledExactlyOnceWith(true);
  f.window.emit("closed");
  await expect(
    f.invoke({ kind: "enroll", challenge: fresh }),
  ).rejects.toThrow();
});

it("automatically hands exactly one approved ticket to the subscribed document and awaits Main settlement", async () => {
  const f = fixture();
  const challenge = f.loaded();
  const signal = new AbortController();
  const disk = vi.fn();
  await f.invoke({ kind: "enroll", challenge });
  const run = async ({
    acquire,
    beforePublish,
  }: Parameters<Parameters<typeof f.admin.offer>[2]>[0]) => {
    const lease = (await acquire(scope, path))!;
    beforePublish();
    disk();
    lease.release();
    return "verified";
  };
  await expect(
    f.admin.dispatchApprovedPatch(scope, path, run, signal.signal),
  ).rejects.toThrow();
  await f.invoke({ kind: "listen", challenge, subscription: 1 });
  const dispatch = f.admin.dispatchApprovedPatch(
    scope,
    path,
    run,
    signal.signal,
  );
  const envelope = f.frame.send.mock.calls.at(-1)![1];
  expect(envelope).toMatchObject({
    challenge,
    subscription: 1,
    ticket: { scope, path },
  });
  expect(disk).not.toHaveBeenCalled();
  await expect(
    f.invoke({
      kind: "submit",
      challenge,
      ticket: { ...envelope.ticket, path: "different.yml" },
    }),
  ).rejects.toThrow();
  expect(disk).not.toHaveBeenCalled();
  await expect(dispatch).rejects.toThrow();
  const actual = f.admin.dispatchApprovedPatch(scope, path, run, signal.signal);
  const { ticket } = f.frame.send.mock.calls.at(-1)![1];
  await expect(f.invoke({ kind: "submit", challenge, ticket })).resolves.toBe(
    "verified",
  );
  await expect(actual).resolves.toBe("verified");
  await expect(
    f.invoke({ kind: "submit", challenge, ticket }),
  ).rejects.toThrow();
  expect(disk).toHaveBeenCalledTimes(1);
  f.admin.dispose();
});

it("attaches no write when the App reports dirty, listener closes, or the native turn aborts before acquisition", async () => {
  const f = fixture();
  const challenge = f.loaded();
  await f.invoke({ kind: "enroll", challenge });
  await f.invoke({ kind: "listen", challenge, subscription: 1 });
  const signal = new AbortController();
  const run = vi.fn(async () => "must not write");
  const first = f.admin.dispatchApprovedPatch(scope, path, run, signal.signal);
  const denied = expect(first).rejects.toThrow();
  const dirty = f.frame.send.mock.calls.at(-1)![1].ticket;
  await f.invoke({
    kind: "decline",
    challenge,
    subscription: 1,
    ticket: dirty,
  });
  await denied;
  await expect(
    f.invoke({ kind: "submit", challenge, ticket: dirty }),
  ).rejects.toThrow();

  const second = f.admin.dispatchApprovedPatch(scope, path, run, signal.signal);
  const stopped = expect(second).rejects.toThrow();
  const stale = f.frame.send.mock.calls.at(-1)![1].ticket;
  await f.invoke({ kind: "unlisten", challenge, subscription: 1 });
  await stopped;
  await expect(
    f.invoke({ kind: "submit", challenge, ticket: stale }),
  ).rejects.toThrow();

  await f.invoke({ kind: "listen", challenge, subscription: 2 });
  const third = f.admin.dispatchApprovedPatch(scope, path, run, signal.signal);
  const canceled = expect(third).rejects.toThrow();
  signal.abort();
  await canceled;
  expect(run).not.toHaveBeenCalled();
  f.admin.dispose();
});

it("revokes active automatic publication on renderer death but does not settle before the host write drains", async () => {
  const f = fixture();
  const challenge = f.loaded();
  await f.invoke({ kind: "enroll", challenge });
  await f.invoke({ kind: "listen", challenge, subscription: 1 });
  let entered!: () => void, finish!: () => void;
  const waiting = new Promise<void>((done) => {
    entered = done;
  });
  const ending = new Promise<void>((done) => {
    finish = done;
  });
  const controller = new AbortController();
  const disk = vi.fn();
  const dispatch = f.admin.dispatchApprovedPatch(
    scope,
    path,
    async ({ acquire, signal, beforePublish }) => {
      const lease = (await acquire(scope, path))!;
      entered();
      try {
        await ending;
        expect(signal.aborted).toBe(true);
        beforePublish();
        disk();
      } finally {
        lease.release();
      }
    },
    controller.signal,
  );
  let settled = false;
  const rejected = expect(
    dispatch.finally(() => (settled = true)),
  ).rejects.toThrow();
  const { ticket } = f.frame.send.mock.calls.at(-1)![1];
  const submit = expect(
    f.invoke({ kind: "submit", challenge, ticket }),
  ).rejects.toThrow();
  await waiting;
  f.webContents.emit("render-process-gone");
  await Promise.resolve();
  expect(settled).toBe(false);
  finish();
  await submit;
  await rejected;
  expect(disk).not.toHaveBeenCalled();
  f.admin.dispose();
});
