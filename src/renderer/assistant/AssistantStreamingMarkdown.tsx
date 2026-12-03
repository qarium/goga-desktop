import { memo, useEffect, useMemo, useState } from "react";
import type { Token } from "marked";
import { MARKDOWN_MAX_CHARACTERS } from "../history-markdown-limits";
import { renderSafeMarkdown } from "../SafeMarkdownContent";
import { useLocale } from "../useLocale";
import { parseAssistantMarkdown } from "./chat-markdown-queue";

const maxLiveBatches = 96;
const blankLine = /^[ 	]*$/u;
const containerStart = /^ {0,3}(?:>|[-+*](?:[ 	]|$)|\d{1,9}[.)](?:[ 	]|$))/u;
const indentedCode = /^(?: {4}| {0,3}\t)/u;
const clearIndentExit = /^ {0,3}[^ \t\r\n]/u;
const containerIndent = /^(?: {2}|[ \t]*\t)/u;
const clearContainerExit = /^[^\s>+*\d-]/u;
const headingLine = /^ {0,3}#{1,6}(?:[ \t]|$)/u;
const fenceLine = /^ {0,3}(`{3,}|~{3,})(.*)$/u;
const rawMarkup: readonly (readonly [RegExp, RegExp])[] = [
  [/^ {0,3}<script(?:[\s>]|$)/iu, /<\/script>/iu],
  [/^ {0,3}<pre(?:[\s>]|$)/iu, /<\/pre>/iu],
  [/^ {0,3}<style(?:[\s>]|$)/iu, /<\/style>/iu],
  [/^ {0,3}<textarea(?:[\s>]|$)/iu, /<\/textarea>/iu],
  [/^ {0,3}<!--/u, /-->/u],
  [/^ {0,3}<\?/u, /\?>/u],
  [/^ {0,3}<!\[CDATA\[/u, /\]\]>/u],
  [/^ {0,3}<![A-Z]/u, />/u],
];
type LiveMarkdown = {
  text: string;
  end: number;
  lineStart: number;
  batches: readonly { offset: number; text: string }[];
  container: "items" | "indent" | null;
  pendingBlank: number;
  fence?: string;
  rawEnd?: RegExp;
};
const initial: LiveMarkdown = {
  text: "",
  end: 0,
  lineStart: 0,
  batches: [],
  container: null,
  pendingBlank: 0,
};

/** Conservative presentation boundaries, not a substitute for the final lexer.
 * Scan only new lines. Contiguous finished input from a single update shares a
 * worker job; an in-progress block never triggers a parse of earlier text. */
function advanceStream(previous: LiveMarkdown, text: string): LiveMarkdown {
  const base = text.startsWith(previous.text) ? previous : initial;
  let { end, lineStart, batches, container, pendingBlank, fence, rawEnd } =
    base;
  if (batches.length >= maxLiveBatches || text.length > MARKDOWN_MAX_CHARACTERS)
    return { ...base, text };
  let searchStart = base.text.length;
  for (
    let newline = text.indexOf("\n", searchStart);
    newline !== -1;
    newline = text.indexOf("\n", searchStart)
  ) {
    const line = text.slice(lineStart, newline).replace(/\r$/u, "");
    lineStart = searchStart = newline + 1;
    const marker = fenceLine.exec(line);
    if (fence) {
      if (
        marker &&
        marker[1]![0] === fence[0] &&
        marker[1]!.length >= fence.length &&
        blankLine.test(marker[2]!)
      ) {
        fence = undefined;
        if (!container) end = lineStart;
      }
      continue;
    }
    if (rawEnd) {
      if (rawEnd.test(line)) rawEnd = undefined;
      continue;
    }
    if (blankLine.test(line)) {
      if (container) pendingBlank = lineStart;
      else end = lineStart;
      continue;
    }
    const startsContainer = containerStart.test(line);
    if (pendingBlank) {
      const continues =
        container === "indent"
          ? indentedCode.test(line)
          : startsContainer || containerIndent.test(line);
      if (!continues) {
        end = pendingBlank;
        container = null;
      }
      pendingBlank = 0;
    }
    if (marker && (marker[1]![0] === "~" || !marker[2]!.includes("`"))) {
      // An unindented fence after a list/quote is a new top-level block,
      // even without a blank line. Indented fences can belong to the list.
      if (line.startsWith(marker[1]!)) container = null;
      fence = marker[1];
      continue;
    }
    if (headingLine.test(line)) end = lineStart;
    const raw = rawMarkup.find(([open]) => open.test(line));
    if (raw && !raw[1].test(line)) {
      rawEnd = raw[1];
      if (!/^ /.test(line)) container = null;
      continue;
    }
    if (startsContainer) container = "items";
    else if (!container && indentedCode.test(line)) container = "indent";
  }
  // Containers can continue across blank lines. When the next block
  // clearly starts outside the container, the first line can stay incomplete.
  const canExit = container === "indent" ? clearIndentExit : clearContainerExit;
  if (pendingBlank && canExit.test(text.slice(lineStart))) {
    end = pendingBlank;
    pendingBlank = 0;
    container = null;
  }
  if (end > base.end) {
    const block = text.slice(base.end, end);
    if (block.trim()) batches = [...batches, { offset: base.end, text: block }];
  }
  return {
    text,
    end,
    lineStart,
    batches,
    container,
    pendingBlank,
    fence,
    rawEnd,
  };
}

const FinishedMarkdown = memo(function FinishedMarkdown({
  text,
}: {
  text: string;
}) {
  const locale = useLocale();
  const [parsed, setParsed] = useState<{
    text: string;
    tokens: Token[];
  } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void parseAssistantMarkdown(text, controller.signal).then(
      (value) => {
        if (!controller.signal.aborted) setParsed({ text, tokens: value });
      },
      () => {}, // Exact plain text remains visible when the parser is busy/unavailable.
    );
    return () => controller.abort();
  }, [text]);
  const tokens = parsed?.text === text ? parsed.tokens : null;
  const body = useMemo(
    () => tokens && renderSafeMarkdown(tokens, text),
    [tokens, text, locale],
  );
  return tokens ? body : <div className="assistant-markdown-plain">{text}</div>;
});

/** Render only immutable parts as Markdown. The current source tail is plain
 * text until its block closes; the final reply still uses AssistantMarkdown. */
export function AssistantStreamingMarkdown({ text }: { text: string }) {
  const [stored, setStored] = useState(initial);
  const draft = stored.text === text ? stored : advanceStream(stored, text);
  if (draft !== stored) setStored(draft);
  const tail = text.slice(draft.end);
  return (
    <div className="assistant-markdown">
      {draft.batches.map((batch) => (
        <FinishedMarkdown key={batch.offset} text={batch.text} />
      ))}
      {tail && <div className="assistant-stream-text">{tail}</div>}
    </div>
  );
}
