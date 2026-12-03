import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { DesktopAPI } from "../../shared/bridge";
import type { ScopeRef } from "../../shared/context";
import {
  isOverviewPath,
  type OverviewEntry,
  type OverviewFileActionPreview,
} from "../../shared/project-overview";
import { t } from "../../shared/i18n";
import type { OverviewStore } from "../overview/store";
import { AssistantIcon } from "./AssistantContext";
import type { AssistantSource } from "./compose";
import { treeEvidence } from "./document-context";

type Op = { kind: "move" | "delete"; path: string; destination?: string };
type Props = {
  owner: ScopeRef;
  store: OverviewStore;
  api: DesktopAPI;
  directory: string;
  selected: string[];
  entries: () => { rows: OverviewEntry[]; partial: boolean };
  enabled: boolean;
  openFile: (id: string) => void;
  changed: (ops: Op[]) => void;
};
export function reviewTreeOperations(
  value: unknown,
  data: ReturnType<typeof treeEvidence>,
): Op[] | undefined {
  if (!Array.isArray(value) || value.length < 1 || value.length > 12) return;
  const listed = new Map(data.entries.map((x) => [x.path, x.kind])),
    used = new Set<string>(),
    out: Op[] = [];
  const inFolder = (p: string) =>
    !data.directory || p.startsWith(data.directory + "/");
  for (const x of value) {
    if (
      !x ||
      typeof x !== "object" ||
      !isOverviewPath(x.path) ||
      !inFolder(x.path) ||
      listed.get(x.path) !== "file" ||
      used.has(x.path.toLowerCase())
    )
      return;
    used.add(x.path.toLowerCase());
    if (x.kind === "delete" && !x.destination)
      out.push({ kind: "delete", path: x.path });
    else if (
      x.kind === "move" &&
      isOverviewPath(x.destination) &&
      inFolder(x.destination) &&
      !used.has(x.destination.toLowerCase()) &&
      ![...listed.keys()].some(
        (p) => p.toLowerCase() === x.destination.toLowerCase(),
      )
    ) {
      const parent = x.destination.split("/").slice(0, -1).join("/");
      if (parent !== data.directory && listed.get(parent) !== "directory")
        return;
      used.add(x.destination.toLowerCase());
      out.push({ kind: "move", path: x.path, destination: x.destination });
    } else return;
  }
  return out;
}
export function OverviewTreeHelp(props: Props) {
  const { owner, store, directory, selected, enabled, api } = props;
  const latest = useRef<Props | null>(props),
    run = useRef(false),
    dialog = useRef<HTMLDialogElement>(null);
  const [plan, setPlan] = useState<{
    ops: Op[];
    check: () => boolean;
    tickets?: OverviewFileActionPreview[];
  } | null>(null);
  const [message, setMessage] = useState(""),
    [busy, setBusy] = useState(false);
  useLayoutEffect(() => {
    latest.current = props;
    return () => {
      latest.current = null;
    };
  });
  const same = (value: Props) =>
    !!latest.current?.enabled &&
    latest.current.store === value.store &&
    latest.current.directory === value.directory &&
    JSON.stringify(latest.current.owner) === JSON.stringify(value.owner) &&
    JSON.stringify(store.sessionScope()) === JSON.stringify(value.owner);
  useEffect(() => {
    setPlan(null);
    setMessage("");
  }, [JSON.stringify(owner), directory, enabled]);
  useEffect(() => {
    if (!plan || !dialog.current) return;
    const node = dialog.current;
    if (!node.open) node.showModal?.();
    return () => {
      if (node.open) node.close();
    };
  }, [!!plan]);
  const [outcomes, setOutcomes] = useState<Record<string, string> | null>(null);
  const clean = (ops: Op[]) =>
    ops.every((op) => {
      const f = store.getSnapshot().files[op.path];
      return (
        !f || (!f.busy && !f.changedExternally && f.text === f.document.text)
      );
    });
  return (
    <>
      <AssistantIcon
        owner={owner}
        intent="overview.file-tree"
        label={t("assistantPlaces.tree")}
        disabled={!enabled}
        prepare={() => {
          const { rows, partial } = props.entries();
          const packet = treeEvidence(directory, selected, rows);
          packet.partial ||= partial;
          if (JSON.stringify(packet).length > 44_000)
            throw Error(t("assistantPlaces.tooMany"));
          const allowed = new Set(
            packet.entries.filter((f) => f.kind === "file").map((f) => f.path),
          );
          const make = (planMode: boolean): AssistantSource => ({
            title: t("assistantPlaces.tree"),
            kind: planMode ? "tree-plan" : "tree-search",
            text: JSON.stringify(packet),
            suggestion: t(
              planMode
                ? "assistantPlaces.planHint"
                : "assistantPlaces.treeHint",
            ),
            alternative: {
              title: t(
                planMode
                  ? "assistantPlaces.treeSearchMode"
                  : "assistantPlaces.treePlanMode",
              ),
              select: () => {
                if (!same(props)) throw Error(t("assistantPlaces.stalePlan"));
                return make(!planMode);
              },
            },
            reveal: (id) => {
              if (!same(props) || !allowed.has(id)) return false;
              if (
                !latest.current
                  ?.entries()
                  .rows.some((r) => r.path === id && r.kind === "file")
              )
                return false;
              latest.current.openFile(id);
              return true;
            },
            reviewPlan: !planMode
              ? undefined
              : (input) => {
                  const ops = reviewTreeOperations(input, packet);
                  if (run.current || !ops || !same(props) || !clean(ops))
                    return false;
                  const check = () =>
                    same(props) &&
                    clean(ops) &&
                    !!reviewTreeOperations(
                      ops,
                      treeEvidence(
                        directory,
                        selected,
                        latest.current!.entries().rows,
                      ),
                    );
                  if (!check()) return false;
                  // Acquire the normal scoped, single-use Desktop tickets BEFORE asking
                  // for confirmation; the host independently checks them at publication.
                  run.current = true;
                  setBusy(true);
                  setMessage("");
                  setOutcomes(null);
                  setPlan({ ops, check });
                  void (async () => {
                    const tickets: OverviewFileActionPreview[] = [];
                    for (const op of ops) {
                      if (!check()) throw Error(t("assistantPlaces.stalePlan"));
                      tickets.push(
                        await api.prepareOverviewFileAction(
                          owner,
                          op.kind === "move"
                            ? {
                                kind: "rename",
                                fileOnly: true,
                                path: op.path,
                                destination: op.destination!,
                              }
                            : {
                                kind: "trash",
                                fileOnly: true,
                                paths: [op.path],
                              },
                        ),
                      );
                    }
                    if (check())
                      setPlan((p) =>
                        p?.ops === ops ? { ops, check, tickets } : p,
                      );
                  })()
                    .catch(() => {
                      if (same(props))
                        setMessage(t("assistantPlaces.stalePlan"));
                    })
                    .finally(() => {
                      run.current = false;
                      if (latest.current) setBusy(false);
                    });
                  return true;
                },
          });
          return make(false);
        }}
      />
      {plan && (
        <dialog
          ref={dialog}
          className="modal-panel assistant-tree-review"
          onCancel={(event) => {
            event.preventDefault();
            if (!run.current || !plan.tickets) setPlan(null);
          }}
        >
          <h3>{t("assistantPlaces.reviewPlan")}</h3>
          <ul>
            {plan.ops.map((op) => (
              <li key={op.path}>
                {op.kind === "delete" ? t("general.delete") + ": " : ""}
                <code>{op.path}</code>
                {op.destination && (
                  <>
                    {" "}
                    → <code>{op.destination}</code>
                  </>
                )}
                {outcomes && (
                  <small>
                    {" "}
                    · {outcomes[op.path] ?? t("assistantPlaces.notAttempted")}
                  </small>
                )}
              </li>
            ))}
          </ul>
          {message && <p role="status">{message}</p>}
          <div className="dialog-actions">
            <button
              type="button"
              disabled={busy && !!plan.tickets}
              onClick={() => setPlan(null)}
            >
              {t("general.cancel")}
            </button>
            <button
              type="button"
              className="primary"
              disabled={!plan.tickets || busy || !!message}
              onClick={async () => {
                if (run.current || !plan.tickets || !plan.check()) {
                  setMessage(t("assistantPlaces.stalePlan"));
                  return;
                }
                run.current = true;
                setBusy(true);
                setOutcomes({});
                let count = 0;
                try {
                  for (const [i, ticket] of plan.tickets.entries()) {
                    if (!same(props) || !clean(plan.ops.slice(i)))
                      throw Error();
                    setOutcomes((old) => ({
                      ...old,
                      [plan.ops[i].path]: t("assistantPlaces.unverified"),
                    }));
                    const r = await api.executeOverviewFileAction(ticket.token);
                    if (r.completedPaths.includes(plan.ops[i].path)) {
                      count++;
                      if (same(props))
                        setOutcomes((old) => ({
                          ...old,
                          [plan.ops[i].path]: t("assistantPlaces.completed"),
                        }));
                      if (same(props)) {
                        await store.applyFileAction(
                          ticket.kind,
                          r.completedPaths,
                          ticket.destination,
                        );
                        props.changed([plan.ops[i]]);
                      }
                    }
                    if (r.status !== "done") throw Error();
                  }
                  if (same(props))
                    setMessage(t("assistantPlaces.finishPlan", { count }));
                } catch {
                  if (same(props))
                    setMessage(
                      t("assistantPlaces.finishPlan", { count }) +
                        " " +
                        t("assistantPlaces.stalePlan"),
                    );
                } finally {
                  run.current = false;
                  if (latest.current) setBusy(false);
                }
              }}
            >
              {t("assistantPlaces.applyPlan")}
            </button>
          </div>
        </dialog>
      )}
    </>
  );
}
