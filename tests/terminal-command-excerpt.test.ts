// @vitest-environment jsdom
import { Terminal } from "@xterm/xterm";
import { describe, expect, it } from "vitest";
import { TerminalCommandCapture } from "../src/terminal/command-excerpt";

const token = "e".repeat(32);
const mark = (phase: "B" | "E", value: string, key = token) =>
  "\x1b]6973;goga;" + key + ";" + phase + ";" + value + "\x07";
const begin = (command: string) => mark("B", Buffer.from(command).toString("base64"));
const end = (code: number) => mark("E", String(code));

async function fixture(test: (
  capture: TerminalCommandCapture,
  write: (text: string) => Promise<void>,
  terminal: Terminal,
) => Promise<void>, cols = 20) {
  const term = new Terminal({ cols, rows: 8, scrollback: 80, allowProposedApi: false });
  const capture = new TerminalCommandCapture(term, token);
  const listener = term.parser.registerOscHandler(6973, payload => capture.marker(payload));
  const watchBuffer = term.buffer.onBufferChange(() => capture.invalidate());
  try {
    await test(capture, text => new Promise<void>(finish => term.write(text, finish)), term);
  } finally {
    listener.dispose();
    watchBuffer.dispose();
    capture.dispose();
    term.dispose();
  }
}

describe("bounded terminal command evidence", () => {
  it("ties the actual command and nonzero exit to its parsed output, not prompts, typed input or earlier lines", () =>
    fixture(async (capture, write) => {
      await write("old call\r\nold stderr\r\n$ goga schema\r\n"+begin("goga schema"));
      await write("invalid "+mark("E","0","f".repeat(32))+"schema\r\n");
      expect(capture.snapshot()).toEqual({command:"goga schema",output:"invalid schema",running:true});
      await write("CODEMANIFEST:12\r\n"+end(17)+"$ next unsent");
      expect(capture.snapshot()).toEqual({command:"goga schema",output:"invalid schema\nCODEMANIFEST:12",exitCode:17});
      await write("\r\n"+begin("printf 'строка'")+"строка"+end(0)+"$ more input");
      expect(capture.snapshot()).toEqual({command:"printf 'строка'",output:"строка",exitCode:0});
    }));

  it("reports empty output without substituting history while a command is running or has finished", () =>
    fixture(async (capture, write) => {
      await write("prior\r\n"+end(1));
      expect(capture.snapshot()).toBeUndefined();
      await write(begin("true"));
      expect(capture.snapshot()).toEqual({command:"true",output:"",running:true});
      await write(end(0)+"$ next");
      expect(capture.snapshot()).toEqual({command:"true",output:"",exitCode:0});
      await write("\r\n"+begin("sleep 20")+"not finished");
      expect(capture.snapshot()).toEqual({command:"sleep 20",output:"not finished",running:true});
      expect(capture.snapshot(false)).toBeUndefined();
    }));

  it("keeps only the most recent 50 output rows of the same command", () =>
    fixture(async (capture, write) => {
      await write("prior\r\n"+begin("fixture output"));
      const rows = Array.from({length:52},(_,i)=>"row"+String(i));
      await write(rows.join("\r\n"));
      expect(capture.snapshot()).toEqual({
        command:"fixture output",output:rows.slice(-50).join("\n"),running:true,truncated:true,
      });
      await write("\r\n"+end(1)+"$ next unsent");
      expect(capture.snapshot()).toEqual({
        command:"fixture output",output:rows.slice(-50).join("\n"),exitCode:1,truncated:true,
      });
    }));

  it("takes a snapshot that later parsed output and completion cannot change", () =>
    fixture(async (capture, write) => {
      await write("$ prior\r\n$ "+begin("tail -f fixture")+"visible");
      const snapshot = capture.snapshot();
      await write(" suffix\r\nmore output\r\n"+end(130)+"$ next");
      expect(snapshot).toEqual({command:"tail -f fixture",output:"visible",running:true});
      expect(capture.snapshot(false)).toEqual({
        command:"tail -f fixture",output:"visible suffix\nmore output",exitCode:130,
      });
    }));

  it("keeps the same command's last 50 rows after the beginning has scrolled out of the buffer", () =>
    fixture(async (capture, write) => {
      await write("$ old prompt\r\nold output\r\n$ large call\r\n"+begin("large call"));
      const rows = Array.from({length:225},(_,i)=>"row "+String(i));
      await write(rows.join("\r\n"));
      expect(capture.snapshot()).toEqual({
        command:"large call",output:rows.slice(-50).join("\n"),running:true,truncated:true,
      });
      await write("\r\n"+end(0)+"$ next unsent");
      expect(capture.snapshot()).toEqual({
        command:"large call",output:rows.slice(-50).join("\n"),exitCode:0,truncated:true,
      });
    }));

  it("bounds multibyte output by bytes without cutting a Unicode character", () =>
    fixture(async (capture, write) => {
      const rows = Array(50).fill("界".repeat(80)).join("\r\n");
      await write(begin("wide call")+rows);
      const snapshot = capture.snapshot();
      expect(snapshot).toMatchObject({command:"wide call",running:true,truncated:true});
      const output = snapshot!.output;
      expect(output).not.toContain("�");
      expect(rows.replaceAll("\r", "").endsWith(output)).toBe(true);
      expect(Buffer.byteLength(output)).toBe(7998);
    }, 200));

  it("preserves a running command and its output through a terminal reflow", () =>
    fixture(async (capture, write, terminal) => {
      await write("$ a long earlier shell prompt\r\n"+begin("watch fixture")+"first output\r\n");
      const first = capture.snapshot();
      capture.resize(() => terminal.resize(14, 10));
      await write("second output");
      expect(capture.snapshot()).toEqual({
        command:"watch fixture",output:"first output\nsecond output",running:true,
      });
      expect(first).toEqual({command:"watch fixture",output:"first output",running:true});
    }));

  it("re-anchors an ambiguous mid-row resize without including earlier terminal content", () =>
    fixture(async (capture, write, terminal) => {
      await write("$ old\r\n$ cmd "+begin("watch fixture")+"before");
      capture.resize(() => terminal.resize(18, 10));
      expect(capture.snapshot()).toEqual({
        command:"watch fixture",output:"",running:true,truncated:true,
      });
      await write("after");
      expect(capture.snapshot()).toEqual({
        command:"watch fixture",output:"after",running:true,truncated:true,
      });
    }));

  it.each([
    ["a terminal reset", "\x1bc"],
    ["a scrollback clear", "\x1b[3J"],
  ])("does not reuse a retained command marker after %s", (_label, reset) =>
    fixture(async (capture, write) => {
      await write(begin("large call")+Array(225).fill("output").join("\r\n"));
      expect(capture.snapshot()).toMatchObject({command:"large call",running:true,truncated:true});
      await write(reset+"$ unknown prompt\r\n"+Array(100).fill("unowned").join("\r\n"));
      expect(capture.snapshot()).toBeUndefined();
    }));

  it("never attributes a previous command after malformed/oversized markers or an alternate-screen command", () =>
    fixture(async (capture, write) => {
      await write(begin("true")+end(0));
      expect(capture.snapshot()?.command).toBe("true");
      await write(mark("B","QQ===")+"unknown\r\n"+end(0));
      expect(capture.snapshot()).toBeUndefined();
      await write(begin("x".repeat(2049))+"other\r\n"+end(2));
      expect(capture.snapshot()).toBeUndefined();
      await write(begin("alternate")+"\x1b[?1049h"+"hidden\r\n");
      expect(capture.snapshot()).toBeUndefined();
      await write("\x1b[?1049l"+end(3));
      expect(capture.snapshot()).toBeUndefined();
    }));
});
