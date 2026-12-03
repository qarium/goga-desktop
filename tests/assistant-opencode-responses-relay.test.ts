import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  openCodeResponsesGuest,
  startOpenCodeResponsesRelay,
} from "../src/host/assistant/opencode-responses-relay";
const token = "a".repeat(64);
const endpoint = "http://127.0.0.1:49123/v1";
const body = Buffer.from('{"input":[],"stream":true}');
const frame = (id: number, nonce = token, extra = {}) =>
  JSON.stringify({
    kind: "request",
    id,
    nonce,
    body: body.toString("base64"),
    ...extra,
  }) + "\n";
function fixture(
  fetch = vi.fn(
    async (_url: string, _init: unknown) =>
      new Response("event: response.completed\ndata: {}\n\n", {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "set-cookie": "secret=test",
        },
      }),
  ),
) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stop = vi.fn();
  const out: Record<string, unknown>[] = [];
  let partial = "";
  stdin.on("data", (part) => {
    partial += String(part);
    for (let i = partial.indexOf("\n"); i >= 0; i = partial.indexOf("\n")) {
      out.push(JSON.parse(partial.slice(0, i)));
      partial = partial.slice(i + 1);
    }
  });
  const relay = startOpenCodeResponsesRelay(
    { endpoint, token },
    { stdin, stdout, stop },
    fetch,
  );
  stdout.write("REA");
  stdout.write("DY\n");
  return { stdin, stdout, stop, out, fetch, relay };
}
describe("OpenCode inference-only stdio transport", () => {
  it("forwards one exact POST and only sanitized heads and raw SSE chunks", async () => {
    expect(openCodeResponsesGuest).toMatchObject({
      port: 18945,
      arg: "--guest",
    });
    const f = fixture();
    await f.relay.ready;
    f.stdout.write(frame(1));
    await vi.waitFor(() =>
      expect(f.out.at(-1)).toEqual({ kind: "end", id: 1 }),
    );
    expect(f.fetch).toHaveBeenCalledExactlyOnceWith(
      endpoint + "/responses",
      expect.objectContaining({
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Authorization: "Bearer " + token,
        },
      }),
    );
    expect(f.out[0]).toEqual({
      kind: "head",
      id: 1,
      status: 200,
      media: "text/event-stream",
    });
    expect(Buffer.from(String(f.out[1]?.body), "base64").toString()).toBe(
      "event: response.completed\ndata: {}\n\n",
    );
    f.relay.close();
    await f.relay.done;
    expect(f.stop).toHaveBeenCalledTimes(1);
  });
  it("rejects noncanonical frames and arbitrary target fields before forwarding", async () => {
    for (const invalid of [
      frame(1, token, { url: "http://invalid.test" }),
      frame(1).replace('"id":1', '"id":2,"id":1'),
      frame(1).replace('"body":"', '"body":"*'),
      "a".repeat(2_810_000),
    ]) {
      const f = fixture();
      f.stdout.write(invalid);
      await expect(f.relay.done).rejects.toThrow("Responses relay");
      expect(f.fetch).not.toHaveBeenCalled();
    }
  });
  it("compares the nonce and forwards no provider error content", async () => {
    const f = fixture(
      vi.fn(
        async () =>
          new Response("private body", {
            status: 429,
            headers: { authorization: "private header" },
          }),
      ),
    );
    f.stdout.write(frame(1, "b".repeat(64)) + frame(2));
    await vi.waitFor(() =>
      expect(f.out.at(-1)).toEqual({ kind: "end", id: 2 }),
    );
    expect(f.out).toEqual([
      { kind: "head", id: 1, status: 403, media: "text/plain" },
      { kind: "end", id: 1 },
      { kind: "head", id: 2, status: 429, media: "text/plain" },
      { kind: "end", id: 2 },
    ]);
    expect(f.fetch).toHaveBeenCalledTimes(1);
    f.relay.close();
  });
  it("propagates guest cancellation and whole-relay cleanup without another request", async () => {
    const signals: AbortSignal[] = [];
    const f = fixture(
      vi.fn(async (_url, input) => {
        signals.push((input as { signal: AbortSignal }).signal);
        return new Promise<Response>(() => {});
      }),
    );
    f.stdout.write(frame(1) + frame(2));
    await vi.waitFor(() => expect(signals.length).toBe(2));
    f.stdout.write('{"kind":"cancel","id":1}\n');
    await vi.waitFor(() => expect(signals[0].aborted).toBe(true));
    expect(signals[1].aborted).toBe(false);
    f.relay.close();
    f.relay.close();
    expect(signals[1].aborted).toBe(true);
    await f.relay.done;
    expect(f.stop).toHaveBeenCalledTimes(1);
  });
  it("rejects alternate endpoints and rejects reused IDs", async () => {
    for (const invalid of [
      "http://localhost:49123/v1",
      endpoint + "?q=x",
      "https://127.0.0.1:49123/v1",
    ]) {
      expect(() =>
        startOpenCodeResponsesRelay(
          { endpoint: invalid, token },
          {
            stdin: new PassThrough(),
            stdout: new PassThrough(),
            stop: vi.fn(),
          },
        ),
      ).toThrow("Responses relay");
    }
    const f = fixture();
    f.stdout.write(frame(1));
    await vi.waitFor(() =>
      expect(f.out.at(-1)).toEqual({ kind: "end", id: 1 }),
    );
    f.stdout.write(frame(1));
    await expect(f.relay.done).rejects.toThrow("Responses relay");
    expect(f.fetch).toHaveBeenCalledTimes(1);
  });
});

describe("retired diagnostic Responses compatibility", () => {
  const name = "read_desktop_diagnostics";
  const receipt = "Desktop diagnostics lookup completed.";
  const call = (args: object, call_id = "call_1") => ({ type: "function_call", name,
    call_id, arguments: JSON.stringify(args) });
  const result = (output: string, call_id = "call_1") => ({ type: "function_call_output", call_id, output });
  const mode = {native:true as const,direct:true as const};
  it("retires exact historical pairs but leaves the ordinary user turn", async () => {
    const { projectOpenCodeResponses } = await import("../src/host/assistant/opencode-responses");
    const message = { type: "message", role: "user", content: [{ type:"input_text", text:"Review this error attachment" }] };
    const args = [
      {view:"focused"}, {view:"related"}, {view:"conversation-search",query:"earlier plan"},
      {view:"conversation-item",source:2,offset:0,part:0},
      {view:"focused",operation:"repo.sync"}, {view:"recent",cursor:"old_opaque_cursor"},
    ];
    const input = args.flatMap((row, i) => [call(row, `r${i}`), result(receipt, `r${i}`)]);
    expect(projectOpenCodeResponses({input}, mode)).toEqual(new Set());
    const payload = {input: [message, ...input]};
    expect(projectOpenCodeResponses(payload, mode)).toEqual(new Set());
    expect(payload.input).toEqual([message]);
  });
  it("rejects unmatched, arbitrary or fresh private diagnostic calls", async () => {
    const { projectOpenCodeResponses, admitOpenCodeResponsesEvent } = await import("../src/host/assistant/opencode-responses");
    const { desktopDiagnosticTool } = await import("../src/shared/desktop-diagnostics");
    for (const input of [
      [call({view:"recent"})],
      [call({view:"recent"}), result(receipt,"other")],
      [call({view:"recent",project:"another"}), result(receipt)],
      [call({view:"focused",cursor:"forbidden"}), result(receipt)],
      [call({view:"recent"}), result("unexpected data")],
    ]) {
      expect(projectOpenCodeResponses({input},mode)).toBeUndefined();
    }
    const tool = {type:"function", name, description:desktopDiagnosticTool.description,
      parameters:desktopDiagnosticTool.inputSchema};
    expect(projectOpenCodeResponses({input:[],tools:[tool]},mode)).toBeUndefined();
    const item = { ...call({view:"focused"}), id:"fc_1" };
    const staleCatalogue = new Set([name]);
    for (const event of [
      {type:"response.output_item.added",item:{...item,arguments:""}},
      {type:"response.output_item.done",item},
      {type:"response.completed",response:{output:[item]}},
    ]) expect(admitOpenCodeResponsesEvent(event,staleCatalogue)).toBe(false);
  });
});
