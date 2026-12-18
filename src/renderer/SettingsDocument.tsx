import { ToolbarActions } from "./ToolbarActions";
import { readAutoSaveOnClose } from "./workspace-leave-preferences";
import { CloseDocumentButton } from "./CloseDocumentButton";
import { DiscardFileDraftsDialog } from "./DiscardFileDraftsDialog";
import { DocumentHelp } from "./assistant/ProjectDocumentHelp";
import { FailureHelp } from "./assistant/FailureHelp";
import { HintButton } from "./ActionHint";
import { t } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { DocumentRenameDialog } from "./DocumentRenameDialog";
import { Maximize2, Minimize2, RefreshCw, Pencil, Save, Undo2 } from "lucide-react";
import { useProjectDocumentExpansion } from "./useProjectDocumentExpansion";
import { ProjectDocumentStatus } from "./ProjectDocumentStatus";
import { useDocumentSaveStatus } from "./useDocumentSaveStatus";
import "./ProjectDocumentExpansion.css";
import "./WorkspaceTabs.css";
import { useViewActive } from "./RetainedViews";
import { useSettingsEditorViewport } from "./useSettingsEditorViewport";
import { LoadingBoundary } from "./LoadingBoundary";
import { isDeletableDocument } from "../shared/document-deletion";
import { ReloadConfirmation } from "./TaskReloadConfirmation";
import { DocumentDeleteConfirmation } from "./DocumentDeleteConfirmation";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
  type CSSProperties,
} from "react";
import { YamlEditor } from "./YamlEditor";
import {
  documentKey,
  type DocumentSource,
  type DocumentDraft,
  type SettingsDocuments,
} from "./settings-documents";

export function SettingsDocument({
  store,
  source,
  path,
  title,
  description,
  saveDisabled = false,
  postSaveRefresh = false,
  assistantCreate,
  onClose,
}: {
  store: SettingsDocuments;
  source: DocumentSource;
  path: string;
  title: string;
  description: string;
  saveDisabled?: boolean;
  postSaveRefresh?: boolean;
  assistantCreate?: () => void;
  onClose?: () => void;
}) {
  useLocale();
  const dockerfile =
    source.scope === "project" && source.target.kind === "dockerfile";
  const pipeline =
    source.scope === "project" && source.target.kind === "pipeline";
  const workflow =
    source.scope === "project" && source.target.kind === "workflow";
  const saveHelp = dockerfile
    ? t("general.theDockerfileIsSavedAsSourceTextDesktopChecks")
    : workflow
      ? t("general.yamlJinjaIsSavedAsWrittenWithoutRenderingSubstitution")
      : pipeline
        ? t("general.pipelineYamlIsSavedAsWrittenIncludingTheHeader")
        : t("general.theSourceYamlRetainsCommentsAndUnrecognizedFieldsDesktop");
  const format = (
    <small
      className="format"
      title={source.scope === "project" ? saveHelp : undefined}
    >
      {dockerfile ? "Dockerfile" : workflow ? "YAML / Jinja" : "YAML"}
    </small>
  );
  const draft = useSyncExternalStore(store.subscribe, () => store.get(source));
  const key = documentKey(source);
  const active = useViewActive();
  const project = source.scope === "project";
  const personalProfile = source.scope === "home" && source.kind === "profile";
  const dirty = !!draft.document && draft.text !== draft.document.text;
  // A never-saved file still needs its first Save even if its initial text is unchanged.
  const canSave = dirty || draft.document?.exists === false;
  const actionsLocked = draft.busy || !!draft.deletion || store.isPublicationLocked(source);
  const saveBlocked = !active || actionsLocked || saveDisabled || !canSave;
  const [resetConsent, setResetConsent] = useState<{
    draft: DocumentDraft;
    close: boolean;
  } | null>(null);
  const [reloadConsent, setReloadConsent] = useState<DocumentDraft | null>(
    null,
  );
  useEffect(() => {
    setResetConsent(null);
    setReloadConsent(null);
  }, [key, active]);
  const [renameKey, setRenameKey] = useState<string | null>(null);
  useEffect(() => {
    setRenameKey(null);
  }, [key, active]);
  const renamable =
    source.scope === "project" &&
    isDeletableDocument(source) &&
    draft.document?.exists &&
    !draft.memoryOnly;
  const status = useDocumentSaveStatus(draft, project && active, key);
  // One automatic attempt per selected source. Busy/error updates and retained
  // view activation must not retry a failed read or reopen a deleted selection.
  const reveal = useRef({
    store,
    key,
    revision: store.removalRevision(),
    attempted: false,
  });
  if (reveal.current.store !== store || reveal.current.key !== key)
    reveal.current = {
      store,
      key,
      revision: store.removalRevision(),
      attempted: false,
    };
  useEffect(() => {
    if (!active || source.scope !== "project" || reveal.current.attempted)
      return;
    reveal.current.attempted = true;
    if (
      draft.document ||
      draft.busy ||
      draft.error ||
      store.wasRemovedSince(source, reveal.current.revision)
    )
      return;
    void store.open(source);
  }, [store, key, active]);
  const editorKey = store.editorIdentity(source);
  const [mountedEditorKey, setMountedEditorKey] = useState<typeof editorKey | null>(null);
  const pane = useRef<HTMLElement>(null);
  const expansion = useProjectDocumentExpansion(
    pane,
    active && source.scope === "project" && draft.document ? editorKey : null,
  );
  const editorHeight = useSettingsEditorViewport(
    pane,
    !expansion.expanded &&
      !!draft.document &&
      (!draft.busy || !!draft.saving || !!draft.deleting || !!draft.reloading || !!draft.renaming),
    key,
  );
  useEffect(() => {
    if (project) return () => store.cancelDeletion(source);
  }, [store, key]);
  // A retained editor can change selection and come back while a save is pending.
  const closeGeneration = useRef(0);
  useLayoutEffect(() => () => { closeGeneration.current++; }, [store, key, active]);

  function saveFile() {
    if (saveBlocked || store.get(source) !== draft || store.editorIdentity(source) !== editorKey) return;
    void store.save(source);
  }
  async function saveAndClose(mode: "auto" | "confirmed") {
    setResetConsent(null);
    const generation = closeGeneration.current;
    if (saveDisabled || actionsLocked || store.get(source) !== draft || !(await store.save(source))) return;
    const saved = store.get(source);
    if (
      (mode === "auto" && generation !== closeGeneration.current) ||
      store.editorIdentity(source) !== editorKey ||
      saved.busy || saved.deletion || saved.text !== saved.document?.text
    ) return;
    if (personalProfile) store.discard(source);
    else onClose?.();
  }
  function closeFile() {
    if (actionsLocked || store.get(source) !== draft) return;
    if (canSave && readAutoSaveOnClose()) void saveAndClose("auto");
    else if (!personalProfile) onClose?.();
    else if (canSave) setResetConsent({ draft, close: true });
    else store.discard(source);
  }
  const deleteButton = project && isDeletableDocument(source) ? (
    <button
      className="danger"
      type="button"
      disabled={draft.busy || !!draft.deletion}
      onClick={() => void store.prepareDeletion(source)}
    >
      {draft.memoryOnly ? t("general.deleteDraft") : t("general.delete")}
    </button>
  ) : null;
  const feedback = (
    <>
      {(draft.error || draft.reloadError) && (
        <p className="error" role="alert">
          {draft.reloadError || draft.error}
          {active && draft.failureSource && <FailureHelp {...draft.failureSource} error={draft.reloadError || draft.error}/> }
        </p>
      )}
      {draft.error && !draft.document && (
        <button type="button" onClick={() => void store.open(source)}>{t("general.retryLoading")}</button>
      )}
      {project && status.tone === "warning" && status.detail && (
        <p className="hint document-save-warning">{status.detail}</p>
      )}
      {draft.notice && !project && (
        <p className="success" role="status">
          {draft.notice}
        </p>
      )}
    </>
  );
  const fileActions = {
    save: draft.document && (
      <HintButton
        type="button"
        className="document-heading-icon"
        aria-label={t("general.save")}
        hint={t("general.save")}
        data-post-save-refresh={(postSaveRefresh && canSave && !actionsLocked) || undefined}
        disabled={saveBlocked}
        onClick={saveFile}
      >
        <Save size={16} aria-hidden />
      </HintButton>
    ),
    reset: draft.document && (
      <HintButton
        type="button"
        className="document-heading-icon"
        aria-label={t("general.discardChanges")}
        hint={t("general.discardChanges")}
        disabled={actionsLocked || !dirty}
        onClick={() => setResetConsent({ draft, close: false })}
      >
        <Undo2 size={16} aria-hidden />
      </HintButton>
    ),
  };
  return (
    <section
      ref={pane}
      className={[
        "editor-pane",
        project ? "project-document-pane" : "",
        personalProfile ? "personal-profile-pane" : "",
        expansion.expanded ? "project-document-expanded" : "",
      ]
        .filter(Boolean)
        .join(" ")}
      aria-label={title}
      aria-busy={draft.busy}
      style={
        editorHeight === undefined
          ? undefined
          : ({
              "--settings-editor-height": `${editorHeight}px`,
              "--settings-editor-min-height": "0px",
            } as CSSProperties)
      }
    >
      <LoadingBoundary
        pending={
          draft.busy &&
          !draft.saving &&
          !draft.deleting &&
          !draft.reloading &&
          !draft.renaming
        }
        label={t("general.loadingDocument")}
      >
        <div
          className={
            project
              ? "editor-heading project-document-heading"
              : "editor-heading"
          }
        >
          <div className="document-heading-details">
            <h3>{title}</h3>
            <p className="context-path" title={path}>
              {path}
            </p>
          </div>
          {project ? (
            <div className="document-heading-tools">
              {active && draft.document && (
                <ProjectDocumentStatus
                  status={status}
                  expanded={expansion.expanded}
                />
              )}
              {format}
              <ToolbarActions
                {...fileActions}
                assistant={active && draft.document && source.scope==="project" && <DocumentHelp key={editorKey} source={source} path={path} store={store} editor={()=>expansion.editor.current} ready={!draft.busy && mountedEditorKey === editorKey} auto={assistantCreate}/>}
                edit={renamable && (
                  <HintButton
                    type="button"
                    className="document-heading-icon"
                    aria-label={t("general.renameFile")}
                    hint={t("general.renameFile")}
                    disabled={draft.busy || !!draft.deletion}
                    onClick={() => setRenameKey(key)}
                  >
                    <Pencil size={16} aria-hidden />
                  </HintButton>
                )}
                refresh={draft.document && !draft.memoryOnly && (
                  <HintButton
                    type="button"
                    className="document-heading-icon"
                    aria-label={t("general.reloadFromDisk")}
                    aria-busy={!!draft.reloading}
                    hint={
                      draft.reloading
                        ? t("general.readingFileFromDisk")
                        : t("general.reloadFromDisk")
                    }
                    disabled={draft.busy || !!draft.deletion}
                    onClick={() =>
                      dirty ? setReloadConsent(draft) : void store.reload(source)
                    }
                  >
                    <RefreshCw size={16} aria-hidden />
                  </HintButton>
                )}
                expand={
                  <HintButton
                    type="button"
                    className="document-size-toggle document-heading-icon"
                    disabled={!draft.document}
                    style={{ visibility: draft.document ? undefined : "hidden" }}
                    aria-expanded={expansion.expanded}
                    aria-label={
                      expansion.expanded
                        ? t("general.collapseDocument")
                        : t("general.expandDocument")
                    }
                    hint={
                      expansion.expanded
                        ? t("general.collapseDocumentEsc")
                        : t("general.expandToWorkspace")
                    }
                    onClick={expansion.toggle}
                  >
                    {expansion.expanded ? (
                      <Minimize2 size={16} aria-hidden />
                    ) : (
                      <Maximize2 size={16} aria-hidden />
                    )}
                  </HintButton>
                }
                close={onClose && (
                  <CloseDocumentButton path={path} onClose={closeFile} disabled={actionsLocked} />
                )}
              />
            </div>
          ) : (
            <div className="document-heading-tools">
              {format}
              <ToolbarActions
                {...fileActions}
                close={personalProfile && draft.document && (
                  <CloseDocumentButton path={path} onClose={closeFile} disabled={actionsLocked} />
                )}
              />
            </div>
          )}
        </div>
        <p className="description">{description}</p>
        {active && renamable && renameKey === key && (
          <DocumentRenameDialog
            failureSource={{owner:source.context??source.projectId,action:path,diagnosticOperation:"file.rename"}}
            key={key}
            original={
              source.target.kind === "tool"
                ? source.target.path.split("/").pop()!
                : source.target.name
            }
            suffix={source.target.kind === "tool" ? "" : ".yml"}
            rename={(name) => store.rename(source, name)}
            onClose={() =>
              setRenameKey((current) => (current === key ? null : current))
            }
          />
        )}
        {active && reloadConsent === draft && (
          <ReloadConfirmation
            destructive
            title={t("general.reloadFileFromDisk")}
            description={t("general.unsavedEditsInWillBeReplacedByTheVersion", { path })}
            confirmLabel={t("general.loadFromDisk")}
            onCancel={() => setReloadConsent(null)}
            onConfirm={() => {
              setReloadConsent(null);
              void store.reload(source, draft);
            }}
          />
        )}
        {active && resetConsent?.draft === draft && !actionsLocked && (
          <DiscardFileDraftsDialog
            paths={[path]}
            onCancel={() => setResetConsent(null)}
            onSave={resetConsent.close ? () => void saveAndClose("confirmed") : undefined}
            onConfirm={() => {
              setResetConsent(null);
              if (resetConsent.close) {
                if (store.get(source) === draft) store.discard(source);
              } else void store.discardFileEdits(source, draft);
            }}
          />
        )}
        {project && draft.deletion && (
          <DocumentDeleteConfirmation
            deletion={draft.deletion}
            dirty={dirty}
            busy={!!draft.deleting}
            onCancel={() => store.cancelDeletion(source)}
            onConfirm={() => void store.delete(source, draft.deletion!)}
          />
        )}
        {!draft.document ? (
          source.scope === "home" ? (
            <div className="privacy-note">
              <h3>{t("general.contentsAreHidden")}</h3>
              <p className="hint">{t("general.thisFileMayContainSecretEnvironmentVariablesOpenThe")}</p>
              <div className="document-reveal-actions">
                <button
                  disabled={draft.busy}
                  onClick={() => void store.open(source)}
                >
                  {draft.busy ? t("general.reading") : t("general.openEditor")}
                </button>
              </div>
            </div>
          ) : null
        ) : (
          <>
            {!project && draft.document.exists === false && (
              <p className="hint">{t("general.thisFileDoesNotExistYetChooseSaveTo")}</p>
            )}
            <YamlEditor
              key={editorKey}
              language={dockerfile ? "dockerfile" : "yaml"}
              label={dockerfile ? "Dockerfile" : "YAML"}
              value={draft.text}
              onChange={(text) => store.edit(source, text)}
              onSave={saveFile}
              canEdit={() => !store.isPublicationLocked(source)}
              readOnly={draft.busy && !draft.reloading}
              onView={(view) => {
                expansion.editor.current = view;
                if (source.scope === "project" && window.goga?.assistant)
                  setMountedEditorKey(view ? editorKey : null);
              }}
            />
            <div className="document-editor-footer">
              {!project && <p className="hint">{saveHelp}</p>}
              {(!project || deleteButton) && <div className="savebar">
                {!project && (
                  <span className={dirty ? "draft-status" : "saved-status"}>
                    {dirty ? t("general.unsavedDraft") : t("general.noChanges")}
                  </span>
                )}
                {!personalProfile && <div className="document-save-actions">
                  {deleteButton}
                  {!project && (
                    <button
                      disabled={draft.busy}
                      onClick={() => store.discard(source)}
                    >
                      {t("general.hideWithoutSaving")}
                    </button>
                  )}
                </div>}
              </div>}
              {feedback}
            </div>
          </>
        )}
        {!draft.document && feedback}
      </LoadingBoundary>
    </section>
  );
}
export function SettingsTabs({
  label,
  tabs,
  current,
  onChange,
  onIntent,
  disabled = false,
  workspace = false,
}: {
  label: string;
  tabs: readonly (readonly [string, string])[];
  current: string;
  onChange: (tab: string) => void;
  onIntent?: (tab: string) => void;
  disabled?: boolean;
  workspace?: boolean;
}) {
  return (
    <nav data-settings-tabs="" className={workspace ? "workspace-section-tabs" : "section-tabs"} aria-label={label}>
      {tabs.map(([id, title]) => {
        const selected = current === id;
        const button = (
          <button
            key={id}
            type="button"
            disabled={disabled}
            aria-current={selected ? "page" : undefined}
            className={workspace ? "workspace-tab-select" : selected ? "selected" : ""}
            onPointerEnter={() => onIntent?.(id)}
            onFocus={() => onIntent?.(id)}
            onClick={() => onChange(id)}
          >
            {title}
          </button>
        );
        return workspace ? (
          <span key={id} className="workspace-tab" data-selected={selected}>{button}</span>
        ) : button;
      })}
    </nav>
  );
}
