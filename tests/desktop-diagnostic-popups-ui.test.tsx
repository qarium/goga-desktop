// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, renderHook, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useRef } from "react";
import { useGitBranchMenu } from "../src/renderer/useGitBranchMenu";
import { useGitCommit } from "../src/renderer/GitCommit";
import { createOrganizationStore } from "../src/renderer/project-organization-preferences";
import { useWorkspaceLeave } from "../src/renderer/workspace-leave";
import { TopicPickerPopup } from "../src/renderer/TopicPickerPopup";
import { createSettingsDocuments } from "../src/renderer/settings-documents";
import { DocumentRenameDialog } from "../src/renderer/DocumentRenameDialog";
import { HistoryPrune } from "../src/renderer/HistoryPrune";
import { ProjectRemovalDialog } from "../src/renderer/ProjectListMenu";
import { TopicFeedback, useTopicOperation } from "../src/renderer/TopicsCommon";
import { TopicsRemovalDialog } from "../src/renderer/TopicsRemovalDialog";
import { EditorView } from "@codemirror/view";
import "./helpers/overview-browser-fixture";
import { createOverviewStore } from "../src/renderer/overview/store";
import { ProjectOverview } from "../src/renderer/overview/ProjectOverview";
import { OverviewFileActions } from "../src/renderer/overview/OverviewFileActions";

let returnToDialog: (() => void) | undefined;
vi.mock("../src/renderer/assistant/FailureHelp", () => ({
  FailureHelp: ({ owner, diagnosticOperation, suspend, resume }: {
    owner: string | { contextId: string } | null; diagnosticOperation?: string;
    suspend?: () => void; resume?: () => void;
  }) => diagnosticOperation ? (
    <button data-owner={typeof owner === "string" ? owner : owner?.contextId ?? "app"}
      onClick={() => { suspend?.(); returnToDialog = resume; }}>
      {diagnosticOperation}
    </button>
  ) : null,
}));

const project = { id: "primary", name: "Project", path: "/fixture" };
const owner = {
  projectId: project.id,
  year: "2026",
  topic: "alpha",
  branch: "alpha",
  contextId: "ctx-" + "a".repeat(64),
  revision: "0461b33f-4e7c-4bd2-b101-111111111111",
};
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); returnToDialog = undefined; });

it("keeps the submitted Git owner and operation when a delayed preparation rejects", async () => {
  let reject!: (error: Error) => void;
  window.goga = {
    prepareGitCommit: vi.fn(() => new Promise((_, fail) => { reject = fail; })),
    executeGitCommit: vi.fn(),
  } as any;
  const view = renderHook(({ scope }) => useGitCommit(scope, vi.fn()), {
    initialProps: { scope: owner },
  });
  let pending!: Promise<void>;
  act(() => { pending = view.result.current.prepare({ revision: "fixture" } as any); });
  view.rerender({ scope: { ...owner, contextId: "ctx-" + "b".repeat(64) } });
  await act(async () => {
    reject(Error("prepare rejected"));
    await pending;
  });
  expect(view.result.current.resultSource).toMatchObject({
    owner, diagnosticOperation: "git.commit",
  });
});

it("marks a failed topic operation with the submitted copy rather than the active project", async () => {
  window.goga = { prepareTopicOperation: vi.fn(async () => { throw Error("background details"); }) } as any;
  function Fixture() {
    const operation = useTopicOperation("topic", vi.fn());
    return <>
      <button onClick={() => void operation.prepare({
        action: "save-task", projectId: project.id, context: owner,
        year: "2026", expectedRevision: "fixture",
      })}>prepare</button>
      <TopicFeedback operation={operation}/>
    </>;
  }
  render(<Fixture/>);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "prepare" }));
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByRole("button", { name: "topic.save-task" }).dataset.owner).toBe(owner.contextId);
});

it("attaches project diagnostics to a removal error, not to an ordinary blocking notice", () => {
  const props = { project, busy: false, dirty: [], onClose: vi.fn(), onConfirm: vi.fn() };
  const view = render(<ProjectRemovalDialog {...props} blocked="blocking notice" error=""/>);
  expect(screen.queryByRole("button", { name: "project.remove" })).toBeNull();
  view.rerender(<ProjectRemovalDialog {...props} error="disk failure"/>);
  const alert = screen.getByRole("alert");
  expect(within(alert).getByRole("button", { name: "project.remove" }).dataset.owner).toBe(project.id);
  expect(props.onConfirm).not.toHaveBeenCalled();
});

it("marks a rejected topic deletion preview in the project scope", async () => {
  window.goga = { prepareTopicRemoval: vi.fn(async () => { throw Error("preview unavailable"); }) } as any;
  render(<TopicsRemovalDialog project={project} year="2026" action="delete"
    topics={["alpha"]} onClose={vi.fn()} onChanged={vi.fn()}/>);
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByRole("button", { name: "topic.delete" }).dataset.owner).toBe(project.id);
});

it("marks failed history pruning, but does not issue any write from an unsuccessful preview", async () => {
  const pruneHistory = vi.fn();
  window.goga = {
    prepareHistoryPrune: vi.fn(async () => { throw Error("preview failed"); }), pruneHistory,
  } as any;
  render(<HistoryPrune project={project} year="2026" onClose={vi.fn()} onChanged={vi.fn()}/>);
  const alert = await screen.findByRole("alert");
  expect(within(alert).getByRole("button", { name: "project.history.prune" }).dataset.owner).toBe(project.id);
  expect(pruneHistory).not.toHaveBeenCalled();
});

it("shows the failing Overview file operation without silently attempting it again", async () => {
  const api = { prepareOverviewFileAction: vi.fn(async () => { throw Error("trash refused"); }) };
  const store = { getSnapshot: () => ({ files: {}, order: [] }) };
  render(<OverviewFileActions api={api as any} scope={owner} store={store as any}
    menu={{ paths: ["a.ts"], x: 20, y: 30, entry: { path: "a.ts", name: "a.ts", kind: "file" }, parent: "" }}
    onCloseMenu={vi.fn()} onCreate={vi.fn()} onNavigate={vi.fn()} onBusy={vi.fn()}/>);
  fireEvent.click(screen.getByRole("menuitem", { name: /Корзину/ }));
  expect((await screen.findByRole("button", { name: "file.trash" })).dataset.owner).toBe(owner.contextId);
  expect(api.prepareOverviewFileAction).toHaveBeenCalledOnce();
});

it("keeps group command diagnostics on persistence failure, not expected name validation", () => {
  const persist = vi.fn(() => { throw Error("write refused"); });
  const store = createOrganizationStore(() => ({ getItem: () => null, setItem: persist }));
  store.setCatalog([project.id], true);
  expect(() => store.dispatch({ type: "createGroup", id: "g", name: "" })).toThrow();
  expect(store.getSnapshot().issue).toBeNull();
  store.dispatch({ type: "createGroup", id: "g", name: "Fixture" });
  expect(store.getSnapshot().issue).toMatchObject({
    kind: "unsaved",
    source: { owner: null, diagnosticOperation: "project-group.create" },
  });
  const old = store.getSnapshot().issue;
  store.retry();
  expect(store.getSnapshot().issue?.source?.occurrenceId).not.toBe(old?.source?.occurrenceId);
});

it("keeps native selector launch failures app-scoped", async () => {
  window.goga = {
    setTopicPopupBounds: vi.fn(async () => {}),
    closeTopicPopup: vi.fn(async () => {}),
    onTopicPopupClosed: () => vi.fn(),
  } as any;
  vi.spyOn(window, "open").mockReturnValue(null);
  render(<TopicPickerPopup anchor={{ current: null }} onClose={vi.fn()}><button>choose</button></TopicPickerPopup>);
  const alert = await screen.findByRole("alert");
  const help = within(alert).getByRole("button", { name: "workspace.topic-picker.open" });
  expect(help.dataset.owner).toBe("app");
  expect(screen.queryByRole("button", { name: "choose" })).toBeNull();
  await act(async () => fireEvent.click(help));
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => returnToDialog?.());
  expect(screen.getByRole("alert")).toBe(alert);
  expect(window.open).toHaveBeenCalledOnce();
});

it("retains the original editor text and the exact owner after a failed document save", async () => {
  const document = { relativePath: ".goga/config.yml", text: "saved", version: "v1", exists: true };
  window.goga = {
    readProjectDocument: vi.fn(async () => document),
    saveProjectDocument: vi.fn(async () => { throw Error("save blocked"); }),
  } as any;
  const store = createSettingsDocuments();
  const source = { scope: "project", projectId: owner.projectId, context: owner, target: { kind: "config" } } as const;
  await store.open(source);
  store.edit(source, "edited");
  await expect(store.save(source)).resolves.toBe(false);
  expect(store.get(source)).toMatchObject({
    text: "edited",
    document,
    failureSource: { owner, diagnosticOperation: "file.save" },
  });
});

it("does not diagnose a locally rejected rename name", async () => {
  const doc = { relativePath: ".goga/pipelines/old.yml", text: "saved", version: "v1", exists: true };
  const renameProjectDocument = vi.fn(async () => doc);
  window.goga = { readProjectDocument: vi.fn(async () => doc), renameProjectDocument } as any;
  const store = createSettingsDocuments();
  const source = { scope: "project", projectId: owner.projectId, context: owner, target: { kind: "pipeline", name: "old" } } as const;
  await store.open(source);
  render(<DocumentRenameDialog original="old" suffix=".yml"
    failureSource={{ owner, action: "Rename", diagnosticOperation: "file.rename" }}
    rename={(name) => store.rename(source, name)} onClose={vi.fn()}/>);
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "../invalid" } });
  fireEvent.click(screen.getByRole("button", { name: "Переименовать" }));
  const alert = await screen.findByRole("alert");
  expect(within(alert).queryByRole("button", { name: "file.rename" })).toBeNull();
  expect(renameProjectDocument).not.toHaveBeenCalled();
});

it("keeps a failed save-and-close inside its Overview dialog and permits returning without a second write", async () => {
  const saveOverviewFile = vi.fn(async () => { throw Error("disk unavailable"); });
  const api = {
    listOverviewDirectory: vi.fn(async (_scope, path) => ({ path, entries: [], truncated: false })),
    readOverviewSchema: vi.fn(async () => []),
    createOverviewEntry: vi.fn(async (_scope, relativePath) => ({ relativePath, text: "", version: "v1", exists: true })),
    readOverviewFile: vi.fn(async (_scope, relativePath) => ({ relativePath, text: "", version: "v1", exists: true })),
    saveOverviewFile,
  } as any;
  const { container } = render(<ProjectOverview api={api} scope={owner}/>);
  fireEvent.click(screen.getByRole("button", { name: "Создать файл" }));
  const create = screen.getByRole("dialog", { name: "Создать файл" });
  fireEvent.change(within(create).getByRole("textbox"), { target: { value: "fixture.yml" } });
  fireEvent.click(within(create).getByRole("button", { name: "Создать" }));
  const editorContent = () => container.querySelector(".yaml-code-editor")?.shadowRoot?.querySelector<HTMLElement>(".cm-content");
  await waitFor(() => expect(editorContent()).toBeTruthy());
  const editor = EditorView.findFromDOM(editorContent()!)!;
  act(() => editor.dispatch({ changes: { from: 0, insert: "draft" } }));
  fireEvent.click(screen.getByRole("button", { name: "Закрыть все открытые файлы" }));
  const closing = screen.getByRole("dialog", { name: "Несохранённые изменения" });
  fireEvent.click(within(closing).getByRole("button", { name: "Сохранить и закрыть" }));
  const help = await within(closing).findByRole("button", { name: "file.save" });
  expect(help.dataset.owner).toBe(owner.contextId);
  fireEvent.click(help);
  expect(screen.queryByRole("dialog", { name: "Несохранённые изменения" })).toBeNull();
  expect(returnToDialog).toBeTypeOf("function");
  act(() => returnToDialog?.());
  expect(screen.getByRole("dialog", { name: "Несохранённые изменения" })).toBe(closing);
  expect(saveOverviewFile).toHaveBeenCalledOnce();
  expect(editor.state.doc.toString()).toBe("draft");
});

it("labels a failed branch fetch as fetch, not as a branch list read", async () => {
  const readGitBranches = vi.fn(async () => ({ projectId: project.id, revision: "r", remote: [] }));
  window.goga = {
    readGitBranches,
    prepareGitBranch: vi.fn(async () => ({ projectId: project.id, action: "fetch", remote: "origin", token: "ticket" })),
    executeGitBranch: vi.fn(async () => { throw Error("fetch failed"); }),
  } as any;
  const hook = renderHook(() => useGitBranchMenu({
    projectId: project.id, active: true, open: false, disabled: false,
    revision: 0, attempt: 0, flight: useRef(false), onChanged: vi.fn(),
  }));
  await act(async () => hook.result.current.update());
  expect(hook.result.current).toMatchObject({
    failureSource: { owner: project.id, diagnosticOperation: "git.branch.fetch" },
  });
  expect(readGitBranches).toHaveBeenCalledTimes(2);
});

it("does not reassign an Overview read failure to a newly issued workspace revision", async () => {
  const readOverviewDirectory = vi.fn(async () => { throw Error("listing failed"); });
  const store = createOverviewStore({ listOverviewDirectory: readOverviewDirectory } as any, owner, vi.fn());
  await expect(store.loadDirectory("")).resolves.toBe(false);
  const before = store.getSnapshot().directoryFailures[""];
  expect(before).toMatchObject({ owner, diagnosticOperation: "file.read" });
  const refreshed = { ...owner, revision: "0461b33f-4e7c-4bd2-b101-222222222222" };
  store.setScope(refreshed);
  expect(store.getSnapshot().directoryFailures[""]).toBe(before);
  await expect(store.loadDirectory("")).resolves.toBe(false);
  expect(store.getSnapshot().directoryFailures[""]).toMatchObject({ owner: refreshed });
  expect(store.getSnapshot().directoryFailures[""].occurrenceId).not.toBe(before.occurrenceId);
});

it.each([false, true])("marks only an attempted navigation save (write: %s)", async (write) => {
  const hook = renderHook(() => useWorkspaceLeave());
  const save = vi.fn(async () => { throw Error("disk write failed"); });
  const go = vi.fn();
  const file = {
    path: "draft.yml",
    preflight: async () => { if (!write) throw Error("compare diverged drafts"); },
    save,
  };
  act(() => hook.result.current.request({ owner, collect: () => [file], go, current: () => true, launching: false }));
  await act(async () => hook.result.current.save(false));
  expect(hook.result.current.view?.failure).toMatchObject({ owner, diagnostic: write });
  expect(save).toHaveBeenCalledTimes(write ? 1 : 0);
  expect(go).not.toHaveBeenCalled();
});
