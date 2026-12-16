import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

it("Project settings and Terminal share the responsive content grid", () => {
  for (const name of ["ProjectSettings", "TerminalWorkspace"])
    expect(readFileSync(`src/renderer/${name}.tsx`, "utf8")).toContain(
      "project-content",
    );
  const css = readFileSync("src/renderer/ProjectContent.css", "utf8");
  expect(css).toContain("max-width: 1240px");
  expect(css).toContain("padding: 26px 32px 40px");
  expect(css).toContain("padding: 20px 20px 32px");
  expect(css).toContain("padding: 18px 12px");
});

it("Topics adapts its full-width catalog to the available pane width", () => {
  const board = readFileSync("src/renderer/TopicsBoard.css", "utf8");
  const catalog = readFileSync("src/renderer/Topics.css", "utf8");
  expect(board).toMatch(/\.topics-workspace\s*\{[^}]*container-type:\s*inline-size/);
  expect(catalog).toMatch(
    /@container \(max-width: 610px\)\s*\{\s*\.topic-list-toolbar\s*\{[^}]*grid-template-columns:\s*minmax\(0, 1fr\)/,
  );
});
