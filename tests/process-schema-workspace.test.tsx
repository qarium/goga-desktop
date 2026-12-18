// @vitest-environment jsdom
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { EditorView } from "@codemirror/view";
import { parseAllDocuments } from "yaml";
import type { DesktopAPI } from "../src/shared/bridge";
import { applyProcessTransaction } from "../src/host/process-transaction";
import { listProcessSources, readProcessSource } from "../src/host/processes-sources";
import { readProjectDocument } from "../src/host/project-documents";
import { ProcessesWorkspace } from "../src/renderer/processes/ProcessesWorkspace";
import { createSettingsDocuments } from "../src/renderer/settings-documents";
import { setAutoSaveOnLeave } from "../src/renderer/workspace-leave-preferences";
import { afterEach, beforeEach, it, expect, vi } from "vitest";
import {
  act,
  render,
  fireEvent,
  screen,
  within,
  cleanup,
  waitFor,
} from "@testing-library/react";
import { installHistoryWorker } from "./helpers/history-worker";
import { setLocale } from "../src/shared/i18n";
import {
  ProcessSchema,
  type ProcessSchemaProps,
} from "../src/renderer/processes/ProcessSchema";
const pipeline = {
  name: "test",
  readOnly: false,
  path: ".goga/pipelines/test.yml",
  text: "name: Test\ndescription: Example\n---\n- name: get\n  title: Collect\n  prompt: Collect data\n- name: finish\n  title: Finish\n  script: echo OK\n",
};
const workflow = {
  name: "test",
  readOnly: false,
  path: ".goga/workflows/test.yml",
  text: 'prompt: Global\nstages:\n  get:\n    prompt: "Check {{ channel }}" # Keep me\n',
};
function props(): ProcessSchemaProps {
  return {
    onSource: vi.fn(),
    onEdit: vi.fn(),
    preview: {
      status: "ready",
      completeness: "static-no-hooks",
      renderedWorkflow: workflow.text.replace("{{ channel }}", "logs"),
      appliedWorkflow: "test",
      profileName: "demo",
      profileSource: "project",
      pipelinePrompt: "Global",
      stages: [
        {
          id: "get",
          title: "Collect",
          type: "agent",
          dependsOn: [],
          fields: { prompt: "Collect data", description: "Check logs" },
        },
        {
          id: "finish",
          title: "Finish",
          type: "script",
          dependsOn: ["get"],
          fields: { script: "echo OK" },
        },
      ],
    },
    sources: {
      pipeline,
      workflow,
      profile: {
        name: "demo",
        readOnly: false,
        path: "demo.yml",
        text: "channel: logs\n",
      },
    },
  };
}
beforeEach(() => {
  // jsdom has no layout observer. The Electron fixture checks actual resize events and geometry.
  vi.stubGlobal("ResizeObserver", class { observe() {} disconnect() {} });
  setLocale("en");
  if (!HTMLDialogElement.prototype.showModal)
    HTMLDialogElement.prototype.showModal = function () {
      this.open = true;
    };
  if (!HTMLDialogElement.prototype.close)
    HTMLDialogElement.prototype.close = function () {
      this.open = false;
    };
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
it("round-trips real file editors and graph edits on view changes, including an externally updated automatic profile", async () => {
  installHistoryWorker();
  Range.prototype.getClientRects ??= () => Object.assign([], { item: () => null });
  Range.prototype.getBoundingClientRect ??= () => new DOMRect();
  const tmp = await mkdtemp(join(await realpath(tmpdir()), "goga-process-mode-"));
  const roots = { root: join(tmp, "project"), home: join(tmp, "library") };
  const profile = { path: ".goga/profiles/demo.yml", text: "channel: logs\n" };
  const workflowText = "profile: demo\n" + workflow.text;
  const file = (path: string) => join(roots.root, path);
  const editor = (kind: string) => {
    const pane = document.querySelector(`[data-document="${kind}"] .yaml-code-editor`);
    const content = pane?.shadowRoot?.querySelector<HTMLElement>(".cm-content");
    return content && EditorView.findFromDOM(content);
  };
  const switchTo = (label: string) =>
    fireEvent.click(within(screen.getByRole("group", { name: "Process view" })).getByRole("button", { name: label }));
  try {
    await mkdir(roots.home);
    for (const dir of ["pipelines", "workflows", "profiles"])
      await mkdir(file(".goga/" + dir), { recursive: true });
    await writeFile(file(pipeline.path), pipeline.text);
    await writeFile(file(workflow.path), workflowText);
    await writeFile(file(profile.path), profile.text);
    vi.stubGlobal("goga", {
      listProcessSources: () => listProcessSources(roots),
      readProjectDocument: (_, target) => readProjectDocument(roots.root, target),
      readProcessSource: (_, request) => readProcessSource(roots, request),
      saveProcessGroup: (_, changes) =>
        applyProcessTransaction(roots.root, join(tmp, "state"), changes, async () => {}),
      // Only the native preview engine is substituted. Derive stage titles
      // from the actual preview request, not the expected saved buffer.
      previewProcess: async (_, request) => {
        const preview = props().preview!;
        const stages = parseAllDocuments(request.drafts!.pipeline!)[1];
        preview.stages[0].title = String(stages.getIn([0, "title"]));
        return preview;
      },
    } satisfies Partial<DesktopAPI>);
    setAutoSaveOnLeave(true);
    render(<ProcessesWorkspace
      project={{ id: "fixture", name: "Fixture", path: roots.root }}
      store={createSettingsDocuments()}
    />);
    await screen.findByRole("button", { name: /^get Collect Agent/ });
    switchTo("YAML");
    await waitFor(() => expect(editor("profile")?.state.doc.toString()).toBe(profile.text));
    const view = editor("pipeline")!;
    const changed = pipeline.text.replace("title: Collect", "title: Gather");
    act(() => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: changed } }));
    switchTo("Schema");
    await screen.findByRole("button", { name: /^get Gather Agent/ });
    expect(await readFile(file(pipeline.path), "utf8")).toBe(changed);
    fireEvent.click(screen.getByRole("button", { name: "Edit prompt · Workflow" }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox", { name: "prompt" }), {
      target: { value: "Read {{ channel }}" },
    });
    fireEvent.click(dialog.getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await writeFile(file(profile.path), "channel: updates\n");
    switchTo("YAML");
    const savedWorkflow = workflowText.replace("Check", "Read");
    await waitFor(() => {
      expect(editor("pipeline")?.state.doc.toString()).toBe(changed);
      expect(editor("workflow")?.state.doc.toString()).toBe(savedWorkflow);
      expect(editor("profile")?.state.doc.toString()).toBe("channel: updates\n");
    });
    expect(await readFile(file(workflow.path), "utf8")).toBe(savedWorkflow);
    expect(await readFile(file(profile.path), "utf8")).toBe("channel: updates\n");
  } finally {
    cleanup();
    localStorage.removeItem("goga.desktop.autoSaveOnLeave.v1");
    await rm(tmp, { recursive: true, force: true });
  }
}, 10000);

function openDocument() {
  const doc = within(screen.getByRole("region", { name: "Document" }));
  fireEvent.click(doc.getByRole("button", { name: "Document" }));
  return doc;
}

it("shows both document sources side by side without switching or disturbing the selected stage", () => {
  const p = props();
  render(<ProcessSchema {...p} />);
  fireEvent.click(
    screen.getByRole("button", { name: /^finish Finish Script/ }),
  );
  expect((screen.getByLabelText("Stage ID") as HTMLInputElement).value).toBe(
    "finish",
  );
  const doc = openDocument();
  expect((screen.getByLabelText("Stage ID") as HTMLInputElement).value).toBe("finish");
  expect(doc.queryAllByRole("button", { name: /^(Pipeline|Workflow)$/ })).toHaveLength(0);
  const left = within(doc.getByRole("group", { name: "Pipeline" }));
  const right = within(doc.getByRole("group", { name: "Workflow" }));
  expect(left.getByText("Example")).toBeTruthy();
  expect(right.getByText("Global")).toBeTruthy();
  expect(left.getByRole("button", { name: "Add pipeline field" })).toBeTruthy();
  expect(right.getByRole("button", { name: "Add workflow field" })).toBeTruthy();
  expect(right.queryByText("stages")).toBeNull();
  expect(right.getByText("Source template")).toBeTruthy();
  expect(right.getByText(/Rendered workflow · read-only/)).toBeTruthy();
  fireEvent.click(left.getByRole("button", { name: pipeline.name }));
  fireEvent.click(right.getByRole("button", { name: workflow.name }));
  expect(p.onSource).toHaveBeenNthCalledWith(1, "pipeline");
  expect(p.onSource).toHaveBeenNthCalledWith(2, "workflow");
  fireEvent.click(doc.getByRole("button", { name: "Expand Document" }));
  expect(screen.queryByRole("region", { name: "Stage" })).toBeNull();
  expect(doc.getByText("Example")).toBeTruthy();
  expect(doc.getByText("Global")).toBeTruthy();
  fireEvent.keyDown(document, { key: "Escape" });
  expect((screen.getByLabelText("Stage ID") as HTMLInputElement).value).toBe("finish");
  fireEvent.click(screen.getByRole("button", { name: "Expand Diagram" }));
  expect(screen.queryByRole("region", { name: "Stage" })).toBeNull();
  fireEvent.keyDown(document, { key: "Escape" });
  expect(screen.getByRole("region", { name: "Stage" })).toBeTruthy();
});

it("adds a pipeline header field beside a read-only workflow without touching stages", async () => {
  const p = props();
  p.sources.workflow = { ...workflow, readOnly: true };
  render(<ProcessSchema {...p} />);
  const doc = openDocument();
  expect(doc.getByText("Global")).toBeTruthy();
  expect(doc.queryByRole("button", { name: "Add workflow field" })).toBeNull();
  expect(doc.queryByRole("button", { name: "Edit prompt · Workflow" })).toBeNull();
  fireEvent.click(doc.getByRole("button", { name: "Add pipeline field" }));
  const form = within(screen.getByRole("dialog"));
  const field = form.getByRole("combobox", { name: "Field" });
  expect(within(field).queryByRole("option", { name: "description" })).toBeNull();
  expect(within(field).queryByRole("option", { name: "script" })).toBeNull();
  fireEvent.change(field, { target: { value: "repeatable" } });
  fireEvent.click(form.getByRole("checkbox", { name: "repeatable" }));
  fireEvent.click(form.getByRole("button", { name: "Apply" }));
  await waitFor(() => expect(p.onEdit).toHaveBeenCalledExactlyOnceWith([{
    kind: "pipeline",
    name: pipeline.name,
    before: pipeline.text,
    after: pipeline.text.replace("---", "repeatable: true\n---"),
  }]));
});

it("keeps workflow document fields writable beside a read-only pipeline and preserves the stage template", async () => {
  const p = props();
  p.sources.pipeline = { ...pipeline, readOnly: true };
  render(<ProcessSchema {...p} />);
  const doc = openDocument();
  expect(doc.getByText("Example")).toBeTruthy();
  expect(doc.queryByRole("button", { name: "Edit description · Pipeline" })).toBeNull();
  expect(doc.queryByRole("button", { name: "Add pipeline field" })).toBeNull();
  fireEvent.click(doc.getByRole("button", { name: "Add workflow field" }));
  const form = within(screen.getByRole("dialog"));
  const field = form.getByRole("combobox", { name: "Field" });
  expect(within(field).queryByRole("option", { name: "prompt" })).toBeNull();
  expect(within(field).queryByRole("option", { name: "skip" })).toBeNull();
  fireEvent.change(field, { target: { value: "profile" } });
  fireEvent.change(form.getByRole("textbox", { name: "profile" }), { target: { value: "demo" } });
  fireEvent.click(form.getByRole("button", { name: "Apply" }));
  await waitFor(() => expect(p.onEdit).toHaveBeenCalledExactlyOnceWith([{
    kind: "workflow",
    name: workflow.name,
    before: workflow.text,
    after: workflow.text + "profile: demo\n",
  }]));
});

it("keeps document settings usable without a selected workflow or available stage", () => {
  const p = props();
  p.sources.workflow = null;
  p.preview = { ...p.preview!, appliedWorkflow: null, renderedWorkflow: null, stages: [] };
  render(<ProcessSchema {...p} />);
  const doc = openDocument();
  expect(doc.getByRole("button", { name: "Add pipeline field" })).toBeTruthy();
  expect(doc.getByRole("button", { name: "Edit description · Pipeline" })).toBeTruthy();
  expect(doc.queryByRole("button", { name: "Add workflow field" })).toBeNull();
  expect(doc.queryByRole("button", { name: "Edit prompt · Workflow" })).toBeNull();
  expect(doc.queryByText("Source template")).toBeNull();
  expect(p.onEdit).not.toHaveBeenCalled();
});

it("reflows a changed preview in the expanded viewport without editing the pipeline", () => {
  const p = props();
  const short = p.preview!;
  const ui = render(<ProcessSchema {...p} />);
  const pane = ui.container.querySelector('[data-kind="process-graph"]')!;
  Object.defineProperties(pane, {
    clientWidth: { value: 960 },
    clientHeight: { value: 640 },
  });
  const rows = () =>
    new Set(
      Array.from(
        ui.container.querySelectorAll<HTMLElement>(".ps-stage-node"),
        (node) => node.style.top,
      ),
    ).size;
  fireEvent.click(screen.getByRole("button", { name: "Expand Diagram" }));
  expect(rows()).toBe(1);
  const stages = Array.from({ length: 14 }, (_, i) => ({
    ...short.stages[0],
    id: "s" + i,
    dependsOn: i ? ["s" + (i - 1)] : [],
  }));
  ui.rerender(<ProcessSchema {...p} preview={{ ...short, stages }} />);
  expect(rows()).toBeGreaterThan(1);
  ui.rerender(<ProcessSchema {...p} />);
  expect(rows()).toBe(1);
  expect(p.onEdit).not.toHaveBeenCalled();
});
it("keeps a finite canvas and an insertion target when the expanded pipeline is empty", () => {
  const p = props();
  p.preview = { ...p.preview!, stages: [] };
  const { container } = render(<ProcessSchema {...p} />);
  fireEvent.click(screen.getByRole("button", { name: "Expand Diagram" }));
  const edges = container.querySelector(".ps-graph-world > svg")!;
  for (const dimension of ["width", "height"]) {
    const value = Number(edges.getAttribute(dimension));
    expect(Number.isFinite(value) && value > 0).toBe(true);
  }
  expect(container.querySelector(".ps-drop-slot")).not.toBeNull();
});
it("formats only typed workflow prompts and scripts, including gates, without changing the editable source", async () => {
  installHistoryWorker();
  const p = props();
  const text = [
    "stages:", "  get:", "    prompt: '**Look** at {{ channel }}'",
    "    gates:", "      - name: inspect", "        prompt: 'Use `report`'",
    "        script: 'echo \"$RESULT\"'", "    env:", "      prompt: '**Literal**'",
    "      script: 'echo plain'", "",
  ].join("\n");
  p.sources.workflow = { ...workflow, text };
  p.preview = { ...p.preview!, renderedWorkflow: text.replace("{{ channel }}", "logs") };
  const { container } = render(<ProcessSchema {...p} />);
  await waitFor(() => expect(container.querySelector(".ps-value strong")?.textContent).toBe("Look"));
  const cells = Array.from(container.querySelectorAll(".ps-field-cell"));
  const cell = (name: string) => cells.find(el => el.querySelector(".ps-cell-head b")?.textContent === name)!;
  expect(cell("gates").querySelector("code")?.textContent).toBe("report");
  expect(cell("gates").querySelector("pre")?.textContent).toBe('echo "$RESULT"');
  expect(cell("env").textContent).toContain("**Literal**");
  expect(cell("env").querySelector("pre, strong")).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: "Edit prompt · Workflow" }));
  const editor = within(screen.getByRole("dialog")).getByRole("textbox", { name: "prompt" });
  expect(editor.hasAttribute("data-editor-surface")).toBe(true);
  expect((editor as HTMLTextAreaElement).value).toBe("**Look** at {{ channel }}");
  expect(p.onEdit).not.toHaveBeenCalled();
});
it("leaves the pipeline description styled as an ordinary text field", () => {
  render(<ProcessSchema {...props()} />);
  const doc = openDocument();
  fireEvent.click(doc.getByRole("button", { name: "Edit description · Pipeline" }));
  const field = within(screen.getByRole("dialog")).getByRole("textbox", { name: "description" });
  expect(field.hasAttribute("data-editor-surface")).toBe(false);
});
it("edits workflow prompt as raw Jinja, not the value rendered with current profile", async () => {
  const p = props();
  render(<ProcessSchema {...p} />);
  fireEvent.click(
    screen.getByRole("button", { name: "Edit prompt · Workflow" }),
  );
  const dialog = screen.getByRole("dialog");
  const input = within(dialog).getByRole("textbox", { name: "prompt" });
  expect((input as HTMLTextAreaElement).value).toBe("Check {{ channel }}");
  fireEvent.change(input, { target: { value: "Read {{ channel }}" } });
  fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
  await waitFor(() =>
    expect(p.onEdit).toHaveBeenCalledWith([
      {
        kind: "workflow",
        name: "test",
        before: workflow.text,
        after: workflow.text.replace("Check", "Read"),
      },
    ]),
  );
});
it("keeps the YAML shortcut in Stage and shows template details only in Document", () => {
  const p = props();
  p.sources.workflow = {
    ...workflow,
    text: "{% if channel %}\n" + workflow.text + "{% endif %}\n",
  };
  render(<ProcessSchema {...p} />);
  expect(
    screen.queryByRole("button", { name: "Edit prompt · Workflow" }),
  ).toBeNull();
  const stage = within(screen.getByRole("region", { name: "Stage" }));
  expect(stage.queryByText("Effective stage prompt")).toBeNull();
  expect(stage.queryByText("Source template")).toBeNull();
  expect(stage.queryByText(/This workflow contains generated structure/)).toBeNull();
  expect(stage.getByText("Check logs")).toBeTruthy();
  fireEvent.click(stage.getByRole("button", { name: "YAML" }));
  expect(p.onSource).toHaveBeenNthCalledWith(1, "pipeline");
  const right = within(openDocument().getByRole("group", { name: "Workflow" }));
  expect(right.getByText("Source template").closest("details")?.querySelector("pre")?.textContent)
    .toBe(p.sources.workflow.text);
  expect(right.getByText(/Rendered workflow · read-only/).closest("details")?.querySelector("pre")?.textContent)
    .toBe(p.preview?.renderedWorkflow);
  fireEvent.click(right.getByRole("button", { name: workflow.name }));
  expect(p.onSource).toHaveBeenNthCalledWith(2, "workflow");
  expect(p.onEdit).not.toHaveBeenCalled();
});
it("previews deletion with changed files and leaves documents intact after Cancel", () => {
  const p = props();
  render(<ProcessSchema {...p} />);
  fireEvent.click(screen.getByRole("button", { name: "Remove get" }));
  const d = screen.getByRole("dialog");
  expect(d.textContent).toContain("Workflow");
  fireEvent.click(within(d).getByRole("button", { name: "Cancel" }));
  expect(p.onEdit).not.toHaveBeenCalled();
});
it("offers a form on a proven literal header of a complex template but not on its generated stage", async () => {
  const p = props();
  const tpl =
    "prompt: Global # retain\nstages:\n{% for key in stage_keys %}\n  {{ key }}:\n    prompt: Check logs\n{% endfor %}\n";
  p.sources.workflow = { ...workflow, text: tpl };
  render(<ProcessSchema {...p} />);
  expect(
    screen.queryByRole("button", { name: "Edit prompt · Workflow" }),
  ).toBeNull();
  const doc = openDocument();
  expect(doc.queryByRole("button", { name: "Add workflow field" })).toBeNull();
  fireEvent.click(doc.getByRole("button", { name: "Edit prompt · Workflow" }));
  const d = screen.getByRole("dialog");
  fireEvent.change(within(d).getByRole("textbox", { name: "prompt" }), {
    target: { value: "Updated" },
  });
  fireEvent.click(within(d).getByRole("button", { name: "Apply" }));
  await waitFor(() =>
    expect(p.onEdit).toHaveBeenCalledWith([
      {
        kind: "workflow",
        name: "test",
        before: tpl,
        after: tpl.replace("Global", "Updated"),
      },
    ]),
  );
});

it.each([false, true])(
  "shows a runtime reference only for its own stage without disabling the graph (expanded copy: %s)",
  (expanded) => {
    const p = props(),
      text =
        "stages:\n  get:\n    assistants:\n      demo-helper:\n        when: When collecting messages\n";
    p.sources.workflow = { ...workflow, text };
    p.preview = {
      ...p.preview!,
      renderedWorkflow: text,
      stages: expanded
        ? p.preview!.stages.map((s, i) => ({
            ...s,
            id: i ? "get_other" : "get_copy",
            dependsOn: i ? ["get_copy"] : [],
          }))
        : p.preview!.stages,
      deferredAssistants: [
        {
          stage: "get",
          name: "demo-helper",
          ...(expanded ? { stageIds: ["get_copy"] } : {}),
        },
      ],
    };
    render(<ProcessSchema {...p} />);
    const note = screen.getByText(
      /preview can’t verify these assistant references/i,
    );
    expect(note.textContent).toContain("demo-helper");
    expect(note.closest('[role="alert"]')).toBeNull();
    expect(screen.getByText("When collecting messages")).toBeTruthy();
    fireEvent.click(
      screen.getByRole("button", {
        name: expanded ? /^get_other Finish Script/ : /^finish Finish Script/,
      }),
    );
    expect(
      screen.queryByText(/preview can’t verify these assistant references/i),
    ).toBeNull();
    expect(p.onEdit).not.toHaveBeenCalled();
  },
);

it.each(["same card", "adjacent slot", "cancelled drag"])(
  "leaves the stage draft, undo and feedback intact for a %s",
  (target) => {
    const p = props();
    p.relatedPending = true;
    render(<ProcessSchema {...p} />);
    const card = screen
      .getByRole("button", { name: /^get Collect Agent/ })
      .closest("[draggable]")!;
    const values = new Map<string, string>();
    const dataTransfer = {
      get types() {
        return [...values.keys()];
      },
      setData: (k: string, v: string) => values.set(k, v),
      getData: (k: string) => values.get(k) || "",
    };
    fireEvent.dragStart(card, { dataTransfer });
    if (target !== "cancelled drag") {
      const drop =
        target === "same card"
          ? card
          : screen.getByRole("button", { name: "Add a stage: get → finish" });
      fireEvent.dragOver(drop, { dataTransfer });
      fireEvent.drop(drop, { dataTransfer });
    }
    fireEvent.dragEnd(card, { dataTransfer });
    expect(p.onEdit).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  },
);

it.each([false, true])(
  "adds the first local workflow override on an external pipeline with cross-document aliases (compare: %s)",
  async (compare) => {
    const p = props();
    p.sources.pipeline = {
      ...pipeline,
      readOnly: true,
      text: "name: Demo\ndescription: &desc Original\n---\nget:\n  title: Collect\n  prompt: *desc\n",
    };
    const raw = "prompt: Global # keep\n";
    p.sources.workflow = { ...workflow, name: "local", text: raw };
    p.preview = {
      ...p.preview!,
      renderedWorkflow: raw,
      appliedWorkflow: compare ? null : "local",
      baseStageIds: ["get"],
    };
    render(<ProcessSchema {...p} />);
    expect(
      screen.queryByRole("button", { name: "Add pipeline field" }),
    ).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add workflow field" }));
    const d = screen.getByRole("dialog");
    fireEvent.change(within(d).getByRole("combobox", { name: "Field" }), {
      target: { value: "prompt" },
    });
    fireEvent.change(within(d).getByRole("textbox", { name: "prompt" }), {
      target: { value: "Collect locally" },
    });
    fireEvent.click(within(d).getByRole("button", { name: "Apply" }));
    await waitFor(() =>
      expect(p.onEdit).toHaveBeenCalledWith([
        {
          kind: "workflow",
          name: "local",
          before: raw,
          after: raw + "stages: { get: { prompt: Collect locally } }\n",
        },
      ]),
    );
  },
);

it("patches only a literal local stage amongst generated stages, preserving Jinja and comments", async () => {
  const p = props();
  const raw =
    "{% set who = 'team' %}\r\nstages:\r\n  get:\r\n    prompt: \"Hello {{ who }}\" # keep\r\nextend:\r\n{% for name in names %}\r\n  {{ name }}: { title: Generated, prompt: Generated, after: [get] }\r\n{% endfor %}\r\n";
  p.sources.pipeline = { ...pipeline, readOnly: true };
  p.sources.workflow = { ...workflow, text: raw };
  p.preview = {
    ...p.preview!,
    renderedWorkflow:
      "stages:\n  get: {prompt: Hello team}\nextend:\n  extra: {title: Generated, prompt: Generated, after: [get]}\n",
    stages: [...p.preview!.stages, {id: "extra", title: "Generated", type: "agent", dependsOn: ["get"], fields: {prompt:"Generated"}}],
    workflowLiteralLines: [[1, 5]],
  };
  const view = render(<ProcessSchema {...p} />);
  fireEvent.click(
    screen.getByRole("button", { name: /^extra Generated Agent/ }),
  );
  expect(
    screen.queryByRole("button", { name: "Add workflow field" }),
  ).toBeNull();
  fireEvent.click(screen.getByRole("button", { name: /^get Collect Agent/ }));
  fireEvent.click(screen.getByRole("button", { name: "Add workflow field" }));
  const d = screen.getByRole("dialog");
  fireEvent.change(within(d).getByRole("combobox", { name: "Field" }), {
    target: { value: "agent" },
  });
  fireEvent.change(within(d).getByRole("textbox", { name: "agent" }), {
    target: { value: "local" },
  });
  fireEvent.click(within(d).getByRole("button", { name: "Apply" }));
  await waitFor(() =>
    expect(p.onEdit).toHaveBeenCalledWith([
      {
        kind: "workflow",
        name: workflow.name,
        before: raw,
        after: raw.replace("# keep\r\n", "# keep\r\n    agent: local\r\n"),
      },
    ]),
  );
  view.rerender(
    <ProcessSchema
      {...p}
      sources={{
        ...p.sources,
        workflow: { ...p.sources.workflow!, readOnly: true },
      }}
    />,
  );
  expect(
    screen.queryByRole("button", { name: "Add workflow field" }),
  ).toBeNull();
});

it("keeps alternative branches available when one drop position is unchanged", () => {
  const p = props();
  p.sources.pipeline = {
    ...pipeline,
    text: "name: T\n---\nget: {}\nfinish: {depends_on: [get]}\nextra: {depends_on: [get]}\n",
  };
  const stages = p.preview!.stages;
  p.preview = {
    ...p.preview!,
    stages: [...stages, { ...stages[1], id: "extra" }],
  };
  render(<ProcessSchema {...p} />);
  const target = screen
    .getByRole("button", { name: /^get Collect Agent/ })
    .closest("[draggable]")!;
  const dataTransfer = {
    types: ["application/x-goga-process-stage"],
    getData: () => "finish",
  };
  fireEvent.drop(target, { dataTransfer, clientX: 5 });
  const dialog = screen.getByRole("dialog");
  expect(
    within(dialog).getByRole("option", { name: "get → extra" }),
  ).toBeTruthy();
  expect(
    within(dialog).getByRole("option", { name: "get → finish" }),
  ).toBeTruthy();
  fireEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
  expect(p.onEdit).not.toHaveBeenCalled();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.queryByRole("alert")).toBeNull();
});

it("creates the first override in a literal empty stages map without touching a template suffix", async () => {
  const p = props(), raw = "stages: {} # retain\nprompt: Always\n{% if enabled %}\nagent: local\n{% endif %}\n";
  p.sources.pipeline = { ...pipeline, readOnly: true };
  p.sources.workflow = { ...workflow, text: raw };
  p.preview = { ...p.preview!, renderedWorkflow: "stages: {}\nprompt: Always\n", workflowLiteralLines: [[0,2]] };
  render(<ProcessSchema {...p} />);
  fireEvent.click(screen.getByRole("button", { name: "Add workflow field" }));
  const d = screen.getByRole("dialog");
  fireEvent.change(within(d).getByRole("textbox", { name: "prompt" }), { target: { value: "Gather" } });
  fireEvent.click(within(d).getByRole("button", { name: "Apply" }));
  await waitFor(() => expect(p.onEdit).toHaveBeenCalledWith([{
    kind: "workflow", name: workflow.name, before: raw,
    after: raw.replace("{}", "{get: { prompt: Gather }}"),
  }]));
});

it.each([false, true])("does not insert into a mapping whose inactive Jinja branch can already author that field or stage (first override: %s)", (firstOverride) => {
  const p = props();
  const raw = "stages:\n  finish: {prompt: All done}\n" + (firstOverride ? "" : "  get:\n    prompt: Look\n") +
    "{% if extra %}\n" + (firstOverride ? "  get: {agent: alternate}\n" : "    agent: alternate\n") + "{% endif %}\n";
  const rangeEnd = firstOverride ? 2 : 4;
  p.sources.workflow = { ...workflow, text: raw };
  p.preview = {...p.preview!, renderedWorkflow: raw.slice(0, raw.indexOf("{%")), workflowLiteralLines: [[0,rangeEnd]]};
  render(<ProcessSchema {...p} />);
  expect(screen.queryByRole("button", { name: "Add workflow field" })).toBeNull();
});
