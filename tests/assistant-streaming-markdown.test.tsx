// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { Lexer } from "marked";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { AssistantStreamingMarkdown } from "../src/renderer/assistant/AssistantStreamingMarkdown";
import { parseAssistantMarkdown } from "../src/renderer/assistant/chat-markdown-queue";

vi.mock("../src/renderer/assistant/chat-markdown-queue", () => ({
  parseAssistantMarkdown: vi.fn(),
}));
const parse = vi.mocked(parseAssistantMarkdown);
const tail = (container: HTMLElement) =>
  container.querySelector(".assistant-stream-text")?.textContent;

beforeEach(() => {
  parse.mockReset();
  parse.mockImplementation(async (text) => Lexer.lex(text, { gfm: true }));
});
afterEach(cleanup);

it("shows new text immediately and retires complete blocks without rerendering their DOM", async () => {
  const { container, rerender } = render(
    <AssistantStreamingMarkdown text={"## Result\n\n**Unf"} />,
  );
  expect(tail(container)).toBe("**Unf");
  const heading = await screen.findByRole("heading", { name: "Result" });
  rerender(
    <AssistantStreamingMarkdown
      text={"## Result\n\n**Unfinished** and more"}
    />,
  );
  expect(tail(container)).toBe("**Unfinished** and more");
  expect(screen.getByRole("heading", { name: "Result" })).toBe(heading);
  expect(parse).toHaveBeenCalledTimes(1);

  rerender(
    <AssistantStreamingMarkdown
      text={"## Result\n\n**Unfinished** and more\n\nNext"}
    />,
  );
  expect(tail(container)).toBe("Next");
  expect(
    await screen.findByText("Unfinished", { selector: "strong" }),
  ).toBeTruthy();
  expect(parse.mock.calls.map(([text]) => text)).toEqual([
    "## Result\n\n",
    "**Unfinished** and more\n\n",
  ]);
});

it("retains blank lines inside fences and never promotes a split closing fence", async () => {
  const opening = "~~~js\nfirst();\n\nsecond();\n";
  const { container, rerender } = render(
    <AssistantStreamingMarkdown text={opening + "~~"} />,
  );
  expect(tail(container)).toBe(opening + "~~");
  expect(parse).not.toHaveBeenCalled();
  rerender(<AssistantStreamingMarkdown text={opening + "~~~"} />);
  expect(tail(container)).toBe(opening + "~~~");
  expect(parse).not.toHaveBeenCalled();
  rerender(<AssistantStreamingMarkdown text={opening + "~~~\nTail"} />);
  expect(tail(container)).toBe("Tail");
  await screen.findByText(/first\(\)/, { selector: "pre code" });
  expect(container.querySelector("pre code")?.textContent).toBe(
    "first();\n\nsecond();",
  );
  expect(parse).toHaveBeenCalledTimes(1);
});

it("keeps blank lines in a loose list, then renders the list before the unfinished paragraph", async () => {
  const leading = "- First\n\n- Second\n\n";
  const { container, rerender } = render(
    <AssistantStreamingMarkdown text={leading} />,
  );
  expect(tail(container)).toBe(leading);
  expect(parse).not.toHaveBeenCalled();
  rerender(
    <AssistantStreamingMarkdown text={leading + "Unfinished paragraph"} />,
  );
  expect(tail(container)).toBe("Unfinished paragraph");
  const list = await screen.findByRole("list");
  expect(list.querySelectorAll("li")).toHaveLength(2);
  expect(list.querySelector("li p")?.textContent).toBe("First");
});

it("holds an active table together and keeps external URLs and raw HTML inert", async () => {
  const table = "| Field | Value |\n| ----- | ----- |\n| One | **Ready** |";
  const { container, rerender } = render(
    <AssistantStreamingMarkdown text={table} />,
  );
  expect(tail(container)).toBe(table);
  expect(parse).not.toHaveBeenCalled();
  const untrusted =
    "\n\n<script>noop()</script>\n\n[site](https://example.invalid/)\n\n![image](https://example.invalid/a.png)\n\n";
  rerender(<AssistantStreamingMarkdown text={table + untrusted + "Tail"} />);
  expect(tail(container)).toBe("Tail");
  expect(await screen.findByRole("table")).toBeTruthy();
  expect(screen.getByText("Ready", { selector: "strong" })).toBeTruthy();
  expect(screen.getByText("site")).toBeTruthy();
  expect(container.textContent).toContain("<script>noop()</script>");
  expect(container.querySelector("a, script, img, iframe, object")).toBeNull();
});

it("keeps parser work proportional to new complete text even for long growing replies", async () => {
  const start = Array.from(
    { length: 55 },
    (_, index) => "Long block " + index + "\n\n",
  ).join("");
  const { container, rerender } = render(
    <AssistantStreamingMarkdown text={start + "start"} />,
  );
  await screen.findByText("Long block 54");
  expect(parse).toHaveBeenCalledTimes(1);
  const savedBlock = screen.getByText("Long block 54");
  let text = start + "start";
  for (let i = 0; i < 24; i++) {
    text += " more";
    rerender(<AssistantStreamingMarkdown text={text} />);
  }
  expect(parse).toHaveBeenCalledTimes(1);
  expect(tail(container)).toBe(text.slice(start.length));
  rerender(<AssistantStreamingMarkdown text={text + "\n\nend"} />);
  await screen.findByText(text.slice(start.length));
  expect(screen.getByText("Long block 54")).toBe(savedBlock);
  expect(parse.mock.calls.map(([s]) => s).join("")).toBe(text + "\n\n");
});

it("cancels pending parse jobs on a replacement snapshot or unmount", async () => {
  let resolve!: (tokens: ReturnType<typeof Lexer.lex>) => void;
  parse.mockImplementationOnce(
    () => new Promise((done) => { resolve = done; }),
  );
  const { container, rerender, unmount } = render(
    <AssistantStreamingMarkdown text={"# Old\n\nTail"} />,
  );
  const first = parse.mock.calls[0]![1];
  rerender(<AssistantStreamingMarkdown text="# New" />);
  expect(first.aborted).toBe(true);
  await act(async () => resolve(Lexer.lex("# Old")));
  expect(screen.queryByRole("heading", { name: "Old" })).toBeNull();
  expect(tail(container)).toBe("# New");

  parse.mockImplementationOnce(() => new Promise(() => {}));
  rerender(<AssistantStreamingMarkdown text={"# New\n\nTail"} />);
  const second = parse.mock.calls[1]![1];
  unmount();
  expect(second.aborted).toBe(true);
});

it("does not temporarily show old parsed content on same-length stream replacement", async () => {
  const { container, rerender } = render(
    <AssistantStreamingMarkdown text={"# Old\n\nTail"} />,
  );
  await screen.findByRole("heading", { name: "Old" });
  parse.mockImplementationOnce(() => new Promise(() => {}));
  rerender(<AssistantStreamingMarkdown text={"# New\n\nTail"} />);
  expect(screen.queryByRole("heading", { name: "Old" })).toBeNull();
  expect(container.textContent).toContain("# New");
});

it("does not mistake a blank line in an unfinished fence following a list for a block boundary", async () => {
  const preceding = "- List\n";
  const open = preceding + "```\nfirst\n\nsecond";
  const { container, rerender } = render(
    <AssistantStreamingMarkdown text={open} />,
  );
  expect(tail(container)).toBe(open);
  expect(parse).not.toHaveBeenCalled();
  rerender(<AssistantStreamingMarkdown text={open + "\n```\nTail"} />);
  expect(tail(container)).toBe("Tail");
  await screen.findByRole("list");
  expect(container.querySelector("pre code")?.textContent).toBe(
    "first\n\nsecond",
  );
});

it("preserves a nested fence and indented code paragraphs until their complete block", async () => {
  const first = "    Indented\n\n";
  const { container, rerender } = render(
    <AssistantStreamingMarkdown text={first} />,
  );
  expect(tail(container)).toBe(first);
  expect(parse).not.toHaveBeenCalled();
  const next = first + "    Also indented\n\n";
  const list = "- List\n\n  ```\n  nested first\n\n  nested second";
  rerender(<AssistantStreamingMarkdown text={next + list} />);
  expect(tail(container)).toBe(list);
  await screen.findByText(/Also indented/, { selector: "pre code" });
  rerender(
    <AssistantStreamingMarkdown text={next + list + "\n  ```\n\nTail"} />,
  );
  expect(tail(container)).toBe("Tail");
  const nestedCode = await screen.findByText(/nested second/, {
    selector: "li pre code",
  });
  expect(nestedCode.textContent).toContain("nested first\n\nnested second");
});

it("formats a completed heading as soon as its line break arrives", async () => {
  const { container, rerender } = render(
    <AssistantStreamingMarkdown text="# First heading" />,
  );
  expect(tail(container)).toBe("# First heading");
  expect(screen.queryByRole("heading")).toBeNull();
  rerender(<AssistantStreamingMarkdown text={"# First heading\nNext paragraph"} />);
  expect(await screen.findByRole("heading", { name: "First heading" })).toBeTruthy();
  expect(tail(container)).toBe("Next paragraph");
});
