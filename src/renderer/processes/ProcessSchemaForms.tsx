import { useState, type ReactNode } from "react";
import { Plus, Trash2 } from "lucide-react";
import { t } from "../../shared/i18n";
import { ProcessScriptEditor } from "./ProcessScript";
import { record } from "./ProcessSchemaSource";

type Spec = {
  kind:
    | "text"
    | "prose"
    | "script"
    | "boolean"
    | "number"
    | "choice"
    | "list"
    | "map"
    | "object"
    | "any";
  format?: "markdown";
  choices?: string[];
  item?: Spec;
  fields?: Record<string, Spec>;
  required?: string[];
  min?: number;
};
export type FieldSpec = Spec;
const text: Spec = { kind: "text" },
  prose: Spec = { kind: "prose" },
  prompt: Spec = { kind: "prose", format: "markdown" },
  script: Spec = { kind: "script" },
  bool: Spec = { kind: "boolean" },
  any: Spec = { kind: "any" };
const one = (...choices: string[]): Spec => ({ kind: "choice", choices }),
  list = (item: Spec): Spec => ({ kind: "list", item }),
  map = (item: Spec): Spec => ({ kind: "map", item }),
  obj = (fields: Record<string, Spec>, required?: string[]): Spec => ({
    kind: "object",
    fields,
    required,
  }),
  integer = (min: number): Spec => ({ kind: "number", min });
const skills = list(text),
  env = map(text),
  approve = one("auto", "plan", "dialog"),
  when = one("start", "checkpoints", "finish", "message"),
  rw = one("r", "w", "rw");
const helper = { prompt, skills, env, agent: text, delegate: bool },
  pass = { agent: text, env };
const header = {
  name: text,
  description: prose,
  roles: map(prose),
  repeatable: bool,
};
const base = {
  title: text,
  prompt,
  roles: list(text),
  skills,
  communication: bool,
  trigger: one("on_success", "manual"),
  script,
  before_script: script,
  after_script: script,
  timeout: text,
  assistants: map(obj({ when, prompt, skills, gate: bool }, ["when"])),
  depends_on: list(text),
};
const stage = {
  prompt,
  agent: text,
  env,
  skills,
  approve,
  loop: integer(1),
  skip: bool,
  manual: bool,
  notes: map(prose),
  assistants: map(obj({ ...helper, when, gate: bool, skip: bool })),
  gates: list(
    obj(
      { name: text, script, agent: text, timeout: text, prompt, env },
      ["name"],
    ),
  ),
  reflect: obj({ file: text, mode: rw }, ["file"]),
  memory: bool,
};
const global = {
  agent: text,
  profile: text,
  prompt,
  env,
  assistants: map(obj(helper)),
  delegation: obj({ depth: integer(0), max_tasks: integer(1) }),
  memory: obj({
    method: one("reflect", "alignment"),
    path: text,
    max_rules: integer(1),
    commit: bool,
    mode: rw,
  }),
  build: obj({ ...pass, review: obj({ ...pass, additional: obj(pass) }) }),
  repeat: obj({ max_cycles: integer(0), keep_runs: integer(0) }),
  gates: obj({
    patience: integer(0),
    max_iterations: integer(0),
    fresh_correction: bool,
  }),
};
const { depends_on: _deps, assistants: _assist, ...extended } = base;
export const catalog: Record<
  "header" | "base" | "stage" | "global" | "extend",
  Record<string, Spec>
> = {
  header,
  base,
  stage,
  global,
  extend: {
    ...extended,
    before: list(text),
    after: list(text),
    agent: text,
    approve,
    loop: integer(1),
  },
};
export type FieldScope = keyof typeof catalog;
export const required = (scope: FieldScope, key: string) =>
  (scope === "header" && ["name", "description"].includes(key)) ||
  (["base", "extend"].includes(scope) && key === "title");
export function initialValue(s: Spec): unknown {
  switch (s.kind) {
    case "boolean":
      return false;
    case "number":
      return s.min ?? 0;
    case "list":
      return [];
    case "map":
      return {};
    case "object":
      return Object.fromEntries(
        (s.required ?? []).map((k) => [k, initialValue(s.fields![k])]),
      );
    case "choice":
      return s.choices?.[0] ?? "";
    default:
      return "";
  }
}
function infer(v: unknown): Spec {
  return Array.isArray(v)
    ? list(any)
    : record(v)
      ? map(any)
      : typeof v === "boolean"
        ? bool
        : typeof v === "number"
          ? { kind: "number" }
          : prose;
}
type ControlProps = {
  spec: Spec;
  value: unknown;
  onChange: (x: unknown) => void;
  label: string;
};
function NewKey({
  available,
  onAdd,
}: {
  available: string[] | null;
  onAdd: (s: string) => boolean;
}) {
  const [key, setKey] = useState(""),
    [error, setError] = useState(false);
  const id = available ? key || available[0] || "" : key;
  if (available && !available.length) return null;
  return (
    <div className="ps-new-key">
      {available ? (
        <select
          aria-label={t("processSchema.property")}
          value={id}
          onChange={(e) => setKey(e.target.value)}
        >
          {available.map((k) => (
            <option key={k}>{k}</option>
          ))}
        </select>
      ) : (
        <input
          placeholder={t("processSchema.property")}
          aria-label={t("processSchema.property")}
          value={key}
          onChange={(e) => {
            setKey(e.target.value);
            setError(false);
          }}
        />
      )}
      <button
        type="button"
        disabled={!id.trim()}
        onClick={() => {
          if (onAdd(id.trim())) {
            setKey("");
            setError(false);
          } else setError(true);
        }}
      >
        <Plus size={14} />
        {t("processSchema.add")}
      </button>
      {error && <small role="alert">{t("processSchema.duplicate")}</small>}
    </div>
  );
}
export function ValueControl({
  spec,
  value,
  onChange,
  label,
}: ControlProps): ReactNode {
  if (spec.kind === "any") {
    const current =
      value === null
        ? "null"
        : Array.isArray(value)
          ? "list"
          : record(value)
            ? "map"
            : typeof value === "boolean"
              ? "boolean"
              : typeof value === "number"
                ? "number"
                : "text";
    const defs: Record<string, Spec> = {
      text: prose,
      list: list(any),
      map: map(any),
      boolean: bool,
      number: { kind: "number" },
    };
    const names: Record<string, string> = {
      text: t("processSchema.textType"),
      list: t("processSchema.listType"),
      map: t("processSchema.mapType"),
      boolean: t("processSchema.booleanType"),
      number: t("processSchema.numberType"),
      null: "null",
    };
    return (
      <div className="ps-generic-value">
        <select
          aria-label={t("processSchema.valueType") + " · " + label}
          value={current}
          onChange={(e) =>
            onChange(
              e.target.value === "null"
                ? null
                : initialValue(defs[e.target.value]),
            )
          }
        >
          {Object.keys(names).map((k) => (
            <option key={k} value={k}>
              {names[k]}
            </option>
          ))}
        </select>
        {current !== "null" && (
          <ValueControl
            label={label}
            spec={defs[current]}
            value={value}
            onChange={onChange}
          />
        )}
      </div>
    );
  }
  const s = spec;
  if (s.kind === "boolean")
    return (
      <label className="ps-checkbox">
        <input
          aria-label={label}
          type="checkbox"
          checked={value === true}
          onChange={(e) => onChange(e.target.checked)}
        />
        {label}
      </label>
    );
  if (s.kind === "choice") {
    const choices = [
      ...new Set([
        ...(typeof value === "string" && value ? [value] : []),
        ...(s.choices ?? []),
      ]),
    ];
    return (
      <select
        aria-label={label}
        value={String(value ?? "")}
        onChange={(e) => onChange(e.target.value)}
      >
        {choices.map((k) => (
          <option key={k}>{k}</option>
        ))}
      </select>
    );
  }
  if (s.kind === "number")
    return (
      <input
        type="number"
        step={1}
        min={s.min}
        aria-label={label}
        required
        value={Number.isFinite(value) ? Number(value) : ""}
        onChange={(e) =>
          onChange(e.target.value === "" ? null : Number(e.target.value))
        }
      />
    );
  if (s.kind === "list" || (s.kind === "script" && Array.isArray(value))) {
    const a = Array.isArray(value) ? value : [],
      item = s.kind === "script" ? script : (s.item ?? any);
    return (
      <div className="ps-control-list">
        {a.map((v, i) => (
          <div className="ps-control-item" key={i}>
            <ValueControl
              label={label + " " + (i + 1)}
              spec={item}
              value={v}
              onChange={(x) => onChange(a.map((old, n) => (n === i ? x : old)))}
            />
            <button
              type="button"
              aria-label={t("processSchema.remove")}
              onClick={() => onChange(a.filter((_, n) => i !== n))}
            >
              <Trash2 size={14} />
            </button>
          </div>
        ))}
        <button
          type="button"
          onClick={() => onChange([...a, initialValue(item)])}
        >
          <Plus size={14} />
          {t("processSchema.addItem")}
        </button>
      </div>
    );
  }
  if (s.kind === "map" || s.kind === "object") {
    const o = record(value) ? value : {};
    return (
      <div className="ps-control-map">
        {Object.entries(o).map(([k, v]) => (
          <fieldset key={k}>
            <legend>{k}</legend>
            <ValueControl
              spec={s.fields?.[k] ?? s.item ?? any}
              value={v}
              label={k}
              onChange={(x) => onChange({ ...o, [k]: x })}
            />
            {!s.required?.includes(k) && (
              <button
                className="ps-quiet"
                type="button"
                aria-label={t("processSchema.remove") + " " + k}
                onClick={() =>
                  onChange(
                    Object.fromEntries(
                      Object.entries(o).filter(([key]) => key !== k),
                    ),
                  )
                }
              >
                <Trash2 size={14} />
              </button>
            )}
          </fieldset>
        ))}
        <NewKey
          available={
            s.fields
              ? Object.keys(s.fields).filter((k) => !Object.hasOwn(o, k))
              : null
          }
          onAdd={(k) => {
            if (
              Object.hasOwn(o, k) ||
              ["__proto__", "prototype", "constructor"].includes(k)
            )
              return false;
            onChange({
              ...o,
              [k]: initialValue(s.fields?.[k] ?? s.item ?? any),
            });
            return true;
          }}
        />
      </div>
    );
  }
  if (s.kind === "script")
    return <ProcessScriptEditor label={label} value={String(value ?? "")} onChange={onChange} />;
  if (s.kind === "prose")
    return (
      <textarea
        data-editor-surface={s.format === "markdown" ? "" : undefined}
        aria-label={label}
        value={String(value ?? "")}
        rows={5}
        spellCheck={false}
        onChange={(e) => onChange(e.target.value)}
      />
    );
  return (
    <input
      aria-label={label}
      value={String(value ?? "")}
      onChange={(e) => onChange(e.target.value)}
    />
  );
}
export function FieldForm({
  scope,
  field,
  sourceValues,
  stageIds,
  onApply,
  children,
  exclude = [],
}: {
  scope: FieldScope;
  field?: string;
  sourceValues: Record<string, unknown>;
  stageIds: string[];
  onApply: (key: string, value: unknown) => void;
  children: ReactNode;
  exclude?: string[];
}) {
  const keys = field
    ? [field]
    : Object.keys(catalog[scope]).filter(
        (k) => !Object.hasOwn(sourceValues, k) && !exclude.includes(k),
      );
  const [key, setKey] = useState(field ?? keys[0] ?? "");
  const definition = (k: string) =>
    ["after", "before", "depends_on"].includes(k) && stageIds.length
      ? list(one(...stageIds))
      : (catalog[scope][k] ?? any);
  const spec = definition(key);
  const [value, setValue] = useState<unknown>(() =>
    field ? structuredClone(sourceValues[field]) : initialValue(spec),
  );
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        if (key) onApply(key, value);
      }}
    >
      {!field && (
        <label>
          {t("processSchema.field")}
          <select
            aria-label={t("processSchema.field")}
            value={key}
            onChange={(e) => {
              setKey(e.target.value);
              setValue(initialValue(definition(e.target.value)));
            }}
          >
            {keys.map((k) => (
              <option key={k}>{k}</option>
            ))}
          </select>
        </label>
      )}
      {key ? (
        <div className="ps-field-input">
          <strong>{key}</strong>
          <ValueControl
            spec={spec}
            label={key}
            value={value}
            onChange={setValue}
          />
        </div>
      ) : (
        <p>{t("processSchema.noFields")}</p>
      )}
      <div className="ps-modal-actions">
        {children}
        <button className="primary" type="submit" disabled={!key}>
          {t("processSchema.apply")}
        </button>
      </div>
    </form>
  );
}
