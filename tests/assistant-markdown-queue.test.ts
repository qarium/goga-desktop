import { describe, it, expect, vi } from "vitest";
import type { Token } from "marked";
import { createAssistantMarkdownQueue } from "../src/renderer/assistant/chat-markdown-queue";
import {
  MARKDOWN_MAX_CHARACTERS,
  MARKDOWN_PARSE_TIMEOUT,
} from "../src/renderer/history-markdown-limits";

const flush = async () => {
  await Promise.resolve();
};
const tokens = (value: string): Token[] => [
  { type: "text", raw: value, text: value },
];

class FakeWorker {
  onmessage: ((ev: { data: unknown }) => void) | null = null;
  onmessageerror: (() => void) | null = null;
  onerror: ((error: { preventDefault: () => void }) => void) | null = null;
  postMessage = vi.fn<(input: { text: string }) => void>();
  terminate = vi.fn();
  respond(value: string) {
    this.onmessage?.({ data: { ok: true, tokens: tokens(value) } });
  }
}

function fixture() {
  const workers: FakeWorker[] = [];
  const parse = createAssistantMarkdownQueue(() => {
    const worker = new FakeWorker();
    workers.push(worker);
    return worker as unknown as Worker;
  });
  return { workers, parse };
}

describe("assistant message Markdown queue", () => {
  it("shows a 30-message history with only one worker and one job in flight", async () => {
    const { workers, parse } = fixture();
    const submitted = Array.from({ length: 30 }, (_, i) =>
      parse("message-" + i, new AbortController().signal),
    );
    await flush();
    expect(workers).toHaveLength(1);
    const worker = workers[0];
    for (let i = 0; i < 30; i++) {
      expect(worker.postMessage).toHaveBeenCalledTimes(i + 1);
      expect(worker.postMessage).toHaveBeenLastCalledWith({
        text: "message-" + i,
      });
      worker.respond("message-" + i);
      await flush();
    }
    expect(await Promise.all(submitted)).toEqual(
      Array.from({ length: 30 }, (_, i) => tokens("message-" + i)),
    );
    expect(workers).toHaveLength(1);
    expect(worker.terminate).toHaveBeenCalledOnce();
  });

  it("removes queued cancellations and fences a late reply from an aborted active worker", async () => {
    const { workers, parse } = fixture();
    const active = new AbortController(),
      queued = new AbortController(),
      current = new AbortController();
    const old = parse("private-old", active.signal);
    const oldWaiting = parse("private-queued", queued.signal);
    const next = parse("current-public", current.signal);
    const discardedActive = expect(old).rejects.toThrow();
    const discardedQueued = expect(oldWaiting).rejects.toThrow();
    await flush();
    expect(workers).toHaveLength(1);
    const late = workers[0].onmessage;
    queued.abort();
    expect(workers[0].terminate).not.toHaveBeenCalled();
    active.abort();
    await flush();
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(workers).toHaveLength(2);
    expect(workers[1].postMessage).toHaveBeenCalledExactlyOnceWith({
      text: "current-public",
    });
    late?.({ data: { ok: true, tokens: tokens("private-old") } });
    workers[1].respond("current-public");
    await expect(next).resolves.toEqual(tokens("current-public"));
    await discardedActive;
    await discardedQueued;
  });

  it("kills a timed-out worker and advances a valid queued message without leaking input", async () => {
    vi.useFakeTimers();
    try {
      const { workers, parse } = fixture();
      const controller = new AbortController();
      const stuck = parse("untrusted stuck input", controller.signal);
      const verified = parse("good Markdown", controller.signal);
      const timedOut = expect(stuck).rejects.toThrow();
      await flush();
      await vi.advanceTimersByTimeAsync(MARKDOWN_PARSE_TIMEOUT);
      await timedOut;
      expect(workers[0].terminate).toHaveBeenCalledOnce();
      expect(workers).toHaveLength(2);
      workers[1].respond("good Markdown");
      await expect(verified).resolves.toEqual(tokens("good Markdown"));
    } finally {
      vi.useRealTimers();
    }
  });

  it("rejects oversized and malformed Markdown and never pins the queue on an unhealthy worker", async () => {
    const { workers, parse } = fixture();
    const controller = new AbortController();
    await expect(
      parse("x".repeat(MARKDOWN_MAX_CHARACTERS + 1), controller.signal),
    ).rejects.toThrow();
    expect(workers).toHaveLength(0);
    const malformed = parse("invalid protocol", controller.signal);
    const next = parse("next", controller.signal);
    const failure = expect(malformed).rejects.toThrow();
    await flush();
    workers[0].onmessage?.({ data: { ok: true, tokens: "not tokens" } });
    await failure;
    await flush();
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    expect(workers).toHaveLength(2);
    workers[1].respond("next");
    await expect(next).resolves.toEqual(tokens("next"));
  });

  it("bounds queued work and releases pending Markdown on cancellation", async () => {
    const { workers, parse } = fixture();
    const controllers = Array.from({ length: 64 }, () => new AbortController());
    const accepted = controllers.map(({ signal }) => parse("message", signal));
    const settled = Promise.allSettled(accepted);
    await expect(
      parse("excess", new AbortController().signal),
    ).rejects.toThrow();
    expect(workers).toHaveLength(1);
    for (const controller of controllers) controller.abort();
    expect((await settled).every((value) => value.status === "rejected")).toBe(
      true,
    );
    expect(workers[0].terminate).toHaveBeenCalledOnce();
    await expect(
      parse("already abandoned", controllers[0].signal),
    ).rejects.toThrow();
  });
});
