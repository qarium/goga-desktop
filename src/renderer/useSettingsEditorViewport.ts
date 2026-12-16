import { useLayoutEffect, useState, type RefObject } from "react";
import { useViewActive } from "./RetainedViews";

/** Give CodeMirror the remaining height, not the height of the whole page.
 * The footer, trailing settings note and responsive panel padding all belong
 * outside the editor. Outer scrolling must not increase the allocation. */
export function useSettingsEditorViewport(
  root: RefObject<HTMLElement | null>,
  enabled: boolean,
  identity: string,
) {
  const active = useViewActive();
  const [height, setHeight] = useState<number>();
  useLayoutEffect(() => {
    if (!active || !enabled || !root.current) return;
    const node = root.current;
    const editor = node.querySelector<HTMLElement>(".yaml-code-editor");
    const footer = node.querySelector<HTMLElement>(".document-editor-footer");
    if (!editor || !footer) return;
    let observer: ResizeObserver | null = null;
    let observedViewport: HTMLElement | null | undefined;
    const measure = () => {
      if (!node.isConnected || !editor.getClientRects().length) return;
      // Retained tabs can attach their portal after the child's layout effect.
      // Resolve the physical scroller once attached (also for topic dialogs).
      const viewport = node.closest<HTMLElement>(
        ".scroll-area, .topic-overview-body",
      );
      if (viewport !== observedViewport) {
        observedViewport = viewport;
        for (
          let parent: HTMLElement | null = node;
          parent;
          parent = parent.parentElement
        ) {
          observer?.observe(parent);
          if (parent === viewport) break;
        }
      }
      const bottom = viewport
        ? viewport.getBoundingClientRect().top +
          viewport.clientTop +
          viewport.clientHeight -
          (parseFloat(getComputedStyle(viewport).paddingBottom) || 0)
        : window.innerHeight;
      const panel = node.closest<HTMLElement>(
        ".settings-panel, .project-settings-panel",
      );
      const trailingSpace = panel
        ? Math.max(
            0,
            panel.getBoundingClientRect().bottom -
              node.getBoundingClientRect().bottom,
          )
        : 0;
      setHeight(
        Math.max(
          48,
          Math.floor(
            bottom -
              editor.getBoundingClientRect().top -
              (viewport?.scrollTop ?? 0) -
              footer.getBoundingClientRect().height -
              trailingSpace,
          ),
        ),
      );
    };
    observer =
      typeof ResizeObserver === "undefined"
        ? null
        : new ResizeObserver(measure);
    observer?.observe(node);
    observer?.observe(footer);
    measure();
    window.addEventListener("resize", measure);
    return () => {
      observer?.disconnect();
      window.removeEventListener("resize", measure);
    };
  }, [active, enabled, identity, root]);
  return height;
}
