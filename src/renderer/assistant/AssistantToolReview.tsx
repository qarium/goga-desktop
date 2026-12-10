import type { ReactNode } from "react";
import { t } from "../../shared/i18n";

/** A readable summary of one request; users can still inspect its exact arguments. */
export function AssistantToolReview({ icon, title, raw, children, kind }: {
  icon: ReactNode; title: string; raw: string; children?: ReactNode; kind: "read" | "skill" | "search";
}) {
  return <>
    <div className={`assistant-tool-summary assistant-${kind}-summary`}>
      <span className="assistant-tool-icon" aria-hidden="true">{icon}</span>
      <div>
        <strong><bdi>{title}</bdi></strong>
        {children}
      </div>
    </div>
    <details className="assistant-tool-parameters">
      <summary>{t("assistant.callParameters")}</summary>
      <pre className="assistant-approval-detail assistant-confirm-preview" tabIndex={0}
        role="region" aria-label={t("assistant.callParameters")}>{raw}</pre>
    </details>
  </>;
}
