import { useId, type ReactNode } from "react";
import { t } from "../../shared/i18n";
import type { PipelineHint } from "./compose";

export function PipelineAssistantHint({ hint, children }: { hint: PipelineHint; children?: ReactNode }) {
  const title = useId();
  const catalog = hint === "catalog";
  return (
    <article className="assistant-message assistant-help-message">
      <header className="assistant-message-heading"><small>{t("assistant.helpAuthor")}</small></header>
      <section className="assistant-pipeline-hint" aria-labelledby={title}>
        <h3 id={title}>
          <span aria-hidden="true">💡</span>
          <span className="assistant-pipeline-hint-title">{catalog ? t("assistantPlaces.pipelineCatalogTitle") : hint.filename}</span>
        </h3>
        <p>{t(catalog ? "assistantPlaces.pipelineCatalogHelp" : "assistantPlaces.pipelineFileHelp")}</p>
        <p>{t(catalog ? "assistantPlaces.pipelineCatalogExample" : "assistantPlaces.pipelineFileExample")}</p>
        {children}
      </section>
    </article>
  );
}
