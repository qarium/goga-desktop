import { describe, expect, it, vi } from "vitest";
import { AssistantSendQueue } from "../src/renderer/assistant/SendQueue";

function message(id: string) {
  return { id, text: `Message ${id}`, payload: { prompt: id } };
}

describe("AssistantSendQueue", () => {
  it("keeps queued messages in FIFO order within each chat only", () => {
    const queue = new AssistantSendQueue<{ prompt: string }>(() => {});
    const first = message("first");
    const second = message("second");
    const other = message("other");

    expect(queue.add("account-a/topic-x", first)).toBe(true);
    expect(queue.add("account-b/topic-x", other)).toBe(true);
    expect(queue.add("account-a/topic-x", second)).toBe(true);
    expect(queue.peek("account-a/topic-x")).toEqual(first);

    expect(queue.remove("account-a/topic-x", first.id)).toBe(true);
    expect(queue.peek("account-a/topic-x")).toEqual(second);
    expect(queue.peek("account-b/topic-x")).toEqual(other);
  });

  it("pauses before enqueue and does not expose the queued head until resumed", () => {
    const queue = new AssistantSendQueue<{ prompt: string }>(() => {});
    const next = message("next");

    queue.pause("chat");
    queue.add("chat", next);
    expect(queue.get("chat")).toEqual({ paused: true, items: [next] });
    expect(queue.peek("chat")).toBeUndefined();

    queue.resume("chat");
    expect(queue.peek("chat")).toEqual(next);
  });

  it("releases an empty queue when resumed or cleared and keeps a stable empty snapshot", () => {
    const queue = new AssistantSendQueue<{ prompt: string }>(() => {});
    const empty = queue.get("chat");

    queue.pause("chat");
    expect(queue.get("chat")).toEqual({ paused: true, items: [] });
    queue.resume("chat");
    expect(queue.get("chat")).toBe(empty);

    queue.pause("chat");
    queue.add("chat", message("next"));
    queue.clear("chat");
    expect(queue.get("chat")).toBe(empty);
    expect(queue.get("unseen")).toBe(empty);
  });

  it("publishes detached stable snapshots and notifies only upon real changes", () => {
    const onChange = vi.fn();
    const queue = new AssistantSendQueue<{ prompt: string }>(onChange);
    const first = message("first");
    queue.add("chat", first);
    const snapshot = queue.get("chat");
    first.text = "overwritten";

    expect(queue.get("chat")).toBe(snapshot);
    expect(snapshot.items[0].text).toBe("Message first");
    expect(queue.add("chat", message("first"))).toBe(false);
    expect(queue.remove("chat", "missing")).toBe(false);
    queue.resume("chat");
    queue.clear("unseen");
    expect(onChange).toHaveBeenCalledTimes(1);

    queue.pause("chat");
    queue.pause("chat");
    queue.remove("chat", first.id);
    expect(snapshot.paused).toBe(false);
    expect(snapshot.items).toHaveLength(1);
    expect(queue.get("chat")).toEqual({ paused: true, items: [] });
    expect(onChange).toHaveBeenCalledTimes(3);
  });

  it("holds a confirmed unrecorded send ahead of later items without automatically retrying it", () => {
    const queue = new AssistantSendQueue<{ prompt: string }>(() => {});
    const first = message("first");
    const next = message("next");
    queue.add("chat", first);
    queue.remove("chat", first.id);
    queue.add("chat", next);
    queue.hold("chat", first);
    queue.hold("chat", first);
    expect(queue.get("chat")).toEqual({ paused: true, items: [first, next] });
    expect(queue.peek("chat")).toBeUndefined();
    queue.resume("chat");
    expect(queue.peek("chat")).toEqual(first);
  });

  it("enforces chat and overall limits without dropping existing messages", () => {
    const queue = new AssistantSendQueue<{ prompt: string }>(() => {});

    for (let i = 0; i < 6; i++) {
      for (let j = 0; j < 8; j++) {
        expect(queue.add(`chat-${i}`, message(`${i}:${j}`))).toBe(true);
      }
      expect(queue.add(`chat-${i}`, message("overflow"))).toBe(false);
    }
    expect(queue.add("new-chat", message("overflow"))).toBe(false);
    expect(queue.get("chat-0").items.map((item) => item.id)).toEqual([
      "0:0", "0:1", "0:2", "0:3", "0:4", "0:5", "0:6", "0:7",
    ]);

    queue.clear("chat-3");
    expect(queue.add("new-chat", message("now-fits"))).toBe(true);
  });
});
