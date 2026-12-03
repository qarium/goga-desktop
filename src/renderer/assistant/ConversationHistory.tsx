import { Fragment, useRef, useState, type ReactNode } from "react";
import { Paperclip } from "lucide-react";
import type {
  AssistantAttachment,
  AssistantMessage,
} from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { cleanEvidence } from "./compose";
import "./conversation-history.css";

const PAGE = 30;
export const QUOTE_KIND = "history-quote";

/** Remount on owner/account/generation changes. Absolute positions identify immutable turns. */
export function ConversationHistory({
  messages,
  atBoundary,
  children,
}: {
  messages: readonly AssistantMessage[];
  /** UI-only content placed after this many real messages. */
  atBoundary?: (messageCount: number) => ReactNode;
  children: (message: AssistantMessage, absoluteIndex: number) => ReactNode;
}) {
  const [from, setFrom] = useState<number | null>(null),
    start = Math.max(
      0,
      Math.min(from ?? messages.length - PAGE, messages.length - PAGE),
    );
  return (
    <>
      {start > 0 && (
        <button
          type="button"
          className="link assistant-earlier"
          onClick={() => setFrom(Math.max(0, start - PAGE))}
        >
          {t("assistant.historyPrevious")}
        </button>
      )}
      {atBoundary?.(start)}
      {messages.slice(start).map((m, i) => (
        <Fragment key={start + i}>
          {children(m, start + i)}
          {atBoundary?.(start + i + 1)}
        </Fragment>
      ))}
    </>
  );
}

/** An explicitly selected quote is inert text, never a skill, draft, receipt or tool grant. */
export function historyQuote(
  m: AssistantMessage,
  index: number | null,
): AssistantAttachment | null {
  const a = index === null ? undefined : m.attachments?.[index];
  if (index !== null && !a) return null;
  const text = cleanEvidence(a ? a.text : m.text).trim();
  if (!text) return null;
  const title = a
    ? t("assistant.historyAttachment", {
        name: cleanEvidence(a.title).slice(0, 140),
      })
    : t(
        m.role === "user"
          ? "assistant.historyQuestion"
          : "assistant.historyReply",
      );
  return {
    kind: QUOTE_KIND,
    title,
    text:
      text.length > 2000
        ? text.slice(0, 1999).replace(/[\uD800-\uDBFF]$/, "") + "…"
        : text,
  };
}
export function HistoryQuoteAction({
  message,
  disabled,
  pick,
}: {
  message: AssistantMessage;
  disabled: boolean;
  pick: (i: number | null) => void;
}) {
  const menu = useRef<HTMLDetailsElement>(null),
    label = t("assistant.historyAttach"),
    attachments = message.attachments ?? [],
    submit = (i: number | null) => {
      if (disabled) return;
      if (menu.current) menu.current.open = false;
      pick(i);
    };
  if (!attachments.length || disabled)
    return (
      <button
        type="button"
        className="assistant-history-action"
        aria-label={label}
        title={label}
        disabled={disabled || !message.text.trim()}
        onClick={() => submit(null)}
      >
        <Paperclip size={13} />
      </button>
    );
  return (
    <details ref={menu} className="assistant-history-choice">
      <summary
        className="assistant-history-action"
        aria-label={label}
        title={label}
      >
        <Paperclip size={13} />
      </summary>
      <div>
        <button
          className="link"
          type="button"
          disabled={!message.text.trim()}
          onClick={() => submit(null)}
        >
          {t("assistant.historyText")}
        </button>
        {attachments.map((a, i) => (
          <button
            className="link"
            type="button"
            disabled={!a.text.trim()}
            key={i}
            onClick={() => submit(i)}
          >
            {t("assistant.historyChoose", {
              name: cleanEvidence(a.title).slice(0, 140),
            })}
          </button>
        ))}
      </div>
    </details>
  );
}
