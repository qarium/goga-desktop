import { DOCUMENT_SAVE_CONFLICT_PREFIX } from "../src/shared/project-documents";
import { openCatalog, selectCatalog } from "./helpers/select-catalog";
import "./helpers/overview-browser-fixture";
import {
  installPrototypeContextFixture,
  openPrototypeLaunch,
  selectPrototypeOwner,
  executionButton,
  retainedExecutionButton,
} from "./helpers/prototype-context-fixture";
import { retainedButton } from "./loading-test-helpers";
// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { EditorView } from "@codemirror/view";
import { openFirstProject } from "./helpers/open-first-project";
import { App } from "../src/renderer/App";
import { ProjectFlatDocuments } from "../src/renderer/ProjectFlatDocuments";
import {
  createSettingsDocuments,
  documentKey,
} from "../src/renderer/settings-documents";
// Exercise the file editor with the App-owned document store and real launch/navigation.
// The Processes UI itself is covered by processes-workspace-app and processes-workspace.
vi.mock("../src/renderer/processes/ProcessesWorkspace", () => ({
  ProcessesWorkspace: (props: Omit<React.ComponentProps<typeof ProjectFlatDocuments>, "kind">) =>
    <ProjectFlatDocuments {...props} kind="workflow" />,
}));
const project = { id: "p", name: "Alpha", path: "/synthetic/alpha" };
const other = { id: "q", name: "Beta", path: "/synthetic/beta" };
const raw =
  "\uFEFF# комментарий 🙂\r\n{% if profile %}\r\nvalue: {{ profile.value }}\r\n{% endif %}\r\n";
const workflow = (name: string, editable = true) => ({
  name,
  path: `.goga/workflows/${name}.yml`,
  editable,
  ...(!editable ? { reason: "Символическая ссылка" } : {}),
});
let api: any;
const editor = () => {
  const el = document
    .querySelector(".yaml-code-editor")
    ?.shadowRoot?.querySelector('[role="textbox"]');
  return el ? EditorView.findFromDOM(el as HTMLElement)! : null;
};
function click(name: string) {
  fireEvent.click(
    name === "Запустить"
      ? executionButton()
      : screen.getByRole("button", { name }),
  );
}
function changeName(name: string) {
  fireEvent.change(screen.getByLabelText("Имя рабочего процесса"), {
    target: { value: name },
  });
}
async function openSourceEditor(primary = false) {
  if (
    primary &&
    screen.queryByRole("button", { name: /^Открыть карточку топика / })
  ) {
    fireEvent.click(
      screen.getByRole("button", { name: "Выбрать другой топик" }),
    );
    fireEvent.click(screen.getByRole("row", { name: /^Без топика / }));
  }
  if (!primary && document.querySelector(".launch-panel"))
    await selectPrototypeOwner();
  click("Процессы");
  // Returning to a working copy with a dirty source may ask again when we
  // leave its landing page. Keep the draft; do not save on its behalf.
  const keep = primary && screen.queryByRole("button", { name: "Без сохранения" });
  if (keep) fireEvent.click(keep);
  await waitFor(() => expect(api.listProjectWorkflows).toHaveBeenCalled());
}
async function resumeAfterWorkflowSave(readsBeforeReturn: number) {
  // A workflow save invalidates the hidden draft without loading its catalog
  // until the user returns. The visible read must still supersede stale work.
  await act(async () => {});
  expect(api.discover).toHaveBeenCalledTimes(readsBeforeReturn);
  await openPrototypeLaunch();
  await waitFor(() =>
    expect(api.discover).toHaveBeenCalledTimes(readsBeforeReturn + 1),
  );
}
async function setup() {
  const store = createSettingsDocuments();
  const view = render(<ProjectFlatDocuments project={project} kind="workflow" store={store} />);
  await waitFor(() => expect(api.listProjectWorkflows).toHaveBeenCalled());
  return { store, view };
}
async function create(name: string) {
  click("Создать рабочий процесс");
  changeName(name);
  click("Создать черновик");
  await waitFor(() => expect(editor()).not.toBeNull());
}
async function reveal(name: string) {
  click(`Файл .goga/workflows/${name}.yml`);
  await waitFor(() => expect(editor()).not.toBeNull());
}
function replace(text: string) {
  act(() => {
    const view = editor()!;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: text },
    });
  });
}
beforeEach(() => {
  api = {
    listProjects: vi.fn(async () => [project, other]),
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
    listProjectTools: vi.fn(async () => []),
    listProjectWorkflows: vi.fn(async () => [
      workflow("existing"),
      workflow("blocked", false),
    ]),
    readProjectDocument: vi.fn(async (_id, t) => ({
      text: raw,
      version: `v-${t.name}`,
      exists: true,
      relativePath: workflow(t.name).path,
    })),
    saveProjectDocument: vi.fn(async (_id, t, text) => ({
      text,
      version: "saved",
      exists: true,
      relativePath: workflow(t.name).path,
    })),
    discover: vi.fn(async () => ({
      pipelines: [{ id: "run", name: "Run", description: "", project: true }],
      workflows: ["existing"],
      profiles: [],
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
      baseRef: "main",
    })),
    preview: vi.fn(async () => ({
      token: "fresh",
      stages: [{ id: "one", title: "One" }],
      workflow: null,
      profile: null,
    })),
    readTopicTask: vi.fn(async () => ({
      text: "task",
      exists: true,
      version: "t1",
      path: "todo.md",
    })),
    checkoutBranch: vi.fn(async () => "main"),
    launch: vi.fn(async (request) => ({
      id: "run",
      projectId: request.projectId,
      kind: "pipeline",
      pipeline: request.pipeline,
      topic: request.context?.topic ?? request.topic.topic,
      branch: request.context?.branch ?? request.topic.branch,
      context: request.context,
      status: "exited",
      startedAt: "now",
      workflow: null,
      profile: null,
    })),
  };
  api.readProjectSettings ??= vi.fn(async () => ({
    value: { executable: "goga", profile: "", env: [] },
    version: "fixture-home",
    profiles: [],
  }));
  installPrototypeContextFixture(api, [
    { ...project, topic: "t", branch: "main" },
    { ...other, topic: "t", branch: "main" },
  ]);
  window.goga = api;
});
afterEach(cleanup);
it("renames the on-disk workflow from its editor without saving the dirty buffer until Save", async () => {
  const fs = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const host = await import("../src/host/project-documents");
  const root = await fs.realpath(
    await fs.mkdtemp(path.join(tmpdir(), "goga-editor-rename-")),
  );
  const directory = path.join(root, ".goga/workflows");
  const previous = path.join(directory, "existing.yml");
  const next = path.join(directory, "review.yml");
  const original = "# original\r\nname: existing\r\n";
  const modified = "# still a draft\nname: review\n";
  const dialogs = HTMLDialogElement.prototype;
  const methods = { showModal: dialogs.showModal, close: dialogs.close };
  try {
    dialogs.showModal ??= function () {
      this.open = true;
    };
    dialogs.close ??= function () {
      this.open = false;
    };
    await fs.mkdir(directory, { recursive: true });
    await fs.writeFile(previous, original);
    api.listProjectWorkflows.mockImplementation(() =>
      host.listProjectWorkflows(root),
    );
    api.readProjectDocument.mockImplementation(
      (_scope: string, target: { kind: "workflow"; name: string }) =>
        host.readProjectDocument(root, target),
    );
    api.renameProjectDocument = vi.fn(
      (
        _scope: string,
        target: { kind: "workflow"; name: string },
        name: string,
        version: string,
      ) => host.renameProjectDocument(root, target, name, version),
    );
    api.saveProjectDocument.mockImplementation(
      (
        _scope: string,
        target: { kind: "workflow"; name: string },
        text: string,
        version: string,
      ) => host.saveProjectDocument(root, target, text, version),
    );
    await setup();
    await screen.findByRole("button", {
      name: "Файл .goga/workflows/existing.yml",
    });
    await reveal("existing");
    replace(modified);
    click("Переименовать файл");
    fireEvent.change(screen.getByRole("textbox", { name: "Новое имя" }), {
      target: { value: "review" },
    });
    click("Переименовать");
    await screen.findByRole("button", {
      name: "Файл .goga/workflows/review.yml",
    });
    await waitFor(() =>
      expect(
        screen.queryByRole("button", {
          name: "Файл .goga/workflows/existing.yml",
        }),
      ).toBeNull(),
    );
    expect(await fs.readFile(next, "utf8")).toBe(original);
    await expect(fs.lstat(previous)).rejects.toMatchObject({ code: "ENOENT" });
    expect(editor()!.state.doc.toString()).toBe(modified);
    expect(api.saveProjectDocument).not.toHaveBeenCalled();
    click("Сохранить");
    await waitFor(async () =>
      expect(await fs.readFile(next, "utf8")).toBe(modified),
    );
  } finally {
    cleanup();
    for (const key of ["showModal", "close"] as const) {
      if (!methods[key]) Reflect.deleteProperty(dialogs, key);
    }
    await fs.rm(root, { recursive: true, force: true });
  }
});
it("lists real workflow files, protects unsupported files and automatically opens selected exact raw source", async () => {
  await setup();
  expect(api.readProjectDocument).not.toHaveBeenCalled();
  expect(
    (
      screen.getByRole("button", {
        name: "Файл .goga/workflows/blocked.yml",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  expect(screen.getByText("Символическая ссылка")).toBeTruthy();
  await reveal("existing");
  expect(editor()!.state.doc.toString()).toBe(raw);
  expect(screen.getByText(".goga/workflows/existing.yml")).toBeTruthy();
  expect(screen.getByText("YAML / Jinja")).toBeTruthy();
  expect(
    screen.getByTitle(/Goga проверяет рабочий процесс после рендеринга/),
  ).toBeTruthy();
  await screen.findByRole("button", { name: "Сохранить" });
  replace(raw + "# saved\n");
  click("Сохранить");
  await waitFor(() =>
    expect(api.saveProjectDocument).toHaveBeenCalledWith(
      "p",
      { kind: "workflow", name: "existing" },
      raw + "# saved\n",
      "v-existing",
    ),
  );
});
it("creates absent workflow entirely in memory until explicit Save, then refreshes catalog", async () => {
  api.listProjectWorkflows.mockResolvedValue([]);
  await setup();
  await screen.findByText("В проекте пока нет рабочих процессов");
  await create("new-flow");
  expect(editor()!.state.doc.toString()).toBe("");
  expect(api.readProjectDocument).not.toHaveBeenCalled();
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  replace(raw);
  await screen.findByRole("button", { name: "Сохранить" });
  click("Сохранить");
  await waitFor(() =>
    expect(api.saveProjectDocument).toHaveBeenCalledWith(
      "p",
      { kind: "workflow", name: "new-flow" },
      raw,
      "missing",
    ),
  );
  await waitFor(() =>
    expect(api.listProjectWorkflows.mock.calls.length).toBeGreaterThan(1),
  );
});
it("retains named drafts and unfinished name on return from launch and project switching", async () => {
  render(<App />);
  await openFirstProject();
  await openSourceEditor();
  await create("draft");
  replace(raw);
  click("Создать рабочий процесс");
  changeName("unfinished");
  expect(
    (screen.getByLabelText("Имя рабочего процесса") as HTMLInputElement).value,
  ).toBe("unfinished");
  const opening = openPrototypeLaunch();
  fireEvent.click(await screen.findByRole("button", { name: "Без сохранения" }));
  await opening;
  await openSourceEditor(true);
  await waitFor(() => expect(editor()?.state.doc.toString()).toBe(raw));
  expect(
    (screen.getByLabelText("Имя рабочего процесса") as HTMLInputElement).value,
  ).toBe("unfinished");
  fireEvent.click(screen.getByRole("button", { name: "Beta" }));
  fireEvent.click(await screen.findByRole("button", { name: "Без сохранения" }));
  await openSourceEditor(true);
  await create("draft");
  replace("# beta");
  fireEvent.click(screen.getByRole("button", { name: "Alpha" }));
  fireEvent.click(await screen.findByRole("button", { name: "Без сохранения" }));
  await openSourceEditor(true);
  await waitFor(() => expect(editor()?.state.doc.toString()).toBe(raw));
  expect(
    (screen.getByLabelText("Имя рабочего процесса") as HTMLInputElement).value,
  ).toBe("unfinished");
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it.each([
  ["ß", "ss"],
  ["Σ", "ς"],
  ["ﬀ", "ff"],
  ["É", "e\u0301"],
  ["Flow", "flow"],
])("rejects alias %s / %s against disk and drafts", async (a, b) => {
  api.listProjectWorkflows.mockResolvedValue([workflow(a)]);
  await setup();
  click("Создать рабочий процесс");
  changeName(b);
  click("Создать черновик");
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(editor()).toBeNull();
  cleanup();
  api.listProjectWorkflows.mockResolvedValue([]);
  await setup();
  await create(a);
  replace(raw);
  click("Создать рабочий процесс");
  changeName(b);
  click("Создать черновик");
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(editor()!.state.doc.toString()).toBe(raw);
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("retains usable draft when catalog refresh fails and save conflict preserves text/version", async () => {
  await setup();
  await create("draft");
  replace(raw);
  api.listProjectWorkflows.mockRejectedValue(Error("catalog unavailable"));
  click("Обновить");
  await screen.findByText("catalog unavailable");
  expect(editor()!.state.doc.toString()).toBe(raw);
  api.saveProjectDocument.mockRejectedValueOnce(
    Error("Файл изменился вне приложения"),
  );
  await screen.findByRole("button", { name: "Сохранить" });
  click("Сохранить");
  await screen.findByText("Файл изменился вне приложения");
  expect(editor()!.state.doc.toString()).toBe(raw);
  await screen.findByRole("button", { name: "Сохранить" });
  click("Сохранить");
  await waitFor(() =>
    expect(api.saveProjectDocument).toHaveBeenLastCalledWith(
      "p",
      { kind: "workflow", name: "draft" },
      raw,
      "missing",
    ),
  );
});
it("keeps pending reads and failed saves bound to their captured workflow", async () => {
  let finish!: (v: any) => void;
  api.readProjectDocument.mockImplementationOnce(
    () => new Promise((r) => (finish = r)),
  );
  await setup();
  click("Файл .goga/workflows/existing.yml");
  await create("another");
  replace("# another");
  await act(async () =>
    finish({
      text: raw,
      version: "original",
      exists: true,
      relativePath: workflow("existing").path,
    }),
  );
  expect(editor()!.state.doc.toString()).toBe("# another");
  let fail!: (e: Error) => void;
  api.saveProjectDocument.mockImplementationOnce(
    () => new Promise((_r, j) => (fail = j)),
  );
  click("Файл .goga/workflows/existing.yml");
  replace(raw + "# change");
  await screen.findByRole("button", { name: "Сохранить" });
  click("Сохранить");
  click("Файл .goga/workflows/another.yml");
  await act(async () => fail(Error("conflict")));
  expect(editor()!.state.doc.toString()).toBe("# another");
  click("Файл .goga/workflows/existing.yml");
  expect(screen.getByText("conflict")).toBeTruthy();
  expect(editor()!.state.doc.toString()).toBe(raw + "# change");
});
it("keys workflow by project, name and full relative path, distinct from config/tools", () => {
  const key = documentKey({
    scope: "project",
    projectId: "p",
    target: { kind: "workflow", name: "flow" },
  });
  expect(key).toContain(".goga/workflows/flow.yml");
  expect(key).not.toBe(
    documentKey({
      scope: "project",
      projectId: "q",
      target: { kind: "workflow", name: "flow" },
    }),
  );
  expect(key).not.toBe(
    documentKey({
      scope: "project",
      projectId: "p",
      target: { kind: "workflow", name: "other" },
    }),
  );
});
it("retains workflow state through an editor remount", async () => {
  const store = createSettingsDocuments();
  const node = <ProjectFlatDocuments project={project} kind="workflow" store={store} />;
  const first = render(node);
  await screen.findByRole("button", {
    name: "Файл .goga/workflows/existing.yml",
  });
  await create("retained");
  replace(raw);
  click("Создать рабочий процесс");
  changeName("typing");
  first.unmount();
  render(node);
  expect(editor()!.state.doc.toString()).toBe(raw);
  expect(
    (screen.getByLabelText("Имя рабочего процесса") as HTMLInputElement).value,
  ).toBe("typing");
});
it("refreshes launch discovery on return after a successful workflow save and rejects a stale preview", async () => {
  render(<App />);
  await openFirstProject();
  await openPrototypeLaunch();
  await screen.findByRole("checkbox", { name: /One/ });
  await waitFor(() =>
    expect(
      (screen.getByLabelText("Что нужно сделать?") as HTMLTextAreaElement)
        .value,
    ).toBe("task"),
  );
  let stale!: (v: any) => void;
  api.preview.mockImplementationOnce(() => new Promise((r) => (stale = r)));
  selectCatalog(screen.getByLabelText("Рабочий процесс"), "file:existing");
  await waitFor(() => expect(api.preview).toHaveBeenCalledTimes(2));
  await openSourceEditor();
  await create("new-flow");
  replace(raw);
  api.saveProjectDocument.mockRejectedValueOnce(Error("conflict"));
  await screen.findByRole("button", { name: "Сохранить" });
  click("Сохранить");
  await screen.findByText("conflict");
  expect(api.discover).toHaveBeenCalledTimes(1);
  const fresh = {
    ...(await api.discover.mock.results[0].value),
    workflows: ["existing", "new-flow"],
  };
  let discover!: (v: any) => void;
  api.discover.mockImplementationOnce(() => new Promise((r) => (discover = r)));
  await screen.findByRole("button", { name: "Сохранить" });
  click("Сохранить");
  await resumeAfterWorkflowSave(1);
  await act(async () =>
    stale({
      token: "stale",
      workflow: "old",
      profile: null,
      stages: [{ id: "old", title: "Obsolete" }],
    }),
  );
  expect((retainedExecutionButton() as HTMLButtonElement).disabled).toBe(true);
  expect(screen.queryByText("Obsolete")).toBeNull();
  await act(async () => discover(fresh));
  openCatalog(await screen.findByRole("combobox", { name: "Рабочий процесс" }));
  await screen.findByRole("option", { name: /new-flow/ });
  await waitFor(() => expect(screen.queryByText("проверяем…")).toBeNull());
  expect(
    screen.queryByRole("checkbox", { name: /Подтверждаю.*запуск/ }),
  ).toBeNull();
  expect(
    (screen.getByLabelText("Рабочий процесс") as HTMLButtonElement).value,
  ).toBe("file:existing");
  expect(api.readTopicTask).toHaveBeenCalledTimes(1);
  click("Запустить");
  await waitFor(() =>
    expect(api.launch).toHaveBeenCalledWith(
      expect.objectContaining({ previewToken: "fresh" }),
    ),
  );
});
it("can retry a failed workflow read without affecting a separate draft", async () => {
  api.readProjectDocument.mockRejectedValueOnce(Error("read denied"));
  await setup();
  click("Файл .goga/workflows/existing.yml");
  await screen.findByText("read denied");
  await create("safe");
  replace(raw);
  click("Файл .goga/workflows/existing.yml");
  click("Повторить загрузку");
  await waitFor(() => expect(editor()).not.toBeNull());
  click("Файл .goga/workflows/safe.yml");
  expect(editor()!.state.doc.toString()).toBe(raw);
});
it("never overwrites an opened existing draft removed externally and keeps it selectable", async () => {
  await setup();
  await reveal("existing");
  replace(raw + "# retained");
  api.listProjectWorkflows.mockResolvedValue([]);
  click("Обновить");
  await waitFor(() =>
    expect(api.listProjectWorkflows).toHaveBeenCalledTimes(2),
  );
  click("Создать рабочий процесс");
  changeName("EXISTING");
  click("Создать черновик");
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(editor()!.state.doc.toString()).toBe(raw + "# retained");
  changeName("existing");
  click("Создать черновик");
  expect(screen.getByRole("alert")).toBeTruthy();
  expect(editor()!.state.doc.toString()).toBe(raw + "# retained");
  changeName("another");
  click("Создать черновик");
  click("Файл .goga/workflows/existing.yml");
  expect(editor()!.state.doc.toString()).toBe(raw + "# retained");
});
it("compares actual catalog filenames for aliases and displays unsupported filenames without invented extensions", async () => {
  api.listProjectWorkflows.mockResolvedValue([
    {
      name: "Build.YML",
      path: ".goga/workflows/Build.YML",
      editable: false,
      reason: "Не .yml",
    },
    {
      name: "README.txt",
      path: ".goga/workflows/README.txt",
      editable: false,
      reason: "Не .yml",
    },
  ]);
  await setup();
  await screen.findByText("README.txt");
  expect(screen.queryByText("README.txt.yml")).toBeNull();
  click("Создать рабочий процесс");
  changeName("build");
  click("Создать черновик");
  expect(await screen.findByRole("alert")).toBeTruthy();
  expect(editor()).toBeNull();
});
it("selects and retains the exact workflow path when unsupported file shares its catalog name", async () => {
  api.listProjectWorkflows.mockResolvedValue([
    {
      name: "README.md",
      path: ".goga/workflows/README.md",
      editable: false,
      reason: "Не .yml",
    },
    workflow("README.md"),
  ]);
  await setup();
  const unsupported = await screen.findByRole("button", {
    name: "Файл .goga/workflows/README.md",
  });
  await reveal("README.md");
  expect(editor()!.state.doc.toString()).toBe(raw);
  expect(unsupported.getAttribute("aria-pressed")).toBe("false");
  expect(
    screen
      .getByRole("button", { name: "Файл .goga/workflows/README.md.yml" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  replace(raw + "# draft");
  api.listProjectWorkflows.mockResolvedValue([
    {
      name: "README.md",
      path: ".goga/workflows/README.md",
      editable: false,
      reason: "Не .yml",
    },
  ]);
  click("Обновить");
  await waitFor(() =>
    expect(api.listProjectWorkflows).toHaveBeenCalledTimes(2),
  );
  await create("another");
  click("Файл .goga/workflows/README.md.yml");
  expect(editor()!.state.doc.toString()).toBe(raw + "# draft");
  expect(
    screen
      .getByRole("button", { name: "Файл .goga/workflows/README.md" })
      .getAttribute("aria-pressed"),
  ).toBe("false");
});
it("keeps a loaded draft selectable when its exact file becomes unsupported, without enabling unsupported siblings", async () => {
  api.listProjectWorkflows.mockResolvedValue([workflow("README.md")]);
  await setup();
  await reveal("README.md");
  replace(raw + "# retained");
  const reason = "Файл больше не является текстовым";
  api.listProjectWorkflows.mockResolvedValue([
    {
      name: "README.md",
      path: ".goga/workflows/README.md",
      editable: false,
      reason,
    },
    { ...workflow("README.md"), editable: false, reason },
    workflow("blocked", false),
  ]);
  click("Обновить");
  await waitFor(() =>
    expect(api.listProjectWorkflows).toHaveBeenCalledTimes(2),
  );
  await create("other");
  const retained = screen.getByRole("button", {
    name: "Файл .goga/workflows/README.md.yml",
  }) as HTMLButtonElement;
  expect(retained.disabled).toBe(false);
  expect(
    (
      screen.getByRole("button", {
        name: "Файл .goga/workflows/README.md",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  expect(
    (
      screen.getByRole("button", {
        name: "Файл .goga/workflows/blocked.yml",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(true);
  fireEvent.click(retained);
  expect(editor()!.state.doc.toString()).toBe(raw + "# retained");
  expect(screen.getByText(/Черновик сохранён в памяти/).textContent).toContain(
    reason,
  );
  api.saveProjectDocument.mockRejectedValueOnce(Error("write denied"));
  await screen.findByRole("button", { name: "Сохранить" });
  click("Сохранить");
  await screen.findByText("write denied");
  click("Файл .goga/workflows/other.yml");
  click("Файл .goga/workflows/README.md.yml");
  expect(editor()!.state.doc.toString()).toBe(raw + "# retained");
  expect(screen.getByText("write denied")).toBeTruthy();
  expect(api.saveProjectDocument).toHaveBeenCalledWith(
    "p",
    { kind: "workflow", name: "README.md" },
    raw + "# retained",
    "v-README.md",
  );
});
it.each(["success", "failure"])(
  "ignores stale initial discovery %s after a workflow save refresh",
  async (outcome) => {
    const original = await api.discover();
    api.discover.mockClear();
    let finish!: (value: any) => void, fail!: (error: Error) => void;
    api.discover.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    );
    api.discover.mockResolvedValue({
      ...original,
      workflows: ["existing", "new-flow"],
    });
    render(<App />);
    await openFirstProject();
    await openPrototypeLaunch();
    await waitFor(() => expect(api.discover).toHaveBeenCalledTimes(1));
    await openSourceEditor();
    await create("new-flow");
    replace(raw);
    await screen.findByRole("button", { name: "Сохранить" });
    click("Сохранить");
    await resumeAfterWorkflowSave(1);
    openCatalog(
      await screen.findByRole("combobox", { name: "Рабочий процесс" }),
    );
    await screen.findByRole("option", { name: /new-flow/ });
    await act(async () => {
      if (outcome === "success") finish(original);
      else fail(Error("stale discovery failure"));
    });
    expect(screen.queryByRole("option", { name: /new-flow/ })).not.toBeNull();
    expect(screen.queryByText("stale discovery failure")).toBeNull();
    await waitFor(() =>
      expect(
        (screen.getByRole("button", { name: "Сбросить" }) as HTMLButtonElement)
          .disabled,
      ).toBe(false),
    );
  },
);
it("releases the discovery lock if refresh supersedes a pending initial discovery and fails", async () => {
  api.discover.mockImplementationOnce(() => new Promise(() => {}));
  api.discover.mockRejectedValue(Error("fresh catalog unavailable"));
  render(<App />);
  await openFirstProject();
  await openPrototypeLaunch();
  await waitFor(() => expect(api.discover).toHaveBeenCalledTimes(1));
  await openSourceEditor();
  await create("new-flow");
  await screen.findByRole("button", { name: "Сохранить" });
  click("Сохранить");
  await resumeAfterWorkflowSave(1);
  await screen.findByText("fresh catalog unavailable");
  click("Сбросить");
  await waitFor(() => expect(api.discover).toHaveBeenCalledTimes(3));
});
it("supersedes an older Reset discovery when workflow saving starts a refresh", async () => {
  const original = await api.discover();
  api.discover.mockClear();
  render(<App />);
  await openFirstProject();
  await openPrototypeLaunch();
  await screen.findByRole("checkbox", { name: /One/ });
  await waitFor(() =>
    expect(
      (screen.getByLabelText("Что нужно сделать?") as HTMLTextAreaElement)
        .value,
    ).toBe("task"),
  );
  let reset!: (value: any) => void, refresh!: (value: any) => void;
  api.discover.mockImplementationOnce(() => new Promise((r) => (reset = r)));
  click("Сбросить");
  await waitFor(() => expect(api.discover).toHaveBeenCalledTimes(2));
  await openSourceEditor();
  await create("new-flow");
  api.discover.mockImplementationOnce(() => new Promise((r) => (refresh = r)));
  await screen.findByRole("button", { name: "Сохранить" });
  click("Сохранить");
  await resumeAfterWorkflowSave(2);
  await act(async () => reset(original));
  expect(api.readTopicTask).toHaveBeenCalledTimes(1);
  fireEvent.click(retainedButton("Сбросить"));
  expect(api.discover).toHaveBeenCalledTimes(3);
  await act(async () =>
    refresh({ ...original, workflows: ["existing", "new-flow"] }),
  );
  openCatalog(await screen.findByRole("combobox", { name: "Рабочий процесс" }));
  await screen.findByRole("option", { name: /new-flow/ });
});

it("shows a readable external-save conflict without losing the workflow draft or its version", async () => {
  const store = createSettingsDocuments();
  const source = {
    scope: "project" as const,
    projectId: "p",
    target: { kind: "workflow" as const, name: "Plan" },
  };
  api.readProjectDocument.mockResolvedValueOnce({
    text: raw,
    version: "baseline",
    exists: true,
  });
  await store.open(source);
  const draft = raw + "# unsaved\r\n";
  store.edit(source, draft);
  const reason =
    "Конфликт сохранения: файл изменился после открытия. Файл не перезаписан. Обновите файл перед повторным сохранением.";
  api.saveProjectDocument.mockRejectedValueOnce(
    Error(
      `Error invoking remote method 'goga:save-project-document': Error: ${DOCUMENT_SAVE_CONFLICT_PREFIX}${reason}`,
    ),
  );
  expect(await store.save(source)).toBe(false);
  expect(store.get(source).text).toBe(draft);
  expect(store.get(source).document?.version).toBe("baseline");
  expect(store.get(source).error).toBe(
    reason + " Ваш черновик остался в редакторе.",
  );
  expect(store.get(source).busy).toBe(false);
  expect(api.saveProjectDocument).toHaveBeenCalledTimes(1);
});
