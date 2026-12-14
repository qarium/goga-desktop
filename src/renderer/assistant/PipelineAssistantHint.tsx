import { useId, type ReactNode } from "react";
import { t } from "../../shared/i18n";
import type { PipelineHint } from "./compose";

export function PipelineAssistantHint({ hint, children }: { hint: PipelineHint; children?: ReactNode }) {
  const title = useId();
  const copy = hint === "processes" ? "processes" : hint === "catalog" ? "pipelineCatalog" : "pipelineFile";
  const heading = typeof hint === "object" ? hint.filename : t(
    hint === "processes" ? "assistantPlaces.processesTitle" : "assistantPlaces.pipelineCatalogTitle",
  );
  return (
    <article className="assistant-message assistant-help-message">
      <header className="assistant-message-heading"><small>{t("assistant.helpAuthor")}</small></header>
      <section className="assistant-pipeline-hint" aria-labelledby={title}>
        <h3 id={title}>
          <span aria-hidden="true">💡</span>
          <span className="assistant-pipeline-hint-title">{heading}</span>
        </h3>
        <p>{t(`assistantPlaces.${copy}Help`)}</p>
        <p>{t(`assistantPlaces.${copy}Example`)}</p>
        {children}
      </section>
    </article>
  );
}
