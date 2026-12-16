import { ChevronDown, ChevronUp, Pin, PinOff } from "lucide-react";
import {
  createContext, useContext, useId, useLayoutEffect, useRef, useState,
  type CSSProperties, type PointerEvent, type ReactNode,
} from "react";
import { t } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { HintButton } from "./ActionHint";
import "./TerminalDock.css";

type DockOptions = {
  mode: "hidden" | "section" | "pinned";
  pinned: boolean;
  collapsed: boolean;
  onPin(): void;
  onUnpin(): void;
  onToggleCollapsed(): void;
};
const DockContext = createContext<(DockOptions & { bodyId: string; revealOutput(): void }) | null>(null);
export const useTerminalDock = () => useContext(DockContext);

export function TerminalPinButton() {
  useLocale();
  const dock = useTerminalDock();
  if (dock?.mode === "pinned") return (
    <button type="button" className="terminal-icon-button terminal-dock-action terminal-dock-unpin"
      title={t("general.unpinTerminal")} aria-label={t("general.unpinTerminal")} onClick={dock.onUnpin}>
      <PinOff size={16} aria-hidden="true"/>
    </button>
  );
  if (dock?.mode !== "section") return null;
  const label = t(dock.pinned ? "general.unpinTerminal" : "general.pinTerminalToBottom");
  const Icon = dock.pinned ? PinOff : Pin;
  return <HintButton type="button" className="terminal-icon-button terminal-section-pin" hint={label}
    aria-label={label} aria-pressed={dock.pinned} onClick={dock.pinned ? dock.onUnpin : dock.onPin}>
    <Icon size={16} aria-hidden="true"/>
  </HintButton>;
}

export function TerminalDockToggle() {
  useLocale();
  const dock = useTerminalDock();
  if (dock?.mode !== "pinned") return null;
  const foldedBar = dock.collapsed;
  const label = t(foldedBar ? "general.expandTerminalPanel" : "general.collapseTerminalPanel");
  const Arrow = foldedBar ? ChevronUp : ChevronDown;
  return (
    <button type="button" data-terminal-dock-toggle className="terminal-icon-button terminal-dock-action"
      title={label} aria-label={label} aria-expanded={!foldedBar} aria-controls={dock.bodyId} onClick={dock.onToggleCollapsed}>
      <Arrow size={16} aria-hidden="true"/>
    </button>
  );
}

const MIN = 18, MAX = 65, INITIAL = 36;
const clamp = (n: number) => Math.max(MIN, Math.min(MAX, Math.round(n)));

/** Owns only placement and height. Switching modes never changes the React parent of a PTY screen. */
export function TerminalDock({ children, ...options }: DockOptions & { children: ReactNode }) {
  useLocale();
  const bodyId = useId();
  const frame = useRef<HTMLDivElement>(null);
  const drag = useRef<{ pointer: number; y: number; size: number; space: number } | null>(null);
  const [size, setSize] = useState(INITIAL);
  const { mode, collapsed, onToggleCollapsed } = options;
  const pinned = mode === "pinned";
  const folded = pinned && collapsed;
  const restoreToggleFocus = useRef(false);
  function toggleCollapsed() {
    restoreToggleFocus.current = true;
    onToggleCollapsed();
  }
  useLayoutEffect(() => {
    if (!restoreToggleFocus.current) return;
    restoreToggleFocus.current = false;
    // Only a deliberate toggle moves focus, never navigation or a PTY update.
    frame.current?.querySelector<HTMLElement>("[data-terminal-dock-toggle]")?.focus({preventScroll: true});
  }, [folded]);
  function start(event: PointerEvent<HTMLElement>) {
    if (event.button !== 0 || drag.current) return;
    const space = frame.current?.parentElement?.clientHeight;
    if (!space) return;
    event.preventDefault();
    event.currentTarget.focus({ preventScroll: true });
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointer: event.pointerId, y: event.clientY, size, space };
  }
  function end(event: PointerEvent<HTMLElement>) {
    if (drag.current?.pointer !== event.pointerId) return;
    drag.current = null;
    if (event.currentTarget.hasPointerCapture(event.pointerId)) event.currentTarget.releasePointerCapture(event.pointerId);
  }
  return <DockContext.Provider value={{ ...options, bodyId, onToggleCollapsed: toggleCollapsed, revealOutput: () => { if (folded) onToggleCollapsed(); } }}>
    <div ref={frame} className="terminal-dock-frame" data-mode={mode} data-collapsed={folded}
      role={pinned ? "region" : undefined} aria-label={pinned ? t("general.terminalPanel") : undefined}
      hidden={mode === "hidden"} style={{ "--terminal-dock-size": size + "%" } as CSSProperties}>
      {pinned && !folded && <div role="separator" tabIndex={0} className="terminal-dock-splitter panel-row-splitter"
        aria-label={t("general.terminalPanelHeight")} aria-orientation="horizontal" aria-controls={bodyId}
        aria-valuemin={MIN} aria-valuemax={MAX} aria-valuenow={size} aria-valuetext={size + "%"}
        onPointerDown={start} onPointerMove={event => {
          const anchor = drag.current;
          if (anchor?.pointer === event.pointerId) setSize(clamp(anchor.size + (anchor.y - event.clientY) * 100 / anchor.space));
        }} onPointerUp={end} onPointerCancel={end} onLostPointerCapture={() => { drag.current = null; }}
        onKeyDown={event => {
          const next = event.key === "ArrowUp" ? size + 3 : event.key === "ArrowDown" ? size - 3
            : event.key === "Home" ? MIN : event.key === "End" ? MAX : null;
          if (next !== null) { event.preventDefault(); setSize(clamp(next)); }
        }}/>
      }
      <div className="terminal-dock-body">{children}</div>
    </div>
  </DockContext.Provider>;
}
