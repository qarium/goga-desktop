// @vitest-environment jsdom
import React from "react";
import { it, expect, vi, afterEach } from "vitest";
import {
  render,
  screen,
  fireEvent,
  cleanup,
  waitFor,
  act,
} from "@testing-library/react";
import { OverviewFileActions } from "../src/renderer/overview/OverviewFileActions";
import type { OverviewFileActionResult } from "../src/shared/project-overview";
import type { CaptureOptions } from "../src/renderer/assistant/compose";

const capture = vi.hoisted(() => vi.fn());
vi.mock("../src/renderer/assistant/AssistantContext", () => ({
  useAssistant: () => ({ isOpen: false }),
  AssistantIcon: (props: CaptureOptions) => (
    <button aria-label={props.label} onClick={async () => {
      const source = await props.prepare({ hasFragments: false });
      if (source) capture(source);
    }}>ask</button>
  ),
}));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  capture.mockClear();
});
function setup(paths = ["src/a.ts", "src/b.ts"]) {
  const api = {
    prepareOverviewFileAction: vi.fn(async (_s: any, r: any) => ({
      token: "ticket",
      kind: r.kind,
      paths: r.paths ?? [r.path],
      destination: r.destination,
    })),
    executeOverviewFileAction: vi.fn(async (): Promise<OverviewFileActionResult> => ({
      status: "done",
      completedPaths: paths,
      message: "Готово",
    })),
    copyOverviewPaths: vi.fn(
      async (_scope: any, _paths: string[], _absolute: boolean) => {},
    ),
    revealOverviewEntry: vi.fn(async () => {}),
  };
  const store = {
    beginEditorMutation: vi.fn(() => () => {}),
    getSnapshot: () => ({
      files: { "src/a.ts": { text: "draft", document: { text: "disk" } } },
      order: ["src/a.ts"],
    }),
    applyFileAction: vi.fn(async () => {}),
    loadDirectory: vi.fn(async () => {}),
    refreshAll: vi.fn(async () => {}),
  };
  const create = vi.fn(),
    navigate = vi.fn(),
    close = vi.fn();
  const props = {
    api: api as any,
    scope: "p",
    store: store as any,
    menu: {
      paths,
      x: 20,
      y: 30,
      entry: { path: paths[0], name: "a.ts", kind: "file" as const },
      parent: "src",
    },
    onCloseMenu: close,
    onCreate: create,
    onNavigate: navigate,
    onBusy: vi.fn(),
  };
  const view = render(<OverviewFileActions {...props} />);
  return { api, store, view, props, create, navigate, close };
}
it("confirms multiple trash paths with dirty notice before executing, retaining the draft", async () => {
  const f = setup();
  fireEvent.click(screen.getByRole("menuitem", { name: /Корзину/ }));
  const dialog = await screen.findByRole("dialog", {
    name: "Переместить в Корзину?",
  });
  expect(dialog.textContent).toContain("src/a.ts");
  expect(dialog.textContent).toContain("src/b.ts");
  expect(dialog.textContent).toContain("Несохранённый текст");
  expect(f.api.executeOverviewFileAction).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: "Переместить в Корзину" }),
  );
  await waitFor(() =>
    expect(f.api.executeOverviewFileAction).toHaveBeenCalledWith("ticket"),
  );
  expect(f.store.applyFileAction).toHaveBeenCalledWith(
    "trash",
    ["src/a.ts", "src/b.ts"],
    undefined,
  );
});
const partialTrashReference = "1fe3bc16-b54d-4b93-a1e2-fc2112acf711";
async function showPartialTrash(f: ReturnType<typeof setup>) {
  f.api.executeOverviewFileAction.mockResolvedValueOnce({
    status: "partial", completedPaths: ["src/a.ts"], message: "Only one file moved",
    diagnosticRef: partialTrashReference,
  });
  fireEvent.click(screen.getByRole("menuitem", { name: /Корзину/ }));
  await screen.findByRole("dialog", { name: "Переместить в Корзину?" });
  fireEvent.click(screen.getByRole("button", { name: "Переместить в Корзину" }));
  await screen.findByText("Only one file moved");
}
it("verifies and re-verifies the same host failure reference for a partial move to Trash", async () => {
  let admit!: (current: boolean) => void;
  const opening = new Promise<boolean>(resolve => { admit = resolve; });
  const verifyDiagnosticFailure = vi.fn().mockReturnValueOnce(opening).mockResolvedValue(true);
  vi.stubGlobal("goga", { assistant: { verifyDiagnosticFailure } });
  const f = setup();
  await showPartialTrash(f);
  const expected = { scope: "p", ref: partialTrashReference };
  expect(verifyDiagnosticFailure).toHaveBeenCalledExactlyOnceWith(expected);
  expect(screen.queryByRole("button", { name: "Разобрать ошибку" })).toBeNull();
  await act(async () => admit(true));

  fireEvent.click(await screen.findByRole("button", { name: "Разобрать ошибку" }));
  await waitFor(() => expect(capture).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    text: "",
    diagnosis: expect.objectContaining({ ref: partialTrashReference }),
  })));
  expect(verifyDiagnosticFailure.mock.calls).toEqual([[expected], [expected]]);
  expect(f.api.executeOverviewFileAction).toHaveBeenCalledOnce();
  expect(f.store.applyFileAction).toHaveBeenCalledExactlyOnceWith("trash", ["src/a.ts"], undefined);
});
it("does not send when the generation revokes a previously verified Trash failure before click", async () => {
  const verifyDiagnosticFailure = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
  vi.stubGlobal("goga", { assistant: { verifyDiagnosticFailure } });
  const f = setup();
  await showPartialTrash(f);

  fireEvent.click(await screen.findByRole("button", { name: "Разобрать ошибку" }));
  await screen.findByRole("status");
  expect(verifyDiagnosticFailure.mock.calls).toEqual(Array.from({ length: 2 }, () => [{
    scope: "p", ref: partialTrashReference,
  }]));
  expect(screen.queryByRole("button", { name: "Разобрать ошибку" })).toBeNull();
  expect(capture).not.toHaveBeenCalled();
  expect(f.api.executeOverviewFileAction).toHaveBeenCalledOnce();
});
it("discards delayed verification for a Trash failure from a retired owner", async () => {
  let admit!: (current: boolean) => void;
  const verifyDiagnosticFailure = vi.fn(() => new Promise<boolean>(resolve => { admit = resolve; }));
  vi.stubGlobal("goga", { assistant: { verifyDiagnosticFailure } });
  const f = setup();
  await showPartialTrash(f);
  f.view.rerender(<OverviewFileActions {...f.props} scope="other-project" />);
  await act(async () => admit(true));

  expect(verifyDiagnosticFailure).toHaveBeenCalledExactlyOnceWith({
    scope: "p", ref: partialTrashReference,
  });
  expect(screen.queryByRole("button", { name: "Разобрать ошибку" })).toBeNull();
  expect(screen.queryByText("Only one file moved")).toBeNull();
  expect(capture).not.toHaveBeenCalled();
});
it("opens folder creation and graph navigation at the right-clicked folder, not the current slice", () => {
  const f = setup(["src"]);
  f.view.rerender(
    <OverviewFileActions
      {...f.props}
      menu={{
        ...f.props.menu,
        entry: { path: "src", name: "src", kind: "directory" },
      }}
    />,
  );
  fireEvent.click(screen.getByRole("menuitem", { name: "Создать файл" }));
  expect(f.create).toHaveBeenCalledWith("file", "src");
  fireEvent.click(screen.getByRole("menuitem", { name: "Показать на схеме" }));
  expect(f.navigate).toHaveBeenCalledWith("src");
});
it("never executes an old preview after context revision changes", async () => {
  const f = setup();
  fireEvent.click(screen.getByRole("menuitem", { name: /Корзину/ }));
  await screen.findByRole("dialog");
  f.view.rerender(
    <OverviewFileActions
      {...f.props}
      scope={{
        projectId: "p",
        year: "2026",
        topic: "t",
        branch: "t",
        contextId: "ctx-a",
        revision: "next",
      }}
    />,
  );
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(f.api.executeOverviewFileAction).not.toHaveBeenCalled();
});
it("renames only after explicit confirmation and refreshes the open draft via the successful result", async () => {
  const f = setup(["src/a.ts"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Переименовать" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Новое имя" }), {
    target: { value: "next.ts" },
  });
  expect(f.api.executeOverviewFileAction).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Переименовать" }));
  await waitFor(() =>
    expect(f.api.prepareOverviewFileAction).toHaveBeenCalledWith("p", {
      kind: "rename",
      path: "src/a.ts",
      destination: "src/next.ts",
    }),
  );
  await waitFor(() =>
    expect(f.store.applyFileAction).toHaveBeenCalledWith(
      "rename",
      ["src/a.ts"],
      "src/next.ts",
    ),
  );
});
it("refuses rename into an already open destination before calling Host", async () => {
  const f = setup(["src/b.ts"]);
  fireEvent.click(screen.getByRole("menuitem", { name: "Переименовать" }));
  fireEvent.change(screen.getByRole("textbox", { name: "Новое имя" }), {
    target: { value: "a.ts" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Переименовать" }));
  await screen.findByRole("alert");
  expect(f.api.prepareOverviewFileAction).not.toHaveBeenCalled();
  expect(f.api.executeOverviewFileAction).not.toHaveBeenCalled();
});
it("copies full paths only on request, using the current workspace rather than the primary project", async () => {
  const writeText = vi.fn(async () => {
    throw Error("Write permission denied");
  });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const f = setup(["src/a.ts"]);
  f.view.rerender(
    <OverviewFileActions {...f.props} workspacePath="/fixture/main project/" />,
  );
  expect(writeText).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("menuitem", { name: "Скопировать полный путь" }),
  );
  await waitFor(() =>
    expect(f.api.copyOverviewPaths).toHaveBeenLastCalledWith(
      "p",
      ["src/a.ts"],
      true,
    ),
  );
  f.view.rerender(
    <OverviewFileActions
      {...f.props}
      workspacePath="/fixture/clones/топик"
      scope={{
        projectId: "p",
        year: "2026",
        topic: "t",
        branch: "t",
        contextId: "ctx",
        revision: "r",
      }}
      menu={{ ...f.props.menu, paths: ["src/a.ts", "src/b.ts"] }}
    />,
  );
  fireEvent.click(
    screen.getByRole("menuitem", { name: "Скопировать полные пути" }),
  );
  await waitFor(() =>
    expect(f.api.copyOverviewPaths).toHaveBeenLastCalledWith(
      expect.objectContaining({ contextId: "ctx", revision: "r" }),
      ["src/a.ts", "src/b.ts"],
      true,
    ),
  );
  expect(f.api.prepareOverviewFileAction).not.toHaveBeenCalled();
  expect(f.api.executeOverviewFileAction).not.toHaveBeenCalled();
});

it("copies relative paths through the Host even when browser clipboard permission is denied", async () => {
  const writeText = vi.fn(async () => {
    throw Error("Write permission denied");
  });
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const f = setup();
  fireEvent.click(
    screen.getByRole("menuitem", { name: "Скопировать относительные пути" }),
  );
  await waitFor(() =>
    expect(f.api.copyOverviewPaths).toHaveBeenCalledExactlyOnceWith(
      "p",
      ["src/a.ts", "src/b.ts"],
      false,
    ),
  );
  expect(writeText).not.toHaveBeenCalled();
  expect(screen.queryByRole("alert")).toBeNull();
});
