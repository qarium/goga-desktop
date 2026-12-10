import { once } from "node:events";
import { connect } from "node:net";
import { connect as connectTls } from "node:tls";
import { expect, it, vi } from "vitest";
import { createOpenCodeEgressTrust } from "../src/host/assistant/opencode-egress-trust";
import { createClaudeNativeWebFetchEgress } from "../src/host/assistant/claude-native-web-fetch";

const safetyHost = "api.anthropic.com";
const host = "example.org";
const url = "https://example.org/public/";
const domainInfo = "/api/web/domain_info?domain=example.org";

async function fixture(canFetch: boolean) {
  const controller = new AbortController();
  const trust = await createOpenCodeEgressTrust(controller.signal);
  const checkDomain = vi.fn(async () => canFetch);
  const readPage = vi.fn(async () => ({body:Buffer.from("actual public page fixture"),contentType:"text/plain"}));
  const egress = createClaudeNativeWebFetchEgress({
    signal:controller.signal, leaf:trust.leaf.bind(trust), checkDomain, readPage,
  });
  async function request(hostname:string,target:string,method="GET",extra="") {
    const socket=connect(await egress.port(),"127.0.0.1");
    try {
      await once(socket,"connect");
      const hello=once(socket,"data");
      socket.write("CONNECT "+hostname+":443 HTTP/1.1\r\nHost: "+hostname+":443\r\n\r\n");
      if(String((await hello)[0]).includes("403")) return "403";
      const encrypted=connectTls({socket,servername:hostname,ca:trust.publicCa});
      await once(encrypted,"secureConnect");
      const data: Buffer[]=[];
      encrypted.on("data",chunk=>data.push(chunk));
      const end=once(encrypted,"end");
      encrypted.write(method+" "+target+" HTTP/1.1\r\nHost: "+hostname+"\r\nConnection: close\r\n"+extra+"\r\n");
      await end;
      return Buffer.concat(data).toString();
    } finally { socket.destroy(); }
  }
  return { controller, trust, checkDomain, readPage, egress, request,
    close:async()=>{await egress.close();await trust.close();} };
}

it("admits only the checked Anthropic GET and the exact reviewed HTTPS page, once on an existing port", async () => {
  const f=await fixture(true);
  try {
    const port=await f.egress.port();
    expect(await f.request(safetyHost,domainInfo)).toContain("403");
    expect(await f.request(host,"/public/")).toContain("403");
    expect(f.checkDomain).not.toHaveBeenCalled();
    expect(f.readPage).not.toHaveBeenCalled();
    const permission=await f.egress.review(url,"call-1");
    expect(await f.egress.port()).toBe(port);
    expect(await f.request(safetyHost,domainInfo)).toContain("403");
    permission.activate();
    expect(await f.request(host,"/public/")).toContain("403");
    expect(await f.request(safetyHost,"/api/web/domain_info?domain=other.org")).toContain("403");
    expect(await f.request(safetyHost,domainInfo,"POST")).toContain("403");
    expect(await f.request(safetyHost,domainInfo,"GET","Authorization: private\r\n")).toContain("403");
    const safety=await f.request(safetyHost,domainInfo);
    expect(safety).toContain("200 OK");
    expect(safety).toContain("application/json");
    expect(safety).toContain('{"can_fetch":true}');
    expect(await f.request(safetyHost,domainInfo)).toContain("403");
    expect(await f.request("other.org","/public/")).toContain("403");
    expect(await f.request(host,"/public/?x=private")).toContain("403");
    expect(await f.request(host,"/public/","GET","Cookie: private\r\n")).toContain("403");
    expect(await f.request(host,"/public/")).toContain("actual public page fixture");
    expect(await f.request(host,"/public/")).toContain("403");
    expect(f.checkDomain).toHaveBeenCalledExactlyOnceWith(host,expect.any(AbortSignal));
    expect(f.readPage).toHaveBeenCalledExactlyOnceWith(url,expect.any(AbortSignal));
    await expect(f.egress.review(url,"call-1")).rejects.toThrow();
  } finally {await f.close();}
});

it("does not open the page after a denied domain check and revokes reviewed but unapproved destinations", async () => {
  const f=await fixture(false);
  try {
    await expect(f.egress.review("https://127.0.0.1/","unsafe")).rejects.toThrow();
    const denied=await f.egress.review(url,"denied");
    denied.cancel();
    expect(()=>denied.activate()).toThrow();
    expect(await f.request(safetyHost,domainInfo)).toContain("403");
    const allowed=await f.egress.review(url,"other-call");
    allowed.activate();
    expect(await f.request(safetyHost,domainInfo)).toContain('{"can_fetch":false}');
    expect(await f.request(host,"/public/")).toContain("403");
    expect(f.readPage).not.toHaveBeenCalled();
    f.controller.abort();
    await expect(f.egress.review(url,"stopped")).rejects.toThrow();
  } finally {await f.close();}
});

it("only reads the approved Claude URL including its exact query, with unchanged domain check", async()=>{
  const f=await fixture(true), target="/public/?q=hello%20world&lang=en", page="https://"+host+target;
  try {
    const decision=await f.egress.review(page,"query-call");
    expect(await f.request(host,target)).toContain("403");
    decision.activate();
    expect(await f.request(safetyHost,domainInfo)).toContain("200 OK");
    expect(await f.request(host,target.replace("lang=en","lang=fr"))).toContain("403");
    expect(f.readPage).not.toHaveBeenCalled();
    expect(await f.request(host,target)).toContain("200 OK");
    expect(await f.request(host,target)).toContain("403");
    expect(f.readPage).toHaveBeenCalledExactlyOnceWith(page,expect.any(AbortSignal));
  } finally {await f.close();}
});

it("checks the confirmed hostname through the pinned host transport and accepts only a real JSON decision", async () => {
  const { createClaudeWebFetchDomainCheck } = await import("../src/host/assistant/opencode-public-page");
  const close = vi.fn();
  let status = 200, media = "application/json", raw = '{"can_fetch":true}';
  const get = vi.fn(async () => ({status,rawHeaders:["Content-Type",media],close,
    body:(async function* (){ yield Buffer.from(raw); })()}));
  const resolve = vi.fn(async () => [{address:"1.1.1.1",family:4}]);
  const check = createClaudeWebFetchDomainCheck({get,resolve});
  const signal = new AbortController().signal;
  expect(await check(host,signal)).toBe(true);
  expect(resolve).toHaveBeenCalledExactlyOnceWith(safetyHost);
  expect(get).toHaveBeenCalledExactlyOnceWith({hostname:safetyHost,path:domainInfo,address:"1.1.1.1",family:4,signal:expect.any(AbortSignal)});
  expect(close).toHaveBeenCalledTimes(1);
  raw='{"can_fetch":false}';
  expect(await check(host,signal)).toBe(false);
  raw='{"can_fetch":"true"}';
  await expect(check(host,signal)).rejects.toThrow();
  media="text/plain";raw='{"can_fetch":true}';
  await expect(check(host,signal)).rejects.toThrow();
  media="application/json";status=302;
  await expect(check(host,signal)).rejects.toThrow();
  status=200;raw=" ".repeat(9000)+'{"can_fetch":true}';
  await expect(check(host,signal)).rejects.toThrow();
  resolve.mockResolvedValueOnce([{address:"10.1.1.1",family:4}]);
  await expect(check(host,signal)).rejects.toThrow();
  expect(get).toHaveBeenCalledTimes(6);
  await expect(check("example.org&domain=other.org",signal)).rejects.toThrow();
  expect(resolve).toHaveBeenCalledTimes(7);
});

it("a new approved page can use a same-worker positive domain check, never a previous page grant", async () => {
  const f=await fixture(true);
  try {
    (await f.egress.review(url,"first")).activate();
    expect(await f.request(safetyHost,domainInfo)).toContain("200 OK");
    expect(await f.request(host,"/public/")).toContain("200 OK");
    (await f.egress.review("https://example.org/second/","second")).activate();
    expect(await f.request(host,"/public/")).toContain("403");
    expect(await f.request(host,"/second/")).toContain("200 OK");
    expect(f.readPage.mock.calls).toHaveLength(2);
    expect(f.checkDomain.mock.calls).toHaveLength(1);
    (await f.egress.review("https://other.org/third/","third")).activate();
    expect(await f.request("other.org","/third/")).toContain("403");
    expect(f.readPage.mock.calls).toHaveLength(2);
  } finally { await f.close(); }
});

it("recognizes only a pending stock WebFetch from the expected native session", async () => {
  const { claudeNativeWebFetchReview } = await import("../src/host/assistant/claude-native-web-fetch");
  const toolCall = {kind:"fetch",status:"pending",toolCallId:"toolu_known",name:"WebFetch",
    _meta:{gogaDesktopClaudeNativeToolName:"WebFetch"},rawInput:{url,prompt:"Read the heading."}};
  const p={sessionId:"owner", toolCall, options:[{kind:"allow_once",optionId:"allow"}]};
  expect(claudeNativeWebFetchReview("owner",p)).toEqual({url,prompt:"Read the heading.",toolCallId:"toolu_known"});
  expect(claudeNativeWebFetchReview("other",p)).toBeUndefined();
  expect(claudeNativeWebFetchReview("owner",{...p,toolCall:{...toolCall,
    rawInput:{url,prompt:"Read this heading\u0000but hide the remainder"}}})).toBeUndefined();
  expect(claudeNativeWebFetchReview("owner",{...p,toolCall:{...toolCall,_meta:{}}})).toBeUndefined();
  expect(claudeNativeWebFetchReview("owner",{...p,toolCall:{...toolCall,status:"completed"}})).toBeUndefined();
  expect(claudeNativeWebFetchReview("owner",{...p,toolCall:{...toolCall,
    rawInput:{url,prompt:"read",headers:{Authorization:"private"}}}})).toBeUndefined();
});

it("suppresses even a resolved page body after its in-flight approval is superseded", async () => {
  const f=await fixture(true);
  try {
    (await f.egress.review(url,"old-call")).activate();
    await f.request(safetyHost,domainInfo);
    let begin!: () => void;
    type Page = Awaited<ReturnType<typeof f.readPage>>;
    let finish!: (page: Page) => void;
    const started=new Promise<void>(resolve=>{begin=resolve;});
    const delayed=new Promise<Page>(resolve=>{finish=resolve;});
    f.readPage.mockImplementationOnce(async()=>{begin();return delayed;});
    const reading=f.request(host,"/public/");
    await started;
    await f.egress.review("https://example.org/new/","new-call");
    finish({body:Buffer.from("old page must not be delivered"),contentType:"text/plain"});
    const reply=await reading;
    expect(reply).toContain("502");
    expect(reply).not.toContain("old page must not be delivered");
  } finally { await f.close(); }
});
