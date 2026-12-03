import {
  spawnSync,
  type ChildProcessWithoutNullStreams,
} from "node:child_process";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  openCodeGuestSnapshots,
  openCodeSnapshotGuest,
} from "../src/host/assistant/opencode-snapshot";
const session = "ses_abcdefgh12345678";
const guestId = "a".repeat(64);
const loopback = "2".repeat(64);
function sqlite() {
  const bytes = Buffer.alloc(512);
  bytes.write("SQLite format 3\x00");
  bytes.writeUInt16BE(512, 16);
  bytes[18] = bytes[19] = 1;
  bytes.writeUInt32BE(1, 28);
  return bytes;
}
function fixture(captured: Buffer = sqlite(), exit = 0) {
  let received = Buffer.alloc(0);
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
    exitCode: null,
    signalCode: null,
  });
  child.stdin.on("data", (chunk) => {
    received = Buffer.concat([received, chunk]);
  });
  child.stdin.on("finish", () => {
    child.stdout.end(captured);
    setImmediate(() => child.emit("close", exit));
  });
  const engine = {
    execProcess: vi.fn(
      async () => child as unknown as ChildProcessWithoutNullStreams,
    ),
  };
  const guest = { id: guestId, assertReady: vi.fn(async () => {}) };
  const snap = openCodeGuestSnapshots(engine, guest, {
    loopbackToken: loopback,
  });
  return { snap, engine, guest, child, received: () => received };
}
describe("native OpenCode single-session guest snapshots", () => {
  it("copies live SQLite WAL state and validates fresh restore in a real offline fixture", () => {
    const local = (relative: string) =>
      fileURLToPath(new URL(relative, import.meta.url));
    const proof = spawnSync(
      process.platform === "darwin" ? "/usr/bin/python3" : "python3",
      [
        "-I",
        "-B",
        local("./fixtures/opencode-snapshot-guest-test.py"),
        local("../resources/assistant/opencode-snapshot.py"),
      ],
      { timeout: 10_000 },
    );
    expect(proof.status, proof.stderr?.toString()).toBe(0);
  });
  it("captures only the bounded SQLite image through the fixed verified guest command", async () => {
    const f = fixture();
    expect(openCodeSnapshotGuest).toMatchObject({
      resource: "opencode-snapshot.py",
      path: "/lab/opencode-snapshot.py",
    });
    expect(await f.snap.capture(session)).toEqual(sqlite());
    expect(f.engine.execProcess).toHaveBeenCalledExactlyOnceWith([
      "exec",
      "-i",
      guestId,
      "/usr/local/bin/python3",
      "-I",
      "/lab/opencode-snapshot.py",
      "capture",
      session,
    ]);
    expect(f.guest.assertReady).toHaveBeenCalledTimes(2);
    expect(f.received()).toHaveLength(0);
  });
  it("restores from bytes only with the same exact guest command and rejects bad IDs", async () => {
    const f = fixture(Buffer.alloc(0));
    await f.snap.restore(session, sqlite());
    expect(f.engine.execProcess).toHaveBeenCalledExactlyOnceWith([
      "exec",
      "-i",
      guestId,
      "/usr/local/bin/python3",
      "-I",
      "/lab/opencode-snapshot.py",
      "restore",
      session,
    ]);
    expect(f.received()).toEqual(sqlite());
    await expect(f.snap.restore("../../unsafe", sqlite())).rejects.toThrow(
      "OpenCode guest snapshot",
    );
    expect(f.engine.execProcess).toHaveBeenCalledTimes(1);
  });
  it("rejects bearer, WAL headers, trailing bytes and a failed helper", async () => {
    const secret = sqlite();
    secret.write(loopback, 220);
    const wal = sqlite();
    wal[18] = 2;
    for (const bytes of [
      secret,
      wal,
      Buffer.concat([sqlite(), Buffer.from("extra")]),
    ]) {
      await expect(fixture(bytes).snap.capture(session)).rejects.toThrow(
        "OpenCode guest snapshot",
      );
      const f = fixture();
      await expect(f.snap.restore(session, bytes)).rejects.toThrow(
        "OpenCode guest snapshot",
      );
      expect(f.engine.execProcess).not.toHaveBeenCalled();
    }
    await expect(fixture(sqlite(), 1).snap.capture(session)).rejects.toThrow(
      "OpenCode guest snapshot",
    );
  });
  it("does not run on a cancelled guest binding", async () => {
    const f = fixture();
    const c = new AbortController();
    c.abort();
    await expect(f.snap.capture(session, c.signal)).rejects.toThrow(
      "OpenCode guest snapshot",
    );
    expect(f.engine.execProcess).not.toHaveBeenCalled();
  });
});
