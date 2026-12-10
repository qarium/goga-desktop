import { selectCatalog } from "./helpers/select-catalog";
// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LaunchForm } from "../src/renderer/LaunchForm";
import { createDraftStore } from "../src/renderer/task-drafts";
const project = { id: "p", name: "Project", path: "/fixture/p" };
const data = {
  pipelines: [{ id: "build", name: "Build", description: "", project: true }],
  topics: ["main", "other"].map((branch) => ({
    branch,
    topic: branch,
    current: branch === "main",
    remote: false,
    todo: "",
    statuses: [],
  })),
  branches: ["main", "other"],
  currentBranch: "main",
  workflows: [],
  profiles: [],
};
const preview = {
  token: "token",
  stages: [{ id: "one", title: "One" }],
  workflow: null,
  profile: null,
};
let api: any;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  api = {
    discover: vi.fn(async () => data),
    preview: vi.fn(async () => preview),
    checkoutBranch: vi.fn(async () => "main"),
    readTopicTask: vi.fn(async () => ({
      text: "saved task",
      exists: true,
      version: "v1",
      path: "todo.md",
    })),
    launch: vi.fn(async () => ({ id: "run" })),
  };
  window.goga = api;
});
afterEach(cleanup);
it("launches a plain folder without exposing unavailable Git topic modes or a fake HEAD branch", async () => {
  api.discover.mockResolvedValue({
    ...data,
    repository: "missing",
    topics: [],
    branches: [],
    currentBranch: "",
  });
  api.checkoutBranch.mockResolvedValue("");
  await setup();
  expect(screen.getByRole("radio", { name: "Без топика" })).toHaveProperty(
    "checked",
    true,
  );
  for (const name of ["Существующий", "Создать новый"])
    expect(screen.getByRole("radio", { name })).toHaveProperty(
      "disabled",
      true,
    );
  expect(screen.getByText(/Git не инициализирован/)).toBeTruthy();
  expect(screen.queryByText(/HEAD без ветки|текущая ветка/)).toBeNull();
  expect(api.readTopicTask).not.toHaveBeenCalled();
  fireEvent.focus(window);
  await waitFor(() => expect(api.checkoutBranch).toHaveBeenCalled());
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    topic: { mode: "none" },
    task: "",
    expectedBranch: "",
    confirmBranchSwitch: false,
  });
});

it.each(["existing", "new"] as const)(
  "uses no-topic for a plain folder without deleting the remembered %s topic draft",
  async (mode) => {
    api.discover.mockResolvedValue({
      ...data,
      repository: "missing",
      topics: [],
      branches: [],
      currentBranch: "",
    });
    api.checkoutBranch.mockResolvedValue("");
    const store = createDraftStore();
    const remembered = {
      mode,
      branch: "other",
      topic: "other",
      name: "next",
      baseRef: "main",
      profile: "",
    };
    store.forms.set(project.id, remembered);
    const task = {
      text: "keep topic text",
      status: "ready" as const,
      error: "",
    };
    const taskKey = JSON.stringify([
      project.id,
      mode,
      mode === "new" ? "draft" : "other",
      mode === "new" ? "" : "other",
    ]);
    store.tasks.set(taskKey, task);
    render(
      <LaunchForm
        project={project}
        draftStore={store}
        onCancel={() => {}}
        onLaunched={() => {}}
      />,
    );
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Запустить" })).toHaveProperty(
        "disabled",
        false,
      ),
    );
    expect(screen.getByRole("radio", { name: "Без топика" })).toHaveProperty(
      "checked",
      true,
    );
    expect(store.forms.get(project.id)).toBe(remembered);
    expect(api.readTopicTask).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Запустить" })).toHaveProperty(
        "disabled",
        false,
      ),
    );
    expect(api.launch.mock.calls[0][0].topic).toEqual({ mode: "none" });
    expect(store.forms.get(project.id)).toBe(remembered);
    expect(store.tasks.get(taskKey)).toBe(task);
  },
);
async function setup(
  onLaunched: (run: any, stale?: boolean) => void = () => {},
) {
  const store = createDraftStore();
  const view = render(
    <LaunchForm
      project={project}
      draftStore={store}
      onCancel={() => {}}
      onLaunched={onLaunched}
    />,
  );
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Запустить" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  return { store, view };
}
it("shares a primary catalog hint only with its two initial display reads", async () => {
  const formReadId = "00000000-0000-4000-8000-000000000001";
  api.discover.mockResolvedValue({ ...data, formReadId });
  await setup();
  expect(api.preview.mock.calls[0][0]).toMatchObject({ formReadId });
  expect(api.readTopicTask).toHaveBeenCalledExactlyOnceWith({
    projectId: project.id,
    branch: "main",
    topic: "main",
    formReadId,
  });
  expect(api.discover).toHaveBeenCalledExactlyOnceWith(project.id, {
    forLaunchForm: true,
  });
  fireEvent.click(screen.getByRole("checkbox", { name: /One/ }));
  await waitFor(() => expect(api.preview).toHaveBeenCalledTimes(2));
  expect(api.preview.mock.calls[1][0]).not.toHaveProperty("formReadId");
  await chooseOther();
  await waitFor(() => expect(api.readTopicTask).toHaveBeenCalledTimes(2));
  expect(api.readTopicTask.mock.calls[1][0]).not.toHaveProperty("formReadId");
});
const chooseOther = async () => {
  fireEvent.click(screen.getByRole("radio", { name: "Существующий" }));
  fireEvent.click(
    await screen.findByRole("combobox", { name: "Топик проекта" }),
  );
  fireEvent.click(screen.getByRole("option", { name: /other/ }));
};
async function newBranch() {
  fireEvent.click(screen.getByRole("radio", { name: "Создать новый" }));
  fireEvent.change(screen.getByLabelText("Имя нового топика"), {
    target: { value: "feature/exact" },
  });
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Запустить" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
}
async function update() {
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Варианты запуска" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Варианты запуска" }));
  fireEvent.click(
    await screen.findByRole("menuitem", {
      name: /запустить с обновлением образа/i,
    }),
  );
}
it("current branch launches ordinarily without checkbox or modal; update is one-shot and not clean", async () => {
  api.launch.mockRejectedValue(new Error("controlled launch failure"));
  await setup();
  expect(
    screen.queryByRole("checkbox", { name: /Подтверждаю.*запуск/ }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(api.launch).toHaveBeenCalledTimes(1));
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    update: false,
    clean: false,
    confirmBranchSwitch: false,
  });
  expect(screen.queryByRole("dialog")).toBeNull();
  await update();
  await waitFor(() => expect(api.launch).toHaveBeenCalledTimes(2));
  expect(api.launch.mock.calls[1][0]).toMatchObject({
    update: true,
    clean: false,
  });
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Запустить" })
        .hasAttribute("disabled"),
    ).toBe(false),
  );
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(api.launch).toHaveBeenCalledTimes(3));
  expect(api.launch.mock.calls[2][0].update).toBe(false);
  expect(api.preview.mock.calls.every(([r]: any[]) => !("update" in r))).toBe(
    true,
  );
});
it("arrow only opens a keyboard menu, Escape returns focus without launch", async () => {
  await setup();
  const arrow = screen.getByRole("button", { name: "Варианты запуска" });
  arrow.focus();
  await userEvent.keyboard("{ArrowDown}");
  expect(await screen.findByRole("menuitem")).toBe(document.activeElement);
  expect(api.launch).not.toHaveBeenCalled();
  await userEvent.keyboard("{Escape}");
  expect(screen.queryByRole("menu")).toBeNull();
  expect(document.activeElement).toBe(arrow);
});
it("new branch consent shows exact branch/base and update, cancel has no side effects", async () => {
  await setup();
  await newBranch();
  await update();
  const dialog = await screen.findByRole("dialog", {
    name: "Создать топик в отдельной копии и запустить?",
  });
  expect(dialog.textContent).toContain("feature/exact");
  expect(dialog.textContent).toContain("main");
  expect(dialog.textContent).toMatch(/обновит образ/);
  expect(screen.getByRole("button", { name: "Отмена" })).toBe(
    document.activeElement,
  );
  expect(api.launch).not.toHaveBeenCalled();
  expect(api.checkoutBranch).not.toHaveBeenCalled();
  fireEvent(dialog, new Event("cancel", { cancelable: true }));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.launch).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Имя нового топика")).toHaveProperty(
    "value",
    "feature/exact",
  );
});
it("other branch dirty task waits for consent and sends exact immutable task/update once", async () => {
  await setup();
  await chooseOther();
  const task = await screen.findByRole("textbox", {
    name: "Что нужно сделать?",
  });
  await waitFor(() => expect(task).toHaveProperty("value", "saved task"));
  fireEvent.change(task, { target: { value: "dirty task" } });
  await update();
  const dialog = await screen.findByRole("dialog");
  expect(dialog.textContent).toMatch(/Переключиться.*other/);
  expect(dialog.textContent).toMatch(/сохранен|сохранён/);
  expect(api.launch).not.toHaveBeenCalled();
  const yes = screen.getByRole("button", { name: "Переключиться и запустить" });
  fireEvent.click(yes);
  fireEvent.click(yes);
  await waitFor(() => expect(api.launch).toHaveBeenCalledTimes(1));
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    topic: { mode: "existing", branch: "other", topic: "other" },
    task: "dirty task",
    taskVersion: "v1",
    update: true,
    confirmBranchSwitch: true,
  });
});
it("stale modal cannot be revived after task edit and reverting text", async () => {
  await setup();
  // Hold the selected topic's document. A launch click while it is loading
  // is ignored, and the previous topic's ready button is not a readiness signal.
  const otherTask = {
    text: "task from other", exists: true, version: "v2", path: "todo.md",
  };
  let resolveTask!: (doc: typeof otherTask) => void;
  api.readTopicTask.mockReturnValueOnce(
    new Promise<typeof otherTask>((resolve) => { resolveTask = resolve; }),
  );
  const previousLaunch = screen.getByRole("button", { name: "Запустить" });
  await chooseOther();
  expect(api.readTopicTask).toHaveBeenLastCalledWith(
    expect.objectContaining({ branch: "other", topic: "other" }),
  );
  expect(previousLaunch).toHaveProperty("disabled", true);
  fireEvent.click(previousLaunch);
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => resolveTask(otherTask));
  const task = screen.getByRole("textbox", { name: "Что нужно сделать?" });
  expect(task).toHaveProperty("value", otherTask.text);
  const launch = screen.getByRole("button", { name: "Запустить" });
  expect(launch).toHaveProperty("disabled", false);
  fireEvent.click(launch);
  const old = await screen.findByRole("button", {
    name: "Переключиться и запустить",
  });
  fireEvent.change(task, { target: { value: "changed" } });
  fireEvent.change(task, { target: { value: otherTask.text } });
  fireEvent.click(old);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.launch).not.toHaveBeenCalled();
});
it("accepted launch survives a settings/preview refresh and replaces only its source draft", async () => {
  const launched = vi.fn();
  const { view, store } = await setup(launched);
  let resolve!: (branch: string) => void;
  api.checkoutBranch.mockImplementationOnce(
    () =>
      new Promise<string>((done) => {
        resolve = done;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  api.preview.mockResolvedValue({
    ...preview,
    token: "presentation-only-refresh",
  });
  view.rerender(
    <LaunchForm
      project={project}
      draftStore={store}
      settingsRevision="changed"
      onCancel={() => {}}
      onLaunched={launched}
    />,
  );
  await waitFor(() => expect(api.preview.mock.calls.length).toBeGreaterThan(1));
  await act(async () => resolve("main"));
  await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    projectId: project.id,
    pipeline: "build",
    previewToken: "token",
  });
  expect(launched).toHaveBeenCalledWith({ id: "run" }, false);
  expect(store.forms.has(project.id)).toBe(false);
});
it("accepted launch delegates changed UI blocked state to Host rather than silently revoking intent", async () => {
  const launched = vi.fn();
  const { view, store } = await setup(launched);
  let resolve!: (branch: string) => void;
  api.checkoutBranch.mockImplementationOnce(
    () =>
      new Promise<string>((done) => {
        resolve = done;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  view.rerender(
    <LaunchForm
      project={project}
      draftStore={store}
      blocked="Состояние запуска проверяется хостом"
      onCancel={() => {}}
      onLaunched={launched}
    />,
  );
  await act(async () => resolve("main"));
  await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
  expect(launched).toHaveBeenCalledWith({ id: "run" }, false);
});
it("an accepted launch reports its Host error after a settings presentation refresh", async () => {
  const { view, store } = await setup();
  let resolve!: (branch: string) => void;
  api.checkoutBranch.mockImplementationOnce(
    () =>
      new Promise<string>((done) => {
        resolve = done;
      }),
  );
  api.launch.mockRejectedValueOnce(
    Error(
      "Error invoking remote method 'goga:launch': Error: Actual selected command failed",
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  view.rerender(
    <LaunchForm
      project={project}
      draftStore={store}
      settingsRevision="changed"
      onCancel={() => {}}
      onLaunched={() => {}}
    />,
  );
  await waitFor(() => expect(api.preview.mock.calls.length).toBeGreaterThan(1));
  await act(async () => resolve("main"));
  await screen.findByText("Actual selected command failed");
  expect(store.forms.has(project.id)).toBe(true);
});
it.each(["checkout", "launch"] as const)(
  "accepted intent completes and registers its exact result after unmount during %s",
  async (phase) => {
    const launched = vi.fn();
    const { view } = await setup(launched);
    let resolve!: (value: any) => void;
    if (phase === "checkout")
      api.checkoutBranch.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
    else
      api.launch.mockImplementationOnce(
        () =>
          new Promise((done) => {
            resolve = done;
          }),
      );
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    await waitFor(() => expect(resolve).toBeTypeOf("function"));
    view.unmount();
    await act(async () =>
      resolve(phase === "checkout" ? "main" : { id: "run" }),
    );
    await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
    expect(launched).toHaveBeenCalledWith({ id: "run" }, true);
  },
);
it("passes the selected existing catalog labels as display-only launch metadata", async () => {
  api.discover.mockResolvedValue({
    ...data,
    pipelines: [
      {
        ...data.pipelines[0],
        name: "Редактор $(not-a-command)",
        description: "Человекочитаемое описание",
      },
    ],
  });
  await setup();
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    pipeline: "build",
    pipelineName: "Редактор $(not-a-command)",
    pipelineDescription: "Человекочитаемое описание",
  });
});

it("explains an invalid new topic name without submitting or blocking a corrected name", async () => {
  await setup();
  fireEvent.click(screen.getByRole("radio", { name: "Создать новый" }));
  const field = screen.getByLabelText<HTMLInputElement>("Имя нового топика");
  expect(field.hasAttribute("aria-invalid")).toBe(false);
  fireEvent.change(field, { target: { value: "feature/bad..name" } });
  expect(field.getAttribute("aria-invalid")).toBe("true");
  const error = document.getElementById(field.getAttribute("aria-describedby")!);
  expect(error?.textContent?.trim()).toBeTruthy();
  const launch = screen.getByRole("button", { name: "Запустить" });
  expect(launch).toHaveProperty("disabled", true);
  fireEvent.click(launch);
  expect(api.launch).not.toHaveBeenCalled();
  fireEvent.change(field, { target: { value: "feature/release-1.2" } });
  expect(field.hasAttribute("aria-invalid")).toBe(false);
  await waitFor(() => expect(launch).toHaveProperty("disabled", false));
});

it("replaces spaces in a pasted new topic name without moving the caret or changing task text", async () => {
  const user = userEvent.setup();
  await setup();
  await newBranch();
  const field = screen.getByLabelText<HTMLInputElement>("Имя нового топика");
  await user.click(field);
  field.setSelectionRange(8, 8); // feature/|exact
  await user.paste("add new ");
  expect(field.value).toBe("feature/add-new-exact");
  expect(field.selectionStart).toBe("feature/add-new-".length);

  fireEvent.change(screen.getByLabelText("Что нужно сделать?"), {
    target: { value: "write new tests" },
  });
  await user.click(screen.getByRole("button", { name: "Запустить" }));
  await user.click(await screen.findByRole("button", { name: "Создать и запустить" }));
  await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    topic: { mode: "new", name: "feature/add-new-exact" },
    task: "write new tests",
  });
});

it("new branch approval captures base, task and ordinary mode only once", async () => {
  await setup();
  await newBranch();
  selectCatalog(screen.getByLabelText("Исходная ветка"), "other");
  fireEvent.change(screen.getByLabelText("Что нужно сделать?"), {
    target: { value: "new task" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  expect(api.checkoutBranch).not.toHaveBeenCalled();
  const yes = await screen.findByRole("button", {
    name: "Создать и запустить",
  });
  fireEvent.click(yes);
  fireEvent.click(yes);
  await waitFor(() => expect(api.launch).toHaveBeenCalledTimes(1));
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    topic: { mode: "new", name: "feature/exact", baseRef: "other" },
    task: "new task",
    update: false,
    confirmBranchSwitch: true,
  });
});
it("cancel discards update intent and preserves dirty task and clean selection", async () => {
  await setup();
  await chooseOther();
  await waitFor(() =>
    expect(screen.getByLabelText("Что нужно сделать?")).toHaveProperty(
      "value",
      "saved task",
    ),
  );
  fireEvent.change(screen.getByLabelText("Что нужно сделать?"), {
    target: { value: "dirty task" },
  });
  fireEvent.click(screen.getByLabelText("Начать с чистого состояния"));
  expect(
    screen.getByRole("button", { name: "Сохранить и запустить" }),
  ).toBeTruthy();
  await update();
  expect(screen.getByRole("dialog").textContent).toContain("сохранена");
  fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
  expect(api.checkoutBranch).not.toHaveBeenCalled();
  expect(api.launch).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Что нужно сделать?")).toHaveProperty(
    "value",
    "dirty task",
  );
  expect(screen.getByLabelText("Начать с чистого состояния")).toHaveProperty(
    "checked",
    true,
  );
  fireEvent.click(
    screen.getByRole("button", { name: "Сохранить и запустить" }),
  );
  expect(screen.getByRole("dialog").textContent).not.toContain("обновит образ");
  fireEvent.click(
    screen.getByRole("button", { name: "Переключиться и запустить" }),
  );
  await waitFor(() => expect(api.launch).toHaveBeenCalledTimes(1));
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    update: false,
    clean: true,
    task: "dirty task",
  });
});
it("menu supports Enter/Space activation, Tab and outside dismissal", async () => {
  await setup();
  await newBranch();
  const arrow = screen.getByRole("button", { name: "Варианты запуска" });
  arrow.focus();
  await userEvent.keyboard("{Enter}");
  expect(await screen.findByRole("menuitem")).toBe(document.activeElement);
  await userEvent.keyboard("{Tab}");
  expect(screen.queryByRole("menu")).toBeNull();
  arrow.focus();
  await userEvent.keyboard(" ");
  expect(await screen.findByRole("menuitem")).toBe(document.activeElement);
  fireEvent.pointerDown(document.body);
  expect(screen.queryByRole("menu")).toBeNull();
  arrow.focus();
  await userEvent.keyboard("{Enter}{Enter}");
  expect(await screen.findByRole("dialog")).toBeTruthy();
  expect(api.launch).not.toHaveBeenCalled();
});
it.each(["clean", "branch", "settings", "suspended"])(
  "stale %s consent never survives A→B→A",
  async (kind) => {
    const { view, store } = await setup();
    await newBranch();
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    const old = await screen.findByRole("button", {
      name: "Создать и запустить",
    });
    if (kind === "clean") {
      fireEvent.click(screen.getByLabelText("Начать с чистого состояния"));
      fireEvent.click(screen.getByLabelText("Начать с чистого состояния"));
    }
    if (kind === "branch") {
      selectCatalog(screen.getByLabelText("Исходная ветка"), "other");
      selectCatalog(screen.getByLabelText("Исходная ветка"), "HEAD");
    }
    if (kind === "settings")
      for (const revision of ["new", undefined])
        view.rerender(
          <LaunchForm
            project={project}
            draftStore={store}
            settingsRevision={revision}
            onCancel={() => {}}
            onLaunched={() => {}}
          />,
        );
    if (kind === "suspended")
      for (const suspended of [true, false])
        view.rerender(
          <LaunchForm
            project={project}
            draftStore={store}
            suspended={suspended}
            onCancel={() => {}}
            onLaunched={() => {}}
          />,
        );
    fireEvent.click(old);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(api.launch).not.toHaveBeenCalled();
    expect(api.checkoutBranch).not.toHaveBeenCalled();
  },
);

it.each([
  { id: "bugfix", name: "bugfix", project: false },
  { id: "development", name: "Разработка из YAML", project: true },
  { id: "patch", name: "", project: false },
])(
  "pipeline label uses only id for $id regardless of YAML name",
  async (pipeline) => {
    api.discover.mockResolvedValue({
      ...data,
      pipelines: [
        data.pipelines[0],
        { ...pipeline, description: "Description remains unchanged" },
      ],
    });
    await setup();
    const select = screen.getByRole("combobox", {
      name: "Конвейер",
    }) as HTMLButtonElement;
    fireEvent.click(select);
    const option = screen
      .getAllByRole("option")
      .find((option) => (option as HTMLButtonElement).value === pipeline.id)!;
    expect(option.textContent).toBe(
      pipeline.id + (pipeline.project ? " · проектный" : ""),
    );
    fireEvent.click(option);
    await waitFor(() =>
      expect(api.preview).toHaveBeenLastCalledWith(
        expect.objectContaining({ pipeline: pipeline.id }),
      ),
    );
    expect(select.value).toBe(pipeline.id);
    expect(screen.getByText("Description remains unchanged")).toBeTruthy();
    await waitFor(() =>
      expect(
        screen
          .getByRole("button", { name: "Запустить" })
          .hasAttribute("disabled"),
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    await waitFor(() => expect(api.launch).toHaveBeenCalledTimes(1));
    expect(api.launch.mock.calls[0][0].pipeline).toBe(pipeline.id);
  },
);

it("primary launch defaults to no topic without reading or saving a topic task", async () => {
  api.discover.mockResolvedValue({ ...data, topics: [] });
  await setup();
  expect(screen.getByRole("radio", { name: "Без топика" })).toHaveProperty(
    "checked",
    true,
  );
  expect(screen.queryByRole("combobox", { name: "Топик проекта" })).toBeNull();
  expect(
    screen.queryByRole("textbox", { name: "Что нужно сделать?" }),
  ).toBeNull();
  expect(api.readTopicTask).not.toHaveBeenCalled();
  expect(screen.getByText(/Исходный проект.*main/)).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    topic: { mode: "none" },
    task: "",
    expectedBranch: "main",
    confirmBranchSwitch: false,
    confirmEmptyTask: false,
    clean: false,
    update: false,
  });
  expect(api.launch.mock.calls[0][0]).not.toHaveProperty("taskVersion");
  expect(screen.queryByRole("dialog")).toBeNull();
});

it("no-topic mode preserves an explicit topic draft, resets without reading tasks and supports update", async () => {
  const { store } = await setup();
  fireEvent.click(screen.getByRole("radio", { name: "Существующий" }));
  const task = await screen.findByRole("textbox", {
    name: "Что нужно сделать?",
  });
  await waitFor(() => expect(task).toHaveProperty("value", "saved task"));
  fireEvent.change(task, { target: { value: "keep this draft" } });
  fireEvent.click(screen.getByRole("radio", { name: "Без топика" }));
  const reads = api.readTopicTask.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Сбросить" }));
  await waitFor(() => expect(api.preview.mock.calls.length).toBeGreaterThan(1));
  expect(api.readTopicTask).toHaveBeenCalledTimes(reads);
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(
    [...store.tasks.values()].some((draft) => draft.text === "keep this draft"),
  ).toBe(true);
  fireEvent.click(screen.getByRole("radio", { name: "Существующий" }));
  expect(
    await screen.findByRole("textbox", { name: "Что нужно сделать?" }),
  ).toHaveProperty("value", "keep this draft");
  fireEvent.click(screen.getByRole("radio", { name: "Без топика" }));
  await update();
  await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    topic: { mode: "none" },
    task: "",
    update: true,
  });
});

it("owned clone cannot select no-topic launch or lose its scoped owner", async () => {
  const owner = {
    projectId: project.id,
    year: "2026",
    topic: "main",
    branch: "main",
    contextId: "ctx-" + "a".repeat(64),
    revision: "00000000-0000-4000-8000-000000000001",
  };
  render(
    <LaunchForm
      project={project}
      owner={owner}
      onCancel={() => {}}
      onLaunched={() => {}}
    />,
  );
  await waitFor(() =>
    expect(screen.getByRole("button", { name: "Запустить" })).toHaveProperty(
      "disabled",
      false,
    ),
  );
  expect(screen.queryByRole("radio", { name: "Без топика" })).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    context: owner,
    topic: { mode: "existing", branch: owner.branch, topic: owner.topic },
    task: "saved task",
  });
  expect(api.launch.mock.calls[0][0]).not.toHaveProperty("taskVersion");
});

it.each(["preview-first", "task-first"])(
  "initial preparation joins preview and selected topic task before showing the form (%s)",
  async (order) => {
    let resolvePreview!: (value: typeof preview) => void;
    let resolveTask!: (value: any) => void;
    api.preview.mockReturnValue(
      new Promise((resolve) => {
        resolvePreview = resolve;
      }),
    );
    api.readTopicTask.mockReturnValue(
      new Promise((resolve) => {
        resolveTask = resolve;
      }),
    );
    render(
      <LaunchForm
        project={project}
        onCancel={() => {}}
        onLaunched={() => {}}
      />,
    );
    await waitFor(() => {
      expect(api.preview).toHaveBeenCalledOnce();
      expect(api.readTopicTask).toHaveBeenCalledOnce();
    });
    const task = {
      text: "prepared whole task\nsecond line",
      exists: true,
      version: "prepared-version",
      path: "todo.md",
    };
    await act(async () =>
      order === "preview-first" ? resolvePreview(preview) : resolveTask(task),
    );
    expect(document.querySelector(".loading-state")).not.toBeNull();
    expect(screen.queryByRole("radio", { name: "Без топика" })).toBeNull();
    await act(async () =>
      order === "preview-first" ? resolveTask(task) : resolvePreview(preview),
    );
    const existing = await screen.findByRole("radio", { name: "Существующий" });
    expect(screen.getByRole("radio", { name: "Без топика" })).toHaveProperty(
      "checked",
      true,
    );
    expect(document.querySelector(".loading-state")).toBeNull();
    for (let attempt = 0; attempt < 2; attempt++) {
      fireEvent.click(existing);
      // Assert synchronously: no additional hidden/loading render on the click.
      expect(document.querySelector(".loading-state")).toBeNull();
      expect(
        screen.getByRole("textbox", { name: "Что нужно сделать?" }),
      ).toHaveProperty("value", task.text);
      expect(screen.getByRole("button", { name: "Запустить" })).toHaveProperty(
        "disabled",
        false,
      );
      expect(api.readTopicTask).toHaveBeenCalledOnce();
      if (!attempt)
        fireEvent.click(screen.getByRole("radio", { name: "Без топика" }));
    }
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
    expect(api.launch.mock.calls[0][0]).toMatchObject({
      topic: { mode: "existing", branch: "main", topic: "main" },
      task: task.text,
    });
    expect(api.launch.mock.calls[0][0]).not.toHaveProperty("taskVersion");
  },
);

it("prepared topic text is neither submitted nor cleared by a no-topic launch", async () => {
  const { store } = await setup();
  expect(api.readTopicTask).toHaveBeenCalledOnce();
  expect(api.readTopicTask).toHaveBeenCalledWith({
    projectId: project.id,
    branch: "main",
    topic: "main",
  });
  expect(
    [...store.tasks.values()].some(
      (draft) => draft.document?.text === "saved task",
    ),
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(api.launch).toHaveBeenCalledOnce());
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    topic: { mode: "none" },
    task: "",
    confirmEmptyTask: false,
  });
  expect(api.launch.mock.calls[0][0]).not.toHaveProperty("taskVersion");
  expect(
    [...store.tasks.values()].some(
      (draft) => draft.document?.text === "saved task",
    ),
  ).toBe(true);
});

it("failed optional task preparation ends loading but cannot admit an existing-topic launch until retry", async () => {
  api.readTopicTask.mockRejectedValueOnce(Error("Task unavailable"));
  await setup();
  expect(api.readTopicTask).toHaveBeenCalledOnce();
  expect(document.querySelector(".loading-state")).toBeNull();
  expect(screen.getByRole("button", { name: "Запустить" })).toHaveProperty(
    "disabled",
    false,
  );
  fireEvent.click(screen.getByRole("radio", { name: "Существующий" }));
  expect(await screen.findByRole("alert")).toHaveProperty(
    "textContent",
    "Task unavailable",
  );
  expect(document.querySelector(".loading-state")).toBeNull();
  expect(screen.getByRole("button", { name: "Запустить" })).toHaveProperty(
    "disabled",
    true,
  );
  expect(api.launch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Повторить загрузку" }));
  expect(await screen.findByDisplayValue("saved task")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Запустить" })).toHaveProperty(
    "disabled",
    false,
  );
  expect(api.readTopicTask).toHaveBeenCalledTimes(2);
});
