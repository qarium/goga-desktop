// @vitest-environment jsdom
import React from "react";
import { beforeEach, afterEach, it, expect, vi } from "vitest";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
  within,
} from "@testing-library/react";
import { BuildForm, createBuildDrafts } from "../src/renderer/BuildForm";
import { LaunchForm } from "../src/renderer/LaunchForm";
import { createDraftStore } from "../src/renderer/task-drafts";
import {
  createSettingsDocuments,
  documentKey,
} from "../src/renderer/settings-documents";
import {
  contextKey,
  contextRequestKey,
  draftKey,
} from "../src/renderer/topic-context";
const project = { id: "p", name: "Project", path: "/primary" };
const a = {
  projectId: "p",
  year: "2026",
  topic: "a",
  branch: "a",
  contextId: "ctx-" + "a".repeat(64),
  revision: "00000000-0000-4000-8000-000000000001",
};
const b = { ...a, topic: "b", branch: "b", contextId: "ctx-" + "b".repeat(64) };
const catalogFor = (scope: typeof a) => ({
  pipelines: [
    { id: "verify", name: "Verify", description: "From " + scope.topic },
  ],
  topics: [],
  currentBranch: scope.branch,
  workflows: [],
  profiles: [],
  branches: ["main"],
});
let api: any;
beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
  api = {
    buildContext: vi.fn(async (scope: any) => ({
      revision: "build-rev",
      branch: scope.branch,
      capabilities: [],
      defaults: { skipReview: false, profile: "" },
      branches: ["main"],
      workflows: [],
      profiles: [],
      historyPlan: { path: "docs/plan.md" },
    })),
    readBuildPlan: vi.fn(async (scope: any, path: string) => ({
      path,
      text: "Plan " + scope.topic,
      version: scope.topic,
    })),
    listBuildFiles: vi.fn(async () => ({ directory: "", entries: [] })),
    launchBuild: vi.fn(async (request: any) => ({
      id: "build",
      projectId: "p",
      ...request,
    })),
    discover: vi.fn(async (scope: typeof a) => catalogFor(scope)),
    preview: vi.fn(async () => ({
      token: "preview",
      stages: [{ id: "one", title: "One" }],
      workflow: null,
      profile: null,
    })),
    readTopicTask: vi.fn(async (request: any) => ({
      text: "Task " + request.context.topic,
      exists: true,
      version: "v",
      path: "todo.md",
    })),
    checkoutBranch: vi.fn(async (scope: any) => scope.branch),
    launch: vi.fn(async (request: any) => ({ id: "pipeline", ...request })),
    readProjectDocument: vi.fn(async (scope: any) => ({
      text: "Config " + scope.topic,
      exists: true,
      version: scope.topic,
      relativePath: ".goga/config.yml",
    })),
    saveProjectDocument: vi.fn(
      async (scope: any, _target: any, text: string) => ({
        text,
        exists: true,
        version: scope.topic + "-saved",
      }),
    ),
  };
  window.goga = api;
});
afterEach(cleanup);
it("separates stable owner keys from revision-aware request keys", () => {
  const revised = { ...a, revision: "new" };
  expect(contextKey(a)).toBe(contextKey(revised));
  expect(contextRequestKey(a)).not.toBe(contextRequestKey(revised));
});
it("binds every build read, chooser and launch to the narrow owner reference", async () => {
  render(
    <BuildForm
      project={project}
      owner={a}
      onCancel={() => {}}
      onLaunched={() => {}}
    />,
  );
  await screen.findByText("План доступен");
  expect(api.buildContext).toHaveBeenCalledWith(a, expect.anything());
  expect(api.readBuildPlan).toHaveBeenCalledWith(a, "docs/plan.md");
  fireEvent.click(screen.getByRole("button", { name: "Выбрать файл…" }));
  await waitFor(() => expect(api.listBuildFiles).toHaveBeenCalledWith(a, ""));
  fireEvent.click(
    within(screen.getByRole("dialog")).getByRole("button", { name: "Отмена" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(api.launchBuild).toHaveBeenCalled());
  expect(api.launchBuild.mock.calls[0][0].context).toEqual(a);
  expect(api.launchBuild.mock.calls[0][0].planVersion).toBe("a");
});
it("preserves independent build drafts for two clones of the same project", async () => {
  const drafts = createBuildDrafts();
  const form = render(
    <BuildForm
      key="a"
      project={project}
      owner={a}
      drafts={drafts}
      onCancel={() => {}}
      onLaunched={() => {}}
    />,
  );
  await screen.findByText("План доступен");
  fireEvent.change(screen.getByLabelText("План сборки"), {
    target: { value: "a.md" },
  });
  form.rerender(
    <BuildForm
      key="b"
      project={project}
      owner={b}
      drafts={drafts}
      onCancel={() => {}}
      onLaunched={() => {}}
    />,
  );
  await screen.findByText("План доступен");
  expect((screen.getByLabelText("План сборки") as HTMLInputElement).value).toBe(
    "docs/plan.md",
  );
  expect(drafts.has(draftKey(a, "build"))).toBe(true);
});
it("uses contextual catalog/task/preview/branch without offering another topic selection", async () => {
  const formReadId = "00000000-0000-4000-8000-000000000002";
  api.discover.mockResolvedValue({ ...catalogFor(a), formReadId });
  render(
    <LaunchForm
      project={project}
      owner={a}
      onCancel={() => {}}
      onLaunched={() => {}}
    />,
  );
  const task = await screen.findByRole("textbox", {
    name: "Что нужно сделать?",
  });
  await waitFor(() =>
    expect((task as HTMLTextAreaElement).value).toBe("Task a"),
  );
  expect(api.readTopicTask).toHaveBeenCalledExactlyOnceWith({
    projectId: project.id,
    context: a,
    topic: a.topic,
    branch: a.branch,
    formReadId,
  });
  expect(api.preview.mock.calls[0][0]).toMatchObject({
    context: a,
    formReadId,
  });
  expect(api.discover).toHaveBeenCalledExactlyOnceWith(a, {
    forLaunchForm: true,
  });
  fireEvent.click(screen.getByRole("button", { name: "Перечитать задачу" }));
  await waitFor(() => expect(api.readTopicTask).toHaveBeenCalledTimes(2));
  expect(api.readTopicTask.mock.calls[1][0]).not.toHaveProperty("formReadId");
  expect(
    api.preview.mock.calls.every(
      ([request]: any[]) => request.context?.contextId === a.contextId,
    ),
  ).toBe(true);
  expect(screen.queryByText("Существующий")).toBeNull();
  expect(screen.queryByText("Создать новый")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(api.launch).toHaveBeenCalled());
  expect(api.launch.mock.calls[0][0]).not.toHaveProperty("formReadId");
  expect(api.checkoutBranch).toHaveBeenCalledWith(a);
  expect(api.launch.mock.calls[0][0]).toMatchObject({
    context: a,
    topic: { mode: "existing", branch: "a", topic: "a" },
  });
});
it("waits for the next owner's catalog rather than sending a previous form hint across navigation", async () => {
  const hintA = "00000000-0000-4000-8000-00000000000a";
  const hintB = "00000000-0000-4000-8000-00000000000b";
  let finishB!: () => void;
  api.discover
    .mockResolvedValueOnce({ ...catalogFor(a), formReadId: hintA })
    .mockReturnValueOnce(
      new Promise((resolve) => {
        finishB = () => resolve({ ...catalogFor(b), formReadId: hintB });
      }),
    );
  const form = (owner: typeof a) => (
    <LaunchForm
      project={project}
      owner={owner}
      onCancel={() => {}}
      onLaunched={() => {}}
    />
  );
  const view = render(form(a));
  await waitFor(() => expect(api.readTopicTask).toHaveBeenCalledTimes(1));
  view.rerender(form(b));
  await waitFor(() => expect(api.discover).toHaveBeenCalledTimes(2));
  expect(api.readTopicTask).toHaveBeenCalledTimes(1);
  expect(api.preview).toHaveBeenCalledTimes(1);
  finishB();
  await waitFor(() => expect(api.readTopicTask).toHaveBeenCalledTimes(2));
  expect(api.readTopicTask.mock.calls[1][0]).toMatchObject({
    context: b,
    formReadId: hintB,
  });
  expect(api.preview.mock.calls[1][0]).toMatchObject({
    context: b,
    formReadId: hintB,
  });
});
it("keeps contextual document drafts and saves separate from primary and another clone", async () => {
  const docs = createSettingsDocuments();
  const sourceA = {
    scope: "project" as const,
    projectId: "p",
    context: a,
    target: { kind: "config" as const },
  };
  const sourceB = { ...sourceA, context: b };
  expect(documentKey(sourceA)).not.toBe(documentKey(sourceB));
  expect(documentKey(sourceA)).not.toBe(
    documentKey({ ...sourceA, context: undefined }),
  );
  await docs.open(sourceA);
  await docs.open(sourceB);
  docs.edit(sourceA, "Edited A");
  await docs.save(sourceA);
  expect(api.readProjectDocument).toHaveBeenCalledWith(a, { kind: "config" });
  expect(api.saveProjectDocument).toHaveBeenCalledWith(
    a,
    { kind: "config" },
    "Edited A",
    "a",
  );
  expect(docs.get(sourceB).text).toBe("Config b");
  expect(docs.projectRevision(a)).toBe(1);
  expect(docs.projectRevision(b)).toBe(0);
});
it("offers workflow choices from the selected clone without reading or saving in the primary project", async () => {
  const { ProcessesWorkspace } =
    await import("../src/renderer/processes/ProcessesWorkspace");
  api.listProcessSources = vi.fn(async (owner: typeof a) => ({
    pipelines: [],
    profiles: [],
    workflows: [
      {
        kind: "workflow",
        name: `review-${owner.topic}`,
        origin: "project",
        editable: true,
        path: `.goga/workflows/review-${owner.topic}.yml`,
      },
    ],
  }));
  const store = createSettingsDocuments();
  const workspace = (owner: typeof a) => (
    <ProcessesWorkspace
      key={owner.contextId}
      project={project}
      owner={owner}
      store={store}
    />
  );
  const view = render(workspace(a));
  for (const owner of [a, b]) {
    view.rerender(workspace(owner));
    await waitFor(() =>
      expect(api.listProcessSources).toHaveBeenCalledWith(owner),
    );
    fireEvent.click(screen.getByRole("combobox", { name: "Workflow" }));
    const list = within(
      await screen.findByRole("listbox", { name: "Workflow" }),
    );
    expect(
      list.queryByRole("option", {
        name: new RegExp(owner === a ? "review-b" : "review-a"),
      }),
    ).toBeNull();
    fireEvent.click(
      list.getByRole("option", { name: new RegExp(`review-${owner.topic}`) }),
    );
    await waitFor(() =>
      expect(api.readProjectDocument).toHaveBeenCalledWith(owner, {
        kind: "workflow",
        name: `review-${owner.topic}`,
      }),
    );
  }
  expect(
    api.listProcessSources.mock.calls.map(([owner]: [typeof a]) => owner),
  ).toEqual([a, b]);
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("does not publish a late plan from A into B with the same relative filename", async () => {
  let resolveA: (doc: any) => void = () => {};
  api.readBuildPlan.mockImplementation((scope: any, path: string) =>
    scope.contextId === a.contextId
      ? new Promise((resolve) => {
          resolveA = resolve;
        })
      : Promise.resolve({ path, text: "Plan B", version: "b" }),
  );
  const form = render(
    <BuildForm
      key="a"
      project={project}
      owner={a}
      onCancel={() => {}}
      onLaunched={() => {}}
    />,
  );
  await waitFor(() =>
    expect(api.readBuildPlan).toHaveBeenCalledWith(a, "docs/plan.md"),
  );
  form.rerender(
    <BuildForm
      key="b"
      project={project}
      owner={b}
      onCancel={() => {}}
      onLaunched={() => {}}
    />,
  );
  await screen.findByText("План доступен");
  resolveA({ path: "docs/plan.md", text: "Late plan A", version: "a" });
  fireEvent.click(screen.getByRole("button", { name: "Запустить" }));
  await waitFor(() => expect(api.launchBuild).toHaveBeenCalled());
  expect(api.launchBuild.mock.calls[0][0]).toMatchObject({
    context: b,
    planVersion: "b",
  });
});
