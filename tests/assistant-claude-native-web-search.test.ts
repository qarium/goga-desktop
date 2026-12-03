import { expect, test, vi } from "vitest";
import {
  claudeNativeWebSearchReview,
  createClaudeNativeWebSearchLease,
} from "../src/host/assistant/claude-native-web-search";
import { claudeAcpToolNameKey } from "../src/host/assistant/private-stream";
import { customClaudeModelGateway } from "../src/host/assistant/model-gateway";
import type { AssistantConnection } from "../src/shared/assistant";

const model = "synthetic-glm", session = "native-session";
const query = "the reviewed public search";
const selected = { outcome:{ outcome:"selected", optionId:"approve" } };
const rejected = { outcome:{ outcome:"selected", optionId:"reject" } };
const request = (rawInput:unknown = {query}, id = "web-call") => ({
  sessionId:session,
  options:[
    {kind:"allow_once", optionId:"approve", name:"Approve"},
    {kind:"allow_always", optionId:"always", name:"Always allow"},
    {kind:"reject_once", optionId:"reject", name:"Reject"},
  ],
  toolCall:{ toolCallId:id, kind:"fetch", status:"pending", title:"a display label", rawInput,
    _meta:{ [claudeAcpToolNameKey]:"WebSearch" } },
});
const tool = {type:"web_search_20250305", name:"web_search", max_uses:8};
const helper = () => ({
  model, stream:true, tools:[{...tool}], max_tokens:32_000, tool_choice:{type:"auto"},
  messages:[{role:"user",content:[{type:"text",text:"Perform a web search for the query: "+query}]}],
  output_config:{effort:"high"}, metadata:{user_id:"synthetic transport identifiers"},
  system:[{type:"text",text:"synthetic outer discussion and attachment"}],
});
const signal = () => new AbortController().signal;

test("native session's exact approve-once option authorizes one matching WebSearch request", () => {
  const lease=createClaudeNativeWebSearchLease(model,signal());
  const permission=request();
  const { _meta: _marker, ...bare }=permission.toolCall;
  expect(claudeNativeWebSearchReview(session,{...permission,toolCall:{...bare,name:"WebSearch"}})).toBeUndefined();
  expect(claudeNativeWebSearchReview("sibling",permission)).toBeUndefined();
  expect(claudeNativeWebSearchReview(session,request({query,extra:"not reviewed"}))).toBeUndefined();
  expect(claudeNativeWebSearchReview(session,permission)).toMatchObject({query});
  expect(lease.consume(helper())).toBeUndefined();
  expect(lease.approve(session,permission,rejected)).toBe(false);
  expect(lease.approve(session,permission,{outcome:{outcome:"selected",optionId:"always"}})).toBe(false);
  expect(lease.approve(session,permission,selected)).toBe(true);
  expect(lease.approve("sibling",{...request({query},"second"),sessionId:"sibling"},selected)).toBe(false);
  expect(lease.consume(helper())?.tools).toEqual([tool]);
  expect(lease.consume(helper())).toBeUndefined();
  expect(lease.approve(session,permission,selected)).toBe(false);
});

test("uses the reviewed query and domain filter without forwarding SDK IDs or other history", () => {
  const lease=createClaudeNativeWebSearchLease(model,signal());
  const domains=["fixture.example.org"], withDomains={...tool,allowed_domains:domains};
  expect(lease.approve(session,request({query,allowed_domains:domains}),selected)).toBe(true);
  const wire=helper(), candidate={...wire,tools:[withDomains]};
  expect(lease.consume(wire)).toBeUndefined();
  expect(lease.consume({...candidate,model:"another-model"})).toBeUndefined();
  expect(lease.consume({...candidate,messages:[...wire.messages,{role:"assistant",content:"history"}]})).toBeUndefined();
  expect(lease.consume({...candidate,messages:[{...wire.messages[0],content:[{type:"text",text:"Perform a web search for the query: changed"}]}]})).toBeUndefined();
  expect(lease.consume({...candidate,tools:[{...withDomains,max_uses:9}]})).toBeUndefined();
  expect(lease.consume({...candidate,tools:[{...withDomains,blocked_domains:["unreviewed.example.org"]}]})).toBeUndefined();
  expect(lease.consume({...candidate,tools:[withDomains,{type:"code_execution",name:"extra tool"}]})).toBeUndefined();
  const safe=lease.consume(candidate);
  expect(safe?.tools).toEqual([withDomains]);
  expect(safe?.messages).toEqual(wire.messages);
  expect(safe).not.toHaveProperty("metadata");
  expect(JSON.stringify(safe)).not.toContain("synthetic outer discussion");
});

test("cancellation and turn completion revoke an unused grant", () => {
  const controller=new AbortController();
  const stopped=createClaudeNativeWebSearchLease(model,controller.signal);
  expect(stopped.approve(session,request(),selected)).toBe(true);
  controller.abort();
  expect(stopped.consume(helper())).toBeUndefined();
  expect(stopped.approve(session,request({query},"second"),selected)).toBe(false);
  const ended=createClaudeNativeWebSearchLease(model,signal());
  expect(ended.approve(session,request(),selected)).toBe(true);
  ended.revoke();
  expect(ended.consume(helper())).toBeUndefined();
});

test("ending a call revokes only its unused WebSearch approval and does not re-enable replay", () => {
  const lease=createClaudeNativeWebSearchLease(model,signal());
  expect(lease.approve(session,request(),selected)).toBe(true);
  expect(lease.approve(session,request({query:"another public query"},"second"),selected)).toBe(true);
  lease.cancel("web-call");
  expect(lease.consume(helper())).toBeUndefined();
  expect(lease.approve(session,request(),selected)).toBe(false);
  const wire=helper();
  wire.messages[0]!.content[0]!.text="Perform a web search for the query: another public query";
  expect(lease.consume(wire)).toBeDefined();
});

const profile:AssistantConnection={
  id:"fixture", name:"Custom fixture", agent:"claude", auth:"claude-custom",
  claudeCustomAuth:"bearer", endpoint:"https://models.example.org/anthropic", model,
  envKeys:["ANTHROPIC_API_KEY"],
};
const key="synthetic-provider-fixture";
const post=(relay:Awaited<ReturnType<typeof customClaudeModelGateway>>, body:unknown, path="/messages") =>
  fetch(relay.endpoint+path,{method:"POST",headers:{"x-api-key":relay.token,"content-type":"application/json"},
    body:JSON.stringify(body)});
const foreground={model,messages:[{role:"user",content:"ordinary chat continuation"}]};
const normalReply=()=>Response.json({type:"message",content:[{type:"text",text:"ordinary reply"}]});

test("the existing selected Custom relay sends a single hosted Messages request only after the review", async () => {
  const active=signal(), lease=createClaudeNativeWebSearchLease(model,active);
  const upstream=vi.fn<typeof fetch>(async () => new Response(
    'event: message_start\ndata: {"type":"message_start","message":{"type":"message","content":[]}}\n\n' +
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    {headers:{"content-type":"text/event-stream"}},
  ));
  const relay=await customClaudeModelGateway(profile,{ANTHROPIC_API_KEY:key},active,upstream,undefined,lease);
  try {
    expect((await post(relay,helper())).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    expect(lease.approve(session,request(),selected)).toBe(true);
    expect((await post(relay,helper(),"/messages/count_tokens")).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    const response=await post(relay,helper());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain("message_stop");
    expect((await post(relay,helper())).status).toBe(403);
    expect(upstream).toHaveBeenCalledTimes(1);
    const [destination,init]=upstream.mock.calls[0]!;
    expect(destination).toBe(profile.endpoint+"/v1/messages");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer "+key);
    expect(JSON.parse(String(init?.body))).toMatchObject({messages:helper().messages,tools:[tool]});
    expect(String(init?.body)).not.toContain("synthetic outer discussion");
  } finally { relay.close(); }
});

test("a hosted search rejection is not a foreground authentication or conversation failure", async () => {
  const active=signal(), lease=createClaudeNativeWebSearchLease(model,active);
  const upstream=vi.fn<typeof fetch>(async (_url,init) => JSON.parse(String(init?.body)).tools
    ? Response.json({error:{message:key+" untrusted upstream message"}},{status:403})
    : normalReply());
  const relay=await customClaudeModelGateway(profile,{ANTHROPIC_API_KEY:key},active,upstream,undefined,lease);
  try {
    expect(lease.approve(session,request(),selected)).toBe(true);
    const failure=await post(relay,helper());
    expect(failure.status).toBe(403);
    const reason=await failure.text();
    expect(reason).toContain("WebSearch");
    expect(reason).not.toContain(key);
    expect(relay.authorizationDenied?.aborted).toBe(false);
    expect(relay.failure()).toBeUndefined();
    expect((await post(relay,foreground)).status).toBe(200);
    expect(upstream).toHaveBeenCalledTimes(2);
  } finally { relay.close(); }
});


test("does not review a WebSearch query or filter with invisible control characters", () => {
  expect(claudeNativeWebSearchReview(session,request({query:"hidden\u202etext"}))).toBeUndefined();
  expect(claudeNativeWebSearchReview(session,request({query,allowed_domains:["example.org\nUnreviewed"]}))).toBeUndefined();
});
