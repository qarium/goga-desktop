import type { ReactNode } from "react";
import { Send, Square, X } from "lucide-react";
import { HintButton } from "../ActionHint";
import { t } from "../../shared/i18n";

const composerHintDelayMs = 450;

type KeyboardState = {
  defaultPrevented?: boolean;
  repeat?: boolean;
  isComposing?: boolean;
  keyCode?: number;
};

/** Returns an intent, leaving context-sensitive Tab/Escape decisions to the dock. */
export function assistantComposerKey(
  event: KeyboardState & {
    key: string;
    ctrlKey?: boolean;
    metaKey?: boolean;
    shiftKey?: boolean;
    altKey?: boolean;
    nativeEvent?: KeyboardState;
  },
): "send" | "stop" | "suggest" | "suppress" | undefined {
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.nativeEvent?.isComposing ||
    event.keyCode === 229 ||
    event.nativeEvent?.keyCode === 229 ||
    event.shiftKey ||
    event.altKey
  )
    return;
  if (event.key === "Enter") return event.repeat ? "suppress" : "send";
  if (event.repeat || event.ctrlKey || event.metaKey) return;
  if (event.key === "Escape") return "stop";
  if (event.key === "Tab") return "suggest";
}

export function AssistantQueuePanel({
  items,
  paused,
  busy,
  onRemove,
  onResume,
}: {
  items: readonly { id: string; text: string; context?: ReactNode; locked?: boolean }[];
  paused: boolean;
  busy: boolean;
  onRemove(id: string): void;
  onResume(): void;
}) {
  if (!items.length) return null;
  return (
    <section className="assistant-queue" aria-label={t("assistant.queueLabel")}>
      <header className="assistant-queue-heading">
        <strong>
          {t("assistant.queuedMessages", { count: items.length })}
        </strong>
        {paused && (
          <>
            <small>{t("assistant.queuePaused")}</small>
            <button
              type="button"
              className="assistant-queue-resume"
              disabled={busy}
              onClick={onResume}
            >
              {t("assistant.resumeQueue")}
            </button>
          </>
        )}
      </header>
      <ol className="assistant-queue-list">
        {items.map((item, index) => {
          const remove = t("assistant.removeQueuedMessage", {
            number: index + 1,
          });
          return (
            <li key={item.id}>
              <div className="assistant-queue-preview">{item.text}</div>
              <HintButton
                type="button"
                className="quiet assistant-queue-remove"
                hint={remove}
                aria-label={remove}
                disabled={item.locked}
                onClick={() => onRemove(item.id)}
              >
                <X size={13} aria-hidden="true" />
              </HintButton>
              {item.context && (
                <div className="assistant-queue-context">{item.context}</div>
              )}
            </li>
          );
        })}
      </ol>
    </section>
  );
}

export function AssistantSendControls({
  sending,
  stopping,
  canSend,
  prepare,
  queued,
  descriptionId,
  onStop,
  onSend,
}: {
  sending: boolean;
  stopping: boolean;
  canSend: boolean;
  prepare: boolean;
  queued: boolean;
  descriptionId?: string;
  onStop(): void;
  onSend(): void;
}) {
  const sendLabel = t(queued ? "assistant.enqueue" : "assistant.send");
  const stop = t("assistant.stop");
  return (
    <div className="assistant-footer-actions">
      {(sending || stopping) && (
        <HintButton
          type="button"
          className="assistant-icon-action assistant-stop-button"
          aria-label={stop}
          aria-busy={stopping || undefined}
          hint={stopping ? t("assistant.stopping") : stop}
          hintDelayMs={composerHintDelayMs}
          disabled={stopping}
          onClick={onStop}
        >
          <Square size={14} aria-hidden="true" />
        </HintButton>
      )}
      {stopping && (
        <span className="assistant-stopping-status" role="status">
          {t("assistant.stopping")}
        </span>
      )}
      {prepare ? (
        <button
          type="button"
          className="assistant-prepare-button"
          disabled={!canSend}
          onClick={onSend}
        >
          {t("assistant.prepare")}
        </button>
      ) : (
        <HintButton
          type="button"
          className="primary assistant-icon-action assistant-send-button"
          aria-label={sendLabel}
          hint={t("assistant.sendHint", { action: sendLabel })}
          hintDelayMs={composerHintDelayMs}
          aria-describedby={descriptionId}
          disabled={!canSend}
          onClick={onSend}
        >
          <Send size={15} aria-hidden="true" />
        </HintButton>
      )}
    </div>
  );
}
