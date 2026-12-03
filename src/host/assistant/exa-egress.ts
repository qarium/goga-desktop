import { once } from "node:events";
import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import {
  createServer as createTlsServer,
  type ServerOptions,
} from "node:https";
import { Socket } from "node:net";
import type { TLSSocket } from "node:tls";
import type { ExaWireAdmission } from "./exa-wire-admission";

const host = "mcp.exa.ai";
const authority = host + ":443";
const targetPath = "/mcp";
const endpoint = "https://" + host + targetPath;
const maxRequestBytes = 2_048;
const maxReplyBytes = 128 * 1_024;
const deadlineMs = 15_000;
const proxyHeaders = new Set([
  "host",
  "connection",
  "proxy-connection",
  "user-agent",
  "accept",
  "accept-encoding",
]);
const requestHeaders = new Set([
  "host",
  "connection",
  "user-agent",
  "accept",
  "accept-encoding",
  "content-type",
  "content-length",
  "b3",
  "traceparent",
]);

interface Options {
  key: NonNullable<ServerOptions["key"]>;
  cert: NonNullable<ServerOptions["cert"]>;
  admission: ExaWireAdmission;
  session: object;
  // Host-owned approval state for this one isolated worker. Never take a
  // session or grant from incoming HTTP. An independently enforced OS
  // boundary must make this listener unreachable to tool subprocesses.
  getGrant: () => symbol | undefined;
  fetch: typeof globalThis.fetch;
  observeReply?(grant: symbol, reply: { status: number; contentType: string; body: Buffer }): void;
}

function onlyHeaders(request: IncomingMessage, allowed: Set<string>): boolean {
  const seen = new Set<string>();
  for (let i = 0; i < request.rawHeaders.length; i += 2) {
    const key = request.rawHeaders[i].toLowerCase();
    if (seen.has(key) || !allowed.has(key)) return false;
    seen.add(key);
  }
  return true;
}

function reply(
  response: ServerResponse,
  status: number,
  body = Buffer.alloc(0),
  type?: string,
) {
  if (response.destroyed) return;
  response.writeHead(status, {
    Connection: "close",
    "Content-Length": body.length,
    ...(type ? { "Content-Type": type } : {}),
  });
  response.end(body);
}

async function readReply(response: Response) {
  if (!response.body) return Buffer.alloc(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return Buffer.concat(chunks, length);
      length += part.value.byteLength;
      if (length > maxReplyBytes) throw new Error("Oversized Exa response");
      chunks.push(part.value);
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error;
  } finally {
    reader.releaseLock();
  }
}

async function handle(
  options: Options,
  grant: symbol,
  request: IncomingMessage,
  response: ServerResponse,
) {
  const advertised = request.headers["content-length"];
  const bytes =
    typeof advertised === "string" && /^[1-9]\d{0,3}$/.test(advertised)
      ? Number(advertised)
      : 0;
  if (
    request.method !== "POST" ||
    request.url !== targetPath ||
    request.headers.host !== host ||
    (request.socket as TLSSocket).servername !== host ||
    !onlyHeaders(request, requestHeaders) ||
    !bytes ||
    bytes > maxRequestBytes ||
    !/^application\/json(?:; ?charset=utf-8)?$/i.test(
      request.headers["content-type"] ?? "",
    )
  ) {
    reply(response, 403);
    return;
  }

  try {
    const parts: Buffer[] = [];
    let received = 0;
    for await (const bytes of request) {
      received += bytes.length;
      if (received > maxRequestBytes) {
        reply(response, 403);
        return;
      }
      parts.push(bytes);
    }
    if (received !== bytes) {
      reply(response, 403);
      return;
    }
    if (response.destroyed) return;

    const admitted = options.admission.consume(options.session, grant, {
      endpoint,
      method: request.method,
      body: Buffer.concat(parts, received),
    });
    if (!admitted) {
      reply(response, 403);
      return;
    }

    const controller = new AbortController();
    response.once("close", () => controller.abort());
    const upstream = await options.fetch(admitted.endpoint, {
      method: admitted.method,
      headers: admitted.headers,
      body: admitted.body,
      credentials: "omit",
      redirect: "error",
      signal: AbortSignal.any([
        controller.signal,
        AbortSignal.timeout(deadlineMs),
      ]),
    });
    const type = upstream.headers
      .get("content-type")
      ?.split(";", 1)[0]
      .trim()
      .toLowerCase();
    if (
      !upstream.ok ||
      (type !== "application/json" && type !== "text/event-stream")
    ) {
      void upstream.body?.cancel().catch(() => {});
      reply(
        response,
        upstream.status >= 400 && upstream.status <= 599
          ? upstream.status
          : 502,
      );
      return;
    }
    const body = await readReply(upstream);
    if (!response.destroyed && !controller.signal.aborted)
      options.observeReply?.(grant, { status: upstream.status, contentType: type, body });
    reply(response, upstream.status, body, type);
  } catch {
    reply(response, 502);
  }
}

// The CONNECT is never forwarded: its socket is handed to an in-process TLS
// endpoint with a disposable certificate trusted only by this worker.
export function createExaEgress(options: Options) {
  const proxy = createServer({ maxHeaderSize: 4_096 }, (_req, res) =>
    reply(res, 403),
  );
  const sockets = new Set<Socket>();
  proxy.maxConnections = 4;
  proxy.on("connection", (socket) => {
    sockets.add(socket);
    socket.setTimeout(deadlineMs, () => socket.destroy());
    socket.on("error", () => {});
    const lifetime = setTimeout(() => socket.destroy(), deadlineMs * 2).unref();
    socket.once("close", () => {
      clearTimeout(lifetime);
      sockets.delete(socket);
    });
  });
  proxy.on("connect", (request, socket, head) => {
    if (!(socket instanceof Socket)) {
      socket.destroy();
      return;
    }
    const grant = options.getGrant();
    if (
      !grant ||
      request.url !== authority ||
      (request.headers.host !== undefined &&
        request.headers.host !== authority &&
        request.headers.host !== host) ||
      !onlyHeaders(request, proxyHeaders)
    ) {
      socket.end(
        "HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n",
      );
      return;
    }
    try {
      const local = createTlsServer(
        {
          key: options.key,
          cert: options.cert,
          minVersion: "TLSv1.2",
          maxHeaderSize: 4_096,
          handshakeTimeout: deadlineMs,
        },
        (req, res) => void handle(options, grant, req, res),
      );
      local.on("checkContinue", (_req, res) => reply(res, 403));
      local.on("connect", (_req, socket) => socket.destroy());
      local.on("upgrade", (_req, socket) => socket.destroy());
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      if (head.length) socket.unshift(head);
      local.emit("connection", socket);
    } catch {
      socket.destroy();
    }
  });

  return {
    async listen(): Promise<number> {
      const started = once(proxy, "listening");
      proxy.listen(0, "127.0.0.1");
      await started;
      const address = proxy.address();
      if (!address || typeof address === "string")
        throw new Error("Exa egress did not bind");
      return address.port;
    },
    async close(): Promise<void> {
      for (const socket of sockets) socket.destroy();
      if (proxy.listening)
        await new Promise<void>((resolve, reject) => {
          proxy.close((error) => (error ? reject(error) : resolve()));
        });
    },
  };
}
