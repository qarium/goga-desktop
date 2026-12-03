import { expect, test, vi } from "vitest";
import { openCodeAcpStdio } from "../src/host/assistant/opencode-acp-stdio";

const limit = 512 * 1024;
const encode = (text: string) => new TextEncoder().encode(text);
const frame = { jsonrpc: "2.0" as const, id: 1, result: { text: "Код 🍀" } };
const row = (value: unknown) => encode(JSON.stringify(value) + "\n");

function input(chunks: Uint8Array[], keepOpen = false) {
  let index = 0;
  const cancel = vi.fn();
  return {
    stream: new ReadableStream<Uint8Array>({
      pull(controller) {
        const next = chunks[index++];
        if (next) controller.enqueue(next);
        else if (!keepOpen) controller.close();
      },
      cancel,
    }, { highWaterMark: 0 }),
    cancel,
    consumed: () => index,
  };
}

test("decodes one NDJSON frame at a time across byte splits, accepts only a first BOM and CRLF", async () => {
  const first = encode("\uFEFF" + JSON.stringify(frame) + "\r\n");
  const utf8Start = first.indexOf(0xd0);
  const wire = input([first.subarray(0, 1), first.subarray(1, utf8Start + 1),
    first.subarray(utf8Start + 1), encode(JSON.stringify({ ...frame, id: 2 }) + "\n" + JSON.stringify({ ...frame, id: 3 }) + "\n")]);
  const reader = openCodeAcpStdio(new WritableStream(), wire.stream).readable.getReader();
  await expect(reader.read()).resolves.toEqual({ done: false, value: frame });
  await expect(reader.read()).resolves.toEqual({ done: false, value: { ...frame, id: 2 } });
  await expect(reader.read()).resolves.toEqual({ done: false, value: { ...frame, id: 3 } });
  await expect(reader.read()).resolves.toMatchObject({ done: true });
});

test("malformed JSON, invalid UTF-8, later BOM, and invalid frame shapes terminate without logging or consuming later input", async () => {
  const errors = vi.spyOn(console, "error").mockImplementation(() => {});
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    const badUtf8 = row({ invalid: "placeholder" });
    badUtf8[badUtf8.indexOf(0x70)] = 0xff;
    for (const malformed of [
      encode("{\"secret\": synthetic-private-value}\n"),
      badUtf8,
      encode("\uFEFF\"secret\"\n"),
      encode("\uFEFF" + JSON.stringify(frame) + "\n"),
      encode("[]\n"),
    ]) {
      const wire = input([row(frame), malformed, row(frame)], true);
      const framed = openCodeAcpStdio(new WritableStream(), wire.stream);
      const reader = framed.readable.getReader();
      await expect(reader.read()).resolves.toMatchObject({ value: frame });
      await expect(reader.read()).resolves.toMatchObject({ done: true });
      expect(framed.transportFailure.reason).toBe("acpProtocol");
      expect(wire.consumed()).toBe(2);
      expect(wire.cancel).toHaveBeenCalledTimes(1);
    }
    expect(errors).not.toHaveBeenCalled();
    expect(warnings).not.toHaveBeenCalled();
  } finally {
    errors.mockRestore();
    warnings.mockRestore();
  }
});

test("bounds retained partial rows and individual chunks; does not wait for a delimiter after overflow", async () => {
  const rowPart = new Uint8Array(limit / 2).fill(0x78);
  for (const chunks of [
    [new Uint8Array(limit + 2)],
    [rowPart, rowPart, new Uint8Array([0x78])],
  ]) {
    const wire = input([...chunks, row(frame)], true);
    const framed = openCodeAcpStdio(new WritableStream(), wire.stream);
    const reader = framed.readable.getReader();
    await expect(reader.read()).resolves.toMatchObject({ done: true });
    expect(framed.transportFailure.reason).toBe("acpProtocol");
    expect(wire.consumed()).toBe(chunks.length);
    expect(wire.cancel).toHaveBeenCalledTimes(1);
  }
  const truncated = input([row(frame).subarray(0, -1)]);
  const reader = openCodeAcpStdio(new WritableStream(), truncated.stream).readable.getReader();
  await expect(reader.read()).resolves.toMatchObject({ done: true });
});

test("emits a single bounded UTF-8 row and refuses oversize output before writing any of it", async () => {
  const written: Uint8Array[] = [];
  const stream = openCodeAcpStdio(new WritableStream({ write(chunk) { written.push(chunk); } }), input([], true).stream);
  const writer = stream.writable.getWriter();
  await writer.write(frame);
  expect(written).toEqual([row(frame)]);
  await expect(writer.write({ ...frame, result: "🍀".repeat(limit / 3) })).rejects.toThrow("Invalid OpenCode ACP output");
  expect(written).toHaveLength(1);
  expect(stream.transportFailure.reason).toBe("acpProtocol");
  await stream.readable.cancel();
});

test("describes EOF and reader/writer loss without retaining the underlying exception", async () => {
  const eof = openCodeAcpStdio(new WritableStream(), input([]).stream);
  await expect(eof.readable.getReader().read()).resolves.toMatchObject({done: true});
  expect(eof.transportFailure.reason).toBe("acpTransport");

  const raw = new ReadableStream<Uint8Array>({
    pull(controller) { controller.error(Error("private reader cause")); },
  });
  const brokenReader = openCodeAcpStdio(new WritableStream(), raw);
  await expect(brokenReader.readable.getReader().read()).resolves.toMatchObject({done: true});
  expect(brokenReader.transportFailure.reason).toBe("acpTransport");

  const brokenWriter = openCodeAcpStdio(new WritableStream({
    write() { throw Error("private writer cause"); },
  }), input([], true).stream);
  await expect(brokenWriter.writable.getWriter().write(frame)).rejects.toThrow("output unavailable");
  expect(brokenWriter.transportFailure.reason).toBe("acpTransport");
  await brokenWriter.readable.cancel();
});
