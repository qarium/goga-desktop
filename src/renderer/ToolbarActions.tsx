import { Fragment, type ReactNode } from "react";

// Semantic slots, not glyphs: a toggle (e.g. expand/restore) keeps its position.
// The DOM, keyboard and visual orders agree even as optional actions appear.
const actionOrder = [
  "save", "reset", "assistant",
  "back", "forward", "definition", "search", "replace",
  "newFile", "newFolder", "edit", "copy", "open", "preview", "settings",
  "pin", "refresh", "connect", "handoff", "checkStatus", "repeatPipeline", "repeatBuild", "stop",
  "markRead", "undoRemove", "remove", "expand", "collapse", "close",
] as const;

export type ToolbarActionSlots = Partial<Record<typeof actionOrder[number], ReactNode>>;

export function ToolbarActions(actions: ToolbarActionSlots) {
  return actionOrder.map(slot => {
    const action = actions[slot];
    return action == null || action === false ? null : <Fragment key={slot}>{action}</Fragment>;
  });
}
