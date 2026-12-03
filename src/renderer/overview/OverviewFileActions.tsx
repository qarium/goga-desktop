import { FailureHelp } from "../assistant/FailureHelp";
import { t as msg } from "../../shared/i18n";
import { useLocale } from "../useLocale";
import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import type { DesktopAPI } from "../../shared/bridge";
import type { DesktopDiagnosticOperation } from "../../shared/desktop-diagnostics";
import type { FailureSource } from "../assistant/failure-evidence";
import type { ScopeRef } from "../../shared/context";
import { PasteConflictDialog } from "./PasteConflictDialog";
import type {
  OverviewPastePreview,
  OverviewPasteDecision,
  OverviewFileActionPreview,
} from "../../shared/project-overview";
import type { OverviewStore } from "./store";
import type { FileTreeMenu } from "./FileTree";
import { useViewActive } from "../RetainedViews";
import { preparationErrorMessage } from "../preparation-error";
import { readWithSignal } from "../read-request";
const parent = (p: string) =>
  p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
const inside = (p: string, root: string) =>
  p === root || p.startsWith(root + "/");
class FileActionNotReady extends Error {}

class FileActionOutcomeError extends Error {
  constructor(message: string, readonly diagnosticRef?: string) { super(message); }
}

export interface OverviewPasteActivity {
  owner: string;
  destination: string;
  phase: "preparing" | "copying" | "refreshing";
}
interface PasteActivityOperation {
  owner: string;
  destination: string;
  generation: number;
}
export function OverviewFileActions({
  api,
  scope,
  store,
  menu,
  onCloseMenu,
  onCreate,
  onNavigate,
  onBusy,
  onPasteActivity,
  onApplied,
  filePaneRef,
  filePaneVisible = true,
  treeScope = "",
  selectedPaths = [],
}: {
  filePaneRef?: RefObject<HTMLElement | null>;
  filePaneVisible?: boolean;
  treeScope?: string;
  selectedPaths?: string[];
  api: DesktopAPI;
  scope: ScopeRef;
  workspacePath?: string;
  store: OverviewStore;
  menu: FileTreeMenu | null;
  onCloseMenu: () => void;
  onCreate: (kind: "file" | "directory", parent: string) => void;
  onNavigate: (p: string) => void;
  onBusy: (busy: boolean) => void;
  onPasteActivity?: (activity: OverviewPasteActivity | null) => void;
  onApplied?: (
    kind: "rename" | "trash",
    paths: string[],
    destination?: string,
  ) => void;
}) {
  useLocale();
  const active = useViewActive(),
    key = JSON.stringify(scope);
  const activityCallback = useRef(onPasteActivity),
    activityOperation = useRef<PasteActivityOperation | null>(null),
    currentView = useRef({ key, active });
  activityCallback.current = onPasteActivity;
  currentView.current = { key, active };
  const clearPasteActivity = (operation?: PasteActivityOperation) => {
    if (
      activityOperation.current &&
      (!operation || activityOperation.current === operation)
    ) {
      activityOperation.current = null;
      activityCallback.current?.(null);
    }
  };
  const reportPasteActivity = (
    operation: PasteActivityOperation,
    phase: OverviewPasteActivity["phase"],
  ) => {
    if (
      operation.generation !== generation.current ||
      operation.owner !== currentView.current.key ||
      !currentView.current.active
    )
      return;
    activityOperation.current = operation;
    activityCallback.current?.({
      owner: operation.owner,
      destination: operation.destination,
      phase,
    });
  };
  const previewRead = useRef(new AbortController());
  const generation = useRef(0),
    menuRef = useRef<HTMLDivElement>(null),
    dialogRef = useRef<HTMLElement>(null),
    running = useRef(false);
  const [preview, setPreview] = useState<OverviewFileActionPreview | null>(
      null,
    ),
    [rename, setRename] = useState<string | null>(null),
    [name, setName] = useState(""),
    [busy, setBusy] = useState(false),
    [error, setError] = useState<{ text: string; source?: FailureSource } | null>(null),
    [dialogSuspended, setDialogSuspended] = useState(false);
  const [pastePreview, setPastePreview] = useState<{
    preview: OverviewPastePreview;
    owner: ScopeRef;
    store: OverviewStore;
    generation: number;
    activity: PasteActivityOperation;
  } | null>(null);
  const [point, setPoint] = useState({ x: 0, y: 0 });
  useEffect(() => {
    generation.current++;
    clearPasteActivity();
    previewRead.current.abort();
    previewRead.current = new AbortController();
    setPreview(null);
    setRename(null);
    setPastePreview(null);
    setDialogSuspended(false);
    setError(null);
    onCloseMenu();
  }, [key, active]);
  useEffect(
    () => () => {
      generation.current++;
      clearPasteActivity();
      previewRead.current.abort();
    },
    [],
  );
  const prepare = (
    request: Parameters<DesktopAPI["prepareOverviewFileAction"]>[1],
  ) =>
    api === window.goga
      ? readWithSignal(
          previewRead.current.signal,
          "prepareOverviewFileAction",
          scope,
          request,
        )
      : api.prepareOverviewFileAction(scope, request);
  useEffect(() => {
    onBusy(busy);
    return () => onBusy(false);
  }, [busy, onBusy]);
  useLayoutEffect(() => {
    if (!menu) return;
    const box = menuRef.current?.getBoundingClientRect();
    setPoint({
      x: Math.max(
        8,
        Math.min(menu.x, window.innerWidth - (box?.width || 245) - 8),
      ),
      y: Math.max(
        8,
        Math.min(menu.y, window.innerHeight - (box?.height || 300) - 8),
      ),
    });
    menuRef.current
      ?.querySelector<HTMLButtonElement>("button:not(:disabled)")
      ?.focus();
  }, [menu]);
  useEffect(() => {
    if (!menu) return;
    const close = (event: PointerEvent) => {
      if (!menuRef.current?.contains(event.target as Node)) onCloseMenu();
    };
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [menu, onCloseMenu]);
  useEffect(() => {
    if (preview || rename)
      dialogRef.current?.querySelector<HTMLElement>("input,button")?.focus();
  }, [preview, rename]);
  const guarded = async (
    action: () => Promise<void>,
    diagnosticOperation?: DesktopDiagnosticOperation,
    owner = scope,
  ) => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setError(null);
    const id = generation.current;
    const capturedOwner = structuredClone(owner);
    try {
      await action();
    } catch (e) {
      if (id === generation.current) setError({
        text: preparationErrorMessage(e),
        source: !(e instanceof FileActionNotReady) ? {
          owner: capturedOwner, occurrenceId: crypto.randomUUID(),
          ...(e instanceof FileActionOutcomeError ? { diagnosticRef: e.diagnosticRef } : { diagnosticOperation }),
          action: msg("overview.fileActions"),
        } : undefined,
      });
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  const ready = (paths: string[]) => {
    const s = store.getSnapshot();
    if (
      s.order.some(
        (p) => paths.some((root) => inside(p, root)) && s.files[p].busy,
      )
    )
      throw new FileActionNotReady(
        msg("overview.waitForTheSelectedFilesToFinishSavingOrRefreshing"),
      );
  };
  const execute = async (ticket: OverviewFileActionPreview) => {
    ready(ticket.paths);
    const release = store.beginEditorMutation(scope, [
      ...ticket.paths, ...(ticket.destination ? [ticket.destination] : []),
    ]);
    if (!release) throw new FileActionNotReady(msg("assistant.stale"));
    try {
      const result = await api.executeOverviewFileAction(ticket.token);
      setPreview(null);
      setRename(null);
      if (result.completedPaths.length) {
        await store.applyFileAction(
          ticket.kind,
          result.completedPaths,
          ticket.destination,
        );
        onApplied?.(ticket.kind, result.completedPaths, ticket.destination);
      }
      setPreview(null);
      setRename(null);
      if (result.status !== "done")
        throw new FileActionOutcomeError(
          result.message ||
            msg("overview.theOperationWasOnlyPartiallyCompletedRefreshTheTreeAnd"),
          result.diagnosticRef,
        );
    } finally {
      release();
    }
  };
  const trash = () => {
    const paths = [...(menu?.paths ?? [])];
    onCloseMenu();
    const id = generation.current;
    void guarded(async () => {
      ready(paths);
      const ticket = await prepare({
        kind: "trash",
        paths,
      });
      if (id === generation.current) setPreview(ticket);
    }, "file.trash");
  };
  const submitRename = () => {
    if (!rename) return;
    const source = rename,
      id = generation.current;
    if (
      !name.trim() ||
      /[\\/\x00-\x1f]/.test(name) ||
      name === "." ||
      name === ".."
    ) {
      setError({ text: msg("overview.enterANameWithoutAPath") });
      return;
    }
    const destination = (parent(source) ? parent(source) + "/" : "") + name;
    void guarded(async () => {
      ready([source]);
      if (store.getSnapshot().order.some((p) => inside(p, destination)))
        throw new FileActionNotReady(
          msg("overview.aTabWithThisNameIsAlreadyOpenSaveA"),
        );
      const ticket = await prepare({
        kind: "rename",
        path: source,
        destination,
      });
      if (id === generation.current) await execute(ticket);
    }, "file.rename");
  };
  const pasteTarget = (
    paths: string[],
    fallback: string,
    entry?: FileTreeMenu["entry"],
  ) => {
    if (paths.length !== 1) return fallback;
    const selected =
      entry ??
      Object.values(store.getSnapshot().directories)
        .flatMap((d) => d.entries)
        .find((e) => e.path === paths[0]);
    return selected?.kind === "directory" || paths[0] === fallback
      ? paths[0]
      : parent(paths[0]);
  };
  const copyEntries = (paths: string[]) => {
    if (!paths.length) return;
    const owner = structuredClone(scope),
      captured = [...paths];
    void guarded(async () => {
      await api.copyOverviewEntries(owner, captured);
    }, "file.copy", owner);
  };
  const blockedPasteTarget = (path: string) => {
    const state = store.getSnapshot();
    return state.order.some(
      (p) =>
        inside(p, path) &&
        (state.files[p].busy ||
          state.files[p].text !== state.files[p].document.text),
    );
  };
  const executePaste = async (
    pending: NonNullable<typeof pastePreview>,
    decisions: OverviewPasteDecision[],
  ) => {
    // A confirmation belongs to its prepared owner, never the currently selected tab.
    if (pending.generation !== generation.current) return;
    const replacements = decisions
      .filter((d) => d.action === "replace")
      .map((d) => d.path);
    if (replacements.some(blockedPasteTarget))
      throw new FileActionNotReady(
        msg("overview.theFileHasUnsavedChangesOrIsBeingSavedThe"),
      );
    const release = pending.store.beginEditorMutation(pending.owner, [pending.activity.destination]);
    if (!release) throw new FileActionNotReady(msg("assistant.stale"));
    try {
      reportPasteActivity(pending.activity, "copying");
      let result;
      try {
        result = await api.executeOverviewPaste(
          pending.preview.token,
          decisions,
        );
      } catch (error) {
        reportPasteActivity(pending.activity, "refreshing");
        await pending.store.applyPaste([], pending.owner);
        throw error;
      }
      reportPasteActivity(pending.activity, "refreshing");
      await pending.store.applyPaste(result.touchedPaths, pending.owner);
      if (result.status !== "done") throw Error(result.message);
    } finally {
      release();
      clearPasteActivity(pending.activity);
    }
  };
  const pasteEntries = (destination: string) => {
    const owner = structuredClone(scope),
      targetStore = store,
      id = generation.current;
    const activity = {
      owner: JSON.stringify(owner),
      destination,
      generation: id,
    };
    void guarded(async () => {
      reportPasteActivity(activity, "preparing");
      try {
        const preview = await api.prepareOverviewPaste(owner, destination);
        if (id !== generation.current) return;
        const pending = {
          preview,
          owner,
          store: targetStore,
          generation: id,
          activity,
        };
        if (preview.conflicts.length) setPastePreview(pending);
        else await executePaste(pending, []);
      } finally {
        clearPasteActivity(activity);
      }
    }, "file.copy", owner);
  };
  useEffect(() => {
    const pane = filePaneRef?.current;
    if (!pane || !active || !filePaneVisible) return;
    const eligible = (event: Event) => {
      const target = event.target;
      return (
        !preview &&
        !rename &&
        !pastePreview &&
        !running.current &&
        pane.isConnected &&
        target instanceof HTMLElement &&
        pane.contains(target) &&
        !target.closest(
          'input,textarea,[contenteditable="true"],[role="dialog"]',
        ) &&
        !!document.activeElement &&
        pane.contains(document.activeElement) &&
        !pane.closest("[hidden],[inert]")
      );
    };
    const copy = (event: Event) => {
      if (!eligible(event) || !selectedPaths.length) return;
      event.preventDefault();
      event.stopPropagation();
      copyEntries(selectedPaths);
    };
    const paste = (event: Event) => {
      if (!eligible(event)) return;
      event.preventDefault();
      event.stopPropagation();
      pasteEntries(pasteTarget(selectedPaths, treeScope));
    };
    const key = (event: KeyboardEvent) => {
      if (event.altKey || event.shiftKey || !(event.ctrlKey || event.metaKey))
        return;
      if (event.key.toLowerCase() === "c") copy(event);
      if (event.key.toLowerCase() === "v") paste(event);
    };
    pane.addEventListener("keydown", key, true);
    pane.addEventListener("copy", copy, true);
    pane.addEventListener("paste", paste, true);
    return () => {
      pane.removeEventListener("keydown", key, true);
      pane.removeEventListener("copy", copy, true);
      pane.removeEventListener("paste", paste, true);
    };
  }, [
    active,
    key,
    filePaneRef,
    filePaneVisible,
    treeScope,
    selectedPaths.join("\0"),
    store,
    api,
    preview,
    rename,
    pastePreview,
  ]);
  const selected = menu?.paths ?? [],
    one = selected.length === 1,
    entry = menu?.entry;
  const dirty = preview
    ? store
        .getSnapshot()
        .order.filter(
          (p) =>
            preview.paths.some((root) => inside(p, root)) &&
            store.getSnapshot().files[p].text !==
              store.getSnapshot().files[p].document.text,
        )
    : [];
  const run = (fn: () => void) => {
    onCloseMenu();
    setError(null);
    fn();
  };
  const items = menu
    ? [
        ...(selected.length && entry?.kind !== "unsupported"
          ? [{ label: msg("overview.copy"), action: () => copyEntries(selected) }]
          : []),
        {
          label: msg("overview.paste"),
          action: () =>
            pasteEntries(
              pasteTarget(
                selected,
                selected.length === 1 ? menu.parent : treeScope,
                entry,
              ),
            ),
        },
        ...(selected.length <= 1
          ? [
              {
                label: msg("overview.createFile"),
                action: () =>
                  onCreate(
                    "file",
                    entry?.kind === "directory" ? entry.path : menu.parent,
                  ),
              },
              {
                label: msg("overview.createFolder"),
                action: () =>
                  onCreate(
                    "directory",
                    entry?.kind === "directory" ? entry.path : menu.parent,
                  ),
              },
            ]
          : []),
        ...(one && entry?.kind === "directory"
          ? [
              {
                label: msg("overview.showOnGraph2"),
                action: () => onNavigate(entry.path),
              },
            ]
          : []),
        {
          label: msg("overview.refresh"),
          action: () =>
            void guarded(async () => {
              await store.refreshAll();
            }, "overview.read"),
        },
        ...(one && entry?.kind !== "unsupported"
          ? [
              {
                label: msg("overview.rename"),
                action: () => {
                  setRename(selected[0]);
                  setName(selected[0].split("/").at(-1)!);
                },
              },
            ]
          : []),
        ...(selected.length
          ? [
              {
                label:
                  selected.length > 1
                    ? msg("overview.copyFullPaths")
                    : msg("overview.copyFullPath"),
                action: () =>
                  void guarded(async () => {
                    await api.copyOverviewPaths(
                      structuredClone(scope),
                      [...selected],
                      true,
                    );
                  }, "workspace.path.copy"),
              },
              {
                label:
                  selected.length > 1
                    ? msg("overview.copyRelativePaths")
                    : msg("overview.copyRelativePath"),
                action: () =>
                  void guarded(async () => {
                    await api.copyOverviewPaths(
                      structuredClone(scope),
                      [...selected],
                      false,
                    );
                  }, "workspace.path.copy"),
              },
            ]
          : []),
        ...(one
          ? [
              {
                label: msg("overview.showInFinder"),
                action: () =>
                  void guarded(async () => {
                    await api.revealOverviewEntry(scope, selected[0]);
                  }),
              },
            ]
          : []),
      ]
    : [];
  return (
    <>
      {pastePreview && active && (
        <PasteConflictDialog
          key={pastePreview.preview.token}
          conflicts={pastePreview.preview.conflicts}
          blocked={blockedPasteTarget}
          onCancel={() => setPastePreview(null)}
          onConfirm={(decisions) => {
            const pending = pastePreview;
            setPastePreview(null);
            void guarded(() => executePaste(pending, decisions), "file.copy", pending.owner);
          }}
        />
      )}
      {menu &&
        active &&
        createPortal(
          <div
            ref={menuRef}
            role="menu"
            aria-label={msg("overview.fileActions")}
            className="ov-file-menu"
            style={{ left: point.x, top: point.y }}
            onKeyDown={(e) => {
              if (e.key === "Escape") {
                e.stopPropagation();
                e.preventDefault();
                onCloseMenu();
              }
              if (["ArrowDown", "ArrowUp", "Home", "End"].includes(e.key)) {
                e.preventDefault();
                const all = [
                    ...e.currentTarget.querySelectorAll<HTMLButtonElement>(
                      "button:not(:disabled)",
                    ),
                  ],
                  i = all.indexOf(document.activeElement as HTMLButtonElement);
                all[
                  e.key === "Home"
                    ? 0
                    : e.key === "End"
                      ? all.length - 1
                      : (i + (e.key === "ArrowDown" ? 1 : -1) + all.length) %
                        all.length
                ]?.focus();
              }
            }}
          >
            {items.map((item) => (
              <button
                key={item.label}
                role="menuitem"
                disabled={busy}
                onClick={() => run(item.action)}
              >
                {item.label}
              </button>
            ))}
            {!!selected.length && entry?.kind !== "unsupported" && (
              <button
                role="menuitem"
                className="ov-danger-text"
                disabled={busy}
                onClick={trash}
              >{msg("overview.moveToTrash")}{selected.length > 1 ? ` (${selected.length})` : ""}
              </button>
            )}
          </div>,
          document.body,
        )}
      {error && !preview && !rename && (
        <p className="ov-file-action-error ov-notice" role="alert">
          {error.text}{error.source && <FailureHelp {...error.source} error={error.text}/>}
          <button onClick={() => setError(null)}>{msg("overview.close")}</button>
        </p>
      )}
      {(preview || rename) &&
        active &&
        createPortal(
          <div className="ov-modal-backdrop" style={dialogSuspended ? { display: "none" } : undefined}>
            <section
              ref={dialogRef}
              role="dialog"
              aria-modal="true"
              aria-label={preview ? msg("overview.moveToTrash2") : msg("overview.rename")}
              className="ov-modal"
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  e.stopPropagation();
                  if (!busy) {
                    setPreview(null);
                    setRename(null);
                    setError(null);
                  }
                }
                if (e.key === "Tab") {
                  const all = [
                    ...e.currentTarget.querySelectorAll<HTMLElement>(
                      "button:not(:disabled),input:not(:disabled)",
                    ),
                  ];
                  if (all.length) {
                    const i = all.indexOf(
                      document.activeElement as HTMLElement,
                    );
                    if (e.shiftKey && i === 0) {
                      e.preventDefault();
                      all.at(-1)?.focus();
                    } else if (!e.shiftKey && i === all.length - 1) {
                      e.preventDefault();
                      all[0].focus();
                    }
                  }
                }
              }}
            >
              <header>
                <h2>{preview ? msg("overview.moveToTrash2") : msg("overview.rename")}</h2>
              </header>
              {preview ? (
                <>
                  <p>{msg("overview.theSelectedFilesAndFoldersWillBeMovedToThe")}</p>
                  <ul className="ov-action-paths">
                    {preview.paths.map((p) => (
                      <li key={p}>{p}</li>
                    ))}
                  </ul>
                  {dirty.length > 0 && (
                    <p className="ov-hint">{msg("overview.unsavedTextWillStayInTheOpenTabsYouCan")}</p>
                  )}
                </>
              ) : (
                <>
                  <p className="ov-hint">{rename}</p>
                  <label>{msg("overview.newName")}<input
                      aria-label={msg("overview.newName")}
                      value={name}
                      disabled={busy}
                      onChange={(e) => setName(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") submitRename();
                      }}
                    />
                  </label>
                  <p className="ov-hint">{msg("overview.openDraftsWillBeKeptExistingFilesAndFoldersWill")}</p>
                </>
              )}
              {error && (
                <p className="ov-notice" role="alert">
                  {error.text}{error.source && <FailureHelp {...error.source} error={error.text}
                    suspend={() => setDialogSuspended(true)} resume={() => setDialogSuspended(false)}/>}
                </p>
              )}
              <footer>
                <button
                  disabled={busy}
                  onClick={() => {
                    setPreview(null);
                    setRename(null);
                    setError(null);
                  }}
                >{msg("overview.cancel")}</button>
                <button
                  className={preview ? "danger" : "primary"}
                  disabled={busy}
                  onClick={() =>
                    preview
                      ? void guarded(() => execute(preview), "file.trash")
                      : submitRename()
                  }
                >
                  {busy
                    ? msg("overview.working")
                    : preview
                      ? msg("overview.moveToTrash")
                      : msg("overview.rename")}
                </button>
              </footer>
            </section>
          </div>,
          document.body,
        )}
    </>
  );
}
