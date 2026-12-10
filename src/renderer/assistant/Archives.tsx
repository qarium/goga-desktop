import { ConversationHistory } from "./ConversationHistory";
import { AssistantMarkdown } from "./AssistantMarkdown";
import { QuestionExchangeHistory } from "./UserQuestionCard";
import { Fragment, useEffect, useRef, useState } from "react";
import { FollowUpMessages } from "./ConversationReset";
import type { AssistantAPI, AssistantChat } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { cleanEvidence } from "./compose";

type Archive = { id: string; label: string; generation: number };
export function AssistantArchives({ api }: { api: AssistantAPI }) {
  const [open, setOpen] = useState(false),
    [rows, setRows] = useState<Archive[]>([]),
    [view, setView] = useState<AssistantChat | null>(null),
    [choose, setChoose] = useState<Archive | null>(null),
    [err, setErr] = useState("");
  const ticket = useRef(0);
  useEffect(
    () => () => {
      ticket.current++;
    },
    [],
  );
  async function run<T>(task: () => Promise<T>, then: (v: T) => void) {
    const n = ++ticket.current;
    setErr("");
    try {
      const v = await task();
      if (ticket.current === n) then(v);
    } catch (e) {
      if (ticket.current === n)
        setErr(
          cleanEvidence(e instanceof Error ? e.message : String(e)).slice(
            0,
            600,
          ),
        );
    }
  }
  if (!api.listSavedArchives) return null;
  return (
    <section className="assistant-archives">
      <button
        className="link"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          setView(null);
          setChoose(null);
          if (!open)
            void run(
              async () =>
                (await api.listSavedArchives()).map(({ id, ownerLabel, label, generation }) => ({
                  id,
                  generation,
                  label: ownerLabel + " · " + label,
                })),
              setRows,
            );
          else ticket.current++;
        }}
      >
        {t("assistant.savedArchives")}
      </button>
      {open && (
        <div>
          {!rows.length && !err && <small>{t("assistant.noArchives")}</small>}
          {rows.map((r) => (
            <div key={r.id}>
              <button
                onClick={() => {
                  setChoose(null);
                  void run(() => api.readSavedArchive(r.id), setView);
                }}
              >
                {r.label}
              </button>{" "}
              <button
                aria-label={t("assistant.clearArchive", { name: r.label })}
                onClick={() => setChoose(r)}
              >
                ×
              </button>
            </div>
          ))}
          {choose && (
            <div role="alertdialog">
              {t("assistant.clearArchive", { name: choose.label })}{" "}
              <button onClick={() => setChoose(null)}>
                {t("assistant.cancel")}
              </button>{" "}
              <button
                onClick={() =>
                  void run(
                    () => api.clearSavedArchive(choose.id, choose.generation),
                    () => {
                      setChoose(null);
                      setView(null);
                      setRows((old) => old.filter((r) => r.id !== choose.id));
                    },
                  )
                }
              >
                {t("assistant.clearNow")}
              </button>
            </div>
          )}
          {view && (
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
                    <QuestionExchangeHistory exchanges={m.questionExchanges} />
                    <AssistantMarkdown text={m.text} />
                  </article>
                  <FollowUpMessages messages={m.followUps} />
                </Fragment>
              )}
            </ConversationHistory>
          )}
          {err && <p role="alert">{err}</p>}
        </div>
      )}
    </section>
  );
}
