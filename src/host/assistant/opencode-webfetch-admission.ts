import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { canonicalOpenCodePublicPage } from "./opencode-public-page";

const maxSourceBytes = 128 * 1024;
const maxResults = 8;
const grantMs = 30_000;
const decoder = new TextDecoder("utf-8", { fatal: true });
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;

function canonical(value: unknown) {
  return typeof value === "string" && canonicalOpenCodePublicPage(value) ? value : undefined;
}

type Reply = { status: number; contentType: string; body: Uint8Array };
type Request = {
  method: string;
  connectAuthority: string;
  tlsServerName: string;
  hostHeader: string;
  requestTarget: string;
  bodyLength: number;
};
type Entry = {
  turn: object;
  urls: Set<string>;
  used: Set<string>;
  approval?: { token: symbol; url: string; issuedAt: number };
};

function unpack(reply: Reply) {
  if (reply.status !== 200 || !(reply.body instanceof Uint8Array) ||
      !reply.body.byteLength || reply.body.byteLength > maxSourceBytes)
    return;
  try {
    const body = decoder.decode(reply.body);
    const type = reply.contentType.split(";", 1)[0].trim().toLowerCase();
    let packet: Record<string, unknown> | undefined;
    if (type === "application/json") {
      packet = record(JSON.parse(body));
    } else if (type === "text/event-stream") {
      for (const event of body.replace(/\r\n?/g, "\n").split("\n\n")) {
        const data = event.split("\n").filter(row => row.startsWith("data:"))
          .map(row => row.slice(5).replace(/^ /, "")).join("\n");
        if (!data) continue;
        const row = record(JSON.parse(data));
        if (row?.id !== 1) continue;
        if (packet) return;
        packet = row;
      }
    }
    if (!packet || packet.jsonrpc !== "2.0" || packet.id !== 1 || Object.hasOwn(packet,"error"))
      return;
    const result = record(packet.result);
    if (!result || (result.isError !== undefined && result.isError !== false) ||
        !Array.isArray(result.content))
      return;
    // The pinned OpenCode provider consumes the first nonempty text part.
    for (const row of result.content) {
      const part = record(row);
      if (part?.type === "text" && typeof part.text === "string" && part.text)
        return part.text.replace(/\r\n?/g, "\n");
    }
  } catch {
    // Do not log raw provider contents or parser errors.
  }
}

/**
 * One-turn authorization for an explicitly reviewed public document from an
 * actual approved Exa wire response. Not an HTTP client or a proxy.
 *
 * The trusted Router alone supplies worker/turn objects, calls recordExaReply
 * only after ExaWireAdmission consumed the search grant and bounded the real
 * provider response, shows candidate() text, and calls issue() only after the
 * host final scope check. Never call recordExaReply with agent claims or URLs
 * extracted from a model transcript. Keep the no-network worker boundary.
 */
export class OpenCodeWebFetchAdmission {
  readonly #pages?: Set<string>;
  readonly #entries = new WeakMap<object, Entry>();
  readonly #retired = new WeakSet<object>();

  constructor(knownPages?: readonly string[], private readonly now = () => performance.now()) {
    if (knownPages) {
      if (!knownPages.length || knownPages.length > maxResults || knownPages.some(url => canonical(url) !== url))
        throw Error("Invalid curated OpenCode WebFetch destinations");
      this.#pages = new Set(knownPages);
    }
  }

  recordExaReply(worker: object, turn: object, reply: Reply): string[] {
    if (this.#retired.has(turn)) return [];
    const text = unpack(reply);
    if (!text) return [];
    let entry = this.#entries.get(worker);
    if (!entry || entry.turn !== turn) {
      if (entry) this.#retired.add(entry.turn);
      entry = { turn, urls:new Set(), used:new Set() };
      this.#entries.set(worker,entry);
    }
    const recognized:string[]=[];
    for (const section of text.replace(/^(?:Note: [^\n]+\n)+\n*/, "").split("\n\n---\n\n").slice(0, maxResults)) {
      // Metadata starts the provider's result record; ignore a URL-looking
      // line in an ordinary snippet. Provenance is not trust. Every URL
      // still needs manual review and the public DNS/TLS validation.
      const url = canonical(section.match(/^Title: [^\n]+\nURL: (\S+)(?:\n|$)/)?.[1]);
      if (!url || (this.#pages && !this.#pages.has(url)) || recognized.includes(url)) continue;
      entry.urls.add(url);
      recognized.push(url);
    }
    return recognized;
  }

  candidate(worker:object, turn:object, expectedSessionId:string, request:RequestPermissionRequest) {
    const entry=this.#entries.get(worker);
    const call=request.toolCall;
    const raw=record(call.rawInput);
    if (!entry || entry.turn!==turn || request.sessionId!==expectedSessionId ||
        call.kind!=="fetch" || !raw || Object.keys(raw).some(key => !["url","format","timeout"].includes(key)) ||
        (raw.format!==undefined && raw.format!=="markdown") ||
        (raw.timeout!==undefined && (typeof raw.timeout!=="number" ||
          !Number.isInteger(raw.timeout) || raw.timeout<1 || raw.timeout>30)))
      return;
    const url=canonical(raw.url);
    return url && call.title===url && entry.urls.has(url) && !entry.used.has(url)
      ? url : undefined;
  }

  issue(worker:object, turn:object, url:string):symbol|undefined {
    const entry=this.#entries.get(worker);
    const issuedAt=this.now();
    if (!entry || entry.turn!==turn || !entry.urls.has(url) || entry.used.has(url) ||
        !Number.isFinite(issuedAt))
      return;
    if (entry.approval && issuedAt>=entry.approval.issuedAt && issuedAt-entry.approval.issuedAt<grantMs)
      return;
    const token=Symbol();
    entry.approval={ token,url,issuedAt };
    return token;
  }

  consume(worker:object, turn:object, token:symbol|undefined, request:Request) {
    const entry=this.#entries.get(worker), active=entry?.approval;
    if (!entry || entry.turn!==turn || !active || active.token!==token) return;
    const age=this.now()-active.issuedAt;
    if (!Number.isFinite(age) || age<0 || age>=grantMs) {
      delete entry.approval;
      return;
    }
    const pinned=new URL(active.url), authority=pinned.hostname+":443";
    if (request.method!=="GET" || request.connectAuthority!==authority ||
        request.tlsServerName!==pinned.hostname ||
        (request.hostHeader!==pinned.hostname && request.hostHeader!==authority) ||
        request.requestTarget!==pinned.pathname + pinned.search || request.bodyLength!==0)
      return;

    // Fully consume before upstream I/O: no redirects, retry, cookie or guest
    // request headers may reuse any issued capability.
    delete entry.approval;
    entry.used.add(active.url);
    return {
      method:"GET" as const, url:active.url, redirect:"error" as const, credentials:"omit" as const,
      headers: { Accept:"text/markdown, text/plain, text/html", "Accept-Encoding":"identity" },
    };
  }

  revoke(worker:object, turn:object) {
    // Caller must revoke every finished turn, including a turn whose first
    // search is still in flight and has never installed an entry.
    this.#retired.add(turn);
    if (this.#entries.get(worker)?.turn===turn) this.#entries.delete(worker);
  }
}
