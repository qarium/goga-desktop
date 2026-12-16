import { ToolbarActions } from "./ToolbarActions";
import { ReaderHelp } from "./assistant/ReaderHelp";
import { HintButton } from "./ActionHint";
import { FailureHelp } from "./assistant/FailureHelp";
import { t as msg } from "../shared/i18n";
import { useLocale } from "./useLocale";
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  ChevronDown,
  ChevronRight,
  ChevronsDownUp,
  ChevronsUpDown,
  FileText,
  Info,
  Folder,
  FolderOpen,
  RefreshCw,
  Search,
  X,
} from "lucide-react";
import type { Project } from "../shared/types";
import type { TopicContextRef } from "../shared/worktrees";
import type {
  SpecificationCatalog,
  SpecificationDocument,
} from "../shared/project-specifications";
import { readTimeoutMessage } from "../shared/read-deadlines";
import { contextRef } from "./topic-context";
import { useReadScope } from "./read-request";
import { useViewActive } from "./RetainedViews";
import { preparationErrorMessage } from "./preparation-error";
import { HistoryMarkdown } from "./HistoryMarkdown";
import { HistoryDocument } from "./HistoryDocument";
import { HistoryViewport } from "./HistoryViewport";
import { LoadingBoundary } from "./LoadingBoundary";
import {
  buildTree,
  visibleRows,
  searchFiles,
  parents,
  type SpecificationNode,
} from "./project-specifications-tree";
import {
  createSpecificationsState,
  specificationOwnerKey,
  type SpecificationsStateStore,
  type SpecificationViewState,
} from "./project-specifications-state";
import "./ProjectHistory.css";
import "./ProjectSpecifications.css";

type ReadState<T> = {
  key: string;
  authority: string;
  pending: boolean;
  value?: T;
  error?: string;
  generation: number;
};
const initialRead = <T,>(): ReadState<T> => ({
  key: "",
  authority: "",
  pending: false,
  generation: 0,
});
function readError(error: unknown): string {
  const message = preparationErrorMessage(error).replace(
    /^Error invoking remote method 'goga:(?:list-project-specifications|read-project-specification)': (?:Error: )?/,
    "",
  );
  return message === readTimeoutMessage(30000)
    ? msg("project.readingUsagesTimedOutAfter30SecondsTryAgain")
    : message;
}

export function ProjectSpecifications({
  project,
  owner,
  refreshRevision = 0,
  stateStore,
}: {
  project: Project;
  owner?: TopicContextRef;
  refreshRevision?: number;
  stateStore?: SpecificationsStateStore;
}) {
  const locale = useLocale();
  const active = useViewActive();
  const scope = owner ? contextRef(owner) : project.id;
  const ownerKey = specificationOwnerKey(scope);
  const authority = JSON.stringify([ownerKey, owner?.revision ?? ""]);
  const [ownStore] = useState(createSpecificationsState);
  const store = stateStore ?? ownStore;
  const [local, setLocal] = useState(() => ({
    key: ownerKey,
    value: store.get(scope),
  }));
  const view = local.key === ownerKey ? local.value : store.get(scope);
  const update = (
    change: (value: SpecificationViewState) => SpecificationViewState,
  ) => {
    const next = change(store.get(scope));
    store.set(scope, next);
    setLocal({ key: ownerKey, value: next });
  };
  const [attempt, setAttempt] = useState(0),
    [documentAttempt, setDocumentAttempt] = useState(0),
    [linkError, setLinkError] = useState("");
  const [catalogState, setCatalog] =
    useState<ReadState<SpecificationCatalog>>(initialRead);
  const [documentState, setDocument] =
    useState<ReadState<SpecificationDocument>>(initialRead);
  const generation = useRef(0);
  const catalogKey = JSON.stringify([
    authority,
    refreshRevision,
    attempt,
    active,
  ]);
  const readCatalog = useReadScope(catalogKey);
  useEffect(() => {
    if (!active) return;
    let current = true;
    const nextGeneration = ++generation.current;
    setCatalog((previous) => ({
      key: catalogKey,
      authority,
      pending: true,
      generation: nextGeneration,
      value: previous.authority === authority ? previous.value : undefined,
    }));
    readCatalog("listProjectSpecifications", scope).then(
      (value) => {
        if (!current) return;
        setCatalog({
          key: catalogKey,
          authority,
          pending: false,
          value,
          generation: nextGeneration,
        });
        if (!store.get(scope).initialized) {
          update((state) => ({
            ...state,
            initialized: true,
            selected: value.paths.includes("README.md") ? "README.md" : null,
            expanded: new Set(),
          }));
        }
      },
      (error) => {
        if (current)
          setCatalog((previous) => ({
            ...previous,
            key: catalogKey,
            authority,
            pending: false,
            error: readError(error),
          }));
      },
    );
    return () => {
      current = false;
    };
  }, [catalogKey, readCatalog, active]);
  const catalog =
    catalogState.authority === authority ? catalogState.value : undefined;
  const catalogPending =
    active && (catalogState.key !== catalogKey || catalogState.pending);
  const catalogError =
    catalogState.key === catalogKey ? catalogState.error : undefined;
  const catalogReady = active && !catalogPending && !!catalog;
  const tree = useMemo(() => buildTree(catalog?.paths ?? [], locale), [catalog, locale]);
  const selected = view.selected;
  const documentKey = JSON.stringify([
    authority,
    selected,
    catalogKey,
    catalogState.generation,
    documentAttempt,
    active,
  ]);
  const readDocument = useReadScope(documentKey);
  useEffect(() => {
    if (!catalogReady || !catalog?.exists || !selected) return;
    let current = true;
    setDocument((previous) => ({
      key: documentKey,
      authority,
      pending: true,
      generation: 0,
      value:
        previous.authority === authority && previous.value?.path === selected
          ? previous.value
          : undefined,
    }));
    readDocument("readProjectSpecification", scope, selected)
      .then((value) => {
        if (value.path !== selected)
          throw Error(
            msg("project.theReturnedUsageDocumentDoesNotMatchReloadIt"),
          );
        if (current)
          setDocument({
            key: documentKey,
            authority,
            pending: false,
            value,
            generation: 0,
          });
      })
      .catch((error) => {
        if (current)
          setDocument((previous) => ({
            ...previous,
            pending: false,
            error: readError(error),
          }));
      });
    return () => {
      current = false;
    };
  }, [documentKey, readDocument, catalogReady]);
  const document =
    documentState.authority === authority &&
    documentState.value?.path === selected
      ? documentState.value
      : undefined;
  const documentPending =
    active &&
    !!selected &&
    !!catalog?.exists &&
    (catalogPending ||
      documentState.key !== documentKey ||
      documentState.pending);
  const documentError =
    documentState.key === documentKey ? documentState.error : undefined;
  const readable = !!document?.exists;
  const panesVisible =
    !!catalog?.exists && (tree.files.length > 0 || !!selected);
  const searching = !!view.query.trim();
  const rows = visibleRows(tree, view.expanded),
    results = searchFiles(tree, view.query);
  const treeRoot = useRef<HTMLDivElement>(null),
    reveal = useRef(false);
  const treePositionKey = searching ? "search" : "tree";
  useLayoutEffect(() => {
    if (!active || !panesVisible || !treeRoot.current) return;
    const saved = view.treePositions.get(treePositionKey) ?? {
      top: 0,
      left: 0,
    };
    treeRoot.current.scrollTop = saved.top;
    treeRoot.current.scrollLeft = saved.left;
  }, [ownerKey, active, panesVisible, searching]);
  useLayoutEffect(() => {
    if (!reveal.current || !active || searching) return;
    reveal.current = false;
    const row = [
      ...(treeRoot.current?.querySelectorAll<HTMLElement>("[data-path]") ?? []),
    ].find((node) => node.dataset.path === selected);
    row
      ?.querySelector<HTMLElement>(".spec-name")
      ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [selected, view.expanded, active, searching]);
  useEffect(() => {
    setLinkError("");
  }, [authority, selected]);
  function choose(path: string) {
    if (!tree.nodes.has(path) || tree.nodes.get(path)?.kind !== "file") {
      setLinkError(
        msg("project.documentWasNotFoundInGogaUsagesRefreshUsages", { path: String(path) }),
      );
      return;
    }
    reveal.current = true;
    update((state) => ({
      ...state,
      selected: path,
      initialized: true,
      query: "",
      expanded: new Set([...state.expanded, ...parents(path)]),
    }));
    setLinkError("");
  }
  function toggle(path: string, expanded?: boolean) {
    update((state) => {
      const next = new Set(state.expanded);
      if (expanded ?? !next.has(path)) next.add(path);
      else next.delete(path);
      return { ...state, expanded: next };
    });
  }
  function keyNav(
    event: KeyboardEvent<HTMLButtonElement>,
    row: SpecificationNode,
  ) {
    const buttons = [
        ...(treeRoot.current?.querySelectorAll<HTMLButtonElement>(
          "[role=treeitem]",
        ) ?? []),
      ],
      index = rows.findIndex((item) => item.path === row.path);
    if (event.key === "ArrowDown" || event.key === "ArrowUp") {
      event.preventDefault();
      buttons[index + (event.key === "ArrowDown" ? 1 : -1)]?.focus();
    } else if (event.key === "Home" || event.key === "End") {
      event.preventDefault();
      (event.key === "Home" ? buttons[0] : buttons.at(-1))?.focus();
    } else if (event.key === "ArrowRight" && row.kind === "directory") {
      event.preventDefault();
      if (!view.expanded.has(row.path)) toggle(row.path, true);
      else buttons[index + 1]?.focus();
    } else if (event.key === "ArrowLeft") {
      event.preventDefault();
      if (row.kind === "directory" && view.expanded.has(row.path))
        toggle(row.path, false);
      else
        buttons.find((button) => button.dataset.path === row.parent)?.focus();
    }
  }
  return (
    <section className="specifications-view" aria-label={msg("project.projectUsages")}>
      <div className="spec-section-toolbar">
        <div>
          <code>.goga/usages/</code>
          <span>{msg("project.usagesForTheSelectedWorkspace")}</span>
        </div>
        <div className="document-heading-tools">
          <span className="spec-readonly">{msg("project.readOnly")}</span>
          <ToolbarActions
            assistant={
              <ReaderHelp className="quiet document-heading-icon" owner={scope} kind="usages" paths={catalog?.paths??[]} enabled={catalogReady&&!!catalog?.paths.length} current={authority+":"+catalogKey}
                reveal={id=>{const prefix=".goga/usages/";if(!id.startsWith(prefix))return false;const p=id.slice(prefix.length);if(tree.nodes.get(p)?.kind!=="file")return false;choose(p);return true;}}/>
            }
            refresh={
              <HintButton
                type="button"
                className="document-heading-icon"
                disabled={catalogPending || documentPending}
                aria-label={msg("project.refreshUsages")}
                hint={msg("project.refreshUsages")}
                onClick={() => setAttempt((value) => value + 1)}
              >
                <RefreshCw size={16} aria-hidden="true" />
              </HintButton>
            }
          />
        </div>
      </div>
      <LoadingBoundary
        pending={catalogPending}
        background={!!catalog}
        label={msg("project.loadingUsages")}
        error={catalog ? catalogError : undefined} failureSource={{owner:scope,action:msg("project.loadingUsages"),diagnosticOperation:"project.usages.read"}}
        onRetry={() => setAttempt((value) => value + 1)}
      >
        {catalogError && !catalog && (
          <div className="spec-state" role="alert">
            <Info size={28} />
            <h3>{msg("project.couldNotLoadUsages")}</h3>
            <p>{catalogError}<FailureHelp owner={scope} diagnosticOperation="project.usages.read" action=".goga/usages/" error={catalogError}/></p>
            <button
              type="button"
              aria-label={msg("project.retryLoading")}
              onClick={() => setAttempt((value) => value + 1)}
            >{msg("project.retry")}</button>
          </div>
        )}
        {catalogError && catalog && (
          <p className="spec-refresh-error">{msg("project.usagesWereNotRefreshedThePreviousVersionIsShownBelow")}</p>
        )}
        {!catalogPending && catalog && !catalog.exists ? (
          <div className="spec-state">
            <FolderOpen size={32} />
            <h3>{msg("project.noUsagesYet")}</h3>
            <p>{msg("project.theGogaUsagesFolderDoesNotYetExistInThis")}</p>
            <button
              type="button"
              onClick={() => setAttempt((value) => value + 1)}
            >{msg("project.refresh")}</button>
          </div>
        ) : catalog && !panesVisible ? (
          <div className="spec-state">
            <FolderOpen size={32} />
            <h3>{msg("project.noMarkdownFilesFound")}</h3>
            <p>{msg("project.thereAreNoMdFilesInGogaUsagesOrIts")}</p>
            <button
              type="button"
              onClick={() => setAttempt((value) => value + 1)}
            >{msg("project.refresh")}</button>
          </div>
        ) : null}
        {catalog?.skippedUnsupported ? (
          <p className="spec-unsupported">{msg("project.linksAndSpecialFilesCannotBeOpened")}{" "}
            {catalog.skippedUnsupported}.
          </p>
        ) : null}
        <div hidden={!panesVisible}>
          <HistoryViewport active={active && panesVisible}>
            <div className="item-list tree-pane spec-tree">
              <div className="spec-tree-heading">
                <span className="eyebrow">{msg("project.files2")}</span>
                <div className="document-heading-tools">
                  <ToolbarActions
                    expand={
                      <HintButton
                        type="button"
                        className="document-heading-icon"
                        aria-label={msg("project.expandAllFolders")}
                        hint={msg("project.expandAllFolders")}
                        onClick={() =>
                          update((state) => ({
                            ...state,
                            expanded: new Set(
                              [...tree.nodes.values()]
                                .filter((row) => row.kind === "directory")
                                .map((row) => row.path),
                            ),
                          }))
                        }
                      >
                        <ChevronsUpDown size={16} aria-hidden />
                      </HintButton>
                    }
                    collapse={
                      <HintButton
                        type="button"
                        className="document-heading-icon"
                        aria-label={msg("project.collapseAllFolders")}
                        hint={msg("project.collapseAllFolders")}
                        onClick={() =>
                          update((state) => ({ ...state, expanded: new Set() }))
                        }
                      >
                        <ChevronsDownUp size={16} aria-hidden />
                      </HintButton>
                    }
                  />
                </div>
              </div>
              <div className="spec-search text-field-shell">
                <Search size={15} />
                <input
                  aria-label={msg("project.findAUsage")}
                  placeholder={msg("project.fileNameOrPath")}
                  value={view.query}
                  onChange={(event) =>
                    update((state) => ({ ...state, query: event.target.value }))
                  }
                />
                {view.query && (
                  <HintButton
                    type="button"
                    className="document-heading-icon"
                    aria-label={msg("project.clearSearch")}
                    hint={msg("project.clearSearch")}
                    onClick={() => {
                      reveal.current = true;
                      update((state) => ({ ...state, query: "" }));
                    }}
                  >
                    <X size={14} aria-hidden />
                  </HintButton>
                )}
              </div>
              <div
                className="history-scroll-region"
                role="region"
                aria-label={msg("project.usagesTree")}
                tabIndex={0}
                ref={treeRoot}
                onScroll={(event) => {
                  if (active && panesVisible)
                    view.treePositions.set(treePositionKey, {
                      top: event.currentTarget.scrollTop,
                      left: event.currentTarget.scrollLeft,
                    });
                }}
              >
                {searching ? (
                  <div
                    className="spec-results"
                    role="list"
                    aria-label={msg("project.searchResults")}
                  >
                    {results.length ? (
                      results.map((row) => (
                        <button
                          key={row.path}
                          type="button"
                          role="listitem"
                          className={selected === row.path ? "selected" : ""}
                          onClick={() => choose(row.path)}
                        >
                          <FileText size={16} />
                          <span>
                            {row.name}
                            <small>{row.path}</small>
                          </span>
                        </button>
                      ))
                    ) : (
                      <p className="spec-no-results">{msg("project.noMatches")}</p>
                    )}
                  </div>
                ) : (
                  <div
                    className="spec-tree-rows"
                    role="tree"
                    aria-label={msg("project.usageFiles")}
                  >
                    {rows.map((row) => (
                      <button
                        key={row.path}
                        type="button"
                        role="treeitem"
                        data-path={row.path}
                        aria-level={row.depth + 1}
                        aria-expanded={
                          row.kind === "directory"
                            ? view.expanded.has(row.path)
                            : undefined
                        }
                        aria-selected={
                          row.kind === "file"
                            ? selected === row.path
                            : undefined
                        }
                        aria-label={`${row.kind === "file" ? msg("project.file") : msg("project.folder2")} ${row.path}`}
                        title={row.path}
                        className={`spec-tree-row ${row.kind === "file" && selected === row.path ? "selected" : ""}`}
                        style={{ paddingLeft: 8 + row.depth * 16 }}
                        onKeyDown={(event) => keyNav(event, row)}
                        onClick={() =>
                          row.kind === "file"
                            ? choose(row.path)
                            : toggle(row.path)
                        }
                      >
                        {row.kind === "directory" ? (
                          <>
                            {view.expanded.has(row.path) ? (
                              <ChevronDown size={13} />
                            ) : (
                              <ChevronRight size={13} />
                            )}
                            <Folder size={16} />
                          </>
                        ) : (
                          <>
                            <span className="spec-chevron-spacer" />
                            <FileText size={16} />
                          </>
                        )}
                        <span className="spec-name">{row.name}</span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <div className="spec-tree-footer">
                {searching
                  ? msg("project.found", { length: String(results.length) })
                  : msg("project.documents", { length: String(tree.files.length) })}
              </div>
            </div>
            {selected ? (
              <HistoryDocument
                failureSource={{owner:scope,action:".goga/usages/"+selected}}
                closeFile={{
                  path: `.goga/usages/${selected}`,
                  onClose: () => {
                    const tree = treeRoot.current;
                    (tree?.querySelector<HTMLElement>('[aria-selected="true"]') ?? tree)?.focus({ preventScroll: true });
                    update((state) => ({ ...state, selected: null, initialized: true }));
                  },
                }}
                identity={`${ownerKey}:${selected}`}
                active={active && panesVisible}
                ready={active && !documentPending && !catalogPending}
                readable={readable}
                positions={view.documentPositions}
                title={selected.split("/").at(-1)!}
                format="MARKDOWN"
                contextLabel={`.goga/usages/${selected}`}
              >
                <p className="spec-document-path">.goga/usages/{selected}</p>
                {linkError && (
                  <div className="spec-link-error" role="alert">
                    <span>{linkError}</span><FailureHelp owner={scope} diagnosticOperation="project.usages.link" action={selected} error={linkError}/>
                    <HintButton
                      type="button"
                      className="document-heading-icon"
                      aria-label={msg("project.dismissMessage")}
                      hint={msg("project.dismissMessage")}
                      onClick={() => setLinkError("")}
                    >
                      <X size={16} aria-hidden />
                    </HintButton>
                  </div>
                )}
                <LoadingBoundary
                  pending={documentPending}
                  background={!!document}
                  label={msg("project.loadingDocument")}
                  error={documentError} failureSource={{owner:scope,action:selected,diagnosticOperation:"project.usages.read"}}
                  onRetry={() => setDocumentAttempt((value) => value + 1)}
                >
                  {documentError && document && (
                    <p className="spec-refresh-error">{msg("project.theDocumentWasNotRefreshedThePreviousVersionIsShown")}</p>
                  )}
                  {document?.exists ? (
                    <div className="history-preview">
                      {document.text === "" ? (
                        <p className="history-empty">{msg("project.fileIsEmpty")}</p>
                      ) : (
                        <HistoryMarkdown
                          text={document.text}
                          path={selected}
                          onFile={choose}
                        />
                      )}
                    </div>
                  ) : !documentPending && !documentError ? (
                    <div className="spec-state spec-file-missing">
                      <FileText size={30} />
                      <h3>{msg("project.fileNoLongerAvailable")}</h3>
                      <p>{msg("project.itMayHaveBeenDeletedOrMovedSelectAnotherDocument")}</p>
                    </div>
                  ) : null}
                </LoadingBoundary>
              </HistoryDocument>
            ) : (
              <div className="spec-state">
                <FileText size={30} />
                <h3>{msg("project.selectAMarkdownFile")}</h3>
                <p>{msg("project.documentsAreInTheTreeOnTheLeft")}</p>
              </div>
            )}
          </HistoryViewport>
        </div>
      </LoadingBoundary>
    </section>
  );
}
