import { useLayoutEffect, useRef } from "react";
import type { ScopeRef } from "../../shared/context";
import { t } from "../../shared/i18n";
import { isOverviewPath } from "../../shared/project-overview";
import { AssistantIcon } from "./AssistantContext";
import { readWithSignal } from "../read-request";
import { searchPassages } from "./document-context";
type Props = {
  owner: ScopeRef;
  enabled: boolean;
  current: string;
  className: string;
  reveal: (id: string) => boolean;
} & (
  | { kind: "usages"; paths: string[] }
  | { kind: "history"; year: string; entry: string; entries: string[] }
);
/** The search and all links belong to the snapshot the reader actually prepared.
 * A model-supplied path is never handed to the filesystem or a generic opener. */
export function ReaderHelp(props: Props) {
  const { kind, owner, enabled } = props,
    scope = JSON.stringify([owner, kind, props.current, enabled]);
  const signal = useRef<AbortController | null>(null);
  useLayoutEffect(() => {
    signal.current = new AbortController();
    const c = signal.current;
    return () => c.abort();
  }, [scope]);
  const label = t(
    kind === "usages" ? "assistantPlaces.usages" : "assistantPlaces.history",
  );
  return (
    <AssistantIcon
      className={props.className}
      label={label}
      owner={owner}
      intent={
        kind === "usages" ? "project.usages-search" : "project.history-search"
      }
      disabled={!enabled}
      prepare={() => {
        const c = signal.current;
        if (!enabled || !c || c.signal.aborted)
          throw Error(t("assistantPlaces.scopeError"));
        const verified = new Map<string, string>();
        const check = () => {
          if (c.signal.aborted) throw Error(t("assistantPlaces.scopeError"));
        };
        const year = props.kind === "history" ? props.year : "";
        return {
          title: label,
          text:
            props.kind === "usages"
              ? ".goga/usages/"
              : ".goga/history/" + year + "/" + props.entry,
          suggestion: t(
            kind === "usages"
              ? "assistantPlaces.usagesHint"
              : "assistantPlaces.historyHint",
          ),
          reveal: (id) =>
            !c.signal.aborted &&
            !!verified.get(id) &&
            props.reveal(verified.get(id)!),
          lookup: async (q) => {
            verified.clear();
            check();
            const sources = new Map<
              string,
              () => Promise<string | undefined>
            >();
            if (props.kind === "usages") {
              for (const p of props.paths) {
                if (!isOverviewPath(p) || !p.toLowerCase().endsWith(".md"))
                  continue;
                sources.set(".goga/usages/" + p, async () => {
                  check();
                  const r = await readWithSignal(
                    c.signal,
                    "readProjectSpecification",
                    owner,
                    p,
                  );
                  check();
                  return r.exists && r.path === p ? r.text : undefined;
                });
              }
            } else {
              const entries = props.entry
                ? [props.entry]
                : props.entries.slice(0, 6);
              for (const entry of entries) {
                check();
                if (!props.entries.includes(entry)) continue;
                const files = await readWithSignal(
                  c.signal,
                  "listHistoryArtifacts",
                  owner,
                  year,
                  entry,
                );
                check();
                for (const f of files) {
                  if (
                    !f.readable ||
                    f.kind !== "file" ||
                    !isOverviewPath(f.path)
                  )
                    continue;
                  const path =
                    ".goga/history/" + year + "/" + entry + "/" + f.path;
                  sources.set(path, async () => {
                    check();
                    const r = await readWithSignal(
                      c.signal,
                      "readHistoryArtifact",
                      owner,
                      year,
                      entry,
                      f.path,
                    );
                    check();
                    return r.relativePath === path ? r.text : undefined;
                  });
                }
              }
            }
            const hits = await searchPassages(
              q,
              [...sources.keys()],
              async (p) => {
                check();
                return sources.get(p)?.();
              },
            );
            check();
            for (const h of hits) {
              const path = h.title.replace(/:\d+$/, "");
              if (sources.has(path)) verified.set(h.title, path);
            }
            return [
              ...hits,
              {
                title: t("assistantPlaces.matches"),
                text:
                  (hits.length ? "" : t("assistantPlaces.noMatches") + " ") +
                  t("assistantPlaces.partial"),
                kind: "scope",
              },
            ];
          },
        };
      }}
    />
  );
}
