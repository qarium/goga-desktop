// Source editing only. This module never renders templates or composes pipelines.
import {
  isMap,
  isSeq,
  isScalar,
  isAlias,
  isNode,
  parseAllDocuments,
  stringify,
  type Node,
} from "yaml";
import { t } from "../../shared/i18n";
export type SchemaKind = "pipeline" | "workflow" | "profile";
export type SchemaSource = {
  name: string;
  path: string;
  text: string;
  readOnly: boolean;
};
export type SchemaSources = {
  pipeline: SchemaSource;
  workflow?: SchemaSource | null;
  profile?: SchemaSource | null;
};
export type SchemaEdit = {
  kind: SchemaKind;
  name: string;
  before: string;
  after: string;
};
export type GraphAction =
  | { type: "rename"; id: string; next: string; title: string }
  | { type: "delete"; id: string }
  | { type: "move"; id: string; after: string | null; before: string | null }
  | {
      type: "add";
      id: string;
      title: string;
      after: string | null;
      before: string | null;
    };
type Key = string | number;
const refuse = (): never => {
  throw Error(t("processSchema.sourceRequired"));
};
export const record = (x: unknown): x is Record<string, unknown> =>
  x !== null && typeof x === "object" && !Array.isArray(x);
const own = (x: object, k: Key) => Object.prototype.hasOwnProperty.call(x, k);
const equal = (a: unknown, b: unknown): boolean =>
  Object.is(a, b) ||
  (Array.isArray(a) &&
    Array.isArray(b) &&
    a.length === b.length &&
    a.every((v, i) => equal(v, b[i]))) ||
  (record(a) &&
    record(b) &&
    Object.keys(a).length === Object.keys(b).length &&
    Object.keys(a).every((k) => own(b, k) && equal(a[k], b[k])));
const lineStart = (text: string, pos: number) =>
  text.lastIndexOf("\n", pos - 1) + 1;
const afterLine = (text: string, pos: number) =>
  pos > 0 && text[pos - 1] === "\n"
    ? pos
    : text.indexOf("\n", pos) < 0
      ? text.length
      : text.indexOf("\n", pos) + 1;
const nl = (s: string) => (s.includes("\r\n") ? "\r\n" : "\n");
function documents(text: string) {
  const ds = parseAllDocuments(text, { keepSourceTokens: true });
  if (ds.some((d) => d.errors.length)) refuse();
  return ds;
}
function at(text: string, index: number, path: Key[]) {
  const root = documents(text)[index];
  if (!root) refuse();
  const node = root.getIn(path, true);
  if (!isNode(node) || !node.range) refuse();
  return node as Node & { range: [number, number, number] };
}
export function readData(text: string, index: number): unknown {
  try {
    return documents(text)[index]?.toJS({ maxAliasCount: 100 });
  } catch {
    return undefined;
  }
}
// A native Jinja render does not provide a reverse source map. A small, useful
// exception: complete literal top-level pairs followed by another literal YAML
// key before the first piece of template syntax. The following key delimits
// the editable bytes even for a multiline scalar. Never edit the boundary key.
export function literalTemplateHeader(
  text: string,
): { end: number; data: Record<string, unknown> } | null {
  const first = text.search(/{[{%#]/);
  if (first < 0) return null;
  try {
    const lead = text.slice(0, lineStart(text, first));
    const ds = documents(lead);
    if (ds.length !== 1 || !isMap(ds[0].contents) || ds[0].contents.flow)
      return null;
    const root = ds[0].contents;
    if (
      root.items.length < 2 ||
      root.items.some(
        (p) =>
          !isScalar(p.key) ||
          typeof p.key.value !== "string" ||
          p.key.value === "<<",
      )
    )
      return null;
    const fence = root.items.at(-1)?.key;
    if (
      !isScalar(fence) ||
      !fence.range ||
      lineStart(text, fence.range[0]) !== fence.range[0]
    )
      return null;
    const end = fence.range[0],
      prefix = text.slice(0, end),
      data = readData(prefix, 0);
    if (!record(data)) return null;
    // Anchors/aliases may be used by the generated suffix. Editing the anchor
    // would incidentally edit values not selected in a form.
    if (/(?:^|[\s[:,{])[&*][^\s]/m.test(prefix) || Object.hasOwn(data, "<<"))
      return null;
    return { end, data };
  } catch {
    return null;
  }
}
/** Locate a whole literal stage pair, never an instance rendered by a loop.
 * The projection is used only to locate YAML nodes: all patched bytes must
 * come from the unmodified source. Aliases, ambiguous boundaries and a
 * different set of rendered field keys fall back to the template editor. */
export function literalWorkflowStage(
  source: string, runs: [number, number][], group: string, id: string,
  renderedSection: unknown, allowNew: boolean,
) {
  if (!record(renderedSection) || !runs.length) return null;
  let run = 0;
  const projection = source.split("\n").map((line, index) => {
    while (run < runs.length && runs[run][1] <= index) run++;
    return run < runs.length && runs[run][0] <= index
      ? line : line.replace(/[^\r]/g, " ");
  }).join("\n");
  const sameKeys = (raw: Record<string, unknown>, rendered: unknown) =>
    record(rendered) && Object.keys(raw).length === Object.keys(rendered).length &&
      Object.keys(raw).every(k => own(rendered, k));
  const nextKeyLine = (key: unknown) => isScalar(key) && key.range
    ? lineStart(projection, key.range[0]) : source.length;
  try {
    const top = documents(projection)[0]?.contents;
    if (!isMap(top) || top.flow || top.anchor || top.has("<<")) return null;
    const section = top.items.find(p => isScalar(p.key) && p.key.value === group);
    const stages = section?.value;
    if (!isScalar(section?.key) || !section.key.range || !isMap(stages) ||
        !stages.range || stages.anchor || stages.has("<<")) return null;
    const pair = stages.items.find(p => isScalar(p.key) && p.key.value === id);
    const parent = lineStart(projection, section.key.range[0]);
    const nextSection = top.items[top.items.indexOf(section) + 1]?.key;
    const rendered = own(renderedSection, id) ? renderedSection[id] : undefined;
    if (stages.flow || !pair) {
      if (!pair && (!allowNew || rendered !== undefined)) return null;
      const end = afterLine(projection, stages.range[1]);
      const fence = nextKeyLine(nextSection);
      if (source.slice(parent, fence) !== projection.slice(parent, fence)) return null;
      const data = readData(source.slice(parent, end), 0);
      const map = record(data) ? data[group] : undefined;
      if (!record(map) || !sameKeys(map, renderedSection)) return null;
      const stage = pair ? map[id] : {};
      if (!record(stage) || (pair && !sameKeys(stage, rendered))) return null;
      return {start: parent, end, data: stage, path: [group, id]};
    }
    const node = pair.value;
    if (!isScalar(pair.key) || !pair.key.range || !isMap(node) || !node.range ||
        node.anchor || node.has("<<")) return null;
    const start = lineStart(projection, pair.key.range[0]);
    const end = afterLine(projection, node.range[1]);
    // Both boundaries matter. An inactive branch before the key can change
    // its parent; one after its last visible field can append the very key
    // the user is adding in a different profile.
    const nextStage = stages.items[stages.items.indexOf(pair) + 1]?.key;
    const fence = nextKeyLine(nextStage ?? nextSection);
    if (source.slice(parent, fence) !== projection.slice(parent, fence)) return null;
    const data = readData(source.slice(start, end), 0);
    const stage = record(data) ? data[id] : undefined;
    if (!record(stage) || !sameKeys(stage, rendered)) return null;
    return {start, end, data: stage, path: [id]};
  } catch {
    return null;
  }
}
export function literalHeaderMatches(raw: unknown, rendered: unknown) {
  return raw !== undefined && equal(raw, rendered);
}
function addressable(text: string, index: number, path: Key[]) {
  // A Jinja statement can produce or remove structural keys. Its rendered nodes
  // cannot establish write addresses in the template.
  if (index === 0 && /{[%#]/.test(text)) refuse();
  for (let n = 0; n <= path.length; n++) {
    const k = at(text, index, path.slice(0, n));
    if (isAlias(k) || ("anchor" in k && k.anchor)) refuse();
  }
}
function replace(s: string, start: number, end: number, v: string) {
  return s.slice(0, start) + v + s.slice(end);
}
function encoded(value: unknown, style?: string) {
  if (value === undefined) refuse();
  if (
    typeof value === "string" &&
    style === "QUOTE_SINGLE" &&
    !value.includes("\n")
  )
    return "'" + value.replaceAll("'", "''") + "'";
  if (typeof value === "string" && style === "QUOTE_DOUBLE")
    return JSON.stringify(value);
  return stringify(value, {
    collectionStyle: "flow",
    lineWidth: 0,
    blockQuote: false,
    simpleKeys: true,
  }).trimEnd();
}
function validPatch(
  before: string,
  after: string,
  index: number,
  path: Key[],
  value: unknown,
) {
  const beforeVal = readData(before, index),
    afterVal = readData(after, index);
  if (!record(beforeVal) && !Array.isArray(beforeVal)) return refuse();
  const cloned = structuredClone(beforeVal) as any;
  let target = cloned;
  for (const k of path.slice(0, -1)) {
    if (target[k] === undefined) target[k] = {};
    target = target[k];
  }
  if (value === undefined) {
    if (Array.isArray(target)) target.splice(Number(path.at(-1)), 1);
    else delete target[path.at(-1)!];
  } else
    Object.defineProperty(target, path.at(-1)!, {
      value,
      configurable: true,
      enumerable: true,
      writable: true,
    });
  if (!equal(afterVal, cloned)) refuse();
  return after;
}
function editValue(
  text: string,
  index: number,
  path: Key[],
  value: unknown,
): string {
  const key = path.at(-1)!;
  let parent: ReturnType<typeof at>;
  try {
    parent = at(text, index, path.slice(0, -1));
  } catch {
    if (value === undefined || path.length < 2) return refuse();
    return changeField(text, index, path.slice(0, -1), { [key]: value });
  }
  addressable(text, index, path.slice(0, -1));
  if (!isMap(parent) && !isSeq(parent)) refuse();
  const map = isMap(parent) ? parent : undefined;
  const pair = map?.items.find((p) => isScalar(p.key) && p.key.value === key);
  const target = map
    ? pair?.value
    : isSeq(parent)
      ? parent.items[Number(key)]
      : null;
  const range = isNode(target) ? target.range : null;
  if (
    range &&
    isNode(target) &&
    (isAlias(target) || ("anchor" in target && target.anchor))
  )
    refuse();
  if (range && value !== undefined) {
    const old = isNode(target) ? target.toJSON() : undefined;
    if (equal(old, value)) return text;
    if (record(value) && record(old) && isMap(target)) {
      let next = text;
      for (const k of new Set([...Object.keys(old), ...Object.keys(value)]))
        if (!equal(old[k], value[k]))
          next = changeField(
            next,
            index,
            [...path, k],
            own(value, k) ? value[k] : undefined,
          );
      return next;
    }
    if (
      Array.isArray(value) &&
      Array.isArray(old) &&
      old.length === value.length &&
      isSeq(target)
    ) {
      let next = text;
      value.forEach((v, i) => {
        if (!equal(v, old[i])) next = changeField(next, index, [...path, i], v);
      });
      return next;
    }
    const [a, b] = range,
      oldText = text.slice(a, b);
    // Do not erase comments, anchors or template statements embedded in a collection.
    if (
      (isMap(target) || isSeq(target)) &&
      /(?:^|\s)[#&*]|\{[%#]/m.test(oldText)
    )
      refuse();
    let out = encoded(value, isScalar(target) ? target.type : undefined);
    if (
      typeof value === "string" &&
      value.includes("\n") &&
      isMap(parent) &&
      !parent.flow &&
      isScalar(target) &&
      !target.comment
    ) {
      const indent =
        pair && isNode(pair.key) && pair.key.range
          ? pair.key.range[0] - lineStart(text, pair.key.range[0]) + 2
          : 2;
      out =
        (value.endsWith("\n") ? "|" : "|-") +
        nl(text) +
        value
          .replace(/\n$/, "")
          .split("\n")
          .map((l) => " ".repeat(indent) + l)
          .join(nl(text));
    }
    if (oldText.endsWith("\n")) out += nl(text);
    return replace(text, a, b, out);
  }
  if (
    value === undefined &&
    pair &&
    isNode(pair.key) &&
    pair.key.range &&
    range &&
    map
  ) {
    if (map.flow) {
      const idx = map.items.indexOf(pair),
        other = map.items[idx + 1],
        prior = map.items[idx - 1];
      if ((other && !isNode(other.key)) || (prior && !isNode(prior.value)))
        return refuse();
      let a = pair.key.range[0],
        b = range[1];
      if (other && isNode(other.key) && other.key.range) b = other.key.range[0];
      else if (prior && isNode(prior.value) && prior.value.range)
        a = prior.value.range[1];
      if (text.slice(a, b).includes("#")) return refuse();
      return replace(text, a, b, "");
    }
    if (map.items.length === 1) {
      const a = parent.range[0],
        b = parent.range[1];
      if (text.slice(a, b).includes("#")) return refuse();
      return replace(
        text,
        a,
        b,
        "{}" + (text.slice(a, b).endsWith("\n") ? nl(text) : ""),
      );
    }
    const start = lineStart(text, pair.key.range[0]);
    if (!/^\s*$/.test(text.slice(start, pair.key.range[0]))) return refuse();
    return replace(text, start, afterLine(text, range[2]), "");
  }
  if (value === undefined || !map || pair || typeof key !== "string")
    return refuse();
  if (map.flow) {
    const end = parent.range[1] - 1;
    if (text[end] !== "}") return refuse();
    return replace(
      text,
      end,
      end,
      (map.items.length ? ", " : "") + encoded(key) + ": " + encoded(value),
    );
  }
  const pos = afterLine(text, parent.range[1]),
    indent = parent.range[0] - lineStart(text, parent.range[0]);
  return replace(
    text,
    pos,
    pos,
    (pos && !text.slice(0, pos).endsWith("\n") ? nl(text) : "") +
      " ".repeat(indent) +
      encoded(key) +
      ": " +
      encoded(value) +
      (pos === text.length && !text.endsWith("\n") ? "" : nl(text)),
  );
}
export function changeField(
  text: string,
  index: number,
  path: Key[],
  value?: unknown,
): string {
  if (
    !path.length ||
    path.some(
      (k) =>
        typeof k === "string" &&
        ["__proto__", "constructor", "prototype"].includes(k),
    )
  )
    return refuse();
  if (index === 0 && /{[%#]/.test(text)) {
    const h = literalTemplateHeader(text);
    if (!h || path.length !== 1 || !own(h.data, path[0])) return refuse();
    const prefix = changeField(text.slice(0, h.end), 0, path, value);
    return prefix + text.slice(h.end);
  }
  return validPatch(
    text,
    editValue(text, index, path, value),
    index,
    path,
    value,
  );
}
export function stagePath(
  text: string,
  id: string,
): (string | number)[] | undefined {
  const body = readData(text, 1);
  if (Array.isArray(body)) {
    const idx = body.findIndex((s) => record(s) && s.name === id);
    return idx < 0 ? undefined : [idx];
  }
  if (record(body) && own(body, id) && record(body[id])) return [id];
}
function blockRange(text: string, index: number, p: Key[]): [number, number] {
  addressable(text, index, p);
  const node = at(text, index, p),
    parent = at(text, index, p.slice(0, -1));
  if ((isMap(parent) || isSeq(parent)) && parent.flow) refuse();
  const key = p.at(-1)!;
  let pos = node.range[0];
  if (isMap(parent)) {
    const pair = parent.items.find(
      (row) => isScalar(row.key) && row.key.value === key,
    );
    if (!pair || !isNode(pair.key) || !pair.key.range) return refuse();
    pos = pair.key.range[0];
  }
  const start = lineStart(text, pos),
    prefix = text.slice(start, pos);
  if (isSeq(parent) ? !/^ *- +$/.test(prefix) : !/^ *$/.test(prefix))
    return refuse();
  // Leading comment ownership is ambiguous; never discard user commentary.
  return [start, afterLine(text, node.range[2])];
}
// In a list, the stage bytes move but the whitespace at each list position
// (including a missing final EOL) stays there. Cutting whole lines leaves an
// empty first/last slot and adds a newline when the old last row has none.
function moveListStage(
  text: string,
  body: unknown[],
  from: number,
  insert: number,
) {
  if (insert === from || insert === from + 1) return text;
  const seq = documents(text)[1]?.contents;
  const tokens = seq?.srcToken;
  if (!isSeq(seq) || seq.anchor || tokens?.type !== "block-seq")
    return refuse();
  const rows = seq.items.map((item, i) => {
    const dash = tokens.items[i].start.find((t) => t.type === "seq-item-ind");
    if (!dash || !isMap(item) || !item.range || (i === from && item.anchor))
      return refuse();
    let start = lineStart(text, dash.offset);
    const comment = text.slice(start, dash.offset) + "#";
    // The parser attributes comments before the first dash to the sequence
    // itself. Keep contiguous same-indent stage comments attached in every
    // position; a blank line separates a document preamble from the stage.
    while (start > 0) {
      const previous = lineStart(text, start - 1);
      if (previous === start || !text.startsWith(comment, previous)) break;
      start = previous;
    }
    let end = item.range[2];
    if (text[end - 1] === "\n") end -= text[end - 2] === "\r" ? 2 : 1;
    return { start, end, block: text.slice(start, end) };
  });
  const order = rows.map((_, i) => i);
  order.splice(from, 1);
  order.splice(insert > from ? insert - 1 : insert, 0, from);
  const gaps = rows
    .slice(0, -1)
    .map((r, i) => text.slice(r.end, rows[i + 1].start));
  const render = (spaces: string[]) =>
    text.slice(0, rows[0].start) +
    order.map((n, i) => rows[n].block + (spaces[i] ?? "")).join("") +
    text.slice(rows.at(-1)!.end);
  const expected = order.map((i) => body[i]);
  let out = render(gaps);
  if (!equal(readData(out, 1), expected)) {
    // For a |+ scalar, a blank line at its new position might be value
    // content. Prefer the original spacing after that block in this case.
    const last = order.at(-1)!;
    out = render(order.slice(0, -1).map((i) => gaps[i] ?? gaps[last]));
    if (!equal(readData(out, 1), expected)) return refuse();
  }
  return out;
}
function renameKey(text: string, index: number, path: Key[], next: string) {
  addressable(text, index, path);
  const map = at(text, index, path.slice(0, -1));
  if (!isMap(map) || map.has(next)) return refuse();
  const k = map.items.find(
    (p) => isScalar(p.key) && p.key.value === path.at(-1),
  )?.key;
  if (!isScalar(k) || !k.range) return refuse();
  return replace(text, k.range[0], k.range[1], encoded(next, k.type));
}
function removeRow(text: string, index: number, p: Key[]) {
  const par = at(text, index, p.slice(0, -1));
  const [a, b] = blockRange(text, index, p);
  if (isMap(par) && par.items.length === 1) {
    // If this was the only workflow override, remove its parent mapping instead
    // of leaving 'stages:' with a null value.
    if (p.length > 1) return removeRow(text, index, p.slice(0, -1));
    return replace(text, a, b, "{}" + nl(text));
  }
  return replace(text, a, b, "");
}
const cleanId = (id: string) => {
  if (
    !id.trim() ||
    /[\r\n\0]/.test(id) ||
    id.startsWith(".") ||
    ["__proto__", "constructor", "prototype"].includes(id)
  )
    throw Error(t("processSchema.invalidId"));
};
const ids = (v: unknown): string[] => {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v) || !v.every((x) => typeof x === "string"))
    return refuse();
  return v;
};
export function editGraph(
  sources: SchemaSources,
  related: SchemaSource[],
  action: GraphAction,
): SchemaEdit[] {
  const p = sources.pipeline;
  if (p.readOnly) return refuse();
  let text = p.text;
  const body = readData(text, 1);
  if (!record(body) && !Array.isArray(body)) return refuse();
  const list = Array.isArray(body);
  const names = list
    ? body.map((x) => x?.name)
    : Object.keys(body).filter((k) => !k.startsWith("."));
  if (
    names.some((k) => typeof k !== "string") ||
    new Set(names).size !== names.length
  )
    return refuse();
  const id = action.id,
    original = names.indexOf(id);
  if (action.type === "add") {
    cleanId(id);
    if (original !== -1) throw Error(t("processSchema.duplicate"));
  } else if (original < 0) return refuse();
  const deps = new Map<string, string[]>(
    names.map((n, i) => [
      n,
      list
        ? i
          ? [names[i - 1]]
          : []
        : ids((body as Record<string, any>)[n]?.depends_on),
    ]),
  );
  const path = (atText: string, n: string) => stagePath(atText, n) ?? refuse();
  const es: SchemaEdit[] = [];
  if (
    (action.type === "delete" || action.type === "rename") &&
    (action.type === "delete" || action.next !== id)
  ) {
    const isDelete = action.type === "delete";
    const next = isDelete ? undefined : action.next;
    if (next) {
      cleanId(next);
      if (names.includes(next)) throw Error(t("processSchema.duplicate"));
    }
    if (isDelete && names.length === 1)
      throw Error(t("processSchema.lastStage"));
    for (const wf of new Map(
      [sources.workflow, ...related]
        .filter((w): w is SchemaSource => !!w)
        .map((w) => [w.path, w]),
    ).values()) {
      const data = readData(wf.text, 0);
      if (!record(data) || /{[%#]/.test(wf.text)) return refuse();
      if (
        /\{\{/.test(
          JSON.stringify(Object.keys(record(data.stages) ? data.stages : {})),
        ) ||
        /\{\{/.test(
          JSON.stringify(Object.keys(record(data.extend) ? data.extend : {})),
        )
      )
        return refuse();
      let out = wf.text;
      if (record(data.stages) && own(data.stages, id)) {
        out = next
          ? renameKey(out, 0, ["stages", id], next)
          : removeRow(out, 0, ["stages", id]);
      }
      if (record(data.extend)) {
        if (next && own(data.extend, next)) return refuse();
        for (const [ext, def] of Object.entries(data.extend)) {
          if (!record(def)) return refuse();
          for (const side of ["after", "before"] as const) {
            const anchors = ids(def[side]);
            if (anchors.some((k) => k.includes("{{"))) return refuse();
            if (!anchors.includes(id)) continue;
            const rep = next
              ? [next]
              : side === "after"
                ? deps.get(id)!
                : names.filter((n) => deps.get(n)!.includes(id));
            const newAnchors = [
              ...new Set(anchors.flatMap((n) => (n === id ? rep : [n]))),
            ];
            if (
              !newAnchors.length &&
              !ids(def[side === "after" ? "before" : "after"]).length
            )
              return refuse();
            out = changeField(out, 0, ["extend", ext, side], newAnchors);
          }
        }
      }
      if (out !== wf.text) {
        if (wf.readOnly) return refuse();
        es.push({
          kind: "workflow",
          name: wf.name,
          before: wf.text,
          after: out,
        });
      }
    }
    if (!list)
      for (const n of names.filter((n) => deps.get(n)!.includes(id)))
        text = changeField(
          text,
          1,
          [n, "depends_on"],
          [
            ...new Set(
              deps
                .get(n)!
                .flatMap((k) =>
                  k === id ? (next ? [next] : deps.get(id)!) : [k],
                ),
            ),
          ],
        );
    if (isDelete) text = removeRow(text, 1, path(text, id));
    else
      text = list
        ? changeField(text, 1, [original, "name"], next)
        : renameKey(text, 1, [id], next!);
  }
  if (action.type === "rename")
    text = changeField(
      text,
      1,
      [...path(text, action.next), "title"],
      action.title,
    );
  if (action.type === "add" || action.type === "move") {
    const { after, before } = action;
    if (!before && !after && names.length > 0) return refuse();
    if (
      (after && !names.includes(after)) ||
      (before && !names.includes(before)) ||
      (after && before && !deps.get(before)?.includes(after))
    )
      return refuse();
    if (action.type === "move" && (after === id || before === id)) return [];
    if (list && action.type === "move") {
      const insert = before ? names.indexOf(before) : names.indexOf(after!) + 1;
      text = moveListStage(text, body, original, insert);
    } else if (list && action.type === "add") {
      const slice =
        "- name: " +
        encoded(id) +
        nl(text) +
        "  title: " +
        encoded(action.title) +
        nl(text);
      const insert = before
        ? blockRange(text, 1, path(text, before))[0]
        : after
          ? blockRange(text, 1, path(text, after))[1]
          : text.length;
      text = replace(
        text,
        insert,
        insert,
        (insert && !text.slice(0, insert).endsWith("\n") ? nl(text) : "") +
          slice,
      );
    } else {
      const beforeDeps = new Map([...deps].map(([k, v]) => [k, [...v]]));
      if (action.type === "move") {
        const parents = deps.get(id)!;
        for (const [n, d] of deps)
          if (n !== id && d.includes(id))
            deps.set(n, [
              ...new Set(d.flatMap((v) => (v === id ? parents : [v]))),
            ]);
      } else {
        text = changeField(text, 1, [id], { title: action.title });
      }
      deps.set(id, after ? [after] : []);
      if (before) {
        const d = deps.get(before)!;
        deps.set(before, [
          ...new Set([...(after ? d.filter((k) => k !== after) : d), id]),
        ]);
      }
      const unresolved = new Map([...deps].map(([k, v]) => [k, new Set(v)]));
      while (unresolved.size) {
        const free = [...unresolved].filter(([, v]) => !v.size).map(([k]) => k);
        if (!free.length) throw Error(t("processSchema.cycle"));
        for (const k of free) {
          unresolved.delete(k);
          for (const d of unresolved.values()) d.delete(k);
        }
      }
      for (const [n, d] of deps)
        if (!equal(beforeDeps.get(n) ?? [], d))
          text = changeField(text, 1, [n, "depends_on"], d);
    }
  }
  // Final syntax check on every affected document; no writes from this layer.
  if (
    readData(text, 1) === undefined ||
    es.some((e) => readData(e.after, 0) === undefined)
  )
    return refuse();
  return [
    { kind: "pipeline" as const, name: p.name, before: p.text, after: text },
    ...es,
  ].filter((e) => e.before !== e.after);
}
