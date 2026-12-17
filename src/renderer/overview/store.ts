import { t as msg } from "../../shared/i18n";
import { preparationErrorMessage, documentSaveErrorMessage } from "../preparation-error";
import type { DesktopAPI } from "../../shared/bridge";
import type { DesktopDiagnosticOperation } from "../../shared/desktop-diagnostics";
import { DesktopOperationError } from "../../shared/desktop-operation-failure";
import type { FailureSource } from "../assistant/failure-evidence";
import type { ScopeRef } from "../../shared/context";
import type {
  CellContract,
  SchemaCell,
} from "../../shared/project-architecture";
import type {
  OverviewDirectory,
  OverviewFile,
} from "../../shared/project-overview";
import type { YamlEditorMemory } from "../YamlEditor";
import type { createOpenCodeEditorLeaseGate } from "../assistant/opencode-editor-leases";

function sameOverviewOwner(current: ScopeRef, expected: ScopeRef): boolean {
  if (typeof current === "string" || typeof expected === "string") return current === expected;
  return (["projectId", "year", "topic", "branch", "contextId", "revision"] as const)
    .every(key => current[key] === expected[key]);
}

export type OverviewAPI = Pick<
  DesktopAPI,
  | "listOverviewDirectory"
  | "searchOverviewFiles"
  | "readOverviewFile"
  | "saveOverviewFile"
  | "createOverviewEntry"
  | "readOverviewSchema"
  | "readOverviewContract"
>;
export interface OverviewFileState {
  /** The accepted baseline, not an externally changed disk version. */
  document: OverviewFile;
  text: string;
  error?: string;
  failureSource?: FailureSource;
  busy?: boolean;
  changedExternally?: boolean;
  memory: YamlEditorMemory;
  /** Owner/revision at the start of this still-unsaved edit. */
  dirtyOrigin?: ScopeRef;
}
export interface OverviewState {
  directories: Record<string, OverviewDirectory>;
  directoryErrors: Record<string, string>;
  directoryFailures: Record<string, FailureSource>;
  directoryBusy: Record<string, boolean>;
  files: Record<string, OverviewFileState>;
  order: string[];
  active: string | null;
  schema: SchemaCell[] | null;
  schemaError: string;
  schemaFailure?: FailureSource;
  contractCell: string | null;
  contract: CellContract | null;
  contractError: string;
  contractFailure?: FailureSource;
  contractBusy: boolean;
  refreshing: boolean;
  stale: boolean;
  creationError: string;
  creationFailure?: FailureSource;
}
// Text is consumed by the document surface only. The tree, tabs and close guard
// observe these flags; they should not retain another copy of a stale draft.
type FilePresentation = Pick<
  OverviewFileState,
  "busy" | "error" | "failureSource" | "changedExternally" | "memory" | "dirtyOrigin"
> & { dirty: boolean; exists: boolean; readOnly: boolean; paged?: { size: number; version: string } };
type OverviewPresentation = Omit<OverviewState, "files"> & {
  files: Record<string, FilePresentation>;
};
export type OverviewFileRefreshResult =
  "refreshed" | "needs-confirmation" | "failed";
interface FileRuntime {
  navigationVersion: number;
  edits: number;
  pending: number;
  available: boolean;
  trashed?: boolean;
  tail: Promise<unknown>;
}
function fileFailure(owner: ScopeRef, diagnosticOperation: DesktopDiagnosticOperation, action: string, error?: unknown): FailureSource {
  const scope = error instanceof DesktopOperationError ? error.scope : undefined;
  const matches = scope === owner || (scope != null && typeof scope === "object" && typeof owner === "object" &&
    scope.projectId === owner.projectId && scope.contextId === owner.contextId && scope.revision === owner.revision &&
    scope.year === owner.year && scope.topic === owner.topic && scope.branch === owner.branch);
  return { owner, diagnosticOperation, action, occurrenceId: crypto.randomUUID(),
    ...(matches && error instanceof DesktopOperationError && { diagnosticRef: error.diagnosticRef }) };
}
const dirty = (file: OverviewFileState) => file.text !== file.document.text;
const parentPath = (path: string) =>
  path.slice(0, Math.max(0, path.lastIndexOf("/")));

/** Compare full, bounded plain IPC data after a successful read, including
 * record order (used for presentation). This is never a freshness/authority
 * check. Avoid serializing potentially multi-megabyte schema strings twice. */
function sameRead(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== "object" || typeof b !== "object")
    return false;
  if (Array.isArray(a)) {
    if (!Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (!sameRead(a[i], b[i])) return false;
    return true;
  }
  if (Array.isArray(b)) return false;
  const left = a as Record<string, unknown>, right = b as Record<string, unknown>;
  const keys = Object.keys(left), other = Object.keys(right);
  if (keys.length !== other.length) return false;
  return keys.every((key, i) => key === other[i] && sameRead(left[key], right[key]));
}

export type OverviewEditorMutationGate = Pick<ReturnType<typeof createOpenCodeEditorLeaseGate>,
  "beginEditorMutation" | "isLocked">;
const noReservation = () => {};

/** A small owner-scoped store; disposing an owner makes all late replies inert. */
export function createOverviewStore(
  api: OverviewAPI,
  scope: ScopeRef,
  onMutation?: () => void,
  editorLeases?: OverviewEditorMutationGate,
) {
  let owner = typeof scope === "string" ? scope : { ...scope };
  const isPublicationLocked = (path: string) =>
    editorLeases?.isLocked(owner, path) ?? false;
  const beginEditorMutation = (scope: ScopeRef, paths: readonly string[]) =>
    editorLeases ? editorLeases.beginEditorMutation(scope, paths) : noReservation;
  let navigationVersion = 0;
  let epoch = 0;
  let readEpoch = 0;
  let state: OverviewState = {
    directories: {},
    directoryErrors: {},
    directoryFailures: {},
    directoryBusy: {},
    files: {},
    order: [],
    active: null,
    schema: null,
    schemaError: "",
    contractCell: null,
    contract: null,
    contractError: "",
    contractBusy: false,
    refreshing: false,
    stale: false,
    creationError: "",
  };
  let presentation: OverviewPresentation = { ...state, files: {} };
  let disposed = false;
  let contractRequest = 0;
  let mutations = 0;
  let refresh: Promise<void> | null = null;
  const listeners = new Set<() => void>();
  const treeRemovalListeners = new Set<(roots: ReadonlySet<string>) => void>();
  const files = new Map<string, FileRuntime>();
  const directories = new Map<string, Promise<boolean>>();
  const inScope = (requestEpoch: number) => !disposed && epoch === requestEpoch;
  const inReadScope = (requestEpoch: number, requestReadEpoch: number) =>
    inScope(requestEpoch) && readEpoch === requestReadEpoch;
  const current = (path: string, runtime: FileRuntime) =>
    !disposed && files.get(path) === runtime;
  function presentFile(file: OverviewFileState, previous?: FilePresentation): FilePresentation {
    const { busy, error, failureSource, changedExternally, memory, dirtyOrigin } = file;
    const exists = file.document.exists, isDirty = dirty(file), readOnly = file.document.readOnly === true;
    const paged = file.document.paged;
    if (previous && previous.paged?.size === paged?.size && (!paged || previous.paged?.version === file.document.version) &&
      previous.busy === busy && previous.error === error && previous.failureSource === failureSource &&
      previous.changedExternally === changedExternally && previous.memory === memory &&
      previous.dirtyOrigin === dirtyOrigin && previous.exists === exists && previous.dirty === isDirty && previous.readOnly === readOnly)
      return previous;
    return { busy, error, failureSource, changedExternally, memory, dirtyOrigin, exists, dirty: isDirty, readOnly,
      ...(paged && {paged: {size: paged.size, version: file.document.version}}) };
  }
  const notify = () => { for (const listener of listeners) listener(); };
  const publish = (patch: Partial<OverviewState>) => {
    if (disposed) return;
    state = { ...state, ...patch };
    // Structural operations (open/close, rename, revision) can touch many files.
    const views = patch.files
      ? Object.fromEntries(Object.entries(patch.files).map(([path, file]) =>
          [path, presentFile(file, presentation.files[path])]))
      : presentation.files;
    presentation = { ...state, files: views };
    notify();
  };
  const updateFile = (
    path: string,
    runtime: FileRuntime,
    patch: Partial<OverviewFileState>,
  ) => {
    if (!current(path, runtime)) return;
    const previousText = state.files[path].text;
    const next = { ...state.files[path], ...("error" in patch ? { failureSource: undefined } : {}), ...patch };
    state = { ...state, files: { ...state.files, [path]: next } };
    if (patch.text !== undefined && patch.text !== previousText) runtime.navigationVersion = ++navigationVersion;
    const previous = presentation.files[path];
    const view = presentFile(next, previous);
    if (view !== previous)
      presentation = { ...presentation, files: { ...presentation.files, [path]: view } };
    notify();
  };
  function addFile(path: string, document: OverviewFile) {
    const existing = files.get(path);
    if (existing) {
      // Creating a formerly missing destination must not destroy its open draft.
      const file = state.files[path];
      existing.available = document.exists;
      existing.trashed = false;
      updateFile(path, existing, {
        document,
        error: undefined,
        changedExternally: false,
        ...(!dirty(file)
          ? {
              text: document.text,
              memory: file.text === document.text ? file.memory : {},
            }
          : {}),
      });
      publish({ active: path });
      return existing;
    }
    const runtime: FileRuntime = {
      navigationVersion: ++navigationVersion,
      edits: 0,
      pending: 0,
      available: document.exists,
      tail: Promise.resolve(),
    };
    files.set(path, runtime);
    publish({
      files: {
        ...state.files,
        [path]: { document, text: document.text, memory: {}, busy: false },
      },
      order: [...state.order, path],
      active: path,
    });
    return runtime;
  }
  function withFile<T>(
    path: string,
    fallback: T,
    operation: (runtime: FileRuntime) => Promise<T>,
  ): Promise<T> {
    const runtime = files.get(path);
    if (disposed || !runtime) return Promise.resolve(fallback);
    runtime.pending++;
    updateFile(path, runtime, { busy: true });
    const result = runtime.tail.then(() =>
      current(path, runtime) ? operation(runtime) : fallback,
    );
    runtime.tail = result.catch(() => {});
    return result.finally(() => {
      runtime.pending--;
      updateFile(path, runtime, { busy: runtime.pending > 0 });
    });
  }
  // The file tree tracks paths, not stable filesystem IDs. A complete parent
  // listing is authoritative for its immediate children, never for open drafts.
  function forgetDirectoryBranches(roots: Set<string>) {
    const affected = (p: string) => {
      for (let current = p; current; current = parentPath(current))
        if (roots.has(current)) return true;
      return false;
    };
    const keep = <T>(entries: Record<string, T>): Record<string, T> =>
      Object.fromEntries(Object.entries(entries).filter(([p]) => !affected(p)));
    for (const p of directories.keys()) if (affected(p)) directories.delete(p);
    for (const listener of treeRemovalListeners) listener(roots);
    return {
      directories: keep(state.directories), directoryBusy: keep(state.directoryBusy),
      directoryErrors: keep(state.directoryErrors), directoryFailures: keep(state.directoryFailures),
    };
  }
  function loadDirectory(path: string): Promise<boolean> {
    if (disposed) return Promise.resolve(false);
    const existing = directories.get(path);
    if (existing) return existing;
    const requestEpoch = epoch;
    const requestReadEpoch = readEpoch, issuedOwner = owner;
    let request: Promise<boolean>;
    const stillCurrent = () => inReadScope(requestEpoch, requestReadEpoch) && directories.get(path) === request;
    publish({ directoryBusy: { ...state.directoryBusy, [path]: true } });
    request = (async () => {
      try {
        const directory = await (async () => api.listOverviewDirectory(issuedOwner, path))();
        if (!stillCurrent()) return inReadScope(requestEpoch, requestReadEpoch);
        if (directory.missing && path) {
          publish(forgetDirectoryBranches(new Set([path])));
          // A parent listing already in flight may predate the move.
          const parent = parentPath(path);
          const pending = directories.get(parent);
          if (pending) await pending;
          return inReadScope(requestEpoch, requestReadEpoch) && loadDirectory(parent);
        }
        const old = state.directories[path];
        const nextKinds = new Map(directory.entries.map(e => [e.path, e.kind]));
        const removed = new Set(old?.entries.filter(e => e.kind === "directory" &&
          (nextKinds.has(e.path) ? nextKinds.get(e.path) !== "directory" : !directory.truncated)).map(e => e.path));
        const tree = removed.size ? forgetDirectoryBranches(removed) : state;
        const errors = { ...tree.directoryErrors };
        const failures = { ...tree.directoryFailures };
        delete errors[path];
        delete failures[path];
        publish({
          directories: sameRead(old, directory) ? tree.directories : { ...tree.directories, [path]: directory },
          directoryBusy: tree.directoryBusy, directoryErrors: errors, directoryFailures: failures,
        });
        return true;
      } catch (error) {
        if (!stillCurrent()) return inReadScope(requestEpoch, requestReadEpoch);
        publish({
          directoryErrors: { ...state.directoryErrors, [path]: preparationErrorMessage(error) },
          directoryFailures: { ...state.directoryFailures, [path]: fileFailure(issuedOwner, "file.read", path || ".", error) },
        });
        return false;
      } finally {
        if (stillCurrent()) {
          directories.delete(path);
          publish({ directoryBusy: { ...state.directoryBusy, [path]: false } });
        }
      }
    })();
    directories.set(path, request);
    return request;
  }
  function readFile(
    path: string,
    discard: boolean,
    all: boolean,
  ): Promise<OverviewFileRefreshResult> {
    const requestEpoch = epoch;
    const requestReadEpoch = readEpoch;
    const requestedEdits = files.get(path)?.edits;
    return withFile<OverviewFileRefreshResult>(
      path,
      "failed",
      async (runtime) => {
        if (!inReadScope(requestEpoch, requestReadEpoch)) return "failed";
        const before = state.files[path];
        if (!all && !discard && dirty(before)) return "needs-confirmation";
        const edits = discard ? requestedEdits : runtime.edits;
        const issuedOwner = owner;
        try {
          const document = await api.readOverviewFile(issuedOwner, path);
          if (
            !inReadScope(requestEpoch, requestReadEpoch) ||
            !current(path, runtime)
          )
            return "failed";
          if (!document.exists)
            throw new Error(
              msg("overview.theFileWasDeletedOrIsUnavailableTheDraftIs"),
            );
          runtime.available = true;
          runtime.trashed = false;
          const latest = state.files[path];
          // Even confirmed discard is only permission for the draft seen before await.
          const preserve = runtime.edits !== edits || (all && dirty(latest));
          if (preserve) {
            updateFile(path, runtime, {
              error: undefined,
              changedExternally: document.version !== latest.document.version,
            });
          } else {
            updateFile(path, runtime, {
              document,
              text: document.text,
              error: undefined,
              changedExternally: false,
              memory: latest.text === document.text ? latest.memory : {},
            });
          }
          return "refreshed";
        } catch (error) {
          if (
            inReadScope(requestEpoch, requestReadEpoch) &&
            current(path, runtime)
          ) {
            runtime.available = false;
            updateFile(path, runtime, {
              error: preparationErrorMessage(error),
              failureSource: fileFailure(issuedOwner, "file.read", path, error),
              changedExternally: before.document.exists || dirty(state.files[path]),
            });
          }
          return "failed";
        }
      },
    );
  }
  async function loadSchema(): Promise<boolean> {
    const requestEpoch = epoch;
    const requestReadEpoch = readEpoch, issuedOwner = owner;
    try {
      const schema = await api.readOverviewSchema(issuedOwner);
      if (!inReadScope(requestEpoch, requestReadEpoch)) return false;
      if (!sameRead(state.schema, schema)) publish({ schema, schemaError: "", schemaFailure: undefined });
      else if (state.schemaError) publish({ schemaError: "", schemaFailure: undefined });
      return true;
    } catch (error) {
      if (inReadScope(requestEpoch, requestReadEpoch))
        publish({ schemaError: preparationErrorMessage(error),
          schemaFailure: fileFailure(issuedOwner, "overview.read", msg("overview.refreshOverview"), error) });
      return false;
    }
  }
  async function loadContract(cell: string): Promise<boolean> {
    const request = ++contractRequest, issuedOwner = owner;
    publish({ contractBusy: true, contractError: "", contractFailure: undefined });
    try {
      const contract = await api.readOverviewContract(issuedOwner, cell);
      if (
        disposed ||
        request !== contractRequest ||
        state.contractCell !== cell
      )
        return false;
      if (!sameRead(state.contract, contract)) publish({ contract, contractError: "" });
      return true;
    } catch (error) {
      if (
        !disposed &&
        request === contractRequest &&
        state.contractCell === cell
      )
        publish({ contractError: preparationErrorMessage(error),
          contractFailure: fileFailure(issuedOwner, "overview.read", cell, error) });
      return false;
    } finally {
      if (!disposed && request === contractRequest)
        publish({ contractBusy: false });
    }
  }
  function refreshAll(): Promise<void> {
    if (disposed) return Promise.resolve();
    if (refresh) return refresh;
    const mutation = mutations;
    const requestEpoch = epoch;
    const requestReadEpoch = readEpoch;
    const paths = Object.keys(state.directoryBusy);
    const opened = state.order.filter((p) => !files.get(p)?.trashed);
    const cell = state.contractCell;
    publish({ refreshing: true });
    // Keep bulk refresh below the shared transport's physical-read ceiling.
    // A large expanded tree must not turn healthy folders into failed reads.
    const io = [
      ...paths.map((path) => () => Object.hasOwn(state.directoryBusy, path) ? loadDirectory(path) : Promise.resolve(true)),
      ...opened.map(
        (path) => () =>
          readFile(path, false, true).then((result) => result === "refreshed"),
      ),
    ];
    const refreshIO = async () => {
      let next = 0,
        success = true;
      await Promise.all(
        Array.from({ length: Math.min(4, io.length) }, async () => {
          while (
            next < io.length &&
            inReadScope(requestEpoch, requestReadEpoch)
          ) {
            const job = io[next++];
            const result = await job();
            if (!result) success = false;
          }
        }),
      );
      return success;
    };
    const work = [
      loadSchema(),
      refreshIO(),
      ...(cell === null ? [] : [loadContract(cell)]),
    ];
    const request = Promise.all(work)
      .then((results) => {
        if (inReadScope(requestEpoch, requestReadEpoch))
          publish({
            stale: mutation !== mutations || results.some((result) => !result),
          });
      })
      .finally(() => {
        if (inReadScope(requestEpoch, requestReadEpoch)) {
          refresh = null;
          publish({ refreshing: false });
        }
      });
    refresh = request;
    return request;
  }
  async function changed(path: string) {
    if (disposed) return;
    const requestEpoch = epoch;
    mutations++;
    publish({ stale: true });
    onMutation?.();
    const parent = parentPath(path);
    if (Object.hasOwn(state.directoryBusy, parent)) {
      // A pre-write directory read is not a post-write refresh.
      const pending = directories.get(parent);
      if (pending) await pending;
      if (inScope(requestEpoch)) await loadDirectory(parent);
    }
  }
  async function create(
    path: string,
    kind: "file" | "directory",
    text?: string,
    operation: "file.create" | "file.copy" = "file.create",
  ): Promise<boolean> {
    if (disposed) return false;
    const release = beginEditorMutation(owner, [path]);
    if (!release) return false;
    const requestEpoch = epoch, issuedOwner = owner;
    try {
      publish({ creationError: "", creationFailure: undefined });
      const document = await api.createOverviewEntry(issuedOwner, path, kind, text);
      if (!inScope(requestEpoch)) return false;
      if (kind === "file") {
        if (!document?.exists) throw new Error(msg("overview.couldNotCreateFile"));
        addFile(path, document);
      }
      await changed(path);
      return !disposed;
    } catch (error) {
      if (inScope(requestEpoch)) publish({ creationError: preparationErrorMessage(error),
        creationFailure: fileFailure(issuedOwner, operation, path) });
      return false;
    } finally {
      release();
    }
  }
  return {
    beginEditorMutation,
    isPublicationLocked,
    getSnapshot: () => state,
    getPresentation: () => presentation,
    sessionScope: () => owner,
    /** Revision changes retain drafts; a different logical owner needs its own store. */
    setScope(scope: ScopeRef) {
      if (disposed) return;
      if (typeof owner === "string" || typeof scope === "string") {
        if (owner !== scope)
          throw new Error(
            msg("overview.aDifferentContextRequiresASeparateOverviewState"),
          );
        return;
      }
      if (
        ["projectId", "year", "topic", "branch", "contextId"].some(
          (key) =>
            owner[key as keyof typeof owner] !==
            scope[key as keyof typeof scope],
        )
      )
        throw new Error(msg("overview.aDifferentContextRequiresASeparateOverviewState"));
      if (owner.revision === scope.revision) return;
      owner = { ...scope };
      epoch++;
      contractRequest++;
      refresh = null;
      directories.clear();
      // Old queues stay attached to old tab identities, so fresh reads never wait
      // for an obsolete revision and old replies cannot clear a new busy state.
      for (const [path, runtime] of files) {
        files.set(path, { ...runtime, pending: 0, tail: Promise.resolve() });
      }
      publish({
        files: Object.fromEntries(
          Object.entries(state.files).map(([path, file]) => [
            path,
            { ...file, busy: false },
          ]),
        ),
        directoryBusy: Object.fromEntries(
          Object.keys(state.directoryBusy).map((path) => [path, false]),
        ),
        contractBusy: false,
        refreshing: false,
        stale: true,
      });
    },
    subscribe(listener: () => void) {
      if (!disposed) listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    onDirectoriesRemoved(listener: (roots: ReadonlySet<string>) => void) {
      if (!disposed) treeRemovalListeners.add(listener);
      return () => { treeRemovalListeners.delete(listener); };
    },
    loadDirectory,
    /** Complete replacement set for this owner at query time, including hidden drafts. */
    navigationDocuments(languageForPath: (path: string) => string | null) {
      return state.order.flatMap(path => {
        const runtime = files.get(path), file = state.files[path], languageId = languageForPath(path);
        if (!runtime?.available || !file.document.exists || file.document.readOnly || !languageId ||
          (dirty(file) && file.dirtyOrigin && !sameOverviewOwner(owner, file.dirtyOrigin))) return [];
        return [{ path, languageId, version: runtime.navigationVersion, text: file.text }];
      });
    },
    /** Unlike opening a tree item, do not activate a placeholder tab: a refused
     * read or superseded definition must leave both selection and history alone. */
    async revealNavigationFile(
      path: string,
      valid: () => boolean,
      beforeReveal: (text: string, diskVersion: string) => boolean,
    ) {
      const requestEpoch = epoch, requestReadEpoch = readEpoch;
      const admissible = () => inReadScope(requestEpoch, requestReadEpoch) && valid();
      if (!admissible()) return false;
      const runtime = files.get(path);
      if (runtime) {
        const file = state.files[path];
        if (!runtime.available || runtime.pending || !file.document.exists || file.document.paged ||
          (dirty(file) && file.dirtyOrigin && !sameOverviewOwner(owner, file.dirtyOrigin)) ||
          !beforeReveal(file.text, file.document.version)) return false;
        if (state.active !== path) publish({ active: path });
      } else {
        try {
          const document = await api.readOverviewFile(owner, path);
          if (!admissible() || files.has(path) || !document.exists || document.paged || document.relativePath !== path ||
            !beforeReveal(document.text, document.version)) return false;
          addFile(path, document);
        } catch { return false; }
      }
      return true;
    },
    async open(path: string) {
      if (disposed) return;
      if (files.has(path)) {
        publish({ active: path });
        return;
      }
      addFile(path, {
        text: "",
        version: "missing",
        relativePath: path,
        exists: false,
      });
      await readFile(path, false, true);
    },
    activate(path: string) {
      if (!disposed && files.has(path) && state.active !== path)
        publish({ active: path });
    },
    edit(path: string, text: string) {
      if (state.files[path]?.document.readOnly || isPublicationLocked(path)) return;
      const runtime = files.get(path);
      if (!disposed && runtime) {
        runtime.edits++;
        const before = state.files[path];
        const wasDirty = presentation.files[path].dirty;
        const dirtyOrigin = text === before.document.text
          ? undefined
          : wasDirty ? before.dirtyOrigin ?? owner : owner;
        updateFile(path, runtime, { text, dirtyOrigin });
      }
    },
    /** Read-only confirmation before a multi-file write; no refresh/discard.
     * When another editor has just saved the identical buffer, adopt that
     * verified baseline instead of issuing a second write with a stale token. */
    async verifyDiskForLeave(path: string, adopt = false): Promise<boolean> {
      const result = await withFile<boolean | null>(
        path,
        null,
        async (runtime) => {
          if (!runtime.available || !state.files[path].document.exists)
            throw Error(msg("overview.theFileIsUnavailableYourEditsRemainInTheEditor"));
          const checked = state.files[path],
            edits = runtime.edits;
          const disk = await api.readOverviewFile(owner, path);
          if (!current(path, runtime) || runtime.edits !== edits)
            throw Error(
              msg("overview.theFileChangedDuringVerificationYourEditsRemainInThe"),
            );
          // A paged document contains metadata, not an empty file.
          const identical = disk.exists && !disk.paged && disk.text === checked.text;
          if (
            (!identical &&
              (adopt || disk.version !== checked.document.version)) ||
            !disk.exists
          )
            throw Error(
              msg("overview.saveConflictTheFileChangedOnDiskTheFileWas"),
            );
          if (adopt)
            updateFile(path, runtime, {
              document: disk,
              dirtyOrigin: undefined,
              error: undefined,
              changedExternally: false,
            });
          return identical;
        },
      );
      if (result === null)
        throw Error(
          msg("overview.theFileOrItsWorkspaceChangedYourEditsWereNot"),
        );
      return result;
    },
    /** Serialize the whole review → publish → readback interval with editor
     * saves and assistant publications. Keep any unrelated unsaved buffer. */
    async withChangeBlock(
      path: string, scope: ScopeRef, text: string,
      run: (context: {
        document: OverviewFile;
        check: () => void;
        accept: (document: OverviewFile, draft: string) => void;
        invalidate: () => void;
      }) => Promise<void>,
    ) {
      const stale = () => Error(msg("gitHost.hunkChanged"));
      const initial = state.files[path];
      if (disposed || !initial || initial.busy || owner !== scope || initial.document.readOnly ||
          initial.changedExternally || !initial.document.exists || initial.text !== text ||
          (initial.dirtyOrigin && !sameOverviewOwner(initial.dirtyOrigin, owner))) throw stale();
      const release = beginEditorMutation(owner, [path]);
      if (!release) throw stale();
      let mutated = false;
      try {
        const done = await withFile(path, false, async runtime => {
          const edits = runtime.edits;
          let baseline = initial.document;
          const check = () => {
            if (!current(path, runtime) || !runtime.available || owner !== scope ||
                runtime.edits !== edits || state.files[path].document !== baseline ||
                state.files[path].changedExternally) throw stale();
          };
          check();
          await run({
            document: baseline, check,
            accept(document, draft) {
              check();
              if (!document.exists || document.readOnly || document.paged || document.relativePath !== path)
                throw stale();
              if (state.files[path].text !== draft) runtime.edits++;
              baseline = document;
              updateFile(path, runtime, {
                document, text: draft, dirtyOrigin: draft === document.text ? undefined : scope,
                error: undefined, changedExternally: false,
              });
            },
            invalidate() { mutated = true; },
          });
          return true;
        });
        if (!done) throw stale();
      } finally {
        release();
        if (mutated && owner === scope) await changed(path);
      }
    },
    async save(path: string, confirmedText?: string): Promise<boolean> {
      if (state.files[path]?.document.readOnly) return false;
      const release = beginEditorMutation(owner, [path]);
      if (!release) return false;
      try {
        return await withFile(path, false, async (runtime) => {
          const requestEpoch = epoch;
          const file = state.files[path];
          if (confirmedText !== undefined && file.text !== confirmedText) {
            updateFile(path, runtime, {
              error: msg("overview.thereAreNewEditsReviewThemBeforeSaving"),
            });
            return false;
          }
          if (!runtime.available || !file.document.exists) {
            updateFile(path, runtime, {
              error:
                file.error ||
                msg("overview.theFileIsUnavailableReloadItOrSaveACopy"),
            });
            return false;
          }
          const issuedOwner = owner;
          try {
            const document = await api.saveOverviewFile(
              issuedOwner,
              path,
              file.text,
              file.document.version,
            );
            if (!inScope(requestEpoch)) return false;
            if (current(path, runtime)) {
              runtime.available = document.exists;
              updateFile(path, runtime, {
                document,
                error: undefined,
                changedExternally: false,
              });
            }
            await changed(path);
            return !disposed;
          } catch (error) {
            updateFile(path, runtime, { error: documentSaveErrorMessage(error),
              failureSource: fileFailure(issuedOwner, "file.save", path) });
            return false;
          }
        });
      } finally {
        release();
      }
    },
    refreshFile(
      path: string,
      discard = false,
    ): Promise<OverviewFileRefreshResult> {
      const runtime = files.get(path);
      if (!disposed && runtime && !discard && dirty(state.files[path]))
        return Promise.resolve("needs-confirmation");
      return readFile(path, discard, false);
    },
    refreshAll,
    /** Invalidate cancelled reads synchronously, without invalidating writes or drafts. */
    suspendReads() {
      if (disposed) return;
      readEpoch++;
      contractRequest++;
      refresh = null;
      directories.clear();
      publish({
        directoryBusy: Object.fromEntries(
          Object.keys(state.directoryBusy).map((path) => [path, false]),
        ),
        contractBusy: false,
        refreshing: false,
        stale: true,
      });
    },
    showContract(cell: string): Promise<boolean> {
      if (disposed) return Promise.resolve(false);
      publish({
        contractCell: cell,
        contract: state.contractCell === cell ? state.contract : null,
        contractError: "",
        contractFailure: undefined,
      });
      return loadContract(cell);
    },
    closeContract() {
      contractRequest++;
      publish({
        contractCell: null,
        contract: null,
        contractError: "",
        contractFailure: undefined,
        contractBusy: false,
      });
    },
    close(paths: readonly string[], discard = false): boolean {
      if (disposed) return false;
      if (
        !discard &&
        paths.some((path) => files.has(path) && dirty(state.files[path]))
      )
        return false;
      const closed = new Set(paths);
      const remaining = { ...state.files };
      for (const path of paths) {
        files.delete(path);
        delete remaining[path];
      }
      const order = state.order.filter((path) => !closed.has(path));
      publish({
        files: remaining,
        order,
        active:
          state.active && !closed.has(state.active)
            ? state.active
            : (order.at(-1) ?? null),
      });
      return true;
    },
    async refreshCreatedFileDirectories(expectedOwner: ScopeRef, file?: string) {
      if (disposed || !sameOverviewOwner(owner, expectedOwner)) return;
      const requestEpoch = epoch, requestReadEpoch = readEpoch;
      const loaded = new Set([...Object.keys(state.directories), ...directories.keys()]);
      const paths = [...loaded].filter(path => file === undefined || path === "" || file.startsWith(path + "/"));
      await Promise.all(paths.map(async (path) => {
        // A list already in flight might describe the pre-creation disk.
        await directories.get(path);
        if (inReadScope(requestEpoch, requestReadEpoch)) await loadDirectory(path);
      }));
    },
    /** Paste adds disk entries; open source drafts and editor history keep their ownership. */
    async applyPaste(paths: string[], expectedOwner: ScopeRef) {
      if (disposed || !sameOverviewOwner(owner, expectedOwner)) return;
      const requestEpoch = epoch;
      readEpoch++;
      contractRequest++;
      refresh = null;
      directories.clear();
      if (paths.length) mutations++;
      publish({
        stale: true, refreshing: false, contractBusy: false,
        directoryBusy: Object.fromEntries(Object.keys(state.directoryBusy).map(p => [p, false])),
        directoryErrors: {},
        directoryFailures: {},
      });
      if (paths.length) onMutation?.();
      for (const p of new Set(paths.map(parentPath))) {
        if (!inScope(requestEpoch)) return;
        await loadDirectory(p);
      }
      if (inScope(requestEpoch)) await refreshAll();
    },
    async applyFileAction(
      kind: "trash" | "rename",
      paths: string[],
      destination?: string,
    ) {
      if (disposed || !paths.length) return;
      const requestEpoch = epoch;
      readEpoch++;
      contractRequest++;
      refresh = null;
      directories.clear();
      const inside = (p: string, root: string) =>
        p === root || p.startsWith(root + "/");
      const affected = state.order.filter((p) =>
        paths.some((root) => inside(p, root)),
      );
      const renamed = new Map<string, OverviewFile>();
      if (kind === "rename" && destination) {
        for (const p of affected) {
          const target = destination + p.slice(paths[0].length);
          try {
            renamed.set(p, await api.readOverviewFile(owner, target));
          } catch {
            /* Keep the draft, but never reuse a stale baseline. */
          }
        }
      }
      if (!inScope(requestEpoch)) return;
      const next = { ...state.files };
      let order = [...state.order],
        active = state.active;
      const collisions: string[] = [];
      for (const p of affected) {
        const file = next[p],
          runtime = files.get(p);
        if (!file || !runtime) continue;
        if (kind === "rename" && destination) {
          const target = destination + p.slice(paths[0].length);
          if (files.has(target) && !affected.includes(target)) {
            collisions.push(target);
            files.set(p, {
              ...runtime,
              available: false,
              trashed: true,
              pending: 0,
              tail: Promise.resolve(),
            });
            next[p] = {
              ...file,
              document: { ...file.document, exists: false, version: "missing" },
              busy: false,
              changedExternally: true,
              error: msg("overview.theFileWasRenamedToButThatNameIsAlready", { target: String(target) }),
            };
            continue;
          }
          const document = renamed.get(p) ?? {
            ...file.document,
            relativePath: target,
            exists: false,
            version: "missing",
          };
          files.delete(p);
          files.set(target, {
            ...runtime, navigationVersion: ++navigationVersion,
            available: document.exists,
            trashed: false,
            pending: 0,
            tail: Promise.resolve(),
          });
          delete next[p];
          next[target] = {
            ...file,
            // A metadata-only read cannot supply a new baseline for an editable draft.
            document: document.paged && dirty(file)
              ? { ...file.document, relativePath: target }
              : document,
            text: dirty(file)
              ? file.text
              : document.exists
                ? document.text
                : file.text,
            busy: false,
            error: document.exists
              ? undefined
              : msg("overview.theFileWasRenamedButCouldNotBeReadAgain"),
            changedExternally: !document.exists,
          };
          order = order.map((v) => (v === p ? target : v));
          if (active === p) active = target;
        } else if (dirty(file)) {
          files.set(p, {
            ...runtime,
            available: false,
            trashed: true,
            pending: 0,
            tail: Promise.resolve(),
          });
          next[p] = {
            ...file,
            document: { ...file.document, exists: false, version: "missing" },
            busy: false,
            changedExternally: true,
            error:
              msg("overview.theFileWasMovedToTheTrashUnsavedTextWas"),
          };
        } else {
          files.delete(p);
          delete next[p];
          order = order.filter((v) => v !== p);
          if (active === p) active = null;
        }
      }
      mutations++;
      const contractAffected =
        state.contractCell &&
        paths.some((root) => inside(state.contractCell!, root));
      publish({
        ...(contractAffected
          ? {
              contractCell:
                kind === "rename" && destination
                  ? destination + state.contractCell!.slice(paths[0].length)
                  : null,
              contract: null,
              contractError: "",
              contractFailure: undefined,
            }
          : {}),
        files: next,
        order,
        active: active ?? order.at(-1) ?? null,
        stale: true,
        refreshing: false,
        contractBusy: false,
        directories: Object.fromEntries(
          Object.entries(state.directories).filter(
            ([p]) => !paths.some((root) => inside(p, root)),
          ),
        ),
        directoryBusy: Object.fromEntries(
          Object.keys(state.directoryBusy)
            .filter((p) => !paths.some((root) => inside(p, root)))
            .map((p) => [p, false]),
        ),
        directoryErrors: {},
        directoryFailures: {},
      });
      onMutation?.();
      for (const p of new Set([
        ...paths.map(parentPath),
        ...(destination ? [parentPath(destination)] : []),
      ]))
        await loadDirectory(p);
      await refreshAll();
      if (collisions.length)
        throw Error(
          msg("overview.theFileWasRenamedConflictingOpenDraftsWereKeptSeparately"),
        );
    },
    create,
    async saveCopy(path: string, destination: string): Promise<boolean> {
      const release = beginEditorMutation(owner, [destination]);
      if (!release) return false;
      try {
        return await withFile(path, false, async (runtime) => {
          if (state.files[path].document.paged) return false;
          const text = state.files[path].text;
          const created = await create(destination, "file", text, "file.copy");
          if (!created && current(path, runtime))
            updateFile(path, runtime, { error: state.creationError, failureSource: state.creationFailure });
          return created;
        });
      } finally {
        release();
      }
    },
    dispose() {
      disposed = true;
      contractRequest++;
      listeners.clear();
      treeRemovalListeners.clear();
      files.clear();
    },
  };
}
export type OverviewStore = ReturnType<typeof createOverviewStore>;
