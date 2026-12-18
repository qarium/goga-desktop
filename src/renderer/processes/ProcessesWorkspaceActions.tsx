import { ToolbarActions, type ToolbarActionSlots } from "../ToolbarActions";
import { useEffect, useImperativeHandle, useState, type Ref } from "react";
import { Pencil, RefreshCw, Save, Trash2 } from "lucide-react";
import type { EditorView } from "@codemirror/view";
import { t } from "../../shared/i18n";
import { isDeletableDocument } from "../../shared/document-deletion";
import { HintButton, TooltipButton } from "../ActionHint";
import { ReloadConfirmation } from "../TaskReloadConfirmation";
import { DocumentRenameDialog } from "../DocumentRenameDialog";
import { DocumentDeleteConfirmation } from "../DocumentDeleteConfirmation";
import { DocumentHelp } from "../assistant/ProjectDocumentHelp";
import { useViewActive } from "../RetainedViews";
import { type SettingsDocuments } from "../settings-documents";
import { displayPath } from "./ProcessesWorkspaceModel";
import type { BoundDocument } from "./ProcessesWorkspaceSource";

export function ProcessDocumentSave({
  doc,
  store,
  grouped,
  saveRef,
  disabled = false,
}: {
  doc: BoundDocument;
  store: SettingsDocuments;
  grouped: boolean;
  saveRef: Ref<() => void>;
  disabled?: boolean;
}) {
  const active = useViewActive();
  const [failure, setFailure] = useState<{
    entry: BoundDocument["entry"];
    message: string;
  }>();
  const { file, local, entry } = doc;
  const blocked =
    disabled ||
    !active ||
    !local ||
    grouped ||
    doc.conflict ||
    !doc.dirty ||
    !doc.canEdit() ||
    !entry?.document;
  async function save() {
    // The shared Save operation can publish a whole structural group. Never
    // enter it via the button or Mod-s if a link was added since render.
    if (
      blocked ||
      !local ||
      store.get(local) !== entry ||
      !doc.canEdit() ||
      store.processGroupTargets(local).length > 1
    )
      return;
    setFailure(undefined);
    try {
      const ok = await store.save(local);
      if (!ok && store.get(local) === entry && !entry?.error)
        setFailure({ entry, message: t("processesWorkspace.notSaved") });
    } catch (error) {
      setFailure({
        entry,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  useImperativeHandle(saveRef, () => save);
  if (!file) return null;
  const label = t("processesWorkspace.saveFile", { path: displayPath(file) });
  const hint = grouped
    ? t("processesWorkspace.saveTogetherHint")
    : !local
      ? t("processesWorkspace.readOnly")
      : doc.conflict
        ? t("processesWorkspace.externalChange")
        : label;
  return (
    <>
      <TooltipButton
        buttonClassName="document-heading-icon"
        label={label}
        tooltipLabel={hint}
        fitViewport
        disabled={blocked}
        busy={!!entry?.saving}
        onClick={() => void save()}
      >
        <Save size={16} aria-hidden />
      </TooltipButton>
      {failure && failure.entry === entry && (
        <span className="error" role="alert">
          {failure.message}
        </span>
      )}
    </>
  );
}

function ProcessDocumentReload({doc, grouped}: {doc: BoundDocument; grouped: boolean}) {
  const active = useViewActive();
  const [consent, setConsent] = useState<BoundDocument["entry"]>(null);
  useEffect(() => { if (!active) setConsent(null); }, [active]);
  const {file, entry} = doc;
  if (!file) return null;
  const blocked = !active || grouped || !!entry?.memoryOnly || !!entry?.busy ||
    !!entry?.deletion || (!!doc.local && !doc.canEdit());
  const label = t("general.reloadFromDisk");
  return <>
    <HintButton
      type="button"
      className="document-heading-icon"
      aria-label={label}
      aria-busy={!!entry?.reloading}
      hint={grouped ? t("processesWorkspace.saveTogetherHint") : entry?.reloading ? t("general.readingFileFromDisk") : label}
      disabled={blocked}
      onClick={() => doc.dirty ? setConsent(entry) : void doc.refresh()}
    >
      <RefreshCw size={16} aria-hidden />
    </HintButton>
    {!blocked && consent && consent === entry && (
      <ReloadConfirmation
        destructive
        title={t("general.reloadFileFromDisk")}
        description={t("general.unsavedEditsInWillBeReplacedByTheVersion", {path: displayPath(file)})}
        confirmLabel={t("general.loadFromDisk")}
        onCancel={() => setConsent(null)}
        onConfirm={() => {
          setConsent(null);
          void doc.refresh(consent);
        }}
      />
    )}
  </>;
}

export function ProcessDocumentActions({
  doc,
  store,
  grouped,
  editor,
  onChanged,
  ...slots
}: Pick<ToolbarActionSlots, "save" | "reset" | "copy" | "expand" | "close"> & {
  doc: BoundDocument;
  store: SettingsDocuments;
  grouped: boolean;
  editor: () => EditorView | null;
  onChanged: (name?: string) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const active = useViewActive();
  const { file, local, entry } = doc;
  useEffect(() => {
    if (!active) setRenaming(false);
    return () => {
      if (local) store.cancelDeletion(local);
    };
  }, [active, file?.name, store]);
  const refresh = <ProcessDocumentReload doc={doc} grouped={grouped} />;
  if (!file || !local || !entry?.document || !isDeletableDocument(local))
    return <ToolbarActions {...slots} refresh={refresh} />;
  const disabled = entry.busy || grouped || !!entry.deletion || doc.conflict;
  return (
    <>
      <ToolbarActions
        {...slots}
        assistant={window.goga?.assistant && (
          <DocumentHelp
            source={local}
            path={file.path}
            store={store}
            editor={editor}
            ready={active && !entry.busy}
          />
        )}
        edit={entry.document.exists && !entry.memoryOnly && (
          <HintButton
            className="document-heading-icon"
            type="button"
            aria-label={t("general.renameFile")}
            hint={t("general.renameFile")}
            disabled={disabled}
            onClick={() => setRenaming(true)}
          >
            <Pencil size={16} aria-hidden />
          </HintButton>
        )}
        refresh={refresh}
        remove={
          <HintButton
            className="document-heading-icon"
            type="button"
            aria-label={t("general.delete")}
            hint={t("general.delete")}
            disabled={disabled}
            onClick={() => void store.prepareDeletion(local)}
          >
            <Trash2 size={16} aria-hidden />
          </HintButton>
        }
      />
      {renaming && active && (
        <DocumentRenameDialog
          original={file.name}
          suffix=".yml"
          failureSource={{
            owner: local.context ?? local.projectId,
            action: file.path,
            diagnosticOperation: "file.rename",
          }}
          rename={async (name) => {
            await store.rename(local, name);
            onChanged(name);
          }}
          onClose={() => setRenaming(false)}
        />
      )}
      {entry.deletion && active && (
        <DocumentDeleteConfirmation
          deletion={entry.deletion}
          dirty={doc.dirty}
          busy={!!entry.deleting}
          onCancel={() => store.cancelDeletion(local)}
          onConfirm={async () => {
            if (await store.delete(local, entry.deletion!)) onChanged();
          }}
        />
      )}
    </>
  );
}
