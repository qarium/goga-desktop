import { FileText } from "lucide-react";
import { useId, useLayoutEffect, useRef } from "react";
import { t } from "../shared/i18n";
import { PopupClose } from "./PopupClose";
import { useLocale } from "./useLocale";
import "./WorkspaceLeaveDialog.css";

/** Confirms discarding editor buffers, not deleting or restoring files on disk. */
export function DiscardFileDraftsDialog({
  paths,
  onCancel,
  onConfirm,
  onSave,
}: {
  paths: readonly string[];
  onCancel: () => void;
  onConfirm: () => void;
  onSave?: () => void;
}) {
  useLocale();
  const dialog = useRef<HTMLDialogElement>(null);
  const safe = useRef<HTMLButtonElement>(null);
  const title = useId(),
    description = useId();
  useLayoutEffect(() => {
    const el = dialog.current!,
      previous = document.activeElement;
    const toolbar = previous?.closest(
      "header, [role=toolbar], .editor-heading, .pw-toolbar-actions",
    );
    if (el.showModal) el.showModal();
    else el.open = true;
    safe.current?.focus();
    return () => {
      el.close?.();
      if (!(previous instanceof HTMLElement)) return;
      // React can disable the reset button in the same commit that removes
      // this dialog. Keep keyboard navigation inside the originating toolbar.
      queueMicrotask(() => {
        if (
          !previous.isConnected ||
          previous.closest("[hidden], [inert]") ||
          (document.activeElement !== document.body &&
            document.activeElement !== previous)
        )
          return;
        if (!previous.matches(":disabled")) previous.focus();
        else if (toolbar?.isConnected) {
          for (const next of toolbar.querySelectorAll<HTMLButtonElement>(
            "button:enabled",
          )) {
            next.focus();
            if (document.activeElement === next) break;
          }
        }
      });
    };
  }, []);
  return (
    <dialog
      ref={dialog}
      className="task-reload-dialog workspace-leave-dialog"
      aria-modal="true"
      aria-labelledby={title}
      aria-describedby={description}
      onKeyDown={(event) => {
        if (event.key === "Escape") event.stopPropagation();
      }}
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <div className="workspace-leave-content">
        <div className="section-heading">
          <h2 id={title}>{onSave ? t("general.saveBeforeClosing") : t("general.discardUnsavedTitle")}</h2>
          <PopupClose
            label={t("general.closeConfirmation")}
            onClick={onCancel}
          />
        </div>
        <p id={description}>{onSave ? t("general.discardOnCloseHint") : t("general.discardUnsavedHint")}</p>
        <div className="workspace-leave-files">
          <ul aria-label={t("project.editedFiles")}>
            {paths.map((path) => (
              <li key={path}>
                <FileText size={14} aria-hidden="true" />
                <span>{path}</span>
              </li>
            ))}
          </ul>
        </div>
        <div className={onSave ? "workspace-leave-actions" : "form-actions"}>
          <button type="button" ref={safe} onClick={onCancel}>
            {onSave ? t("project.stayHere") : t("general.cancel")}
          </button>
          <button type="button" className="danger" onClick={onConfirm}>
            {onSave ? t("general.discardChanges") : t("general.discardUnsavedConfirm")}
          </button>
          {onSave && (
            <button type="button" className="primary" onClick={onSave}>
              {t("general.save")}
            </button>
          )}
        </div>
      </div>
    </dialog>
  );
}
