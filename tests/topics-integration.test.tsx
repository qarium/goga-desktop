import { selectCatalog } from "./helpers/select-catalog";
import "./helpers/overview-browser-fixture";
// @vitest-environment jsdom
import { installHistoryWorker } from "./helpers/history-worker";
import { openPrototypeLaunch } from "./helpers/prototype-context-fixture";
import {
  worktreeContextRef,
  type WorktreeRecord,
} from "../src/shared/worktrees";
import { TopicCard } from "../src/renderer/TopicCard";
import { createTopicsStore } from "../src/renderer/topics-model";
import React from "react";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  cleanup,
  act,
  render,
  screen,
  fireEvent,
  waitFor,
  within,
} from "@testing-library/react";
import type { TopicTarget } from "../src/shared/topics";
import { topicTargetSchema } from "../src/shared/topics-schema";
import { openFirstProject } from "./helpers/open-first-project";
import { App } from "../src/renderer/App";
import { ExistingTopicLaunchForm as LaunchForm } from "./helpers/existing-pipeline-draft";
import { createDraftStore } from "../src/renderer/task-drafts";
const p = { id: "p", name: "Project", path: "/fixture" };
const a = {
  topic: "feature-a",
  branch: "feature/a",
  remote: false,
  current: true,
  statuses: ["todo"],
  todo: "A",
  divergence: null,
};
const b = {
  ...a,
  topic: "feature-b",
  branch: "feature/b",
  current: false,
  todo: "B",
};
const board = {
  projectId: "p",
  year: "2026",
  revision: "v",
  currentBranch: a.branch,
  currentTopic: a,
  baseRef: "main",
  branches: ["main", a.branch, b.branch],
  dirty: false,
  active: false,
  entries: [
    { ...a, hosts: [a.branch] },
    { ...b, hosts: [b.branch] },
  ],
  records: [a, b],
  remoteEntries: [],
  remoteRecords: [],
};
const ownerA: WorktreeRecord = {
  projectId: "p",
  year: "2026",
  topic: a.topic,
  branch: a.branch,
  contextId: `ctx-${"a".repeat(64)}`,
  revision: "00000000-0000-4000-8000-000000000001",
  repositoryKey: "c".repeat(64),
  projectPath: p.path,
  gitCommonDir: `${p.path}/.git`,
  path: "/fixture-copies/a",
  ownership: "managed",
  state: "ready",
  storageKind: "clone",
};
const ownerB: WorktreeRecord = {
  ...ownerA,
  topic: b.topic,
  branch: b.branch,
  contextId: `ctx-${"b".repeat(64)}`,
  revision: "00000000-0000-4000-8000-000000000002",
  path: "/fixture-copies/b",
};
let focusRun!: (id: string) => void;
let api: any;
beforeEach(() => {
  // Explicit table preference for table/context regression scenarios.
  localStorage.setItem("goga.desktop.topicsBoard.v1.p", JSON.stringify({ schemaVersion: 1, view: "table", columns: [], statusCategory: {} }));
  installHistoryWorker();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  api = {
    listProjects: vi.fn(async () => [p]),
    runs: vi.fn(async () => []),
    selectRun: vi.fn(async () => {}),
    onRuns: () => () => {},
    onFocusRun: (cb: typeof focusRun) => {
      focusRun = cb;
      return () => {};
    },
    onViewError: () => () => {},
    readTopicBoard: vi.fn(async (scope: string | { projectId: string }) => ({
      ...board,
      projectId: typeof scope === "string" ? scope : scope.projectId,
    })),
    listTopicContexts: vi.fn(async (id: string) =>
      id === "p" ? [ownerA, ownerB] : [],
    ),
    ensureTopicContext: vi.fn(async (identity) => {
      const record = [ownerA, ownerB].find(
        (owner) =>
          owner.projectId === identity.projectId &&
          owner.topic === identity.topic &&
          owner.branch === identity.branch,
      );
      if (!record) throw Error("Unknown fixture context");
      expect(identity).toEqual({
        projectId: "p",
        year: "2026",
        topic: record.topic,
        branch: record.branch,
      });
      return record;
    }),
    resolveTopicContext: vi.fn(async (ref) => {
      const record = [ownerA, ownerB].find(
        (owner) => owner.contextId === ref.contextId,
      );
      if (!record) throw Error("Unknown fixture owner");
      expect(ref).toEqual(worktreeContextRef(record));
      return record;
    }),
    checkTopicContextReadiness: vi.fn(async (ref) => ({
      ...([ownerA, ownerB].find((owner) => owner.contextId === ref.contextId) ??
        ownerA),
      ...ref,
    })),
    selectTopicContext: vi.fn(async () => {}),
    topicSyncStatus: vi.fn(async (ref) => {
      const record = [ownerA, ownerB].find(
        (owner) => owner.contextId === ref.contextId,
      );
      if (!record) throw Error("Unknown fixture sync owner");
      expect(ref).toEqual(worktreeContextRef(record));
      return {
        projectId: ref.projectId,
        contextId: ref.contextId,
        revision: ref.revision,
        status: "synced",
        waitingRunIds: [],
        reasons: [],
        updatedAt: "2026-10-19T00:00:00Z",
      };
    }),
    contextDeletionRecovery: vi.fn(async () => null),
    readTopicDetails: vi.fn(async (_p, _y, t) => ({
      projectId: "p",
      year: "2026",
      target: t,
      text: "Original",
      version: "v",
      exists: true,
      editable: t.topic === a.topic,
    })),
    discover: vi.fn(async () => ({
      pipelines: [
        { id: "one", name: "One", description: "", project: true },
        { id: "two", name: "Two", description: "", project: true },
      ],
      topics: [a, b],
      branches: board.branches,
      currentBranch: a.branch,
      baseRef: "main",
      workflows: [],
      profiles: [],
    })),
    preview: vi.fn(async () => ({
      token: "preview",
      stages: [{ id: "build", title: "Build" }],
      workflow: null,
      profile: null,
    })),
    readTopicTask: vi.fn(async () => ({
      text: "Original",
      version: "tv",
      exists: true,
      path: "todo.md",
    })),
    launch: vi.fn(),
    checkoutBranch: vi.fn(),
  };
  api.readProjectSettings ??= vi.fn(async () => ({
    value: { executable: "goga", profile: "", env: [] },
    version: "fixture-home",
    profiles: [],
  }));
  api.readTopicTable = api.readTopicBoard;
  api.readTopicOverview = api.readTopicDetails;
  window.goga = api;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const currentYear = () => String(new Date().getFullYear());
function displayTable(projectId: string, year: string) {
  const name = `row-${projectId}-${year}`;
  const row = {
    ...a,
    topic: name,
    branch: name,
    current: false,
    hosts: [name],
  };
  return {
    ...board,
    projectId,
    year,
    entries: [row],
    records: [row],
    currentTopic: null,
  };
}
function installTableProjects() {
  const q = {
    id: "table-q",
    name: "Other table project",
    path: "/fixture/other-table",
  };
  api.listProjects.mockResolvedValue([p, q]);
  api.listTopicContexts.mockResolvedValue([]);
  api.readTopicCatalog = vi.fn(async (projectId: string, year: string) => ({
    projectId,
    year,
    entries: [],
    currentTopic: null,
  }));
  localStorage.setItem(
    "goga.desktop.topicsBoard.v1." + q.id,
    JSON.stringify({
      schemaVersion: 1,
      view: "table",
      columns: [],
      statusCategory: {},
    }),
  );
  return q;
}

it("starts the display table when entering a project and reuses both the pending read and its result on navigation", async () => {
  installTableProjects();
  const year = currentYear();
  let finish!: () => void;
  api.readTopicTable = vi.fn(
    () =>
      new Promise((resolve) => {
        finish = () => resolve(displayTable(p.id, year));
      }),
  );
  render(<App />);
  await openFirstProject();
  await waitFor(() =>
    expect(api.readTopicTable).toHaveBeenCalledExactlyOnceWith(p.id, year),
  );
  expect(screen.queryByRole("button", { name: "Обновить список" })).toBeNull();
  const topics = () =>
    fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  const overview = () =>
    fireEvent.click(screen.getByRole("button", { name: "Проект" }));
  topics();
  overview();
  topics();
  await act(async () => finish());
  const row = { name: `Открыть топик row-${p.id}-${year}` };
  expect(await screen.findByRole("button", row)).toBeTruthy();
  overview();
  topics();
  expect(screen.getByRole("button", row)).toBeTruthy();
  expect(api.readTopicTable).toHaveBeenCalledTimes(1);
  const refresh = screen.getByRole("button", { name: "Обновить список" });
  fireEvent.click(refresh);
  fireEvent.click(refresh);
  expect(screen.getByRole("button", row)).toBeTruthy();
  expect(api.readTopicTable).toHaveBeenCalledTimes(2);
  await act(async () => finish());
  expect(api.readTopicTable).toHaveBeenCalledTimes(2);
  expect(api.readTopicBoard).not.toHaveBeenCalled();
});

it("never displays a different year's rows while loading, or a late former project's table", async () => {
  const q = installTableProjects();
  const year = currentYear(),
    previousYear = String(Number(year) - 1);
  let finishOld!: () => void;
  api.readTopicTable = vi.fn((projectId: string, requestedYear: string) =>
    projectId === p.id && requestedYear === previousYear
      ? new Promise((resolve) => {
          finishOld = () => resolve(displayTable(projectId, requestedYear));
        })
      : Promise.resolve(displayTable(projectId, requestedYear)),
  );
  render(<App />);
  await openFirstProject();
  fireEvent.click(await screen.findByRole("button", { name: "Топики" }));
  const pRow = { name: `Открыть топик row-${p.id}-${year}` };
  expect(await screen.findByRole("button", pRow)).toBeTruthy();
  fireEvent.change(screen.getByRole("textbox", { name: "Год" }), {
    target: { value: previousYear },
  });
  await waitFor(() =>
    expect(api.readTopicTable).toHaveBeenCalledWith(p.id, previousYear),
  );
  expect(screen.queryByRole("button", pRow)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: q.name }));
  await waitFor(() =>
    expect(api.readTopicTable).toHaveBeenCalledWith(q.id, year),
  );
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  const qRow = { name: `Открыть топик row-${q.id}-${year}` };
  expect(await screen.findByRole("button", qRow)).toBeTruthy();
  await act(async () => finishOld());
  expect(screen.getByRole("button", qRow)).toBeTruthy();
  expect(
    screen.queryByRole("button", {
      name: `Открыть топик row-${p.id}-${previousYear}`,
    }),
  ).toBeNull();
});

it("polls from another section of the active project but not on Home, in a hidden window or for parked projects", async () => {
  const q = installTableProjects();
  const year = currentYear();
  api.readTopicTable = vi.fn(async (id: string, year: string) =>
    displayTable(id, year),
  );
  vi.useFakeTimers();
  const visibility = vi
    .spyOn(document, "visibilityState", "get")
    .mockReturnValue("visible");
  const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
  try {
    render(<App />);
    await act(async () => {});
    const side = within(screen.getByRole("complementary"));
    const tick = () =>
      act(async () => {
        await vi.advanceTimersByTimeAsync(60_001);
      });
    await tick();
    expect(api.readTopicTable).not.toHaveBeenCalled();
    fireEvent.click(side.getByRole("button", { name: p.name }));
    await act(async () => {});
    expect(api.readTopicTable).toHaveBeenCalledExactlyOnceWith(p.id, year);
    await tick();
    expect(api.readTopicTable.mock.calls).toEqual([
      [p.id, year],
      [p.id, year],
    ]);
    fireEvent.click(side.getByRole("button", { name: q.name }));
    await act(async () => {});
    await tick();
    expect(api.readTopicTable.mock.calls.slice(2)).toEqual([
      [q.id, year],
      [q.id, year],
    ]);
    fireEvent.click(screen.getByRole("button", { name: "Топики" }));
    const row = { name: `Открыть топик row-${q.id}-${year}` };
    const before = screen.getByRole("button", row);
    visibility.mockReturnValue("hidden");
    hidden.mockReturnValue(true);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    await tick();
    expect(api.readTopicTable).toHaveBeenCalledTimes(4);
    let finishResume!: () => void;
    api.readTopicTable.mockImplementationOnce(() => new Promise(resolve => {
      finishResume = () => resolve(displayTable(q.id, year));
    }));
    visibility.mockReturnValue("visible");
    hidden.mockReturnValue(false);
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(api.readTopicTable.mock.calls.slice(4)).toEqual([[q.id, year]]);
    expect(screen.getByRole("button", row)).toBe(before);
    await act(async () => finishResume());
    fireEvent.click(side.getByRole("button", { name: "Главная" }));
    await tick();
    expect(api.readTopicTable).toHaveBeenCalledTimes(5);
  } finally {
    cleanup();
    visibility.mockRestore();
    hidden.mockRestore();
    vi.useRealTimers();
  }
});

it("navigates board/card back to launch without losing task or pipeline or running/checkout", async () => {
  render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Project" });
  await openPrototypeLaunch();
  const task = await screen.findByRole("textbox", {
    name: "Что нужно сделать?",
  });
  await waitFor(() =>
    expect((task as HTMLTextAreaElement).value).toBe("Original"),
  );
  fireEvent.change(task, { target: { value: "Unsaved launch" } });
  selectCatalog(screen.getByRole("combobox", { name: "Конвейер" }), "two");
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Открыть топик feature-a" }),
  );
  expect(
    screen.queryByRole("button", { name: "Подготовить запуск" }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Закрыть карточку" }));
  await openPrototypeLaunch();
  expect(
    (
      (await screen.findByRole("textbox", {
        name: "Что нужно сделать?",
      })) as HTMLTextAreaElement
    ).value,
  ).toBe("Unsaved launch");
  expect(
    (screen.getByRole("combobox", { name: "Конвейер" }) as HTMLButtonElement)
      .value,
  ).toBe("two");
  expect(api.discover).toHaveBeenLastCalledWith(worktreeContextRef(ownerA), { forLaunchForm: true });
  expect(api.launch).not.toHaveBeenCalled();
  expect(api.checkoutBranch).not.toHaveBeenCalled();
});
it("prepares requested local target and refuses to replace its dirty launch draft", async () => {
  const store = createDraftStore();
  store.tasks.set(JSON.stringify([p.id, "existing", b.branch, b.topic]), {
    text: "Kept draft",
    document: {
      text: "Original",
      version: "tv",
      exists: true,
      path: "todo.md",
    },
    status: "ready",
    error: "",
  });
  render(
    <LaunchForm
      project={p}
      draftStore={store}
      preparedTopic={{ target: b, text: "Card text", nonce: 1 }}
      onCancel={() => {}}
      onLaunched={() => {}}
    />,
  );
  await waitFor(() =>
    expect(
      (
        screen.getByRole("textbox", {
          name: "Что нужно сделать?",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("Kept draft"),
  );
  expect(api.checkoutBranch).not.toHaveBeenCalled();
  expect(api.launch).not.toHaveBeenCalled();
});
it("run tab shows its own topic without duplicating the branch or context-bar labels", async () => {
  const run = {
    id: "run",
    projectId: "p",
    pipeline: "one",
    topic: b.topic,
    branch: b.branch,
    status: "running",
    url: "http://localhost:1000",
    dashboardOpened: true,
    startedAt: "2026-10-19T00:00:00Z",
    workflow: null,
    profile: null,
    taskSnapshot: {
      text: "Snapshot B",
      year: "2026",
      topic: b.topic,
      branch: b.branch,
    },
  };
  api.runs.mockResolvedValue([run]);
  render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Project" });
  act(() => focusRun("run"));
  await screen.findByRole("tab", { name: /one · feature-b/ });
  const tab = screen.getByRole("tab", {
    name: "one · feature-b · feature/b",
    selected: true,
  });
  expect(tab.textContent).toContain(b.topic);
  expect(tab.textContent).not.toContain(b.branch);
  const bar = screen
    .getByLabelText("Путь выбранного контекста")
    .closest(".run-context")!;
  expect(bar.querySelector(".run-topic, .run-branch")).toBeNull();
  expect(
    within(bar as HTMLElement).queryByRole("button", {
      name: /^Топик запуска/,
    }),
  ).toBeNull();
  expect(api.readTopicDetails).not.toHaveBeenCalled();
  await waitFor(() => expect(api.selectRun).toHaveBeenLastCalledWith(run.id));
});

it("retains a manually selected owner and its independent draft across project navigation", async () => {
  api.listProjects.mockResolvedValue([
    p,
    { ...p, id: "other", name: "Other project" },
  ]);
  render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Project" });
  await openPrototypeLaunch();
  await screen.findByRole("textbox", { name: "Что нужно сделать?" });
  fireEvent.change(
    screen.getByRole("textbox", { name: "Что нужно сделать?" }),
    {
      target: { value: "Owner A draft" },
    },
  );
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.click(await screen.findByRole("row", { name: /^feature-b / }));
  await screen.findByRole("button", {
    name: "Открыть карточку топика feature-b",
  });
  await openPrototypeLaunch();
  await waitFor(() =>
    expect(
      (
        screen.getByRole("textbox", {
          name: "Что нужно сделать?",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("Original"),
  );
  fireEvent.change(
    screen.getByRole("textbox", { name: "Что нужно сделать?" }),
    {
      target: { value: "Owner B draft" },
    },
  );
  fireEvent.click(screen.getByRole("button", { name: "Other project" }));
  fireEvent.click(screen.getByRole("button", { name: "Project" }));
  await openPrototypeLaunch();
  await waitFor(() =>
    expect(
      (
        screen.getByRole("textbox", {
          name: "Что нужно сделать?",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("Owner B draft"),
  );
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика feature-b" }),
  ).toBeTruthy();
  expect(api.discover).toHaveBeenLastCalledWith(worktreeContextRef(ownerB), { forLaunchForm: true });
  expect(api.resolveTopicContext).toHaveBeenCalledWith(
    worktreeContextRef(ownerB),
  );
  expect(api.launch).not.toHaveBeenCalled();
  expect(api.checkoutBranch).not.toHaveBeenCalled();
});

it("refresh updates the native board without changing explicit Without topic selection", async () => {
  render(<App />);
  await openFirstProject();
  await screen.findByRole("button", { name: "Без топика" });
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  await screen.findByRole("button", { name: "Открыть топик feature-b" });
  api.readTopicBoard.mockResolvedValue({
    ...board,
    currentTopic: b,
    currentBranch: b.branch,
  });
  fireEvent.click(screen.getByRole("button", { name: "Обновить список" }));
  await waitFor(() =>
    expect(api.readTopicBoard.mock.calls.length).toBeGreaterThan(2),
  );
  expect(screen.getByRole("button", { name: "Без топика" })).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Открыть карточку топика feature-b" }),
  ).toBeNull();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
});

it("standalone preparation popup edits the same memory task without saving a project file", async () => {
  render(<StandalonePreparationPopup />);
  await waitFor(() =>
    expect(
      (
        screen.getByRole("textbox", {
          name: "Что нужно сделать?",
        }) as HTMLTextAreaElement
      ).value,
    ).toBe("Original"),
  );
  fireEvent.click(screen.getByRole("button", { name: /Выбрано для запуска:/ }));
  fireEvent.change(
    await screen.findByRole("textbox", { name: "Задача подготовки запуска" }),
    { target: { value: "Edited in shared card" } },
  );
  fireEvent.click(screen.getByRole("button", { name: "Закрыть карточку" }));
  expect(
    (
      screen.getByRole("textbox", {
        name: "Что нужно сделать?",
      }) as HTMLTextAreaElement
    ).value,
  ).toBe("Edited in shared card");
  expect(api.launch).not.toHaveBeenCalled();
});
it("standalone cannot open a preparation card with an unresolved task editor callback", async () => {
  let resolve!: (doc: any) => void;
  const pendingTask = new Promise((r) => {
    resolve = r;
  });
  api.readTopicTask.mockReturnValue(pendingTask);
  render(<StandalonePreparationPopup />);
  await waitFor(() => expect(api.readTopicTask).toHaveBeenCalled());
  expect(
    screen.queryByRole("button", { name: /Выбрано для запуска:/ }),
  ).toBeNull();
  const link = screen
    .getAllByRole("button", { hidden: true })
    .find((e) => e.textContent?.includes("Выбрано для запуска:"))!;
  expect((link as HTMLButtonElement).disabled).toBe(true);
  fireEvent.click(link);
  expect(screen.queryByRole("dialog")).toBeNull();
  await act(async () => {
    resolve({ text: "Loaded", version: "v", exists: true, path: "todo.md" });
  });
  await waitFor(() => expect((link as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(link);
  fireEvent.change(
    await screen.findByRole("textbox", { name: "Задача подготовки запуска" }),
    { target: { value: "Kept after async read" } },
  );
  fireEvent.click(screen.getByRole("button", { name: "Закрыть карточку" }));
  expect(
    (
      screen.getByRole("textbox", {
        name: "Что нужно сделать?",
      }) as HTMLTextAreaElement
    ).value,
  ).toBe("Kept after async read");
});

it.each(["local"])(
  "opens %s board card through strict production target validation",
  async (mode) => {
    const remote = { ...b, branch: "origin/feature/b", remote: true };
    const snapshot =
      mode === "remote"
        ? {
            ...board,
            entries: [{ ...a, hosts: [a.branch] }],
            records: [a],
            remoteEntries: [{ ...remote, hosts: [remote.branch] }],
            remoteRecords: [remote],
          }
        : board;
    api.readTopicBoard.mockResolvedValue(snapshot);
    api.readTopicDetails.mockImplementation(
      async (
        _p: string,
        _y: string,
        target: { topic: string; branch: string; remote: boolean },
      ) => ({
        projectId: "p",
        year: "2026",
        target: topicTargetSchema.parse(target),
        text: "Validated full task",
        version: "a".repeat(64),
        exists: true,
        editable: !target.remote,
      }),
    );
    render(<App />);
    await openFirstProject();
    fireEvent.click(await screen.findByRole("button", { name: "Топики" }));
    if (mode === "remote")
      fireEvent.click(
        await screen.findByRole("switch", { name: "Только удалённые ветки" }),
      );
    await screen.findByRole("button", { name: "Открыть топик feature-b" });
    if (mode === "per-host")
      fireEvent.click(
        screen.getByRole("switch", { name: "Состояния по веткам" }),
      );
    fireEvent.click(
      screen.getByRole("button", { name: "Открыть топик feature-b" }),
    );
    const dialog = await screen.findByRole("dialog", { name: "feature-b" });
    await waitFor(() =>
      expect(within(dialog).queryByText("Загружаем топик…")).toBeNull(),
    );
    expect(within(dialog).queryByRole("alert")?.textContent ?? "").toBe("");
    expect(api.readTopicDetails).toHaveBeenCalledWith(
      mode === "remote" ? "p" : worktreeContextRef(ownerB),
      "2026",
      {
        topic: "feature-b",
        branch: mode === "remote" ? remote.branch : b.branch,
        remote: mode === "remote",
      },
    );
    expect(await within(dialog).findByText("Validated full task")).toBeTruthy();
  },
);

function StandalonePreparationPopup() {
  const [popup, setPopup] = React.useState<{
    target: TopicTarget;
    text: string;
    newTopic: boolean;
    edit: (text: string) => void;
  } | null>(null);
  const store = React.useRef(createTopicsStore());
  return (
    <>
      <LaunchForm
        project={p}
        suspended={Boolean(popup)}
        onCancel={() => {}}
        onLaunched={() => {}}
        onOpenTopic={(target, text, newTopic, edit) =>
          setPopup({ target, text, newTopic, edit })
        }
      />
      {popup && (
        <TopicCard
          project={p}
          year="2026"
          target={popup.target}
          board={board}
          store={store.current}
          context={{
            kind: "preparation",
            text: popup.text,
            newTopic: popup.newTopic,
            edit: popup.edit,
          }}
          onClose={() => setPopup(null)}
          onChanged={() => {}}
          onPrepare={() => {}}
        />
      )}
    </>
  );
}

it("switches from a table row through the existing context validation and pins it when returning", async () => {
  render(<App />);
  await openFirstProject();
  fireEvent.click(await screen.findByRole("button", { name: "Топики" }));
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Переключиться на топик feature-b",
    }),
  );
  await screen.findByRole("button", {
    name: "Открыть карточку топика feature-b",
  });
  expect(api.resolveTopicContext).toHaveBeenCalledWith(
    worktreeContextRef(ownerB),
  );
  expect(api.checkoutBranch).not.toHaveBeenCalled();
  expect(api.launch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  const row = screen
    .getByRole("button", { name: "Открыть топик feature-b" })
    .closest("tr")!;
  expect(row.getAttribute("aria-current")).toBe("true");
  expect(row.parentElement?.firstElementChild).toBe(row);
});

it("exposes Artifacts only from the header selector, never from the topics table", async () => {
  api.listHistoryArtifacts = vi.fn(async () => []);
  render(<App />);
  await openFirstProject();
  await screen.findByRole("heading", { name: "Project" });
  const picker = await screen.findByRole("button", {
    name: "Выбрать другой топик",
  });
  await waitFor(() =>
    expect((picker as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(picker);
  fireEvent.click(await screen.findByRole("row", { name: /^feature-b / }));
  fireEvent.click(
    await screen.findByRole("button", {
      name: "Открыть карточку топика feature-b",
    }),
  );
  fireEvent.click(await screen.findByRole("tab", { name: "Артефакты" }));
  await screen.findByText("Артефактов пока нет");
  expect(api.listHistoryArtifacts).toHaveBeenCalledWith(
    worktreeContextRef(ownerB),
    "2026",
    "feature-b",
    topicTargetSchema.parse({
      topic: b.topic,
      branch: b.branch,
      remote: false,
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Закрыть карточку" }));
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Открыть топик feature-b" }),
  );
  expect(screen.queryByRole("tab", { name: "Артефакты" })).toBeNull();
});
