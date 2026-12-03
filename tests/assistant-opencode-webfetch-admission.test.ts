import { expect, test } from "vitest";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { OpenCodeWebFetchAdmission } from "../src/host/assistant/opencode-webfetch-admission";

const host = "istqb.org";
const page = "https://" + host + "/certifications/foundation/";
const other = "https://" + host + "/cart/";
const pages = [page, other];
const search = (text: string) => JSON.stringify({
  jsonrpc: "2.0", id: 1, result: { content: [{type:"text", text}] },
});
const result = (url = page) => "Title: Official foundation syllabus\nURL: " + url + "\n\nText: Example.";
const args = (url = page, extra = {}): RequestPermissionRequest => {
  return { sessionId:"s1", toolCall:{ toolCallId:"tool-x", kind:"fetch", title:url,
    rawInput:{ url, format:"markdown", timeout:30, ...extra }},
    options:[{kind:"allow_once",name:"Approve",optionId:"one"}] };
};
const raw = {
  method:"GET", connectAuthority:host+":443", tlsServerName:host, hostHeader:host,
  requestTarget:"/certifications/foundation/", bodyLength:0,
};
const reply = (body: string, contentType="application/json") =>
  ({ status:200, contentType, body:Buffer.from(body) });
const setup = (overrides?: { nextTime?: () => number }) => {
  const admission=new OpenCodeWebFetchAdmission([page],overrides?.nextTime);
  const worker={}, first={}, second={};
  return {admission, worker, first, second};
};

test("requires authentic current-turn Exa reply and exact permission, consumes only once on wire",()=>{
  const {admission,worker,first,second}=setup();
  expect(admission.candidate(worker,first,"s1",args())).toBeUndefined();
  expect(admission.recordExaReply(worker,first,reply(search(result())))).toEqual([page]);
  expect(admission.candidate(worker,second,"s1",args())).toBeUndefined();
  expect(admission.candidate({},first,"s1",args())).toBeUndefined();
  expect(admission.candidate(worker,first,"s2",args())).toBeUndefined();
  expect(admission.candidate(worker,first,"s1",args())).toBe(page);
  const token=admission.issue(worker,first,page)!;
  expect(token).toBeTypeOf("symbol");
  expect(admission.consume(worker,second,token,raw)).toBeUndefined();
  expect(admission.consume(worker,first,token,raw)).toMatchObject({
    method:"GET", url:page, redirect:"error", credentials:"omit",
  });
  expect(admission.consume(worker,first,token,raw)).toBeUndefined();
  expect(admission.issue(worker,first,page)).toBeUndefined();
});

test("validates Exa SSE envelope and never treats model-like snippet URLs or failed bodies as results",()=>{
  const {admission,worker,first}=setup();
  const sse="event: message\r\ndata: "+search(result()+"\nURL: "+other)+"\r\n\r\n";
  expect(admission.recordExaReply(worker,first,reply(sse,"text/event-stream"))).toEqual([page]);
  const bad=[
    search("Highlights: body\nTitle: Fake\nURL: "+page),
    search(result(other)),
    search(result("https://istqb.org/certifications/foundation/?extra=x")),
    JSON.stringify({jsonrpc:"2.0",id:1,result:{isError:true,content:[{type:"text",text:result()}]}}),
    JSON.stringify({jsonrpc:"2.0",id:2,result:{content:[{type:"text",text:result()}]}}),
    ("event: message\ndata: "+search(result())+"\n\n").repeat(2),
    "x".repeat(128*1024+1),
  ];
  for(const body of bad)
    expect(admission.recordExaReply(worker,{},reply(body,body.startsWith("event")?"text/event-stream":"application/json"))).toEqual([]);
});

test("permission argument and HTTP mismatch are fail-closed; grant expiration and revoke end the turn",()=>{
  let now=0;
  const {admission,worker,first}=setup({nextTime:()=>now});
  admission.recordExaReply(worker,first,reply(search(result())));
  for(const request of [args(other),args(page,{format:"html"}),args(page,{cwd:"/lab/project"}),
    args(page,{timeout:31}),{...args(),toolCall:{...args().toolCall,title:"Different"}}])
    expect(admission.candidate(worker,first,"s1",request)).toBeUndefined();
  const token=admission.issue(worker,first,page)!;
  for(const changes of [{method:"POST"},{tlsServerName:"elsewhere"},{connectAuthority:"istqb.org:80"},
    {hostHeader:"evil.com"},{requestTarget:raw.requestTarget+"?secret=x"},{bodyLength:1}])
    expect(admission.consume(worker,first,token,{...raw,...changes})).toBeUndefined();
  now=30_000;
  expect(admission.consume(worker,first,token,raw)).toBeUndefined();
  admission.revoke(worker,first);
  expect(admission.candidate(worker,first,"s1",args())).toBeUndefined();
});

test("late Exa responses cannot resurrect explicitly revoked or superseded turns",()=>{
  const {admission, worker, first, second}=setup();
  expect(admission.recordExaReply(worker,first,reply(search(result())))).toEqual([page]);
  expect(admission.recordExaReply(worker,second,reply(search(result())))).toEqual([page]);
  expect(admission.recordExaReply(worker,first,reply(search(result())))).toEqual([]);
  expect(admission.candidate(worker,second,"s1",args())).toBe(page);
  admission.revoke(worker,second);
  expect(admission.recordExaReply(worker,second,reply(search(result())))).toEqual([]);
  expect(admission.candidate(worker,second,"s1",args())).toBeUndefined();
});
