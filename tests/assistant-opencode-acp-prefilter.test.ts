import { ClientSideConnection, type Stream } from "@agentclientprotocol/sdk";
import { expect, test, vi } from "vitest";
import { prefilterOpenCodeAcpStream } from "../src/host/assistant/opencode-acp-prefilter";

type Frame = Stream["writable"] extends WritableStream<infer T> ? T : never;
const rpc = { jsonrpc: "2.0" as const };
const secret = "synthetic private callback contents";
const permission = {
  sessionId: "session", toolCall: { toolCallId: "call-1", kind: "execute", rawInput: { command: "check" } },
  options: [{ kind: "allow_once", name: "Once", optionId: "once" }],
};

function wire() {
  const inbound = new TransformStream<Frame, Frame>();
  const outbound = new TransformStream<Frame, Frame>();
  return {
    input: inbound.writable.getWriter(), output: outbound.readable.getReader(),
    stream: { readable: inbound.readable, writable: outbound.writable },
  };
}

test("filters unsupported OpenCode 2.4.1 usage and malformed updates before SDK can log their contents", async () => {
  const w = wire();
  const update = vi.fn(async () => {});
  new ClientSideConnection(() => ({
    sessionUpdate: update,
    requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
  }), prefilterOpenCodeAcpStream(w.stream));
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const item of [
      { sessionUpdate: "usage_update", rawOutput: secret },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: { secret } } },
      { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live text" } },
    ]) {
      await w.input.write({ ...rpc, method: "session/update", params: { sessionId: "session", update: item } });
    }
    await vi.waitFor(() => expect(update).toHaveBeenCalledTimes(1));
    expect(update.mock.calls).toEqual([[{
      sessionId: "session", update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "live text" } },
    }]]);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    errors.mockRestore();
    await w.input.close();
  }
});

test("rejects filesystem/terminal callbacks and malformed permissions with payload-free errors, passes valid permissions", async () => {
  const w = wire();
  const callback = vi.fn(async () => ({ outcome: { outcome: "cancelled" as const } }));
  new ClientSideConnection(() => ({
    sessionUpdate: async () => {},
    requestPermission: callback,
  }), prefilterOpenCodeAcpStream(w.stream));
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    for (const [id, method, params, code] of [
      [1, "fs/write_text_file", { path: "/protected", content: secret }, -32601],
      [2, "terminal/create", { command: secret }, -32601],
      [3, "session/request_permission", { ...permission, options: [secret] }, -32602],
    ] as const) {
      const reply = w.output.read();
      await w.input.write({ ...rpc, id, method, params });
      const { value } = await reply;
      expect(value).toMatchObject({ ...rpc, id, error: { code } });
      expect(JSON.stringify(value)).not.toContain(secret);
    }
    const reply = w.output.read();
    await w.input.write({ ...rpc, id: 4, method: "session/request_permission", params: permission });
    await expect(reply).resolves.toMatchObject({ value: { id: 4, result: { outcome: { outcome: "cancelled" } } } });
    expect(callback).toHaveBeenCalledExactlyOnceWith(permission);
    expect(errors).not.toHaveBeenCalled();
  } finally {
    errors.mockRestore();
    await w.input.close();
  }
});

test("preserves normal request/response correlation without forwarding raw provider errors", async () => {
  const w = wire();
  const client = new ClientSideConnection(() => ({
    sessionUpdate: async () => {},
    requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
  }), prefilterOpenCodeAcpStream(w.stream));
  const initialized = client.initialize({ protocolVersion: 1, clientCapabilities: {} });
  const first = await w.output.read();
  expect(first.value).toMatchObject({ method: "initialize" });
  const firstId = first.value && "id" in first.value ? first.value.id : null;
  await w.input.write({ ...rpc, id: firstId, result: { protocolVersion: 1 } });
  await expect(initialized).resolves.toEqual({ protocolVersion: 1 });
  const asked = client.prompt({ sessionId: "session", prompt: [{ type: "text", text: "ask"}] });
  const caught = expect(asked).rejects.toEqual({ code: -32000, message: "OpenCode ACP request failed" });
  const second = await w.output.read();
  const secondId = second.value && "id" in second.value ? second.value.id : null;
  await w.input.write({ ...rpc, id: secondId, error: { code: -32000, message: secret, data: { secret } } });
  await caught;
  await w.input.close();
});
