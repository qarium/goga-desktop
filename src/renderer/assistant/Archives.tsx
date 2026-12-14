import { ConversationHistory } from "./ConversationHistory";
import { AssistantMarkdown } from "./AssistantMarkdown";
import { QuestionExchangeHistory } from "./UserQuestionCard";
import { Archive as ArchiveIcon, Trash2 } from "lucide-react";
import { Fragment, useEffect, useRef, useState } from "react";
import { FollowUpMessages } from "./ConversationReset";
import { TopicModal } from "../TopicsCommon";
import { LoadingState } from "../LoadingBoundary";
import { useLocale } from "../useLocale";
import type { AssistantAPI, AssistantChat } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { cleanEvidence } from "./compose";
import "./AssistantArchives.css";

type Archive = { id: string; label: string; generation: number };
type Failure =
  | { kind: "list" | "clear"; message: string }
  | { kind: "read"; id: string; message: string };
const reason = (e: unknown) =>
  cleanEvidence(e instanceof Error ? e.message : String(e)).slice(0, 600);

export function AssistantArchives({
  api,
  standalone = false,
}: {
  api: AssistantAPI;
  standalone?: boolean;
}) {
  useLocale();
  const [open, setOpen] = useState(false),
    [attempt, setAttempt] = useState(0),
    [rows, setRows] = useState<Archive[]>([]),
    [view, setView] = useState<AssistantChat | null>(null),
    [choose, setChoose] = useState<Archive | null>(null),
    [pending, setPending] = useState<"list" | "read" | "clear" | null>(
      standalone ? "list" : null,
    ),
    [failure, setFailure] = useState<Failure | null>(null);
  const ticket = useRef(0),
    clearing = useRef(false);
  const expanded = standalone || open;
  useEffect(() => {
    const n = ++ticket.current;
    setView(null);
    setChoose(null);
    setFailure(null);
    setRows([]);
    if (!expanded || !api.listSavedArchives) {
      setPending(null);
      return;
    }
    setPending("list");
    void (async () => {
      try {
        const data = await api.listSavedArchives();
        if (n === ticket.current)
          setRows(
            data.map(({ id, ownerLabel, label, generation }) => ({
              id,
              label: ownerLabel + " · " + label,
              generation,
            })),
          );
      } catch (e) {
        if (n === ticket.current)
          setFailure({ kind: "list", message: reason(e) });
      } finally {
        if (n === ticket.current) setPending(null);
      }
    })();
    return () => {
      ticket.current++;
      clearing.current = false;
    };
  }, [api, expanded, attempt]);

  async function readArchive(id: string) {
    if (clearing.current) return;
    const n = ++ticket.current;
    setChoose(null);
    setView(null);
    setPending("read");
    setFailure(null);
    try {
      const chat = await api.readSavedArchive(id);
      if (n === ticket.current) setView(chat);
    } catch (e) {
      if (n === ticket.current)
        setFailure({ kind: "read", id, message: reason(e) });
    } finally {
      if (n === ticket.current) setPending(null);
    }
  }
  async function clearArchive(row: Archive) {
    if (clearing.current) return;
    clearing.current = true;
    const n = ++ticket.current;
    setPending("clear");
    setFailure(null);
    try {
      await api.clearSavedArchive(row.id, row.generation);
      if (n === ticket.current) {
        setChoose(null);
        setView(null);
        setRows((old) => old.filter((r) => r.id !== row.id));
      }
    } catch (e) {
      if (n === ticket.current)
        setFailure({ kind: "clear", message: reason(e) });
    } finally {
      if (n === ticket.current) {
        clearing.current = false;
        setPending(null);
      }
    }
  }
  const dismissClear = () => {
    setChoose(null);
    setFailure(null);
  };
  const failureNotice = failure && (
    <div className="assistant-archive-error">
      <p role="alert" className="error">
        {failure.message}
      </p>
      <button
        type="button"
        onClick={() =>
          failure.kind === "read"
            ? void readArchive(failure.id)
            : setAttempt((x) => x + 1)
        }
      >
        {t("general.retryLoading")}
      </button>
    </div>
  );
  const confirmation = choose && (
    <footer>
      {" "}
      <button
        type="button"
        disabled={pending === "clear"}
        onClick={dismissClear}
      >
        {t("assistant.cancel")}
      </button>
      <button
        type="button"
        disabled={pending === "clear"}
        className="danger"
        onClick={() => void clearArchive(choose)}
      >
        {t("assistant.clearNow")}
      </button>
    </footer>
  );
  if (!api.listSavedArchives) return null;
  return (
    <section
      className={standalone ? "assistant-archive-pane" : "assistant-archives"}
      aria-label={t("assistant.savedArchives")}
    >
      {!standalone && (
        <button
          type="button"
          className="link"
          aria-expanded={expanded}
          disabled={pending === "clear"}
          onClick={() => setOpen(!open)}
        >
          {t("assistant.savedArchives")}
        </button>
      )}
      {expanded && (
        <div className="assistant-archive-content">
          {pending === "list" && (
            <LoadingState label={t("assistant.historyLoading")} />
          )}
          {!pending && !rows.length && !failure && (
            <small>{t("assistant.noArchives")}</small>
          )}
          {rows.map((r) => (
            <div key={r.id} className="assistant-archive-row">
              <button
                type="button"
                className="assistant-archive-open"
                disabled={pending === "clear"}
                onClick={() => void readArchive(r.id)}
              >
                <ArchiveIcon size={16} aria-hidden="true" />
                {r.label}
              </button>
              <button
                type="button"
                className="quiet assistant-archive-clear"
                disabled={pending === "clear"}
                aria-label={t("assistant.clearArchive", { name: r.label })}
                onClick={() => {
                  setChoose(r);
                  setFailure(null);
                }}
              >
                <Trash2 size={15} aria-hidden="true" />
              </button>
            </div>
          ))}
          {choose &&
            (standalone ? (
              <TopicModal
                title={t("assistant.clearArchive", { name: choose.label })}
                className="assistant-archive-clear-dialog"
                closeLabel={t("general.closeConfirmation")}
                busy={pending === "clear"}
                onClose={dismissClear}
              >
                {failure?.kind === "clear" && failureNotice}
                {confirmation}
              </TopicModal>
            ) : (
              <div
                className="assistant-archive-confirm"
                role="alertdialog"
                aria-label={t("assistant.clearArchive", { name: choose.label })}
              >
                <p>{t("assistant.clearArchive", { name: choose.label })}</p>
                {confirmation}
              </div>
            ))}
          {(!standalone || !choose || failure?.kind !== "clear") &&
            failureNotice}
          {pending === "read" && (
            <LoadingState label={t("assistant.historyLoading")} />
          )}
          {view && (
            <div className="assistant-archive-history">
              <ConversationHistory
                key={JSON.stringify([view.handle, view.generation])}
                messages={view.messages}
              >
                {(m, i) => (
                  <Fragment key={i}>
                    <article>
                      <strong>
                        {m.role === "user"
                          ? t("assistant.you")
                          : t("assistant.name")}
                      </strong>
                      <QuestionExchangeHistory
                        exchanges={m.questionExchanges}
                      />
                      <AssistantMarkdown text={m.text} />
                    </article>
                    <FollowUpMessages messages={m.followUps} />
                  </Fragment>
                )}
              </ConversationHistory>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
