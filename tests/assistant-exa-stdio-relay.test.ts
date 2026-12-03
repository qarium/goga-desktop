import { once } from "node:events";
import { Duplex, PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  exaGuestRelay,
  startExaStdioRelay,
} from "../src/host/assistant/exa-stdio-relay";

const ready = "GOGA_EXA_RELAY_READY_V1\n";
const open = "GOGA_EXA_RELAY_OPEN_V1\n";
const port = 49123;

function fixture() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const towardExa = new PassThrough();
  const fromExa = new PassThrough();
  const host = Duplex.from({ readable: fromExa, writable: towardExa });
  const dial = vi.fn(() => host);
  const stop = vi.fn();
  const relay = startExaStdioRelay(port, { stdin, stdout, stderr, stop }, dial);
  return { stdin, stdout, stderr, towardExa, fromExa, dial, stop, relay };
}

describe("the single-use Exa stdio byte relay", () => {
  it("exposes only the fixed role and the exact host loopback destination", async () => {
    const f = fixture();
    expect(exaGuestRelay).toMatchObject({ role: "exa-v1", port: 19730 });
    f.stderr.write(ready.slice(0, 4));
    expect(f.dial).not.toHaveBeenCalled();
    f.stderr.write(ready.slice(4));
    await f.relay.ready;
    expect(f.dial).not.toHaveBeenCalled();
    f.stderr.write(open);
    expect(f.dial).toHaveBeenCalledExactlyOnceWith({
      host: "127.0.0.1",
      port,
      allowHalfOpen: true,
    });

    const raw = Buffer.from([0, 255, 3, 128, 10, 13, 22]);
    const request = once(f.towardExa, "data");
    const response = once(f.stdin, "data");
    f.stdout.write(raw);
    f.fromExa.write(raw);
    expect((await request)[0]).toEqual(raw);
    expect((await response)[0]).toEqual(raw);
    f.fromExa.end();
    f.stdout.end();
    f.stdin.resume();
    f.towardExa.resume();
    await f.relay.done;
    expect(f.stop).toHaveBeenCalledTimes(1);
  });

  it.each([open, "READY\n", ready + "OPEN 127.0.0.1 12345\n", "a".repeat(129)])(
    "rejects a malformed or out-of-order marker without opening a socket",
    async (marker) => {
      const f = fixture();
      f.stderr.write(marker);
      await expect(f.relay.done).rejects.toThrow("Exa byte relay");
      expect(f.dial).not.toHaveBeenCalled();
      expect(f.stop).toHaveBeenCalledTimes(1);
    },
  );

  it("refuses a second connection without dialing again", async () => {
    const f = fixture();
    f.stderr.write(ready + open + open);
    await expect(f.relay.done).rejects.toThrow("Exa byte relay");
    expect(f.dial).toHaveBeenCalledTimes(1);
    expect(f.stop).toHaveBeenCalledTimes(1);
  });

  it("bounds data before forwarding it in both directions", async () => {
    for (const direction of ["guest", "host"]) {
      const f = fixture();
      f.stderr.write(ready + open);
      const source = direction === "guest" ? f.stdout : f.fromExa;
      const target = direction === "guest" ? f.towardExa : f.stdin;
      const oversizedChunk = Buffer.alloc(
        (direction === "guest" ? 64 : 512) * 1024 + 1,
      );
      source.write(oversizedChunk);
      await expect(f.relay.done).rejects.toThrow("Exa byte relay");
      expect(target.read()).toBeNull();
      expect(f.stop).toHaveBeenCalledTimes(1);
    }
  });

  it("cancels a relay before readiness and calls cleanup only once", async () => {
    const f = fixture();
    f.relay.close();
    f.relay.close();
    await expect(f.relay.ready).rejects.toThrow("Exa byte relay");
    await expect(f.relay.done).rejects.toThrow("Exa byte relay");
    expect(f.dial).not.toHaveBeenCalled();
    expect(f.stop).toHaveBeenCalledTimes(1);
  });
});
