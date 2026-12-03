import {
  TERMINAL_COMMAND_BYTES, TERMINAL_EXCERPT_BYTES, TERMINAL_EXCERPT_LINES,
  terminalCommandExcerptSchema, terminalCommandTokenSchema, type TerminalCommandExcerpt,
} from "../shared/terminal-screen";
import type { ExcerptTerminal } from "./excerpt";

type Marker = { readonly line: number; readonly isDisposed: boolean; dispose(): void };
type ActiveBuffer = ExcerptTerminal["buffer"]["active"];
export interface CommandCaptureTerminal {
  cols: number;
  buffer: { active: ActiveBuffer };
  registerMarker?(cursorYOffset?: number): Marker | undefined;
  onScroll?(callback: () => void): { dispose(): void };
}

type PendingCommand = { command: string; start: Marker; column: number; cols: number; truncated?: true };
type CommandStatus = { running: true } | { exitCode: number };
const utf8 = new TextEncoder();
const base64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
function decodeCommand(value: string) {
  if (!value || value.length > 4 * Math.ceil(TERMINAL_COMMAND_BYTES / 3) || !base64.test(value)) return;
  try {
    const decoded = atob(value);
    if (decoded.length > TERMINAL_COMMAND_BYTES || btoa(decoded) !== value) return;
    const bytes = Uint8Array.from(decoded, char => char.charCodeAt(0));
    const command = new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes);
    if (command.trim() && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(command)) return command;
  } catch { /* Malformed marker: not terminal evidence. */ }
}

/** Bound the screen text to a command marked by this shell; OSC contents
 * remain evidence, not authority or a source of shell commands to execute. */
export class TerminalCommandCapture {
  private readonly prefix: string;
  private readonly scroll?: { dispose(): void };
  private pending?: PendingCommand;
  private complete?: TerminalCommandExcerpt;
  constructor(private readonly term: CommandCaptureTerminal, token: string) {
    this.prefix = "goga;" + terminalCommandTokenSchema.parse(token) + ";";
    this.scroll = term.onScroll?.(() => this.retainTail());
  }
  marker(payload: string): boolean {
    if (typeof payload !== "string" || !payload.startsWith(this.prefix)) return true;
    const phase = payload.slice(this.prefix.length,this.prefix.length+2);
    if (phase !== "B;" && phase !== "E;") return true;
    const data = payload.slice(this.prefix.length+2);
    if (phase === "B;") {
      this.clearPending();
      this.complete = undefined;
      const command = decodeCommand(data), p = this.position();
      if (!command || !p) return true;
      const start = this.anchor(p.line, p.line);
      if (start) this.pending = { command,start,column:p.column,cols:this.term.cols };
      return true;
    }
    if (this.pending) {
      try {
        if (/^(?:0|[1-9][0-9]{0,2})$/.test(data) && Number(data)<=255)
          this.complete = this.read(this.pending, { exitCode: Number(data) });
      } finally { this.clearPending(); }
    }
    return true;
  }
  snapshot(live = true): TerminalCommandExcerpt | undefined {
    if (this.pending) return live ? this.read(this.pending, { running: true }) : undefined;
    if (this.complete && this.term.buffer.active.type === "normal")
      return {...this.complete};
  }
  resize(resize: () => void): void {
    const pending = this.pending;
    const before = pending && this.position();
    const owned = pending && before && pending.cols === this.term.cols &&
      this.hasBoundary(pending, before);
    const wholeRow = owned && pending.column === 0 &&
      before.getLine(pending.start.line)?.isWrapped === false;
    resize();
    // A buffer change can invalidate capture during the resize.
    if (!pending || this.pending !== pending) return;
    const after = this.position();
    if (!owned || !after) {
      this.clearPending();
      return;
    }
    if (this.hasBoundary(pending, after) && (pending.cols === this.term.cols ||
        (wholeRow && after.getLine(pending.start.line)?.isWrapped === false))) {
      if (this.term.cols < pending.cols && after.column < before.column)
        pending.truncated = true;
      pending.cols = this.term.cols;
      return;
    }
    // xterm tracks lines during reflow, not original columns. Keep the command
    // identity but do not read earlier cells if the old boundary is ambiguous.
    const start = this.anchor(after.line, after.line);
    this.clearPending();
    if (start) this.pending = {
      command: pending.command, start, column: after.column, cols: this.term.cols, truncated: true,
    };
  }
  invalidate(): void { this.clearPending(); }
  dispose(): void {
    this.scroll?.dispose();
    this.clearPending();
    this.complete = undefined;
  }
  private clearPending() {
    this.pending?.start.dispose();
    this.pending = undefined;
  }
  private anchor(line: number, cursor: number) {
    const marker = this.term.registerMarker?.(line - cursor);
    if (marker && !marker.isDisposed && marker.line === line) return marker;
    marker?.dispose();
  }
  private retainTail() {
    const p = this.pending;
    const { baseY } = this.term.buffer.active;
    // Move the anchor only to a row already in scrollback and strictly after
    // the original boundary. Retain enough rows even if the cursor later
    // moves to the top of the viewport. No text is saved in the scroll handler.
    const line = baseY - TERMINAL_EXCERPT_LINES;
    // Advance in batches, except when the old anchor is about to be evicted.
    if (!p || p.start.isDisposed || p.cols !== this.term.cols ||
        line <= p.start.line || (line - p.start.line < 16 && p.start.line > 0))
      return;
    const cursor = this.position();
    const start = cursor && this.anchor(line, cursor.line);
    if (!start) return;
    p.start.dispose();
    p.start = start;
    p.column = 0;
    p.truncated = true;
  }
  private position() {
    const active = this.term.buffer.active;
    const {baseY,cursorY,cursorX,getLine} = active;
    if (active.type !== "normal" || !getLine || cursorY === undefined || cursorX === undefined ||
        !Number.isSafeInteger(cursorY) || !Number.isSafeInteger(baseY) || !Number.isSafeInteger(cursorX) ||
        baseY < 0 || cursorY < 0 || cursorX < 0 || cursorX > this.term.cols)
      return;
    return {line:baseY+cursorY,column:cursorX,getLine:getLine.bind(active)};
  }
  private hasBoundary({start,column}: PendingCommand, cursor: { line: number; column: number }) {
    return !start.isDisposed && start.line >= 0 &&
      (cursor.line > start.line || (cursor.line === start.line && cursor.column >= column));
  }
  private read(pending: PendingCommand, status: CommandStatus) {
    const {command,start,column,cols,truncated: earlierRowsLost} = pending;
    const end = this.position();
    if (!end || cols !== this.term.cols || !this.hasBoundary(pending, end))
      return;
    const last = end.column === 0 ? end.line-1 : end.line;
    const first = Math.max(start.line,last-TERMINAL_EXCERPT_LINES+1);
    let truncated = earlierRowsLost || first > start.line;
    const rows: string[] = [];
    for (let line=first;line<=last;line++) {
      const row = end.getLine(line);
      if (!row) return;
      const from = line === start.line ? column : 0;
      const to = line === end.line ? end.column : this.term.cols;
      rows.push(row.translateToString(true,from,to));
    }
    let output = rows.join("\n");
    const bytes = utf8.encode(output);
    if (bytes.byteLength > TERMINAL_EXCERPT_BYTES) {
      truncated = true;
      let offset = bytes.byteLength-TERMINAL_EXCERPT_BYTES;
      while ((bytes[offset]! & 0xc0) === 0x80) offset++;
      output = new TextDecoder("utf-8",{ignoreBOM:true}).decode(bytes.subarray(offset));
    }
    const checked = terminalCommandExcerptSchema.safeParse({
      command,output,...status,...(truncated && {truncated:true as const}),
    });
    return checked.success ? checked.data : undefined;
  }
}
