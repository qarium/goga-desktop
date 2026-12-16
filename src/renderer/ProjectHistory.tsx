import { ToolbarActions } from "./ToolbarActions";
import { ReaderHelp } from "./assistant/ReaderHelp";
import { FailureHelp } from "./assistant/FailureHelp";
import { RefreshCw, Trash2 } from "lucide-react";
import { HintButton } from "./ActionHint";
import { t as msg } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { SearchablePicker } from "./SearchablePicker";
import { HistoryEntryPicker } from "./HistoryEntryPicker";
import { HistoryPrune } from "./HistoryPrune";
import { useCallback, useEffect, useRef, useState } from "react";
import type { DesktopAPI } from "../shared/bridge";
import type { ScopeRef } from "../shared/context";
import type { Project } from "../shared/types";
import type { TopicTarget } from "../shared/topics";
import type { TopicContextRef } from "../shared/worktrees";
import { contextKey, contextRef } from "./topic-context";
import { useReadScope } from "./read-request";
import type { FirstRead } from "./project-settings-preload";
import { useViewActive } from "./RetainedViews";
import { LoadingBoundary } from "./LoadingBoundary";
import { HistoryMarkdown } from "./HistoryMarkdown";
import { HistoryDocument } from "./HistoryDocument";
import { HistoryViewport } from "./HistoryViewport";
import {
  HistoryScrollPane,
  type HistoryScrollPositions,
} from "./HistoryScrollPane";
import "./ProjectHistory.css";

type Method =
  | "listHistoryYears"
  | "listHistoryEntries"
  | "listHistoryArtifacts"
  | "readHistoryArtifact";
/** Each result belongs to the complete request identity, not just its filename. */
function useHistoryRead<M extends Method>(
  method: M,
  args: Parameters<DesktopAPI[M]>,
  active: boolean,
  refreshKey?: number,
  firstRead?: FirstRead<Awaited<ReturnType<DesktopAPI[M]>>>,
) {
  type Result = Awaited<ReturnType<DesktopAPI[M]>>;
  const [attempt, setAttempt] = useState(0);
  const key = JSON.stringify([method, args, active, attempt, refreshKey]);
  const read = useReadScope(key);
  const [state, setState] = useState<{
    request?: typeof read;
    data?: Result;
    error?: string;
  }>({});
  useEffect(() => {
    if (!active) {
      setState({ request: read });
      return;
    }
    let live = true;
    const initial = firstRead?.();
    if (initial?.value) {
      setState({ request: read, data: initial.value });
      return;
    }
    (initial?.request ?? read(method, ...args)).then(
      (data) => {
        if (live) setState({ request: read, data });
      },
      (error) => {
        if (live)
          setState({
            request: read,
            error: error instanceof Error ? error.message : String(error),
          });
      },
    );
    return () => {
      live = false;
    };
  }, [key, read, active]);
  return {
    data: state.request === read ? state.data : undefined,
    error: state.request === read ? state.error : undefined,
    pending: active && state.request !== read,
    retry: () => setAttempt((value) => value + 1),
  };
}

export function ProjectHistory({
  project,
  owner,
  firstYears,
  refreshRevision = 0,
}: {
  project: Project;
  owner?: TopicContextRef;
  firstYears?: FirstRead<string[]>;
  refreshRevision?: number;
}) {
  useLocale();
  const active = useViewActive();
  const scope = owner ? contextRef(owner) : project.id;
  const scopeKey = typeof scope === "string" ? scope : contextKey(scope);
  const [manualRefresh, setRefresh] = useState(0);
  // Both counters are monotonic for this working copy. A checkout can change
  // entries and artifacts even when the folder for the selected year remains.
  const refresh = manualRefresh + refreshRevision;
  const [revealArtifact,setRevealArtifact]=useState<{scopeKey:string;year:string;entry:string;path:string}>();
  const [prune, setPrune] = useState<{ scopeKey: string; year: string } | null>(
    null,
  );
  const years = useHistoryRead("listHistoryYears", [scope], active, refresh, firstYears);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const availableYears = years.data ?? [];
  const year = availableYears.includes(choices[scopeKey]!)
    ? choices[scopeKey]!
    : (availableYears[0] ?? "");
  const entries = useHistoryRead(
    "listHistoryEntries",
    [scope, year],
    active && !!year && !!years.data,
    refresh,
  );
  const entryKey = JSON.stringify([scopeKey, year]);
  const availableEntries = entries.data ?? [];
  const yearWasRemoved = !!years.data && !!choices[scopeKey] && choices[scopeKey] !== year;
  const entry = !yearWasRemoved && availableEntries.includes(choices[entryKey]!)
    ? choices[entryKey]!
    : "";
  useEffect(() => {
    setPrune(null);
  }, [scopeKey, active]);
  useEffect(() => {
    const entryWasRemoved = entries.data && choices[entryKey] && !entries.data.includes(choices[entryKey]);
    if (!yearWasRemoved && !entryWasRemoved) return;
    setChoices((old) => {
      const next = { ...old };
      if (yearWasRemoved) {
        delete next[JSON.stringify([scopeKey, old[scopeKey]])];
        next[scopeKey] = year;
      }
      delete next[entryKey];
      return next;
    });
  }, [entries.data, entryKey, choices, yearWasRemoved, scopeKey, year]);
  const invalidate = () => setRefresh((value) => value + 1);
  const refreshCatalog = () => {
    // The implicit latest year is also a choice; keep it if a newer year appears.
    if (year && choices[scopeKey] !== year)
      setChoices((old) => ({ ...old, [scopeKey]: year }));
    invalidate();
  };
  return (
    <section className="history-view" aria-label={msg("project.projectHistory")}>
      <div className="tool-controls history-controls">
        {availableYears.length > 0 && (
          <>
            <SearchablePicker
              key={JSON.stringify([scopeKey, active])}
              className="history-year-picker"
              label={msg("project.year")}
              entries={availableYears}
              value={year}
              disabled={!active}
              placeholder={msg("project.selectAYear")}
              emptyLabel={msg("project.noYears")}
              searchLabel={msg("project.findAYear")}
              searchPlaceholder={msg("project.year")}
              listLabel={msg("project.historyYears")}
              onChange={(value) => {
                setPrune(null);
                setChoices((old) => ({ ...old, [scopeKey]: value }));
              }}
            />
            <HistoryEntryPicker
              key={JSON.stringify([entryKey, active])}
              entries={availableEntries}
              value={entry}
              disabled={
                !active ||
                !availableEntries.length ||
                entries.pending ||
                !!entries.error
              }
              onChange={(value) =>
                setChoices((old) => ({ ...old, [entryKey]: value }))
              }
            />
          </>
        )}
        <div className="history-toolbar-actions document-heading-tools">
          <span className="history-readonly">{msg("project.readOnly")}</span>
          <ToolbarActions
            assistant={
              <ReaderHelp className="quiet document-heading-icon" owner={scope} kind="history" year={year} entry={entry} entries={availableEntries} enabled={active&&availableEntries.length>0&&!entries.pending&&!years.pending} current={JSON.stringify([scopeKey,year,entry,refresh])}
               reveal={id=>{const prefix=".goga/history/"+year+"/";if(!id.startsWith(prefix))return false;
                 const [target,...parts]=id.slice(prefix.length).split("/");if(!availableEntries.includes(target)||!parts.length)return false;
                 setChoices(old=>({...old,[entryKey]:target}));setRevealArtifact({scopeKey,year,entry:target,path:parts.join("/")});return true;}}/>
            }
            refresh={
              <HintButton
                type="button"
                className="document-heading-icon"
                aria-label={msg("project.refresh")}
                hint={msg("project.refresh")}
                disabled={!active || years.pending || entries.pending}
                onClick={refreshCatalog}
              >
                <RefreshCw size={16} aria-hidden="true" />
              </HintButton>
            }
            remove={availableYears.length > 0 && !owner && (
              <HintButton
                type="button"
                className="document-heading-icon"
                aria-label={msg("project.clearHistory2")}
                hint={msg("project.clearHistory2")}
                disabled={entries.pending || !!entries.error || !active}
                onClick={() => setPrune({ scopeKey, year })}
              >
                <Trash2 size={16} aria-hidden />
              </HintButton>
            )}
          />
        </div>
      </div>
      <LoadingBoundary
        pending={years.pending}
        error={years.error} failureSource={{owner:scope,action:".goga/history/",diagnosticOperation:"project.history.read"}}
        onRetry={years.retry}
        label={msg("project.loadingHistory")}
      >
        {!availableYears.length ? (
          <div className="empty-file">
            <h3>{msg("project.historyIsEmpty")}</h3>
            <p>{msg("project.entriesFromGogaHistoryForTheSelectedProjectOrTopic")}</p>
          </div>
        ) : (
          <LoadingBoundary
            pending={entries.pending}
            error={entries.error} failureSource={{owner:scope,action:year,diagnosticOperation:"project.history.read"}}
            onRetry={entries.retry}
            label={msg("project.loadingHistoryEntries")}
          >
            {!availableEntries.length ? (
              <div className="empty-file">
                <h3>{msg("project.noHistoryForYear", { year })}</h3>
                <p>{msg("project.chooseAnotherYear")}</p>
              </div>
            ) : !entry ? (
              <div className="empty-file">
                <h3>{msg("project.selectAHistoryEntry")}</h3>
                <p>{msg("project.thenSelectAFileToView")}</p>
              </div>
            ) : null}
          </LoadingBoundary>
        )}
      </LoadingBoundary>
      {/* Keep selection and folder state mounted during refreshes of the catalogs. */}
      <div
        hidden={
          !entry ||
          years.pending ||
          !!years.error ||
          entries.pending ||
          !!entries.error
        }
      >
        <HistoryArtifacts
          scope={scope}
          year={year}
          entry={entry}
          active={active && !!entry && !!entries.data && !!years.data}
          requested={revealArtifact?.scopeKey===scopeKey && revealArtifact.year===year && revealArtifact.entry===entry?revealArtifact:undefined}
          refreshKey={refresh}
        />
      </div>
      {prune && prune.scopeKey === scopeKey && active && !owner && (
        <HistoryPrune
          key={JSON.stringify([prune.scopeKey, prune.year])}
          project={project}
          year={prune.year}
          onClose={() => setPrune(null)}
          onChanged={invalidate}
        />
      )}
    </section>
  );
}

export function HistoryArtifacts({
  scope,
  year,
  entry,
  target,
  active: enabled = true,
  preloadTree = false,
  refreshKey,
  requested,
}: {
  scope: ScopeRef;
  year: string;
  entry: string;
  target?: TopicTarget;
  active?: boolean;
  preloadTree?: boolean;
  refreshKey?: number;
  requested?: {path:string};
}) {
  useLocale();
  const viewActive = useViewActive();
  const active = viewActive && enabled;
  const key = JSON.stringify([
    typeof scope === "string" ? scope : contextKey(scope),
    year,
    entry,
    target,
  ]);
  const tree = useHistoryRead(
    "listHistoryArtifacts",
    [scope, year, entry, target],
    viewActive && (enabled || preloadTree),
    refreshKey,
  );
  const [selection, setSelection] = useState<Record<string, string>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const scrollPositions = useRef<HistoryScrollPositions>(new Map());
  const files = tree.data ?? [];
  const current = selection[key];
  const selectedFileButton = useRef<HTMLButtonElement>(null);
  const file = files.find(
    (item) => item.kind === "file" && item.path === current,
  );
  const [linkError, setLinkError] = useState<{
    key: string;
    text: string;
  } | null>(null);
  const choose = useCallback(
    (path: string) => {
      if (!files.some((item) => item.kind === "file" && item.path === path)) {
        setLinkError({ key, text: msg("project.fileWasNotFoundInThisEntry", { path: String(path) }) });
        return;
      }
      setLinkError(null);
      setSelection((old) => ({ ...old, [key]: path }));
      const parents = path.split("/").slice(0, -1);
      setExpanded((old) => ({
        ...old,
        ...Object.fromEntries(
          parents.map((_, i) => [
            JSON.stringify([key, parents.slice(0, i + 1).join("/")]),
            true,
          ]),
        ),
      }));
    },
    [key, tree.data],
  );
  const opened=useRef<typeof requested>(undefined);
  useEffect(()=>{if(!active||!tree.data||!requested||opened.current===requested)return;opened.current=requested;
    if(files.some(f=>f.kind==="file"&&f.readable&&f.path===requested.path))choose(requested.path);
  },[active,tree.data,requested,choose]);
  // Keep a user-opened preview through tab switches, but never fetch it
  // for a new or refreshed tree until the user visits Artifacts again.
  const [visitedTree, setVisitedTree] = useState(false);
  useEffect(() => {
    if (!preloadTree || !tree.data) setVisitedTree(false);
    else if (active) setVisitedTree(true);
  }, [active, preloadTree, tree.data]);
  const doc = useHistoryRead(
    "readHistoryArtifact",
    [scope, year, entry, file?.path ?? "", target],
    (active || visitedTree) && !!tree.data && !!file?.readable,
    refreshKey,
  );
  // Prefetch the listing, not a potentially large hidden file tree.
  if (preloadTree && !active && !visitedTree) return null;
  const relative = `.goga/history/${year}/${entry}/${file?.path ?? ""}`;
  const mismatch =
    doc.data && doc.data.relativePath !== relative
      ? msg("project.theFileBelongsToAnotherHistoryEntryReloadIt")
      : undefined;
  function branch(prefix = "") {
    return (
      <ul>
        {files
          .filter(
            (item) =>
              item.path.slice(0, item.path.lastIndexOf("/") + 1) === prefix,
          )
          .map((item) => {
            const folderKey = JSON.stringify([key, item.path]);
            const open =
              expanded[folderKey] ?? !!file?.path.startsWith(item.path + "/");
            return (
              <li key={item.path}>
                {item.kind === "directory" ? (
                  <>
                    <HintButton
                      type="button"
                      className="folder-row"
                      aria-label={msg("project.folder", { path: String(item.path) })}
                      aria-expanded={open}
                      disabled={!!item.reason}
                      hint={item.reason}
                      onClick={() =>
                        setExpanded((old) => ({ ...old, [folderKey]: !open }))
                      }
                    >
                      <span className="chevron" aria-hidden="true">
                        {open ? "⌄" : "›"}
                      </span>
                      <span className="folder-mark" aria-hidden="true" />
                      <span>{item.path.split("/").pop()}</span>
                    </HintButton>
                    {open && <div>{branch(item.path + "/")}</div>}
                  </>
                ) : (
                  <button
                    type="button"
                    className={`file-row ${file?.path === item.path ? "selected" : ""}`}
                    aria-label={msg("project.file2", { path: String(item.path) })}
                    aria-pressed={file?.path === item.path}
                    ref={file?.path === item.path ? selectedFileButton : undefined}
                    onClick={() => choose(item.path)}
                  >
                    <span className="file-mark" aria-hidden="true" />
                    <span>{item.path.split("/").pop()}</span>
                  </button>
                )}
              </li>
            );
          })}
      </ul>
    );
  }
  return (
    <div className="history-artifacts">
      <LoadingBoundary
        pending={tree.pending}
        error={tree.error} failureSource={{owner:scope,action:entry,diagnosticOperation:"project.history.read"}}
        onRetry={tree.retry}
        label={msg("project.loadingArtifacts")}
      >
        <p className="history-root">
          .goga/history/{year}/{entry}/
        </p>
        {!files.length ? (
          <div className="empty-file">
            <h3>{msg("project.noArtifactsYet")}</h3>
            <p>{msg("project.thereAreNoFilesToViewInThisEntry")}</p>
          </div>
        ) : (
          <HistoryViewport active={active}>
            <div className="item-list tree-pane">
              <span className="eyebrow">{msg("project.artifacts")}</span>
              <HistoryScrollPane
                positionKey={JSON.stringify([key, "tree"])}
                positions={scrollPositions.current}
                active={active && !!tree.data}
                label={msg("project.scrollFileList")}
              >
                <nav className="file-tree" aria-label={msg("project.historyEntryFiles")}>
                  {branch()}
                </nav>
              </HistoryScrollPane>
            </div>
            {file ? (
              <HistoryDocument
                failureSource={{owner:scope,action:relative}}
                closeFile={{
                  path: relative,
                  onClose: () => {
                    selectedFileButton.current?.focus({ preventScroll: true });
                    setSelection((old) => ({ ...old, [key]: "" }));
                    setLinkError(null);
                  },
                }}
                identity={JSON.stringify([key, "document", file.path])}
                positions={scrollPositions.current}
                active={active}
                ready={
                  active &&
                  !!tree.data &&
                  !doc.pending &&
                  !doc.error &&
                  !mismatch
                }
                readable={file.readable}
                title={file.path.split("/").pop()!}
                format={
                  doc.data?.format === "markdown"
                    ? "MARKDOWN"
                    : file.readable
                      ? msg("project.text")
                      : msg("project.file3")
                }
                contextLabel={`${year} / ${entry} / ${file.path}`}
              >
                {linkError?.key === key && (
                  <p role="alert" className="error">
                    {linkError.text}<FailureHelp owner={scope} diagnosticOperation="project.history.link" action={relative} error={linkError.text}/>
                  </p>
                )}
                {!file.readable ? (
                  <div className="empty-file">
                    <h3>{msg("project.previewUnavailable")}</h3>
                    <p>
                      {file.reason ||
                        msg("project.thisFormatDoesNotSupportTextPreviews")}
                    </p>
                  </div>
                ) : (
                  <LoadingBoundary
                    pending={doc.pending}
                    error={doc.error || mismatch} failureSource={{owner:scope,action:relative,diagnosticOperation:"project.history.read"}}
                    onRetry={doc.retry}
                    label={msg("project.loadingFile")}
                  >
                    {doc.data && !mismatch && (
                      <div className="history-preview">
                        {doc.data.text === "" ? (
                          <p className="history-empty">{msg("project.fileIsEmpty")}</p>
                        ) : doc.data.format === "markdown" ? (
                          <HistoryMarkdown
                            text={doc.data.text}
                            path={file.path}
                            onFile={choose}
                          />
                        ) : (
                          <pre className="history-plain">{doc.data.text}</pre>
                        )}
                      </div>
                    )}
                  </LoadingBoundary>
                )}
              </HistoryDocument>
            ) : (
              <div className="history-document">
                <div className="empty-file">
                  <h3>{msg("project.selectAFile")}</h3>
                  <p>
                    {current
                      ? msg("project.theSelectedFileIsNoLongerAvailableSelectAnotherFile")
                      : msg("project.selectAnArtifactOnTheLeftToViewIt")}
                  </p>
                </div>
              </div>
            )}
          </HistoryViewport>
        )}
      </LoadingBoundary>
    </div>
  );
}
