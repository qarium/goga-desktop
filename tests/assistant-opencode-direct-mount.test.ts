import { expect, it, vi } from "vitest";
import { t } from "../src/shared/i18n";

const deps = vi.hoisted(() => ({
  compose: vi.fn(() => ({ assistant: {}, dispose: async () => {} })),
  stage: vi.fn(async () => ({close: async () => {}})),
  publication: vi.fn(() => ({ dispatchApprovedPatch: vi.fn(), dispose: vi.fn() })),
}));
vi.mock("../src/host/assistant/opencode-main-composition", () => ({ composeOpenCodeAssistant: deps.compose }));
vi.mock("../src/host/assistant/opencode-sdk-launcher", () => ({stageOpenCodeSDKRuntime:deps.stage}));
vi.mock("../src/main/opencode-publication-ipc", () => ({ registerOpenCodePublicationIPC: deps.publication }));

import { mountOpenCodeChatGPT } from "../src/main/opencode-chatgpt";

it("mounts the direct variant without a writable projection or fake Bash tool", async () => {
  const app = mountOpenCodeChatGPT({
    runtime: { type: "sdk", direct: true, manifestSha256: "fixture", resources: "/fixture" },
  } as Parameters<typeof mountOpenCodeChatGPT>[0]);
  try {
    expect(deps.publication).not.toHaveBeenCalled();
    expect(deps.compose).toHaveBeenCalledWith(undefined, expect.objectContaining({
      nativeModes: true, direct: expect.objectContaining({
        bind: expect.any(Function), projectShell: expect.any(Function), select: expect.any(Function), start: expect.any(Function),
      }),
    }));
    const composition = (deps.compose.mock.lastCall as unknown as [unknown, Record<string, unknown>])[1];
    expect(composition.project).toBeUndefined();
    expect(composition.workspace).toBeUndefined();
    expect(composition.topicTools).toBeUndefined();
  } finally {
    await app.dispose();
  }
});

it.each([
  { endpoint:"https://api.openai.com/v1", key:undefined, ready:false },
  { endpoint:"http://127.0.0.1:43210/v1", key:undefined, ready:true },
])("checks the configured Qwen adapter without probing the model: $endpoint", async ({endpoint,key,ready}) => {
  const row = {id:"q", agent:"qwen", model:"qwen-test", endpoint, envKeys:[]};
  const qwenCredential = vi.fn(async () => key);
  const legacy = {listConnections: vi.fn(async () => [row]), checkConnection:vi.fn()};
  const app = mountOpenCodeChatGPT({legacy, qwenCredential,
    runtime:{type:"sdk", direct:true, manifestSha256:"fixture", resources:"/fixture"}
  } as unknown as Parameters<typeof mountOpenCodeChatGPT>[0]);
  try {
    const result = await app.assistant.checkConnection(row.id);
    expect(result.available).toBe(ready);
    expect(result.message).toBe(t(ready ? "assistantHost.openCodeComponentReady" : "assistantHost.openCodeProviderConfiguration"));
    expect(result.message).not.toMatch(/ChatGPT/);
    expect(qwenCredential).toHaveBeenCalledOnce();
    expect(legacy.checkConnection).not.toHaveBeenCalled();
  } finally { await app.dispose(); }
});

it("keeps the staged worker alive for native stop and its receipt; quit can retry an unconfirmed stop", async () => {
  let release!: () => void;
  const decision = new Promise<void>(resolve => {release=resolve;});
  const closeJobs = vi.fn().mockImplementationOnce(async () => {
    await decision;
    throw Error("native process outcome not confirmed");
  }).mockResolvedValue(undefined);
  deps.compose.mockReturnValueOnce({assistant:{},dispose:closeJobs});
  const unstage = vi.fn(async () => {});
  deps.stage.mockResolvedValueOnce({close:unstage});
  const row = {id:"q",agent:"qwen",model:"qwen-test",endpoint:"http://127.0.0.1:43210/v1",envKeys:[]};
  const app=mountOpenCodeChatGPT({legacy:{listConnections:async()=>[row]},providerCredential:async()=>undefined,
    runtime:{type:"sdk",direct:true,manifestSha256:"fixture",resources:"/fixture"}
  } as unknown as Parameters<typeof mountOpenCodeChatGPT>[0]);
  expect((await app.assistant.checkConnection(row.id)).available).toBe(true);
  const signal=(deps.stage.mock.lastCall as unknown as [{signal:AbortSignal}])[0].signal;
  const first=app.dispose();
  const failed=expect(first).rejects.toThrow("outcome not confirmed");
  try {
    expect(app.dispose()).toBe(first);
    expect(signal.aborted).toBe(false);
  } finally {release();await failed;}
  expect(unstage).not.toHaveBeenCalled();
  expect(signal.aborted).toBe(false);
  await app.dispose();
  await app.dispose();
  expect(closeJobs).toHaveBeenCalledTimes(2);
  expect(signal.aborted).toBe(true);
  expect(unstage).toHaveBeenCalledTimes(1);
});
