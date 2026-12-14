import { useEffect, useId, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  FileStack,
  GitFork,
  Layers3,
  Plus,
  Search,
  Settings2,
} from "lucide-react";
import type { ProcessSource } from "../../shared/processes";
import { t } from "../../shared/i18n";
import {
  kindLabel,
  displayPath,
  sourceId,
  type DocumentKind,
} from "./ProcessesWorkspaceModel";

export interface Choice {
  value: string;
  primary: string;
  secondary?: string;
  group?: string;
}
export function fileChoices(items: ProcessSource[]): Choice[] {
  return items.map((f) => ({
    value: sourceId(f),
    primary: f.name,
    secondary: [f.title, displayPath(f)].filter(Boolean).join(" · "),
    group: t(
      f.origin === "project"
        ? "processesWorkspace.projectSources"
        : "processesWorkspace.librarySources",
    ),
  }));
}

export function ProcessPicker({
  kind,
  entries,
  value,
  caption,
  detail,
  onChoose,
  newItem,
  onNew,
  disabled = false,
  activate,
}: {
  kind: DocumentKind;
  entries: Choice[];
  value: string;
  caption: string;
  detail?: string;
  onChoose: (s: string) => void;
  newItem: string;
  onNew: () => void;
  disabled?: boolean;
  activate?: number;
}) {
  const [open, setOpen] = useState(false),
    [query, setQuery] = useState(""),
    [position, setPosition] = useState(0);
  const root = useRef<HTMLDivElement>(null),
    search = useRef<HTMLInputElement>(null),
    trigger = useRef<HTMLButtonElement>(null);
  const uid = useId(),
    close = (focus: boolean) => {
      setOpen(false);
      if (focus) trigger.current?.focus();
    };
  const filtered = [
    ...entries.filter((x) =>
      `${x.primary} ${x.secondary ?? ""}`
        .toLocaleLowerCase()
        .includes(query.trim().toLocaleLowerCase()),
    ),
    { value: "@new", primary: newItem } as Choice,
  ];
  const cursor = Math.min(position, filtered.length - 1),
    choose = (i: number) => {
      const item = filtered[i];
      if (!item) return;
      close(true);
      if (item.value === "@new") onNew();
      else onChoose(item.value);
    };
  useEffect(() => {
    if (activate === undefined) return;
    setQuery("");
    setPosition(0);
    setOpen(true);
    trigger.current?.focus();
  }, [activate]);
  useEffect(() => {
    if (!open) return;
    search.current?.focus();
    const handle = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) close(false);
    };
    document.addEventListener("pointerdown", handle);
    return () => document.removeEventListener("pointerdown", handle);
  }, [open]);
  useEffect(() => {
    if (open)
      root.current
        ?.querySelector<HTMLElement>('[data-cursor="true"]')
        ?.scrollIntoView?.({ block: "nearest" });
  }, [cursor, open]);
  const Icon =
    kind === "pipeline" ? GitFork : kind === "workflow" ? Layers3 : Settings2;
  return (
    <div
      className={`pw-picker pw-picker-${kind}`}
      ref={root}
      onBlur={(e) => {
        if (e.relatedTarget && !e.currentTarget.contains(e.relatedTarget))
          close(false);
      }}
    >
      <div className="pw-picker-caption">
        <label id={uid + "-label"}>{kindLabel(kind)}</label>
        {detail && <small title={detail}>{detail}</small>}
      </div>
      <button
        ref={trigger}
        role="combobox"
        aria-labelledby={uid + "-label"}
        aria-expanded={open}
        aria-haspopup="listbox"
        aria-controls={open ? uid : undefined}
        disabled={disabled}
        type="button"
        onClick={() => {
          setOpen(!open);
          setQuery("");
          setPosition(0);
        }}
        onKeyDown={(e) => {
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setOpen(true);
          }
        }}
      >
        <Icon size={16} />
        <b>{caption}</b>
        <ChevronDown size={14} />
      </button>
      {open && (
        <div
          className="pw-picker-menu"
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              e.stopPropagation();
              close(true);
            } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              setPosition(
                (v) =>
                  (v + (e.key === "ArrowDown" ? 1 : -1) + filtered.length) %
                  filtered.length,
              );
            } else if (e.key === "Enter") {
              e.preventDefault();
              choose(cursor);
            }
          }}
        >
          <div className="pw-picker-search text-field-shell">
            <Search size={15} />
            <input
              ref={search}
              value={query}
              aria-label={t("processesWorkspace.search", {
                kind: kindLabel(kind),
              })}
              aria-controls={uid}
              aria-activedescendant={uid + "-" + cursor}
              onChange={(e) => {
                setQuery(e.target.value);
                setPosition(0);
              }}
            />
          </div>
          <div role="listbox" id={uid} aria-label={kindLabel(kind)}>
            {filtered.map((c, i) => (
              <div key={c.value}>
                {c.group && c.group !== filtered[i - 1]?.group && (
                  <div className="pw-item-group">{c.group}</div>
                )}
                <button
                  type="button"
                  tabIndex={-1}
                  role="option"
                  aria-label={[c.primary, c.secondary]
                    .filter(Boolean)
                    .join(" ")}
                  id={uid + "-" + i}
                  data-cursor={i === cursor}
                  aria-selected={c.value === value}
                  onMouseEnter={() => setPosition(i)}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => choose(i)}
                >
                  {c.value === "@new" ? (
                    <Plus size={15} />
                  ) : (
                    <FileStack size={15} />
                  )}
                  <span>
                    <b>{c.primary}</b>
                    {c.secondary && <small>{c.secondary}</small>}
                  </span>
                  {c.value === value && <Check size={15} />}
                </button>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
