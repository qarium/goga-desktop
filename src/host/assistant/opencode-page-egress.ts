import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { createServer as createTlsServer } from "node:https";
import { Socket } from "node:net";
import { TLSSocket } from "node:tls";

export type OpenCodePage = { body: Buffer; contentType: string };
const capacity = 384 * 1024;
const requestNames = new Set([
  "host", "accept", "accept-language", "accept-encoding", "user-agent", "connection",
  // Stock HTTP instrumentation; never forwarded to the public host.
  "b3", "traceparent",
]);
const connectNames = new Set(["host", "user-agent", "connection", "proxy-connection"]);
const allowedContent = /^(text\/(?:html|plain|markdown)|application\/xhtml\+xml)(?:;\s*charset=utf-8)?$/i;
const denied = () => Error("OpenCode approved page unavailable");

function headers(req: IncomingMessage, names: Set<string>) {
  const seen = new Set<string>();
  for (let offset = 0; offset < req.rawHeaders.length; offset += 2) {
    const name = req.rawHeaders[offset].toLowerCase();
    if (!names.has(name) || seen.has(name)) return false;
    seen.add(name);
  }
  return seen.has("host");
}
function reply(res: ServerResponse, status: number, page?: OpenCodePage) {
  res.writeHead(status, {
    Connection: "close", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff",
    "Content-Type": page?.contentType ?? "text/plain", "Content-Length": page?.body.length ?? 0,
  });
  res.end(page?.body);
}

export type ExactHttpsRoute = {
  target: URL; cert: Buffer; key: Buffer;
  available(): boolean;
  consume(): boolean;
  current(): boolean;
  read(signal: AbortSignal): Promise<OpenCodePage>;
  acceptContentType(value: string): boolean;
  delivered?(page: OpenCodePage): void;
};

/** A loopback connector that terminates guest TLS. The host never forwards
 * a CONNECT socket, its headers or a guest-supplied URL to the Internet. */
export function createExactHttpsEgress(options: {
  routes(authority: string): readonly ExactHttpsRoute[];
  signal: AbortSignal;
}) {
  if (options.signal.aborted) throw denied();
  const lifetime = new AbortController();
  const signal = AbortSignal.any([options.signal, lifetime.signal]);
  const sockets = new Set<Socket>();
  const proxy = createServer({ maxHeaderSize: 4096 }, (_, res) => reply(res, 403));
  // Resolve the endpoint only once per approved request. No host resource
  // should remain reachable via a previous guest connector.
  let bound: Promise<number> | undefined;
  function port() {
    if (signal.aborted) return Promise.reject(denied());
    if (!bound) bound = new Promise<number>((resolve, reject) => {
      proxy.once("error", () => reject(denied()));
      proxy.listen(0, "127.0.0.1", () => {
        const address = proxy.address();
        if (!address || typeof address === "string" || signal.aborted) reject(denied());
        else resolve(address.port);
      });
    });
    return bound;
  }
  proxy.maxConnections = 4;
  proxy.on("connection", socket => {
    sockets.add(socket);
    socket.setTimeout(25_000, () => socket.destroy());
    socket.on("error", () => {});
    socket.once("close", () => { sockets.delete(socket); });
  });
  proxy.on("connect", (req, socket, head) => {
    if (!(socket instanceof Socket)) { socket.destroy(); return; }
    const authority = req.url ?? "";
    const routes = !signal.aborted && !head.length && headers(req, connectNames)
      ? options.routes(authority).filter(route =>
        route.available() && authority === route.target.hostname + ":443" &&
        [route.target.hostname,authority].includes(req.headers.host ?? "")) : [];
    if (!routes.length) {
      socket.end("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
      return;
    }
    const { cert, key } = routes[0];
    const local = createTlsServer({ cert, key, minVersion: "TLSv1.2",
      maxHeaderSize: 4096, headersTimeout: 6_000, requestTimeout: 12_000 }, async (request, response) => {
      const route = request.method === "GET" && request.socket instanceof TLSSocket &&
        !signal.aborted && headers(request, requestNames) ? routes.find(candidate =>
          candidate.available() && (request.socket as TLSSocket).servername === candidate.target.hostname &&
          request.url === candidate.target.pathname + candidate.target.search &&
          [candidate.target.hostname,authority].includes(request.headers.host ?? "")) : undefined;
      if (!route || !route.consume()) { reply(response,403); return; }
      const child = new AbortController();
      const canc = () => child.abort();
      response.once("close", canc);
      try {
        const body = await route.read(AbortSignal.any([signal, child.signal]));
        if (!signal.aborted && !child.signal.aborted && route.current() && Buffer.isBuffer(body.body) &&
            body.body.length <= capacity && route.acceptContentType(body.contentType)) {
          if (route.delivered) response.once("finish", () => {
            if (signal.aborted || child.signal.aborted || !route.current()) return;
            try { route.delivered?.(body); } catch { /* No grant is armed on an invalid response. */ }
          });
          reply(response,200,body);
        } else if (!response.destroyed) reply(response,502);
      } catch { if (!response.destroyed) reply(response,502); }
      finally { response.removeListener("close",canc); }
    });
    local.on("clientError", (_, encrypted) => encrypted.destroy());
    local.on("tlsClientError", (_, encrypted) => encrypted.destroy());
    local.on("connect", (_, encrypted) => encrypted.destroy());
    local.on("upgrade", (_, encrypted) => encrypted.destroy());
    local.on("checkContinue", (_, response) => reply(response, 403));
    socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
    local.emit("connection", socket);
  });
  let closed: Promise<void> | undefined;
  const onAbort = () => { void close().catch(() => {}); };
  function close() {
    if (!closed) {
      closed=(async()=>{
        lifetime.abort();
        options.signal.removeEventListener("abort", onAbort);
        for(const socket of sockets) socket.destroy();
        await bound?.catch(()=>{});
        if (proxy.listening) await new Promise<void>(resolve=>proxy.close(()=>resolve()));
      })();
    }
    return closed;
  }
  options.signal.addEventListener("abort", onAbort, { once: true });
  if (options.signal.aborted) onAbort();
  return { port, close };
}

/** Existing OpenCode single-page policy: same URL, headers, duration, and MIME types. */
export function createOpenCodePageEgress(options: {
  url: string; cert: Buffer; key: Buffer;
  read(url: string, signal: AbortSignal): Promise<OpenCodePage>;
  signal: AbortSignal;
  consume?(): boolean;
}) {
  const target = new URL(options.url);
  if (target.href !== options.url || target.protocol !== "https:" || target.port || target.username || target.password || target.hash || options.signal.aborted)
    throw denied();
  let activated = false, used = false, deadline = 0, closed = false;
  const available = () => activated && !used && !closed && !options.signal.aborted && Date.now() <= deadline;
  const route: ExactHttpsRoute = {
    target, cert: options.cert, key: options.key, available,
    current: () => !closed && !options.signal.aborted,
    consume() {
      if (!available() || (options.consume && !options.consume())) return false;
      used = true;
      return true;
    },
    read: signal => options.read(options.url,signal),
    acceptContentType: value => allowedContent.test(value),
  };
  const egress = createExactHttpsEgress({
    signal: options.signal, routes: authority => authority === target.hostname + ":443" ? [route] : [],
  });
  return {
    port: egress.port,
    close() { closed = true; return egress.close(); },
    activate() {
      if (activated || closed || options.signal.aborted) throw denied();
      activated = true;
      deadline = Date.now() + 30_000;
    },
  };
}
