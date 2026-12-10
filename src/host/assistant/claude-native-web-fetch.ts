import { createExactHttpsEgress, type ExactHttpsRoute, type OpenCodePage } from "./opencode-page-egress";
import { claudeAcpToolNameKey } from "./private-stream";
import { canonicalOpenCodePublicPage, createClaudeWebFetchDomainCheck, fetchOpenCodePublicPage } from "./opencode-public-page";

const safetyHost = "api.anthropic.com";
const unavailable = () => Error("Claude approved WebFetch unavailable");
const pageContent = /^(text\/(?:html|plain|markdown)|application\/xhtml\+xml)(?:;\s*charset=utf-8)?$/i;

type Leaf = {cert: Buffer; key: Buffer};
type Pending = {abort: AbortController; active: boolean; routes: readonly ExactHttpsRoute[]};

function record(value: unknown) {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string,unknown> : undefined;
}
function approvedToolId(value: unknown): value is string {
  return typeof value === "string" && /^[\w.-]{1,256}$/.test(value);
}

/** This candidate is for the existing permission card; it grants nothing.
 * Only the name seen and preserved by the private ACP adapter is trusted. */
export function claudeNativeWebFetchReview(expectedSessionId: string, input: unknown) {
  const permission=record(input), call=record(permission?.toolCall), source=record(call?._meta);
  const raw=record(call?.rawInput);
  if (!expectedSessionId || permission?.sessionId !== expectedSessionId || call?.status !== "pending" ||
      call.kind !== "fetch" || source?.[claudeAcpToolNameKey] !== "WebFetch" ||
      !approvedToolId(call.toolCallId) || !raw || Object.keys(raw).some(key => key !== "url" && key !== "prompt") ||
      typeof raw.url !== "string" || !canonicalOpenCodePublicPage(raw.url,true) ||
      typeof raw.prompt !== "string" || !raw.prompt.trim() ||
      /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\p{Cf}]/u.test(raw.prompt))
    return;
  return {url:raw.url,prompt:raw.prompt,toolCallId:call.toolCallId};
}


/** One reviewed stock invocation on an existing exact HTTPS listener.
 * Main supplies the pinned TLS leaf and host GETs, not the tool or renderer.
 * Never pass the native client's request headers or decrypted body upstream.
 * The caller must isolate this port and its temporary trust from shell tools. */
export function createClaudeNativeWebFetchEgress(options: {
  signal: AbortSignal;
  leaf(hostname: string): Promise<Leaf>;
  checkDomain?(hostname: string, signal: AbortSignal): Promise<boolean>;
  readPage?(url: string, signal: AbortSignal): Promise<OpenCodePage>;
  served?(record: {url:string;toolCallId:string;page:OpenCodePage}): void;
}) {
  const checkDomain = options.checkDomain ?? createClaudeWebFetchDomainCheck();
  const readPage = options.readPage ?? ((url,signal) => fetchOpenCodePublicPage(url,{signal,reviewedQuery:true}));
  let pending: Pending | undefined;
  let closed = false;
  const seen = new Set<string>();
  // The pinned worker caches positive checks by hostname. Reuse only our own
  // observed positive check within this listener, never another page grant.
  const verifiedDomains = new Set<string>();
  const available = (one: Pending) => pending === one && one.active && !one.abort.signal.aborted &&
    !closed && !options.signal.aborted;
  const egress = createExactHttpsEgress({
    signal: options.signal,
    routes: authority => pending && available(pending)
      ? pending.routes.filter(route => authority === route.target.hostname + ":443") : [],
  });
  return {
    port: egress.port,
    close() {
      closed = true;
      pending?.abort.abort();
      return egress.close();
    },
    async review(url: string, toolCallId: string) {
      const canonical = canonicalOpenCodePublicPage(url,true);
      if (!canonical || !approvedToolId(toolCallId) || seen.has(toolCallId) ||
          closed || options.signal.aborted)
        throw unavailable();
      seen.add(toolCallId);
      // A later pending review can never reuse or reactivate the old URL.
      pending?.abort.abort();
      const one: Pending = {abort:new AbortController(), active:false, routes:[]};
      pending = one;
      const page = new URL(url);
      const safety = new URL("https://" + safetyHost + "/api/web/domain_info?domain=" +
        encodeURIComponent(canonical.hostname));
      const [pageLeaf, checkLeaf] = await Promise.all([
        options.leaf(page.hostname), options.leaf(safety.hostname),
      ]).catch(() => { one.abort.abort(); throw unavailable(); });
      if (closed || options.signal.aborted || pending !== one || one.abort.signal.aborted) throw unavailable();
      let checked = false, passed = verifiedDomains.has(canonical.hostname), read = false;
      one.routes = [{
        target:safety, ...checkLeaf,
        current: () => available(one),
        available: () => available(one) && !checked,
        consume() {
          if (!available(one) || checked) return false;
          checked = true;
          passed = false;
          verifiedDomains.delete(canonical.hostname);
          return true;
        },
        async read(signal) {
          const ok = await checkDomain(canonical.hostname,AbortSignal.any([signal,one.abort.signal]));
          if (signal.aborted || !available(one) || typeof ok !== "boolean") throw unavailable();
          passed = ok;
          if (ok) verifiedDomains.add(canonical.hostname);
          return { body:Buffer.from(JSON.stringify({can_fetch:ok})), contentType:"application/json" };
        },
        acceptContentType: value => value === "application/json",
      },{
        target:page, ...pageLeaf,
        current: () => available(one),
        available: () => available(one) && passed && !read,
        consume() {
          if (!available(one) || !passed || read) return false;
          read = true;
          return true;
        },
        read: signal => readPage(url,AbortSignal.any([signal,one.abort.signal])),
        delivered: page => options.served?.({url,toolCallId,page}),
        acceptContentType: value => pageContent.test(value),
      }];
      return {
        activate() {
          if (one.active || one.abort.signal.aborted || pending !== one || closed || options.signal.aborted)
            throw unavailable();
          one.active = true;
        },
        cancel() { one.abort.abort(); },
      };
    },
  };
}
