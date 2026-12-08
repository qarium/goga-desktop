import path from "node:path";
import { once } from "node:events";
import { parseClaudeStockProxy } from "../host/assistant/claude-native-stock-shell";


/** A client library for the standard Bash tool; not an agent tool or a server.
 * Playwright's string overload does not use the native shell's HTTP proxy for
 * CDP WebSockets. Supply a ConnectionTransport using the bundled ws instead.
 * The native sandbox proxy is still responsible for the exact port policy. */
export async function connectClaudeDemo(): Promise<unknown> {
  const core = process.env.GD_PLAYWRIGHT_CORE;
  const endpoint = process.env.GD_DEMO_CDP;
  const proxy = parseClaudeStockProxy(process.env.HTTP_PROXY || process.env.http_proxy);
  const failed = () => Error("The Desktop demonstration connection is unavailable");
  if (!core || !path.isAbsolute(core) ||
      !endpoint || !/^ws:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}\/devtools\/browser\/[0-9a-f]{48}$/.test(endpoint) ||
      !proxy)
    throw failed();

  // Pin the companion import to the same app-owned Playwright distribution;
  // no lookup in the project or installation at runtime.
  const { chromium } = require(core);
  const { ws, HttpsProxyAgent } = require(path.join(path.dirname(core),"lib/utilsBundle.js"));
  const socket = new ws(endpoint, {
    agent:new HttpsProxyAgent(proxy.raw),
    handshakeTimeout:5_000,
    followRedirects:false,
  });
  const transport: {
    send(message:unknown):void;
    close():void;
    onmessage?: (message:unknown) => void;
    onclose?: () => void;
  } = {
    send(message) { socket.send(JSON.stringify(message)); },
    close() { socket.close(); },
  };
  socket.on("message", (bytes: Buffer) => {
    let message;
    try { message = JSON.parse(bytes.toString("utf8")); }
    catch { socket.terminate(); return; }
    transport.onmessage?.(message);
  });
  socket.on("close", () => transport.onclose?.());
  socket.on("error", () => socket.terminate());
  try {
    await once(socket, "open");
    return await chromium.connectOverCDP(transport, {noDefaults:true,timeout:5_000});
  } catch {
    socket.terminate();
    throw failed();
  }
}
