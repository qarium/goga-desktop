import { assistantDesktopInstructions } from "../src/host/assistant/system-prompt";
import { expect, test, vi } from "vitest";
import { startOpenCodeDockerChat } from "../src/host/assistant/opencode-docker-chat";

test("rejects a cancelled or replaced owner before starting a native worker", async () => {
  const checkOwner = vi.fn(async () => {});
  const cancelled = new AbortController();
  cancelled.abort();
  const start = (signal: AbortSignal) =>
    startOpenCodeDockerChat(
      {
        owner: checkOwner,
        socket: "/unused/pilot/.docker/run/docker.sock",
        resources: "/unused/resources",
        model: "gpt-fixture",
        token: "synthetic-fixture-token",
      },
      signal,
    );
  await expect(start(cancelled.signal)).rejects.toThrow();
  expect(checkOwner).not.toHaveBeenCalled();
  checkOwner.mockRejectedValueOnce(Error("topic replaced"));
  await expect(start(new AbortController().signal)).rejects.toThrow(
    "topic replaced",
  );
  expect(checkOwner).toHaveBeenCalledOnce();
});

const launch = vi.hoisted(() => {
  const calls: string[] = [];
  const scope = new AbortController();
  const stub = new Proxy({}, { get: () => () => {} });
  return {
    calls,
    scope,
    engine: { dispose: async () => {} },
    guest: { id:'a'.repeat(64), close: async () => {}, assertReady: async () => {} },
    stage: {
      configure: vi.fn(async (_config:unknown) => { calls.push('configure'); }),
      startResponses: async () => { calls.push('gateway-relay'); return { stderr: stub }; },
      startAcp: async () => { calls.push('native-acp'); return { stderr: stub, stdin: stub, kill: () => {} }; },
    },
    snapshot: {
      capture: vi.fn(async () => Buffer.from('fixture snapshot')),
      restore: vi.fn(async () => { calls.push('restore'); }),
    },
    gateway: vi.fn(async (..._args: unknown[]) => ({
      token: 'a'.repeat(64), close: () => {},
      openCodeTrace: () => ({ modelPhase: 'completed' as const, round: 2 }),
    })),
    relay: vi.fn(() => ({ ready: Promise.resolve(), done: new Promise<never>(() => {}), close: () => {} })),
    connect: vi.fn(async (_stream, _options) => ({ sessionId: 'ses_fixtureSession' })),
  };
});
vi.mock('node:stream', async (original) => ({
  ...(await original<typeof import('node:stream')>()),
  Readable: { toWeb: () => {} },
  Writable: { toWeb: () => {} },
}));
vi.mock('../src/host/assistant/opencode-docker-engine', () => ({ openCodeLocalDocker: async () => launch.engine }));
vi.mock('../src/host/assistant/opencode-guest', () => ({ openOpenCodeGuest: async () => launch.guest }));
vi.mock('../src/host/assistant/opencode-guest-stage', () => ({ stageOpenCodeGuest: async () => launch.stage }));
vi.mock('../src/host/assistant/model-gateway', () => ({ openCodeChatGPTModelGateway: launch.gateway }));
vi.mock('../src/host/assistant/opencode-responses-relay', () => ({ startOpenCodeResponsesRelay: launch.relay }));
vi.mock('../src/host/assistant/opencode-acp-stdio', () => ({ openCodeAcpStdio: () => {} }));
vi.mock('../src/host/assistant/opencode-acp-session', () => ({ connectOpenCodeSession: launch.connect }));
vi.mock('../src/host/assistant/opencode-snapshot', () => ({ openCodeGuestSnapshots: () => launch.snapshot }));

test('hydrates the exact native session before opening ACP and checkpoints that same session', async () => {
  const signal = launch.scope.signal;
  const persisted = Buffer.from('fixture snapshot');
  const worker = await startOpenCodeDockerChat({
    owner: async () => {},
    socket: '/unused/pilot/.docker/run/docker.sock', resources: '/unused/resources',
    model: 'gpt-fixture', token: 'synthetic-fixture-token',
    nativeState: { sessionId: 'ses_fixtureSession', bytes: persisted },
  }, signal);
  expect(launch.calls).toEqual(['configure', 'restore', 'gateway-relay', 'native-acp']);
  expect(launch.gateway.mock.calls.at(-1)?.[6]).toEqual({
    guestConnectionInstructions:assistantDesktopInstructions,
  });
  expect(launch.snapshot.restore).toHaveBeenCalledWith('ses_fixtureSession', persisted, expect.any(AbortSignal));
  expect(launch.connect).toHaveBeenCalledWith(undefined, expect.objectContaining({ resumeSessionId: 'ses_fixtureSession' }));
  await expect(worker.captureNativeState(signal)).resolves.toEqual(persisted);
  expect(launch.snapshot.capture).toHaveBeenCalledWith('ses_fixtureSession', expect.any(AbortSignal));
  await worker.close().catch(() => {});
});

test('only a trusted projection parity enables stock shell in the Docker chat', async () => {
  const controller = new AbortController();
  const base = {
    owner: async () => {},
    socket: '/unused/pilot/.docker/run/docker.sock', resources: '/unused/resources',
    model: 'gpt-fixture', token: 'synthetic-fixture-token',
  };
  const request = {
    sessionId:"ses_fixtureSession",
    toolCall:{kind:"execute" as const, toolCallId:"tool-shell",title:"not executable",rawInput:{command:"printf approved",workdir:"/lab/project"}},
    options:[],
  };
  const check = async (shell?: Parameters<typeof startOpenCodeDockerChat>[0]["shell"]) => {
    const worker = await startOpenCodeDockerChat({...base, shell}, controller.signal);
    const configured = launch.stage.configure.mock.calls.at(-1)?.[0];
    const approved = await worker.qualifyPermission(request);
    await worker.close();
    return {configured,approved};
  };
  const notConfigured = await check();
  expect(notConfigured.configured).not.toHaveProperty("shellNonce");
  expect(notConfigured.approved).toBeUndefined();
  const digest = "1".repeat(64);
  const relay = {pinHostRevision: vi.fn(async () => undefined)};
  const mismatch = await check({...relay, revisionParity: async()=>({hostRevision:digest,guestRevision:"2".repeat(64)})});
  expect(mismatch.configured).not.toHaveProperty("shellNonce");
  expect(mismatch.approved).toBeUndefined();
  const enabled = await check({...relay, revisionParity: async()=>({hostRevision:digest,guestRevision:digest})});
  expect(enabled.configured).toHaveProperty("shellNonce");
  expect(enabled.approved).toMatchObject({label:"shell",detail:"printf approved"});
  expect(relay.pinHostRevision).not.toHaveBeenCalled();
});

test("retired foreground inference rejects the pending ACP prompt instead of waiting for a stock retry", async () => {
  const controller = new AbortController();
  const prompt = vi.fn(() => new Promise<never>(() => {}));
  const cancel = vi.fn(async () => {});
  let closed!: (error: Error) => void;
  const done = new Promise<never>((_, reject) => { closed = reject; });
  void done.catch(() => {});
  launch.relay.mockReturnValueOnce({ ready: Promise.resolve(), done, close: vi.fn() });
  launch.connect.mockResolvedValueOnce({sessionId: "ses_fixtureSession", prompt, cancel} as never);
  const worker = await startOpenCodeDockerChat({
    owner: async () => {}, socket: "/unused/.docker/run/docker.sock", resources: "/unused/assets",
    model: "gpt-fixture", token: "synthetic-fixture-token",
  }, controller.signal);
  try {
    const error = expect(worker.session.prompt([{type: "text", text: "One question"}])).rejects.toMatchObject({
      issue: {kind: "permission", status: 403, round: 1, requestId: "req_" + "a".repeat(20)},
    });
    expect(prompt).toHaveBeenCalledOnce();
    const terminalInference = launch.gateway.mock.calls.at(-1)?.[5];
    expect(terminalInference).toBeTypeOf("function");
    (terminalInference as (issue: unknown) => void)({
      kind: "permission", status: 403, round: 1, requestId: "req_" + "a".repeat(20),
    });
    closed(Error("secondary relay shutdown must not replace the first failure"));
    await error;
    await expect(worker.session.prompt([{type:"text", text:"No replacement dispatch"}]))
      .rejects.toMatchObject({issue:{kind:"permission", status:403, round:1}});
    expect(prompt).toHaveBeenCalledOnce();
    await expect(worker.captureNativeState(controller.signal)).rejects.toThrow();
  } finally { await worker.close(); }
});

test("stock Bash accepts an exact pipeline info command without enabling general Bash or a project mount", async () => {
  const worker = await startOpenCodeDockerChat({
    owner: async () => {}, socket: "/unused/.docker/run/docker.sock", resources: "/unused/assets",
    model: "gpt-fixture", token: "synthetic-fixture-token",
    pipelineInfo: { qualify: async () => ({ assertCurrent: async () => {}, identity: "fixture revision", run: vi.fn() }) },
  }, new AbortController().signal);
  const permission = (command: string) => ({ sessionId: "ses_fixtureSession", options: [],
    toolCall: { toolCallId: "one", title: "fixture", kind: "execute" as const, rawInput: { command, workdir: "/lab/project" } } });
  try {
    expect(launch.stage.configure.mock.calls.at(-1)?.[0]).toHaveProperty("shellNonce");
    await expect(worker.qualifyPermission(permission("goga pipeline fixture --info"))).resolves.toMatchObject({
      label: "shell", detail: expect.stringContaining("goga pipeline fixture --info"),
    });
    await expect(worker.qualifyPermission(permission("goga pipeline fixture --info; whoami"))).resolves.toBeUndefined();
    await expect(worker.qualifyPermission(permission("printf no"))).resolves.toBeUndefined();
  } finally { await worker.close(); }
});

test("an abrupt guest Responses relay shutdown fails only the in-flight worker with safe metadata", async () => {
  const controller = new AbortController();
  const prompt = vi.fn(() => new Promise<never>(() => {}));
  const privateError = "untrusted guest error containing private source";
  let broken!: (error: Error) => void;
  const done = new Promise<never>((_, reject) => { broken = reject; });
  // The real relay marks done observed defensively; the mock does so too.
  void done.catch(() => {});
  const relayClosed = vi.fn();
  launch.relay.mockReturnValueOnce({ ready: Promise.resolve(), done, close: relayClosed });
  launch.connect.mockResolvedValueOnce({sessionId: "ses_fixtureSession", prompt, cancel: vi.fn()} as never);
  const worker = await startOpenCodeDockerChat({
    owner: async () => {}, socket: "/unused/.docker/run/docker.sock", resources: "/unused/assets",
    model: "gpt-fixture", token: "synthetic-fixture-token",
  }, controller.signal);
  try {
    const expected = worker.session.prompt([{ type: "text", text: "One question" }]);
    expect(prompt).toHaveBeenCalledOnce();
    broken(Error(privateError));
    // A hung ACP call is deliberately left unresolved. The carrier must settle it.
    const deadline = new Promise((resolve) => setTimeout(() => resolve("not settled"), 30));
    const result = await Promise.race([expected.catch(error => error), deadline]);
    expect(result).toMatchObject({ issue: { kind: "relay", modelPhase: "completed", round: 2 } });
    expect(String(result)).not.toContain(privateError);
    expect(controller.signal.aborted).toBe(false);
    await expect(worker.session.prompt([{type: "text", text: "Never dispatched"}])).rejects.toMatchObject({
      issue: { kind: "relay" },
    });
    expect(prompt).toHaveBeenCalledOnce();
    await expect(worker.captureNativeState(controller.signal)).rejects.toThrow();
  } finally { await worker.close(); }
  expect(relayClosed).toHaveBeenCalledOnce();
});
