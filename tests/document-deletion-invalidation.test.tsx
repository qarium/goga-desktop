import { openCatalog, selectCatalog } from "./helpers/select-catalog";
import "./helpers/overview-browser-fixture";
import {
  installPrototypeContextFixture,
  openPrototypeLaunch,
  openPrototypeDocuments,
  executionButton,
} from "./helpers/prototype-context-fixture";
import { retainedButton } from "./loading-test-helpers";
// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, onTestFinished, vi } from "vitest";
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
import { openFirstProject } from "./helpers/open-first-project";
import { App } from "../src/renderer/App";
import { Settings } from "../src/renderer/Settings";
import { ProjectDocuments } from "../src/renderer/ProjectDocuments";
import { ProjectFlatDocuments } from "../src/renderer/ProjectFlatDocuments";
import { LaunchForm } from "../src/renderer/LaunchForm";
import { createDraftStore } from "../src/renderer/task-drafts";
import {
  createSettingsDocuments,
  type DocumentSource,
} from "../src/renderer/settings-documents";
const project = { id: "p", name: "Project", path: "/synthetic/project" };
const source: DocumentSource = {
  scope: "project",
  projectId: "p",
  target: { kind: "tool", tool: "review", path: "env/local.yml" },
};
const profile: DocumentSource = {
  scope: "home",
  kind: "profile",
  name: "personal",
};
const deferred = <T,>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { resolve, promise };
};
const editor = () => {
  const el = document
    .querySelector(".yaml-code-editor")
    ?.shadowRoot?.querySelector('[role="textbox"]');
  return el ? EditorView.findFromDOM(el as HTMLElement)! : null;
};
let store: ReturnType<typeof createSettingsDocuments>;
let api: any;
let discovery: any;
const click = (name: string) =>
  fireEvent.click(
    name === "Запустить"
      ? executionButton()
      : screen.getByRole("button", { name }),
  );
async function remove(name = "Удалить") {
  fireEvent.click(await screen.findByRole("button", { name }));
  await screen.findByRole("dialog");
  click("Переместить в корзину");
  await waitFor(() => expect(api.deleteDocument).toHaveBeenCalled());
}
beforeEach(() => {
  store = createSettingsDocuments();
  discovery = {
    pipelines: [{ id: "run", name: "Run", description: "", project: true }],
    profiles: [{ name: "personal", source: "home" }],
    topics: [
      {
        branch: "main",
        topic: "t",
        current: true,
        remote: false,
        todo: "task",
        statuses: [],
      },
    ],
    branches: ["main"],
    currentBranch: "main",
    workflows: [],
  };
  api = {
    listSettings: vi.fn(async () => ({ profiles: ["personal", "other"] })),
    listProjectTools: vi.fn(async () => [
      {
        name: "review",
        entries: [
          { path: "env", kind: "directory", editable: false },
          { path: "env/local.yml", kind: "file", editable: true },
        ],
      },
    ]),
    listProjectPipelines: vi.fn(async () => [
      { name: "one", path: ".goga/pipelines/one.yml", editable: true },
    ]),
    listProjectWorkflows: vi.fn(async () => [
      { name: "one", path: ".goga/workflows/one.yml", editable: true },
    ]),
    readSettings: vi.fn(async () => ({
      text: "secret: saved\n",
      version: "a".repeat(64),
    })),
    readProjectDocument: vi.fn(async () => ({
      text: "secret: saved\n",
      version: "a".repeat(64),
      exists: true,
      relativePath: ".goga/tools/review/env/local.yml",
    })),
    prepareDocumentDeletion: vi.fn(async () => ({
      token: "ticket",
      name: "local.yml",
      relativePath: ".goga/tools/review/env/local.yml",
    })),
    deleteDocument: vi.fn(async () => ({ status: "trashed" })),
    discover: vi.fn(async () => discovery),
    readTopicTask: vi.fn(async () => ({
      text: "task",
      version: "v1",
      exists: true,
      path: "todo.md",
    })),
    preview: vi.fn(async () => ({
      token: "preview",
      stages: [{ id: "one", title: "One" }],
      profile: null,
      workflow: null,
    })),
    launch: vi.fn(async () => ({ id: "run" })),
    checkoutBranch: vi.fn(async () => "main"),
  };
  api.readProjectSettings ??= vi.fn(async () => ({
    value: { executable: "goga", profile: "", env: [] },
    version: "fixture-home",
    profiles: [],
  }));
  installPrototypeContextFixture(api, [
    { ...project, topic: "t", branch: "main" },
  ]);
  window.goga = api;
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(cleanup);
async function tools() {
  render(<ProjectDocuments project={project} tab="tools" store={store} />);
  await screen.findByRole("button", { name: "Папка env" });
  click("Папка env");
  click("Файл env/local.yml");
  await waitFor(() => expect(editor()).not.toBeNull());
  return editor()!;
}
it.each(["uncertain", "catalog-error"])(
  "retains tool editor and expansion on %s refresh with missing catalog file",
  async (outcome) => {
    const view = await tools();
    act(() => view.dispatch({ changes: { from: 0, insert: "# dirty\n" } }));
    api.deleteDocument.mockResolvedValue({
      status: "uncertain",
      message: "Outcome unknown",
    });
    if (outcome === "catalog-error")
      api.listProjectTools.mockRejectedValue(Error("Catalog failed"));
    else
      api.listProjectTools.mockResolvedValue([
        {
          name: "review",
          entries: [{ path: "env", kind: "directory", editable: false }],
        },
      ]);
    await remove();
    await waitFor(() => expect(api.listProjectTools).toHaveBeenCalledTimes(2));
    expect(editor()).toBe(view);
    expect(view.state.doc.toString()).toContain("dirty");
    expect(
      screen
        .getByRole("button", { name: "Папка env" })
        .getAttribute("aria-expanded"),
    ).toBe("true");
  },
);
it("successful last tool-file deletion clears only its selection without changing expansion", async () => {
  await tools();
  store.createPipeline("p", "keep", []);
  api.listProjectTools.mockResolvedValue([
    {
      name: "review",
      entries: [{ path: "env", kind: "directory", editable: false }],
    },
  ]);
  await remove();
  await waitFor(() => expect(editor()).toBeNull());
  expect(
    screen
      .getByRole("button", { name: "Папка env" })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    screen.getAllByRole("heading", { name: "Выберите файл" }),
  ).toHaveLength(1);
  expect(store.pipelineState("p").drafts).toEqual(["keep"]);
});
it("profiles refresh after success without selecting another profile or dropping unrelated draft", async () => {
  store.createProfile("draft");
  render(<Settings documents={store} />);
  click("Профили");
  await waitFor(() => expect(api.listSettings).toHaveBeenCalled());
  api.listSettings.mockResolvedValue({ profiles: ["other"] });
  await remove("Удалить профиль «personal»");
  await waitFor(() => expect(api.listSettings).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("button", { name: "personal" })).toBeNull();
  expect(screen.getByRole("button", { name: "draft" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Удалить профиль «personal»" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "other" }).getAttribute("aria-pressed"),
  ).toBe("false");
});
it("deletes an unopened neighbouring profile from its row without revealing it or replacing the selected draft", async () => {
  const sibling = { ...profile, name: "other" };
  await store.open(profile);
  store.edit(profile, "# unsaved\nsecret: private\n");
  render(<Settings selectedTab="profiles" documents={store} />);
  const other = await screen.findByRole("button", { name: "other" });
  const trash = screen.getByRole("button", { name: "Удалить профиль «other»" });
  expect(trash.parentElement).toBe(other.parentElement);
  expect(trash.querySelector("svg")).not.toBeNull();
  const view = editor()!;
  api.prepareDocumentDeletion.mockResolvedValue({
    token: "other-ticket", name: "other", relativePath: "~/.goga/profiles/other.yml",
  });
  api.listSettings.mockResolvedValue({ profiles: ["personal"] });
  fireEvent.click(trash);
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toContain("other.yml");
  expect(dialog.textContent).not.toContain("Несохранённые изменения");
  expect(api.prepareDocumentDeletion).toHaveBeenCalledExactlyOnceWith(sibling, undefined);
  expect(api.readSettings).toHaveBeenCalledTimes(1);
  click("Переместить в корзину");
  await waitFor(() => expect(screen.queryByRole("button", { name: "other" })).toBeNull());
  expect(api.deleteDocument).toHaveBeenCalledExactlyOnceWith("other-ticket");
  expect(screen.getByRole("button", { name: "personal" }).getAttribute("aria-pressed")).toBe("true");
  expect(editor()).toBe(view);
  expect(view.state.doc.toString()).toBe("# unsaved\nsecret: private\n");
});
it("warns about the targeted draft and keeps both profiles after an uncertain deletion", async () => {
  const other = { ...profile, name: "other" };
  await store.open(other);
  store.edit(other, "# local\n");
  api.deleteDocument.mockResolvedValue({ status: "uncertain", message: "Could not confirm" });
  render(<Settings selectedTab="profiles" documents={store} />);
  fireEvent.click(await screen.findByRole("button", { name: "Удалить профиль «other»" }));
  expect((await screen.findByRole("dialog")).textContent).toContain("Несохранённые изменения");
  expect(api.prepareDocumentDeletion).toHaveBeenCalledExactlyOnceWith(other, "a".repeat(64));
  click("Переместить в корзину");
  expect((await screen.findByRole("alert")).textContent).toContain("Could not confirm");
  expect(store.get(other).text).toBe("# local\n");
  expect(screen.getByRole("button", { name: "personal" }).getAttribute("aria-pressed")).toBe("true");
  expect(editor()).toBeNull();
});
it("invalidates a pending row deletion when the user changes profile before the preview arrives", async () => {
  const pending = deferred<any>();
  api.prepareDocumentDeletion.mockReturnValueOnce(pending.promise);
  render(<Settings selectedTab="profiles" documents={store} />);
  fireEvent.click(await screen.findByRole("button", { name: "Удалить профиль «personal»" }));
  expect(api.prepareDocumentDeletion).toHaveBeenCalledTimes(1);
  click("other");
  await act(async () => pending.resolve({
    token: "stale", name: "personal", relativePath: "~/.goga/profiles/personal.yml",
  }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(store.get(profile).busy).toBe(false);
  expect(store.get(profile).deletion).toBeUndefined();
  expect(api.deleteDocument).not.toHaveBeenCalled();
});
it("old profile-list responses cannot revive a deleted memory profile", async () => {
  const old = deferred<any>();
  api.listSettings
    .mockReturnValueOnce(old.promise)
    .mockResolvedValue({ profiles: [] });
  store.createProfile("personal");
  render(<Settings documents={store} />);
  click("Профили");
  expect(screen.queryByRole("button", { name: "personal" })).toBeNull();
  // A background store mutation must invalidate a catalog still being read.
  await act(async () => {
    await store.prepareDeletion(profile);
    await store.delete(profile, store.get(profile).deletion!);
  });
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "personal" })).toBeNull(),
  );
  expect(api.listSettings).toHaveBeenCalledTimes(1);
  await act(async () => old.resolve({ profiles: ["personal"] }));
  expect(screen.queryByRole("button", { name: "personal" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Удалить" })).toBeNull();
});
it.each(["workflow", "pipeline"] as const)(
  "flat %s deletion retains unrelated drafts and clears only matching selection",
  async (kind) => {
    if (kind === "pipeline") store.createPipeline("p", "keep", []);
    else store.createWorkflow("p", "keep", []);
    render(
      <ProjectFlatDocuments kind={kind} project={project} store={store} />,
    );
    await screen.findByRole("button", { name: `Файл .goga/${kind}s/one.yml` });
    click(`Файл .goga/${kind}s/one.yml`);
    api[
      kind === "pipeline" ? "listProjectPipelines" : "listProjectWorkflows"
    ].mockResolvedValue([]);
    await remove();
    await waitFor(() =>
      expect(
        screen.queryByRole("button", { name: `Файл .goga/${kind}s/one.yml` }),
      ).toBeNull(),
    );
    expect(
      screen.getByRole("button", { name: `Файл .goga/${kind}s/keep.yml` }),
    ).toBeTruthy();
    expect(
      (kind === "pipeline" ? store.pipelineState : store.workflowState)("p")
        .selected,
    ).toBe("");
  },
);
const launch = (revision: string, drafts = createDraftStore()) => (
  <LaunchForm
    project={project}
    draftStore={drafts}
    settingsRevision={revision}
    onCancel={() => {}}
    onLaunched={() => {}}
  />
);
async function ready() {
  await waitFor(() => expect(api.preview).toHaveBeenCalled());
  await waitFor(() => expect(screen.queryByText("проверяем…")).toBeNull());
}
it.each(["explicit", "default"])(
  "missing %s profile publishes fresh catalog and blocks preparation rather than fallback",
  async (kind) => {
    if (kind === "default")
      discovery.projectSettings = {
        version: "s1",
        profile: "personal",
        executable: "goga",
      };
    const ui = render(launch("1"));
    await ready();
    if (kind === "explicit") {
      selectCatalog(screen.getByLabelText("Профиль"), "personal");
      await ready();
    }
    const before = api.preview.mock.calls.length;
    discovery = { ...discovery, profiles: [] };
    ui.rerender(launch("2"));
    await waitFor(() => expect(api.discover).toHaveBeenCalledTimes(2));
    openCatalog(await screen.findByRole("combobox", { name: "Профиль" }));
    await screen.findByRole("option", { name: /personal.*не найден/ });
    expect(api.preview).toHaveBeenCalledTimes(before);
    expect((screen.getByLabelText("Профиль") as HTMLButtonElement).value).toBe(
      kind === "explicit" ? "personal" : "",
    );
    expect(
      screen
        .getByRole("button", { name: /Запустить/ })
        .hasAttribute("disabled"),
    ).toBe(true);
  },
);
it("explicit profile survives launch unmount and remains missing after deletion", async () => {
  const drafts = createDraftStore();
  const ui = render(launch("1", drafts));
  await ready();
  selectCatalog(screen.getByLabelText("Профиль"), "personal");
  await waitFor(() => expect(drafts.forms.get("p")?.profile).toBe("personal"));
  ui.unmount();
  api.preview.mockClear();
  discovery = { ...discovery, profiles: [] };
  render(launch("2", drafts));
  openCatalog(await screen.findByRole("combobox", { name: "Профиль" }));
  await screen.findByRole("option", { name: /personal.*не найден/ });
  expect((screen.getByLabelText("Профиль") as HTMLButtonElement).value).toBe(
    "personal",
  );
  expect(api.preview).not.toHaveBeenCalled();
});
it("same-id installed pipeline rediscovery replaces old project preview", async () => {
  const ui = render(launch("1"));
  await ready();
  const pending = deferred<any>();
  api.preview.mockReturnValueOnce(pending.promise);
  discovery = {
    ...discovery,
    pipelines: [
      { id: "run", name: "Installed Run", project: false, description: "" },
    ],
  };
  ui.rerender(launch("2"));
  await waitFor(() => expect(api.discover).toHaveBeenCalledTimes(2));
  expect(screen.queryByRole("option", { name: "run" })).toBeNull();
  expect(screen.getByRole("status").getAttribute("aria-label")).toContain(
    "Загружаем",
  );
  expect(screen.getByRole("status").textContent).toBe("");
  expect(retainedButton(/Запустить/).hasAttribute("disabled")).toBe(true);
  await act(async () =>
    pending.resolve({
      token: "replacement",
      stages: [{ id: "new", title: "Replacement" }],
      profile: null,
      workflow: null,
    }),
  );
  await waitFor(() => expect(api.preview.mock.calls.length).toBeGreaterThan(1));
  expect(api.preview.mock.calls.at(-1)[0].pipeline).toBe("run");
});
it("tool file recreated after successful deletion can be explicitly selected again", async () => {
  await tools();
  api.listProjectTools.mockResolvedValue([
    {
      name: "review",
      entries: [
        { path: "env", kind: "directory", editable: false },
        { path: "env/local.yml", kind: "file", editable: true },
      ],
    },
  ]);
  await remove();
  await waitFor(() => expect(editor()).toBeNull());
  click("Файл env/local.yml");
  await waitFor(() => expect(editor()).not.toBeNull());
  expect(api.readProjectDocument).toHaveBeenCalledTimes(2);
});
it("deleting a workflow frees its pipeline-name suggestion without changing typed name", async () => {
  api.listWorkflowSuggestions = vi.fn(async () => [
    { id: "one", name: "Pipeline One", project: true, description: "" },
  ]);
  render(
    <ProjectFlatDocuments kind="workflow" project={project} store={store} />,
  );
  await screen.findByRole("button", { name: "Файл .goga/workflows/one.yml" });
  click("Создать рабочий процесс");
  const input = screen.getByRole("combobox", { name: "Имя рабочего процесса" });
  fireEvent.focus(input);
  await waitFor(() => expect(api.listWorkflowSuggestions).toHaveBeenCalled());
  expect(screen.queryByRole("option", { name: /Pipeline One/ })).toBeNull();
  click("Файл .goga/workflows/one.yml");
  api.listProjectWorkflows.mockResolvedValue([]);
  await remove();
  fireEvent.focus(input);
  await screen.findByRole("option", { name: /Pipeline One/ });
  expect((input as HTMLInputElement).value).toBe("");
  expect(api.listWorkflowSuggestions).toHaveBeenCalledTimes(2);
});
it.each(["profile", "pipeline", "workflow"] as const)(
  "memory-only %s deletion does not cause indirect catalog or preview IPC",
  async (kind) => {
    if (kind === "profile") {
      api.listSettings.mockResolvedValue({ profiles: [] });
      store.createProfile("new");
      render(<Settings documents={store} />);
      click("Профили");
      await waitFor(() => expect(api.listSettings).toHaveBeenCalledTimes(1));
      click("new");
    } else {
      api[
        kind === "pipeline" ? "listProjectPipelines" : "listProjectWorkflows"
      ].mockResolvedValue([]);
      if (kind === "pipeline") store.createPipeline("p", "new", []);
      else store.createWorkflow("p", "new", []);
      render(
        <ProjectFlatDocuments kind={kind} project={project} store={store} />,
      );
      await waitFor(() =>
        expect(
          api[
            kind === "pipeline"
              ? "listProjectPipelines"
              : "listProjectWorkflows"
          ],
        ).toHaveBeenCalledTimes(1),
      );
    }
    vi.clearAllMocks();
    click(kind === "profile" ? "Удалить черновик «new»" : "Удалить черновик");
    const dialog = await screen.findByRole("dialog");
    fireEvent.click(dialog.querySelector("button[data-confirm-delete]")!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    for (const fn of Object.values(api)) expect(fn).not.toHaveBeenCalled();
    expect(store.homeRevision()).toBe(0);
    expect(store.projectRevision("p")).toBe(0);
  },
);
it("stale disk profile catalog cannot revive a deleted existing profile", async () => {
  await store.open(profile);
  const old = deferred<any>();
  api.listSettings
    .mockReturnValueOnce(old.promise)
    .mockResolvedValue({ profiles: ["other"] });
  render(<Settings documents={store} />);
  click("Профили");
  expect(screen.queryByRole("button", { name: "personal" })).toBeNull();
  await act(async () => {
    await store.prepareDeletion(profile);
    await store.delete(profile, store.get(profile).deletion!);
  });
  await waitFor(() => expect(api.listSettings).toHaveBeenCalledTimes(2));
  await act(async () => old.resolve({ profiles: ["personal", "old-only"] }));
  expect(screen.queryByRole("button", { name: "personal" })).toBeNull();
  expect(screen.queryByRole("button", { name: "old-only" })).toBeNull();
  expect(
    screen.getByRole("button", { name: "other" }).getAttribute("aria-pressed"),
  ).toBe("false");
});
function appApi() {
  Object.assign(api, {
    listProjects: vi.fn(async () => [project]),
    runs: vi.fn(async () => []),
    onRuns: vi.fn(() => () => {}),
    onFocusRun: vi.fn(() => () => {}),
    onViewError: vi.fn(() => () => {}),
    selectRun: vi.fn(async () => {}),
    readProjectSettings: vi.fn(async () => ({
      value: { executable: "goga", profile: "", env: [] },
      version: "s1",
      profiles: [],
    })),
  });
}
it.each(["trashed", "uncertain", "bridge-error"])(
  "App invalidates hidden launch preview after tool delete %s and retains task",
  async (status) => {
    appApi();
    render(<App />);
    await openFirstProject();
    await openPrototypeLaunch();
    await ready();
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Что нужно сделать?") as HTMLTextAreaElement)
          .value,
      ).toBe("task"),
    );
    fireEvent.change(screen.getByLabelText("Что нужно сделать?"), {
      target: { value: "retained task" },
    });
    await openPrototypeDocuments();
    click("Инструменты");
    await screen.findByRole("button", { name: "Папка env" });
    click("Папка env");
    click("Файл env/local.yml");
    const fresh = deferred<any>();
    api.discover.mockReturnValueOnce(fresh.promise);
    if (status === "bridge-error")
      api.deleteDocument.mockRejectedValue(Error("bridge failed"));
    else
      api.deleteDocument.mockResolvedValue(
        status === "trashed" ? { status } : { status, message: "uncertain" },
      );
    await remove();
    expect(api.discover).toHaveBeenCalledTimes(1);
    if (screen.queryByRole("button", { name: "← Назад" }))
      fireEvent.click(screen.getByRole("button", { name: "← Назад" }));
    else await openPrototypeLaunch();
    await waitFor(() => expect(api.discover).toHaveBeenCalledTimes(2));
    expect(
      retainedButton("Сохранить и запустить").hasAttribute("disabled"),
    ).toBe(true);
    expect(
      (screen.getByLabelText("Что нужно сделать?") as HTMLTextAreaElement)
        .value,
    ).toBe("retained task");
    await act(async () => fresh.resolve(discovery));
    await ready();
    expect(api.launch).not.toHaveBeenCalled();
  },
);
it("App preserves explicit profile through global settings deletion with the launch retained", async () => {
  appApi();
  render(<App />);
  await openFirstProject();
  await openPrototypeLaunch();
  await ready();
  selectCatalog(screen.getByLabelText("Профиль"), "personal");
  await ready();
  click("Настройки");
  click("Профили");
  await waitFor(() => expect(api.listSettings).toHaveBeenCalled());
  api.listSettings.mockResolvedValue({ profiles: ["other"] });
  // The file is absent when the retained launch refreshes on return.
  discovery = { ...discovery, profiles: [] };
  api.preview.mockClear();
  const readsBeforeDeletion = api.discover.mock.calls.length;
  await remove("Удалить профиль «personal»");
  expect(api.discover).toHaveBeenCalledTimes(readsBeforeDeletion);
  if (screen.queryByRole("button", { name: "← Назад" }))
    fireEvent.click(screen.getByRole("button", { name: "← Назад" }));
  await openPrototypeLaunch();
  await waitFor(() => expect(api.discover).toHaveBeenCalledTimes(readsBeforeDeletion + 1));
  openCatalog(await screen.findByRole("combobox", { name: "Профиль" }));
  await screen.findByRole("option", { name: /personal.*не найден/ });
  expect((screen.getByLabelText("Профиль") as HTMLButtonElement).value).toBe(
    "personal",
  );
  expect(api.preview).not.toHaveBeenCalled();
});
it("fresh profile catalog can expose an externally restored profile for explicit selection", async () => {
  render(<Settings documents={store} />);
  click("Профили");
  await waitFor(() => expect(api.listSettings).toHaveBeenCalled());
  await remove("Удалить профиль «personal»");
  await waitFor(() => expect(api.listSettings).toHaveBeenCalledTimes(2));
  const restored = await screen.findByRole("button", { name: "personal" });
  expect(restored.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(restored);
  expect(screen.getByRole("button", { name: "Открыть редактор" })).toBeTruthy();
  expect(api.readSettings).not.toHaveBeenCalled();
});
it.each(["workflow", "pipeline"] as const)(
  "selected %s editor retains deletion error when refreshed catalog marks it unavailable",
  async (kind) => {
    render(
      <ProjectFlatDocuments kind={kind} project={project} store={store} />,
    );
    await screen.findByRole("button", { name: `Файл .goga/${kind}s/one.yml` });
    click(`Файл .goga/${kind}s/one.yml`);
    api.deleteDocument.mockResolvedValue({
      status: "uncertain",
      message: "Outcome unknown",
    });
    api[
      kind === "pipeline" ? "listProjectPipelines" : "listProjectWorkflows"
    ].mockResolvedValue([
      {
        name: "one",
        path: `.goga/${kind}s/one.yml`,
        editable: false,
        reason: "File changed externally",
      },
    ]);
    await remove();
    await waitFor(() =>
      expect(
        api[
          kind === "pipeline" ? "listProjectPipelines" : "listProjectWorkflows"
        ],
      ).toHaveBeenCalledTimes(2),
    );
    expect(screen.getByText("Outcome unknown")).toBeTruthy();
    expect(editor()!.state.doc.toString()).toBe("secret: saved\n");
    expect(
      screen.queryByRole("button", { name: "Открыть редактор" }),
    ).toBeNull();
    expect(api.readProjectDocument).toHaveBeenCalledTimes(1);
  },
);

it.each(["save", "delete"] as const)(
  "project profile %s refreshes launch source without losing selected profile or task",
  async (action) => {
    appApi();
    // Processes focuses its real CodeMirror editor after creating a YAML source.
    // jsdom has no implementation of the selection command used in a shadow root.
    if (!document.execCommand) {
      const previous = Object.getOwnPropertyDescriptor(document, "execCommand");
      document.execCommand = () => false;
      onTestFinished(() => {
        if (previous) Object.defineProperty(document, "execCommand", previous);
        else Reflect.deleteProperty(document, "execCommand");
      });
    }
    const name = "personal";
    const path = ".goga/profiles/personal.yml";
    let localProfile = action === "delete";
    const local = { kind: "profile", name, path, editable: true, origin: "project" };
    const library = { ...local, editable: false, origin: "home" };
    // Both screens observe the same backend state. A local save shadows the
    // personal file; a confirmed deletion reveals it again, without removing it.
    api.discover.mockImplementation(async () => ({
      ...discovery,
      profiles: [{ name, source: localProfile ? "project" : "home" }],
    }));
    const processCatalog = () => ({
      pipelines: [], workflows: [], profiles: localProfile ? [local, library] : [library],
    });
    const firstCatalog = deferred<ReturnType<typeof processCatalog>>();
    api.listProcessSources = vi.fn(async () => processCatalog())
      .mockImplementationOnce(() => firstCatalog.promise);
    const doc = (exists: boolean) => ({
      relativePath: path, text: "{}\n", exists, version: exists ? "b".repeat(64) : "missing",
    });
    api.readProjectDocument.mockImplementation(async () => doc(localProfile));
    api.readProcessSource = vi.fn(async (_scope: unknown, file: { origin: string }) => doc(file.origin === "home" || localProfile));
    api.saveProjectDocument = vi.fn(async () => {
      localProfile = true;
      return doc(true);
    });
    api.prepareDocumentDeletion.mockResolvedValue({
      token: "profile-ticket", name, relativePath: path, profileFallback: true,
    });
    api.deleteDocument.mockImplementation(async () => {
      localProfile = false;
      return { status: "trashed" };
    });
    render(<App />);
    await openFirstProject();
    await openPrototypeLaunch();
    await ready();
    selectCatalog(screen.getByLabelText("Профиль"), "personal");
    await ready();
    await waitFor(() =>
      expect(
        (screen.getByLabelText("Что нужно сделать?") as HTMLTextAreaElement)
          .value,
      ).toBe("task"),
    );
    fireEvent.change(screen.getByLabelText("Что нужно сделать?"), {
      target: { value: "unsaved launch task" },
    });
    const before = api.discover.mock.calls.length;
    const owner = api.discover.mock.lastCall[0];
    click("Процессы");
    const workspace = within(await screen.findByRole("region", { name: "Процессы" }));
    const picker = await workspace.findByRole<HTMLButtonElement>("combobox", { name: "Профиль" });
    expect(picker.disabled).toBe(true);
    await act(async () => firstCatalog.resolve(processCatalog()));
    await waitFor(() => expect(picker.disabled).toBe(false));
    fireEvent.click(picker);
    if (action === "save") {
      fireEvent.click(await workspace.findByRole("option", { name: "Создать: Профиль…" }));
      const dialog = within(await screen.findByRole("dialog"));
      fireEvent.change(dialog.getByRole("textbox", { name: "Имя" }), { target: { value: name } });
      fireEvent.click(dialog.getByRole("button", { name: "Создать" }));
      await waitFor(() => expect(api.saveProjectDocument).toHaveBeenCalledWith(
        owner, { kind: "profile", name }, "{}\n", "missing",
      ));
    } else {
      fireEvent.click(await workspace.findByText(path, { exact: true }));
      fireEvent.click(workspace.getByRole("button", { name: "YAML" }));
      const pane = within(await workspace.findByRole("region", { name: "Профиль" }));
      fireEvent.click(await pane.findByRole("button", { name: "Удалить" }));
      const dialog = within(await screen.findByRole("dialog"));
      expect(dialog.getByText(path)).toBeTruthy();
      fireEvent.click(dialog.getByRole("button", { name: "Переместить в корзину" }));
      await waitFor(() => expect(api.deleteDocument).toHaveBeenCalledWith("profile-ticket"));
    }
    expect(api.discover).toHaveBeenCalledTimes(before);
    if (screen.queryByRole("button", { name: "← Назад" }))
      fireEvent.click(screen.getByRole("button", { name: "← Назад" }));
    else await openPrototypeLaunch();
    await ready();
    await waitFor(() => expect(api.discover).toHaveBeenCalledTimes(before + 1));
    expect((screen.getByLabelText("Профиль") as HTMLButtonElement).value).toBe(
      "personal",
    );
    openCatalog(screen.getByRole("combobox", { name: "Профиль" }));
    expect(
      screen.getByRole("option", {
        name: action === "save" ? "personal · проектный" : "personal · личный",
      }),
    ).toBeTruthy();
    expect(
      (screen.getByLabelText("Что нужно сделать?") as HTMLTextAreaElement)
        .value,
    ).toBe("unsaved launch task");
    expect(api.launch).not.toHaveBeenCalled();
  },
);

it("keeps tool editor visible while save refreshes discovery and permits inline retry", async () => {
  const view = await tools();
  api.saveProjectDocument = vi.fn(async (_scope, _target, text) => ({
    text,
    exists: true,
    version: "saved",
    relativePath: ".goga/tools/review/env/local.yml",
  }));
  let reject!: (error: Error) => void;
  api.listProjectTools.mockImplementationOnce(
    () =>
      new Promise((_ok, no) => {
        reject = no;
      }),
  );
  act(() => view.dispatch({ changes: { from: 0, insert: "# saving\n" } }));
  click("Сохранить");
  await waitFor(() => expect(api.listProjectTools).toHaveBeenCalledTimes(2));
  expect(screen.getByRole("button", { name: "Сохранить" })).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Файл env/local.yml" }),
  ).toBeTruthy();
  expect(document.querySelector(".loading-state")).toBeNull();
  expect(editor()).toBe(view);
  expect(
    (screen.getByRole("button", { name: "Создать файл" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  const create = screen.getByRole("button", { name: "Создать файл" });
  expect(create.hasAttribute("data-post-save-refresh")).toBe(true);
  await act(async () => reject(Error("Discovery unavailable")));
  await screen.findByText("Discovery unavailable");
  expect(create.hasAttribute("data-post-save-refresh")).toBe(false);
  expect(screen.getByRole("button", { name: "Сохранить" })).toBeTruthy();
  click("Повторить загрузку");
  await waitFor(() => expect(api.listProjectTools).toHaveBeenCalledTimes(3));
  expect(
    (screen.getByRole("button", { name: "Создать файл" }) as HTMLButtonElement)
      .disabled,
  ).toBe(false);
  expect(editor()).toBe(view);
});
