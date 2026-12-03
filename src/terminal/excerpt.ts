import { TERMINAL_SELECTION_CHARS, TERMINAL_SELECTION_LINES } from "../shared/terminal-screen";

// Read only parsed cells on the presented xterm viewport. A live shell provides no
// trustworthy output/input boundary; the user must select completed rows explicitly.
type Position = { x: number; y: number };
type BufferLine = {
  isWrapped?: boolean;
  translateToString(trim: boolean, start?: number, end?: number): string;
};
export interface ExcerptTerminal {
  rows: number;
  cols: number;
  buffer: {
    active: {
      viewportY: number;
      baseY: number;
      cursorY?: number;
      cursorX?: number;
      type?: string;
      getLine?: (y: number) => BufferLine | undefined;
    };
  };
  getSelectionPosition?(): { start: Position; end: Position } | undefined;
}
export function terminalExcerpt(term: ExcerptTerminal, live: boolean): string {
  const buf = term.buffer.active,
    get = buf.getLine?.bind(buf);
  if (!get || buf.cursorY === undefined) return "";
  const top = buf.viewportY,
    bottom = top + term.rows;
  let cursor = buf.baseY + buf.cursorY;
  // Do not attach a wrapped prefix of the command being edited either.
  while (cursor > top && get(cursor)?.isWrapped) cursor--;
  const range = term.getSelectionPosition?.();
  if (!range && (live || buf.type === "alternate")) return "";
  let start = range?.start ?? {
      x: 0,
      y: Math.max(top, Math.min(bottom, cursor) - TERMINAL_SELECTION_LINES),
    },
    end = range?.end ?? { x: 0, y: Math.min(bottom, cursor) };
  const stop = end.y - (end.x === 0 ? 1 : 0);
  if (
    start.y < top ||
    stop >= bottom ||
    start.y > stop ||
    stop >= cursor ||
    start.x < 0 ||
    end.x < 0 ||
    start.x > term.cols ||
    end.x > term.cols ||
    stop - start.y >= TERMINAL_SELECTION_LINES
  )
    return "";
  const lines: string[] = [];
  for (let y = start.y; y <= stop; y++)
    lines.push(
      get(y)?.translateToString(
        true,
        y === start.y ? start.x : 0,
        y === end.y ? end.x : undefined,
      ) ?? "",
    );
  const text = lines.join("\n");
  return text.length <= TERMINAL_SELECTION_CHARS ? text : "";
}
