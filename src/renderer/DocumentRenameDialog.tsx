import { DocumentRenameNotReady } from "./preparation-error";
import { PopupClose } from "./PopupClose";
import { t as msg } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { useEffect, useId, useRef, useState } from "react";

import {FailureHelp} from "./assistant/FailureHelp";
import type {FailureSource} from "./assistant/failure-evidence";
export function DocumentRenameDialog({
  failureSource,
  original,
  suffix,
  rename,
  onClose,
}: {
  failureSource?: FailureSource;
  original: string;
  suffix: string;
  rename: (name: string) => Promise<void>;
  onClose: () => void;
}) {
  useLocale();
  const dialog = useRef<HTMLDialogElement>(null),
    input = useRef<HTMLInputElement>(null);
  const [name, setName] = useState(original),
    [error, setError] = useState<{ text: string; source?: FailureSource } | null>(null),
    [busy, setBusy] = useState(false);
  const locked = useRef(false),
    title = useId(),
    hint = useId();
  useEffect(() => {
    const node = dialog.current!;
    node.showModal();
    input.current?.focus();
    // In a tool filename select only the stem; the extension remains editable.
    input.current?.setSelectionRange(
      0,
      !suffix && original.lastIndexOf(".") > 0
        ? original.lastIndexOf(".")
        : original.length,
    );
    return () => node.close();
  }, []);
  const close = () => {
    if (!locked.current) onClose();
  };
  return (
    <dialog
      ref={dialog}
      className="task-reload-dialog document-rename-dialog"
      aria-labelledby={title}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <form
        onSubmit={async (e) => {
          e.preventDefault();
          if (locked.current || !name || name === original) return;
          locked.current = true;
          setBusy(true);
          setError(null);
          const source = failureSource && { ...failureSource, occurrenceId: crypto.randomUUID() };
          try {
            await rename(name);
            onClose();
          } catch (failure) {
            setError({
              text: failure instanceof Error ? failure.message : String(failure),
              source: failure instanceof DocumentRenameNotReady ? undefined : source,
            });
          } finally {
            locked.current = false;
            setBusy(false);
          }
        }}
      >
        <div className="document-rename-heading">
          <h2 id={title}>{msg("project.renameFile")}</h2>
          <PopupClose label={msg("project.closeRenameDialog")} onClick={close} disabled={busy} />
        </div>
        <label>{msg("project.newName")}<span className="document-rename-name">
            <input
              ref={input}
              value={name}
              disabled={busy}
              aria-label={msg("project.newName")}
              aria-describedby={hint}
              autoComplete="off"
              spellCheck={false}
              onChange={(e) => {
                setName(e.target.value);
                setError(null);
              }}
            />
            {suffix && <code>{suffix}</code>}
          </span>
        </label>
        <p id={hint} className="hint">{msg("project.fileContentsWillNotChangeUpdateReferencesToTheOld")}</p>
        {error && (
          <p role="alert" className="error">
            {error.text}{error.source && <FailureHelp {...error.source} error={error.text}/>}
          </p>
        )}
        <div className="form-actions">
          <button type="button" onClick={close} disabled={busy}>{msg("project.cancel")}</button>
          <button
            className="primary"
            type="submit"
            disabled={busy || !name || name === original}
          >
            {busy ? msg("project.renaming") : msg("project.rename")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
