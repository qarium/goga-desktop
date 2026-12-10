import { expect, it } from "vitest";
import {
  isOpenCodeActionFingerprint,
  openCodeActionFingerprint,
} from "../src/host/assistant/opencode-interaction-record";

it("uses a stable, domain-versioned canonical record independent of wire IDs", () => {
  const action = {
    label: "patch" as const,
    path: ".goga/pipelines/demo.yml",
    detail: "name: демонстрация\n",
  };
  const first = { ...action, toolCallId: "old", sessionId: "first" };
  const second = { ...action, toolCallId: "new", sessionId: "restored" };
  const expected = "9b0052f6f8054b7e1cf3e63de43ac260f2750659567e43613ebf110c1bead3c4";
  expect(openCodeActionFingerprint(first)).toBe(expected);
  expect(openCodeActionFingerprint(second)).toBe(expected);
  expect(isOpenCodeActionFingerprint(expected)).toBe(true);
  expect(isOpenCodeActionFingerprint(expected.toUpperCase())).toBe(false);
  expect(isOpenCodeActionFingerprint(action)).toBe(false);
});

it("separates tool kinds, file paths and exact input bytes without delimiter aliases", () => {
  const actions = [
    { label: "patch", path: "a", detail: "bc" },
    { label: "patch", path: "ab", detail: "c" },
    { label: "patch", path: "a", detail: "bc\n" },
    { label: "shell", path: "a", detail: "bc" },
    { label: "shell", detail: "bc" },
    { label: "websearch", detail: "bc" },
    { label: "webfetch", detail: "bc" },
    { label: "shell", detail: "é" },
    { label: "shell", detail: "e\u0301" },
  ] as const;
  expect(new Set(actions.map(openCodeActionFingerprint)).size).toBe(actions.length);
});

it("allows a new pipeline check on a different qualified revision even with the same Bash text", () => {
  const check = (revision: string) => openCodeActionFingerprint({
    label: "shell",
    detail: JSON.stringify(["goga pipeline demo --info", revision, "unchanged settings"]),
  });
  expect(check("before edit")).toBe(check("before edit"));
  expect(check("before edit")).not.toBe(check("after edit"));
});

it("rejects malformed and oversized identities without exposing the input", () => {
  const invalid = (label: unknown, detail: unknown, path?: unknown) => {
    const action = { label, detail, path } as Parameters<typeof openCodeActionFingerprint>[0];
    expect(() => openCodeActionFingerprint(action)).toThrowError(/^Invalid OpenCode action identity$/);
  };
  invalid("invented", "private token");
  invalid("shell", "");
  invalid("shell", {});
  invalid("patch", "private diff");
  invalid("patch", "private diff", "../escaped");
  invalid("patch", "private diff", "/outside.txt");
  invalid("patch", "private diff", ".git/config");
  invalid("patch", "private diff", "x".repeat(513));
  const boundary = "é".repeat(64 * 1024);
  expect(isOpenCodeActionFingerprint(openCodeActionFingerprint({ label: "shell", detail: boundary }))).toBe(true);
  invalid("shell", boundary + "x");
});

it("keeps every command byte and the native timeout in the direct Bash decision identity", () => {
  const command = "true #" + "x".repeat(132_000);
  const hash = (timeout: number, suffix: string) => openCodeActionFingerprint({
    label:"stock_exec",detail:'Working directory: "/fixture"\nShell options: ' + JSON.stringify({timeout}) + "\n\n" + command + suffix,
  });
  expect(new Set([hash(0,"A"),hash(0,"B"),hash(100,"A")]).size).toBe(3);
});
