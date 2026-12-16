// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TopicCard, type TopicCardContext } from "../src/renderer/TopicCard";
import { TopicsWorkspace } from "../src/renderer/TopicsWorkspace";
import { createTopicsStore, topicDraftKey } from "../src/renderer/topics-model";
import type { TopicBoardSnapshot, TopicDetails } from "../src/shared/topics";
const project = { id: "p", name: "Fixture", path: "/fixture" };
const target = { topic: "feature-a", branch: "feature/a", remote: false };
const board: TopicBoardSnapshot = {
  projectId: "p",
  year: "2026",
  revision: "r1",
  currentBranch: target.branch,
  currentTopic: target,
  baseRef: "main",
  branches: ["main", target.branch],
  dirty: false,
  active: false,
  entries: [],
  records: [],
  remoteEntries: [],
  remoteRecords: [],
};
const details: TopicDetails = {
  projectId: "p",
  year: "2026",
  target,
  text: "Saved task",
  exists: true,
  version: "v1",
  editable: true,
};
function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: Error) => void;
  const promise = new Promise<T>((ok, fail) => {
    resolve = ok;
    reject = fail;
  });
  return { promise, resolve, reject };
}
let boardRead: ReturnType<typeof deferred<TopicBoardSnapshot>>;
let taskRead: ReturnType<typeof deferred<TopicDetails>>;
let api: any;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  boardRead = deferred();
  taskRead = deferred();
  api = {
    readTopicBoard: vi.fn(() => boardRead.promise),
    readTopicDetails: vi.fn(() => taskRead.promise),
    prepareTopicOperation: vi.fn(),
    executeTopicOperation: vi.fn(),
  };
  api.readTopicTable = api.readTopicBoard;
  api.readTopicOverview = api.readTopicDetails;
  window.goga = api;
});
afterEach(cleanup);
function mount(
  context: TopicCardContext = { kind: "current" },
  store = createTopicsStore(),
) {
  const onClose = vi.fn();
  return {
    ...render(
      <TopicCard
        project={project}
        year="2026"
        target={target}
        board={board}
        store={store}
        context={context}
        onClose={onClose}
        onChanged={vi.fn()}
        onPrepare={vi.fn()}
      />,
    ),
    onClose,
    store,
  };
}
it.each(["board", "task"])(
  "keeps task loading and inactive transfer until both reads finish (%s first)",
  async (first) => {
    mount();
    expect(
      screen
        .getByRole("status", { name: "Загружаем топик…" })
        .closest("[role=status]")
        ?.getAttribute("aria-busy"),
    ).toBe("true");
    expect(
      screen
        .getAllByRole("button")
        .map((b) => b.getAttribute("aria-label") || b.textContent),
    ).toEqual(["Закрыть карточку", "Синхронизировать", "Применить в базу…"]);
    for (const name of ["Синхронизировать", "Применить в базу…"]) {
      expect(
        (screen.getByRole("button", { name }) as HTMLButtonElement).disabled,
      ).toBe(true);
    }
    expect(screen.queryByRole("heading", { name: "Задача" })).toBeNull();
    expect(screen.queryByRole("textbox", { name: "Базовая ветка" })).toBeNull();
    await act(async () => {
      if (first === "board") boardRead.resolve(board);
      else taskRead.resolve(details);
    });
    expect(
      screen
        .getByRole("status", { name: "Загружаем топик…" })
        .closest("[role=status]")
        ?.getAttribute("aria-busy"),
    ).toBe("true");
    expect(screen.queryByRole("textbox", { name: "Задача топика" })).toBeNull();
    await act(async () => {
      if (first === "board") taskRead.resolve(details);
      else boardRead.resolve(board);
    });
    expect(
      screen.queryByRole("status", { name: "Загружаем топик…" }),
    ).toBeNull();
    expect(
      (
        screen.getByRole("textbox", {
          name: "Задача топика",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("Saved task");
    expect(screen.getByLabelText("Базовая ветка")).toBeTruthy();
    expect(api.prepareTopicOperation).not.toHaveBeenCalled();
  },
);
it("shows an error instead of partial content; retry keeps the existing unsaved draft", async () => {
  const store = createTopicsStore(),
    key = topicDraftKey(project.id, "2026", target);
  store.tasks.set(key, {
    text: "Keep unsaved work",
    original: "Saved task",
    version: "v1",
  });
  mount({ kind: "topic" }, store);
  await act(async () => {
    taskRead.reject(new Error("Test read failed"));
    boardRead.resolve(board);
  });
  expect(screen.getByRole("alert").textContent).toContain("Test read failed");
  expect(screen.queryByRole("status", { name: "Загружаем топик…" })).toBeNull();
  expect(screen.queryByRole("textbox", { name: "Задача топика" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Опубликовать…" })).toBeNull();
  expect(store.tasks.get(key)?.text).toBe("Keep unsaved work");
  const next = deferred<TopicDetails>();
  api.readTopicDetails.mockImplementationOnce(() => next.promise);
  fireEvent.click(screen.getByRole("button", { name: "Повторить загрузку" }));
  expect(
    screen
      .getByRole("status", { name: "Загружаем топик…" })
      .closest("[role=status]")
      ?.getAttribute("aria-busy"),
  ).toBe("true");
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () =>
    next.resolve({ ...details, text: "Externally changed", version: "v2" }),
  );
  expect(
    (
      screen.getByRole("textbox", {
        name: "Задача топика",
      }) as HTMLTextAreaElement
    ).value,
  ).toBe("Keep unsaved work");
  expect(screen.getByText(/Сохранённая задача изменилась/)).toBeTruthy();
  expect(api.prepareTopicOperation).not.toHaveBeenCalled();
});
it("can close during loading and ignores results after unmount", async () => {
  const card = mount();
  const close = screen.getByRole("button", {
    name: "Закрыть карточку",
  }) as HTMLButtonElement;
  expect(close.disabled).toBe(false);
  fireEvent.click(close);
  expect(card.onClose).toHaveBeenCalledOnce();
  card.unmount();
  await act(async () => {
    boardRead.resolve(board);
    taskRead.resolve(details);
  });
  expect(card.store.tasks.size).toBe(0);
  expect(api.executeTopicOperation).not.toHaveBeenCalled();
});
it("does not load historical snapshots or new-topic preparation", () => {
  const first = mount({
    kind: "run",
    run: {
      taskSnapshot: {
        text: "Historical snapshot",
        year: "2026",
        topic: target.topic,
        branch: target.branch,
      },
    } as any,
  });
  expect(screen.getByText("Historical snapshot")).toBeTruthy();
  expect(screen.queryByRole("status", { name: "Загружаем топик…" })).toBeNull();
  expect(
    screen.queryByRole("region", { name: "Перенос изменений" }),
  ).toBeNull();
  first.unmount();
  mount({ kind: "preparation", newTopic: true, text: "New preparation" });
  expect(screen.getByText("New preparation")).toBeTruthy();
  expect(screen.queryByRole("status", { name: "Загружаем топик…" })).toBeNull();
  expect(api.readTopicBoard).not.toHaveBeenCalled();
  expect(api.readTopicDetails).not.toHaveBeenCalled();
});
it("lists the default Board first and preserves an explicit Table choice on reopen", async () => {
  const user = userEvent.setup();
  const props = {
    project: { ...project, id: "view-order" },
    store: createTopicsStore(),
    onOpenTopic: vi.fn(),
    onChanged: vi.fn(),
  };
  const first = render(<TopicsWorkspace {...props} />);
  await act(async () => boardRead.resolve({ ...board, projectId: props.project.id }));
  const group = () => within(screen.getByRole("group", { name: "Вид топиков" }));
  const [boardButton, tableButton] = group().getAllByRole("button");
  expect([boardButton.textContent, tableButton.textContent]).toEqual([
    "Доска",
    "Таблица",
  ]);
  expect(boardButton.getAttribute("aria-pressed")).toBe("true");
  boardButton.focus();
  await user.tab();
  expect(document.activeElement).toBe(tableButton);
  await user.keyboard("{Enter}");
  expect(tableButton.getAttribute("aria-pressed")).toBe("true");

  first.unmount();
  render(<TopicsWorkspace {...props} />);
  expect(
    await group().findByRole("button", { name: "Таблица", pressed: true }),
  ).toBeTruthy();
  await user.click(group().getByRole("button", { name: "Доска" }));
  expect(group().getByRole("button", { name: "Доска", pressed: true })).toBeTruthy();
});
it("places Create last beside Add column, after filters, while Refresh and Clear stay by the view switch", async () => {
  const user = userEvent.setup();
  render(
    <TopicsWorkspace
      project={project}
      store={createTopicsStore()}
      onOpenTopic={vi.fn()}
      onChanged={vi.fn()}
    />,
  );
  await act(async () => boardRead.resolve(board));
  const refresh = screen.getByRole("button", { name: "Обновить список" });
  const create = screen.getByRole("button", { name: "Создать топик" });
  const clear = screen.getByRole("button", { name: "Очистить топики…" });
  const reset = screen.getByRole("button", { name: "Сбросить фильтры" });
  const bar = refresh.closest(".wv-toolbar")!;
  const catalog = bar.closest(".topics-workspace")!;
  expect(catalog.classList.contains("topics-catalog")).toBe(true);
  expect(catalog.classList.contains("project-content")).toBe(false);
  const year = screen.getByRole("textbox", { name: "Год" });
  const search = screen.getByRole("searchbox");
  const left = bar.querySelector(".topic-search-row")!;
  expect([...left.querySelectorAll("input, button")]).toEqual([year, search]);
  expect(bar.contains(create)).toBe(false);
  const add = screen.getByRole("button", { name: "Добавить колонку" });
  const group = create.closest<HTMLElement>(".topic-list-actions")!;
  expect(within(group).getAllByRole("button")).toEqual([add, create]);
  expect(create.classList.contains("primary")).toBe(true);
  expect(add.classList.contains("primary")).toBe(false);
  for (const action of [add, create])
    expect(action.querySelector('svg.lucide-plus[aria-hidden="true"]')).toBeTruthy();
  const filters = reset.closest(".topic-filter-row")!;
  expect(bar.nextElementSibling).toBe(filters);
  expect(filters.querySelector(".wv-toolbar-icon")).toBeNull();
  const view = screen.getByRole("group", { name: "Вид топиков" });
  const actions = view.closest<HTMLElement>(".wv-toolbar-actions")!;
  expect(actions.parentElement).toBe(bar);
  const views = within(view).getAllByRole("button");
  expect(within(actions).getAllByRole("button")).toEqual([...views, refresh, clear]);
  year.focus();
  for (const control of [search, ...views, refresh, clear]) {
    await user.tab();
    expect(document.activeElement).toBe(control);
  }
  reset.focus();
  for (const control of [add, create]) {
    await user.tab();
    expect(document.activeElement).toBe(control);
  }
  for (const [button, icon] of [[refresh, "refresh-cw"], [clear, "trash2"]] as const) {
    expect(button.classList.contains("wv-toolbar-icon")).toBe(true);
    expect(button.textContent).toBe("");
    expect(button.querySelector(`svg.lucide-${icon}[width="16"][height="16"][aria-hidden="true"]`)).toBeTruthy();
    expect(button.getAttribute("aria-label")?.trim()).toBeTruthy();
  }
  fireEvent.mouseEnter(clear);
  expect(clear.ownerDocument.getElementById(clear.getAttribute("aria-describedby")!)?.textContent).toBe("Очистить топики…");
  fireEvent.mouseLeave(clear);
  fireEvent.mouseEnter(refresh);
  expect(refresh.ownerDocument.getElementById(refresh.getAttribute("aria-describedby")!)?.textContent).toBe("Обновить список");
  fireEvent.click(refresh);
  expect(api.readTopicBoard).toHaveBeenCalledTimes(2);
  expect(api.executeTopicOperation).not.toHaveBeenCalled();
});

it("keeps one Create action above either view, independent of column editing", async () => {
  const user = userEvent.setup();
  render(<TopicsWorkspace project={project} store={createTopicsStore()} onOpenTopic={vi.fn()} onChanged={vi.fn()} />);
  const create = () => screen.getByRole("button", { name: "Создать топик" }) as HTMLButtonElement;
  const initial = create();
  expect(initial.disabled).toBe(true);
  await act(async () => boardRead.resolve(board));
  expect(create()).toBe(initial);
  await user.click(screen.getByRole("button", { name: "Добавить колонку" }));
  expect(screen.getByRole("textbox", { name: "Название новой колонки" })).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  await user.click(screen.getByRole("button", { name: "Отменить редактирование колонки" }));
  for (const name of ["Таблица", "Доска"]) {
    await user.click(screen.getByRole("button", { name }));
    const action = create();
    expect(action).toBe(initial);
    const group = action.closest(".topic-list-actions")!;
    expect(group.lastElementChild).toBe(action);
    expect(group.children).toHaveLength(name === "Таблица" ? 1 : 2);
    const content = name === "Таблица" ? screen.getByRole("table") : document.querySelector(".topics-board")!;
    expect(action.compareDocumentPosition(content) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(action.disabled).toBe(false);
  }
  await user.click(create());
  expect(await screen.findByRole("dialog", { name: "Создать топик" })).toBeTruthy();
  expect(api.executeTopicOperation).not.toHaveBeenCalled();
});

it("uses the trash icon to open clear confirmation without clearing the search or executing an operation", async () => {
  api.prepareTopicRemoval = vi.fn();
  api.executeTopicRemoval = vi.fn();
  render(
    <TopicsWorkspace
      project={project}
      store={createTopicsStore()}
      onOpenTopic={vi.fn()}
      onChanged={vi.fn()}
    />,
  );
  await act(async () => boardRead.resolve(board));
  const search = screen.getByRole("searchbox") as HTMLInputElement;
  fireEvent.change(search, { target: { value: "feature-a" } });
  fireEvent.click(screen.getByRole("button", { name: "Очистить топики…" }));
  const dialog = screen.getByRole("dialog");
  expect(await within(dialog).findByRole("combobox", { name: "Базовая ветка" })).toBeTruthy();
  expect(search.value).toBe("feature-a");
  expect(api.prepareTopicRemoval).not.toHaveBeenCalled();
  expect(api.executeTopicRemoval).not.toHaveBeenCalled();
});
