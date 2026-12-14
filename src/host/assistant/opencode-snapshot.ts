import type { ChildProcessWithoutNullStreams } from "node:child_process";

// A settled SQLite image, shared by native capture, restore and vault storage.
// The bundled SDK worker enforces the same size before handing it to Main.
export const openCodeCheckpointBytes = 32 * 1024 ** 2;
export const openCodeSnapshotGuest = Object.freeze({
  resource: "opencode-snapshot.py",
  path: "/lab/opencode-snapshot.py",
  maxBytes: openCodeCheckpointBytes,
});

const sqlite = Buffer.from("SQLite format 3\x00");
const fixedTimeoutMs = 25_000;
const missing = () => new Error("OpenCode guest snapshot unavailable");
const validSession = (id: string) => /^ses_[A-Za-z0-9_-]{8,128}$/.test(id);

interface VerifiedGuest {
  id: string;
  assertReady(): Promise<void>;
}
interface LocalEngine {
  execProcess(args: readonly string[]): Promise<ChildProcessWithoutNullStreams>;
}

export function openCodeGuestSnapshots(
  engine: LocalEngine,
  guest: VerifiedGuest,
  options: { loopbackToken?: string } = {},
) {
  if (!/^[a-f0-9]{64}$/.test(guest.id)) throw missing();
  const token = options.loopbackToken;
  if (token !== undefined && !/^[a-f0-9]{64}$/.test(token)) throw missing();
  const forbidden = token
    ? [
        Buffer.from(token),
        Buffer.from(token, "hex"),
        Buffer.from(Buffer.from(token).toString("base64")),
      ]
    : [];

  function validImage(bytes: Buffer) {
    if (
      bytes.length < 512 ||
      bytes.length > openCodeSnapshotGuest.maxBytes ||
      !bytes.subarray(0, 16).equals(sqlite) ||
      bytes[18] !== 1 ||
      bytes[19] !== 1 ||
      bytes.readUInt32BE(36) !== 0 ||
      forbidden.some((value) => bytes.includes(value))
    )
      throw missing();
    const rawPageSize = bytes.readUInt16BE(16);
    const pageSize = rawPageSize === 1 ? 65_536 : rawPageSize;
    if (
      pageSize < 512 ||
      pageSize > 65_536 ||
      (pageSize & (pageSize - 1)) !== 0 ||
      bytes.readUInt32BE(28) * pageSize !== bytes.length
    )
      throw missing();
    return bytes;
  }

  async function transfer(
    mode: "capture" | "restore",
    sessionId: string,
    source?: Buffer,
    signal?: AbortSignal,
  ) {
    if (!validSession(sessionId) || signal?.aborted) throw missing();
    await guest.assertReady();
    if (signal?.aborted) throw missing();
    const child = await engine.execProcess([
      "exec",
      "-i",
      guest.id,
      "/usr/local/bin/python3",
      "-I",
      openCodeSnapshotGuest.path,
      mode,
      sessionId,
    ]);
    const result = await new Promise<Buffer>((resolve, reject) => {
      let finished = false;
      let size = 0;
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => finish(false), fixedTimeoutMs).unref();
      const abort = () => finish(false);
      function finish(ok: boolean) {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", abort);
        if (ok) {
          resolve(Buffer.concat(chunks, size));
        } else {
          child.stdin.destroy();
          child.stdout.destroy();
          child.stderr.destroy();
          child.kill("SIGTERM");
          reject(missing());
        }
      }
      child.on("error", abort);
      child.stdin.on("error", abort);
      child.stdout.on("error", abort);
      child.stderr.on("error", abort);
      child.stderr.resume(); // Discard untrusted output; never log snapshot contents.
      child.stdout.on("data", (chunk: Buffer) => {
        if (finished) return;
        if (
          !Buffer.isBuffer(chunk) ||
          size + chunk.length >
            (mode === "capture" ? openCodeSnapshotGuest.maxBytes : 0)
        ) {
          finish(false);
          return;
        }
        size += chunk.length;
        chunks.push(chunk);
      });
      child.once("close", (code) => finish(code === 0));
      signal?.addEventListener("abort", abort, { once: true });
      if (signal?.aborted) abort();
      else child.stdin.end(source);
    });
    if (signal?.aborted) throw missing();
    await guest.assertReady();
    if (signal?.aborted) throw missing();
    return result;
  }

  return {
    async capture(sessionId: string, signal?: AbortSignal) {
      return validImage(
        await transfer("capture", sessionId, undefined, signal),
      );
    },
    async restore(
      sessionId: string,
      snapshot: Uint8Array,
      signal?: AbortSignal,
    ) {
      if (
        snapshot.byteLength > openCodeSnapshotGuest.maxBytes ||
        signal?.aborted
      )
        throw missing();
      await transfer(
        "restore",
        sessionId,
        validImage(Buffer.from(snapshot)),
        signal,
      );
    },
  };
}
