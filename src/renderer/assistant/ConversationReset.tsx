import { Fragment, useId, type ReactNode, type RefObject } from "react";
import { Trash2, Undo2 } from "lucide-react";
import type { AssistantMessage } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { HintButton } from "../ActionHint";
import { AssistantMarkdown } from "./AssistantMarkdown";
import { ConversationHistory } from "./ConversationHistory";
import { ToolActivity } from "./ToolReceipt";
import { QuestionExchangeHistory } from "./UserQuestionCard";

type FollowUp = NonNullable<AssistantMessage["followUps"]>[number];
export function FollowUpMessages({ messages, badges }: {
  messages?: AssistantMessage["followUps"];
  badges?: (message: FollowUp) => ReactNode;
}) {
  return messages?.map(message => (
    <article key={message.id} className="assistant-message user">
      <header className="assistant-message-heading"><small>{t("assistant.you")}</small></header>
      <AssistantMarkdown text={message.text} />
      {badges?.(message)}
      {message.delivery && <small className="muted" role="status">
        {t(message.delivery === "waiting" ? "assistant.steerWaiting"
          : message.delivery === "notDelivered" ? "assistant.steerNotDelivered" : "assistant.steerUnknown")}
      </small>}
    </article>
  ));
}

/** The grace-period transcript is visible, but its old actions are no longer live. */
export function PreviousConversation({ messages, atBoundary }: {
  messages: AssistantMessage[];
  atBoundary?: (messageCount: number) => ReactNode;
}) {
  return (
    <ConversationHistory messages={messages} atBoundary={atBoundary}>
      {(m, i) => (
        <Fragment key={i}>
          <article className={"assistant-message " + m.role}>
            <header className="assistant-message-heading">
              <small>{t(m.role === "user" ? "assistant.you" : "assistant.name")}</small>
            </header>
            <QuestionExchangeHistory exchanges={m.questionExchanges} />
            <AssistantMarkdown text={m.text} />
            <ToolActivity activity={m.toolActivity} receipts={m.receipts} />
          </article>
          <FollowUpMessages messages={m.followUps} />
        </Fragment>
      )}
    </ConversationHistory>
  );
}

export function ConversationResetControl({ placement, seconds, disabled, onClick, button }: {
  placement: "header" | "hint";
  seconds: number;
  disabled: boolean;
  onClick: () => void;
  button: RefObject<HTMLButtonElement | null>;
}) {
  const note = useId(), label = t(seconds ? "assistant.clearUndo" : "assistant.clear");
  const icon = seconds ? <Undo2 size={15} aria-hidden="true" /> : <Trash2 size={15} aria-hidden="true" />;
  const countdown = seconds > 0
    ? <span aria-hidden="true">{label} · {t("assistant.clearSeconds", { seconds })}</span>
    : null;
  if (placement === "hint") return (
    <div className="assistant-history-reset">
      <button type="button" ref={button} disabled={disabled} aria-label={label} aria-describedby={note} onClick={onClick}>
        {icon}
        {countdown ?? label}
      </button>
      <small id={note}>{t(seconds ? "assistant.clearPending" : "assistant.clearNote")}</small>
    </div>
  );
  return (
    <>
      <HintButton
        type="button" ref={button} disabled={disabled} aria-label={label}
        hint={label} aria-describedby={seconds ? note : undefined}
        className={seconds ? "assistant-history-undo" : undefined} onClick={onClick}
      >
        {icon}
        {countdown}
      </HintButton>
      {!!seconds && <small id={note} className="sr-only">{t("assistant.clearPending")}</small>}
    </>
  );
}
