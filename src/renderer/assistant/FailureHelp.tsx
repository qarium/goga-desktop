import { useEffect, useRef, useState } from "react";
import { t } from "../../shared/i18n";
import { useAssistPopup } from "../TopicPickerPopup";
import { AssistantIcon } from "./AssistantContext";
import type { FailureSource } from "./failure-evidence";

// A plain <dialog open> (e.g. the inline History reader) never entered the
// native top layer. Closing it and restoring via showModal() would freeze its
// parent workspace on return. Only suspend actual top-layer ancestors.
function blocksWorkspace(dialog: HTMLDialogElement): boolean {
  try {
    return dialog.matches(":modal");
  } catch {
    return dialog.getAttribute("aria-modal") === "true";
  }
}

/** Inline diagnostics have an explicitly supplied owner. Omit the icon entirely
 * if the producer cannot establish one; null explicitly denotes an app error. */
export function FailureHelp({
  owner,
  action,
  error,
  diagnosticRef,
  kind = "errors.visible",
  suspend,
  resume,
}: FailureSource & {
  error: string;
  log?: string;
  suspend?: () => void | Promise<void>;
  resume?: () => void;
}) {
  const popup = useAssistPopup();
  const verify = window.goga?.assistant?.verifyDiagnosticFailure;
  const ownerKey = JSON.stringify(owner);
  const key = diagnosticRef && error ? JSON.stringify([ownerKey,diagnosticRef]) : undefined;
  const [admitted, setAdmitted] = useState<string>();
  const [missing, setMissing] = useState<string>();
  const marker = useRef<HTMLSpanElement>(null);
  const returnDialogs = useRef<HTMLDialogElement[]>([]);
  useEffect(() => {
    if (!key || !diagnosticRef || !verify) return;
    let active = true;
    const scope = JSON.parse(ownerKey) as FailureSource["owner"];
    void verify({scope,ref:diagnosticRef}).then(ok => {
      if (active && ok === true) setAdmitted(key);
    }).catch(() => undefined);
    return () => { active = false; };
  }, [key, diagnosticRef, ownerKey, verify]);
  if (!key || !diagnosticRef || (!verify || (admitted !== key && missing !== key))) return null;
  return (
    <span className="assistant-failure-action" ref={marker}>
      {admitted === key && <AssistantIcon
        owner={owner}
        intent={kind}
        label={t("assistantErrors.diagnose")}
        prepare={async () => {
          if (await verify({scope:owner,ref:diagnosticRef}).catch(() => false) !== true) {
            setAdmitted(undefined);
            setMissing(key);
            return null;
          }
          return {
          id: diagnosticRef,
          kind,
          title: action,
          text: "",
          diagnosis:{ref:diagnosticRef,question:t(kind === "topics.operation-error"
            ? "assistantErrors.diagnoseRepositoryPrompt" : "assistantErrors.diagnosePrompt")},
          returnToSource: () => {
            for (const dialog of returnDialogs.current) {
              if (dialog.isConnected && !dialog.open) dialog.showModal();
            }
            returnDialogs.current = [];
            if (!suspend) popup?.resume();
            resume?.();
            marker.current?.querySelector("button")?.focus();
          },
          };
        }}
        onPrepared={async () => {
          // Release the actual ancestors, not every open dialog in this window.
          const dialogs: HTMLDialogElement[] = [];
          let n = marker.current?.closest(
            "dialog[open]",
          ) as HTMLDialogElement | null;
          while (n) {
            if (blocksWorkspace(n)) dialogs.unshift(n);
            n = n.parentElement?.closest(
              "dialog[open]",
            ) as HTMLDialogElement | null;
          }
          returnDialogs.current = dialogs;
          for (const d of [...dialogs].reverse()) d.close();
          try {
            if (suspend) await suspend();
            else await popup?.suspend();
          } catch (error) {
            for (const d of dialogs)
              if (d.isConnected && !d.open) d.showModal();
            throw error;
          }
        }}
      />}
      {missing === key && <small role="status" className="assistant-failure-notice">
        {t("assistantErrors.diagnoseMissing")}
      </small>}
    </span>
  );
}
