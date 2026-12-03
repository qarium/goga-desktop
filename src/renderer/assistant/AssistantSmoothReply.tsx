import { useLayoutEffect, useRef, useState } from "react";
import { AssistantStreamingMarkdown } from "./AssistantStreamingMarkdown";

const motionQuery = "(prefers-reduced-motion: reduce)";
const revealWindow = 144;
const leadingUnits = 24;
const graphemes =
  typeof Intl.Segmenter === "function"
    ? new Intl.Segmenter(undefined, { granularity: "grapheme" })
    : undefined;

function graphemeEnd(segments: Intl.Segments, offset: number) {
  if (offset <= 0) return 0;
  const containing = segments.containing(offset - 1);
  return containing ? containing.index + containing.segment.length : offset;
}

function leadingEnd(text: string) {
  if (!graphemes) return text.length;
  const firstWords = /^\s*(?:\S+\s*){1,3}/u.exec(text)?.[0];
  const end = Math.min(firstWords?.length ?? text.length, leadingUnits);
  return end < text.length
    ? graphemeEnd(graphemes.segment(text), end)
    : text.length;
}

function useReducedMotion() {
  const [reduced, setReduced] = useState(
    () =>
      typeof window !== "undefined" &&
      window.matchMedia?.(motionQuery).matches === true,
  );
  useLayoutEffect(() => {
    const preference = window.matchMedia?.(motionQuery);
    if (!preference) return;
    const synchronize = () => setReduced(preference.matches);
    preference.addEventListener?.("change", synchronize);
    synchronize();
    return () => preference.removeEventListener?.("change", synchronize);
  }, []);
  return reduced;
}

type Visible = { target: string; end: number };

/** Renderer-only pacing of text already supplied by the active turn.
 * The final reply does not use this component. */
export function AssistantSmoothReply({
  text,
  onReveal,
}: {
  text: string;
  onReveal?: () => void;
}) {
  const reduced = useReducedMotion();
  const immediate =
    reduced ||
    !graphemes ||
    typeof window === "undefined" ||
    typeof window.requestAnimationFrame !== "function";
  const [view, setView] = useState<Visible>(() => ({
    target: text,
    end: immediate ? text.length : leadingEnd(text),
  }));
  let end = view.end;
  if (view.target !== text || (immediate && end !== text.length)) {
    end = immediate
      ? text.length
      : view.target && text.startsWith(view.target)
        ? view.end
        : leadingEnd(text);
    setView({ target: text, end });
  }
  const visible = text.slice(0, end);
  const shownLength = useRef(end);
  const catchup = useRef<{ target: string; deadline: number } | null>(null);
  useLayoutEffect(() => {
    shownLength.current = visible.length;
    onReveal?.();
  }, [visible, onReveal]);

  useLayoutEffect(() => {
    if (immediate || !graphemes || shownLength.current >= text.length) {
      catchup.current = null;
      return;
    }
    const segments = graphemes.segment(text);
    // A newly appended combining mark may complete the previously visible
    // final grapheme. Reveal that cluster together rather than splitting it.
    const start = graphemeEnd(segments, shownLength.current);
    const reveal = (next: number) => {
      setView((old) =>
        old.target === text && old.end < next
          ? { target: text, end: next }
          : old,
      );
    };
    if (start > shownLength.current) reveal(start);
    if (start === text.length) {
      catchup.current = null;
      return;
    }

    const startTime = performance.now();
    const pending = catchup.current;
    // Additional fragments cannot extend the existing reveal window. The
    // per-frame step grows automatically when the backlog gets longer.
    const deadline =
      pending && text.startsWith(pending.target)
        ? pending.deadline
        : startTime + revealWindow;
    if (deadline <= startTime) {
      catchup.current = null;
      reveal(text.length);
      return;
    }

    catchup.current = { target: text, deadline };
    let frame: number;
    let active = true;
    const tick: FrameRequestCallback = (now) => {
      if (!active) return;
      const fraction = Math.min(
        1,
        Math.max(0, (now - startTime) / (deadline - startTime)),
      );
      const next = graphemeEnd(
        segments,
        start + Math.ceil((text.length - start) * fraction),
      );
      reveal(next);
      if (next < text.length) frame = window.requestAnimationFrame(tick);
      else catchup.current = null;
    };
    frame = window.requestAnimationFrame(tick);
    return () => {
      active = false;
      window.cancelAnimationFrame(frame);
    };
  }, [text, immediate]);

  return <AssistantStreamingMarkdown text={visible} />;
}
