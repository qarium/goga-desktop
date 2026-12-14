// @vitest-environment jsdom
import React from "react";
import "./helpers/overview-browser-fixture";
import { ProjectFlatDocuments } from "../src/renderer/ProjectFlatDocuments";
import { RetainedViews } from "../src/renderer/RetainedViews";
import { createSettingsDocuments } from "../src/renderer/settings-documents";
import { t } from "../src/shared/i18n";
import {
  DOCUMENT_SAVE_CONFLICT_PREFIX,
  type ProjectWorkflow,
} from "../src/shared/project-documents";
import { webcrypto } from "node:crypto";
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import { EditorState } from "@codemirror/state";
import {
  DocumentHelp,
  type ProjectSource,
} from "../src/renderer/assistant/ProjectDocumentHelp";
import { ReaderHelp } from "../src/renderer/assistant/ReaderHelp";
import { PipelineAssistantHint } from "../src/renderer/assistant/PipelineAssistantHint";
import {
  OverviewTreeHelp,
  reviewTreeOperations,
} from "../src/renderer/assistant/OverviewTreeHelp";
import { treeEvidence } from "../src/renderer/assistant/document-context";
import type {
  AssistantSource,
  CaptureOptions,
} from "../src/renderer/assistant/compose";
import { readRequest, readWithSignal } from "../src/renderer/read-request";
let icon: CaptureOptions;
async function preparedSource(options: CaptureOptions, hasFragments = false, stockContext = false) {
  const source = await options.prepare({ hasFragments, stockContext });
  if (!source) throw Error("Expected a prepared assistant source.");
  return source;
}
const readCatalog = vi.hoisted(() =>
  vi.fn<(...args: unknown[]) => Promise<ProjectWorkflow[]>>().mockResolvedValue([]),
);
const overviewDirty = vi.hoisted(() => vi.fn(() => false));
const capture = vi.fn(async (v: CaptureOptions) => {
  icon = v;
  return true;
});
vi.mock("../src/renderer/assistant/AssistantContext", () => ({
  AssistantIcon: (p: CaptureOptions) => {
    icon = p;
    return (
      <button className={p.className} disabled={p.disabled} onClick={() => void capture(p)}>
        {p.label}
      </button>
    );
  },
  useAssistant: () => ({ capture, overviewDirty }),
}));
vi.mock("../src/renderer/read-request", () => ({
  readRequest: vi.fn(),
  readWithSignal: vi.fn(),
  useReadScope: () => readCatalog,
}));
beforeEach(() => vi.stubGlobal("crypto", webcrypto));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});
it.each(["catalog", { filename: "development.yml" }] as const)("marks the %j hint with a decorative light bulb before the title", (hint) => {
  render(<PipelineAssistantHint hint={hint} />);
  const name = hint === "catalog" ? t("assistantPlaces.pipelineCatalogTitle") : hint.filename;
  const heading = screen.getByRole("heading", { name, level: 3 });
  const bulb = within(heading).getByText("💡");
  expect(bulb.getAttribute("aria-hidden")).toBe("true");
  expect(heading.firstElementChild).toBe(bulb);
  expect(within(heading).queryByRole("button")).toBeNull();
});
const path = ".goga/workflows/main.yml",
  src: ProjectSource = {
    scope: "project",
    projectId: "p",
    target: { kind: "workflow", name: "main" },
  };
const get = async (hasFragments = false) =>
  (await icon.prepare({ hasFragments })) as AssistantSource;
function documentFixture(text = "stages: []", created = false) {
  const document = {
    text,
    exists: !created,
    relativePath: path,
    version: created ? "missing" : "a".repeat(64),
  };
  const draft = { text, document, memoryOnly: created, busy: false };
  const store = {
    get: () => draft,
    editorIdentity: () => 111,
    edit: vi.fn(),
    workflowState: () => ({ drafts: [] }),
  };
  let state = EditorState.create({ doc: text });
  const props = {
    source: src,
    path,
    store: store as any,
    editor: () => ({ state }) as any,
    ready: true,
  };
  vi.mocked(readRequest).mockResolvedValue(document as any);
  return {
    props,
    draft,
    store,
    document,
    select: () => {
      state = state.update({ selection: { anchor: 0, head: 6 } }).state;
    },
  };
}
it("routes real editor state into the same batch, never applies selections as whole documents", async () => {
  const f = documentFixture();
  render(<DocumentHelp {...f.props} />);
  expect((await get()).intent).toBe("project.document");
  expect((await get(true)).fragments?.[0]?.text).toBe("stages: []");
  f.select();
  const r = await get();
  expect(r.fragments?.[0]?.text).toBe("stages");
  expect(r.applyDraft).toBeUndefined();
});
it("marks a pipeline editor as a file source even with a selected fragment or a large buffer", async () => {
  const f = documentFixture("#" + "x".repeat(16_000));
  const pipelinePath = ".goga/pipelines/main.yml";
  f.document.relativePath = pipelinePath;
  render(<DocumentHelp {...f.props}
    source={{ ...src, target: { kind: "pipeline", name: "main" } }} path={pipelinePath} />);
  const expected = { kind: "pipeline-file", path: pipelinePath };
  expect(await get()).toMatchObject({ nativeSource: expected });
  f.select();
  expect(await get()).toMatchObject({ intent: "editor.fragments", nativeSource: expected });
});

it("keeps the Project file pathname separate from explicitly selected OpenCode fragments", async () => {
  const f = documentFixture();
  render(<DocumentHelp {...f.props} />);
  const nativeSource = { kind: "workspace-file", path };
  const captureStock = () => preparedSource(icon, true, true);
  const withoutSelection = await captureStock();
  expect(withoutSelection).toMatchObject({ nativeSource, text: "" });
  expect(withoutSelection.fragments).toBeUndefined();
  expect(withoutSelection.shareFragments).toBeUndefined();
  f.select();
  expect(await captureStock()).toMatchObject({ nativeSource, shareFragments: true,
    fragments: [{ text: "stages", kind: "fragment" }] });
});

it("prepares a named new document in memory only and never clobbers a stale disk or a changed draft", async () => {
  const f = documentFixture("stages: []", true),
    auto = vi.fn();
  const view = render(<DocumentHelp {...f.props} auto={auto} />);
  expect(capture).toHaveBeenCalledOnce();
  expect(auto).toHaveBeenCalledOnce();
  const r = await get();
  expect(r.intent).toBe("project.document.create");
  vi.mocked(readRequest).mockResolvedValueOnce({
    ...f.document,
    exists: true,
    version: "another",
  } as any);
  expect(await r.applyDraft?.("new")).toBe(false);
  f.draft.text = "human edit";
  expect(await r.applyDraft?.("new")).toBe(false);
  expect(f.store.edit).not.toHaveBeenCalled();
  f.draft.text = "stages: []";
  expect(await r.applyDraft?.("new")).toBe(true);
  expect(f.store.edit).toHaveBeenCalledExactlyOnceWith(src, "new");
  expect(await r.applyDraft?.("again")).toBe(false);
  const other = await get();
  view.unmount();
  expect(await other.applyDraft?.("later")).toBe(false);
});
it("cannot apply a redacted document or disclose environment values", async () => {
  const f = documentFixture("env:\n  CUSTOMER: private-details");
  render(<DocumentHelp {...f.props} />);
  const r = await get();
  expect(r.text).not.toContain("private-details");
  expect(r.applyDraft).toBeUndefined();
});
it("only reveals verified reader hits and expires them upon context change", async () => {
  const reveal = vi.fn(() => true),
    props = {
      kind: "usages" as const,
      owner: "p",
      enabled: true,
      current: "one",
      className: "quiet",
      paths: ["one.md"],
      reveal,
    };
  vi.mocked(readWithSignal).mockResolvedValue({
    path: "one.md",
    text: "other\nworker starts",
    exists: true,
  } as any);
  const v = render(<ReaderHelp {...props} />);
  const r = await get();
  expect(readWithSignal).not.toHaveBeenCalled();
  expect(r.reveal?.(".goga/usages/one.md:2")).toBe(false);
  const hits = await r.lookup?.("worker");
  expect(hits?.[0]?.text).toBe("worker starts");
  expect(r.reveal?.(hits![0].title)).toBe(true);
  expect(reveal).toHaveBeenCalledWith(".goga/usages/one.md");
  expect(r.reveal?.("../k")).toBe(false);
  v.rerender(<ReaderHelp {...props} owner="q" />);
  expect(r.reveal?.(hits![0].title)).toBe(false);
  await expect(r.lookup?.("next")).rejects.toThrow();
});
it("file operations are explicit, single-file plans within the disclosed directory; no overwrite or recursive removal", () => {
  const data = treeEvidence(
    "src",
    ["src/a"],
    [
      { path: "src/a", kind: "file" },
      { path: "src/sub", kind: "directory" },
      { path: "src/b", kind: "file" },
    ],
  );
  const move = { kind: "move", path: "src/a", destination: "src/sub/b" };
  expect(reviewTreeOperations([move], data)).toEqual([move]);
  for (const ops of [
    [{ ...move, destination: "src/b" }],
    [{ ...move, destination: "other/x" }],
    [{ kind: "delete", path: "src/sub" }],
    [{ kind: "delete", path: "../a" }],
  ])
    expect(reviewTreeOperations(ops, data)).toBeUndefined();
});
it("rebinds a stored proposal only on its exact open document and disk baseline, even after a remount", async () => {
  const { canRebindDraft, rebindDraft } =
    await import("../src/renderer/assistant/draft-rebind");
  const f = documentFixture(),
    v = render(<DocumentHelp {...f.props} />),
    r = await get(),
    ref = r.draftRef!;
  expect(ref.digest).toMatch(/^[0-9a-f]{64}$/);
  expect(canRebindDraft("neighbor", ref)).toBe(false);
  v.unmount();
  expect(canRebindDraft("p", ref)).toBe(false);
  const next = documentFixture();
  render(<DocumentHelp {...next.props} />);
  expect(canRebindDraft("p", ref)).toBe(true);
  expect(await rebindDraft("neighbor", ref, "new")).toBe(false);
  vi.mocked(readRequest).mockResolvedValueOnce({
    ...next.document,
    version: "b".repeat(64),
  } as any);
  expect(await rebindDraft("p", ref, "new")).toBe(false);
  expect(next.store.edit).not.toHaveBeenCalled();
  next.draft.text = "different draft";
  expect(await rebindDraft("p", ref, "new")).toBe(false);
  next.draft.text = "stages: []";
  expect(await rebindDraft("p", ref, "new")).toBe(true);
  expect(next.store.edit).toHaveBeenCalledExactlyOnceWith(src, "new");
});
it("derives references for a new empty profile from the actual same-owner workflow, including its macro", async () => {
  const f = documentFixture("", true);
  const p = {
    ...f.props,
    path: ".goga/profiles/new.yml",
    source: {
      scope: "project" as const,
      projectId: "p",
      target: { kind: "profile" as const, name: "new" },
    },
    store: {
      ...f.store,
      get: (source: any) =>
        source.target.kind === "profile"
          ? f.draft
          : { text: "", document: undefined },
      workflowState: () => ({ drafts: [] }),
    } as any,
  };
  render(<DocumentHelp {...p} />);
  const r = await get();
  vi.mocked(readRequest)
    .mockResolvedValueOnce([
      { name: "develop", path: ".goga/workflows/develop.yml", editable: true },
    ] as any)
    .mockResolvedValueOnce({
      exists: true,
      relativePath: ".goga/workflows/develop.yml",
      text: "{% macro agent_config(data) %}\n{% if data.agent %}\n{% endmacro %}\n{{ agent_config(stages.build) }}\nenv:\n  TEAM: {{ private }}",
    } as any);
  const hits = await r.lookup?.("Which stage agent?");
  expect(JSON.stringify(hits)).toContain("agent_config(stages.build)");
  expect(JSON.stringify(hits)).toContain("if data.agent");
  expect(JSON.stringify(hits)).not.toContain("private");
});
it("never prepares file operations in search mode; a reviewed move still needs an explicit, fresh local confirmation", async () => {
  const dirty = { text: "saved", document: { text: "saved" } },
    prepare = vi.fn(async () => ({
      token: "one",
      kind: "rename",
      paths: ["src/a"],
      destination: "src/sub/a",
    })),
    execute = vi.fn(async () => ({
      status: "done",
      completedPaths: ["src/a"],
    }));
  const store = {
    sessionScope: () => "p",
    getSnapshot: () => ({ files: { "src/a": dirty } }),
    applyFileAction: vi.fn(),
  };
  const props = {
    owner: "p" as const,
    store: store as any,
    api: {
      prepareOverviewFileAction: prepare,
      executeOverviewFileAction: execute,
    } as any,
    directory: "src",
    selected: ["src/a"],
    enabled: true,
    entries: () => ({
      rows: [
        { path: "src/a", name: "a", kind: "file" as const },
        { path: "src/sub", name: "sub", kind: "directory" as const },
      ],
      partial: true,
    }),
    openFile: vi.fn(),
    changed: vi.fn(),
  };
  render(<OverviewTreeHelp {...props} />);
  const search = await get();
  expect(search.kind).toBe("tree-search");
  expect(search.reviewPlan).toBeUndefined();
  const plan = search.alternative!.select();
  expect(plan.kind).toBe("tree-plan");
  expect(prepare).not.toHaveBeenCalled();
  const ops = [{ kind: "move", path: "src/a", destination: "src/sub/a" }];
  await act(async () => {
    expect(plan.reviewPlan?.(ops)).toBe(true);
  });
  expect(prepare).toHaveBeenCalledExactlyOnceWith("p", {
    kind: "rename",
    fileOnly: true,
    path: "src/a",
    destination: "src/sub/a",
  });
  expect(execute).not.toHaveBeenCalled();
  const confirm = screen.getByRole("button", {
    name: /Выполнить перечисленные|Apply the listed/i,
    hidden: true,
  });
  dirty.text = "another editor";
  fireEvent.click(confirm);
  await waitFor(() =>
    expect(screen.queryByRole("status", { hidden: true })).not.toBeNull(),
  );
  expect(execute).not.toHaveBeenCalled();
});

const catalogProject = { id: "p", name: "Example", path: "/synthetic/project" };
const catalogTopic = {
  projectId: "p",
  year: "2026",
  topic: "example",
  branch: "feature/example",
  contextId: "topic-context",
  revision: "7",
};

it.each(["pipeline", "workflow"] as const)(
  "opens the %s Assistant from the right toolbar without a named draft, and writes only at approval",
  async (kind) => {
    const filepath = `.goga/${kind}s/demo.yml`;
    const save = vi.fn(async (_: unknown, _target: unknown, text: string) => ({
      text,
      exists: true,
      relativePath: filepath,
      version: "saved",
    }));
    vi.stubGlobal("goga", { assistant: {}, saveProjectDocument: save });
    const store = createSettingsDocuments();
    render(<ProjectFlatDocuments kind={kind} project={catalogProject} owner={catalogTopic} store={store} />);
    const refresh = await screen.findByRole("button", { name: t("project.refresh") });
    const toolbarButtons = within(refresh.parentElement!).getAllByRole("button");
    expect(toolbarButtons).toHaveLength(2);
    expect(toolbarButtons[1]).toBe(refresh);
    fireEvent.click(toolbarButtons[0]);
    expect(capture).toHaveBeenCalledTimes(1);
    expect(capture.mock.calls[0][0].owner).toEqual(catalogTopic);
    const source = await preparedSource(capture.mock.calls[0][0]);
    expect(source.title).toBe(`.goga/${kind}s/`);
    expect(source.intent).toBe(`project.document.catalog.${kind}`);
    if (kind === "pipeline") expect(source).toMatchObject({ nativeSource: { kind: "pipeline-catalog" } });
    else expect(source).not.toHaveProperty("nativeSource");
    expect(screen.queryByRole("button", { name: t("project.createDraft") })).toBeNull();
    expect(store[kind === "pipeline" ? "pipelineState" : "workflowState"](catalogTopic).drafts).toEqual([]);
    expect(save).not.toHaveBeenCalled();
    const body = "stages: []\n";
    await act(async () => {
      expect(await source.applyDraft?.(body, "demo")).toBe(true);
    });
    expect(save).toHaveBeenCalledExactlyOnceWith(catalogTopic, { kind, name: "demo" }, body, "missing");
    expect((await screen.findByRole("button", { name: t("project.file2", { path: filepath }) })).getAttribute("aria-pressed")).toBe("true");
    expect(store.get({ scope: "project", projectId: "p", context: catalogTopic, target: { kind, name: "demo" } }).document?.text).toBe(body);
  },
);

it("does not apply a catalog proposal to another scope or an existing local editor", async () => {
  const save = vi.fn();
  vi.stubGlobal("goga", { assistant: {}, saveProjectDocument: save });
  const store = createSettingsDocuments();
  const view = render(<ProjectFlatDocuments kind="pipeline" project={catalogProject} store={store}/>);
  const refresh = await screen.findByRole("button", { name: t("project.refresh") });
  fireEvent.click(within(refresh.parentElement!).getAllByRole("button")[0]);
  const source = await preparedSource(capture.mock.calls[0][0]);
  act(() => store.createPipeline("p", "demo", []));
  await expect(source.applyDraft?.("stages: []\n", "demo")).rejects.toThrow(t("workspace.nameInUse.pipeline"));
  overviewDirty.mockReturnValueOnce(true);
  await expect(source.applyDraft?.("stages: []\n", "overview")).rejects.toThrow(t("workspace.theNameIsAlreadyInUseByAnOpenFile"));
  expect(overviewDirty).toHaveBeenLastCalledWith("p", ".goga/pipelines/overview.yml");
  view.rerender(<ProjectFlatDocuments kind="pipeline" project={catalogProject} owner={catalogTopic} store={store}/>);
  await expect(source.applyDraft?.("stages: []\n", "other")).rejects.toThrow(t("assistantPlaces.scopeError"));
  expect(save).not.toHaveBeenCalled();
});

it("keeps a catalog proposal usable when the user visits another tab and returns", async () => {
  const save = vi.fn(async (_: unknown, _target: unknown, text: string) => ({
    text,
    exists: true,
    relativePath: ".goga/workflows/demo.yml",
    version: "saved",
  }));
  vi.stubGlobal("goga", { assistant: {}, saveProjectDocument: save });
  const store = createSettingsDocuments();
  const content = (tab: "catalog" | "other") => (
    <RetainedViews activeKey={tab}>
      {tab === "catalog" ? (
        <ProjectFlatDocuments kind="workflow" project={catalogProject} store={store} />
      ) : <p>Another section in the project</p>}
    </RetainedViews>
  );
  const view = render(content("catalog"));
  fireEvent.click(await screen.findByRole("button", { name: t("assistantPlaces.create") }));
  const source = await preparedSource(capture.mock.calls[0][0]);
  view.rerender(content("other"));
  view.rerender(content("catalog"));
  await act(async () => expect(await source.applyDraft?.("stages: []\n", "demo")).toBe(true));
  expect(save).toHaveBeenCalledExactlyOnceWith(
    "p", { kind: "workflow", name: "demo" }, "stages: []\n", "missing",
  );
});

it("reserves the proposed name during save and leaves the Assistant free to choose a new name after a disk conflict", async () => {
  const body = "stages: []\n";
  let rejectConflict!: (reason: Error) => void;
  const pending = new Promise<never>((_resolve, reject) => { rejectConflict = reject; });
  const save = vi.fn(async (_: unknown, target: { name: string }, text: string) => ({
    text,
    exists: true,
    relativePath: `.goga/pipelines/${target.name}.yml`,
    version: "saved",
  })).mockImplementationOnce(() => pending);
  vi.stubGlobal("goga", { assistant: {}, saveProjectDocument: save });
  const store = createSettingsDocuments();
  render(<ProjectFlatDocuments kind="pipeline" project={catalogProject} store={store} />);
  const refresh = await screen.findByRole("button", { name: t("project.refresh") });
  fireEvent.click(within(refresh.parentElement!).getAllByRole("button")[0]);
  const source = await preparedSource(capture.mock.calls[0][0]);
  await act(async () => {
    const approval = source.applyDraft?.(body, "demo");
    expect(store.writeActivity()).toBe("project-save");
    expect(store.pipelineState("p").selected).toBe("");
    expect(() => store.createPipeline("p", "DEMO", [])).toThrow(t("workspace.nameInUse.pipeline"));
    rejectConflict(Error(DOCUMENT_SAVE_CONFLICT_PREFIX + "Fixture conflict"));
    await expect(approval).rejects.toThrow(t("workspace.nameInUse.pipeline"));
  });
  expect(store.writeActivity()).toBe("idle");
  expect(store.pipelineState("p").drafts).toEqual([]);
  await act(async () => expect(await source.applyDraft?.(body, "next")).toBe(true));
  await act(async () => expect(await source.applyDraft?.(body, "another")).toBe(true));
  expect(save.mock.calls).toEqual([
    ["p", { kind: "pipeline", name: "demo" }, body, "missing"],
    ["p", { kind: "pipeline", name: "next" }, body, "missing"],
    ["p", { kind: "pipeline", name: "another" }, body, "missing"],
  ]);
});

it("refreshes only the scoped catalog without dropping the selected editor or issuing a duplicate read", async () => {
  vi.stubGlobal("goga", { assistant: {} });
  const store = createSettingsDocuments();
  store.createWorkflow(catalogTopic, "manual", []);
  const draft = {
    scope: "project" as const,
    context: catalogTopic,
    projectId: "p",
    target: { kind: "workflow" as const, name: "manual" },
  };
  store.edit(draft, "local workflow edit");
  let settle!: (items: ProjectWorkflow[]) => void;
  const next = new Promise<ProjectWorkflow[]>((resolve) => { settle = resolve; });
  readCatalog.mockResolvedValueOnce([]).mockImplementationOnce(() => next);
  render(<ProjectFlatDocuments kind="workflow" project={catalogProject} owner={catalogTopic} store={store} />);
  const refresh = await screen.findByRole<HTMLButtonElement>("button", { name: t("project.refresh") });
  await waitFor(() => expect(refresh.disabled).toBe(false));
  expect(within(refresh.parentElement!).getAllByRole("button")).toHaveLength(2);
  fireEvent.click(refresh);
  expect(refresh.disabled).toBe(true);
  fireEvent.click(refresh);
  expect(readCatalog.mock.calls).toEqual([
    ["listProjectWorkflows", catalogTopic],
    ["listProjectWorkflows", catalogTopic],
  ]);
  expect(store.get(draft).text).toBe("local workflow edit");
  await act(async () => settle([{ name: "outside", path: ".goga/workflows/outside.yml", editable: true }]));
  expect(await screen.findByRole("button", { name: t("project.file2", { path: ".goga/workflows/outside.yml" }) })).toBeTruthy();
  expect(screen.getByRole("button", { name: t("project.file2", { path: ".goga/workflows/manual.yml" }) }).getAttribute("aria-pressed")).toBe("true");
  expect(store.get(draft).text).toBe("local workflow edit");
  expect(readRequest).not.toHaveBeenCalled();
});

it("reviews a proposal against a changed scoped draft and disk without writing; a restored proposal never invents a base", async () => {
  const { DraftConflictReview } =
    await import("../src/renderer/assistant/DraftConflictReview");
  const f = documentFixture("stages: old");
  const view = render(<DocumentHelp {...f.props} />);
  const source = await get();
  const ref = source.draftRef!;
  f.draft.text = "stages: human";
  vi.mocked(readRequest).mockResolvedValue({
    ...f.document,
    text: "stages: agent\nenv:\n  CUSTOMER: hidden-private",
    version: "b".repeat(64),
  } as any);
  const proposal = "stages: proposed";
  view.rerender(
    <>
      <DocumentHelp {...f.props} />
      <DraftConflictReview
        owner="p"
        draftRef={ref}
        proposal={proposal}
        base={source.text}
      />
    </>,
  );
  expect(await screen.findByText(/stages: human/)).toBeTruthy();
  expect(screen.getByText(/stages: proposed/)).toBeTruthy();
  expect(screen.getByText(/stages: old/)).toBeTruthy();
  expect(screen.getByText(/stages: agent/)).toBeTruthy();
  expect(screen.queryByText(/hidden-private/)).toBeNull();
  expect(f.store.edit).not.toHaveBeenCalled();
  view.rerender(
    <>
      <DocumentHelp {...f.props} />
      <DraftConflictReview owner="p" draftRef={ref} proposal={proposal} />
    </>,
  );
  expect(
    await screen.findByText(t("assistantPlaces.reviewMissingBase")),
  ).toBeTruthy();
  expect(screen.queryByText(/stages: old/)).toBeNull();
  view.rerender(
    <>
      <DocumentHelp {...f.props} />
      <DraftConflictReview owner="other" draftRef={ref} proposal={proposal} />
    </>,
  );
  expect(
    await screen.findByText(t("assistantPlaces.reviewMissingEditor")),
  ).toBeTruthy();
  expect(screen.queryByText(/stages: human/)).toBeNull();
});

it("uses workflow evidence to review one flag in a masked nonempty profile and inserts it only in the matching draft", async () => {
  const { ProfilePatchReview } =
    await import("../src/renderer/assistant/ProfilePatchReview");
  const text =
    "# keep CRLF\r\noptions:\r\n  parallel: false # personal\r\nenv:\r\n  CUSTOMER: private-customer\r\n";
  const f = documentFixture(text);
  const p = {
    ...f.props,
    path: ".goga/profiles/new.yml",
    source: {
      scope: "project" as const,
      projectId: "p",
      target: { kind: "profile" as const, name: "new" },
    },
    store: {
      ...f.store,
      get: (src: any) =>
        src.target.kind === "profile"
          ? f.draft
          : { text: "", document: undefined },
    } as any,
  };
  f.document.relativePath = p.path;
  const view = render(<DocumentHelp {...p} />);
  const r = await get();
  expect(r.applyDraft).toBeUndefined();
  expect(r.draftRef?.mode).toBe("profile-add");
  expect(r.text).not.toContain("private-customer");
  expect(r.text).not.toContain("parallel: false");
  vi.mocked(readRequest)
    .mockResolvedValueOnce([
      {
        name: "development",
        path: ".goga/workflows/development.yml",
        editable: true,
      },
    ] as any)
    .mockResolvedValueOnce({
      exists: true,
      relativePath: ".goga/workflows/development.yml",
      text: "name: Development\nstages:\n  build:\n    enabled: {{ profile.options.fast }}\n",
    } as any);
  const hits = await r.lookup!("options fast");
  expect(JSON.stringify(hits)).toContain("profile.options.fast");
  expect(JSON.stringify(hits)).not.toContain("private-customer");
  const patch = {
    op: "add-flag" as const,
    parent: ["options"],
    key: "fast",
    value: true,
  };
  view.rerender(
    <>
      <DocumentHelp {...p} />
      <ProfilePatchReview owner="p" draftRef={r.draftRef} patch={patch} />
    </>,
  );
  const accept = screen.getByRole("button", {
    name: t("assistantPlaces.profileFlagApply"),
  });
  const { applyProfileFlag, rebindDraft } =
    await import("../src/renderer/assistant/draft-rebind");
  expect(await rebindDraft("p", r.draftRef!, "overwrite")).toBe(false);
  expect(await applyProfileFlag("other", r.draftRef!, patch)).toBe(false);
  vi.mocked(readRequest).mockResolvedValueOnce({
    ...f.document,
    version: "b".repeat(64),
  } as any);
  expect(await applyProfileFlag("p", r.draftRef!, patch)).toBe(false);
  f.draft.text += "# newer local edit";
  expect(await applyProfileFlag("p", r.draftRef!, patch)).toBe(false);
  f.draft.text = text;
  expect(f.store.edit).not.toHaveBeenCalled();
  fireEvent.click(accept);
  await waitFor(() =>
    expect(f.store.edit).toHaveBeenCalledWith(
      p.source,
      text.replace("env:", "  fast: true\r\nenv:"),
    ),
  );
  expect(document.body.textContent).not.toContain("private-customer");
});

it("offers non-overlapping changes as one draft; for the same line requires a deliberate resolution and rechecks disk and buffer", async () => {
  const { DraftConflictReview } =
    await import("../src/renderer/assistant/DraftConflictReview");
  const f = documentFixture("first: before\r\nkeep: here\r\nlast: before\r\n");
  const ui = (ref: any, base: string, proposal: string) => (
    <>
      <DocumentHelp {...f.props} />
      <DraftConflictReview
        owner="p"
        draftRef={ref}
        base={base}
        proposal={proposal}
      />
    </>
  );
  const view = render(<DocumentHelp {...f.props} />),
    s = await get(),
    base = s.text;
  f.draft.text = base.replace("first: before", "first: user");
  let suggestion = base.replace("last: before", "last: agent");
  view.rerender(ui(s.draftRef, base, suggestion));
  const apply = await screen.findByRole("button", {
    name: t("assistantPlaces.mergeApply"),
  });
  expect(f.store.edit).not.toHaveBeenCalled();
  fireEvent.click(apply);
  await waitFor(() =>
    expect(f.store.edit).toHaveBeenCalledWith(
      src,
      "first: user\r\nkeep: here\r\nlast: agent\r\n",
    ),
  );
  f.store.edit.mockClear();
  suggestion = suggestion.replace("first: before", "first: agent");
  view.rerender(ui(s.draftRef, base, suggestion));
  const manual = await screen.findByRole("button", {
    name: t("assistantPlaces.mergeManual"),
  });
  const commit = screen.getByRole("button", {
    name: t("assistantPlaces.mergeApply"),
  }) as HTMLButtonElement;
  expect(commit.disabled).toBe(true);
  fireEvent.click(manual);
  const field = screen.getByRole("textbox", {
    name: t("assistantPlaces.mergeEntry"),
  });
  expect(field.hasAttribute("data-editor-surface")).toBe(true);
  fireEvent.change(field, { target: { value: "first: agreed\n" } });
  expect(f.store.edit).not.toHaveBeenCalled();
  vi.mocked(readRequest).mockResolvedValueOnce({
    ...f.document,
    version: "d".repeat(64),
  } as any);
  fireEvent.click(commit);
  await screen.findByText(t("assistantPlaces.mergeStale"));
  expect(f.store.edit).not.toHaveBeenCalled();
  fireEvent.click(
    screen.getByRole("button", { name: t("assistantPlaces.reviewRefresh") }),
  );
  const theirs = await screen.findByRole("button", {
    name: t("assistantPlaces.mergeTheirs"),
  });
  fireEvent.click(theirs);
  f.draft.text += "newer";
  fireEvent.click(
    screen.getByRole("button", { name: t("assistantPlaces.mergeApply") }),
  );
  await screen.findByText(t("assistantPlaces.mergeStale"));
  expect(f.store.edit).not.toHaveBeenCalled();
});

it("accepts an explicitly edited conflicting block only in memory; refuses missing, forged and masked proposal bases", async () => {
  const { reviewOpenDraft } =
    await import("../src/renderer/assistant/draft-rebind");
  const { DraftConflictReview } =
    await import("../src/renderer/assistant/DraftConflictReview");
  const base = "a: 1\nb: keep\nc: 3\n",
    suggestion = "a: 3\nb: keep\nc: 4\n",
    f = documentFixture(base);
  const view = render(<DocumentHelp {...f.props} />),
    initial = await get(),
    ref = initial.draftRef!;
  f.draft.text = base.replace("a: 1", "a: 2");
  const preview = await reviewOpenDraft("p", ref);
  expect(await preview!.prepareMerge!("other", suggestion)).toBeNull();
  expect(await preview!.prepareMerge!(base, "token: abcdef")).toBeNull();
  view.rerender(
    <>
      <DocumentHelp {...f.props} />
      <DraftConflictReview owner="p" draftRef={ref} proposal={suggestion} />
    </>,
  );
  await screen.findByText(t("assistantPlaces.reviewMissingBase"));
  expect(
    screen.queryByRole("button", { name: t("assistantPlaces.mergeApply") }),
  ).toBeNull();
  view.rerender(
    <>
      <DocumentHelp {...f.props} />
      <DraftConflictReview
        owner="p"
        draftRef={ref}
        proposal={suggestion}
        base={base}
      />
    </>,
  );
  fireEvent.click(
    await screen.findByRole("button", {
      name: t("assistantPlaces.mergeManual"),
    }),
  );
  fireEvent.change(
    screen.getByRole("textbox", { name: t("assistantPlaces.mergeEntry") }),
    { target: { value: "a: agreed\n" } },
  );
  fireEvent.click(
    screen.getByRole("button", { name: t("assistantPlaces.mergeApply") }),
  );
  await waitFor(() =>
    expect(f.store.edit).toHaveBeenCalledWith(
      src,
      "a: agreed\nb: keep\nc: 4\n",
    ),
  );
  // Changing files and then returning to the same path must not revive an old capability.
  const ticket = await preview!.prepareMerge!(base, suggestion);
  view.unmount();
  render(<DocumentHelp {...f.props} />);
  expect(await ticket!("updated")).toBe(false);
  f.draft.text += "env:\n  PRIVATE: hidden\n";
  expect((await reviewOpenDraft("p", ref))?.prepareMerge).toBeUndefined();
});
