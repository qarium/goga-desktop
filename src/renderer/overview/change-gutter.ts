import { RangeSet, RangeSetBuilder, StateEffect, StateField } from "@codemirror/state";
import { EditorView, GutterMarker, gutterLineClass } from "@codemirror/view";
import { hunkMarkers, lineHunks, type LineHunk } from "../../shared/line-changes";

class ChangeMarker extends GutterMarker {
  constructor(readonly elementClass: string) {
    super();
  }
}

const markers = {
  added: new ChangeMarker("ov-line-added"),
  modified: new ChangeMarker("ov-line-modified"),
  "deleted-before": new ChangeMarker("ov-deleted-before"),
  "deleted-after": new ChangeMarker("ov-deleted-after"),
};
const replace = StateEffect.define<RangeSet<GutterMarker>>();
const changes = StateField.define<RangeSet<GutterMarker>>({
  create: () => RangeSet.empty,
  update(previous, transaction) {
    for (const effect of transaction.effects) if (effect.is(replace)) return effect.value;
    return previous.map(transaction.changes);
  },
  provide: (field) => gutterLineClass.from(field),
});

// Paint inside the existing number column: no horizontal jump when the
// first change appears. A deletion and a modification can share one row.
export const changeGutter = [
  changes,
  EditorView.theme({
    ".cm-lineNumbers :is(.ov-line-added, .ov-line-modified, .ov-deleted-before, .ov-deleted-after)":
      {
        cursor: "pointer",
      },
    ".cm-lineNumbers :is(.ov-line-added, .ov-line-modified, .ov-deleted-before, .ov-deleted-after):hover":
      {
        color: "#e3ebf7",
        backgroundColor: "#203449",
      },
    ".cm-lineNumbers .ov-line-added": { boxShadow: "inset -3px 0 #50b787" },
    ".cm-lineNumbers .ov-line-modified": { boxShadow: "inset -3px 0 #609fe1" },
    ".cm-lineNumbers .ov-deleted-before, .cm-lineNumbers .ov-deleted-after": {
      position: "relative",
    },
    ".cm-lineNumbers .ov-deleted-before::before, .cm-lineNumbers .ov-deleted-after::after": {
      content: '""',
      position: "absolute",
      right: "0",
      borderLeft: "7px solid #a2afc0",
      borderBlock: "5px solid transparent",
      pointerEvents: "auto",
      cursor: "pointer",
      zIndex: "1",
    },
    ".cm-lineNumbers .ov-deleted-before::before": { top: "-5px" },
    ".cm-lineNumbers .ov-deleted-after::after": { bottom: "-5px" },
  }),
];

export function updateChangeGutter(
  view: EditorView,
  base: string | null,
  value: string,
  onSelect?: (hunks: LineHunk[], index: number) => void,
) {
  if (base === null || base === value) {
    if (view.state.field(changes).size) view.dispatch({ effects: replace.of(RangeSet.empty) });
    return;
  }
  const doc = view.state.doc;
  // Keep previous markers mapped through fast typing. Only compare the
  // latest buffer after a brief pause, never an obsolete tab or draft.
  const gutter = view.dom.querySelector<HTMLElement>(".cm-lineNumbers");
  let hunks: LineHunk[] = [];
  const targets = new Map<number, { bar?: number; above?: number; below?: number }>();
  const select = (event: MouseEvent) => {
    if (!onSelect || event.button !== 0 || view.state.doc !== doc) return;
    const row = (event.target as HTMLElement).closest<HTMLElement>(".cm-gutterElement");
    if (!row || !row.textContent) return;
    const n = Number(row.textContent);
    const rect = row.getBoundingClientRect();
    const line = targets.get(n);
    // Triangles straddle two gutter rows. A replacement may also have
    // a deletion above or below the very same painted line.
    let index: number | undefined;
    if (rect.height && Math.abs(event.clientY - rect.top) <= 6)
      index = line?.above ?? targets.get(n - 1)?.below;
    else if (rect.height && Math.abs(event.clientY - rect.bottom) <= 6)
      index = line?.below ?? targets.get(n + 1)?.above;
    index ??= line?.bar ?? line?.above ?? line?.below;
    if (index === undefined) return;
    event.preventDefault();
    event.stopPropagation();
    onSelect(hunks, index);
  };
  const timer = setTimeout(() => {
    if (view.state.doc !== doc || doc.toString() !== value) return;
    const ranges = new RangeSetBuilder<GutterMarker>();
    hunks = lineHunks(base, value);
    const length = doc.lines - Number(!doc.line(doc.lines).length);
    hunks.forEach((hunk, index) => {
      for (const { line, kind } of hunkMarkers(hunk, length)) {
        const from = doc.line(line).from;
        ranges.add(from, from, markers[kind]);
        if (onSelect) {
          const hit = targets.get(line) ?? {};
          hit[kind === "deleted-before" ? "above" : kind === "deleted-after" ? "below" : "bar"] =
            index;
          targets.set(line, hit);
        }
      }
    });
    if (onSelect) gutter?.addEventListener("mousedown", select, true);
    view.dispatch({ effects: replace.of(ranges.finish()) });
  }, 75);
  return () => {
    clearTimeout(timer);
    gutter?.removeEventListener("mousedown", select, true);
  };
}
