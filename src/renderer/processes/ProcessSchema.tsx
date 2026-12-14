import {
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ChevronDown,
  ChevronRight,
  Maximize2,
  Minimize2,
  FileCode2,
  Pencil,
  Ellipsis,
  Plus,
  GitPullRequestArrow,
  Undo2,
  Lock,
  ArrowUpRight,
} from "lucide-react";
import { t } from "../../shared/i18n";
import { useLocale } from "../useLocale";
import { useViewActive } from "../RetainedViews";
import type { ProcessPreviewResult } from "../../shared/processes";
import { ProcessSchemaGraph, slotLabel, type Slot } from "./ProcessSchemaGraph";
import {
  catalog,
  FieldForm,
  required,
  type FieldScope,
  type FieldSpec,
} from "./ProcessSchemaForms";
import {
  changeField,
  editGraph,
  readData,
  literalTemplateHeader,
  literalWorkflowStage,
  literalHeaderMatches,
  record,
  type SchemaSources,
  type SchemaEdit,
  type SchemaKind,
  type SchemaSource,
  type GraphAction,
} from "./ProcessSchemaSource";
import { ProcessScriptPreview } from "./ProcessScript";
import { ProcessPromptValue } from "./ProcessPromptValue";
import "./ProcessSchema.css";
export type {
  SchemaSources,
  SchemaEdit,
  SchemaSource,
  SchemaKind,
} from "./ProcessSchemaSource";
export type ProcessSchemaProps = {
  diagramActions?: ReactNode;
  preview?: ProcessPreviewResult | null;
  sources: SchemaSources;
  relatedWorkflows?: SchemaSource[];
  relatedPending?: boolean;
  updating?: boolean;
  onEdit: (edits: SchemaEdit[]) => void | Promise<void>;
  onSource: (kind: SchemaKind) => void;
};
type Section = "diagram" | "document" | "stage";
type FieldTarget = {
  kind: "workflow" | "pipeline";
  index: number;
  path: (string | number)[];
  scope: FieldScope;
  data: Record<string, unknown>;
  exclude?: string[];
  literal?: NonNullable<ReturnType<typeof literalWorkflowStage>>;
};
type DialogState =
  | { type: "field"; target: FieldTarget; field?: string }
  | { type: "graph"; id: string | null; slots: Slot[] }
  | { type: "confirm"; edits: SchemaEdit[]; label: string; next?: string };
const safeRecord = (v: unknown): Record<string, unknown> =>
  record(v) ? v : {};
const stageLabel = (kind: SchemaKind) =>
  t(
    kind === "pipeline"
      ? "processSchema.pipeline"
      : kind === "workflow"
        ? "processSchema.workflow"
        : "processSchema.profile",
  );
function display(v: unknown, spec?: FieldSpec): ReactNode {
  if (typeof v === "string") {
    if (spec?.kind === "script") return <ProcessScriptPreview value={v} />;
    if (spec?.format === "markdown") return <ProcessPromptValue text={v} />;
    return v;
  }
  if (v === null || v === undefined) return <code>—</code>;
  if (Array.isArray(v))
    return v.length ? (
      <ul>
        {v.map((x, i) => (
          <li key={i}>{display(x, spec?.kind === "script" ? spec : spec?.item)}</li>
        ))}
      </ul>
    ) : (
      <code>[]</code>
    );
  if (record(v))
    return Object.keys(v).length ? (
      <dl>
        {Object.entries(v).map(([k, x]) => (
          <div key={k}>
            <dt title={k}>{k}</dt>
            <dd>{display(x, spec?.kind === "map" ? spec.item : spec?.fields?.[k])}</dd>
          </div>
        ))}
      </dl>
    ) : (
      <code>{"{}"}</code>
    );
  return String(v);
}
function Dialog({
  title,
  cancel,
  children,
}: {
  title: string;
  cancel: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null),
    uid = useId();
  useEffect(() => {
    const d = ref.current!,
      old = document.activeElement as HTMLElement | null;
    d.showModal();
    return () => {
      d.close();
      old?.focus();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="ps-dialog"
      aria-labelledby={uid}
      onCancel={(e) => {
        e.preventDefault();
        cancel();
      }}
    >
      <h3 id={uid}>{title}</h3>
      {children}
    </dialog>
  );
}
function EditorIdentity({
  id,
  title,
  onSave,
  disabled,
}: {
  id: string;
  title: string;
  onSave: (id: string, title: string) => void;
  disabled: boolean;
}) {
  const [name, setName] = useState(id),
    [text, setText] = useState(title);
  return (
    <form
      className="ps-identity"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(name.trim(), text.trim());
      }}
    >
      <label>
        {t("processSchema.stageId")}
        <input
          value={name}
          required
          onChange={(e) => setName(e.target.value)}
        />
      </label>
      <label>
        {t("processSchema.title")}
        <input
          value={text}
          required
          onChange={(e) => setText(e.target.value)}
        />
      </label>
      {(name !== id || text !== title) && (
        <button
          type="submit"
          disabled={!name.trim() || !text.trim() || disabled}
        >
          {t("processSchema.apply")}
        </button>
      )}
    </form>
  );
}
function Place({
  id,
  slots,
  cancel,
  submit,
}: {
  id: string | null;
  slots: Slot[];
  cancel: ReactNode;
  submit: (a: GraphAction) => void;
}) {
  const [pos, setPos] = useState(0),
    [name, setName] = useState(""),
    [title, setTitle] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const slot = slots[pos];
        if (!slot) return;
        submit(
          id
            ? { type: "move", id, ...slot }
            : { type: "add", id: name.trim(), title: title.trim(), ...slot },
        );
      }}
    >
      {id ? (
        <p>
          <b>{id}</b>
        </p>
      ) : (
        <>
          <label>
            {t("processSchema.stageId")}
            <input
              required
              autoFocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t("processSchema.stageIdExample")}
            />
          </label>
          <label>
            {t("processSchema.title")}
            <input
              required
              value={title}
              onChange={(e) => setTitle(e.target.value)}
            />
          </label>
        </>
      )}
      <label>
        {t("processSchema.position")}
        <select value={pos} onChange={(e) => setPos(Number(e.target.value))}>
          {slots.map((s, i) => (
            <option key={i} value={i}>
              {slotLabel(s)}
            </option>
          ))}
        </select>
      </label>
      <div className="ps-modal-actions">
        {cancel}
        <button className="primary" type="submit" disabled={!slots.length}>
          {t("processSchema.apply")}
        </button>
      </div>
    </form>
  );
}
function FieldCell({
  k,
  value,
  target,
  mutable,
  onEdit,
  onRemove,
}: {
  k: string;
  value: unknown;
  target: FieldTarget;
  mutable: boolean;
  onEdit: () => void;
  onRemove: () => void;
}) {
  const [menu, setMenu] = useState(false),
    ref = useRef<HTMLDivElement>(null),
    btn = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!menu) return;
    const close = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) setMenu(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setMenu(false);
        btn.current?.focus();
      }
    };
    document.addEventListener("pointerdown", close);
    document.addEventListener("keydown", esc, true);
    return () => {
      document.removeEventListener("pointerdown", close);
      document.removeEventListener("keydown", esc, true);
    };
  }, [menu]);
  return (
    <div className="ps-field-cell">
      <div className="ps-cell-head">
        <b title={k}>{k}</b>
        <div className="ps-actions" ref={ref}>
          {mutable && (
            <>
              <button
                className="ps-quiet"
                type="button"
                aria-label={
                  t("processSchema.edit") +
                  " " +
                  k +
                  " · " +
                  stageLabel(target.kind)
                }
                onClick={onEdit}
              >
                <Pencil size={13} />
                {t("processSchema.edit")}
              </button>
              {!required(target.scope, k) && (
                <>
                  <button
                    ref={btn}
                    type="button"
                    className="ps-quiet"
                    aria-haspopup="menu"
                    aria-expanded={menu}
                    aria-label={t("processSchema.fieldActions", { field: k })}
                    onClick={() => setMenu(!menu)}
                  >
                    <Ellipsis size={15} />
                  </button>
                  {menu && (
                    <div role="menu" className="ps-field-menu">
                      <button
                        role="menuitem"
                        type="button"
                        onClick={() => {
                          setMenu(false);
                          onRemove();
                        }}
                      >
                        {t("processSchema.removeField")}
                      </button>
                    </div>
                  )}
                </>
              )}
            </>
          )}
        </div>
      </div>
      <div className="ps-value">{display(value, catalog[target.scope][k])}</div>
    </div>
  );
}
type Row = { l?: string; r?: string; applied?: boolean; group: Group };
type Group =
  "changes" | "instructions" | "order" | "checks" | "runtime" | "other";
function grouped(
  left: Record<string, unknown>,
  right: Record<string, unknown>,
  eff: Record<string, unknown>,
  applied: boolean,
): Row[] {
  const rows: Row[] = [],
    ls = new Set(Object.keys(left)),
    rs = new Set(Object.keys(right));
  const group = (k: string): Group =>
    [
      "name",
      "title",
      "prompt",
      "agent",
      "roles",
      "skills",
      "assistants",
    ].includes(k)
      ? "instructions"
      : [
            "depends_on",
            "after",
            "before",
            "manual",
            "trigger",
            "loop",
            "skip",
          ].includes(k)
        ? "order"
        : ["approve", "gates", "notes", "communication", "reflect"].includes(k)
          ? "checks"
          : [
                "script",
                "before_script",
                "after_script",
                "env",
                "timeout",
                "memory",
              ].includes(k)
            ? "runtime"
            : "other";
  function take(l: string, r: string, change: boolean) {
    if (!ls.has(l) || !rs.has(r)) return;
    ls.delete(l);
    rs.delete(r);
    rows.push({ l, r, applied: change, group: change ? "changes" : group(l) });
  }
  // Show a connecting mark only where both the rendered contribution and a
  // change in the compiler result are present. Similar labels do not imply a merge.
  for (const [l, r] of [
    ["prompt", "prompt"],
    ["skills", "skills"],
    ["assistants", "assistants"],
    ["trigger", "manual"],
  ]) {
    if (
      l === "prompt" &&
      applied &&
      typeof right.prompt === "string" &&
      right.prompt.trim() &&
      eff.description === right.prompt
    ) {
      take(l, r, true);
      continue;
    }
    take(
      l,
      r,
      applied &&
        Object.hasOwn(eff, l) &&
        JSON.stringify(left[l]) !== JSON.stringify(eff[l]) &&
        right[r] !== null &&
        right[r] !== "",
    );
  }
  for (const [l, r] of [
    ["roles", "agent"],
    ["script", "env"],
    ["communication", "approve"],
  ])
    take(l, r, false);
  for (const k of ls) rows.push({ l: k, group: group(k) });
  for (const k of rs) rows.push({ r: k, group: group(k) });
  return rows;
}
const objectAt = (data: unknown, path: (string | number)[]) => {
  let value: any = data;
  for (const key of path)
    value = value != null && Object.hasOwn(value, key) ? value[key] : undefined;
  return safeRecord(value);
};
const groupTitle = (g: Group) =>
  t(
    (
      {
        changes: "processSchema.changedFields",
        instructions: "processSchema.instructions",
        order: "processSchema.order",
        checks: "processSchema.checks",
        runtime: "processSchema.runtime",
        other: "processSchema.other",
      } as const
    )[g],
  );
export function ProcessSchema({
  diagramActions,
  preview,
  sources,
  relatedWorkflows = [],
  relatedPending = false,
  updating = false,
  onEdit,
  onSource,
}: ProcessSchemaProps) {
  useLocale();
  const active = useViewActive();
  const [opened, setOpened] = useState<Record<Section, boolean>>({
      diagram: true,
      document: false,
      stage: true,
    }),
    [expanded, setExpanded] = useState<Section | null>(null);
  const [doc, setDoc] = useState<"pipeline" | "workflow">("pipeline"),
    [picked, pick] = useState<string | null>(null),
    [info, setInfo] = useState("");
  const [dl, setDl] = useState<DialogState | null>(null),
    [error, setError] = useState(""),
    [undo, setUndo] = useState<SchemaEdit[]>([]),
    [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null),
    focusBack = useRef<HTMLElement | null>(null),
    priorScroll = useRef(0),
    wasSelected = useRef<string | null>(null),
    snapshot = useRef(new Map<string, string>());
  const pipeline = sources.pipeline,
    wf = sources.workflow,
    stageList = preview?.status === "ready" ? preview.stages : [],
    selection = stageList.find((s) => s.id === picked) ?? stageList[0],
    id = selection?.id ?? null;
  useEffect(() => {
    if (preview?.status !== "ready") return;
    if (picked && !preview.stages.some((s) => s.id === picked)) {
      if (wasSelected.current === picked)
        setInfo(t("processSchema.stageGone", { id: picked }));
      pick(preview.stages[0]?.id ?? null);
    }
    wasSelected.current = id;
  }, [preview, id, picked]);
  useEffect(() => {
    if (!wf) setDoc("pipeline");
  }, [wf]);
  useEffect(() => {
    if (!active) {
      setDl(null);
      setExpanded(null);
    }
  }, [active]);
  const rev = () =>
    new Map(
      [pipeline, wf, ...relatedWorkflows]
        .filter((s): s is SchemaSource => !!s)
        .map((s) => [s.path, s.text]),
    );
  function isCurrent() {
    const r = rev();
    return (
      r.size === snapshot.current.size &&
      [...r].every(([k, v]) => snapshot.current.get(k) === v)
    );
  }
  const close = () => {
    if (!busy) {
      setDl(null);
      setError("");
    }
  };
  function show(x: DialogState) {
    snapshot.current = rev();
    setError("");
    setDl(x);
  }
  function restore() {
    setExpanded(null);
    requestAnimationFrame(() => {
      if (root.current) root.current.scrollTop = priorScroll.current;
      focusBack.current?.focus();
    });
  }
  useEffect(() => {
    if (!expanded || !active || dl) return;
    const esc = (e: KeyboardEvent) => {
      if (
        e.key === "Escape" &&
        !e.defaultPrevented &&
        !document.querySelector("dialog[open]")
      ) {
        e.preventDefault();
        restore();
      }
    };
    document.addEventListener("keydown", esc);
    return () => document.removeEventListener("keydown", esc);
  }, [expanded, active, dl]);
  const head = (s: Section, label: string, extras?: ReactNode) => (
    <div className="ps-section-bar">
      <button
        type="button"
        className="ps-section-label"
        aria-expanded={!!expanded || opened[s]}
        onClick={() => {
          if (expanded) restore();
          setOpened({ ...opened, [s]: !opened[s] });
        }}
      >
        {expanded || opened[s] ? (
          <ChevronDown size={16} />
        ) : (
          <ChevronRight size={16} />
        )}
        <b>{label}</b>
        {s === "stage" && !opened.stage && id && <small>{id}</small>}
      </button>
      <div className="ps-section-tools">
        {extras}
        <button
          type="button"
          className="ps-quiet"
          aria-label={
            (expanded
              ? t("processSchema.restore")
              : t("processSchema.expand")) +
            " " +
            label
          }
          onClick={(e) => {
            if (expanded) restore();
            else {
              focusBack.current = e.currentTarget;
              priorScroll.current = root.current?.scrollTop ?? 0;
              setExpanded(s);
            }
          }}
        >
          {expanded ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
        </button>
      </div>
    </div>
  );
  const section = (
    s: Section,
    label: string,
    body: ReactNode,
    tools?: ReactNode,
  ) =>
    (!expanded || expanded === s) && (
      <section className={"ps-section ps-" + s}>
        {head(s, label, tools)}
        {(expanded || opened[s]) && body}
      </section>
    );
  function graphPlan(a: GraphAction) {
    try {
      if (updating) throw Error(t("processSchema.awaiting"));
      if (dl && !isCurrent()) throw Error(t("processSchema.changedSource"));
      if (relatedPending && ["rename", "delete", "move"].includes(a.type))
        throw Error(t("processSchema.waitSources"));
      const applied = wf && preview?.appliedWorkflow != null ? wf : null;
      const linked = [...relatedWorkflows];
      if (wf && !applied && wf.name === pipeline.name) linked.push(wf);
      const edits = editGraph({ ...sources, workflow: applied }, linked, a);
      if (!edits.length) {
        close();
        return;
      }
      // One operation/gesture on an unambiguous linear stage list is enough;
      // Undo is available. Show an impact preview for destructive or multi-file
      // changes and when editing dependencies in a branching graph.
      if (
        a.type !== "delete" &&
        edits.length === 1 &&
        (Array.isArray(data) || (a.type === "rename" && a.next === a.id))
      ) {
        void apply(edits, a.type === "rename" ? a.next : a.id);
        return;
      }
      show({
        type: "confirm",
        edits,
        label:
          a.type === "delete"
            ? t("processSchema.deleteStage", { id: a.id })
            : a.type === "add"
              ? t("processSchema.createStage")
              : a.type === "rename"
                ? t("processSchema.updateStage")
                : t("processSchema.reposition"),
        next:
          a.type === "delete" ? undefined : a.type === "rename" ? a.next : a.id,
      });
    } catch (e) {
      setError((e as Error).message);
    }
  }
  async function apply(edits: SchemaEdit[], next?: string) {
    if (busy) return;
    try {
      if (dl && !isCurrent()) throw Error(t("processSchema.changedSource"));
      setBusy(true);
      await onEdit(edits);
      setUndo(edits.map((e) => ({ ...e, after: e.before, before: e.after })));
      if (next) pick(next);
      setInfo("");
      setDl(null);
      setError("");
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  function fieldEdit(
    f: FieldTarget,
    k: string,
    value: unknown,
    remove = false,
  ) {
    try {
      if (dl && !isCurrent()) throw Error(t("processSchema.changedSource"));
      const s = sources[f.kind];
      if (!s || s.readOnly) return;
      const span = f.literal;
      const after = span
        ? s.text.slice(0, span.start) +
          changeField(s.text.slice(span.start, span.end), 0, [...span.path, k], value) +
          s.text.slice(span.end)
        : changeField(s.text, f.index, [...f.path, k], value);
      const edits: SchemaEdit[] = [
        { kind: f.kind, name: s.name, before: s.text, after },
      ];
      if (remove)
        show({
          type: "confirm",
          label: t("processSchema.removeField") + " · " + k,
          edits,
        });
      else void apply(edits);
    } catch (e) {
      setError((e as Error).message);
    }
  }
  const data = useMemo(() => readData(pipeline.text, 1), [pipeline.text]),
    header = useMemo(
      () => safeRecord(readData(pipeline.text, 0)),
      [pipeline.text],
    ),
    template = !!wf && /{[%#]/.test(wf.text),
    rawWorkflow = useMemo(
      () =>
        wf
          ? template
            ? literalTemplateHeader(wf.text)?.data
            : readData(wf.text, 0)
          : null,
      [wf?.text, template],
    ),
    rendered = useMemo(
      () =>
        preview?.renderedWorkflow
          ? safeRecord(readData(preview.renderedWorkflow, 0))
          : null,
      [preview?.renderedWorkflow],
    );
  const basePaths = useMemo(
    () =>
      new Map<string, (string | number)[]>(
        Array.isArray(data)
          ? data.flatMap((v, i) =>
              record(v) && typeof v.name === "string"
                ? [[v.name, [i]] as [string, number[]]]
                : [],
            )
          : Object.entries(safeRecord(data))
              .filter(([k, v]) => !k.startsWith(".") && record(v))
              .map(([k]) => [k, [k]]),
      ),
    [data],
  );
  const basePath = id ? basePaths.get(id) : undefined,
    editableIds = useMemo(() => new Set(basePaths.keys()), [basePaths]);
  // The native parser can resolve cross-document YAML aliases that the
  // renderer cannot address for pipeline edits. A workflow override needs
  // the original stage identity, not a writable path in the pipeline.
  const baseStage = !!basePath || (!!id && !!preview?.baseStageIds?.includes(id));
  const ext =
    !!id &&
    record(rendered?.extend) &&
    Object.hasOwn(rendered.extend, id) &&
    !baseStage;
  const profileValues = useMemo(
    () => (sources.profile ? readData(sources.profile.text, 0) : null),
    [sources.profile?.text],
  );
  const rightPath = id ? [ext ? "extend" : "stages", id] : [],
    leftData = basePath ? objectAt(data, basePath) : {},
    stageRight = objectAt(rendered ?? rawWorkflow, rightPath),
    renderedStage = record(rendered?.[rightPath[0]])
      ? (rendered[rightPath[0]] as Record<string, unknown>)[id!] : undefined,
    literal = useMemo(() =>
      wf && template && id && preview?.status === "ready" && rendered
        ? literalWorkflowStage(wf.text, preview.workflowLiteralLines ?? [],
            ext ? "extend" : "stages", id, rendered[rightPath[0]], baseStage && !ext)
        : null,
      [wf?.text, template, id, preview, rendered, ext, baseStage],
    ),
    rawRight = literal?.data ?? objectAt(rawWorkflow, rightPath);
  // Loop expansion can rename graph nodes. Only use explicit native source
  // associations; a matching prefix is not evidence of a shared attachment.
  const deferred =
    wf &&
    id &&
    preview?.status === "ready" &&
    preview.appliedWorkflow === wf.name
      ? (preview.deferredAssistants ?? []).filter((ref) =>
          ref.stageIds ? ref.stageIds.includes(id) : ref.stage === id,
        )
      : [];
  const inheritedReferences = new Map<string, unknown>();
  for (const ref of deferred) {
    if (ref.stage === id) continue;
    const authored = objectAt(rendered ?? rawWorkflow, [
      "stages",
      ref.stage,
      "assistants",
    ]);
    if (Object.hasOwn(authored, ref.name))
      inheritedReferences.set(ref.name, authored[ref.name]);
  }
  const effectiveRight = inheritedReferences.size
    ? {
        ...stageRight,
        assistants: {
          ...Object.fromEntries(inheritedReferences),
          ...safeRecord(stageRight.assistants),
        },
      }
    : stageRight;
  const left: FieldTarget = {
    kind: "pipeline",
    scope: "base",
    index: 1,
    path: basePath ?? [],
    data: leftData,
    exclude: Array.isArray(data) ? ["depends_on"] : [],
  };
  const right: FieldTarget = {
    kind: "workflow",
    scope: ext ? "extend" : "stage",
    index: 0,
    path: rightPath,
    data: rawRight,
    literal: literal ?? undefined,
  };
  function writable(f: FieldTarget, k?: string) {
    if (updating) return false;
    if (f.kind === "pipeline")
      return !pipeline.readOnly && (f.scope === "header" || !!basePath);
    if (!wf || wf.readOnly) return false;
    if (template)
      return !!f.literal || (f.scope === "global" && k !== undefined &&
        preview?.status === "ready" && literalHeaderMatches(f.data[k], rendered?.[k]));
    if (!record(rawWorkflow)) return false;
    if (f.scope === "global") return true;
    if (!id) return false;
    const key = ext ? "extend" : "stages";
    const entries = rawWorkflow[key];
    if (record(entries) && Object.hasOwn(entries, id)) return record(entries[id]);
    // Never materialize a computed key from a template expression. A new
    // override for an original base stage can be created in the workflow.
    return !ext && baseStage && (entries === undefined || record(entries)) &&
      renderedStage === undefined;
  }
  const editor = (f: FieldTarget, k?: string) =>
    show({ type: "field", target: f, field: k });
  const add = (f: FieldTarget) =>
    writable(f) ? (
      <button className="ps-quiet" onClick={() => editor(f)}>
        <Plus size={14} />
        {f.scope === "header" || f.scope === "global"
          ? t("processSchema.addSetting")
          : f.kind === "pipeline"
            ? t("processSchema.addPipelineField")
            : t("processSchema.addWorkflowField")}
      </button>
    ) : null;
  const sourceLink = (kind: SchemaKind, label: string) => (
    <button type="button" className="ps-quiet" onClick={() => onSource(kind)}>
      <FileCode2 size={13} />
      {label}
      <ArrowUpRight size={12} />
    </button>
  );
  const cell = (f: FieldTarget, k: string, value: unknown) => {
    const expression = typeof f.data[k] === "string" ? String(f.data[k]) : "",
      match = expression.match(/\{\{\s*([A-Za-z_]\w*)\s*\}\}/g);
    return (
      <div>
        <FieldCell
          k={k}
          value={value}
          target={f}
          mutable={writable(f, k) && Object.hasOwn(f.data, k)}
          onEdit={() => editor(f, k)}
          onRemove={() => fieldEdit(f, k, undefined, true)}
        />
        {f.kind === "workflow" &&
          f.scope === "stage" &&
          k === "assistants" &&
          deferred.length > 0 && (
            <p className="ps-note">
              {t("processSchema.deferredAssistants", {
                names: [...new Set(deferred.map((x) => x.name))].join(", "),
              })}
            </p>
          )}
        {f.kind === "workflow" &&
          preview?.profileName &&
          preview.profileName === sources.profile?.name &&
          record(profileValues) &&
          match?.map((token, i) => {
            const variable = token.slice(2, -2).trim();
            return Object.hasOwn(profileValues, variable) ? (
              <button
                key={i}
                type="button"
                className="ps-quiet ps-binding"
                title={token}
                onClick={() => onSource("profile")}
              >
                <code>{token}</code> · {preview.profileName}
                <ArrowUpRight size={11} />
              </button>
            ) : null;
          })}
      </div>
    );
  };
  const colHead = (f: FieldTarget) => (
    <div className={"ps-column-head ps-" + f.kind}>
      <strong>{stageLabel(f.kind)}</strong>
      {sources[f.kind] && sourceLink(f.kind, sources[f.kind]!.name)}
      {sources[f.kind]?.readOnly && (
        <Lock aria-label={t("processSchema.readOnly")} size={12} />
      )}
      <span className="ps-fill" />
      {sources[f.kind] && add(f)}
    </div>
  );
  const documentTarget: FieldTarget =
    doc === "pipeline"
      ? { kind: "pipeline", scope: "header", index: 0, path: [], data: header }
      : {
          kind: "workflow",
          scope: "global",
          index: 0,
          path: [],
          data: safeRecord(rawWorkflow),
        };
  const rows = grouped(
    Object.fromEntries(
      Object.entries(leftData).filter(([k]) => k !== "name" && k !== "title"),
    ),
    effectiveRight,
    selection?.fields ?? {},
    !!preview?.appliedWorkflow,
  );
  const cancel = (
    <button type="button" onClick={close} disabled={busy}>
      {t("processSchema.cancel")}
    </button>
  );
  const undoButton = undo.length ? (
    <button
      className="ps-quiet"
      onClick={async () => {
        try {
          await onEdit(undo);
          setUndo([]);
          setError("");
        } catch (e) {
          setError((e as Error).message);
        }
      }}
    >
      <Undo2 size={14} />
      {t("processSchema.undo")}
    </button>
  ) : null;
  return (
    <div
      ref={root}
      className={"process-schema" + (expanded ? " ps-expanded" : "")}
    >
      {!dl && error && (
        <p className="ps-warning" role="alert">
          {error}{" "}
          <button className="ps-quiet" onClick={() => setError("")}>
            ×
          </button>
        </p>
      )}
      {section(
        "diagram",
        t("processSchema.diagram"),
        <>
          {preview?.status === "ready" ? (
            <ProcessSchemaGraph
              fit={expanded === "diagram"}
              stages={stageList}
              selection={id}
              mutable={!pipeline.readOnly && !updating}
              editableIds={editableIds}
              onSelect={(stage) => {
                pick(stage);
                setInfo("");
              }}
              onDelete={(stage) => graphPlan({ type: "delete", id: stage })}
              onPlace={(stage, slots) => {
                if (stage && slots.length === 1)
                  graphPlan({ type: "move", id: stage, ...slots[0] });
                else show({ type: "graph", id: stage, slots });
              }}
            />
          ) : (
            <div className="ps-empty">
              {preview
                ? t("processSchema.noStage")
                : t("processSchema.awaiting")}
            </div>
          )}
          {preview?.status === "ready" && (
            <small className="ps-graph-caption">
              {t("processSchema.scopeNote")}
            </small>
          )}
        </>,
        <>{undoButton}{diagramActions}</>,
      )}
      {section(
        "document",
        t("processSchema.document"),
        <div className="ps-inspector">
          {colHead(documentTarget)}
          {Object.entries(documentTarget.data)
            .filter(
              ([k]) => doc === "pipeline" || !["stages", "extend"].includes(k),
            )
            .map(([k, v]) => (
              <div key={k} className="ps-doc-field">
                {cell(documentTarget, k, v)}
              </div>
            ))}
          {doc === "workflow" && wf && (
            <>
              <details
                className="ps-source-details"
                open={template || undefined}
              >
                <summary>{t("processSchema.sourceTemplate")}</summary>
                <pre>{wf.text}</pre>
              </details>
              {preview?.renderedWorkflow != null && (
                <details className="ps-source-details">
                  <summary>
                    {t("processSchema.rendered")}
                    {preview.profileName ? " · " + preview.profileName : ""}
                  </summary>
                  <pre>{preview.renderedWorkflow}</pre>
                </details>
              )}
            </>
          )}
        </div>,
        <div className="ps-tabs">
          {(["pipeline", "workflow"] as const).map((k) => (
            <button
              key={k}
              type="button"
              aria-pressed={doc === k}
              disabled={k === "workflow" && !wf}
              onClick={() => {
                setDoc(k);
                setOpened({ ...opened, document: true });
              }}
            >
              {stageLabel(k)}
            </button>
          ))}
        </div>,
      )}
      {section(
        "stage",
        t("processSchema.stage"),
        <div className="ps-inspector">
          {info && (
            <p role="status" className="ps-note">
              {info}
            </p>
          )}
          {selection && id ? (
            <>
              {!pipeline.readOnly && basePath ? (
                <EditorIdentity
                  key={id + String(leftData.title)}
                  id={id}
                  title={String(leftData.title ?? selection.title)}
                  disabled={busy || updating}
                  onSave={(next, title) =>
                    graphPlan({ type: "rename", id, next, title })
                  }
                />
              ) : (
                <h3 className="ps-read-id">
                  {id} <small>{selection.title}</small>
                </h3>
              )}
              <div className="ps-columns">
                {colHead(left)}
                {colHead(right)}
              </div>
              {template && wf && (
                <div className="ps-source-hint">
                  {t("processSchema.generatedInfo")}{" "}
                  {sourceLink("workflow", t("processSchema.sourceTemplate"))}
                </div>
              )}
              {(
                [
                  "changes",
                  "instructions",
                  "order",
                  "checks",
                  "runtime",
                  "other",
                ] as const
              ).map(
                (g) =>
                  rows.some((r) => r.group === g) && (
                    <div key={g} className="ps-field-group">
                      <h4>{groupTitle(g)}</h4>
                      {rows
                        .filter((r) => r.group === g)
                        .map((row) => (
                          <div
                            className={
                              "ps-columns ps-fields" +
                              (row.applied ? " ps-linked" : "")
                            }
                            key={JSON.stringify([row.l, row.r])}
                          >
                            {row.l ? (
                              cell(left, row.l, leftData[row.l])
                            ) : (
                              <span />
                            )}
                            {row.applied && (
                              <GitPullRequestArrow
                                className="ps-link"
                                aria-label={t("processSchema.applied")}
                                size={15}
                              />
                            )}{" "}
                            {row.r ? (
                              cell(right, row.r, effectiveRight[row.r])
                            ) : (
                              <span />
                            )}
                          </div>
                        ))}
                    </div>
                  ),
              )}
              {[
                preview?.pipelinePrompt,
                selection.fields.prompt,
                selection.fields.description,
              ].some((v) => typeof v === "string" && v.length) && (
                <details className="ps-source-details">
                  <summary>{t("processSchema.effectivePrompt")}</summary>
                  {[
                    [t("processSchema.flowPrompt"), preview?.pipelinePrompt],
                    ["prompt", selection.fields.prompt],
                    ["description", selection.fields.description],
                  ].map(([label, value]) =>
                    typeof value === "string" && value.length > 0 ? (
                      <div key={String(label)}>
                        <b>{String(label)}</b>
                        <ProcessPromptValue text={value} />
                      </div>
                    ) : null,
                  )}
                </details>
              )}
            </>
          ) : (
            <p className="ps-empty">{t("processSchema.noStage")}</p>
          )}
        </div>,
        sourceLink("pipeline", "YAML"),
      )}
      {dl && active && (
        <Dialog
          key={dl.type}
          title={
            dl.type === "field"
              ? dl.field
                ? t("processSchema.edit") + " · " + dl.field
                : t("processSchema.addSetting")
              : dl.type === "confirm"
                ? dl.label
                : dl.id
                  ? t("processSchema.reposition")
                  : t("processSchema.createStage")
          }
          cancel={close}
        >
          {error && (
            <p className="ps-warning" role="alert">
              {error}
            </p>
          )}
          {dl.type === "field" ? (
            <FieldForm
              field={dl.field}
              scope={dl.target.scope}
              sourceValues={dl.target.data}
              stageIds={stageList.map((s) => s.id).filter((k) => k !== id)}
              exclude={dl.target.exclude}
              onApply={(k, v) => fieldEdit(dl.target, k, v)}
            >
              {cancel}
            </FieldForm>
          ) : dl.type === "graph" ? (
            <Place
              id={dl.id}
              slots={dl.slots}
              cancel={cancel}
              submit={graphPlan}
            />
          ) : (
            <>
              <p>{t("processSchema.confirmDraft")}</p>
              {dl.edits.map((e) => (
                <details key={e.kind + e.name} className="ps-source-details">
                  <summary>
                    {stageLabel(e.kind)} · {e.name}
                  </summary>
                  <SourceDiff before={e.before} after={e.after} />
                </details>
              ))}
              <div className="ps-modal-actions">
                {cancel}
                <button
                  type="button"
                  className="primary"
                  disabled={busy}
                  onClick={() => void apply(dl.edits, dl.next)}
                >
                  {t("processSchema.apply")}
                </button>
              </div>
            </>
          )}
        </Dialog>
      )}
    </div>
  );
}
function SourceDiff({ before, after }: { before: string; after: string }) {
  const a = before.split(/\r?\n/),
    b = after.split(/\r?\n/);
  let start = 0,
    end = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  while (
    end < a.length - start &&
    end < b.length - start &&
    a[a.length - 1 - end] === b[b.length - 1 - end]
  )
    end++;
  return (
    <pre className="ps-diff">
      <del>
        {a
          .slice(start, a.length - end)
          .map((x) => "- " + x)
          .join("\n")}
      </del>
      <ins>
        {b
          .slice(start, b.length - end)
          .map((x) => "+ " + x)
          .join("\n")}
      </ins>
    </pre>
  );
}
