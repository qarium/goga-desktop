import "./helpers/overview-browser-fixture";
// @vitest-environment jsdom
import React from "react";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
  within,
} from "@testing-library/react";
import { openFirstProject } from "./helpers/open-first-project";
import { App } from "../src/renderer/App";
let api: any;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  api = {
    listOverviewDirectory: vi.fn(async (_scope, path) => ({
      path,
      entries: [],
      truncated: false,
    })),
    readOverviewSchema: vi.fn(async () => []),
    listProjects: vi.fn(async () => [
      { id: "p", name: "Alpha", path: "/fixture" },
    ]),
    runs: vi.fn(async () => []),
    selectRun: vi.fn(async () => {}),
    onRuns: () => () => {},
    onFocusRun: () => () => {},
    onViewError: () => () => {},
    readProjectSettings: vi.fn(async () => ({
      value: { executable: "goga", profile: "", env: [] },
      version: "v",
      profiles: [],
    })),
    listSettings: vi.fn(async () => ({ profiles: [] })),
  };
  window.goga = api;
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it.each(["claude-account", "claude-custom", "chatgpt", "codex-custom", "qwen"] as const)("keeps the general assistant on the active Settings tab without sending a message (%s)", async auth => {
  const claude = auth.startsWith("claude-");
  const chat = { handle: "home:test", generation: 0, messages: [],
    ...(!claude && {backend: "opencode-native-exa", nativeModes: true, nativeDiagnostics: true}) };
  api.assistant = {
    listConnections: vi.fn(async () => [{ id: "fixture", name: "Test", agent: claude ? "claude" : auth === "qwen" ? "qwen" : "codex", auth: auth === "qwen" ? undefined : auth, model: "fixture", endpoint: "", envKeys: [] }]),
    open: vi.fn(async () => chat), send: vi.fn(), saveComposer: vi.fn(),
    permissions: vi.fn(async () => []),
  };
  render(<App />);
  fireEvent.click(await screen.findByRole("button", { name: "Настройки" }));
  fireEvent.click(await screen.findByRole("button", { name: "Ассистент" }));
  const panel = within(await screen.findByRole("complementary", { name: "Ассистент" }));
  const assertScreen = async (name: string, section: "workspace" | "profiles") => {
    const mark = await panel.findByRole("group", {name:"Текущий раздел: " + name});
    expect(mark.textContent).toBe(name);
    expect(mark.parentElement?.classList.contains("assistant-context-badges")).toBe(true);
    expect(mark.parentElement?.firstElementChild).toBe(mark);
    expect(mark.matches("button,[role=button]")).toBe(false);
    const preview = within(mark).getByRole("button", { name: "Просмотреть: " + name });
    expect(within(mark).getAllByRole("button")).toEqual([preview]);
    expect(preview.getAttribute("aria-expanded")).toBe("false");
    fireEvent.click(preview);
    const region = within(mark).getByRole("region");
    expect(preview.getAttribute("aria-controls")).toBe(region.id);
    expect(JSON.parse(region.textContent!)).toEqual({
      screen: "settings", section,
      relatedSkills: [section === "workspace" ? "goga-ui-settings-general" : "goga-ui-settings-profiles"],
    });
    fireEvent.keyDown(region, { key: "Escape" });
    expect(within(mark).queryByRole("region")).toBeNull();
    expect(document.activeElement).toBe(preview);
    expect(panel.queryByText("Текущий раздел: " + name)).toBeNull();
    expect(panel.getByRole("textbox").getAttribute("placeholder")).not.toContain(name);
  };
  await assertScreen("Настройки / Общие", "workspace");
  const tabs = within(screen.getByRole("navigation", { name: "Разделы настроек" }));
  fireEvent.click(tabs.getByRole("button", { name: "Профили" }));
  await assertScreen("Настройки / Профили", "profiles");
  expect(api.assistant.send).not.toHaveBeenCalled();
});
it("opens project files and project settings from distinct labeled and illustrated sections", async () => {
  render(<App />);
  await openFirstProject();
  fireEvent.click(await screen.findByRole("button", { name: "Настройки проекта" }));
  expect(await screen.findByRole("heading", { name: "Настройки проекта" })).toBeTruthy();
  const tabs = screen.getByRole("tablist", { name: "Разделы проекта" });
  expect(
    within(tabs)
      .getAllByRole("button")
      .map((x) => x.textContent),
  ).toEqual(["Проект", "Процессы", "Топики", "Настройки"]);
  expect(within(tabs).getByRole("button", { name: "Проект" }).querySelector("svg.lucide-folder-open")).toBeTruthy();
  expect(within(tabs).getByRole("button", { name: "Настройки проекта" }).querySelector("svg.lucide-settings")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Настройки" }).closest(".project-page")).toBeNull();
  for (const button of within(tabs).getAllByRole("button")) {
    expect(button.querySelector('svg[aria-hidden="true"]')).toBeTruthy();
  }
  expect(await screen.findByLabelText("Исполняемый файл")).toBeTruthy();
  expect(screen.queryByText("ПРОЕКТ / Alpha")).toBeNull();
  expect(screen.getByRole("button", { name: "Запуски" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Запустить" })).toBeTruthy();
});
it("guards dirty Home edits before opening another project section", async () => {
  render(<App />);
  await openFirstProject();
  fireEvent.click(await screen.findByRole("button", { name: "Настройки проекта" }));
  fireEvent.change(await screen.findByLabelText("Исполняемый файл"), {
    target: { value: "/changed" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Топики" }));
  expect(
    await screen.findByRole("heading", { name: "Сохранить изменения?" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Отмена" }));
  expect(
    (screen.getByLabelText("Исполняемый файл") as HTMLInputElement).value,
  ).toBe("/changed");
});
it("build run shows live output without Dashboard budget and can repeat independently of forms", async () => {
  const run = {
    id: "b",
    kind: "build",
    projectId: "p",
    pipeline: "Сборка",
    topic: "topic",
    branch: "main",
    status: "exited",
    startedAt: "now",
    workflow: null,
    profile: null,
    build: {
      planPath: "plan.md",
      planVersion: "v",
      clean: false,
      update: false,
      skipManifestCheck: false,
    },
    output: { text: "Built successfully", truncated: false },
  };
  api.runs.mockResolvedValue([run]);
  api.repeatBuild = vi.fn(async () => ({
    ...run,
    id: "b2",
    status: "running",
  }));
  render(<App />);
  await openFirstProject();
  fireEvent.click(await screen.findByRole("tab", { name: /Сборка/ }));
  expect(await screen.findByText("Built successfully")).toBeTruthy();
  expect(screen.queryByText(/Dashboard/)).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Повторить сборку" }));
  await waitFor(() => expect(api.repeatBuild).toHaveBeenCalledWith("b", false));
  expect(
    await screen.findByRole("heading", { name: "Сборка выполняется" }),
  ).toBeTruthy();
  expect(api.selectRun).not.toHaveBeenCalledWith("b2");
});

it("enters the first project through Overview without eagerly loading Project settings", async () => {
  render(<App />);
  await openFirstProject();
  await screen.findByRole("button", { name: "Проект" });
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Проект" })
        .getAttribute("aria-pressed"),
    ).toBe("true"),
  );
  expect(
    await screen.findByRole("region", { name: "Обзор проекта" }),
  ).toBeTruthy();
  expect(api.readOverviewSchema).toHaveBeenCalledWith("p");
  expect(api.readProjectSettings).not.toHaveBeenCalled();
});
it("enters unseen and added projects through Overview, but retains the last section of visited projects", async () => {
  const q = { id: "q", name: "Beta", path: "/fixture/beta" };
  api.listProjects.mockResolvedValue([
    { id: "p", name: "Alpha", path: "/fixture" },
    q,
  ]);
  api.chooseProject = vi.fn(async () => ({
    id: "r",
    name: "Gamma",
    path: "/fixture/gamma",
  }));
  render(<App />);
  await openFirstProject();
  await screen.findByRole("button", { name: "Alpha" });
  fireEvent.click(screen.getByRole("button", { name: "Настройки проекта" }));
  await screen.findByLabelText("Исполняемый файл");
  fireEvent.click(screen.getByRole("button", { name: "Beta" }));
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Проект" })
        .getAttribute("aria-pressed"),
    ).toBe("true"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Alpha" }));
  expect(
    screen.getByRole("button", { name: "Настройки проекта" }).getAttribute("aria-pressed"),
  ).toBe("true");
  fireEvent.click(screen.getByRole("button", { name: "Добавить проект" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Открыть существующий…" }));
  await screen.findByRole("button", { name: "Gamma" });
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Проект" })
        .getAttribute("aria-pressed"),
    ).toBe("true"),
  );
  api.chooseProject.mockResolvedValueOnce({
    id: "p",
    name: "Alpha",
    path: "/fixture",
  });
  fireEvent.click(screen.getByRole("button", { name: "Добавить проект" }));
  fireEvent.click(await screen.findByRole("menuitem", { name: "Открыть существующий…" }));
  await waitFor(() =>
    expect(
      screen
        .getByRole("button", { name: "Настройки проекта" })
        .getAttribute("aria-pressed"),
    ).toBe("true"),
  );
});
