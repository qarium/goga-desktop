// @vitest-environment jsdom
import "./helpers/overview-browser-fixture";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import type { ProcessCatalog, ProcessKind } from "../src/shared/processes";
import { App } from "../src/renderer/App";
import { setLocale } from "../src/shared/i18n";
vi.mock("../src/renderer/YamlEditor", () => ({
  YamlEditor: ({
    label,
    value,
    onChange,
  }: {
    label: string;
    value: string;
    onChange: (value: string) => void;
  }) => (
    <textarea
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    />
  ),
}));
afterEach(() => {
  cleanup();
  localStorage.clear();
});
async function openProject(
  sources: ProcessCatalog = { pipelines: [], workflows: [], profiles: [] },
) {
  setLocale("en");
  const sample = { id: "sample", name: "Synthetic", path: "/fixture/sample" };
  const catalog = vi.fn(async () => sources);
  const save = vi.fn();
  window.goga = {
    listProjects: async () => [sample],
    runs: async () => [],
    onRuns: () => () => {},
    onFocusRun: () => () => {},
    onViewError: () => () => {},
    selectRun: async () => {},
    readTopicCatalog: async () => ({
      projectId: sample.id,
      year: "2026",
      entries: [],
      currentTopic: null,
    }),
    readProjectSettings: async () => ({
      value: { executable: "goga", profile: "", env: [] },
      version: "baseline",
      profiles: [],
    }),
    listProcessSources: catalog,
    readProjectDocument: async (
      _owner: string,
      { kind, name }: { kind: ProcessKind; name: string },
    ) => ({
      relativePath: `.goga/${kind}s/${name}.yml`,
      version: "v1",
      exists: true,
      text: "name: test",
    }),
    previewProcess: async () => ({
      status: "ready",
      stages: [],
      renderedWorkflow: null,
      appliedWorkflow: null,
      profileName: null,
      profileSource: null,
      completeness: "static-no-hooks",
    }),
    saveProjectDocument: save,
    readGitSummary: async (scope: string) => ({
      scope,
      branch: "main",
      changedFiles: 0,
      conflicts: 0,
    }),
  } as any;
  render(<App />);
  const side = within(screen.getByRole("complementary"));
  fireEvent.click(await side.findByRole("button", { name: "Synthetic" }));
  return { side, sample, catalog, save };
}
it("keeps process documents out of Settings and opens them in the owner's Processes workspace, including on Home resume", async () => {
  const { side, sample, catalog, save } = await openProject();
  fireEvent.click(
    await screen.findByRole("button", { name: "Project settings" }),
  );
  const settings = within(
    await screen.findByRole("navigation", {
      name: "Project settings sections",
    }),
  );
  for (const label of ["Workflows", "Pipelines", "Profiles"])
    expect(settings.queryByRole("button", { name: label })).toBeNull();
  for (const label of [
    "Launch",
    "Configuration",
    "Image",
    "Usages",
    "History",
    "Tools",
  ])
    expect(settings.getByRole("button", { name: label })).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Processes" }));
  for (const label of ["Pipeline", "Workflow", "Profile"])
    expect(await screen.findByRole("combobox", { name: label })).toBeTruthy();
  const combo = await screen.findByRole("combobox", { name: "Workflow" });
  fireEvent.click(combo);
  await screen.findByRole("listbox");
  expect(combo.getAttribute("aria-expanded")).toBe("true");
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(catalog).toHaveBeenCalledWith(sample.id);
  fireEvent.click(side.getByRole("button", { name: "Home" }));
  const recent = await screen.findByRole("region", { name: "Recent projects" });
  fireEvent.click(
    within(recent).getByRole("button", { name: /Resume.*Processes/i }),
  );
  expect(
    await screen.findByRole("combobox", { name: "Pipeline" }),
  ).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
});

it.each(["pipeline", "workflow", "profile"] as const)(
  "opens a Home link to a dirty %s in Processes, not in Settings",
  async (kind) => {
    const name = "review";
    const path = `.goga/${kind}s/${name}.yml`;
    const label = kind[0].toUpperCase() + kind.slice(1);
    const { side, save } = await openProject({
      pipelines: [],
      workflows: [],
      profiles: [],
      [kind + "s"]: [{ kind, name, path, origin: "project", editable: true }],
    });
    fireEvent.click(screen.getByRole("button", { name: "Processes" }));
    const picker = await screen.findByRole("combobox", { name: label });
    fireEvent.click(picker);
    fireEvent.click(await screen.findByRole("option", { name: /review/ }));
    fireEvent.click(screen.getByRole("button", { name: "YAML" }));
    const input = () =>
      screen.findByRole<HTMLTextAreaElement>("textbox", {
        name: `${label}: ${path}`,
      });
    fireEvent.change(await input(), { target: { value: "name: edited" } });
    // Close the file first: recovery must reopen the linked document rather than merely resuming the last view.
    fireEvent.click(screen.getByRole("button", { name: `Close file ${path}` }));
    fireEvent.click(side.getByRole("button", { name: "Home" }));
    const leave = await screen.findByRole("dialog", { name: "Save edits?" });
    fireEvent.click(
      within(leave).getByRole("button", { name: "Continue without saving" }),
    );
    fireEvent.click(
      await screen.findByRole("button", { name: "1 unsaved file" }),
    );
    expect((await input()).value).toBe("name: edited");
    expect(
      screen
        .getByRole("button", { name: "Processes" })
        .getAttribute("aria-pressed"),
    ).toBe("true");
    expect(save).not.toHaveBeenCalled();
  },
);
