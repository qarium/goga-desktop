import { installHistoryWorker } from "./helpers/history-worker";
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
import { TopicOverview } from "../src/renderer/TopicOverview";
import { ProjectSettings } from "../src/renderer/ProjectSettings";
import { AssistantProvider } from "../src/renderer/assistant/AssistantContext";
import { specificationAPI } from "./helpers/project-specifications";
const project = { id: "p", name: "Fixture", path: "/fixture" };
const target = { topic: "alpha", branch: "alpha", remote: false };
const selectorCard = {
  project,
  year: "2026",
  target,
  board: null,
  showArtifacts: true,
  onClose: vi.fn(),
  onChanged: vi.fn(),
};
let api: any;
beforeEach(() => {
  installHistoryWorker();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  api = {
    readProjectSettings: vi.fn(async () => ({
      value: { executable: "goga", profile: "", env: [] },
      version: "v",
      profiles: [],
    })),
    readProjectBranches: vi.fn(async () => ({
      projectId: "p",
      branches: ["main"],
      localBranches: ["main"],
    })),
    listHistoryYears: vi.fn(async () => ["2026"]),
    listHistoryEntries: vi.fn(async () => ["alpha"]),
    listHistoryArtifacts: vi.fn(async () => [
      { path: "plan.md", kind: "file", readable: true },
    ]),
    readHistoryArtifact: vi.fn(async () => ({
      relativePath: ".goga/history/2026/alpha/plan.md",
      text: "# Артефакт",
      format: "markdown",
    })),
    readTopicOverview: vi.fn(async () => ({
      projectId: "p",
      year: "2026",
      target,
      text: "# Задача",
      exists: true,
      version: "v",
      editable: false,
    })),
  };
  window.goga = api;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it.each([
  ["Спецификации", "Спецификации", ["Найти в спецификациях с ассистентом", "Обновить спецификации"]],
  ["История", "Выберите запись истории", ["Найти в истории с ассистентом", "Обновить", "Очистить историю…"]],
] as const)("uses the shared document icons in %s, with hints in keyboard order", async (tab, ready, labels) => {
  Object.assign(api, specificationAPI(), { assistant: { listConnections: async () => [] } });
  render(
    <AssistantProvider owner={project.id} label={project.name} screen="project-settings" settings={vi.fn()} navigate={vi.fn()}>
      <ProjectSettings project={project} onBack={vi.fn()} onSaved={vi.fn()} guard={{ current: null }} onBusy={vi.fn()} />
    </AssistantProvider>,
  );
  fireEvent.click(screen.getByRole("button", { name: tab }));
  await screen.findByRole("heading", { name: ready });
  const tools = screen.getByText("Только просмотр").parentElement!;
  const actions = within(tools).getAllByRole("button");
  expect(actions.map(button => button.getAttribute("aria-label"))).toEqual(labels);
  expect(tools.classList.contains("document-heading-tools")).toBe(true);
  for (const button of actions) {
    expect(button.classList.contains("document-heading-icon")).toBe(true);
    expect(button.textContent).toBe("");
    expect(button.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
    fireEvent.focus(button);
    expect(screen.getByRole("tooltip").textContent).toBe(button.getAttribute("aria-label"));
    fireEvent.blur(button);
  }
});
it("History follows Specifications and precedes Tools, using the approved browser", async () => {
  render(
    <ProjectSettings
      project={project}
      onBack={vi.fn()}
      onSaved={vi.fn()}
      guard={{ current: null }}
      onBusy={vi.fn()}
    />,
  );
  const tabs = within(
    screen.getByRole("navigation", { name: "Разделы настроек проекта" }),
  )
    .getAllByRole("button")
    .map((e) => e.textContent);
  expect(
    tabs.slice(tabs.indexOf("Образ"), tabs.indexOf("Инструменты") + 1),
  ).toEqual(["Образ", "Спецификации", "История", "Инструменты"]);
  fireEvent.click(screen.getByRole("button", { name: "История" }));
  const entry = await screen.findByLabelText("Запись истории");
  await waitFor(() =>
    expect((entry as HTMLSelectElement).disabled).toBe(false),
  );
  fireEvent.click(entry);
  fireEvent.click(screen.getByRole("option", { name: "alpha" }));
  fireEvent.click(await screen.findByRole("button", { name: "Файл plan.md" }));
  await screen.findByRole("heading", { name: "Артефакт" });
  expect(api.listHistoryYears).toHaveBeenCalledWith("p");
});
it("warms only the selector card’s artifact list and keeps the chosen file across tab switches", async () => {
  const view = render(
    <TopicOverview {...selectorCard} showArtifacts={false} />,
  );
  await waitFor(() => expect(api.readTopicOverview).toHaveBeenCalled());
  expect(screen.queryByRole("tab", { name: "Артефакты" })).toBeNull();
  expect(api.listHistoryArtifacts).not.toHaveBeenCalled();
  view.rerender(<TopicOverview {...selectorCard} />);
  const tabs = within(
    screen.getByRole("tablist", { name: "Информация о топике" }),
  ).getAllByRole("tab");
  expect(tabs.map((e) => e.textContent)).toEqual([
    "Задача",
    "Артефакты",
    "Размещение по веткам",
  ]);
  await screen.findByRole("heading", { name: "Задача" });
  expect(api.listHistoryArtifacts).toHaveBeenCalledExactlyOnceWith(
    "p",
    "2026",
    "alpha",
    target,
  );
  expect(api.readHistoryArtifact).not.toHaveBeenCalled();
  // Even a large catalog should not construct its file rows behind Task.
  expect(screen.queryByText("plan.md")).toBeNull();
  fireEvent.keyDown(tabs[0]!, { key: "ArrowRight" });
  expect(screen.getByText("Выберите файл")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Файл plan.md" })).toBeTruthy();
  expect(screen.queryByRole("status")).toBeNull();
  expect(document.activeElement?.textContent).toBe("Артефакты");
  expect(api.readHistoryArtifact).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Файл plan.md" }));
  await screen.findByRole("heading", { name: "Артефакт" });
  fireEvent.click(tabs[0]!);
  expect(screen.getByRole("heading", { name: "Задача" })).toBeTruthy();
  fireEvent.click(tabs[1]!);
  expect(screen.getByRole("heading", { name: "Артефакт" })).toBeTruthy();
  expect(api.listHistoryArtifacts).toHaveBeenCalledTimes(1);
  expect(api.readHistoryArtifact).toHaveBeenCalledTimes(1);
  expect(
    screen.getByRole("button", { name: "Удалить топик…" }).closest("footer"),
  ).toBeTruthy();
  expect(api.listHistoryYears).not.toHaveBeenCalled();
});
it("shows the pending artifact list on early clicks without restarting either read", async () => {
  let finish!: () => void;
  api.listHistoryArtifacts.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve([{ path: "plan.md", kind: "file", readable: true }]);
      }),
  );
  render(<TopicOverview {...selectorCard} />);
  expect(api.listHistoryArtifacts).toHaveBeenCalledTimes(1);
  await screen.findByRole("heading", { name: "Задача" });
  expect(screen.queryByRole("status")).toBeNull();
  const artifacts = screen.getByRole("tab", { name: "Артефакты" });
  fireEvent.click(artifacts);
  expect(
    screen.getByRole("status", { name: "Загружаем артефакты…" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("tab", { name: "Задача" }));
  fireEvent.click(artifacts);
  await act(async () => finish());
  expect(screen.getByRole("button", { name: "Файл plan.md" })).toBeTruthy();
  expect(api.listHistoryArtifacts).toHaveBeenCalledTimes(1);
  expect(api.readTopicOverview).toHaveBeenCalledTimes(1);
  expect(api.readHistoryArtifact).not.toHaveBeenCalled();
});

it("keeps a failed artifact prefetch local and lets the user retry just that tab", async () => {
  api.listHistoryArtifacts.mockRejectedValueOnce(Error("Артефакты недоступны"));
  render(<TopicOverview {...selectorCard} />);
  await screen.findByRole("heading", { name: "Задача" });
  expect(api.listHistoryArtifacts).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("alert")).toBeNull();
  fireEvent.click(screen.getByRole("tab", { name: "Артефакты" }));
  expect(screen.getByRole("alert").textContent).toContain(
    "Артефакты недоступны",
  );
  fireEvent.click(screen.getByRole("button", { name: "Повторить загрузку" }));
  await screen.findByRole("button", { name: "Файл plan.md" });
  expect(api.listHistoryArtifacts).toHaveBeenCalledTimes(2);
  expect(api.readTopicOverview).toHaveBeenCalledTimes(1);
});

it("retries a failed task without invalidating other successful card reads", async () => {
  api.readTopicOverview.mockRejectedValueOnce(Error("Задача недоступна"));
  render(<TopicOverview {...selectorCard} />);
  await screen.findByRole("alert");
  fireEvent.click(screen.getByRole("button", { name: "Повторить загрузку" }));
  await screen.findByRole("heading", { name: "Задача" });
  expect(api.readTopicOverview).toHaveBeenCalledTimes(2);
  expect(api.listHistoryArtifacts).toHaveBeenCalledTimes(1);
  expect(api.readProjectBranches).toHaveBeenCalledTimes(1);
});

it("refreshes both lists after a change, not the hidden file or a removed publication destination", async () => {
  api.runRepositoryAction = vi.fn(async () => ({
    projectId: "p",
    action: "propagate",
    status: "success",
    log: "Done",
  }));
  render(<TopicOverview {...selectorCard} />);
  fireEvent.click(screen.getByRole("tab", { name: "Артефакты" }));
  fireEvent.click(await screen.findByRole("button", { name: "Файл plan.md" }));
  await screen.findByRole("heading", { name: "Артефакт" });
  fireEvent.click(screen.getByRole("tab", { name: "Задача" }));
  fireEvent.click(screen.getByRole("combobox", { name: "В ветку" }));
  fireEvent.click(screen.getByRole("option", { name: "main" }));
  api.readProjectBranches.mockResolvedValueOnce({
    projectId: "p",
    branches: ["dev"],
    localBranches: ["dev"],
  });
  api.readHistoryArtifact.mockResolvedValueOnce({
    relativePath: ".goga/history/2026/alpha/plan.md",
    text: "# Обновлённый файл",
    format: "markdown",
  });
  const publish = screen.getByRole("button", { name: "Опубликовать" });
  fireEvent.click(publish);
  await waitFor(() =>
    expect(api.listHistoryArtifacts).toHaveBeenCalledTimes(2),
  );
  await screen.findByRole("heading", { name: "Задача" });
  expect(api.readProjectBranches).toHaveBeenCalledTimes(2);
  expect(api.readHistoryArtifact).toHaveBeenCalledTimes(1);
  expect(publish).toHaveProperty("disabled", true);
  expect(
    screen.getByRole("combobox", { name: "В ветку" }).textContent,
  ).not.toContain("main");
  fireEvent.click(screen.getByRole("tab", { name: "Артефакты" }));
  await screen.findByRole("heading", { name: "Обновлённый файл" });
  expect(api.readHistoryArtifact).toHaveBeenCalledTimes(2);
});

it("discards the previous topic’s pending prefetch without opening a file in the new topic", async () => {
  let finish!: () => void;
  api.listHistoryArtifacts.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () =>
          resolve([{ path: "old.md", kind: "file", readable: true }]);
      }),
  );
  const view = render(<TopicOverview {...selectorCard} />);
  expect(api.listHistoryArtifacts).toHaveBeenCalledTimes(1);
  const next = { topic: "beta", branch: "feature/beta", remote: false };
  api.readTopicOverview.mockResolvedValueOnce({
    projectId: "p",
    year: "2026",
    target: next,
    text: "# Beta",
    exists: true,
  });
  view.rerender(<TopicOverview {...selectorCard} target={next} />);
  await screen.findByRole("heading", { name: "Beta" });
  expect(api.listHistoryArtifacts).toHaveBeenLastCalledWith(
    "p",
    "2026",
    "beta",
    next,
  );
  await act(async () => finish());
  fireEvent.click(screen.getByRole("tab", { name: "Артефакты" }));
  expect(screen.getByRole("button", { name: "Файл plan.md" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Файл old.md" })).toBeNull();
  expect(api.listHistoryArtifacts).toHaveBeenCalledTimes(2);
  expect(api.readHistoryArtifact).not.toHaveBeenCalled();
});

it("does not read artifacts from primary while clone ownership is uncertain", async () => {
  const view = render(
    <TopicOverview {...selectorCard} ownerReadState="loading" />,
  );
  fireEvent.click(screen.getByRole("tab", { name: "Артефакты" }));
  expect(api.listHistoryArtifacts).not.toHaveBeenCalled();
  view.rerender(
    <TopicOverview
      {...selectorCard}
      ownerReadState="error"
      ownerReadError="Нет доступа к копии"
    />,
  );
  await screen.findAllByText("Нет доступа к копии");
  expect(screen.queryByRole("status")).toBeNull();
  expect(api.listHistoryArtifacts).not.toHaveBeenCalled();
  expect(api.readProjectBranches).not.toHaveBeenCalled();
});

it("refreshes reads but keeps History selection when the same context gets a new revision", async () => {
  const owner = {
    projectId: "p",
    year: "2026",
    topic: "alpha",
    branch: "alpha",
    contextId: "ctx-" + "a".repeat(64),
    revision: "old",
  };
  const props = {
    project,
    owner,
    onBack: vi.fn(),
    onSaved: vi.fn(),
    guard: { current: null },
    onBusy: vi.fn(),
  };
  const view = render(<ProjectSettings {...props} />);
  fireEvent.click(screen.getByRole("button", { name: "История" }));
  const entry = await screen.findByLabelText("Запись истории");
  await waitFor(() =>
    expect((entry as HTMLSelectElement).disabled).toBe(false),
  );
  fireEvent.click(entry);
  fireEvent.click(screen.getByRole("option", { name: "alpha" }));
  fireEvent.click(await screen.findByRole("button", { name: "Файл plan.md" }));
  await screen.findByRole("heading", { name: "Артефакт" });
  view.rerender(
    <ProjectSettings {...props} owner={{ ...owner, revision: "new" }} />,
  );
  await waitFor(() =>
    expect(api.readHistoryArtifact).toHaveBeenLastCalledWith(
      { ...owner, revision: "new" },
      "2026",
      "alpha",
      "plan.md",
      undefined,
    ),
  );
  await screen.findByRole("heading", { name: "Артефакт" });
});

it("opens artifact reader from a selector card mounted beside main-area as in App", async () => {
  const close = vi.fn();
  render(
    <div className="app-shell">
      <main className="main-area" />
      <TopicOverview
        project={project}
        year="2026"
        target={target}
        board={null}
        showArtifacts
        onClose={close}
        onChanged={() => {}}
      />
    </div>,
  );
  fireEvent.click(screen.getByRole("tab", { name: "Артефакты" }));
  fireEvent.click(await screen.findByRole("button", { name: "Файл plan.md" }));
  await screen.findByRole("heading", { name: "Артефакт" });
  fireEvent.click(screen.getByRole("button", { name: "Развернуть документ" }));
  const reader = screen.getByRole("dialog", { name: "Просмотр plan.md" });
  expect(
    screen.queryByText("Не удалось определить рабочую область для просмотра."),
  ).toBeNull();
  fireEvent(reader, new Event("cancel", { bubbles: true, cancelable: true }));
  expect(close).not.toHaveBeenCalled();
  expect(screen.getByRole("dialog", { name: "alpha" })).toBeTruthy();
});
