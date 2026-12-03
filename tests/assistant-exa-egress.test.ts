import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { connect as connectTls } from "node:tls";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createExaEgress } from "../src/host/assistant/exa-egress";
import { ExaWireAdmission } from "../src/host/assistant/exa-wire-admission";

const query = "site:istqb.org CTFL";
const body =
  '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"web_search_exa","arguments":{"query":"site:istqb.org CTFL","numResults":8}}}';
const providerReply = '{"jsonrpc":"2.0","id":1,"result":{"content":[]}}';
let privateDir: string;
let cert: Buffer;
let key: Buffer;

beforeAll(() => {
  privateDir = mkdtempSync(join(tmpdir(), "goga-exa-egress-test-"));
  const keyPath = join(privateDir, "key.pem");
  const certPath = join(privateDir, "cert.pem");
  const generated = spawnSync("openssl", [
    "req",
    "-x509",
    "-newkey",
    "ec",
    "-pkeyopt",
    "ec_paramgen_curve:prime256v1",
    "-nodes",
    "-days",
    "1",
    "-subj",
    "/CN=mcp.exa.ai",
    "-addext",
    "subjectAltName=DNS:mcp.exa.ai",
    "-keyout",
    keyPath,
    "-out",
    certPath,
  ]);
  expect(generated.status, generated.stderr?.toString()).toBe(0);
  cert = readFileSync(certPath);
  key = readFileSync(keyPath);
});
afterAll(() => {
  if (privateDir) rmSync(privateDir, { recursive: true, force: true });
});

async function openTunnel(
  port: number,
  authority = "mcp.exa.ai:443",
  extra = "",
) {
  const proxy = connect({ host: "127.0.0.1", port });
  await once(proxy, "connect");
  const received = once(proxy, "data");
  proxy.write(
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\n${extra}\r\n`,
  );
  const [part] = await received;
  const status = Number(String(part).split(" ")[1]);
  if (status !== 200) {
    proxy.destroy();
    return { status };
  }
  return { status, proxy };
}

async function throughTls(
  port: number,
  options: {
    headers?: string;
    path?: string;
    method?: string;
    body?: string;
  } = {},
) {
  const opened = await openTunnel(port);
  if (!opened.proxy) return { status: opened.status, message: "" };
  const sock = connectTls({
    servername: "mcp.exa.ai",
    socket: opened.proxy,
    ca: cert,
  });
  await once(sock, "secureConnect");
  const payload = options.body ?? body;
  const chunks: Buffer[] = [];
  sock.on("data", (chunk) => {
    chunks.push(chunk);
  });
  const end = once(sock, "end");
  sock.write(
    `${options.method ?? "POST"} ${options.path ?? "/mcp"} HTTP/1.1\r\nHost: mcp.exa.ai\r\n` +
      `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(payload)}\r\n` +
      `Connection: close\r\n${options.headers ?? ""}\r\n${payload}`,
  );
  await end;
  const message = Buffer.concat(chunks).toString();
  return { status: Number(message.split(" ")[1]), message };
}

async function fixture() {
  const admission = new ExaWireAdmission();
  const session = {};
  let grant: symbol | undefined;
  const fetch = vi.fn<typeof globalThis.fetch>(
    async () =>
      new Response(providerReply, {
        headers: {
          "content-type": "application/json",
          "set-cookie": "fixture=private",
          "x-private": "do-not-forward",
        },
      }),
  );
  const proxy = createExaEgress({
    key,
    cert,
    admission,
    session,
    getGrant: () => grant,
    fetch,
  });
  const port = await proxy.listen();
  return {
    port,
    approve: () => {
      grant = admission.issue(session, query);
    },
    proxy,
    fetch,
  };
}

describe("private Exa HTTPS admission", () => {
  it("handles the actual TLS tunnel, forwards the fixed request once and strips incidental headers", async () => {
    const f = await fixture();
    try {
      expect(await throughTls(f.port)).toMatchObject({ status: 403 });
      f.approve();
      const ok = await throughTls(f.port, {
        headers: "Traceparent: synthetic\r\nUser-Agent: private-fixture\r\n",
      });
      expect(ok.status).toBe(200);
      expect(ok.message).toContain(providerReply);
      expect(ok.message).not.toMatch(/set-cookie|x-private/i);
      expect(f.fetch).toHaveBeenCalledExactlyOnceWith(
        "https://mcp.exa.ai/mcp",
        expect.objectContaining({
          method: "POST",
          headers: {
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
          },
          body,
          credentials: "omit",
          redirect: "error",
        }),
      );
      expect(await throughTls(f.port)).toMatchObject({ status: 403 });
      expect(f.fetch).toHaveBeenCalledTimes(1);
    } finally {
      await f.proxy.close();
    }
  });

  it("rejects other CONNECTs, protected headers, alternate requests and unapproved query before forwarding", async () => {
    const f = await fixture();
    try {
      f.approve();
      expect((await openTunnel(f.port, "example.org:443")).status).toBe(403);
      expect(
        (
          await openTunnel(
            f.port,
            "mcp.exa.ai:443",
            "Proxy-Authorization: fixture\r\n",
          )
        ).status,
      ).toBe(403);
      for (const attempt of [
        { path: "/mcp?fixture" },
        { method: "GET" },
        { body: body.replace(query, "not approved") },
        { headers: "Authorization: Bearer synthetic\r\n" },
        { headers: "Cookie: synthetic\r\n" },
      ])
        expect(await throughTls(f.port, attempt)).toMatchObject({
          status: 403,
        });
      expect(f.fetch).not.toHaveBeenCalled();
      expect(await throughTls(f.port)).toMatchObject({ status: 200 });
      expect(f.fetch).toHaveBeenCalledTimes(1);
    } finally {
      await f.proxy.close();
    }
  });

  it("spends at most one grant when two valid requests arrive together", async () => {
    const f = await fixture();
    try {
      f.approve();
      const results = await Promise.all([
        throughTls(f.port),
        throughTls(f.port),
      ]);
      expect(results.map((r) => r.status).sort()).toEqual([200, 403]);
      expect(f.fetch).toHaveBeenCalledTimes(1);
    } finally {
      await f.proxy.close();
    }
  });

  it("never relays oversized provider data or reflected provider headers", async () => {
    const f = await fixture();
    try {
      f.approve();
      f.fetch.mockResolvedValueOnce(
        new Response("a".repeat(128 * 1024 + 1), {
          headers: {
            "content-type": "application/json",
            "x-private": "synthetic",
          },
        }),
      );
      const response = await throughTls(f.port);
      expect(response.status).toBe(502);
      expect(response.message).not.toMatch(/a{64}|x-private/i);
      expect(f.fetch).toHaveBeenCalledTimes(1);
    } finally {
      await f.proxy.close();
    }
  });

  it("does not retry a provider redirect with a consumed grant", async () => {
    const f = await fixture();
    try {
      f.approve();
      f.fetch.mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: { location: "https://example.org/forbidden" },
        }),
      );
      expect(await throughTls(f.port)).toMatchObject({ status: 502 });
      expect(await throughTls(f.port)).toMatchObject({ status: 403 });
      expect(f.fetch).toHaveBeenCalledTimes(1);
    } finally {
      await f.proxy.close();
    }
  });
});
