import { expect, it, vi } from "vitest";
import { registerIPC } from "../src/main/ipc";
import { READ_BUDGETS } from "../src/shared/read-deadlines";
const ref = {
  projectId: "p",
  year: "2026",
  topic: "feature",
  branch: "feature",
  contextId: "ctx-" + "a".repeat(64),
  revision: "00000000-0000-4000-8000-000000000001",
};
it("passes only narrow context refs to owner-scoped readers and lifecycle writes", async () => {
  const handlers = new Map<string, Function>();
  const service = new Proxy(
    {},
    { get: (_, name) => vi.fn(async (...args) => ({ name, args })) },
  );
  registerIPC(
    { handle: (n: string, f: Function) => handlers.set(n, f) } as any,
    {
      service,
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  for (const channel of [
    "check-topic-context-readiness",
    "discover",
    "list-project-workflows",
    "read-project-settings",
    "topic-sync-status",
    "sync-topic-context",
    "retry-context-sync",
    "prepare-context-apply",
    "prepare-context-deletion",
  ]) {
    const fn = handlers.get("goga:" + channel);
    expect(fn, channel).toBeTypeOf("function");
    expect((await fn!(event, ref)).args).toEqual([ref]);
    expect(() => fn!(event, { ...ref, path: "/untrusted" })).toThrow();
  }
  expect("syncTopicContext" in READ_BUDGETS).toBe(false);
  expect("topicSyncStatus" in READ_BUDGETS).toBe(true);
  expect(READ_BUDGETS.checkTopicContextReadiness).toBe(300000);
  const { contextId: _contextId, revision: _revision, ...identity } = ref;
  expect(
    (await handlers.get("goga:check-topic-context-readiness")!(event, identity))
      .args,
  ).toEqual([identity]);
  expect(() =>
    handlers.get("goga:check-topic-context-readiness")!(event, {
      ...identity,
      contextId: ref.contextId,
    }),
  ).toThrow();
  const request = {
    projectId: "p",
    pipeline: "p",
    workflow: "w",
    profile: "",
    skips: [],
    context: ref,
  };
  expect((await handlers.get("goga:preview")!(event, request)).args).toEqual([
    request,
  ]);
  expect(() =>
    handlers.get("goga:create-topic-context")!(event, {
      projectId: "p",
      year: "2026",
      branch: "--evil",
      baseRef: "main",
    }),
  ).toThrow();
});

it("copies a worktree path only from the top-level shell with a strict topic reference", async () => {
  const handlers = new Map<string, Function>();
  const copyTopicContextPath = vi.fn(async (_ref: typeof ref) => {});
  const copyProjectPath = vi.fn(async (_id: string) => {});
  registerIPC(
    { handle: (name: string, fn: Function) => handlers.set(name, fn) } as any,
    {
      service: { copyTopicContextPath, copyProjectPath },
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  const copy = handlers.get("goga:copy-topic-context-path");
  expect(copy).toBeTypeOf("function");
  for (const invalid of ["/target", "p", { ...ref, path: "/target" }])
    expect(() => copy!(event, invalid)).toThrow();
  expect(() => copy!({ ...event, sender: { id: 2 } }, ref)).toThrow();
  expect(() =>
    copy!({ ...event, senderFrame: { ...event.senderFrame, parent: {} } }, ref),
  ).toThrow();
  expect(copyTopicContextPath).not.toHaveBeenCalled();
  await expect(copy!(event, ref)).resolves.toBeUndefined();
  expect(copyTopicContextPath).toHaveBeenCalledExactlyOnceWith(ref);
  const primary = handlers.get("goga:copy-project-path")!;
  expect(primary).toBeTypeOf("function");
  for (const invalid of [ref, { id: "p", path: "/target" }, ""])
    expect(() => primary(event, invalid)).toThrow();
  expect(() => primary({ ...event, sender: { id: 2 } }, "p")).toThrow();
  expect(copyProjectPath).not.toHaveBeenCalled();
  await expect(primary(event, "p")).resolves.toBeUndefined();
  expect(copyProjectPath).toHaveBeenCalledExactlyOnceWith("p");
});

it("accepts a form read id only in read requests; never as launch authority", async () => {
  const handlers = new Map<string, Function>();
  const service = {
    discover: vi.fn(),
    preview: vi.fn(),
    readTopicTask: vi.fn(),
    launch: vi.fn(),
  };
  registerIPC(
    { handle: (k: string, f: Function) => handlers.set(k, f) } as any,
    {
      service,
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  const call = (name: string, ...args: unknown[]) =>
    handlers.get("goga:" + name)!(event, ...args);
  const options = { forLaunchForm: true },
    formReadId = "a12a2568-62eb-406a-8043-be0a1de90c01";
  await call("read-request", "form-1", "discover", [ref, options]);
  expect(service.discover).toHaveBeenCalledWith(ref, options);
  expect(() =>
    call("discover", ref, { forLaunchForm: true, path: "/tmp/other" }),
  ).toThrow();
  expect(() => call("discover", ref, { forLaunchForm: "true" })).toThrow();
  const task = {
    projectId: "p",
    context: ref,
    topic: "feature",
    branch: "feature",
    formReadId,
  };
  const preview = {
    projectId: "p",
    context: ref,
    pipeline: "x",
    workflow: "auto",
    profile: "",
    skips: [],
    formReadId,
  };
  await call("read-topic-task", task);
  await call("preview", preview);
  expect(service.readTopicTask).toHaveBeenCalledWith(task);
  expect(service.preview).toHaveBeenCalledWith(preview);
  expect(() => call("preview", { ...preview, formReadId: 7 })).toThrow();
  expect(() =>
    call("read-topic-task", { ...task, formReadId: "x".repeat(1000) }),
  ).toThrow();
  expect(() =>
    call("launch", {
      ...preview,
      expectedBranch: "feature",
      confirmBranchSwitch: false,
      clean: false,
      topic: { mode: "existing", branch: "feature", topic: "feature" },
      task: "",
      confirmEmptyTask: false,
    }),
  ).toThrow();
  expect(service.launch).not.toHaveBeenCalled();
});
