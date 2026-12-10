import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { ExaWireAdmission, prepareOpenCodeExaApproval } from "./exa-wire-admission";
import type { OpenCodePage } from "./opencode-page-egress";
import type { OpenCodeSdkFetch } from "./opencode-sdk-transport";
import { OpenCodeWebFetchAdmission, type OpenCodeWebFetchSource } from "./opencode-webfetch-admission";
import { assistantWebInputProtected } from "./assistant-web-scope";
import { hasAssistantSecret, maskAssistantSecrets } from "./env-secret-values";

export const openCodeSdkModelEndpoint = "https://model.goga.invalid/v1/responses";
const chatEndpoint = "https://model.goga.invalid/v1/chat/completions";
const exaEndpoint = "https://mcp.exa.ai/mcp";
const json = /^application\/json(?:; ?charset=utf-8)?$/i;
const maxExaResponse = 128 * 1024;
const maxPage = 384 * 1024;

async function boundedResponse(response: Response, max: number) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const item = await reader.read();
      if (item.done) return Buffer.concat(chunks, size);
      size += item.value.byteLength;
      if (size > max) throw Error("Response exceeded native adapter limit");
      chunks.push(item.value);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
}

/** Validate before relay dispatch. Stock tool results may contain arbitrary
 * file content, so work on decoded strings, not encoded JSON bytes. */
function protectModelBody(body: string, secrets: readonly string[]) {
  try {
    const input: unknown = JSON.parse(body);
    if (!input || typeof input !== "object" || Array.isArray(input)) return;
    if (!secrets.length) return body;
    // Tool outputs may themselves be JSON strings. Treat the escaped form
    // of a known value as the same input, not as a second kind of credential.
    const literals = secrets.flatMap(secret => [secret, JSON.stringify(secret).slice(1, -1)]);
    // Re-encode even if no value changed: duplicate JSON keys in the original
    // body must not reintroduce discarded values.
    return JSON.stringify(input, (key, value: unknown) => {
      // A key cannot be rewritten safely: it can be part of the model wire
      // schema or collide with another argument/property.
      if (hasAssistantSecret(key, literals)) throw Error("Model request unavailable");
      return typeof value === "string" ? maskAssistantSecrets(value, literals) : value;
    });
  } catch {
    // Do not forward raw parse exceptions: they can contain source snippets.
    return;
  }
}

/** The SDK fetch hook has no authority to open a URL itself. Only this Main
 * module holds the exact provider functions and one-shot per-turn grants. */
export function createOpenCodeSdkEgress(options: {
  sessionId(): string | undefined;
  owner(signal: AbortSignal): Promise<void>;
  modelProtocol?: "chat-completions";
  model(body: string, signal: AbortSignal): Promise<Response>;
  secrets?: readonly string[];
  exa?: typeof globalThis.fetch;
  webSource?: OpenCodeWebFetchSource;
  web?(url: string, signal: AbortSignal): Promise<OpenCodePage>;
}) {
  const worker = Object.freeze({});
  const admission = new ExaWireAdmission();
  const permit = prepareOpenCodeExaApproval(admission, worker, async (_, signal) => {
    await options.owner(signal);
    return !signal.aborted;
  });
  const pages = new OpenCodeWebFetchAdmission(undefined, undefined, options.webSource);
  let turn: { signal: AbortController; page?: symbol } | undefined;
  let used = false;
  return {
    begin() {
      if (used) throw Error("Native OpenCode turn already used");
      used = true;
      const active: NonNullable<typeof turn> = { signal: new AbortController() };
      turn = active;
      return () => {
        if (turn !== active) return;
        turn = undefined;
        active.signal.abort();
        permit.revoke();
        pages.revoke(worker, active);
      };
    },
    async qualify(request: RequestPermissionRequest) {
      const active = turn;
      const sessionId = options.sessionId();
      if (!active || !sessionId || sessionId !== request.sessionId) return;
      const { kind, rawInput } = request.toolCall;
      if (kind === "fetch" && options.web) {
        const url = pages.candidate(worker, active, sessionId, request);
        if (!url || (options.secrets?.length && !assistantWebInputProtected("web_fetch",url,
            value => maskAssistantSecrets(value,options.secrets!)))) return;
        let activated = false;
        return {
          label:"webfetch" as const, detail:url,
          async prepare(user: AbortSignal) {
            const signal = AbortSignal.any([active.signal.signal, user]);
            await options.owner(signal);
            if (signal.aborted || turn !== active) return false as const;
            return { activate() {
              if (activated || signal.aborted || turn !== active) throw Error("Page approval expired");
              const grant = pages.issue(worker, active, url);
              if (!grant) throw Error("Page approval unavailable");
              activated = true;
              active.page = grant;
            } };
          },
        };
      }
      if (kind !== "other" || !options.exa || rawInput === null ||
          typeof rawInput !== "object" || Array.isArray(rawInput) ||
          Object.keys(rawInput).length !== 1 || !Object.hasOwn(rawInput, "query")) return;
      const { query } = rawInput as {query?: unknown};
      if (typeof query !== "string" || !query || query.trim() !== query || query.length > 240 ||
          /[\p{Cc}\p{Cf}\p{Cs}]/u.test(query)) return;
      return {
        label:"websearch" as const, detail:query,
        prepare(user: AbortSignal) {
          return permit.approve(request, AbortSignal.any([active.signal.signal, user]));
        },
      };
    },
    async fetch(req: OpenCodeSdkFetch, caller: AbortSignal) {
      const active = turn;
      if (!active || caller.aborted) return new Response(null, { status:403 });
      const signal = AbortSignal.any([active.signal.signal, caller]);
      if (req.url === (options.modelProtocol === "chat-completions" ? chatEndpoint : openCodeSdkModelEndpoint)) {
        if (req.method !== "POST" || !req.body || !json.test(req.contentType ?? ""))
          return new Response(null,{ status:403 });
        await options.owner(signal);
        signal.throwIfAborted();
        const body = protectModelBody(req.body, options.secrets ?? []);
        if (body === undefined) return new Response(null, { status:403 });
        return options.model(body, signal);
      }
      if (req.url === exaEndpoint) {
        if (!options.exa || !req.body || !json.test(req.contentType ?? ""))
          return new Response(null,{ status:403 });
        const grant = permit.getGrant();
        const accepted = admission.consume(worker, grant, {
          endpoint: req.url, method: req.method, body: Buffer.from(req.body),
        });
        if (!accepted) return new Response(null,{ status:403 });
        await options.owner(signal);
        signal.throwIfAborted();
        const response = await options.exa(accepted.endpoint, {
          method:accepted.method, body:accepted.body, headers:accepted.headers,
          credentials:"omit",redirect:"error",signal:AbortSignal.any([signal,AbortSignal.timeout(15_000)]),
        });
        const contentType = response.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
        if (!response.ok || (contentType !== "text/event-stream" && contentType !== "application/json")) {
          await response.body?.cancel().catch(() => {});
          return new Response(null,{status:response.status >= 400 && response.status <= 599 ? response.status : 502});
        }
        const body = await boundedResponse(response, maxExaResponse);
        signal.throwIfAborted();
        if (turn !== active) return new Response(null,{status:403});
        if (options.web) pages.recordExaReply(worker, active, { status:response.status, contentType, body });
        return new Response(new Uint8Array(body), { headers:{"content-type":contentType},status:response.status });
      }
      // Unadmitted background model discovery and unknown tool destinations
      // are rejected locally; not even DNS is performed for these requests.
      if (!active.page || !options.web || req.method !== "GET" || req.body)
        return new Response(null,{status:404});
      let url: URL;
      try { url = new URL(req.url); }
      catch { return new Response(null,{status:404}); }
      if (url.href !== req.url || url.protocol !== "https:" || url.port || url.username || url.password || url.hash)
        return new Response(null,{status:404});
      const accepted = pages.consume(worker, active, active.page, {
        method:req.method, connectAuthority:url.hostname + ":443", hostHeader:url.hostname,
        tlsServerName:url.hostname, requestTarget:url.pathname + url.search, bodyLength:0,
      });
      if (!accepted || accepted.url !== req.url) return new Response(null,{status:404});
      active.page = undefined;
      await options.owner(signal);
      signal.throwIfAborted();
      const page = await options.web(accepted.url,signal);
      signal.throwIfAborted();
      if (!Buffer.isBuffer(page.body) || page.body.byteLength > maxPage ||
          !/^(text\/(html|plain|markdown)|application\/xhtml\+xml)(?:;\s*charset=utf-8)?$/i.test(page.contentType))
        return new Response(null,{status:502});
      return new Response(new Uint8Array(page.body), { headers:{"content-type":page.contentType} });
    },
  };
}
