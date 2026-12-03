import { t as msg } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { useEffect, useMemo, useState } from "react";
import type { Token } from "marked";
import { lexHistoryMarkdown } from "./history-markdown-worker-client";
import { LoadingBoundary } from "./LoadingBoundary";
import { renderSafeMarkdown } from "./SafeMarkdownContent";

export { artifactLink } from "./SafeMarkdownContent";

/** React nodes only: scripts, HTML, external images and embedded resources stay inert. */
export function HistoryMarkdown({
  text,
  path,
  onFile,
}: {
  text: string;
  path: string;
  onFile?: (path: string) => void;
}) {
  useLocale();
  const request = useMemo(() => ({ text, path }), [text, path]);
  const [result, setResult] = useState<{
    request: typeof request;
    tokens?: Token[];
  } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    lexHistoryMarkdown(text, controller.signal).then(
      (tokens) => {
        if (!controller.signal.aborted) setResult({ request, tokens });
      },
      () => {
        if (!controller.signal.aborted) setResult({ request });
      },
    );
    return () => controller.abort();
  }, [request]);
  const current = result?.request === request ? result : null;
  const body = useMemo(
    () =>
      current?.tokens
        ? renderSafeMarkdown(current.tokens, text, path, onFile)
        : null,
    [current, text, path, onFile],
  );
  return (
    <LoadingBoundary
      pending={!current}
      label={msg("project.formattingMarkdown")}
    >
      {current && (
        <article className="history-markdown">
          {current.tokens ? (
            body
          ) : (
            <>
              <p className="history-image-note">
                {msg("project.markdownPreviewIsUnavailableShowingPlainText")}
              </p>
              <pre className="history-plain">{text}</pre>
            </>
          )}
        </article>
      )}
    </LoadingBoundary>
  );
}
