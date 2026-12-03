import { useEffect, useMemo, useState } from "react";
import type { AssistantDraftRef } from "../../shared/assistant";
import type { ScopeRef } from "../../shared/context";
import { t } from "../../shared/i18n";
import {
  focusReviewedDraft,
  reviewOpenDraft,
  useDraftRegistryVersion,
  type DraftReviewSnapshot,
} from "./draft-rebind";
import { changedLine, sanitizedReviewText } from "./draft-review-text";
import { scopeKey } from "./compose";
import "./DraftConflictReview.css";
import { MergeDraftReview } from "./MergeDraftReview";

function Excerpt({
  name,
  text,
  line,
}: {
  name: string;
  text: string;
  line: number;
}) {
  const lines = text.split(/\r?\n/);
  const current = Math.max(0, Math.min(line - 1, lines.length - 1)),
    begin = Math.max(0, current - 2),
    end = Math.min(lines.length, current + 5);
  return (
    <div className="assistant-draft-excerpt">
      <h5>{name}</h5>
      <pre>
        {lines.slice(begin, end).map((s, i) => (
          <span key={i} data-active={begin + i === current || undefined}>
            <small aria-hidden>{begin + i + 1}</small>
            {s || " "}
            {i + begin + 1 < end ? "\n" : ""}
          </span>
        ))}
      </pre>
    </div>
  );
}

export function DraftConflictReview({
  owner,
  draftRef,
  proposal,
  base,
}: {
  owner: ScopeRef | null;
  draftRef: AssistantDraftRef | undefined;
  proposal: string;
  base?: string;
}) {
  const stamp = useDraftRegistryVersion(),
    [attempt, setAttempt] = useState(0);
  const [record, setRecord] = useState<{
    id: string;
    data: DraftReviewSnapshot | null;
  } | null>(null);
  const id = JSON.stringify([
    scopeKey(owner),
    draftRef?.kind,
    draftRef?.path,
    draftRef?.version,
    draftRef?.digest,
    stamp,
    attempt,
  ]);
  useEffect(() => {
    let live = true;
    if (owner && draftRef)
      void reviewOpenDraft(owner, draftRef).then(
        (data) => {
          if (live) setRecord({ id, data });
        },
        () => {
          if (live) setRecord({ id, data: null });
        },
      );
    return () => {
      live = false;
    };
  }, [id]);
  const safe = useMemo(
    () =>
      draftRef
        ? {
            proposal: sanitizedReviewText(draftRef, proposal),
            base:
              base === undefined
                ? undefined
                : sanitizedReviewText(draftRef, base),
          }
        : null,
    [draftRef, proposal, base],
  );
  const current = record?.id === id ? record.data : undefined;
  if (!owner || !draftRef || !safe)
    return <p className="hint">{t("assistantPlaces.reviewMissingEditor")}</p>;
  const line = current
    ? Math.min(
        ...[
          changedLine(safe.base ?? current.editor, current.editor),
          changedLine(safe.base ?? current.editor, safe.proposal),
          current.disk !== undefined
            ? changedLine(safe.base ?? current.editor, current.disk)
            : null,
        ].filter((x): x is number => x !== null),
        Infinity,
      )
    : 1;
  const focusLine = Number.isFinite(line) ? line : 1;
  return (
    <section
      className="assistant-draft-review"
      aria-label={t("assistantPlaces.reviewTitle")}
    >
      <h4>{t("assistantPlaces.reviewTitle")}</h4>
      <p>{t("assistantPlaces.reviewNote")}</p>
      {current === undefined ? (
        <p role="status">{t("assistantPlaces.reviewReading")}</p>
      ) : !current ? (
        <p role="status">{t("assistantPlaces.reviewMissingEditor")}</p>
      ) : (
        <>
          {safe.base === undefined ? (
            <p>{t("assistantPlaces.reviewMissingBase")}</p>
          ) : (
            <Excerpt
              name={t("assistantPlaces.reviewBase")}
              text={safe.base}
              line={focusLine}
            />
          )}
          <Excerpt
            name={t("assistantPlaces.reviewCurrent")}
            text={current.editor}
            line={focusLine}
          />
          {current.disk !== undefined && (
            <Excerpt
              name={t("assistantPlaces.reviewDisk")}
              text={current.disk}
              line={focusLine}
            />
          )}
          {current.diskMissing && (
            <p>{t("assistantPlaces.reviewDiskMissing")}</p>
          )}
          {current.diskUnavailable && (
            <p>{t("assistantPlaces.reviewDiskUnavailable")}</p>
          )}
          <Excerpt
            name={t("assistantPlaces.reviewProposed")}
            text={safe.proposal}
            line={focusLine}
          />
          {current.diskChanged && (
            <p>{t("assistantPlaces.mergeDiskChanged")}</p>
          )}
          {base !== undefined &&
            safe.base === base &&
            safe.proposal === proposal &&
            current.prepareMerge && (
              <MergeDraftReview
                key={JSON.stringify([id, base, proposal])}
                snapshot={current}
                base={base}
                proposal={proposal}
              />
            )}
          <button
            type="button"
            onClick={() => {
              if (!focusReviewedDraft(owner, draftRef, focusLine))
                setAttempt((x) => x + 1);
            }}
          >
            {t("assistantPlaces.reviewEditor")}
          </button>
        </>
      )}
      <button type="button" onClick={() => setAttempt((x) => x + 1)}>
        {t("assistantPlaces.reviewRefresh")}
      </button>
    </section>
  );
}
