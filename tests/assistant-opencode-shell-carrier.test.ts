import { once } from "node:events";
import { Duplex, PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import {
  openCodeGuestShell,
  startOpenCodeGuestShellCarrier,
} from "../src/host/assistant/opencode-shell-carrier";
const nonce = "37".repeat(32);
const command = "printf 'synthetic'";
const socketPath = "/private/tmp/goga-synthetic/shell.sock";
const marker = "GOGA_OC_SHELL_READY_V1\n";
const packet = (text = command, key = nonce) => {
  const bytes = Buffer.from(text);
  const head = Buffer.alloc(4);
  head.writeUInt32BE(bytes.length);
  return Buffer.concat([head, Buffer.from(key, "hex"), bytes]);
};
function fixture() {
  const stdin = new PassThrough(),
    stdout = new PassThrough();
  const hostInput = new PassThrough(),
    hostOutput = new PassThrough();
  const socket = Duplex.from({ readable: hostOutput, writable: hostInput });
  const dial = vi.fn(() => socket),
    stop = vi.fn(),
    authorizeHost = vi.fn();
  const carrier = startOpenCodeGuestShellCarrier(
    {
      nonce,
      command,
      socketPath,
      stdio: { stdin, stdout, stop },
      authorizeHost,
    },
    dial,
  );
  stdout.write(marker.slice(0, 6));
  stdout.write(marker.slice(6));
  return {
    stdin,
    stdout,
    hostInput,
    hostOutput,
    dial,
    stop,
    authorizeHost,
    carrier,
  };
}
describe("the guest native shell carrier", () => {
  it("authorizes one exact command and strips the launch nonce from both directions", async () => {
    const f = fixture();
    expect(openCodeGuestShell).toMatchObject({
      executable: "/lab/control/bash",
      socket: "/lab/control/shell.sock",
      relayArg: "--relay",
    });
    await f.carrier.ready;
    expect(f.dial).not.toHaveBeenCalled();
    expect(f.authorizeHost).not.toHaveBeenCalled();
    f.carrier.activate();
    expect(f.authorizeHost).toHaveBeenCalledExactlyOnceWith(command);
    const hostSaw = once(f.hostInput, "data");
    f.stdout.write(packet().subarray(0, 10));
    f.stdout.write(packet().subarray(10));
    expect(f.dial).toHaveBeenCalledExactlyOnceWith({ path: socketPath });
    const [raw] = await hostSaw;
    expect(raw).toEqual(
      Buffer.concat([packet().subarray(0, 4), Buffer.from(command)]),
    );
    expect(raw.includes(Buffer.from(nonce, "hex"))).toBe(false);
    const output = Buffer.from([1, 0, 0, 0, 2, 97, 98, 3, 0, 0, 0, 1, 7]);
    const received = once(f.stdin, "data");
    f.hostOutput.end(output);
    expect((await received)[0]).toEqual(output);
    await f.carrier.done;
    expect(f.stop).toHaveBeenCalledTimes(1);
  });
  it.each([
    packet(command, "44".repeat(32)),
    packet(command + "; echo wrong"),
    Buffer.concat([packet(), Buffer.from([0])]),
    Buffer.from([0, 2, 0, 0]),
  ])(
    "rejects a wrong or malformed request without dialing the host",
    async (bad) => {
      const f = fixture();
      await f.carrier.ready;
      f.carrier.activate();
      f.stdout.write(bad);
      await expect(f.carrier.done).rejects.toThrow(
        "OpenCode guest shell carrier",
      );
      expect(f.dial).not.toHaveBeenCalled();
    },
  );
  it("cannot dial with unsolicited input or reuse an approval", async () => {
    const first = fixture();
    await first.carrier.ready;
    first.stdout.write(packet());
    await expect(first.carrier.done).rejects.toThrow(
      "OpenCode guest shell carrier",
    );
    expect(first.dial).not.toHaveBeenCalled();
    expect(first.authorizeHost).not.toHaveBeenCalled();
    const f = fixture();
    await f.carrier.ready;
    f.carrier.activate();
    expect(() => f.carrier.activate()).toThrow("OpenCode guest shell carrier");
    f.stdout.write(packet());
    f.stdout.write(packet());
    await expect(f.carrier.done).rejects.toThrow(
      "OpenCode guest shell carrier",
    );
    expect(f.dial).toHaveBeenCalledTimes(1);
  });
  it("rejects incomplete output and cancels a closed pipe", async () => {
    const f = fixture();
    await f.carrier.ready;
    f.carrier.activate();
    f.stdout.write(packet());
    f.hostOutput.end(Buffer.from([1, 0, 0, 0, 5, 7]));
    await expect(f.carrier.done).rejects.toThrow(
      "OpenCode guest shell carrier",
    );
    expect(f.stop).toHaveBeenCalledTimes(1);
    const other = fixture();
    other.carrier.close();
    await expect(other.carrier.done).rejects.toThrow(
      "OpenCode guest shell carrier",
    );
    expect(other.dial).not.toHaveBeenCalled();
  });
});
