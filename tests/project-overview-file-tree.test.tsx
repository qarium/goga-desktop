// @vitest-environment jsdom
import React, { useState } from "react";
import { it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor, within } from "@testing-library/react";
vi.mock("@tanstack/react-virtual", () => ({
  useVirtualizer: ({ count }: any) => ({
    getTotalSize: () => count * 32,
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        start: index * 32,
        size: 32,
      })),
    scrollToIndex: vi.fn(),
  }),
}));
import { FileTree } from "../src/renderer/overview/FileTree";
afterEach(cleanup);
function setup(hasContract = false) {
  const folder = vi.fn(),
    file = vi.fn(),
    navigate = vi.fn(),
    menu = vi.fn(),
    contract = vi.fn();
  function Tree() {
    const [selected, setSelected] = useState<string[]>([]);
    const [expanded, setExpanded] = useState<string[]>([]);
    return (
      <FileTree
        scope=""
        directories={{
          "": {
            path: "",
            truncated: false,
            entries: [
              { path: "src", name: "src", kind: "directory" },
              { path: "a.ts", name: "a.ts", kind: "file" },
              { path: "b.ts", name: "b.ts", kind: "file" },
            ],
          },
        }}
        expanded={expanded}
        setExpanded={setExpanded}
        selection={null}
        selectedPaths={selected}
        onSelectedPaths={setSelected}
        onFile={file}
        onFolder={folder}
        onNavigate={navigate}
        onContextMenu={menu}
        onContract={contract}
        hasContract={() => hasContract}
        load={async () => {}}
        dirty={[]}
      />
    );
  }
  render(<Tree />);
  return { folder, file, navigate, menu, contract };
}
it("supports additive and range selection without opening modifier-clicked files", () => {
  const f = setup();
  fireEvent.click(screen.getByText("a.ts"));
  fireEvent.click(screen.getByText("b.ts"), { metaKey: true });
  expect(document.querySelectorAll(".ov-tree-selected")).toHaveLength(2);
  expect(f.file).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByText("a.ts"), { ctrlKey: true });
  expect(document.querySelectorAll(".ov-tree-selected")).toHaveLength(1);
  fireEvent.click(screen.getByText("src"));
  fireEvent.click(screen.getByText("b.ts"), { shiftKey: true });
  expect(document.querySelectorAll(".ov-tree-selected")).toHaveLength(3);
});
it("navigates folders on double click, keeps right-click selection, and exposes keyboard menu", () => {
  const f = setup();
  fireEvent.click(screen.getByText("src"));
  expect(f.folder).toHaveBeenCalledWith("src");
  expect(f.navigate).not.toHaveBeenCalled();
  fireEvent.doubleClick(screen.getByText("src"));
  expect(f.navigate).toHaveBeenCalledWith("src");
  fireEvent.click(screen.getByText("a.ts"));
  fireEvent.click(screen.getByText("b.ts"), { metaKey: true });
  fireEvent.contextMenu(screen.getByText("a.ts"), {
    clientX: 150,
    clientY: 200,
  });
  expect(f.menu).toHaveBeenLastCalledWith(
    expect.objectContaining({ paths: ["a.ts", "b.ts"], x: 150, y: 200 }),
  );
  fireEvent.keyDown(screen.getByText("src").closest(".ov-tree-row")!, {
    key: "F10",
    shiftKey: true,
  });
  expect(f.menu).toHaveBeenLastCalledWith(
    expect.objectContaining({ paths: ["src"] }),
  );
});
it.each([true, false])(
  "shows a direct graph action without toggling or opening the folder contract (contract=%s)",
  (hasContract) => {
    const f = setup(hasContract);
    const action = screen.queryByRole("button", {
      name: "Показать папку src на схеме",
    });
    const contract = screen.queryByRole("button", {
      name: "Показать контракт папки src",
    });
    if (!hasContract) {
      expect(action).toBeNull();
      expect(contract).toBeNull();
      return;
    }
    expect(action).toBeTruthy();
    fireEvent.click(action!);
    expect(f.navigate).toHaveBeenCalledExactlyOnceWith("src");
    expect(f.folder).not.toHaveBeenCalled();
    expect(f.contract).not.toHaveBeenCalled();
    expect(
      document.querySelector(".ov-tree-row")?.getAttribute("aria-expanded"),
    ).toBe("false");
    expect(contract).not.toBeNull();
    const controls = Array.from(action!.closest(".ov-tree-row")!.querySelectorAll("button"));
    const contractIndex = controls.findIndex(button => button === contract);
    expect(contractIndex).toBeGreaterThanOrEqual(0);
    expect(controls[contractIndex + 1]).toBe(action);
    fireEvent.click(contract!);
    expect(f.contract).toHaveBeenCalledExactlyOnceWith("src");
    expect(f.navigate).toHaveBeenCalledTimes(1);
  },
);

it("does not navigate from a modified folder double click", () => {
  const f = setup();
  fireEvent.doubleClick(screen.getByText("src"), { metaKey: true });
  expect(f.navigate).not.toHaveBeenCalled();
});
it("anchors a newly right-clicked row without collapsing an existing group", () => {
  setup();
  fireEvent.click(screen.getByText("src"));
  fireEvent.contextMenu(screen.getByText("b.ts"));
  fireEvent.click(screen.getByText("a.ts"), { shiftKey: true });
  expect(document.querySelectorAll(".ov-tree-selected")).toHaveLength(2);
});

it("shows only real artifacts in lazy folders and restores the original virtualized file tree", async () => {
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const { listOverviewDirectory, scanOverviewContracts } = await import("../src/host/project-overview-files");
  const { ProjectOverview } = await import("../src/renderer/overview/ProjectOverview");
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  const root = await mkdtemp("/private/tmp/goga-contract-filter-");
  try {
    await mkdir(root + "/lib/cell/.usages", { recursive: true });
    await mkdir(root + "/only-code");
    for (const path of ["README.md", "only-code/main.kt", "lib/cell/parser.py", "lib/cell/CODEMANIFEST", "lib/cell/.usages/call.md"])
      await writeFile(root + "/" + path, path);
    const list = vi.fn((_scope, p: string) => listOverviewDirectory(root, p));
    render(<ProjectOverview scope="p" api={{
      readOverviewSchema: async () => [], listOverviewDirectory: list,
      scanOverviewContracts: (_scope: unknown, dirs: string[]) => scanOverviewContracts(root, dirs),
    } as any} />);
    const rows = () => within(screen.getByRole("tree"));
    expect(await rows().findByText("README.md")).toBeTruthy();
    fireEvent.click(rows().getByText("only-code"));
    expect(await rows().findByText("main.kt")).toBeTruthy();
    const toggle = screen.getByRole("button", {name: "Только CODEMANIFEST и .usages"});
    fireEvent.click(toggle);
    expect(await rows().findByText("lib")).toBeTruthy();
    expect(rows().queryByText("only-code")).toBeNull();
    expect(rows().queryByText("README.md")).toBeNull();
    fireEvent.click(rows().getByText("lib"));
    fireEvent.click(await rows().findByText("cell"));
    expect(await rows().findByText("CODEMANIFEST")).toBeTruthy();
    expect(rows().queryByText("parser.py")).toBeNull();
    fireEvent.click(rows().getByText(".usages"));
    expect(await rows().findByText("call.md")).toBeTruthy();
    expect(list).not.toHaveBeenCalledWith("p", "lib");
    fireEvent.click(toggle);
    await waitFor(() => expect(rows().getByText("main.kt")).toBeTruthy());
    expect(rows().queryByText("cell")).toBeNull();
    expect(rows().getByText("README.md")).toBeTruthy();
  } finally {
    cleanup();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});
