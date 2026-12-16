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
import { ContextDocuments } from "../src/renderer/ContextDocuments";
import { ProjectSettings } from "../src/renderer/ProjectSettings";
import { ProjectDocuments } from "../src/renderer/ProjectDocuments";
import { RetainedViews } from "../src/renderer/RetainedViews";
import {
  createSettingsDocuments,
  documentKey,
} from "../src/renderer/settings-documents";
const project = { id: "p", name: "P", path: "/p" };
let api: any;
const view = () => {
  const el = document
    .querySelector(".yaml-code-editor")
    ?.shadowRoot?.querySelector(".cm-content");
  return el ? EditorView.findFromDOM(el as HTMLElement)! : null;
};
beforeEach(() => {
  api = {
    readProjectSettings: vi.fn(async () => ({
      version: "s",
      profiles: [],
      value: { executable: "goga", profile: "", env: [] },
    })),
    listHistoryYears: vi.fn(async () => ["2026"]),
    listHistoryEntries: vi.fn(async () => []),
    listProjectTools: vi.fn(async () => []),
    listProjectSpecifications: vi.fn(async () => ({ exists: false, paths: [] })),
    resolveProjectDockerfile: vi.fn(async () => ({
      relativePath: ".goga/Dockerfile",
      configured: false,
    })),
    readProjectDocument: vi.fn(async () => ({
      relativePath: ".goga/Dockerfile",
      exists: false,
      text: "",
      version: "v",
    })),
    saveProjectDocument: vi.fn(
      async (_id: any, _target: any, text: string) => ({
        text,
        version: "v2",
        exists: true,
        relativePath: ".goga/Dockerfile",
      }),
    ),
  };
  window.goga = api;
});
afterEach(cleanup);
const settings = (store: ReturnType<typeof createSettingsDocuments>, selectedTab?: string) => (
  <ProjectSettings
    project={project}
    documents={store}
    selectedTab={selectedTab}
    guard={{ current: null }}
    onBack={vi.fn()}
    onSaved={vi.fn()}
    onBusy={vi.fn()}
  />
);
const imageTarget = { kind: "dockerfile", path: ".goga/Dockerfile" } as const;
const tab = (name: string) => fireEvent.click(screen.getByRole("button", { name }));

it("warms the project files and history years without opening editors or scanning other catalogs", async () => {
  const store = createSettingsDocuments();
  render(settings(store));
  await screen.findByLabelText("Исполняемый файл");
  expect(api.resolveProjectDockerfile).toHaveBeenCalledExactlyOnceWith("p");
  expect(api.readProjectDocument).toHaveBeenCalledWith("p", { kind: "config" });
  expect(api.readProjectDocument).toHaveBeenCalledWith("p", imageTarget);
  expect(api.listHistoryYears).toHaveBeenCalledExactlyOnceWith("p");
  expect(api.listHistoryEntries).not.toHaveBeenCalled();
  expect(api.listProjectTools).not.toHaveBeenCalled();
  expect(api.listProjectSpecifications).not.toHaveBeenCalled();
  expect(view()).toBeNull();
  tab("Образ");
  expect(screen.queryByRole("status", { name: /путь Dockerfile/i })).toBeNull();
  await waitFor(() => expect(view()).not.toBeNull());
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1);
  tab("Конфигурация");
  await waitFor(() => expect(view()).not.toBeNull());
  expect(api.readProjectDocument).toHaveBeenCalledTimes(2);
  tab("История");
  await waitFor(() => expect(api.listHistoryEntries).toHaveBeenCalledWith("p", "2026"));
  expect(api.listHistoryYears).toHaveBeenCalledTimes(1);
  tab("Обновить");
  await waitFor(() => expect(api.listHistoryYears).toHaveBeenCalledTimes(2));
  tab("Образ");
  await waitFor(() => expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(2));
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});

it("joins pending image metadata and source reads and keeps each loading indicator until settled", async () => {
  let finishPath!: (metadata: unknown) => void;
  let finishFile!: (file: unknown) => void;
  api.resolveProjectDockerfile.mockImplementationOnce(() => new Promise(resolve => { finishPath = resolve; }));
  api.readProjectDocument.mockImplementation((_id: string, target: { kind: string }) =>
    target.kind === "dockerfile"
      ? new Promise(resolve => { finishFile = resolve; })
      : Promise.resolve({ text: "", version: "config", exists: true }),
  );
  render(settings(createSettingsDocuments()));
  await screen.findByLabelText("Исполняемый файл");
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1);
  tab("Образ");
  expect(screen.getByRole("status", { name: /путь Dockerfile/i })).toBeTruthy();
  await act(async () => finishPath({ relativePath: imageTarget.path, configured: false }));
  expect(document.querySelector(".loading-state")).toBeTruthy();
  expect(view()).toBeNull();
  await act(async () => finishFile({ text: "FROM alpine", exists: true, version: "d" }));
  await waitFor(() => expect(view()?.state.doc.toString()).toBe("FROM alpine"));
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1);
  expect(api.readProjectDocument).toHaveBeenCalledTimes(2);
  expect(document.querySelector(".loading-state")).toBeNull();
});

it("keeps a failed warm read local to Image and retries only on request", async () => {
  api.resolveProjectDockerfile.mockRejectedValueOnce(Error("Path unavailable"));
  render(settings(createSettingsDocuments()));
  await screen.findByLabelText("Исполняемый файл");
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("alert")).toBeNull();
  tab("Образ");
  await screen.findByText("Path unavailable");
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1);
  tab("Повторить загрузку");
  await waitFor(() => expect(view()).not.toBeNull());
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(2);
});

it("drops a pending warm path even if the image tab joined it before checkout", async () => {
  let resolve!: (metadata: unknown) => void;
  api.resolveProjectDockerfile.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const store = createSettingsDocuments();
  render(settings(store));
  await screen.findByLabelText("Исполняемый файл");
  tab("Образ");
  await act(async () => store.refreshProject("p"));
  await waitFor(() => expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(2));
  await act(async () => resolve({ relativePath: "old/Dockerfile", configured: true }));
  await waitFor(() => expect(view()).not.toBeNull());
  expect(api.readProjectDocument).not.toHaveBeenCalledWith("p", { kind: "dockerfile", path: "old/Dockerfile" });
  expect(api.readProjectDocument).toHaveBeenCalledWith("p", imageTarget);
  expect(screen.queryByRole("alert")).toBeNull();
});

it("keeps an in-flight image check when an unrelated tool file is saved", async () => {
  let finish!: (metadata: unknown) => void;
  api.resolveProjectDockerfile.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const store = createSettingsDocuments();
  render(settings(store));
  await screen.findByLabelText("Исполняемый файл");
  const tool = {
    scope: "project",
    projectId: "p",
    target: { kind: "tool", tool: "fixture", path: "sample.yml" },
  } as const;
  await act(async () => {
    await store.open(tool);
    store.edit(tool, "name: sample");
    await store.save(tool);
  });
  expect(store.projectRevision("p")).toBe(1);
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1);
  await act(async () => finish({ relativePath: "current/Dockerfile", configured: true }));
  expect(api.readProjectDocument).toHaveBeenCalledWith("p", { kind: "dockerfile", path: "current/Dockerfile" });
  tab("Образ");
  await screen.findByText("current/Dockerfile");
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1);
  expect(api.listHistoryYears).toHaveBeenCalledTimes(1);
  expect(api.readProjectDocument).toHaveBeenCalledTimes(3);
});

it("invalidates warm history years when the same working copy switches branches", async () => {
  const store = createSettingsDocuments();
  render(settings(store));
  await screen.findByLabelText("Исполняемый файл");
  expect(api.listHistoryYears).toHaveBeenCalledExactlyOnceWith("p");
  api.listHistoryYears.mockResolvedValue(["2027"]);
  await act(async () => store.refreshProject("p"));
  tab("История");
  await waitFor(() => expect(api.listHistoryEntries).toHaveBeenCalledExactlyOnceWith("p", "2027"));
  expect(api.listHistoryYears).toHaveBeenCalledTimes(2);
  // A second checkout can keep the year but change its entries.
  await act(async () => store.refreshProject("p"));
  await waitFor(() => expect(api.listHistoryEntries).toHaveBeenCalledTimes(2));
  expect(api.listHistoryEntries).toHaveBeenLastCalledWith("p", "2027");
  expect(api.listHistoryYears).toHaveBeenCalledTimes(3);
});

it("replaces a pending first Dockerfile read when a config save selects a new file, without offering draft discard", async () => {
  let finish!: (file: unknown) => void;
  api.readProjectDocument.mockImplementation((_id: string, target: { path?: string }) =>
    target.path === imageTarget.path
      ? new Promise(resolve => { finish = resolve; })
      : Promise.resolve({ text: target.path ? "FROM current" : "", version: "v", exists: true }),
  );
  const store = createSettingsDocuments();
  render(settings(store));
  await screen.findByLabelText("Исполняемый файл");
  expect(api.readProjectDocument).toHaveBeenCalledWith("p", imageTarget);
  api.resolveProjectDockerfile.mockResolvedValue({ relativePath: "next/Dockerfile", configured: true });
  const config = { scope: "project", projectId: "p", target: { kind: "config" } } as const;
  await act(async () => {
    store.edit(config, "dockerfile: next/Dockerfile");
    await store.save(config);
  });
  tab("Образ");
  expect(screen.queryByRole("alert")).toBeNull();
  await act(async () => finish({ text: "FROM obsolete", version: "old", exists: true }));
  await waitFor(() => expect(view()?.state.doc.toString()).toBe("FROM current"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(store.dockerfile("p")?.relativePath).toBe("next/Dockerfile");
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(2);
  expect(api.readProjectDocument).toHaveBeenCalledTimes(3);
});

it("rechecks a warmed fallback made explicit at the same path before the first Image visit", async () => {
  const store = createSettingsDocuments();
  render(settings(store));
  await screen.findByLabelText("Исполняемый файл");
  expect(api.readProjectDocument).toHaveBeenCalledWith("p", imageTarget);
  api.resolveProjectDockerfile.mockResolvedValue({ relativePath: imageTarget.path, configured: true });
  api.readProjectDocument.mockResolvedValue({ text: "FROM configured", version: "new", exists: true });
  const config = { scope: "project", projectId: "p", target: { kind: "config" } } as const;
  await act(async () => {
    store.edit(config, "dockerfile: .goga/Dockerfile");
    await store.save(config);
  });
  tab("Образ");
  await waitFor(() => expect(view()?.state.doc.toString()).toBe("FROM configured"));
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(2);
});

it("drops a late path when settings are hidden and starts no new reads there", async () => {
  let resolve!: (metadata: unknown) => void;
  api.resolveProjectDockerfile.mockImplementationOnce(() => new Promise(done => { resolve = done; }));
  const store = createSettingsDocuments();
  const panel = (active: boolean) => (
    <RetainedViews activeKey={active ? "project" : null}>{settings(store)}</RetainedViews>
  );
  const ui = render(panel(true));
  await screen.findByLabelText("Исполняемый файл");
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1);
  ui.rerender(panel(false));
  await act(async () => resolve({ relativePath: "obsolete", configured: true }));
  expect(api.readProjectDocument).not.toHaveBeenCalledWith("p", { kind: "dockerfile", path: "obsolete" });
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1);
  ui.rerender(panel(true));
  await waitFor(() => expect(api.readProjectDocument).toHaveBeenCalledWith("p", imageTarget));
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(2);
});
it("uses a styled loading error with a separate retry action in Image", async () => {
  api.resolveProjectDockerfile.mockRejectedValueOnce(Error("Metadata unavailable"));
  render(
    <ProjectDocuments project={project} tab="image" store={createSettingsDocuments()} />,
  );

  const error = await screen.findByRole("alert");
  const retry = screen.getByRole("button", { name: "Повторить загрузку" });
  expect(error.textContent).toBe("Metadata unavailable");
  expect(error.classList.contains("error")).toBe(true);
  expect(error.contains(retry)).toBe(false);

  fireEvent.click(retry);
  await screen.findByText(/подключить вручную/i);
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(2);
  expect(screen.queryByRole("alert")).toBeNull();
});
it("resolves only active image tab and creates raw plain text only on Save with manual configuration notice", async () => {
  const store = createSettingsDocuments();
  const rendered = render(
    <ProjectDocuments project={project} tab="launch" store={store} />,
  );
  expect(api.resolveProjectDockerfile).not.toHaveBeenCalled();
  rendered.rerender(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await screen.findByText(/подключить вручную/i);
  expect(
    screen.queryByRole("button", { name: "Обновить путь Dockerfile" }),
  ).toBeNull();
  await waitFor(() => expect(view()).not.toBeNull());
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Удалить" })).toBeNull();
  expect(view()!.contentDOM.getAttribute("aria-label")).toBe("Dockerfile");
  const text = "FROM alpine\r\nRUN {{ [ no yaml\r\n";
  act(() => view()!.dispatch({ changes: { from: 0, insert: text } }));
  expect(
    view()!.contentDOM.querySelector(".dockerfile-keyword")?.textContent,
  ).toBe("FROM");
  fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() =>
    expect(api.saveProjectDocument).toHaveBeenCalledWith(
      "p",
      { kind: "dockerfile", path: ".goga/Dockerfile" },
      text,
      "v",
    ),
  );
});
it("retains dirty old source across tabs when config changes, and explicitly discards to new source", async () => {
  const store = createSettingsDocuments();
  const rendered = render(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await waitFor(() => expect(view()).not.toBeNull());
  act(() => view()!.dispatch({ changes: { from: 0, insert: "FROM draft" } }));
  rendered.rerender(
    <ProjectDocuments project={project} tab="launch" store={store} />,
  );
  api.resolveProjectDockerfile.mockResolvedValue({
    relativePath: "new/Dockerfile",
    configured: true,
  });
  rendered.rerender(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await screen.findByText(/Конфигурация Dockerfile изменилась/);
  expect(view()!.state.doc.toString()).toBe("FROM draft");
  expect(
    screen.getByRole("button", { name: "Сохранить" }).hasAttribute("disabled"),
  ).toBe(true);
  fireEvent.click(
    screen.getByRole("button", {
      name: "Отбросить черновик и открыть актуальный файл",
    }),
  );
  await screen.findByText("new/Dockerfile");
  await waitFor(() => expect(view()).not.toBeNull());
});
it("keys drafts by exact context and selected path", () => {
  const source = {
    scope: "project" as const,
    projectId: "p",
    target: { kind: "dockerfile" as const, path: "one" },
  };
  expect(documentKey(source)).not.toBe(
    documentKey({ ...source, target: { kind: "dockerfile", path: "two" } }),
  );
});
it("ignores late metadata from another owner and keeps source reads and drafts isolated", async () => {
  let resolveOld!: (value: any) => void;
  api.resolveProjectDockerfile.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        resolveOld = resolve;
      }),
  );
  const store = createSettingsDocuments();
  const rendered = render(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await waitFor(() =>
    expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1),
  );
  const other = { id: "q", name: "Q", path: "/q" };
  api.resolveProjectDockerfile.mockResolvedValue({
    relativePath: "Q.Dockerfile",
    configured: true,
  });
  rendered.rerender(
    <ProjectDocuments project={other} tab="image" store={store} />,
  );
  await screen.findByText("Q.Dockerfile");
  await act(async () =>
    resolveOld({ relativePath: "OLD.Dockerfile", configured: true }),
  );
  expect(screen.queryByText("OLD.Dockerfile")).toBeNull();
  await waitFor(() => expect(view()).not.toBeNull());
  expect(api.readProjectDocument).toHaveBeenCalledWith("q", {
    kind: "dockerfile",
    path: "Q.Dockerfile",
  });
  act(() => view()!.dispatch({ changes: { from: 0, insert: "FROM q draft" } }));
  rendered.rerender(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await waitFor(() => expect(view()).not.toBeNull());
  expect(view()!.state.doc.toString()).not.toContain("FROM q draft");
});

it("places image immediately after configuration and before tools in both settings contexts", async () => {
  api.readProjectSettings = vi.fn(async () => ({
    version: "s",
    profiles: [],
    value: {
      executable: "goga",
      profile: "",
      env: [],
      startupTimeoutMinutes: 5,
    },
  }));
  api.listSettings = vi.fn(async () => []);
  api.listProjectProfiles = vi.fn(async () => []);
  const store = createSettingsDocuments();
  const first = render(
    <ProjectSettings
      project={project}
      documents={store}
      guard={{ current: null }}
      onBack={() => {}}
      onSaved={() => {}}
      onBusy={() => {}}
    />,
  );
  const check = (label: string) => {
    const nav = screen.getByRole("navigation", { name: label });
    const labels = Array.from(nav.querySelectorAll("button")).map(
      (x) => x.textContent,
    );
    expect(labels.slice(labels.indexOf("Образ") - 1, labels.indexOf("Образ") + 1)).toEqual(["Конфигурация", "Образ"]);
    expect(labels.indexOf("Образ")).toBeLessThan(labels.indexOf("Инструменты"));
  };
  check("Разделы настроек проекта");
  first.unmount();
  const owner = {
    projectId: "p",
    year: "2026",
    topic: "topic",
    branch: "branch",
    contextId: "ctx-" + "a".repeat(64),
    revision: "00000000-0000-4000-8000-000000000001",
  };
  render(<ContextDocuments project={project} store={store} owner={owner} />);
  check("Файлы топика");
  expect(api.resolveProjectDockerfile).toHaveBeenCalledExactlyOnceWith("p");
  fireEvent.click(screen.getByRole("button", { name: "Образ" }));
  await waitFor(() =>
    expect(api.resolveProjectDockerfile).toHaveBeenCalledWith(owner),
  );
});

it("retains a dirty fallback when null becomes an explicit selection of the same path", async () => {
  const store = createSettingsDocuments();
  const rendered = render(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await waitFor(() => expect(view()).not.toBeNull());
  act(() =>
    view()!.dispatch({ changes: { from: 0, insert: "FROM fallback draft" } }),
  );
  api.resolveProjectDockerfile.mockResolvedValue({
    relativePath: ".goga/Dockerfile",
    configured: true,
  });
  rendered.rerender(
    <ProjectDocuments project={project} tab="launch" store={store} />,
  );
  rendered.rerender(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await waitFor(() =>
    expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(2),
  );
  await screen.findByText(/Конфигурация Dockerfile изменилась/);
  expect(view()!.state.doc.toString()).toBe("FROM fallback draft");
  expect(
    screen.getByRole("button", { name: "Сохранить" }).hasAttribute("disabled"),
  ).toBe(true);
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("does not leak a late metadata rejection into a different context of the same project", async () => {
  const first = {
    projectId: "p",
    year: "2026",
    topic: "one",
    branch: "one",
    contextId: "ctx-" + "a".repeat(64),
    revision: "00000000-0000-4000-8000-000000000001",
  };
  const second = {
    ...first,
    topic: "two",
    branch: "two",
    contextId: "ctx-" + "b".repeat(64),
  };
  let rejectOld!: (reason: Error) => void;
  api.resolveProjectDockerfile.mockImplementationOnce(
    () =>
      new Promise((_resolve, reject) => {
        rejectOld = reject;
      }),
  );
  const store = createSettingsDocuments();
  const rendered = render(
    <ProjectDocuments
      project={project}
      owner={first}
      tab="image"
      store={store}
    />,
  );
  await waitFor(() =>
    expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(1),
  );
  api.resolveProjectDockerfile.mockResolvedValue({
    relativePath: "second/Dockerfile",
    configured: true,
  });
  rendered.rerender(
    <ProjectDocuments
      project={project}
      owner={second}
      tab="image"
      store={store}
    />,
  );
  await screen.findByText("second/Dockerfile");
  await act(async () => rejectOld(Error("Old owner failure")));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.resolveProjectDockerfile).toHaveBeenLastCalledWith(second);
});

it("automatically rereads path on reopening an image tab with a clean document", async () => {
  const store = createSettingsDocuments();
  const rendered = render(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await waitFor(() => expect(view()).not.toBeNull());
  rendered.rerender(
    <ProjectDocuments project={project} tab="launch" store={store} />,
  );
  api.resolveProjectDockerfile.mockResolvedValue({
    relativePath: "next/Dockerfile",
    configured: true,
  });
  rendered.rerender(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await screen.findByText("next/Dockerfile");
  expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(2);
  await waitFor(() => expect(view()).not.toBeNull());
  expect(screen.queryByRole("alert")).toBeNull();
});

it("explicitly discards and reopens a stale Dockerfile even when configuration selects the same path", async () => {
  const store = createSettingsDocuments();
  const rendered = render(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await waitFor(() => expect(view()).not.toBeNull());
  act(() =>
    view()!.dispatch({ changes: { from: 0, insert: "FROM old draft\r\n" } }),
  );
  rendered.rerender(
    <ProjectDocuments project={project} tab="launch" store={store} />,
  );
  api.resolveProjectDockerfile.mockResolvedValue({
    relativePath: ".goga/Dockerfile",
    configured: true,
  });
  rendered.rerender(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await screen.findByText(/Конфигурация Dockerfile изменилась/);
  api.readProjectDocument.mockResolvedValue({
    text: "FROM actual\r\n",
    exists: true,
    version: "actual-version",
    relativePath: ".goga/Dockerfile",
  });
  fireEvent.click(
    screen.getByRole("button", {
      name: "Отбросить черновик и открыть актуальный файл",
    }),
  );
  await waitFor(() =>
    expect(view()?.state.doc.toString()).toBe("FROM actual\r\n"),
  );
  expect(api.readProjectDocument).toHaveBeenCalledTimes(2);
  expect(api.readProjectDocument).toHaveBeenLastCalledWith("p", {
    kind: "dockerfile",
    path: ".goga/Dockerfile",
  });
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  expect(
    store.get({
      scope: "project",
      projectId: "p",
      target: { kind: "dockerfile", path: ".goga/Dockerfile" },
    }).document?.version,
  ).toBe("actual-version");
});

it("automatically reopens a clean Dockerfile when configuration changes but keeps the same selected path", async () => {
  const store = createSettingsDocuments();
  const rendered = render(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await waitFor(() => expect(view()).not.toBeNull());
  rendered.rerender(
    <ProjectDocuments project={project} tab="launch" store={store} />,
  );
  api.resolveProjectDockerfile.mockResolvedValue({
    relativePath: ".goga/Dockerfile",
    configured: true,
  });
  api.readProjectDocument.mockResolvedValue({
    text: "FROM configured\r\n",
    exists: true,
    version: "configured-version",
    relativePath: ".goga/Dockerfile",
  });
  rendered.rerender(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await waitFor(() =>
    expect(view()?.state.doc.toString()).toBe("FROM configured\r\n"),
  );
  expect(api.readProjectDocument).toHaveBeenCalledTimes(2);
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("retains the image editor through metadata refresh after save without enabling stale writes", async () => {
  const store = createSettingsDocuments();
  render(<ProjectDocuments project={project} tab="image" store={store} />);
  await waitFor(() => expect(view()).not.toBeNull());
  const initial = view()!;
  let resolve!: (metadata: any) => void;
  api.resolveProjectDockerfile.mockImplementationOnce(
    () =>
      new Promise((ok) => {
        resolve = ok;
      }),
  );
  act(() => initial.dispatch({ changes: { from: 0, insert: "FROM saved\n" } }));
  fireEvent.click(screen.getByRole("button", { name: "Сохранить" }));
  await waitFor(() =>
    expect(api.resolveProjectDockerfile).toHaveBeenCalledTimes(2),
  );
  const save = screen.getByRole("button", {
    name: "Сохранить",
  }) as HTMLButtonElement;
  // A clean file has nothing to save; the muted icon is not a temporary loading guard.
  expect(save.hasAttribute("data-post-save-refresh")).toBe(false);
  expect(save.disabled).toBe(true);
  expect(document.querySelector(".loading-state")).toBeNull();
  expect(view()).toBe(initial);
  act(() =>
    initial.dispatch({ changes: { from: 0, insert: "# new draft\n" } }),
  );
  expect(save.hasAttribute("data-post-save-refresh")).toBe(true);
  await act(async () =>
    resolve({ relativePath: "new/Dockerfile", configured: true }),
  );
  await screen.findByText(/Конфигурация Dockerfile изменилась/);
  expect(save.hasAttribute("data-post-save-refresh")).toBe(false);
  expect(view()).toBe(initial);
  expect(initial.state.doc.toString()).toContain("# new draft");
  expect(
    (screen.getByRole("button", { name: "Сохранить" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
});

it("never discards a dirty Dockerfile through retained metadata after a failed recheck", async () => {
  const store = createSettingsDocuments();
  const rendered = render(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await waitFor(() => expect(view()).not.toBeNull());
  const initial = view()!;
  act(() => initial.dispatch({ changes: { from: 0, insert: "FROM dirty\n" } }));
  rendered.rerender(
    <ProjectDocuments project={project} tab="launch" store={store} />,
  );
  api.resolveProjectDockerfile.mockResolvedValueOnce({
    relativePath: "new/Dockerfile",
    configured: true,
  });
  rendered.rerender(
    <ProjectDocuments project={project} tab="image" store={store} />,
  );
  await screen.findByText(/Конфигурация Dockerfile изменилась/);
  expect(
    (
      screen.getByRole("button", {
        name: "Отбросить черновик и открыть актуальный файл",
      }) as HTMLButtonElement
    ).disabled,
  ).toBe(false);
  api.resolveProjectDockerfile.mockRejectedValueOnce(
    Error("Metadata unavailable"),
  );
  await act(async () => store.refreshProject("p"));
  await screen.findByText("Metadata unavailable");
  const discard = screen.getByRole("button", {
    name: "Отбросить черновик и открыть актуальный файл",
  }) as HTMLButtonElement;
  expect(discard.disabled).toBe(true);
  fireEvent.click(discard);
  expect(view()!.state.doc.toString()).toBe("FROM dirty\n");
  expect(api.readProjectDocument).not.toHaveBeenCalledWith("p", {
    kind: "dockerfile",
    path: "new/Dockerfile",
  });
  expect(
    screen.getByRole("button", { name: "Повторить загрузку" }),
  ).toBeTruthy();
});

it("only grants quiet metadata feedback to an uninterrupted series of saves in the same owner", async () => {
  const store = createSettingsDocuments();
  const source = {
    projectId: project.id,
    scope: "project",
    target: { kind: "dockerfile", path: ".goga/Dockerfile" },
  } as const;
  await store.open(source);
  await store.save(source);
  await store.save(source);
  expect(store.onlyDocumentSavesSince(project.id, 0)).toBe(true);
  expect(store.onlyDocumentSavesSince("other-project", 0)).toBe(false);
  await store.refreshProject(project.id);
  const afterCheckout = store.projectRevision(project.id);
  await store.save(source);
  expect(store.onlyDocumentSavesSince(project.id, 0)).toBe(false);
  expect(store.onlyDocumentSavesSince(project.id, afterCheckout)).toBe(true);
  expect(
    store.onlyDocumentSavesSince(project.id, store.projectRevision(project.id)),
  ).toBe(false);
});

it.each([["config", ".goga/config.yml"], ["image", ".goga/Dockerfile"]])(
  "keeps the only file in %s open without a close action and retains its draft across tabs",
  async (tab, path) => {
    api.readProjectDocument.mockResolvedValue({ relativePath: path, exists: true, text: "", version: "v" });
    const store = createSettingsDocuments();
    const pane = (name: string) => <ProjectDocuments project={project} tab={name} store={store} />;
    const ui = render(pane(tab));
    await waitFor(() => expect(view()).not.toBeNull());
    expect(screen.queryByRole("button", { name: `Закрыть файл ${path}` })).toBeNull();
    act(() => view()!.dispatch({ changes: { from: 0, insert: "kept draft" } }));
    ui.rerender(pane("launch"));
    ui.rerender(pane(tab));
    await waitFor(() => expect(view()?.state.doc.toString()).toBe("kept draft"));
    expect(screen.queryByRole("button", { name: `Закрыть файл ${path}` })).toBeNull();
    expect(api.saveProjectDocument).not.toHaveBeenCalled();
  },
);
