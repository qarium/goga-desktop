import { timingSafeEqual } from "node:crypto";
import { connect } from "node:net";
import path from "node:path";
import {
  Transform,
  type Duplex,
  type Readable,
  type Writable,
} from "node:stream";

export const openCodeGuestShell = Object.freeze({
  resource: "opencode-shell-guest.py",
  executable: "/lab/control/bash",
  socket: "/lab/control/shell.sock",
  relayArg: "--relay",
  nonceEnv: "GOGA_OPENCODE_SHELL_CARRIER_NONCE",
});
const marker = Buffer.from("GOGA_OC_SHELL_READY_V1\n");
const maxCommand = 16_384;
const maxOutput = 2 * 1024 ** 2;
const requestSize = 4 + 32;
const failure = () => new Error("OpenCode guest shell carrier unavailable");

interface Options {
  command: string;
  nonce: string;
  socketPath: string;
  authorizeHost(command: string): void;
  stdio: {
    stdin: Writable;
    stdout: Readable;
    stop(): void;
  };
}

function deferred() {
  let resolve!: () => void, reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, no) => {
    resolve = ok;
    reject = no;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

function shellOutput() {
  // Identical private ABI to the existing native host shell client; never
  // attach an arbitrary guest command stream to the shell process's stdin.
  const header = Buffer.alloc(5);
  let used = 0,
    remaining = 0,
    type = 0,
    output = 0,
    terminal = false;
  return new Transform({
    transform(part: Buffer, _encoding, next) {
      let offset = 0;
      while (offset < part.length) {
        if (terminal) return next(failure());
        if (!remaining) {
          const copy = Math.min(5 - used, part.length - offset);
          part.copy(header, used, offset, offset + copy);
          used += copy;
          offset += copy;
          if (used !== 5) continue;
          used = 0;
          type = header[0];
          remaining = header.readUInt32BE(1);
          if (
            type === 3
              ? remaining !== 1
              : (type !== 1 && type !== 2) ||
                remaining === 0 ||
                (output += remaining) > maxOutput
          )
            return next(failure());
        }
        const copy = Math.min(remaining, part.length - offset);
        offset += copy;
        remaining -= copy;
        if (type === 3 && remaining === 0) terminal = true;
      }
      next(null, part);
    },
    flush(next) {
      next(terminal ? undefined : failure());
    },
  });
}

/** One shell approval, one guest exec attachment, one fixed private host
 * socket. The only authorized execution is done by the existing separately
 * sandboxed Main shell launcher, never in this network-enabled guest. */
export function startOpenCodeGuestShellCarrier(
  { command, nonce, socketPath, authorizeHost, stdio }: Options,
  dial: (options: { path: string }) => Duplex = connect,
) {
  const expected = Buffer.from(command);
  if (
    !expected.length ||
    expected.length > maxCommand ||
    command.includes("\0") ||
    expected.toString("utf8") !== command ||
    !/^[a-f0-9]{64}$/.test(nonce) ||
    !path.isAbsolute(socketPath) ||
    path.normalize(socketPath) !== socketPath ||
    Buffer.byteLength(socketPath) > 99 ||
    /[\x00-\x1f\x7f]/.test(socketPath)
  )
    throw failure();

  const device = Buffer.from(nonce, "hex");
  const ready = deferred(),
    done = deferred();
  let state: "starting" | "ready" | "armed" | "used" | "closed" = "starting";
  let waiting = Buffer.alloc(0);
  let upstream: Duplex | undefined, output: Transform | undefined;
  let timer = setTimeout(() => finish(false), 12_000).unref();

  function finish(ok: boolean) {
    if (state === "closed") return;
    state = "closed";
    clearTimeout(timer);
    output?.destroy();
    upstream?.destroy();
    stdio.stdout.destroy();
    if (!ok) stdio.stdin.destroy();
    try {
      stdio.stop();
    } catch {
      ok = false;
    }
    if (ok) done.resolve();
    else {
      ready.reject(failure());
      done.reject(failure());
    }
  }

  stdio.stdout.on("error", () => finish(false));
  stdio.stdin.on("error", () => finish(false));
  stdio.stdout.on("end", () => finish(false));
  stdio.stdout.on("close", () => finish(false));
  stdio.stdin.on("finish", () => finish(state === "used"));
  stdio.stdout.on("data", (part: Buffer) => {
    if (state === "closed") return;
    if (
      (state !== "starting" && state !== "armed") ||
      !Buffer.isBuffer(part) ||
      waiting.length + part.length > marker.length + requestSize + maxCommand
    ) {
      finish(false);
      return;
    }
    waiting = Buffer.concat([waiting, part]);
    if (state === "starting") {
      const prefix = Math.min(waiting.length, marker.length);
      if (!waiting.subarray(0, prefix).equals(marker.subarray(0, prefix))) {
        finish(false);
        return;
      }
      if (waiting.length < marker.length) return;
      if (waiting.length !== marker.length) {
        finish(false);
        return;
      }
      waiting = Buffer.alloc(0);
      state = "ready";
      clearTimeout(timer);
      ready.resolve();
      return;
    }
    if (waiting.length < 4) return;
    const n = waiting.readUInt32BE(0);
    if (n !== expected.length || waiting.length > requestSize + n) {
      finish(false);
      return;
    }
    if (waiting.length < requestSize + n) return;
    if (
      !timingSafeEqual(waiting.subarray(4, requestSize), device) ||
      !waiting.subarray(requestSize).equals(expected)
    ) {
      finish(false);
      return;
    }
    state = "used"; // Spend the one-shot before opening any host socket.
    clearTimeout(timer);
    try {
      const header = Buffer.from(waiting.subarray(0, 4));
      waiting = Buffer.alloc(0);
      upstream = dial({ path: socketPath });
      output = shellOutput();
      upstream.on("error", () => finish(false));
      output.on("error", () => finish(false));
      upstream.on("close", () => {
        if (!upstream?.readableEnded) finish(false);
      });
      upstream.pipe(output).pipe(stdio.stdin);
      upstream.write(Buffer.concat([header, expected]));
    } catch {
      finish(false);
    }
  });

  return {
    ready: ready.promise,
    done: done.promise,
    activate() {
      if (state !== "ready") throw failure();
      authorizeHost(command);
      state = "armed";
      // Transport claim only, after user approval; no executing shell timeout.
      timer = setTimeout(() => finish(false), 25_000).unref();
    },
    close: () => finish(false),
  };
}
