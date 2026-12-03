import { useLayoutEffect, useRef } from "react";
import type { ScopeRef } from "../../shared/context";
import { t } from "../../shared/i18n";
import { isAssistantCatalogDocumentName } from "../../shared/assistant";
import type { ProjectWorkflow } from "../../shared/project-documents";
import { documentScopeId, type SettingsDocuments } from "../settings-documents";
import { AssistantIcon, useAssistant } from "./AssistantContext";
import type { CaptureOptions } from "./compose";

export function ProjectCatalogHelp({
  kind,
  owner,
  catalog,
  store,
  active,
  disabled,
  selected,
}: {
  kind: "pipeline" | "workflow";
  owner: ScopeRef;
  catalog: ProjectWorkflow[];
  store: SettingsDocuments;
  active: boolean;
  disabled: boolean;
  selected?: ProjectWorkflow;
}) {
  const assistant = useAssistant();
  const ownerKey = documentScopeId(owner);
  const lifecycle = useRef<object | null>(null);
  useLayoutEffect(() => {
    // A parked project tab is still the source. Only an owner change or
    // unmount invalidates its pending proposal.
    lifecycle.current = {};
    return () => {
      lifecycle.current = null;
    };
  }, [kind, ownerKey, store]);
  const latestCatalog = useRef(catalog);
  useLayoutEffect(() => {
    latestCatalog.current = catalog;
  }, [catalog]);

  const intent = `project.document.catalog.${kind}`;
  const folder = `.goga/${kind}s/`;
  const unavailable = () => Error(t("assistantPlaces.scopeError"));
  const file = kind === "pipeline" && selected?.editable &&
    isAssistantCatalogDocumentName(selected.name) && selected.path === `${folder}${selected.name}.yml`
    ? selected : undefined;
  const fileAction: CaptureOptions | null = file ? {
    owner,
    pipelineHint: { filename: `${file.name}.yml` },
    intent: "project.document",
    label: t("assistantPlaces.attachSelectedPipeline", { name: `${file.name}.yml` }),
    className: "quiet project-catalog-action",
    disabled: !active || disabled,
    prepare() {
      if (!lifecycle.current || !active || disabled || store.pipelineState(owner).selected !== file.name)
        throw unavailable();
      // The toolbar is a file locator; explicit selections still belong
      // to the separate assistant button in the document editor.
      return { title: file.path, text: "", nativeSource: { kind: "pipeline-file", path: file.path } };
    },
  } : null;
  const prepare: CaptureOptions["prepare"] = () => {
    const lifetime = lifecycle.current;
    if (!lifetime || !active || disabled) throw unavailable();
    const revision = store.projectRevision(owner);
    const current = () =>
      lifecycle.current === lifetime &&
      (store.projectRevision(owner) === revision ||
        store.onlyDocumentSavesSince(owner, revision));
    let writing = false;
    return {
      title: folder,
      text: folder,
      kind,
      intent,
      ...(kind === "pipeline" && { nativeSource: { kind: "pipeline-catalog" as const } }),
      ...(kind === "workflow" && { suggestion: t("assistantPlaces.catalogDraftHint.workflow") }),
      applyDraft: async (text, name) => {
        if (!current() || writing) throw unavailable();
        if (!isAssistantCatalogDocumentName(name))
          throw Error(t("host.invalidDocumentName"));
        const path = `${folder}${name}.yml`;
        if (assistant.overviewDirty?.(owner, path))
          throw Error(t("workspace.theNameIsAlreadyInUseByAnOpenFile"));
        if (!text.trim() || text.length > 65_536 || text.includes("\0"))
          throw Error(t("assistantHost.invalidResponse"));
        writing = true;
        try {
          return await store.saveProposedFlat(
            kind,
            owner,
            name,
            text,
            latestCatalog.current,
            current,
          );
        } finally {
          writing = false;
        }
      },
    };
  };
  return (
    <AssistantIcon
      owner={owner}
      pipelineHint={kind === "pipeline" ? "catalog" : undefined}
      intent={intent}
      label={t(kind === "pipeline" ? "assistantPlaces.pipelineCatalogAssistant" : "assistantPlaces.create")}
      prepare={prepare}
      className="quiet project-catalog-action"
      disabled={!active || disabled}
      whenPipelineCatalogAttached={kind === "pipeline" ? fileAction : undefined}
    />
  );
}
