import { expect, it } from "vitest";
import { parseAllDocuments } from "yaml";
import {
  changeField,
  editGraph,
  type SchemaSources,
} from "../src/renderer/processes/ProcessSchemaSource";
const pipe =
  '# description kept\r\nname: Test\r\ndescription: test\r\n---\r\nstart:\r\n  title: "Start" # first\r\n  prompt: start in text\r\nleft:\r\n  title: Left\r\n  depends_on: [start]\r\nright:\r\n  title: Right\r\n  depends_on: [start]\r\nend:\r\n  title: End\r\n  depends_on: [left, right]\r\n';
const src = (text: string, name = "demo") => ({
  name,
  path: name + ".yml",
  text,
  readOnly: false,
});
const obj = (text: string, n = 1) => parseAllDocuments(text)[n].toJS();
it("edits just the selected field and preserves sibling bytes, quotes, comments and CRLF", () => {
  expect(changeField(pipe, 1, ["start", "title"], "Start!")).toBe(
    pipe.replace('"Start"', '"Start!"'),
  );
});
it("updates literal source, not the resolved template text", () => {
  const tpl = 'prompt: "Read {{ channel }}" # leave\nenv: { A: "x" }\n';
  expect(changeField(tpl, 0, ["prompt"], "Visit {{ channel }}")).toBe(
    tpl.replace("Read", "Visit"),
  );
});
it("preserves sibling comments and styles when changing a nested field", () => {
  const tpl = 'env:\n  FIRST: "keep" # owner\n  SECOND: old\n';
  expect(changeField(tpl, 0, ["env"], { FIRST: "keep", SECOND: "new" })).toBe(
    tpl.replace("old", "new"),
  );
});
it("rewires only the chosen edge and rejects a cycle without touching sources", () => {
  const s: SchemaSources = { pipeline: src(pipe) };
  const [edit] = editGraph(s, [], {
    type: "add",
    id: "verify",
    title: "Verify",
    after: "start",
    before: "left",
  });
  const body = obj(edit.after);
  expect(body.left.depends_on).toEqual(["verify"]);
  expect(body.verify.depends_on).toEqual(["start"]);
  expect(body.right.depends_on).toEqual(["start"]);
  expect(() =>
    editGraph(s, [], {
      type: "move",
      id: "start",
      after: "end",
      before: "left",
    }),
  ).toThrow();
});
it("updates only structural references in linked files on rename; opaque templates cannot be guessed", () => {
  const wf = src(
    "prompt: start in text\nstages:\n  start:\n    agent: claude\nextend:\n  extra:\n    after: [start]\n    title: Extra\n",
    "other",
  );
  const s = { pipeline: src(pipe), workflow: wf };
  const es = editGraph(s, [], {
    type: "rename",
    id: "start",
    next: "begin",
    title: "Start",
  });
  expect(obj(es[0].after).left.depends_on).toEqual(["begin"]);
  expect(obj(es[0].after).begin.prompt).toBe("start in text");
  expect(obj(es[1].after, 0)).toMatchObject({
    prompt: "start in text",
    stages: { begin: { agent: "claude" } },
    extend: { extra: { after: ["begin"] } },
  });
  expect(() =>
    editGraph(s, [src("{% for k in stages %}\n{{ k }}: {}\n{% endfor %}\n")], {
      type: "delete",
      id: "start",
    }),
  ).toThrow();
});
it("moves phases in a list without normalising their raw text", () => {
  const p =
    'name: A\ndescription: z\n---\n- name: a\n  title: "one" # one\n- name: b\n  title: two\n- name: c\n  title: C\n';
  const [edit] = editGraph({ pipeline: src(p) }, [], {
    type: "move",
    id: "c",
    after: null,
    before: "a",
  });
  expect(obj(edit.after).map((x: { name: string }) => x.name)).toEqual([
    "c",
    "a",
    "b",
  ]);
  expect(edit.after).toContain('title: "one" # one');
});
it("removes one branch and keeps the other dependency and comments", () => {
  const [edit] = editGraph({ pipeline: src(pipe) }, [], {
    type: "delete",
    id: "left",
  });
  const b = obj(edit.after);
  expect(b.left).toBeUndefined();
  expect(b.right.depends_on).toEqual(["start"]);
  expect(b.end.depends_on).toEqual(["start", "right"]);
  expect(edit.after).toContain('"Start" # first\r\n');
});
it("refuses to erase inline aliases or comments when rewriting a collection", () => {
  expect(() =>
    changeField("env: &v {A: old}\nother: *v\n", 0, ["env", "A"], "new"),
  ).toThrow();
  expect(() =>
    changeField(
      "roles:\n  - planner # leave\n  - executor\n",
      0,
      ["roles"],
      ["reviewer"],
    ),
  ).toThrow();
});
it("does not change an external source and does not accept generated keys as graph addresses", () => {
  expect(() =>
    editGraph({ pipeline: { ...src(pipe), readOnly: true } }, [], {
      type: "delete",
      id: "right",
    }),
  ).toThrow();
  expect(() =>
    editGraph(
      {
        pipeline: src(pipe),
        workflow: src('stages:\n  "{{ key }}": {agent: test}\n'),
      },
      [],
      { type: "rename", id: "left", next: "ok", title: "OK" },
    ),
  ).toThrow();
});
it("removes a field in a flow mapping or the last field of a block mapping", () => {
  expect(
    changeField("env: {a: one, b: two, c: three}\n", 0, ["env", "b"]),
  ).toBe("env: {a: one, c: three}\n");
  expect(
    obj(
      changeField("env:\n  only: one\nprompt: Keep\n", 0, ["env", "only"]),
      0,
    ),
  ).toEqual({ env: {}, prompt: "Keep" });
});
it("does not confuse literal text in a pipeline prompt with a workflow Jinja directive", () => {
  const p = pipe.replace("start in text", "Show the {% for %} syntax");
  expect(changeField(p, 1, ["start", "title"], "New")).toBe(
    p.replace('"Start"', '"New"'),
  );
});
it("edits an independently delimited literal key before a Jinja loop without touching the loop", () => {
  const tail =
    "stages:\r\n{% for k in keys %}\r\n  {{ k }}: {agent: claude}\r\n{% endfor %}\r\n";
  const tpl = 'prompt: "Plain" # literal\r\n' + tail;
  expect(changeField(tpl, 0, ["prompt"], "Revised")).toBe(
    tpl.replace("Plain", "Revised"),
  );
  expect(() =>
    changeField(tpl, 0, ["stages", "get"], { agent: "new" }),
  ).toThrow();
  expect(() => changeField(tpl, 0, ["newSetting"], "value")).toThrow();
  expect(() =>
    changeField('prompt: "A {{ var }}"\n' + tail, 0, ["prompt"], "new"),
  ).toThrow();
  expect(() =>
    changeField("prompt: &shared Original\n" + tail, 0, ["prompt"], "new"),
  ).toThrow();
});

it.each(["\n", "\r\n"])(
  "permutes stage blocks but not the separators, comments or final newline (%j)",
  (eol) => {
    const header = ["name: T", "---", ""].join(eol);
    const a = ["- name: a", '  title: "A" # inline'].join(eol);
    const b = ["- name: b", "  prompt: |-", "    first", "", "    third"].join(
      eol,
    );
    const c = ["# Stage C", "- name: c", "  title: C"].join(eol);
    for (const end of ["", eol, eol + eol]) {
      const input = header + a + eol + eol + b + eol + c + end;
      const moved = editGraph({ pipeline: src(input) }, [], {
        type: "move",
        id: "a",
        after: "c",
        before: null,
      });
      expect(moved.map((e) => e.after)).toEqual([
        header + b + eol + eol + c + eol + a + end,
      ]);
      const restored = editGraph({ pipeline: src(moved[0].after) }, [], {
        type: "move",
        id: "a",
        after: null,
        before: "b",
      });
      expect(restored.map((e) => e.after)).toEqual([input]);
    }
  },
);

it.each([
  ["name: T\n---\n- name: a\n- name: b\n- name: c", "a", "b", "c"],
  [pipe, "start", "left", "end"],
])(
  "returns no edits when a move stays on either incident edge",
  (text, prev, id, next) => {
    for (const slot of [
      { after: prev, before: id },
      { after: id, before: next },
    ])
      expect(
        editGraph({ pipeline: src(text) }, [], { type: "move", id, ...slot }),
      ).toEqual([]);
  },
);

it("does not append a terminal newline when a DAG move adds a dependency at EOF", () => {
  const p =
    "name: T\r\n---\r\nb:\r\n  depends_on: [a]\r\n  title: B\r\na:\r\n  title: A";
  const [edit] = editGraph({ pipeline: src(p) }, [], {
    type: "move",
    id: "a",
    after: "b",
    before: null,
  });
  expect(edit.after).toBe(p.replace("[a]", "[]") + "\r\n  depends_on: [ b ]");
});

it("keeps the actual value and line count of a newline-sensitive prompt", () => {
  const p =
    "name: T\n---\n- name: a\n\n- name: b\n  prompt: |+\n    B\n- name: c\n";
  const [moved] = editGraph({ pipeline: src(p) }, [], {
    type: "move",
    id: "b",
    after: null,
    before: "a",
  });
  expect(obj(moved.after)).toEqual([obj(p)[1], obj(p)[0], obj(p)[2]]);
  expect(moved.after.split("\n")).toHaveLength(p.split("\n").length);
});

it("leaves one-sided drops at the same list position byte-identical", () => {
  const p = "name: T\n---\n- name: a\n\n- name: b\n- name: c";
  for (const slot of [
    { after: "a", before: null },
    { after: null, before: "c" },
  ])
    expect(
      editGraph({ pipeline: src(p) }, [], { type: "move", id: "b", ...slot }),
    ).toEqual([]);
});

it("takes the stage comment back from first position, not the document preamble", () => {
  const head = "name: T\n---\n# Document note\n\n";
  const a = "- name: a\n",
    b = "# Only B\n- name: b\n",
    c = "- name: c\n";
  const [first] = editGraph({ pipeline: src(head + a + b + c) }, [], {
    type: "move",
    id: "b",
    after: null,
    before: "a",
  });
  expect(first.after).toBe(head + b + a + c);
  const [back] = editGraph({ pipeline: src(first.after) }, [], {
    type: "move",
    id: "b",
    after: "a",
    before: "c",
  });
  expect(back.after).toBe(head + a + b + c);
});
