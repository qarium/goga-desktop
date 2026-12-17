import { describe, expect, it } from "vitest";
import { EditorState } from "@codemirror/state";
import { assistantGuidance } from "../src/shared/assistant-guidance";
import {
  captureChangeBlock,
  changeBlockCapture,
  captureRanges,
  captureMarkdown,
  searchPassages,
  treeEvidence,
} from "../src/renderer/assistant/document-context";
import { explicitNativeContext } from "../src/renderer/assistant/compose";
import { openCodeNativeContextSchema } from "../src/host/assistant/opencode-vault";

describe("editor change block snapshots", () => {
  it("captures only the selected rows, redacting enclosing secrets on both sides", () => {
    const source = captureChangeBlock("src/settings.yml",
      "env:\n  FIELD: old-private\nkeep: untouched\nother: untouched\n", "env:\n  FIELD: new-private\nkeep: untouched\nother: also changed\n",
      { a: 1, b: 1, old: ["  FIELD: old-private"], now: ["  FIELD: new-private"] });
    expect(JSON.stringify(source)).not.toMatch(/private|FIELD|env:|other:|untouched/);
    const evidence = openCodeNativeContextSchema.parse(explicitNativeContext(source));
    expect(evidence).toEqual([{kind:"fragment", title:"src/settings.yml @@ -2,1 +2,1 @@", text:"-[redacted]\n+[redacted]"}]);
  });
  it.each([
    ["", "added\n", [], ["added"], "f @@ -0,0 +1,1 @@", "+added", ":1"],
    ["old\nmore\n", "", ["old","more"], [], "f @@ -1,2 +0,0 @@", "-old\n-more", " · −2"],
    ["old", "old\r\n", ["old"], ["old"], "f @@ -1,1 +1,1 @@", "-old\n\\ No newline at end of file\n+old", ":1"],
    ["x\r\n", "a\r\nb\r\n", ["x"], ["a","b"], "f @@ -1,1 +1,2 @@", "-x\n+a\n+b", ":1–2"],
  ] as const)("retains offsets and EOF in %j -> %j", (base, current, old, now, title, text, suffix) => {
    const source = captureChangeBlock("f",base,current,{a:0,b:0,old:[...old],now:[...now]});
    const saved = explicitNativeContext(source);
    expect(openCodeNativeContextSchema.parse(saved)).toEqual([{kind:"fragment",title,text}]);
    expect(changeBlockCapture(title)).toMatchObject({path:"f",suffix,removed:old.length,added:now.length});
  });
  it("rejects protected paths, stale ranges and oversize snapshots without a whole-file fallback", () => {
    const h = {a:0,b:0,old:["x"],now:["y"]};
    for (const path of ["../outside", ".env", "local/.ssh/key", ".goga/profiles/demo.yml"]) {
      expect(() => captureChangeBlock(path,"x","y",h)).toThrow();
    }
    expect(() => captureChangeBlock("f","x","external edit",h)).toThrow();
    expect(() => captureChangeBlock("f","x","y",{...h,a:-1})).toThrow();
    const body = "я".repeat(8_000);
    expect(() => captureChangeBlock("f","x",body,{...h,now:[body]})).toThrow("fragment-limit");
  });
});
it("uses the attached document type rather than a legacy manual guidance override", () => {
  const workflow = assistantGuidance("project.document", ["workflow"]);
  expect(workflow).toContain("Use the active workflow");
  expect(workflow).toContain("Which document, which data, which layer?");
  expect(assistantGuidance("project.document", ["workflow", "skill.git"])).toBe(
    workflow,
  );
});

describe("assistant sources", () => {
  it("uses only selected unsaved UTF-16 ranges; a huge file is never read as a fallback", () => {
    const doc = "private ".repeat(5000) + "\n😀answer";
    const state = EditorState.create({
      doc,
      selection: { anchor: doc.length - 6, head: doc.length },
    });
    expect(captureRanges("a.yml", state)[0]).toEqual({
      title: "a.yml:2–2 [" + (doc.length - 6) + ":" + doc.length + "]",
      text: "answer",
      kind: "fragment",
    });
    expect(() => captureRanges("a.yml", EditorState.create({ doc }))).toThrow();
    expect(() => captureRanges("../outside", state)).toThrow();
  });
  it("requires a unique raw source match for Markdown; never expands ambiguous text", () => {
    expect(() => captureMarkdown("a.md", "abc x abc", "abc")).toThrow();
    expect(captureMarkdown("a.md", "x\nabc", "abc")[0]?.title).toBe(
      "a.md:2–2 [2:5]",
    );
  });
  it("bounds source reads; only the matched lines are provided", async () => {
    const requests: string[] = [];
    const hits = await searchPassages("worker", ["a.md", "b.md"], async (p) => {
      requests.push(p);
      return p === "a.md" ? "private\nworker succeeded\nprivate" : "not here";
    });
    expect(requests).toEqual(["a.md", "b.md"]);
    expect(hits.map((h) => h.text)).toEqual(["worker succeeded"]);
    expect(hits[0]?.title).toBe("a.md:2");
  });
  it("tree excludes siblings outside the current filter", () => {
    const entry = (path: string) => ({
      path,
      kind: "file" as const,
      name: path,
    });
    expect(
      JSON.stringify(
        treeEvidence(
          "src",
          ["other/sensitive"],
          [entry("src/a"), entry("other/sensitive")],
        ),
      ),
    ).not.toContain("sensitive");
  });
});
it("redacts a secret even when only part of its anonymous environment value is selected", () => {
  const doc = "env:\n  CUSTOMER: something-never-send\nplain: ok";
  const from = doc.indexOf("never");
  expect(
    captureRanges(
      ".goga/config.yml",
      EditorState.create({ doc, selection: { anchor: from, head: from + 5 } }),
    )[0]?.text,
  ).toBe("[redacted]");
  expect(() =>
    captureRanges(
      "secrets/.env.local",
      EditorState.create({ doc: "PRIVATE=foo" }),
    ),
  ).toThrow();
});
it("shares project profile shape, not scalar values or environment key names", async () => {
  const { profileShape } =
    await import("../src/shared/assistant-profile-evidence");
  const body =
    "stages:\n  build:\n    agent: private-model\nenv:\n  UNDISCLOSED_TEAM: private";
  const s = profileShape(body);
  expect(s.keys).toContainEqual({ path: "stages.build.agent", type: "string" });
  expect(JSON.stringify(s)).not.toMatch(/UNDISCLOSED_TEAM|private/);
  expect(profileShape("broken: [")).toEqual({ keys: [], partial: true });
});
it("partial selections in profiles disclose shape rather than anonymous scalar values", () => {
  const doc = "stage:\n  mode: private-choice";
  const from = doc.indexOf("private");
  const r = captureRanges(
    ".goga/profiles/dev.yml",
    EditorState.create({ doc, selection: { anchor: from, head: from + 5 } }),
  );
  expect(r[0].text).toContain("stage.mode");
  expect(r[0].text).not.toContain("priva");
});

it("masked profile flag insertion is additive: rejects secret targets, replacements, aliases, merges, flows, stale keys and ambiguous YAML", async () => {
  const { applyMaskedProfileFlag } =
    await import("../src/renderer/assistant/profile-draft-flag");
  const { parseAssistantProfilePatch } =
    await import("../src/shared/assistant-profile-patch");
  const patch = {
    op: "add-flag" as const,
    parent: ["options"],
    key: "enabled",
    value: true,
  };
  expect(applyMaskedProfileFlag("options:\n  speed: 1", patch)).toBe(
    "options:\n  speed: 1\n  enabled: true",
  );
  expect(
    applyMaskedProfileFlag("existing: true\n", { ...patch, parent: [] }),
  ).toBe("existing: true\nenabled: true\n");
  for (const raw of [
    "options: {speed: 1}\n",
    "options: &base\n  speed: 1\nother: *base\n",
    "options:\n  enabled: false\n",
    "options:\n  <<: *defaults\n",
    "options:\n  speed: 1\n---\nnext: 2",
    "options: [true]",
    "profile: false",
    "options: {",
    "options:\n  speed: 1\n  speed: 2",
  ]) {
    expect(applyMaskedProfileFlag(raw, patch)).toBeNull();
  }
  for (const change of [
    { ...patch, key: "api_key" },
    { ...patch, parent: ["env"] },
    { ...patch, op: "remove" },
    { ...patch, value: "false" },
    { ...patch, key: "__proto__" },
    { ...patch, key: "a:b" },
    { ...patch, parent: ["x.y"] },
    { ...patch, existing: "private" },
  ]) {
    expect(parseAssistantProfilePatch(change)).toBeNull();
  }
});

it("merges independent edits including CRLF/empty edges and preserves overlapping alternatives without guessing duplicate source lines", async () => {
  const { mergeDraftText } =
    await import("../src/renderer/assistant/merge-draft-text");
  const merge = (base: string, mine: string, theirs: string) =>
    mergeDraftText(base, mine, theirs);
  const clean = (base: string, mine: string, theirs: string) =>
    merge(base, mine, theirs)
      .map((c) => (c.kind === "text" ? c.text : "[unresolved]"))
      .join("");
  expect(clean("a\r\nb\r\nc", "Z\r\na\r\nb\r\nc", "a\r\nb\r\nC")).toBe(
    "Z\r\na\r\nb\r\nC",
  );
  expect(clean("a\nb\nc\n", "a\nc\n", "a\nb\nC\n")).toBe("a\nC\n");
  expect(clean("a\nb\nc\n", "X\nb\nc\n", "X\nb\nC\n")).toBe("X\nb\nC\n");
  expect(merge("", "one", "two")).toEqual([
    { kind: "conflict", line: 1, base: "", mine: "one", theirs: "two" },
  ]);
  const both = merge("a\nb\nc\n", "human\nb\nc\n", "agent\nb\nafter\n");
  expect(both[0]).toEqual({
    kind: "conflict",
    line: 1,
    base: "a\n",
    mine: "human\n",
    theirs: "agent\n",
  });
  expect(clean("same\nsame\n", "same\n", "X\nsame\n")).toBe("[unresolved]");
  expect(
    merge("x\n".repeat(700), "A\n".repeat(700), "B\n".repeat(700))[0].kind,
  ).toBe("conflict");
});
