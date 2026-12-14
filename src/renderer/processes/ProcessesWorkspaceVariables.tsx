import { useEffect, useId, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { PopupClose } from "../PopupClose";
import { ValueControl } from "./ProcessSchemaForms";
import {
  changeField,
  readData,
  record,
  type SchemaSource,
} from "./ProcessSchemaSource";
export function ProcessVariables({
  source,
  onClose,
  onApply,
}: {
  source: SchemaSource;
  onClose: () => void;
  onApply: (before: string, after: string) => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null),
    heading = useId();
  const [original] = useState(source);
  const [data, setData] = useState(() => readData(original.text, 0)),
    [message, setMessage] = useState("");
  useEffect(() => {
    const n = dialog.current!;
    n.showModal();
    return () => {
      if (n.open) n.close();
    };
  }, []);
  const apply = () => {
    const prior = readData(original.text, 0);
    if (!record(prior) || !record(data)) return;
    try {
      let next = original.text;
      for (const key of new Set([...Object.keys(prior), ...Object.keys(data)]))
        if (JSON.stringify(prior[key]) !== JSON.stringify(data[key]))
          next = changeField(next, 0, [key], data[key]);
      onApply(original.text, next);
      onClose();
    } catch (e) {
      setMessage(e instanceof Error ? e.message : String(e));
    }
  };
  return (
    <dialog
      className="pw-dialog"
      ref={dialog}
      aria-labelledby={heading}
      onCancel={(e) => {
        e.preventDefault();
        onClose();
      }}
    >
      <form
        onSubmit={(e) => {
          e.preventDefault();
          apply();
        }}
      >
        <div className="pw-dialog-heading">
          <h2 id={heading}>{t("processesWorkspace.variables")}</h2>
          <PopupClose label={t("project.cancel")} onClick={onClose} />
        </div>
        <code className="pw-path">{source.path}</code>
        {record(data) ? (
          <ValueControl
            label={t("processesWorkspace.variables")}
            value={data}
            onChange={setData}
            spec={{ kind: "map", item: { kind: "any" } }}
          />
        ) : (
          <p>{t("processesWorkspace.openSource")}</p>
        )}
        {message && (
          <p role="alert" className="error">
            {message}
          </p>
        )}
        <div className="form-actions">
          <button type="button" onClick={onClose}>
            {t("project.cancel")}
          </button>
          <button
            type="submit"
            className="primary"
            disabled={!record(data) || original.text !== source.text}
          >
            {t("processesWorkspace.apply")}
          </button>
        </div>
      </form>
    </dialog>
  );
}
