import { it, expect, vi } from "vitest";
import { registerIPC } from "../src/main/ipc";
import { PipelineLaunchDiagnosticError } from "../src/host/service";
it("accepts Claude account controls only from the shell and with no renderer data", async () => {
  const handlers = new Map<string, Function>();
  const account = {
    status:vi.fn(async () => ({state:"connected"})),
    signIn:vi.fn(async () => ({state:"connected"})),
    cancel:vi.fn(async () => ({state:"signed-out"})),
    signOut:vi.fn(async () => ({state:"signed-out"})),
  };
  registerIPC({handle:(channel:string,fn:Function)=>handlers.set(channel,fn)} as any,{
    service:{},settings:{},window:{webContents:{id:1}},shellURL:"file:///app/index.html",
    nativeClaudeAccount:account,
  } as any);
  const event = {sender:{id:1},senderFrame:{url:"file:///app/index.html",parent:null}};
  for (const [suffix,method] of [["status","status"],["sign-in","signIn"],["cancel","cancel"],["sign-out","signOut"]] as const) {
    const call = handlers.get("goga:assistant-native-claude-" + suffix)!;
    expect(() => call({...event,sender:{id:2}})).toThrow();
    expect(() => call(event,{endpoint:"https://unexpected.example",profile:"/outside",key:"fixture"})).toThrow();
    expect(account[method]).not.toHaveBeenCalled();
    await expect(call(event)).resolves.toEqual({state:suffix === "status" || suffix === "sign-in" ? "connected" : "signed-out"});
  }
});
it("lists Claude profiles and routes only validated account IDs or the explicit add action from the shell", async () => {
  const handlers = new Map<string, Function>();
  const id = "a1b2c3d4-1111-4111-8111-123456789abc";
  const rows = [{ id, email: "work@example.invalid", state: "connected" }];
  const account = {
    list: vi.fn(async () => rows),
    signIn: vi.fn(async () => ({ state: "connected" })),
    cancel: vi.fn(async () => ({ state: "signed-out" })),
    signOut: vi.fn(async () => ({ state: "signed-out" })),
  };
  registerIPC({ handle: (channel: string, fn: Function) => handlers.set(channel, fn) } as any, {
    service: {}, settings: {}, window: { webContents: { id: 1 } },
    shellURL: "file:///app/index.html", nativeClaudeAccount: account,
  } as any);
  const event = { sender: { id: 1 }, senderFrame: { url: "file:///app/index.html", parent: null } };
  const list = handlers.get("goga:assistant-native-claude-accounts")!;
  const signIn = handlers.get("goga:assistant-native-claude-sign-in")!;
  const cancel = handlers.get("goga:assistant-native-claude-cancel")!;
  const signOut = handlers.get("goga:assistant-native-claude-sign-out")!;

  expect(() => list({ ...event, sender: { id: 2 } })).toThrow();
  expect(() => list(event, id)).toThrow();
  expect(() => signIn(event, { label: " ", accountId: id })).toThrow();
  expect(() => signIn(event, { label: "Work", accountId: id })).toThrow();
  expect(() => signIn(event, { label: "Work", profile: "/tmp/profile" })).toThrow();
  expect(() => signIn(event, { accountId: "../../default" })).toThrow();
  expect(() => cancel(event, "/tmp/profile")).toThrow();
  expect(() => signOut(event, id, id)).toThrow();
  expect(account.signIn).not.toHaveBeenCalled();
  expect(account.cancel).not.toHaveBeenCalled();
  expect(account.signOut).not.toHaveBeenCalled();
  await expect(list(event)).resolves.toEqual(rows);
  await signIn(event, { add: true });
  await signIn(event, { accountId: id });
  expect(account.signIn.mock.calls).toEqual([[{ add: true }], [{ accountId: id }]]);
  expect(() => signIn(event, { label: "Work" })).toThrow();
  expect(() => signIn(event, { add: false })).toThrow();
  expect(() => signIn(event, { add: true, accountId: id })).toThrow();
  expect(() => signIn(event, { add: true, email: "spoof@example.invalid" })).toThrow();
  await cancel(event, id);
  expect(account.cancel).toHaveBeenCalledExactlyOnceWith(id);
  await signOut(event, id);
  expect(account.signOut).toHaveBeenCalledExactlyOnceWith(id);
});
it("allows Claude installation only from the main shell and never accepts a renderer source or destination", async () => {
  const handlers = new Map<string, Function>();
  const runtime = {
    status:vi.fn(async () => ({state:"missing"})),
    install:vi.fn(async () => "installed"),
    cancel:vi.fn(async () => {}),
  };
  registerIPC({handle:(channel:string,fn:Function)=>handlers.set(channel,fn)} as any,{
    service:{},settings:{},window:{webContents:{id:1}},shellURL:"file:///app/index.html",
    privateClaudeRuntime:runtime,
  } as any);
  const event = {sender:{id:1},senderFrame:{url:"file:///app/index.html",parent:null}};
  const status = handlers.get("goga:assistant-private-claude-status")!;
  const install = handlers.get("goga:assistant-private-claude-install")!;
  const cancel = handlers.get("goga:assistant-private-claude-cancel")!;
  expect(() => install({...event,sender:{id:2}})).toThrow();
  expect(() => install(event,{url:"https://example.invalid",directory:"/outside"})).toThrow();
  expect(() => cancel(event,"id")).toThrow();
  expect(runtime.install).not.toHaveBeenCalled();
  await expect(status(event)).resolves.toEqual({state:"missing"});
  await expect(install(event)).resolves.toBe("installed");
  await expect(cancel(event)).resolves.toBeUndefined();
});
it("loads native Claude model options only for a valid account and optional model from the trusted shell", async () => {
  const handlers = new Map<string, Function>();
  const accountId = "a1b2c3d4-1111-4111-8111-123456789abc";
  const choices = [{ id: "fixture-model", name: "Fixture model" }];
  const listClaudeNativeModels = vi.fn(async (_id: string) => choices);
  registerIPC({ handle: (channel: string, fn: Function) => handlers.set(channel, fn) } as any, {
    service: {}, settings: {}, window: { webContents: { id: 1 } },
    shellURL: "file:///app/index.html", assistant: { listClaudeNativeModels },
  } as any);
  const shell = { sender: { id: 1 }, senderFrame: { url: "file:///app/index.html", parent: null } };
  const list = handlers.get("goga:assistant-native-claude-models")!;
  expect(() => list({ ...shell, sender: { id: 2 } }, accountId)).toThrow();
  expect(() => list({ ...shell, senderFrame: { ...shell.senderFrame, parent: {} } }, accountId)).toThrow();
  expect(() => list(shell)).toThrow();
  expect(() => list(shell, { accountId, path: "/tmp/other" })).toThrow();
  expect(() => list(shell, accountId, {path:"/tmp/other"})).toThrow();
  expect(() => list(shell, accountId, "default")).toThrow();
  expect(() => list(shell, accountId, "fixture-model", "extra")).toThrow();
  expect(() => list(shell, "../../elsewhere")).toThrow();
  expect(listClaudeNativeModels).not.toHaveBeenCalled();
  await expect(list(shell, accountId)).resolves.toEqual(choices);
  expect(listClaudeNativeModels).toHaveBeenCalledExactlyOnceWith(accountId);
  await expect(list(shell, accountId, "fixture-model")).resolves.toEqual(choices);
  expect(listClaudeNativeModels).toHaveBeenLastCalledWith(accountId, "fixture-model");
});
it("only discovers effort for a narrow, trusted custom-model request", async () => {
  const handlers = new Map<string, Function>();
  const getClaudeCustomEffortCapabilities = vi.fn(async () => ({status:"known", levels:["low"]}));
  registerIPC({handle:(key:string, fn:Function) => handlers.set(key, fn)} as any, {
    service:{}, settings:{}, window:{webContents:{id:1}}, shellURL:"file:///app/index.html",
    assistant:{getClaudeCustomEffortCapabilities},
  } as any);
  const shell = {sender:{id:1}, senderFrame:{url:"file:///app/index.html", parent:null}};
  const check = handlers.get("goga:assistant-custom-claude-effort")!;
  const query = {endpoint:"https://custom.example.org/v1", model:"team/example[1m]", claudeCustomAuth:"bearer"};
  expect(() => check({...shell, sender:{id:2}}, query)).toThrow();
  expect(() => check({...shell, senderFrame:{...shell.senderFrame,parent:{}}}, query)).toThrow();
  expect(() => check(shell, {...query, headers:{}})).toThrow();
  expect(() => check(shell, {...query, connectionId:"not-a-uuid"})).toThrow();
  expect(() => check(shell, {...query, model:"bad[2m]"})).toThrow();
  expect(() => check(shell, {...query, apiKey:"malformed key"})).toThrow();
  expect(() => check(shell, query, "extra")).toThrow();
  expect(getClaudeCustomEffortCapabilities).not.toHaveBeenCalled();
  await expect(check(shell, query)).resolves.toEqual({status:"known", levels:["low"]});
  expect(getClaudeCustomEffortCapabilities).toHaveBeenCalledExactlyOnceWith(query);
  const absentHandlers = new Map<string, Function>();
  registerIPC({handle:(key:string, fn:Function) => absentHandlers.set(key, fn)} as any, {
    service:{}, settings:{}, window:{webContents:{id:1}}, shellURL:"file:///app/index.html", assistant:{},
  } as any);
  expect(await absentHandlers.get("goga:assistant-custom-claude-effort")!(shell, query)).toEqual({status:"failed",reason:"unavailable"});
});
it("accepts only shell main-frame calls; native chooser is the only add-project path", async () => {
  const handlers = new Map<string, Function>();
  const ipc = { handle: (key: string, fn: Function) => handlers.set(key, fn) };
  const service = {
    listProjects: vi.fn(async () => []),
    addProject: vi.fn(),
    discover: vi.fn(async () => ({})),
    runs: () => [],
  };
  registerIPC(
    ipc as any,
    {
      service,
      settings: {},
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
      choose: async () => null,
      select: () => {},
      stop: async () => {},
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  expect(handlers.has("goga:list-projects")).toBe(true);
  expect(() =>
    handlers.get("goga:list-projects")!({ ...event, sender: { id: 2 } }),
  ).toThrow("IPC");
  expect(() =>
    handlers.get("goga:list-projects")!({
      ...event,
      senderFrame: { url: "file:///app/index.html", parent: {} },
    }),
  ).toThrow("IPC");
  await handlers.get("goga:list-projects")!(event);
  expect(service.listProjects).toHaveBeenCalledOnce();
  expect(handlers.has("goga:add-project")).toBe(false);
  expect(() => handlers.get("goga:discover")!(event, {})).toThrow();
  await handlers.get("goga:choose-project")!(event);
  expect(service.addProject).not.toHaveBeenCalled();
});

it("validates clean as a required launch-only boolean without coercion", async () => {
  const handlers = new Map<string, Function>();
  const service = { launch: vi.fn(), preview: vi.fn() };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    {
      service,
      settings: {},
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
      choose: async () => null,
      select: () => {},
      stop: async () => {},
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  const pipeline = {
    projectId: "p",
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const request = {
    ...pipeline,
    previewToken: "token",
    task: "",
    confirmEmptyTask: false,
    taskVersion: "a".repeat(64),
    expectedBranch: "main",
    confirmBranchSwitch: false,
    topic: { mode: "existing", branch: "main", topic: "main" },
  };
  for (const clean of [undefined, null, "true", "false", 0, 1, {}, []])
    expect(() =>
      handlers.get("goga:launch")!(event, { ...request, clean }),
    ).toThrow();
  expect(service.launch).not.toHaveBeenCalled();
  for (const clean of [false, true]) {
    await handlers.get("goga:launch")!(event, { ...request, clean });
    expect(service.launch).toHaveBeenLastCalledWith({ ...request, clean });
  }
  const errorRef = "ee89a66b-dd1d-4aca-b62b-c6b12f7848ca";
  const error = new PipelineLaunchDiagnosticError("Pipeline preparation failed",{
    owner:{kind:"project",projectIdentity:"a".repeat(64),workspaceIdentity:"b".repeat(64)},
    errorRef,attemptId:"efbcfa51-b78c-47d9-9b81-716e3727bf36",
    operationKey:"run.pipeline.launch",promptPresetId:"run.pipeline.launch",phase:"prepare",
  });
  service.launch.mockRejectedValueOnce(error);
  await expect(handlers.get("goga:launch")!(event, { ...request, clean:false })).resolves.toEqual({
    diagnosticFailure:{ message:"Pipeline preparation failed",ref:errorRef },
  });
  service.launch.mockRejectedValueOnce(new Error("unrelated error"));
  await expect(handlers.get("goga:launch")!(event, { ...request, clean:false })).rejects.toThrow("unrelated error");
  expect(() =>
    handlers.get("goga:preview")!(event, { ...pipeline, clean: true }),
  ).toThrow();
  expect(service.preview).not.toHaveBeenCalled();
  const preparation = new PipelineLaunchDiagnosticError("Pipeline info exited with code 1", {
    owner: { kind:"project", projectIdentity:"a".repeat(64), workspaceIdentity:"b".repeat(64) },
    errorRef, attemptId:"efbcfa51-b78c-47d9-9b81-716e3727bf36",
    operationKey:"run.pipeline.prepare", promptPresetId:"run.pipeline.prepare", phase:"prepare",
  }, "p");
  service.preview.mockRejectedValueOnce(preparation);
  await expect(handlers.get("goga:read-request")!(event, "preview-request", "preview", [pipeline]))
    .resolves.toEqual({ diagnosticFailure:{ message:preparation.message, ref:errorRef, scope:"p" } });
});

it("close-run accepts only known shell/id and delegates authoritative confirmation to host", async () => {
  const handlers = new Map<string, Function>();
  const confirmClose = vi.fn(async () => false);
  const service = {
    closeRun: vi.fn(async (id, confirm) => {
      if (id !== "run") throw Error("Неизвестный запуск");
      return confirm({ id });
    }),
  };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    {
      service,
      settings: {},
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
      confirmClose,
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  expect(handlers.has("goga:close-run")).toBe(true);
  for (const id of ["", {}, null, 7])
    expect(() => handlers.get("goga:close-run")!(event, id)).toThrow();
  expect(() =>
    handlers.get("goga:close-run")!({ ...event, sender: { id: 2 } }, "run"),
  ).toThrow(/IPC/);
  expect(service.closeRun).not.toHaveBeenCalled();
  expect(await handlers.get("goga:close-run")!(event, "run")).toBe(false);
  expect(confirmClose).toHaveBeenCalledTimes(1);
  await expect(
    handlers.get("goga:close-run")!(event, "unknown"),
  ).rejects.toThrow(/Неизвестный/);
  expect(confirmClose).toHaveBeenCalledTimes(1);
});

it("requires noncoerced checkout expectation/switch consent and validates branch reader", async () => {
  const handlers = new Map<string, Function>();
  const service = {
    launch: vi.fn(),
    checkoutBranch: vi.fn(async () => "main"),
  };
  registerIPC(
    { handle: (k: string, fn: Function) => handlers.set(k, fn) } as any,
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
  const valid = {
    projectId: "p",
    pipeline: "p",
    workflow: "auto",
    profile: "",
    skips: [],
    clean: false,
    previewToken: "t",
    task: "",
    confirmEmptyTask: false,
    taskVersion: "a".repeat(64),
    topic: { mode: "existing", branch: "main", topic: "main" },
    expectedBranch: "main",
    confirmBranchSwitch: false,
  };
  for (const value of [undefined, null, 1, {}])
    expect(() =>
      handlers.get("goga:launch")!(event, { ...valid, expectedBranch: value }),
    ).toThrow();
  for (const value of [undefined, null, "true", 1])
    expect(() =>
      handlers.get("goga:launch")!(event, {
        ...valid,
        confirmBranchSwitch: value,
      }),
    ).toThrow();
  expect(service.launch).not.toHaveBeenCalled();
  await handlers.get("goga:launch")!(event, valid);
  expect(service.launch).toHaveBeenCalledWith(valid);
  expect(await handlers.get("goga:checkout-branch")!(event, "p")).toBe("main");
  expect(() =>
    handlers.get("goga:checkout-branch")!({ ...event, sender: { id: 9 } }, "p"),
  ).toThrow();
  expect(() => handlers.get("goga:checkout-branch")!(event, {})).toThrow();
});

it("exposes narrow task reader, accepts current-disk launch intent and rejects forged write versions", async () => {
  const handlers = new Map<string, Function>();
  const service = {
    readTopicTask: vi.fn(async (r) => ({
      ...r,
      text: "",
      exists: false,
      version: "v",
    })),
    launch: vi.fn(),
  };
  registerIPC(
    { handle: (k: string, fn: Function) => handlers.set(k, fn) } as any,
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
  const reader = handlers.get("goga:read-topic-task");
  expect(reader).toBeTypeOf("function");
  const selection = { projectId: "p", branch: "main", topic: "main" };
  await reader!(event, selection);
  expect(service.readTopicTask).toHaveBeenCalledWith(selection);
  for (const bad of [
    { ...selection, path: "/tmp/private" },
    { ...selection, topic: "../x" },
    { ...selection, branch: "-evil" },
    { ...selection, projectId: 4 },
  ])
    expect(() => reader!(event, bad)).toThrow();
  expect(() => reader!({ ...event, sender: { id: 2 } }, selection)).toThrow();
  const valid = {
    projectId: "p",
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
    clean: false,
    previewToken: "t",
    task: "",
    taskVersion: "a".repeat(64),
    pipelineName: "Human pipeline label",
    pipelineDescription: "Display only",
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    topic: { mode: "existing", branch: "main", topic: "main" },
  };
  for (const bad of [
    { ...valid, confirmEmptyTask: "true" },
    { ...valid, confirmTaskOverwrite: true },
    { ...valid, taskVersion: "bad" },
    { ...valid, pipelineName: "x".repeat(1025) },
    { ...valid, pipelineDescription: "x".repeat(16001) },
    { ...valid, pipelineName: "bad\0label" },
    { ...valid, topic: { mode: "new", name: "new", baseRef: "main" } },
  ])
    expect(() => handlers.get("goga:launch")!(event, bad)).toThrow();
  expect(service.launch).not.toHaveBeenCalled();
  await handlers.get("goga:launch")!(event, valid);
  await handlers.get("goga:launch")!(event, {
    ...valid,
    taskVersion: undefined,
    topic: { mode: "new", name: "new", baseRef: "main" },
  });
  await handlers.get("goga:launch")!(event, {
    ...valid,
    taskVersion: undefined,
    previewToken: undefined,
  });
  expect(service.launch).toHaveBeenCalledTimes(3);
  expect(service.launch).toHaveBeenLastCalledWith(
    expect.objectContaining({ topic: valid.topic }),
  );
  expect(vi.mocked(service.launch).mock.calls.at(-1)![0]).not.toHaveProperty(
    "taskVersion",
    expect.any(String),
  );
});
it("protects project settings IPC and rejects malformed secret-bearing payload without echoing it", async () => {
  const handlers = new Map<string, Function>();
  const service = {
    readProjectSettings: vi.fn(),
    saveProjectSettings: vi.fn(),
  };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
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
  await handlers.get("goga:read-project-settings")!(event, "p");
  expect(service.readProjectSettings).toHaveBeenCalledWith("p");
  const value = {
    executable: "goga",
    profile: "",
    env: [
      { key: "DEMO", value: "canary not real", secret: true, runtime: false },
    ],
  };
  await handlers.get("goga:save-project-settings")!(
    event,
    "p",
    value,
    "revision",
  );
  expect(service.saveProjectSettings).toHaveBeenCalledWith(
    "p",
    value,
    "revision",
  );
  const {ProjectSettingsVersionConflict} = await import("../src/host/desktop-state");
  service.saveProjectSettings.mockRejectedValueOnce(new ProjectSettingsVersionConflict("untrusted diagnostic"));
  expect(await handlers.get("goga:save-project-settings")!(event, "p", value, "revision")).toEqual({code:"settings-version-conflict"});
  expect(() =>
    handlers.get("goga:save-project-settings")!(
      event,
      "p",
      { ...value, env: [{ ...value.env[0], runtime: "canary not real" }] },
      "revision",
    ),
  ).toThrow("Некорректные настройки проекта");
  expect(() =>
    handlers.get("goga:read-project-settings")!(
      { ...event, sender: { id: 2 } },
      "p",
    ),
  ).toThrow("IPC");
});

it("defaults absent project environment flags to false at the IPC boundary", async () => {
  const handlers = new Map<string, Function>();
  const service = { saveProjectSettings: vi.fn() };
  registerIPC(
    { handle: (k: string, f: Function) => handlers.set(k, f) } as any,
    {
      service,
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
    } as any,
  );
  await handlers.get("goga:save-project-settings")!(
    {
      sender: { id: 1 },
      senderFrame: { url: "file:///app/index.html", parent: null },
    },
    "p",
    { executable: "goga", profile: "", env: [{ key: "DEMO", value: "fake" }] },
    "revision",
  );
  expect(service.saveProjectSettings).toHaveBeenCalledWith(
    "p",
    {
      executable: "goga",
      profile: "",
      env: [{ key: "DEMO", value: "fake", runtime: false, secret: false }],
    },
    "revision",
  );
});

it("validates update as an optional launch-only boolean without coercion", async () => {
  const handlers = new Map<string, Function>();
  const service = { launch: vi.fn(), preview: vi.fn(), discover: vi.fn() };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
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
  const pipeline = {
    projectId: "p",
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
  };
  const request = {
    ...pipeline,
    clean: false,
    previewToken: "token",
    task: "",
    confirmEmptyTask: false,
    taskVersion: "a".repeat(64),
    expectedBranch: "main",
    confirmBranchSwitch: false,
    topic: { mode: "existing", branch: "main", topic: "main" },
  };
  for (const update of [null, "true", "false", 0, 1, {}, []])
    expect(() =>
      handlers.get("goga:launch")!(event, { ...request, update }),
    ).toThrow();
  expect(service.launch).not.toHaveBeenCalled();
  for (const extra of [
    {},
    { update: undefined },
    { update: false },
    { update: true },
  ]) {
    await handlers.get("goga:launch")!(event, { ...request, ...extra });
    expect(service.launch).toHaveBeenLastCalledWith({ ...request, ...extra });
  }
  for (const update of [false, true]) {
    expect(() =>
      handlers.get("goga:preview")!(event, { ...pipeline, update }),
    ).toThrow();
    expect(() =>
      handlers.get("goga:discover")!(event, { projectId: "p", update }),
    ).toThrow();
  }
  expect(service.preview).not.toHaveBeenCalled();
  expect(service.discover).not.toHaveBeenCalled();
  await handlers.get("goga:preview")!(event, pipeline);
  await handlers.get("goga:discover")!(event, "p");
  expect(service.preview).toHaveBeenCalledWith(pipeline);
  expect(service.discover).toHaveBeenCalledWith("p");
});

it("validates finite integer startup minutes end-to-end through project-settings IPC without coercion", async () => {
  const handlers = new Map<string, Function>(),
    service = { saveProjectSettings: vi.fn() };
  registerIPC(
    { handle: (name: string, fn: Function) => handlers.set(name, fn) } as any,
    {
      service,
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
    } as any,
  );
  const event = {
      sender: { id: 1 },
      senderFrame: { url: "file:///app/index.html", parent: null },
    },
    base = { executable: "goga", profile: "", env: [] };
  const save = (value: any) =>
    handlers.get("goga:save-project-settings")!(event, "p", value, "v");
  for (const minutes of [1, 10, 120]) {
    await save({ ...base, startupTimeoutMinutes: minutes });
    expect(service.saveProjectSettings).toHaveBeenLastCalledWith(
      "p",
      { ...base, startupTimeoutMinutes: minutes },
      "v",
    );
  }
  await save(base);
  expect(service.saveProjectSettings).toHaveBeenLastCalledWith("p", base, "v");
  service.saveProjectSettings.mockClear();
  for (const invalid of [
    null,
    "10",
    0,
    -1,
    0.5,
    1.5,
    121,
    NaN,
    Infinity,
    -Infinity,
    true,
    {},
    [],
  ])
    expect(() => save({ ...base, startupTimeoutMinutes: invalid })).toThrow(
      /настройки/,
    );
  expect(service.saveProjectSettings).not.toHaveBeenCalled();
});

it("validates split context deletion and explicit ahead consent without accepting target paths", async () => {
  const handlers = new Map<string, Function>();
  const service = { deleteContext: vi.fn(), finishContextDeletion: vi.fn() };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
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
  const request = {
    projectId: "p",
    token: "00000000-0000-4000-8000-000000000001",
  };
  for (const allowAhead of [false, null, "true", 1, {}])
    expect(() =>
      handlers.get("goga:delete-context")!(event, { ...request, allowAhead }),
    ).toThrow();
  for (const extra of [
    { path: "/unsafe" },
    { contextId: "other" },
    { confirmed: true },
  ])
    for (const name of ["delete-context", "finish-context-deletion"])
      expect(() =>
        handlers.get(`goga:${name}`)!(event, { ...request, ...extra }),
      ).toThrow();
  expect(() =>
    handlers.get("goga:finish-context-deletion")!(event, {
      ...request,
      allowAhead: true,
    }),
  ).toThrow();
  expect(() =>
    handlers.get("goga:finish-context-deletion")!(
      { ...event, sender: { id: 2 } },
      request,
    ),
  ).toThrow(/IPC/);
  expect(service.deleteContext).not.toHaveBeenCalled();
  expect(service.finishContextDeletion).not.toHaveBeenCalled();
  await handlers.get("goga:delete-context")!(event, request);
  await handlers.get("goga:delete-context")!(event, {
    ...request,
    allowAhead: true,
  });
  expect(service.deleteContext).toHaveBeenLastCalledWith({
    ...request,
    allowAhead: true,
  });
  await handlers.get("goga:finish-context-deletion")!(event, request);
  expect(service.finishContextDeletion).toHaveBeenCalledWith(request);
});
it("passes a validated deletion branch through the read-request envelope without accepting paths or forced switching", async () => {
  const handlers = new Map<string, Function>();
  const service = {
    prepareContextDeletion: vi.fn(async () => ({ stage: "prepared" })),
  };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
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
  const ref = {
    projectId: "p",
    year: "2026",
    topic: "feature-test",
    branch: "feature/test",
    contextId: "ctx-" + "a".repeat(64),
    revision: "00000000-0000-4000-8000-000000000001",
  };
  await handlers.get("goga:read-request")!(
    event,
    "branch-preview",
    "prepareContextDeletion",
    [ref, "release/2"],
  );
  expect(service.prepareContextDeletion).toHaveBeenCalledWith(ref, "release/2");
  service.prepareContextDeletion.mockClear();
  for (const invalid of [
    null,
    42,
    { branch: "main", force: true },
    "",
    "x".repeat(1025),
  ])
    expect(() =>
      handlers.get("goga:prepare-context-deletion")!(event, ref, invalid),
    ).toThrow();
  expect(service.prepareContextDeletion).not.toHaveBeenCalled();
});

it("routes branch inventory through bounded reads and accepts only a registered project ID shape", async () => {
  const handlers = new Map<string, Function>();
  const service = {
    readProjectBranches: vi.fn(async (projectId: string) => ({
      projectId,
      branches: [],
      localBranches: [],
    })),
  };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    {
      service,
      settings: {},
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
      choose: async () => null,
      select: () => {},
      stop: async () => {},
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  for (const value of ["", null, {}, { projectId: "p", path: "/tmp/other" }])
    expect(() =>
      handlers.get("goga:read-project-branches")!(event, value),
    ).toThrow();
  expect(service.readProjectBranches).not.toHaveBeenCalled();
  await expect(
    handlers.get("goga:read-request")!(
      event,
      "branch-read",
      "readProjectBranches",
      ["p"],
    ),
  ).resolves.toEqual({ projectId: "p", branches: [], localBranches: [] });
  expect(service.readProjectBranches).toHaveBeenCalledExactlyOnceWith("p");
  expect(() =>
    handlers.get("goga:read-project-branches")!(
      { ...event, sender: { id: 2 } },
      "p",
    ),
  ).toThrow(/IPC/);
});

it("admits measured dashboard bounds only from the shell main frame", () => {
  const handlers = new Map<string, Function>();
  const viewport = vi.fn();
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    {
      service: {},
      settings: {},
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
      choose: async () => null,
      select: () => {},
      viewport,
      stop: async () => {},
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  const handler = handlers.get("goga:set-dashboard-viewport");
  expect(handler).toBeTypeOf("function");
  const bounds = { x: 60, y: 212, width: 1000, height: 600 };
  handler!(event, bounds);
  expect(viewport).toHaveBeenCalledWith(bounds);
  for (const bad of [
    { ...bounds, x: -1 },
    { ...bounds, width: Infinity },
    { ...bounds, y: 1.5 },
    { ...bounds, extra: true },
  ])
    expect(() => handler!(event, bad)).toThrow();
  expect(() => handler!({ ...event, sender: { id: 2 } }, bounds)).toThrow(
    /IPC/,
  );
  expect(() =>
    handler!(
      { ...event, senderFrame: { url: "file:///app/index.html", parent: {} } },
      bounds,
    ),
  ).toThrow(/IPC/);
  expect(viewport).toHaveBeenCalledTimes(1);
});

it("accepts explicit no-topic launch but rejects hidden topic/task fields", async () => {
  const handlers = new Map<string, Function>();
  const service = { launch: vi.fn() };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    {
      service,
      settings: {},
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  const request = {
    projectId: "p",
    pipeline: "build",
    workflow: "auto",
    profile: "",
    skips: [],
    previewToken: "token",
    task: "",
    confirmEmptyTask: false,
    expectedBranch: "main",
    confirmBranchSwitch: false,
    clean: false,
    topic: { mode: "none" },
  };
  await handlers.get("goga:launch")!(event, request);
  expect(service.launch).toHaveBeenLastCalledWith(request);
  for (const patch of [
    { task: "hidden task" },
    { taskVersion: "a".repeat(64) },
    { confirmEmptyTask: true },
    { confirmBranchSwitch: true },
    { topic: { mode: "none", branch: "main" } },
    { topic: { mode: "none", name: "new" } },
  ])
    expect(() =>
      handlers.get("goga:launch")!(event, { ...request, ...patch }),
    ).toThrow();
  expect(service.launch).toHaveBeenCalledOnce();
});

it("dashboard restore accepts only a known run id from the trusted shell, never a renderer URL", async () => {
  const handlers = new Map<string, Function>(),
    restoreDashboard = vi.fn(async () => {});
  const service = { hasRun: (id: string) => id === "run-a" };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    {
      service,
      settings: {},
      window: { webContents: { id: 7 } },
      shellURL: "file:///shell",
      choose: vi.fn(),
      select: vi.fn(),
      confirmClose: vi.fn(),
      stop: vi.fn(),
      restoreDashboard,
    } as any,
  );
  const event = {
    sender: { id: 7 },
    senderFrame: { url: "file:///shell", parent: null },
  };
  const handle = handlers.get("goga:restore-dashboard")!;
  const select = handlers.get("goga:select-run")!;
  expect(() => select(event, "run-a")).not.toThrow();
  expect(() => select(event, "foreign")).toThrow("Неизвестный запуск");
  expect(() => select(event, null)).not.toThrow();
  await handle(event, "run-a");
  expect(restoreDashboard).toHaveBeenCalledExactlyOnceWith("run-a");
  expect(() => handle(event, "foreign")).toThrow();
  expect(() =>
    handle(event, { id: "run-a", url: "http://localhost:1234" }),
  ).toThrow();
  expect(() => handle({ ...event, sender: { id: 8 } }, "run-a")).toThrow();
  expect(restoreDashboard).toHaveBeenCalledTimes(1);
});

it("unregisters only an exact project binding through the authenticated shell", async () => {
  const handlers = new Map<string, Function>();
  const service = { removeProject: vi.fn(async () => []) };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    {
      service,
      settings: {},
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  const remove = handlers.get("goga:remove-project");
  expect(remove).toBeTypeOf("function");
  for (const request of [
    null,
    {},
    "p",
    { id: "p" },
    { id: "p", path: "/tmp/p", extra: true },
    { id: "p", path: "bad\npath" },
  ])
    expect(() => remove!(event, request)).toThrow();
  expect(() =>
    remove!({ ...event, sender: { id: 2 } }, { id: "p", path: "/tmp/p" }),
  ).toThrow(/IPC/);
  expect(() =>
    remove!(
      { ...event, senderFrame: { ...event.senderFrame, parent: {} } },
      { id: "p", path: "/tmp/p" },
    ),
  ).toThrow(/IPC/);
  expect(service.removeProject).not.toHaveBeenCalled();
  expect(await remove!(event, { id: "p", path: "/tmp/p" })).toEqual([]);
  expect(service.removeProject).toHaveBeenCalledWith({
    id: "p",
    path: "/tmp/p",
  });
});

it("serves journal slices only to the trusted shell with a valid id and safe offset", () => {
  const handlers = new Map<string, Function>();
  const service = {runCatalog:vi.fn(()=>[]),readRunJournal:vi.fn()};
  registerIPC({handle:(k:string,fn:Function)=>handlers.set(k,fn)} as any,{
    service,settings:{},window:{webContents:{id:1}},shellURL:"file:///app/index.html",
    choose:async()=>null,select:()=>{},stop:()=>{},
  } as any);
  const shell={sender:{id:1},senderFrame:{url:"file:///app/index.html",parent:null}};
  const read=handlers.get("goga:run-journal")!;
  for(const invalid of [-1,1.5,"1",Number.MAX_SAFE_INTEGER+1]) expect(()=>read(shell,"one",invalid)).toThrow();
  expect(()=>read(shell,"",0)).toThrow();
  expect(()=>read({...shell,sender:{id:99}},"one",0)).toThrow();
  expect(service.readRunJournal).not.toHaveBeenCalled();
  read(shell,"one",2);
  expect(service.readRunJournal).toHaveBeenCalledWith("one",2);
  handlers.get("goga:runs")!(shell);
  expect(service.runCatalog).toHaveBeenCalledExactlyOnceWith();
});

it("keeps dashboard observers scoped and never dispatches an unowned refresh or privileged IPC from a guest",()=>{
  const handlers=new Map<string,Function>(), panels={connect:vi.fn(),select:vi.fn(),refresh:vi.fn(),detach:vi.fn()};
  const ownedRefresh=vi.fn(),stop=vi.fn();
  registerIPC({handle:(key:string,fn:Function)=>handlers.set(key,fn)} as any,{
    window:{webContents:{id:11}},shellURL:"file:///app/index.html",service:{hasRun:(id:string)=>id==="ours"},refreshDashboard:ownedRefresh,panels,stop
  } as any);
  const shell={sender:{id:11},senderFrame:{url:"file:///app/index.html",parent:null}},guest={sender:{id:12},senderFrame:{url:"http://localhost:5555/",parent:null}};
  const call=(name:string,event:any,...args:unknown[])=>handlers.get("goga:"+name)!(event,...args);
  expect(()=>call("attach-dashboard",guest,"p","http://localhost:5555",crypto.randomUUID())).toThrow();
  expect(()=>call("attach-dashboard",shell,{projectId:"p"},"http://localhost:5555",crypto.randomUUID())).toThrow();
  expect(panels.connect).not.toHaveBeenCalled();
  expect(()=>call("refresh-dashboard",shell,"attached:test")).toThrow();
  call("refresh-dashboard",shell,"attached:test","p",false);expect(panels.refresh).toHaveBeenCalledWith("p","attached:test",false);
  call("refresh-dashboard",shell,"ours");expect(ownedRefresh).toHaveBeenCalledExactlyOnceWith("ours");
  expect(stop).not.toHaveBeenCalled();
});

it("only the trusted shell can read or change the interface language", () => {
  const handlers = new Map<string, Function>();
  const preference = { get: vi.fn(() => "ru"), set: vi.fn(() => "en") };
  registerIPC({ handle: (k: string, f: Function) => handlers.set(k, f) } as any,
    { interfaceLanguage: preference, window: { webContents: { id: 1 } }, shellURL: "file:///app/index.html" } as any);
  const shell = { sender: { id: 1 }, senderFrame: { url: "file:///app/index.html", parent: null } };
  for (const name of ["get-interface-language", "set-interface-language"]) {
    const handler = handlers.get("goga:" + name)!;
    expect(() => handler({ ...shell, sender: { id: 2 } }, "en")).toThrow("IPC");
    expect(() => handler({ ...shell, senderFrame: { ...shell.senderFrame, parent: {} } }, "en")).toThrow("IPC");
    expect(() => handler({ ...shell, senderFrame: { ...shell.senderFrame, url: "http://localhost:12345" } }, "en")).toThrow("IPC");
  }
  expect(preference.set).not.toHaveBeenCalled();
  expect(handlers.get("goga:get-interface-language")!(shell)).toBe("ru");
  expect(handlers.get("goga:set-interface-language")!(shell, "en")).toBe("en");
  expect(preference.set).toHaveBeenCalledExactlyOnceWith("en");
});

it("keeps ChatGPT account and model IPC on dedicated trusted shell channels", () => {
  const handlers = new Map<string, Function>();
  const assistant = {
    listChatGPTAccounts: vi.fn(() => [{ id: "id", linked: true }]),
    signInChatGPTAccount: vi.fn(async () => ({ id: "id", linked: true })),
    cancelChatGPTAccountSignIn: vi.fn(async () => {}),
    signOutChatGPTAccount: vi.fn(async () => ({ remoteRevoked: true })),
    listChatGPTModels: vi.fn(() => [{ id: "model", name: "Model" }]),
  };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    {
      assistant,
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
    } as any,
  );
  const shell = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  const id = "a79a3b8b-d3ff-4899-89e6-4b232fd1f806";
  const routes = [
    ["assistant-chatgpt-accounts", assistant.listChatGPTAccounts, []],
    ["assistant-chatgpt-account-sign-in", assistant.signInChatGPTAccount, [id]],
    ["assistant-chatgpt-account-cancel", assistant.cancelChatGPTAccountSignIn, []],
    ["assistant-chatgpt-account-sign-out", assistant.signOutChatGPTAccount, [id]],
    ["assistant-chatgpt-models", assistant.listChatGPTModels, [id]],
  ] as const;
  for (const [channel, target, args] of routes) {
    const handle = handlers.get("goga:" + channel);
    expect(handle, channel).toBeDefined();
    expect(() => handle!({ ...shell, sender: { id: 2 } }, ...args)).toThrow("IPC");
    expect(() => handle!({
      ...shell,
      senderFrame: { ...shell.senderFrame, parent: {} },
    }, ...args)).toThrow("IPC");
    expect(() => handle!(shell, ...args, { injected: true })).toThrow();
    expect(target).not.toHaveBeenCalled();
    handle!(shell, ...args);
    expect(target).toHaveBeenCalledExactlyOnceWith(...args);
  }
  for (const name of ["assistant-chatgpt-link", "assistant-chatgpt-status", "assistant-chatgpt-cancel"]) {
    expect(handlers.has("goga:" + name)).toBe(false);
  }
  const signIn = handlers.get("goga:assistant-chatgpt-account-sign-in")!;
  signIn(shell);
  expect(assistant.signInChatGPTAccount).toHaveBeenLastCalledWith();
});

it("serves and answers assistant questions only on the trusted shell", () => {
  const handlers = new Map<string, Function>();
  const assistant = {
    pendingQuestion: vi.fn(() => ({ id: "current" })),
    answerQuestion: vi.fn(),
  };
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    { assistant, window: { webContents: { id: 1 } }, shellURL: "file:///app/index.html" } as any,
  );
  const shell = { sender: { id: 1 }, senderFrame: { url: "file:///app/index.html", parent: null } };
  const handle = crypto.randomUUID(), question = crypto.randomUUID();
  const answer = { action: "accept", optionIds: ["test"] };
  const routes = [
    ["assistant-pending-question", assistant.pendingQuestion, [handle, 0]],
    ["assistant-answer-question", assistant.answerQuestion, [handle, 0, question, answer]],
  ] as const;
  for (const [channel, target, args] of routes) {
    const call = handlers.get("goga:" + channel)!;
    expect(() => call({ ...shell, sender: { id: 2 } }, ...args)).toThrow("IPC");
    expect(() => call({ ...shell, senderFrame: { ...shell.senderFrame, parent: {} } }, ...args)).toThrow("IPC");
    expect(() => call(shell, "bad handle", ...args.slice(1))).toThrow();
    expect(() => call(shell, ...args, "unexpected")).toThrow();
    expect(target).not.toHaveBeenCalled();
    call(shell, ...args);
    expect(target).toHaveBeenCalledExactlyOnceWith(...args);
  }
});

it("serves assistant progress only to the main shell for a valid live turn ticket", () => {
  const handlers = new Map<string, Function>();
  const assistant = {
    progress: vi.fn(() => ({ revision: 4, text: "Safe preview", tools: [] })),
    send: vi.fn(),
  };
  const url = "file:///app/index.html";
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    { assistant, window: { webContents: { id: 1 } }, shellURL: url } as any,
  );
  const shell = { sender: { id: 1 }, senderFrame: { url, parent: null } };
  const handle = crypto.randomUUID(), ticket = crypto.randomUUID();
  const live = handlers.get("goga:assistant-progress")!;
  const send = handlers.get("goga:assistant-send")!;
  expect(() => live({ ...shell, sender: { id: 2 } }, handle, 0, ticket, 3)).toThrow("IPC");
  expect(() => live({ ...shell, senderFrame: { url, parent: {} } }, handle, 0, ticket, 3)).toThrow("IPC");
  expect(() => live(shell, handle, 0, "not-a-ticket", 3)).toThrow();
  expect(() => live(shell, handle, 0, ticket, -1)).toThrow();
  expect(() => live(shell, handle, 0, ticket, Number.MAX_SAFE_INTEGER + 1)).toThrow();
  expect(() => live(shell, handle, 0, ticket, 3, {})).toThrow();
  expect(assistant.progress).not.toHaveBeenCalled();
  expect(live(shell, handle, 0, ticket, 3)).toMatchObject({ revision: 4 });
  expect(assistant.progress).toHaveBeenCalledExactlyOnceWith(handle, 0, ticket, 3);
  const prompt = { question: "Synthetic" };
  expect(() => send(shell, handle, 0, prompt, "not-a-ticket")).toThrow();
  send(shell, handle, 0, prompt, ticket);
  send(shell, handle, 0, prompt);
  expect(assistant.send.mock.calls).toEqual([
    [handle, 0, prompt, ticket],
    [handle, 0, prompt],
  ]);
});

it("validates the optional assistant cancel ticket on the trusted shell and preserves legacy calls", () => {
  const handlers = new Map<string, Function>();
  const cancel = vi.fn();
  const url = "file:///app/index.html";
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    { assistant: { cancel }, window: { webContents: { id: 1 } }, shellURL: url } as any,
  );
  const shell = { sender: { id: 1 }, senderFrame: { url, parent: null } };
  const handle = crypto.randomUUID(), ticket = crypto.randomUUID();
  const call = handlers.get("goga:assistant-cancel")!;
  expect(() => call({ ...shell, sender: { id: 2 } }, handle, 0, ticket)).toThrow("IPC");
  expect(() => call({ ...shell, senderFrame: { url, parent: {} } }, handle, 0, ticket)).toThrow("IPC");
  expect(() => call(shell, handle, 0, "not-a-ticket")).toThrow();
  expect(() => call(shell, handle, 0, ticket, "extra")).toThrow();
  expect(cancel).not.toHaveBeenCalled();
  call(shell, handle, 0, ticket);
  call(shell, handle, 0);
  expect(cancel.mock.calls).toEqual([[handle, 0, ticket], [handle, 0]]);
});

it("finishes from evidence only with a trusted shell and owner-issued checkpoint; renderer cannot provide evidence or commands", () => {
  const handlers = new Map<string, Function>();
  const finishFromEvidence = vi.fn();
  const url = "file:///app/index.html";
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    { assistant: { finishFromEvidence }, window: { webContents: { id: 1 } }, shellURL: url } as any,
  );
  const event = { sender: { id: 1 }, senderFrame: { url, parent: null } };
  const h = crypto.randomUUID(), c = crypto.randomUUID(), token = crypto.randomUUID();
  const call = handlers.get("goga:assistant-finish-from-evidence")!;
  expect(() => call({ ...event, sender: { id: 2 } }, h, 1, c, token)).toThrow("IPC");
  expect(() => call({ ...event, senderFrame: { url, parent: {} } }, h, 1, c)).toThrow("IPC");
  expect(() => call(event, h, 1)).toThrow();
  expect(() => call(event, h, -1, c)).toThrow();
  expect(() => call(event, h, 1, "not-an-id")).toThrow();
  expect(() => call(event, h, 1, c, token, { evidence: "untrusted" })).toThrow();
  expect(finishFromEvidence).not.toHaveBeenCalled();
  call(event, h, 1, c, token);
  call(event, h, 1, c);
  expect(finishFromEvidence.mock.calls).toEqual([[h, 1, c, token], [h, 1, c]]);
});

it("retries an assistant request only from the trusted shell and with a host ticket", () => {
  const handlers = new Map<string, Function>();
  const retry = vi.fn();
  const url = "file:///app/index.html";
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    { assistant: { retry }, window: { webContents: { id: 1 } }, shellURL: url } as any,
  );
  const shell = { sender: { id: 1 }, senderFrame: { url, parent: null } };
  const h = crypto.randomUUID(), checkpoint = crypto.randomUUID(), token = crypto.randomUUID();
  const call = handlers.get("goga:assistant-retry")!;
  expect(call).toBeDefined();
  expect(() => call({ ...shell, sender: { id: 2 } }, h, 0, checkpoint)).toThrow("IPC");
  expect(() => call({ ...shell, senderFrame: { url, parent: {} } }, h, 0, checkpoint)).toThrow("IPC");
  expect(() => call(shell, h, 0)).toThrow();
  expect(() => call(shell, h, -1, checkpoint)).toThrow();
  expect(() => call(shell, h, 0, "not-a-checkpoint")).toThrow();
  expect(() => call(shell, h, 0, checkpoint, { question: "Untrusted replacement" })).toThrow();
  expect(() => call(shell, h, 0, checkpoint, token, { operationMode: "auto" })).toThrow();
  expect(retry).not.toHaveBeenCalled();
  call(shell, h, 0, checkpoint);
  call(shell, h, 0, checkpoint, token);
  expect(retry.mock.calls).toEqual([[h, 0, checkpoint], [h, 0, checkpoint, token]]);
});

it("only dismisses a catalog proposal for the trusted shell and exact card identity", () => {
  const handlers = new Map<string, Function>();
  const assistant = { dismissCatalogProposal: vi.fn() };
  const url = "file:///app/index.html";
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    { assistant, window: { webContents: { id: 1 } }, shellURL: url } as any,
  );
  const shell = { sender: { id: 1 }, senderFrame: { url, parent: null } };
  const call = handlers.get("goga:assistant-dismiss-catalog-proposal")!;
  const h = crypto.randomUUID(), id = "a".repeat(64);
  expect(call).toBeTypeOf("function");
  expect(() => call({ ...shell, sender: { id: 2 } }, h, 0, 1, id)).toThrow("IPC");
  for (const args of [[h, -1, 1, id], [h, 0, "1", id], [h, 0, 1, "filename"], [h, 0, 1, id, {}]])
    expect(() => call(shell, ...args)).toThrow();
  expect(assistant.dismissCatalogProposal).not.toHaveBeenCalled();
  call(shell, h, 0, 1, id);
  expect(assistant.dismissCatalogProposal).toHaveBeenCalledExactlyOnceWith(h, 0, 1, id);
});

it("resets assistant history only for the trusted shell and undoes only with a host-issued ticket", () => {
  const handlers = new Map<string, Function>();
  const assistant = { beginReset: vi.fn(), undoReset: vi.fn() };
  const url = "file:///app/index.html";
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    { assistant, window: { webContents: { id: 1 } }, shellURL: url } as any,
  );
  const shell = { sender: { id: 1 }, senderFrame: { url, parent: null } };
  const handle = crypto.randomUUID(), ticket = crypto.randomUUID();
  const begin = handlers.get("goga:assistant-begin-reset")!;
  const undo = handlers.get("goga:assistant-undo-reset")!;
  expect(begin).toBeTypeOf("function");
  expect(undo).toBeTypeOf("function");
  expect(() => begin({ ...shell, sender: { id: 2 } }, handle, 0)).toThrow("IPC");
  expect(() => begin({ ...shell, sender: { id: 2 } }, handle, 0, true)).toThrow("IPC");
  expect(() => begin(shell, handle, -1)).toThrow();
  expect(() => begin(shell, handle, 0, false)).toThrow();
  expect(() => begin(shell, handle, 0, { immediate: true })).toThrow();
  expect(() => undo(shell, handle, 1)).toThrow();
  expect(() => undo(shell, handle, 1, ticket, [])).toThrow();
  expect(assistant.beginReset).not.toHaveBeenCalled();
  expect(assistant.undoReset).not.toHaveBeenCalled();
  begin(shell, handle, 0);
  undo(shell, handle, 1, ticket);
  expect(assistant.beginReset).toHaveBeenCalledExactlyOnceWith(handle, 0);
  begin(shell, handle, 1, true);
  expect(assistant.beginReset).toHaveBeenNthCalledWith(2, handle, 1, true);
  expect(assistant.undoReset).toHaveBeenCalledExactlyOnceWith(handle, 1, ticket);
});

it("binds a live Auto switch to the trusted main frame and exact argument shape", () => {
  const handlers = new Map<string, Function>();
  const assistant = { setLiveAuto: vi.fn(async () => true) };
  const url = "file:///app/index.html";
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    { assistant, window: { webContents: { id: 1 } }, shellURL: url } as any,
  );
  const shell = { sender: { id: 1 }, senderFrame: { url, parent: null } };
  const handle = crypto.randomUUID(), token = crypto.randomUUID();
  const update = handlers.get("goga:assistant-set-live-auto")!;
  expect(update).toBeTypeOf("function");
  expect(() => update({ ...shell, senderFrame: { url, parent: {} } }, handle, 0, token, true)).toThrow("IPC");
  expect(() => update(shell, handle, -1, token, true)).toThrow();
  expect(() => update(shell, handle, 0, undefined, true)).toThrow();
  expect(() => update(shell, handle, 0, token, "yes")).toThrow();
  expect(() => update(shell, handle, 0, token, true, { approve: true })).toThrow();
  expect(assistant.setLiveAuto).not.toHaveBeenCalled();
  update(shell, handle, 0, token, true);
  expect(assistant.setLiveAuto).toHaveBeenCalledExactlyOnceWith(handle, 0, token, true);
});

it("seals deferred interaction decisions behind the trusted assistant shell and a strict shape", () => {
  const handlers = new Map<string, Function>();
  const assistant = { resolveInteraction: vi.fn(), continueInteraction: vi.fn() };
  const url = "file:///app/index.html";
  registerIPC(
    { handle: (key: string, fn: Function) => handlers.set(key, fn) } as any,
    { assistant, window: { webContents: { id: 1 } }, shellURL: url } as any,
  );
  const shell = { sender: { id: 1 }, senderFrame: { url, parent: null } };
  const handle = crypto.randomUUID(), interaction = crypto.randomUUID();
  const resolve = handlers.get("goga:assistant-resolve-interaction")!;
  const proceed = handlers.get("goga:assistant-continue-interaction")!;
  expect(resolve).toBeDefined();
  expect(proceed).toBeDefined();
  const decision = { kind: "action", allow: true };
  for (const bad of [
    { kind: "action", allow: "yes" },
    { ...decision, scope: "foreign" },
    { kind: "question", answer: { action: "accept", text: "answer", autorun: true } },
    { kind: "question", answer: { action: "decline", optionIds: ["still-accept"] } },
    { kind: "question", answer: { action: "accept" } },
  ]) expect(() => resolve(shell, handle, 0, interaction, bad)).toThrow();
  expect(() => resolve({ ...shell, sender: { id: 2 } }, handle, 0, interaction, decision)).toThrow("IPC");
  expect(() => proceed({ ...shell, senderFrame: { url, parent: {} } }, handle, 0, interaction)).toThrow("IPC");
  expect(() => proceed(shell, handle, -1, interaction)).toThrow();
  expect(() => proceed(shell, handle, 0, interaction, crypto.randomUUID(), "extra")).toThrow();
  expect(assistant.resolveInteraction).not.toHaveBeenCalled();
  expect(assistant.continueInteraction).not.toHaveBeenCalled();
  resolve(shell, handle, 0, interaction, decision);
  proceed(shell, handle, 0, interaction);
  expect(assistant.resolveInteraction).toHaveBeenCalledExactlyOnceWith(handle, 0, interaction, decision);
  expect(assistant.continueInteraction).toHaveBeenCalledExactlyOnceWith(handle, 0, interaction);
  const turnToken = crypto.randomUUID();
  const modes = { operationMode: "review", autonomous: false };
  for (const bad of [
    { operationMode: "unsafe" }, { autonomous: "yes" }, { ...modes, approve: true },
  ]) expect(() => proceed(shell, handle, 0, interaction, turnToken, bad)).toThrow();
  proceed(shell, handle, 0, interaction, turnToken, modes);
  expect(assistant.continueInteraction).toHaveBeenNthCalledWith(2, handle, 0, interaction, turnToken, modes);
  proceed(shell, handle, 0, interaction, null, { operationMode: "plan" });
  expect(assistant.continueInteraction).toHaveBeenNthCalledWith(3, handle, 0, interaction, undefined, { operationMode: "plan" });
});

it("correlates identical failures to the exact validated read and keeps cancellation and malformed requests out", async () => {
  const handlers = new Map<string, Function>();
  const fileError = new Error("Same physical failure");
  const contractError = new Error("Same physical failure");
  const gitError = new Error("Same physical failure");
  let failFile!: (error: Error) => void;
  let failContract!: (error: Error) => void;
  const refs = [
    "ee89a66b-dd1d-4aca-b62b-c6b12f7848ca",
    "70f35b93-4cd5-4c46-bc3c-58c6bb80e53c",
    "1fca14fc-5b06-43a5-85a7-f81a11f7461d",
  ];
  const service = {
    readOverviewFile: vi.fn(() => new Promise((_ok, fail) => { failFile = fail; })),
    readOverviewContract: vi.fn(() => new Promise((_ok, fail) => { failContract = fail; })),
    readGitSummary: vi.fn(async () => { throw gitError; }),
    recordDesktopFailure: vi.fn(async (_scope, _method, error) =>
      error === fileError ? refs[0] : error === contractError ? refs[1] : refs[2]),
  };
  registerIPC({ handle: (key: string, fn: Function) => handlers.set(key, fn) } as any, {
    service, settings: {}, window: { webContents: { id: 1 } }, shellURL: "file:///app/index.html",
  } as any);
  const event = { sender: { id: 1 }, senderFrame: { url: "file:///app/index.html", parent: null } };
  const read = handlers.get("goga:read-request")!;
  const result = (diagnosticRef: string, scope: string) => ({
    desktopOperationFailure: 1, message: "Same physical failure", diagnosticRef, scope,
  });
  const file = read(event, "file", "readOverviewFile", ["project-a", "src/README.md"]);
  const contract = read(event, "contract", "readOverviewContract", ["project-b", "src/cell"]);
  await Promise.resolve();
  failContract(contractError);
  await expect(contract).resolves.toEqual(result(refs[1]!, "project-b"));
  failFile(fileError);
  await expect(file).resolves.toEqual(result(refs[0]!, "project-a"));
  await expect(read(event, "git", "readGitSummary", ["project-a"]))
    .resolves.toEqual(result(refs[2]!, "project-a"));
  expect(service.recordDesktopFailure.mock.calls.map(call => call.slice(0, 4))).toEqual([
    ["project-b", "readOverviewContract", contractError, "src/cell"],
    ["project-a", "readOverviewFile", fileError, "src/README.md"],
    ["project-a", "readGitSummary", gitError, undefined],
  ]);

  await expect(read(event, "malformed", "readOverviewFile", ["project-a", "../private"]))
    .rejects.toThrow();
  const cancel = read(event, "cancelled", "readOverviewFile", ["project-a", "src/README.md"]);
  await Promise.resolve();
  handlers.get("goga:cancel-read")!(event, "cancelled");
  await expect(cancel).rejects.toThrow();
  failFile(fileError);
  await Promise.resolve();
  await Promise.resolve();
  expect(service.recordDesktopFailure).toHaveBeenCalledTimes(3);
});

it("does not rebind a failed read to the replacement registered under the same project id", async () => {
  const handlers = new Map<string, Function>();
  const generation = Symbol("journal generation");
  const error = new Error("Physical read failed");
  const scope = "fixture-project";
  let owner = "original physical workspace";
  let fail!: () => void;
  const service = {
    readOverviewSchema: vi.fn(() => new Promise((_ok, reject) => { fail = () => reject(error); })),
    desktopDiagnosticGeneration: vi.fn(() => generation),
    assistantOwner: vi.fn(async () => owner),
    recordDesktopFailure: vi.fn(async (_scope, _method, _error, _target, _outcome, _generation, expected) =>
      expected === owner ? "ee89a66b-dd1d-4aca-b62b-c6b12f7848ca" : undefined),
  };
  registerIPC({ handle: (key: string, fn: Function) => handlers.set(key, fn) } as any, {
    service, settings: {}, window: { webContents: { id: 1 } }, shellURL: "file:///app/index.html",
  } as any);
  const event = { sender: { id: 1 }, senderFrame: { url: "file:///app/index.html", parent: null } };
  const result = handlers.get("goga:read-request")!(event, "map", "readOverviewSchema", [scope]);
  await Promise.resolve();
  await Promise.resolve();
  expect(service.assistantOwner).toHaveBeenCalledExactlyOnceWith(scope);
  owner = "replacement physical workspace";
  fail();
  await expect(result).rejects.toBe(error);
  expect(service.recordDesktopFailure).toHaveBeenCalledExactlyOnceWith(
    scope, "readOverviewSchema", error, undefined, undefined, generation, "original physical workspace",
  );
});

it("binds live user input to its main frame, generation, turn and message ID", () => {
  const handlers = new Map<string, Function>();
  const assistant = { steer: vi.fn(() => "accepted") };
  const url = "file:///app/index.html";
  registerIPC({handle:(key:string,fn:Function)=>handlers.set(key,fn)} as any,
    {assistant,window:{webContents:{id:1}},shellURL:url} as any);
  const shell = {sender:{id:1},senderFrame:{url,parent:null}};
  const handle=crypto.randomUUID(), token=crypto.randomUUID(), msg=crypto.randomUUID();
  const prompt={question:"also check the second line",intent:"screen.help",attachments:[]};
  const steer=handlers.get("goga:assistant-steer")!;
  expect(()=>steer({...shell,senderFrame:{url,parent:{}}},handle,0,token,msg,prompt)).toThrow("IPC");
  expect(()=>steer(shell,handle,-1,token,msg,prompt)).toThrow();
  expect(()=>steer(shell,handle,0,token,"not-an-id",prompt)).toThrow();
  expect(()=>steer(shell,handle,0,token,msg,prompt,true)).toThrow();
  expect(assistant.steer).not.toHaveBeenCalled();
  expect(steer(shell,handle,0,token,msg,prompt)).toBe("accepted");
  expect(assistant.steer).toHaveBeenCalledExactlyOnceWith(handle,0,token,msg,prompt);
});

it("previews the selected workflow without a separate overlay switch", async () => {
  const handlers = new Map<string, Function>();
  const previewProcess = vi.fn(async () => ({ status: "ready" }));
  registerIPC({ handle: (channel: string, fn: Function) => handlers.set(channel, fn) } as any, {
    service: { previewProcess }, settings: {}, window: { webContents: { id: 1 } },
    shellURL: "file:///app/index.html",
  } as any);
  const event = {sender:{id:1},senderFrame:{url:"file:///app/index.html",parent:null}};
  const preview = handlers.get("goga:preview-process")!;
  const request = { pipeline: "sample", workflow: "release-review", profile: null };
  // The retired flag must not allow a selected workflow to be silently ignored.
  expect(() => preview(event, "project", { ...request, compareOnly: true })).toThrow();
  expect(previewProcess).not.toHaveBeenCalled();
  await preview(event, "project", request);
  expect(previewProcess).toHaveBeenCalledWith("project", request);
});

it("registers the four skill-folder operations as app settings and accepts only native selections", async () => {
  const {IPC_SCOPES}=await import("../src/shared/operation-scopes");
  const names=["assistant-skill-folders","assistant-pick-skill-folder","assistant-add-skill-folder","assistant-remove-skill-folder"];
  const handlers=new Map<string,Function>(), shellURL="file:///fixture/index.html";
  const valid={sender:{id:1}, senderFrame:{parent:null,url:shellURL}};
  const id="c21383af-84f1-4274-b4fa-f44b72161cb3", folder={id,name:"Fixture",path:"/fixture/skills",skills:[]};
  const library={list:vi.fn(async()=>[]), pick:vi.fn(async()=>folder), add:vi.fn(),remove:vi.fn()};
  const pickSkillDirectory=vi.fn(async()=>folder.path);
  registerIPC({handle:(channel,fn)=>void handlers.set(channel,fn)},{
    service:{},settings:{},window:{webContents:{id:1}},shellURL,skillLibrary:library,pickSkillDirectory,
  } as any);
  const [list,pick,add,remove]=names.map(key=>{
    expect(IPC_SCOPES[key]).toBe("home");
    const fn=handlers.get("goga:"+key)!; expect(typeof fn).toBe("function");
    expect(()=>fn({...valid,sender:{id:2}})).toThrow();return fn;
  });
  expect(()=>list(valid,"/untrusted")).toThrow();
  await expect(pick(valid,"/untrusted")).rejects.toThrow();
  expect(()=>add(valid,folder.path,folder.name)).toThrow();
  expect(()=>remove(valid,folder.path)).toThrow();
  expect(pickSkillDirectory).not.toHaveBeenCalled();expect(library.pick).not.toHaveBeenCalled();
  expect(library.add).not.toHaveBeenCalled();expect(library.remove).not.toHaveBeenCalled();
  await expect(list(valid)).resolves.toEqual([]);
  await expect(pick(valid)).resolves.toEqual(folder); expect(library.pick).toHaveBeenCalledExactlyOnceWith(folder.path);
  await add(valid,id,folder.name);expect(library.add).toHaveBeenCalledExactlyOnceWith(id,folder.name);
  await remove(valid,id);expect(library.remove).toHaveBeenCalledExactlyOnceWith(id);
});

it("keeps global environment edits separate from project runtime switches and restricts both to the shell", async () => {
  const handlers = new Map<string, Function>();
  const service = {
    readSharedEnvironment: vi.fn(async () => ({ variables: [], version: "v" })),
    syncEnvironmentGroups: vi.fn(async () => {}),
    saveSharedEnvironment: vi.fn(async () => {}),
    saveProjectSettings: vi.fn(async () => {}),
  };
  const url = "file:///app/index.html";
  registerIPC({ handle: (key: string, fn: Function) => handlers.set(key, fn) } as any, {
    service, settings: {}, window: { webContents: { id: 1 } }, shellURL: url,
  } as any);
  const shell = {sender:{id:1},senderFrame:{url,parent:null}};
  const id = "f86c1d6e-8c40-481a-b011-d91643d05e67";
  const list = handlers.get("goga:read-shared-environment")!;
  const sync = handlers.get("goga:sync-environment-groups")!;
  const edit = handlers.get("goga:save-shared-environment")!;
  const project = handlers.get("goga:save-project-settings")!;
  const row = { key:"COLOR", value:"red", secret:false };
  const settings = { executable:"goga", profile:"", env:[], sharedRuntime:[id] };
  for (const call of [list, sync, edit, project])
    expect(() => call({...shell, sender:{id:2}})).toThrow();
  expect(() => list(shell, "extra")).toThrow();
  expect(() => edit(shell, [{...row,runtime:true}], "v")).toThrow();
  expect(() => sync(shell, [{id:"g",name:"ignored",projectIds:[]}])).toThrow();
  expect(() => project(shell, "p", {...settings, sharedEnv:[row]}, "v")).toThrow();
  expect(() => project(shell, "p", {...settings, sharedRuntime:["COLOR"]}, "v")).toThrow();
  expect(() => project(shell, "p", {...settings, sharedRuntime:[id,id]}, "v")).toThrow();
  for (const method of Object.values(service)) expect(method).not.toHaveBeenCalled();
  await expect(handlers.get("goga:read-request")!(shell,id,"readSharedEnvironment",[])).resolves.toEqual({variables:[],version:"v"});
  await sync(shell, [{id:"g",projectIds:["p"]}]);
  await edit(shell, [row],"v");
  await project(shell,"p",settings,"v");
  expect(service.saveSharedEnvironment).toHaveBeenCalledExactlyOnceWith([row],"v");
  expect(service.saveProjectSettings).toHaveBeenCalledExactlyOnceWith("p",settings,"v");
});
