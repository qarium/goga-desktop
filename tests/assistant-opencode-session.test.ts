import {
  AgentSideConnection,
  type Agent,
  type AgentSideConnection as AgentWire,
  type Stream,
} from "@agentclientprotocol/sdk";
import { expect, test, vi } from "vitest";
import { openCodeAcpStdio } from "../src/host/assistant/opencode-acp-stdio";
import { connectOpenCodeSession } from "../src/host/assistant/opencode-acp-session";
import { bindOpenCodeContext, bindOpenCodeTopic } from "../src/host/assistant/opencode-topic";
import { prepareOpenCodeShellApproval } from "../src/host/assistant/opencode-shell";

const cwd = "/fixture/topic";
const id = "native-session";
const message = (text: string) => [{ type: "text" as const, text }];
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
const permission = {
  sessionId: id,
  toolCall: { toolCallId: "call-1", kind: "execute" as const, title: "Bash" },
  options: [
    { kind: "allow_always" as const, name: "Always", optionId: "always" },
    { kind: "allow_once" as const, name: "Once", optionId: "once" },
  ],
};

function wire(setup: (wire: AgentWire) => Partial<Agent> = () => ({})) {
  type Frame = Stream["writable"] extends WritableStream<infer T> ? T : never;
  const toAgent = new TransformStream<Frame, Frame>();
  const toClient = new TransformStream<Frame, Frame>();
  const initialize = vi.fn<Agent["initialize"]>(async () => ({
    protocolVersion: 1,
    agentCapabilities: { loadSession: true },
  }));
  const newSession = vi.fn<Agent["newSession"]>(async () => ({
    sessionId: id,
  }));
  const prompt = vi.fn<Agent["prompt"]>(async () => ({
    stopReason: "end_turn",
  }));
  const cancel = vi.fn<Agent["cancel"]>(async () => {});
  const loadSession = vi.fn<NonNullable<Agent["loadSession"]>>(
    async () => ({}),
  );
  const agent = new AgentSideConnection(
    (rpc) => ({
      initialize,
      newSession,
      loadSession,
      authenticate: async () => {},
      prompt,
      cancel,
      ...setup(rpc),
    }),
    { readable: toAgent.readable, writable: toClient.writable },
  );
  return {
    agent,
    stream: { readable: toClient.readable, writable: toAgent.writable },
    initialize,
    newSession,
    loadSession,
    prompt,
    cancel,
  };
}

test("one stock session receives only each new prompt, without host tools", async () => {
  const w = wire();
  const checkOwner = vi.fn(async () => {});
  const s = await connectOpenCodeSession(w.stream, { cwd, checkOwner });
  await s.prompt(message("first"));
  await s.prompt(message("second"));
  expect(w.initialize.mock.calls[0][0].clientCapabilities).toEqual({
    fs: { readTextFile: false, writeTextFile: false },
    terminal: false,
  });
  expect(w.newSession.mock.calls).toEqual([[{ cwd, mcpServers: [] }]]);
  expect(w.prompt.mock.calls).toEqual([
    [{ sessionId: id, prompt: message("first") }],
    [{ sessionId: id, prompt: message("second") }],
  ]);
  expect(checkOwner).toHaveBeenCalledTimes(5);
});

test("a resumed native transcript is loaded without resending user history", async () => {
  const w = wire();
  const s = await connectOpenCodeSession(w.stream, {
    cwd,
    resumeSessionId: id,
    checkOwner: async () => {},
  });
  expect(s.sessionId).toBe(id);
  expect(w.loadSession).toHaveBeenCalledExactlyOnceWith({
    sessionId: id,
    cwd,
    mcpServers: [],
  });
  expect(w.newSession).not.toHaveBeenCalled();
  expect(w.prompt).not.toHaveBeenCalled();
});

test("a missing workspace stops the next prompt before it reaches OpenCode", async () => {
  const w = wire();
  const checkOwner = vi.fn(async () => {});
  const s = await connectOpenCodeSession(w.stream, { cwd, checkOwner });
  checkOwner.mockRejectedValueOnce(Error("topic removed"));
  await expect(s.prompt(message("do not send"))).rejects.toThrow(
    "topic removed",
  );
  expect(w.prompt).not.toHaveBeenCalled();
});

test("only a single native permission is granted and only to the active session", async () => {
  const answers: unknown[] = [];
  const w = wire((rpc) => ({
    prompt: async () => {
      answers.push(
        await rpc.requestPermission({ ...permission, sessionId: "other" }),
      );
      answers.push(await rpc.requestPermission(permission));
      answers.push(await rpc.requestPermission(permission));
      return { stopReason: "end_turn" };
    },
  }));
  const approve = vi.fn(async () => true);
  const checkOwner = vi.fn(async () => {});
  const s = await connectOpenCodeSession(w.stream, { cwd, checkOwner });
  await s.prompt(message("check"), { approve });
  expect(answers).toEqual([
    { outcome: { outcome: "cancelled" } },
    { outcome: { outcome: "selected", optionId: "once" } },
    { outcome: { outcome: "cancelled" } },
  ]);
  expect(approve).toHaveBeenCalledTimes(1);
  expect(checkOwner).toHaveBeenCalledTimes(5);
});

test("a rejected second owner check denies even an approved tool", async () => {
  let decision: unknown;
  const w = wire((rpc) => ({
    prompt: async () => {
      decision = await rpc.requestPermission(permission);
      return { stopReason: "end_turn" };
    },
  }));
  const checkOwner = vi.fn(async () => {});
  const approve = vi.fn(async () => {
    checkOwner.mockRejectedValueOnce(Error("path replaced"));
    return true;
  });
  const s = await connectOpenCodeSession(w.stream, { cwd, checkOwner });
  await s.prompt(message("check"), { approve });
  expect(decision).toEqual({ outcome: { outcome: "cancelled" } });
});

test("stop cancels a pending permission; a late approval cannot authorize a write", async () => {
  const seen = deferred<void>();
  const answer = deferred<boolean>();
  let decision: unknown;
  const w = wire((rpc) => ({
    prompt: async () => {
      decision = await rpc.requestPermission(permission);
      return { stopReason: "cancelled" };
    },
  }));
  const s = await connectOpenCodeSession(w.stream, {
    cwd,
    checkOwner: async () => {},
  });
  const turn = s.prompt(message("check"), {
    approve: async () => {
      seen.resolve();
      return answer.promise;
    },
  });
  await seen.promise;
  await s.cancel();
  answer.resolve(true);
  await expect(turn).resolves.toEqual({ stopReason: "cancelled" });
  await vi.waitFor(() => {
    expect(decision).toEqual({ outcome: { outcome: "cancelled" } });
    expect(w.cancel).toHaveBeenCalledExactlyOnceWith({ sessionId: id });
  });
  await expect(s.prompt(message("must reconnect"))).rejects.toThrow(
    "not available",
  );
});

test("host filesystem callbacks are disabled even if the agent sends them", async () => {
  const w = wire();
  await connectOpenCodeSession(w.stream, { cwd, checkOwner: async () => {} });
  await expect(
    w.agent.readTextFile({ sessionId: id, path: "/outside" }),
  ).rejects.toMatchObject({ code: -32601 });
});

const topic = {
  projectId: "example-project",
  year: "2026",
  topic: "sample",
  branch: "sample",
  contextId: "ctx-" + "a".repeat(64),
  revision: "92e3dc5c-a7d9-40c1-8971-f03db8a74884",
};

test("native tool operations remain tied to the initially verified Desktop topic", async () => {
  const workdir = { path: "/fixture/managed-topic", dev: 1n, ino: 10n };
  const host = {
    assistantOwner: vi.fn(async () => "host-owned-topic"),
    assistantWorkingDirectory: vi.fn(async () => workdir),
  };
  const binding = await bindOpenCodeTopic(host, { ...topic });
  expect(binding.workdir).toEqual(workdir);
  expect(binding.owner).toBe("host-owned-topic");
  await binding.checkOwner();
  expect(host.assistantWorkingDirectory.mock.calls).toEqual([
    [topic, binding.owner],
    [topic, binding.owner],
  ]);
  host.assistantWorkingDirectory.mockResolvedValueOnce({
    ...workdir,
    ino: 20n,
  });
  await expect(binding.checkOwner()).rejects.toThrow();
  host.assistantWorkingDirectory.mockRejectedValueOnce(Error("topic absent"));
  await expect(binding.checkOwner()).rejects.toThrow("topic absent");
});

test("a missing topic cannot turn a display path or primary project into an execution root", async () => {
  const host = {
    assistantOwner: vi.fn(async () => "host-owned-topic"),
    assistantWorkingDirectory: vi.fn(async () => ({
      path: "/fixture/primary",
      dev: 1n,
      ino: 1n,
    })),
  };
  await expect(bindOpenCodeTopic(host, "example-project")).rejects.toThrow();
  await expect(
    bindOpenCodeTopic(host, { ...topic, path: "/fixture/primary" }),
  ).rejects.toThrow();
  expect(host.assistantOwner).not.toHaveBeenCalled();
  expect(host.assistantWorkingDirectory).not.toHaveBeenCalled();
});

test("binds explicit primary and topic starting directories separately without falling back", async () => {
  const primary = { path: "/fixture/primary", dev: 1n, ino: 10n };
  const managed = { path: "/fixture/topic", dev: 1n, ino: 11n };
  const host = {
    assistantOwner: vi.fn(async (scope) => typeof scope === "string" ? "original" : "topic"),
    assistantWorkingDirectory: vi.fn(async (scope) => typeof scope === "string" ? primary : managed),
  };
  const a = await bindOpenCodeContext(host, topic.projectId);
  const b = await bindOpenCodeContext(host, topic);
  expect(a).toMatchObject({ scope: topic.projectId, owner: "original", workdir: primary });
  expect(b).toMatchObject({ scope: topic, owner: "topic", workdir: managed });
  host.assistantWorkingDirectory.mockRejectedValueOnce(Error("topic absent"));
  await expect(b.checkOwner()).rejects.toThrow("topic absent");
  expect(host.assistantWorkingDirectory).toHaveBeenLastCalledWith(topic, "topic");
  await expect(a.checkOwner()).resolves.toBeUndefined();
  await expect(bindOpenCodeContext(host, null)).rejects.toThrow();
  await expect(bindOpenCodeContext(host, { ...topic, path: "/fixture/primary" })).rejects.toThrow();
});

test("a native worker that never answers cannot keep a stopped prompt open", async () => {
  const entered = deferred<void>();
  const release = deferred<{ stopReason: "end_turn" }>();
  const w = wire(() => ({
    prompt: async () => {
      entered.resolve();
      return release.promise;
    },
  }));
  const s = await connectOpenCodeSession(w.stream, {
    cwd,
    checkOwner: async () => {},
  });
  const p = s.prompt(message("stuck"));
  await entered.promise;
  try {
    await s.cancel();
    await expect(
      Promise.race([
        p,
        new Promise((resolve) =>
          setTimeout(() => resolve("still pending"), 30),
        ),
      ]),
    ).resolves.toEqual({ stopReason: "cancelled" });
  } finally {
    release.resolve({ stopReason: "end_turn" });
    await p;
  }
});

test("late events are denied while current ownership is checked before dispatch", async () => {
  const entered = deferred<void>();
  const release = deferred<void>();
  const w = wire();
  const checkOwner = vi.fn(async () => {});
  const s = await connectOpenCodeSession(w.stream, { cwd, checkOwner });
  checkOwner.mockImplementationOnce(async () => {
    entered.resolve();
    await release.promise;
  });
  const approve = vi.fn(async () => true);
  const update = vi.fn();
  const p = s.prompt(message("next"), { approve, update });
  await entered.promise;
  try {
    await w.agent.sessionUpdate({
      sessionId: id,
      update: {
        sessionUpdate: "agent_message_chunk",
        content: { type: "text", text: "old progress" },
      },
    });
    await expect(w.agent.requestPermission(permission)).resolves.toEqual({
      outcome: { outcome: "cancelled" },
    });
    expect(approve).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
  } finally {
    release.resolve();
    await p;
  }
});

test("native approval only arms the exact shell command after the final owner check", async () => {
  const active = vi.fn();
  const approve = vi.fn(async () => true);
  const checkOwner = vi.fn(async () => {});
  const decision = deferred<unknown>();
  const w = wire((rpc) => ({
    prompt: async () => {
      const result = await rpc.requestPermission({
        ...permission,
        toolCall: {
          ...permission.toolCall,
          rawInput: { command: "source ./verify.sh", workdir: cwd },
        },
      });
      decision.resolve(result);
      return { stopReason: "end_turn" };
    },
  }));
  const s = await connectOpenCodeSession(w.stream, { cwd, checkOwner });
  const prepared = prepareOpenCodeShellApproval(cwd, active, approve);
  await s.prompt(message("check"), {
    approve: async (request, signal) => {
      const decision = await prepared(request, signal);
      expect(active).not.toHaveBeenCalled();
      checkOwner.mockImplementationOnce(async () => {
        throw Error("topic changed after approval");
      });
      return decision;
    },
  });
  expect(await decision.promise).toEqual({ outcome: { outcome: "cancelled" } });
  expect(approve).toHaveBeenCalledOnce();
  expect(active).not.toHaveBeenCalled();
});

test("wrong workspace and title-only requests do not ask for shell approval", async () => {
  const allow = vi.fn();
  const approve = vi.fn(async () => true);
  const handler = prepareOpenCodeShellApproval(cwd, allow, approve);
  const signal = new AbortController().signal;
  await expect(handler(permission, signal)).resolves.toBe(false);
  await expect(
    handler(
      {
        ...permission,
        toolCall: {
          ...permission.toolCall,
          rawInput: { command: "pwd", workdir: "/other" },
        },
      },
      signal,
    ),
  ).resolves.toBe(false);
  expect(approve).not.toHaveBeenCalled();
  expect(allow).not.toHaveBeenCalled();
});

test.each([
  ["eof", "acpTransport"], ["read", "acpTransport"], ["write", "acpTransport"],
  ["badFrame", "acpProtocol"], ["badResponse", "acpProtocol"], ["rpcError", "acpRequest"],
] as const)("reports %s at the actual ACP prompt boundary without leaking the native error", async (mode, kind) => {
  const secret = "synthetic-private-native-error";
  let stdout!: ReadableStreamDefaultController<Uint8Array>;
  const encode = (value: string) => new TextEncoder().encode(value + "\n");
  const inbound = new ReadableStream<Uint8Array>({
    start(controller) { stdout = controller; },
  });
  const outbound = new WritableStream<Uint8Array>({
    write(chunk) {
      const request = JSON.parse(new TextDecoder().decode(chunk));
      const response = (fields: Record<string, unknown>) =>
        stdout.enqueue(encode(JSON.stringify({jsonrpc: "2.0", id: request.id, ...fields})));
      switch (request.method) {
        case "initialize":
          response({result: {protocolVersion: 1, agentCapabilities: {loadSession: true}}});
          return;
        case "session/new":
          response({result: {sessionId: id}});
          return;
        case "session/prompt":
          if (mode === "eof") stdout.close();
          if (mode === "read") stdout.error(Error(secret));
          if (mode === "write") throw Error(secret);
          if (mode === "badFrame") stdout.enqueue(encode("not NDJSON " + secret));
          if (mode === "badResponse") response({result: {stopReason: secret}});
          if (mode === "rpcError") response({error: {code: -32603, message: secret, data: {private: secret}}});
      }
    },
  });
  const logged = vi.spyOn(console, "error").mockImplementation(() => {});
  const session = await connectOpenCodeSession(openCodeAcpStdio(outbound, inbound), {
    cwd, checkOwner: async () => {},
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    // A failed input write must settle even with the output stream still open.
    await expect(Promise.race([
      session.prompt(message("do not log this")),
      new Promise(resolve => { timeout = setTimeout(() => resolve("stuck"), 120); }),
    ])).rejects.toMatchObject({
      message: "OpenCode request did not complete", issue: {kind},
    });
    expect(logged.mock.calls.flat().map(String).join(" ")).not.toContain(secret);
  } finally {
    if (timeout) clearTimeout(timeout);
    try { stdout.close(); } catch { /* already closed/broken */ }
    logged.mockRestore();
  }
});
