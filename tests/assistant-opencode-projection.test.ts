import { PassThrough } from "node:stream";
import { EventEmitter } from "node:events";
import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { expect, it, vi } from "vitest";
import { openCodeProjectProjection } from "../src/host/assistant/opencode-projection";

const child = (response: Buffer = Buffer.alloc(0)) => {
  const stdin = new PassThrough(), stdout = new PassThrough(), stderr = new PassThrough();
  const proc = Object.assign(new EventEmitter(), { stdin, stdout, stderr, kill: vi.fn() });
  const received: Buffer[] = [];
  stdin.on("data", (bytes) => received.push(bytes));
  stdin.on("end", async () => {
    stdout.write(response);
    stdout.end(); stderr.end(); proc.emit("close", 0);
  });
  return { proc: proc as unknown as ChildProcessWithoutNullStreams, received };
};
const guest = { id: "b".repeat(64), assertReady: async () => {} };
const relative = ".goga/pipelines/fixture.yml";
const signal = new AbortController().signal;

it("seeds one exact projection and returns only that file's new UTF-8 bytes", async () => {
  const put = child(), get = child(Buffer.from("name: new\n"));
  const execProcess = vi.fn<(_: readonly string[]) => Promise<ChildProcessWithoutNullStreams>>()
    .mockResolvedValueOnce(put.proc).mockResolvedValueOnce(get.proc);
  const file = openCodeProjectProjection({ execProcess }, guest, relative);
  await expect(file.seed("name: old\n", signal)).resolves.toBeUndefined();
  await expect(file.read(signal)).resolves.toBe("name: new\n");
  expect(execProcess.mock.calls).toEqual([
    [["exec", "-i", guest.id, "/usr/local/bin/python3", "-I", "/lab/control/projection.py", "seed", relative]],
    [["exec", "-i", guest.id, "/usr/local/bin/python3", "-I", "/lab/control/projection.py", "read", relative]],
  ]);
  expect(Buffer.concat(put.received).toString()).toBe("name: old\n");
  expect(get.received).toEqual([]);
  await expect(file.seed("not again", signal)).rejects.toThrow();
});

it("rejects invalid path, oversize seed, sensitive text, non-UTF8 or on-disk amplification", async () => {
  const put = child(), badUtf = child(Buffer.from([0xc3, 0x28])), oversized = child(Buffer.alloc(49153, 97));
  const execProcess = vi.fn<(_: readonly string[]) => Promise<ChildProcessWithoutNullStreams>>()
    .mockResolvedValueOnce(put.proc).mockResolvedValueOnce(badUtf.proc).mockResolvedValueOnce(oversized.proc);
  expect(() => openCodeProjectProjection({ execProcess },guest,"../../other")).toThrow();
  expect(() => openCodeProjectProjection({ execProcess },guest,".git/config")).toThrow();
  const file = openCodeProjectProjection({ execProcess },guest,relative);
  await expect(file.read(signal)).rejects.toThrow();
  await expect(file.seed("z".repeat(49153), signal)).rejects.toThrow();
  expect(execProcess).not.toHaveBeenCalled();
  await file.seed("old\n", signal);
  await expect(file.read(signal)).rejects.toThrow();
  await expect(file.read(signal)).rejects.toThrow();
  expect(oversized.proc.kill).toHaveBeenCalled();
});
