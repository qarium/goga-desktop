import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { prepareProcessDiagramLayout } from "./ProcessDiagramLayout";
import dagre from "@dagrejs/dagre";
import { Boxes, TerminalSquare, Plus, Trash2 } from "lucide-react";
import { t } from "../../shared/i18n";
import type { ProcessStageResult } from "../../shared/processes";
export type Slot = { after: string | null; before: string | null };
const WIDTH = 205,
  HEIGHT = 78,
  FIT_INSET = 14,
  SLOT_OFFSET = 25,
  MIME = "application/x-goga-process-stage";
export function graphSlots(stages: ProcessStageResult[]): Slot[] {
  const known = new Set(stages.map((s) => s.id)),
    out: Slot[] = [],
    parents = new Set<string>();
  for (const s of stages) {
    const de = s.dependsOn.filter((k) => known.has(k));
    if (!de.length) out.push({ after: null, before: s.id });
    for (const d of de) {
      out.push({ after: d, before: s.id });
      parents.add(d);
    }
  }
  for (const s of stages)
    if (!parents.has(s.id)) out.push({ after: s.id, before: null });
  return out.length ? out : [{ after: null, before: null }];
}
export const slotLabel = (s: Slot) =>
  s.after && s.before
    ? s.after + " → " + s.before
    : s.after
      ? t("processSchema.afterStage", { id: s.after })
      : s.before
        ? t("processSchema.beforeStage", { id: s.before })
        : t("processSchema.firstStage");
export function ProcessSchemaGraph({
  fit,
  stages,
  selection,
  mutable,
  editableIds,
  onSelect,
  onPlace,
  onDelete,
}: {
  fit: boolean;
  stages: ProcessStageResult[];
  selection: string | null;
  mutable: boolean;
  editableIds: Set<string>;
  onSelect: (id: string) => void;
  onPlace: (id: string | null, slots: Slot[]) => void;
  onDelete: (id: string) => void;
}) {
  const uid = useId().replace(/:/g, ""),
    [dragging, drag] = useState(""),
    [hover, setHover] = useState("");
  const viewport = useRef<HTMLDivElement>(null);
  const normalScroll = useRef({ left: 0, top: 0 });
  // Leave room for insertion buttons and focus outlines inside the fitted drawing.
  const gutterX = fit ? (mutable ? SLOT_OFFSET + 14 : 5) : 59;
  const gutterY = fit ? 5 : 23;
  const graph = useMemo(() => {
    const g = new dagre.graphlib.Graph()
      .setGraph({
        rankdir: "LR",
        ranksep: 84,
        nodesep: 38,
        marginx: gutterX,
        marginy: gutterY,
      })
      .setDefaultEdgeLabel(() => ({}));
    const names = new Set(stages.map((s) => s.id));
    for (const s of stages) g.setNode(s.id, { width: WIDTH, height: HEIGHT });
    for (const s of stages)
      for (const p of s.dependsOn) if (names.has(p)) g.setEdge(p, s.id);
    dagre.layout(g);
    return g;
  }, [stages, gutterX, gutterY]);
  const [space, setSpace] = useState<{ width: number; height: number } | null>(
    null,
  );
  useLayoutEffect(() => {
    const pane = viewport.current;
    if (!pane) return;
    if (!fit) {
      pane.scrollLeft = normalScroll.current.left;
      pane.scrollTop = normalScroll.current.top;
      setSpace(null);
      return;
    }
    const measure = () => {
      const width = pane.clientWidth - 2 * FIT_INSET;
      const height = pane.clientHeight - 2 * FIT_INSET;
      if (width <= 0 || height <= 0) return;
      setSpace((old) =>
        old?.width === width && old.height === height ? old : { width, height },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(pane);
    return () => observer.disconnect();
  }, [fit]);
  const chooseLayout = useMemo(
    () =>
      fit && stages.length > 3 ? prepareProcessDiagramLayout(graph) : null,
    [graph, fit, stages.length],
  );
  const folded = useMemo(
    () => (space && chooseLayout ? chooseLayout(space) : null),
    [space, chooseLayout],
  );
  // Dagre has no finite bounds for an empty graph.
  const size = folded
    ? { width: folded.width, height: folded.height }
    : stages.length
      ? { width: graph.graph().width!, height: graph.graph().height! }
      : { width: 64, height: 64 };
  const zoom =
    fit && space && stages.length
      ? Math.min(space.width / size.width, space.height / size.height)
      : undefined;
  const edgePath = (from: string, to: string) => {
    if (folded) return folded.edge(from, to).d;
    const a = graph.node(from),
      b = graph.node(to);
    return `M${a.x + WIDTH / 2} ${a.y} H${(a.x + b.x) / 2} V${b.y} H${b.x - WIDTH / 2 - 4}`;
  };
  const slots = useMemo(() => graphSlots(stages), [stages]);
  function eligible(e: React.DragEvent) {
    return mutable && e.dataTransfer.types.includes(MIME);
  }
  function current(e: React.DragEvent) {
    const id = e.dataTransfer.getData(MIME);
    return id === "#new" ? null : id;
  }
  function drop(e: React.DragEvent, slots: Slot[]) {
    if (!eligible(e)) return;
    e.preventDefault();
    const id = current(e);
    if (id !== null && !editableIds.has(id)) return;
    drag("");
    setHover("");
    // No action for this card or its current boundary. If multiple branches
    // meet here, keep the chooser when at least one is a different position.
    if (id !== null && slots.every((s) => s.before === id || s.after === id))
      return;
    if (slots.length) onPlace(id, slots);
  }
  function begin(e: React.DragEvent, id: string) {
    e.dataTransfer.effectAllowed = id === "#new" ? "copy" : "move";
    e.dataTransfer.setData(MIME, id);
    drag(id);
  }
  const slotButton = (slot: Slot, x: number, y: number, i: number) => {
    const label = slotLabel(slot);
    return (
      <button
        type="button"
        key={i}
        style={{ left: x, top: y }}
        className={"ps-drop-slot" + (hover === label ? " ps-target" : "")}
        aria-label={t("processSchema.insertAt", { position: label })}
        title={t("processSchema.insertAt", { position: label })}
        onClick={() => onPlace(null, [slot])}
        draggable
        onDragStart={(e) => begin(e, "#new")}
        onDragEnd={() => {
          drag("");
          setHover("");
        }}
        onDragOver={(e) => {
          if (eligible(e)) {
            e.preventDefault();
            setHover(label);
          }
        }}
        onDrop={(e) => drop(e, [slot])}
      >
        <Plus size={13} />
      </button>
    );
  };
  return (
    <div
      className={"ps-graph-scroll" + (dragging ? " ps-dragging" : "")}
      ref={viewport}
      onScroll={
        fit
          ? undefined
          : (e) => {
              normalScroll.current = {
                left: e.currentTarget.scrollLeft,
                top: e.currentTarget.scrollTop,
              };
            }
      }
      data-kind="process-graph"
    >
      <div className="ps-graph-world" style={{ ...size, zoom }}>
        <svg aria-hidden="true" width={size.width} height={size.height}>
          <defs>
            <marker
              id={uid}
              viewBox="0 0 10 10"
              refX="8"
              refY="5"
              markerWidth="5"
              markerHeight="5"
              orient="auto-start-reverse"
            >
              <path d="M0 0L10 5L0 10z" fill="currentColor" />
            </marker>
          </defs>
          {graph.edges().map(({ v, w }) => (
            <path
              key={JSON.stringify([v, w])}
              fill="none"
              stroke="currentColor"
              strokeWidth="2"
              markerEnd={"url(#" + uid + ")"}
              d={edgePath(v, w)}
            />
          ))}
        </svg>
        {stages.map((s) => {
          const placement = folded?.nodes.get(s.id),
            n = placement ?? graph.node(s.id),
            can = mutable && editableIds.has(s.id);
          const Icon = s.type === "script" ? TerminalSquare : Boxes;
          return (
            <div
              key={s.id}
              className={
                "ps-stage-node" +
                (selection === s.id ? " ps-selected" : "") +
                (hover === s.id ? " ps-target" : "")
              }
              style={{
                left: n.x - WIDTH / 2,
                top: n.y - HEIGHT / 2,
                width: WIDTH,
                height: HEIGHT,
              }}
              draggable={can}
              onDragStart={(e) => begin(e, s.id)}
              onDragEnd={() => {
                drag("");
                setHover("");
              }}
              onDragOver={(e) => {
                if (eligible(e) && can) {
                  e.preventDefault();
                  setHover(s.id);
                }
              }}
              onDrop={(e) => {
                if (!can) return;
                const box = e.currentTarget.getBoundingClientRect(),
                  before =
                    e.clientX < box.left + box.width / 2 !==
                    (placement?.direction === -1);
                drop(
                  e,
                  slots.filter((slot) =>
                    before ? slot.before === s.id : slot.after === s.id,
                  ),
                );
              }}
            >
              <button
                type="button"
                className="ps-select-node"
                aria-label={[
                  s.id,
                  s.title,
                  s.type === "script"
                    ? t("processSchema.script")
                    : t("processSchema.agent"),
                ].join(" ")}
                aria-pressed={selection === s.id}
                aria-keyshortcuts={can ? "Shift+Enter" : undefined}
                title={can ? t("processSchema.repositionHint") : undefined}
                onKeyDown={(e) => {
                  if (can && e.key === "Enter" && e.shiftKey) {
                    e.preventDefault();
                    onPlace(
                      s.id,
                      slots.filter(
                        (slot) => slot.after !== s.id && slot.before !== s.id,
                      ),
                    );
                  }
                }}
                onClick={() => onSelect(s.id)}
              >
                <span className="ps-node-title">
                  <Icon size={17} />
                  <b>{s.id}</b>
                </span>
                <span className="ps-node-titletext">{s.title}</span>
                <small>
                  {s.type === "script"
                    ? t("processSchema.script")
                    : t("processSchema.agent")}
                </small>
              </button>
              {can && (
                <span className="ps-node-actions">
                  <button
                    type="button"
                    aria-label={t("processSchema.remove") + " " + s.id}
                    onClick={() => onDelete(s.id)}
                  >
                    <Trash2 size={12} />
                  </button>
                </span>
              )}
            </div>
          );
        })}
        {mutable &&
          slots.map((s, i) => {
            const a = s.after ? graph.node(s.after) : null,
              b = s.before ? graph.node(s.before) : null;
            if (
              (s.after && !editableIds.has(s.after)) ||
              (s.before && !editableIds.has(s.before))
            )
              return null;
            if (folded) {
              const point = folded.slot(s.after, s.before);
              return slotButton(s, point.x, point.y, i);
            }
            // Slots are on their own branch, not stacked at the elbow shared by parallel edges.
            const x =
              a && b
                ? (a.x + b.x) / 2 + Math.sign(b.y - a.y) * 11
                : a
                  ? a.x + WIDTH / 2 + SLOT_OFFSET
                  : b
                    ? b.x - WIDTH / 2 - SLOT_OFFSET
                    : 32;
            const y = a && b ? a.y * 0.38 + b.y * 0.62 : a ? a.y : b ? b.y : 32;
            return slotButton(s, x, y, i);
          })}
      </div>
    </div>
  );
}
