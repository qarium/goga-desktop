import { EventEmitter } from "node:events";
import type { IncomingMessage } from "node:http";
import type { RequestOptions } from "node:https";
import type { connect } from "node:tls";
import type {request as httpsRequest} from "node:https";
import { describe, expect, test, vi } from "vitest";
import { brotliCompressSync, deflateSync, gzipSync } from "node:zlib";
import { canonicalOpenCodePublicPage, createOpenCodePublicPageFetcher, makeOpenCodePageNodeTransport, type OpenCodePageResponse,
  type OpenCodePageWire } from "../src/host/assistant/opencode-public-page";

const page = "https://docs.example.org/reference/a.html";
const publicAddress = {address:"93.184.216.34", family:4};
const text = Buffer.from("<h1>Rubric</h1>");
function response(status:number, headers:string[], ...chunks:Uint8Array[]):OpenCodePageResponse {
  return {status, rawHeaders:headers, close:vi.fn(), body:(async function*(){yield* chunks;})()};
}
function fixture(reply=response(200,["Content-Type","text/html; charset=utf-8"],text),
                 answer:readonly {address:string;family:number}[]=[publicAddress]) {
  const dns=vi.fn(async (host:string)=>{expect(host).toBe("docs.example.org");return answer;});
  const get=vi.fn(async (_:OpenCodePageWire)=>reply);
  return {dns,get,reply,fetch:createOpenCodePublicPageFetcher({resolve:dns, get})};
}

test("hands only the exact hostname, origin-form path and selected public address to the pinned transport",async()=>{
  const {fetch,dns,get,reply}=fixture();
  const result=await fetch(page);
  expect(dns).toHaveBeenCalledExactlyOnceWith("docs.example.org");
  expect(get).toHaveBeenCalledExactlyOnceWith({
    hostname:"docs.example.org", address:publicAddress.address, family:4,
    path:"/reference/a.html", signal:expect.any(AbortSignal),
  });
  expect(result).toEqual({contentType:"text/html; charset=utf-8",body:text});
  expect(reply.close).toHaveBeenCalledOnce();
});

test("passes only the exact explicitly reviewed query, pinned to the public host",async()=>{
  const {fetch,dns,get}=fixture();
  const url=page+"?ref=one%20two&lang=ru&lang=en";
  for (const suffix of ["?", "?v=%0d%0a", "?v=%00", "?v=%ff", "?v=%2", "?v=%252f", "?v=x#fragment"]) {
    await expect(fetch(page+suffix,{reviewedQuery:true})).rejects.toMatchObject({code:"invalid-url"});
  }
  expect(dns).not.toHaveBeenCalled();
  expect(get).not.toHaveBeenCalled();
  await fetch(url,{reviewedQuery:true});
  expect(get).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({hostname:"docs.example.org",address:publicAddress.address,
    path:"/reference/a.html?ref=one%20two&lang=ru&lang=en"}));
});

describe("only unambiguous canonical public HTTPS URLs",()=>{
  for (const input of [" https://docs.example.org/a", "https://docs.example.org", "https://DOCS.example.org/",
    "http://docs.example.org/a", "https://docs.example.org:443/a", "https://docs.example.org:8443/a",
    "https://docs.example.org./a", "https://u:p@docs.example.org/a", "https://@docs.example.org/a",
    "https://docs.example.org/a#fragment", "https://docs.example.org/a?q=local",
    "https://docs.example.org//some/path", "https://docs.example.org/a/../b",
    "https://docs.example.org/%2e%2e/", "https://docs.example.org/a%252Fb",
    "https://docs.example.org/a%2Fb", "https://docs.example.org/a%0Ab",
    "https://docs.example.org/a%41", "https://docs.example.org/a%zz", "https://docs.example.org/a\\b",
    "https://docs.example.org/🤓", "https://127.1/a", "https://[::1]/a", "https://0x7f000001/a",
    "https://2130706433/a", "https://foo.local/a", "https://printer/a", "https://bar.home.arpa/a",
    "https://metadata.google.internal/a", "https://foo.onion/a"]) {
    test(input,async()=>{
      const {fetch,dns,get} = fixture();
      expect(canonicalOpenCodePublicPage(input)).toBeUndefined();
      await expect(fetch(input)).rejects.toMatchObject({code:"invalid-url"});
      expect(dns).not.toHaveBeenCalled();
      expect(get).not.toHaveBeenCalled();
    });
  }
  test("does support a valid percent-encoded UTF-8 path and noninternal ordinary DN",()=>{
    expect(canonicalOpenCodePublicPage("https://academy.foo-bar.io/intro-%C3%BC.html"))
      .toEqual({hostname:"academy.foo-bar.io",path:"/intro-%C3%BC.html"});
  });
});

test("checks every DNS answer, refuses local/special/mapped/mismatched IPs, and uses one approved address",async()=>{
  for(const address of ["127.0.0.1","10.9.0.1","169.254.169.254","100.64.0.10","0.0.0.0","192.0.2.5",
    "198.18.0.1","224.0.0.1","::1","::ffff:93.184.216.34","64:ff9b::a00:1","fd00::2","fe80::1%utun0",
    "2001:db8::100","3fff::1"]) {
    const {fetch,get}=fixture(undefined,[publicAddress,{address,family:address.includes(":")?6:4}]);
    await expect(fetch(page)).rejects.toMatchObject({code:"destination"});
    expect(get).not.toHaveBeenCalled();
  }
  for(const records of [[],[{address:publicAddress.address,family:6}],
    new Array(33).fill(publicAddress)]) {
    const {fetch,get}=fixture(undefined,records);
    await expect(fetch(page)).rejects.toMatchObject({code:"destination"});
    expect(get).not.toHaveBeenCalled();
  }
  const first={address:"2606:4700:4700::1111",family:6};
  const {fetch,get}=fixture(undefined,[first,publicAddress]);
  await fetch(page);
  expect(get).toHaveBeenCalledExactlyOnceWith(expect.objectContaining(first));
});

test("one GET only; redirects, partial/non-HTML replies, framing conflicts, oversized body and corrupt text are rejected", async()=>{
  const plain=["Content-Type","text/plain"];
  for(const [r,code] of [
    [response(302,["Location","https://127.0.0.1/"]), "status"],
    [response(403,["cf-mitigated","challenge"]), "status"],
    [response(206,plain,text), "status"],
    [response(200,["Content-Range","bytes 0-1/10",...plain],text), "headers"],
    [response(200,["Content-Type","application/pdf"],text), "headers"],
    [response(200,[...plain,"content-TYPE","text/html"],text), "headers"],
    [response(200,["Content-Type","text/markdown; charset=latin1"],text), "headers"],
    [response(200,[...plain,"Transfer-Encoding","gzip, chunked"],text), "headers"],
    [response(200,[...plain,"Transfer-Encoding","chunked","Content-Length","1"],text), "headers"],
    [response(200,[...plain,"Content-Length","10"],text), "headers"],
    [response(200,[...plain,"Content-Length","99999999"]), "too-large"],
    [response(200,plain,Buffer.alloc(800_000)), "too-large"],
    [response(200,plain,Buffer.of(0xff,0x80)), "content"],
    [response(200,plain,Buffer.of(0x41,0,0x42)), "content"],
  ] as const) {
    const {fetch,get}=fixture(r);
    await expect(fetch(page)).rejects.toMatchObject({code});
    expect(get).toHaveBeenCalledOnce();
    expect(r.close).toHaveBeenCalledOnce();
  }
});

test("bounded identity/gzip/deflate/br decoding, only sanitized type re-exported",async()=>{
  for(const [encoding,buf] of [["gzip",gzipSync(text)],["br",brotliCompressSync(text)],
    ["deflate",deflateSync(text)],["identity",text]] as const) {
    const {fetch}=fixture(response(200,["Content-Type","text/markdown; charset=UTF-8",
      "Content-Encoding",encoding,"Content-Length",String(buf.byteLength),"Set-Cookie","secret=test",
      "Location","https://127.0.0.1/","CF-Mitigated","challenge"],buf.subarray(0,3),buf.subarray(3)));
    expect(await fetch(page)).toEqual({contentType:"text/markdown; charset=utf-8",body:text});
  }
  const nearLimit=Buffer.alloc(3_000_000,0x61);
  for(const [code,encoding,buf] of [["too-large","gzip",gzipSync(nearLimit)],
    ["too-large","br",brotliCompressSync(nearLimit)],["too-large","deflate",deflateSync(nearLimit)],
    ["headers","gzip, br",text],["headers","unknown",text],["content","gzip",text]] as const) {
    const {fetch}=fixture(response(200,["Content-Type","text/plain","Content-Encoding",encoding],buf));
    await expect(fetch(page)).rejects.toMatchObject({code});
  }
});

test("redacts errors, closes mid-body on cancellation, no socket after DNS cancellation",async()=>{
  const controller=new AbortController();
  let resolveDns!:(value:typeof publicAddress[])=>void;
  const dns=vi.fn(()=>new Promise<typeof publicAddress[]>(r=>{resolveDns=r;}));
  const get=vi.fn(async (_:OpenCodePageWire)=>response(200,["Content-Type","text/plain"],text));
  const fetch=createOpenCodePublicPageFetcher({resolve:dns,get});
  const pending=fetch(page,{signal:controller.signal});
  controller.abort(Error("PRIVATE-TEXT"));
  await expect(pending).rejects.toMatchObject({code:"canceled",message:expect.not.stringContaining("PRIVATE-TEXT")});
  resolveDns([publicAddress]);
  await Promise.resolve();
  expect(get).not.toHaveBeenCalled();

  const reading=new AbortController();
  const r=response(200,["Content-Type","text/plain"],text);
  r.body=(async function*(){reading.abort();yield text;})();
  await expect(fixture(r).fetch(page,{signal:reading.signal})).rejects.toMatchObject({code:"canceled"});
  expect(r.close).toHaveBeenCalledOnce();
  const broken=createOpenCodePublicPageFetcher({resolve:async()=>[publicAddress],get:async()=>{
    throw Error("PRIVATE-TEXT");
  }});
  await expect(broken(page)).rejects.toMatchObject({code:"transport",message:expect.not.stringContaining("PRIVATE-TEXT")});
});

function nativeWire() {
  let headers: RequestOptions|undefined, complete:((incoming:IncomingMessage)=>void)|undefined;
  const socket=Object.assign(new EventEmitter(),{
    remoteAddress:publicAddress.address,remotePort:443,authorized:true,alpnProtocol:"http/1.1",
    destroy:vi.fn(),
  });
  const client=Object.assign(new EventEmitter(),{end:vi.fn()});
  const dial=vi.fn(()=>socket);
  const request=vi.fn((wire:RequestOptions,cb:(incoming:IncomingMessage)=>void)=>{
    headers=wire;complete=cb;
    expect(wire.createConnection!({} as never,()=>{})).toBe(socket);
    return client;
  });
  const transport=makeOpenCodePageNodeTransport(dial as unknown as typeof connect,
    request as unknown as typeof httpsRequest);
  const start=(signal=new AbortController().signal)=>transport({hostname:"docs.example.org",
    address:publicAddress.address,family:4,path:"/reference/a.html",signal});
  const metadata=()=>headers;
  const finish=(r?:object)=>complete!({socket,statusCode:200,rawHeaders:["Content-Type","text/html"],
    ...r} as unknown as IncomingMessage);
  return {socket,client,dial,request,start,finish,metadata};
}

test("real adapter construction hands preverified TLS socket to exactly one request; emits no HTTP bytes before secure peer",async()=>{
  const {socket,dial,request,client,start,finish,metadata}=nativeWire();
  const pending=start();
  expect(request).not.toHaveBeenCalled();
  expect(dial).toHaveBeenCalledExactlyOnceWith({
    host:publicAddress.address,port:443,servername:"docs.example.org", minVersion:"TLSv1.2",
    ALPNProtocols:["http/1.1"], rejectUnauthorized:true,checkServerIdentity:expect.any(Function),
  });
  socket.emit("secureConnect");
  expect(request).toHaveBeenCalledOnce();
  expect(client.end).toHaveBeenCalledOnce();
  expect(metadata()).toMatchObject({
    hostname:"docs.example.org",port:443,protocol:"https:",method:"GET",
    path:"/reference/a.html",maxHeaderSize:16*1024,setHost:false,
    headers:{Host:"docs.example.org",Connection:"close","User-Agent":"Goga Desktop WebFetch",
      Accept:"text/html, text/markdown, text/plain","Accept-Encoding":"gzip, br, deflate"},
  });
  for(const property of ["agent","auth","proxy","socketPath","lookup"])
    expect(Object.hasOwn(metadata()!,property)).toBe(false);
  expect(Object.keys(metadata()!.headers!).sort()).toEqual(["Accept","Accept-Encoding","Connection","Host","User-Agent"].sort());
  finish();
  const reply=await pending;
  expect(reply.status).toBe(200);
  reply.close();
  expect(socket.destroy).toHaveBeenCalledOnce();
});

test("never emits HTTP when secure peer/cert/port/ALPN mismatch; cancels during TLS; rejects a different response socket",async()=>{
  for(const changes of [{remoteAddress:"93.184.216.35"},{authorized:false},{remotePort:80},
    {alpnProtocol:"h2"},{remoteAddress:"127.0.0.1"}]){
    const {socket,request,start}=nativeWire();
    const pending=start();
    Object.assign(socket,changes);
    socket.emit("secureConnect");
    await expect(pending).rejects.toMatchObject({code:"transport"});
    expect(socket.destroy).toHaveBeenCalledOnce();
    expect(request).not.toHaveBeenCalled();
  }
  const controller=new AbortController();
  const {socket,start,request}=nativeWire();
  const pending=start(controller.signal);
  controller.abort();
  await expect(pending).rejects.toMatchObject({code:"transport"});
  expect(socket.destroy).toHaveBeenCalledOnce();
  expect(request).not.toHaveBeenCalled();

  const alternate=nativeWire(), unstable=alternate.start();
  alternate.socket.emit("secureConnect");
  alternate.finish({socket:{}});
  await expect(unstable).rejects.toMatchObject({code:"transport"});
  expect(alternate.socket.destroy).toHaveBeenCalledOnce();
});
