import type { EditorState } from "@codemirror/state";
import { syntaxTree } from "@codemirror/language";
import type { EditorView } from "@codemirror/view";

type Point = { x: number; y: number };
export type HoverRange = { from: number; to: number };

// posAtCoords returns a caret, which may be past the glyph on its right half
// or clamped to the end of a line in blank space. Only a glyph is a link.
export function characterAtPoint(
  view: EditorView,
  point: Point,
): number | null {
  const near = view.posAtCoords(point);
  if (near !== null) {
    for (const pos of [near, near - 1]) {
      if (pos < 0 || pos >= view.state.doc.length) continue;
      const r = view.coordsForChar(pos);
      if (
        r &&
        point.x >= r.left &&
        point.x < r.right &&
        point.y >= r.top &&
        point.y < r.bottom
      )
        return pos;
    }
  }
  return null;
}

export function hoverRange(
  state: EditorState,
  position: number,
): HoverRange | null {
  const node = syntaxTree(state).resolveInner(position, 1);
  if (node.name === "String") {
    if (
      ![
        "ImportSpec",
        "ImportDeclaration",
        "ExportDeclaration",
        "DynamicImport",
      ].includes(node.parent?.name ?? "")
    )
      return null;
    const quote = state.sliceDoc(node.from, node.from + 1);
    if (
      !['"', "'", "`"].includes(quote) ||
      state.sliceDoc(node.to - 1, node.to) !== quote
    )
      return null;
    return node.from < position && position < node.to - 1
      ? { from: node.from + 1, to: node.to - 1 }
      : null;
  }
  if (/Comment|StringContent/.test(node.name)) return null;
  if (!node.firstChild && /(?:Name|Identifier|Definition)$/.test(node.name))
    return { from: node.from, to: node.to };
  const word = state.wordAt(position);
  return word && word.from <= position && position < word.to ? word : null;
}
