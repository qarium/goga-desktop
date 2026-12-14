import { useEffect, useMemo, useState } from "react";
import { t } from "../../shared/i18n";
import type { DraftReviewSnapshot } from "./draft-rebind";
import { mergeDraftText } from "./merge-draft-text";

type Choice = { method: "mine" | "theirs" | "manual"; text: string };
type Apply = (value: string) => Promise<boolean>;
export function MergeDraftReview({
  snapshot,
  base,
  proposal,
}: {
  snapshot: DraftReviewSnapshot;
  base: string;
  proposal: string;
}) {
  const [permission, setPermission] = useState<Apply | null>(null),
    [choices, pick] = useState<Record<number, Choice>>({}),
    [state, setState] = useState<"ready" | "pending" | "done" | "stale">(
      "ready",
    );
  useEffect(() => {
    let live = true;
    setPermission(null);
    const ready = snapshot.prepareMerge;
    if (ready)
      void ready(base, proposal).then(
        (cap) => {
          if (live) setPermission(() => cap);
        },
        () => {
          if (live) setPermission(null);
        },
      );
    return () => {
      live = false;
    };
  }, [snapshot, base, proposal]);
  const chunks = useMemo(
    () => (permission ? mergeDraftText(base, snapshot.editor, proposal) : []),
    [permission, base, snapshot, proposal],
  );
  if (!permission) return null;
  const overlap = chunks.some((c) => c.kind === "conflict");
  const finished = chunks.every((c, i) => c.kind === "text" || !!choices[i]);
  const merged = chunks
    .map((c, i) => (c.kind === "text" ? c.text : (choices[i]?.text ?? "")))
    .join("");
  const set = (i: number, method: Choice["method"], text: string) => {
    pick((old) => ({ ...old, [i]: { method, text } }));
  };
  return (
    <section
      className="assistant-merge-draft"
      aria-label={t("assistantPlaces.mergeTitle")}
    >
      <h5>
        {t(
          overlap
            ? "assistantPlaces.mergeConflict"
            : "assistantPlaces.mergeClean",
        )}
      </h5>
      <small>{t("assistantPlaces.mergeNote")}</small>
      {overlap &&
        chunks.map((chunk, i) => {
          if (chunk.kind !== "conflict") return null;
          const selected = choices[i],
            crlf = [chunk.mine, chunk.theirs, chunk.base, snapshot.editor]
              .find((v) => v.includes("\n"))
              ?.includes("\r\n");
          return (
            <fieldset key={i} disabled={state !== "ready"}>
              <legend>
                {t("assistantPlaces.mergeAt", { line: chunk.line })}
              </legend>
              <pre>{chunk.mine || t("assistantPlaces.mergeEmpty")}</pre>
              <button
                type="button"
                aria-pressed={selected?.method === "mine"}
                onClick={() => set(i, "mine", chunk.mine)}
              >
                {t("assistantPlaces.mergeMine")}
              </button>
              <pre>{chunk.theirs || t("assistantPlaces.mergeEmpty")}</pre>
              <button
                type="button"
                aria-pressed={selected?.method === "theirs"}
                onClick={() => set(i, "theirs", chunk.theirs)}
              >
                {t("assistantPlaces.mergeTheirs")}
              </button>
              <button
                type="button"
                aria-pressed={selected?.method === "manual"}
                onClick={() => set(i, "manual", selected?.text ?? chunk.mine)}
              >
                {t("assistantPlaces.mergeManual")}
              </button>
              {selected?.method === "manual" && (
                <label>
                  {t("assistantPlaces.mergeEntry")}
                  <textarea
                    data-editor-surface=""
                    maxLength={16000}
                    value={selected.text}
                    onChange={(e) =>
                      set(
                        i,
                        "manual",
                        crlf
                          ? e.target.value.replace(/\r?\n/g, "\r\n")
                          : e.target.value,
                      )
                    }
                  />
                </label>
              )}
            </fieldset>
          );
        })}
      {finished && (
        <details open={!overlap || undefined}>
          <summary>{t("assistantPlaces.mergePreview")}</summary>
          <pre>{merged || t("assistantPlaces.mergeEmpty")}</pre>
        </details>
      )}
      {state === "done" ? (
        <p role="status">{t("assistantPlaces.mergeDone")}</p>
      ) : state === "stale" ? (
        <p role="status">{t("assistantPlaces.mergeStale")}</p>
      ) : (
        <button
          type="button"
          disabled={!finished || state === "pending"}
          onClick={async () => {
            setState("pending");
            try {
              setState((await permission(merged)) ? "done" : "stale");
            } catch {
              setState("stale");
            }
          }}
        >
          {t("assistantPlaces.mergeApply")}
        </button>
      )}
    </section>
  );
}
