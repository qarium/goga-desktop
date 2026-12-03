import { timingSafeEqual } from "node:crypto";
import { request } from "node:http";
import { Readable, type Writable } from "node:stream";

export const openCodeResponsesGuest = Object.freeze({
  port: 18_945,
  route: "/v1/responses",
  resource: "opencode-responses-guest.py",
  arg: "--guest",
});
const maxBody = 2 * 1024 ** 2;
const maxFrame = 4 * Math.ceil(maxBody / 3) + 4_096;
const maxResponse = 16 * 1024 ** 2;
const chunkBytes = 8_192;
const maxActive = 3;
const nonce = /^[a-f0-9]{64}$/;
const failure = () => new Error("OpenCode Responses relay did not complete");

interface RelayStdio {
  stdin: Writable;
  stdout: Readable;
  stop(): void;
}
interface ForwardRequest {
  method: "POST";
  headers: Record<string, string>;
  body: Buffer;
  signal: AbortSignal;
}
type Forward = (
  url: string,
  input: ForwardRequest,
) => Promise<{
  status: number;
  headers: Headers;
  body: ReadableStream<Uint8Array> | null;
}>;

// http.request goes directly to the fixed loopback endpoint: no environment
// proxy, cookies, shared agent, redirects, request headers from the guest,
// or request-wide/model-response timeouts.
const directForward: Forward = (url, { method, headers, body, signal }) =>
  new Promise((resolve, reject) => {
    const upstream = request(
      url,
      {
        method,
        headers: { ...headers, "Content-Length": body.length },
        agent: false,
        signal,
      },
      (response) => {
        const media = response.headers["content-type"];
        resolve({
          status: response.statusCode ?? 502,
          headers: new Headers(
            typeof media === "string" ? { "content-type": media } : {},
          ),
          body: Readable.toWeb(response, {
            strategy: {
              highWaterMark: 32_768,
              size: (part) => (Buffer.isBuffer(part) ? part.byteLength : 1),
            },
          }) as ReadableStream<Uint8Array>,
        });
      },
    );
    upstream.on("error", reject);
    upstream.end(body);
  });

function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

async function* lines(input: Readable) {
  // A fixed buffer avoids accumulating or repeatedly copying arbitrarily
  // fragmented parts from the child stream.
  const pending = Buffer.allocUnsafe(maxFrame);
  let count = 0;
  for await (const part of input) {
    if (!Buffer.isBuffer(part)) throw failure();
    let offset = 0;
    for (
      let end = part.indexOf(10);
      end !== -1;
      end = part.indexOf(10, offset)
    ) {
      const length = end - offset;
      if (count + length > maxFrame) throw failure();
      part.copy(pending, count, offset, end);
      yield pending.toString("utf8", 0, count + length);
      count = 0;
      offset = end + 1;
    }
    const left = part.length - offset;
    if (count + left > maxFrame) throw failure();
    part.copy(pending, count, offset);
    count += left;
  }
  if (count) throw failure();
}

function parseFrame(line: string) {
  const raw = JSON.parse(line) as Record<string, unknown>;
  const id = raw?.id;
  if (typeof id !== "number" || !Number.isSafeInteger(id) || id < 1)
    throw failure();
  if (raw.kind === "cancel" && line === JSON.stringify({ kind: "cancel", id }))
    return { kind: "cancel", id } as const;
  if (
    raw.kind !== "request" ||
    typeof raw.nonce !== "string" ||
    !nonce.test(raw.nonce) ||
    typeof raw.body !== "string" ||
    !raw.body ||
    raw.body.length > 4 * Math.ceil(maxBody / 3) ||
    line !==
      JSON.stringify({ kind: "request", id, nonce: raw.nonce, body: raw.body })
  )
    throw failure();
  const body = Buffer.from(raw.body, "base64");
  if (
    !body.length ||
    body.length > maxBody ||
    body.toString("base64") !== raw.body
  )
    throw failure();
  return {
    kind: "request",
    id,
    nonce: Buffer.from(raw.nonce, "hex"),
    body,
  } as const;
}

/** The guest supplies only a nonce and a body to the model gateway. */
export function startOpenCodeResponsesRelay(
  gateway: { endpoint: string; token: string },
  stdio: RelayStdio,
  forward: Forward = directForward,
) {
  const parsed = /^http:\/\/127\.0\.0\.1:([1-9]\d{3,4})\/v1$/.exec(
    gateway.endpoint,
  );
  if (
    !parsed ||
    +parsed[1] < 1_024 ||
    +parsed[1] > 65_535 ||
    !nonce.test(gateway.token)
  )
    throw failure();
  const endpoint = gateway.endpoint + "/responses";
  const token = gateway.token;
  const allowed = Buffer.from(token, "hex");
  const active = new Map<number, AbortController>();
  const ready = deferred(),
    done = deferred();
  let maxId = 0;
  let started = false,
    closed = false;
  const startup = setTimeout(() => shutdown(false), 15_000).unref();

  function shutdown(ok: boolean) {
    if (closed) return;
    closed = true;
    clearTimeout(startup);
    for (const item of active.values()) item.abort();
    active.clear();
    stdio.stdin.destroy();
    stdio.stdout.destroy();
    try {
      stdio.stop();
    } catch {
      ok = false;
    }
    if (!started) ready.reject(failure());
    if (ok) done.resolve();
    else done.reject(failure());
  }

  stdio.stdin.on("error", () => shutdown(false));
  stdio.stdout.on("error", () => shutdown(false));

  const send = (item: Record<string, unknown>) =>
    new Promise<void>((resolve, reject) => {
      if (closed) {
        reject(failure());
        return;
      }
      stdio.stdin.write(JSON.stringify(item) + "\n", (error) =>
        error ? reject(failure()) : resolve(),
      );
    });
  const head = (id: number, status: number, media = "text/plain") =>
    send({ kind: "head", id, status, media });
  const end = (id: number) => send({ kind: "end", id });

  async function relay(id: number, body: Buffer, signal: AbortSignal) {
    let header = false;
    try {
      const reply = await forward(endpoint, {
        method: "POST",
        body,
        signal,
        headers: {
          "Content-Type": "application/json",
          Accept: "text/event-stream",
          Authorization: "Bearer " + token,
        },
      });
      const sse =
        reply.status === 200 &&
        reply.body &&
        reply.headers
          .get("content-type")
          ?.split(";", 1)[0]
          .trim()
          .toLowerCase() === "text/event-stream";
      if (!sse || !reply.body || signal.aborted) {
        void reply.body?.cancel().catch(() => {});
        if (!signal.aborted) {
          await head(
            id,
            reply.status >= 400 && reply.status <= 599 ? reply.status : 502,
          );
          header = true;
        }
        return;
      }
      const reader = reply.body.getReader();
      const cancel = () => {
        void reader.cancel().catch(() => {});
      };
      signal.addEventListener("abort", cancel, { once: true });
      try {
        if (signal.aborted) {
          cancel();
          return;
        }
        await head(id, 200, "text/event-stream");
        header = true;
        let total = 0;
        while (!signal.aborted) {
          const { done, value } = await reader.read();
          if (done || signal.aborted) break;
          total += value.byteLength;
          if (total > maxResponse) {
            cancel();
            break;
          }
          for (
            let offset = 0;
            offset < value.length && !signal.aborted;
            offset += chunkBytes
          ) {
            const body = Buffer.from(
              value.subarray(offset, offset + chunkBytes),
            ).toString("base64");
            await send({ kind: "data", id, body });
          }
        }
      } finally {
        signal.removeEventListener("abort", cancel);
        reader.releaseLock();
      }
    } catch {
      if (!header && !signal.aborted) await head(id, 502);
    } finally {
      if (!signal.aborted) await end(id);
    }
  }

  void (async () => {
    try {
      for await (const line of lines(stdio.stdout)) {
        if (!started) {
          if (line !== "READY") throw failure();
          started = true;
          clearTimeout(startup);
          ready.resolve();
          continue;
        }
        const item = parseFrame(line);
        if (item.kind === "cancel") {
          if (item.id > maxId) throw failure();
          active.get(item.id)?.abort();
          continue;
        }
        if (item.id <= maxId) throw failure();
        maxId = item.id;
        if (!timingSafeEqual(item.nonce, allowed)) {
          await head(item.id, 403);
          await end(item.id);
          continue;
        }
        if (active.size >= maxActive) {
          await head(item.id, 429);
          await end(item.id);
          continue;
        }
        const controller = new AbortController();
        active.set(item.id, controller);
        void relay(item.id, item.body, controller.signal)
          .catch(() => shutdown(false))
          .finally(() => active.delete(item.id));
      }
      shutdown(false);
    } catch {
      shutdown(false);
    }
  })();

  return {
    ready: ready.promise,
    done: done.promise,
    close: () => shutdown(true),
  };
}
