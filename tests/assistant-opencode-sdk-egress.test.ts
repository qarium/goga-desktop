import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { expect, it, vi } from "vitest";
import { createOpenCodeSdkEgress } from "../src/host/assistant/opencode-sdk-egress";

const model = "https://model.goga.invalid/v1/responses";
const exa = "https://mcp.exa.ai/mcp";
const page = "https://example.org/reference";
const request = (kind: "other"|"fetch", toolCallId: string, rawInput: object, title: string) => ({
  sessionId: "owned",
  toolCall: { toolCallId, kind, title, rawInput },
  options: [{ kind: "allow_once", optionId:"once", name:"Once" }],
}) satisfies RequestPermissionRequest;
const modelCall = { type:"fetch", id:"id", url:model, method:"POST", body:"{}", contentType:"application/json" } as const;
const body = JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{
  name:"web_search_exa",arguments:{query:"One approved query",numResults:8},
}});
const searchCall = { ...modelCall, url:exa, body };
const webCall = { type:"fetch", id:"page", url:page, method:"GET" } as const;

it("allows only model, exact approved Exa-and-result calls, and never forwards arbitrary guest headers", async () => {
  const source = { jsonrpc:"2.0",id:1,result:{content:[{type:"text",text:"Title: Reference\nURL: "+page+"\nBody: fixture"}]} };
  const direct = vi.fn<typeof fetch>().mockImplementation(async () => Response.json(source));
  const read = vi.fn(async () => ({ body: Buffer.from("approved page"), contentType:"text/plain" }));
  const modelFetch = vi.fn(async () => Response.json({ passed: true }));
  const a = createOpenCodeSdkEgress({ sessionId:()=> "owned", owner:async()=>{}, model:modelFetch, exa:direct, web:read });
  const turn = a.begin();
  const s = new AbortController().signal;
  const send = (r: Parameters<typeof a.fetch>[0]) => a.fetch(r, s);
  try {
    expect((await send({ ...modelCall, url:"http://127.0.0.1:11434/api/tags", method:"GET", body:undefined })).status).toBe(404);
    expect((await send(searchCall)).status).toBe(403);
    expect((await send(webCall)).status).toBe(404);
    expect((await send(modelCall)).status).toBe(200);
    expect(modelFetch).toHaveBeenCalledExactlyOnceWith("{}", expect.any(AbortSignal));
    const permit = await a.qualify(request("other","search",{query:"One approved query"},"Search"));
    expect(permit?.label).toBe("websearch");
    const vote = await permit!.prepare(s);
    if (!vote) throw Error("Expected grant");
    vote.activate();
    expect((await send({ ...searchCall, body:body.replace("One approved", "Different") })).status).toBe(403);
    expect((await send(searchCall)).status).toBe(200);
    expect((await send(searchCall)).status).toBe(403);
    expect(direct).toHaveBeenCalledExactlyOnceWith(exa, expect.objectContaining({
      body, redirect:"error", credentials:"omit",
      headers:{ Accept:"application/json, text/event-stream","Content-Type":"application/json" },
    }));
    const p = await a.qualify(request("fetch","read",{url:page},page));
    expect(p?.label).toBe("webfetch");
    const decision = await p!.prepare(s);
    if (!decision) throw Error("Expected page grant");
    decision.activate();
    expect((await send({ ...webCall, url:page+"?unexpected" })).status).toBe(404);
    expect(await (await send(webCall)).text()).toBe("approved page");
    expect(read).toHaveBeenCalledOnce();
    expect((await send(webCall)).status).toBe(404);
  } finally { turn(); }
  expect((await send(modelCall)).status).toBe(403);
});

it("masks only declared values in stock tool output before dispatching it to the model", async () => {
  const projectSecret = "opaque[fixture]\nvalue";
  const modelFetch = vi.fn(async (_body: string) => Response.json({ passed: true }));
  const ordinary = "NOPASSWD: /usr/bin/true\nDOCUMENT_PASSWORD=public-fixture";
  const a = createOpenCodeSdkEgress({
    sessionId: () => "owned", owner: async () => {}, model: modelFetch,
    secrets: [projectSecret],
  });
  const end = a.begin();
  const active = new AbortController().signal;
  try {
    const request = { model: "fixture", input: [
      { type: "function_call_output", output: ordinary + "\n" + projectSecret },
      { type: "function_call_output", output: JSON.stringify({ line: projectSecret }) },
      { role: "user", content: [{ type: "input_text", text: "Look at " + projectSecret }] },
    ] };
    const body = JSON.stringify(request);
    expect((await a.fetch({ ...modelCall, body }, active)).status).toBe(200);
    expect(modelFetch.mock.calls[0]?.[0]).toBe(JSON.stringify({
      ...request, input: [
        { type: "function_call_output", output: ordinary + "\n[redacted]" },
        { type: "function_call_output", output: JSON.stringify({ line: "[redacted]" }) },
        { role: "user", content: [{ type: "input_text", text: "Look at [redacted]" }] },
      ],
    }));
    const duplicate = '{"data":' + JSON.stringify(projectSecret) + ',"data":"ordinary"}';
    expect((await a.fetch({ ...modelCall, body: duplicate }, active)).status).toBe(200);
    expect(modelFetch.mock.calls[1]?.[0]).toBe('{"data":"ordinary"}');
  } finally { end(); }
});

it("does not dispatch malformed model bodies or model keys containing an explicit secret", async () => {
  const projectSecret = "opaque-configuration-shaped-fixture";
  const modelFetch = vi.fn(async (_body: string) => Response.json({ unexpected: true }));
  const a = createOpenCodeSdkEgress({
    sessionId: () => "owned", owner: async () => {}, model: modelFetch,
    secrets: [projectSecret],
  });
  const end = a.begin();
  const active = new AbortController().signal;
  try {
    for (const body of [
      '{"partial-value":',
      JSON.stringify([projectSecret]),
      JSON.stringify({ attachment: { [projectSecret]: "untrusted key" } }),
    ]) {
      expect((await a.fetch({ ...modelCall, body }, active)).status).toBe(403);
    }
    expect(modelFetch).not.toHaveBeenCalled();
  } finally { end(); }
});
