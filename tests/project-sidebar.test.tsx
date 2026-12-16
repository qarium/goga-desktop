// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  fireEvent,
  render,
  screen,
  within,
  cleanup,
  waitFor,
} from "@testing-library/react";
import { ProjectSidebar } from "../src/renderer/ProjectSidebar";
import { useProjectOrganization } from "../src/renderer/useProjectOrganization";
import { NativeTopicPopupProvider } from "../src/renderer/TopicPickerPopup";
import { organizationKey } from "../src/renderer/project-organization-preferences";
const projects = [
  { id: "a", name: "Alpha", path: "/work/a" },
  { id: "b", name: "Beta", path: "/work/b" },
];
const remove = vi.fn(),
  open = vi.fn();
function Sidebar({
  collapsed = false,
  ready = true,
}: {
  collapsed?: boolean;
  ready?: boolean;
}) {
  const controller = useProjectOrganization(projects, ready);
  return (
    <NativeTopicPopupProvider value={false}>
      <ProjectSidebar
        projects={projects}
        controller={controller}
        activeProjectId="a"
        collapsed={collapsed}
        disabled={false}
        homeActive={false}
        onHome={() => {}}
        onOpen={open}
        onAdd={() => {}}
        addMenuOpen={false}
        onRemove={remove}
        canOpenMenu={() => true}
        unreadByProject={{ a: 3 }}
        onNotifications={() => {}}
        onError={(e) => {
          throw e;
        }}
      />
    </NativeTopicPopupProvider>
  );
}
beforeEach(() => {
  localStorage.clear();
  vi.clearAllMocks();
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(cleanup);
it.each([false, true])("keeps Home accessible without a redundant tooltip (collapsed=%s)", (collapsed) => {
  render(<Sidebar collapsed={collapsed} />);
  const home = screen.getByRole("button", { name: "Главная" });
  fireEvent.mouseEnter(home);
  fireEvent.focus(home);
  expect(screen.queryByRole("tooltip")).toBeNull();
  expect(home.getAttribute("aria-describedby")).toBeNull();
  expect(home.getAttribute("title")).toBeNull();
});
it("distinguishes a group heading from its indented projects only in the expanded sidebar", () => {
  localStorage.setItem(
    organizationKey,
    JSON.stringify({
      schemaVersion: 1,
      groups: [
        { id: "g", name: "Работа", collapsed: false, projectIds: ["a"] },
      ],
      ungroupedProjectIds: ["b"],
    }),
  );
  const style = document.createElement("style");
  style.textContent = readFileSync("src/renderer/ProjectSidebar.css", "utf8");
  document.head.appendChild(style);
  try {
    const view = render(<Sidebar />);
    const toggle = screen.getByRole("button", { name: "Группа Работа" });
    const heading = toggle.closest(".ps-group-heading")!;
    const alpha = screen.getByRole("button", { name: "Alpha" });
    const members = alpha.closest(".ps-members")!;
    expect(toggle.getAttribute("title")).toBe("Работа");
    expect(
      toggle.querySelector(".ps-group-icon")?.getAttribute("aria-hidden"),
    ).toBe("true");
    expect(getComputedStyle(heading).borderRadius).not.toBe("");
    expect(
      parseFloat(getComputedStyle(members).paddingInlineStart),
    ).toBeGreaterThan(0);
    expect(alpha.closest(".ps-selected")).not.toBeNull();
    expect(
      screen.getByRole("button", { name: "Beta" }).closest(".ps-members"),
    ).toBeNull();

    fireEvent.click(toggle);
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(toggle.querySelector("small")?.textContent).toBe("1");
    expect(heading.nextElementSibling).toBeNull();

    view.rerender(<Sidebar collapsed />);
    expect(
      screen.getByRole("button", { name: "Alpha" }).closest(".ps-members"),
    ).toBeNull();
    expect(screen.queryByRole("button", { name: "Группа Работа" })).toBeNull();
  } finally {
    style.remove();
  }
});
it("keeps the group count inset from the toggle edge without shrinking it", () => {
  localStorage.setItem(
    organizationKey,
    JSON.stringify({
      schemaVersion: 1,
      groups: [
        { id: "g", name: "Работа", collapsed: false, projectIds: ["b"] },
      ],
      ungroupedProjectIds: ["a"],
    }),
  );
  const style = document.createElement("style");
  style.textContent = readFileSync("src/renderer/ProjectSidebar.css", "utf8");
  document.head.appendChild(style);
  try {
    render(<Sidebar />);
    const toggle = screen.getByRole("button", { name: "Группа Работа" });
    const count = toggle.querySelector("small")!;
    for (const collapsed of [false, true]) {
      if (collapsed) fireEvent.click(toggle);
      expect(
        parseFloat(getComputedStyle(toggle).paddingRight),
      ).toBeGreaterThanOrEqual(9);
      expect(getComputedStyle(toggle).paddingLeft).toBe("0px");
      expect(getComputedStyle(count).flexShrink).toBe("0");
      expect(count.textContent).toBe("1");
    }
  } finally {
    style.remove();
  }
});
it("insets project and group menus without moving drag handles or compact icons", () => {
  localStorage.setItem(
    organizationKey,
    JSON.stringify({
      schemaVersion: 1,
      groups: [
        { id: "g", name: "Работа", collapsed: false, projectIds: ["b"] },
      ],
      ungroupedProjectIds: ["a"],
    }),
  );
  const style = document.createElement("style");
  style.textContent = readFileSync("src/renderer/ProjectSidebar.css", "utf8");
  document.head.appendChild(style);
  try {
    const view = render(<Sidebar />);
    for (const name of [
      "Действия проекта Alpha",
      "Действия проекта Beta",
      "Действия группы Работа",
    ]) {
      expect(
        parseFloat(
          getComputedStyle(screen.getByRole("button", { name }))
            .marginInlineEnd,
        ) || 0,
      ).toBeGreaterThanOrEqual(6);
    }
    expect(
      parseFloat(
        getComputedStyle(
          screen.getByRole("button", { name: "Перетащить проект Alpha" }),
        ).marginInlineEnd,
      ) || 0,
    ).toBe(0);
    view.rerender(<Sidebar collapsed />);
    expect(
      screen.queryByRole("button", { name: "Действия проекта Alpha" }),
    ).toBeNull();
    expect(screen.getByRole("button", { name: "Alpha" })).toBeTruthy();
  } finally {
    style.remove();
  }
});
it("keeps the project menu independent of group count and retains Ungrouped for members", async () => {
  localStorage.setItem(organizationKey, JSON.stringify({
    schemaVersion: 1,
    groups: Array.from({ length: 12 }, (_, i) => ({
      id: "g" + i, name: "Group " + i, collapsed: false, projectIds: i ? [] : ["a"],
    })),
    ungroupedProjectIds: ["b"],
  }));
  render(<Sidebar />);
  for (const name of ["Alpha", "Beta"]) {
    fireEvent.contextMenu(screen.getByRole("button", { name }));
    const menu = await screen.findByRole("menu");
    expect(within(menu).queryAllByRole("menuitem", { name: /Group / })).toHaveLength(0);
    expect(!!within(menu).queryByRole("menuitem", { name: "Вне групп" })).toBe(name === "Alpha");
    fireEvent.keyDown(menu, {key: "Escape"});
  }
});
it("drags a project into a new group; dissolving the group never removes projects", async () => {
  render(<Sidebar />);
  fireEvent.click(screen.getByRole("button", { name: "Создать группу" }));
  fireEvent.change(screen.getByRole("textbox"), {
    target: { value: "Работа" },
  });
  fireEvent.click(screen.getByRole("button", { name: "Создать" }));
  const group = await screen.findByRole("group", { name: "Работа" });
  const hit = Object.getOwnPropertyDescriptor(document, "elementFromPoint");
  Object.defineProperty(document, "elementFromPoint", { configurable: true, value: () => group.querySelector(".ps-group-heading") });
  try {
    fireEvent.pointerDown(screen.getByRole("button", { name: "Перетащить проект Alpha" }),
      { pointerId: 1, button: 0, clientX: 10, clientY: 80 });
    fireEvent.pointerMove(document, { pointerId: 1, clientX: 10, clientY: 20 });
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 10, clientY: 20 });
  } finally {
    if (hit) Object.defineProperty(document, "elementFromPoint", hit);
    else Reflect.deleteProperty(document, "elementFromPoint");
  }
  await within(group).findByRole("button", { name: "Alpha" });
  fireEvent.click(
    within(group).getByRole("button", { name: "Действия группы Работа" }),
  );
  fireEvent.click(
    await screen.findByRole("menuitem", { name: "Расформировать группу…" }),
  );
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(
    within(dialog).getByRole("button", { name: "Расформировать" }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("group", { name: "Работа" })).toBeNull(),
  );
  expect(remove).not.toHaveBeenCalled();
  expect(open).not.toHaveBeenCalled();
  expect(
    screen
      .getAllByRole("button")
      .filter((b) => b.classList.contains("project-button"))
      .map((b) => b.getAttribute("aria-label")),
  ).toEqual(["Beta", "Alpha"]);
});
it("keeps every project and its badge in the compact sidebar regardless of group collapse", async () => {
  localStorage.setItem(
    organizationKey,
    JSON.stringify({
      schemaVersion: 1,
      groups: [{ id: "g", name: "Работа", collapsed: true, projectIds: ["b"] }],
      ungroupedProjectIds: ["a"],
    }),
  );
  const view = render(<Sidebar />);
  expect(screen.queryByRole("button", { name: "Beta" })).toBeNull();
  view.rerender(<Sidebar collapsed />);
  expect(
    screen
      .getAllByRole("button")
      .filter((b) => b.classList.contains("project-button"))
      .map((b) => b.getAttribute("aria-label")),
  ).toEqual(["Beta", "Alpha"]);
  expect(
    screen.getByRole("button", { name: "Уведомления проекта Alpha: 3" }),
  ).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Beta" }));
  expect(open).toHaveBeenCalledWith(projects[1]);
});
it("offers the same actions via keyboard, restores focus and blocks duplicate deletion", async () => {
  render(<Sidebar />);
  const b = screen.getByRole("button", { name: "Beta" });
  b.focus();
  fireEvent.keyDown(b, { key: "F10", shiftKey: true });
  const menu = await screen.findByRole("menu", { name: "Действия с проектом" });
  fireEvent.keyDown(menu, { key: "End" });
  expect(document.activeElement).toBe(
    within(menu).getByRole("menuitem", { name: "Убрать из списка…" }),
  );
  fireEvent.keyDown(menu, { key: "Escape" });
  expect(document.activeElement).toBe(b);
  expect(remove).not.toHaveBeenCalled();
});
