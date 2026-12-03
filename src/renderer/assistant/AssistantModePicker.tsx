import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { t } from "../../shared/i18n";
import type { AssistantOperationMode } from "../../shared/assistant";

export type ActionMode = "review" | AssistantOperationMode;
const modes = ["review", "auto", "plan"] as const;
const labels = {
  review: ["assistant.modeReview", "assistant.modeReviewHint"],
  auto: ["assistant.auto", "assistant.autoHint"],
  plan: ["assistant.plan", "assistant.planHint"],
  autonomous: ["assistant.autonomous", "assistant.autonomousHint"],
} as const;

export function AssistantModePicker({ mode, autonomous, disabled, nextTurn, liveAuto, onMode, onAutonomous }: {
  mode: ActionMode;
  autonomous: boolean;
  disabled: boolean;
  nextTurn: boolean;
  liveAuto: boolean;
  onMode: (value: ActionMode) => void;
  onAutonomous: (value: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const id = useId();
  const root = useRef<HTMLDivElement>(null), trigger = useRef<HTMLButtonElement>(null);
  const shown = open && !disabled;
  useLayoutEffect(() => {
    if (disabled) setOpen(false);
    else if (open) root.current?.querySelector<HTMLInputElement>('input[type="radio"]:checked')?.focus({ preventScroll: true });
  }, [disabled, open]);
  useEffect(() => {
    if (!shown) return;
    const outside = (e: PointerEvent) => {
      if (e.target instanceof Node && !root.current?.contains(e.target)) setOpen(false);
    };
    document.addEventListener("pointerdown", outside, true);
    return () => document.removeEventListener("pointerdown", outside, true);
  }, [shown]);
  function close() {
    setOpen(false);
    trigger.current?.focus({ preventScroll: true });
  }
  return (
    <div className="assistant-mode-picker" ref={root}
      onBlur={e => { if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget)) setOpen(false); }}
      onKeyDown={e => {
        if (shown && e.key === "Escape" && !e.nativeEvent.isComposing) {
          e.preventDefault(); e.stopPropagation(); close();
        }
      }}
    >
      <button type="button" ref={trigger} className="assistant-mode-trigger" disabled={disabled}
        aria-haspopup="dialog" aria-expanded={shown} aria-controls={shown ? id : undefined}
        onClick={() => setOpen(!open)}
      >
        <SlidersHorizontal size={15} aria-hidden="true" />
        <span>{t(labels[mode][0])}{autonomous && ` · ${t("assistant.autonomous")}`}</span>
        <ChevronDown size={14} aria-hidden="true" />
      </button>
      {shown && (
        <div id={id} role="dialog" aria-labelledby={id + "-heading"} className="assistant-mode-popup">
          <strong id={id + "-heading"} className="assistant-mode-heading">{t("assistant.modeActions")}</strong>
          {nextTurn && <small className="assistant-mode-next-turn">{t(liveAuto ? "assistant.modeLiveAuto" : "assistant.modeNextTurn")}</small>}
          <div role="radiogroup" aria-labelledby={id + "-heading"}>
            {modes.map(value => (
              <label key={value}>
                <input type="radio" name={id} value={value} checked={mode === value}
                  aria-labelledby={id + value} aria-describedby={id + value + "-hint"}
                  onChange={() => { onMode(value); close(); }}
                  onClick={() => { if (mode === value) close(); }}
                />
                <span><strong id={id + value}>{t(labels[value][0])}</strong>
                  <small id={id + value + "-hint"}>{t(labels[value][1])}</small></span>
              </label>
            ))}
          </div>
          <label className="assistant-mode-independent">
            <input type="checkbox" checked={autonomous}
              aria-labelledby={id + "-independent"} aria-describedby={id + "-independent-hint"}
              onChange={e => onAutonomous(e.currentTarget.checked)}
            />
            <span><strong id={id + "-independent"}>{t(labels.autonomous[0])}</strong>
              <small id={id + "-independent-hint"}>{t(labels.autonomous[1])}</small></span>
          </label>
        </div>
      )}
    </div>
  );
}
