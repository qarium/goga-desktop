// @vitest-environment jsdom
import React from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { ProjectOverview } from "../src/renderer/overview/ProjectOverview";
import { RetainedViews } from "../src/renderer/RetainedViews";
import type { DesktopAPI } from "../src/shared/bridge";
import type {
  NavDocument,
  NavLocation,
  NavResult,
} from "../src/shared/overview-navigation";
import { installHistoryWorker } from "./helpers/history-worker";
import "./helpers/overview-browser-fixture";

vi.mock("../src/renderer/overview/FileTree", () => ({
  FileTree: ({ onFile }: { onFile: (path: string) => void }) => (
    <>
      {["a.py", "b.py", "other.js", "note.md"].map((path) => (
        <button key={path} onClick={() => onFile(path)}>
          open {path}
        </button>
      ))}
    </>
  ),
}));
const source = "def greet(): pass\n# 🐈\ngreet()\n";
const contents: Record<string, string> = {
  "a.py": source,
  "b.py": "b()\n",
  "c.py": "🐈c()\n",
  "note.md": "# Note",
  "other.js": "export const value = 1;",
};
const loc = (path: string, line = 0, character = 0): NavLocation => ({
  path,
  start: { line, character },
  end: { line, character: character + 1 },
});
function fixture() {
  const api = {
    readOverviewSchema: async () => [],
    listOverviewDirectory: async () => ({ entries: [] }),
    readOverviewFile: vi.fn(async (_scope: string, path: string) => {
      if (!(path in contents)) throw Error("not readable");
      return {
        text: contents[path],
        version: path,
        exists: true,
        relativePath: path,
      };
    }),
    startOverviewNavigation: vi.fn(async (_scope: string, _lease: string) => ({
      kind: "ready" as const,
      language: "python" as const,
    })),
    stopOverviewNavigation: vi.fn(async () => {}),
    overviewDefinition: vi.fn(
      async (
        _scope: string,
        _lease: string,
        _docs: NavDocument[],
        _path: string,
      ): Promise<NavResult> => ({ kind: "found", targets: [loc("b.py")] }),
    ),
    saveOverviewFile: vi.fn(),
  };
  const content = (key: string | null) => (
    <RetainedViews activeKey={key}>
      {key && (
        <ProjectOverview scope={key} api={api as unknown as DesktopAPI} />
      )}
    </RetainedViews>
  );
  return { api, content };
}
const button = (name: string) =>
  screen.getByRole<HTMLButtonElement>("button", { name });
const go = () => button("Перейти к определению"),
  back = () => button("Назад к месту перехода");
function view() {
  return EditorView.findFromDOM(
    document
      .querySelector(".yaml-code-editor")!
      .shadowRoot!.querySelector<HTMLElement>(".cm-content")!,
  )!;
}
async function at(path: string) {
  await waitFor(() => {
    expect(view().contentDOM.getAttribute("aria-label")).toBe(path);
    expect(view().state.doc.length).toBeGreaterThan(0);
    if (path.endsWith(".py") || path.endsWith(".js"))
      expect(go().disabled).toBe(false);
  });
}
async function open(path: string) {
  fireEvent.click(button("open " + path));
  await at(path);
}
function select(anchor: number, head = anchor) {
  act(() => view().dispatch({ selection: { anchor, head } }));
}
const foot = () =>
  document.querySelector(".ov-navigation-message")?.textContent || "";
beforeEach(() => {
  installHistoryWorker();
  document.execCommand = () => false;
  Range.prototype.getClientRects = () =>
    Object.assign([], { item: () => null });
  Range.prototype.getBoundingClientRect = () => new DOMRect();
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

it("flushes hidden drafts, reuses tabs, and retraces A → B → C with the original selection", async () => {
  const { api, content } = fixture();
  const rendered = render(content("first"));
  expect(api.startOverviewNavigation).not.toHaveBeenCalled();
  await open("note.md");
  expect(api.startOverviewNavigation).not.toHaveBeenCalled();
  await open("b.py");
  act(() => view().dispatch({ changes: { from: 0, insert: "# 🐈\n" } }));
  await open("a.py");
  const origin = source.lastIndexOf("greet");
  select(origin + 4, origin);
  api.overviewDefinition.mockResolvedValueOnce({
    kind: "found",
    targets: [loc("b.py", 1)],
  });
  fireEvent.keyDown(view().contentDOM, { key: "F12" });
  await at("b.py");
  expect(api.overviewDefinition).toHaveBeenCalledWith(
    "first",
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({
        path: "b.py",
        text: "# 🐈\nb()\n",
        version: expect.any(Number),
        languageId: "python",
      }),
    ]),
    "a.py",
    { line: 2, character: 0 },
  );
  expect(
    view().state.sliceDoc(
      view().state.selection.main.from,
      view().state.selection.main.to,
    ),
  ).toBe("b");
  expect(screen.getAllByRole("tab", { name: "b.py" })).toHaveLength(1);
  api.overviewDefinition.mockResolvedValueOnce({
    kind: "found",
    targets: [loc("c.py", 0, 2)],
  });
  fireEvent.click(go());
  await at("c.py");
  expect(view().state.selection.main.anchor).toBe(2);
  fireEvent.click(back());
  await at("b.py");
  expect(view().state.selection.main.from).toBe("# 🐈\n".length);
  fireEvent.click(back());
  await at("a.py");
  expect(view().state.selection.main).toMatchObject({
    anchor: origin + 4,
    head: origin,
  });
  expect(back().disabled).toBe(true);
  expect(api.startOverviewNavigation).toHaveBeenCalledTimes(1);
  expect(api.saveOverviewFile).not.toHaveBeenCalled();
  rendered.rerender(content(null));
  expect(api.stopOverviewNavigation).toHaveBeenCalledWith(
    api.startOverviewNavigation.mock.calls[0]?.[1],
  );
});
it("asks which project path to open and does not add history until selection", async () => {
  const { api, content } = fixture();
  render(content("first"));
  await open("a.py");
  api.overviewDefinition.mockResolvedValue({
    kind: "found",
    targets: [loc("b.py"), loc("c.py", 0, 2)],
  });
  fireEvent.click(go());
  const dialog = await waitFor(() => within(view().dom).getByRole("dialog"));
  expect(dialog.textContent).toContain("b.py");
  expect(dialog.textContent).toContain("c.py");
  expect(back().disabled).toBe(true);
  fireEvent.click(within(dialog).getByRole("button", { name: /c\.py/ }));
  await at("c.py");
  expect(back().disabled).toBe(false);
});
it("keeps missing, refused and stale results at the origin, never guessing a local symbol", async () => {
  const { api, content } = fixture();
  const ui = render(content("first"));
  await open("a.py");
  const origin = source.lastIndexOf("greet");
  select(origin);
  api.overviewDefinition.mockResolvedValueOnce({
    kind: "missing",
    reason: "definition",
  });
  fireEvent.click(go());
  await waitFor(() => expect(foot()).toMatch(/не найдено/i));
  expect(view().state.selection.main.head).toBe(origin);
  api.overviewDefinition.mockResolvedValueOnce({
    kind: "found",
    targets: [loc("unreadable.py")],
  });
  fireEvent.click(go());
  await waitFor(() =>
    expect(api.readOverviewFile).toHaveBeenCalledWith("first", "unreadable.py"),
  );
  expect(screen.queryByRole("tab", { name: "unreadable.py" })).toBeNull();
  expect(back().disabled).toBe(true);
  let resolve!: (value: NavResult) => void;
  api.overviewDefinition.mockImplementationOnce(
    () =>
      new Promise((yes) => {
        resolve = yes;
      }),
  );
  fireEvent.click(go());
  await waitFor(() => expect(resolve).toBeTypeOf("function"));
  ui.rerender(content(null));
  ui.rerender(content("first"));
  await act(async () => resolve({ kind: "found", targets: [loc("b.py")] }));
  await at("a.py");
  expect(back().disabled).toBe(true);
  expect(api.startOverviewNavigation.mock.calls[0]).not.toEqual(
    api.startOverviewNavigation.mock.calls.at(-1),
  );
});
it("labels local-only fallback and maps Back through edits made after a local jump", async () => {
  const { api, content } = fixture();
  render(content("first"));
  await open("a.py");
  const origin = source.lastIndexOf("greet");
  select(origin);
  api.overviewDefinition.mockResolvedValueOnce({
    kind: "unavailable",
    reason: "toolchain",
  });
  fireEvent.click(go());
  await waitFor(() => expect(foot()).toMatch(/только в этом файле/i));
  expect(view().state.selection.main.from).toBe(4);
  act(() => view().dispatch({ changes: { from: 0, insert: "#\n" } }));
  fireEvent.click(back());
  await waitFor(() =>
    expect(view().state.selection.main.head).toBe(origin + 2),
  );
});

it("sends all supported open documents so a language change is resolved by the host without a stale filter", async () => {
  const { api, content } = fixture();
  render(content("first"));
  await open("a.py");
  await open("other.js");
  api.overviewDefinition.mockResolvedValueOnce({
    kind: "found",
    targets: [loc("other.js", 0, 13)],
  });
  fireEvent.click(go());
  await waitFor(() => expect(view().state.selection.main.anchor).toBe(13));
  expect(api.overviewDefinition).toHaveBeenCalledWith(
    "first",
    expect.any(String),
    expect.arrayContaining([
      expect.objectContaining({ path: "a.py", languageId: "python" }),
      expect.objectContaining({ path: "other.js", languageId: "javascript" }),
    ]),
    "other.js",
    { line: 0, character: 0 },
  );
  expect(api.startOverviewNavigation).toHaveBeenCalledTimes(1);
});

it("rejects a delayed result after cursor movement away and back", async () => {
  const { api, content } = fixture();
  render(content("first"));
  await open("a.py");
  let done!: (value: NavResult) => void;
  api.overviewDefinition.mockImplementationOnce(
    () =>
      new Promise((r) => {
        done = r;
      }),
  );
  fireEvent.click(go());
  await waitFor(() => expect(done).toBeTypeOf("function"));
  select(2);
  select(0);
  await act(async () => done({ kind: "found", targets: [loc("b.py")] }));
  await at("a.py");
  expect(back().disabled).toBe(true);
});

it("selects the destination and offers Back even when the target file has no local parser", async () => {
  const { api, content } = fixture();
  render(content("first"));
  await open("note.md");
  fireEvent.click(button("Предпросмотр Markdown"));
  await open("a.py");
  api.overviewDefinition.mockResolvedValueOnce({
    kind: "found",
    targets: [loc("note.md", 0, 2)],
  });
  fireEvent.click(go());
  await at("note.md");
  expect(view().state.selection.main.anchor).toBe(2);
  expect(
    screen.queryByRole("button", { name: "Перейти к определению" }),
  ).toBeNull();
  expect(back().disabled).toBe(false);
  expect(api.stopOverviewNavigation).toHaveBeenCalledTimes(1);
  fireEvent.click(back());
  await at("a.py");
});

it("does not substitute a same-name local result when the host refuses the file", async () => {
  const { api, content } = fixture();
  render(content("first"));
  await open("a.py");
  const origin = source.lastIndexOf("greet");
  select(origin);
  api.overviewDefinition.mockResolvedValueOnce({
    kind: "unavailable",
    reason: "file-refused",
  });
  fireEvent.click(go());
  await waitFor(() => expect(foot()).toMatch(/не удалось открыть/i));
  expect(view().state.selection.main.head).toBe(origin);
  expect(back().disabled).toBe(true);
});

it("does not restore a stale selection after an origin's clean disk reload", async () => {
  const { api, content } = fixture();
  render(content("first"));
  await open("a.py");
  const origin = source.lastIndexOf("greet");
  select(origin);
  fireEvent.click(go());
  await at("b.py");
  fireEvent.click(screen.getByRole("tab", { name: "a.py" }));
  await at("a.py");
  const changed = "# completely different function\n".repeat(2);
  api.readOverviewFile.mockResolvedValueOnce({
    text: changed,
    version: "new revision",
    exists: true,
    relativePath: "a.py",
  });
  fireEvent.click(button("Обновить файл с диска"));
  await waitFor(() => expect(view().state.doc.toString()).toBe(changed));
  fireEvent.click(screen.getByRole("tab", { name: "b.py" }));
  await at("b.py");
  fireEvent.click(back());
  await waitFor(() => expect(foot()).toMatch(/не удалось открыть/i));
  expect(view().contentDOM.getAttribute("aria-label")).toBe("b.py");
});
it("shows that a slow definition is being prepared, then clears progress without a second click", async () => {
  const { api, content } = fixture();
  let finish!: (result: NavResult) => void;
  api.overviewDefinition.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(content("first"));
  await open("a.py");
  select(source.lastIndexOf("greet") + 1);
  fireEvent.keyDown(view().contentDOM, { key: "F12" });
  await waitFor(() =>
    expect(foot()).toMatch(/Looking up the definition|Ищу определение/),
  );
  await act(async () => finish({ kind: "missing", reason: "no-definition" }));
  await waitFor(() => {
    expect(foot()).not.toMatch(/Looking up the definition|Ищу определение/);
    expect(foot()).not.toBe("");
  });
});

it.each([
  ["kotlin-jdk-unavailable", /JAVA_HOME/],
  ["kotlin-gradle-unavailable", /GRADLE_HOME/],
])(
  "explains the exact missing Kotlin prerequisite: %s",
  async (reason, expected) => {
    const { api, content } = fixture();
    render(content("first"));
    await open("a.py");
    select(source.lastIndexOf("greet"));
    api.overviewDefinition.mockResolvedValueOnce({
      kind: "unavailable",
      reason: String(reason),
    });
    fireEvent.click(go());
    await waitFor(() => expect(foot()).toMatch(expected as RegExp));
    expect(foot()).toMatch(/только в этом файле/i);
  },
);


it("explains when the resolved definition is outside the active workspace", async () => {
  const { api, content } = fixture();
  render(content("first"));
  await open("a.py");
  api.overviewDefinition.mockResolvedValueOnce({ kind: "missing", reason: "outside-workspace" });
  fireEvent.click(go());
  await waitFor(() => expect(foot()).toMatch(/за пределами/i));
  expect(back().disabled).toBe(true);
});
