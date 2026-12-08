import "./helpers/overview-browser-fixture";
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
  within,
} from "@testing-library/react";
import { openFirstProject } from "./helpers/open-first-project";
import { App } from "../src/renderer/App";
// Synthetic intent source: this suite tests App's onPrepare safety boundary,
// not the actions offered by either real card. The informational TopicOverview
// deliberately has no preparation action; topics-redesign.test.tsx covers that
// real UI contract. Header primary launch opens the original-folder form directly.
vi.mock("../src/renderer/TopicCard", () => ({
  TopicCard: ({ target, year, onPrepare, onClose }: any) => (
    <div role="dialog" aria-label="Карточка топика">
      <button onClick={() => onPrepare(target, year, "Fixture task")}>
        Подготовить запуск
      </button>
      <button onClick={onClose}>Закрыть карточку</button>
    </div>
  ),
}));
// Reuse the same synthetic callback emitter for the new normal-card route.
vi.mock("../src/renderer/TopicOverview", async () => {
  const { TopicCard } = await import("../src/renderer/TopicCard");
  return { TopicOverview: TopicCard };
});
let api: any;
let focusRun: (id: string) => void;
let emitRuns: (runs: any[]) => void;
const owner = {
  projectId: "p",
  year: "2026",
  topic: "main",
  branch: "main",
  contextId: `ctx-${"a".repeat(64)}`,
  revision: "00000000-0000-4000-8000-000000000001",
  repositoryKey: "b".repeat(64),
  projectPath: "/fixture/project",
  gitCommonDir: "/fixture/project/.git",
  path: "/fixture/copies/main",
  ownership: "managed",
  storageKind: "clone",
  state: "ready",
};
const historical = (record = owner, extras: any = {}) => ({
  id: "history",
  projectId: record.projectId,
  kind: "pipeline",
  pipeline: "verify",
  topic: record.topic,
  branch: record.branch,
  context: record,
  status: "exited",
  startedAt: "2026-10-19T12:00:00Z",
  workflow: null,
  profile: null,
  output: { text: "Saved historical output", truncated: false },
  ...extras,
});
const board = (projectId = "p") => ({
  projectId,
  year: "2026",
  revision: "board",
  currentBranch: "main",
  currentTopic: { topic: "main", branch: "main", remote: false },
  baseRef: "main",
  branches: ["main", "feature"],
  dirty: false,
  active: false,
  entries: ["main", "feature"].map((topic) => ({
    topic,
    branch: topic,
    remote: false,
    hosts: [topic],
    statuses: [],
    todo: "",
  })),
  records: [],
  remoteEntries: [],
  remoteRecords: [],
});
beforeEach(() => {
  // jsdom does not implement native dialog top-layer APIs. Global failures now
  // use the same real dialog as topic cards instead of clipped header text.
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };

  localStorage.clear();
  // These regression scenarios explicitly exercise the retained table view.
  for (const id of ["p", "q", "b"])
    localStorage.setItem(
      `goga.desktop.topicsBoard.v1.${id}`,
      JSON.stringify({
        schemaVersion: 1,
        view: "table",
        columns: [],
        statusCategory: {},
      }),
    );
  api = {
    listProjects: vi.fn(async () => [
      { id: "p", name: "Fixture", path: "/fixture/project" },
      { id: "q", name: "Second", path: "/fixture/second" },
    ]),
    runs: vi.fn(async () => []),
    onRuns: (cb: typeof emitRuns) => {
      emitRuns = cb;
      return () => {};
    },
    onFocusRun: (cb: typeof focusRun) => {
      focusRun = cb;
      return () => {};
    },
    onViewError: () => () => {},
    selectRun: vi.fn(async () => {}),
    selectTopicContext: vi.fn(async () => {}),
    readProjectSettings: vi.fn(async () => ({
      value: { executable: "goga", profile: "", env: [] },
      version: "v",
      profiles: [],
    })),
    listSettings: vi.fn(async () => ({ profiles: [] })),
    readTopicBoard: vi.fn(async (id) => board(id)),
    readTopicTable: vi.fn(async (id) => board(id)),
    listTopicContexts: vi.fn(async () => []),
    ensureTopicContext: vi.fn(async () => owner),
    resolveTopicContext: vi.fn(async () => owner),
    checkTopicContextReadiness: vi.fn(async (ref) => ({ ...owner, ...ref })),
    discover: vi.fn(async () => ({
      pipelines: [{ id: "verify", name: "Verify" }],
      topics: [],
      currentBranch: "main",
      branches: ["main"],
      workflows: [],
      profiles: [],
    })),
    preview: vi.fn(async () => ({
      token: "preview",
      stages: [{ id: "one", title: "One" }],
      workflow: null,
      profile: null,
    })),
    readTopicTask: vi.fn(async () => ({
      text: "Fixture task",
      version: "v",
      exists: true,
      path: "todo.md",
    })),
    checkoutBranch: vi.fn(async () => "main"),
    cancelRead: vi.fn(async () => {}),
    buildContext: vi.fn(async () => ({
      revision: "b",
      branch: "main",
      capabilities: [],
      defaults: { skipReview: false, profile: "" },
      branches: ["main"],
      workflows: [],
      profiles: [],
      historyPlan: { path: "plan.md" },
    })),
    readBuildPlan: vi.fn(async (_scope, path) => ({
      path,
      text: "# Fixture plan",
      version: "v",
    })),
    launch: vi.fn(),
    launchBuild: vi.fn(),
  };
  window.goga = api;
});
afterEach(cleanup);
it("refreshes topic inventory after a repository operation without changing workspace", async () => {
  let finish!: (value: any) => void;
  api.runRepositoryAction = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await mount();
  fireEvent.click(
    screen.getByRole("button", { name: "Синхронизировать текущую ветку" }),
  );
  const before = api.readTopicBoard.mock.calls.length;
  await act(async () =>
    finish({
      projectId: "p",
      action: "sync",
      status: "success",
      log: "updated",
    }),
  );
  await waitFor(() =>
    expect(api.readTopicBoard.mock.calls.length).toBeGreaterThan(before),
  );
  expect(screen.getByRole("button", { name: "Без топика" })).toBeTruthy();
});
async function mount() {
  render(<App />);
  await openFirstProject();
  fireEvent.click(await screen.findByRole("button", { name: "Настройки проекта" }));
  await screen.findByLabelText("Исполняемый файл");
  await screen.findByRole("button", { name: "Без топика" });
}
function headerPrepare(kind = "Конвейер") {
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  fireEvent.click(
    screen.getByRole("menuitem", { name: new RegExp(`^${kind}`) }),
  );
}
async function openCard(topic = "main") {
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  fireEvent.click(
    await screen.findByRole("button", { name: `Открыть топик ${topic}` }),
  );
}
async function cardPrepare(topic = "main") {
  await openCard(topic);
  fireEvent.click(screen.getByRole("button", { name: "Подготовить запуск" }));
}
async function choose(topic: string) {
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  // Selection resolves asynchronously and changes the launch menu's owner key.
  // Flush that transition and its passive effects before the next user action;
  // disappearance of the picker alone can precede the menu's reset effect.
  await act(async () => {
    fireEvent.click(
      screen.getByRole("row", { name: new RegExp(`^${topic} `) }),
    );
  });
  await waitFor(() => expect(screen.queryByRole("grid")).toBeNull());
  await screen.findByRole("button", {
    name: `Открыть карточку топика ${topic}`,
  });
}
function assertNoExecution() {
  expect(api.launch).not.toHaveBeenCalled();
  expect(api.launchBuild).not.toHaveBeenCalled();
}
const retryPreparation = () =>
  fireEvent.click(
    screen.getByRole("button", {
      name: "Повторить подготовку",
    }),
  );
it("primary empty history keeps both launch entry points and a separate zero activity badge", async () => {
  await mount();
  const runs = screen.getByRole("button", { name: "Запуски" });
  expect(runs.querySelector(".context-active-count")?.textContent).toBe("0");
  expect(screen.getByRole("button", { name: "Запустить" })).toBeTruthy();
  expect(
    screen.queryByRole("button", {
      name: /＋ Запустить конвейер|Запустить сборку/,
    }),
  ).toBeNull();
  fireEvent.click(runs);
  const history = screen.getByRole("region", {
    name: "Запуски выбранного топика",
  });
  expect(
    within(history).getByRole("button", { name: "Конвейеры: 0" }),
  ).toBeTruthy();
  expect(
    within(history).getByText("Конвейеры ещё не запускались."),
  ).toBeTruthy();
  fireEvent.click(within(history).getByRole("button", { name: "Сборка" }));
  expect(within(history).getByText("Сборка ещё не запускалась.")).toBeTruthy();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  expect(api.discover).not.toHaveBeenCalled();
  assertNoExecution();
});
it("primary header shows only original-folder runs, activity and launch guards", async () => {
  api.runs.mockResolvedValue([
    historical(owner, { context: undefined, status: "running" }),
    historical(owner, { id: "clone" }),
  ]);
  await mount();
  const runs = screen.getByRole("button", { name: "Запуски" });
  expect(runs.querySelector(".context-active-count")?.textContent).toBe("1");
  fireEvent.click(runs);
  expect(screen.getByRole("button", { name: "Конвейеры: 1" })).toBeTruthy();
  expect(
    screen.getAllByRole("button", { name: "Открыть запуск verify" }),
  ).toHaveLength(1);
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  expect(
    screen
      .getAllByRole("menuitem")
      .every((item) => item.hasAttribute("disabled")),
  ).toBe(false);
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  assertNoExecution();
});
it.each(["Конвейер", "Сборка"])(
  "primary %s opens a full inert original-folder form without clone preparation",
  async (kind) => {
    await mount();
    headerPrepare(kind);
    await screen.findByRole("heading", {
      name: kind === "Конвейер" ? "Запустить конвейер" : "Запустить сборку",
    });
    await waitFor(() =>
      expect(
        (kind === "Конвейер" ? api.discover : api.buildContext).mock
          .calls[0]?.[0],
      ).toBe("p"),
    );
    expect(api.ensureTopicContext).not.toHaveBeenCalled();
    expect(api.resolveTopicContext).not.toHaveBeenCalled();
    expect(api.checkTopicContextReadiness).not.toHaveBeenCalled();
    expect(api.checkoutBranch).not.toHaveBeenCalled();
    assertNoExecution();
  },
);
it("explicit card intent prepares its exact clone before opening a full inert pipeline form", async () => {
  await mount();
  await cardPrepare();
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  expect(api.ensureTopicContext).toHaveBeenCalledExactlyOnceWith({
    projectId: "p",
    year: "2026",
    topic: "main",
    branch: "main",
  });
  expect(api.discover).toHaveBeenCalledWith(
    expect.objectContaining({ contextId: owner.contextId }),
    { forLaunchForm: true },
  );
  assertNoExecution();
});
it("explicit initial preparation revalidates a known clone instead of ensuring or creating it", async () => {
  api.listTopicContexts.mockResolvedValue([owner]);
  await mount();
  await cardPrepare();
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  expect(api.resolveTopicContext).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ contextId: owner.contextId }),
  );
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  assertNoExecution();
});
it("rejects a host preparation result for a different owner before loading any form", async () => {
  api.ensureTopicContext.mockResolvedValue({
    ...owner,
    topic: "feature",
    branch: "feature",
  });
  await mount();
  await cardPrepare();
  expect((await screen.findByRole("alert")).textContent).toMatch(
    /не соответствует/,
  );
  expect(api.discover).not.toHaveBeenCalled();
  assertNoExecution();
});
it("late initial A preparation cannot replace a subsequently chosen B", async () => {
  let finish!: (value: any) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  const feature = {
    ...owner,
    topic: "feature",
    branch: "feature",
    contextId: `ctx-${"c".repeat(64)}`,
  };
  api.ensureTopicContext.mockImplementation((target: any) =>
    target.topic === "main" ? pending : Promise.resolve(feature),
  );
  await mount();
  await cardPrepare();
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.click(screen.getByRole("row", { name: /^feature / }));
  await screen.findByRole("region", { name: "Запуски выбранного топика" });
  await act(async () => finish(owner));
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика feature" }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("textbox", { name: "Что нужно сделать?" }),
  ).toBeNull();
  assertNoExecution();
});
it("primary header remains usable when clone APIs are unavailable", async () => {
  delete api.ensureTopicContext;
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
  expect(
    screen.getByRole("region", { name: "Запуски выбранного топика" }),
  ).toBeTruthy();
  headerPrepare();
  expect(
    (
      (await screen.findByRole("radio", {
        name: "Без топика",
      })) as HTMLInputElement
    ).checked,
  ).toBe(true);
  expect(
    screen.queryByRole("textbox", { name: "Что нужно сделать?" }),
  ).toBeNull();
  expect(api.discover).toHaveBeenCalledWith("p", { forLaunchForm: true });
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  assertNoExecution();
});
it.each(["missing", "linked"])(
  "shows historical %s owner without recreation, retaining Runs and Launch reasons",
  async (unavailable) => {
    const recorded =
      unavailable === "missing"
        ? { ...owner, state: "missing" }
        : { ...owner, storageKind: "linked" };
    api.runs.mockResolvedValue([historical(recorded)]);
    api.listTopicContexts.mockResolvedValue([recorded]);
    await mount();
    await act(async () => focusRun("history"));
    expect(screen.getByText("Saved historical output")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
    expect(
      screen.getByRole("button", { name: "Открыть запуск verify" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    expect(
      within(screen.getByRole("menu")).getByText(
        unavailable === "missing"
          ? /Рабочая копия недоступна. История/
          : /Прежняя linked-worktree копия/,
      ),
    ).toBeTruthy();
    expect(api.ensureTopicContext).not.toHaveBeenCalled();
    assertNoExecution();
  },
);
it.each(["build", "pipeline"])(
  "ready %s owner activity blocks only a second build",
  async (kind) => {
    api.listTopicContexts.mockResolvedValue([owner]);
    api.runs.mockResolvedValue([
      historical(owner, {
        kind,
        status: "starting",
        build: kind === "build" ? { planPath: "plan.md" } : undefined,
      }),
    ]);
    await mount();
    await act(async () => focusRun("history"));
    expect(
      screen
        .getByRole("button", { name: "Запуски" })
        .querySelector(".context-active-count")?.textContent,
    ).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    if (kind === "build") {
      expect(screen.queryByRole("menuitem", { name: /^Сборка/ })).toBeNull();
      expect(screen.getByText("Сборка уже выполняется")).toBeTruthy();
    } else
      expect(
        screen
          .getByRole("menuitem", { name: /^Сборка/ })
          .hasAttribute("disabled"),
      ).toBe(false);
    expect(
      screen
        .getByRole("menuitem", { name: /^Конвейер/ })
        .hasAttribute("disabled"),
    ).toBe(false);
    assertNoExecution();
  },
);
it("another owner's active build does not block ready-owner preparation", async () => {
  const other = {
    ...owner,
    topic: "feature",
    branch: "feature",
    contextId: `ctx-${"c".repeat(64)}`,
  };
  api.listTopicContexts.mockResolvedValue([owner, other]);
  api.runs.mockResolvedValue([
    historical(),
    historical(other, {
      id: "other",
      kind: "build",
      status: "running",
      build: { planPath: "other.md" },
    }),
  ]);
  await mount();
  await act(async () => focusRun("history"));
  headerPrepare();
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  expect(api.discover).toHaveBeenCalledWith(
    expect.objectContaining({ contextId: owner.contextId }),
    { forLaunchForm: true },
  );
  assertNoExecution();
});

it("retries a failed inventory without falling back to primary or ensuring an unverified owner", async () => {
  api.listTopicContexts.mockRejectedValueOnce(Error("Inventory unavailable"));
  await mount();
  await cardPrepare();
  expect(screen.getByText("Inventory unavailable")).toBeTruthy();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("button", {
      name: "Подготовить или выбрать проверенную рабочую копию",
    }),
  ).toBeNull();
  fireEvent.click(
    screen.getByRole("button", { name: "Повторить проверку рабочих копий" }),
  );
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
  assertNoExecution();
});
it.each(["missing", "linked"])(
  "explicitly selected %s inventory remains read-only instead of recreating a historical owner",
  async (unavailable) => {
    api.listTopicContexts.mockResolvedValue([
      unavailable === "missing"
        ? { ...owner, state: "missing" }
        : { ...owner, storageKind: "linked" },
    ]);
    await mount();
    await choose("main");
    fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
    expect(
      screen.getByRole("region", { name: "Запуски выбранного топика" }),
    ).toBeTruthy();
    if (unavailable === "linked")
      expect(
        screen.getByRole("region", { name: "Совместимость рабочей копии" }),
      ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    expect(
      screen
        .getAllByRole("menuitem")
        .every((item) => item.hasAttribute("disabled")),
    ).toBe(true);
    expect(api.ensureTopicContext).not.toHaveBeenCalled();
    expect(api.resolveTopicContext).not.toHaveBeenCalled();
    expect(api.discover).not.toHaveBeenCalled();
    assertNoExecution();
  },
);
it("times out preparation finitely and reuses the in-flight write on explicit retry", async () => {
  let finish!: (value: any) => void;
  const pending = new Promise((resolve) => {
    finish = resolve;
  });
  api.ensureTopicContext.mockReturnValue(pending);
  await mount();
  await openCard();
  vi.useFakeTimers();
  try {
    fireEvent.click(screen.getByRole("button", { name: "Подготовить запуск" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_001);
    });
    expect(screen.getByRole("alert").textContent).toMatch(/больше 300 с/);
    expect(
      screen.queryByRole("status", { name: "Подготовка запуска" }),
    ).toBeNull();
    retryPreparation();
    expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
    await act(async () => finish(owner));
    expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
    assertNoExecution();
  } finally {
    vi.useRealTimers();
  }
});
it("an initial verified owner with another pipeline continues preparing a new pipeline", async () => {
  let finish!: (value: any) => void;
  api.listTopicContexts.mockResolvedValue([owner]);
  api.resolveTopicContext.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await mount();
  await cardPrepare();
  await act(async () => {
    emitRuns([historical(owner, { status: "starting" })]);
    finish(owner);
  });
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  expect(
    screen
      .getByRole("button", { name: "Запуски" })
      .querySelector(".context-active-count")?.textContent,
  ).toBe("1");
  expect(api.discover).toHaveBeenCalled();
  assertNoExecution();
});

it.each(["build", "pipeline"])(
  "explicit known %s owner supplies exact activity and kind-specific admission",
  async (kind) => {
    const other = {
      ...owner,
      topic: "feature",
      branch: "feature",
      contextId: `ctx-${"c".repeat(64)}`,
    };
    api.listTopicContexts.mockResolvedValue([owner, other]);
    api.runs.mockResolvedValue([
      historical(owner, {
        kind,
        status: "starting",
        build: kind === "build" ? { planPath: "plan.md" } : undefined,
      }),
      historical(other, { id: "other", status: "running" }),
    ]);
    await mount();
    await choose("main");
    expect(
      screen
        .getByRole("button", { name: "Запуски" })
        .querySelector(".context-active-count")?.textContent,
    ).toBe("1");
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    if (kind === "build") {
      expect(screen.queryByRole("menuitem", { name: /^Сборка/ })).toBeNull();
      expect(screen.getByText("Сборка уже выполняется")).toBeTruthy();
    } else
      expect(
        screen
          .getByRole("menuitem", { name: /^Сборка/ })
          .hasAttribute("disabled"),
      ).toBe(false);
    expect(
      screen
        .getByRole("menuitem", { name: /^Конвейер/ })
        .hasAttribute("disabled"),
    ).toBe(false);
    expect(api.selectTopicContext).toHaveBeenLastCalledWith(
      expect.objectContaining({ contextId: owner.contextId }),
    );
    expect(api.ensureTopicContext).not.toHaveBeenCalled();
    expect(api.resolveTopicContext).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ contextId: owner.contextId }),
    );
    expect(api.checkTopicContextReadiness).not.toHaveBeenCalled();
    assertNoExecution();
  },
);
it("explicit idle known owner supplies exact contextual history and opens the form directly", async () => {
  const other = {
    ...owner,
    topic: "feature",
    branch: "feature",
    contextId: `ctx-${"c".repeat(64)}`,
  };
  api.listTopicContexts.mockResolvedValue([owner, other]);
  api.runs.mockResolvedValue([
    historical(),
    historical(owner, {
      id: "unknown-legacy",
      context: undefined,
      status: "running",
    }),
    historical(other, { id: "other", status: "running" }),
  ]);
  await mount();
  await choose("main");
  fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
  expect(screen.getByRole("button", { name: "Конвейеры: 1" })).toBeTruthy();
  expect(
    screen.getAllByRole("button", { name: "Открыть запуск verify" }),
  ).toHaveLength(1);
  expect(
    screen
      .getByRole("button", { name: "Запуски" })
      .querySelector(".context-active-count")?.textContent,
  ).toBe("0");
  expect(api.selectTopicContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ contextId: owner.contextId }),
  );
  headerPrepare();
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  expect(api.checkTopicContextReadiness).not.toHaveBeenCalled();
  assertNoExecution();
});
it("ambiguous explicit card owners fail closed without guessing a copy or inheriting history", async () => {
  const duplicate = {
    ...owner,
    contextId: `ctx-${"d".repeat(64)}`,
    path: "/fixture/copies/duplicate",
  };
  api.listTopicContexts.mockResolvedValue([owner, duplicate]);
  api.runs.mockResolvedValue([
    historical(owner, { status: "running" }),
    historical(duplicate, { id: "duplicate", status: "starting" }),
  ]);
  await mount();
  expect(
    screen
      .getByRole("button", { name: "Запуски" })
      .querySelector(".context-active-count")?.textContent,
  ).toBe("0");
  fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
  expect(screen.getByRole("button", { name: "Конвейеры: 0" })).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Открыть запуск verify" }),
  ).toBeNull();
  await cardPrepare();
  expect(screen.getByText(/Несколько рабочих копий/)).toBeTruthy();
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  expect(api.discover).not.toHaveBeenCalled();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  assertNoExecution();
});
it("initial lookup excludes tombstones and mismatching year or OWN branch", async () => {
  const dead = {
    ...owner,
    contextId: `ctx-${"f".repeat(64)}`,
    deletedAt: "2026-10-19T12:00:00Z",
  };
  const wrongYear = {
    ...owner,
    year: "2025",
    contextId: `ctx-${"d".repeat(64)}`,
  };
  const wrongBranch = {
    ...owner,
    branch: "feature",
    contextId: `ctx-${"e".repeat(64)}`,
  };
  api.listTopicContexts.mockResolvedValue([dead, wrongYear, wrongBranch]);
  api.runs.mockResolvedValue([
    historical(dead, { status: "running" }),
    historical(wrongYear, { id: "wrong-year", status: "running" }),
    historical(wrongBranch, { id: "wrong-branch", status: "running" }),
  ]);
  await mount();
  expect(
    screen
      .getByRole("button", { name: "Запуски" })
      .querySelector(".context-active-count")?.textContent,
  ).toBe("0");
  fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
  expect(screen.getByRole("button", { name: "Конвейеры: 0" })).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Открыть запуск verify" }),
  ).toBeNull();
  await cardPrepare();
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  expect(api.ensureTopicContext).toHaveBeenCalledExactlyOnceWith({
    projectId: "p",
    year: "2026",
    topic: "main",
    branch: "main",
  });
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  assertNoExecution();
});
it("legacy TopicCard preparation cannot open an ownerless primary form when context API is unavailable", async () => {
  delete api.ensureTopicContext;
  await mount();
  await cardPrepare();
  expect((await screen.findByRole("alert")).textContent).toMatch(
    /API рабочих копий недоступен/,
  );
  expect(api.discover).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("textbox", { name: "Что нужно сделать?" }),
  ).toBeNull();
  assertNoExecution();
});
it("Topics current-context marker follows selected clone B without rewriting native primary-A board", async () => {
  const feature = {
    ...owner,
    topic: "feature",
    branch: "feature",
    contextId: `ctx-${"c".repeat(64)}`,
  };
  api.ensureTopicContext.mockResolvedValue(feature);
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.click(screen.getByRole("row", { name: /^feature / }));
  await screen.findByRole("button", {
    name: "Открыть карточку топика feature",
  });
  fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
  await screen.findByRole("region", { name: "Запуски выбранного топика" });
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  const featureRow = (
    await screen.findByRole("button", { name: "Открыть топик feature" })
  ).closest("tr")!;
  const primaryRow = screen
    .getByRole("button", { name: "Открыть топик main" })
    .closest("tr")!;
  expect(featureRow.getAttribute("aria-current")).toBe("true");
  expect(featureRow.classList.contains("topic-current-row")).toBe(true);
  expect(primaryRow.getAttribute("aria-current")).toBeNull();
  expect(screen.getAllByRole("row")[1]).toBe(featureRow);
  expect((await api.readTopicTable("p")).currentTopic.topic).toBe("main");
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
  assertNoExecution();
});
it("reconciles a completed timed-out preparation on explicit retry instead of issuing a second ensure", async () => {
  let finish!: (value: any) => void;
  api.ensureTopicContext.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await mount();
  await openCard();
  vi.useFakeTimers();
  try {
    fireEvent.click(screen.getByRole("button", { name: "Подготовить запуск" }));
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_001);
    });
    expect(screen.getByRole("alert").textContent).toMatch(/больше 300 с/);
    expect(
      screen.queryByRole("status", { name: "Подготовка запуска" }),
    ).toBeNull();
    await act(async () => finish(owner));
    expect(api.discover).not.toHaveBeenCalled();
    retryPreparation();
    await act(async () => {});
    expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
    expect(api.resolveTopicContext).toHaveBeenCalledWith(
      expect.objectContaining({ contextId: owner.contextId }),
    );
    assertNoExecution();
  } finally {
    vi.useRealTimers();
  }
});
it.each(["missing", "linked"])(
  "selects known %s owner read-only without publishing an invalid native execution selection",
  async (unavailable) => {
    const feature = {
      ...owner,
      topic: "feature",
      branch: "feature",
      contextId: `ctx-${"c".repeat(64)}`,
      ...(unavailable === "missing"
        ? { state: "missing" }
        : {
            state: "conflict",
            storageKind: "linked",
            compatibility: "legacy-linked",
          }),
    };
    api.listTopicContexts.mockResolvedValue([feature]);
    api.selectTopicContext.mockImplementation(async (ref: any) => {
      if (ref) throw Error("Unavailable copy cannot become execution owner");
    });
    await mount();
    fireEvent.click(
      screen.getByRole("button", { name: "Выбрать другой топик" }),
    );
    await act(async () =>
      fireEvent.click(screen.getByRole("row", { name: /^feature / })),
    );
    expect(
      screen.getByRole("button", { name: "Открыть карточку топика feature" }),
    ).toBeTruthy();
    expect(
      screen.getByRole("region", { name: "Контекст недоступен" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
    expect(
      screen.getByRole("region", { name: "Запуски выбранного топика" }),
    ).toBeTruthy();
    if (unavailable === "linked")
      expect(
        screen.getByRole("region", { name: "Совместимость рабочей копии" }),
      ).toBeTruthy();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(
      api.selectTopicContext.mock.calls.every(([ref]: any) => ref === null),
    ).toBe(true);
    expect(api.ensureTopicContext).not.toHaveBeenCalled();
    expect(api.resolveTopicContext).not.toHaveBeenCalled();
    assertNoExecution();
  },
);
it("an explicitly selected ready clone still publishes its narrow native execution reference", async () => {
  api.listTopicContexts.mockResolvedValue([owner]);
  api.runs.mockResolvedValue([historical()]);
  await mount();
  await act(async () => focusRun("history"));
  expect(api.selectTopicContext).toHaveBeenLastCalledWith({
    projectId: owner.projectId,
    year: owner.year,
    topic: owner.topic,
    branch: owner.branch,
    contextId: owner.contextId,
    revision: owner.revision,
  });
  assertNoExecution();
});

it("waits for the inventory before automatically continuing the captured intent", async () => {
  let finish!: (records: any[]) => void;
  api.listTopicContexts.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await mount();
  await cardPrepare();
  expect(
    screen
      .getByRole("status", { name: "Подготовка запуска" })
      .querySelector(".loading-spinner"),
  ).toBeTruthy();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  assertNoExecution();
  await act(async () => finish([]));
  await waitFor(() => expect(api.discover).toHaveBeenCalled());
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
  expect(api.buildContext).not.toHaveBeenCalled();
  assertNoExecution();
});

it("coalesces repeated explicit card intent while preparation is pending", async () => {
  let finish!: (record: any) => void;
  api.ensureTopicContext.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await mount();
  await cardPrepare();
  await waitFor(() => expect(api.ensureTopicContext).toHaveBeenCalledTimes(1));
  await cardPrepare();
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
  expect(api.discover).not.toHaveBeenCalled();
  await act(async () => finish(owner));
  await waitFor(() => expect(api.discover).toHaveBeenCalled());
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
  expect(api.resolveTopicContext).toHaveBeenCalledWith(
    expect.objectContaining({
      contextId: owner.contextId,
      revision: owner.revision,
    }),
  );
  expect(api.buildContext).not.toHaveBeenCalled();
  assertNoExecution();
});

it("a card preparation failure keeps exact identity for explicit retry", async () => {
  api.ensureTopicContext.mockRejectedValueOnce(
    Error("Fixture preparation failed"),
  );
  await mount();
  await cardPrepare();
  expect((await screen.findByRole("alert")).textContent).toBe(
    "Fixture preparation failed",
  );
  expect(screen.getByText("Топик: main · 2026 · main")).toBeTruthy();
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
  expect(api.discover).not.toHaveBeenCalled();
  expect(api.buildContext).not.toHaveBeenCalled();
  retryPreparation();
  await waitFor(() => expect(api.discover).toHaveBeenCalled());
  expect(api.ensureTopicContext).toHaveBeenNthCalledWith(2, {
    projectId: "p",
    year: "2026",
    topic: "main",
    branch: "main",
  });
  assertNoExecution();
});

it("cancelled preparation keeps completed write for verified reentry without opening a late form", async () => {
  let finish!: (record: any) => void;
  api.ensureTopicContext.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await mount();
  await cardPrepare();
  await waitFor(() => expect(api.ensureTopicContext).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
  await act(async () => finish(owner));
  expect(
    screen.getByRole("region", { name: "Запуски выбранного топика" }),
  ).toBeTruthy();
  expect(api.buildContext).not.toHaveBeenCalled();
  expect(api.discover).not.toHaveBeenCalled();
  expect(
    api.selectTopicContext.mock.calls.every(([ref]: any) => ref === null),
  ).toBe(true);
  await cardPrepare();
  await waitFor(() => expect(api.discover).toHaveBeenCalled());
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
  expect(api.resolveTopicContext).toHaveBeenCalledTimes(1);
  assertNoExecution();
});

it("project navigation ignores a late preparation and retains its completed flight for reentry", async () => {
  let finish!: (record: any) => void;
  api.ensureTopicContext.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await mount();
  await cardPrepare();
  await waitFor(() => expect(api.ensureTopicContext).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Second" }));
  await screen.findByRole("heading", { name: "Second" });
  await act(async () => finish(owner));
  expect(api.discover).not.toHaveBeenCalled();
  expect(
    api.selectTopicContext.mock.calls.every(([ref]: any) => ref === null),
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Fixture" }));
  await screen.findByRole("button", { name: "Без топика" });
  await cardPrepare();
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
  expect(api.resolveTopicContext).toHaveBeenCalledTimes(1);
  assertNoExecution();
});

it.each([
  ["missing", { state: "missing" }],
  ["legacy", { storageKind: "linked" }],
  ["pending", { preparation: "pending" }],
  ["deleted", { deletedAt: "2026-10-19T12:00:00Z" }],
  ["external", { ownership: "external" }],
  ["invalid context", { contextId: "not-a-host-context" }],
  ["invalid revision", { revision: "not-a-host-revision" }],
])(
  "rejects %s preparation result without selecting it or loading a form",
  async (_name, change) => {
    api.ensureTopicContext.mockResolvedValue({
      ...owner,
      ...(change as object),
    });
    await mount();
    await cardPrepare();
    await screen.findByRole("alert");
    expect(api.discover).not.toHaveBeenCalled();
    expect(api.buildContext).not.toHaveBeenCalled();
    expect(
      api.selectTopicContext.mock.calls.every(([ref]: any) => ref === null),
    ).toBe(true);
    assertNoExecution();
  },
);

it("a historical external copy remains viewable without publishing an execution owner", async () => {
  const external = { ...owner, ownership: "external" };
  api.listTopicContexts.mockResolvedValue([external]);
  api.runs.mockResolvedValue([historical(external)]);
  await mount();
  await act(async () => focusRun("history"));
  expect(screen.getByText("Saved historical output")).toBeTruthy();
  expect(
    api.selectTopicContext.mock.calls.every(([ref]: any) => ref === null),
  ).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  expect(
    screen
      .getAllByRole("menuitem")
      .every((item) => item.hasAttribute("disabled")),
  ).toBe(true);
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  assertNoExecution();
});

it.each([
  ["context", { contextId: `ctx-${"d".repeat(64)}` }],
  ["revision", { revision: "00000000-0000-4000-8000-000000000002" }],
])(
  "reconciliation never accepts a substituted %s from an existing cached flight",
  async (_name, change) => {
    let finish!: (record: any) => void;
    api.ensureTopicContext.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    api.resolveTopicContext.mockResolvedValue({
      ...owner,
      ...(change as object),
    });
    await mount();
    await cardPrepare();
    await waitFor(() =>
      expect(api.ensureTopicContext).toHaveBeenCalledTimes(1),
    );
    fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
    await act(async () => finish(owner));
    await cardPrepare();
    expect((await screen.findByRole("alert")).textContent).toMatch(
      /не соответствует/,
    );
    expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
    expect(api.discover).not.toHaveBeenCalled();
    assertNoExecution();
  },
);

it("ordinary project, board, history and card viewing never prepares a clone", async () => {
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Открыть топик main" }),
  );
  await screen.findByRole("dialog");
  expect(api.checkTopicContextReadiness).not.toHaveBeenCalled();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  expect(api.discover).not.toHaveBeenCalled();
  expect(api.buildContext).not.toHaveBeenCalled();
  assertNoExecution();
});

it("late A preparation cannot replace the full intended form already opened for B", async () => {
  let finish!: (record: any) => void;
  const feature = {
    ...owner,
    topic: "feature",
    branch: "feature",
    contextId: `ctx-${"c".repeat(64)}`,
  };
  api.ensureTopicContext.mockImplementation((target: any) =>
    target.topic === "main"
      ? new Promise((resolve) => {
          finish = resolve;
        })
      : Promise.resolve(feature),
  );
  api.resolveTopicContext.mockImplementation(async (ref: any) =>
    ref.contextId === feature.contextId ? feature : owner,
  );
  await mount();
  await cardPrepare();
  await waitFor(() => expect(api.ensureTopicContext).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.click(screen.getByRole("row", { name: /^feature / }));
  await screen.findByRole("region", { name: "Запуски выбранного топика" });
  await screen.findByRole("button", {
    name: "Открыть карточку топика feature",
  });
  headerPrepare("Сборка");
  await screen.findByRole("heading", { name: "Запустить сборку" });
  await waitFor(() => expect(api.buildContext).toHaveBeenCalled());
  await act(async () => finish(owner));
  expect(
    screen.getByRole("heading", { name: "Запустить сборку" }),
  ).toBeTruthy();
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика feature" }),
  ).toBeTruthy();
  expect(api.buildContext.mock.calls[0][0]).toEqual(
    expect.objectContaining({ contextId: feature.contextId }),
  );
  expect(api.discover).not.toHaveBeenCalled();
  expect(api.selectTopicContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ contextId: feature.contextId }),
  );
  assertNoExecution();
});

it("B transition intent invalidates pending initial A even before B preparation finishes", async () => {
  let finishA!: (record: any) => void;
  let finishB!: (record: any) => void;
  const feature = {
    ...owner,
    topic: "feature",
    branch: "feature",
    contextId: `ctx-${"c".repeat(64)}`,
  };
  api.ensureTopicContext.mockImplementation(
    (identity: any) =>
      new Promise((resolve) => {
        if (identity.topic === "main") finishA = resolve;
        else finishB = resolve;
      }),
  );
  await mount();
  await cardPrepare();
  await waitFor(() => expect(api.ensureTopicContext).toHaveBeenCalledTimes(1));
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.click(screen.getByRole("row", { name: /^feature / }));
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(2);
  await act(async () => finishA(owner));
  expect(api.discover).not.toHaveBeenCalled();
  expect(api.buildContext).not.toHaveBeenCalled();
  expect(
    api.selectTopicContext.mock.calls.every(([ref]: any) => ref === null),
  ).toBe(true);
  expect(
    screen.queryByRole("textbox", { name: "Что нужно сделать?" }),
  ).toBeNull();
  await act(async () => finishB(feature));
  await screen.findByRole("region", { name: "Запуски выбранного топика" });
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика feature" }),
  ).toBeTruthy();
  expect(api.discover).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.click(screen.getByRole("row", { name: /^Без топика / }));
  await screen.findByLabelText("Исполняемый файл");
  await cardPrepare();
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(2);
  expect(api.resolveTopicContext).toHaveBeenCalledWith(
    expect.objectContaining({
      contextId: owner.contextId,
      revision: owner.revision,
    }),
  );
  assertNoExecution();
});

it("opening the picker without requesting a transition does not cancel the initial intent", async () => {
  let finish!: (record: any) => void;
  api.ensureTopicContext.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  await mount();
  await cardPrepare();
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  await act(async () => finish(owner));
  await screen.findByRole("heading", { name: "Запустить конвейер" });
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
  assertNoExecution();
});

it("picker quick-sync does not cancel an initial preparation intent or switch its owner", async () => {
  let finish!: (record: any) => void;
  const feature = {
    ...owner,
    topic: "feature",
    branch: "feature",
    contextId: `ctx-${"c".repeat(64)}`,
  };
  const syncState = {
    projectId: feature.projectId,
    contextId: feature.contextId,
    revision: feature.revision,
    status: "synced",
    waitingRunIds: [],
    reasons: [],
    updatedAt: "2026-10-20T00:00:00Z",
  };
  api.listTopicContexts.mockResolvedValue([feature]);
  api.ensureTopicContext.mockReturnValue(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  api.topicSyncStatus = vi.fn(async () => syncState);
  api.syncTopicContext = vi.fn(async () => syncState);
  await mount();
  await cardPrepare();
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.click(
    screen.getByRole("button", {
      name: "Синхронизировать коммиты · feature/2026/feature",
    }),
  );
  await waitFor(() => expect(api.syncTopicContext).toHaveBeenCalledTimes(1));
  expect(
    api.selectTopicContext.mock.calls.every(([ref]: any) => ref === null),
  ).toBe(true);
  await act(async () => finish(owner));
  await screen.findByRole("heading", { name: "Запустить конвейер" });
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика main" }),
  ).toBeTruthy();
  expect(api.ensureTopicContext).toHaveBeenCalledTimes(1);
  assertNoExecution();
});
it("blocks explicit ready-owner working intent before mounting either full form, preserving meaningful IPC reason", async () => {
  api.listTopicContexts.mockResolvedValue([owner]);
  api.checkTopicContextReadiness = vi.fn(async () => {
    throw Error(
      "Error invoking remote method 'goga:check-topic-context-readiness': Error: Описание задачи не сохранено в Git. Сохраните данные задачи коммитом.",
    );
  });
  await mount();
  expect(api.checkTopicContextReadiness).not.toHaveBeenCalled();
  await cardPrepare();
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(
    "Описание задачи не сохранено в Git. Сохраните данные задачи коммитом.",
  );
  expect(api.checkTopicContextReadiness).toHaveBeenCalledWith(
    expect.objectContaining({
      contextId: owner.contextId,
      revision: owner.revision,
      year: "2026",
    }),
  );
  expect(api.discover).not.toHaveBeenCalled();
  expect(api.readTopicTask).not.toHaveBeenCalled();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(screen.queryByLabelText("Описание задачи")).toBeNull();
});
it("does not require todo metadata to prepare Build, which only reads the plan", async () => {
  api.listTopicContexts.mockResolvedValue([owner]);
  api.checkTopicContextReadiness.mockRejectedValue(
    Error("Описание задачи не сохранено в Git."),
  );
  await mount();
  await choose("main");
  headerPrepare("Сборка");
  await waitFor(() => expect(api.buildContext).toHaveBeenCalled());
  expect(api.checkTopicContextReadiness).not.toHaveBeenCalled();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
});
it("cancelled card preflight cannot ensure a clone after primary Build is intended", async () => {
  let finish!: (value: any) => void;
  api.checkTopicContextReadiness.mockImplementation((ref: any) =>
    "contextId" in ref
      ? Promise.resolve({ ...owner, ...ref })
      : new Promise((resolve) => {
          finish = resolve;
        }),
  );
  await mount();
  await cardPrepare();
  await waitFor(() =>
    expect(api.checkTopicContextReadiness).toHaveBeenCalledTimes(1),
  );
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
  headerPrepare("Сборка");
  await screen.findByRole("heading", { name: "Запустить сборку" });
  await act(async () => finish(null));
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  await waitFor(() => expect(api.buildContext.mock.calls[0]?.[0]).toBe("p"));
  expect(api.discover).not.toHaveBeenCalled();
  expect(
    screen.getByRole("heading", { name: "Запустить сборку" }),
  ).toBeTruthy();
});
it("does not publish a late exact-owner readiness reply after selecting B", async () => {
  let finish!: (value: any) => void;
  const feature = {
    ...owner,
    topic: "feature",
    branch: "feature",
    contextId: `ctx-${"c".repeat(64)}`,
  };
  api.listTopicContexts.mockResolvedValue([owner, feature]);
  api.resolveTopicContext.mockImplementation(async (ref: any) =>
    ref.contextId === feature.contextId ? feature : owner,
  );
  api.checkTopicContextReadiness.mockImplementation(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  await mount();
  await cardPrepare();
  await waitFor(() =>
    expect(api.checkTopicContextReadiness).toHaveBeenCalled(),
  );
  await choose("feature");
  await act(async () => finish(owner));
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика feature" }),
  ).toBeTruthy();
  expect(api.selectTopicContext).toHaveBeenLastCalledWith(
    expect.objectContaining({ contextId: feature.contextId }),
  );
  expect(api.discover).not.toHaveBeenCalled();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("textbox", { name: "Что нужно сделать?" }),
  ).toBeNull();
  assertNoExecution();
});
it("blocks fresh pipeline intent during source preflight without asking ensure or mounting form", async () => {
  api.checkTopicContextReadiness.mockRejectedValue(
    Error(
      "Описание задачи выбранного топика не сохранено в Git. Сохраните данные задачи коммитом.",
    ),
  );
  await mount();
  await cardPrepare();
  expect((await screen.findByRole("alert")).textContent).toContain(
    "не сохранено в Git",
  );
  expect(api.checkTopicContextReadiness).toHaveBeenCalledExactlyOnceWith({
    projectId: "p",
    year: "2026",
    topic: "main",
    branch: "main",
  });
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.discover).not.toHaveBeenCalled();
  expect(api.readTopicTask).not.toHaveBeenCalled();
});
it("shows the exact readiness reason through the real renderer readRequest bridge path", async () => {
  const reason =
    "Описание задачи выбранного топика не сохранено в Git. Сохраните необходимые данные задачи коммитом в основной папке и повторите подготовку. Изменения в рабочую копию не переносятся.";
  api.readRequest = vi.fn(
    async (_id: string, method: string, args: unknown[]) => {
      if (method === "checkTopicContextReadiness")
        throw Error(
          `Error invoking remote method 'goga:read-request': Error: ${reason}`,
        );
      return api[method](...args);
    },
  );
  await mount();
  await cardPrepare();
  expect((await screen.findByRole("alert")).textContent).toBe(reason);
  expect(api.readRequest).toHaveBeenCalledWith(
    expect.any(String),
    "checkTopicContextReadiness",
    [{ projectId: "p", year: "2026", topic: "main", branch: "main" }],
  );
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.discover).not.toHaveBeenCalled();
  expect(api.readTopicTask).not.toHaveBeenCalled();
  expect(
    screen.queryByRole("textbox", { name: "Что нужно сделать?" }),
  ).toBeNull();
});

it("loads a single lightweight header catalog instead of the full board and keeps cached identities during refresh", async () => {
  const { writeCatalogCache } =
    await import("../src/renderer/topic-display-cache");
  writeCatalogCache(
    { id: "p", name: "Fixture", path: "/fixture/project" },
    { ...board(), year: String(new Date().getFullYear()) },
  );
  let finish!: (v: any) => void;
  api.readTopicCatalog = vi.fn(
    () =>
      new Promise((r) => {
        finish = r;
      }),
  );
  const view = render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Fixture" });
  fireEvent.click(screen.getByLabelText("Выбрать другой топик"));
  expect(
    await screen.findByText("feature", { selector: "strong" }),
  ).toBeTruthy();
  expect(api.readTopicBoard).not.toHaveBeenCalled();
  await act(async () =>
    finish({ ...board(), year: String(new Date().getFullYear()) }),
  );
  view.unmount();
});
it("restores the exact saved topic after remount only after host verification", async () => {
  const { writeWorkspaceSelection } =
    await import("../src/renderer/topic-display-cache");
  writeWorkspaceSelection(
    { id: "p", name: "Fixture", path: "/fixture/project" },
    owner as any,
  );
  let finish!: (v: any) => void;
  api.resolveTopicContext = vi.fn(
    () =>
      new Promise((r) => {
        finish = r;
      }),
  );
  render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Fixture" });
  await waitFor(() => expect(api.resolveTopicContext).toHaveBeenCalledOnce());
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(screen.getByLabelText("Открыть карточку топика main")).toBeTruthy();
  expect(api.selectTopicContext).not.toHaveBeenCalledWith(
    expect.objectContaining({ contextId: owner.contextId }),
  );
  await act(async () => finish(owner));
  await waitFor(() =>
    expect(api.selectTopicContext).toHaveBeenCalledWith(
      expect.objectContaining({ contextId: owner.contextId }),
    ),
  );
});
it("opens the detached topic from a header operation only when its verified Changes link is clicked", async () => {
  const { writeWorkspaceSelection } =
    await import("../src/renderer/topic-display-cache");
  const { contextRef } = await import("../src/renderer/topic-context");
  const ref = contextRef(owner);
  writeWorkspaceSelection(
    { id: "p", name: "Fixture", path: owner.projectPath },
    owner as any,
  );
  api.readGitWorkspace = vi.fn(async (scope: unknown) => ({
    scope,
    root: owner.path,
    revision: "a".repeat(64),
    head: "b".repeat(40),
    branch: null,
    operation: "rebase",
    files: [],
    upstream: null,
    ahead: 0,
    behind: 0,
  }));
  api.runRepositoryAction = vi.fn(async () => {
    api.resolveTopicContext.mockRejectedValue(Error("detached"));
    return {
      projectId: "p",
      contextId: owner.contextId,
      action: "update-base",
      status: "error",
      log: "Paused",
      error: "Paused",
      conflict: { scope: ref, operation: "rebase", paths: ["file"] },
    };
  });
  api.resolveTopicConflictContext = vi.fn(async () => ({
    record: { ...owner, state: "conflict", reason: "branch" },
    operation: "rebase",
  }));
  render(<App />);
  await openFirstProject();
  const update = await screen.findByRole("button", {
    name: "Обновить из base",
  });
  await waitFor(() => expect(update).toHaveProperty("disabled", false));
  fireEvent.click(update);
  const link = await screen.findByRole("button", { name: "Открыть изменения" });
  expect(api.resolveTopicConflictContext).not.toHaveBeenCalled();
  expect(screen.queryByRole("heading", { name: "Изменения" })).toBeNull();
  fireEvent.click(link);
  expect(
    await screen.findByRole("heading", { name: "Изменения" }),
  ).toBeTruthy();
  expect(api.resolveTopicConflictContext).toHaveBeenCalledWith(ref);
  await waitFor(() => expect(api.readGitWorkspace).toHaveBeenCalledWith(ref));
});
it("restores Changes for an owned interrupted rebase without granting normal working-copy access", async () => {
  const { writeWorkspaceSelection } =
    await import("../src/renderer/topic-display-cache");
  const { contextRef } = await import("../src/renderer/topic-context");
  writeWorkspaceSelection(
    { id: "p", name: "Fixture", path: owner.projectPath },
    owner as any,
  );
  const ref = contextRef(owner);
  let rebasing = true;
  api.resolveTopicContext.mockImplementation(async () => {
    if (rebasing) throw Error("strict writes unavailable in a detached rebase");
    return owner; // Continue/Abort does not allocate a new registry revision.
  });
  api.resolveTopicConflictContext = vi.fn(async () => ({
    record: { ...owner, state: "conflict", reason: "branch" },
    operation: "rebase",
  }));
  api.readGitWorkspace = vi.fn(async (scope: unknown) => ({
    scope,
    root: owner.path,
    revision: "a".repeat(64),
    head: "b".repeat(40),
    branch: rebasing ? null : owner.branch,
    operation: rebasing ? "rebase" : "none",
    files: [],
    conflicts: 0,
    upstream: null,
    ahead: 0,
    behind: 0,
  }));
  api.readGitSummary = vi.fn(async (scope: unknown) => ({
    scope,
    branch: null,
    changedFiles: 0,
    conflicts: 0,
  }));
  api.prepareGitRebaseOperation = vi.fn(async ({ scope, action }) => ({
    scope,
    action,
    root: owner.path,
    branch: owner.branch,
    operation: "rebase",
    backend: "merge",
    token: "d".repeat(64),
    head: "b".repeat(40),
    original: "c".repeat(40),
    paths: [],
    discardedResolutionPaths: [],
    effects: "Fixture",
    hooks: "disabled",
    expiresAt: Date.now() + 60000,
  }));
  api.executeGitRebaseOperation = vi.fn(async () => {
    rebasing = false;
    return {
      scope: ref,
      operation: "rebase",
      action: "abort",
      status: "success",
      changed: true,
      mutationStarted: true,
      worktreeRestored: true,
      indexPublished: true,
      headPublished: true,
      metadataCleared: true,
      recoveryStatus: "retained",
      recoveryPath: "/fixture/recovery",
      lockRetained: false,
      retainedLocks: [],
      uncheckedLocks: [],
      log: "Aborted",
      message: "Done",
    };
  });
  render(<App />);
  await openFirstProject();
  await waitFor(() =>
    expect(api.resolveTopicConflictContext).toHaveBeenCalledWith(ref),
  );
  expect(
    await screen.findByRole("heading", { name: "Изменения" }),
  ).toBeTruthy();
  await waitFor(() => expect(api.readGitWorkspace).toHaveBeenCalledWith(ref));
  expect(api.selectTopicContext).not.toHaveBeenCalledWith(ref);
  const abort = await screen.findByRole("button", { name: "Отменить rebase…" });
  await waitFor(() => expect(abort).toHaveProperty("disabled", false));
  fireEvent.click(abort);
  const confirmation = await screen.findByRole("dialog", {
    name: "Отменить rebase?",
  });
  const confirm = await within(confirmation).findByRole("button", {
    name: "Отменить rebase",
  });
  await waitFor(() => expect(confirm).toHaveProperty("disabled", false));
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(api.executeGitRebaseOperation).toHaveBeenCalledOnce(),
  );
  await waitFor(() => expect(api.selectTopicContext).toHaveBeenCalledWith(ref));
});
it("does not replace an unavailable saved copy with the primary folder", async () => {
  const { writeWorkspaceSelection } =
    await import("../src/renderer/topic-display-cache");
  writeWorkspaceSelection(
    { id: "p", name: "Fixture", path: "/fixture/project" },
    owner as any,
  );
  api.resolveTopicContext.mockRejectedValue(Error("Копия недоступна"));
  render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Fixture" });
  await waitFor(() => expect(api.resolveTopicContext).toHaveBeenCalled());
  expect(screen.getByLabelText("Открыть карточку топика main")).toBeTruthy();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
});
it("an explicit primary selection wins against a late restored owner", async () => {
  const { writeWorkspaceSelection, readWorkspaceSelection } =
    await import("../src/renderer/topic-display-cache");
  const p = { id: "p", name: "Fixture", path: "/fixture/project" };
  writeWorkspaceSelection(p, owner as any);
  let finish!: (v: any) => void;
  api.resolveTopicContext = vi.fn(
    () =>
      new Promise((r) => {
        finish = r;
      }),
  );
  render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Fixture" });
  await waitFor(() => expect(api.resolveTopicContext).toHaveBeenCalled());
  fireEvent.click(screen.getByLabelText("Выбрать другой топик"));
  fireEvent.click(screen.getByRole("row", { name: /Без топика/ }));
  await act(async () => finish(owner));
  expect(screen.queryByLabelText("Открыть карточку топика main")).toBeNull();
  expect(readWorkspaceSelection(p)).toBeNull();
});

it("retains the cached selector after refresh failure and loads only the display table on table navigation", async () => {
  const { writeCatalogCache } =
    await import("../src/renderer/topic-display-cache");
  const p = { id: "p", name: "Fixture", path: "/fixture/project" };
  writeCatalogCache(p, {
    projectId: "p",
    year: "2026",
    entries: [{ topic: "cached-only", branch: "cached-only", remote: false }],
    currentTopic: null,
  });
  api.readTopicCatalog = vi.fn(async () => {
    throw Error("catalog unavailable");
  });
  render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Fixture" });
  await waitFor(() => expect(api.readTopicCatalog).toHaveBeenCalled());
  expect(screen.queryByText(/catalog unavailable/)).toBeNull();
  expect(api.readTopicBoard).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  await screen.findByText(/catalog unavailable/);
  expect(
    screen.getByRole("button", { name: "Повторить загрузку топиков" }),
  ).toBeTruthy();
  expect(screen.getByText("cached-only", { selector: "strong" })).toBeTruthy();
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Найти топик" }), {
    key: "Escape",
  });
  expect(screen.queryByText(/catalog unavailable/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  await waitFor(() =>
    expect(api.readTopicTable).toHaveBeenCalledWith("p", "2026"),
  );
  expect(api.readTopicBoard).not.toHaveBeenCalled();
});
it("persists an explicit picker selection across a fresh App mount", async () => {
  const { readWorkspaceSelection } =
    await import("../src/renderer/topic-display-cache");
  const p = { id: "p", name: "Fixture", path: "/fixture/project" };
  // The header may render before its asynchronous topic catalog is ready.
  // Keep the first reply pending until after the picker opens to expose that race.
  const catalog = { ...board(), year: String(new Date().getFullYear()) };
  let finishCatalog!: (value: typeof catalog) => void;
  api.readTopicCatalog = vi.fn().mockResolvedValue(catalog);
  api.readTopicCatalog.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishCatalog = resolve;
      }),
  );
  const first = render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Fixture" });
  await waitFor(() => expect(api.readTopicCatalog).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  expect(screen.queryByRole("row", { name: /^main/ })).toBeNull();
  finishCatalog(catalog);
  fireEvent.click(await screen.findByRole("row", { name: /^main/ }));
  await waitFor(() =>
    expect(readWorkspaceSelection(p)?.contextId).toBe(owner.contextId),
  );
  first.unmount();
  api.resolveTopicContext.mockClear();
  api.ensureTopicContext.mockClear();
  render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Fixture" });
  await waitFor(() => expect(api.resolveTopicContext).toHaveBeenCalled());
  expect(screen.getByLabelText("Открыть карточку топика main")).toBeTruthy();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
});
it("restores each project independently and keeps explicit primary for the other project", async () => {
  const { writeWorkspaceSelection } =
    await import("../src/renderer/topic-display-cache");
  writeWorkspaceSelection(
    { id: "p", name: "Fixture", path: "/fixture/project" },
    null,
  );
  const q = {
    ...owner,
    projectId: "q",
    projectPath: "/fixture/second",
    topic: "second-topic",
  };
  writeWorkspaceSelection(
    { id: "q", name: "Second", path: "/fixture/second" },
    q as any,
  );
  api.resolveTopicContext.mockResolvedValue(q);
  render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Fixture" });
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Second" }));
  await screen.findByLabelText("Открыть карточку топика second-topic");
  await waitFor(() =>
    expect(api.resolveTopicContext).toHaveBeenCalledWith(
      expect.objectContaining({ projectId: "q" }),
    ),
  );
  fireEvent.click(screen.getByRole("button", { name: "Fixture" }));
  await screen.findByRole("heading", { name: "Fixture" });
  expect(screen.getByRole("button", { name: "Без топика" })).toBeTruthy();
});
it("rejects a different revision returned during saved-owner restoration", async () => {
  const { writeWorkspaceSelection } =
    await import("../src/renderer/topic-display-cache");
  writeWorkspaceSelection(
    { id: "p", name: "Fixture", path: "/fixture/project" },
    owner as any,
  );
  api.resolveTopicContext.mockResolvedValue({
    ...owner,
    revision: "00000000-0000-4000-8000-000000000002",
  });
  render(<App />);
  await openFirstProject();
  await screen.findByText(/Не удалось восстановить выбранный топик/);
  expect(screen.getByLabelText("Открыть карточку топика main")).toBeTruthy();
  expect(
    api.selectTopicContext.mock.calls.every(([ref]: any) => ref === null),
  ).toBe(true);
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
});
it("keeps an explicitly selected missing clone across restart instead of primary", async () => {
  const missing = { ...owner, state: "missing" };
  api.listTopicContexts.mockResolvedValue([missing]);
  const first = render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Fixture" });
  await waitFor(() => expect(api.listTopicContexts).toHaveBeenCalled());
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.click(screen.getByRole("row", { name: /^main/ }));
  await screen.findByLabelText("Открыть карточку топика main");
  first.unmount();
  api.resolveTopicContext.mockRejectedValue(Error("missing"));
  render(<App />);
  await openFirstProject();
  await screen.findByText(/Не удалось восстановить выбранный топик/);
  expect(screen.getByLabelText("Открыть карточку топика main")).toBeTruthy();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
});

it.each([
  "resolveTopicContext",
  "ensureTopicContext",
  "checkTopicContextReadiness",
])(
  "shows only the shared spinner during %s, then reveals failure and retry",
  async (method) => {
    if (method === "resolveTopicContext")
      api.listTopicContexts.mockResolvedValue([owner]);
    let fail!: (error: Error) => void;
    api[method].mockReturnValue(
      new Promise((_, reject) => {
        fail = reject;
      }),
    );
    await mount();
    await cardPrepare();
    const spinner = screen.getByRole("status", { name: "Подготовка запуска" });
    expect(spinner.querySelector(".loading-spinner")).toBeTruthy();
    expect(spinner.textContent).toBe("");
    expect(
      screen.queryByRole("button", { name: "К запускам топика" }),
    ).toBeNull();
    expect(screen.queryByText("Подготавливаем рабочую копию…")).toBeNull();
    expect(
      screen.queryByRole("heading", { name: "Подготовка конвейера" }),
    ).toBeNull();
    await act(async () => fail(Error("Fixture preparation failed")));
    expect(screen.getByRole("alert").textContent).toContain(
      "Fixture preparation failed",
    );
    expect(
      screen.queryByRole("status", { name: "Подготовка запуска" }),
    ).toBeNull();
    expect(
      screen
        .getByRole("button", { name: "Повторить подготовку" })
        .hasAttribute("disabled"),
    ).toBe(false);
    assertNoExecution();
  },
);

it.each([
  "listTopicContexts",
  "checkTopicContextReadiness",
  "resolveTopicContext",
])(
  "removes the preparation spinner after a never-settling %s times out",
  async (method) => {
    if (method === "resolveTopicContext")
      api.listTopicContexts.mockResolvedValue([owner]);
    let finish!: (value: any) => void;
    api[method].mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    vi.useFakeTimers();
    try {
      render(<App />);
      // Fake timers deliberately never tick here: drain the initial catalog
      // promises, then enter the workspace without a real-time waitFor.
      await act(async () => {});
      fireEvent.click(screen.getByRole("button", { name: "Fixture" }));
      await act(async () => {});
      fireEvent.click(screen.getByRole("button", { name: "Топики" }));
      await act(async () => {});
      fireEvent.click(
        screen.getByRole("button", { name: "Открыть топик main" }),
      );
      fireEvent.click(
        screen.getByRole("button", { name: "Подготовить запуск" }),
      );
      await act(async () => {});
      expect(
        screen.getByRole("status", { name: "Подготовка запуска" }),
      ).toBeTruthy();
      await act(async () => {
        await vi.advanceTimersByTimeAsync(300_001);
      });
      expect(
        screen.queryByRole("status", { name: "Подготовка запуска" }),
      ).toBeNull();
      expect(screen.getByRole("alert").textContent).toMatch(
        /время ожидания|больше 300 с/,
      );
      await act(async () =>
        finish(method === "listTopicContexts" ? [owner] : owner),
      );
      expect(
        screen.queryByRole("status", { name: "Подготовка запуска" }),
      ).toBeNull();
      expect(api.discover).not.toHaveBeenCalled();
      assertNoExecution();
    } finally {
      vi.useRealTimers();
    }
  },
);

it("opens a verified selected clone form without repeating physical preparation or readiness", async () => {
  api.listTopicContexts.mockResolvedValue([owner]);
  await mount();
  await choose("main");
  api.resolveTopicContext.mockClear();
  api.checkTopicContextReadiness.mockReturnValue(new Promise(() => {}));
  api.resolveTopicContext.mockReturnValue(new Promise(() => {}));
  headerPrepare();
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  expect(api.checkTopicContextReadiness).not.toHaveBeenCalled();
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.discover).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({
      contextId: owner.contextId,
      revision: owner.revision,
    }),
    { forLaunchForm: true },
  );
  expect(api.readTopicTask).toHaveBeenCalledWith(
    expect.objectContaining({
      context: expect.objectContaining({ contextId: owner.contextId }),
    }),
  );
  assertNoExecution();
});

it.each(["discover", "readTopicTask", "preview"])(
  "settles the direct ready-clone form loader on %s failure",
  async (method) => {
    api.listTopicContexts.mockResolvedValue([owner]);
    await mount();
    await choose("main");
    api[method].mockRejectedValue(Error("Fixture direct form load failed"));
    headerPrepare();
    await screen.findByText("Fixture direct form load failed");
    expect(
      screen.queryByRole("status", { name: "Подготовка запуска" }),
    ).toBeNull();
    expect(
      screen.queryByRole("status", { name: "Загружаем параметры конвейера…" }),
    ).toBeNull();
    expect(api.checkTopicContextReadiness).not.toHaveBeenCalled();
    assertNoExecution();
  },
);
