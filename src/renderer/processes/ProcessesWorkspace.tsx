import { ToolbarActions } from "../ToolbarActions";
import { useAssistantScreenView } from "../assistant/active-screen-view";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useMemo,
  useLayoutEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  Copy,
  FileCode2,
  GitFork,
  Layers3,
  Plus,
  RefreshCw,
  Save,
  Undo2,
} from "lucide-react";
import { t } from "../../shared/i18n";
import type {
  ProcessCatalog,
  ProcessPreviewRequest,
  ProcessPreviewResult,
  ProcessSource,
} from "../../shared/processes";
import type { ScopeRef } from "../../shared/context";
import type { Project } from "../../shared/types";
import type { TopicContextRef } from "../../shared/worktrees";
import { documentScopeId, type SettingsDocuments } from "../settings-documents";
import { useLocale } from "../useLocale";
import { useViewActive } from "../RetainedViews";
import { WorkspaceLeaveDialog } from "../WorkspaceLeaveDialog";
import { readAutoSaveOnClose, readAutoSaveOnLeave, setAutoSaveOnLeave } from "../workspace-leave-preferences";
import { contextRef } from "../topic-context";
import { ProcessVariables } from "./ProcessesWorkspaceVariables";
import { ProcessSchema } from "./ProcessSchema";
import { ProcessPicker, fileChoices } from "./ProcessesWorkspacePicker";
import { ProcessCreate, type CreateAction } from "./ProcessesWorkspaceCreate";
import { ProcessesHelp } from "../assistant/ProcessesHelp";
import { HintButton } from "../ActionHint";
import { WorkspaceViewSwitch } from "../WorkspaceViewToolbar";
import { DiscardFileDraftsDialog } from "../DiscardFileDraftsDialog";
import { LoadingState } from "../LoadingBoundary";
import { ProcessesYaml } from "./ProcessesWorkspaceYaml";
import { useProcessDocument } from "./ProcessesWorkspaceSource";
import {
  forCreation,
  kindLabel,
  kinds,
  localPath,
  preferred,
  sourceId,
  sourceOf,
  withDrafts,
  workspaceSession,
  type DocumentKind,
  type Selection,
} from "./ProcessesWorkspaceModel";
import "./ProcessesWorkspace.css";

interface Props {
  project: Project;
  owner?: TopicContextRef;
  store: SettingsDocuments;
  savedSettingsVersion?: string;
  initialDocument?: { kind: DocumentKind; name?: string; requestId?: number };
}
const emptyCatalog: ProcessCatalog = {
  pipelines: [],
  workflows: [],
  profiles: [],
};
const keyOf = (s: ProcessSource | undefined) => (s ? sourceId(s) : "");
const err = (e: unknown) => (e instanceof Error ? e.message : String(e));
const fallback = (diagnostic: string): ProcessPreviewResult => ({
  status: "error",
  stages: [],
  renderedWorkflow: null,
  appliedWorkflow: null,
  profileName: null,
  profileSource: null,
  diagnostic: { phase: "preview", message: diagnostic },
  completeness: "static-no-hooks",
});
/** The subtree, all pending reads and selection memory are owned by one exact working copy. */
export function ProcessesWorkspace(props: Props) {
  const scope = props.owner ? contextRef(props.owner) : props.project.id;
  return <Workspace key={documentScopeId(scope)} {...props} scope={scope} />;
}
function Workspace({
  scope,
  store,
  initialDocument,
  savedSettingsVersion,
}: Props & { scope: ScopeRef }) {
  useLocale();
  const active = useViewActive(),
    id = documentScopeId(scope),
    session = workspaceSession(store, scope);
  const [sel, setSel] = useState<Selection>(session.selection),
    [attempt, retry] = useState(0),
    [catalog, setCatalog] = useState<ProcessCatalog | null>(null),
    [catalogBusy, setCatalogBusy] = useState(true),
    [catError, setCatError] = useState(""),
    [action, setAction] = useState<CreateAction | null>(null),
    [warning, setWarning] = useState(""),
    [focus, setFocus] = useState<{ kind: DocumentKind; seq: number }>();
  const [pickerRequest, setPickerRequest] = useState<{
    kind: DocumentKind;
    seq: number;
  }>();
  const [yamlToolbarSlot, setYamlToolbarSlot] = useState<HTMLSpanElement | null>(null);
  const [varsOpen, setVarsOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [schemaVisible, setSchemaVisible] = useState(false);
  const [rawPreview, setRawPreview] = useState<{
    key: string;
    pipeline: string;
    value: ProcessPreviewResult;
  } | null>(null);
  const revision = useSyncExternalStore(store.subscribe, () =>
    store.projectRevision(scope),
  );
  const pDrafts = useSyncExternalStore(
    store.subscribe,
    () => store.pipelineState(scope).drafts,
  );
  const wDrafts = useSyncExternalStore(
    store.subscribe,
    () => store.workflowState(scope).drafts,
  );
  const rDrafts = useSyncExternalStore(
    store.subscribe,
    () => store.projectProfileState(scope).drafts,
  );
  const files = useMemo(
    () => ({
      pipeline: withDrafts(
        (catalog ?? emptyCatalog).pipelines,
        pDrafts,
        "pipeline",
      ),
      workflow: withDrafts(
        (catalog ?? emptyCatalog).workflows,
        wDrafts,
        "workflow",
      ),
      profile: withDrafts(
        (catalog ?? emptyCatalog).profiles,
        rDrafts,
        "profile",
      ),
    }),
    [catalog, pDrafts, wDrafts, rDrafts],
  );
  const patch = useCallback(
    (x: Partial<Selection>) =>
      setSel((prev) => {
        const next = { ...prev, ...x };
        session.selection = next;
        return next;
      }),
    [session],
  );
  useEffect(() => {
    if (!active) return;
    let live = true;
    setCatalogBusy(true);
    setCatError("");
    window.goga
      .listProcessSources(scope)
      .then(
        (data) => {
          if (live) setCatalog(data);
        },
        (e) => {
          if (live) setCatError(err(e));
        },
      )
      .finally(() => {
        if (live) setCatalogBusy(false);
      });
    return () => {
      live = false;
    };
  }, [active, id, revision, attempt, savedSettingsVersion]);
  const pipeline =
    preferred(files.pipeline, sel.pipeline) ??
    (sel.pipeline === undefined
      ? (files.pipeline.find((f) => f.origin === "project") ??
        files.pipeline[0])
      : undefined);
  const workflow =
    sel.workflow === "@none"
      ? undefined
      : preferred(files.workflow, sel.workflow, pipeline?.name);
  const autoProfile =
    rawPreview?.pipeline === keyOf(pipeline)
      ? rawPreview?.value.profileName
      : null;
  const profile = preferred(
    files.profile,
    sel.profile,
    autoProfile ?? undefined,
  );
  const yamlOnly = !pipeline && (!!workflow || !!profile);
  const showYaml = sel.mode === "yaml" || yamlOnly;
  const p = useProcessDocument(
    "pipeline",
    pipeline,
    scope,
    store,
    active,
    revision + attempt,
  );
  const w = useProcessDocument(
    "workflow",
    workflow,
    scope,
    store,
    active,
    revision + attempt,
  );
  const r = useProcessDocument(
    "profile",
    profile,
    scope,
    store,
    active,
    revision + attempt,
  );
  const autoWorkflow = preferred(files.workflow, undefined, pipeline?.name);
  const extra =
    autoWorkflow && autoWorkflow.name !== workflow?.name
      ? autoWorkflow
      : undefined;
  const related = useProcessDocument(
    "workflow",
    extra,
    scope,
    store,
    active,
    revision + attempt,
  );
  const docs = { pipeline: p, workflow: w, profile: r };
  const pickerGroup = useRef<HTMLDivElement>(null);
  const returnToPicker = useRef<DocumentKind | null>(null);
  useLayoutEffect(() => {
    const kind = returnToPicker.current;
    if (!kind) return;
    returnToPicker.current = null;
    pickerGroup.current?.querySelector<HTMLButtonElement>(
      `.pw-picker-${kind} [role="combobox"]`,
    )?.focus();
  }, [sel]);
  useEffect(() => {
    if (!catalog || !initialDocument || !active) return;
    const key = JSON.stringify(initialDocument);
    if (session.lastDocumentRequest === key) return;
    session.lastDocumentRequest = key;
    const k = initialDocument.kind;
    const name = initialDocument.name?.replace(/\.ya?ml$/i, "");
    if (!name) {
      setPickerRequest((prev) => ({ kind: k, seq: (prev?.seq ?? 0) + 1 }));
      return;
    }
    const item = preferred(files[k], undefined, name);
    if (!item) {
      setWarning(t("processesWorkspace.sourceNotFound", { name }));
      return;
    }
    const associated =
      k === "workflow" ? preferred(files.pipeline, undefined, name) : undefined;
    patch({
      ...(associated && { pipeline: keyOf(associated) }),
      [k]: keyOf(item),
      mode: "yaml",
    });
    setFocus({ kind: k, seq: Date.now() });
  }, [active, catalog, initialDocument, session, files, patch]);
  // Profile discovery is returned by the engine, including environment defaults.
  // Tag draft contents by the actual source name to avoid applying the previous
  // profile's buffer while another workflow is resolving its own profile.
  const req: ProcessPreviewRequest | null =
    pipeline && p.value
      ? {
          pipeline: pipeline.name,
          pipelineOrigin: pipeline.origin,
          workflow:
            sel.workflow === null || sel.workflow === "@none"
              ? ""
              : sel.workflow
                ? (workflow?.name ?? "")
                : null,
          profile: sel.profile ? (profile?.name ?? null) : null,
          profileOrigin: sel.profile ? profile?.origin : undefined,
          draftWorkflowName: w.file?.name,
          draftProfileName: r.file?.name,
          drafts: {
            pipeline: p.value.text,
            ...(w.dirty && w.value ? { workflow: w.value.text } : {}),
            ...(r.dirty && r.value ? { profile: r.value.text } : {}),
          },
        }
      : null;
  const reqKey = JSON.stringify([
    id,
    revision,
    attempt,
    savedSettingsVersion,
    req,
    w.entry?.document?.version ?? w.disk?.version,
    r.entry?.document?.version ?? r.disk?.version,
  ]);
  // Only the preview engine can resolve an automatic profile (including
  // environment defaults). It cancels concurrent previews for the same scope,
  // so use this same request slot while checking a proposed selection.
  const [profileProbe, setProfileProbe] = useState<{
    request: ProcessPreviewRequest;
    finish: (name: string | null) => void;
  }>();
  const queuedPreview = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!active) return;
    let live = true;
    if (profileProbe) {
      window.goga.previewProcess(scope, profileProbe.request).then(
        (value) => {
          if (!live) return;
          setProfileProbe(undefined);
          profileProbe.finish(value.profileName);
        },
        (error) => {
          if (!live) return;
          setProfileProbe(undefined);
          setWarning(err(error));
        },
      );
      return () => { live = false; };
    }
    if (!req) return;
    const run = () => {
      queuedPreview.current = null;
      window.goga.previewProcess(scope, req).then(
        (value) => {
          if (live)
            setRawPreview({ key: reqKey, pipeline: keyOf(pipeline), value });
        },
        (e) => {
          if (live)
            setRawPreview({
              key: reqKey,
              pipeline: keyOf(pipeline),
              value: fallback(err(e)),
            });
        },
      );
    };
    const token = setTimeout(run, 120);
    queuedPreview.current = () => {
      clearTimeout(token);
      run();
    };
    return () => {
      live = false;
      queuedPreview.current = null;
      clearTimeout(token);
    };
  }, [reqKey, active, profileProbe]);
  // Flush the typing delay on a write or on entry to Schema. A request
  // already in flight for these exact sources must not be started twice.
  useEffect(() => { queuedPreview.current?.(); }, [revision]);
  useEffect(() => {
    if (!showYaml) queuedPreview.current?.();
  }, [showYaml]);
  const matching = rawPreview?.pipeline === keyOf(pipeline) ? rawPreview : null;
  const stale = !!matching && reqKey !== matching.key;
  // Preserve an already displayed graph during refresh, but never mount a
  // previous result over the YAML the user just edited.
  const preview = stale && !schemaVisible ? null : matching?.value;
  useLayoutEffect(() => {
    setSchemaVisible(!showYaml && !!preview);
  }, [showYaml, !!preview]);
  const openSource = (kind: DocumentKind) => void changeView("yaml", kind);
  function closeSource(kind: DocumentKind, onClosed: () => void) {
    const { local, entry } = docs[kind];
    if (!active || entry?.busy || entry?.deletion || (local && store.get(local) !== entry)) return;
    requestTransition([kind], () => {
      onClosed();
      // Closing an automatic source must not also close its neighbours.
      const next: Partial<Selection> = { [kind]: null, mode: "yaml" };
      if (kind === "pipeline" && sel.workflow === undefined)
        next.workflow = workflow ? sourceId(workflow) : null;
      if (kind !== "profile" && sel.profile === undefined)
        next.profile = profile ? sourceId(profile) : null;
      returnToPicker.current = kind;
      patch(next);
    });
  }
  function select(kind: DocumentKind, value: string) {
    setProfileProbe(undefined);
    setWarning("");
    if (value === "@variables") {
      setVarsOpen(true);
      return;
    }
    const selected = value === "@auto" ? undefined : value;
    if (kind === "pipeline" ? value === keyOf(pipeline) : selected === sel[kind]) return;
    // Reopening a closed pipeline column keeps the other pickers intact.
    const switchPipeline = kind === "pipeline" && sel.pipeline !== null;
    const next: Selection = switchPipeline
      ? { mode: sel.mode, pipeline: value, ...session.combinations.get(value) }
      : { ...sel, [kind]: selected };
    requestSelection(next, () => {
      if (switchPipeline && pipeline)
        session.combinations.set(keyOf(pipeline), { workflow: sel.workflow, profile: sel.profile });
      patch({ pipeline: next.pipeline, workflow: next.workflow, profile: next.profile });
    });
  }

  function requestSelection(next: Selection, apply: () => void, creating?: { file: ProcessSource; text: string }) {
    const nextPipe = creating?.file.kind === "pipeline" ? creating.file
      : next.pipeline === sel.pipeline ? pipeline : preferred(files.pipeline, next.pipeline);
    const nextWorkflow = creating?.file.kind === "workflow" ? creating.file
      : preferred(files.workflow, next.workflow, nextPipe?.name);
    const leaving: DocumentKind[] = [];
    if (keyOf(pipeline) !== keyOf(nextPipe)) leaving.push("pipeline");
    if (keyOf(workflow) !== keyOf(nextWorkflow)) leaving.push("workflow");
    const generation = selectionGeneration.current;
    const finish = (profileName: string | null) => {
      if (generation !== selectionGeneration.current) return;
      const nextProfile = preferred(files.profile, next.profile, profileName ?? undefined);
      if (keyOf(profile) !== keyOf(nextProfile)) leaving.push("profile");
      requestTransition(leaving, apply);
    };
    // Do not save/discard a dirty profile merely because its selector says
    // Automatic. The new workflow may still use exactly the same file.
    if (nextPipe && next.profile === undefined && r.dirty && !r.entry?.saving &&
        (sel.profile !== undefined || leaving.length > 0)) {
      // A previous visit may have left a draft on the destination, too.
      // Resolve against the buffers the next preview will actually read.
      const draft = (file?: ProcessSource) => {
        if (!file || file.origin !== "project") return undefined;
        if (file === creating?.file) return creating.text;
        const entry = store.get(sourceOf(scope, file.kind, file.name));
        return entry.document && (entry.memoryOnly || entry.text !== entry.document.text)
          ? entry.text : undefined;
      };
      const pipelineDraft = draft(nextPipe);
      const workflowDraft = draft(nextWorkflow);
      setProfileProbe({
        request: {
          pipeline: nextPipe.name,
          pipelineOrigin: nextPipe.origin,
          workflow: next.workflow === undefined ? null : nextWorkflow?.name ?? "",
          profile: null,
          draftWorkflowName: nextWorkflow?.name,
          drafts: {
            ...(pipelineDraft !== undefined ? { pipeline: pipelineDraft } : {}),
            ...(workflowDraft !== undefined ? { workflow: workflowDraft } : {}),
          },
        },
        finish,
      });
    } else finish(autoProfile);
  }
  function beginCreation(next: CreateAction) {
    setWarning("");
    setAction(next);
  }
  function create(name: string, text: string) {
    if (!action) return;
    setWarning("");
    const k = action.kind;
    const file: ProcessSource = {
      name,
      kind: k,
      origin: "project",
      editable: true,
      path: localPath(k, name),
    };
    const next: Selection = {
      ...sel, [k]: sourceId(file), mode: "yaml",
      ...(k === "pipeline" ? { workflow: undefined, profile: undefined } : {}),
    };
    requestSelection(next, () => {
      void publish(file, text, next).catch(error => setWarning(err(error)));
    }, { file, text });
  }
  async function publish({ kind: k, name }: ProcessSource, text: string, next: Selection) {
    const c = forCreation(files[k]);
    const start =
      k === "profile"
        ? store.createProjectProfile
        : k === "workflow"
          ? store.createWorkflow
          : store.createPipeline;
    start(scope, name, c);
    const source = sourceOf(scope, k, name);
    store.editProcess(source, text);
    // Until the replacement is accepted, the form is the only copy of the input.
    // Once the editor owns the draft, it also retains it on a failed first write.
    setAction(null);
    patch(next);
    setFocus({ kind: k, seq: Date.now() });
    // The user explicitly clicked Create. Write only the requested destination
    // and use the store's missing-version CAS; keep the draft on a collision.
    const ok = await store.save(source);
    if (!ok) {
      setWarning(store.get(source).error || t("processesWorkspace.notSaved"));
    } else retry((n) => n + 1);
  }
  // A structural edit (including Undo) is valid only for the preview and
  // working copy it was started from, not a view selected while IO is pending.
  const editingGeneration = useRef(0);
  useLayoutEffect(() => {
    editingGeneration.current++;
    return () => {
      editingGeneration.current++;
    };
  }, [reqKey, active, sel.mode, extra?.name]);
  async function editGroup(
    edits: {
      kind: DocumentKind;
      name?: string;
      before: string;
      after: string;
    }[],
  ) {
    if (stale || !active) throw Error(t("processesWorkspace.changed"));
    const generation = editingGeneration.current;
    const changes = edits.map((e) => {
      const bound =
        e.kind === "workflow" && e.name && e.name === extra?.name
          ? related
          : docs[e.kind];
      if (
        !bound.file ||
        !bound.local ||
        !bound.value ||
        !bound.canEdit() ||
        bound.conflict ||
        bound.entry?.text !== e.before ||
        store.get(bound.local).text !== e.before ||
        (e.name && bound.file.name !== e.name)
      )
        throw Error(t("processesWorkspace.changed"));
      return { bound, e, local: bound.local };
    });
    // Polling refreshes the display; it is not permission to undo over a
    // newer file. Verify ALL baselines before changing even one buffer.
    await Promise.all(
      changes.map(async ({ bound, e }) => {
        const name = bound.file!.name,
          disk = await window.goga.readProcessSource(scope, {
            kind: e.kind,
            name,
            origin: "project",
          });
        const before = bound.entry!.document;
        if (
          !before ||
          disk.version !== before.version ||
          disk.exists !== before.exists
        ) {
          retry((n) => n + 1);
          throw Error(t("processesWorkspace.changed"));
        }
      }),
    );
    if (
      generation !== editingGeneration.current ||
      changes.some(
        ({ local, bound }) =>
          store.get(local) !== bound.entry || !bound.canEdit(),
      )
    )
      throw Error(t("processesWorkspace.changed"));
    for (const { local, e } of changes) store.editProcess(local, e.after);
    if (changes.length > 1) {
      store.linkProcessGroup(
        scope,
        changes.map((c) => ({ kind: c.e.kind, name: c.bound.file!.name })),
      );
    }
  }

  const groupedByDoc = Object.fromEntries(
    kinds.map((k) => [
      k,
      docs[k].local ? store.processGroupTargets(docs[k].local!) : [],
    ]),
  ) as Record<DocumentKind, { kind: DocumentKind; name: string }[]>;
  const readPending = useMemo(
    () =>
      store.processSaveReader(
        scope,
        kinds.flatMap((k) => (docs[k].local ? [docs[k].local!] : [])),
      ),
    [store, id, keyOf(pipeline), keyOf(workflow), keyOf(profile)],
  );
  const pending = useSyncExternalStore(store.subscribe, readPending);
  // A second picker action can overtake an in-flight write. Never apply its
  // stale navigation, but keep a failed write visible even in another file.
  const hiddenFailure = pending.find(({entry, target}) => entry.error &&
    (docs[target.kind].file?.origin !== "project" || docs[target.kind].file?.name !== target.name));
  const infoError = warning || catError || (hiddenFailure &&
    localPath(hiddenFailure.target.kind, hiddenFailure.target.name) + ": " + hiddenFailure.entry.error);
  // Invalidate delayed navigation on selection changes, not on the revision
  // change caused by the save itself.
  const selectionGeneration = useRef(0);
  useLayoutEffect(() => () => { selectionGeneration.current++; }, [active, sel, readPending]);
  const inDocumentGroup = (kind: DocumentKind, target: (typeof pending)[number]["target"]) => {
    const file = docs[kind].file;
    return file?.origin === "project" && (
      (kind === target.kind && file.name === target.name) ||
      groupedByDoc[kind].some(t => t.kind === target.kind && t.name === target.name)
    );
  };
  // Use the same scoped inventory as Save: switching YAML columns does not
  // forget hidden process drafts or pull in unrelated Settings drafts.
  const discardRows = (rows: typeof pending, kind?: DocumentKind) =>
    rows.filter(({target, entry}) =>
      entry.text !== entry.document?.text && (!kind || inDocumentGroup(kind, target))
    );
  const discardable = (rows: typeof pending) => active && !saving && store.canDiscardProcessDrafts(scope,rows);
  const [discardRequest, setDiscardRequest] = useState<{
    read: typeof readPending; kind?: DocumentKind; rows: typeof pending;
  } | null>(null);
  const canConfirmDiscard = () => {
    if (!discardRequest || discardRequest.read !== readPending) return false;
    const rows = discardRows(readPending(), discardRequest.kind);
    return discardable(rows) && rows.length === discardRequest.rows.length &&
      rows.every((r,i) => r.entry === discardRequest.rows[i].entry && r.target === discardRequest.rows[i].target);
  };
  const confirmable = canConfirmDiscard();
  useEffect(() => {
    if (discardRequest && !confirmable) {
      setDiscardRequest(null);
      if (active && discardRequest.read === readPending) setWarning(t("processesWorkspace.discardChanged"));
    }
  }, [active, discardRequest, confirmable, readPending]);
  function requestDiscard(kind?: DocumentKind) {
    const rows = discardRows(readPending(), kind);
    if (discardable(rows)) setDiscardRequest({read:readPending, kind, rows});
  }
  const saveBlocked = ({ target, entry, locked }: (typeof pending)[number]) =>
      entry.busy ||
      entry.deletion ||
      locked ||
      files[target.kind].some(
        (f) => f.origin === "project" && f.name === target.name && !f.editable,
      ) ||
      [...kinds.map((k) => docs[k]), related].some(
        (d) =>
          d.file?.origin === "project" &&
          d.file.kind === target.kind &&
          d.file.name === target.name &&
          d.conflict,
      );
  const blocked = pending.find(saveBlocked);
  const canSave =
    active &&
    !!catalog &&
    !catError &&
    !saving &&
    !blocked &&
    pending.length > 0;
  async function saveAll() {
    return canSave && saveRows(pending, false);
  }
  async function saveRows(rows: typeof pending, singleFile: boolean) {
    const blockedRow = rows.find(saveBlocked);
    if (!active || !catalog || catError || saving || blockedRow || pending !== readPending()) {
      const path = blockedRow && localPath(blockedRow.target.kind, blockedRow.target.name);
      setWarning([path, blockedRow?.entry.error || t("processesWorkspace.notSaved")].filter(Boolean).join(": "));
      return false;
    }
    const selection = selectionGeneration.current;
    setSaving(true);
    setWarning("");
    try {
      const first = rows[0].target;
      const ok = singleFile && rows.length === 1
        ? await store.save(sourceOf(scope, first.kind, first.name))
        : await store.saveProcessGroup(
            scope,
            rows.map(({ target, entry }) => ({
              target,
              text: entry.text,
              version: entry.document!.version,
            })),
          );
      if (selection !== selectionGeneration.current) return false;
      if (!ok) {
        setWarning(
          store.get(sourceOf(scope, first.kind, first.name)).error ||
            t("processesWorkspace.notSaved"),
        );
        retry((n) => n + 1);
      }
      return ok;
    } catch (e) {
      if (selection === selectionGeneration.current) setWarning(err(e));
      return false;
    } finally {
      setSaving(false);
    }
  }

  function enterYaml(focusKind?: DocumentKind, afterSave = false) {
    if (!active || saving) return;
    // A save already advances the revision of every open source. Otherwise
    // run the same non-destructive inspection as on window focus.
    if (!afterSave) {
      for (const kind of kinds) docs[kind].inspect();
    }
    setWarning("");
    patch({ mode: "yaml" });
    if (focusKind) setFocus({ kind: focusKind, seq: (focus?.seq ?? 0) + 1 });
  }

  // Switching views retains drafts. Replacing/closing files actually removes
  // them, so only those files (plus linked edits) enter the close dialog.
  type Transition = {
    leaving?: DocumentKind[];
    rows: typeof pending;
    proceed: (saved: boolean) => void;
  };
  const [question, setQuestion] = useState<Transition>();
  useLayoutEffect(() => {
    setQuestion(undefined);
    setProfileProbe(undefined);
  }, [active, sel]);
  const affected = (rows: typeof pending, leaving?: DocumentKind[]) =>
    leaving ? rows.filter(row => !row.entry.saving && leaving.some(k => inDocumentGroup(k, row.target))) : rows;
  function requestTransition(leaving: DocumentKind[] | undefined, proceed: Transition["proceed"]) {
    setProfileProbe(undefined);
    if (!active || pending !== readPending()) {
      setWarning(t("processesWorkspace.changed"));
      return;
    }
    const rows = affected(pending, leaving);
    if (!rows.length) {
      proceed(false);
      return;
    }
    const transition = { rows, leaving, proceed };
    if (leaving ? readAutoSaveOnClose() : readAutoSaveOnLeave())
      void resolveTransition(transition, "save");
    else setQuestion(transition);
  }
  async function resolveTransition(
    transition: Transition, decision: "save" | "discard" | "keep", remember = false,
  ) {
    setQuestion(undefined);
    const { rows, leaving, proceed } = transition;
    const current = affected(readPending(), leaving);
    if (!active || rows.length !== current.length ||
        rows.some((row, i) => row.entry !== current[i].entry || row.target !== current[i].target)) {
      setWarning(t("processesWorkspace.changed"));
      return;
    }
    if (decision === "save") {
      if (!(await saveRows(rows, !!leaving))) return;
      if (affected(readPending(), leaving).length) {
        setWarning(t("workspace.thereAreNewEditsInTheEditorReviewThemBefore"));
        return;
      }
      if (remember) {
        try { setAutoSaveOnLeave(true); }
        catch (error) { setWarning(err(error)); return; }
      }
    } else if (decision === "discard") {
      if (!store.discardProcessDrafts(scope, discardRows(rows))) {
        setWarning(t("processesWorkspace.discardChanged"));
        return;
      }
      retry(n => n + 1);
    }
    setWarning("");
    proceed(decision === "save");
  }
  function changeView(mode: Selection["mode"], focusKind?: DocumentKind) {
    if (!active || saving || yamlOnly || showYaml === (mode === "yaml")) return;
    requestTransition(undefined, saved => {
      if (mode === "yaml") enterYaml(focusKind, saved);
      else patch({ mode });
    });
  }
  const questionPaths = question?.rows.map(({target,entry}) =>
    entry.document?.relativePath || localPath(target.kind, target.name)
  );
  const choice = (k: DocumentKind) => {
    const source = docs[k].file,
      defaultValue = k === "pipeline" ? "" : "@auto";
    const placeholder = {
      pipeline: "processesWorkspace.select",
      workflow: "processesWorkspace.selectWorkflow",
      profile: "processesWorkspace.selectProfile",
    } as const;
    const caption = sel[k] === null
      ? t(placeholder[k])
      : k === "workflow" && sel.workflow === "@none"
        ? t("processesWorkspace.noWorkflow")
        : source?.name ?? t(k === "pipeline" ? placeholder.pipeline : "processesWorkspace.auto");
    const opts = fileChoices(files[k]);
    if (k === "profile" && r.value && !r.value.readOnly)
      opts.push({
        value: "@variables",
        primary: t("processesWorkspace.variables"),
      });
    if (k !== "pipeline") {
      opts.unshift({ value: "@auto", primary: t("processesWorkspace.auto") });
      if (k === "workflow")
        opts.splice(1, 0, {
          value: "@none",
          primary: t("processesWorkspace.noWorkflow"),
        });
    }
    return (
      <ProcessPicker
        key={k}
        activate={pickerRequest?.kind === k ? pickerRequest.seq : undefined}
        kind={k}
        entries={opts}
        detail={
          source
            ? k === "profile" &&
              !sel.profile &&
              !stale &&
              preview?.profileActivation
              ? t("processesWorkspace.profileFrom", {
                  origin: t(
                    source.origin === "project"
                      ? "processesWorkspace.projectSource"
                      : "processesWorkspace.librarySource",
                  ),
                  source: t(
                    `processesWorkspace.activation.${preview.profileActivation}`,
                  ),
                })
              : k === "workflow" && !sel.workflow
                ? t("processesWorkspace.auto")
                : t(
                    source.origin === "project"
                      ? "processesWorkspace.projectSource"
                      : "processesWorkspace.librarySource",
                  )
            : undefined
        }
        value={sel[k] === null ? "" : sel[k] ?? (k === "pipeline" ? keyOf(source) : defaultValue)}
        caption={caption}
        onChoose={(v) => select(k, v)}
        newItem={t("processesWorkspace.new", { kind: kindLabel(k) })}
        onNew={() => beginCreation({ kind: k })}
        disabled={catalogBusy && !catalog}
      />
    );
  };
  useAssistantScreenView("processes", showYaml ? "yaml" : "schema");
  const workspace = useRef<HTMLElement>(null);
  const saveSchema = useEffectEvent((event: KeyboardEvent) => {
    if (showYaml || !canSave || event.defaultPrevented || event.isComposing ||
        event.altKey || event.shiftKey || event.ctrlKey === event.metaKey ||
        (event.code !== "KeyS" && event.key.toLowerCase() !== "s")) return;

    // Applying a schema form can return focus to the page. Don't intercept
    // shortcuts in an unapplied form, a modal, the assistant or the terminal.
    const target = event.target;
    if (target !== document.body && target !== document &&
        (!(target instanceof Element) || !workspace.current?.contains(target) ||
          target.closest("form, input, textarea, [contenteditable=true], [role=dialog]"))) return;
    if (document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')) return;
    event.preventDefault();
    if (!event.repeat) void saveAll();
  });
  useEffect(() => {
    if (showYaml || !canSave) return;
    document.addEventListener("keydown", saveSchema);
    return () => document.removeEventListener("keydown", saveSchema);
  }, [showYaml, canSave]);
  const hasYamlDocuments = showYaml && kinds.some((k) => docs[k].file);
  const refreshLabel = !showYaml && preview && stale
    ? t("processesWorkspace.updating")
    : catalog && catalogBusy ? t("processesWorkspace.loading") : null;
  const copyPipeline = pipeline?.origin === "home" ? (
    <HintButton
      type="button"
      className="quiet pw-icon-action"
      aria-label={t("processesWorkspace.copy")}
      hint={t("processesWorkspace.copy")}
      disabled={!p.value || !active}
      onClick={() => beginCreation({ kind: "pipeline", initialName: pipeline.name, copyText: p.value?.text })}
    >
      <Copy size={15} aria-hidden="true" />
    </HintButton>
  ) : null;
  const schemaSources = {
    pipeline: p.value!,
    workflow: w.value,
    profile: r.value,
  };
  return (
    <section
      ref={workspace}
      className="pw-workspace"
      aria-label={t("processesWorkspace.title")}
    >
      <div className="pw-toolbar wv-toolbar">
        <div className="pw-picker-group" ref={pickerGroup}>{kinds.map(choice)}</div>
        <div className="wv-toolbar-actions pw-toolbar-actions">
          <WorkspaceViewSwitch<Selection["mode"]>
            className="pw-switch"
            label={t("processesWorkspace.viewMode")}
            value={showYaml ? "yaml" : "schema"}
            onChange={(mode) => void changeView(mode)}
            options={[
              { value: "schema", label: t("processesWorkspace.schema"), icon: GitFork },
              { value: "yaml", label: t("processesWorkspace.yaml"), icon: FileCode2 },
            ]}
          />
          <div className="pw-toolbar-buttons">
            <ToolbarActions
              save={
                <HintButton
                  type="button"
                  className="wv-toolbar-icon pw-save"
                  aria-label={t("general.save")}
                  hint={blocked ? localPath(blocked.target.kind, blocked.target.name) : t("general.save")}
                  disabled={!canSave}
                  onClick={() => void saveAll()}
                >
                  <Save size={16} aria-hidden />
                </HintButton>
              }
              reset={
                <HintButton
                  type="button"
                  className="wv-toolbar-icon"
                  aria-label={t("processesWorkspace.discardAll")}
                  hint={t("processesWorkspace.discardAll")}
                  disabled={!discardable(discardRows(pending))}
                  onClick={() => requestDiscard()}
                >
                  <Undo2 size={16} aria-hidden />
                </HintButton>
              }
              assistant={<ProcessesHelp owner={scope} disabled={!active} />}
              refresh={
                <HintButton
                  type="button"
                  className="wv-toolbar-icon pw-reload"
                  hint={t("project.refresh")}
                  aria-label={t("project.refresh")}
                  disabled={catalogBusy}
                  onClick={() => retry((n) => n + 1)}
                >
                  {refreshLabel ? (
                    <span role="status" aria-label={refreshLabel} aria-busy="true">
                      <span className="loading-spinner" aria-hidden="true" />
                    </span>
                  ) : <RefreshCw size={16} aria-hidden />}
                </HintButton>
              }
              expand={<span className="pw-yaml-toolbar-slot" ref={setYamlToolbarSlot} />}
            />
          </div>
        </div>
      </div>
      {(pipeline?.origin === "home" || pending.length > 1) && (
        <div className="pw-context">
          {pipeline?.origin === "home" && (
            <small>{t("processesWorkspace.externalPipeline")}</small>
          )}
          {pending.length > 1 && (
            <small>
              {t("processesWorkspace.groupFiles", {
                files: pending
                  .map(({target}) => localPath(target.kind, target.name))
                  .join(", "),
              })}
            </small>
          )}

        </div>
      )}
      {infoError && (
        <p role="alert" className="pw-message error">
          {infoError}
        </p>
      )}
      {!showYaml && kinds.some((k) => docs[k].error || docs[k].conflict) && (
        <div className="pw-message">
          {kinds
            .filter((k) => docs[k].error || docs[k].conflict)
            .map((k) => (
              <button
                key={k}
                type="button"
                className="text"
                // Let the user inspect and fix errors without retrying the failed save.
                onClick={() => enterYaml(k)}
              >
                {kindLabel(k)}:{" "}
                {docs[k].error || t("processesWorkspace.externalChange")}
              </button>
            ))}
        </div>
      )}
      {hasYamlDocuments ? (
        <ProcessesYaml
          onDiscard={requestDiscard}
          canDiscard={(k) => !!docs[k].dirty && discardable(discardRows(pending, k))}
          toolbarSlot={yamlToolbarSlot}
          saveDisabled={!catalog || !!catError || saving}
          copyPipeline={copyPipeline}
          docs={docs}
          session={session}
          focus={focus}
          onClose={closeSource}
          edit={(k, v) => {
            const s = docs[k].local;
            if (s && docs[k].canEdit()) store.editProcess(s, v);
          }}
          store={store}
          onChanged={(kind, name) => {
            const selected = name
              ? sourceId({
                  kind,
                  name,
                  origin: "project",
                  path: localPath(kind, name),
                  editable: true,
                })
              : undefined;
            patch({
              [kind]: selected,
              ...(kind === "pipeline"
                ? {
                    workflow: undefined,
                    profile: undefined,
                  }
                : {}),
            });
            retry((n) => n + 1);
          }}
          groupedKinds={kinds.filter((k) => groupedByDoc[k].length > 1)}
        />
      ) : !catalog && catalogBusy ? (
        <LoadingState label={t("processesWorkspace.loading")} />
      ) : !catalog && catError ? null : !pipeline && kinds.some((k) => files[k].length) ? (
        <p className="pw-message">{t("processesWorkspace.chooseDocument")}</p>
      ) : !pipeline ? (
        <div className="pw-message">
          <Layers3 size={22} />
          <p>{t("processesWorkspace.empty")}</p>
          {!catalogBusy && !catError && (
            <button
              type="button"
              onClick={() => beginCreation({ kind: "pipeline" })}
            >
              <Plus size={14} />
              {t("processesWorkspace.new", { kind: kindLabel("pipeline") })}
            </button>
          )}
        </div>
      ) : !p.value && p.error ? null : !preview || !p.value ? (
        <LoadingState label={t("processesWorkspace.loading")} />
      ) : (
        <>
          {preview.status !== "ready" && (
            <div className="pw-message" role="alert">
              <strong>{t("processesWorkspace.noPreview")}</strong>{" "}
              {preview.diagnostic && (
                <span>
                  {[
                    preview.diagnostic.phase,
                    preview.diagnostic.space,
                    preview.diagnostic.line
                      ? t("processesWorkspace.line", {
                          line: preview.diagnostic.line,
                        })
                      : "",
                    preview.diagnostic.message,
                  ]
                    .filter(Boolean)
                    .join(" · ")}
                </span>
              )}
              <button
                type="button"
                className="quiet"
                onClick={() => openSource(w.value ? "workflow" : "pipeline")}
              >
                {t("processesWorkspace.openSource")}
              </button>
            </div>
          )}
          <ProcessSchema
            key={keyOf(pipeline)}
            diagramActions={copyPipeline}
            preview={preview}
            updating={stale}
            sources={schemaSources}
            relatedWorkflows={related.value ? [related.value] : []}
            relatedPending={!!extra && !related.value}
            onEdit={editGroup}
            onSource={openSource}
          />
        </>
      )}
      {active && question && questionPaths && (question.leaving ? (
        <DiscardFileDraftsDialog
          paths={questionPaths}
          onCancel={() => setQuestion(undefined)}
          onConfirm={() => void resolveTransition(question, "discard")}
          onSave={() => void resolveTransition(question, "save")}
        />
      ) : (
        <WorkspaceLeaveDialog
          files={questionPaths}
          onStay={() => setQuestion(undefined)}
          onKeep={() => void resolveTransition(question, "keep")}
          onSave={remember => void resolveTransition(question, "save", remember)}
        />
      ))}
      {discardRequest && confirmable && (
        <DiscardFileDraftsDialog
          paths={discardRequest.rows.map(({target,entry}) => entry.document?.relativePath || localPath(target.kind,target.name))}
          onCancel={() => setDiscardRequest(null)}
          onConfirm={() => {
            setDiscardRequest(null);
            if (!canConfirmDiscard() || !store.discardProcessDrafts(scope, discardRequest.rows)) {
              setWarning(t("processesWorkspace.discardChanged"));
              return;
            }
            setWarning("");
            // Resume observing saved files immediately, e.g. a newer disk copy after a conflict.
            retry(n => n + 1);
          }}
        />
      )}
      {varsOpen && r.value && (
        <ProcessVariables
          key={keyOf(profile)}
          source={r.value}
          onClose={() => setVarsOpen(false)}
          onApply={(before, after) => {
            if (
              !r.local ||
              !r.canEdit() ||
              r.conflict ||
              store.get(r.local).text !== before
            )
              throw Error(t("processesWorkspace.changed"));
            store.editProcess(r.local, after);
          }}
        />
      )}
      {action && (
        <ProcessCreate
          key={action.kind + action.initialName}
          action={action}
          files={files[action.kind]}
          busy={saving || !!profileProbe || !!question}
          failure={warning}
          onCreate={create}
          onClose={() => setAction(null)}
        />
      )}
    </section>
  );
}
