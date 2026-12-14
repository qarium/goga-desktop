import {
  Asterisk,
  CheckCircle2,
  CodeXml,
  Ellipsis,
  Pencil,
  SquareTerminal,
  Terminal,
  Trash2,
} from "lucide-react";
import { useEffect, useId, useRef, useState } from "react";
import type { AssistantConnection } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { useLocale } from "../useLocale";
import { TopicModal } from "../TopicsCommon";
import { names, type Mode } from "./connection-form-model";
import "./ConnectionsList.css";

type Props = {
  row: AssistantConnection;
  mode: Mode;
  modeName: string;
  /** Public account / adapter state from the existing settings controller. */
  sourceStatus: string;
  result?: { kind: "ready" | "attention"; message: string };
  busy: boolean;
  confirming: boolean;
  onEdit: () => void;
  onCheck?: () => void;
  onRequestRemove: () => void;
  onCancelRemove: () => void;
  onRemove: (report: (message: string) => void) => void;
};

function displayHost(value: string) {
  try {
    return new URL(value).host;
  } catch {
    return "";
  }
}

export function ConnectionListRow({
  row,
  mode,
  modeName,
  sourceStatus,
  result,
  busy,
  confirming,
  onEdit,
  onCheck,
  onRequestRemove,
  onCancelRemove,
  onRemove,
}: Props) {
  useLocale();
  const [open, setOpen] = useState(false);
  const [removeError, setRemoveError] = useState("");
  const actions = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const editLabel = t("assistant.editNamedConnection", { name: row.name });
  const actionsLabel = t("assistant.connectionActions", { name: row.name });
  const bound = mode === "claude-account" || mode === "chatgpt";
  const host = bound || row.agent === "cursor" ? "" : displayHost(row.endpoint);
  const AgentIcon =
    row.agent === "claude"
      ? Asterisk
      : row.agent === "qwen"
        ? CodeXml
        : row.agent === "opencode"
          ? SquareTerminal
          : Terminal;
  useEffect(() => {
    if (!open) return;
    const el = actions.current!;
    const doc = el.ownerDocument;
    const outside = (event: Event) => {
      if (!el.contains(event.target as Node)) setOpen(false);
    };
    const close = () => setOpen(false);
    el.querySelector<HTMLButtonElement>(
      ".assistant-connection-menu button:not(:disabled)",
    )?.focus();
    doc.addEventListener("pointerdown", outside);
    doc.addEventListener("focusin", outside);
    doc.defaultView?.addEventListener("blur", close);
    return () => {
      doc.removeEventListener("pointerdown", outside);
      doc.removeEventListener("focusin", outside);
      doc.defaultView?.removeEventListener("blur", close);
    };
  }, [open]);
  const close = () => {
    setOpen(false);
    trigger.current?.focus();
  };
  return (
    <article className="assistant-connection-item" aria-label={row.name}>
      <div className="assistant-connection-item-main">
        <button
          type="button"
          className="assistant-connection-item-edit"
          aria-label={editLabel}
          disabled={busy}
          onClick={onEdit}
        >
          <span className="assistant-connection-agent-mark" aria-hidden="true">
            <AgentIcon size={16} />
          </span>
          <span className="assistant-connection-identity">
            <strong>{row.name}</strong>
            <small>
              {names[row.agent]}
              {row.model ? " · " + row.model : ""}
            </small>
          </span>
          <span className="assistant-connection-source">
            <span>{modeName}</span>
            <small>{[host, sourceStatus].filter(Boolean).join(" · ")}</small>
          </span>
        </button>
        <div
          className="assistant-connection-commands"
          ref={actions}
          onKeyDown={(event) => {
            if (open && event.key === "Escape") {
              event.preventDefault();
              event.stopPropagation();
              close();
            }
          }}
        >
          <button
            type="button"
            className="quiet assistant-connection-more"
            aria-label={actionsLabel}
            aria-expanded={open}
            aria-controls={open ? menuId : undefined}
            onClick={() => setOpen((v) => !v)}
            disabled={busy}
            ref={trigger}
          >
            <Ellipsis aria-hidden="true" size={17} />
          </button>
          {open && (
            <div
              className="assistant-connection-menu"
              id={menuId}
              role="group"
              aria-label={actionsLabel}
            >
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  close();
                  onEdit();
                }}
              >
                <Pencil aria-hidden="true" size={15} />
                {t("assistant.edit")}
              </button>
              {onCheck && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => {
                    close();
                    onCheck();
                  }}
                >
                  <CheckCircle2 aria-hidden="true" size={15} />
                  {t("assistant.checkAdapter")}
                </button>
              )}
              <button
                type="button"
                disabled={busy}
                onClick={() => {
                  close();
                  setRemoveError("");
                  onRequestRemove();
                }}
              >
                <Trash2 aria-hidden="true" size={15} />
                {t("assistant.removeConnection")}
              </button>
            </div>
          )}
        </div>
      </div>
      {result && (
        <p
          className="assistant-connection-status assistant-connection-receipt"
          data-kind={result.kind}
          role="status"
        >
          {result.message}
        </p>
      )}
      {confirming && (
        <TopicModal
          className="assistant-connection-remove-dialog"
          title={t("assistant.removeConnection")}
          busy={busy}
          closeLabel={t("general.closeConfirmation")}
          onClose={onCancelRemove}
        >
          <p>
            <strong>{row.name}</strong>
          </p>
          <p>{t("assistant.removeConfirm")}</p>
          {removeError && (
            <p className="error" role="alert">
              {removeError}
            </p>
          )}
          <div className="assistant-connection-actions">
            <button type="button" disabled={busy} onClick={onCancelRemove}>
              {t("assistant.cancel")}
            </button>
            <button
              type="button"
              className="danger"
              disabled={busy}
              onClick={() => {
                setRemoveError("");
                onRemove(setRemoveError);
              }}
            >
              {t("assistant.removeConnection")}
            </button>
          </div>
        </TopicModal>
      )}
    </article>
  );
}
