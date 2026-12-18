import {
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import {
  Maximize2,
  Minimize2,
  FileCode2,
  LockKeyhole,
  Undo2,
} from "lucide-react";
import { t } from "../../shared/i18n";
import { HintButton } from "../ActionHint";
import { LoadingState } from "../LoadingBoundary";
import { CloseDocumentButton } from "../CloseDocumentButton";
import { useViewActive } from "../RetainedViews";
import { YamlEditor } from "../YamlEditor";
import {
  kindLabel,
  displayPath,
  kinds,
  sourceId,
  type DocumentKind,
  type ProcessesSession,
} from "./ProcessesWorkspaceModel";
import type { EditorView } from "@codemirror/view";
import type { SettingsDocuments } from "../settings-documents";
import {
  ProcessDocumentActions,
  ProcessDocumentSave,
} from "./ProcessesWorkspaceActions";
import type { BoundDocument } from "./ProcessesWorkspaceSource";

export function ProcessesYaml({
  docs,
  edit,
  toolbarSlot,
  saveDisabled,
  onDiscard,
  canDiscard,
  copyPipeline,
  session,
  focus,
  groupedKinds,
  store,
  onChanged,
  onClose,
}: {
  docs: Record<DocumentKind, BoundDocument>;
  edit: (k: DocumentKind, value: string) => void;
  toolbarSlot: HTMLElement | null;
  saveDisabled: boolean;
  onDiscard: (k: DocumentKind) => void;
  canDiscard: (k: DocumentKind) => boolean;
  copyPipeline?: ReactNode;
  session: ProcessesSession;
  focus?: { kind: DocumentKind; seq: number };
  groupedKinds: DocumentKind[];
  store: SettingsDocuments;
  onChanged: (kind: DocumentKind, name?: string) => void;
  onClose: (kind: DocumentKind, onClosed: () => void) => void;
}) {
  const active = useViewActive();
  const [allExpanded, setAllExpanded] = useState(false);
  const [solo, setSolo] = useState<string | null>(null);
  const root = useRef<HTMLElement>(null);
  const expandAll = useRef<HTMLButtonElement>(null);
  const expandPane = useRef<
    Partial<Record<DocumentKind, HTMLButtonElement | null>>
  >({});
  const editors = useRef<Partial<Record<DocumentKind, EditorView | null>>>({});
  const saveActions = useRef<Partial<Record<DocumentKind, (() => void) | null>>>({});
  const open = kinds.filter((k) => docs[k].file);
  const id = (k: DocumentKind) => sourceId(docs[k].file!) + k;
  const single = open.find((k) => id(k) === solo);
  const visible = single ? [single] : open;
  const expanded = active && (allExpanded || !!single);
  const allLabel = t(
    allExpanded && !single
      ? "processesWorkspace.restore"
      : "processesWorkspace.expandAll",
  );
  // Expanding a document is not a selection: neither navigation nor a change of
  // source should accidentally maximize the next document in the same column.
  useEffect(() => {
    if (!active || !open.length) setAllExpanded(false);
    if (!active || !single) setSolo(null);
  }, [active, open.length, single]);
  useEffect(() => {
    if (!expanded) return;
    const workspace = root.current?.closest(".pw-workspace");
    const key = (e: KeyboardEvent) => {
      if (
        e.key !== "Escape" ||
        e.isComposing ||
        e.defaultPrevented ||
        (e.target !== document &&
          e.target !== document.body &&
          (!(e.target instanceof Element) ||
            !workspace?.contains(e.target) ||
            e.target.closest("dialog,[role='dialog']"))) ||
        document.querySelector("dialog[open]")
      )
        return;
      e.preventDefault();
      e.stopPropagation();
      if (single) {
        setSolo(null);
        expandPane.current[single]?.focus();
      } else {
        setAllExpanded(false);
        expandAll.current?.focus();
      }
    };
    document.addEventListener("keydown", key, true);
    return () => {
      document.removeEventListener("keydown", key, true);
    };
  }, [expanded, single]);
  const focusFile = focus && docs[focus.kind].file ? id(focus.kind) : null;
  const pendingFocus = useRef<DocumentKind | null>(null);
  useEffect(() => {
    // A source link is a one-shot request, not a permanent reason to reopen
    // a file the user later closed. New requests carry a new focus object.
    if (!active || !focus || !focusFile || focus === session.lastYamlFocus)
      return;
    session.lastYamlFocus = focus;
    pendingFocus.current = focus.kind;
    setSolo((prev) => (prev === focusFile ? prev : null));
  }, [active, focus, focusFile, session]);
  useEffect(() => {
    const k = pendingFocus.current;
    if (active && k && editors.current[k]) {
      editors.current[k].focus();
      pendingFocus.current = null;
    }
  });
  return (
    <section
      ref={root}
      aria-label={t("processesWorkspace.yamlWorkspace")}
      className="pw-yaml"
      data-expanded={expanded || undefined}
    >
      {/* The YAML view owns expansion and focus; the section toolbar stays in place. */}
      {toolbarSlot && createPortal(
        <HintButton
          ref={expandAll}
          className="wv-toolbar-icon"
          type="button"
          disabled={!open.length}
          aria-label={allLabel}
          hint={allLabel}
          aria-expanded={allExpanded && !single}
          onClick={() => {
            setAllExpanded(!!single || !allExpanded);
            setSolo(null);
          }}
        >
          {allExpanded && !single ? (
            <Minimize2 size={16} aria-hidden />
          ) : (
            <Maximize2 size={16} aria-hidden />
          )}
        </HintButton>,
        toolbarSlot,
      )}
      <div
        className="pw-yaml-grid"
        style={
          { "--pw-panes": Math.max(1, visible.length) } as React.CSSProperties
        }
      >
        {visible.map((kind) => {
          const d = docs[kind],
            file = d.file!,
            key = id(kind),
            paneLabel = t(
              single === kind
                ? "general.collapseDocument"
                : "general.expandDocument",
            );
          if (!session.editors.has(key)) session.editors.set(key, {});
          return (
            <section
              key={key}
              data-document={kind}
              className="pw-source"
              aria-label={kindLabel(kind)}
            >
              <header>
                <div>
                  <b>
                    <FileCode2 size={15} /> {kindLabel(kind)}
                  </b>
                  <code title={displayPath(file)}>{displayPath(file)}</code>
                </div>
                <span className="pw-source-tools">
                  <ProcessDocumentActions
                    doc={d}
                    store={store}
                    grouped={groupedKinds.includes(kind)}
                    editor={() => editors.current[kind] ?? null}
                    onChanged={(name) => onChanged(kind, name)}
                    save={
                      <ProcessDocumentSave
                        doc={d}
                        store={store}
                        grouped={groupedKinds.includes(kind)}
                        disabled={saveDisabled}
                        saveRef={(save) => { saveActions.current[kind] = save; }}
                      />
                    }
                    reset={
                      <HintButton
                        type="button"
                        className="document-heading-icon"
                        aria-label={t("processesWorkspace.discardFile", { path: displayPath(file) })}
                        hint={groupedKinds.includes(kind) ? t("processesWorkspace.discardLinked")
                          : t("processesWorkspace.discardFile", { path: displayPath(file) })}
                        disabled={!canDiscard(kind)}
                        onClick={() => onDiscard(kind)}
                      >
                        <Undo2 size={16} aria-hidden />
                      </HintButton>
                    }
                    copy={kind === "pipeline" && copyPipeline}
                    expand={
                      <HintButton
                        type="button"
                        className="document-heading-icon"
                        aria-label={paneLabel}
                        hint={
                          single === kind
                            ? t("general.collapseDocumentEsc")
                            : t("general.expandToWorkspace")
                        }
                        aria-expanded={single === kind}
                        ref={(button) => {
                          expandPane.current[kind] = button;
                        }}
                        onClick={() => setSolo(single === kind ? null : key)}
                      >
                        {single === kind ? (
                          <Minimize2 size={16} aria-hidden />
                        ) : (
                          <Maximize2 size={16} aria-hidden />
                        )}
                      </HintButton>
                    }
                    close={
                      <CloseDocumentButton
                        path={displayPath(file)}
                        disabled={!active || !!d.entry?.busy || !!d.entry?.deletion}
                        onClose={() => onClose(kind, () => {
                          pendingFocus.current = null;
                          setAllExpanded(false);
                          setSolo(null);
                        })}
                      />
                    }
                  />
                </span>
              </header>
              {d.value ? (
                <YamlEditor
                  onView={(view) => {
                    editors.current[kind] = view;
                  }}
                  value={d.value.text}
                  label={kindLabel(kind) + ": " + file.path}
                  readOnly={d.value.readOnly}
                  preserveSelectionOnReload
                  canEdit={d.canEdit}
                  memory={session.editors.get(key)}
                  onChange={(v) => edit(kind, v)}
                  onSave={() => saveActions.current[kind]?.()}
                />
              ) : d.error ? (
                <p className="pw-message error" role="alert">{d.error}</p>
              ) : (
                <LoadingState label={t("processesWorkspace.loading")} />
              )}
              {d.error && d.value && (
                <p className="error" role="alert">
                  {d.error}
                </p>
              )}
              {d.conflict && (
                <details className="pw-conflict">
                  <summary>{t("processesWorkspace.externalChange")}</summary>
                  <p>{t("processesWorkspace.diskVsDraft")}</p>
                  <pre>
                    {d.disk?.exists
                      ? d.disk.text
                      : t("processesWorkspace.missing")}
                  </pre>
                  <div>
                    <button
                      type="button"
                      disabled={!d.disk?.exists || d.entry?.memoryOnly}
                      onClick={() => void d.reload(false)}
                    >
                      {t("processesWorkspace.useDisk")}
                    </button>
                    <button
                      type="button"
                      disabled={!d.disk?.exists || d.entry?.memoryOnly}
                      onClick={() => void d.reload(true)}
                    >
                      {t("processesWorkspace.keepDraft")}
                    </button>
                  </div>
                </details>
              )}
              <footer>
                <small>
                  {d.value
                    ? t("processesWorkspace.lines", {
                        lines: d.value.text.split("\n").length,
                      })
                    : "—"}
                </small>
                <small>
                  {d.value?.readOnly ? (
                    <LockKeyhole
                      size={14}
                      aria-label={t("processesWorkspace.readOnly")}
                    />
                  ) : d.dirty ? (
                    t("processesWorkspace.unsaved")
                  ) : d.value ? (
                    t("workspace.saved")
                  ) : null}
                </small>
              </footer>
            </section>
          );
        })}
      </div>
    </section>
  );
}
