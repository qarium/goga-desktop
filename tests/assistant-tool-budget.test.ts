import { expect, it } from "vitest";
import { createToolServer } from "../src/host/assistant/tool-server";

const tool = {
  name: "fixture_read",
  description: "Read fixture evidence without touching any filesystem.",
  inputSchema: { type: "object" },
};
const softLimit = 100;

async function withBroker(
  run: (
    send: (method: string, id: number, params?: unknown) => Promise<Response>,
  ) => Promise<void>,
  call: () => Promise<unknown>,
) {
  const controller = new AbortController();
  const broker = await createToolServer(
    { list: [tool], call },
    controller.signal,
  );
  try {
    const send = (method: string, id: number, params?: unknown) =>
      fetch(broker.mcp.url, {
        method: "POST",
        headers: Object.fromEntries(
          broker.mcp.headers.map(({ name, value }) => [name, value]),
        ),
        body: JSON.stringify({ jsonrpc: "2.0", method, id, params }),
      });
    expect((await send("initialize", 0, {})).status).toBe(200);
    await run(send);
  } finally {
    controller.abort();
    await broker.close();
  }
}

it("returns an agent-readable tool-limit result without executing call 101", async () => {
  let runs = 0;
  await withBroker(
    async (send) => {
      for (let id = 1; id <= softLimit; id++) {
        const response = await send("tools/call", id, { name: tool.name });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({
          id,
          result: { content: [{ text: JSON.stringify(id) }] },
        });
      }
      for (const id of [softLimit + 1, softLimit + 2]) {
        const response = await send("tools/call", id, { name: tool.name });
        expect(response.status).toBe(200);
        const result = await response.json();
        expect(result).toMatchObject({ id, result: { isError: true } });
        const text = result.result.content[0].text;
        expect(text).toContain("tool-call limit");
        expect(text).toContain("Stop calling tools");
        expect(text).toContain("information already available");
        expect(result).not.toHaveProperty("error");
      }
      expect(runs).toBe(softLimit);
    },
    async () => ++runs,
  );
});

it("does not spend the tool budget on unknown, malformed or duplicate in-flight requests", async () => {
  let start!: () => void;
  let unblock!: () => void;
  let runs = 0;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const block = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  await withBroker(
    async (send) => {
      const admitted = send("tools/call", 1, {
        name: tool.name,
        arguments: {},
      });
      try {
        await started;
        expect((await send("tools/call", 1, { name: tool.name })).status).toBe(
          409,
        );
        const unknown = await send("tools/call", 40, { name: "not_offered" });
        expect((await unknown.json()).error?.code).toBe(-32601);
        const invalid = await send("tools/call", 41, {
          name: tool.name,
          arguments: [],
        });
        expect((await invalid.json()).error?.code).toBe(-32602);
      } finally {
        unblock();
        await admitted;
      }
      for (let id = 2; id <= softLimit; id++) {
        const response = await send("tools/call", id, { name: tool.name });
        expect((await response.json()).result?.isError).toBeUndefined();
      }
      expect(runs).toBe(softLimit);
    },
    async () => {
      const run = ++runs;
      if (run === 1) {
        start();
        await block;
      }
      return run;
    },
  );
});
