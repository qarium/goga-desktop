import type { Stream } from "@agentclientprotocol/sdk";
import { Buffer } from "node:buffer";

type Frame = Stream["writable"] extends WritableStream<infer T> ? T : never;
const frameLimit = 512 * 1024;
const lf = 0x0a;

export type OpenCodeAcpStdioStream = Stream & {
  /** Aborts only on an irreversible, classified I/O or framing failure. */
  readonly transportFailure: AbortSignal;
};

// Bound the cost of serializing host-supplied payloads before measuring exact
// wire bytes. Inside that budget JSON escaping may expand a code unit by at
// most a factor of six. Repeated values are charged each time.
function encodeFrame(message: Frame, encoder: TextEncoder) {
  try {
    let units = 0;
    const json = JSON.stringify(message, (key, value: unknown) => {
      units += key.length + 4 + (
        typeof value === "string" ? value.length + 2 :
        typeof value === "number" ? 32 :
        typeof value === "boolean" ? 5 : 4
      );
      if (units > frameLimit) throw Error();
      return value;
    });
    if (typeof json === "string" && Buffer.byteLength(json, "utf8") <= frameLimit)
      return encoder.encode(json + "\n");
  } catch {
    // JSON errors can contain source data. Never propagate or print them.
  }
  throw Error("Invalid OpenCode ACP output");
}

/** Quiet, bounded NDJSON framing for the stock runtime. Typed ACP policy is
 * applied separately. Corrupt input closes the parsed side so the session
 * owner can revoke the worker; no part of the bad row reaches the SDK. */
export function openCodeAcpStdio(
  output: WritableStream<Uint8Array>,
  input: ReadableStream<Uint8Array>,
): OpenCodeAcpStdioStream {
  const failure = new AbortController();
  const reader = input.getReader();
  const writer = output.getWriter();
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  const encoder = new TextEncoder();
  const line = new Uint8Array(frameLimit);
  let used = 0;
  let pending: Uint8Array | undefined;
  let offset = 0;
  let first = true;
  let stopped = false;

  function stop(cancel: boolean) {
    if (stopped) return;
    stopped = true;
    pending = undefined;
    used = 0;
    if (cancel) {
      // Do not hang termination on the implementation of the source's cancel.
      void reader.cancel().catch(() => {}).finally(() => reader.releaseLock());
    } else {
      reader.releaseLock();
    }
  }

  return {
    transportFailure: failure.signal,
    readable: new ReadableStream<Frame>({
      async pull(controller) {
        if (stopped) return controller.close();
        try {
          while (!stopped) {
            if (!pending) {
              const chunk = await reader.read().catch(() => undefined);
              if (stopped) return;
              if (!chunk || chunk.done) {
                // A pipe that ended, including an incomplete last row, cannot
                // be used again. No partial or failed read reaches the ACP SDK.
                failure.abort("acpTransport");
                stop(false);
                return controller.close();
              }
              if (chunk.value.byteLength > frameLimit + 1) throw Error();
              if (chunk.value.byteLength === 0) continue;
              // A subarray may otherwise retain an arbitrarily large backing
              // allocation while its next row waits to be requested.
              pending = Uint8Array.from(chunk.value);
              offset = 0;
            }
            const delimiter = pending.indexOf(lf, offset);
            const end = delimiter === -1 ? pending.byteLength : delimiter;
            if (end - offset > frameLimit - used) throw Error();
            line.set(pending.subarray(offset, end), used);
            used += end - offset;
            offset = end + 1;
            if (offset >= pending.byteLength) pending = undefined;
            if (delimiter === -1) continue;

            // TextDecoder is told to preserve BOMs to reject later ones, even
            // when the opening BOM or a multibyte character spans input chunks.
            const start = first && used >= 3 && line[0] === 0xef &&
              line[1] === 0xbb && line[2] === 0xbf ? 3 : 0;
            first = false;
            const data: unknown = JSON.parse(decoder.decode(line.subarray(start, used)));
            used = 0;
            if (data === null || typeof data !== "object" || Array.isArray(data))
              throw Error();
            controller.enqueue(data as Frame);
            return;
          }
        } catch {
          if (stopped) return;
          failure.abort("acpProtocol");
          stop(true);
          controller.close();
        }
      },
      cancel() { stop(true); },
    }, { highWaterMark: 0 }),
    writable: new WritableStream<Frame>({
      async write(message) {
        if (stopped) throw Error("OpenCode ACP stream closed");
        let bytes: Uint8Array;
        try {
          bytes = encodeFrame(message, encoder);
        } catch {
          failure.abort("acpProtocol");
          throw Error("Invalid OpenCode ACP output");
        }
        try {
          await writer.write(bytes);
        } catch {
          failure.abort("acpTransport");
          throw Error("OpenCode ACP output unavailable");
        }
      },
      async close() { await writer.close(); },
      async abort() { await writer.abort(); },
    }),
  };
}
