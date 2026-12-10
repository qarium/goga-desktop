import { lookup } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { checkServerIdentity, connect, type TLSSocket } from "node:tls";
import { promisify } from "node:util";
import { brotliDecompress, gunzip, inflate } from "node:zlib";

const maxUrl = 2048;
const maxDns = 32;
const maxHeader = 16 * 1024;
const maxEncoded = 512 * 1024;
const maxDecoded = 2 * 1024 * 1024;
const maximumMs = 15_000;
const unavailableTlds = new Set(["alt","arpa","corp","example","home","internal","invalid","lan",
  "local","localhost","localdomain","onion","test"]);
const allowedTypes = new Set(["text/html","text/markdown","text/plain"]);
const unzip = { gzip:promisify(gunzip), deflate:promisify(inflate), br:promisify(brotliDecompress) };

export type OpenCodePageAddress = { address:string; family:number };
export type OpenCodePageWire = Readonly<{
  address:string; family:4|6; hostname:string; path:string; signal:AbortSignal;
}>;
export type OpenCodePageResponse = {
  status:number; rawHeaders:readonly string[]; body:AsyncIterable<Uint8Array>; close():void;
};
type Dependencies = {
  resolve(hostname:string):Promise<readonly OpenCodePageAddress[]>;
  get(input:OpenCodePageWire):Promise<OpenCodePageResponse>;
};
type FailureCode = "invalid-url"|"dns"|"destination"|"transport"|"status"|"headers"|"content"|
  "too-large"|"timeout"|"canceled";
class OpenCodePageFailure extends Error {
  constructor(readonly code:FailureCode) { super("Public page could not be read ("+code+")."); }
}
const error = (code:FailureCode) => new OpenCodePageFailure(code);

/** Conservative URL subset. Caller separately verifies exact Exa result and user approval. */
export function canonicalOpenCodePublicPage(input:unknown, reviewedQuery = false): {hostname:string;path:string}|undefined {
  if (typeof input!=="string" || input.length>maxUrl ||
      !/^https:\/\/[a-z0-9.-]+\/[\x21-\x7e]*$/.test(input) ||
      /[#\\]/.test(input) || (!reviewedQuery && input.includes("?"))) return;
  try {
    const parsed=new URL(input);
    const path=parsed.pathname, hostname=parsed.hostname;
    const labels=hostname.split(".");
    const tld=labels.at(-1) ?? "";
    if (parsed.href!==input || isIP(hostname)!==0 || hostname.length>253 ||
        labels.length<2 || !/^(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/.test(tld) ||
        unavailableTlds.has(tld) || !labels.every(x=>/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(x)) ||
        !/^\/[A-Za-z0-9./!$&'()*+,;=:@_~%-]*$/.test(path) || path.includes("//") ||
        /%(?![89A-F][0-9A-F])/.test(path)) return;
    // Escaping ASCII is ambiguous across HTTP servers, including percent,
    // dot, slash, controls and default delimiters. Admit only valid encoded
    // non-ASCII, excluding format/control characters and non-ASCII spaces.
    if (/[\p{C}\p{Z}]/u.test(decodeURIComponent(path))) return;
    // Preserve query order, repetition and encoding byte-for-byte as reviewed.
    // Do not reserialize it via URLSearchParams or allow a hidden second
    // layer of escapes, controls, fragments, or an ambiguous empty query.
    if (input.includes("?")) {
      if (!parsed.search || !/^\?[A-Za-z0-9./?!$&'()*+,;=:@_~%\[\]-]+$/.test(parsed.search) ||
          /%(?![0-9a-f]{2})/i.test(parsed.search)) return;
      const decoded = decodeURIComponent(parsed.search);
      if (/[\p{C}\\]/u.test(decoded) || /%[0-9a-f]{2}/i.test(decoded)) return;
    }
    return { hostname, path: path + parsed.search };
  } catch {}
}

const blockedV4=new BlockList();
for(const [address,bits] of [
  ["0.0.0.0",8],["10.0.0.0",8],["100.64.0.0",10],["127.0.0.0",8],["169.254.0.0",16],
  ["172.16.0.0",12],["192.0.0.0",24],["192.0.2.0",24],["192.88.99.0",24],["192.168.0.0",16],
  ["198.18.0.0",15],["198.51.100.0",24],["203.0.113.0",24],["224.0.0.0",3],
] as const) blockedV4.addSubnet(address,bits,"ipv4");
const globalV6=new BlockList(), blockedV6=new BlockList();
globalV6.addSubnet("2000::",3,"ipv6");
for(const [address,bits] of [["2001::",23],["2001:db8::",32],["2002::",16],["3fff::",20]] as const)
  blockedV6.addSubnet(address,bits,"ipv6");

function publicAddress({address,family}:OpenCodePageAddress) {
  if(address.includes("%") || isIP(address)!==family) return false;
  return family===4 ? !blockedV4.check(address,"ipv4")
    : family===6 && globalV6.check(address,"ipv6") && !blockedV6.check(address,"ipv6");
}

function verifiedPeer(socket:TLSSocket, wire:OpenCodePageWire) {
  const peer=socket.remoteAddress;
  if(!peer || isIP(peer)!==wire.family || socket.remotePort!==443 ||
      !socket.authorized || (socket.alpnProtocol && socket.alpnProtocol!=="http/1.1")) return false;
  const pin=new BlockList();
  const family=wire.family===4?"ipv4":"ipv6";
  pin.addAddress(wire.address,family);
  return pin.check(peer,family);
}

export function makeOpenCodePageNodeTransport(dial:typeof connect=connect,
                                               opener:typeof request=request):Dependencies["get"] {
  return makePinnedHttpsGet(dial, opener, {
    accept:"text/html, text/markdown, text/plain", encoding:"gzip, br, deflate",
  });
}

function makePinnedHttpsGet(
  dial: typeof connect, opener: typeof request, media: {accept:string;encoding:string},
): Dependencies["get"] {
  return wire=>new Promise((resolve,reject)=>{
    if (wire.signal.aborted || !publicAddress(wire)) { reject(error("transport")); return; }
    // Connect directly to the numeric address. No name lookup, proxy, or
    // application bytes on this socket before peer + TLS authorization.
    const socket=dial({ host:wire.address, port:443, servername:wire.hostname,
      checkServerIdentity, rejectUnauthorized:true, ALPNProtocols:["http/1.1"], minVersion:"TLSv1.2" });
    const close=()=>socket.destroy();
    const failure=()=>{ close(); reject(error("transport")); };
    socket.once("error",failure);
    socket.once("close",()=>{wire.signal.removeEventListener("abort",failure);reject(error("transport"));});
    wire.signal.addEventListener("abort",failure,{once:true});
    socket.once("secureConnect",()=>{
      try {
        if(wire.signal.aborted || !verifiedPeer(socket,wire)) return failure();
        let handoff=false;
        const req=opener({
          protocol:"https:", hostname:wire.hostname, port:443, method:"GET", path:wire.path,
          maxHeaderSize:maxHeader, insecureHTTPParser:false, signal:wire.signal, setHost:false,
          headers:{ Host:wire.hostname, Connection:"close", "User-Agent":"Goga Desktop WebFetch",
            Accept:media.accept, "Accept-Encoding":media.encoding },
          // No agent: presence of createConnection explicitly skips Node's
          // default agent. agent:false would instead construct a new agent.
          createConnection:()=>{
            if(handoff || wire.signal.aborted) throw error("transport");
            handoff=true;
            return socket;
          },
        },res=>{
          try {
            if(!handoff || res.socket!==socket || !verifiedPeer(socket,wire)) return failure();
            resolve({status:res.statusCode ?? 0,rawHeaders:res.rawHeaders,body:res,close});
          } catch { failure(); }
        });
        req.once("error",failure);
        req.once("information",failure);
        req.once("upgrade",(_,upgraded)=>{upgraded.destroy();failure();});
        req.end();
      } catch { failure(); }
    });
  });
}

function abortable<T>(operation:Promise<T>,signal:AbortSignal,onAbandoned?:(value:T)=>void) {
  return new Promise<T>((resolve,reject)=>{
    const quit=()=>{signal.removeEventListener("abort",quit);reject(signal.reason);};
    if(signal.aborted) quit(); else signal.addEventListener("abort",quit,{once:true});
    void operation.then(value=>{
      signal.removeEventListener("abort",quit);
      if(signal.aborted) { try { onAbandoned?.(value); } catch {} } else resolve(value);
    },cause=>{signal.removeEventListener("abort",quit);reject(cause);});
  });
}

function getHeaders(raw:readonly string[]) {
  if(raw.length%2!==0 || raw.length>256) throw error("headers");
  const selected=new Map<string,string>();
  const tracked=new Set(["content-type","content-length","content-encoding","transfer-encoding","content-range"]);
  let headerBytes=0;
  for(let i=0;i<raw.length;i+=2){
    headerBytes+=Buffer.byteLength(raw[i])+Buffer.byteLength(raw[i+1])+4;
    if(headerBytes>maxHeader) throw error("headers");
    const name=raw[i].toLowerCase();
    if(!tracked.has(name)) continue;
    if(selected.has(name)) throw error("headers");
    selected.set(name,raw[i+1].trim().toLowerCase());
  }
  if(selected.has("content-range")) throw error("headers");
  const parsed=/^([a-z]+\/[a-z]+)(?:\s*;\s*charset\s*=\s*(utf-8|us-ascii|"utf-8"|"us-ascii"))?$/
    .exec(selected.get("content-type") ?? "");
  if(!parsed || !allowedTypes.has(parsed[1])) throw error("headers");
  const transfer=selected.get("transfer-encoding");
  const value=selected.get("content-length");
  if(transfer!==undefined && (transfer!=="chunked" || value!==undefined)) throw error("headers");
  const length=value===undefined?undefined:Number(value);
  if(value!==undefined && !/^(0|[1-9][0-9]*)$/.test(value)) throw error("headers");
  if(length!==undefined && (!Number.isSafeInteger(length) || length>maxEncoded)) throw error("too-large");
  const encoding=selected.get("content-encoding") ?? "identity";
  if(encoding!=="identity" && !Object.hasOwn(unzip,encoding)) throw error("headers");
  return {contentType:parsed[1]+"; charset=utf-8",ascii:parsed[2]?.includes("ascii"),length,
    encoding:encoding as "identity"|keyof typeof unzip};
}

async function readEncoded(body:AsyncIterable<Uint8Array>,claimed:number|undefined,capacity=maxEncoded) {
  let size=0;
  // Fixed chunk storage avoids imposing an arbitrary chunk-count limit while
  // ensuring tiny chunks cannot amplify memory via backing ArrayBuffers.
  const buffer=Buffer.allocUnsafe(claimed ?? capacity);
  for await(const chunk of body) {
    if (!(chunk instanceof Uint8Array)) throw error("content");
    if (size+chunk.byteLength>capacity) throw error("too-large");
    if (size+chunk.byteLength>buffer.byteLength) throw error("headers");
    buffer.set(chunk,size);
    size+=chunk.byteLength;
  }
  if(claimed!==undefined && size!==claimed) throw error("headers");
  return buffer.subarray(0,size);
}

/**
 * Dependencies are trusted host composition/test seams, never guest inputs.
 * Result contains only sanitized type and bounded UTF-8 body, never headers
 * or cookies. This helper never follows redirects or retries.
 */
export function createOpenCodePublicPageFetcher(deps:Dependencies={
  resolve:hostname=>lookup(hostname,{all:true,verbatim:true}),
  get:makeOpenCodePageNodeTransport(),
}) {
  return async (exactApprovedUrl:unknown, options:{signal?:AbortSignal; reviewedQuery?:boolean}={})=>{
    const page=canonicalOpenCodePublicPage(exactApprovedUrl,options.reviewedQuery === true);
    if(!page) throw error("invalid-url");
    const timeout=AbortSignal.timeout(maximumMs);
    const signal=options.signal?AbortSignal.any([options.signal,timeout]):timeout;
    const checkAbort=()=>{ if(signal.aborted) throw error(options.signal?.aborted?"canceled":"timeout"); };
    checkAbort();
    let candidates:readonly OpenCodePageAddress[];
    try { candidates=await abortable(deps.resolve(page.hostname),signal); }
    catch { checkAbort();throw error("dns"); }
    checkAbort();
    if(!Array.isArray(candidates) || candidates.length===0 || candidates.length>maxDns ||
        !candidates.every(x=>x && publicAddress(x))) throw error("destination");
    const {address,family}=candidates[0] as OpenCodePageAddress & {family:4|6};
    let reply:OpenCodePageResponse;
    try {
      reply=await abortable(deps.get({...page,address,family,signal}),signal,value=>value.close());
    } catch { checkAbort();throw error("transport"); }
    try {
      checkAbort();
      if(reply.status!==200) throw error("status");
      const headers=getHeaders(reply.rawHeaders);
      const encoded=await abortable(readEncoded(reply.body,headers.length),signal);
      let decoded:Buffer;
      try {
        decoded=headers.encoding==="identity"?encoded:await abortable(
          unzip[headers.encoding](encoded,{maxOutputLength:maxDecoded}),signal);
      } catch (failure) {
        checkAbort();
        if((failure as NodeJS.ErrnoException)?.code==="ERR_BUFFER_TOO_LARGE") throw error("too-large");
        throw error("content");
      }
      try {
        if(!decoded.length || (headers.ascii && decoded.some(byte=>byte>127)) ||
            /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(new TextDecoder("utf-8",{fatal:true}).decode(decoded)))
          throw error("content");
      } catch { throw error("content"); }
      checkAbort();
      return { body:decoded, contentType:headers.contentType };
    } catch (failure) {
      checkAbort();
      if(failure instanceof OpenCodePageFailure) throw failure;
      throw error("transport");
    } finally { try { reply.close(); } catch {} }
  };
}

export const fetchOpenCodePublicPage=createOpenCodePublicPageFetcher();

const claudeSafetyHost = "api.anthropic.com";
const safetyBodyLimit = 8 * 1024;

/** This is not a general JSON reader or a new network boundary. Only the
 * canonical hostname of the page under review goes into the fixed URL,
 * through the same pinned public DNS/TLS GET as the text reader. */
export function createClaudeWebFetchDomainCheck(dependencies: Dependencies = {
  resolve: hostname => lookup(hostname,{all:true,verbatim:true}),
  get: makePinnedHttpsGet(connect, request, {accept:"application/json",encoding:"identity"}),
}) {
  return async (hostname: string, parent: AbortSignal): Promise<boolean> => {
    if (typeof hostname !== "string" ||
        canonicalOpenCodePublicPage("https://"+hostname+"/")?.hostname !== hostname)
      throw error("invalid-url");
    const path = "/api/web/domain_info?domain=" + encodeURIComponent(hostname);
    const signal = AbortSignal.any([parent,AbortSignal.timeout(maximumMs)]);
    signal.throwIfAborted();
    const candidates = await abortable(dependencies.resolve(claudeSafetyHost),signal);
    signal.throwIfAborted();
    if (!Array.isArray(candidates) || !candidates.length || candidates.length > maxDns ||
        !candidates.every(row=>row && publicAddress(row))) throw error("destination");
    const {address,family}=candidates[0] as OpenCodePageAddress & {family:4|6};
    const reply=await abortable(dependencies.get({address,family,hostname:claudeSafetyHost,path,signal}),
      signal,value=>value.close());
    try {
      signal.throwIfAborted();
      if (reply.status !== 200 || reply.rawHeaders.length % 2 || reply.rawHeaders.length > 256)
        throw error("status");
      const headers = new Map<string,string>();
      let bytes = 0;
      for (let i=0;i<reply.rawHeaders.length;i+=2) {
        const key=reply.rawHeaders[i].toLowerCase(), value=reply.rawHeaders[i+1].trim().toLowerCase();
        bytes += Buffer.byteLength(key) + Buffer.byteLength(value) + 4;
        if (bytes > maxHeader) throw error("headers");
        if (!["content-type","content-encoding","content-range"].includes(key)) continue;
        if (headers.has(key)) throw error("headers");
        headers.set(key,value);
      }
      if (!/^application\/json(?:;\s*charset\s*=\s*"?utf-8"?)?$/.test(headers.get("content-type") ?? "") ||
          (headers.get("content-encoding") ?? "identity") !== "identity" || headers.has("content-range"))
        throw error("headers");
      const body = await abortable(readEncoded(reply.body,undefined,safetyBodyLimit),signal);
      const parsed: unknown = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(body));
      signal.throwIfAborted();
      if (!parsed || typeof parsed !== "object" || !("can_fetch" in parsed) ||
          typeof parsed.can_fetch !== "boolean") throw error("content");
      return parsed.can_fetch;
    } finally { try { reply.close(); } catch {} }
  };
}
