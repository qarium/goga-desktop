import { expect, test, vi } from "vitest";
import { createClaudeNativeWebFetchMessagesLease } from "../src/host/assistant/claude-native-web-fetch-messages";
import { claudeAcpToolNameKey } from "../src/host/assistant/private-stream";
import { customClaudeModelGateway } from "../src/host/assistant/model-gateway";
import type { AssistantConnection } from "../src/shared/assistant";

const model="glm-synthetic", session="session-fixture", url="https://example.org/qa/", toolCallId="fetch-approval";
const prompt="Extract the checked value.";
const outer="desktop-only history";
const selected={outcome:{outcome:"selected",optionId:"allow"}};
const denied={outcome:{outcome:"selected",optionId:"deny"}};
const approval=()=>({
  sessionId:session, options:[{kind:"allow_once",optionId:"allow"},{kind:"reject_once",optionId:"deny"}],
  toolCall:{kind:"fetch",status:"pending",toolCallId,
    _meta:{[claudeAcpToolNameKey]:"WebFetch"},rawInput:{url,prompt}},
});
const page=()=>({body:Buffer.from("<h1>Actually served (verified)</h1>"),contentType:"text/html; charset=utf-8"});
const served=()=>({toolCallId,url,page:page()});
const helper=(raw = "tool-controlled transformed text")=>({
  model, stream:true, tools:[], max_tokens:32_000,
  messages:[{role:"user",content:[{type:"text",text:"\nWeb page content:\n---\n"+raw+
    "\n---\n\n"+prompt+"\n\nProvide a concise response based only on the content above. In your response:\n - Use quotation marks.\n"}]}],
  system:[{type:"text",text:outer}], metadata:{user_id:outer},output_config:{effort:"high"},
});
const title=()=>({...helper(),messages:[{role:"user",content:[{type:"text",text:"<session>"+outer+"</session>"}]}],
  output_config:{effort:"high",format:{type:"json_schema"}}});
const newSignal=()=>new AbortController().signal;

test("cannot summarize before the exact approved page has actually been served", () => {
  const lease=createClaudeNativeWebFetchMessagesLease(model,newSignal());
  expect(lease.served(served())).toBe(false);
  expect(lease.approve("sibling",approval(),selected)).toBe(false);
  expect(lease.approve(session,approval(),denied)).toBe(false);
  expect(lease.consume(helper())).toBeUndefined();
  expect(lease.approve(session,approval(),selected)).toBe(true);
  expect(lease.consume(helper())).toBeUndefined();
  expect(lease.served({...served(),url:"https://example.org/different/"})).toBe(false);
  expect(lease.served({...served(),toolCallId:"previous-call"})).toBe(false);
  expect(lease.served({...served(),page:{body:Buffer.from("not a page"),contentType:"application/json"}})).toBe(false);
  expect(lease.consume(helper())).toBeUndefined();
  const receipt=served();
  expect(lease.served(receipt)).toBe(true);
  expect(lease.served(served())).toBe(false);
  // The lease owns its exact immutable projection, not a caller's Buffer.
  receipt.page.body.fill(0);
  expect(lease.consume(title())).toBeUndefined();
  expect(lease.consume({...helper(),model:"another-model"})).toBeUndefined();
  expect(lease.consume({...helper(),messages:[...helper().messages,{role:"assistant",content:outer}]})).toBeUndefined();
  expect(lease.consume({...helper(),tools:[{type:"web_search_20250305",name:"web_search"}]})).toBeUndefined();
  const payload=lease.consume(helper());
  const outbound=JSON.stringify(payload?.messages);
  expect(outbound).toContain("Actually served (verified)");
  expect(outbound).toContain(prompt);
  expect(outbound).not.toContain("tool-controlled transformed text");
  expect(JSON.stringify(payload)).not.toContain(outer);
  expect(payload).not.toHaveProperty("metadata");
  expect(lease.consume(helper())).toBeUndefined();
  expect(lease.approve(session,approval(),selected)).toBe(false);
});

test("revocation, cancellation, and a new native review retire unconsumed helper grants", () => {
  const active=new AbortController(), stopped=createClaudeNativeWebFetchMessagesLease(model,active.signal);
  expect(stopped.approve(session,approval(),selected)).toBe(true);
  expect(stopped.served(served())).toBe(true);
  active.abort();
  expect(stopped.consume(helper())).toBeUndefined();
  const canceled=createClaudeNativeWebFetchMessagesLease(model,newSignal());
  expect(canceled.approve(session,approval(),selected)).toBe(true);
  expect(canceled.served(served())).toBe(true);
  canceled.cancel(toolCallId);
  expect(canceled.consume(helper())).toBeUndefined();
  const superseded=createClaudeNativeWebFetchMessagesLease(model,newSignal());
  expect(superseded.approve(session,approval(),selected)).toBe(true);
  expect(superseded.served(served())).toBe(true);
  const next=approval();
  next.toolCall={...next.toolCall,toolCallId:"new-approval",rawInput:{url,prompt:"another task"}};
  expect(superseded.approve(session,next,selected)).toBe(true);
  expect(superseded.consume(helper())).toBeUndefined();
});

const profile: AssistantConnection={id:"fixture",name:"Fixture",agent:"claude",auth:"claude-custom",
  endpoint:"https://models.example.org/anthropic",claudeCustomAuth:"bearer",model,envKeys:["ANTHROPIC_API_KEY"]};
const providerKey="synthetic-provider-key";
const guard={systemTag:"Exact stock fixture",tools:["WebFetch"]};
const foreground={model,messages:[{role:"user",content:"Normal question"}],
  system:guard.systemTag,tools:[{name:"WebFetch",input_schema:{type:"object"}}]};
const reply=()=>Response.json({type:"message",content:[{type:"text",text:"ordinary reply"}]});
const post=(relay:Awaited<ReturnType<typeof customClaudeModelGateway>>,body:unknown,path="/messages")=>
  fetch(relay.endpoint+path,{method:"POST",headers:{"x-api-key":relay.token,"content-type":"application/json"},
    body:JSON.stringify(body)});

test("a Claude WebFetch lease cannot enable an unrestricted foreground Messages route", async () => {
  const active=newSignal(), lease=createClaudeNativeWebFetchMessagesLease(model,active);
  const upstream=vi.fn<typeof fetch>(async ()=>reply());
  await expect(customClaudeModelGateway(profile,{ANTHROPIC_API_KEY:providerKey},active,upstream,
    undefined,undefined,lease)).rejects.toThrow();
  expect(upstream).not.toHaveBeenCalled();
});

test("only a served page helper can accompany an exact foreground catalog; provider failure remains local to that tool", async () => {
  const active=newSignal(), lease=createClaudeNativeWebFetchMessagesLease(model,active);
  const upstream=vi.fn<typeof fetch>(async (_url,init)=> {
    const body=JSON.parse(String(init?.body));
    return body.stream ? Response.json({error:{message:providerKey+" remote detail"}},{status:403}) : reply();
  });
  const relay=await customClaudeModelGateway(profile,{ANTHROPIC_API_KEY:providerKey},active,upstream,guard,undefined,lease);
  try {
    expect((await post(relay,title())).status).toBe(403);
    expect((await post(relay,helper())).status).toBe(403);
    expect((await post(relay,{...foreground,tools:[]})).status).toBe(403);
    expect(upstream).not.toHaveBeenCalled();
    const answer=await post(relay,foreground);
    expect(answer.status).toBe(200);
    await answer.text();
    expect(lease.approve(session,approval(),selected)).toBe(true);
    expect((await post(relay,helper())).status).toBe(403);
    expect(lease.served(served())).toBe(true);
    expect((await post(relay,title())).status).toBe(403);
    expect((await post(relay,{...helper(),stream:false},"/messages/count_tokens")).status).toBe(403);
    const rejectedPage=await post(relay,helper());
    expect(rejectedPage.status).toBe(403);
    const error=await rejectedPage.text();
    expect(error).toContain("WebFetch");
    expect(error).not.toContain(providerKey);
    expect(relay.authorizationDenied?.aborted).toBe(false);
    expect(relay.failure()).toBeUndefined();
    expect((await post(relay,helper())).status).toBe(403);
    const continuation=await post(relay,foreground);
    expect(continuation.status).toBe(200);
    await continuation.text();
    expect(upstream).toHaveBeenCalledTimes(3);
    const [destination,init]=upstream.mock.calls[1]!;
    expect(destination).toBe(profile.endpoint+"/v1/messages");
    expect(new Headers(init?.headers).get("authorization")).toBe("Bearer "+providerKey);
    const raw=String(init?.body);
    expect(raw).toContain("Actually served (verified)");
    expect(raw).not.toContain(outer);
  } finally {relay.close();}
});
