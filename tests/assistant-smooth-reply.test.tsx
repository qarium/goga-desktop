// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssistantSmoothReply } from "../src/renderer/assistant/AssistantSmoothReply";

vi.mock("../src/renderer/assistant/AssistantStreamingMarkdown", () => ({
  AssistantStreamingMarkdown: ({ text }: { text: string }) => (
    <div data-testid="stream">{text}</div>
  ),
}));

let now: number;
let id: number;
let frames: Map<number, FrameRequestCallback>;
let listeners: Set<() => void>;
let motion: { matches: boolean };
const read = () => screen.getByTestId("stream").textContent ?? "";
const advance = (ms: number) => {
  act(() => {
    now += ms;
    const ready = [...frames.values()];
    frames.clear();
    for (const frame of ready) frame(now);
  });
};
const reduceMotion = (enabled: boolean) => {
  act(() => {
    motion.matches = enabled;
    for (const listener of listeners) listener();
  });
};

beforeEach(() => {
  now = 0;
  id = 0;
  frames = new Map();
  listeners = new Set();
  motion = { matches: false };
  vi.spyOn(performance, "now").mockImplementation(() => now);
  vi.stubGlobal("requestAnimationFrame", (run: FrameRequestCallback) => {
    frames.set(++id, run);
    return id;
  });
  vi.stubGlobal("cancelAnimationFrame", (frame: number) =>
    frames.delete(frame),
  );
  vi.stubGlobal("matchMedia", () => ({
    get matches() {
      return motion.matches;
    },
    addEventListener: (_event: string, listener: () => void) =>
      listeners.add(listener),
    removeEventListener: (_event: string, listener: () => void) =>
      listeners.delete(listener),
  }));
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("shows first words immediately, then paints only received text in short steps", () => {
  const text = "One two three four five six seven eight nine ten.";
  const painted: string[] = [];
  render(
    <AssistantSmoothReply text={text} onReveal={() => painted.push(read())} />,
  );
  const first = read();
  expect(first).toBe("One two three ");
  expect(painted).toEqual([first]);
  expect(frames.size).toBe(1);
  advance(16);
  expect(read()).toMatch(/^One two three /);
  expect(read().length).toBeGreaterThan(first.length);
  expect(read().length).toBeLessThan(text.length);
  expect(text.startsWith(read())).toBe(true);
  expect(painted.at(-1)).toBe(read());
  advance(144);
  expect(read()).toBe(text);
  expect(frames.size).toBe(0);
});

it("catches up with a large append without extending an already-running deadline", () => {
  const earlier = "One two three " + "four ".repeat(20);
  const { rerender } = render(<AssistantSmoothReply text={earlier} />);
  advance(48);
  const shown = read();
  const latest = earlier + "new text ".repeat(500);
  rerender(<AssistantSmoothReply text={latest} />);
  expect(read()).toBe(shown);
  advance(32);
  expect(read().startsWith(shown)).toBe(true);
  expect(read().length).toBeGreaterThan(500);
  expect(read().length).toBeLessThan(latest.length);
  advance(80);
  expect(read()).toBe(latest);
  expect(frames.size).toBe(0);
});

it("does not split emoji or combining sequences at any displayed boundary", () => {
  const emoji = "🧑🏽‍💻";
  const text = "x".repeat(23) + emoji + " e\u0301🇯🇵".repeat(8);
  render(<AssistantSmoothReply text={text} />);
  expect(read()).toBe("x".repeat(23) + emoji);
  const ends = new Set(
    Array.from(
      new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(text),
      ({ index, segment }) => index + segment.length,
    ),
  );
  for (let i = 0; i < 12; i++) {
    expect(ends.has(read().length)).toBe(true);
    advance(13);
  }
  expect(read()).toBe(text);
});

it("uses the system reduced-motion preference immediately and while a reveal is pending", () => {
  const first = "One two three with a few more words.";
  reduceMotion(true);
  const { rerender } = render(<AssistantSmoothReply text={first} />);
  expect(read()).toBe(first);
  expect(frames.size).toBe(0);
  reduceMotion(false);
  const next = first + " Subsequent streamed words are coming.";
  rerender(<AssistantSmoothReply text={next} />);
  expect(read()).toBe(first);
  expect(frames.size).toBe(1);
  reduceMotion(true);
  expect(read()).toBe(next);
  expect(frames.size).toBe(0);
  reduceMotion(false);
  expect(read()).toBe(next);
  expect(frames.size).toBe(0);
});

it("discards old animations on a replacement or unmount", () => {
  const old =
    "First conversation should not continue to type after the switch.";
  const replacement = "New chat starts independently with its own response.";
  const onReveal = vi.fn();
  const { rerender, unmount } = render(
    <AssistantSmoothReply text={old} onReveal={onReveal} />,
  );
  const stale = [...frames.values()][0]!;
  expect(stale).toBeTypeOf("function");
  const previous = read();
  rerender(<AssistantSmoothReply text={replacement} onReveal={onReveal} />);
  expect(read()).not.toContain(previous);
  const initial = read();
  act(() => stale(50));
  expect(read()).toBe(initial);
  expect(frames.size).toBe(1);
  unmount();
  expect(frames.size).toBe(0);
  expect(listeners.size).toBe(0);
  const updates = onReveal.mock.calls.length;
  advance(160);
  expect(onReveal).toHaveBeenCalledTimes(updates);
});

it("does not schedule work for a short reply that is visible at once", () => {
  const text = "All set!";
  render(<AssistantSmoothReply text={text} />);
  expect(read()).toBe(text);
  expect(frames.size).toBe(0);
});
