// @vitest-environment jsdom
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import type { DesktopAPI } from "../src/shared/bridge";
import type {
  ProcessCatalog,
  ProcessPreviewRequest,
  ProcessSource,
} from "../src/shared/processes";
import { createSettingsDocuments } from "../src/renderer/settings-documents";
import { ProcessesWorkspace } from "../src/renderer/processes/ProcessesWorkspace";
import {
  preferred,
  sourceOf,
  sourceId,
  validateName,
} from "../src/renderer/processes/ProcessesWorkspaceModel";
import { mkdtemp, mkdir, writeFile, rm, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readProcessSource,
  listProcessSources,
} from "../src/host/processes-sources";
import { readProjectDocument } from "../src/host/project-documents";
import { setLocale } from "../src/shared/i18n";
import type { ScopeRef } from "../src/shared/context";
import type { TopicContextRef } from "../src/shared/worktrees";
import type {
  ProjectDocument,
  ProjectDocumentTarget,
} from "../src/shared/project-documents";
import type { ProcessSchemaProps } from "../src/renderer/processes/ProcessSchema";

vi.mock("../src/renderer/YamlEditor", () => ({
  YamlEditor: ({
    label,
    value,
    onChange,
    readOnly,
  }: {
    label: string;
    value: string;
    onChange: (text: string) => void;
    readOnly: boolean;
  }) => (
    <textarea
      aria-label={label}
      readOnly={readOnly}
      value={value}
      onChange={(e) => onChange(e.target.value)}
    />
  ),
}));
const schemaProbe = vi.hoisted(() => ({
  current: null as ProcessSchemaProps | null,
}));
vi.mock("../src/renderer/processes/ProcessSchema", () => ({
  ProcessSchema: ({
    diagramActions,
    sources,
    preview,
    onSource,
    onEdit,
    updating,
  }: ProcessSchemaProps) => {
    schemaProbe.current = { sources, preview, onSource, onEdit, updating };
    return (
      <div data-testid="schema">
        {diagramActions}
        <output>{sources.pipeline.text}</output>
        <output>{preview?.profileName}</output>
        <button onClick={() => onSource("pipeline")}>Go to pipeline</button>
        <button
          onClick={() =>
            onEdit([
              {
                kind: "pipeline",
                name: sources.pipeline.name,
                before: sources.pipeline.text,
                after: sources.pipeline.text + "\n#changed",
              },
            ])
          }
        >
          Edit schema
        </button>
      </div>
    );
  },
}));
const prj = { id: "fixture", name: "Fixture", path: "/fixture" };
const topic: TopicContextRef = {
  projectId: "fixture",
  year: "2026",
  topic: "topic",
  branch: "topic",
  contextId: "ct-a",
  revision: "rev-a",
};
const first = (
  kind: ProcessSource["kind"],
  name: string,
  origin: ProcessSource["origin"] = "project",
): ProcessSource => ({
  kind,
  name,
  origin,
  editable: origin === "project",
  path: `${origin === "home" ? "~/" : ""}.goga/${kind}s/${name}.yml`,
});
const pipe = first("pipeline", "lib:flow"),
  wf = first("workflow", "lib:flow"),
  pf = first("profile", "default"),
  ext = first("pipeline", "external-only", "home");
const catalog: ProcessCatalog = {
  pipelines: [pipe, ext],
  workflows: [wf],
  profiles: [pf],
};
const scopeName = (scope: ScopeRef) =>
  typeof scope === "string" ? scope : scope.contextId;
const fileKey = (scope: ScopeRef, k: string, n: string) =>
  JSON.stringify([scopeName(scope), k, n]);
let disk: Map<string, ProjectDocument>,
  api: any,
  store: ReturnType<typeof createSettingsDocuments>;
function load(scope: ScopeRef, t: { kind: string; name?: string }) {
  return Promise.resolve(
    disk.get(fileKey(scope, t.kind, t.name!)) ?? {
      text: "",
      version: "missing",
      exists: false,
      relativePath: "",
    },
  );
}
beforeEach(() => {
  setLocale("en");
  store = createSettingsDocuments();
  disk = new Map();
  for (const scope of ["fixture", topic])
    for (const x of [pipe, wf, pf, ext])
      disk.set(fileKey(scope, x.kind, x.name), {
        text: `${scopeName(scope)} / ${x.kind} / ${x.name}`,
        version: "v1",
        exists: true,
        relativePath: x.path,
      });
  api = {
    listProcessSources: vi.fn(async () => catalog),
    readProjectDocument: vi.fn(load),
    readProcessSource: vi.fn(load),
    previewProcess: vi.fn(async (_s: ScopeRef, x: ProcessPreviewRequest) => ({
      status: "ready",
      profileName: x.profile ?? "default",
      stages: [],
      profileSource: "project",
      appliedWorkflow: x.workflow ?? pipe.name,
      renderedWorkflow: "prompt: ok",
      completeness: "static-no-hooks",
    })),
    saveProcessGroup: vi.fn(async (scope: ScopeRef, changes: import("../src/shared/process-group").ProcessChange[]) => {
      for (const { target, version } of changes) {
        if ((disk.get(fileKey(scope, target.kind, target.name))?.version ?? "missing") !== version)
          throw Error(first(target.kind, target.name).path + ": version changed");
      }
      return changes.map(({ target, text }) => {
        const doc = { relativePath: first(target.kind, target.name).path, text, version: "v2", exists: true };
        disk.set(fileKey(scope, target.kind, target.name), doc);
        return doc;
      });
    }),
    saveProjectDocument: vi.fn(
      async (
        s: ScopeRef,
        t: Extract<
          ProjectDocumentTarget,
          { kind: "pipeline" | "workflow" | "profile" }
        >,
        text: string,
        v: string,
      ) => {
        const k = fileKey(s, t.kind, t.name);
        if ((disk.get(k)?.version ?? "missing") !== v)
          throw Error("Version changed");
        const d = {
          text,
          version: "v2",
          exists: true,
          relativePath: first(t.kind, t.name).path,
        };
        disk.set(k, d);
        return d;
      },
    ),
  };
  Object.defineProperty(window, "goga", { value: api, configurable: true });
  HTMLDialogElement.prototype.showModal = function () {
    this.open = true;
  };
  HTMLDialogElement.prototype.close = function () {
    this.open = false;
  };
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});
const show = (owner?: TopicContextRef) => (
  <ProcessesWorkspace project={prj} store={store} owner={owner} />
);
const openYaml = async () => {
  await screen.findByTestId("schema");
  fireEvent.click(screen.getByRole("button", { name: "YAML" }));
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  return {promise, resolve, reject};
}
function expectProcessLoader(container: HTMLElement = document.body) {
  const loader = within(container).getByRole("status", {name: "Loading…"});
  expect(loader.querySelector(".loading-spinner")).toBeTruthy();
  expect(loader.textContent).toBe("");
  return loader;
}
it("shows the shared loader until the catalog settles, not alongside an empty or error state", async () => {
  const catalogRequest = deferred<ProcessCatalog>();
  api.listProcessSources.mockReturnValueOnce(catalogRequest.promise);
  render(show());
  expectProcessLoader();
  expect(screen.queryByText(/No pipeline selected/)).toBeNull();
  await act(async () => catalogRequest.resolve({pipelines: [], workflows: [], profiles: []}));
  await screen.findByText(/No pipeline selected/);
  expect(screen.queryByRole("status", {name: "Loading…"})).toBeNull();
  api.listProcessSources.mockRejectedValueOnce(Error("Catalog unavailable"));
  fireEvent.click(screen.getByRole("button", {name: "Refresh"}));
  await screen.findByRole("alert");
  expect(screen.queryByRole("status", {name: "Loading…"})).toBeNull();
});
it("keeps the diagram mounted and indicates a pending preview refresh without a text banner", async () => {
  const preview = { status:"ready", stages:[], profileName:null, renderedWorkflow:null, appliedWorkflow:null, completeness:"static-no-hooks" };
  const firstPreview = deferred<typeof preview>();
  api.previewProcess.mockReturnValue(firstPreview.promise);
  render(show());
  await waitFor(() => expect(api.previewProcess).toHaveBeenCalled());
  expectProcessLoader();
  await act(async () => firstPreview.resolve(preview));
  const original = await screen.findByTestId("schema");
  const nextPreview = deferred<typeof preview>();
  api.previewProcess.mockReturnValue(nextPreview.promise);
  fireEvent.click(screen.getByRole("button", {name: "Refresh"}));
  const progress = await screen.findByRole("status", {name:"Updating preview · previous result"});
  expect(progress.querySelector(".loading-spinner")).toBeTruthy();
  expect(progress.textContent).toBe("");
  expect(screen.getByTestId("schema")).toBe(original);
  await act(async () => nextPreview.resolve(preview));
  await waitFor(() => expect(screen.queryByRole("status", {name:"Updating preview · previous result"})).toBeNull());
  expect(screen.getByTestId("schema")).toBe(original);
});
it("shows a loader only inside the YAML pane waiting for a source, and replaces it on read failure", async () => {
  const source = deferred<ProjectDocument>();
  api.readProjectDocument.mockImplementation((scope: ScopeRef, target: {kind: string; name: string}) =>
    target.kind === "pipeline" ? source.promise : load(scope, target));
  render(show());
  fireEvent.click(screen.getByRole("button", {name:"YAML"}));
  const pipeline = await screen.findByRole("region", {name:"Pipeline"});
  expectProcessLoader(pipeline);
  await screen.findByRole("textbox", {name:"Workflow: " + wf.path});
  await act(async () => source.reject(Error("Pipeline read failed")));
  await within(pipeline).findByText("Pipeline read failed");
  expect(within(pipeline).queryByRole("status", {name:"Loading…"})).toBeNull();
  fireEvent.click(screen.getByRole("button", {name:"Schema"}));
  await screen.findByText(/Pipeline read failed/);
  expect(screen.queryByRole("status", {name:"Loading…"})).toBeNull();
  expect(screen.queryByText("Loading…")).toBeNull();
});
it("keeps one icon-only workspace Save and places YAML expansion in the shared toolbar", async () => {
  render(show());
  await screen.findByTestId("schema");
  const save = screen.getByRole("button", { name: "Save" });
  const toolbar = save.closest(".pw-toolbar")!;
  expect(toolbar.classList.contains("wv-toolbar")).toBe(true);
  const modes = within(toolbar as HTMLElement).getByRole("group", { name: "Process view" });
  const [schema, yaml] = within(modes).getAllByRole("button");
  expect(modes.classList.contains("wv-switch")).toBe(true);
  expect([schema.textContent, yaml.textContent]).toEqual(["Schema", "YAML"]);
  expect(schema.getAttribute("aria-pressed")).toBe("true");
  expect(yaml.getAttribute("aria-pressed")).toBe("false");
  expect(save.classList.contains("wv-toolbar-icon")).toBe(true);
  expect(save.textContent).toBe("");
  expect(save.querySelector("svg")).not.toBeNull();
  expect(within(toolbar as HTMLElement).queryByRole("button", { name: "Expand all" })).toBeNull();
  fireEvent.click(yaml);
  const expand = await within(toolbar as HTMLElement).findByRole("button", { name: "Expand all" });
  expect(expand.classList.contains("wv-toolbar-icon")).toBe(true);
  expect(yaml.getAttribute("aria-pressed")).toBe("true");
  expect(schema.getAttribute("aria-pressed")).toBe("false");
  fireEvent.click(expand);
  expect(within(toolbar as HTMLElement).getByRole("button", { name: "Restore" })).toBe(expand);
  expect(screen.getByRole("button", { name: "Save" })).toBe(save);
  const buttons = within(toolbar as HTMLElement).getAllByRole("button");
  expect(buttons.at(-2)?.getAttribute("aria-label")).toBe("Refresh");
  expect(buttons.at(-1)).toBe(expand);
});
it("opens a namespaced pipeline by id, edits the real source, expands three files; no write until Save", async () => {
  render(show());
  await openYaml();
  const p = await screen.findByRole("textbox", {
    name: `Pipeline: ${pipe.path}`,
  });
  expect(
    (
      (await screen.findByRole("textbox", {
        name: `Profile: ${pf.path}`,
      })) as HTMLTextAreaElement
    ).value,
  ).toContain("fixture");
  fireEvent.change(p, { target: { value: "draft" } });
  fireEvent.click(screen.getByRole("button", { name: "Expand all" }));
  expect(screen.getAllByRole("textbox")).toHaveLength(3);
  expect(screen.getByRole("button", { name: "Restore" })).toBeTruthy();
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(api.saveProcessGroup).toHaveBeenCalledTimes(1));
  expect(api.saveProcessGroup).toHaveBeenCalledWith("fixture", [
    { target: { kind: "pipeline", name: pipe.name }, text: "draft", version: "v1" },
  ]);
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
const yamlSources = [
  ["Pipeline", pipe], ["Workflow", wf], ["Profile", pf],
] as const;
const yamlPicker = (label: string) => screen.getByRole("combobox", { name: label });
const selectYamlFile = (label: string, name: string) => {
  fireEvent.click(yamlPicker(label));
  fireEvent.click(screen.getByRole("option", { name: new RegExp(name) }));
};
const closeYamlFile = (source: ProcessSource) =>
  fireEvent.click(screen.getByRole("button", { name: "Close file " + source.path }));
it("starts the YAML workspace directly with its editors", async () => {
  render(show());
  await openYaml();
  const yaml = await screen.findByRole("region", { name: "YAML workspace" });
  const view = within(yaml);
  expect(view.queryByRole("heading", { name: "YAML workspace" })).toBeNull();
  expect(view.queryByText("Edit the source files, not the rendered output.")).toBeNull();
  expect(yaml.firstElementChild?.contains(view.getByRole("region", { name: "Workflow" }))).toBe(true);
});
it.each(yamlSources)("clears just the %s picker on close, and reselecting the file restores its draft", async (label, source) => {
  render(show());
  await openYaml();
  await screen.findByRole("textbox", { name: "Profile: " + pf.path });
  const target = { name: label + ": " + source.path };
  const draft = "unsaved " + label;
  fireEvent.change(screen.getByRole("textbox", target), { target: { value: draft } });
  closeYamlFile(source);
  expect(document.activeElement).toBe(yamlPicker(label));
  expect(yamlPicker(label).textContent).not.toContain(source.name);
  expect(screen.queryByRole("textbox", target)).toBeNull();
  for (const [otherLabel, other] of yamlSources.filter(([key]) => key !== label)) {
    expect(yamlPicker(otherLabel).textContent).toContain(other.name);
    expect(screen.getByRole("textbox", { name: otherLabel + ": " + other.path })).toBeTruthy();
  }
  expect(screen.queryByRole("button", { name: "Show " + label })).toBeNull();
  fireEvent.click(yamlPicker(label));
  const option = screen.getByRole("option", { name: new RegExp(source.name) });
  expect(option.getAttribute("aria-selected")).toBe("false");
  fireEvent.click(option);
  expect(((await screen.findByRole("textbox", target)) as HTMLTextAreaElement).value).toBe(draft);
  expect(screen.getAllByRole("textbox")).toHaveLength(3);
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("can close every file, then open a different profile without reopening the other editors", async () => {
  const ci = first("profile", "ci-profile");
  api.listProcessSources.mockResolvedValue({ ...catalog, profiles: [pf, ci] });
  disk.set(fileKey("fixture", ci.kind, ci.name), {
    exists: true, text: "another profile", relativePath: ci.path, version: "v1",
  });
  render(show());
  await openYaml();
  await screen.findByRole("textbox", { name: "Profile: " + pf.path });
  for (const [, source] of yamlSources) closeYamlFile(source);
  expect(screen.queryAllByRole("textbox")).toHaveLength(0);
  for (const [label, source] of yamlSources) {
    const selector = yamlPicker(label) as HTMLButtonElement;
    expect(selector.disabled).toBe(false);
    expect(selector.textContent).not.toContain(source.name);
  }
  selectYamlFile("Profile", ci.name);
  expect(((await screen.findByRole("textbox", { name: "Profile: " + ci.path })) as HTMLTextAreaElement).value).toBe("another profile");
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  expect(yamlPicker("Profile").textContent).toContain(ci.name);
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
});
it("reopens just the pipeline when the workflow and profile were closed explicitly", async () => {
  render(show());
  await openYaml();
  await screen.findByRole("textbox", { name: "Profile: " + pf.path });
  for (const source of [wf, pf, pipe]) closeYamlFile(source);
  selectYamlFile("Pipeline", pipe.name);
  await screen.findByRole("textbox", { name: "Pipeline: " + pipe.path });
  expect(screen.getAllByRole("textbox")).toHaveLength(1);
  expect(yamlPicker("Workflow").textContent).not.toContain(wf.name);
  expect(yamlPicker("Profile").textContent).not.toContain(pf.name);
});
it("does not reopen a closed profile when a pending preview supplies its default", async () => {
  render(show());
  await openYaml();
  await screen.findByRole("textbox", { name: "Profile: " + pf.path });
  // Hold the next preview until after the user closes the selected profile.
  let finish: (() => void) | undefined;
  api.previewProcess.mockImplementationOnce(() => new Promise(resolve => {
    finish = () => resolve({
      status: "ready", profileName: pf.name, stages: [], profileSource: "project",
      appliedWorkflow: wf.name, renderedWorkflow: "prompt: ok", completeness: "static-no-hooks",
    });
  }));
  fireEvent.change(screen.getByRole("textbox", { name: "Pipeline: " + pipe.path }), { target: { value: "changed source" } });
  await waitFor(() => expect(finish).toBeDefined());
  closeYamlFile(pf);
  await act(async () => finish!());
  expect(yamlPicker("Profile").textContent).not.toContain(pf.name);
  expect(screen.queryByRole("textbox", { name: "Profile: " + pf.path })).toBeNull();
  expect(screen.getAllByRole("textbox")).toHaveLength(2);
});
it("expands one YAML document inside the all-documents layout and returns to the originating controls with Escape", async () => {
  render(show());
  await openYaml();
  const editor = await screen.findByRole("textbox", { name: `Profile: ${pf.path}` });
  const all = screen.getByRole("button", { name: "Expand all" });
  fireEvent.click(all);
  const pane = screen.getByRole("region", { name: "Profile" });
  const expand = within(pane).getByRole("button", { name: "Expand document" });
  fireEvent.click(expand);
  expect(screen.getAllByRole("textbox")).toEqual([editor]);
  expect(within(pane).getByRole("button", { name: "Collapse document" })).toBe(expand);
  fireEvent.keyDown(editor, { key: "Escape" });
  expect(screen.getAllByRole("textbox")).toHaveLength(3);
  expect(document.activeElement).toBe(expand);
  // A focus hint above the icon must not swallow clicks on the reopen controls.
  fireEvent.focus(expand);
  expect(screen.getByRole("tooltip").style.pointerEvents).toBe("none");
  expect(screen.getByRole("button", { name: "Restore" })).toBe(all);
  fireEvent.keyDown(screen.getByRole("region", { name: "Processes" }).querySelector(".pw-save")!, { key: "Escape" });
  expect(screen.getByRole("button", { name: "Expand all" })).toBe(all);
  expect(document.activeElement).toBe(all);
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("reads the external source without opening a local substitute; cancelled copy creates nothing", async () => {
  render(show());
  await screen.findByTestId("schema");
  fireEvent.click(screen.getByRole("combobox", { name: "Pipeline" }));
  fireEvent.click(screen.getByRole("option", { name: /external-only/ }));
  await waitFor(() =>
    expect(screen.getByTestId("schema").textContent).toContain("external-only"),
  );
  expect(
    api.readProjectDocument.mock.calls.filter(
      ([, r]: any) => r.name === ext.name,
    ),
  ).toHaveLength(0);
  const copy = screen.getByRole("button", { name: "Make a copy" });
  expect(copy.textContent?.trim()).toBe("");
  fireEvent.click(copy);
  const dial = await screen.findByRole("dialog");
  expect(within(dial).getByRole("textbox")).toBeTruthy();
  fireEvent.click(
    within(dial).getAllByRole("button", { name: "Cancel" }).at(-1)!,
  );
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("does not reuse source, profile or draft when entering a topic; restores the original owner", async () => {
  const app = render(show());
  await openYaml();
  const label = `Pipeline: ${pipe.path}`;
  fireEvent.change(await screen.findByRole("textbox", { name: label }), {
    target: { value: "primary draft" },
  });
  app.rerender(show(topic));
  await openYaml();
  await waitFor(() =>
    expect(
      (screen.getByRole("textbox", { name: label }) as HTMLTextAreaElement)
        .value,
    ).toContain("ct-a"),
  );
  app.rerender(show());
  await waitFor(() =>
    expect(
      (screen.getByRole("textbox", { name: label }) as HTMLTextAreaElement)
        .value,
    ).toBe("primary draft"),
  );
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("remembers a cleared workflow across refresh, view and scope changes; an explicit source link opens it again", async () => {
  const app = render(show());
  await openYaml();
  const target = { name: "Workflow: " + wf.path };
  await screen.findByRole("textbox", target);
  closeYamlFile(wf);
  fireEvent.click(screen.getByRole("button", { name: "Schema" }));
  await openYaml();
  const beforeRefresh = api.listProcessSources.mock.calls.length;
  fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
  await waitFor(() => expect(api.listProcessSources.mock.calls.length).toBeGreaterThan(beforeRefresh));
  expect(yamlPicker("Workflow").textContent).not.toContain(wf.name);
  expect(screen.queryByRole("textbox", target)).toBeNull();
  app.rerender(show(topic));
  await openYaml();
  expect(((await screen.findByRole("textbox", target)) as HTMLTextAreaElement).value).toContain("ct-a");
  app.rerender(show());
  await waitFor(() => expect((screen.getByRole("textbox", { name: "Pipeline: " + pipe.path }) as HTMLTextAreaElement).value).toContain("fixture"));
  expect(yamlPicker("Workflow").textContent).not.toContain(wf.name);
  expect(screen.queryByRole("textbox", target)).toBeNull();
  app.rerender(<ProcessesWorkspace project={prj} store={store} initialDocument={{ kind: "workflow", name: wf.name, requestId: 99 }} />);
  expect(((await screen.findByRole("textbox", target)) as HTMLTextAreaElement).value).toContain("fixture");
  expect(yamlPicker("Workflow").textContent).toContain(wf.name);
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
});
it("keeps dirty input when another writer edits disk; explicit use disk accepts only the displayed owner", async () => {
  render(show());
  await openYaml();
  const label = `Pipeline: ${pipe.path}`,
    input = await screen.findByRole("textbox", { name: label });
  fireEvent.change(input, { target: { value: "unsaved draft" } });
  disk.set(fileKey("fixture", "pipeline", pipe.name), {
    exists: true,
    relativePath: pipe.path,
    version: "v3",
    text: "external edit",
  });
  fireEvent.focus(window);
  await screen.findByText("File changed on disk");
  // A known conflict blocks the whole batch, not only this panel's own source.
  fireEvent.change(await screen.findByRole("textbox", {name: "Workflow: " + wf.path}), {target:{value:"workflow draft"}});
  const save = screen.getByRole("button", {name:"Save"}) as HTMLButtonElement;
  expect(save.disabled).toBe(true);
  fireEvent.click(save);
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
  expect((input as HTMLTextAreaElement).value).toBe("unsaved draft");
  fireEvent.click(screen.getByText("File changed on disk"));
  fireEvent.click(screen.getByRole("button", { name: "Use disk version" }));
  await waitFor(() =>
    expect((input as HTMLTextAreaElement).value).toBe("external edit"),
  );
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("applies a differently named workflow opened from Settings and previews its draft from the same store", async () => {
  const standalone = first("workflow", "another");
  api.listProcessSources.mockResolvedValue({
    ...catalog,
    workflows: [wf, standalone],
  });
  disk.set(fileKey("fixture", "workflow", "another"), {
    text: "prompt: separate",
    version: "v1",
    exists: true,
    relativePath: standalone.path,
  });
  render(
    <ProcessesWorkspace
      project={prj}
      store={store}
      initialDocument={{ kind: "workflow", name: "another.yml", requestId: 1 }}
    />,
  );
  const text = await screen.findByRole("textbox", {
    name: `Workflow: ${standalone.path}`,
  });
  fireEvent.change(text, { target: { value: "prompt: draft" } });
  expect(
    store.get({
      scope: "project",
      projectId: "fixture",
      target: { kind: "workflow", name: "another" },
    }).text,
  ).toBe("prompt: draft");
  await waitFor(() =>
    expect(
      api.previewProcess.mock.calls.some(
        ([, r]: any) =>
          r.workflow === "another" &&
          !r.compareOnly &&
          r.drafts.workflow === "prompt: draft",
      ),
    ).toBe(true),
  );
});
it("applies the chosen workflow without another switch; clearing and reselecting restores that exact workflow", async () => {
  const override = first("workflow", "team-check");
  api.listProcessSources.mockResolvedValue({ ...catalog, workflows: [wf, override] });
  disk.set(fileKey("fixture", override.kind, override.name), {
    exists: true, version: "v1", relativePath: override.path, text: "prompt: team check",
  });
  const last = () => api.previewProcess.mock.calls.at(-1)?.[1];
  render(show());
  await screen.findByTestId("schema");
  selectYamlFile("Workflow", override.name);
  await waitFor(() => expect(last()?.workflow).toBe(override.name));
  expect(last().compareOnly).not.toBe(true);
  expect(screen.queryByRole("checkbox", { name: /apply this workflow/i })).toBeNull();
  await openYaml();
  closeYamlFile(override);
  await waitFor(() => expect(last()?.workflow).toBe(""));
  selectYamlFile("Workflow", override.name);
  await waitFor(() => expect(last()?.workflow).toBe(override.name));
  expect(last().compareOnly).not.toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Schema" }));
  await waitFor(() => expect(schemaProbe.current?.preview?.appliedWorkflow).toBe(override.name));
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
});

it("reports a selected incompatible workflow rather than quietly comparing it or falling back", async () => {
  const incompatible = first("workflow", "foreign-stages");
  api.listProcessSources.mockResolvedValue({ ...catalog, workflows: [wf, incompatible] });
  disk.set(fileKey("fixture", incompatible.kind, incompatible.name), {
    exists: true, version: "v1", relativePath: incompatible.path, text: "stages:\n  nonexistent:\n    prompt: test",
  });
  const regularPreview = api.previewProcess.getMockImplementation();
  api.previewProcess.mockImplementation(async (scope: ScopeRef, req: ProcessPreviewRequest) => {
    const preview = await regularPreview(scope, req);
    return req.workflow === incompatible.name && !("compareOnly" in req && req.compareOnly)
      ? { ...preview, status: "error", diagnostic: { phase: "compile", message: "Unknown stage: nonexistent" } }
      : preview;
  });
  render(show());
  await screen.findByTestId("schema");
  selectYamlFile("Workflow", incompatible.name);
  expect((await screen.findByRole("alert")).textContent).toContain("Unknown stage: nonexistent");
  expect(yamlPicker("Workflow").textContent).toContain(incompatible.name);
  expect(screen.queryByRole("checkbox", { name: /apply this workflow/i })).toBeNull();
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
});
it("prefers native project source and validates destination without blocking an explicit local shadow", () => {
  const home = first("pipeline", pipe.name, "home");
  expect(preferred([home, pipe], undefined, pipe.name)).toBe(pipe);
  expect(preferred([home, pipe], sourceId(home))).toBe(home);
  expect(validateName("pipeline", pipe.name, [home])).toBeNull();
  expect(validateName("pipeline", pipe.name, [pipe])).not.toBeNull();
  expect(validateName("workflow", "../bad", [])).not.toBeNull();
});

it("drops a slow profile response after another profile is selected and never persists a preview", async () => {
  const ci = first("profile", "ci");
  api.listProcessSources.mockResolvedValue({ ...catalog, profiles: [pf, ci] });
  const projectFile = {
    relativePath: ci.path,
    exists: true,
    text: "channel: ci",
    version: "v1",
  };
  disk.set(fileKey("fixture", "profile", "ci"), projectFile);
  let resume: (x: any) => void = () => {};
  const ready = (profileName: string) => ({
    status: "ready",
    profileName,
    stages: [],
    profileSource: "project",
    appliedWorkflow: wf.name,
    renderedWorkflow: "prompt: ok",
    completeness: "static-no-hooks",
  });
  api.previewProcess.mockImplementation(
    async (_s: unknown, req: ProcessPreviewRequest) =>
      req.profile === "ci"
        ? await new Promise((resolve) => {
            resume = resolve;
          })
        : ready("default"),
  );
  render(show());
  await screen.findByTestId("schema");
  const change = (pattern: RegExp) => {
    fireEvent.click(screen.getByRole("combobox", { name: "Profile" }));
    fireEvent.click(screen.getByRole("option", { name: pattern }));
  };
  change(/^ci /);
  await waitFor(() =>
    expect(
      api.previewProcess.mock.calls.some(([, r]: any) => r.profile === "ci"),
    ).toBe(true),
  );
  change(/^default /);
  await waitFor(() =>
    expect(
      api.previewProcess.mock.calls.some(
        ([, r]: any) => r.profile === "default",
      ),
    ).toBe(true),
  );
  await act(async () => resume(ready("ci")));
  expect(screen.getByTestId("schema").textContent).toContain("default");
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("a local copy keeps the library text byte for byte and uses the no-overwrite revision", async () => {
  render(show());
  await screen.findByTestId("schema");
  fireEvent.click(screen.getByRole("combobox", { name: "Pipeline" }));
  fireEvent.click(screen.getByRole("option", { name: /external-only/ }));
  await waitFor(() =>
    expect(screen.getByTestId("schema").textContent).toContain("external-only"),
  );
  fireEvent.click(screen.getByRole("button", { name: "Make a copy" }));
  const dialog = await screen.findByRole("dialog");
  fireEvent.change(within(dialog).getByRole("textbox"), {
    target: { value: "copy-of-external" },
  });
  fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
  await waitFor(() => expect(api.saveProjectDocument).toHaveBeenCalledTimes(1));
  expect(api.saveProjectDocument).toHaveBeenCalledWith(
    "fixture",
    { name: "copy-of-external", kind: "pipeline" },
    "fixture / pipeline / external-only",
    "missing",
  );
  expect(disk.get(fileKey("fixture", "pipeline", ext.name))).toMatchObject({
    version: "v1",
    text: "fixture / pipeline / external-only",
  });
});

it("opens the corresponding picker on an unselected Settings link; browsing is not creation", async () => {
  render(
    <ProcessesWorkspace
      project={prj}
      store={store}
      initialDocument={{ kind: "workflow", requestId: 1 }}
    />,
  );
  const options = await screen.findByRole("listbox");
  expect(
    screen
      .getByRole("combobox", { name: "Workflow" })
      .getAttribute("aria-expanded"),
  ).toBe("true");
  expect(
    within(options).getByRole("option", { name: /lib:flow/ }),
  ).toBeTruthy();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("creates the first local pipeline directly from an empty project", async () => {
  api.listProcessSources.mockResolvedValue({
    pipelines: [],
    profiles: [],
    workflows: [],
  });
  render(show());
  fireEvent.click(await screen.findByRole("button", { name: "New Pipeline…" }));
  const d = await screen.findByRole("dialog");
  fireEvent.change(within(d).getByRole("textbox"), {
    target: { value: "new-pipeline" },
  });
  fireEvent.click(within(d).getByRole("button", { name: "Create" }));
  await waitFor(() =>
    expect(api.saveProjectDocument).toHaveBeenCalledWith(
      "fixture",
      { kind: "pipeline", name: "new-pipeline" },
      expect.stringContaining("- name: start"),
      "missing",
    ),
  );
  expect(api.saveProjectDocument).toHaveBeenCalledTimes(1);
});
it("detects an external writer on an open source on disk, without focus or re-entering Processes", async () => {
  const temp = await mkdtemp(
    join(await realpath(tmpdir()), "goga-process-live-"),
  );
  const roots = { root: join(temp, "project"), home: join(temp, "library") };
  try {
    await mkdir(join(roots.root, ".goga", "pipelines"), { recursive: true });
    await mkdir(roots.home, { recursive: true });
    const path = join(roots.root, ".goga", "pipelines", "demo.yml");
    const text = "name: Demo\n---\n- name: step\n  prompt: Hi\n";
    await writeFile(path, text);
    api.listProcessSources.mockImplementation(() => listProcessSources(roots));
    api.readProjectDocument.mockImplementation(
      (_s: ScopeRef, target: ProjectDocumentTarget) =>
        readProjectDocument(roots.root, target),
    );
    api.readProcessSource.mockImplementation(
      (_s: ScopeRef, target: Parameters<typeof readProcessSource>[1]) =>
        readProcessSource(roots, target),
    );
    render(show());
    await openYaml();
    const input = await screen.findByRole("textbox", {
      name: "Pipeline: .goga/pipelines/demo.yml",
    });
    expect((input as HTMLTextAreaElement).value).toBe(text);
    await writeFile(path, text + "# real external write\n");
    await waitFor(
      () =>
        expect((input as HTMLTextAreaElement).value).toContain(
          "real external write",
        ),
      { timeout: 9000, interval: 100 },
    );
    expect(api.saveProjectDocument).not.toHaveBeenCalled();
  } finally {
    cleanup();
    await rm(temp, { force: true, recursive: true });
  }
}, 13000);
it("reloads just the selected YAML file after a real external write, keeping neighbouring editors and selections", async () => {
  const temp = await mkdtemp(join(await realpath(tmpdir()), "goga-process-refresh-"));
  const roots = { root: join(temp, "project"), home: join(temp, "library") };
  try {
    for (const file of [pipe, wf, pf]) {
      await mkdir(join(roots.root, ".goga", file.kind + "s"), {recursive: true});
      await writeFile(join(roots.root, file.path), "name: " + file.name + "\n");
    }
    await mkdir(roots.home);
    api.listProcessSources.mockImplementation(() => listProcessSources(roots));
    api.readProjectDocument.mockImplementation((_s: ScopeRef, target: ProjectDocumentTarget) =>
      readProjectDocument(roots.root, target));
    api.readProcessSource.mockImplementation((_s: ScopeRef, target: Parameters<typeof readProcessSource>[1]) =>
      readProcessSource(roots, target));
    render(show());
    await openYaml();
    const pipeline = await screen.findByRole<HTMLTextAreaElement>("textbox", {name: "Pipeline: " + pipe.path});
    const workflow = await screen.findByRole<HTMLTextAreaElement>("textbox", {name: "Workflow: " + wf.path});
    const profile = await screen.findByRole<HTMLTextAreaElement>("textbox", {name: "Profile: " + pf.path});
    // Opening a source schedules an initial disk inspection of its own.
    await waitFor(() => expect(api.readProcessSource).toHaveBeenCalledWith("fixture", {
      kind: "profile", name: pf.name, origin: "project",
    }));
    await act(async () => { await Promise.all(api.readProcessSource.mock.results.map((r: {value: Promise<unknown>}) => r.value)); });
    const pickers = screen.getAllByRole("combobox").map(x => x.textContent);
    fireEvent.change(workflow, {target: {value: "my neighbouring draft"}});
    workflow.setSelectionRange(2, 8);
    await writeFile(join(roots.root, pipe.path), "# changed externally\n");
    await writeFile(join(roots.root, pf.path), "# do not reload this file\n");
    api.listProcessSources.mockClear();
    api.readProjectDocument.mockClear();
    const pane = within(pipeline.closest("section")!);
    fireEvent.click(pane.getByRole("button", {name: "Reload from disk"}));
    await waitFor(() => expect(pipeline.value).toBe("# changed externally\n"));
    expect(api.readProjectDocument.mock.calls).toEqual([["fixture", {kind: "pipeline", name: pipe.name}]]);
    expect(api.listProcessSources).not.toHaveBeenCalled();
    expect(screen.getAllByRole("combobox").map(x => x.textContent)).toEqual(pickers);
    expect(screen.getByRole("textbox", {name: "Workflow: " + wf.path})).toBe(workflow);
    expect([workflow.value, workflow.selectionStart, workflow.selectionEnd]).toEqual(["my neighbouring draft", 2, 8]);
    expect(profile.value).toBe("name: " + pf.name + "\n");
    expect(api.saveProjectDocument).not.toHaveBeenCalled();
  } finally {
    cleanup();
    await rm(temp, { force: true, recursive: true });
  }
});
it("asks before replacing a dirty YAML draft and keeps it when the read fails", async () => {
  render(show());
  await openYaml();
  const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", {name: "Workflow: " + wf.path});
  const pane = within(editor.closest("section")!);
  fireEvent.change(editor, {target: {value: "local draft"}});
  const refresh = pane.getByRole("button", {name: "Reload from disk"});
  fireEvent.click(refresh);
  const dialog = within(screen.getByRole("dialog", {name: "Reload file from disk?"}));
  expect(dialog.getByText(wf.path, {exact: false})).toBeTruthy();
  fireEvent.click(dialog.getByRole("button", {name: "Cancel"}));
  expect(editor.value).toBe("local draft");
  fireEvent.click(refresh);
  api.readProjectDocument.mockRejectedValueOnce(Error("temporarily unavailable"));
  fireEvent.click(screen.getByRole("button", {name: "Load from disk"}));
  expect((await pane.findByRole("alert")).textContent).toContain("temporarily unavailable");
  expect(editor.value).toBe("local draft");
  disk.set(fileKey("fixture", wf.kind, wf.name), {
    ...disk.get(fileKey("fixture", wf.kind, wf.name))!, version: "new", text: "new workflow",
  });
  fireEvent.click(refresh);
  fireEvent.click(screen.getByRole("button", {name: "Load from disk"}));
  await waitFor(() => expect(editor.value).toBe("new workflow"));
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
});
it("refreshes a read-only library document from its own origin", async () => {
  render(show());
  await openYaml();
  fireEvent.click(screen.getByRole("combobox", {name: "Pipeline"}));
  fireEvent.click(screen.getByRole("option", {name: /external-only/}));
  const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", {name: "Pipeline: " + ext.path});
  const key = fileKey("fixture", ext.kind, ext.name);
  disk.set(key, {...disk.get(key)!, version: "new", text: "library update"});
  api.readProcessSource.mockClear();
  fireEvent.click(within(editor.closest("section")!).getByRole("button", {name: "Reload from disk"}));
  await waitFor(() => expect(editor.value).toBe("library update"));
  expect(editor.readOnly).toBe(true);
  expect(api.readProcessSource.mock.calls).toEqual([["fixture", {kind: ext.kind, name: ext.name, origin: "home"}]]);
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});
it("checks disk before a multi-file structural Undo, not just the last poll", async () => {
  render(show());
  await screen.findByTestId("schema");
  await waitFor(() => expect(schemaProbe.current?.updating).toBe(false));
  const edits = (
    [
      ["pipeline", pipe],
      ["workflow", wf],
    ] as const
  ).map(([kind, f]) => {
    const before = schemaProbe.current!.sources[kind]!.text;
    return { kind, name: f.name, before, after: before + "\n# stage renamed" };
  });
  await act(async () => {
    await schemaProbe.current!.onEdit(edits);
  });
  await waitFor(() =>
    expect(screen.queryByRole("status", {name: "Updating preview · previous result"})).toBeNull(),
  );
  // Wait for the native preview of edited buffers, then change disk before its next poll.
  await waitFor(() =>
    expect(
      api.previewProcess.mock.calls.some(([, r]: any) =>
        r.drafts.workflow?.includes("# stage renamed"),
      ),
    ).toBe(true),
  );
  const key = fileKey("fixture", "workflow", wf.name);
  disk.set(key, {
    ...disk.get(key)!,
    version: "v-late",
    text: "new from agent",
  });
  const reversed = edits.map((e) => ({
    ...e,
    before: e.after,
    after: e.before,
  }));
  await act(async () => {
    await expect(schemaProbe.current!.onEdit(reversed)).rejects.toThrow();
  });
  for (const e of edits)
    expect(
      store.get({
        scope: "project",
        projectId: "fixture",
        target: { kind: e.kind, name: e.name },
      }).text,
    ).toBe(e.after);
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});

it("uses the existing rename and trash operations on an editable source, without losing the document selection", async () => {
  let savedName = pipe.name;
  api.listProcessSources.mockImplementation(async () => ({
    ...catalog,
    pipelines: savedName ? [first("pipeline", savedName), ext] : [ext],
  }));
  api.renameProjectDocument = vi.fn(
    async (
      owner: ScopeRef,
      target: { kind: "pipeline"; name: string },
      name: string,
      version: string,
    ) => {
      const key = fileKey(owner, target.kind, target.name);
      expect(disk.get(key)?.version).toBe(version);
      savedName = name;
      const d = {
        ...disk.get(key)!,
        relativePath: first(target.kind, name).path,
      };
      disk.delete(key);
      disk.set(fileKey(owner, target.kind, name), d);
      return d;
    },
  );
  api.prepareDocumentDeletion = vi.fn(async () => ({
    token: "trash",
    name: savedName + ".yml",
    relativePath: first("pipeline", savedName).path,
  }));
  api.deleteDocument = vi.fn(async () => {
    disk.delete(fileKey("fixture", "pipeline", savedName));
    savedName = "";
    return { status: "trashed" };
  });
  render(show());
  await openYaml();
  let panel = screen.getByRole("region", { name: "Pipeline" });
  fireEvent.click(within(panel).getByRole("button", { name: "Rename file" }));
  const modal = await screen.findByRole("dialog");
  fireEvent.change(within(modal).getByRole("textbox"), {
    target: { value: "renamed" },
  });
  fireEvent.click(within(modal).getByRole("button", { name: "Rename" }));
  expect(
    await screen.findByRole("textbox", {
      name: "Pipeline: .goga/pipelines/renamed.yml",
    }),
  ).toBeTruthy();
  expect(api.renameProjectDocument).toHaveBeenCalledTimes(1);
  panel = screen.getByRole("region", { name: "Pipeline" });
  fireEvent.click(within(panel).getByRole("button", { name: "Delete" }));
  const safety = await screen.findByRole("dialog");
  expect(api.deleteDocument).not.toHaveBeenCalled();
  fireEvent.click(
    within(safety).getByRole("button", { name: "Move to Trash" }),
  );
  await waitFor(() => expect(api.deleteDocument).toHaveBeenCalledWith("trash"));
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});


it("saves selected, switched-away and structurally linked drafts together from Schema, excluding unrelated editors and owners", async () => {
  const second = first("pipeline", "second");
  disk.set(fileKey("fixture", second.kind, second.name), {
    exists: true,
    relativePath: second.path,
    text: "second",
    version: "v1",
  });
  api.listProcessSources.mockResolvedValue({
    ...catalog,
    pipelines: [pipe, second],
  });
  for (const owner of ["fixture", topic]) {
    const unrelated = sourceOf(owner, "workflow", "not-edited-in-processes");
    await store.open(unrelated);
    store.edit(unrelated, "other draft");
  }
  render(show());
  await screen.findByTestId("schema");
  await waitFor(() => expect(schemaProbe.current?.updating).toBe(false));
  const edits = ([pipe, wf] as const).map((file) => {
    const before = schemaProbe.current!.sources[file.kind]!.text;
    return {
      kind: file.kind,
      name: file.name,
      before,
      after: before + " / graph",
    };
  });
  await act(() => schemaProbe.current!.onEdit(edits));
  fireEvent.click(screen.getByRole("button", { name: "YAML" }));
  fireEvent.click(screen.getByRole("combobox", { name: "Pipeline" }));
  fireEvent.click(screen.getByRole("option", { name: /^second / }));
  fireEvent.change(
    await screen.findByRole("textbox", { name: "Pipeline: " + second.path }),
    { target: { value: "second draft" } },
  );
  fireEvent.change(
    await screen.findByRole("textbox", { name: "Profile: " + pf.path }),
    { target: { value: "profile draft" } },
  );
  expect(
    screen.queryByRole("textbox", { name: "Workflow: " + wf.path }),
  ).toBeNull();
  expect(screen.getAllByRole("button", { name: "Save" })).toHaveLength(
    1,
  );
  fireEvent.click(screen.getByRole("button", { name: "Schema" }));
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(api.saveProcessGroup).toHaveBeenCalledTimes(1));
  const [owner, batch] = api.saveProcessGroup.mock.calls[0];
  expect(owner).toBe("fixture");
  expect(batch).toHaveLength(4);
  for (const [file, text] of [
    [pipe, edits[0].after],
    [wf, edits[1].after],
    [second, "second draft"],
    [pf, "profile draft"],
  ] as const) {
    expect(batch).toContainEqual({
      target: { kind: file.kind, name: file.name },
      text,
      version: "v1",
    });
  }
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
        .disabled,
    ).toBe(true),
  );
});

it("retains every draft and reports the hidden path when one switched-away file changed on disk", async () => {
  render(show());
  await openYaml();
  const pipeline = await screen.findByRole("textbox", {
    name: "Pipeline: " + pipe.path,
  });
  fireEvent.change(pipeline, { target: { value: "new pipeline" } });
  fireEvent.change(
    await screen.findByRole("textbox", { name: "Workflow: " + wf.path }),
    { target: { value: "new workflow" } },
  );
  fireEvent.click(screen.getByRole("combobox", { name: "Workflow" }));
  fireEvent.click(screen.getByRole("option", { name: /^Without workflow/ }));
  const key = fileKey("fixture", "workflow", wf.name);
  disk.set(key, { ...disk.get(key)!, text: "external", version: "outside" });
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(
      screen
        .getAllByRole("alert")
        .some((a) => a.textContent?.includes(wf.path)),
    ).toBe(true),
  );
  expect(disk.get(key)?.text).toBe("external");
  expect(disk.get(fileKey("fixture", "pipeline", pipe.name))?.version).toBe(
    "v1",
  );
  expect(store.get(sourceOf("fixture", "workflow", wf.name)).text).toBe(
    "new workflow",
  );
  expect((pipeline as HTMLTextAreaElement).value).toBe("new pipeline");
  expect(
    store.processGroupTargets(sourceOf("fixture", "pipeline", pipe.name)),
  ).toHaveLength(0);
});

it("never publishes a read-only library source while saving an edited local workflow", async () => {
  render(show());
  await openYaml();
  fireEvent.change(
    await screen.findByRole("textbox", { name: "Workflow: " + wf.path }),
    { target: { value: "local change" } },
  );
  fireEvent.click(screen.getByRole("combobox", { name: "Pipeline" }));
  fireEvent.click(screen.getByRole("option", { name: /external-only/ }));
  const library = (await screen.findByRole("textbox", {
    name: "Pipeline: " + ext.path,
  })) as HTMLTextAreaElement;
  expect(library.readOnly).toBe(true);
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() =>
    expect(api.saveProcessGroup).toHaveBeenCalledWith("fixture", [
      {
        target: { kind: "workflow", name: wf.name },
        text: "local change",
        version: "v1",
      },
    ]),
  );
  expect(disk.get(fileKey("fixture", "pipeline", ext.name))?.version).toBe(
    "v1",
  );
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});

it("discards only confirmed process drafts in Schema and YAML, including hidden files but never another scope", async () => {
  render(show());
  const discardAll = () => screen.getByRole<HTMLButtonElement>("button", {name: "Discard all unsaved changes"});
  const confirm = () => fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", {name: "Discard changes"}));
  const fileButton = (f: ProcessSource) => screen.getByRole<HTMLButtonElement>("button", {name: "Discard changes to " + f.path});
  const source = (f: ProcessSource) => sourceOf("fixture", f.kind, f.name);
  await screen.findByTestId("schema");
  expect(discardAll().disabled).toBe(true);
  await openYaml();
  const input = (f: ProcessSource) => screen.findByRole<HTMLTextAreaElement>("textbox", {name: new RegExp(f.path + "$")});
  const p = await input(pipe), w = await input(wf), r = await input(pf);
  expect(fileButton(pipe).disabled).toBe(true);
  const initial = p.value;
  fireEvent.change(p, {target:{value: "keep workflow only"}});
  fireEvent.change(w, {target:{value: "wf draft"}});
  fireEvent.click(fileButton(pipe));
  expect(screen.getByRole("dialog").textContent).toContain(pipe.path);
  expect(screen.getByRole("dialog").textContent).not.toContain(wf.path);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", {name: "Cancel"}));
  expect(p.value).toBe("keep workflow only");
  fireEvent.click(fileButton(pipe));
  confirm();
  expect(p.isConnected).toBe(true);
  expect(p.value).toBe(initial);
  expect(w.value).toBe("wf draft");
  fireEvent.change(r, {target:{value:"profile draft"}});
  const other = sourceOf(topic, "workflow", wf.name);
  await act(async () => { await store.open(other); store.editProcess(other, "other topic"); });
  fireEvent.click(within(screen.getByRole("region", {name:"Profile"})).getByRole("button", {name:/Close/}));
  fireEvent.click(screen.getByRole("button", {name:"Schema"}));
  fireEvent.click(discardAll());
  const dialog = screen.getByRole("dialog");
  expect(dialog.textContent).toContain(wf.path);
  expect(dialog.textContent).toContain(pf.path);
  expect(dialog.textContent).not.toContain(pipe.path);
  confirm();
  expect(discardAll().disabled).toBe(true);
  expect(store.get(source(wf)).text).toBe(disk.get(fileKey("fixture","workflow",wf.name))!.text);
  expect(store.get(source(pf)).text).toBe(disk.get(fileKey("fixture","profile",pf.name))!.text);
  expect(store.get(other).text).toBe("other topic");
  fireEvent.click(screen.getByRole("button", {name:"YAML"}));
  expect(discardAll().disabled).toBe(true);
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});

it("discards a linked graph edit as a group and invalidates stale confirmations without touching newer edits", async () => {
  render(show());
  await openYaml();
  const source = (f: ProcessSource) => sourceOf("fixture",f.kind,f.name);
  act(() => {
    for (const f of [pipe, wf, pf]) store.editProcess(source(f), f.kind+" edit");
    store.linkProcessGroup("fixture", [pipe,wf]);
  });
  const button = screen.getByRole<HTMLButtonElement>("button", { name:"Discard changes to "+pipe.path });
  fireEvent.click(button);
  const d = screen.getByRole("dialog");
  expect(d.textContent).toContain(wf.path);
  expect(d.textContent).not.toContain(pf.path);
  act(() => store.editProcess(source(wf), "newer input"));
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(store.get(source(wf)).text).toBe("newer input");
  expect(store.get(source(pipe)).text).toBe("pipeline edit");
  fireEvent.click(button);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", {name:"Discard changes"}));
  expect(store.processGroupTargets(source(pipe))).toHaveLength(0);
  expect(store.get(source(wf)).text).toBe(store.get(source(wf)).document!.text);
  expect(store.get(source(pf)).text).toBe("profile edit");
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
});

it("discarding a conflicted buffer picks up the newer saved file without writing to it", async () => {
  render(show());
  await openYaml();
  const p = await screen.findByRole<HTMLTextAreaElement>("textbox", {name:"Pipeline: "+pipe.path});
  fireEvent.change(p, {target:{value:"unsaved buffer"}});
  const key = fileKey("fixture", pipe.kind, pipe.name);
  disk.set(key, {...disk.get(key)!, text:"changed on disk", version:"v2"});
  await act(async () => { window.dispatchEvent(new Event("focus")); });
  expect(screen.getByRole<HTMLButtonElement>("button", {name:"Save "+pipe.path}).disabled).toBe(true);
  fireEvent.click(screen.getByRole("button", {name:"Discard changes to "+pipe.path}));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", {name:"Discard changes"}));
  await waitFor(() => expect(p.value).toBe("changed on disk"));
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
});

it("restores a never-saved file to its initial text without closing or creating it", async () => {
  const file = first("profile","new-profile");
  store.createProjectProfile("fixture",file.name,[]);
  const src = sourceOf("fixture",file.kind,file.name);
  store.editProcess(src,"unpublished draft");
  render(<ProcessesWorkspace project={prj} store={store} initialDocument={{kind:file.kind,name:file.name}} />);
  const editor = await screen.findByRole<HTMLTextAreaElement>("textbox",{name:"Profile: "+file.path});
  const discard = screen.getByRole<HTMLButtonElement>("button", {name:"Discard changes to "+file.path});
  fireEvent.click(discard);
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", {name:"Discard changes"}));
  expect(editor.isConnected).toBe(true);
  expect(editor.value).toBe("");
  expect(discard.disabled).toBe(true);
  expect(screen.getByRole<HTMLButtonElement>("button", {name:"Save "+file.path}).disabled).toBe(false);
  expect(store.get(src).memoryOnly).toBe(true);
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  const save = screen.getByRole<HTMLButtonElement>("button", {name:"Save"});
  expect(save.disabled).toBe(true);
  fireEvent.click(within(screen.getByRole("region", {name:"Profile"})).getByRole("button", {name:/Close/}));
  const p = await screen.findByRole<HTMLTextAreaElement>("textbox", {name:"Pipeline: "+pipe.path});
  fireEvent.change(p, {target:{value:"other edit"}});
  fireEvent.click(save);
  await waitFor(() => expect(save.disabled).toBe(true));
  expect(api.saveProcessGroup.mock.calls[0][1].map((row: {target: {kind:string}}) => row.target.kind)).toEqual(["pipeline"]);
  expect(disk.has(fileKey("fixture",file.kind,file.name))).toBe(false);
  fireEvent.click(screen.getByRole("combobox",{name:"Profile"}));
  fireEvent.click(screen.getByRole("option",{name:/new-profile/}));
  const reopened = await screen.findByRole<HTMLTextAreaElement>("textbox",{name:"Profile: "+file.path});
  fireEvent.change(reopened, {target:{value:"new edit"}});
  fireEvent.click(save);
  await waitFor(() => expect(disk.get(fileKey("fixture",file.kind,file.name))?.text).toBe("new edit"));
});

it("rechecks the clean member of a structurally linked draft if another operation locks or reloads it", async () => {
  let lock = false;
  store = createSettingsDocuments({isLocked:(_scope,path) => lock && path === wf.path, beginEditorMutation:() => () => {}});
  render(show(topic));
  await openYaml();
  const p = sourceOf(topic,pipe.kind,pipe.name), w = sourceOf(topic,wf.kind,wf.name);
  act(() => {
    store.editProcess(p,"unsaved pipeline");
    store.linkProcessGroup(topic,[pipe,wf]); // The workflow still has its baseline text.
  });
  const button = screen.getByRole<HTMLButtonElement>("button", {name: "Discard changes to "+pipe.path});
  fireEvent.click(button);
  lock = true; // Native lease changed before the next renderer notification.
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", {name:"Discard changes"}));
  expect(screen.getByRole("alert").textContent).toContain("No edits were discarded");
  expect(store.get(p).text).toBe("unsaved pipeline");
  expect(button.disabled).toBe(true);
  lock = false;
  const diskRead = deferred<ProjectDocument>();
  api.readProjectDocument.mockReturnValueOnce(diskRead.promise);
  let updating: Promise<void>;
  act(() => { updating = store.reload(w); });
  expect(button.disabled).toBe(true);
  await act(async () => {diskRead.resolve(disk.get(fileKey(topic,wf.kind,wf.name))!); await updating;});
  expect(button.disabled).toBe(false);
  expect(store.get(p).text).toBe("unsaved pipeline");
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
});

it("releases the structural group when every linked draft is undone instead of requiring a no-op save", async () => {
  render(show());
  await screen.findByTestId("schema");
  await waitFor(() => expect(schemaProbe.current?.updating).toBe(false));
  const edits = [pipe, wf].map((f) => {
    const before = schemaProbe.current!.sources[f.kind]!.text;
    return { kind: f.kind, name: f.name, before, after: before + " / updated" };
  });
  await act(() => schemaProbe.current!.onEdit(edits));
  await waitFor(() => expect(schemaProbe.current?.updating).toBe(false));
  await act(() =>
    schemaProbe.current!.onEdit(
      edits.map((e) => ({ ...e, before: e.after, after: e.before })),
    ),
  );
  expect(
    (screen.getByRole("button", { name: "Save" }) as HTMLButtonElement)
      .disabled,
  ).toBe(true);
  expect(
    store.processGroupTargets(sourceOf("fixture", "pipeline", pipe.name)),
  ).toHaveLength(0);
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
});

it("saves only the YAML pane's file in its current working copy, leaving every other draft pending", async () => {
  const app = render(show());
  await openYaml();
  const input = (f: ProcessSource) =>
    screen.findByRole("textbox", { name: new RegExp(f.path + "$") });
  const save = (f: ProcessSource) =>
    screen.getByRole<HTMLButtonElement>("button", { name: "Save " + f.path });
  fireEvent.change(await input(wf), { target: { value: "primary draft" } });
  app.rerender(show(topic));
  await openYaml();
  for (const file of [pipe, wf, pf]) {
    const editor = await input(file);
    const button = save(file);
    expect(editor.closest("section")!.querySelector("header button")).toBe(
      button,
    );
    expect(button.disabled).toBe(true);
    fireEvent.change(editor, { target: { value: file.kind + " topic draft" } });
    expect(button.disabled).toBe(false);
  }
  fireEvent.focus(save(wf));
  expect(screen.getByRole("tooltip").textContent).toBe("Save " + wf.path);
  fireEvent.click(save(wf));
  await waitFor(() => expect(save(wf).disabled).toBe(true));
  expect(api.saveProjectDocument).toHaveBeenCalledTimes(1);
  expect(api.saveProjectDocument).toHaveBeenCalledWith(
    topic,
    { kind: "workflow", name: wf.name },
    "workflow topic draft",
    "v1",
  );
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
  expect(disk.get(fileKey(topic, wf.kind, wf.name))?.text).toBe(
    "workflow topic draft",
  );
  for (const file of [pipe, pf]) {
    expect(save(file).disabled).toBe(false);
    expect(disk.get(fileKey(topic, file.kind, file.name))?.version).toBe("v1");
  }
  expect(disk.get(fileKey("fixture", wf.kind, wf.name))?.version).toBe("v1");
  expect(store.get(sourceOf("fixture", wf.kind, wf.name)).text).toBe(
    "primary draft",
  );
});

it("keeps reload after file actions and before delete, resize and close in every YAML pane", async () => {
  render(show());
  await openYaml();
  for (const file of [pipe, wf, pf]) {
    const header = (await screen.findByRole("button", {name: "Save " + file.path})).closest("header")!;
    await within(header).findByRole("button", {name: "Rename file"});
    expect(within(header).getAllByRole("button").map(button => button.getAttribute("aria-label"))).toEqual([
      "Save " + file.path, "Discard changes to " + file.path, "Rename file",
      "Reload from disk", "Delete", "Expand document", "Close file " + file.path,
    ]);
  }
});

it("keeps the per-file save disabled on a library source, before its local copy action", async () => {
  render(show());
  await openYaml();
  fireEvent.click(screen.getByRole("combobox", { name: "Pipeline" }));
  fireEvent.click(screen.getByRole("option", { name: /external-only/ }));
  const editor = await screen.findByRole("textbox", {
    name: "Pipeline: " + ext.path,
  });
  const button = within(
    editor.closest("section")!,
  ).getByRole<HTMLButtonElement>("button", { name: "Save " + ext.path });
  expect(editor.closest("section")!.querySelector("header button")).toBe(
    button,
  );
  expect(button.disabled).toBe(true);
  const controls = within(button.closest("header")!).getAllByRole("button");
  expect(controls.map(control => control.getAttribute("aria-label"))).toEqual([
    "Save " + ext.path, "Discard changes to " + ext.path, "Make a copy",
    "Reload from disk", "Expand document", "Close file " + ext.path,
  ]);
  fireEvent.click(button);
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
});

it("directs linked YAML panes to the workspace Save without writing either file independently", async () => {
  render(show());
  await screen.findByTestId("schema");
  await waitFor(() => expect(schemaProbe.current?.updating).toBe(false));
  const edits = [pipe, wf].map(({ name, kind }) => {
    const before = schemaProbe.current!.sources[kind]!.text;
    return { kind, name, before, after: before + " / linked" };
  });
  await act(() => schemaProbe.current!.onEdit(edits));
  fireEvent.click(screen.getByRole("button", { name: "YAML" }));
  for (const file of [pipe, wf]) {
    const button = screen.getByRole<HTMLButtonElement>("button", {
      name: "Save " + file.path,
    });
    expect(button.disabled).toBe(true);
    fireEvent.focus(button.parentElement!);
    expect(screen.getByRole("tooltip").textContent).toContain(
      "Save in the workspace toolbar",
    );
    fireEvent.blur(button.parentElement!);
    fireEvent.click(button);
  }
  expect(api.saveProjectDocument).not.toHaveBeenCalled();
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: "Save" }));
  await waitFor(() => expect(api.saveProcessGroup).toHaveBeenCalledTimes(1));
});

it("shows per-file save conflicts and preserves the draft when disk changed before the next poll", async () => {
  render(show());
  await openYaml();
  const editor = await screen.findByRole<HTMLTextAreaElement>("textbox", {
    name: "Pipeline: " + pipe.path,
  });
  fireEvent.change(editor, { target: { value: "my pipeline" } });
  const key = fileKey("fixture", pipe.kind, pipe.name);
  disk.set(key, {
    ...disk.get(key)!,
    text: "external pipeline",
    version: "changed",
  });
  const button = screen.getByRole<HTMLButtonElement>("button", {
    name: "Save " + pipe.path,
  });
  fireEvent.click(button);
  const pane = within(editor.closest("section")!);
  expect((await pane.findByRole("alert")).textContent).toBeTruthy();
  expect(editor.value).toBe("my pipeline");
  expect(disk.get(key)?.text).toBe("external pipeline");
  fireEvent.focus(window);
  await pane.findByText("File changed on disk");
  expect(button.disabled).toBe(true);
  fireEvent.click(button);
  expect(api.saveProjectDocument).toHaveBeenCalledTimes(1);
  expect(api.saveProcessGroup).not.toHaveBeenCalled();
});
