import { lookup } from "node:dns/promises";
import { request as httpsRequest } from "node:https";
import type { RequestOptions } from "node:https";
import type { ClientRequest, IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";
import { Readable } from "node:stream";
import { checkServerIdentity } from "node:tls";
import { t } from "../../shared/i18n";

const fail = () => Error(t("assistantHost.agentFailed"));
const connectionTimeoutMs = 10_000;
const codexMethods = ["/responses"] as const;
const claudeMethods = ["/messages/count_tokens", "/messages"] as const;
export const anthropicMessagesVersion = "2023-06-01";

function customEndpoint(endpoint: string, methods: readonly string[]): string {
  // Check the original text before URL normalizes dot segments, backslashes,
  // escapes or shorthand numeric IPs. Only a DNS name and plain path segments.
  const match = /^https:\/\/([^/?#]+)(\/[^?#]*)?$/i.exec(endpoint);
  if (!match || endpoint.length > 512 || /[^\x21-\x7e]/.test(endpoint))
    throw fail();
  if (!/^[a-z0-9.-]+(?::[0-9]{1,5})?$/i.test(match[1])) throw fail();
  const segments = match[2]?.replace(/\/$/, "").slice(1).split("/") ?? [];
  if (
    segments.some(
      (s) => !/^[a-z0-9._~-]+$/i.test(s) || s === "." || s === "..",
    ) &&
    !(segments.length === 1 && segments[0] === "")
  )
    throw fail();
  const basePath = "/" + segments.join("/").toLowerCase();
  if (methods.some((method) => basePath.endsWith(method))) throw fail();

  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw fail();
  }
  const labels = url.hostname.split(".");
  if (
    labels.length < 2 ||
    url.hostname.length > 253 ||
    !labels.every((s) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(s)) ||
    isIP(url.hostname) ||
    url.port === "0" ||
    /\.(?:localhost|local|internal|lan|onion|invalid|test)$/.test(
      url.hostname,
    ) ||
    /(?:^|\.)home\.arpa$/.test(url.hostname)
  )
    throw fail();
  return url.href.replace(/\/$/, "");
}

export function customCodexEndpoint(endpoint: string): string {
  return customEndpoint(endpoint, codexMethods);
}

export function customClaudeEndpoint(endpoint: string): string {
  const base = customEndpoint(endpoint, [...claudeMethods, ...codexMethods, "/chat/completions"]);
  // Accept the prefix used by Claude Code's ANTHROPIC_BASE_URL as well as
  // the explicit /v1 base supported by Desktop. Never try both destinations.
  const versioned = base.endsWith("/v1") ? base : base + "/v1";
  if (versioned.length > 512) throw fail();
  return versioned;
}

const nonPublic = new BlockList();
for (const [address, length] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 4],
  ["240.0.0.0", 4],
  // Azure's host platform address is not a normal public destination.
  ["168.63.129.16", 32],
] as const)
  nonPublic.addSubnet(address, length);
for (const [address, length] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const)
  nonPublic.addSubnet(address, length, "ipv6");
const globalV6 = new BlockList();
globalV6.addSubnet("2000::", 3, "ipv6");

type Address = { address: string; family: number };
type Resolver = (hostname: string) => Promise<Address[]>;
type Send = (
  options: RequestOptions,
  respond: (response: IncomingMessage) => void,
) => ClientRequest;

function isPublic({ address, family }: Address): boolean {
  if (address.includes("%") || isIP(address) !== family) return false;
  if (family === 4) return !nonPublic.check(address);
  return (
    family === 6 &&
    globalV6.check(address, "ipv6") &&
    !nonPublic.check(address, "ipv6")
  );
}

async function resolveUntilAborted(
  resolve: Resolver,
  name: string,
  signal: AbortSignal | null | undefined,
) {
  signal?.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_, reject) => {
    onAbort = () => reject(fail());
    signal?.addEventListener("abort", onAbort, { once: true });
  });
  try {
    // Treat the name as absolute rather than letting the resolver add a search
    // suffix from the local network.
    return await Promise.race([resolve(name + "."), aborted]);
  } finally {
    if (onAbort) signal?.removeEventListener("abort", onAbort);
  }
}

function createCustomRequest(
  provider: "codex" | "claude",
  resolve: Resolver = (hostname) => lookup(hostname, { all: true }),
  send: Send = httpsRequest,
): typeof fetch {
  return async (input, init) => {
    if (
      typeof input !== "string" ||
      init?.method !== "POST" ||
      init.redirect !== "error" ||
      typeof init.body !== "string"
    )
      throw fail();
    const suffix = (provider === "claude" ? claudeMethods : codexMethods)
      .find((method) => input.endsWith(method));
    if (!suffix) throw fail();
    const base = input.slice(0, -suffix.length);
    const dest = new URL((provider === "claude" ? customClaudeEndpoint(base) : customCodexEndpoint(base)) + suffix);
    const supplied = new Headers(init.headers);
    const key = supplied.get("x-api-key");
    const authorization = supplied.get("authorization");
    if (provider === "claude" && (
      (authorization !== null && (key !== null || !/^Bearer [!-~]{1,4096}$/.test(authorization))) ||
      (key !== null && !/^[!-~]{1,4096}$/.test(key))
    )) throw fail();
    const signal = init.signal;
    const connection = new AbortController();
    const connectionSignal = signal
      ? AbortSignal.any([signal, connection.signal])
      : connection.signal;
    const timer = setTimeout(() => connection.abort(), connectionTimeoutMs);
    timer.unref();
    const connectionReady = () => clearTimeout(timer);
    try {
      const addresses = await resolveUntilAborted(resolve, dest.hostname, connectionSignal);
      connectionSignal.throwIfAborted();
      // Fail closed even if some answers are safe. Dial the validated literal
      // directly, so no DNS change can choose the actual socket destination.
      if (!addresses.length || !addresses.every(isPublic)) throw fail();
      const address = addresses.find((a) => a.family === 4) ?? addresses[0];

      const headers: Record<string, string> = {
        host: dest.host,
        "content-type": "application/json",
        accept: "text/event-stream, application/json",
        "accept-encoding": "identity",
        "content-length": String(Buffer.byteLength(init.body)),
      };
      if (provider === "claude") {
        headers["anthropic-version"] = anthropicMessagesVersion;
        if (authorization) headers.authorization = authorization;
        else if (key) headers["x-api-key"] = key;
      } else if (authorization) headers.authorization = authorization;

      return await new Promise<Response>((resolveResponse, reject) => {
        const request = send(
          {
            // No connection reuse, global proxy, Electron session or cookie jar.
            agent: false,
            hostname: address.address,
            family: address.family,
            port: dest.port ? Number(dest.port) : 443,
            servername: dest.hostname,
            rejectUnauthorized: true,
            checkServerIdentity: (_host, cert) =>
              checkServerIdentity(dest.hostname, cert),
            path: dest.pathname,
            method: "POST",
            headers,
            signal: connectionSignal,
          },
          (r) => {
            connectionReady();
            const status = r.statusCode ?? 0;
            if (status < 200 || (status >= 300 && status < 400) || status > 599) {
              r.destroy();
              reject(fail());
              return;
            }
            // Do not forward error bodies, redirect headers, cookies, etc.
            const contentType = r.headers["content-type"];
            const contentEncoding = r.headers["content-encoding"];
            if (
              status >= 400 ||
              status === 204 ||
              status === 205 ||
              (contentEncoding && (provider === "claude"
                ? contentEncoding.toLowerCase() !== "identity" : contentEncoding !== "identity"))
            ) {
              r.destroy();
              resolveResponse(new Response(null, {
                status,
                ...(provider === "claude" && status < 400 && contentEncoding &&
                  contentEncoding.toLowerCase() !== "identity" && {
                  // Only provide a fixed indicator to Main; the raw header is not needed.
                  headers: { "content-encoding": "unsupported" },
                }),
              }));
              return;
            }
            resolveResponse(
              new Response(Readable.toWeb(r) as ReadableStream<Uint8Array>, {
                status,
                headers: contentType ? { "content-type": contentType } : {},
              }),
            );
          },
        );
        request.once("socket", (socket) => socket.once("secureConnect", connectionReady));
        request.once("error", () => reject(fail()));
        request.end(init.body);
      });
    } finally {
      connectionReady();
    }
  };
}

export function createCustomCodexRequest(resolve?: Resolver, send?: Send): typeof fetch {
  return createCustomRequest("codex", resolve, send);
}

export function createCustomClaudeRequest(resolve?: Resolver, send?: Send): typeof fetch {
  return createCustomRequest("claude", resolve, send);
}

export const requestCustomCodex = createCustomCodexRequest();
export const requestCustomClaude = createCustomClaudeRequest();
