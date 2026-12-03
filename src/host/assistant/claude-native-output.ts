import { PassThrough, Transform } from "node:stream";

// Same configuration envelope as the existing Claude workspace shell.
const maxValues = 256;
const maxValueBytes = 64 * 1024;
const maxValueTotalBytes = 128 * 1024;
const outputChunkBytes = 16 * 1024;
const invalid = () =>
  new Error("Invalid Claude shell output mask configuration");

type State = {
  edges: Map<number, number>;
  fail: number;
  longest: number;
};

function makeMatcher(needles: readonly Buffer[]) {
  const states: State[] = [{ edges: new Map(), fail: 0, longest: 0 }];
  for (const needle of needles) {
    let state = 0;
    for (const byte of needle) {
      let next = states[state].edges.get(byte);
      if (next === undefined) {
        next = states.length;
        states.push({ edges: new Map(), fail: 0, longest: 0 });
        states[state].edges.set(byte, next);
      }
      state = next;
    }
    states[state].longest = needle.length;
  }

  function next(state: number, byte: number): number {
    let target = states[state].edges.get(byte);
    while (target === undefined && state !== 0) {
      state = states[state].fail;
      target = states[state].edges.get(byte);
    }
    return target ?? 0;
  }

  // Aho–Corasick failure links. The longest suffix match suffices: any
  // shorter match ending at the same byte lies within the longest one.
  const queue = [...states[0].edges.values()];
  for (let i = 0; i < queue.length; i++) {
    const state = states[queue[i]];
    for (const [byte, child] of state.edges) {
      const fail = next(state.fail, byte);
      states[child].fail = fail;
      states[child].longest = Math.max(
        states[child].longest,
        states[fail].longest,
      );
      queue.push(child);
    }
  }
  return { next, longest: (state: number) => states[state].longest };
}

export type ClaudeNativeOutputMask = { createStream(): Transform };

/**
 * Mask all exact, declared UTF-8 values on a single ordered byte stream before
 * Claude captures it. Leave unrelated output and non-text bytes alone.
 *
 * Compile once at launch, then use one stream per ordered capture. If capture
 * merges channels, protection of that merged stream is a separate requirement:
 * independent stdout/stderr filters cannot reason about later byte ordering.
 * A caller must abort the capture/command if the filter or its plumbing fails.
 */
export function compileClaudeNativeOutputMask(
  values: readonly string[],
): ClaudeNativeOutputMask {
  if (!Array.isArray(values) || values.length > maxValues) throw invalid();
  const needles: Buffer[] = [];
  let total = 0;
  for (const value of values) {
    if (typeof value !== "string") throw invalid();
    const size = Buffer.byteLength(value);
    if (size > maxValueBytes || (total += size) > maxValueTotalBytes)
      throw invalid();
    if (!size) continue;
    const bytes = Buffer.from(value);
    if (bytes.toString("utf8") !== value) throw invalid();
    needles.push(bytes);
  }
  if (!needles.length) return { createStream: () => new PassThrough() };

  const marker =
    ["[redacted]", "[hidden]", "•••"]
      .map((value) => Buffer.from(value))
      .find((candidate) =>
        needles.every((needle) => !candidate.includes(needle)),
      ) ?? Buffer.alloc(0);
  const lookahead = Math.max(...needles.map((needle) => needle.length));
  const matcher = makeMatcher(needles);
  return { createStream: () => new OutputStream(matcher, lookahead, marker) };
}

type Range = { start: number; end: number };

class OutputStream extends Transform {
  private inputState = 0;
  private outputState = 0;
  private cursor = 0;
  private received = 0;
  private covering = false;
  private readonly recent: Buffer;
  private ranges: Range[] = [];
  private firstRange = 0;
  private output = Buffer.allocUnsafe(outputChunkBytes);
  private used = 0;

  constructor(
    private readonly matcher: ReturnType<typeof makeMatcher>,
    lookahead: number,
    private readonly marker: Buffer,
  ) {
    super();
    this.recent = Buffer.alloc(lookahead);
  }

  private cover(start: number, end: number) {
    // Merge backwards because a longer match can start before a prior one.
    while (this.ranges.length > this.firstRange) {
      const previous = this.ranges[this.ranges.length - 1];
      if (previous.end + 1 < start) break;
      start = Math.min(start, previous.start);
      this.ranges.pop();
    }
    this.ranges.push({ start, end });
  }

  private append(byte: number) {
    const state = this.matcher.next(this.outputState, byte);
    // Inserting (or omitting) a marker can create a new literal from adjacent
    // bytes. Keep the state of emitted bytes and omit any byte completing one.
    if (this.matcher.longest(state)) return;
    this.outputState = state;
    this.output[this.used++] = byte;
    if (this.used === this.output.length) this.publish();
  }

  private publish() {
    if (!this.used) return;
    const bytes = this.output.subarray(0, this.used);
    this.output = Buffer.allocUnsafe(outputChunkBytes);
    this.used = 0;
    this.push(bytes);
  }

  private settle() {
    const range = this.ranges[this.firstRange];
    if (range && range.start <= this.cursor) {
      if (!this.covering) for (const byte of this.marker) this.append(byte);
      this.covering = true;
      if (range.end === this.cursor) {
        this.firstRange++;
        if (this.firstRange === this.ranges.length) {
          this.ranges.length = 0;
          this.firstRange = 0;
        } else if (
          this.firstRange >= 2048 &&
          this.firstRange * 2 >= this.ranges.length
        ) {
          this.ranges = this.ranges.slice(this.firstRange);
          this.firstRange = 0;
        }
      }
    } else {
      this.covering = false;
      this.append(this.recent[this.cursor % this.recent.length]);
    }
    this.cursor++;
  }

  override _transform(
    chunk: Buffer,
    _encoding: BufferEncoding,
    cb: (error?: Error | null) => void,
  ) {
    if (!Buffer.isBuffer(chunk))
      return cb(new Error("Invalid Claude shell output bytes"));
    for (const byte of chunk) {
      const at = this.received++;
      this.recent[at % this.recent.length] = byte;
      this.inputState = this.matcher.next(this.inputState, byte);
      const match = this.matcher.longest(this.inputState);
      if (match) this.cover(at - match + 1, at);
      // The oldest byte can no longer participate in a new match.
      if (this.received - this.cursor === this.recent.length) this.settle();
    }
    this.publish();
    cb();
  }

  override _flush(cb: (error?: Error | null) => void) {
    while (this.cursor < this.received) this.settle();
    this.recent.fill(0);
    this.publish();
    cb();
  }
}
