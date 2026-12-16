// @vitest-environment jsdom
import React from "react";
import { readFileSync } from "node:fs";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { DiscardFileDraftsDialog } from "../src/renderer/DiscardFileDraftsDialog";
import { setLocale } from "../src/shared/i18n";
import { ReloadConfirmation } from "../src/renderer/TaskReloadConfirmation";
import { PopupClose } from "../src/renderer/PopupClose";
import { DocumentDeleteConfirmation } from "../src/renderer/DocumentDeleteConfirmation";
import { ProjectSettingsConfirmation } from "../src/renderer/ProjectSettings";

beforeEach(() => {
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(cleanup);

it("lists full paths, focuses Cancel and never treats cancellation as a discard", () => {
  setLocale("en");
  const cancel = vi.fn(), confirm = vi.fn();
  const paths = [".goga/pipelines/review.yml", ".goga/workflows/review.yml"];
  render(<DiscardFileDraftsDialog paths={paths} onCancel={cancel} onConfirm={confirm} />);
  const dialog = screen.getByRole("dialog", {name: "Discard unsaved changes?"});
  expect(within(dialog).getAllByRole("listitem").map(item => item.textContent)).toEqual(paths);
  expect(document.activeElement).toBe(within(dialog).getByRole("button", {name: "Cancel"}));
  fireEvent(dialog, new Event("cancel", {cancelable: true}));
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(confirm).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", {name: "Discard changes"}));
  expect(confirm).toHaveBeenCalledTimes(1);
});

it("returns keyboard focus to the same toolbar when discard becomes disabled", async () => {
  function Editor() {
    const [dirty, setDirty] = React.useState(true), [open, setOpen] = React.useState(false);
    return <><header><button disabled={!dirty} onClick={() => setOpen(true)}>Reset</button>
      <button>Reload</button></header>
      {open && <DiscardFileDraftsDialog paths={["file.yml"]} onCancel={() => setOpen(false)}
        onConfirm={() => { setDirty(false); setOpen(false); }} />}
    </>;
  }
  setLocale("en");
  render(<Editor/>);
  const reset = screen.getByRole("button", {name: "Reset"});
  reset.focus(); fireEvent.click(reset);
  fireEvent.click(screen.getByRole("button", {name: "Discard changes"}));
  await waitFor(() => expect(document.activeElement).toBe(screen.getByRole("button", {name: "Reload"})));
});

it("gives the three-action settings confirmation its own wide layout while preserving order, focus and busy guards", () => {
  const onSave = vi.fn(),
    onCancel = vi.fn(),
    onDiscard = vi.fn();
  const view = render(
    <ProjectSettingsConfirmation
      busy={false}
      onSave={onSave}
      onCancel={onCancel}
      onDiscard={onDiscard}
    />,
  );
  expect(
    screen
      .getByRole("dialog")
      .classList.contains("project-settings-confirmation"),
  ).toBe(true);
  expect(
    screen.getAllByRole("button").map((button) => button.textContent),
  ).toEqual(["Отмена", "Не сохранять и перейти", "Сохранить и перейти"]);
  expect(document.activeElement).toBe(
    screen.getByRole("button", { name: "Отмена" }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Сохранить и перейти" }));
  expect(onSave).toHaveBeenCalledOnce();
  view.rerender(
    <ProjectSettingsConfirmation
      busy
      onSave={onSave}
      onCancel={onCancel}
      onDiscard={onDiscard}
    />,
  );
  expect(
    screen
      .getAllByRole("button")
      .every((button) => (button as HTMLButtonElement).disabled),
  ).toBe(true);
  fireEvent(
    screen.getByRole("dialog"),
    new Event("cancel", { cancelable: true }),
  );
  expect(onCancel).not.toHaveBeenCalled();
  expect(onDiscard).not.toHaveBeenCalled();
});

it("adapts dialog actions to actual popup width instead of changing normal editor/form footers", () => {
  const css = readFileSync("src/renderer/style.css", "utf8");
  expect(css).toMatch(/container-name:\s*goga-dialog/);
  expect(css).toMatch(/@container goga-dialog \(max-width:\s*520px\)/);
  expect(css).toMatch(/@container goga-dialog \(max-width:\s*320px\)/);
  expect(css).toMatch(
    /\.task-reload-dialog\.project-settings-confirmation\s*\{[^}]*width:\s*min\(600px/,
  );
  expect(css).toMatch(
    /\.form-actions\s*\{\s*display:\s*flex;\s*justify-content:\s*space-between;/,
  );
});

it.each([false, true])("keeps document removal actions together (draft only: %s)", (memoryOnly) => {
  const css = readFileSync("src/renderer/style.css", "utf8");
  const onCancel = vi.fn(), onConfirm = vi.fn();
  render(
    <DocumentDeleteConfirmation
      deletion={{
        ticket: { token: "fixture", name: "example", relativePath: ".goga/pipelines/example.yml" },
        memoryOnly,
      }}
      dirty={false}
      busy={false}
      onCancel={onCancel}
      onConfirm={onConfirm}
    />,
  );
  const dialog = screen.getByRole("dialog");
  const cancel = screen.getByRole("button", { name: "Отмена" });
  const footer = dialog.querySelector(".form-actions")!;
  const buttons = [...footer.querySelectorAll("button")];
  expect(dialog.classList.contains("document-delete-dialog")).toBe(true);
  expect(css).toMatch(
    /\.document-delete-dialog\s*>\s*\.form-actions\s*\{[^}]*justify-content:\s*flex-end;[^}]*gap:\s*8px;/,
  );
  expect(buttons).toHaveLength(2);
  expect(buttons[0]).toBe(cancel);
  expect(buttons[1].classList.contains("danger")).toBe(true);
  expect(document.activeElement).toBe(cancel);
});

it("uses one surface contract in the Desktop shell, native-layer popup documents and the isolated terminal screen", () => {
  const theme = readFileSync("src/shared/overlay-theme.css", "utf8");
  for (const entry of ["src/renderer/style.css", "src/terminal/terminal.css"])
    expect(readFileSync(entry, "utf8")).toContain('@import "../shared/overlay-theme.css"');
  for (const cls of ["topic-dialog", "task-reload-dialog", "attach-panel-dialog", "repository-operation-dialog", "terminal-confirmation", "context-launch-menu", "topic-context-popup", "topic-select-popup", "git-branch-menu", "searchable-menu", "workflow-name-popup", "project-list-menu", "terminal-actions-menu", "terminal-add-menu", "home-session-menu", "launch-menu", "repository-action-tooltip", "topic-popup-error", "ov-modal", "ov-file-menu"])
    expect(theme).toContain("." + cls);
  expect(theme).toContain("--feedback-error-fg:");
  expect(theme).toContain("--feedback-warning-fg:");
  // Fullscreen readers and their deliberate transparent backdrops are not confirmation dialogs.
  expect(theme).not.toMatch(/(?:^|,)\s*(?:dialog|\[role="dialog"\])\s*[:{]/m);
});

it("keeps dismiss buttons labelled and non-submitting; destructive reload never becomes the default focus", () => {
  const cancel = vi.fn(), submit = vi.fn();
  const view = render(<ReloadConfirmation title="Discard changes?" description="Unsaved edits will be lost." confirmLabel="Discard" destructive onCancel={cancel} onConfirm={submit}/>);
  const close = document.querySelector<HTMLButtonElement>("button.popup-close")!;
  expect(close.type).toBe("button");
  expect(close.getAttribute("aria-label")).toBeTruthy();
  expect(close.querySelector("svg")?.getAttribute("aria-hidden")).toBe("true");
  expect(document.activeElement).toBe(screen.getByRole("button", {name: "Отмена"}));
  expect(screen.getByRole("button",{name:"Discard"}).classList.contains("danger")).toBe(true);
  fireEvent.click(close);
  expect(cancel).toHaveBeenCalledTimes(1);
  expect(submit).not.toHaveBeenCalled();
  view.unmount();
  render(<PopupClose disabled label="Close dialog" onClick={cancel}/>);
  fireEvent.click(screen.getByRole("button", {name:"Close dialog"}));
  expect(cancel).toHaveBeenCalledTimes(1);
});
