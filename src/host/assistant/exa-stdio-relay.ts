import { connect, type TcpNetConnectOpts } from "node:net";
import {
  Transform,
  type Duplex,
  type Readable,
  type Writable,
} from "node:stream";

export const exaGuestRelay = Object.freeze({
  role: "exa-v1",
  port: 19_730,
  resource: "exa-guest-relay.py",
});

const readyLine = "GOGA_EXA_RELAY_READY_V1";
const openLine = "GOGA_EXA_RELAY_OPEN_V1";
const markerLimit = 128;
const guestBytes = 64 * 1_024;
const hostBytes = 512 * 1_024;
const lifetimeMs = 30_000;
const failure = () => new Error("Exa byte relay did not complete");

interface RelayStdio {
  stdin: Writable;
  stdout: Readable;
  stderr: Readable;
  /** Dispose only the owned guest relay execution, never unrelated containers. */
  stop(): void;
}

function deferred() {
  let resolve!: () => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<void>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  void promise.catch(() => {});
  return { promise, resolve, reject };
}

function limitBytes(max: number) {
  let seen = 0;
  return new Transform({
    transform(part: Buffer, _encoding, next) {
      seen += part.byteLength;
      if (seen > max) next(failure());
      else next(null, part);
    },
  });
}

/**
 * One approved search gets a fresh helper/stdio pair. Stdout and stdin carry
 * untouched proxy and TLS bytes; only two exact markers are read from stderr.
 * The client cannot choose a destination. Start the helper with no TTY in a
 * preflight-verified network-none guest; supply the host-owned Exa gateway port.
 */
export function startExaStdioRelay(
  trustedPort: number,
  stdio: RelayStdio,
  dial: (options: TcpNetConnectOpts) => Duplex = connect,
) {
  if (
    !Number.isInteger(trustedPort) ||
    trustedPort < 1_024 ||
    trustedPort > 65_535
  )
    throw failure();
  const ready = deferred();
  const done = deferred();

  let state: "starting" | "ready" | "open" | "closed" = "starting";
  let markers = "";
  let upstream: Duplex | undefined;
  let toHost: Transform | undefined;
  let toGuest: Transform | undefined;
  const timer = setTimeout(() => finish(false), lifetimeMs).unref();

  function finish(ok: boolean) {
    if (state === "closed") return;
    state = "closed";
    clearTimeout(timer);
    toHost?.destroy();
    toGuest?.destroy();
    stdio.stdin.destroy();
    stdio.stdout.destroy();
    stdio.stderr.destroy();
    upstream?.destroy();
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

  function maybeFinish() {
    if (
      state === "open" &&
      stdio.stdout.readableEnded &&
      upstream?.readableEnded &&
      stdio.stdin.writableFinished &&
      upstream.writableFinished
    )
      finish(true);
  }

  for (const stream of [stdio.stdin, stdio.stdout, stdio.stderr])
    stream.on("error", () => finish(false));
  stdio.stdin.on("finish", maybeFinish);
  stdio.stdout.on("end", maybeFinish);
  stdio.stdout.on("close", () => {
    if (!stdio.stdout.readableEnded) finish(false);
  });
  stdio.stderr.on("end", () => {
    if (state !== "open" || markers) finish(false);
  });

  function open() {
    upstream = dial({
      host: "127.0.0.1",
      port: trustedPort,
      allowHalfOpen: true,
    });
    toHost = limitBytes(guestBytes);
    toGuest = limitBytes(hostBytes);
    for (const stream of [upstream, toHost, toGuest])
      stream.on("error", () => finish(false));
    upstream.on("end", maybeFinish);
    upstream.on("finish", maybeFinish);
    upstream.on("close", () => {
      if (!upstream?.readableEnded || !upstream.writableFinished) finish(false);
    });
    stdio.stdout.pipe(toHost).pipe(upstream);
    upstream.pipe(toGuest).pipe(stdio.stdin);
  }

  stdio.stderr.on("data", (part: Buffer) => {
    if (state === "closed") return;
    if (
      !Buffer.isBuffer(part) ||
      markers.length + part.byteLength > markerLimit
    ) {
      finish(false);
      return;
    }
    markers += part.toString("latin1");
    for (
      let end = markers.indexOf("\n");
      end !== -1;
      end = markers.indexOf("\n")
    ) {
      const line = markers.slice(0, end);
      markers = markers.slice(end + 1);
      if (state === "starting" && line === readyLine) {
        state = "ready";
        ready.resolve();
      } else if (state === "ready" && line === openLine) {
        try {
          state = "open";
          open();
        } catch {
          finish(false);
          return;
        }
      } else {
        finish(false);
        return;
      }
    }
  });
  return {
    ready: ready.promise,
    done: done.promise,
    close: () => finish(false),
  };
}
