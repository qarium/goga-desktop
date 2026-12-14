import { BookOpen } from "lucide-react";
import {
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
  type RefObject,
} from "react";
import type { SkillSlashOption } from "../../shared/assistant-skill-command";
import { t } from "../../shared/i18n";
import "./SkillCommandInput.css";

const normalize = (text: string) => text.normalize("NFC").toLowerCase();
// Complete only the first, unfinished command. Never replace arguments, another
// line, a URL or a path, and leave a selection or a caret inside text alone.
const commandPrefix = /^( {0,3})\/([\p{L}\p{M}\p{N}_.:-]*)$/u;

type Props = {
  inputRef: RefObject<HTMLTextAreaElement | null>;
  chatKey?: string;
  commands?: readonly SkillSlashOption[];
  disabled: boolean;
  value: string;
  placeholder: string;
  onEdit: (text: string) => void;
  onKeyDown: (e: KeyboardEvent<HTMLTextAreaElement>) => void;
};

export function SkillCommandInput({
  inputRef,
  chatKey,
  commands,
  disabled,
  value,
  placeholder,
  onEdit,
  onKeyDown,
}: Props) {
  const uid = useId(),
    listId = uid + "-commands";
  const list = useRef<HTMLDivElement>(null);
  const [focused, setFocused] = useState(false),
    [atEnd, setAtEnd] = useState(false),
    [ime, setIme] = useState(false);
  const [dismissed, setDismissed] = useState<{ key?: string; text: string }>();
  const [selection, setSelection] = useState<{
    key?: string;
    text: string;
    command: string;
  }>();
  const token =
    focused &&
    !disabled &&
    atEnd &&
    !ime &&
    !(dismissed && dismissed.key === chatKey && dismissed.text === value) &&
    commandPrefix.exec(value);
  const query = token ? normalize(token[2]) : null;
  const rows = useMemo(
    () =>
      query === null
        ? []
        : (commands?.filter((row) => {
            const full = normalize(row.command.slice(1));
            return (
              full.startsWith(query) ||
              normalize(row.label).replace(/\s+/gu, "-").startsWith(query) ||
              (full.includes(":") &&
                full.slice(full.indexOf(":") + 1).startsWith(query))
            );
          }) ?? []),
    [commands, query],
  );
  const index =
    selection?.key === chatKey && selection?.text === value
      ? Math.max(
          0,
          rows.findIndex((row) => row.command === selection?.command),
        )
      : 0;
  const open = rows.length > 0;
  useLayoutEffect(() => {
    const menu = list.current,
      row = menu?.children[index];
    if (!menu || !row) return;
    const item = row.getBoundingClientRect(),
      area = menu.getBoundingClientRect();
    if (item.top < area.top) menu.scrollTop -= area.top - item.top;
    else if (item.bottom > area.bottom)
      menu.scrollTop += item.bottom - area.bottom;
  }, [index, rows]);
  const refreshCaret = (el: HTMLTextAreaElement) =>
    setAtEnd(
      el.selectionStart === el.value.length &&
        el.selectionEnd === el.value.length,
    );
  function choose(row: SkillSlashOption) {
    if (!token || !rows.includes(row)) return;
    onEdit(token[1] + row.command + " ");
    inputRef.current?.focus({ preventScroll: true });
  }
  function handleKey(e: KeyboardEvent<HTMLTextAreaElement>) {
    if (ime || e.nativeEvent.isComposing || e.nativeEvent.keyCode === 229)
      return;
    if (
      open &&
      !e.defaultPrevented &&
      !e.shiftKey &&
      !e.metaKey &&
      !e.altKey &&
      !e.ctrlKey
    ) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        const next =
          (index + (e.key === "ArrowDown" ? 1 : -1) + rows.length) %
          rows.length;
        setSelection({
          key: chatKey,
          text: value,
          command: rows[next].command,
        });
        return;
      }
      if (e.key === "Escape" || e.key === "Tab" || e.key === "Enter") {
        e.preventDefault();
        if (e.key === "Escape") {
          e.stopPropagation();
          setDismissed({ key: chatKey, text: value });
        } else if (!e.repeat) choose(rows[index]);
        return;
      }
    }
    onKeyDown(e);
  }
  return (
    <div className="assistant-skill-command-input">
      <textarea
        ref={inputRef}
        rows={3}
        disabled={disabled}
        aria-label={t("assistant.question")}
        value={value}
        placeholder={placeholder}
        aria-autocomplete={commands?.length ? "list" : undefined}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? listId + "-" + index : undefined}
        aria-haspopup={open ? "listbox" : undefined}
        aria-description={open ? t("assistant.skillCommandKeys") : undefined}
        onFocus={(e) => {
          setFocused(true);
          refreshCaret(e.currentTarget);
        }}
        onBlur={() => setFocused(false)}
        onSelect={(e) => refreshCaret(e.currentTarget)}
        onCompositionStart={() => setIme(true)}
        onCompositionEnd={() => setIme(false)}
        onChange={(e) => {
          setDismissed(undefined);
          setSelection(undefined);
          refreshCaret(e.currentTarget);
          onEdit(e.currentTarget.value);
        }}
        onKeyDown={handleKey}
      />
      {open && (
        <div className="assistant-skill-command-popup">
          <div className="assistant-skill-command-caption" aria-hidden="true">
            <BookOpen size={14} />
            {t("assistant.skillCommandList")}
          </div>
          <div
            ref={list}
            className="assistant-skill-command-list"
            role="listbox"
            id={listId}
            aria-label={t("assistant.skillCommandList")}
          >
            {rows.map((row, i) => (
              <div
                key={row.command}
                role="option"
                id={listId + "-" + i}
                aria-selected={i === index}
                className="assistant-skill-command-option"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => choose(row)}
              >
                <bdi>{row.command}</bdi>
                {(row.folder ||
                  (row.label !== row.command.slice(1) &&
                    !row.command.endsWith(":" + row.label))) && (
                  <small>
                    {[
                      row.label !== row.command.slice(1) &&
                      !row.command.endsWith(":" + row.label)
                        ? row.label
                        : undefined,
                      row.folder,
                    ]
                      .filter(Boolean)
                      .join(" · ")}
                  </small>
                )}
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
}
