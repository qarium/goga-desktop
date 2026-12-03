import { useEffect, useMemo, useState } from "react";
import type { Token } from "marked";
import { renderSafeMarkdown } from "../SafeMarkdownContent";
import { useLocale } from "../useLocale";
import { parseAssistantMarkdown } from "./chat-markdown-queue";

/** Keep responses readable while the shared parser is busy or unavailable. */
export function AssistantMarkdown({ text }: { text: string }) {
  const locale = useLocale();
  const request = useMemo(() => ({ text }), [text]);
  const [result, setResult] = useState<{
    request: typeof request;
    tokens: Token[];
  } | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    parseAssistantMarkdown(request.text, controller.signal).then(
      (tokens) => {
        if (!controller.signal.aborted) setResult({ request, tokens });
      },
      () => {
        if (!controller.signal.aborted) setResult(null);
      },
    );
    return () => controller.abort();
  }, [request]);

  const tokens = result?.request === request ? result.tokens : null;
  const body = useMemo(
    () => (tokens ? renderSafeMarkdown(tokens, text) : null),
    [tokens, text, locale],
  );

  return (
    <div className="assistant-markdown">
      {tokens ? body : <div className="assistant-markdown-plain">{text}</div>}
    </div>
  );
}
