import { expect, it } from "vitest";
import {
  addFragments,
  explicitNativeContext,
  mergeNativeContext,
  cleanEvidence,
  scopeKey,
} from "../src/renderer/assistant/compose";
const copy = (id: string, projectId = "p") => ({
  projectId,
  contextId: id,
  revision: "r",
  year: "2026",
  topic: "same",
  branch: "same",
});
it("isolates equal topic labels, projects and chat origins", () => {
  expect(
    new Set([null, "p", copy("1"), copy("2"), copy("1", "q")].map(scopeKey))
      .size,
  ).toBe(5);
});
it("masks explicit credentials and credentialled addresses before preview or persistence", () => {
  for (const s of [
    "API_KEY=never-show-this",
    "Authorization: Bearer never-show-this",
    "https://example.test/path?token=never-show-this",
    "https://name:never-show-this@example.test/a",
    "-----BEGIN PRIVATE KEY-----\nnever-show-this\n-----END PRIVATE KEY-----",
    "x-access-token: never-show-this",
  ])
    expect(cleanEvidence(s)).not.toContain("never-show-this");
});
it("does not silently slice, replace or duplicate the selected text", () => {
  const a = { title: "x:1", text: "hello", kind: "fragment" };
  expect(addFragments([a], [a])).toEqual([a]);
  expect(() =>
    addFragments([a], [{ ...a, text: "x".repeat(16000) }]),
  ).toThrow();
  expect(() =>
    addFragments(
      [],
      Array.from({ length: 13 }, (_, i) => ({ ...a, title: "line " + i })),
    ),
  ).toThrow();
});

it("preserves typed Git evidence alongside unrelated context and replaces only a recaptured badge", () => {
  const git = { kind: "git-conflict", operation: "rebase", paths: ["src/entry.ts"] } as const;
  const terminal = { kind: "fragment", title: "Note", text: "Keep this" } as const;
  const capture = explicitNativeContext({ title: "Conflict", text: "", gitContext: git as any });
  expect(capture).toEqual([git]);
  const refreshed = { ...git, paths: ["src/other.ts"] } as any;
  expect(mergeNativeContext([terminal, ...capture], [refreshed])).toEqual([terminal, refreshed]);
});
