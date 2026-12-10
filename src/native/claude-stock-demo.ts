import path from "node:path";
import { once } from "node:events";
import { parseClaudeStockProxy } from "../host/assistant/claude-native-stock-shell";


/** A client for stock Bash, using exactly the transport and live browser
 * capability issued together by Desktop. Never discover a port, follow a
 * redirect, change routes after a refusal, or include a capability in errors. */
export async function connectClaudeDemo(): Promise<unknown> {
  const core = process.env.GD_PLAYWRIGHT_CORE;
  const endpoint = process.env.GD_DEMO_CDP;
  const route = process.env.GD_DEMO_TRANSPORT;
  const match = endpoint?.match(/^ws:\/\/127\.0\.0\.1:([1-9][0-9]{3,4})\/devtools\/browser\/[0-9a-f]{48}$/);
  if (!core || !path.isAbsolute(core) || !match || Number(match[1]) < 1024 || Number(match[1]) > 65535 ||
      (route !== "direct" && route !== "proxy"))
    throw Error("Desktop did not provide a valid demonstration connection for this command.");
  const proxy = route === "proxy" ? parseClaudeStockProxy(process.env.HTTP_PROXY || process.env.http_proxy) : undefined;
  if (route === "proxy" && !proxy)
    throw Error("The Claude network proxy required for this demonstration is unavailable.");

  // Pin the companion import to the same app-owned Playwright distribution;
  // no lookup in the project or installation at runtime.
  let terminate: (() => void) | undefined;
  try {
    const { chromium } = require(core);
    const { ws, HttpsProxyAgent } = require(path.join(path.dirname(core),"lib/utilsBundle.js"));
    const socket = new ws(endpoint, {
      agent:proxy ? new HttpsProxyAgent(proxy.raw) : false,
      // Match the stock CDP transport: let Playwright finish the previous
      // message's microtasks before dispatching the next frame in a TCP batch.
      // Otherwise its main-world listener can miss executionContextCreated.
      allowSynchronousEvents:false,
      handshakeTimeout:5_000, followRedirects:false,
    });
    terminate = () => socket.terminate();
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
    await once(socket, "open");
    return await chromium.connectOverCDP(transport, {noDefaults:true,timeout:5_000});
  } catch {
    terminate?.();
    throw Error(route === "proxy" ? "Could not connect to the selected demonstration through the Claude network proxy."
      : "Could not connect to the selected Desktop demonstration using its current local connection.");
  }
}
