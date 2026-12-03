// @vitest-environment jsdom
import { act, cleanup, render, screen } from "@testing-library/react";
import { Lexer, type Token } from "marked";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

vi.mock("../src/renderer/assistant/chat-markdown-queue", () => ({
  parseAssistantMarkdown: vi.fn(),
}));
import { AssistantMarkdown } from "../src/renderer/assistant/AssistantMarkdown";
import { parseAssistantMarkdown } from "../src/renderer/assistant/chat-markdown-queue";

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const parse = vi.mocked(parseAssistantMarkdown);
const lex = (text: string) => Lexer.lex(text, { gfm: true });

beforeEach(() => {
  parse.mockReset();
  parse.mockImplementation(async (text) => lex(text));
});
afterEach(cleanup);

it("shows plain text immediately instead of a spinner, then renders bounded GFM", async () => {
  const result = deferred<Token[]>();
  parse.mockReturnValueOnce(result.promise);
  const text =
    "## Result\n\n**Important** and `inline`.\n\n1. First\n\n| Step | Result |\n| --- | --- |\n| 1 | Ready |\n\n- [x] Checked\n\n```ts\nconst value = 1;\n```";
  const { container } = render(<AssistantMarkdown text={text} />);
  expect(
    container.querySelector(".assistant-markdown-plain")?.textContent,
  ).toBe(text);
  expect(screen.queryByRole("status")).toBeNull();
  expect(screen.queryByRole("heading")).toBeNull();

  await act(async () => result.resolve(lex(text)));
  expect(screen.getByRole("heading", { name: "Result" })).toBeTruthy();
  expect(container.querySelector("strong")?.textContent).toBe("Important");
  expect(screen.getByRole("table")).toBeTruthy();
  expect(container.querySelector("ol li")?.textContent).toBe("First");
  expect(container.querySelector("pre code")?.textContent).toBe(
    "const value = 1;",
  );
  expect(screen.getByRole("checkbox")).toHaveProperty("disabled", true);
});

it("shows markup, links and image captions as inert text", async () => {
  const text = [
    "<script>test-only()</script>",
    '<img src="file:///secret" onerror="test-only()">',
    "![remote image](https://example.invalid/image.png)",
    "[site](https://example.invalid/) [file](../secret.md) [script link](javascript:alert(1))",
  ].join("\n\n");
  const { container } = render(<AssistantMarkdown text={text} />);
  expect(await screen.findByText("site")).toBeTruthy();
  expect(screen.getByText("file")).toBeTruthy();
  expect(screen.getByText(/remote image/)).toBeTruthy();
  expect(container.textContent).toContain("<script>test-only()</script>");
  expect(
    container.querySelector("script,img,iframe,object,a,button"),
  ).toBeNull();
});

it("keeps exact text readable on failure and cancels late results on replacement or unmount", async () => {
  const first = deferred<Token[]>();
  const second = deferred<Token[]>();
  const last = deferred<Token[]>();
  parse
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(last.promise);
  const { container, rerender, unmount } = render(
    <AssistantMarkdown text="# First" />,
  );
  const firstSignal = parse.mock.calls[0]![1];
  const replacement = "Raw  spaces\n\n## Replacement\n";
  rerender(<AssistantMarkdown text={replacement} />);
  expect(firstSignal.aborted).toBe(true);

  await act(async () => first.resolve(lex("# First")));
  expect(screen.queryByRole("heading", { name: "First" })).toBeNull();
  await act(async () => second.reject(new Error("fixture failed")));
  expect(
    container.querySelector(".assistant-markdown-plain")?.textContent,
  ).toBe(replacement);
  expect(container.textContent).not.toContain("fixture failed");

  rerender(<AssistantMarkdown text="Last" />);
  const lastSignal = parse.mock.calls[2]![1];
  unmount();
  expect(lastSignal.aborted).toBe(true);
  await act(async () => last.resolve(lex("Last")));
});
