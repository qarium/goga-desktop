import "./helpers/overview-browser-fixture";
import { useViewActive } from "../src/renderer/RetainedViews";
// @vitest-environment jsdom
import React, { useState } from "react";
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
import { t } from "../src/shared/i18n";
import { contextRef } from "../src/renderer/topic-context";
import type { ScopeRef } from "../src/shared/context";
vi.mock("../src/renderer/ProjectSettings", () => ({
  ProjectSettings: ({ owner, project }: any) => {
    const [mountedOwner] = useState(owner?.contextId ?? project.id);
    return (
      <div
        data-testid={useViewActive() ? "settings" : "retained-settings"}
        data-owner={JSON.stringify(owner ?? null)}
        data-mounted-owner={mountedOwner}
      >
        Settings owner
      </div>
    );
  },
  ProjectSettingsConfirmation: () => null,
}));
vi.mock("../src/renderer/TerminalSurface", () => ({
  TerminalSurface: ({focusRequest,session}: {focusRequest?:{pending:boolean}; session:{sessionId:string}}) => (
    <div data-testid="terminal-screen" data-session={session.sessionId} data-requested-focus={!!focusRequest?.pending}>Terminal screen</div>
  ),
}));
function terminalFixture() {
  const projects = new Set<string>();
  const snapshot = (scope: any) => {
    const projectId = typeof scope === "string" ? scope : scope.projectId;
    const context =
      typeof scope === "string"
        ? { kind: "primary", projectId }
        : { kind: "topic", ...scope };
    const tab = {
      id: `common-${projectId}`,
      projectId,
      name: "console",
      scope: { kind: "common" },
    };
    return {
      revision: "v",
      context,
      initialized: projects.has(projectId),
      tabs: projects.has(projectId) ? [tab] : [],
      selectedId: projects.has(projectId) ? tab.id : null,
      sessions: projects.has(projectId)
        ? [
            {
              tabId: tab.id,
              sessionId: `${tab.id}-${typeof scope === "string" ? "primary" : scope.contextId}`,
              generation: "g",
              state: "running",
              context,
            },
          ]
        : [],
    };
  };
  return {
    onChanged: () => () => {},
    request: vi.fn(async (r: any) => {
      if (r.kind === "initialize")
        projects.add(typeof r.scope === "string" ? r.scope : r.scope.projectId);
      if (r.kind === "read" || r.kind === "initialize")
        return snapshot(r.scope);
      throw Error(`Unexpected terminal request: ${r.kind}`);
    }),
  };
}
const completions = new Map<string, (run: any, stale: boolean) => void>();
vi.mock("../src/renderer/LaunchForm", () => ({
  LaunchForm: ({ owner, onLaunched, onLaunchStarted, blocked }: any) => {
    completions.set(`pipeline:${owner?.contextId ?? "primary"}`, (run, stale) => {
      // This stub settles an accepted launch directly; preserve the real form's
      // synchronous submission notification before delivering its result.
      onLaunchStarted?.();
      // Presentation admission is driven by App's effects, not this stub's
      // synthetic write promise. Awaiting it inside act would prevent the very
      // commit/effects that settle that independent UI phase.
      void onLaunched(run, stale);
    });
    return (
      <textarea
        aria-label="Pipeline draft"
        disabled={!!blocked}
        data-owner={JSON.stringify(owner ?? null)}
      />
    );
  },
}));
vi.mock("../src/renderer/BuildForm", () => ({
  BuildForm: ({ owner, onLaunched, blocked }: any) => {
    completions.set(`build:${owner?.contextId ?? "primary"}`, onLaunched);
    return (
      <textarea
        aria-label="Build draft"
        disabled={!!blocked}
        data-owner={JSON.stringify(owner ?? null)}
      />
    );
  },
  createBuildDrafts: () => new Map(),
  BuildCleanConfirmation: () => null,
}));
const ownerA = {
  projectId: "p",
  year: "2026",
  topic: "alpha",
  branch: "feature/alpha",
  contextId: `ctx-${"a".repeat(64)}`,
  revision: "00000000-0000-4000-8000-000000000001",
  repositoryKey: "c".repeat(64),
  projectPath: "/fixture/project",
  gitCommonDir: "/fixture/project/.git",
  path: "/fixture/copies/a",
  storageKind: "clone",
  ownership: "managed",
  state: "ready",
};
const ownerB = {
  ...ownerA,
  topic: "beta",
  branch: "feature/beta",
  contextId: `ctx-${"b".repeat(64)}`,
  path: "/fixture/copies/b",
};
let api: any;
let focusRun: (id: string) => void;
let emitRuns: (runs: any[]) => void;
beforeEach(() => {
  // Explicit table preference for table/context regression scenarios.
  localStorage.setItem("goga.desktop.topicsBoard.v1.p", JSON.stringify({ schemaVersion: 1, view: "table", columns: [], statusCategory: {} }));
  completions.clear();
  api = {
    listProjects: vi.fn(async () => [
      { id: "p", name: "Fixture", path: "/fixture/project" },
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
    stopRun: vi.fn(async () => {}),
    closeRun: vi.fn(async () => true),
    selectTopicContext: vi.fn(async () => {}),
    cancelRead: vi.fn(async () => {}),
    readTopicBoard: vi.fn(async () => ({
      projectId: "p",
      year: "2026",
      revision: "b",
      currentTopic: {
        topic: "native-topic",
        branch: "current-branch",
        remote: false,
      },
      currentBranch: "current-branch",
      entries: [ownerA, ownerB].map((o) => ({
        topic: o.topic,
        branch: o.branch,
        remote: false,
      })),
      records: [],
      remoteEntries: [],
      remoteRecords: [],
    })),
    listTopicContexts: vi.fn(async () => [ownerA, ownerB]),
    ensureTopicContext: vi.fn(),
    resolveTopicContext: vi.fn(async (ref: any) =>
      ref.contextId === ownerA.contextId ? ownerA : ownerB,
    ),
    checkTopicContextReadiness: vi.fn(async (ref: any) =>
      ref.contextId === ownerA.contextId ? ownerA : ownerB,
    ),
    checkoutBranch: vi.fn(),
    launch: vi.fn(),
    launchBuild: vi.fn(),
  };
  window.goga = api;
});
afterEach(cleanup);
async function mount() {
  render(<App />);
  await openFirstProject();
  fireEvent.click(await screen.findByRole("button", { name: "Настройки проекта" }));
  await screen.findByTestId("settings");
  await waitFor(() => expect(api.listTopicContexts).toHaveBeenCalled());
}
async function choose(name: string) {
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.click(
    screen.getByRole("row", { name: new RegExp(`^${name}( |$)`) }),
  );
  await waitFor(() => expect(screen.queryByRole("grid")).toBeNull());
  await screen.findByRole("button", {
    name: name === "Без топика" ? name : `Открыть карточку топика ${name}`,
  });
}
it.each(["primary", "same revision", "refreshed revision", "different path"] as const)(
  "restores only the matching chat after visiting another project (%s)",
  async (scenario) => {
    api.listProjects.mockResolvedValue([
      { id: "p", name: "Fixture", path: "/fixture/project" },
      { id: "q", name: "Another project", path: "/fixture/other" },
    ]);
    let record = ownerA;
    const primary = scenario === "primary";
    api.listTopicContexts.mockImplementation(async (projectId: string) => projectId === "p" ? [record, ownerB] : []);
    api.assistant = {
      listConnections: vi.fn(async () => [{ id: "agent", name: "Assistant fixture", agent: "claude" }]),
      open: vi.fn(async (scope: ScopeRef | null, connection: string) => {
        expect(connection).toBe("agent");
        if (scope === "q") return { handle: "other", generation: 0, messages: [] };
        if (!primary && (!scope || typeof scope === "string" || scope.revision !== record.revision))
          throw Error("Working copy changed");
        expect(scope).toEqual(primary ? "p" : contextRef(record));
        return {
          handle: "original-chat",
          generation: 0,
          messages: [{ role: "assistant", text: "Saved reply from the original workspace" }],
        };
      }),
      clear: vi.fn(),
      beginReset: vi.fn(),
      cancel: vi.fn(),
      send: vi.fn(),
    };
    await mount();
    if (!primary) await choose("alpha");
    fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
    await screen.findByText("Saved reply from the original workspace");
    fireEvent.click(screen.getByRole("button", { name: "Another project" }));
    await waitFor(() => expect(api.assistant.open).toHaveBeenLastCalledWith("q", "agent"));
    expect(screen.queryByText("Saved reply from the original workspace")).toBeNull();
    if (scenario === "refreshed revision" || scenario === "different path")
      record = {
        ...ownerA,
        revision: "00000000-0000-4000-8000-000000000002",
        ...(scenario === "different path" && { path: "/fixture/replacement" }),
      };
    fireEvent.click(screen.getByRole("button", { name: "Fixture" }));
    if (scenario === "different path") {
      await screen.findByText("Working copy changed");
      expect(screen.queryByText("Saved reply from the original workspace")).toBeNull();
      expect(api.assistant.open).not.toHaveBeenCalledWith(contextRef(record), "agent");
    } else {
      await screen.findByText("Saved reply from the original workspace");
      expect(api.assistant.open).toHaveBeenLastCalledWith(primary ? "p" : contextRef(record), "agent");
    }
    expect(api.assistant.clear).not.toHaveBeenCalled();
    expect(api.assistant.beginReset).not.toHaveBeenCalled();
    expect(api.assistant.cancel).not.toHaveBeenCalled();
    expect(api.assistant.send).not.toHaveBeenCalled();
  },
);

it.each(["Проект", "Настройки проекта", "Терминал", "Топики"])(
  "keeps %s selected through primary, A, B and primary topic transitions",
  async (label) => {
    api.terminal = terminalFixture();
    api.listOverviewDirectory = vi.fn(async (_scope: any, path: string) => ({
      path,
      entries: [],
      truncated: false,
    }));
    api.readOverviewSchema = vi.fn(async () => []);
    await mount();
    fireEvent.click(screen.getByRole("button", { name: label }));
    for (const topic of ["alpha", "beta", "Без топика"]) {
      await choose(topic);
      expect(
        screen
          .getByRole("button", { name: label })
          .getAttribute("aria-pressed"),
      ).toBe("true");
      if (label === "Проект") {
        const scope =
          topic === "Без топика"
            ? "p"
            : expect.objectContaining({
                contextId:
                  topic === "alpha" ? ownerA.contextId : ownerB.contextId,
              });
        await waitFor(() =>
          expect(api.readOverviewSchema).toHaveBeenCalledWith(scope),
        );
        expect(
          screen
            .getByRole("region", { name: "Обзор проекта" })
            .closest("[hidden]"),
        ).toBeNull();
      }
      if (label === "Настройки проекта") {
        const expected =
          topic === "Без топика"
            ? null
            : topic === "alpha"
              ? ownerA.contextId
              : ownerB.contextId;
        const owner = JSON.parse(screen.getByTestId("settings").dataset.owner!);
        expect(owner?.contextId ?? null).toBe(expected);
      }
    }
    expect(api.ensureTopicContext).not.toHaveBeenCalled();
    expect(api.checkoutBranch).not.toHaveBeenCalled();
    expect(api.launch).not.toHaveBeenCalled();
    expect(api.launchBuild).not.toHaveBeenCalled();
    expect(api.stopRun).not.toHaveBeenCalled();
    expect(api.closeRun).not.toHaveBeenCalled();
  },
);
function settings() {
  fireEvent.click(screen.getByRole("button", { name: "Настройки проекта" }));
}
function launch(kind: string) {
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  fireEvent.click(
    screen.getByRole("menuitem", { name: new RegExp(`^${kind}`) }),
  );
}
it("starts explicitly Without topic, never inferring the native current topic or clone", async () => {
  await mount();
  expect(screen.getByRole("button", { name: "Без топика" }).textContent).toBe(
    "Без топика",
  );
  expect(
    screen.queryByRole("button", {
      name: "Открыть карточку топика native-topic",
    }),
  ).toBeNull();
  expect(screen.getByTestId("settings").dataset.owner).toBe("null");
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  expect(api.checkoutBranch).not.toHaveBeenCalled();
});
it("mounts settings on exact A then B then explicit primary scope, without a separate documents route", async () => {
  await mount();
  for (const owner of [ownerA, ownerB]) {
    await choose(owner.topic);
    settings();
    const view = await screen.findByTestId("settings");
    expect(JSON.parse(view.dataset.owner!)).toEqual({
      projectId: owner.projectId,
      year: owner.year,
      topic: owner.topic,
      branch: owner.branch,
      contextId: owner.contextId,
      revision: owner.revision,
    });
    expect(view.dataset.mountedOwner).toBe(owner.contextId);
    expect(
      screen.queryByRole("button", { name: "Файлы и конфигурация топика" }),
    ).toBeNull();
  }
  await choose("Без топика");
  expect(screen.getByTestId("settings").dataset.owner).toBe("null");
  expect(screen.getByTestId("settings").dataset.mountedOwner).toBe("p");
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.checkoutBranch).not.toHaveBeenCalled();
});
it.each([
  ["Конвейер", "Pipeline draft"],
  ["Сборка", "Build draft"],
])(
  "primary %s opens the existing no-owner form without ensure or resolve",
  async (kind, label) => {
    await mount();
    launch(kind);
    expect((await screen.findByLabelText(label)).dataset.owner).toBe("null");
    expect(api.ensureTopicContext).not.toHaveBeenCalled();
    expect(api.resolveTopicContext).not.toHaveBeenCalled();
    expect(api.checkTopicContextReadiness).not.toHaveBeenCalled();
    expect(api.checkoutBranch).not.toHaveBeenCalled();
  },
);
it("does not route an unavailable selected clone to primary settings or launch", async () => {
  api.listTopicContexts.mockResolvedValue([{ ...ownerA, state: "missing" }]);
  await mount();
  await choose("alpha");
  settings();
  expect(screen.queryByTestId("settings")).toBeNull();
  expect(screen.getByRole("status").textContent).toContain("недоступна");
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  expect(
    screen
      .getByRole("menuitem", { name: /^Конвейер/ })
      .hasAttribute("disabled"),
  ).toBe(true);
  expect(screen.queryByLabelText("Pipeline draft")).toBeNull();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
});
it("keeps mounted A and primary preparation drafts bound to their captured owners", async () => {
  await mount();
  await choose("alpha");
  launch("Конвейер");
  const a = await screen.findByLabelText("Pipeline draft");
  fireEvent.change(a, { target: { value: "Captured A" } });
  await choose("Без топика");
  launch("Конвейер");
  const forms = screen.getAllByLabelText("Pipeline draft");
  expect(forms).toHaveLength(2);
  expect(forms[0]).toBe(a);
  expect(JSON.parse(a.dataset.owner!).contextId).toBe(ownerA.contextId);
  expect((a as HTMLTextAreaElement).value).toBe("Captured A");
  expect(forms[1].dataset.owner).toBe("null");
});

it("shows primary history and activity only for ownerless runs of this project", async () => {
  api.runs.mockResolvedValue([
    {
      id: "primary",
      projectId: "p",
      pipeline: "primary-pipeline",
      topic: "native-topic",
      branch: "current-branch",
      status: "running",
      startedAt: "2026-10-20T10:00:00Z",
    },
    {
      id: "clone",
      projectId: "p",
      pipeline: "clone-pipeline",
      topic: ownerA.topic,
      branch: ownerA.branch,
      context: ownerA,
      status: "running",
      startedAt: "2026-10-20T10:00:00Z",
    },
    {
      id: "foreign",
      projectId: "q",
      pipeline: "foreign-pipeline",
      topic: "other",
      branch: "other",
      status: "running",
      startedAt: "2026-10-20T10:00:00Z",
    },
  ]);
  await mount();
  const runs = screen.getByRole("button", { name: "Запуски" });
  expect(runs.querySelector(".context-active-count")?.textContent).toBe("1");
  fireEvent.click(runs);
  expect(
    screen.getByRole("button", { name: "Открыть запуск primary-pipeline" }),
  ).toBeTruthy();
  expect(
    screen.queryByRole("button", { name: "Открыть запуск clone-pipeline" }),
  ).toBeNull();
  expect(
    screen.queryByRole("button", { name: "Открыть запуск foreign-pipeline" }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  expect(
    screen
      .getByRole("menuitem", { name: /^Конвейер/ })
      .hasAttribute("disabled"),
  ).toBe(false);
});

it("keeps Without topic usable even without clone APIs or a readable topic catalog", async () => {
  delete api.ensureTopicContext;
  delete api.resolveTopicContext;
  api.readTopicBoard.mockRejectedValue(Error("Catalog unavailable"));
  render(<App />);
  await openFirstProject();
  fireEvent.click(await screen.findByRole("button", { name: "Настройки проекта" }));
  await screen.findByTestId("settings");
  fireEvent.click(screen.getByRole("button", { name: "Без топика" }));
  expect(screen.getByRole("row", { name: /^Без топика / })).toBeTruthy();
  fireEvent.click(screen.getByRole("row", { name: /^Без топика / }));
  launch("Сборка");
  expect((await screen.findByLabelText("Build draft")).dataset.owner).toBe(
    "null",
  );
});

it.each([
  ["legacy marker on a clone", { compatibility: "legacy-linked" }],
  ["external owner", { ownership: "external" }],
  ["unfinished preparation", { preparation: "pending" }],
  ["deleted owner", { deletedAt: "2026-10-20T00:00:00Z" }],
  ["invalid owner reference", { contextId: "invalid-owner" }],
])(
  "never loads primary settings/forms for a historical %s",
  async (_label, change) => {
    const invalid = { ...ownerA, ...change };
    api.listTopicContexts.mockResolvedValue([invalid]);
    api.runs.mockResolvedValue([
      {
        id: "invalid-history",
        projectId: "p",
        pipeline: "verify",
        topic: invalid.topic,
        branch: invalid.branch,
        context: invalid,
        status: "exited",
        startedAt: "2026-10-20T10:00:00Z",
        output: { text: "Historical output", truncated: false },
      },
    ]);
    await mount();
    await act(async () => focusRun("invalid-history"));
    settings();
    expect(screen.queryByTestId("settings")).toBeNull();
    expect(
      screen.getByRole("region", { name: "Контекст недоступен" }),
    ).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    expect(
      screen
        .getByRole("menuitem", { name: /^Конвейер/ })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(
      screen
        .getByRole("menuitem", { name: /^Сборка/ })
        .hasAttribute("disabled"),
    ).toBe(true);
    expect(api.ensureTopicContext).not.toHaveBeenCalled();
    expect(api.resolveTopicContext).not.toHaveBeenCalled();
  },
);

const ownedRun = (id: string, owner?: typeof ownerA) => ({
  id,
  projectId: "p",
  kind: "pipeline",
  pipeline: id,
  topic: owner?.topic ?? "primary",
  branch: owner?.branch ?? "main",
  ...(owner ? { context: owner } : {}),
  status: "running",
  url: `http://127.0.0.1:8000/${id}`,
  startedAt: "2026-10-21T10:00:00Z",
});
async function openRun(id: string) {
  fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
  fireEvent.click(
    await screen.findByRole("button", { name: `Открыть запуск ${id}` }),
  );
}
it("shows only the selected owner's open run tabs and restores them without closing or stopping runs", async () => {
  api.runs.mockResolvedValue([
    ownedRun("primary"),
    ownedRun("run-a", ownerA),
    ownedRun("run-b", ownerB),
  ]);
  await mount();
  await openRun("primary");
  await choose("alpha");
  expect(screen.queryByRole("tab", { name: /^primary ·/ })).toBeNull();
  await openRun("run-a");
  await choose("beta");
  expect(screen.queryByRole("tab", { name: /^run-a ·/ })).toBeNull();
  await waitFor(() => expect(api.selectRun).toHaveBeenLastCalledWith(null));
  await openRun("run-b");
  await choose("alpha");
  expect(screen.queryByRole("tab", { name: /^run-b ·/ })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: /^run-a ·/ }));
  await waitFor(() => expect(api.selectRun).toHaveBeenLastCalledWith("run-a"));
  await choose("Без топика");
  expect(screen.queryByRole("tab", { name: /^run-a ·/ })).toBeNull();
  expect(screen.getByRole("tab", { name: /^primary ·/ })).toBeTruthy();
  expect(api.stopRun).not.toHaveBeenCalled();
  expect(api.closeRun).not.toHaveBeenCalled();
});

it("clears only confirmed history tabs without stopping runs or moving a later-selected workspace", async () => {
  HTMLDialogElement.prototype.showModal = function () { this.open = true; };
  HTMLDialogElement.prototype.close = function () { this.open = false; };
  const rows = [
    { ...ownedRun("done-a", ownerA), status: "exited" },
    ownedRun("live-a", ownerA),
    ownedRun("live-b", ownerB),
  ];
  api.runs.mockResolvedValue(rows);
  let finish!: (value: { removedRunIds: string[]; retained: [] }) => void;
  api.clearRunHistory = vi.fn(() => new Promise(resolve => { finish = resolve; }));
  await mount(); await choose("alpha"); await openRun("done-a");
  fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
  fireEvent.click(screen.getByRole("button", { name: "Очистить историю…" }));
  fireEvent.click(within(screen.getByRole("dialog", { name: "Очистить историю конвейеров?" })).getByRole("button", { name: "Очистить историю" }));
  expect(api.clearRunHistory).toHaveBeenCalledWith({ scope: expect.objectContaining({ contextId: ownerA.contextId }), kind: "pipeline", runIds: ["done-a"] });
  await choose("beta"); await openRun("live-b");
  // A later catalogue delivery must survive the cleanup's delayed response.
  act(() => emitRuns([...rows, ownedRun("new-b", ownerB)]));
  await act(async () => finish({ removedRunIds: ["done-a"], retained: [] }));
  expect(screen.getByRole("button", { name: "Открыть карточку топика beta" })).toBeTruthy();
  expect(screen.getByRole("tab", { selected: true }).getAttribute("aria-label")).toMatch(/^live-b ·/);
  expect(api.stopRun).not.toHaveBeenCalled(); expect(api.closeRun).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
  expect(await screen.findByRole("button", { name: "Открыть запуск new-b" })).toBeTruthy();
  await choose("alpha");
  expect(screen.queryByRole("tab", { name: /^done-a ·/ })).toBeNull();
  expect(screen.queryByRole("button", { name: "Открыть запуск done-a" })).toBeNull();
  expect(screen.getByRole("button", { name: "Открыть запуск live-a" })).toBeTruthy();
});
it("filters draft tabs by owner while retaining their mounted drafts across A/B/primary switches", async () => {
  await mount();
  launch("Конвейер");
  const primary = await screen.findByLabelText("Pipeline draft");
  fireEvent.change(primary, { target: { value: "primary text" } });
  await choose("alpha");
  expect(screen.queryByRole("tab", { name: "Новый запуск" })).toBeNull();
  launch("Конвейер");
  await screen.findByRole("tab", { name: /Новый конвейер · alpha/ });
  const alpha = screen
    .getAllByLabelText("Pipeline draft")
    .find((e) => e.dataset.owner !== "null")!;
  fireEvent.change(alpha, { target: { value: "alpha text" } });
  await choose("beta");
  expect(
    screen.queryByRole("tab", { name: /Новый конвейер · alpha/ }),
  ).toBeNull();
  launch("Сборка");
  await screen.findByRole("tab", { name: /Новая сборка · beta/ });
  await choose("alpha");
  expect(screen.queryByRole("tab", { name: /Новая сборка · beta/ })).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: /Новый конвейер · alpha/ }));
  expect(alpha.closest('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(
    false,
  );
  expect((alpha as HTMLTextAreaElement).value).toBe("alpha text");
  expect(primary.closest('[role="tabpanel"]')?.hasAttribute("hidden")).toBe(
    true,
  );
  await choose("Без топика");
  fireEvent.click(screen.getByRole("tab", { name: "Новый запуск" }));
  expect((primary as HTMLTextAreaElement).value).toBe("primary text");
});
it("keeps Project open and remounts it in the selected scope with its actual path", async () => {
  const a = { ...ownerA, path: "/Users/fixture/.goga/desktop/clones/a" };
  api.listTopicContexts.mockResolvedValue([a, ownerB]);
  api.resolveTopicContext.mockImplementation(async (r: any) =>
    r.topic === a.topic ? a : ownerB,
  );
  api.checkTopicContextReadiness.mockImplementation(async (r: any) =>
    r.contextId === a.contextId ? a : ownerB,
  );
  await mount();
  await choose("alpha");
  expect(screen.getByTestId("settings").dataset.mountedOwner).toBe(a.contextId);
  let path = screen.getByLabelText("Путь выбранного контекста");
  expect(path.textContent).toBe("~/.goga/desktop/clones/a");
  expect(path.title).toBe(a.path);
  await choose("beta");
  expect(screen.getByTestId("settings").dataset.mountedOwner).toBe(
    ownerB.contextId,
  );
  expect(screen.getByLabelText("Путь выбранного контекста").textContent).toBe(
    ownerB.path,
  );
  await choose("Без топика");
  expect(screen.getByTestId("settings").dataset.mountedOwner).toBe("p");
  expect(screen.getByLabelText("Путь выбранного контекста").textContent).toBe(
    "/fixture/project",
  );
});
it("does not display a foreign clone when the selected primary run disappears", async () => {
  const primary = ownedRun("primary"),
    foreign = ownedRun("run-a", ownerA);
  api.runs.mockResolvedValue([primary, foreign]);
  await mount();
  await openRun("primary");
  await act(async () => emitRuns([foreign]));
  await waitFor(() => expect(api.selectRun).toHaveBeenLastCalledWith(null));
  expect(screen.queryByRole("tab", { name: /^run-a ·/ })).toBeNull();
  expect(screen.getByRole("button", { name: "Без топика" })).toBeTruthy();
});

it.each(["pipeline", "build"])(
  "a late %s launch stays registered but cannot navigate from B back to A",
  async (kind) => {
    await mount();
    await choose("alpha");
    launch(kind === "build" ? "Сборка" : "Конвейер");
    await waitFor(() =>
      expect(completions.has(`${kind}:${ownerA.contextId}`)).toBe(true),
    );
    const complete = completions.get(`${kind}:${ownerA.contextId}`)!;
    await choose("beta");
    settings();
    await act(async () =>
      complete(
        {
          ...ownedRun("late-a", ownerA),
          kind,
          build:
            kind === "build" ? { planPath: "late-a", clean: false } : undefined,
        },
        false,
      ),
    );
    expect(screen.getByTestId("settings").dataset.mountedOwner).toBe(
      ownerB.contextId,
    );
    expect(screen.getByLabelText("Путь выбранного контекста").textContent).toBe(
      ownerB.path,
    );
    expect(screen.queryByRole("tab")).toBeNull();
    expect(api.selectRun).not.toHaveBeenCalledWith("late-a");
    await choose("alpha");
    fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
    if (kind === "build")
      fireEvent.click(screen.getByRole("button", { name: "Сборка" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Открыть запуск late-a" }),
    );
    expect(screen.getByRole("tab", { selected: true })).toBeTruthy();
  },
);

it.each(["primary", "clone"])(
  "allows many pipelines plus one build in %s, retaining independent form gates",
  async (scope) => {
    const owner = scope === "clone" ? ownerA : undefined;
    const pipeline = ownedRun("pipeline-1", owner);
    api.runs.mockResolvedValue([pipeline]);
    await mount();
    if (owner) await choose("alpha");
    launch("Конвейер");
    const pipelineDraft = await screen.findByLabelText("Pipeline draft");
    expect(pipelineDraft.hasAttribute("disabled")).toBe(false);
    launch("Сборка");
    const buildDraft = await screen.findByLabelText("Build draft");
    expect(buildDraft.hasAttribute("disabled")).toBe(false);
    const build = {
      ...ownedRun("build-1", owner),
      kind: "build",
      build: { planPath: "plan.md", clean: false },
    };
    await act(async () => emitRuns([pipeline, build]));
    expect(buildDraft.hasAttribute("disabled")).toBe(true);
    launch("Конвейер");
    expect(pipelineDraft.hasAttribute("disabled")).toBe(false);
    fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
    expect(screen.queryByRole("menuitem", { name: /^Сборка/ })).toBeNull();
    expect(screen.getByText("Сборка уже выполняется")).toBeTruthy();
    await act(async () => emitRuns([pipeline, { ...build, status: "exited" }]));
    fireEvent.click(screen.getByRole("menuitem", { name: /^Сборка/ }));
    expect(buildDraft.hasAttribute("disabled")).toBe(false);
    expect(api.stopRun).not.toHaveBeenCalled();
  },
);
it.each(["primary", "clone"])(
  "permits repeating a finished build alongside pipelines but not another build in %s",
  async (scope) => {
    const owner = scope === "clone" ? ownerA : undefined;
    const pipeline = ownedRun("pipeline", owner);
    const finished = {
      ...ownedRun("finished", owner),
      kind: "build",
      status: "exited",
      build: { planPath: "plan.md", clean: false },
    };
    api.runs.mockResolvedValue([pipeline, finished]);
    await mount();
    if (owner) await choose("alpha");
    fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
    fireEvent.click(screen.getByRole("button", { name: "Сборка" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Открыть запуск plan.md" }),
    );
    const repeat = screen.getByRole<HTMLButtonElement>("button", {
      name: "Повторить сборку",
    });
    expect(repeat.disabled).toBe(false);
    await act(async () =>
      emitRuns([
        pipeline,
        finished,
        { ...finished, id: "active-build", status: "starting" },
      ]),
    );
    expect(repeat.disabled).toBe(true);
  },
);
it("opens the full Terminal while pinned and returns the dock to its previous state without replacing the session", async () => {
  api.terminal = terminalFixture();
  await mount();
  const tabs = screen.getByRole("tablist", {name: "Разделы проекта"});
  const terminal = () => within(tabs).getByRole("button", {name: "Терминал"});
  const settings = () => within(tabs).getByRole("button", {name: "Настройки проекта"});
  const panel = () => screen.queryByRole("region", {name: "Панель терминала"});
  const pin = "Закрепить терминал снизу", unpin = "Открепить терминал";
  function checkFull() {
    expect(terminal().getAttribute("aria-pressed")).toBe("true");
    expect(panel()).toBeNull();
    expect(screen.getAllByTestId("terminal-screen")).toHaveLength(1);
  }
  fireEvent.click(terminal());
  await screen.findByTestId("terminal-screen");
  fireEvent.click(screen.getByRole("button", {name: pin}));
  checkFull();
  expect(screen.getByRole("button", {name: unpin}).getAttribute("aria-pressed")).toBe("true");
  fireEvent.click(settings());
  const dock = await screen.findByRole("region", {name: "Панель терминала"});
  expect(within(dock).getByRole("tab", {name: /console/})).toBeTruthy();
  expect(within(dock).getByTestId("terminal-screen").dataset.requestedFocus).toBe("false");

  fireEvent.click(terminal());
  checkFull();
  expect(screen.getByTestId("terminal-screen").dataset.requestedFocus).toBe("true");
  fireEvent.click(settings());
  fireEvent.click(within(dock).getByRole("button", {name: "Свернуть панель терминала"}));
  expect(screen.queryByTestId("terminal-screen")).toBeNull();
  fireEvent.click(terminal());
  await screen.findByTestId("terminal-screen");
  checkFull();
  fireEvent.click(settings());
  expect(within(dock).getByRole("button", {name: "Развернуть панель терминала"})).toBeTruthy();
  expect(screen.queryByTestId("terminal-screen")).toBeNull();

  fireEvent.click(terminal());
  await screen.findByTestId("terminal-screen");
  fireEvent.click(screen.getByRole("button", {name: unpin}));
  checkFull();
  expect(screen.getByRole("button", {name: pin}).getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(settings());
  expect(panel()).toBeNull();
  const calls = api.terminal.request.mock.calls.map(([op]: any) => op.kind);
  expect(calls.filter((kind:string)=>kind==="initialize")).toHaveLength(1);
  expect(calls).not.toContain("close");
  expect(calls).not.toContain("restart");
});

it.each([false,true])("hides the pinned terminal on both global pages and restores its prior state (collapsed=%s)", async (collapsed) => {
  api.terminal = terminalFixture();
  await mount();
  await choose("alpha");
  fireEvent.click(screen.getByRole("button", {name:"Терминал"}));
  const initial = (await screen.findByTestId("terminal-screen")).dataset.session;
  expect(initial).toBe(`common-p-${ownerA.contextId}`);
  fireEvent.click(screen.getByRole("button", {name:"Закрепить терминал снизу"}));
  fireEvent.click(screen.getByRole("button", {name:"Настройки проекта"}));
  const dock = () => screen.getByRole("region", {name:"Панель терминала"});
  if (collapsed) fireEvent.click(within(dock()).getByRole("button", {name:"Свернуть панель терминала"}));
  for (const name of ["Главная","Настройки"]) {
    fireEvent.click(screen.getByRole("button", {name}));
    expect(screen.queryByRole("region", {name:"Панель терминала"})).toBeNull();
    expect(screen.queryByTestId("terminal-screen")).toBeNull();
    expect(screen.queryByRole("button", {name:"Развернуть панель терминала"})).toBeNull();
    fireEvent.click(screen.getByRole("button", {name:"Fixture"}));
    if (collapsed) {
      expect(within(dock()).getByRole("button", {name:"Развернуть панель терминала"})).toBeTruthy();
    } else {
      expect((await within(dock()).findByTestId("terminal-screen")).dataset.session).toBe(initial);
    }
  }
  if (collapsed) fireEvent.click(within(dock()).getByRole("button", {name:"Развернуть панель терминала"}));
  expect((await within(dock()).findByTestId("terminal-screen")).dataset.session).toBe(initial);
  expect(api.terminal.request.mock.calls.filter(([r]:any) => r.kind==="initialize")).toHaveLength(1);
  expect(api.terminal.request.mock.calls.some(([r]:any) => ["restart","close"].includes(r.kind))).toBe(false);
});

it("switches the pinned terminal to the destination project's or topic's shell after leaving Home", async () => {
  api.terminal = terminalFixture();
  api.listProjects.mockResolvedValue([
    {id:"p",name:"Fixture",path:"/fixture/project"},
    {id:"q",name:"Another project",path:"/fixture/other"},
  ]);
  await mount();
  await choose("alpha");
  fireEvent.click(screen.getByRole("button", {name:"Терминал"}));
  await screen.findByTestId("terminal-screen");
  fireEvent.click(screen.getByRole("button", {name:"Закрепить терминал снизу"}));
  fireEvent.click(screen.getByRole("button", {name:"Настройки проекта"}));
  const session = async () => (await within(screen.getByRole("region", {name:"Панель терминала"})).findByTestId("terminal-screen")).dataset.session;
  expect(await session()).toBe(`common-p-${ownerA.contextId}`);
  fireEvent.click(screen.getByRole("button",{name:"Главная"}));
  fireEvent.click(screen.getByRole("button",{name:"Another project"}));
  expect(await session()).toBe("common-q-primary");
  fireEvent.click(screen.getByRole("button",{name:"Fixture"}));
  expect(await session()).toBe(`common-p-${ownerA.contextId}`);
  await choose("Без топика");
  expect(await session()).toBe("common-p-primary");
});

it("takes the pinned terminal to the selected run's topic and does not open a shell for a missing working copy", async () => {
  api.terminal = terminalFixture();
  api.listTopicContexts.mockResolvedValue([ownerA, {...ownerB, state:"missing"}]);
  api.runs.mockResolvedValue([ownedRun("alpha-run", ownerA), ownedRun("missing-run", ownerB)]);
  await mount();
  fireEvent.click(screen.getByRole("button", {name:"Терминал"}));
  await screen.findByTestId("terminal-screen");
  fireEvent.click(await screen.findByRole("button", {name:"Закрепить терминал снизу"}));
  await act(async () => focusRun("alpha-run"));
  const dock = screen.getByRole("region", {name:"Панель терминала"});
  expect((await within(dock).findByTestId("terminal-screen")).dataset.session).toBe(`common-p-${ownerA.contextId}`);
  await waitFor(() => expect(api.terminal.request).toHaveBeenCalledWith(expect.objectContaining({
    kind:"read", scope:expect.objectContaining({contextId:ownerA.contextId}),
  })));
  api.terminal.request.mockClear();
  await act(async () => focusRun("missing-run"));
  await within(dock).findByRole("alert");
  expect(within(dock).queryByTestId("terminal-screen")).toBeNull();
  expect(api.terminal.request.mock.calls.filter(([request]: any) => ["read","open","initialize"].includes(request.kind))).toHaveLength(0);
  fireEvent.click(within(dock).getByRole("button",{name:"Открепить терминал"}));
  expect(screen.queryByRole("region",{name:"Панель терминала"})).toBeNull();
});

it("orders project sections with Settings last and follows terminal context without affecting run tabs", async () => {
  api.terminal = terminalFixture();
  await mount();
  const nav = screen.getByRole("tablist", { name: "Разделы проекта" });
  expect(
    within(nav)
      .getAllByRole("button")
      .slice(0, 5)
      .map((b) => b.textContent),
  ).toEqual(["Проект", "Процессы", "Терминал", "Топики", "Настройки"]);
  for (const label of ["Проект", "Процессы", "Терминал", "Топики", "Настройки проекта"]) {
    expect(
      within(nav)
        .getByRole("button", { name: label })
        .querySelector('svg[aria-hidden="true"]'),
    ).toBeTruthy();
  }
  fireEvent.click(screen.getByRole("button", { name: "Терминал" }));
  await screen.findByTestId("terminal-screen");
  await choose("alpha");
  await waitFor(() =>
    expect(api.terminal.request).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: "read",
        scope: expect.objectContaining({ contextId: ownerA.contextId }),
      }),
    ),
  );
  expect(
    screen
      .getByRole("button", { name: "Терминал" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
  await screen.findByTestId("terminal-screen");
  expect(
    screen.getByRole("tab", { name: /console — Общий терминал/ }),
  ).toBeTruthy();
  expect(
    api.terminal.request.mock.calls.filter(
      ([r]: any) => r.kind === "initialize",
    ),
  ).toHaveLength(1);
  const reads = api.terminal.request.mock.calls.length;
  await choose("Без топика");
  await screen.findByTestId("terminal-screen");
  expect(api.terminal.request.mock.calls).toHaveLength(reads);
  expect(
    screen
      .getByRole("button", { name: "Терминал" })
      .getAttribute("aria-pressed"),
  ).toBe("true");
});

it("returns to each project section instead of resetting to Project", async () => {
  api.listProjects.mockResolvedValue([
    { id: "p", name: "Fixture", path: "/fixture/project" },
    { id: "q", name: "Other", path: "/fixture/other" },
  ]);
  api.terminal = terminalFixture();
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Терминал" }));
  const savedScreen = await screen.findByTestId("terminal-screen");
  expect(
    screen.getByRole("tab", { name: /console — Общий терминал/ }),
  ).toBeTruthy();
  expect(
    api.terminal.request.mock.calls.filter(
      ([r]: any) => r.kind === "initialize",
    ),
  ).toHaveLength(1);
  api.terminal.request.mockClear();
  fireEvent.click(screen.getByRole("button", { name: "Other" }));
  fireEvent.click(screen.getByRole("button", { name: "Настройки проекта" }));
  await screen.findByTestId("settings");
  fireEvent.click(screen.getByRole("button", { name: "Fixture" }));
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Терминал" })
        .getAttribute("aria-pressed"),
    ).toBe("true"),
  );
  expect(await screen.findByTestId("terminal-screen")).toBe(savedScreen);
  expect(
    api.terminal.request.mock.calls.filter(([r]: any) => r.kind === "read"),
  ).toEqual([]);
});

it("restores the same topics table and filter while return-time catalog reads are delayed", async () => {
  api.listProjects.mockResolvedValue([
    { id: "p", name: "Fixture", path: "/fixture/project" },
    { id: "q", name: "Other", path: "/fixture/other" },
  ]);
  const board = await api.readTopicBoard("p");
  board.records = [
    {
      topic: "alpha",
      branch: "feature/alpha",
      remote: false,
      statuses: [],
      task: "",
    },
  ];
  board.entries = board.records.map((r: any) => ({
    ...r,
    todo: "",
    hosts: [],
    divergence: null,
  }));
  api.readTopicBoard.mockImplementation(async (id: string) => ({
    ...board,
    projectId: id,
  }));
  api.readTopicTable = vi.fn(async (id: string) => ({
    ...board,
    projectId: id,
    revision: "display:table",
  }));
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  const row = await screen.findByRole("button", {
    name: "Открыть топик alpha",
  });
  expect(api.readTopicTable).toHaveBeenCalledWith("p", "2026");
  const filter = screen.getByRole("searchbox");
  fireEvent.change(filter, { target: { value: "alpha" } });
  const table = screen.getByRole("table");
  fireEvent.click(screen.getByRole("button", { name: "Other" }));
  fireEvent.click(screen.getByRole("button", { name: "Настройки проекта" }));
  await screen.findByTestId("settings");
  api.readTopicBoard.mockImplementation(() => new Promise(() => {}));
  api.readTopicTable.mockImplementation(() => new Promise(() => {}));
  fireEvent.click(screen.getByRole("button", { name: "Fixture" }));
  expect(screen.getByRole("table")).toBe(table);
  expect(screen.getByRole("button", { name: "Открыть топик alpha" })).toBe(row);
  expect(screen.getByRole("searchbox")).toBe(filter);
  expect((filter as HTMLInputElement).value).toBe("alpha");
  expect(screen.queryByText("Загружаем топики…")).toBeNull();
});

it.each([false, true])(
  "resumes legacy deletion and commits primary navigation before Goga (failure=%s)",
  async (fail) => {
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    api.readTopicOverview = vi.fn(async () => ({
      projectId: "p",
      year: "2026",
      target: { topic: ownerA.topic, branch: ownerA.branch, remote: false },
      text: "Task",
      exists: true,
      version: "v",
      editable: false,
    }));
    api.contextDeletionRecovery = vi.fn(async () => api.prepareContextDeletion());
    api.prepareContextDeletion = vi.fn(async () => ({
      token: "delete-alpha",
      contextId: ownerA.contextId,
      stage: "prepared",
      clonePath: ownerA.path,
      details: ["Move clone to Trash"],
    }));
    let trash!: () => void;
    api.deleteContext = vi.fn(async () => {
      await new Promise<void>((resolve) => {
        trash = resolve;
      });
      return {
        projectId: "p",
        status: "success",
        cloneRemoved: true,
        stage: "clone-trashed",
        message: "Moved",
      };
    });
    api.finishContextDeletion = vi.fn(async () => {
      expect(screen.getByRole("button", { name: "Без топика" })).toBeTruthy();
      expect(
        screen.getByLabelText("Путь выбранного контекста").textContent,
      ).toBe("/fixture/project");
      expect(api.selectTopicContext).toHaveBeenLastCalledWith(null);
      expect(screen.queryByRole("dialog", { name: /Топик alpha/ })).toBeNull();
      if (fail) throw Error("Goga delete failed");
      return {
        projectId: "p",
        status: "success",
        cloneRemoved: true,
        message: "Deleted",
      };
    });
    await mount();
    await choose("alpha");
    fireEvent.click(
      screen.getByRole("button", { name: "Открыть карточку топика alpha" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Удалить топик…" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "Повторить удаление" }),
    );
    await waitFor(() => expect(trash).toBeDefined());
    expect(
      screen.getByRole("button", { name: "Открыть карточку топика alpha" }),
    ).toBeTruthy();
    expect(api.finishContextDeletion).not.toHaveBeenCalled();
    await act(async () => trash());
    await waitFor(() =>
      expect(api.finishContextDeletion).toHaveBeenCalledTimes(1),
    );
    expect(screen.getByRole("button", { name: "Без топика" })).toBeTruthy();
    if (fail)
      expect(await screen.findByRole("alert")).toHaveProperty(
        "textContent",
        "Goga delete failed",
      );
  },
);

it("legacy recovery stops before Goga until selection is durably saved", async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  api.readTopicOverview = vi.fn(async () => ({
    projectId: "p",
    year: "2026",
    target: { topic: ownerA.topic, branch: ownerA.branch, remote: false },
    text: "Task",
    exists: true,
    version: "v",
    editable: false,
  }));
  api.contextDeletionRecovery = vi.fn(async () => api.prepareContextDeletion());
  api.prepareContextDeletion = vi.fn(async () => ({
    token: "persist-alpha",
    contextId: ownerA.contextId,
    stage: "prepared",
    details: [],
  }));
  api.deleteContext = vi.fn(async () => ({
    projectId: "p",
    status: "success",
    cloneRemoved: true,
    stage: "clone-trashed",
    message: "Moved",
  }));
  api.finishContextDeletion = vi.fn(async () => ({
    projectId: "p",
    status: "success",
    message: "Done",
  }));
  await mount();
  await choose("alpha");
  fireEvent.click(
    screen.getByRole("button", { name: "Открыть карточку топика alpha" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Удалить топик…" }),
  );
  const confirm = await screen.findByRole("button", {
    name: "Повторить удаление",
  });
  const persist = vi
    .spyOn(Storage.prototype, "setItem")
    .mockImplementation(() => {
      throw Error("Storage denied");
    });
  try {
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: "Без топика" })).toBeTruthy(),
    );
    await screen.findByRole("alert");
    expect(api.finishContextDeletion).not.toHaveBeenCalled();
    expect(api.selectTopicContext).toHaveBeenLastCalledWith(null);
  } finally {
    persist.mockRestore();
  }
  fireEvent.click(screen.getByRole("button", { name: "Продолжить удаление" }));
  await waitFor(() =>
    expect(api.finishContextDeletion).toHaveBeenCalledTimes(1),
  );
  const key = `goga.desktop.selection.v1:${JSON.stringify(["p", "/fixture/project", ""])}`;
  expect(localStorage.getItem(key)).toBe("null");
});

it("legacy recovery keeps selected context and card after failed clone trash", async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  api.readTopicOverview = vi.fn(async () => ({
    projectId: "p",
    year: "2026",
    target: { topic: ownerA.topic, branch: ownerA.branch, remote: false },
    text: "Task",
    exists: true,
    version: "v",
    editable: false,
  }));
  api.contextDeletionRecovery = vi.fn(async () => api.prepareContextDeletion());
  api.prepareContextDeletion = vi.fn(async () => ({
    token: "before-trash",
    contextId: ownerA.contextId,
    stage: "prepared",
    details: [],
  }));
  api.deleteContext = vi.fn(async () => ({
    projectId: "p",
    status: "failed",
    cloneRemoved: false,
    message: "Trash denied",
  }));
  api.finishContextDeletion = vi.fn();
  await mount();
  await choose("alpha");
  fireEvent.click(
    screen.getByRole("button", { name: "Открыть карточку топика alpha" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Удалить топик…" }),
  );
  fireEvent.click(
    await screen.findByRole("button", { name: "Повторить удаление" }),
  );
  await screen.findByText("Trash denied");
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика alpha" }),
  ).toBeTruthy();
  expect(screen.getByLabelText("Путь выбранного контекста").textContent).toBe(
    ownerA.path,
  );
  expect(api.finishContextDeletion).not.toHaveBeenCalled();
});

it.each(["success", "partial"] as const)(
  "only leaves a selected taskless topic after a confirmed logical removal (%s)",
  async (status) => {
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
    const board = await api.readTopicBoard("p");
    board.entries = [ownerA, ownerB].map((owner) => ({
      topic: owner.topic,
      branch: owner.branch,
      remote: false,
      hosts: [owner.branch],
      statuses: [],
      divergence: null,
      todo: null,
    }));
    board.records = board.entries;
    api.readTopicTable = vi.fn(async () => board);
    api.prepareTopicRemoval = vi.fn(async () => ({
      token: "remove-alpha",
      projectId: "p",
      year: "2026",
      action: "delete",
      details: ["Exact preview"],
      expiresAt: Date.now() + 120000,
    }));
    let complete!: () => void;
    api.executeTopicRemoval = vi.fn(() => new Promise((resolve) => {
      complete = () => resolve({
        projectId: "p",
        topics: { status, message: "Confirmed result" },
        copies: [],
        cleanup: [],
      });
    }));
    await mount();
    await choose("alpha");
    fireEvent.click(screen.getByRole("button", { name: "Топики" }));
    fireEvent.click(
      await screen.findByRole("button", { name: "Удалить топик alpha" }),
    );
    fireEvent.click(await screen.findByRole("button", { name: "Удалить топики" }));
    await waitFor(() => expect(complete).toBeTypeOf("function"));
    expect(screen.getByLabelText("Путь выбранного контекста").textContent).toBe(
      ownerA.path,
    );
    await act(async () => complete());
    await screen.findByText("Confirmed result");
    expect(screen.getByLabelText("Путь выбранного контекста").textContent).toBe(
      status === "success" ? "/fixture/project" : ownerA.path,
    );
    if (status === "success") {
      expect(screen.getByRole("button", { name: "Без топика" })).toBeTruthy();
      expect(api.selectTopicContext).toHaveBeenLastCalledWith(null);
      expect(localStorage.getItem(
        `goga.desktop.selection.v1:${JSON.stringify(["p", "/fixture/project", ""])}`,
      )).toBe("null");
    }
  },
);

it("deletes a different topic without replacing the selected context", async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  const board = await api.readTopicBoard("p");
  board.entries = [ownerA, ownerB].map((o) => ({
    topic: o.topic,
    branch: o.branch,
    remote: false,
    hosts: [],
    statuses: [],
    divergence: null,
    todo: "",
  }));
  board.records = board.entries;
  api.readTopicTable = vi.fn(async () => board);
  api.contextDeletionRecovery = vi.fn(async () => null);
  api.prepareContextDeletion = vi.fn(async () => ({
    token: "delete-beta",
    contextId: ownerB.contextId,
    stage: "prepared",
    details: [],
  }));
  api.deleteContext = vi.fn(async () => ({
    projectId: "p",
    status: "success",
    cloneRemoved: true,
    stage: "clone-trashed",
    message: "Moved",
  }));
  api.finishContextDeletion = vi.fn(async () => ({
    projectId: "p",
    status: "success",
    message: "Done",
  }));
  api.prepareTopicRemoval = vi.fn(async () => ({ token: "remove-beta", projectId: "p", year: "2026", action: "delete", details: [], expiresAt: Date.now()+120000 }));
  api.executeTopicRemoval = vi.fn(async () => ({ projectId: "p", topics: { status: "success", message: "Topic removed" }, copies: [], cleanup: [{ owner: { projectId: ownerB.projectId, year: ownerB.year, topic: ownerB.topic, branch: ownerB.branch, contextId: ownerB.contextId, revision: ownerB.revision }, plan: { token: "delete-beta", contextId: ownerB.contextId, purpose: "clone-after-topic", stage: "prepared", details: [] } }] }));
  await mount();
  await choose("alpha");
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  fireEvent.click(
    await screen.findByRole("button", { name: "Удалить топик beta" }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Удалить топики" }));
  await waitFor(() =>
    expect(api.finishContextDeletion).toHaveBeenCalledTimes(1),
  );
  expect(api.executeTopicRemoval).toHaveBeenCalledTimes(1);
  expect(api.prepareContextDeletion).not.toHaveBeenCalled();
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика alpha" }),
  ).toBeTruthy();
  expect(screen.getByLabelText("Путь выбранного контекста").textContent).toBe(
    ownerA.path,
  );
  const saved = JSON.parse(
    localStorage.getItem(
      `goga.desktop.selection.v1:${JSON.stringify(["p", "/fixture/project", ""])}`,
    )!,
  );
  expect(saved.contextId).toBe(ownerA.contextId);
});

it("automatically loads a healthy topic after a schema failure and refreshes the retained topic on return", async () => {
  const scopeRef = (owner: typeof ownerA) => ({
    projectId: owner.projectId,
    year: owner.year,
    topic: owner.topic,
    branch: owner.branch,
    contextId: owner.contextId,
    revision: owner.revision,
  });
  let alphaReads = 0;
  api.listOverviewDirectory = vi.fn(async (scope: any, path: string) => ({
    path,
    entries: [
      {
        path: typeof scope === "string" ? "primary.ts" : `${scope.topic}.ts`,
        name: typeof scope === "string" ? "primary.ts" : `${scope.topic}.ts`,
        kind: "file",
      },
    ],
    truncated: false,
  }));
  const failure = "Команда «goga schema» завершилась с кодом 1.";
  api.readOverviewSchema = vi.fn(async (scope: any) => {
    if (scope.contextId === ownerA.contextId && ++alphaReads === 1)
      throw Error(
        `Error invoking remote method 'goga:read-request': Error: ${failure}`,
      );
    return [];
  });
  await mount();
  fireEvent.click(screen.getByRole("button", { name: "Проект" }));
  await choose("alpha");
  await screen.findByText(failure);
  expect(api.readOverviewSchema).toHaveBeenCalledWith(scopeRef(ownerA));
  expect(alphaReads).toBe(1);
  await choose("beta");
  fireEvent.click(await screen.findByRole("button", { name: "Показать схему" }));
  expect(screen.getByRole("heading", { name: "Схема отсутствует" })).toBeTruthy();
  await waitFor(() =>
    expect(api.readOverviewSchema).toHaveBeenLastCalledWith(scopeRef(ownerB)),
  );
  expect(screen.queryByText(failure)).toBeNull();
  expect(alphaReads).toBe(1);
  await choose("alpha");
  await waitFor(() => expect(alphaReads).toBe(2));
  await screen.findByRole("button", { name: "Показать схему" });
  expect(screen.queryByText(failure)).toBeNull();
  expect(api.readOverviewSchema).toHaveBeenLastCalledWith(scopeRef(ownerA));
  expect(api.listOverviewDirectory).toHaveBeenLastCalledWith(
    scopeRef(ownerA),
    "",
  );
  expect(
    screen
      .getByRole("button", { name: "Обновить обзор" })
      .hasAttribute("disabled"),
  ).toBe(false);
  await choose("beta");
  expect(await screen.findByRole("heading", { name: "Схема отсутствует" })).toBeTruthy();
  expect(api.launch).not.toHaveBeenCalled();
  expect(api.checkoutBranch).not.toHaveBeenCalled();
});

it("selects a newly created pipeline clone and its path without assigning it to primary", async () => {
  const created = {
    ...ownerA,
    topic: "created",
    branch: "feature/created",
    contextId: `ctx-${"d".repeat(64)}`,
    path: "/fixture/copies/created",
  };
  api.resolveTopicContext.mockResolvedValue(created);
  await mount();
  launch("Конвейер");
  await waitFor(() => expect(completions.has("pipeline:primary")).toBe(true));
  const run = ownedRun("created-pipeline", created);
  await act(async () => completions.get("pipeline:primary")!(run, false));
  await waitFor(() =>
    expect(api.resolveTopicContext).toHaveBeenCalledWith(
      expect.objectContaining({ contextId: created.contextId }),
    ),
  );
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика created" }),
  ).toBeTruthy();
  expect(screen.getByLabelText("Путь выбранного контекста").textContent).toBe(
    created.path,
  );
  expect(screen.getByRole("tab", { selected: true }).textContent).toContain(
    "created-pipeline",
  );
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.checkoutBranch).not.toHaveBeenCalled();
});
it("does not let slow new-clone verification navigate over a later topic choice", async () => {
  let resolve!: (value: any) => void;
  const created = {
    ...ownerA,
    topic: "created",
    branch: "feature/created",
    contextId: `ctx-${"d".repeat(64)}`,
    path: "/fixture/copies/created",
  };
  api.resolveTopicContext.mockImplementation((ref: any) =>
    ref.contextId === created.contextId
      ? new Promise((r) => (resolve = r))
      : Promise.resolve(ownerB),
  );
  await mount();
  launch("Конвейер");
  await waitFor(() => expect(completions.has("pipeline:primary")).toBe(true));
  let completion: any;
  act(() => {
    completion = completions.get("pipeline:primary")!(
      ownedRun("created-pipeline", created),
      false,
    );
  });
  await waitFor(() => expect(resolve).toBeTypeOf("function"));
  await choose("beta");
  await act(async () => {
    resolve(created);
    await completion;
  });
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика beta" }),
  ).toBeTruthy();
  expect(screen.getByLabelText("Путь выбранного контекста").textContent).toBe(
    ownerB.path,
  );
  expect(screen.queryByRole("tab", { selected: true })).toBeNull();
});

it("reports dashboard geometry again when the sidebar collapses and the viewport resizes", async () => {
  const observers: (() => void)[] = [];
  let width = 1280;
  api.setDashboardViewport = vi.fn(async () => {});
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(private callback: () => void) {}
      observe(element: HTMLElement) {
        if (element.classList.contains("scroll-area"))
          observers.push(this.callback);
      }
      unobserve() {}
      disconnect() {}
    },
  );
  const original = HTMLElement.prototype.getBoundingClientRect;
  const measure = vi
    .spyOn(HTMLElement.prototype, "getBoundingClientRect")
    .mockImplementation(function (this: HTMLElement) {
      if (this.classList.contains("scroll-area")) {
        const x = document.querySelector(".sidebar-collapsed") ? 60 : 236;
        return {
          x,
          left: x,
          y: 212,
          top: 212,
          width: width - x,
          height: 688,
          right: width,
          bottom: 900,
          toJSON() {},
        };
      }
      return original.call(this);
    });
  try {
    await mount();
    await waitFor(() =>
      expect(api.setDashboardViewport).toHaveBeenLastCalledWith({
        x: 236,
        y: 212,
        width: 1044,
        height: 688,
      }),
    );
    fireEvent.click(
      screen.getByRole("button", { name: "Свернуть боковую панель" }),
    );
    act(() => observers.forEach((cb) => cb()));
    await waitFor(() =>
      expect(api.setDashboardViewport).toHaveBeenLastCalledWith({
        x: 60,
        y: 212,
        width: 1220,
        height: 688,
      }),
    );
    width = 1000;
    fireEvent(window, new Event("resize"));
    await waitFor(() =>
      expect(api.setDashboardViewport).toHaveBeenLastCalledWith({
        x: 60,
        y: 212,
        width: 940,
        height: 688,
      }),
    );
    expect(api.selectRun).not.toHaveBeenCalledWith(expect.any(String));
  } finally {
    measure.mockRestore();
    vi.unstubAllGlobals();
  }
});

it("a no-topic pipeline keeps the primary selector/path and exposes no fictitious topic card", async () => {
  await mount();
  launch("Конвейер");
  await waitFor(() => expect(completions.has("pipeline:primary")).toBe(true));
  const run = { ...ownedRun("no-topic-pipeline"), topic: "", branch: "main" };
  await act(async () => completions.get("pipeline:primary")!(run, false));
  expect(screen.getByRole("button", { name: "Без топика" })).toBeTruthy();
  expect(screen.getByLabelText("Путь выбранного контекста").textContent).toBe(
    "/fixture/project",
  );
  expect(
    screen.getByRole("tab", {
      name: "no-topic-pipeline · Без топика · main",
      selected: true,
    }),
  ).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^Топик запуска/ })).toBeNull();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.resolveTopicContext).not.toHaveBeenCalled();
  expect(api.checkoutBranch).not.toHaveBeenCalled();
});

it('deletes a selected topic first, then leaves its copy before finishing cleanup without repeating Goga', async()=>{
  HTMLDialogElement.prototype.showModal=function(){this.open=true;};
  HTMLDialogElement.prototype.close=function(){this.open=false;};
  api.readTopicOverview=vi.fn(async()=>({projectId:'p',year:'2026',target:{topic:ownerA.topic,branch:ownerA.branch,remote:false},text:'Task',exists:true,version:'v',editable:false}));
  api.contextDeletionRecovery=vi.fn(async()=>null);
  api.prepareContextDeletion=vi.fn();
  api.prepareTopicRemoval=vi.fn(async()=>({token:'topic-first-alpha',projectId:'p',year:'2026',action:'delete',details:['Topic-first'],expiresAt:Date.now()+120000}));
  api.executeTopicRemoval=vi.fn(async()=>{
    expect(screen.getByLabelText('Путь выбранного контекста').textContent).toBe(ownerA.path);
    expect(api.deleteContext).not.toHaveBeenCalled();
    return {projectId:'p',topics:{status:'success',message:'Topic removed first'},copies:[],cleanup:[{owner:{projectId:ownerA.projectId,year:ownerA.year,topic:ownerA.topic,branch:ownerA.branch,contextId:ownerA.contextId,revision:ownerA.revision},plan:{token:'cleanup-alpha',contextId:ownerA.contextId,purpose:'clone-after-topic',stage:'prepared',details:[]}}]};
  });
  api.deleteContext=vi.fn(async()=>{
    expect(api.executeTopicRemoval).toHaveBeenCalledTimes(1);
    return {projectId:'p',status:'success',message:'Copy in Trash',cloneRemoved:true,stage:'clone-trashed'};
  });
  api.finishContextDeletion=vi.fn(async()=>{
    expect(screen.getByLabelText('Путь выбранного контекста').textContent).toBe('/fixture/project');
    expect(api.selectTopicContext).toHaveBeenLastCalledWith(null);
    expect(api.executeTopicRemoval).toHaveBeenCalledTimes(1);
    return {projectId:'p',status:'success',message:'Cleanup done without Goga',cloneRemoved:true,stage:'completed'};
  });
  await mount();await choose('alpha');
  fireEvent.click(screen.getByRole('button',{name:'Открыть карточку топика alpha'}));
  fireEvent.click(await screen.findByRole('button',{name:'Удалить топик…'}));
  fireEvent.click(await screen.findByRole('button',{name:'Удалить топики'}));
  await screen.findByText('Cleanup done without Goga');
  expect(api.finishContextDeletion).toHaveBeenCalledTimes(1);expect(api.prepareContextDeletion).not.toHaveBeenCalled();
});


it.each(["pipeline", "no-topic", "build"] as const)(
  "keeps the %s context bar compact without losing run identity or controls",
  async (kind) => {
    const owner = kind === "no-topic" ? undefined : ownerA;
    const run = {
      ...ownedRun("compact-run", owner),
      ...(kind === "no-topic" ? { topic: "" } : {}),
      ...(kind === "build"
        ? {
            kind: "build",
            build: { planPath: ".goga/history/2026/alpha/plan.md" },
          }
        : {}),
    };
    api.runs.mockResolvedValue([run]);
    api.readGitSummary = vi.fn(async (scope: any) => ({
      scope,
      branch: typeof scope === "string" ? "main" : ownerA.branch,
      changedFiles: 0,
      conflicts: 0,
    }));
    api.readGitWorkspace = vi.fn(async (scope: any) => ({
      scope,
      root: typeof scope === "string" ? "/fixture/project" : ownerA.path,
      revision: "a".repeat(64),
      head: "b".repeat(40),
      branch: typeof scope === "string" ? "main" : ownerA.branch,
      upstream: null,
      ahead: 0,
      behind: 0,
      operation: "none",
      files: [],
    }));
    await mount();
    if (owner) await choose(owner.topic);
    if (kind === "build") {
      fireEvent.click(screen.getByRole("button", { name: "Запуски" }));
      fireEvent.click(
        screen.getByRole("button", { name: "Сборка" }),
      );
      fireEvent.click(
        await screen.findByRole("button", { name: /^Открыть запуск / }),
      );
    } else await openRun(run.id);
    const bar = screen
      .getByLabelText("Путь выбранного контекста")
      .closest(".run-context") as HTMLElement;
    expect(bar.querySelector(".run-topic, .run-branch")).toBeNull();
    expect(
      within(bar).queryByRole("button", { name: /^Топик запуска/ }),
    ).toBeNull();
    expect(
      within(bar).getByLabelText("Путь выбранного контекста").textContent,
    ).toBe(owner?.path ?? "/fixture/project");
    await within(bar).findByLabelText(`Ветка: ${run.branch}`);
    expect(within(bar).getByRole("button", { name: /^Изменения/ })).toBeTruthy();
    expect(within(bar).getByRole("button", { name: "Коммиты" })).toBeTruthy();
    expect(within(bar).getByText("Работает")).toBeTruthy();
    expect(
      screen.getByRole("button", {
        name: owner ? `Открыть карточку топика ${owner.topic}` : "Без топика",
      }),
    ).toBeTruthy();
    const tab = screen.getByRole("tab", { selected: true });
    const visibleDetail = kind === "build" ? "plan.md" : run.topic || "Без топика";
    expect(tab.querySelector("small")?.textContent).toBe(visibleDetail);
    expect(tab.textContent).toBe(
      `${kind === "build" ? "Сборка" : run.pipeline}${visibleDetail}`,
    );
    expect(tab.getAttribute("title")).toContain(run.branch);
    expect(tab.getAttribute("title")).toContain(run.topic || "Без топика");
    if (kind === "build")
      expect(within(bar).getByText(run.build!.planPath)).toBeTruthy();
    fireEvent.click(within(bar).getByRole("button", { name: "Остановить" }));
    await waitFor(() => expect(api.stopRun).toHaveBeenCalledWith(run.id));
    expect(api.launch).not.toHaveBeenCalled();
    expect(api.checkoutBranch).not.toHaveBeenCalled();
  },
);

it.each(["history", "just-finished"] as const)(
  "uses shell menus after a pipeline has finished (%s), even if native popup creation is unavailable",
  async (mode) => {
    const run = {
      ...ownedRun("finished-popup", ownerA),
      status: mode === "history" ? "exited" : "running",
      dashboardOpened: mode !== "history",
      url: "http://localhost:4101",
      output: { text: "Pipeline output retained", truncated: false },
    };
    api.runs.mockResolvedValue([run]);
    api.runRepositoryAction = vi.fn(async (request: any) => ({
      projectId: request.projectId,
      contextId: request.context?.contextId,
      action: request.action,
      status: "error",
      log: "Topic transfer stopped without publication",
      error: "Synthetic transfer refusal",
    }));
    await mount();
    await choose(ownerA.topic);
    await openRun(run.id);
    const popup = vi.spyOn(window, "open").mockReturnValue(null);
    Object.assign(api, {
      setTopicPopupBounds: vi.fn(async () => {}),
      closeTopicPopup: vi.fn(async () => {}),
      onTopicPopupClosed: () => () => {},
    });
    try {
      act(() =>
        emitRuns([{ ...run, status: "exited", dashboardOpened: false }]),
      );
      await screen.findByRole("heading", { name: "Процесс завершён" });
      fireEvent.click(
        screen.getByRole("button", {
          name: "Перенести топик в base и опубликовать",
        }),
      );
      const result = await screen.findByRole("dialog", {
        name: "Ошибка операции",
      });
      expect(within(result).getByRole("alert").textContent).toBe(
        "Synthetic transfer refusal",
      );
      expect(within(result).getByLabelText("Лог операции").textContent).toBe(
        "Topic transfer stopped without publication",
      );
      fireEvent.click(within(result).getByLabelText("Закрыть попап"));
      fireEvent.click(
        screen.getByRole("button", { name: "Выбрать другой топик" }),
      );
      await screen.findByRole("combobox", { name: "Найти топик" });
      expect(popup).not.toHaveBeenCalled();
      expect(
        screen.queryByText(/Не удалось открыть меню поверх панели/),
      ).toBeNull();
      expect(screen.getByLabelText("Строки вывода запуска").textContent).toBe(
        "Pipeline output retained",
      );
      expect(api.runRepositoryAction).toHaveBeenCalledTimes(1);
      expect(api.checkoutBranch).not.toHaveBeenCalled();
      expect(api.launch).not.toHaveBeenCalled();
      expect(api.selectRun).toHaveBeenLastCalledWith(null);
    } finally {
      popup.mockRestore();
    }
  },
);

const newlyCreatedOwner = {
  ...ownerA,
  topic: "new-topic",
  branch: "new-topic",
  contextId: `ctx-${"d".repeat(64)}`,
  path: "/fixture/copies/new-topic",
};
async function beginTopicCreation() {
  api.readGitSummary = vi.fn(async (scope: any) => ({
    scope,
    branch: "main",
    changedFiles: 0,
    conflicts: 0,
  }));
  api.readGitWorkspace = vi.fn(async (scope: any) => ({
    scope,
    root: "/fixture/project",
    revision: "a".repeat(64),
    head: "b".repeat(40),
    branch: "main",
    upstream: null,
    ahead: 0,
    behind: 0,
    operation: "none",
    files: [],
  }));
  api.readGitHistory = vi.fn(async (r: any) => ({
    scope: r.scope,
    ref: r.ref,
    currentBranch: "main",
    tip: null,
    commits: [],
    nextOffset: null,
  }));
  await mount();
  await choose("alpha");
  fireEvent.click(screen.getByRole("button", { name: "Коммиты" }));
  await screen.findByText("Коммитов пока нет.");
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Найти топик" }), {
    target: { value: "new-topic" },
  });
  fireEvent.click(
    screen.getByRole("button", {
      name: "Создать «new-topic» и подготовить конвейер",
    }),
  );
  await waitFor(() => expect(api.createTopicContext).toHaveBeenCalledTimes(1));
}
it("immediately prepares the launch screen and retries creation there before opening the exact owner form", async () => {
  let reject!: (error: Error) => void;
  api.createTopicContext = vi.fn(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  await beginTopicCreation();
  expect(
    screen
      .getByRole("status", { name: "Подготовка запуска" })
      .closest(".context-stage"),
  ).not.toBeNull();
  expect(screen.queryByRole("combobox", { name: "Найти топик" })).toBeNull();
  expect(
    screen.queryByRole("status", { name: "Создаётся «new-topic»…" }),
  ).toBeNull();
  expect(screen.queryByLabelText("Pipeline draft")).toBeNull();
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика alpha" }),
  ).toBeTruthy();
  await act(async () => reject(Error("Синтетический отказ создания.")));
  expect(screen.getByRole("alert").textContent).toContain(
    "Синтетический отказ создания.",
  );
  expect(screen.getByRole("alert").closest(".context-stage")).not.toBeNull();
  api.createTopicContext.mockResolvedValueOnce(newlyCreatedOwner);
  fireEvent.click(screen.getByRole("button", { name: "Повторить подготовку" }));
  const draft = await screen.findByLabelText("Pipeline draft");
  expect(JSON.parse(draft.getAttribute("data-owner")!)).toEqual({
    projectId: "p",
    year: "2026",
    topic: "new-topic",
    branch: "new-topic",
    contextId: newlyCreatedOwner.contextId,
    revision: newlyCreatedOwner.revision,
  });
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика new-topic" }),
  ).toBeTruthy();
  expect(api.createTopicContext).toHaveBeenCalledTimes(2);
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.launch).not.toHaveBeenCalled();
  expect(api.checkoutBranch).not.toHaveBeenCalled();
});
it("keeps right-side feedback after leaving preparation and never hijacks navigation on late success", async () => {
  let resolve!: (owner: any) => void;
  api.createTopicContext = vi.fn(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await beginTopicCreation();
  fireEvent.click(screen.getByRole("button", { name: "Коммиты" }));
  await screen.findByRole("region", { name: "История коммитов" });
  const status = screen.getByRole("status", { name: "Создаётся «new-topic»…" });
  expect(status.closest(".project-bar")).not.toBeNull();
  expect(status.closest(".topic-context-picker")).toBeNull();
  const actions = status.closest(".project-heading-context")!.querySelector(".repository-actions")!;
  expect(actions.compareDocumentPosition(status) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

  await act(async () => resolve(newlyCreatedOwner));
  expect(
    screen.queryByRole("status", { name: "Создаётся «new-topic»…" }),
  ).toBeNull();
  expect(screen.getByRole("region", { name: "История коммитов" })).toBeTruthy();
  expect(screen.queryByLabelText("Pipeline draft")).toBeNull();
  expect(
    screen.getByRole("button", { name: "Открыть карточку топика alpha" }),
  ).toBeTruthy();
  expect(api.createTopicContext).toHaveBeenCalledTimes(1);
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  expect(api.launch).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Закрыть историю коммитов" }),
  );
  expect(
    JSON.parse(
      (await screen.findByLabelText("Pipeline draft")).getAttribute(
        "data-owner",
      )!,
    ).contextId,
  ).toBe(newlyCreatedOwner.contextId);
  expect(api.createTopicContext).toHaveBeenCalledTimes(1);
});
it("reopens creation failure in the preparation area without another mutation", async () => {
  let reject!: (error: Error) => void;
  api.createTopicContext = vi.fn(
    () =>
      new Promise((_resolve, fail) => {
        reject = fail;
      }),
  );
  await beginTopicCreation();
  fireEvent.click(screen.getByRole("button", { name: "Коммиты" }));
  await act(async () => reject(Error("Синтетический отказ создания.")));
  fireEvent.click(
    screen.getByRole("button", {
      name: "Показать ошибку создания топика new-topic",
    }),
  );
  expect(screen.getByRole("alert").closest(".context-stage")).not.toBeNull();
  expect(screen.getByRole("alert").textContent).toContain(
    "Синтетический отказ создания.",
  );
  expect(
    screen.getByRole("button", { name: "Повторить подготовку" }),
  ).toBeTruthy();
  expect(screen.queryByRole("combobox", { name: "Найти топик" })).toBeNull();
  expect(api.createTopicContext).toHaveBeenCalledTimes(1);
});

it("opens preparation before reading the creation base and never ensures a fallback owner", async () => {
  api.createTopicContext = vi.fn(() => new Promise(() => {}));
  await mount();
  let resolveBase!: (board: any) => void;
  api.readTopicBoard.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveBase = resolve;
      }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Выбрать другой топик" }));
  fireEvent.change(screen.getByRole("combobox", { name: "Найти топик" }), {
    target: { value: "new-topic" },
  });
  fireEvent.click(
    screen.getByRole("button", {
      name: "Создать «new-topic» и подготовить конвейер",
    }),
  );
  expect(
    screen.getByRole("status", { name: "Подготовка запуска" }),
  ).toBeTruthy();
  expect(api.createTopicContext).not.toHaveBeenCalled();
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
  await act(async () =>
    resolveBase({ projectId: "p", year: "2026", baseRef: "main" }),
  );
  expect(api.createTopicContext).toHaveBeenCalledWith({
    projectId: "p",
    year: "2026",
    branch: "new-topic",
    baseRef: "main",
  });
  expect(screen.queryByLabelText("Pipeline draft")).toBeNull();
});

it("retains creation success behind a topic card and resumes after closing it", async () => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  let resolve!: (owner: any) => void;
  api.createTopicContext = vi.fn(
    () =>
      new Promise((done) => {
        resolve = done;
      }),
  );
  await beginTopicCreation();
  fireEvent.click(
    screen.getByRole("button", { name: "Открыть карточку топика alpha" }),
  );
  await screen.findByRole("dialog");
  await act(async () => resolve(newlyCreatedOwner));
  expect(screen.queryByLabelText("Pipeline draft")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Закрыть карточку" }));
  await screen.findByLabelText("Pipeline draft");
  expect(api.createTopicContext).toHaveBeenCalledTimes(1);
  expect(api.ensureTopicContext).not.toHaveBeenCalled();
});

it("keeps repository feedback after all header icons when navigating between sections", async () => {
  let finish!: (value: any) => void;
  api.runRepositoryAction = vi.fn(() => new Promise((done) => { finish = done; }));
  await mount();
  await choose("alpha");
  fireEvent.click(screen.getByRole("button", { name: "Опубликовать топик" }));
  const status = screen.getByRole("status", { name: /Публикация…/ });
  const header = status.closest(".project-heading-context")!;
  expect(header).not.toBeNull();
  expect(header.querySelector(".repository-actions")!.nextElementSibling).toBe(status);
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  await screen.findByRole("heading", { name: "Топики" });
  expect(screen.getByRole("status", { name: /Публикация…/ })).toBe(status);
  fireEvent.click(screen.getByRole("button", { name: "Настройки проекта" }));
  await screen.findByTestId("settings");
  expect(screen.getByRole("status", { name: /Публикация…/ })).toBe(status);
  await act(async () => finish({ projectId: "p", contextId: ownerA.contextId, action: "publish", status: "success", log: "done" }));
  expect(screen.queryByRole("status", { name: /Публикация…/ })).toBeNull();
  expect(api.runRepositoryAction).toHaveBeenCalledTimes(1);
  expect(api.launch).not.toHaveBeenCalled();
  expect(api.checkoutBranch).not.toHaveBeenCalled();
});

it("releases the real topic picker after a one-file Processes save settles, not when the host first writes the file", async () => {
  const { EditorView } = await import("@codemirror/view");
  const file = {
    kind: "pipeline",
    name: "scoped",
    origin: "project",
    editable: true,
    path: ".goga/pipelines/scoped.yml",
  };
  const initial = {
    exists: true,
    version: "v1",
    text: "name: scoped\n",
    relativePath: file.path,
  };
  let disk = initial,
    finish!: () => void;
  api.listProcessSources = vi.fn(async () => ({
    pipelines: [file],
    workflows: [],
    profiles: [],
  }));
  api.readProjectDocument = api.readProcessSource = vi.fn(async () => disk);
  api.previewProcess = vi.fn(async () => ({
    status: "ready",
    stages: [],
    renderedWorkflow: null,
    appliedWorkflow: null,
    profileName: null,
    profileSource: null,
    diagnostic: null,
    completeness: "static-no-hooks",
  }));
  api.saveProcessGroup = vi.fn(async (owner, changes) => {
    expect(owner).toEqual(contextRef(ownerA));
    expect(changes).toEqual([
      {
        target: { kind: "pipeline", name: file.name },
        text: "name: updated\n",
        version: "v1",
      },
    ]);
    disk = { ...initial, text: changes[0].text, version: "v2" };
    await new Promise<void>((resolve) => {
      finish = resolve;
    });
    return [disk];
  });
  await mount();
  await choose("alpha");
  fireEvent.click(
    screen.getByRole("button", { name: t("processesWorkspace.title") }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "YAML" }));
  const editor = await waitFor(() => {
    const host = document.querySelector(".pw-yaml .yaml-code-editor");
    const content =
      host?.shadowRoot?.querySelector<HTMLElement>('[role="textbox"]') ??
      host?.querySelector<HTMLElement>('[role="textbox"]');
    const view = content && EditorView.findFromDOM(content);
    if (!view) throw Error("Process editor has not opened yet");
    return view;
  });
  act(() =>
    editor.dispatch({
      changes: {
        from: 0,
        to: editor.state.doc.length,
        insert: "name: updated\n",
      },
    }),
  );
  fireEvent.click(screen.getByRole("button", { name: t("general.save") }));
  await waitFor(() => expect(api.saveProcessGroup).toHaveBeenCalledTimes(1));
  const picker = screen.getByRole("button", {
    name: t("topics.selectAnotherTopic"),
  }) as HTMLButtonElement;
  expect(disk.text).toBe("name: updated\n");
  expect(picker.disabled).toBe(true);
  expect(picker.hasAttribute("data-project-save-guard")).toBe(true);
  await act(async () => finish());
  await waitFor(() => expect(picker.disabled).toBe(false));
  expect(picker.hasAttribute("data-project-save-guard")).toBe(false);
  await choose("Без топика");
  expect(api.saveProcessGroup).toHaveBeenCalledTimes(1);
});
