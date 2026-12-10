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

it("direct WebFetch reviews a public URL without search, Reject grants nothing, each approval authorizes one exact GET", async () => {
  const read = vi.fn(async (_url: string) => ({body:Buffer.from("page"),contentType:"text/plain"}));
  const a = createOpenCodeSdkEgress({ sessionId:()=>"owned", owner:async()=>{}, model:vi.fn(),
    web:read, webSource:"reviewed-url" });
  const end = a.begin();
  const signal = new AbortController().signal;
  const fetchPage = (url = page) => a.fetch({...webCall,url},signal);
  const review = (id: string, url = page) => a.qualify(request("fetch",id,{url},url));
  try {
    const rejected = await review("rejected");
    expect(rejected?.detail).toBe(page);
    // Reject: coordinator never activates the prepared grant.
    expect((await fetchPage()).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
    for (const url of ["http://example.org/", "https://127.0.0.1/",model, "https://a.local/page"])
      expect(await review("bad",url)).toBeUndefined();
    for (const id of ["first", "second"]) {
      const accepted = await review(id);
      const decision = await accepted!.prepare(signal);
      if (!decision) throw Error("Expected decision");
      expect((await fetchPage()).status).toBe(404);
      decision.activate();
      expect((await fetchPage("https://other.org/reference")).status).toBe(404);
      expect((await fetchPage(page + "/other")).status).toBe(404);
      expect((await a.fetch({...webCall,method:"POST"},signal)).status).not.toBe(200);
      expect((await fetchPage()).status).toBe(200);
      expect((await fetchPage()).status).toBe(404);
      expect(()=>decision.activate()).toThrow();
    }
    expect(read.mock.calls.map(args=>args[0])).toEqual([page,page]);
  } finally { end(); }
  expect((await fetchPage()).status).toBe(403);
});

it("approves an exact query without leaking marked values or reusing a reordered URL",async()=>{
  const page = "https://example.org/reference?q=two+words&n=1&n=2";
  const signal = new AbortController().signal;
  const read = vi.fn(async (_url: string) => ({body:Buffer.from("ok"),contentType:"text/plain"}));
  const a=createOpenCodeSdkEgress({sessionId:()=>"owned", owner:async()=>{},model:vi.fn(),web:read,
    webSource:"reviewed-url",secrets:["opaque value"]});
  const end=a.begin();
  const permit=(url: string)=>a.qualify(request("fetch","read",{url},url));
  const get=(url: string)=>a.fetch({...webCall,url},signal);
  try {
    for (const query of ["opaque+value", "opaque%20value", "%6Fpaque%20value", "opaque%2520value"])
      expect(await permit("https://example.org/?q="+query)).toBeUndefined();
    expect((await get(page)).status).toBe(404);
    const vote=await (await permit(page))?.prepare(signal);
    if (!vote) throw Error("Expected review of this exact query");
    vote.activate();
    expect((await get(page.replace("1&n=2","2&n=1"))).status).toBe(404);
    expect(read).not.toHaveBeenCalled();
    expect((await get(page)).status).toBe(200);
    expect((await get(page)).status).toBe(404);
    expect(read).toHaveBeenCalledExactlyOnceWith(page,expect.any(AbortSignal));
  } finally {end();}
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

it("allows only the selected model wire without changing the stock tools or leaking endpoint credentials", async () => {
  const model=vi.fn(async()=>Response.json({ok:true}));
  const q=createOpenCodeSdkEgress({modelProtocol:"chat-completions",sessionId:()=>"q",owner:async()=>{},model});
  const request={...modelCall,url:"https://model.goga.invalid/v1/chat/completions"};
  const active=q.begin(), s=new AbortController().signal;
  try {
    expect((await q.fetch({...modelCall},s)).status).not.toBe(200);
    expect((await q.fetch(request,s)).status).toBe(200);
    expect(model).toHaveBeenCalledTimes(1);
  } finally {active();}
});

it("renders the same approved OpenCode declarations and paired tool history on the chat-completions wire",async()=>{
  const {projectOpenCodeChat}=await import("../src/host/assistant/opencode-responses");
  const fn=(name:string)=>({type:"function",function:{name,description:"fixture",parameters:{type:"object",properties:{}}}});
  const body={tools:["shell","read","patch","question","execute","subagent"].map(fn),
    messages:[{role:"user",content:"hello"},{role:"assistant",content:null,
      tool_calls:[{id:"x",type:"function",function:{name:"shell",arguments:'{"command":"echo a"}'}}]},
      {role:"tool",tool_call_id:"x",content:"a"}]};
  expect(projectOpenCodeChat(body,{native:true,direct:true,plan:true,planShell:true})).toBe(true);
  expect(body.tools.map(t=>t.function.name)).toEqual(["shell","read"]);
  expect(body.messages.at(-1)).toEqual({role:"tool",tool_call_id:"x",content:"a"});
  expect(projectOpenCodeChat({...body,messages:[body.messages[2]]},{native:true,direct:true})).toBe(false);
  expect(projectOpenCodeChat({...body,tools:[{type:"web_search"}]},{native:true,direct:true})).toBe(false);
});

it.each([
  { plan: false, questions: true, shell: true },
  { plan: true, questions: true, shell: true },
  { plan: true, questions: false, shell: false },
])("keeps identical native editing, shell, question, search and skill availability on both wires: %o", async mode => {
  const { projectOpenCodeChat, projectOpenCodeResponses } = await import("../src/host/assistant/opencode-responses");
  const tools = ["shell","read","glob","grep","patch","question","skill","websearch","webfetch"]
    .map(name => ({ type:"function", name, description:"stock", parameters: {
      type:"object", properties: name === "skill" ? { id: { type:"string" } } : {},
    } }));
  const policy = {native:true as const, direct:true as const, skills:new Map([["goga-fixture","a".repeat(64)]]),
    ...(mode.plan ? {plan:true as const}:{}), ...(mode.plan && mode.shell ? {planShell:true as const}:{}),
    ...(mode.questions ? {questions:true as const}:{}) };
  const expected = tools.map(x => x.name).filter(x => !(x === "patch" && mode.plan) &&
    !(x === "question" && !mode.questions) && !(x === "shell" && !mode.shell));
  const chat = { messages:[{role:"user",content:"check"}],
    tools:tools.map(({type,...fn})=>({type,function:structuredClone(fn)})) };
  expect(projectOpenCodeChat(chat,policy)).toBe(true);
  expect(chat.tools.map(x=>x.function.name)).toEqual(expected);
  const responses = {input:[{role:"user",content:"check"}], tools};
  expect([...projectOpenCodeResponses(responses,policy)!]).toEqual(expected);
});
