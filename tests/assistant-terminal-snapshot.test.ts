import { describe, expect, it } from "vitest";
import { terminalExcerpt } from "../src/terminal/excerpt";
import { terminalAssistantSource } from "../src/renderer/assistant/terminal-source";
import { openCodeNativeContextSchema } from "../src/host/assistant/opencode-vault";
const selection = { start: { x: 2, y: 10 }, end: { x: 3, y: 12 } };
const source = (range: typeof selection | undefined, running = true) =>
  terminalExcerpt(
    {
      rows: 5,
      cols: 80,
      buffer: {
        active: {
          viewportY: 10,
          baseY: 10,
          cursorY: 4,
          type: "normal",
          getLine: (y: number) => ({
            translateToString: (_: boolean, x = 0, end?: number) =>
              `xxline${y}`.slice(x, end),
          }),
        },
      },
      getSelectionPosition: () => range,
    },
    running,
  );
describe("visible terminal evidence", () => {
  it("copies exactly the selected visible cells, not input or hidden scrollback", () =>
    expect(source(selection)).toBe("line10\nxxline11\nxxl"));
  it("never guesses where unsent input starts and rejects selections touching the cursor or scrollback", () => {
    expect(source(undefined)).toBe("");
    expect(source({ ...selection, start: { x: 0, y: 9 } })).toBe("");
    expect(source({ ...selection, end: { x: 1, y: 14 } })).toBe("");
  });
  it("may use the viewport when the process has already exited", () =>
    expect(source(undefined, false)).toBe(
      "xxline10\nxxline11\nxxline12\nxxline13",
    ));
});

describe("shareable terminal snapshots", () => {
  it("retains fifty structured output rows without the diagnostic excerpt limit", () => {
    const output = Array.from({ length: 50 }, (_, index) =>
      `row ${index + 1}: ${"x".repeat(120)}`).join("\n");
    const snapshot = terminalAssistantSource("Build shell", { command: "goga build", running: true, output });
    expect(snapshot?.terminalOutput).toEqual({
      kind: "terminal-output", title: "Build shell", command: "goga build", running: true, output,
    });
    expect(snapshot?.text).toContain("Still running");
    expect(snapshot?.text).not.toContain("Exit code");
    expect(openCodeNativeContextSchema.safeParse([snapshot?.terminalOutput]).success).toBe(true);
  });

  it("redacts a running command and output while preserving the truncation flag", () => {
    const snapshot = terminalAssistantSource("Build shell", {
      command: "curl --token=fixture-only", running: true, truncated: true,
      output: "working…\nAPI key: fixture-only\nstill working",
    });
    expect(snapshot?.terminalOutput).toEqual({
      kind: "terminal-output", title: "Build shell", running: true, command: "[redacted]",
      output: "working…\n[redacted]\nstill working", truncated: true,
    });
    expect(snapshot?.text).not.toContain("fixture-only");
  });

  it("keeps the newest valid UTF-8 output if redactions increase its byte size", () => {
    const output = "é".repeat(3970) + "\n" + "/Users/ ".repeat(6) + "last row";
    const result = terminalAssistantSource("Build shell", { command: "goga build", running: true, output });
    expect(result?.terminalOutput?.output).toMatch(/\n(?:\[local path\] ){6}last row$/);
    expect(result?.terminalOutput?.output).not.toContain("\ufffd");
    const bytes = new TextEncoder().encode(result?.terminalOutput?.output).length;
    expect(bytes).toBeGreaterThanOrEqual(7_997);
    expect(bytes).toBeLessThanOrEqual(8_000);
    expect(result?.terminalOutput?.truncated).toBe(true);
    expect(result?.text).toContain("Only part of the output is attached.");
  });

  it("previews only a redacted snapshot that OpenCode accepts", () => {
    const snapshot = terminalAssistantSource("Build shell", {
      command: "curl -uoperator:private https://example.test",
      exitCode: 35,
      output: "Error: no connection\u0085\nAPI key: test-private-value\nCredential: fixture-only",
    });
    const item = snapshot?.terminalOutput;
    expect(item).toMatchObject({
      title: "Build shell",
      command: "[redacted]",
      exitCode: 35,
      output: "Error: no connection\n[redacted]\n[redacted]",
    });
    expect(openCodeNativeContextSchema.safeParse([item]).success).toBe(true);
  });

  it("does not infer a command or exit code from a selection and preserves empty command output", () => {
    expect(terminalAssistantSource("Shell", "$ goga schema\nUnknown anchor")?.terminalOutput).toEqual({
      kind: "terminal-output",
      title: "Shell",
      output: "$ goga schema\nUnknown anchor",
    });
    expect(terminalAssistantSource("Shell", { command: "true", exitCode: 0, output: "" })?.terminalOutput).toEqual({
      kind: "terminal-output",
      title: "Shell",
      command: "true",
      exitCode: 0,
      output: "",
    });
  });
});
