import { describe, expect, it } from "vitest";
import { parsePatchReview, parseWorkspaceEditReview } from "../src/renderer/assistant/patch-review";

const envelope = (paths: string[], diff: string) => `${JSON.stringify(paths)}\n\n${diff}`;

function stockFile(file: string, ...lines: string[]): string {
  return [
    `Index: ${file}`,
    "===================================================================",
    `--- ${file}`,
    `+++ ${file}`,
    ...lines,
    "",
  ].join("\n");
}

const oneLine = ["@@ -1,1 +1,1 @@", "-old", "+new"];

describe("stock OpenCode patch review", () => {
  it("correlates native absolute Patch headers with relative resources and preserves the original diff", () => {
    const diff = stockFile("/synthetic/worktree/specs/a.yml", "@@ -1,3 +1,4 @@",
      " title: Fixture", "-active: false", "+active: true", "+enabled: true", " ") + "\n" +
      stockFile("/synthetic/worktree/data/fixture file.txt", "@@ -1,1 +1,1 @@", "-before",
        "\\ No newline at end of file", "+after", "\\ No newline at end of file") + "\n";

    const review = parsePatchReview(envelope(["specs/a.yml", "data/fixture file.txt"], diff));
    expect(review).toMatchObject({ added: 3, removed: 2, raw: diff, files: [
      { path: "specs/a.yml", status: "modified", added: 2, removed: 1, hunks: [
        { header: "@@ -1,3 +1,4 @@", lines: [
          { kind: "context", text: "title: Fixture", oldLine: 1, newLine: 1 },
          { kind: "removed", text: "active: false", oldLine: 2 },
          { kind: "added", text: "active: true", newLine: 2 },
          { kind: "added", text: "enabled: true", newLine: 3 },
          { kind: "context", text: "", oldLine: 3, newLine: 4 },
        ] },
      ] },
      { path: "data/fixture file.txt", status: "modified", added: 1, removed: 1, hunks: [
        { lines: [
          { kind: "removed", text: "before", oldLine: 1 },
          { kind: "meta", text: "\\ No newline at end of file" },
          { kind: "added", text: "after", newLine: 1 },
          { kind: "meta", text: "\\ No newline at end of file" },
        ] },
      ] },
    ] });
    expect(JSON.stringify(review?.files)).not.toContain("/synthetic/worktree");
  });

  it("does not infer creation or deletion from a native empty side with equal names", () => {
    const diff = stockFile("empty-file.txt", "@@ -0,0 +1,1 @@", "+filled") +
      stockFile("clear-file.txt", "@@ -1,1 +0,0 @@", "-cleared");
    const review = parsePatchReview(envelope(["empty-file.txt", "clear-file.txt"], diff));
    expect(review).toMatchObject({ added: 1, removed: 1, files: [
      { path: "empty-file.txt", status: "modified", hunks: [{ lines: [{ kind: "added", newLine: 1 }] }] },
      { path: "clear-file.txt", status: "modified", hunks: [{ lines: [{ kind: "removed", oldLine: 1 }] }] },
    ] });
  });

  it("recognizes explicitly added and deleted unified files and numbers independent hunks", () => {
    const diff = [
      "diff --git a/new.txt b/new.txt", "new file mode 100644", "index 0000000..abc0000",
      "--- /dev/null", "+++ b/new.txt", "@@ -0,0 +1 @@", "+new",
      "--- deleted.txt", "+++ /dev/null", "@@ -1 +0,0 @@", "-old",
      "--- src/main.txt", "+++ src/main.txt", "@@ -2 +2,2 @@", "-old", "+new", "+next",
      "@@ -12 +13 @@ function", "-before", "+after", "",
    ].join("\n");
    expect(parsePatchReview(envelope(["src/main.txt", "new.txt", "deleted.txt"], diff)))
      .toMatchObject({ added: 4, removed: 3, files: [
        { path: "new.txt", status: "added" }, { path: "deleted.txt", status: "deleted" },
        { path: "src/main.txt", status: "modified", hunks: [
          { lines: [{ oldLine: 2 }, { newLine: 2 }, { newLine: 3 }] },
          { lines: [{ oldLine: 12 }, { newLine: 13 }] },
        ] },
      ] });
  });

  it("identifies both explicitly renamed resources with an accompanying textual change", () => {
    const diff = ["diff --git a/old.txt b/new.txt", "similarity index 65%", "rename from old.txt",
      "rename to new.txt", "index 1230000..4560000 100644", "--- a/old.txt", "+++ b/new.txt",
      ...oneLine, ""].join("\n");
    expect(parsePatchReview(envelope(["old.txt", "new.txt"], diff))?.files).toMatchObject([
      { path: "new.txt", previousPath: "old.txt", status: "renamed" },
    ]);
    expect(parsePatchReview(envelope(["new.txt"], diff))).toBeNull();
  });

  it("accepts ordinary unquoted unified paths with a timestamp", () => {
    const timestamp = "\t2026-11-29 10:15:00.123456789 +0000";
    const diff = [`--- main.txt${timestamp}`, `+++ main.txt${timestamp}`, ...oneLine, ""].join("\n");
    expect(parsePatchReview(envelope(["main.txt"], diff))?.files[0]?.path).toBe("main.txt");
  });

  it("counts UTF-8 bytes, not UTF-16 units, toward the preview limit", () => {
    const review = (length: number) =>
      parsePatchReview(envelope(["main.txt"], stockFile("main.txt", oneLine[0], "-old", "+" + "é".repeat(length))));
    expect(review(65_000)?.files[0]?.added).toBe(1);
    expect(review(66_000)).toBeNull();
  });

  it.each([
    ["opaque detail", "Not a patch"],
    ["invalid resource array", '["main.txt",false]\n\n' + stockFile("main.txt", ...oneLine)],
    ["duplicate resources", envelope(["main.txt", "main.txt"], stockFile("main.txt", ...oneLine))],
    ["missing preview for a resource", envelope(["main.txt", "other.txt"], stockFile("main.txt", ...oneLine))],
    ["an extra file in the diff", envelope(["main.txt"], stockFile("main.txt", ...oneLine) + stockFile("other.txt", ...oneLine))],
    ["a repeated file block", envelope(["main.txt"], stockFile("main.txt", ...oneLine).repeat(2))],
    ["conflicting index path", envelope(["main.txt"], stockFile("main.txt", ...oneLine).replace("Index: main.txt", "Index: other.txt"))],
    ["an invalid tab-delimited header", envelope(["main.txt"], ["--- main.txt\tother.txt", "+++ main.txt", ...oneLine].join("\n"))],
    ["an absolute resource with no relative name", envelope(["/synthetic/main.txt"], stockFile("/synthetic/main.txt", ...oneLine))],
    ["an absolute header with no workspace prefix", envelope(["main.txt"], stockFile("/main.txt", ...oneLine))],
    ["mixed absolute roots", envelope(["main.txt", "other.txt"], stockFile("/root/main.txt", ...oneLine) + stockFile("/outside/other.txt", ...oneLine))],
    ["overlapping absolute suffixes", envelope(["main.txt", "src/main.txt"], stockFile("/root/src/main.txt", ...oneLine) + stockFile("/root/main.txt", ...oneLine))],
    ["escaping a relative resource", envelope(["../main.txt"], stockFile("../main.txt", ...oneLine))],
    ["escaping through an absolute header", envelope(["main.txt"], stockFile("/synthetic/../main.txt", ...oneLine))],
    ["direction-changing path text", envelope(["main\u202e.txt"], stockFile("main\u202e.txt", ...oneLine))],
    ["no textual hunks", envelope(["main.txt"], stockFile("main.txt"))],
    ["truncated hunk", envelope(["main.txt"], stockFile("main.txt", "@@ -1,1 +1,2 @@", "-old", "+new"))],
    ["overflowing hunk", envelope(["main.txt"], stockFile("main.txt", ...oneLine, "+unexpected"))],
    ["overlapping hunks", envelope(["main.txt"], stockFile("main.txt", ...oneLine, ...oneLine))],
    ["impossible line numbers", envelope(["main.txt"], stockFile("main.txt", "@@ -0,1 +1,1 @@", "-old", "+new"))],
    ["context-only hunk", envelope(["main.txt"], stockFile("main.txt", "@@ -1,1 +1,1 @@", " unchanged"))],
    ["orphan no-newline marker", envelope(["main.txt"], stockFile("main.txt", oneLine[0], "\\ No newline at end of file", ...oneLine.slice(1)))],
    ["unknown trailing content", envelope(["main.txt"], stockFile("main.txt", ...oneLine, "Binary files differ"))],
    ["unexpected git mode change", envelope(["main.txt"], ["diff --git a/main.txt b/main.txt", "old mode 100644", "new mode 100755", "--- a/main.txt", "+++ b/main.txt", ...oneLine].join("\n"))],
    ["conflicting file statuses", envelope(["main.txt"], ["diff --git a/main.txt b/main.txt", "new file mode 100644", "deleted file mode 100644", "--- a/main.txt", "+++ /dev/null", "@@ -1 +0,0 @@", "-old"].join("\n"))],
  ])("keeps the original detail unstructured for %s", (_name, detail) => {
    expect(parsePatchReview(detail)).toBeNull();
  });
});

describe("Desktop workspace edit review", () => {
  const path = "docs/fixture file.md";
  const edit = (file: string, ...rows: string[]) => [file, ...rows].join("\n");

  it("shows exact batch fragments as separate hunks even when their anchors share one original line", () => {
    const detail = edit(path,
      "@@ 4 @@", "-  old \\t literal \\\\t  ", "-  next", "+\\tnew", "+",
      "@@ 4 @@", "-@@ heading @@", "+",
      "@@ 9 @@", "-tail");
    const review = parseWorkspaceEditReview(detail, path);
    expect(review).toEqual({ raw: detail, added: 3, removed: 4, files: [{
      path, status: "modified", added: 3, removed: 4, hunks: [
        { header: "@@ 4 @@", lines: [
          { kind: "removed", oldLine: 4, text: "  old \t literal \\t  " },
          { kind: "removed", text: "  next" },
          { kind: "added", text: "\tnew" },
          { kind: "added", text: "" },
        ] },
        { header: "@@ 4 @@", lines: [
          { kind: "removed", oldLine: 4, text: "@@ heading @@" },
          { kind: "added", text: "" },
        ] },
        { header: "@@ 9 @@", lines: [{ kind: "removed", oldLine: 9, text: "tail" }] },
      ],
    }] });
  });

  it("decodes the unambiguous JSON of older single replacements without inferring extra file context", () => {
    const before = "  \told \\t\r\nline\n";
    const after = "  new \\r";
    const detail = edit(path + ":6", "− " + JSON.stringify(before), "+ " + JSON.stringify(after));
    expect(parseWorkspaceEditReview(detail, path)).toEqual({
      raw: detail, added: 1, removed: 3, files: [{ path, status: "modified", added: 1, removed: 3, hunks: [{
        header: "@@ 6 @@",
        lines: [
          { kind: "removed", oldLine: 6, text: "  \told \\t" },
          { kind: "removed", text: "line" },
          { kind: "removed", text: "" },
          { kind: "added", text: "  new \\r" },
        ],
      }] }],
    });
    const deletion = edit(path + ":6", "− " + JSON.stringify(before), '+ ""');
    expect(parseWorkspaceEditReview(deletion, path)).toMatchObject({ added: 0, removed: 3 });
  });

  it("preserves the exact legacy preview when only the newline style changed", () => {
    const before = "old\r\ntext\r\n";
    const after = "old\ntext\n";
    const detail = edit(path + ":2", "− " + JSON.stringify(before), "+ " + JSON.stringify(after));
    expect(parseWorkspaceEditReview(detail, path)).toBeNull();
  });

  it("recognizes both Desktop pipeline check command forms for the exact Unicode stem", () => {
    const file = ".goga/pipelines/проверка.yml";
    const body = edit(file, "@@ 1 @@", "-before", "+after");
    for (const stem of ["проверка", "'проверка'"]) {
      const command = "goga pipeline " + stem + " --info";
      const detail = body + "\n\n[check] " + command;
      expect(parseWorkspaceEditReview(detail, file, "pipeline-info")?.checkCommand).toBe(command);
    }
  });

  it("separates the trusted check command without dropping it from the exact original text", () => {
    const file = ".goga/pipelines/fixture.yml";
    const body = edit(file, "@@ 2 @@", "-before", "+[check] that's only source content");
    const command = "goga pipeline fixture --info";
    const pipeline = body + "\n\n[check] " + command;
    expect(parseWorkspaceEditReview(pipeline, file, "pipeline-info")).toMatchObject({
      raw: pipeline, checkCommand: command, added: 1, removed: 1,
      files: [{ hunks: [{ lines: [{ text: "before" }, { text: "[check] that's only source content" }] }] }],
    });
    expect(parseWorkspaceEditReview(pipeline, file)).toBeNull();
    expect(parseWorkspaceEditReview(pipeline.replace("pipeline fixture", "pipeline other"), file, "pipeline-info")).toBeNull();
    const shellCommand = "bash -n (syntax only; does not run the file)";
    const shell = edit(path + ":3", '− "before"', '+ "after"') + "\n\n[check] " + shellCommand;
    expect(parseWorkspaceEditReview(shell, path)).toMatchObject({ raw: shell, checkCommand: shellCommand });
    expect(parseWorkspaceEditReview(shell, path, "shell-syntax")).not.toBeNull();
    expect(parseWorkspaceEditReview(shell, path, "pipeline-info")).toBeNull();
  });

  it.each([
    ["caller path differs", "other.md", edit(path, "@@ 5 @@", "-old", "+new")],
    ["absolute path", "/tmp/workspace/file.md", edit("/tmp/workspace/file.md", "@@ 1 @@", "-old", "+new")],
    ["unsafe path", "../file.md", edit("../file.md", "@@ 1 @@", "-old", "+new")],
    ["no hunk", path, edit(path, "-old", "+new")],
    ["no removed text", path, edit(path, "@@ 5 @@", "+new")],
    ["wrong sign order", path, edit(path, "@@ 5 @@", "-old", "+new", "-another")],
    ["bad line anchor", path, edit(path, "@@ 0 @@", "-old", "+new")],
    ["unsafe line anchor", path, edit(path, "@@ 9007199254740993 @@", "-old", "+new")],
    ["out-of-order original lines", path, edit(path, "@@ 5 @@", "-old", "+new", "@@ 4 @@", "-again")],
    ["unknown escape", path, edit(path, "@@ 5 @@", "-old", "+bad\\q")],
    ["raw tab where host escapes it", path, edit(path, "@@ 5 @@", "-\told", "+new")],
    ["truncated replacement", path, edit(path, "@@ 5 @@", "-old", "+new", "@@ 8 @@")],
    ["untyped trailing warning", path, edit(path, "@@ 5 @@", "-old", "+new", "", "[check] bash -n")],
    ["extra file", path, edit(path, "@@ 5 @@", "-old", "+new", "other.md", "@@ 4 @@", "-also")],
    ["malformed scalar replacement", path, edit(path + ":5", "− null", '+ "new"')],
    ["invisible decoded text", path, edit(path + ":5", "− " + JSON.stringify("\u0001"), '+ "new"')],
    ["oversized UTF-8 detail", path, edit(path, "@@ 1 @@", "-old", "+" + "é".repeat(66_000))],
  ])("leaves %s exact and unstructured for the UI fallback", (_kind, expectedPath, detail) => {
    expect(parseWorkspaceEditReview(detail, expectedPath)).toBeNull();
  });
});
