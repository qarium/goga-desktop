// A control RPC must fit without truncation. Tool results do not share this budget.
export const acpControlFrameBytes = 512 * 1024;

/** Only the unfinished NDJSON line is retained; a finished line consumes no
 * budget on the next line, even on a retained background worker or replay. */
export class AcpFrameBuffer {
  private buffer = Buffer.alloc(0);
  private used = 0;
  constructor(private readonly limit: number) {}
  get bytes() {return this.used;}
  append(fragment: Buffer) {
    const end = this.used + fragment.length;
    if (end > this.limit) return false;
    if (end > this.buffer.length) {
      const next = Buffer.allocUnsafe(Math.min(this.limit, Math.max(4096, end, this.buffer.length * 2)));
      this.buffer.copy(next, 0, 0, this.used);
      this.buffer = next;
    }
    fragment.copy(this.buffer, this.used);
    this.used = end;
    return true;
  }
  take() {
    const line = this.buffer.subarray(0, this.used);
    this.clear();
    return line;
  }
  clear() { this.used = 0; this.buffer = Buffer.alloc(0); }
}
