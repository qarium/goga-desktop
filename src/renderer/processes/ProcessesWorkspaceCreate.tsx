import { useEffect, useId, useRef, useState } from "react";
import { Plus, X } from "lucide-react";
import { stringify } from "yaml";
import { t } from "../../shared/i18n";
import type { ProcessSource } from "../../shared/processes";
import { PopupClose } from "../PopupClose";
import {
  kindLabel,
  localPath,
  validateName,
  type DocumentKind,
} from "./ProcessesWorkspaceModel";
export interface CreateAction {
  kind: DocumentKind;
  copyText?: string;
  initialName?: string;
}
export function ProcessCreate({
  action,
  files,
  busy,
  failure,
  onCreate,
  onClose,
}: {
  action: CreateAction;
  files: ProcessSource[];
  busy: boolean;
  failure: string;
  onCreate(name: string, text: string): void;
  onClose(): void;
}) {
  const { kind } = action,
    dialog = useRef<HTMLDialogElement>(null),
    input = useRef<HTMLInputElement>(null),
    heading = useId();
  const [name, setName] = useState(action.initialName ?? ""),
    [error, setError] = useState(""),
    [vars, setVars] = useState<
      {
        key: string;
        value: string;
        type: "string" | "boolean" | "number";
        id: number;
      }[]
    >([]);
  const seq = useRef(0);
  useEffect(() => {
    const n = dialog.current!;
    n.showModal();
    input.current?.focus();
    return () => {
      if (n.open) n.close();
    };
  }, []);
  const close = () => {
      if (!busy) onClose();
    },
    clean = name.trim(),
    shadow =
      !!clean && files.some((f) => f.origin === "home" && f.name === clean);
  function create() {
    if (busy) return;
    const problem = validateName(kind, clean, files);
    if (problem) {
      setError(problem);
      return;
    }
    if (
      vars.some(
        (v) =>
          !v.key.trim() ||
          vars.some((w) => v.id !== w.id && v.key.trim() === w.key.trim()),
      )
    ) {
      setError(t("processesWorkspace.variableNames"));
      return;
    }
    if (
      vars.some(
        (v) =>
          v.type === "number" &&
          (!v.value.trim() || !Number.isFinite(Number(v.value))),
      )
    ) {
      setError(t("processesWorkspace.number"));
      return;
    }
    const text =
      action.copyText ??
      (kind === "profile"
        ? stringify(
            Object.fromEntries(
              vars.map((v) => [
                v.key.trim(),
                v.type === "number"
                  ? Number(v.value)
                  : v.type === "boolean"
                    ? v.value === "true"
                    : v.value,
              ]),
            ),
          )
        : kind === "workflow"
          ? "prompt: ''\n"
          : stringify({ name: clean, description: "" }) +
            "---\n- name: start\n  title: Start\n  prompt: ''\n");
    setError("");
    try {
      onCreate(clean, text);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }
  return (
    <dialog
      ref={dialog}
      className="pw-dialog"
      aria-labelledby={heading}
      onCancel={(e) => {
        e.preventDefault();
        close();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          create();
        }}
      >
        <div className="pw-dialog-heading">
          <h2 id={heading}>
            {action.copyText !== undefined
              ? t("processesWorkspace.copy")
              : t("processesWorkspace.new", { kind: kindLabel(kind) })}
          </h2>
          <PopupClose
            label={t("project.cancel")}
            onClick={close}
            disabled={busy}
          />
        </div>
        <label>
          {t("processesWorkspace.name")}
          <input
            ref={input}
            spellCheck={false}
            autoComplete="off"
            disabled={busy}
            value={name}
            onChange={(e) => {
              setName(e.target.value);
              setError("");
            }}
          />
        </label>
        <code className="pw-path">{localPath(kind, clean || "…")}</code>
        {shadow && <p className="hint">{t("processesWorkspace.shadow")}</p>}
        {kind === "profile" && (
          <div className="pw-variables">
            {vars.map((v) => (
              <div key={v.id}>
                <input
                  disabled={busy}
                  aria-label={t("processesWorkspace.variableKey")}
                  placeholder={t("processesWorkspace.variableKey")}
                  value={v.key}
                  onChange={(e) =>
                    setVars((a) =>
                      a.map((w) =>
                        w === v ? { ...w, key: e.target.value } : w,
                      ),
                    )
                  }
                />
                <select
                  disabled={busy}
                  aria-label={t("processesWorkspace.variableType")}
                  value={v.type}
                  onChange={(e) =>
                    setVars((a) =>
                      a.map((w) =>
                        w === v
                          ? {
                              ...w,
                              type: e.target.value as typeof v.type,
                              value:
                                e.target.value === "boolean" ? "false" : "",
                            }
                          : w,
                      ),
                    )
                  }
                >
                  {(["string", "number", "boolean"] as const).map((k) => (
                    <option key={k} value={k}>
                      {t(`processesWorkspace.${k}`)}
                    </option>
                  ))}
                </select>
                {v.type === "boolean" ? (
                  <input
                    disabled={busy}
                    aria-label={t("processesWorkspace.variableValue")}
                    type="checkbox"
                    checked={v.value === "true"}
                    onChange={(e) =>
                      setVars((a) =>
                        a.map((w) =>
                          w === v
                            ? { ...w, value: String(e.target.checked) }
                            : w,
                        ),
                      )
                    }
                  />
                ) : (
                  <input
                    disabled={busy}
                    type={v.type === "number" ? "number" : "text"}
                    aria-label={t("processesWorkspace.variableValue")}
                    placeholder={t("processesWorkspace.variableValue")}
                    value={v.value}
                    onChange={(e) =>
                      setVars((a) =>
                        a.map((w) =>
                          w === v ? { ...w, value: e.target.value } : w,
                        ),
                      )
                    }
                  />
                )}
                <button
                  type="button"
                  className="quiet"
                  disabled={busy}
                  aria-label={t("processesWorkspace.removeVariable")}
                  onClick={() => setVars((a) => a.filter((w) => w !== v))}
                >
                  <X size={15} />
                </button>
              </div>
            ))}
            <button
              type="button"
              className="quiet"
              disabled={busy}
              onClick={() =>
                setVars((a) => [
                  ...a,
                  { key: "", type: "string", value: "", id: ++seq.current },
                ])
              }
            >
              <Plus size={15} />
              {t("processesWorkspace.addVariable")}
            </button>
          </div>
        )}
        {(error || failure) && (
          <p className="error" role="alert">
            {error || failure}
          </p>
        )}
        <div className="form-actions">
          <button type="button" disabled={busy} onClick={close}>
            {t("project.cancel")}
          </button>
          <button type="submit" className="primary" disabled={!clean || busy}>
            {t("processesWorkspace.create")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
