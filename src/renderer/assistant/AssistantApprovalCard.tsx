import { useId, useMemo, useState, type ReactNode } from "react";
import { isAssistantCatalogDocumentName, type AssistantPermission } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { AssistantBashReview, parseStockBashReview } from "./AssistantBashReview";
import { AssistantReadReview, parseReadReview } from "./AssistantReadReview";
import { AssistantSkillReview, parseSkillReview } from "./AssistantSkillReview";
import { AssistantSearchReview, parseSearchReview } from "./AssistantSearchReview";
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
  const skill = useMemo(() => label === "skill" && !mutates ? parseSkillReview(detail) : undefined,
    [label, mutates, detail]);
  const read = useMemo(() => label === "read" && !mutates ? parseReadReview(detail) : undefined,
    [label, mutates, detail]);
  const search = useMemo(() => (label === "grep" || label === "glob") && !mutates ? parseSearchReview(label,detail) : undefined,
    [label, mutates, detail]);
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
      (patch ? " assistant-patch-approval" : bash ? " assistant-bash-approval" : skill ? " assistant-tool-approval assistant-skill-approval" : read ? " assistant-tool-approval assistant-read-approval" : search ? " assistant-tool-approval assistant-search-approval" : "")}>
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
          <h3>{t(bash ? "assistant.bashApproveHeading" : skill ? "assistant.loadSkillHeading" : read ? "assistant.readFileHeading" : search ? (search.kind==="grep" ? "assistant.searchContentsHeading" : "assistant.findFilesHeading") : "assistant.actionConfirmation")}</h3>
          <p>{scopeLabel}{!skill && !read && !search && <> · {fixedCheck ? t("assistant.checkSavedPipeline") : title}</>}</p>
        </header>
      )}
      {permission.nativeBashUserScope && <p className="assistant-patch-scope-note">{t("assistant.nativeBashOnceAsUser")}</p>}
      {permission.nativeBashAllowedDomains && permission.nativeBashAllowedDomains.length>0 && <div className="assistant-patch-scope-note">
        <p>{t("assistant.bashRequestedDomains")}</p>
        <ul>{permission.nativeBashAllowedDomains.map((domain,i)=><li key={i}><code>{domain}</code></li>)}</ul>
      </div>}
      {permission.nativeBashBackground && <p className="assistant-patch-scope-note">{t("assistant.backgroundApproval")}</p>}
      {permission.nativeBashTimeoutMs !== undefined && <p className="assistant-patch-scope-note">{t("assistant.backgroundRequestedTimeout",{ms:String(permission.nativeBashTimeoutMs)})}</p>}
      {inspection}
      {patch?.checkCommand && <div className="assistant-approval-inspection">
        <p>{t("assistant.toolCheck")}: <code>{patch.checkCommand}</code></p>
      </div>}
      {fixedCheck && (
        <div className="assistant-approval-inspection"><p>{t("assistant.pipelineInfoRuntime")}</p></div>
      )}
      {patch ? <AssistantPatchReview patch={patch} expanded={expanded} id={id} />
        : bash ? <AssistantBashReview {...bash} /> : skill ? <AssistantSkillReview {...skill} />
        : read ? <AssistantReadReview {...read} /> : search ? <AssistantSearchReview {...search} /> : (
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
