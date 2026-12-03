import { createHash } from "node:crypto";
import { describe, expect, it, test } from "vitest";
import {
  ExaWireAdmission,
  prepareOpenCodeExaApproval,
} from "../src/host/assistant/exa-wire-admission";

const endpoint = "https://mcp.exa.ai/mcp";
const query = "site:istqb.org CTFL";
// Exact OpenCode 2.4.1 payload observed by the synthetic TLS lab.
const wire =
  '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"web_search_exa","arguments":{"query":"site:istqb.org CTFL","numResults":8}}}';
const request = (body = wire) => ({
  endpoint,
  method: "POST",
  body: Buffer.from(body),
});

describe("native Exa wire admission", () => {
  it("matches the pinned wire fixture, builds only the fixed upstream request and consumes once", () => {
    expect(createHash("sha256").update(wire).digest("hex")).toBe(
      "71ddc8b9b5126f40cf8484f27468e8f12076f4a7fce0893f73fe2ffd007c2a88",
    );
    const gate = new ExaWireAdmission();
    const session = {};
    const grant = gate.issue(session, query);
    const native = {
      ...request(),
      headers: {
        Authorization: "Bearer synthetic",
        Cookie: "lab=fixture",
        Traceparent: "lab-protected-trace",
      },
    };
    expect(gate.consume(session, grant, native)).toEqual({
      endpoint,
      method: "POST",
      body: wire,
      headers: {
        Accept: "application/json, text/event-stream",
        "Content-Type": "application/json",
      },
    });
    expect(gate.consume(session, grant, native)).toBeUndefined();
  });

  it.each([
    ["alternate method", { method: "GET" }],
    ["alternate origin", { endpoint: "https://example.org/mcp" }],
    ["path parameters", { endpoint: endpoint + "?query=fixture" }],
    ["alternate service", { endpoint: endpoint + "/search" }],
    [
      "changed query",
      { body: Buffer.from(wire.replace(query, "synthetic private context")) },
    ],
    [
      "changed result count",
      { body: Buffer.from(wire.replace('"numResults":8', '"numResults":9')) },
    ],
    [
      "extra field",
      {
        body: Buffer.from(
          wire.replace('"numResults":8', '"numResults":8,"context":"fixture"'),
        ),
      },
    ],
    [
      "duplicate key",
      {
        body: Buffer.from(
          wire.replace('"numResults":8', '"numResults":7,"numResults":8'),
        ),
      },
    ],
    [
      "alternative MCP method",
      { body: Buffer.from(wire.replace('"tools/call"', '"tools/list"')) },
    ],
    [
      "alternative tool",
      { body: Buffer.from(wire.replace("web_search_exa", "web_fetch_exa")) },
    ],
    ["alternative ID", { body: Buffer.from(wire.replace('"id":1', '"id":2')) }],
    ["multiple messages", { body: Buffer.from("[" + wire + "," + wire + "]") }],
    [
      "noncanonical bytes",
      { body: Buffer.concat([Buffer.from(wire), Buffer.from([0xff])]) },
    ],
    ["oversized payload", { body: Buffer.alloc(4_096) }],
  ])(
    "rejects %s without forwarding or spending the real grant",
    (_, changes) => {
      const gate = new ExaWireAdmission();
      const session = {};
      const grant = gate.issue(session, query);
      expect(
        gate.consume(session, grant, { ...request(), ...changes }),
      ).toBeUndefined();
      expect(gate.consume(session, grant, request())?.body).toBe(wire);
    },
  );

  it("binds approval to a host-side session identity and an individual issuance", () => {
    const gate = new ExaWireAdmission();
    const session = {};
    const other = {};
    const old = gate.issue(session, query);
    const isolated = gate.issue(other, query);
    const replacement = gate.issue(session, query);
    expect(gate.consume(session, old, request())).toBeUndefined();
    expect(gate.consume(other, replacement, request())).toBeUndefined();
    expect(gate.consume(session, isolated, request())).toBeUndefined();
    expect(gate.consume(other, isolated, request())?.body).toBe(wire);
    expect(gate.consume(session, replacement, request())?.body).toBe(wire);
  });

  it("revokes and expires approvals, including at the expiry boundary", () => {
    let time = 0;
    const gate = new ExaWireAdmission(() => time);
    const session = {};
    const initial = gate.issue(session, query);
    gate.revoke(session);
    expect(gate.consume(session, initial, request())).toBeUndefined();

    const stale = gate.issue(session, query);
    time = 30_000;
    expect(gate.consume(session, stale, request())).toBeUndefined();

    const fresh = gate.issue(session, query);
    time = 29_999;
    expect(gate.consume(session, fresh, request())).toBeUndefined();
    time = 30_001;
    expect(gate.consume(session, fresh, request())).toBeUndefined();
  });

  it("never issues an empty, oversized or malformed approved query", () => {
    const gate = new ExaWireAdmission();
    for (const invalid of [
      "",
      " ",
      " spaced",
      "a".repeat(241),
      "a\nb",
      "a\u200Bb",
      "a\ud800",
    ]) {
      expect(gate.issue({}, invalid)).toBeUndefined();
    }
  });

  it("binds the actual Unicode query and refuses substitution", () => {
    const approvedQuery = 'официальная документация "CTFL"';
    const expected = wire.replace(
      JSON.stringify(query),
      JSON.stringify(approvedQuery),
    );
    const gate = new ExaWireAdmission();
    const session = {};
    const grant = gate.issue(session, approvedQuery);
    expect(gate.consume(session, grant, request())).toBeUndefined();
    expect(gate.consume(session, grant, request(expected))?.body).toBe(
      expected,
    );
  });
});

test("native search approval arms only one exact query after the host accepts it and stops on cancellation", async () => {
  const gate = new ExaWireAdmission();
  const session = {};
  const approved: string[] = [];
  const permit = prepareOpenCodeExaApproval(gate, session, async (text) => {
    approved.push(text);
    return true;
  });
  const cancel = new AbortController();
  const native = {
    sessionId: "session",
    options: [],
    toolCall: { toolCallId: "search", kind: "other" as const, title: query },
  };
  await expect(
    permit.approve(
      {
        ...native,
        toolCall: {
          ...native.toolCall,
          rawInput: { query, history: "private data" },
        },
      },
      cancel.signal,
    ),
  ).resolves.toBe(false);
  const accepted = await permit.approve(
    {
      ...native,
      toolCall: { ...native.toolCall, rawInput: { query } },
    },
    cancel.signal,
  );
  expect(approved).toEqual([query]);
  expect(permit.getGrant()).toBeUndefined();
  if (!accepted) throw Error("Expected confirmation");
  accepted.activate();
  const grant = permit.getGrant();
  expect(typeof grant).toBe("symbol");
  cancel.abort();
  expect(permit.getGrant()).toBeUndefined();
  expect(gate.consume(session, grant, request())).toBeUndefined();
});
