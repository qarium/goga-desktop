// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { render, cleanup, screen, act } from "@testing-library/react";
import { SettingsDocument } from "../src/renderer/SettingsDocument";
import { createSettingsDocuments } from "../src/renderer/settings-documents";
import { RetainedViews } from "../src/renderer/RetainedViews";
vi.mock("../src/renderer/YamlEditor", () => ({
  YamlEditor: () => <div className="yaml-code-editor">Editor</div>,
}));
const source = {
  scope: "project",
  projectId: "p",
  target: { kind: "workflow", name: "development" },
} as const;
const draft = {
  document: { text: "long source", exists: true, version: "v" },
  text: "long source",
  busy: false,
};
const store = {
  ...createSettingsDocuments(),
  get: () => draft,
  subscribe: () => () => {},
  cancelDeletion: vi.fn(),
  removalRevision: () => 0,
  wasRemovedSince: () => false,
} as any;
let top: number, footer: number, scroll: number;
function content() {
  return (
    <SettingsDocument
      store={store}
      source={source}
      title="development.yml"
      path=".goga/workflows/development.yml"
      description="Workflow"
    />
  );
}
beforeEach(() => {
  top = 350;
  footer = 140;
  scroll = 0;
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockReturnValue([
    {},
  ] as any);
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
    function (this: HTMLElement) {
      return {
        top: this.classList.contains("scroll-area")
          ? 100
          : this.classList.contains("yaml-code-editor")
            ? top
            : 0,
        height: this.classList.contains("document-editor-footer") ? footer : 0,
        bottom: this.classList.contains("scroll-area") ? 700 : 0,
      } as DOMRect;
    },
  );
  vi.spyOn(HTMLElement.prototype, "clientHeight", "get").mockImplementation(
    function (this: HTMLElement) {
      return this.classList.contains("scroll-area") ? 600 : 0;
    },
  );
  vi.spyOn(HTMLElement.prototype, "scrollTop", "get").mockImplementation(
    () => scroll,
  );
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
it("reserves measured hint/actions space within the enclosing viewport for a long document", () => {
  render(<div className="scroll-area">{content()}</div>);
  const pane = screen.getByRole("region", { name: "development.yml" });
  expect(pane.style.getPropertyValue("--settings-editor-height")).toBe("210px");
  expect(
    pane
      .querySelector(".editor-heading")
      ?.contains(screen.getByRole("button", { name: "Сохранить" })),
  ).toBe(true);
});
it.each(["settings-panel", "project-settings-panel"])(
  "reserves the actual trailing note, margins and responsive padding in %s",
  (panelClass) => {
    const original = vi
      .mocked(HTMLElement.prototype.getBoundingClientRect)
      .getMockImplementation()!;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(
      function (this: HTMLElement) {
        const box = original.call(this);
        if (this.classList.contains(panelClass))
          return { ...box, bottom: 810 } as DOMRect;
        if (this.classList.contains("editor-pane"))
          return { ...box, bottom: 728 } as DOMRect;
        return box;
      },
    );
    const view = render(
      <div className="scroll-area">
        <section className={panelClass}>
          {content()}
          <p className="memory-note">Drafts are local</p>
        </section>
      </div>,
    );
    expect(
      view.container
        .querySelector<HTMLElement>(".editor-pane")!
        .style.getPropertyValue("--settings-editor-height"),
    ).toBe("128px"); // viewport bottom 700 − editor top 350 − footer 140 − panel tail 82
  },
);
it("recomputes when controls wrap and does not grow the editor while the parent scrolls", () => {
  render(<div className="scroll-area">{content()}</div>);
  const pane = screen.getByRole("region", { name: "development.yml" });
  footer = 190;
  act(() => window.dispatchEvent(new Event("resize")));
  expect(pane.style.getPropertyValue("--settings-editor-height")).toBe("160px");
  top = 300;
  scroll = 50;
  act(() => window.dispatchEvent(new Event("resize")));
  expect(pane.style.getPropertyValue("--settings-editor-height")).toBe("160px");
});
it("measures again after a retained view is reactivated", () => {
  const v = render(
    <div className="scroll-area">
      <RetainedViews activeKey="editor">{content()}</RetainedViews>
    </div>,
  );
  v.rerender(
    <div className="scroll-area">
      <RetainedViews activeKey="other">
        <p>Other</p>
      </RetainedViews>
    </div>,
  );
  top = 300;
  v.rerender(
    <div className="scroll-area">
      <RetainedViews activeKey="editor">{content()}</RetainedViews>
    </div>,
  );
  expect(
    screen
      .getByRole("region", { name: "development.yml" })
      .style.getPropertyValue("--settings-editor-height"),
  ).toBe("260px");
});
it("reserves additional footer space when ResizeObserver reports an error or wrapped actions", () => {
  let resized: () => void = () => {};
  const observe = vi.fn();
  const disconnect = vi.fn();
  vi.stubGlobal(
    "ResizeObserver",
    class {
      constructor(callback: () => void) {
        resized = callback;
      }
      observe = observe;
      disconnect = disconnect;
    },
  );
  try {
    const view = render(<div className="scroll-area">{content()}</div>);
    const pane = screen.getByRole("region", { name: "development.yml" });
    expect(observe).toHaveBeenCalledWith(
      pane.querySelector(".document-editor-footer"),
    );
    footer = 220;
    act(() => resized());
    expect(pane.style.getPropertyValue("--settings-editor-height")).toBe(
      "130px",
    );
    view.unmount();
    expect(disconnect).toHaveBeenCalled();
  } finally {
    vi.unstubAllGlobals();
  }
});

// jsdom does not perform layout, but these computed styles protect the flex
// boundary whose missing constraints made ResizeObserver grow the native editor.
it.each([
  { kind: "config" as const, title: "Конфигурация Goga" },
  { kind: "profile" as const, name: "personal", title: "personal" },
])(
  "keeps the retained home $kind viewport shrinkable without stretching unrelated retained views",
  ({ title, ...homeSource }) => {
    const styles = document.createElement("style");
    styles.textContent = readFileSync(
      `${process.cwd()}/src/renderer/RetainedViews.css`,
      "utf8",
    );
    document.head.appendChild(styles);
    try {
      const view = render(
        <main className="main-area">
          <RetainedViews activeKey="settings">
            <div className="scroll-area global-settings-scroll-area">
              <SettingsDocument
                store={store}
                source={{ scope: "home", ...homeSource }}
                title={title}
                path="synthetic/settings.yml"
                description="Synthetic home settings"
              />
            </div>
          </RetainedViews>
          <RetainedViews activeKey="unrelated">
            <div>Unrelated content</div>
          </RetainedViews>
        </main>,
      );
      const scroller = view.container.querySelector(
        ".global-settings-scroll-area",
      )!;
      const wrapper = scroller.closest(".retained-view")!;
      expect(wrapper.parentElement?.classList.contains("main-area")).toBe(true);
      const retained = getComputedStyle(wrapper);
      expect(retained.display).toBe("flex");
      expect(retained.flexDirection).toBe("column");
      expect(retained.flexGrow).toBe("1");
      expect(retained.minHeight).toBe("0");
      expect(
        getComputedStyle(
          view.container.querySelectorAll("main > .retained-view")[1],
        ).display,
      ).not.toBe("flex");
    } finally {
      styles.remove();
    }
  },
);

it("enlarges only the project workspace, hides its chrome, and leaves the sidebar and editor actions visible", () => {
  const css = document.createElement("style");
  css.textContent = readFileSync(
    `${process.cwd()}/src/renderer/ProjectDocumentExpansion.css`,
    "utf8",
  );
  document.head.appendChild(css);
  try {
    const { container } = render(
      <div className="app-shell">
        <aside className="sidebar">Sidebar</aside>
        <main className="main-area">
          <div className="project-bar">Header</div>
          <div className="project-page">
            <div className="tabs">Tabs</div>
            <div className="run-context">Context</div>
            <div className="scroll-area">
              <section className="project-settings-panel">
                <nav className="workspace-section-tabs">Settings tabs</nav>
                <div className="master-detail">
                  <div className="tree-pane">File tree</div>
                  <section className="editor-pane">
                    <div className="yaml-code-editor" />
                    <footer className="document-editor-footer">Actions</footer>
                  </section>
                </div>
              </section>
            </div>
          </div>
        </main>
      </div>,
    );
    const element = (s: string) => container.querySelector<HTMLElement>(s)!;
    const display = (s: string) => getComputedStyle(element(s)).display;
    element(".editor-pane").classList.add("project-document-expanded");
    for (const chrome of [
      ".project-bar",
      ".tabs",
      ".run-context",
      ".workspace-section-tabs",
      ".tree-pane",
    ])
      expect(display(chrome), chrome).toBe("none");
    expect(display(".sidebar")).not.toBe("none");
    expect(display("footer")).not.toBe("none");
    expect(display(".scroll-area")).toBe("flex");
    expect(display(".master-detail")).toBe("contents");
    expect(getComputedStyle(element(".yaml-code-editor")).flexGrow).toBe("1");
    element(".editor-pane").classList.remove("project-document-expanded");
    for (const chrome of [
      ".project-bar",
      ".tabs",
      ".run-context",
      ".workspace-section-tabs",
      ".tree-pane",
    ])
      expect(display(chrome), chrome).not.toBe("none");
  } finally {
    css.remove();
  }
});
