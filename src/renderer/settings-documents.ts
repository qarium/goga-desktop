import type {ProcessChange,ProcessTarget} from "../shared/process-group";
import { t as msg } from "../shared/i18n";
import {
  DocumentRenameNotReady,
  documentSaveErrorMessage,
  preparationErrorMessage,
} from "./preparation-error";
import type { SettingsConflict } from "./project-settings-save";
import type { ProjectSettings, ProjectSettingsView } from "../shared/types";
import type { TopicContextRef } from "../shared/worktrees";
import type { DesktopDiagnosticOperation } from "../shared/desktop-diagnostics";
import type { FailureSource } from "./assistant/failure-evidence";
import type { ScopeRef } from "../shared/context";
import type { createOpenCodeEditorLeaseGate } from "./assistant/opencode-editor-leases";
import { contextRef, contextRequestKey } from "./topic-context";
import { readRequest } from "./read-request";
import {
  isDeletableDocument,
  type DeletionTicket,
} from "../shared/document-deletion";
import type { SettingsFile, SettingsKind } from "../shared/bridge";
import {
  DOCUMENT_SAVE_CONFLICT_PREFIX,
  renamedProjectDocumentTarget,
  isProjectWorkflowName,
  isProjectProfileName,
  projectWorkflowAliasKey,
  isProjectPipelineName,
  isProjectToolName,
  isProjectToolPath,
  projectPipelineAliasKey,
} from "../shared/project-documents";
import type {
  ProjectWorkflow,
  ProjectTool,
  ProjectDocument,
  ProjectDocumentTarget,
} from "../shared/project-documents";
export type DocumentSource =
  | { scope: "home"; kind: SettingsKind; name?: string }
  | {
      scope: "project";
      projectId: string;
      context?: TopicContextRef;
      target: ProjectDocumentTarget;
    };
function editorPath(target: ProjectDocumentTarget, document?: DocumentDraft["document"]) {
  return document?.relativePath || (target.kind === "tool" ? `.goga/tools/${target.tool}/${target.path}`
    : target.kind === "config" ? ".goga/config.yml" : target.kind === "dockerfile" ? target.path
    : `.goga/${target.kind}s/${target.name}.yml`);
}
function documentFailure(
  source: DocumentSource,
  diagnosticOperation: DesktopDiagnosticOperation,
  document?: DocumentDraft["document"],
): FailureSource | undefined {
  return source.scope === "project" ? {
    owner: source.context ? contextRef(source.context) : source.projectId,
    occurrenceId: crypto.randomUUID(),
    diagnosticOperation,
    action: editorPath(source.target, document),
  } : undefined;
}
export const documentScopeId = (scope: ScopeRef) =>
  typeof scope === "string" ? scope : contextRequestKey(scope);
export const documentKey = (source: DocumentSource) =>
  JSON.stringify(
    source.scope === "home"
      ? ["home", source.kind, source.name ?? ""]
      : [
          "project",
          documentScopeId(source.context ?? source.projectId),
          source.target.kind,
          source.target.kind === "tool"
            ? source.target.tool
            : source.target.kind === "workflow" ||
                source.target.kind === "pipeline" ||
                source.target.kind === "profile"
              ? source.target.name
              : "",
          source.target.kind === "tool" || source.target.kind === "dockerfile"
            ? source.target.path
            : source.target.kind === "workflow" ||
                source.target.kind === "pipeline" ||
                source.target.kind === "profile"
              ? `.goga/${source.target.kind}s/${source.target.name}.yml`
              : "",
        ],
  );
// App-owned, memory-only registry form drafts. The registry itself is shared by
// projectId, but each exact file-validation scope owns its draft and base version.
export interface RegistrySettingsDraft {
  conflict?: SettingsConflict;
  doc: ProjectSettingsView | null;
  value: ProjectSettings | null;
  timeoutDraft: string;
  inputErrors: Record<number, string>;
  error: string;
  notice: string;
  saving: boolean;
}
const emptyRegistryDraft: RegistrySettingsDraft = {
  doc: null,
  value: null,
  timeoutDraft: "",
  inputErrors: {},
  error: "",
  notice: "",
  saving: false,
};
export interface DocumentDeletion {
  ticket: DeletionTicket;
  memoryOnly: boolean;
}
export interface DocumentDraft {
  /** Actual successful project write time; UI confirmation must not replay on reveal. */
  savedAt?: number;
  /** Semantic notice type: presentation copy never controls the save lifecycle. */
  noticeKind?: "saved" | "warning";
  memoryOnly?: boolean;
  /** Include a switched-away Processes edit in that working copy’s next Save all. */
  processDraft?: boolean;
  preparing?: boolean;
  deleting?: boolean;
  renaming?: boolean;
  deletion?: DocumentDeletion;
  document?: SettingsFile & Partial<ProjectDocument>;
  text: string;
  busy: boolean;
  saving?: boolean;
  reloading?: boolean;
  reloadError?: string;
  failureSource?: FailureSource;
  error: string;
  notice: string;
}
export interface WorkflowSelection {
  creating: boolean;
  name: string;
  selected: string;
  drafts: string[];
}
const emptyWorkflow: WorkflowSelection = {
  creating: false,
  name: "",
  selected: "",
  drafts: [],
};
const empty: DocumentDraft = { text: "", busy: false, error: "", notice: "" };
const message = (e: unknown) => (e instanceof Error ? e.message : String(e));
// Owned by App: raw documents survive every settings navigation, never persisted
// implicitly. Operation results are keyed to the captured source, not the selection.
type EditorMutationGate = Pick<ReturnType<typeof createOpenCodeEditorLeaseGate>,
  "beginEditorMutation" | "isLocked">;

export function createSettingsDocuments(opencode?: EditorMutationGate) {
  const noReservation = () => {};
  const refusal = () => Error(msg("assistant.stale"));
  function beginMutation(source: DocumentSource, paths: string[]) {
    return source.scope === "project" && source.context && opencode
      ? opencode.beginEditorMutation(source.context, paths)
      : noReservation;
  }
  function isPublicationLocked(source: DocumentSource): boolean {
    return source.scope === "project" && !!source.context && !!opencode &&
      opencode.isLocked(source.context, editorPath(source.target, get(source).document));
  }
  const entries = new Map<string, DocumentDraft>();
  const sources = new Map<string, DocumentSource>();
  // Opaque, session-only buffer identity. Closing/reopening a source with the
  // same filename must not redirect a stale Home shortcut to its replacement.
  let sequence = 0;
  const instances = new Map<string, { serial: number }>();
  const selectedTools = new Map<string, string>();
  function trackSource(source: DocumentSource) {
    const key = documentKey(source);
    sources.set(key, source);
    if (source.scope === "project" && !instances.has(key))
      instances.set(key, { serial: ++sequence });
  }
  const loads = new Map<string, Promise<SettingsFile>>();
  const dockerfiles = new Map<
    string,
    import("../shared/project-documents").ProjectDockerfile
  >();
  const registryDrafts = new Map<string, RegistrySettingsDraft>();
  function writeActivity(): "idle" | "project-save" | "other" {
    let activity: "idle" | "project-save" = "idle";
    for (const [key, draft] of entries) {
      if (draft.deleting || draft.renaming) return "other";
      if (!draft.saving) continue;
      if (sources.get(key)?.scope !== "project") return "other";
      activity = "project-save";
    }
    for (const draft of registryDrafts.values())
      if (draft.saving) return "other";
    return activity;
  }
  const listeners = new Set<() => void>();
  const selections = new Map<string, WorkflowSelection>();
  const revisions = new Map<string, { value: number; lastNonSave: number; config: number }>();
  function advanceRevision(id: string, reason: "save" | "other", configChanged = false) {
    const previous = revisions.get(id);
    const value = (previous?.value ?? 0) + 1;
    revisions.set(id, {
      value,
      lastNonSave: reason === "other" ? value : (previous?.lastNonSave ?? 0),
      config: configChanged ? value : (previous?.config ?? 0),
    });
  }
  const toolSelections = new Map<string, WorkflowSelection>();
  const toolSelectionKey = (scope: ScopeRef, tool: string) =>
    JSON.stringify([documentScopeId(scope), tool]);
  const toolState = (scope: ScopeRef, tool: string) =>
    toolSelections.get(toolSelectionKey(scope, tool)) ?? emptyWorkflow;
  function updateTool(
    scope: ScopeRef,
    tool: string,
    patch: Partial<WorkflowSelection>,
  ) {
    toolSelections.set(toolSelectionKey(scope, tool), {
      ...toolState(scope, tool),
      ...patch,
    });
    listeners.forEach((fn) => fn());
  }
  let homeRevision = 0;
  let removalRevision = 0;
  const removed = new Map<string, number>();
  function invalidate(
    source: DocumentSource,
    reason: "save" | "other" = "other",
  ) {
    if (source.scope === "home") homeRevision++;
    else
      advanceRevision(
        documentScopeId(source.context ?? source.projectId),
        reason,
        source.target.kind === "config",
      );
  }
  function remove(source: DocumentSource) {
    removalRevision++;
    entries.delete(documentKey(source));
    instances.delete(documentKey(source));
    sources.delete(documentKey(source));
    removed.set(documentKey(source), removalRevision);
    if (source.scope === "project" && source.target.kind === "tool") {
      const scope = source.context ?? source.projectId;
      const { tool, path } = source.target;
      const state = toolState(scope, tool);
      toolSelections.set(toolSelectionKey(scope, tool), {
        ...state,
        drafts: state.drafts.filter((item) => item !== path),
        selected: state.selected === path ? "" : state.selected,
      });
    }
    if (
      source.scope === "project" &&
      (source.target.kind === "workflow" ||
        source.target.kind === "pipeline" ||
        source.target.kind === "profile")
    ) {
      const name = source.target.name;
      const state = flatState(
        source.context ?? source.projectId,
        source.target.kind,
      );
      selections.set(
        JSON.stringify([
          documentScopeId(source.context ?? source.projectId),
          source.target.kind,
        ]),
        {
          ...state,
          drafts: state.drafts.filter((item) => item !== name),
          selected: state.selected === source.target.name ? "" : state.selected,
        },
      );
    }
  }
  type FlatKind = "workflow" | "pipeline" | "profile";
  const flatState = (projectId: ScopeRef, kind: FlatKind) =>
    selections.get(JSON.stringify([documentScopeId(projectId), kind])) ??
    emptyWorkflow;
  function updateFlat(
    projectId: ScopeRef,
    kind: FlatKind,
    patch: Partial<WorkflowSelection>,
  ) {
    selections.set(JSON.stringify([documentScopeId(projectId), kind]), {
      ...flatState(projectId, kind),
      ...patch,
    });
    listeners.forEach((fn) => fn());
  }
  const workflowState = (projectId: ScopeRef) =>
    flatState(projectId, "workflow");
  const pipelineState = (projectId: ScopeRef) =>
    flatState(projectId, "pipeline");
  const updateWorkflow = (
    projectId: ScopeRef,
    patch: Partial<WorkflowSelection>,
  ) => updateFlat(projectId, "workflow", patch);
  const updatePipeline = (
    projectId: ScopeRef,
    patch: Partial<WorkflowSelection>,
  ) => updateFlat(projectId, "pipeline", patch);
  const get = (source: DocumentSource) =>
    entries.get(documentKey(source)) ?? empty;
  function put(source: DocumentSource, value: DocumentDraft) {
    trackSource(source);
    removed.delete(documentKey(source));
    entries.set(documentKey(source), value);
    clearCleanProcessGroup(linkedGroups.get(documentKey(source)));
    if (
      source.scope === "project" &&
      (source.target.kind === "workflow" ||
        source.target.kind === "pipeline" ||
        source.target.kind === "profile")
    ) {
      const state = flatState(
        source.context ?? source.projectId,
        source.target.kind,
      );
      if (!state.drafts.includes(source.target.name))
        selections.set(
          JSON.stringify([
            documentScopeId(source.context ?? source.projectId),
            source.target.kind,
          ]),
          {
            ...state,
            drafts: [...state.drafts, source.target.name],
          },
        );
    }
    listeners.forEach((fn) => fn());
  }
  // Initial open and explicit reload use the same scoped read. Only the exact
  // pending entry can adopt its result; a new edit or a checkout supersedes it.
  async function readIntoEditor(source: DocumentSource, before: DocumentDraft) {
    const key = documentKey(source);
    const reloading = !!before.document;
    const pending = {
      ...before,
      busy: true,
      reloading,
      deletion: undefined,
      error: "",
      reloadError: undefined,
      notice: "",
    };
    put(source, pending);
    let loading: Promise<NonNullable<DocumentDraft["document"]>> | undefined;
    try {
      loading =
        source.scope === "home"
          ? readRequest("readSettings", source.kind, source.name)
          : readRequest(
              "readProjectDocument",
              source.context ? contextRef(source.context) : source.projectId,
              source.target,
            );
      loads.set(key, loading);
      const document = await loading;
      if (get(source) !== pending) return;
      if (
        reloading &&
        before.document?.exists !== false &&
        document.exists === false
      )
        throw new Error(msg("workspace.theFileNoLongerExistsOnDisk"));
      put(source, {
        document,
        text: document.text,
        busy: false,
        error: "",
        notice: "",
      });
    } catch (e) {
      if (get(source) === pending) {
        const reason = preparationErrorMessage(e);
        put(source, {
          ...before,
          busy: false,
          reloading: false,
          deletion: undefined,
          failureSource: documentFailure(source, "file.read", before.document),
          ...(reloading
            ? {
                reloadError: msg("workspace.couldNotRefreshTheFileEditorTextHasNotChanged", { reason: String(reason) }),
              }
            : { error: reason }),
        });
      }
    } finally {
      if (loads.get(key) === loading) loads.delete(key);
    }
  }
  const flatNameInUse = (kind: FlatKind) =>
    Error(msg(`workspace.nameInUse.${kind}`));
  function availableFlatSource(
    kind: FlatKind,
    projectId: ScopeRef,
    name: string,
    catalog: ProjectWorkflow[],
  ): Extract<DocumentSource, { scope: "project" }> {
    const validName =
      kind === "profile"
        ? isProjectProfileName
        : kind === "pipeline"
          ? isProjectPipelineName
          : isProjectWorkflowName;
    const aliasKey =
      kind === "pipeline" ? projectPipelineAliasKey : projectWorkflowAliasKey;
    if (!validName(name))
      throw new Error(
        msg("workspace.invalidNameEnterANameWithoutAnExtensionSpacesOr", { value1: String(kind === "profile" ? msg("workspace.profile2") : kind === "pipeline" ? msg("workspace.pipeline") : msg("workspace.workflow")) }),
      );
    const state = flatState(projectId, kind);
    const existingNames = [...entries.keys()]
      .map((key) => JSON.parse(key) as string[])
      .filter(
        (parts) =>
          parts[0] === "project" &&
          parts[1] === documentScopeId(projectId) &&
          parts[2] === kind,
      )
      .map((parts) => parts[3]);
    const alias = aliasKey(`${name}.yml`);
    const filenames = [
      ...catalog.map((item) => item.path.split("/").pop()!),
      ...state.drafts.map((item) => `${item}.yml`),
      ...existingNames.map((item) => `${item}.yml`),
    ];
    if (filenames.some((filename) => aliasKey(filename) === alias))
      throw flatNameInUse(kind);
    return {
      scope: "project",
      projectId:
        typeof projectId === "string" ? projectId : projectId.projectId,
      ...(typeof projectId === "string"
        ? {}
        : { context: contextRef(projectId) }),
      target: { kind, name },
    };
  }
  function createFlat(
    kind: FlatKind,
    projectId: ScopeRef,
    name: string,
    catalog: ProjectWorkflow[],
  ) {
    const source = availableFlatSource(kind, projectId, name, catalog);
    if (isPublicationLocked(source)) throw refusal();
    const state = flatState(projectId, kind);
    // Never read or write a file while creating an explicit in-memory draft.
    trackSource(source);
    removed.delete(documentKey(source));
    entries.set(documentKey(source), {
      ...empty,
      memoryOnly: true,
      document: {
        text: "",
        exists: false,
        version: "missing",
        relativePath: `.goga/${kind}s/${name}.yml`,
      },
    });
    updateFlat(projectId, kind, {
      drafts: [...state.drafts, name],
      selected: name,
      creating: false,
      name: "",
    });
  }
  // A graph edit may span the pipeline and its workflow. All entry points
  // (including the Settings/Home leave guard) commit that change set as one.
  const linkedGroups = new Map<string, Set<string>>();
  type LocalSource = Extract<DocumentSource, { scope: "project" }>;
  function processSource(scope: ScopeRef, target: ProcessTarget): LocalSource {
    return {
      scope: "project",
      projectId: typeof scope === "string" ? scope : scope.projectId,
      ...(typeof scope === "string" ? {} : { context: scope }),
      target,
    };
  }
  function clearCleanProcessGroup(keys?: Set<string>) {
    if (
      !keys ||
      ![...keys].every((key) => {
        const d = entries.get(key);
        return d?.document && !d.memoryOnly && d.text === d.document.text;
      })
    )
      return;
    for (const key of keys) linkedGroups.delete(key);
  }
  function linkProcessGroup(scope: ScopeRef, targets: ProcessTarget[]) {
    const keys = new Set<string>();
    for (const target of targets) {
      const key = documentKey(processSource(scope, target));
      keys.add(key);
      for (const existing of linkedGroups.get(key) ?? []) keys.add(existing);
    }
    if (keys.size > 1) {
      for (const key of keys) linkedGroups.set(key, keys);
      clearCleanProcessGroup(keys);
    }
  }
  function currentGroup(source: DocumentSource): ProcessChange[] {
    return [...(linkedGroups.get(documentKey(source)) ?? [])].map((key) => {
      const s = sources.get(key),
        d = entries.get(key);
      if (
        !s ||
        s.scope !== "project" ||
        !["pipeline", "workflow", "profile"].includes(s.target.kind) ||
        !d?.document
      )
        throw Error(
          msg("workspace.theDraftChangedReviewYourEditsBeforeSaving"),
        );
      return {
        target: s.target as ProcessTarget,
        text: d.text,
        version: d.document.version,
      };
    });
  }
  // Subscribe to dirty buffers owned by this Processes view (plus its visible
  // shared editors), not every Settings/Home draft of the same document type.
  function processSaveReader(scope: ScopeRef, visible: DocumentSource[]) {
    const owner = documentScopeId(scope);
    const selected = new Set(visible.map(documentKey));
    type Item = {
      target: ProcessTarget;
      entry: DocumentDraft;
      locked: boolean;
    };
    let previous: Item[] = [];
    return () => {
      const keys = new Set<string>();
      for (const [key, source] of sources) {
        if (
          source.scope !== "project" ||
          documentScopeId(source.context ?? source.projectId) !== owner ||
          !(
            source.target.kind === "pipeline" ||
            source.target.kind === "workflow" ||
            source.target.kind === "profile"
          )
        )
          continue;
        const entry = entries.get(key);
        if (
          !entry?.document ||
          (!entry.processDraft && !selected.has(key)) ||
          (entry.text === entry.document.text && (!entry.memoryOnly || entry.processDraft === false))
        )
          continue;
        keys.add(key);
        for (const member of linkedGroups.get(key) ?? []) keys.add(member);
      }
      const next = [...keys].flatMap((key) => {
        const source = sources.get(key),
          entry = entries.get(key);
        if (
          source?.scope !== "project" ||
          !entry ||
          !(
            source.target.kind === "pipeline" ||
            source.target.kind === "workflow" ||
            source.target.kind === "profile"
          )
        )
          return [];
        return [
          { target: source.target, entry, locked: isPublicationLocked(source) },
        ];
      });
      if (
        previous.length !== next.length ||
        next.some(
          (row, i) =>
            row.entry !== previous[i].entry ||
            row.target !== previous[i].target ||
            row.locked !== previous[i].locked,
        )
      )
        previous = next;
      return previous;
    };
  }
  type DiscardRows = readonly { target: ProcessTarget; entry: DocumentDraft }[];
  function checkedProcessDiscard(scope: ScopeRef, rows: DiscardRows) {
    if (!rows.length) return null;
    const batch = rows.map(({target, entry}) => {
      const source = processSource(scope, target), key = documentKey(source);
      return {source, entry, key, group: linkedGroups.get(key)};
    });
    const keys = new Set(batch.map(({key}) => key));
    // Revalidate all buffers before mutating any. A linked structural edit must stay whole.
    for (const {source, entry, key, group} of batch) {
      if (entries.get(key) !== entry || !entry.document || entry.text === entry.document.text ||
          entry.busy || entry.deletion || isPublicationLocked(source)) return null;
      for (const member of group ?? []) {
        const other = entries.get(member), owner = sources.get(member);
        if (!owner || !other?.document || other.busy || other.deletion || isPublicationLocked(owner) ||
            (!keys.has(member) && other.text !== other.document.text)) return null;
      }
    }
    return batch;
  }
  /** Drop exactly the edits the user reviewed. Never publish or delete a disk file. */
  function discardProcessDrafts(scope: ScopeRef, rows: DiscardRows) {
    const batch = checkedProcessDiscard(scope, rows);
    if (!batch) return false;
    for (const {entry, key, group} of batch) {
      // A never-saved document returns to its initial text. It stays open and
      // eligible for an explicit first Save, just like a draft in Settings.
      // Do not create this blank buffer incidentally on the next workspace Save.
      // A fresh edit opts it back in; its own Save can still create it explicitly.
      entries.set(key, {...empty, document: entry.document, text: entry.document!.text,
        ...(entry.memoryOnly && {memoryOnly: true, processDraft: false})});
      for (const member of group ?? []) linkedGroups.delete(member);
    }
    listeners.forEach(fn => fn());
    return true;
  }
  async function saveProcessGroup(scope: ScopeRef, changes: ProcessChange[]) {
    if (!changes.length) return false;
    // Taking one snapshot doesn't create a structural relationship: a failed
    // Save all must not permanently link independent documents or their actions.
    const united = new Map(
      changes.map((c) => [documentKey(processSource(scope, c.target)), c]),
    );
    for (const c of changes) {
      for (const member of currentGroup(processSource(scope, c.target))) {
        const key = documentKey(processSource(scope, member.target));
        if (!united.has(key)) united.set(key, member);
      }
    }
    const batch = [...united.values()].map((change) => {
      const source = processSource(scope, change.target);
      return { source, change, before: get(source) };
    });
    if (
      batch.some(
        ({ before, change, source }) =>
          !before.document ||
          before.busy ||
          before.deletion ||
          isPublicationLocked(source) ||
          before.document.version !== change.version ||
          before.text !== change.text,
      )
    )
      return false;
    const unlock = beginMutation(
      batch[0].source,
      batch.map((b) => editorPath(b.source.target, b.before.document)),
    );
    if (!unlock) return false;
    const pending = batch.map(({ before }) => ({
      ...before,
      busy: true,
      saving: true,
      error: "",
      notice: "",
    }));
    try {
      batch.forEach((b, i) => put(b.source, pending[i]));
      const docs = await window.goga.saveProcessGroup(
        scope,
        batch.map((b) => b.change),
      );
      if (docs.length !== batch.length)
        throw Error(msg("workspace.couldNotSaveTheFileYourEditsRemainInThe"));
      advanceRevision(documentScopeId(scope), "save");
      batch.forEach((b, i) => {
        linkedGroups.delete(documentKey(b.source));
        if (get(b.source) !== pending[i]) return;
        const document = docs[i];
        put(b.source, {
          ...empty,
          document,
          text: document.text,
          savedAt: Date.now(),
          noticeKind: "saved",
          notice: msg("workspace.saved"),
        });
      });
      return true;
    } catch (error) {
      batch.forEach((b, i) => {
        if (get(b.source) === pending[i])
          put(b.source, {
            ...b.before,
            error: documentSaveErrorMessage(error),
            notice: "",
          });
      });
      return false;
    } finally {
      unlock();
    }
  }
  function edit(source: DocumentSource, text: string, fromProcesses = false) {
    if (isPublicationLocked(source)) return;
    const entry = get(source);
    if (!entry.busy || entry.reloading)
      put(source, {
        ...entry,
        busy: false,
        reloading: false,
        reloadError: undefined,
        processDraft:
          (fromProcesses || entry.processDraft) &&
          (entry.memoryOnly || text !== entry.document?.text),
        text,
        deletion: undefined,
        notice: "",
        savedAt: undefined,
        error: "",
      });
  }
  return {
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    get,
    linkProcessGroup, saveProcessGroup, processSaveReader, discardProcessDrafts,
    canDiscardProcessDrafts: (scope: ScopeRef, rows: DiscardRows) => !!checkedProcessDiscard(scope, rows),
    processGroupTargets(source:DocumentSource):ProcessTarget[]{
      return [...(linkedGroups.get(documentKey(source))??[])].flatMap(k=>{
        const s=sources.get(k);return s?.scope==="project" && (s.target.kind==="pipeline"||s.target.kind==="workflow"||s.target.kind==="profile")?[s.target]:[];
      });
    },
    reconcileProcessDocument(source:LocalSource, expected:DocumentDraft,disk:ProjectDocument,keepDraft:boolean){
      if(get(source)!==expected||expected.busy||expected.deletion||isPublicationLocked(source)||!expected.document||
         !disk.exists||disk.relativePath!==editorPath(source.target,expected.document))return false;
      put(source,{...empty,document:disk,text:keepDraft?expected.text:disk.text,processDraft:keepDraft && expected.text!==disk.text});
      return true;
    },
    isPublicationLocked,
    // An editor belongs to its buffer, not the filename. Retain undo, cursor and
    // expanded state when a rename transfers the same buffer to another key.
    editorIdentity(source: DocumentSource) {
      const key = documentKey(source);
      const instance = instances.get(key);
      return instance ? `buffer:${instance.serial}` : key;
    },
    selectedTool: (scope: ScopeRef) =>
      selectedTools.get(documentScopeId(scope)) ?? "",
    selectTool(scope: ScopeRef, tool: string) {
      const key = documentScopeId(scope);
      if (selectedTools.get(key) === tool) return;
      selectedTools.set(key, tool);
      listeners.forEach((fn) => fn());
    },
    /** Only addresses of dirty project files; never personal settings, raw text,
     * paths inferred from a string key, or registry configuration fields. */
    dirtyProjectDocuments() {
      const result: {
        source: Extract<DocumentSource, { scope: "project" }>;
        instance: object;
        relativePath: string;
        busy: boolean;
      }[] = [];
      for (const [key, source] of sources) {
        if (source.scope !== "project") continue;
        const draft = entries.get(key),
          instance = instances.get(key);
        if (!instance || !draft?.document || draft.text === draft.document.text)
          continue;
        const relativePath = editorPath(source.target, draft.document);
        result.push({ source, instance, relativePath, busy: draft.busy });
      }
      return result;
    },
    readSessionBuffer(
      source: Extract<DocumentSource, { scope: "project" }>,
      instance: object,
    ) {
      if (instances.get(documentKey(source)) !== instance) return null;
      const draft = get(source);
      return draft.document && draft.text !== draft.document.text
        ? draft.text
        : null;
    },
    revealSessionDocument(
      source: Extract<DocumentSource, { scope: "project" }>,
      instance: object,
    ) {
      if (
        instances.get(documentKey(source)) !== instance ||
        !get(source).document
      )
        return null;
      const target = source.target,
        scope = source.context ?? source.projectId;
      if (target.kind === "tool") {
        selectedTools.set(documentScopeId(scope), target.tool);
        updateTool(scope, target.tool, {
          selected: target.path,
          creating: false,
        });
        return "tools";
      }
      if (target.kind === "config") return "config";
      if (target.kind === "dockerfile") {
        return dockerfiles.get(documentScopeId(scope))?.relativePath ===
          target.path
          ? "image"
          : null;
      }
      updateFlat(scope, target.kind, {
        selected: target.name,
        creating: false,
      });
      return target.kind + "s";
    },
    toolState,
    /** Real in-memory sources only: stale empty form/selection state is not a tool. */
    loadedToolFiles(scope: ScopeRef) {
      const id = documentScopeId(scope);
      return [...sources.values()].flatMap((source) =>
        source.scope === "project" &&
        source.target.kind === "tool" &&
        documentScopeId(source.context ?? source.projectId) === id &&
        !!entries.get(documentKey(source))?.document
          ? [{ tool: source.target.tool, path: source.target.path }]
          : [],
      );
    },
    updateTool,
    createToolFile(
      scope: ScopeRef,
      tool: string,
      path: string,
      catalog: ProjectTool[],
    ) {
      const selected = catalog.find((item) => item.name === tool);
      if (!isProjectToolName(tool) || !selected)
        throw new Error(
          msg("workspace.selectAnExistingToolBeforeCreatingAFile"),
        );
      if (!isProjectToolPath(path) || !/\.ya?ml$/.test(path))
        throw new Error(
          msg("workspace.invalidFileNameOrPathSpecifyAYmlOrYaml"),
        );
      try {
        encodeURIComponent(path);
        if (
          path
            .split("/")
            .some((part) => new TextEncoder().encode(part).length > 255)
        )
          throw new Error();
      } catch {
        throw new Error(msg("workspace.invalidFileNameOrPath"));
      }
      const parts = path.split("/");
      for (let index = 1; index < parts.length; index++) {
        const parent = selected.entries.find(
          (entry) => entry.path === parts.slice(0, index).join("/"),
        );
        if (!parent || parent.kind !== "directory" || parent.reason)
          throw new Error(
            msg("workspace.theParentFolderIsMissingOrUnavailableChooseAnExisting"),
          );
      }
      const state = toolState(scope, tool);
      const existing = [...entries.keys()]
        .map((key) => JSON.parse(key) as string[])
        .filter(
          (parts) =>
            parts[0] === "project" &&
            parts[1] === documentScopeId(scope) &&
            parts[2] === "tool" &&
            parts[3] === tool,
        )
        .map((parts) => parts[4]);
      const alias = projectWorkflowAliasKey(path);
      if (
        [
          ...selected.entries.map((entry) => entry.path),
          ...state.drafts,
          ...existing,
        ].some((entry) => projectWorkflowAliasKey(entry) === alias)
      )
        throw new Error(
          msg("workspace.aFileOrFolderWithThisNameOrAnEquivalent"),
        );
      const source: DocumentSource = {
        scope: "project",
        projectId: typeof scope === "string" ? scope : scope.projectId,
        ...(typeof scope === "string" ? {} : { context: contextRef(scope) }),
        target: { kind: "tool", tool, path },
      };
      if (isPublicationLocked(source)) throw refusal();
      // Creation never invokes host reads or writes. Only the existing Save flow
      // can materialize this missing leaf inside an already existing parent.
      trackSource(source);
      removed.delete(documentKey(source));
      entries.set(documentKey(source), {
        ...empty,
        memoryOnly: true,
        document: {
          text: "",
          exists: false,
          version: "missing",
          relativePath: `.goga/tools/${tool}/${path}`,
        },
      });
      updateTool(scope, tool, {
        drafts: [...state.drafts, path],
        selected: path,
        creating: false,
        name: "",
      });
    },
    dockerfile: (scope: ScopeRef) => dockerfiles.get(documentScopeId(scope)),
    selectDockerfile(
      scope: ScopeRef,
      metadata: import("../shared/project-documents").ProjectDockerfile,
    ) {
      dockerfiles.set(documentScopeId(scope), metadata);
      listeners.forEach((fn) => fn());
    },
    registryDraft: (scope: ScopeRef) =>
      registryDrafts.get(documentScopeId(scope)) ?? emptyRegistryDraft,
    updateRegistryDraft(
      scope: ScopeRef,
      update: (draft: RegistrySettingsDraft) => RegistrySettingsDraft,
    ) {
      const key = documentScopeId(scope);
      registryDrafts.set(
        key,
        update(registryDrafts.get(key) ?? emptyRegistryDraft),
      );
      listeners.forEach((fn) => fn());
    },
    projectProfileState: (projectId: ScopeRef) =>
      flatState(projectId, "profile"),
    updateProjectProfile: (
      projectId: ScopeRef,
      patch: Partial<WorkflowSelection>,
    ) => updateFlat(projectId, "profile", patch),
    createProjectProfile: (
      projectId: ScopeRef,
      name: string,
      catalog: ProjectWorkflow[],
    ) => createFlat("profile", projectId, name, catalog),
    workflowState,
    updateWorkflow,
    /** A checkout invalidates disk snapshots, never editor drafts or hidden files. */
    async refreshProject(scope: ScopeRef): Promise<void> {
      const id = documentScopeId(scope);
      advanceRevision(id, "other", true);
      const reloads: Promise<void>[] = [];
      for (const [key, source] of sources) {
        if (
          source.scope !== "project" ||
          documentScopeId(source.context ?? source.projectId) !== id
        )
          continue;
        const value = entries.get(key);
        if (
          !value ||
          value.memoryOnly ||
          value.saving ||
          value.deleting ||
          value.renaming
        )
          continue;
        if (value.document && value.text !== value.document.text) {
          entries.set(key, {
            ...value,
            // Replacing the entry invalidates a pending deletion preview. Its
            // late reply cannot clear these flags; keep the retained draft editable.
            busy: false,
            reloading: false,
            preparing: false,
            deletion: undefined,
            savedAt: undefined,
            noticeKind: "warning",
            notice:
              msg("workspace.projectFilesMayHaveChangedYourDraftWasKeptFile"),
          });
          continue;
        }
        const stale = { ...empty, busy: true };
        entries.set(key, stale);
        const pending = loads.get(key);
        reloads.push(
          (async () => {
            // A cancelled logical read can still physically finish: drain it before
            // rereading the same key, and never let its stale response become visible.
            if (pending) await pending.catch(() => {});
            if (entries.get(key) !== stale) return;
            entries.delete(key);
            await this.open(source);
          })(),
        );
      }
      listeners.forEach((fn) => fn());
      await Promise.all(reloads);
    },
    projectRevision: (projectId: ScopeRef) =>
      projectId ? (revisions.get(documentScopeId(projectId))?.value ?? 0) : 0,
    // Background settings reads follow config saves and checkouts, not every
    // tool or workflow edit. Foreground save guards still use projectRevision.
    projectConfigRevision: (scope: ScopeRef) =>
      revisions.get(documentScopeId(scope))?.config ?? 0,
    // Only cosmetic: never relax action freshness while a saved document refreshes
    // its lists. A checkout or deletion anywhere since the last successful result
    // keeps the normal disabled appearance even if a later save overlaps it.
    onlyDocumentSavesSince(scope: ScopeRef, revision: number) {
      const latest = revisions.get(documentScopeId(scope));
      return (
        !!latest && latest.value > revision && latest.lastNonSave <= revision
      );
    },
    // A verified external create adds one file; the catalog must re-read,
    // but existing editor baselines and unsaved selections are unchanged.
    assistantFileCreated(scope: ScopeRef) {
      advanceRevision(documentScopeId(scope), "save");
      listeners.forEach((fn) => fn());
    },
    // Memory-only drafts reserve their full path even when the editor is still empty.
    hasUnsavedFile(scope: ScopeRef, path?: string) {
      const owner = documentScopeId(scope), alias = path === undefined ? undefined : projectWorkflowAliasKey(path);
      for (const [key, source] of sources) {
        if (source.scope !== "project" || documentScopeId(source.context ?? source.projectId) !== owner) continue;
        const entry = entries.get(key);
        if (!entry?.document || (alias !== undefined &&
            projectWorkflowAliasKey(editorPath(source.target, entry.document)) !== alias)) continue;
        if (entry.memoryOnly || entry.saving || entry.text !== entry.document.text) return true;
      }
      return false;
    },
    pipelineState,
    updatePipeline,
    createWorkflow: (
      projectId: ScopeRef,
      name: string,
      catalog: ProjectWorkflow[],
    ) => createFlat("workflow", projectId, name, catalog),
    createPipeline: (
      projectId: ScopeRef,
      name: string,
      catalog: ProjectWorkflow[],
    ) => createFlat("pipeline", projectId, name, catalog),
    async saveProposedFlat(
      kind: "pipeline" | "workflow",
      scope: ScopeRef,
      name: string,
      text: string,
      catalog: ProjectWorkflow[],
      stillCurrent: () => boolean,
    ) {
      if (!stillCurrent()) throw Error(msg("assistantPlaces.scopeError"));
      const source = availableFlatSource(kind, scope, name, catalog);
      const key = documentKey(source);
      const tracked = sources.has(key);
      const registered = instances.has(key);
      const release = beginMutation(source, [editorPath(source.target)]);
      if (!release) throw refusal();
      const reserved = { ...empty, busy: true, saving: true };
      // Reserve only the destination. Do not open an empty editor or change
      // the selection before the no-overwrite write has actually succeeded.
      try {
        trackSource(source);
        entries.set(key, reserved);
        listeners.forEach((listener) => listener());
        const document = await window.goga.saveProjectDocument(
          source.context ?? source.projectId,
          source.target,
          text,
          "missing",
        );
        if (get(source) !== reserved) return false;
        const reveal = stillCurrent();
        invalidate(source, "save");
        if (reveal)
          selections.set(JSON.stringify([documentScopeId(scope), kind]), {
            ...flatState(scope, kind),
            selected: name,
          });
        put(source, {
          ...empty,
          document,
          text: document.text,
          notice: msg("workspace.saved"),
          savedAt: Date.now(),
          noticeKind: "saved",
        });
        return true;
      } catch (error) {
        const reason = preparationErrorMessage(error);
        throw reason.startsWith(DOCUMENT_SAVE_CONFLICT_PREFIX)
          ? flatNameInUse(kind)
          : Error(reason);
      } finally {
        release();
        if (get(source) === reserved) {
          entries.delete(key);
          if (!tracked) sources.delete(key);
          if (!registered) instances.delete(key);
          listeners.forEach((listener) => listener());
        }
      }
    },
    writeActivity,
    busy: () => writeActivity() !== "idle",
    homeRevision: () => homeRevision,
    removalRevision: () => removalRevision,
    wasRemovedSince: (source: DocumentSource, revision: number) =>
      (removed.get(documentKey(source)) ?? 0) > revision,
    cancelDeletion(source: DocumentSource) {
      const entry = get(source);
      if (!entry.deleting && (entry.preparing || entry.deletion))
        put(source, {
          ...entry,
          busy: false,
          preparing: false,
          deletion: undefined,
        });
    },
    async prepareDeletion(source: DocumentSource) {
      const before = get(source);
      if (!isDeletableDocument(source) || before.busy || before.deletion ||
          isPublicationLocked(source))
        return;
      const pending: DocumentDraft = {
        ...before,
        busy: true,
        preparing: true,
        error: "",
        notice: "",
      };
      put(source, pending);
      try {
        const ticket = before.memoryOnly
          ? {
              token: "",
              name:
                source.scope === "home"
                  ? source.name
                  : source.target.kind === "tool"
                    ? source.target.path
                    : `${source.target.name}.yml`,
              relativePath:
                before.document?.relativePath ??
                (source.scope === "home"
                  ? `~/.goga/profiles/${source.name}.yml`
                  : source.target.kind === "tool"
                    ? `.goga/tools/${source.target.tool}/${source.target.path}`
                    : `.goga/${source.target.kind}s/${source.target.name}.yml`),
            }
          : await readRequest(
              "prepareDocumentDeletion",
              source,
              before.document?.version,
            );
        if (get(source) !== pending) return;
        put(source, {
          ...before,
          error: "",
          notice: "",
          deletion: { ticket, memoryOnly: !!before.memoryOnly },
        });
      } catch (error) {
        if (get(source) === pending)
          put(source, { ...before, error: message(error), notice: "",
            failureSource: documentFailure(source, "file.trash", before.document) });
      }
    },
    async delete(source: DocumentSource, deletion: DocumentDeletion) {
      const before = get(source);
      if (
        before.busy ||
        before.deletion !== deletion ||
        isPublicationLocked(source) ||
        !isDeletableDocument(source)
      )
        return false;
      if (deletion.memoryOnly) {
        remove(source);
        listeners.forEach((fn) => fn());
        return true;
      }
      const release = beginMutation(source, [source.scope === "project"
        ? editorPath(source.target, before.document) : ""]);
      if (!release) return false;
      const pending: DocumentDraft = {
        ...before,
        busy: true,
        deleting: true,
        error: "",
        notice: "",
      };
      try {
        put(source, pending);
        const result = await window.goga.deleteDocument(deletion.ticket.token);
        if (result.status !== "trashed") throw new Error(result.message);
        if (get(source) === pending) remove(source);
        return true;
      } catch (error) {
        if (get(source) === pending)
          put(source, {
            ...before,
            deletion: undefined,
            busy: false,
            deleting: false,
            error: message(error),
            failureSource: documentFailure(source, "file.trash", before.document),
            notice: "",
          });
        return false;
      } finally {
        release();
        // Even a bridge rejection can follow a completed host-side operation.
        // Refresh catalogs/previews without treating an uncertain outcome as success.
        invalidate(source);
        listeners.forEach((fn) => fn());
      }
    },
    profiles: () =>
      [...entries.keys()]
        .map((key) => JSON.parse(key) as string[])
        .filter((parts) => parts[0] === "home" && parts[1] === "profile")
        .map((parts) => parts[2]),
    createProfile(name: string) {
      const source: DocumentSource = { scope: "home", kind: "profile", name };
      if (!entries.has(documentKey(source)))
        put(source, {
          ...empty,
          memoryOnly: true,
          text: "{}\n",
          document: {
            text: "{}\n",
            version: "missing",
            exists: false,
            relativePath: `~/.goga/profiles/${name}.yml`,
          },
        });
    },
    edit,
    editProcess: (source: LocalSource, text: string) => edit(source, text, true),
    reset(source: DocumentSource) {
      if (isPublicationLocked(source)) return;
      const entry = get(source);
      if (entry.busy || !entry.document) return;
      put(source, {
        ...entry,
        text: entry.document.text,
        processDraft: false,
        reloadError: undefined,
        deletion: undefined,
        error: "",
        notice: "",
        savedAt: undefined,
      });
    },
    discard(source: DocumentSource) {
      if (isPublicationLocked(source)) return;
      if (!get(source).busy) {
        instances.delete(documentKey(source));
        if (get(source).memoryOnly)
          entries.set(documentKey(source), { ...empty, memoryOnly: true });
        else entries.delete(documentKey(source));
        listeners.forEach((fn) => fn());
      }
    },
    async open(source: DocumentSource) {
      const before = get(source);
      if (before.busy || before.document) return;
      if (before.memoryOnly) {
        const text = source.scope === "home" ? "{}\n" : "";
        put(source, {
          ...empty,
          memoryOnly: true,
          text,
          document: { text, version: "missing", exists: false },
        });
        return;
      }
      await readIntoEditor(source, before);
    },
    async rename(source: DocumentSource, newName: string) {
      const before = get(source);
      if (
        source.scope !== "project" ||
        !isDeletableDocument(source) ||
        !before.document?.exists ||
        before.memoryOnly ||
        before.busy ||
        before.deletion
      )
        throw new DocumentRenameNotReady(msg("workspace.thisFileCannotBeRenamedRightNow"));
      let target: ReturnType<typeof renamedProjectDocumentTarget>;
      try {
        target = renamedProjectDocumentTarget(source.target, newName);
      } catch (error) {
        throw new DocumentRenameNotReady(message(error));
      }
      const dest = { ...source, target };
      const key = documentKey(source),
        destKey = documentKey(dest);
      const scope = source.context ?? source.projectId;
      // The host checks the disk, but cannot see another unsaved editor.
      // Reserve the exact destination so a concurrent open/create cannot adopt this result.
      const identity = (k: string) => {
        const [space, owner, kind, name, path] = JSON.parse(k) as string[];
        return JSON.stringify([
          space,
          owner,
          kind,
          kind === "tool" ? name : "",
          projectWorkflowAliasKey(path ?? ""),
        ]);
      };
      const alias = identity(destKey);
      if (
        key === destKey ||
        [...entries.keys()].some((k) => k !== key && identity(k) === alias)
      )
        throw new DocumentRenameNotReady(msg("workspace.theNameIsAlreadyInUseByAnOpenFile"));
      const release = beginMutation(source, [
        editorPath(source.target, before.document), editorPath(target),
      ]);
      if (!release) throw new DocumentRenameNotReady(refusal().message);
      const reserved: DocumentDraft = { ...empty, busy: true };
      const pending = { ...before, busy: true, renaming: true };
      try {
        entries.set(destKey, reserved);
        put(source, pending);
        const document = await window.goga.renameProjectDocument(
          scope,
          source.target,
          newName,
          before.document.version,
        );
        if (get(source) !== pending || get(dest) !== reserved)
          throw Error(
            msg("workspace.theDocumentInTheEditorHasChangedCheckTheFile"),
          );
        const oldName =
          source.target.kind === "tool"
            ? source.target.path
            : source.target.name;
        const nextName = target.kind === "tool" ? target.path : target.name;
        const moveSelection = (s: WorkflowSelection): WorkflowSelection => ({
          ...s,
          selected: s.selected === oldName ? nextName : s.selected,
          drafts: [
            ...new Set([...s.drafts.filter((n) => n !== oldName), nextName]),
          ],
        });
        // remove retires shortcuts to the old filename. Publish selection and the
        // new baseline together, leaving a dirty buffer dirty under its new key.
        const selected = moveSelection(
          target.kind === "tool"
            ? toolState(scope, target.tool)
            : flatState(scope, target.kind),
        );
        const instance = instances.get(key);
        remove(source);
        if (instance) instances.set(destKey, instance);
        if (target.kind === "tool")
          toolSelections.set(toolSelectionKey(scope, target.tool), selected);
        else
          selections.set(
            JSON.stringify([documentScopeId(scope), target.kind]),
            selected,
          );
        put(dest, {
          ...empty,
          document,
          processDraft: before.processDraft,
          text:
            before.text === before.document.text ? document.text : before.text,
        });
      } catch (error) {
        if (get(source) === pending) put(source, before);
        throw Error(preparationErrorMessage(error));
      } finally {
        release();
        if (entries.get(destKey) === reserved) entries.delete(destKey);
        invalidate(source);
        listeners.forEach((fn) => fn());
      }
    },
    async discardFileEdits(source: DocumentSource, confirmed: DocumentDraft) {
      const before = get(source);
      if (before !== confirmed || before.busy || before.deletion || !before.document ||
          before.text === before.document.text || isPublicationLocked(source)) return;
      if (before.memoryOnly || before.document.exists === false) {
        // A new document has no saved file. Keep the draft open at its initial text.
        this.reset(source);
        return;
      }
      // The snapshot may predate an external edit (including a failed versioned save).
      // A missing/unreadable file or an edit racing the read must never lose the draft.
      await readIntoEditor(source, before);
    },
    async reload(source: DocumentSource, confirmed?: DocumentDraft) {
      const before = get(source);
      if (
        source.scope !== "project" ||
        !before.document ||
        before.memoryOnly ||
        before.busy ||
        before.deletion ||
        (confirmed !== undefined && confirmed !== before) ||
        (before.text !== before.document.text && confirmed !== before)
      )
        return;
      await readIntoEditor(source, before);
    },
    async save(source: DocumentSource) {
      if(source.scope==="project" && linkedGroups.has(documentKey(source))) {
        try{return await saveProcessGroup(source.context??source.projectId,currentGroup(source));}catch(err){put(source,{...get(source),error:documentSaveErrorMessage(err)});return false;}
      }
      const before = get(source);
      if (before.busy || !before.document) return false;
      const release = beginMutation(source, [source.scope === "project"
        ? editorPath(source.target, before.document) : ""]);
      if (!release) return false;
      const pending = {
        ...before,
        deletion: undefined,
        busy: true,
        saving: true,
        error: "",
        notice: "",
        savedAt: undefined,
      };
      try {
        put(source, pending);
        const document =
          source.scope === "home"
            ? await window.goga.saveSettings(
                source.kind,
                source.name,
                before.text,
                before.document.version,
              )
            : await window.goga.saveProjectDocument(
                source.context ? contextRef(source.context) : source.projectId,
                source.target,
                before.text,
                before.document.version,
              );
        if (get(source) !== pending) return false;
        if (source.scope === "project") invalidate(source, "save");
        put(source, {
          document,
          text: document.text,
          busy: false,
          error: "",
          notice:
            source.scope === "project"
              ? msg("workspace.saved")
              : msg("workspace.savedChangesApplyToFutureRuns"),
          ...(source.scope === "project" ? { savedAt: Date.now(), noticeKind: "saved" as const } : {}),
        });
        return true;
      } catch (e) {
        if (get(source) === pending)
          put(source, {
            ...before,
            deletion: undefined,
            busy: false,
            reloadError: undefined,
            error: documentSaveErrorMessage(e),
            failureSource: documentFailure(source, before.document.exists ? "file.save" : "file.create", before.document),
            notice: "",
            savedAt: undefined,
          });
        return false;
      } finally {
        release();
      }
    },
  };
}
export type SettingsDocuments = ReturnType<typeof createSettingsDocuments>;
