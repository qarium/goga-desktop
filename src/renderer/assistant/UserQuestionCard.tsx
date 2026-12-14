import { MessageCircleQuestion } from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type {
  AssistantMessage,
  AssistantQuestionAnswer,
  AssistantUserQuestion,
} from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { AssistantMarkdown } from "./AssistantMarkdown";
import { assistantComposerKey } from "./ComposerControls";

const binaryChoices = [
  { id: "yes", label: "assistant.clarificationYes" },
  { id: "no", label: "assistant.clarificationNo" },
] as const;

export function questionAnswerLabel(
  question: AssistantUserQuestion,
  answer: AssistantQuestionAnswer,
): string | null {
  if (answer.action === "decline") return null;
  const choices = question.mode === "binary"
    ? binaryChoices
        .filter(({ id }) => answer.optionIds?.includes(id))
        .map(({ label }) => t(label))
    : question.options
        .filter(({ id }) => answer.optionIds?.includes(id))
        .map(({ label }) => label);

  return [...choices, ...(answer.text ? [answer.text] : [])].join(" · ");
}

function QuestionContext({ text }: { text: string }) {
  return (
    <div className="assistant-question-context">
      <AssistantMarkdown text={text} />
    </div>
  );
}

export function QuestionExchangeHistory({
  exchanges,
}: {
  exchanges: AssistantMessage["questionExchanges"];
}) {
  return exchanges?.map(({ context, prompt, answer }, index) => (
    <div key={index} className="assistant-question-block">
      <QuestionContext text={context} />
      <div className="assistant-user-question assistant-question-resolved">
        <p className="assistant-question-prompt">{prompt}</p>
        <p className="assistant-question-summary">
          {answer === undefined
            ? t("assistant.clarificationSkipped")
            : t("assistant.clarificationSummary", { answer })}
        </p>
      </div>
    </div>
  ));
}

export function UserQuestionCard({
  question,
  answer,
}: {
  question: AssistantUserQuestion;
  answer: (value: AssistantQuestionAnswer) => Promise<void>;
}) {
  const titleId = useId(),
    modeId = useId(),
    inputId = useId(),
    privacyId = useId(),
    card = useRef<HTMLDivElement>(null),
    submitting = useRef(false);
  const [selected, setSelected] = useState<string[]>([]),
    [text, setText] = useState(""),
    [busy, setBusy] = useState(false),
    [failed, setFailed] = useState(false);

  useEffect(() => {
    card.current?.scrollIntoView?.({ block: "nearest" });
  }, []);

  const isText = question.mode === "text",
    binary = question.mode === "binary",
    multiple = question.mode === "multiple",
    hasText = isText || question.allowCustom,
    trimmed = hasText ? text.trim() : "",
    canAnswer = !!trimmed || !!selected.length,
    mode = t(
      isText
        ? "assistant.clarificationText"
        : multiple
          ? "assistant.clarificationMultiple"
          : "assistant.clarificationSingle",
    ),
    textLabel = t(
      isText
        ? "assistant.clarificationYourAnswer"
        : multiple
          ? "assistant.clarificationAddToAnswer"
          : "assistant.clarificationOwn",
    );

  async function submit(value: AssistantQuestionAnswer) {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    setFailed(false);
    try {
      await answer(value);
    } catch {
      setFailed(true);
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  }

  return (
    <section className="assistant-question-block" aria-labelledby={titleId}>
      {question.context && <QuestionContext text={question.context} />}
      <div ref={card} className="assistant-user-question">
        <header className="assistant-question-meta">
          <span>
            <MessageCircleQuestion size={14} aria-hidden="true" />
            {t("assistant.clarification")}
          </span>
          {!binary && <small id={modeId}>{mode}</small>}
        </header>
        <h3 className="assistant-question-prompt" id={titleId}>{question.prompt}</h3>
        <form
          aria-busy={busy}
          onSubmit={(event) => {
            event.preventDefault();
            if (!canAnswer) return;
            const optionIds = question.options
              .filter((option) => selected.includes(option.id))
              .map((option) => option.id);
            void submit({
              action: "accept",
              ...(optionIds.length ? { optionIds } : {}),
              ...(trimmed ? { text: trimmed } : {}),
            });
          }}
        >
          {binary && (
            <div className="assistant-question-actions assistant-question-binary">
              {binaryChoices.map(({ id, label }) => (
                <button
                  key={id}
                  type="button"
                  className={id === "yes" ? "primary" : undefined}
                  disabled={busy}
                  onClick={() => void submit({ action: "accept", optionIds: [id] })}
                >
                  {t(label)}
                </button>
              ))}
            </div>
          )}
          {!isText && !binary && (
            <fieldset
              className="assistant-question-options"
              aria-labelledby={modeId}
              disabled={busy}
            >
              {question.options.map((option) => (
                <label className="assistant-question-choice" key={option.id}>
                  <input
                    type={multiple ? "checkbox" : "radio"}
                    name={titleId}
                    checked={selected.includes(option.id)}
                    onChange={({ target }) => {
                      if (!multiple) {
                        setText("");
                        setSelected([option.id]);
                      } else {
                        const checked = target.checked;
                        setSelected((previous) =>
                          checked
                            ? [...previous, option.id]
                            : previous.filter((id) => id !== option.id),
                        );
                      }
                    }}
                  />
                  <span>
                    <strong>{option.label}</strong>
                    {option.description && <small>{option.description}</small>}
                  </span>
                </label>
              ))}
            </fieldset>
          )}
          {hasText && (
            <div className="assistant-question-custom">
              <label htmlFor={inputId}>{textLabel}</label>
              <textarea
                id={inputId}
                aria-describedby={privacyId}
                placeholder={t("assistant.clarificationPlaceholder")}
                rows={2}
                maxLength={600}
                value={text}
                disabled={busy}
                onKeyDown={(event) => {
                  const action = assistantComposerKey(event);
                  if (action !== "send" && action !== "suppress") return;
                  event.preventDefault();
                  if (action === "send" && canAnswer && !busy) {
                    event.currentTarget.form?.requestSubmit();
                  }
                }}
                onChange={({ target }) => {
                  setText(target.value);
                  if (!multiple && target.value.trim()) setSelected([]);
                }}
              />
              <small id={privacyId} className="assistant-question-privacy">
                {t("assistant.clarificationPrivacy")}
              </small>
            </div>
          )}
          {failed && (
            <p className="assistant-question-error" role="alert">
              {t("assistant.clarificationError")}
            </p>
          )}
          <div className="assistant-question-actions">
            <button
              type="button"
              disabled={busy}
              onClick={() => void submit({ action: "decline" })}
            >
              {t("assistant.clarificationSkip")}
            </button>
            {(!binary || hasText) && (
              <button className="primary" type="submit" disabled={busy || !canAnswer}>
                {t("assistant.clarificationAnswer")}
              </button>
            )}
          </div>
        </form>
      </div>
    </section>
  );
}
