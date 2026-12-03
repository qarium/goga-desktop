import { useId, useMemo, useState, type ReactNode } from "react";
import { isAssistantCatalogDocumentName, type AssistantPermission } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { AssistantBashReview, parseStockBashReview } from "./AssistantBashReview";
import { AssistantPatchExpand, AssistantPatchReview } from "./AssistantPatchReview";
import { parsePatchReview, parseWorkspaceEditReview } from "./patch-review";

export function AssistantApprovalCard({
  permission, scopeLabel, title, previewLabel, inspection, stockPatch, bashPreview,
  busy, approveDisabled, decide,
}: {
  permission: AssistantPermission;
  scopeLabel: string;
  title: string;
  previewLabel?: string;
  inspection?: ReactNode;
  stockPatch: boolean;
  bashPreview?: "stock" | AssistantPermission["bashPreview"];
  busy: boolean;
  approveDisabled: boolean;
  decide: (allow: boolean) => void;
}) {
  const { label, path, detail, mutates, check, followUpCheck } = permission;
  const workspaceEdit = mutates && !!path && (label === "file.edit" || label === "workspace_replace");
  // Both routes use the same display model, not the same approval authority.
  // Keep the exact legacy body if it cannot be projected without loss.
  const patch = useMemo(() => stockPatch ? parsePatchReview(detail)
    : workspaceEdit && path ? parseWorkspaceEditReview(detail, path, check ?? followUpCheck) : null,
    [stockPatch, workspaceEdit, detail, path, check, followUpCheck]);
  const bash = useMemo(() => bashPreview === "stock" ? parseStockBashReview(permission.detail)
    : bashPreview === "command" && permission.detail.trim() ? { command: permission.detail } : undefined,
    [bashPreview, permission.detail]);
  // Only the typed, host-qualified check has a reserved single command line
  // followed by a warning. Generic Bash may contain the same line and blank
  // lines as literal source; do not look for translated text in either case.
  const checkPreview = bashPreview === "pipeline-info"
    ? /^(goga pipeline ([\p{L}\p{N}_][\p{L}\p{N}\p{M}_.-]*) --info)\n\n(?=\S)/u.exec(permission.detail) : null;
  const fixedCheck = checkPreview && isAssistantCatalogDocumentName(checkPreview[2]) ? checkPreview[1] : undefined;
  const [expanded, setExpanded] = useState(false);
  const id = useId();
  return (
    <section className={"assistant-confirm assistant-approval" +
      (patch ? " assistant-patch-approval" : bash ? " assistant-bash-approval" : "")}>
      {patch ? (
        <header className="assistant-patch-heading">
          <div>
            <h3>{t("assistant.patchApproveHeading")}</h3>
            <p>{scopeLabel}</p>
          </div>
          <AssistantPatchExpand expanded={expanded} onToggle={() => setExpanded(open => !open)} controls={id} />
        </header>
      ) : (
        <header>
          <h3>{t(bash ? "assistant.bashApproveHeading" : "assistant.actionConfirmation")}</h3>
          <p>{scopeLabel} · {fixedCheck ? t("assistant.checkSavedPipeline") : title}</p>
        </header>
      )}
      {inspection}
      {patch?.checkCommand && <div className="assistant-approval-inspection">
        <p>{t("assistant.toolCheck")}: <code>{patch.checkCommand}</code></p>
      </div>}
      {fixedCheck && (
        <div className="assistant-approval-inspection"><p>{t("assistant.pipelineInfoRuntime")}</p></div>
      )}
      {patch ? <AssistantPatchReview patch={patch} expanded={expanded} id={id} />
        : bash ? <AssistantBashReview {...bash} /> : (
        <pre
          className={previewLabel ? "assistant-approval-detail assistant-confirm-preview" : "assistant-approval-detail"}
          role={previewLabel ? "region" : undefined}
          tabIndex={previewLabel ? 0 : undefined}
          aria-label={previewLabel}
        >{fixedCheck ?? permission.detail}</pre>
      )}
      {patch && <p className="assistant-patch-scope-note">{t("assistant.patchAllFiles")}</p>}
      <div className="assistant-confirm-actions">
        <button type="button" disabled={busy} onClick={() => decide(false)}>
          {t("assistant.rejectAction")}
        </button>
        <button className="primary" type="button" disabled={approveDisabled} onClick={() => decide(true)}>
          {t("assistant.approveAction")}
        </button>
      </div>
    </section>
  );
}
