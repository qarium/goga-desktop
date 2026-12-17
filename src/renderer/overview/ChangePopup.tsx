import { memo, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import type { EditorView } from "@codemirror/view";
import { useVirtualizer } from "@tanstack/react-virtual";
import {
  ArrowLeft,
  ChevronDown,
  ChevronUp,
  GitCommitHorizontal,
  Sparkles,
  Undo2,
  X,
} from "lucide-react";
import type { LineHunk } from "../../shared/line-changes";
import { t } from "../../shared/i18n";
import { useLocale } from "../useLocale";
import { HintButton } from "../ActionHint";
import "./ChangePopup.css";

interface Props {
  view: EditorView;
  hunk: LineHunk;
  index: number;
  count: number;
  dirty: boolean;
  busy: boolean;
  error?: string;
  disabledReason?: string;
  onSelect: (index: number) => void;
  onClose: () => void;
  onCommit: (message: string) => void;
  onRollback: () => void;
  onAttach?: () => void;
}

// Use the same editor geometry for off-screen blocks and deletions between lines.
// A portal avoids clipping the controls when the Project map leaves few rows.
function useAnchor(
  props: Props,
  panel: RefObject<HTMLDivElement | null>,
  band: RefObject<HTMLDivElement | null>,
) {
  const { view, hunk } = props;
  const latest = useRef(props);
  latest.current = props;
  useLayoutEffect(() => {
    const popup = panel.current!,
      stripe = band.current!;
    const scroller = view.scrollDOM;
    const gutter = view.dom.querySelector(".cm-gutters");
    let frame = 0,
      initial = true;
    function place() {
      if (!view.dom.isConnected) return;
      const rect = scroller.getBoundingClientRect();
      if (!rect.height || !rect.width) return;
      const { doc } = view.state;
      const line = (n: number) =>
        view.lineBlockAt(doc.line(Math.min(doc.lines, n)).from);
      const start = line(hunk.b + 1);
      const afterLast = !hunk.now.length && hunk.b >= doc.lines;
      let top = view.documentTop + (afterLast ? start.bottom : start.top);
      let bottom = hunk.now.length
        ? view.documentTop + line(hunk.b + hunk.now.length).bottom
        : top;
      if (initial && (top > rect.bottom || bottom < rect.top)) {
        // Move only the code pane, never the surrounding project or page.
        const previous = scroller.scrollTop;
        scroller.scrollTop += top - rect.top - 24;
        const delta = scroller.scrollTop - previous;
        top -= delta;
        bottom -= delta;
      }
      initial = false;
      if ((bottom < rect.top || top > rect.bottom) && !latest.current.busy) {
        latest.current.onClose();
        return;
      }
      const x = gutter?.getBoundingClientRect().right ?? rect.left;
      const edge = Math.min(rect.right, window.innerWidth);
      const width = Math.min(
        556,
        window.innerWidth - 16,
        Math.max(295, edge - x - 18),
      );
      popup.style.width = width + "px";
      popup.style.left = Math.max(8, Math.min(x + 10, edge - width - 8)) + "px";
      const height = popup.offsetHeight;
      const below = bottom + 1,
        above = top - height - 1;
      const fitsBelow = below + height <= rect.bottom;
      const fitsAbove = above >= rect.top;
      // A block can be taller than the entire pane. Don't jump to line 1 or
      // hide the toolbar behind the draggable title bar in that case.
      let y = below;
      if (!fitsBelow && fitsAbove) y = above;
      else if (!fitsBelow && below + height > window.innerHeight - 8) {
        y = above >= 60 ? above : Math.max(rect.top, top) + start.height;
      }
      popup.style.top =
        Math.max(8, Math.min(y, window.innerHeight - height - 8)) + "px";
      stripe.style.left = x + "px";
      stripe.style.width = Math.max(0, edge - x) + "px";
      stripe.style.top = Math.max(top, rect.top) + "px";
      stripe.style.height =
        Math.max(2, Math.min(bottom, rect.bottom) - Math.max(top, rect.top)) +
        "px";
    }
    function schedule() {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(place);
    }
    place();
    const observer =
      typeof ResizeObserver !== "undefined"
        ? new ResizeObserver(schedule)
        : null;
    observer?.observe(popup);
    observer?.observe(scroller);
    scroller.addEventListener("scroll", schedule);
    window.addEventListener("resize", schedule);
    window.addEventListener("scroll", schedule, true);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
      scroller.removeEventListener("scroll", schedule);
      window.removeEventListener("resize", schedule);
      window.removeEventListener("scroll", schedule, true);
    };
  }, [view, hunk.b, hunk.now.length, panel, band]);
}

function ChangedText({ text, pair }: { text: string; pair?: string }) {
  if (!pair || text === pair || Math.max(text.length, pair.length) > 16_384)
    return text;
  // Work in code points: a one-character edit can share half of a surrogate pair.
  const a = Array.from(text),
    b = Array.from(pair);
  let left = 0,
    right = 0;
  while (left < a.length && a[left] === b[left]) left++;
  while (
    right < Math.min(a.length, b.length) - left &&
    a.at(-1 - right) === b.at(-1 - right)
  )
    right++;
  if ((!left && !right) || left + right === a.length) return text;
  return (
    <>
      {a.slice(0, left).join("")}
      <mark>{a.slice(left, a.length - right).join("")}</mark>
      {a.slice(a.length - right).join("")}
    </>
  );
}

const Diff = memo(function Diff({ hunk }: { hunk: LineHunk }) {
  useLocale();
  const ref = useRef<HTMLDivElement>(null);
  const count = hunk.old.length + hunk.now.length;
  const large = count > 150;
  // A new file can be one very large block. Keep every line reachable without
  // mounting tens of thousands of DOM nodes when clicking the green stripe.
  const rows = useVirtualizer({
    count,
    enabled: large,
    getScrollElement: () => ref.current,
    estimateSize: () => 23,
    overscan: 8,
    useAnimationFrameWithResizeObserver: true,
  });
  const row = (index: number) => {
    const old = index < hunk.old.length;
    const i = old ? index : index - hunk.old.length;
    return (
      <div key={index} className={old ? "ov-hunk-old" : "ov-hunk-new"}>
        <span title={old ? t("overview.hunkBefore") : t("overview.hunkAfter")}>
          {(old ? hunk.a : hunk.b) + i + 1}
        </span>
        <span>{old ? "−" : "+"}</span>
        <code>
          <ChangedText
            text={(old ? hunk.old : hunk.now)[i]}
            pair={(old ? hunk.now : hunk.old)[i]}
          />
        </code>
      </div>
    );
  };
  const visible = large ? rows.getVirtualItems() : [];
  return (
    <div
      className="ov-hunk-diff"
      ref={ref}
      tabIndex={0}
      aria-label={t("overview.hunkChanges")}
      role="region"
    >
      {large ? (
        <div
          style={{
            height: rows.getTotalSize(),
            paddingTop: visible[0]?.start ?? 0,
          }}
        >
          {visible.map((v) => row(v.index))}
        </div>
      ) : (
        Array.from({ length: count }, (_, i) => row(i))
      )}
      {hunk.eol && (
        <small>
          {hunk.addLF ? t("overview.hunkAddedLF") : t("overview.hunkRemovedLF")}
        </small>
      )}
    </div>
  );
});

function rollbackTitle(hunk: LineHunk) {
  if (!hunk.now.length)
    return t("overview.hunkRestoreDeleted", { count: hunk.old.length });
  if (!hunk.old.length)
    return t("overview.hunkRemoveAdded", { count: hunk.now.length });
  return t("overview.hunkRollbackTitle");
}

// Never carry a pending confirmation or its message across block navigation.
export function ChangePopup(props: Props) {
  return <Panel key={props.index} {...props} />;
}

function Panel(props: Props) {
  useLocale();
  const {
    view,
    hunk,
    index,
    count,
    busy,
    dirty,
    error,
    disabledReason,
    onSelect,
    onClose,
    onCommit,
    onRollback,
    onAttach,
  } = props;
  const [mode, setMode] = useState<"view" | "commit" | "rollback">("view");
  const [message, setMessage] = useState("");
  const panel = useRef<HTMLDivElement>(null);
  const band = useRef<HTMLDivElement>(null);
  const input = useRef<HTMLTextAreaElement>(null);
  const closing = useRef(false);
  useAnchor(props, panel, band);
  const disabled = busy || !!disabledReason;
  const canCommit = !disabled && !!message.trim() && !message.includes("\0");
  const move = (step: number) => onSelect((index + step + count) % count);
  function close() {
    closing.current = true;
    onClose();
    if (view.dom.isConnected) view.focus();
  }
  useLayoutEffect(() => {
    (busy ? panel.current : (input.current ?? panel.current))?.focus({
      preventScroll: true,
    });
  }, [mode, busy]);
  useLayoutEffect(() => {
    function outside(event: Event) {
      const path = event.composedPath();
      if (closing.current || busy || path.includes(panel.current!)) return;
      // The editor handles switching blocks and toggling the current marker.
      if (
        path.includes(view.dom) &&
        path.some(
          (node) =>
            node instanceof Element &&
            node.classList.contains("cm-lineNumbers"),
        )
      )
        return;
      onClose();
    }
    document.addEventListener("pointerdown", outside, true);
    document.addEventListener("focusin", outside, true);
    return () => {
      document.removeEventListener("pointerdown", outside, true);
      document.removeEventListener("focusin", outside, true);
    };
  }, [busy, onClose, view]);

  const stats = (
    <span className="ov-hunk-stats">
      {!!hunk.now.length && <span>+{hunk.now.length}</span>}
      {!!hunk.old.length && (
        <span className="ov-hunk-minus">−{hunk.old.length}</span>
      )}
    </span>
  );
  const title =
    mode === "commit" ? t("overview.hunkCommitOnly") : rollbackTitle(hunk);
  return createPortal(
    <>
      <div
        ref={band}
        aria-hidden="true"
        className="ov-hunk-band"
        data-kind={
          !hunk.old.length ? "add" : !hunk.now.length ? "delete" : "edit"
        }
      />
      <div
        ref={panel}
        className="ov-hunk-popup"
        role="dialog"
        tabIndex={-1}
        aria-label={mode === "view" ? t("overview.hunkChanges") : title}
        aria-busy={busy}
        onKeyDown={(e) => {
          if (e.nativeEvent.isComposing) return;
          if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            if (!busy) mode === "view" ? close() : setMode("view");
          } else if (
            mode === "view" &&
            e.altKey &&
            (e.key === "ArrowUp" || e.key === "ArrowDown")
          ) {
            e.preventDefault();
            e.stopPropagation();
            if (!busy && count > 1) move(e.key === "ArrowUp" ? -1 : 1);
          }
        }}
      >
        <div className="ov-hunk-tools">
          {mode === "view" ? (
            <>
              <HintButton
                type="button"
                hint={t("overview.hunkPrevious")}
                aria-label={t("overview.hunkPrevious")}
                disabled={busy || count <= 1}
                onClick={() => move(-1)}
              >
                <ChevronUp />
              </HintButton>
              <span className="ov-hunk-position" aria-live="polite">
                {t("overview.hunkPosition", { index: index + 1, total: count })}
              </span>
              <HintButton
                type="button"
                hint={t("overview.hunkNext")}
                aria-label={t("overview.hunkNext")}
                disabled={busy || count <= 1}
                onClick={() => move(1)}
              >
                <ChevronDown />
              </HintButton>
              <span className="ov-hunk-rule" />
              {stats}
              <HintButton
                type="button"
                className="ov-hunk-action"
                hint={t("overview.hunkCommitOnly")}
                aria-label={t("overview.hunkCommitOnly")}
                disabled={disabled}
                onClick={() => setMode("commit")}
              >
                <GitCommitHorizontal />
                <span>{t("overview.hunkCommit")}</span>
              </HintButton>
              <HintButton
                type="button"
                className="ov-hunk-action"
                hint={t("overview.hunkRollbackOnly")}
                aria-label={t("overview.hunkRollbackOnly")}
                disabled={disabled}
                onClick={() => setMode("rollback")}
              >
                <Undo2 />
                <span>{t("overview.hunkRollback")}</span>
              </HintButton>
              {onAttach && (
                <HintButton
                  type="button"
                  hint={t("overview.hunkAttach")}
                  aria-label={t("overview.hunkAttach")}
                  onClick={onAttach}
                  disabled={busy}
                >
                  <Sparkles />
                </HintButton>
              )}
              <span className="ov-hunk-rule" />
            </>
          ) : (
            <>
              <HintButton
                type="button"
                hint={t("overview.hunkBack")}
                aria-label={t("overview.hunkBack")}
                disabled={busy}
                onClick={() => setMode("view")}
              >
                <ArrowLeft />
              </HintButton>
              <strong>{title}</strong>
              {stats}
            </>
          )}
          <HintButton
            type="button"
            hint={t("overview.close")}
            aria-label={t("overview.close")}
            disabled={busy}
            onClick={close}
          >
            <X />
          </HintButton>
        </div>
        <Diff hunk={hunk} />
        {error ? (
          <p className="ov-hunk-message" role="alert">
            {error}
          </p>
        ) : (
          disabledReason && (
            <p className="ov-hunk-message" role="status">
              {disabledReason}
            </p>
          )
        )}
        {mode !== "view" && (
          <div className="ov-hunk-confirm">
            {mode === "commit" && (
              <textarea
                ref={input}
                rows={2}
                maxLength={16384}
                disabled={busy}
                aria-label={t("git.commitMessage")}
                placeholder={t("git.commitMessage")}
                value={message}
                onChange={(e) => setMessage(e.target.value)}
                onKeyDown={(e) => {
                  if (
                    e.key !== "Enter" ||
                    !(e.metaKey || e.ctrlKey) ||
                    e.nativeEvent.isComposing
                  )
                    return;
                  e.preventDefault();
                  e.stopPropagation();
                  if (canCommit && !e.repeat) onCommit(message.trim());
                }}
              />
            )}
            <p>
              {busy
                ? t("overview.working")
                : mode === "rollback"
                  ? t("overview.hunkRollbackHint")
                  : dirty
                    ? t("overview.hunkCommitDraft")
                    : t("overview.hunkCommitHint")}
            </p>
            <div className="ov-hunk-actions">
              <button
                type="button"
                disabled={busy}
                onClick={() => setMode("view")}
              >
                {t("overview.cancel")}
              </button>
              {mode === "commit" ? (
                <button
                  type="button"
                  className="primary"
                  disabled={!canCommit}
                  onClick={() => onCommit(message.trim())}
                >
                  <GitCommitHorizontal />
                  {t(dirty ? "gitHost.hunkDraftCommit" : "overview.hunkCommitConfirm")}
                </button>
              ) : (
                <button
                  type="button"
                  className="danger"
                  disabled={disabled}
                  onClick={onRollback}
                >
                  <Undo2 />
                  {hunk.now.length
                    ? t("overview.hunkRollbackConfirm")
                    : t("overview.hunkRestoreConfirm")}
                </button>
              )}
            </div>
          </div>
        )}
      </div>
    </>,
    view.dom.ownerDocument.body,
  );
}
