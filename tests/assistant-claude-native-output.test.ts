import { once } from "node:events";
import { expect, it } from "vitest";
import { compileClaudeNativeOutputMask } from "../src/host/assistant/claude-native-output";

type Mask = ReturnType<typeof compileClaudeNativeOutputMask>;

async function capture(mask: Mask, inputs: readonly Buffer[]) {
  const stream = mask.createStream();
  const chunks: Buffer[] = [];
  stream.on("data", (chunk: Buffer) => chunks.push(chunk));
  const done = once(stream, "end");
  for (const input of inputs) stream.write(input);
  stream.end();
  await done;
  return Buffer.concat(chunks);
}

it("masks exact declared UTF-8 values at every byte boundary, not guessed secrets", async () => {
  const input = Buffer.from("始α🙂β; NOPASSWD: token fixture; финал");
  const expected = "始[redacted]; NOPASSWD: token fixture; финал";
  const mask = compileClaudeNativeOutputMask(["α🙂β", "unused", "α🙂β"]);
  for (let offset = 0; offset < input.length; offset++) {
    const chunks = [input.subarray(0, offset), input.subarray(offset)];
    expect((await capture(mask, chunks)).toString()).toBe(expected);
  }
  expect(
    (
      await capture(
        mask,
        [...input].map((b) => Buffer.from([b])),
      )
    ).toString(),
  ).toBe(expected);
});

it("masks the full union of overlapping and adjacent literals, including suffix matches and EOF", async () => {
  const mask = compileClaudeNativeOutputMask(["ab", "bcd", "c", "de", "Q"]);
  const input = Buffer.from("xabcdexabQ;yabc");
  expect(
    (
      await capture(
        mask,
        [...input].map((b) => Buffer.from([b])),
      )
    ).toString(),
  ).toBe("x•••x•••;y•••");
});

it("does not recreate a marked value by inserting or deleting a placeholder", async () => {
  for (const secrets of [
    ["xx", "a[redacted]z"],
    ["xx", "[", "•", "az"],
  ]) {
    const text = (
      await capture(compileClaudeNativeOutputMask(secrets), [
        Buffer.from("a"),
        Buffer.from("xx"),
        Buffer.from("z"),
      ])
    ).toString();
    for (const value of secrets) expect(text.includes(value)).toBe(false);
    expect(text).not.toBe("axxz");
  }
});

it("streams a long safe prefix and keeps independent state for each capture", async () => {
  const mask = compileClaudeNativeOutputMask(["split-marker"]);
  const out = mask.createStream(),
    err = mask.createStream();
  const stdout: Buffer[] = [],
    stderr: Buffer[] = [];
  out.on("data", (chunk) => stdout.push(chunk));
  err.on("data", (chunk) => stderr.push(chunk));
  const done = Promise.all([once(out, "end"), once(err, "end")]);
  const prefix = "safe-prefix\n".repeat(16_384);
  out.write(prefix + "split-");
  expect(Buffer.concat(stdout).length).toBeGreaterThan(100_000);
  err.end("marker");
  out.end("marker");
  await done;
  expect(Buffer.concat(stdout).toString()).toBe(prefix + "[redacted]");
  expect(Buffer.concat(stderr).toString()).toBe("marker");
});

it("keeps untouched binary bytes and treats absent or empty values as a no-op", async () => {
  const a = Buffer.from([0x00, 0xff, 0x81]),
    b = Buffer.from("masked");
  const c = Buffer.from([0xfc, 0x00, 0xc0]);
  const input = Buffer.concat([a, b, c]);
  expect(
    await capture(compileClaudeNativeOutputMask(["", ""]), [input]),
  ).toEqual(input);
  expect(
    await capture(compileClaudeNativeOutputMask(["masked"]), [input]),
  ).toEqual(Buffer.concat([a, Buffer.from("[redacted]"), c]));
});

it("fails closed on malformed configuration before a stream is created", () => {
  expect(() => compileClaudeNativeOutputMask(["\ud800"])).toThrow(
    /configuration/i,
  );
  expect(() =>
    compileClaudeNativeOutputMask([null as unknown as string]),
  ).toThrow(/configuration/i);
  expect(() =>
    compileClaudeNativeOutputMask(undefined as unknown as string[]),
  ).toThrow(/configuration/i);
  expect(() => compileClaudeNativeOutputMask(["x".repeat(65_537)])).toThrow(
    /configuration/i,
  );
  expect(() =>
    compileClaudeNativeOutputMask(
      Array.from({ length: 257 }, (_, i) => String(i)),
    ),
  ).toThrow(/configuration/i);
});

it("matches a whole-input reference across mixed overlapping and disjoint ranges", async () => {
  const secrets = ["wxy", "xx", "xyzxyz", "zw", "yyz", "zy", "wxz"];
  const mask = compileClaudeNativeOutputMask(secrets);
  let seed = 9375;
  const next = (max: number) => {
    seed = (1664525 * seed + 1013904223) >>> 0;
    return (seed >>> 10) % max;
  };
  for (let row = 0; row < 50; row++) {
    const text = Array.from(
      { length: next(250) },
      () => "wxyz| "[next(6)],
    ).join("");
    const marks = Array.from({ length: text.length }, () => false);
    for (let offset = 0; offset < text.length; offset++) {
      for (const value of secrets) {
        if (text.startsWith(value, offset))
          marks.fill(true, offset, offset + value.length);
      }
    }
    const expected = [...text]
      .map((value, i) => (!marks[i] ? value : marks[i - 1] ? "" : "[redacted]"))
      .join("");
    const input = Buffer.from(text);
    const chunks: Buffer[] = [];
    for (let start = 0; start < input.length;) {
      const size = 1 + next(13);
      chunks.push(input.subarray(start, start + size));
      start += size;
    }
    expect((await capture(mask, chunks)).toString()).toBe(expected);
  }
});
