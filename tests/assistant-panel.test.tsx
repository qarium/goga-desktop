// @vitest-environment jsdom
import React, { useState } from "react";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AssistantHeader,
  AssistantIcon,
  AssistantProvider,
} from "../src/renderer/assistant/AssistantContext";
import { ProcessesHelp } from "../src/renderer/assistant/ProcessesHelp";
import { ToolActivity } from "../src/renderer/assistant/ToolReceipt";
import { workspaceReplacePreview } from "../src/host/assistant/workspace-write";
import { AssistantArchives } from "../src/renderer/assistant/Archives";
import { scopeKey } from "../src/renderer/assistant/compose";
import { setLocale, t } from "../src/shared/i18n";
import { installHistoryWorker } from "./helpers/history-worker";
import "./helpers/overview-browser-fixture";
import { ProjectFlatDocuments } from "../src/renderer/ProjectFlatDocuments";
import { ProjectCatalogHelp } from "../src/renderer/assistant/ProjectCatalogHelp";
import { createSettingsDocuments } from "../src/renderer/settings-documents";
import type { ScopeRef } from "../src/shared/context";
import type {
  AssistantAPI,
  AssistantChat,
  AssistantConnection,
  AssistantPrompt,
  AssistantPermission,
  AssistantUserQuestion,
  AssistantTurnProgress,
} from "../src/shared/assistant";

// jsdom does not provide the native dialog top-layer methods.
if (!HTMLDialogElement.prototype.showModal) Object.assign(HTMLDialogElement.prototype, {
  showModal(this: HTMLDialogElement) { this.open = true; },
  close(this: HTMLDialogElement) { this.open = false; },
});

const owner = (p: string): Exclude<ScopeRef, string> => ({
  projectId: p,
  topic: "same",
  year: "2026",
  branch: "same",
  revision: "rev",
  contextId: "ctx-" + p,
});
function fixture() {
  const store = new Map<string, AssistantChat>();
  let finish: (s: string) => void = () => {};
  function chat(h: string) {
    if (!store.has(h)) store.set(h, { handle: h, generation: 0, messages: [] });
    return store.get(h)!;
  }
  const api: AssistantAPI = {
    importPrivateClaude: vi.fn(),
    listSavedArchives: vi.fn(),
    readSavedArchive: vi.fn(),
    clearSavedArchive: vi.fn(),
    archives: vi.fn(async () => []),
    readArchive: vi.fn(),
    clearArchive: vi.fn(),
    dismissCatalogProposal: vi.fn(),
    listConnections: vi.fn(async () =>
      ["first", "second"].map((id) => ({
        id,
        name: id,
        agent: "qwen" as const,
        model: "local",
        endpoint: "http://127.0.0.1",
        envKeys: [],
      })),
    ),
    open: vi.fn(async (scope, id) => structuredClone(chat(scopeKey(scope) + id))),
    saveComposer: vi.fn(async (h, g, c) => {
      if (chat(h).generation === g) chat(h).composer = c;
    }),
    send: vi.fn(async (h, g, c: AssistantPrompt) => {
      const reply = await new Promise<string>((r) => {
        finish = r;
      });
      if (chat(h).generation !== g) throw Error("cleared");
      chat(h).messages.push(
        { role: "user", text: c.question },
        { role: "assistant", text: reply },
      );
      return structuredClone(chat(h));
    }),
    clear: vi.fn(async (h, g) => {
      const c = chat(h);
      if (c.generation === g) {
        c.messages = [];
        c.generation++;
        c.composer = undefined;
        delete c.resetUndo;
      }
      return { ...c };
    }),
    beginReset: vi.fn(async (h, g, immediate?: true) => {
      const c = chat(h);
      if (c.generation !== g || !c.messages.length) throw Error("stale");
      if (!immediate) c.resetUndo = { token: "reset-" + g, expiresAt: Date.now() + 5000, previousMessages: c.messages };
      c.messages = [];
      c.generation++;
      return structuredClone(c);
    }),
    undoReset: vi.fn(async (h, g, token) => {
      const c = chat(h);
      if (c.generation !== g || !c.resetUndo || c.resetUndo.token !== token || c.resetUndo.expiresAt <= Date.now())
        throw Error("stale");
      c.messages = [...c.resetUndo.previousMessages, ...c.messages];
      delete c.resetUndo;
      return structuredClone(c);
    }),
    cancel: vi.fn(async () => {}),
    permissions: vi.fn(async () => []),
    decide: vi.fn(async () => {}),
    saveConnection: vi.fn(),
    checkConnection: vi.fn(),
    removeConnection: vi.fn(),
  };
  vi.stubGlobal("goga", { assistant: api });
  return { api, store, reply: (s: string) => finish(s) };
}
function View({
  opened = () => {},
  back = () => {},
  onSecondPrepared,
  dirty,
  workspaceDirty,
  onFileCreated,
}: {
  opened?: () => void;
  back?: () => void;
  onSecondPrepared?: () => Promise<void>;
  dirty?: (scope: ScopeRef, path: string) => boolean;
  workspaceDirty?: (scope: ScopeRef) => boolean;
  onFileCreated?: (scope: ScopeRef, path: string) => void;
}) {
  const [o, set] = useState("B");
  return (
    <AssistantProvider
      owner={owner(o)}
      label={o}
      screen="overview"
      dirty={dirty}
      workspaceDirty={workspaceDirty}
      onFileCreated={onFileCreated}
      settings={() => {}}
      navigate={(scope, admit) => {
        if (scope && typeof scope !== "string") {
          admit();
          set(scope.projectId);
        }
      }}
    >
      <AssistantHeader />
      <AssistantIcon
        owner={owner(o)}
        label="Prepare report 1"
        intent="errors.visible"
        prepare={() => ({ id: "one", title: "Report 1", text: "first report" })}
      />
      <AssistantIcon
        owner={owner(o)}
        label="Prepare report 2"
        intent="errors.visible"
        onPrepared={onSecondPrepared}
        prepare={() => ({
          id: "two",
          title: "Report 2",
          text: "second report",
        })}
      />
      <AssistantIcon owner={owner(o)} intent="project.catalog" pipelineHint="catalog"
        label="Prepare pipeline catalog"
        prepare={() => ({ title: "Pipeline catalog source", text: "Synthetic catalog" })} />
      <button onClick={() => set("A")}>Workspace A</button>
      <button onClick={() => set("B")}>Workspace B</button>
      <AssistantIcon
        owner={owner("A")}
        intent="topics.operation-error"
        label="Explain A"
        onPrepared={opened}
        prepare={() => ({
          id: "attempt-a",
          text: "A failure\nAPI_KEY=do-not-send",
          title: "sync A",
          returnToSource: back,
          suggestion: "Why did update fail?",
        })}
      />
      <AssistantIcon
        owner={owner(o)}
        intent="editor.fragments"
        label="Attach current"
        prepare={() => ({
          title: "file",
          text: "",
          fragments: [{ title: "file:1", text: "only-" + o }],
        })}
      />
    </AssistantProvider>
  );
}
function stubReducedMotion(enabled: boolean) {
  vi.stubGlobal("matchMedia", (media: string) => {
    const query = new window.EventTarget();
    return Object.assign(query, {
      media,
      matches: enabled && media === "(prefers-reduced-motion: reduce)",
      onchange: null,
      addListener: (listener: EventListener) =>
        query.addEventListener("change", listener),
      removeListener: (listener: EventListener) =>
        query.removeEventListener("change", listener),
    });
  });
}
beforeEach(() => {
  setLocale("en");
  // Test transcript behavior independently of the display animation and
  // jsdom's wall-clock frame scheduling. The pacing tests opt in below.
  stubReducedMotion(true);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});
const click = (label: string) =>
  fireEvent.click(screen.getByRole("button", { name: label }));

it("keeps connection actions in the header and shows the general context only outside a workspace", async () => {
  const { api } = fixture(), settings = vi.fn();
  const frame = (scope: ScopeRef | null, page: string) =>
    <AssistantProvider owner={scope} label="Fixture workspace label" screen={page}
      settings={settings} navigate={() => {}}><AssistantHeader /></AssistantProvider>;
  const ui = render(frame(null, "home"));
  click("Assistant");
  const dock = within(screen.getByRole("complementary", { name: "Assistant" }));
  const header = within(dock.getByRole("button", { name: "Close assistant" }).closest(".assistant-heading")!);
  const connection = header.getByRole("combobox", { name: "Connection" });
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(null, "first"));
  expect(header.getAllByRole("button").map(b => b.getAttribute("aria-label"))).toEqual([
    t("assistant.configure"), t("assistant.clear"), t("assistant.close"),
  ]);
  expect(header.queryByText("Assistant")).toBeNull();
  expect(dock.getByText("General chat")).toBeTruthy();
  fireEvent.change(connection, { target: { value: "second" } });
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(null, "second"));
  for (const [scope, page] of [["primary", "overview"], [owner("a"), "project"], [null, "settings"]] as const) {
    ui.rerender(frame(scope, page));
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(scope, "second"));
    expect(!!dock.queryByText("General chat")).toBe(scope === null);
    expect(dock.queryByText("Fixture workspace label")).toBeNull();
  }
  fireEvent.click(header.getByRole("button", { name: t("assistant.configure") }));
  expect(settings).toHaveBeenCalledTimes(1);
  expect(api.clear).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

const pipelineHintTitle = "How can I help with pipelines?";
const connectionFrame = (scope: ScopeRef | null) =>
  <AssistantProvider owner={scope} label="Workspace" screen="project" settings={() => {}} navigate={() => {}}>
    <AssistantHeader />
  </AssistantProvider>;
const connectionPicker = () => screen.getByRole("combobox", { name: "Connection" }) as HTMLSelectElement;

it("restores the connection of each general, project and topic chat, including on a fresh mount", async () => {
  const { api, store } = fixture();
  const a = owner("p"), b = { ...a, contextId: "different", year: "2025" };
  const scopes = [null, "p", "q", a, b] as const;
  const choices = ["first", "second", "first", "second", "first"];
  const ui = render(connectionFrame(null));
  click("Assistant");
  for (const [i, scope] of scopes.entries()) {
    ui.rerender(connectionFrame(scope));
    await waitFor(() => expect(vi.mocked(api.open).mock.lastCall?.[0]).toEqual(scope));
    fireEvent.change(connectionPicker(), { target: { value: choices[i] } });
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(scope, choices[i]));
    const handle = scopeKey(scope) + choices[i];
    store.get(handle)!.messages.push({ role: "user", text: "history " + i });
  }
  vi.mocked(api.open).mockClear();
  for (const i of [3, 4, 3, 2, 1, 0]) {
    ui.rerender(connectionFrame(scopes[i]));
    expect(await screen.findByText("history " + i)).toBeTruthy();
    expect(connectionPicker().value).toBe(choices[i]);
  }
  expect(vi.mocked(api.open).mock.calls).toEqual([3, 4, 3, 2, 1, 0].map(i => [scopes[i], choices[i]]));
  ui.unmount();
  const current = { ...a, revision: "refreshed" };
  vi.mocked(api.open).mockClear();
  render(connectionFrame(current));
  click("Assistant");
  expect(await screen.findByText("history 3")).toBeTruthy();
  expect(vi.mocked(api.open).mock.calls).toEqual([[current, "second"]]);
  expect(api.send).not.toHaveBeenCalled();
});

it("resolves a delayed connection list for the current workspace and survives missing connections", async () => {
  const { api } = fixture(), list = vi.mocked(api.listConnections);
  const rows = await api.listConnections();
  const seed = render(connectionFrame("p"));
  click("Assistant");
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith("p", "first"));
  fireEvent.change(connectionPicker(), { target: { value: "second" } });
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith("p", "second"));
  seed.unmount();
  vi.mocked(api.open).mockClear();
  let release!: () => void;
  list.mockImplementationOnce(() => new Promise(resolve => { release = () => resolve(rows); }));
  const ui = render(connectionFrame("q"));
  click("Assistant");
  ui.rerender(connectionFrame("p"));
  await act(async () => release());
  expect(vi.mocked(api.open).mock.calls).toEqual([["p", "second"]]);
  const refresh = () => window.dispatchEvent(new Event("goga-assistant-connections"));
  list.mockResolvedValueOnce([]);
  await act(async () => { refresh(); });
  expect(connectionPicker().value).toBe("");
  expect(api.open).toHaveBeenCalledTimes(1);
  await act(async () => { refresh(); });
  expect(connectionPicker().value).toBe("second");
  list.mockResolvedValue([rows[0]]);
  await act(async () => { refresh(); });
  expect(connectionPicker().value).toBe("first");
  expect(api.open).toHaveBeenLastCalledWith("p", "first");
  expect(api.send).not.toHaveBeenCalled();
});
const hintClear = (hint: HTMLElement) => within(hint).getByRole("button", { name: t("assistant.clear") });
async function openPipelineHint() {
  click("Prepare pipeline catalog");
  return screen.findByRole("region", { name: pipelineHintTitle });
}
async function ask(q: string) {
  fireEvent.change(
    screen.getByRole("textbox", { name: "Question for the assistant" }),
    { target: { value: q } },
  );
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Send" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  click("Send");
}
it("late popup captures its producer, never the current project; cancelling restores the same occurrence", async () => {
  const { api, reply } = fixture(),
    open = vi.fn(),
    back = vi.fn();
  render(<View opened={open} back={back} />);
  click("Explain A");
  await screen.findByRole("dialog");
  click("Cancel");
  expect(back).toHaveBeenCalledTimes(1);
  expect(api.send).not.toHaveBeenCalled();
  click("Explain A");
  await screen.findByRole("dialog");
  click("Go to workspace");
  await screen.findByText("sync A");
  await ask("explain");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const [handle, , prompt] = vi.mocked(api.send).mock.calls[0];
  expect(handle).toBe(scopeKey(owner("A")) + "first");
  expect(JSON.stringify(prompt)).not.toContain("do-not-send");
  await act(async () => reply("diagnosis A"));
  await screen.findByText("diagnosis A");
  click("Return to details");
  expect(back).toHaveBeenCalledTimes(2);
});
it("changing topic or account never attaches previous snippets or a late answer to the next chat", async () => {
  const { api, reply } = fixture();
  render(<View />);
  click("Attach current");
  await screen.findByText("file:1");
  await ask("only B");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  click("Workspace A");
  await waitFor(() => expect(screen.queryByText("file:1")).toBeNull());
  await act(async () => reply("secret from B"));
  expect(screen.queryByText("secret from B")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Connection" }), {
    target: { value: "second" },
  });
  await waitFor(() =>
    expect(api.open).toHaveBeenCalledWith(owner("A"), "second"),
  );
  expect(screen.queryByText("secret from B")).toBeNull();
});
const legacyToolFields = ["readWorkspace", "tools", "toolPaths"];

it.each([
  { scope: owner("A"), label: "Topic" },
  { scope: "demo", label: "Primary project" },
])("sends from $label without extra workspace UI or legacy tool grants", async ({ scope, label }) => {
  const { api, reply } = fixture();
  render(
    <AssistantProvider
      owner={scope}
      label={label}
      screen="overview"
      settings={() => {}}
      navigate={(_owner, _admit, decline) => decline()}
    >
      <AssistantHeader />
    </AssistantProvider>,
  );
  click("Assistant");
  const send = await screen.findByRole("button", { name: "Send" });
  expect(send.getAttribute("aria-describedby")).toBeNull();
  expect(screen.queryByText("File and Git tools")).toBeNull();
  expect(screen.queryByText("Allow reading workspace files")).toBeNull();
  expect(screen.queryByText("Request tools for this question")).toBeNull();
  expect(screen.queryByText(/Allowed project-relative files/)).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
  await ask("find configs");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const [handle, , prompt] = vi.mocked(api.send).mock.calls[0];
  expect(handle).toBe(scopeKey(scope) + "first");
  for (const field of legacyToolFields) expect(prompt).not.toHaveProperty(field);
  await act(async () => reply("found"));
});

it("does not expose automatic workspace reads in a general conversation", async () => {
  const { api, reply } = fixture();
  render(
    <AssistantProvider
      owner={null}
      label="Home"
      screen="home"
      settings={() => {}}
      navigate={(_scope, _admit, decline) => decline()}
    >
      <AssistantHeader />
    </AssistantProvider>,
  );
  click("Assistant");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(null, "first"));
  expect(screen.getByRole("button", { name: "Send" }).getAttribute("aria-describedby")).toBeNull();
  await ask("general question");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const [handle, , prompt] = vi.mocked(api.send).mock.calls[0];
  expect(handle).toBe(scopeKey(null) + "first");
  for (const field of legacyToolFields) expect(prompt).not.toHaveProperty(field);
  await act(async () => reply("answer"));
});

const switchConnection = (connection: string) =>
  fireEvent.change(screen.getByRole("combobox", { name: "Connection" }), {
    target: { value: connection },
  });

it("keeps the slash menu closed for bundled-only chats and shows matching user skills even with a goga- name", async () => {
  const { desktopSkillSlashIds, listSkillSlashCommands } = await import("../src/shared/assistant-skill-command");
  const { api, store } = fixture();
  for (const [connection, external] of [
    ["first", []],
    ["second", [{ name: "user-notes", skillName: "goga-notes", folderName: "Team" }]],
  ] as const) {
    const handle = scopeKey(owner("B")) + connection;
    store.set(handle, { handle, generation: 0, messages: [], skillCommands: listSkillSlashCommands(desktopSkillSlashIds, external) });
  }
  render(<View />); click("Assistant");
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Question for the assistant" });
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("B"), "first"));
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value: "/" } });
  expect(screen.queryByRole("listbox", { name: "Skills in this chat" })).toBeNull();
  switchConnection("second");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("B"), "second"));
  fireEvent.focus(box); fireEvent.change(box, { target: { value: "/goga-" } });
  const options = within(await screen.findByRole("listbox", { name: "Skills in this chat" })).getAllByRole("option");
  expect(options).toHaveLength(1);
  expect(options[0].textContent).toContain("/goga-notes");
  expect(api.send).not.toHaveBeenCalled();
});

it("offers only the current chat’s skills and inserts a keyboard choice without sending it", async () => {
  const { api, store, reply } = fixture();
  for (const [connection, names] of [["first", ["one:review", "two:review"]], ["second", ["other"]]] as const) {
    const handle = scopeKey(owner("B")) + connection;
    store.set(handle, { handle, generation: 0, messages: [], skillCommands: names.map(name => ({ command: "/" + name, label: name })) });
  }
  render(<View />); click("Assistant");
  const box = await screen.findByRole<HTMLTextAreaElement>("textbox", { name: "Question for the assistant" });
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("B"), "first"));
  fireEvent.focus(box);
  fireEvent.change(box, { target: { value: "/rev" } });
  expect(within(await screen.findByRole("listbox", { name: "Skills in this chat" })).getAllByRole("option").map(o => o.textContent)).toEqual(["/one:review", "/two:review"]);
  fireEvent.keyDown(box, { key: "ArrowDown" });
  fireEvent.keyDown(box, { key: "Enter" });
  expect(box.value).toBe("/two:review ");
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.keyDown(box, { key: "Enter" }); await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  await act(async () => reply("complete"));
  switchConnection("second"); await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("B"), "second"));
  fireEvent.focus(box); fireEvent.change(box, { target: { value: "/" } });
  const menu = await screen.findByRole("listbox", { name: "Skills in this chat" });
  expect(within(menu).getAllByRole("option").map(o => o.textContent)).toEqual(["/other"]);
});

it.each(["switching connections", "closing", "stopping"])(
  "does not dispatch a prepared send after explicitly leaving its chat by %s",
  async (action) => {
    const { api } = fixture();
    render(<View />);
    click("Assistant");
    let save!: () => void;
    vi.mocked(api.saveComposer).mockImplementationOnce(
      () => new Promise<void>((resolve) => { save = resolve; }),
    );
    await ask("look inside B");
    expect(api.saveComposer).toHaveBeenCalledTimes(1);
    expect(api.send).not.toHaveBeenCalled();
    switch (action) {
      case "switching connections":
        switchConnection("second");
        break;
      case "closing":
        click("Close assistant");
        click("Assistant");
        break;
      case "stopping":
        click("Stop");
        break;
    }
    await act(async () => save());
    expect(api.send).not.toHaveBeenCalled();
  },
);

it.each(["switching connections", "closing", "stopping"])(
  "cancels the already-dispatched turn without exposing its late reply when %s",
  async (action) => {
    const { api, reply } = fixture();
    render(<View />);
    click("Assistant");
    await ask("read B");
    await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
    switch (action) {
      case "switching connections":
        switchConnection("second");
        break;
      case "closing":
        click("Close assistant");
        break;
      case "stopping":
        click("Stop");
        break;
    }
    expect(api.cancel).toHaveBeenCalledExactlyOnceWith(scopeKey(owner("B")) + "first", 0);
    await act(async () => reply("late B"));
    expect(screen.queryByText("late B")).toBeNull();
  },
);

function NavigationView({ destination }: { destination: ScopeRef }) {
  const [scope, setScope] = useState<ScopeRef>(() => owner("B"));
  return <AssistantProvider owner={scope} label="Navigation fixture" screen="overview"
    navigate={() => {}} settings={() => {}}>
    <AssistantHeader />
    <button type="button" onClick={() => setScope(destination)}>Visit workspace</button>
    <button type="button" onClick={() => setScope(owner("B"))}>Return to workspace</button>
  </AssistantProvider>;
}

const anotherTopic = { ...owner("B"), topic:"other", branch:"other", contextId:"ctx-B-other" };
const originalHandle = scopeKey(owner("B")) + "first";
describe("whole file snapshots in the attachment row", () => {
  const whole = { kind: "fragment", title: "docs/README.md:1–149 [0:6166] · whole file", text: "saved editor snapshot" };
  const range = (n: number) => ({kind:"fragment", title:`docs/README.md:${n}–${n} [8:12]`, text:"code"});
  it("opens an old sent file badge as metadata, not the file body", async () => {
    const {api,store}=fixture();
    store.set(originalHandle,{handle:originalHandle,generation:0,messages:[
      {role:"user",text:"Review README",attachments:[whole]}, {role:"assistant",text:"Reviewed"},
    ]});
    render(<View/>);
    click("Assistant");
    const sent=within((await screen.findByText("Review README")).closest("article")!);
    const label=t("assistant.contextPreview",{name:"docs/README.md"});
    fireEvent.click(sent.getByRole("button",{name:label}));
    const preview=sent.getByRole("region",{name:label});
    expect(preview.textContent).not.toContain(whole.text);
    expect(JSON.parse(preview.querySelector("pre")!.textContent!)).toMatchObject({
      path:"docs/README.md",capture:"editor-snapshot",suggestedSkills:[],
    });
    expect(sent.queryByRole("button",{name:t("assistant.remove",{name:"docs/README.md"})})).toBeNull();
    expect(api.send).not.toHaveBeenCalled();
  });
  it.each([0, 1, 2])("only offers bulk removal for multiple actual selections (count: %i)", async count => {
    const {api, store, reply} = fixture();
    const selections = Array.from({length:count}, (_,i)=>range(2+i));
    store.set(originalHandle,{handle:originalHandle,generation:0,messages:[],composer:{
      question:"Review these sources",intent:"editor.fragments",attachments:[whole,...selections],
    }});
    render(<View />);
    click("Assistant");
    await screen.findByDisplayValue("Review these sources");
    const bulk = screen.queryByRole("button",{name:t("assistant.removeAll")});
    if (count > 1) {
      expect(bulk).not.toBeNull();
      fireEvent.click(bulk!);
      expect(screen.queryByRole("button",{name:t("assistant.removeAll")})).toBeNull();
    } else expect(bulk).toBeNull();
    click("Send");
    await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
    // UI labels must not transform the snapshot into a disk read or change its contents.
    expect(vi.mocked(api.send).mock.calls[0][2].attachments).toEqual(count>1 ? [whole] : [whole,...selections]);
    await act(async()=>reply("ok"));
  });
});

it("dispatches the already-submitted turn in its original chat if navigation beats the draft save", async () => {
  const { api, store, reply } = fixture();
  api.progress = vi.fn(async () => ({ revision: 1, text: "Still working in B", tools: [] }));
  store.set(originalHandle, { handle: originalHandle, generation: 0,
    messages: [{ role: "assistant", text: "Existing history of B" }] });
  render(<NavigationView destination={owner("A")} />);
  click("Assistant");
  await screen.findByText("Existing history of B");
  let releaseDraft!: () => void;
  vi.mocked(api.saveComposer).mockImplementationOnce(() => new Promise(resolve => { releaseDraft = resolve; }));
  await ask("Start in B");
  expect(screen.getByRole("button", {name:"Stop"})).toBeTruthy();
  expect(api.send).not.toHaveBeenCalled();
  click("Visit workspace");
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
  expect(screen.queryByText("Existing history of B")).toBeNull();
  await act(async () => releaseDraft());
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(vi.mocked(api.send).mock.calls[0]).toEqual([originalHandle, 0,
    expect.objectContaining({question:"Start in B"}), expect.any(String)]);
  expect(screen.queryByText("Start in B")).toBeNull();
  click("Return to workspace");
  await screen.findByText("Existing history of B");
  expect(screen.getByText("Start in B")).toBeTruthy();
  expect(screen.getByRole("button", {name:"Stop"})).toBeTruthy();
  await screen.findByText("Still working in B");
  await act(async () => reply("Completed the original request"));
  await screen.findByText("Completed the original request");
  expect(screen.queryByRole("button", {name:"Resume queue"})).toBeNull();
  expect(screen.getByRole("button", {name:"Send"})).toBeTruthy();
  expect(api.send).toHaveBeenCalledOnce();
  expect(api.cancel).not.toHaveBeenCalled();
});

it.each([
  ["another project", owner("A"), true],
  ["another topic in the same project", anotherTopic, true],
  ["another project, return while thinking", owner("A"), false],
  ["another topic, return while thinking", anotherTopic, false],
] as const)("keeps the original turn running and isolated when visiting %s", async (_label, destination, settleAway) => {
  const { api, reply } = fixture();
  api.progress = vi.fn(async () => null);
  render(<NavigationView destination={destination} />);
  click("Assistant");
  const destinationConnection = settleAway ? "first" : "second";
  if (!settleAway) {
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("B"), "first"));
    click("Visit workspace");
    fireEvent.change(connectionPicker(), { target: { value: destinationConnection } });
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(destination, destinationConnection));
    click("Return to workspace");
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("B"), "first"));
  }
  await ask("Original workspace question");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  try {
    expect(screen.getByRole("button", { name:"Stop" })).toBeTruthy();
    click("Visit workspace");
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(destination, destinationConnection));
    expect(api.cancel).not.toHaveBeenCalled();
    expect(screen.queryByText("Original workspace question")).toBeNull();
    expect(screen.queryByRole("button", { name:"Stop" })).toBeNull();
    if (settleAway) {
      await act(async () => reply("Only the original workspace can see this"));
      expect(screen.queryByText("Only the original workspace can see this")).toBeNull();
    }
    click("Return to workspace");
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("B"), "first"));
    if (!settleAway) {
      await screen.findByRole("button", { name:"Stop" });
      expect(screen.getByText("Original workspace question")).toBeTruthy();
      await act(async () => reply("Only the original workspace can see this"));
    }
    await screen.findByText("Only the original workspace can see this");
    expect(api.cancel).not.toHaveBeenCalled();
    expect(vi.mocked(api.send).mock.calls.map(([h]) => h)).toEqual([originalHandle]);
  } finally {
    await act(async () => reply("Only the original workspace can see this"));
  }
});

it("does not lose the completed turn when reopening returns a pre-completion snapshot", async () => {
  const { api, reply, store } = fixture();
  render(<NavigationView destination={anotherTopic} />);
  click("Assistant");
  await ask("Original workspace question");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  click("Visit workspace");
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(anotherTopic, "first"));
  const old = structuredClone(store.get(originalHandle)!);
  let reopen!: (value: AssistantChat) => void;
  vi.mocked(api.open).mockImplementationOnce(() => new Promise(resolve => { reopen = resolve; }));
  click("Return to workspace");
  await waitFor(() => expect(reopen).toBeTypeOf("function"));
  await act(async () => reply("Completed while reopening"));
  await act(async () => reopen(old));
  await screen.findByText("Completed while reopening");
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(api.cancel).not.toHaveBeenCalled();
});

it("reloads a settled Stop receipt if navigation read a snapshot while the turn was still active", async () => {
  const { api, reply, store } = fixture();
  api.progress = vi.fn(async () => null);
  render(<NavigationView destination={owner("A")} />);
  click("Assistant");
  await ask("Original workspace question");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  click("Stop");
  click("Visit workspace");
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
  const prior = structuredClone(store.get(originalHandle)!);
  let openPrior!: (value: AssistantChat) => void;
  vi.mocked(api.open).mockImplementationOnce(() => new Promise(resolve => { openPrior = resolve; }));
  click("Return to workspace");
  await act(async () => reply("Stopped in the original workspace"));
  await act(async () => openPrior(prior));
  await screen.findByText("Stopped in the original workspace");
  expect(api.send).toHaveBeenCalledOnce();
  expect(api.cancel).toHaveBeenCalledOnce();
});

it("shows a conversation is loading on return, without carrying over the other project's history", async () => {
  const { api, store } = fixture();
  const original: AssistantChat = { handle: originalHandle, generation: 0,
    messages: [{ role: "assistant", text: "Saved original conversation" }] };
  const other = scopeKey(owner("A")) + "first";
  store.set(originalHandle, original);
  store.set(other, { handle: other, generation: 0,
    messages: [{ role: "assistant", text: "Only the other project's history" }] });
  render(<NavigationView destination={owner("A")} />);
  click("Assistant");
  await screen.findByText("Saved original conversation");
  click("Visit workspace");
  await screen.findByText("Only the other project's history");
  let finish!: (value: AssistantChat) => void;
  vi.mocked(api.open).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  click("Return to workspace");
  expect(screen.getByText("Loading conversation…")).toBeTruthy();
  expect(screen.queryByText("Only the other project's history")).toBeNull();
  const input = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(input, { target: { value: "Draft entered during loading" } });
  await act(async () => finish(structuredClone(original)));
  await screen.findByText("Saved original conversation");
  expect(screen.queryByText("Loading conversation…")).toBeNull();
  expect((input as HTMLTextAreaElement).value).toBe("Draft entered during loading");
  expect(api.send).not.toHaveBeenCalled();
});

it.each([false, true])("recovers a failed history load without closing Assistant (manual retry: %s)", async manual => {
  const { api, store } = fixture();
  store.set(originalHandle, { handle: originalHandle, generation: 0,
    messages: [{ role: "assistant", text: "Saved original conversation" }] });
  render(<NavigationView destination={owner("A")} />);
  click("Assistant");
  await screen.findByText("Saved original conversation");
  click("Visit workspace");
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
  const open = vi.mocked(api.open);
  open.mockRejectedValueOnce(Error("The saved conversation was temporarily unavailable."));
  if (manual) open.mockRejectedValueOnce(Error("The saved conversation was temporarily unavailable."));
  click("Return to workspace");
  if (manual) {
    const retry = await screen.findByRole("button", { name: "Retry loading" });
    expect(screen.getByRole("alert").textContent).toContain("Could not load this conversation.");
    expect(open.mock.calls.filter(([scope]) => scopeKey(scope) === scopeKey(owner("B")))).toHaveLength(3);
    fireEvent.change(screen.getByRole("textbox", { name: "Question for the assistant" }),
      { target: { value: "Keep this draft on retry" } });
    fireEvent.click(retry);
  }
  await screen.findByText("Saved original conversation");
  if (manual) {
    const input = screen.getByRole<HTMLTextAreaElement>("textbox", { name: "Question for the assistant" });
    expect(input.value).toBe("Keep this draft on retry");
  }
  expect(open.mock.calls.filter(([scope]) => scopeKey(scope) === scopeKey(owner("B"))))
    .toHaveLength(manual ? 4 : 3);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.clear).not.toHaveBeenCalled();
  expect(api.cancel).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

it("can replace a stalled history read and ignores its late result", async () => {
  const { api, store } = fixture();
  const saved: AssistantChat = { handle: originalHandle, generation: 0,
    messages: [{ role: "assistant", text: "Saved original conversation" }] };
  store.set(originalHandle, saved);
  render(<NavigationView destination={owner("A")} />);
  click("Assistant");
  await screen.findByText("Saved original conversation");
  click("Visit workspace");
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
  let completeOld!: (value: AssistantChat) => void;
  vi.mocked(api.open).mockImplementationOnce(() => new Promise(resolve => { completeOld = resolve; }));
  vi.useFakeTimers();
  try {
    click("Return to workspace");
    expect(screen.getByText("Loading conversation…")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Retry loading" })).toBeNull();
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    fireEvent.click(screen.getByRole("button", { name: "Retry loading" }));
    await act(async () => {});
    expect(screen.getByText("Saved original conversation")).toBeTruthy();
    await act(async () => completeOld({ ...saved, messages: [] }));
    expect(screen.getByText("Saved original conversation")).toBeTruthy();
    expect(api.send).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

const clarificationPrompt = "Which output should I prepare?";
const clarification = (
  overrides?: Partial<AssistantUserQuestion>,
): AssistantUserQuestion => ({
  id: "clarification-1",
  prompt: clarificationPrompt,
  mode: "single",
  options: [
    { id: "brief", label: "Brief" },
    {
      id: "full",
      label: "Full report",
      description: "<a href='https://example.test'>Details</a>",
    },
  ],
  allowCustom: true,
  ...overrides,
});
function questionFixture(initial: AssistantUserQuestion | null) {
  const { api, reply } = fixture();
  const pending = { value: initial };
  const poll = vi.fn<NonNullable<AssistantAPI["pendingQuestion"]>>(async () =>
    structuredClone(pending.value),
  );
  const answer = vi.fn<NonNullable<AssistantAPI["answerQuestion"]>>(
    async () => {
      pending.value = null;
    },
  );
  api.pendingQuestion = poll;
  api.answerQuestion = answer;
  return { api, answer, pending, poll, reply };
}
const questionHandle = scopeKey(owner("B")) + "first";
const answerButton = (card: HTMLElement) =>
  within(card).getByRole("button", { name: "Answer" });
async function openQuestion(prompt = clarificationPrompt) {
  render(<View />);
  click("Assistant");
  await ask("Prepare the output");
  return screen.findByRole("region", { name: prompt });
}

it("requires an explicit single choice and displays agent markup as inert text", async () => {
  const { api, answer, pending, poll, reply } =
    questionFixture(clarification());
  // Keep a poll that captured the previous question racing with its answer.
  let releasePoll!: (value: AssistantUserQuestion) => void;
  poll.mockImplementationOnce(async () => structuredClone(pending.value));
  poll.mockImplementationOnce(
    () =>
      new Promise((r) => {
        releasePoll = r;
      }),
  );
  const card = await openQuestion();
  expect(within(card).queryByRole("link")).toBeNull();
  expect(
    within(card).getByText("<a href='https://example.test'>Details</a>"),
  ).toBeTruthy();
  expect(answerButton(card)).toHaveProperty("disabled", true);
  fireEvent.click(within(card).getByRole("radio", { name: "Brief" }));
  const full = within(card).getByRole("radio", { name: /^Full report/ });
  fireEvent.click(full);
  expect(within(card).getByRole("radio", { name: "Brief" })).toHaveProperty(
    "checked",
    false,
  );
  expect(answer).not.toHaveBeenCalled();
  expect(api.decide).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
  await waitFor(() => expect(releasePoll).toBeTypeOf("function"));
  fireEvent.click(answerButton(card));
  expect(answer).toHaveBeenCalledExactlyOnceWith(
    questionHandle,
    0,
    "clarification-1",
    {
      action: "accept",
      optionIds: ["full"],
    },
  );
  await screen.findByText("Your answer: Full report");
  await act(async () => releasePoll(clarification()));
  expect(screen.queryByRole("button", { name: "Answer" })).toBeNull();
  await act(async () => reply("Report ready"));
  expect(await screen.findByText("Report ready")).toBeTruthy();
  expect(screen.queryByText("Your answer: Full report")).toBeNull();
});

it("keeps checked choices and a custom entry through polling independently of approvals", async () => {
  const { api, answer, poll, reply } = questionFixture(
    clarification({ mode: "multiple" }),
  );
  vi.mocked(api.permissions).mockRejectedValueOnce(
    Error("approval poll unavailable"),
  );
  const card = await openQuestion();
  const brief = within(card).getByRole("checkbox", { name: "Brief" });
  const full = within(card).getByRole("checkbox", { name: /^Full report/ });
  fireEvent.click(brief);
  fireEvent.click(full);
  expect(answerButton(card)).toHaveProperty("disabled", false);
  const input = within(card).getByRole("textbox", { name: "Add to your answer" });
  fireEvent.change(input, { target: { value: "  include totals  " } });
  await waitFor(() => expect(poll.mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(brief).toHaveProperty("checked", true);
  expect(full).toHaveProperty("checked", true);
  expect(input).toHaveProperty("value", "  include totals  ");
  fireEvent.click(answerButton(card));
  expect(answer).toHaveBeenCalledExactlyOnceWith(
    questionHandle,
    0,
    "clarification-1",
    {
      action: "accept",
      optionIds: ["brief", "full"],
      text: "include totals",
    },
  );
  await act(async () => reply("done"));
});

it.each([["Yes", "yes"], ["No", "no"]])(
  "submits %s directly as a binary choice, keeps Skip separate, and blocks duplicate submissions",
  async (label, id) => {
    installHistoryWorker();
    const { answer, reply } = questionFixture(clarification({
      mode: "binary",
      context: "**Process v2**\n\n[Unsafe](javascript:alert%281%29)",
      options: [],
    }));
    let confirm!: () => void;
    answer.mockImplementationOnce(() => new Promise<void>((resolve) => {
      confirm = resolve;
    }));
    const card = await openQuestion();
    const context = await within(card).findByText("Process v2", { selector: "strong" });
    const prompt = within(card).getByRole("heading", { name: clarificationPrompt });
    expect(context.compareDocumentPosition(prompt) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(within(card).queryByRole("link", { name: "Unsafe" })).toBeNull();
    expect(within(card).getByRole("textbox", { name: "Own answer" })).toBeTruthy();
    expect(answerButton(card)).toHaveProperty("disabled", true);
    const button = within(card).getByRole("button", { name: label });
    fireEvent.click(button);
    expect(within(card).getByRole("button", { name: "Skip" })).toHaveProperty("disabled", true);
    fireEvent.click(button);
    expect(answer).toHaveBeenCalledExactlyOnceWith(questionHandle, 0, "clarification-1", {
      action: "accept", optionIds: [id],
    });
    await act(async () => confirm());
    await screen.findByText("Your answer: " + label);
    await act(async () => reply("done"));
  },
);

it("clears a single choice only when typing meaningful custom text and retains a failed reply", async () => {
  const { answer, reply } = questionFixture(clarification());
  answer.mockRejectedValueOnce(Error("not sent"));
  const card = await openQuestion();
  const input = within(card).getByRole("textbox", { name: "Own answer" });
  const choice = within(card).getByRole("radio", { name: "Brief" });
  fireEvent.click(choice);
  fireEvent.focus(input);
  fireEvent.change(input, { target: { value: "  " } });
  expect(choice).toHaveProperty("checked", true);
  fireEvent.change(input, { target: { value: " My own output " } });
  expect(choice).toHaveProperty("checked", false);
  fireEvent.click(answerButton(card));
  await within(card).findByRole("alert");
  expect(input).toHaveProperty("value", " My own output ");
  expect(answer).toHaveBeenCalledExactlyOnceWith(questionHandle, 0, "clarification-1", {
    action: "accept", text: "My own output",
  });
  fireEvent.click(choice);
  expect(input).toHaveProperty("value", "");
  expect(choice).toHaveProperty("checked", true);
  await act(async () => reply("done"));
});

it("shows saved clarification context and replies without enabling the old question", async () => {
  installHistoryWorker();
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  store.set(h, {
    handle: h, generation: 0,
    messages: [
      { role: "user", text: "Please make a plan" },
      { role: "assistant", text: "Your plan is ready", questionExchanges: [
        { context: "**Proposed order**", prompt: "Is this what you wanted?", answer: "Yes" },
        { context: "Optional follow-up", prompt: "Include a diagram?" },
      ] },
    ],
  });
  render(<View />);
  const hint = await openPipelineHint();
  expect(await screen.findByText("Proposed order", { selector: "strong" })).toBeTruthy();
  expect(screen.getByText("Is this what you wanted?")).toBeTruthy();
  expect(screen.getByText("Your answer: Yes")).toBeTruthy();
  expect(screen.getByText("You skipped the question.")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^(Yes|No|Skip|Answer)$/ })).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.click(hintClear(hint));
  await within(hint).findByRole("button", { name: "Undo" });
  expect(screen.getByText("Is this what you wanted?")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^(Yes|No|Skip|Answer)$/ })).toBeNull();
});

it("replaces the live card with one saved answer during continuation", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const question = clarification({ mode: "binary", options: [], context: "Proposed scheme v2" });
  const waiting: AssistantChat = {
    handle: h, generation: 0,
    messages: [{ role: "assistant", text: "Waiting for your answer." }],
    interaction: { id: question.id, kind: "question", status: "waiting", messageIndex: 0, question },
  };
  const messages: AssistantChat["messages"] = [
    { role: "assistant", text: "Your answer was saved.", questionExchanges: [
      { context: question.context!, prompt: question.prompt, answer: "Yes" },
    ] },
  ];
  store.set(h, waiting);
  api.resolveInteraction = vi.fn(async (): Promise<AssistantChat> => ({
    ...waiting, messages, interaction: { ...waiting.interaction!, status: "ready" },
  }));
  let finish!: (result: AssistantChat) => void;
  api.continueInteraction = vi.fn(() => new Promise<AssistantChat>((resolve) => { finish = resolve; }));
  render(<View />);
  click("Assistant");
  const card = await screen.findByRole("region", { name: question.prompt });
  fireEvent.click(within(card).getByRole("button", { name: "Yes" }));
  await waitFor(() => expect(api.continueInteraction).toHaveBeenCalledTimes(1));
  expect(screen.getAllByText("Proposed scheme v2")).toHaveLength(1);
  expect(screen.getAllByText("Your answer: Yes")).toHaveLength(1);
  expect(screen.queryByRole("region", { name: question.prompt })).toBeNull();
  await act(async () => finish({ ...waiting, interaction: undefined, messages: [
    { ...messages[0], text: "Done with the agreed plan." },
  ] }));
  expect(await screen.findByText("Done with the agreed plan.")).toBeTruthy();
  expect(screen.getAllByText("Your answer: Yes")).toHaveLength(1);
  expect(api.resolveInteraction).toHaveBeenCalledExactlyOnceWith(h, 0, question.id,
    { kind: "question", answer: { action: "accept", optionIds: ["yes"] } });
  expect(api.send).not.toHaveBeenCalled();
});

it("opens the standalone archive immediately, retries listing and ignores a late conversation", async () => {
  installHistoryWorker();
  const { api } = fixture();
  const archives = [
    { id: "a", ownerLabel: "Project", label: "A", generation: 7 },
    { id: "b", ownerLabel: "Project", label: "B", generation: 9 },
  ];
  vi.mocked(api.listSavedArchives)
    .mockRejectedValueOnce(new Error("Temporary archive failure"))
    .mockResolvedValue(archives);
  let old!: (chat: AssistantChat) => void;
  vi.mocked(api.readSavedArchive).mockImplementation(async (id) =>
    id === "a"
      ? new Promise((resolve) => {
          old = resolve;
        })
      : {
          handle: "b",
          generation: 9,
          messages: [{ role: "assistant", text: "Only archive B" }],
        },
  );
  render(<AssistantArchives api={api} standalone />);
  expect((await screen.findByRole("alert")).textContent).toContain(
    "Temporary archive failure",
  );
  fireEvent.click(
    screen.getByRole("button", { name: t("general.retryLoading") }),
  );
  fireEvent.click(await screen.findByRole("button", { name: "Project · A" }));
  fireEvent.click(screen.getByRole("button", { name: "Project · B" }));
  await screen.findByText("Only archive B");
  await act(async () =>
    old({
      handle: "a",
      generation: 7,
      messages: [{ role: "assistant", text: "Late archive A" }],
    }),
  );
  expect(screen.queryByText("Late archive A")).toBeNull();
  expect(screen.getByText("Only archive B")).toBeTruthy();
  expect(api.listSavedArchives).toHaveBeenCalledTimes(2);
});

it("clears only the confirmed archive at the listed generation", async () => {
  const { api } = fixture();
  vi.mocked(api.listSavedArchives).mockResolvedValue([
    { id: "a", ownerLabel: "Project", label: "A", generation: 7 },
    { id: "b", ownerLabel: "Project", label: "B", generation: 8 },
  ]);
  render(<AssistantArchives api={api} standalone />);
  const label = t("assistant.clearArchive", { name: "Project · A" });
  fireEvent.click(await screen.findByRole("button", { name: label }));
  fireEvent.click(
    within(screen.getByRole("dialog", { name: label })).getByRole("button", {
      name: t("assistant.cancel"),
    }),
  );
  expect(api.clearSavedArchive).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: label }));
  fireEvent.click(
    within(screen.getByRole("dialog", { name: label })).getByRole("button", {
      name: t("assistant.clearNow"),
    }),
  );
  await waitFor(() =>
    expect(screen.queryByRole("button", { name: "Project · A" })).toBeNull(),
  );
  expect(api.clearSavedArchive).toHaveBeenCalledExactlyOnceWith("a", 7);
  expect(screen.getByRole("button", { name: "Project · B" })).toBeTruthy();
});

it("keeps resolved clarification context visible and read-only in saved archives", async () => {
  installHistoryWorker();
  const { api } = fixture();
  vi.mocked(api.listSavedArchives).mockResolvedValue([
    { id: "archive", ownerLabel: "Project", label: "Agent", generation: 0 },
  ]);
  vi.mocked(api.readSavedArchive).mockResolvedValue({
    handle: "archive", generation: 0, messages: [
      { role: "assistant", text: "Finished", questionExchanges: [
        { context: "**Agreed plan**", prompt: "Proceed?", answer: "Yes" },
      ] },
    ],
  });
  render(<AssistantArchives api={api} />);
  click(t("assistant.savedArchives"));
  fireEvent.click(await screen.findByRole("button", { name: "Project · Agent" }));
  expect(await screen.findByText("Agreed plan", { selector: "strong" })).toBeTruthy();
  expect(screen.getByText("Proceed?")).toBeTruthy();
  expect(screen.getByText("Your answer: Yes")).toBeTruthy();
  expect(screen.queryByRole("button", { name: /^(Yes|No|Skip|Answer)$/ })).toBeNull();
});

it("uses Shift+Enter for a newline and Enter for the clarification, not the composer draft", async () => {
  const { api, answer, reply } = questionFixture(clarification({ mode: "multiple" }));
  const user = userEvent.setup();
  const card = await openQuestion();
  const composer = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(composer, { target: { value: "Unsent follow-up" } });
  await user.click(within(card).getByRole("checkbox", { name: "Brief" }));
  const input = within(card).getByRole("textbox", { name: "Add to your answer" });
  await user.type(input, "One{Shift>}{Enter}{/Shift}Two");
  expect(input).toHaveProperty("value", "One\nTwo");
  expect(answer).not.toHaveBeenCalled();

  await user.keyboard("{Enter}");
  expect(answer).toHaveBeenCalledExactlyOnceWith(questionHandle, 0, "clarification-1", {
    action: "accept", optionIds: ["brief"], text: "One\nTwo",
  });
  await act(async () => reply("done"));
  expect(composer).toHaveProperty("value", "Unsent follow-up");
  expect(screen.queryByRole("region", { name: "Message queue" })).toBeNull();
  expect(api.send).toHaveBeenCalledTimes(1);
});

it("ignores empty, composing and repeated Enter before submitting a text clarification once", async () => {
  const { answer, reply } = questionFixture(clarification({ mode: "text", options: [] }));
  const card = await openQuestion();
  const input = within(card).getByRole("textbox", { name: "Your answer" });
  fireEvent.change(input, { target: { value: "  " } });
  fireEvent.keyDown(input, { key: "Enter" });
  expect(answer).not.toHaveBeenCalled();

  fireEvent.change(input, { target: { value: "  Ready  " } });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true });
  fireEvent.keyDown(input, { key: "Enter", keyCode: 229 });
  fireEvent.keyDown(input, { key: "Enter", repeat: true });
  expect(answer).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.keyDown(input, { key: "Enter", repeat: true });
  expect(answer).toHaveBeenCalledExactlyOnceWith(questionHandle, 0, "clarification-1", {
    action: "accept", text: "Ready",
  });
  await act(async () => reply("done"));
});

it("submits a standalone text answer, then skips a different question without submitting text", async () => {
  const prompt = "What is the report title?";
  const { api, answer, pending, reply } = questionFixture(
    clarification({ prompt, mode: "text", options: [], allowCustom: true }),
  );
  const card = await openQuestion(prompt);
  const input = within(card).getByRole("textbox", { name: "Your answer" });
  expect(input).toHaveProperty("maxLength", 600);
  fireEvent.change(input, { target: { value: "  " } });
  expect(answerButton(card)).toHaveProperty("disabled", true);
  fireEvent.change(input, { target: { value: "  New report  " } });
  answer.mockImplementationOnce(async () => {
    pending.value = clarification({ id: "clarification-2" });
  });
  fireEvent.click(answerButton(card));
  expect(answer).toHaveBeenNthCalledWith(
    1,
    questionHandle,
    0,
    "clarification-1",
    {
      action: "accept",
      text: "New report",
    },
  );
  const next = await screen.findByRole("region", { name: clarificationPrompt });
  fireEvent.click(within(next).getByRole("radio", { name: "Brief" }));
  fireEvent.click(within(next).getByRole("button", { name: "Skip" }));
  expect(answer).toHaveBeenNthCalledWith(
    2,
    questionHandle,
    0,
    "clarification-2",
    {
      action: "decline",
    },
  );
  expect(api.send).toHaveBeenCalledTimes(1);
  await screen.findByText("You skipped the question.");
  await act(async () => reply("done"));
});

it("allows retrying a failed answer without losing the selection or exposing an internal error", async () => {
  const { answer, reply } = questionFixture(
    clarification({ allowCustom: false }),
  );
  answer.mockRejectedValueOnce(Error("internal adapter details"));
  const card = await openQuestion();
  expect(within(card).queryByText("Own answer")).toBeNull();
  fireEvent.click(within(card).getByRole("radio", { name: "Brief" }));
  fireEvent.click(answerButton(card));
  expect((await within(card).findByRole("alert")).textContent).toContain(
    "Could not send your answer",
  );
  expect(within(card).queryByText("internal adapter details")).toBeNull();
  expect(within(card).getByRole("radio", { name: "Brief" })).toHaveProperty(
    "checked",
    true,
  );
  fireEvent.click(answerButton(card));
  await screen.findByText("Your answer: Brief");
  expect(answer).toHaveBeenCalledTimes(2);
  await act(async () => reply("done"));
});

it.each([
  ["stopping", () => click("Stop")],
  ["switching connections", () => switchConnection("second")],
  ["closing", () => click("Close assistant")],
] as const)(
  "removes the active question immediately and blocks a stale answer after %s",
  async (_, exit) => {
    const { answer, api, reply } = questionFixture(clarification());
    const card = await openQuestion();
    fireEvent.click(within(card).getByRole("radio", { name: "Brief" }));
    const stale = answerButton(card);
    exit();
    expect(api.cancel).toHaveBeenCalledExactlyOnceWith(questionHandle, 0);
    expect(
      screen.queryByRole("region", { name: clarificationPrompt }),
    ).toBeNull();
    fireEvent.click(stale);
    expect(answer).not.toHaveBeenCalled();
    await act(async () => reply("late response"));
    expect(screen.queryByText("late response")).toBeNull();
  },
);

it("shows a still-pending question only after returning to its original topic", async () => {
  const { answer, api, reply } = questionFixture(clarification());
  render(<NavigationView destination={anotherTopic} />);
  click("Assistant");
  await ask("Prepare B's output");
  const card = await screen.findByRole("region", { name:clarificationPrompt });
  fireEvent.click(within(card).getByRole("radio", { name:"Brief" }));
  const stale = answerButton(card);
  try {
    click("Visit workspace");
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(anotherTopic, "first"));
    expect(screen.queryByRole("region", { name:clarificationPrompt })).toBeNull();
    fireEvent.click(stale);
    expect(answer).not.toHaveBeenCalled();
    expect(api.cancel).not.toHaveBeenCalled();
    click("Return to workspace");
    const restored = await screen.findByRole("region", { name:clarificationPrompt });
    fireEvent.click(within(restored).getByRole("radio", { name:"Brief" }));
    fireEvent.click(answerButton(restored));
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith(originalHandle, 0, "clarification-1", {
      action:"accept", optionIds:["brief"],
    }));
  } finally {
    await act(async () => reply("Original topic answer"));
  }
});

it("shows manual Bash approval only in the topic that requested it", async () => {
  const { api, reply } = liveClaudeFixture();
  vi.mocked(api.permissions).mockImplementation(async (handle) => handle === originalHandle ? [liveClaudeBash] : []);
  render(<NavigationView destination={anotherTopic} />);
  click("Assistant");
  await ask("Check the original topic");
  const stale = await screen.findByRole("button", { name:"Approve" });
  try {
    click("Visit workspace");
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(anotherTopic, "first"));
    expect(screen.queryByRole("heading", { name:"Run Bash command?" })).toBeNull();
    expect(screen.queryByRole("button", { name:"Approve" })).toBeNull();
    fireEvent.click(stale);
    expect(api.decide).not.toHaveBeenCalled();
    expect(api.cancel).not.toHaveBeenCalled();
    click("Return to workspace");
    const approve = await screen.findByRole("button", { name:"Approve" });
    expect(screen.getByRole("heading", { name:"Run Bash command?" })).toBeTruthy();
    fireEvent.click(approve);
    fireEvent.click(approve);
    await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(originalHandle, 0, liveClaudeBash.id, true));
  } finally {
    await act(async () => reply("Original topic Bash result"));
  }
  await screen.findByText("Original topic Bash result");
});

it("disregards a pending-question response received after switching its owner", async () => {
  const { api, poll, reply } = questionFixture(null);
  let releasePoll!: (value: AssistantUserQuestion) => void;
  poll.mockImplementationOnce(
    () =>
      new Promise((r) => {
        releasePoll = r;
      }),
  );
  render(<View />);
  click("Assistant");
  await ask("Prepare B's output");
  await waitFor(() => expect(releasePoll).toBeTypeOf("function"));
  click("Workspace A");
  await waitFor(() =>
    expect(api.open).toHaveBeenCalledWith(owner("A"), "first"),
  );
  await act(async () => releasePoll(clarification()));
  expect(
    screen.queryByRole("region", { name: clarificationPrompt }),
  ).toBeNull();
  await act(async () => reply("late response"));
});

it("does not replace a newer answer acknowledgement with a late older one", async () => {
  const { answer, pending, reply } = questionFixture(clarification());
  let acknowledgeOlder!: () => void;
  answer.mockImplementationOnce(async () => {
    pending.value = clarification({
      id: "clarification-2",
      prompt: "Which fields should it include?",
    });
    await new Promise<void>((resolve) => {
      acknowledgeOlder = resolve;
    });
  });
  const first = await openQuestion();
  fireEvent.click(within(first).getByRole("radio", { name: "Brief" }));
  fireEvent.click(answerButton(first));
  const second = await screen.findByRole("region", {
    name: "Which fields should it include?",
  });
  fireEvent.click(within(second).getByRole("button", { name: "Skip" }));
  await screen.findByText("You skipped the question.");
  await act(async () => acknowledgeOlder());
  expect(screen.queryByText("Your answer: Brief")).toBeNull();
  expect(screen.getByText("You skipped the question.")).toBeTruthy();
  await act(async () => reply("done"));
});

it("discards a late answer acknowledgement after stopping", async () => {
  const { api, answer, reply } = questionFixture(clarification());
  let acknowledge!: () => void;
  answer.mockImplementationOnce(
    () =>
      new Promise((r) => {
        acknowledge = r;
      }),
  );
  const card = await openQuestion();
  fireEvent.click(within(card).getByRole("radio", { name: "Brief" }));
  fireEvent.click(answerButton(card));
  expect(answerButton(card)).toHaveProperty("disabled", true);
  click("Stop");
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith(questionHandle, 0);
  await act(async () => acknowledge());
  expect(screen.queryByText("Your answer: Brief")).toBeNull();
  await act(async () => reply("late response"));
});

it("localizes the pending question controls without changing the draft text", async () => {
  const { answer, reply } = questionFixture(clarification());
  const card = await openQuestion();
  const input = within(card).getByRole("textbox", { name: "Own answer" });
  fireEvent.change(input, { target: { value: "local draft" } });
  act(() => setLocale("ru"));
  expect(
    within(card).getByRole("textbox", { name: "Свой ответ" }),
  ).toHaveProperty("value", "local draft");
  expect(within(card).getByRole("button", { name: "Ответить" })).toHaveProperty(
    "disabled",
    false,
  );
  expect(answer).not.toHaveBeenCalled();
  await act(async () => reply("done"));
});

type ActionMode = "With approval" | "Auto" | "Plan";
type ActionLabel = ActionMode | `${ActionMode} · Autonomous`;
const actionDialog = { name: "Assistant actions" };
const modeButton = (label?: ActionLabel) =>
  screen.getByRole("button", {
    name: label
      ? new RegExp(`${label}$`)
      : /(?:With approval|Auto|Plan)(?: · Autonomous)?$/,
  });
const expectModeLabel = (label: ActionLabel, disabled = false) =>
  waitFor(() => expect(modeButton(label)).toHaveProperty("disabled", disabled));

async function openActions() {
  const button = await waitFor(() => {
    const trigger = modeButton();
    expect(trigger).toHaveProperty("disabled", false);
    return trigger;
  });
  fireEvent.click(button);
  return screen.getByRole("dialog", actionDialog);
}
async function chooseMode(name: ActionMode) {
  const dialog = await openActions();
  fireEvent.click(within(dialog).getByRole("radio", { name }));
}
async function toggleAutonomous() {
  const dialog = await openActions();
  const checkbox = within(dialog).getByRole("checkbox", { name: "Autonomous" });
  fireEvent.click(checkbox);
  fireEvent.keyDown(checkbox, { key: "Escape" });
}

it("opens assistant actions on the selected radio and returns focus on Escape without sending", async () => {
  const { api } = fixture();
  render(<View />);
  click("Assistant");
  await expectModeLabel("With approval");
  const trigger = modeButton("With approval");
  expect(trigger.getAttribute("aria-haspopup")).toBe("dialog");
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(
    screen.queryAllByRole("switch", { name: /^(Auto|Plan|Autonomous)$/ }),
  ).toHaveLength(0);
  const dialog = await openActions();
  expect(trigger.getAttribute("aria-expanded")).toBe("true");
  expect(within(dialog).getAllByRole("radio")).toHaveLength(3);
  const selected = within(dialog).getByRole("radio", {
    name: "With approval",
    checked: true,
    description: /\S/,
  });
  expect(document.activeElement).toBe(selected);
  expect(
    within(dialog).getByRole("radio", {
      name: "Auto",
      checked: false,
      description: /\S/,
    }),
  ).toBeTruthy();
  expect(
    within(dialog).getByRole("radio", {
      name: "Plan",
      checked: false,
      description: /\S/,
    }),
  ).toBeTruthy();
  expect(
    within(dialog).getByRole("checkbox", {
      name: "Autonomous",
      checked: false,
      description: /\S/,
    }),
  ).toBeTruthy();
  fireEvent.keyDown(selected, { key: "Escape" });
  expect(screen.queryByRole("dialog", actionDialog)).toBeNull();
  expect(trigger.getAttribute("aria-expanded")).toBe("false");
  expect(document.activeElement).toBe(trigger);
  expect(api.send).not.toHaveBeenCalled();
});

it("keeps independent choices in the popup and dismisses on selection or an outside click", async () => {
  const { api } = fixture();
  render(<View />);
  click("Assistant");
  const user = userEvent.setup();
  let dialog = await openActions();
  await user.click(
    within(dialog).getByRole("checkbox", { name: "Autonomous" }),
  );
  expect(
    within(dialog).getByRole("checkbox", { name: "Autonomous", checked: true }),
  ).toBeTruthy();
  expect(
    within(dialog).getByRole("radio", { name: "With approval", checked: true }),
  ).toBeTruthy();
  await expectModeLabel("With approval · Autonomous");
  await user.click(within(dialog).getByRole("radio", { name: "Plan" }));
  expect(screen.queryByRole("dialog", actionDialog)).toBeNull();
  expect(document.activeElement).toBe(modeButton("Plan · Autonomous"));

  dialog = await openActions();
  expect(document.activeElement).toBe(
    within(dialog).getByRole("radio", { name: "Plan", checked: true }),
  );
  await user.click(
    within(dialog).getByRole("checkbox", { name: "Autonomous" }),
  );
  expect(
    within(dialog).getByRole("checkbox", {
      name: "Autonomous",
      checked: false,
    }),
  ).toBeTruthy();
  const input = screen.getByRole("textbox", {
    name: "Question for the assistant",
  });
  await user.click(input);
  expect(screen.queryByRole("dialog", actionDialog)).toBeNull();
  expect(document.activeElement).toBe(input);
  await expectModeLabel("Plan");
  expect(api.send).not.toHaveBeenCalled();
});

it("lets a keyboard user toggle Autonomous in the localized picker without changing the selected mode", async () => {
  const { api } = fixture();
  render(<View />);
  click("Assistant");
  await expectModeLabel("With approval");
  act(() => setLocale("ru"));
  const user = userEvent.setup();
  const trigger = screen.getByRole("button", { name: /С подтверждением$/ });
  trigger.focus();
  await user.keyboard("{Enter}");
  const options = within(
    screen.getByRole("dialog", { name: "Действия ассистента" }),
  );
  expect(
    options.getByRole("radio", {
      name: "С подтверждением",
      checked: true,
      description: "Показать правки до записи",
    }),
  ).toBe(document.activeElement);
  await user.tab();
  expect(
    options.getByRole("checkbox", { name: "Autonomous", checked: false }),
  ).toBe(document.activeElement);
  await user.keyboard(" ");
  expect(
    options.getByRole("checkbox", { name: "Autonomous", checked: true }),
  ).toBe(document.activeElement);
  await user.keyboard("{Escape}");
  expect(
    screen.queryByRole("dialog", { name: "Действия ассистента" }),
  ).toBeNull();
  expect(
    screen.getByRole("button", { name: /С подтверждением · Autonomous$/ }),
  ).toBe(document.activeElement);
  expect(api.send).not.toHaveBeenCalled();
});

it("sets one execution mode at a time and snapshots it with the independent question toggle", async () => {
  const { api, reply } = fixture();
  render(<View />);
  click("Assistant");
  await expectModeLabel("With approval");
  await chooseMode("Auto");
  await expectModeLabel("Auto");
  await chooseMode("Plan");
  await expectModeLabel("Plan");
  await toggleAutonomous();
  await ask("prepare a plan");
  await waitFor(() => expect(api.send).toHaveBeenCalledExactlyOnceWith(
    questionHandle, 0, expect.objectContaining({ operationMode: "plan", autonomous: true }),
  ));
  await expectModeLabel("Plan · Autonomous");
  const picker = await openActions();
  expect(within(picker).getByText(t("assistant.modeNextTurn"))).toBeTruthy();
  fireEvent.click(within(picker).getByRole("radio", { name: "With approval" }));
  await expectModeLabel("With approval · Autonomous");
  await act(async () => reply("planned"));
  await ask("next request");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.send).mock.calls[1][2]).not.toHaveProperty("operationMode");
  expect(vi.mocked(api.send).mock.calls[1][2].autonomous).toBe(true);
  await act(async () => reply("Done"));
});

it("does not grant Auto to messages already queued before a live mode change", async () => {
  const { api, reply } = fixture();
  render(<View />);
  click("Assistant");
  await ask("Current reviewed request");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  const draft = screen.getByRole("textbox", { name: t("assistant.question") });
  const enqueue = (question: string) => {
    fireEvent.change(draft, { target: { value: question } });
    fireEvent.keyDown(draft, { key: "Enter" });
  };
  enqueue("Already queued under review");
  await chooseMode("Auto");
  enqueue("New queued request created with Auto");

  await act(async () => reply("First answer"));
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.send).mock.calls[1][2]).toMatchObject({question: "Already queued under review"});
  expect(vi.mocked(api.send).mock.calls[1][2]).not.toHaveProperty("operationMode");
  await act(async () => reply("Second answer"));
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(3));
  expect(vi.mocked(api.send).mock.calls[2][2]).toMatchObject({
    question: "New queued request created with Auto", operationMode: "auto",
  });
  await act(async () => reply("Third answer"));
});

it("keeps Auto only for the selected chat during this Desktop session", async () => {
  const { api } = fixture();
  const mounted = render(<View />);
  click("Assistant");
  await expectModeLabel("With approval");
  await chooseMode("Auto");
  click("Close assistant");
  click("Assistant");
  await expectModeLabel("Auto");
  click("Workspace A");
  await expectModeLabel("With approval");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("A"), "first"));
  click("Workspace B");
  await expectModeLabel("Auto");
  switchConnection("second");
  await expectModeLabel("With approval");
  switchConnection("first");
  await expectModeLabel("Auto");
  mounted.unmount();
  render(<View />);
  click("Assistant");
  await expectModeLabel("With approval");
});

it("locks the action picker during a pending reset and consumes its own Escape once the chat is ready", async () => {
  const { api, store } = fixture();
  store.set(questionHandle, {
    handle: questionHandle, generation: 0,
    messages: [{ role: "user", text: "Earlier question" }],
  });
  const reset = api.beginReset;
  let finishReset!: () => void;
  api.beginReset = vi.fn(async (handle: string, generation: number) => {
    await new Promise<void>((resolve) => { finishReset = resolve; });
    return reset(handle, generation);
  });
  render(<View />);
  const hint = await openPipelineHint();
  await screen.findByText("Earlier question");
  fireEvent.click(hintClear(hint));
  await waitFor(() => expect(api.beginReset).toHaveBeenCalledExactlyOnceWith(questionHandle, 0));
  await expectModeLabel("With approval", true);
  fireEvent.click(modeButton());
  expect(screen.queryByRole("dialog", actionDialog)).toBeNull();
  await act(async () => finishReset());
  await within(hint).findByRole("button", { name: "Undo" });
  const dialog = await openActions();
  fireEvent.keyDown(within(dialog).getByRole("radio", { checked: true }), { key: "Escape" });
  expect(screen.queryByRole("dialog", actionDialog)).toBeNull();
  expect(document.activeElement).toBe(modeButton("With approval"));
  expect(api.undoReset).not.toHaveBeenCalled();
  expect(within(hint).getByRole("button", { name: "Undo" })).toBeTruthy();
});

it("does not inherit Auto when the host replaces the chat under the same workspace and connection IDs", async () => {
  const { api } = fixture();
  render(<View />);
  click("Assistant");
  await expectModeLabel("With approval");
  await chooseMode("Auto");
  await expectModeLabel("Auto");
  click("Close assistant");
  vi.mocked(api.open).mockResolvedValueOnce({
    handle: "replacement-chat",
    generation: 0,
    messages: [],
  });
  click("Assistant");
  await expectModeLabel("With approval");
});

const pendingAutomaticWrite: AssistantPermission = {
  id: "automatic-write",
  label: "workspace_replace",
  detail: "Replace example.txt",
  path: "example.txt",
  mutates: true,
  automatic: true,
};

it("silently decides a host-designated Auto write once after checking the scoped editor", async () => {
  const { api, reply } = fixture();
  vi.mocked(api.permissions).mockResolvedValue([pendingAutomaticWrite]);
  const dirty = vi.fn(() => false);
  render(<View dirty={dirty} />);
  click("Assistant");
  await chooseMode("Auto");
  await ask("replace the example");
  await waitFor(() => expect(vi.mocked(api.permissions).mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(api.decide).toHaveBeenCalledExactlyOnceWith(questionHandle, 0, "automatic-write", true);
  expect(dirty).toHaveBeenCalledWith(owner("B"), "example.txt");
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(screen.queryByText("Replace example.txt")).toBeNull();
  await act(async () => reply("changed"));
});

const createPipelinePath = ".goga/pipelines/debug.yml";
const newPipelineReceipt = (path = createPipelinePath) =>
  JSON.stringify({ operation: "create_project_pipeline", path, created: true });
const pipelinePermission: AssistantPermission = {
  id: "pipeline-approval",
  label: "create_project_pipeline",
  detail: "New pipeline source",
  path: createPipelinePath,
  mutates: true,
};

it.each([false, true])(
  "scopes catalog refresh to the verified creation; Auto toggled = %s",
  async (auto) => {
    installHistoryWorker();
    const { api, store, reply } = fixture();
    store.set(questionHandle, {
      handle: questionHandle,
      generation: 0,
      messages: [
        { role: "user", text: "old request" },
        { role: "assistant", text: "old receipt", receipts: [newPipelineReceipt(".goga/pipelines/old.yml")] },
      ],
    });
    vi.mocked(api.permissions).mockResolvedValue([
      { ...pipelinePermission, ...(auto && { automatic: true }) },
    ]);
    const send = vi.mocked(api.send).getMockImplementation()!;
    vi.mocked(api.send).mockImplementation(async (...args) => {
      const next = await send(...args);
      next.messages.at(-1)!.receipts = [
        newPipelineReceipt(),
        newPipelineReceipt(),
        newPipelineReceipt(".goga/workflows/not-a-pipeline.yml"),
        JSON.stringify({ operation: "create_project_pipeline", path: ".goga/pipelines/unverified.yml", created: false }),
      ];
      return next;
    });
    const dirty = vi.fn(() => false);
    const onFileCreated = vi.fn();
    render(<View dirty={dirty} onFileCreated={onFileCreated} />);
    click("Assistant");
    if (auto) await chooseMode("Auto");
    await ask("Create the debug pipeline");
    if (!auto) {
      await screen.findByText("B · Create a pipeline");
      const preview = screen.getByLabelText("Proposed pipeline source");
      expect(preview.textContent).toBe("New pipeline source");
      expect(preview.tabIndex).toBe(0);
      expect(api.decide).not.toHaveBeenCalled();
      click("Approve");
    } else {
      await waitFor(() => expect(api.decide).toHaveBeenCalledOnce());
      expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    }
    expect(api.decide).toHaveBeenCalledExactlyOnceWith(questionHandle, 0, "pipeline-approval", true);
    expect(dirty).toHaveBeenCalledWith(owner("B"), createPipelinePath);
    expect(onFileCreated).not.toHaveBeenCalled();
    await act(async () => reply("Created"));
    await waitFor(() => expect(onFileCreated).toHaveBeenCalledExactlyOnceWith(owner("B"), createPipelinePath));
  },
);

it("submits a manual approval only once while IPC and a stale permission snapshot are pending", async () => {
  const { api, reply } = fixture();
  vi.mocked(api.permissions).mockResolvedValue([pipelinePermission]);
  let resolveDecision!: () => void;
  vi.mocked(api.decide).mockImplementation(() => new Promise<void>((resolve) => {
    resolveDecision = resolve;
  }));
  render(<View dirty={() => false} />);
  click("Assistant");
  await ask("Create the debug pipeline");
  const allow = await screen.findByRole("button", { name: "Approve" });
  fireEvent.click(allow);
  fireEvent.click(allow);
  expect(api.decide).toHaveBeenCalledExactlyOnceWith(questionHandle, 0, pipelinePermission.id, true);
  await act(async () => resolveDecision());
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  const polls = vi.mocked(api.permissions).mock.calls.length;
  await waitFor(() => expect(vi.mocked(api.permissions).mock.calls.length).toBeGreaterThan(polls));
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  await act(async () => reply("Created"));
});

it("does not treat model text or live progress as a verified pipeline creation", async () => {
  installHistoryWorker();
  const { api, reply } = fixture();
  api.progress = vi.fn(async () => ({
    revision: 1,
    text: "",
    tools: [{ id: 1, name: "create_project_pipeline", state: "completed" as const, receipt: newPipelineReceipt() }],
  }));
  const onFileCreated = vi.fn();
  render(<View dirty={() => false} onFileCreated={onFileCreated} />);
  click("Assistant");
  await ask("Create a pipeline");
  await waitFor(() => expect(api.progress).toHaveBeenCalled());
  expect(onFileCreated).not.toHaveBeenCalled();
  await act(async () => reply(newPipelineReceipt()));
  expect(onFileCreated).not.toHaveBeenCalled();
});

it("does not refresh the newly selected workspace when an older pipeline send finishes late", async () => {
  installHistoryWorker();
  const { api, reply } = fixture();
  const send = vi.mocked(api.send).getMockImplementation()!;
  vi.mocked(api.send).mockImplementation(async (...args) => {
    const result = await send(...args);
    result.messages.at(-1)!.receipts = [newPipelineReceipt()];
    return result;
  });
  const onFileCreated = vi.fn();
  render(<View dirty={() => false} onFileCreated={onFileCreated} />);
  click("Assistant");
  await ask("Create the debug pipeline");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  click("Workspace A");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("A"), "first"));
  await act(async () => reply("Created in B"));
  expect(onFileCreated).not.toHaveBeenCalled();
});

it("refreshes from the durable receipt after an interrupted answer without sending again", async () => {
  installHistoryWorker();
  const { api, store } = fixture();
  api.progress = vi.fn(async () => null);
  vi.mocked(api.send).mockImplementation(async (handle, generation, prompt) => {
    store.set(handle, {
      handle, generation,
      messages: [
        { role: "user", text: prompt.question },
        { role: "assistant", text: "Stopped.", receipts: [newPipelineReceipt()] },
      ],
    });
    throw Error("Model stopped after writing");
  });
  const onFileCreated = vi.fn();
  render(<View dirty={() => false} onFileCreated={onFileCreated} />);
  click("Assistant");
  await ask("Create a pipeline");
  await screen.findByText("Model stopped after writing");
  await waitFor(() =>
    expect(onFileCreated).toHaveBeenCalledExactlyOnceWith(owner("B"), createPipelinePath));
  expect(api.send).toHaveBeenCalledOnce();
});

it("refreshes the same workspace for a reviewed workflow file, ignoring invalid or duplicate creation receipts", async () => {
  const { api, reply } = fixture();
  const path = ".goga/workflows/review.yml";
  const receipt = (p: string) => JSON.stringify({ operation: "file.create", path: p, created: true });
  const send = vi.mocked(api.send).getMockImplementation()!;
  vi.mocked(api.send).mockImplementation(async (...args) => {
    const done = await send(...args);
    done.messages.at(-1)!.receipts = [receipt(path), receipt(path), receipt("../other.yml"), receipt(".git/config")];
    return done;
  });
  vi.mocked(api.permissions).mockResolvedValue([{ ...pipelinePermission, label: "file.create", path }]);
  const created = vi.fn();
  render(<View dirty={() => false} onFileCreated={created} />);
  click("Assistant");
  await ask("Create the workflow file.");
  await screen.findByText("B · Create a file");
  expect(screen.getByRole("region", {name: "Proposed file contents"}).textContent).toContain("New pipeline source");
  click("Approve");
  await waitFor(() => expect(api.decide).toHaveBeenCalledOnce());
  await act(async () => reply("Created"));
  await waitFor(() => expect(created).toHaveBeenCalledExactlyOnceWith(owner("B"), path));
});

it("treats empty workflow and tool drafts as occupied files in their owning workspace", () => {
  const store = createSettingsDocuments();
  store.createWorkflow(owner("B"), "Debug", []);
  store.createToolFile(owner("B"), "review", "notes.yml", [
    { name: "review", entries: [] },
  ]);
  for (const path of [".goga/workflows/debug.yml", ".goga/tools/REVIEW/notes.yml"]) {
    expect(store.hasUnsavedFile(owner("B"), path)).toBe(true);
    expect(store.hasUnsavedFile(owner("A"), path)).toBe(false);
  }
  expect(store.hasUnsavedFile(owner("B"), ".goga/pipelines/debug.yml")).toBe(false);
  expect(store.hasUnsavedFile(owner("B"))).toBe(true);
  expect(store.hasUnsavedFile(owner("A"))).toBe(false);
  expect(store.hasUnsavedFile({ ...owner("B"), revision: "another-revision" })).toBe(false);
});

it("keeps creation refresh scoped and protects even an empty draft with an equivalent filename", () => {
  const store = createSettingsDocuments();
  store.createPipeline(owner("B"), "Debug", []);
  expect(store.hasUnsavedFile(owner("B"), ".goga/pipelines/debug.yml")).toBe(true);
  expect(store.hasUnsavedFile(owner("A"), ".goga/pipelines/debug.yml")).toBe(false);
  expect(store.hasUnsavedFile(owner("B"), ".goga/pipelines/other.yml")).toBe(false);
  const before = store.projectRevision(owner("B"));
  store.assistantFileCreated(owner("B"));
  expect(store.projectRevision(owner("B"))).toBe(before + 1);
  expect(store.projectRevision(owner("A"))).toBe(0);
  expect(store.onlyDocumentSavesSince(owner("B"), before)).toBe(true);
  expect(store.pipelineState(owner("B")).selected).toBe("Debug");
});

it("denies an Auto write against the latest dirty draft, even if the permission poll started before the edit", async () => {
  const { api, reply } = fixture();
  let release!: (value: AssistantPermission[]) => void;
  vi.mocked(api.permissions).mockImplementationOnce(
    () => new Promise((finish) => { release = finish; }),
  );
  const oldCheck = vi.fn(() => false);
  const latestCheck = vi.fn(() => true);
  const { rerender } = render(<View dirty={oldCheck} />);
  click("Assistant");
  await chooseMode("Auto");
  await ask("replace the example");
  await waitFor(() => expect(release).toBeTypeOf("function"));
  rerender(<View dirty={latestCheck} />);
  await act(async () => release([pendingAutomaticWrite]));
  expect(latestCheck).toHaveBeenCalledWith(owner("B"), "example.txt");
  expect(oldCheck).not.toHaveBeenCalled();
  expect(api.decide).toHaveBeenCalledExactlyOnceWith(questionHandle, 0, "automatic-write", false);
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  await act(async () => reply("not changed"));
});

it("fails closed in Auto when editor state cannot be checked", async () => {
  const { api, reply } = fixture();
  vi.mocked(api.permissions).mockResolvedValue([pendingAutomaticWrite]);
  render(<View />);
  click("Assistant");
  await chooseMode("Auto");
  await ask("replace the example");
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(
    questionHandle, 0, "automatic-write", false,
  ));
  await act(async () => reply("not changed"));
});

it("never makes an automatic decision when this turn did not select Auto", async () => {
  const { api, reply } = fixture();
  vi.mocked(api.permissions).mockResolvedValue([pendingAutomaticWrite]);
  const dirty = vi.fn(() => false);
  render(<View dirty={dirty} />);
  click("Assistant");
  await ask("replace the example");
  await waitFor(() => expect(api.permissions).toHaveBeenCalled());
  expect(api.decide).not.toHaveBeenCalled();
  expect(dirty).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  await act(async () => reply("not changed"));
});

it("discards an Auto permission that arrives after a workspace switch", async () => {
  const { api, reply } = fixture();
  let release!: (value: AssistantPermission[]) => void;
  vi.mocked(api.permissions).mockImplementationOnce(
    () => new Promise((finish) => { release = finish; }),
  );
  const dirty = vi.fn(() => false);
  render(<View dirty={dirty} />);
  click("Assistant");
  await chooseMode("Auto");
  await ask("replace the example");
  await waitFor(() => expect(release).toBeTypeOf("function"));
  click("Workspace A");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("A"), "first"));
  await act(async () => release([pendingAutomaticWrite]));
  expect(api.decide).not.toHaveBeenCalled();
  expect(dirty).not.toHaveBeenCalled();
  await act(async () => reply("late B"));
});

it("still shows a real question in Auto unless Autonomous is also enabled", async () => {
  const { api, reply } = questionFixture(clarification());
  render(<View />);
  click("Assistant");
  await chooseMode("Auto");
  await ask("prepare the output");
  expect(await screen.findByRole("region", { name: clarificationPrompt })).toBeTruthy();
  const packets = vi.mocked(api.send).mock.calls;
  expect(packets[0][2]).toHaveProperty("operationMode", "auto");
  expect(packets[0][2]).not.toHaveProperty("autonomous");
  await act(async () => reply("first answer"));
  await toggleAutonomous();
  await ask("prepare the output without questions");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(packets[1][2]).toMatchObject({ operationMode: "auto", autonomous: true });
  expect(screen.queryByRole("region", { name: clarificationPrompt })).toBeNull();
  await act(async () => reply("second answer"));
});

it("keeps the autonomy preference separate for each owner and connection", async () => {
  const { api, reply } = fixture();
  render(<View />);
  click("Assistant");
  await expectModeLabel("With approval");
  await toggleAutonomous();
  expect(api.send).not.toHaveBeenCalled();
  await ask("continue on your own");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.send).mock.calls[0][2]).toHaveProperty("autonomous", true);
  await act(async () => reply("done"));
  click("Workspace A");
  await expectModeLabel("With approval");
  await ask("check A");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.send).mock.calls[1][2]).not.toHaveProperty("autonomous");
  expect(vi.mocked(api.send).mock.calls[1][2]).not.toHaveProperty("operationMode");
  await act(async () => reply("A"));
  click("Workspace B");
  await expectModeLabel("With approval · Autonomous");
  switchConnection("second");
  await expectModeLabel("With approval");
  switchConnection("first");
  await expectModeLabel("With approval · Autonomous");
});

it("still asks for actual mutations in Autonomous mode", async () => {
  const { api, reply } = fixture();
  vi.mocked(api.permissions).mockResolvedValue([
    {
      id: "pending-write",
      label: "Stage",
      detail: "Stage example.txt",
      path: "example.txt",
      mutates: true,
    },
  ]);
  render(
    <AssistantProvider
      owner="demo"
      label="Project"
      screen="overview"
      settings={() => {}}
      dirty={() => false}
      navigate={() => {}}
    >
      <AssistantHeader />
    </AssistantProvider>,
  );
  click("Assistant");
  await toggleAutonomous();
  await ask("stage the file");
  await screen.findByText("Stage example.txt");
  expect(api.decide).not.toHaveBeenCalled();
  click("Approve");
  expect(api.decide).toHaveBeenCalledExactlyOnceWith(
    scopeKey("demo") + "first",
    0,
    "pending-write",
    true,
  );
  await act(async () => reply("staged"));
  expect(screen.queryByText("Stage example.txt")).toBeNull();
});

it("ignores legacy tool-control fields in a restored draft", async () => {
  const { api, reply, store } = fixture();
  const handle = scopeKey(owner("B")) + "first";
  const legacy = {
    question: "Stored question",
    intent: "screen.help",
    attachments: [],
    readWorkspace: true,
    tools: true,
    toolPaths: ["private.txt"],
  };
  store.set(handle, { handle, generation: 0, messages: [], composer: legacy });
  render(<View />);
  click("Assistant");
  expect(await screen.findByDisplayValue("Stored question")).toBeTruthy();
  click("Send");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const [, , prompt] = vi.mocked(api.send).mock.calls[0];
  for (const field of legacyToolFields) expect(prompt).not.toHaveProperty(field);
  for (const [, , composer] of vi.mocked(api.saveComposer).mock.calls)
    for (const field of legacyToolFields) expect(composer).not.toHaveProperty(field);
  await act(async () => reply("Done"));
});

it("offers contextual suggested text through the placeholder and Tab, without a separate insert button", async () => {
  const { api } = fixture();
  render(<View />);
  click("Explain A");
  await screen.findByRole("dialog");
  click("Go to workspace");
  const input = await screen.findByPlaceholderText("Why did update fail?");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("A"), "first"));
  expect(screen.queryByRole("button", { name: "Insert suggestion" })).toBeNull();
  expect(input).toHaveProperty("value", "");
  fireEvent.keyDown(input, { key: "Tab" });
  expect(input).toHaveProperty("value", "Why did update fail?");
  expect(api.send).not.toHaveBeenCalled();
});

it("offers to clear a running turn without stopping or retargeting a queued question until confirmed", async () => {
  const { api, reply, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  store.set(h, { handle: h, generation: 0, messages: [{ role: "assistant", text: "earlier" }] });
  render(<View />);
  click("Assistant");
  await screen.findByText("earlier");
  await ask("old");
  await waitFor(() => expect(api.send).toHaveBeenCalled());
  const clear = () => screen.getByRole("button", { name: "Clear conversation" });
  expect(clear()).toHaveProperty("disabled", false);
  const input = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(input, { target: { value: "follow-up" } });
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.click(clear());
  const confirmation = screen.getByRole("dialog", { name: t("assistant.clearWhileActiveTitle") });
  await act(async () => reply("old answer"));
  expect(api.send).toHaveBeenCalledOnce();
  fireEvent.click(within(confirmation).getByRole("button", { name: t("assistant.cancel") }));
  expect(screen.queryByRole("dialog", { name: t("assistant.clearWhileActiveTitle") })).toBeNull();
  expect(api.clear).not.toHaveBeenCalled();
  expect(api.beginReset).not.toHaveBeenCalled();
  expect(api.cancel).not.toHaveBeenCalled();
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.send).mock.calls[1][1]).toBe(0);
  await act(async () => reply("follow-up answer"));
});

it("replaces the selected source immediately while keeping the question and file fragments", async () => {
  const { api } = fixture();
  render(<View />);
  click("Attach current");
  await screen.findByText("file:1");
  click("Prepare report 1");
  await screen.findByText("Report 1");
  const question = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(question, { target: { value: "keep this question" } });

  click("Prepare report 2");
  await screen.findByText("Report 2");
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByText("Report 1")).toBeNull();
  expect(screen.getByText("file:1")).toBeTruthy();
  expect(question).toHaveProperty("value", "keep this question");
  expect(api.send).not.toHaveBeenCalled();
});

it("keeps question edits made while the new source is being prepared", async () => {
  const { api } = fixture();
  let release!: () => void;
  const prepare = vi.fn(() => new Promise<void>((resolve) => (release = resolve)));
  render(<View onSecondPrepared={prepare} />);
  click("Prepare report 1");
  await screen.findByText("Report 1");
  const question = screen.getByRole("textbox", { name: "Question for the assistant" });

  fireEvent.change(question, { target: { value: "original question" } });
  click("Prepare report 2");
  await waitFor(() => expect(prepare).toHaveBeenCalledOnce());
  fireEvent.change(question, { target: { value: "edited during preparation" } });
  await act(async () => release());

  expect(await screen.findByText("Report 2")).toBeTruthy();
  expect(question).toHaveProperty("value", "edited during preparation");
  expect(api.send).not.toHaveBeenCalled();
});

it("reopens from the new icon without restoring the old source or losing the saved question", async () => {
  const { api } = fixture();
  render(<View />);
  click("Attach current");
  await screen.findByText("file:1");
  click("Prepare report 1");
  await screen.findByText("Report 1");
  fireEvent.change(
    screen.getByRole("textbox", { name: "Question for the assistant" }),
    { target: { value: "unchanged question" } },
  );
  await waitFor(() =>
    expect(api.saveComposer).toHaveBeenLastCalledWith(
      expect.any(String), 0, expect.objectContaining({ question: "unchanged question" }),
    ),
  );

  click("Close assistant");
  click("Prepare report 2");
  await waitFor(() =>
    expect(api.saveComposer).toHaveBeenLastCalledWith(
      expect.any(String), 0, expect.objectContaining({
        question: "unchanged question",
        attachments: [
          expect.objectContaining({ title: "Report 2" }),
          expect.objectContaining({ title: "file:1" }),
        ],
      }),
    ),
  );
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(screen.queryByText("Report 1")).toBeNull();
  expect(screen.getByText("Report 2")).toBeTruthy();
  expect(api.send).not.toHaveBeenCalled();
});

it.each([
  ["pipelines", "project.pipelines.help"],
  ["workflows", "project.workflows.help"],
])("sends a stable section ID from the global assistant on %s, without binding an editor", async (section, intent) => {
  const { api, reply } = fixture();
  render(<AssistantProvider owner="p" label="Project" screen="project-settings" section={section}
    settings={() => {}} navigate={() => {}}><AssistantHeader /></AssistantProvider>);
  click("Assistant");
  await screen.findByRole("textbox", {name: "Question for the assistant"});
  await ask("What can I do here?");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  const prompt = vi.mocked(api.send).mock.calls[0][2];
  expect(prompt.intent).toBe(intent);
  expect(prompt.attachments.map(a => a.kind)).toEqual(["screen"]);
  expect(prompt.draftRef).toBeUndefined();
  await act(async () => reply("Here is the context."));
});

it("does not replace text typed before the stored conversation finishes opening", async () => {
  const { api } = fixture();
  let finish!: (c: AssistantChat) => void;
  vi.mocked(api.open).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(<View />);
  click("Attach current");
  await waitFor(() => expect(api.open).toHaveBeenCalled());
  const field = screen.getByRole("textbox", {
    name: "Question for the assistant",
  }) as HTMLTextAreaElement;
  fireEvent.change(field, { target: { value: "typed during open" } });
  await act(async () =>
    finish({
      handle: "delayed",
      generation: 0,
      messages: [],
      composer: {
        question: "old question",
        intent: "screen.help",
        attachments: [],
      },
    }),
  );
  expect(field.value).toBe("typed during open");
  await waitFor(() =>
    expect(
      (screen.getByRole("button", { name: "Send" }) as HTMLButtonElement)
        .disabled,
    ).toBe(false),
  );
  expect(api.send).not.toHaveBeenCalled();
});
it("explains blocked saved access rather than treating connections as missing", async () => {
  const { api } = fixture();
  vi.mocked(api.listConnections).mockResolvedValueOnce([]);
  api.savedConnectionsLocked = vi.fn(async () => true);
  render(<View />);
  expect(api.savedConnectionsLocked).not.toHaveBeenCalled();
  click("Assistant");
  expect(await screen.findByText(/needs access to macOS Keychain/)).toBeTruthy();
  expect(screen.queryByText(/Add a connection in Assistant settings/)).toBeNull();
  expect(api.open).not.toHaveBeenCalled();
});

it("does not offer a manual Guidance selector", async () => {
  fixture();
  render(<View />);
  click("Assistant");
  await screen.findByRole("combobox", { name: "Connection" });
  expect(screen.queryByRole("combobox", { name: "Guidance" })).toBeNull();
});

it.each([
  { opening: "Assistant", intent: "editor.fragments", kinds: ["fragment"] },
  {
    opening: "Prepare report 1",
    intent: "errors.visible",
    kinds: ["context", "fragment"],
  },
])("ignores old manual guidance when opening from $opening", async ({
  opening,
  intent,
  kinds,
}) => {
  const { api, store, reply } = fixture(),
    handle = scopeKey(owner("B")) + "first";
  store.set(handle, {
    handle,
    generation: 0,
    messages: [],
    composer: {
      question: "unsent question",
      intent: "editor.fragments",
      attachments: [
        {
          kind: "skill.workflow",
          title: "Old workflow guidance",
          text: "workflow",
        },
        { kind: "fragment", title: "Saved selection", text: "actual excerpt" },
      ],
    },
  });
  render(<View />);
  click(opening);
  await screen.findByText("Saved selection");
  expect(screen.queryByText("Old workflow guidance")).toBeNull();
  expect(
    (
      screen.getByRole("textbox", {
        name: "Question for the assistant",
      }) as HTMLTextAreaElement
    ).value,
  ).toBe("unsent question");
  expect(api.send).not.toHaveBeenCalled();
  click("Send");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const prompt = vi.mocked(api.send).mock.calls[0][2];
  expect(prompt.intent).toBe(intent);
  expect(prompt.attachments.map((a) => a.kind)).toEqual(kinds);
  expect(prompt.attachments).toContainEqual({
    kind: "fragment",
    title: "Saved selection",
    text: "actual excerpt",
  });
  for (const field of legacyToolFields) expect(prompt).not.toHaveProperty(field);
  await act(async () => reply("ok"));
});

it("takes a nonempty profile through the real contextual icon, workflow lookup, Send, and explicit structured draft acceptance", async () => {
  const { webcrypto } = await import("node:crypto");
  const { SettingsDocument } = await import("../src/renderer/SettingsDocument");
  const { createSettingsDocuments } =
    await import("../src/renderer/settings-documents");
  const { parseReply } = await import("../src/host/assistant/domain");
  const { t } = await import("../src/shared/i18n");
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  let dirtyOverview = false;
  const f = fixture(),
    data = createSettingsDocuments(),
    path = ".goga/profiles/developer.yml";
  const raw =
    "# private profile\noptions:\n  parallel: false\nenv:\n  TENANT: unpublished-value\n";
  const source = {
    scope: "project" as const,
    projectId: "demo",
    target: { kind: "profile" as const, name: "developer" },
  };
  const file = {
    text: raw,
    relativePath: path,
    version: "c".repeat(64),
    exists: true,
  };
  const read = vi.fn(async (_owner: unknown, target: { kind: string }) =>
    target.kind === "workflow"
      ? {
          text: "stages:\n  develop:\n    when: {{ profile.options.fast }}",
          exists: true,
          relativePath: ".goga/workflows/development.yml",
          version: "d".repeat(64),
        }
      : file,
  );
  const save = vi.fn();
  vi.stubGlobal("goga", {
    assistant: f.api,
    readProjectDocument: read,
    listProjectWorkflows: async () => [
      {
        name: "development",
        path: ".goga/workflows/development.yml",
        editable: true,
      },
    ],
    saveProjectDocument: save,
  });
  vi.mocked(f.api.send).mockImplementation(
    async (handle, generation, packet) => {
      expect(packet.draftRef?.mode).toBe("profile-add");
      for (const field of legacyToolFields) expect(packet).not.toHaveProperty(field);
      expect(JSON.stringify(packet)).toContain("profile.options.fast");
      expect(JSON.stringify(packet)).not.toContain("unpublished-value");
      expect(JSON.stringify(packet)).not.toContain("parallel: false");
      const reply = parseReply(
        JSON.stringify({
          answer: "The workflow references an optional flag.",
          profilePatch: {
            op: "add-flag",
            parent: ["options"],
            key: "fast",
            value: true,
          },
        }),
        packet,
      );
      return {
        handle,
        generation,
        messages: [{ role: "user", text: packet.question }, reply],
      };
    },
  );
  render(
    <AssistantProvider
      owner="demo"
      overviewDirty={(owner, candidate) =>
        dirtyOverview && owner === "demo" && candidate === path
      }
      label="Sample"
      screen="project-settings"
      settings={() => {}}
      navigate={() => {}}
    >
      <SettingsDocument
        store={data}
        source={source}
        path={path}
        title="developer.yml"
        description="Project profile"
      />
    </AssistantProvider>,
  );
  const icon = await screen.findByRole("button", {
    name: t("assistantPlaces.document"),
  });
  await waitFor(() => expect((icon as HTMLButtonElement).disabled).toBe(false));
  fireEvent.click(icon);
  const input = await screen.findByLabelText(t("assistant.question"));
  fireEvent.change(input, {
    target: { value: "Enable fast mode according to the workflow" },
  });
  const prepare = await screen.findByRole("button", {
    name: t("assistant.prepare"),
  });
  await waitFor(() =>
    expect((prepare as HTMLButtonElement).disabled).toBe(false),
  );
  fireEvent.click(prepare);
  const send = await screen.findByRole("button", { name: t("assistant.send") });
  await waitFor(() => expect((send as HTMLButtonElement).disabled).toBe(false));
  expect(f.api.send).not.toHaveBeenCalled();
  fireEvent.click(send);
  const accept = await screen.findByRole("button", {
    name: t("assistantPlaces.profileFlagApply"),
  });
  expect(data.get(source).text).toBe(raw);
  // Another editor in the same owner can acquire its own unsaved buffer after review.
  dirtyOverview = true;
  const ref = vi.mocked(f.api.send).mock.calls[0][2].draftRef!;
  const { applyProfileFlag } =
    await import("../src/renderer/assistant/draft-rebind");
  expect(
    await applyProfileFlag("demo", ref, {
      op: "add-flag",
      parent: ["options"],
      key: "fast",
      value: true,
    }),
  ).toBe(false);
  expect(data.get(source).text).toBe(raw);
  dirtyOverview = false;
  fireEvent.click(accept);
  await waitFor(() =>
    expect(data.get(source).text).toBe(
      raw.replace("env:", "  fast: true\nenv:"),
    ),
  );
  expect(save).not.toHaveBeenCalled();
  expect(f.api.send).toHaveBeenCalledTimes(1);
});

it("paginates from the newest entries and attaches only the chosen historical excerpt once, without old permissions", async () => {
  const { api, store, reply } = fixture(),
    h = scopeKey(owner("B")) + "first";
  const messages: AssistantChat["messages"] = Array.from(
    { length: 35 },
    (_, n) => ({ role: "assistant", text: "reply-" + n }),
  );
  messages[0] = {
    role: "user",
    text: "previous question",
    attachments: [
      {
        kind: "skill.git",
        title: "First file",
        text: "password=hidden-test-value\n" + "x".repeat(3000),
      },
      { kind: "fragment", title: "Other file", text: "not-selected-by-user" },
    ],
    receipts: ["unselected receipt"],
    operations: [{ kind: "delete" }],
  };
  store.set(h, { handle: h, generation: 0, messages });
  render(<View />);
  click("Assistant");
  await screen.findByText("reply-34");
  expect(
    document.querySelectorAll(".assistant-transcript article"),
  ).toHaveLength(30);
  expect(screen.queryByText("previous question")).toBeNull();
  click("Show previous messages");
  const article = (await screen.findByText("previous question")).closest(
    "article",
  )!;
  expect(article).toBe(document.querySelector(".assistant-transcript article"));
  fireEvent.click(
    article.querySelector("summary[aria-label='Attach to next question']")!,
  );
  click("Attach: First file");
  const chips = within(document.querySelector<HTMLElement>(".assistant-attachments")!);
  const title = t("assistant.historyAttachment", {name: "First file"});
  fireEvent.click(chips.getByRole("button", {name: t("assistant.contextPreview", {name: title})}));
  const preview = chips.getByRole("region");
  expect(preview.textContent).toContain("[redacted]");
  expect(preview.textContent).not.toContain("hidden-test-value");
  expect(preview.textContent).not.toContain("not-selected-by-user");
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.click(chips.getByRole("button", {name: t("assistant.remove", {name: title})}));
  expect(document.querySelector(".assistant-composer-context .assistant-context-badge-item")).toBeNull();
  fireEvent.click(
    article.querySelector("summary[aria-label='Attach to next question']")!,
  );
  click("Attach: First file");
  await ask("what happened?");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const request = vi.mocked(api.send).mock.calls[0][2];
  expect(request.attachments.at(-1)).toEqual({
    kind: "history-quote",
    title,
    text: expect.stringContaining("[redacted]"),
  });
  expect(request.attachments.at(-1)!.text.length).toBeLessThanOrEqual(2000);
  expect(JSON.stringify(request)).not.toMatch(
    /hidden-test-value|unselected receipt|not-selected-by-user|skill\.git|delete/,
  );
  expect(request).not.toHaveProperty("tools");
  expect(request.draftRef).toBeUndefined();
  expect(
    vi
      .mocked(api.saveComposer)
      .mock.calls.at(-1)?.[2]
      .attachments.some((a) => a.kind === "history-quote"),
  ).toBe(false);
  await act(async () => reply("ok"));
  await waitFor(() =>
    expect(document.querySelector(".assistant-composer-context .assistant-context-badge-item")).toBeNull(),
  );
  expect(
    document.querySelectorAll(".assistant-transcript article"),
  ).toHaveLength(37);
});

it("does not expose the settings archive or a duplicate memory preview in a live chat", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  store.set(h, {
    handle: h,
    generation: 0,
    messages: [{ role: "assistant", text: "Current conversation" }],
  });
  render(<View />);
  click("Assistant");
  await screen.findByText("Current conversation");
  expect(screen.queryByText("Previous connections")).toBeNull();
  expect(screen.queryByText(/Previous exchanges to include/)).toBeNull();
  expect(api.archives).not.toHaveBeenCalled();
  expect(api.listSavedArchives).not.toHaveBeenCalled();
});

it("formats chat messages as Markdown without interpreting receipts, proposals or HTML", async () => {
  installHistoryWorker();
  const { store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  store.set(h, {
    handle: h,
    generation: 0,
    messages: [
      { role: "user", text: "Highlight **this request**" },
      {
        role: "assistant",
        text: [
          "## Build summary",
          "",
          "- Ready",
          "- No failing checks",
          "",
          "~~~text",
          "status=ready",
          "~~~",
          "",
          "[External](https://example.invalid)",
          "",
          '<img src="https://example.invalid/x" />',
        ].join("\n"),
        receipts: ["# Literal log", '{"legacy":"Old trace"}'],
        proposal: { text: "# Literal change" },
      },
    ],
  });
  render(<View />);
  click("Assistant");
  const heading = await screen.findByRole("heading", { name: "Build summary" });
  const row = within(heading.closest("article.assistant-message")! as HTMLElement);
  await waitFor(() =>
    expect(screen.getByText("this request").closest("strong")).not.toBeNull(),
  );
  expect(row.getAllByRole("listitem")).toHaveLength(2);
  expect(row.getByText("status=ready").closest("pre > code")).not.toBeNull();
  const receipts = within(expandTools(row.getByText("Tools · 2"))).getAllByRole("listitem");
  expect(row.queryByText("# Literal log")).toBeNull();
  receipts.forEach((receipt) => expandTools(within(receipt).getByText("Verified tool result")));
  expect(row.getByText("# Literal log").closest("pre")).not.toBeNull();
  expect(row.getByText('{"legacy":"Old trace"}').closest("pre")).not.toBeNull();
  expect(row.getByText("# Literal change").closest("pre")).not.toBeNull();
  expect(row.getByText("External").closest("a")).toBeNull();
  expect(row.getByText('<img src="https://example.invalid/x" />')).toBeTruthy();
  expect(row.queryByRole("img")).toBeNull();
});

it("keeps source Help in the open panel timeline but not across closing and reopening it", async () => {
  installHistoryWorker();
  const { webcrypto } = await import("node:crypto");
  vi.stubGlobal("crypto", webcrypto);
  const { api, store, reply } = fixture();
  const project = { id: "p", name: "Fixture", path: "/synthetic/project" };
  const handle = scopeKey(project.id) + "first";
  store.set(handle, {
    handle, generation: 0, messages: [{ role: "user", text: "Earlier question" }],
    composer: { intent: "screen.help", question: "My own draft", attachments: [] },
  });
  const path = ".goga/pipelines/development.yml";
  const text = "name: Development\n---\nimplement:\n  title: Implementation\n";
  const save = vi.fn();
  Object.assign(window.goga, {
    listProjectPipelines: async () => ["development", "another"].map(name => ({
      name, path: `.goga/pipelines/${name}.yml`, editable: true,
    })),
    readProjectDocument: async (_owner: string, target: { name: string }) => ({
      relativePath: `.goga/pipelines/${target.name}.yml`, text, version: "b".repeat(64), exists: true,
    }),
    saveProjectDocument: save,
  });
  render(
    <AssistantProvider owner={project.id} label="Fixture" screen="project-settings"
      section="pipelines" settings={() => {}} navigate={() => {}}>
      <AssistantHeader />
      <ProjectFlatDocuments kind="pipeline" project={project} store={createSettingsDocuments()} />
    </AssistantProvider>,
  );
  click("Assistant");
  await screen.findByText("Earlier question");
  const dock = () => within(screen.getByRole("complementary", { name: t("assistant.name") }));
  const header = () => within(dock().getByRole("button", { name: t("assistant.close") }).closest(".assistant-heading")!);
  const clear = () => header().getByRole("button", { name: t("assistant.clear") });
  const hint = (title: string) => dock().queryByRole("region", { name: title });
  const catalog = screen.getByRole("button", { name: "Pipeline catalog assistant" });
  expect(hint("How can I help with pipelines?")).toBeNull();
  expect(clear().closest(".assistant-heading")).not.toBeNull();
  click(t("assistant.close"));
  fireEvent.click(catalog);
  await screen.findByText("Earlier question");
  await dock().findByRole("button", { name: t("assistant.remove", { name: ".goga/pipelines/" }) });
  const catalogGuide = await dock().findByRole("region", { name: "How can I help with pipelines?" });
  const catalogClear = within(catalogGuide).getByRole("button", { name: t("assistant.clear") });
  expect(dock().getAllByRole("button", { name: t("assistant.clear") })).toEqual([clear(), catalogClear]);
  expect(catalogClear.textContent).toContain(t("assistant.clear"));
  expect(catalogClear.matches(".primary, .danger")).toBe(false);
  expect(dock().getByRole("textbox", { name: t("assistant.question") })).toHaveProperty("value", "My own draft");
  act(() => setLocale("ru"));
  expect(hint("Чем помочь с конвейерами?")).not.toBeNull();
  click(t("project.file2", { path }));
  const file = await screen.findByRole("button", { name: t("assistantPlaces.document") });
  await waitFor(() => expect(file).toHaveProperty("disabled", false));
  fireEvent.click(file);
  await dock().findByRole("button", { name: t("assistant.remove", { name: path }) });
  const fileGuide = await dock().findByRole("region", { name: "development.yml" });
  expect(hint("Чем помочь с конвейерами?")).toBeNull();
  const hintClear = within(fileGuide).getByRole("button", { name: t("assistant.clear") });
  expect(dock().getAllByRole("button", { name: t("assistant.clear") })).toEqual([clear(), hintClear]);
  expect(hintClear.textContent).toContain(t("assistant.clear"));
  click(t("project.file2", { path: ".goga/pipelines/another.yml" }));
  const otherFile = await screen.findByRole("button", { name: t("assistantPlaces.document") });
  await waitFor(() => expect(otherFile).toHaveProperty("disabled", false));
  expect(dock().getByRole("button", { name: t("assistant.remove", { name: path }) })).toBeTruthy();
  expect(hint("another.yml")).toBeNull();
  click(t("project.file2", { path }));
  const originalFile = await screen.findByRole("button", { name: t("assistantPlaces.document") });
  await waitFor(() => expect(originalFile).toHaveProperty("disabled", false));
  expect(api.send).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", { name: t("assistant.send") }));
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(vi.mocked(api.send).mock.calls[0][2]).toMatchObject({
    question: "My own draft", intent: "project.document",
    attachments: [{ kind: "pipeline", title: path, text }],
  });
  const historical = dock().getByRole("region", { name: "development.yml" });
  expect(within(historical).queryByRole("button", { name: t("assistant.clear") })).toBeNull();
  expect(clear()).toHaveProperty("disabled", false);
  await act(async () => reply("All done"));
  await dock().findByText("All done");
  expect(clear()).toHaveProperty("disabled", false);
  await act(async () => { fireEvent.click(originalFile); });
  await waitFor(() => expect(dock().getAllByRole("region", { name: "development.yml" })).toHaveLength(2));
  const twoGuides = dock().getAllByRole("region", { name: "development.yml" });
  expect(within(twoGuides[0]!).queryByRole("button", { name: t("assistant.clear") })).toBeNull();
  expect(within(twoGuides[1]!).getByRole("button", { name: t("assistant.clear") })).toBeTruthy();
  const answer = dock().getByText("All done");
  expect(twoGuides[0]!.compareDocumentPosition(answer) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(answer.compareDocumentPosition(twoGuides[1]!) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(api.send).toHaveBeenCalledOnce();
  click(t("assistant.close"));
  fireEvent.click(originalFile);
  await screen.findByText("All done");
  await dock().findByRole("region", { name: "development.yml" });
  expect(dock().getByText("Earlier question")).toBeTruthy();
  click(t("assistant.close"));
  click(t("assistant.name"));
  await screen.findByText("All done");
  expect(hint("development.yml")).toBeNull();
  expect(hint("Чем помочь с конвейерами?")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: t("assistant.connection") }), {
    target: { value: "second" },
  });
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(project.id, "second"));
  expect(hint("development.yml")).toBeNull();
});

it("reuses the catalog toolbar icon to attach the selected file after the folder is already attached", async () => {
  installHistoryWorker();
  const { api, store, reply } = fixture();
  const project = { id: "p", name: "Fixture", path: "/synthetic/project" };
  const handle = scopeKey(project.id) + "first";
  store.set(handle, { handle, generation: 0, messages: [],
    backend: "opencode-native-exa", nativeStockExecution: true });
  const path = ".goga/pipelines/worker.yml";
  const fileText = "name: Test sentinel that must not be sent";
  Object.assign(window.goga, {
    listProjectPipelines: async () => [{ name: "worker", path, editable: true }],
    readProjectDocument: async () => ({ relativePath: path, text: fileText, version: "b".repeat(64), exists: true }),
  });
  render(
    <AssistantProvider owner={project.id} label="Fixture" screen="project-settings"
      section="pipelines" settings={() => {}} navigate={() => {}}>
      <ProjectFlatDocuments kind="pipeline" project={project} store={createSettingsDocuments()} />
    </AssistantProvider>,
  );
  const toolbar = await screen.findByRole("button", { name: "Pipeline catalog assistant" });
  fireEvent.click(toolbar);
  await screen.findByRole("group", { name: "Folder" });
  click(t("project.file2", { path }));
  await waitFor(() => expect(screen.getByRole("button", { name: t("assistantPlaces.document") }))
    .toHaveProperty("disabled", false));
  fireEvent.click(toolbar);
  const fileBadge = await screen.findByRole("group", { name: "File" });
  expect(within(fileBadge).getByText("worker.yml")).toBeDefined();
  expect(screen.getByRole("group", { name: "Folder" })).toBeDefined();
  expect(toolbar.getAttribute("aria-label")).toBe("Attach selected pipeline: worker.yml");
  await act(async () => fireEvent.click(toolbar));
  expect(screen.getAllByRole("group", { name: "File" })).toEqual([fileBadge]);
  expect(api.send).not.toHaveBeenCalled();
  await ask("Use the folder and the selected file");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(vi.mocked(api.send).mock.calls[0][2]).toMatchObject({
    attachments: [],
    nativeContext: [{ kind: "pipeline-catalog" }, { kind: "pipeline-file", path }],
  });
  expect(JSON.stringify(vi.mocked(api.send).mock.calls[0][2])).not.toContain(fileText);
  await act(async () => reply("Received both references"));
});

it("opens an oversized pipeline as a path only and can replace it with a masked selection", async () => {
  installHistoryWorker();
  const { EditorState } = await import("@codemirror/state");
  const { DocumentHelp } = await import("../src/renderer/assistant/ProjectDocumentHelp");
  const { api, reply } = fixture();
  const store = createSettingsDocuments(), path = ".goga/pipelines/report.yml";
  const source = { scope: "project" as const, projectId: "p", target: { kind: "pipeline" as const, name: "report" } };
  const privateValue = "not-for-the-model";
  const text = "env:\n  CUSTOMER: " + privateValue + "\n" + "# Notes\n".repeat(2500);
  store.createPipeline("p", "report", []);
  store.edit(source, text);
  let state = EditorState.create({ doc: text });
  render(
    <AssistantProvider owner="p" label="Fixture" screen="project-settings" settings={() => {}} navigate={() => {}}>
      <DocumentHelp source={source} path={path} store={store} editor={() => ({ state }) as any} ready />
    </AssistantProvider>,
  );
  const file = screen.getByRole("button", { name: t("assistantPlaces.document") });
  fireEvent.click(file);
  await screen.findByRole("heading", { name: "report.yml" });
  const note = await screen.findByText("Only the path is attached, not the file contents. To share unsaved edits, select a smaller passage in the editor and use the assistant icon again.");
  expect(api.send).not.toHaveBeenCalled();
  expect(document.querySelector(".assistant-dock")!.textContent).not.toContain(privateValue);
  await ask("Discuss the saved file");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  const prompt = vi.mocked(api.send).mock.calls[0][2];
  expect(prompt.attachments).toEqual([{ kind: "pipeline.path", title: path, text: path }]);
  expect(prompt.draftRef).toBeUndefined();
  await act(async () => reply("Received the path"));
  expect(note.isConnected).toBe(false); // The sent path is no longer pinned to the composer.
  const from = text.indexOf(privateValue);
  state = state.update({ selection: { anchor: from, head: from + privateValue.length } }).state;
  fireEvent.click(file);
  const fragment = await screen.findByRole("group", { name: t("assistant.contextFragment") });
  fireEvent.click(within(fragment).getByRole("button", {name: /^Preview /}));
  expect(within(fragment).getByRole("region").textContent).toBe("[redacted]");
  expect(note.isConnected).toBe(false);
  expect(document.querySelector(".assistant-dock")!.textContent).not.toContain(privateValue);
});

it("clears immediately from the header beside Close even while the pipeline hint is visible", async () => {
  const { api, store } = fixture();
  const handle = scopeKey(owner("B")) + "first";
  const otherHandle = scopeKey(owner("A")) + "first";
  store.set(handle, { handle, generation: 0, messages: [{ role: "user", text: "Older question" }] });
  store.set(otherHandle, { handle: otherHandle, generation: 0, messages: [{ role: "user", text: "Other history" }] });
  render(<View />);
  const guide = await openPipelineHint();
  await screen.findByText("Older question");
  const input = screen.getByRole("textbox", { name: t("assistant.question") });
  fireEvent.change(input, { target: { value: "Unsent draft" } });
  const close = screen.getByRole("button", { name: t("assistant.close") });
  const clear = within(close.closest(".assistant-heading")!).getByRole("button", { name: t("assistant.clear") });
  expect(hintClear(guide)).not.toBe(clear);
  clear.focus();
  fireEvent.click(clear);
  await waitFor(() => expect(api.beginReset).toHaveBeenCalledExactlyOnceWith(handle, 0, true));
  expect(screen.queryByText("Older question")).toBeNull();
  expect(screen.queryByRole("button", { name: t("assistant.clearUndo") })).toBeNull();
  expect(screen.getByRole("region", { name: pipelineHintTitle })).toBe(guide);
  expect(document.activeElement).toBe(input);
  expect(input).toHaveProperty("value", "Unsent draft");
  expect(api.clear).not.toHaveBeenCalled();
  expect(api.undoReset).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
  expect(store.get(otherHandle)?.messages).toEqual([{ role: "user", text: "Other history" }]);
  expect(store.get(handle)?.composer?.question).toBe("Unsent draft");
});

it("does not announce a previous clear as part of a subsequent failed turn", async () => {
  const { api, store } = fixture();
  const handle = scopeKey(owner("B")) + "first";
  store.set(handle, { handle, generation: 0, messages: [{ role: "user", text: "Old turn" }] });
  vi.mocked(api.send).mockRejectedValueOnce(Error("Model unavailable"));
  render(<View />);
  click("Assistant");
  await screen.findByText("Old turn");
  click(t("assistant.clear"));
  expect(await screen.findByText(t("assistant.clearExpired"))).toBeTruthy();
  await ask("New turn");
  await screen.findByText("Model unavailable");
  expect(screen.queryByText(t("assistant.clearExpired"))).toBeNull();
  expect(api.beginReset).toHaveBeenCalledTimes(1);
});

it("keeps the saved draft when reopening the same chat before the header clear response arrives", async () => {
  const { api, store, reply } = fixture();
  const handle = scopeKey(owner("B")) + "first";
  const otherHandle = scopeKey(owner("A")) + "first";
  store.set(handle, { handle, generation: 0, messages: [{ role: "user", text: "Older question" }] });
  store.set(otherHandle, { handle: otherHandle, generation: 0, messages: [],
    composer: { question: "Different draft", intent: "screen.help", attachments: [] } });
  const reset = api.beginReset;
  let release!: () => void;
  const waitForReply = new Promise<void>(resolve => { release = resolve; });
  api.beginReset = vi.fn(async (h, g, immediate?: true) => {
    const next = await reset(h, g, immediate);
    await waitForReply;
    return next;
  });
  render(<View />);
  click("Assistant");
  await screen.findByText("Older question");
  const question = () => screen.getByRole("textbox", { name: t("assistant.question") });
  try {
    fireEvent.change(question(), { target: { value: "Keep this saved draft" } });
    click(t("assistant.clear"));
    await waitFor(() => expect(store.get(handle)?.generation).toBe(1));
    click("Workspace A");
    await waitFor(() => expect(question()).toHaveProperty("value", "Different draft"));
    click("Workspace B");
    await waitFor(() => expect(question()).toHaveProperty("value", "Keep this saved draft"));
    expect(screen.queryByText("Older question")).toBeNull();
    expect(screen.queryByRole("button", { name: t("assistant.clearUndo") })).toBeNull();
    await ask("New generation request");
    await waitFor(() => expect(api.send).toHaveBeenCalledExactlyOnceWith(handle, 1,
      expect.objectContaining({ question: "New generation request" })));
  } finally {
    await act(async () => release());
  }
  expect(api.cancel).not.toHaveBeenCalled();
  await act(async () => reply("New generation reply"));
  expect(await screen.findByText("New generation reply")).toBeTruthy();
});

it("preserves a new draft when a debounced old-generation save is stale during clear", async () => {
  const { api, store } = fixture();
  const handle = scopeKey(owner("B")) + "first";
  store.set(handle, { handle, generation: 0, messages: [{ role: "user", text: "Older question" }] });
  const reset = api.beginReset;
  const save = api.saveComposer;
  let commit!: () => void, release!: () => void;
  const waitForCommit = new Promise<void>(resolve => { commit = resolve; });
  const waitForReply = new Promise<void>(resolve => { release = resolve; });
  api.beginReset = vi.fn(async (h, g, immediate?: true) => {
    await waitForCommit;
    const next = await reset(h, g, immediate);
    await waitForReply;
    return next;
  });
  api.saveComposer = vi.fn(async (h, g, draft) => {
    if (store.get(h)?.generation !== g) throw Error("Stale draft generation");
    return save(h, g, draft);
  });
  render(<View />);
  click("Assistant");
  await screen.findByText("Older question");
  const draft = () => screen.getByRole("textbox", { name: t("assistant.question") });
  try {
    click(t("assistant.clear"));
    await waitFor(() => expect(api.beginReset).toHaveBeenCalledExactlyOnceWith(handle, 0, true));
    click("Workspace A");
    await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("A"), "first"));
    click("Workspace B");
    await screen.findByText("Older question");
    await act(async () => commit());
    await waitFor(() => expect(store.get(handle)?.generation).toBe(1));
    fireEvent.change(draft(), { target: { value: "New edit during clear" } });
    expect(screen.getByRole("button", { name: t("assistant.send") })).toHaveProperty("disabled", true);
    await waitFor(() => expect(api.saveComposer).toHaveBeenCalledWith(handle, 0,
      expect.objectContaining({ question: "New edit during clear" })));
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    await act(async () => { commit(); release(); });
  }
  expect(screen.queryByText("Older question")).toBeNull();
  expect(draft()).toHaveProperty("value", "New edit during clear");
  await waitFor(() => expect(store.get(handle)?.composer?.question).toBe("New edit during clear"));
  expect(screen.getByRole("button", { name: t("assistant.send") })).toHaveProperty("disabled", false);
  expect(api.send).not.toHaveBeenCalled();
});

it.each(["expire", "undo", "send"] as const)("keeps hint-initiated Undo available until %s", async outcome => {
  installHistoryWorker();
  const { api, store, reply } = fixture();
  const project = { id: "p", name: "Fixture", path: "/synthetic/project" };
  const handle = scopeKey(project.id) + "first";
  store.set(handle, { handle, generation: 0, messages: [{ role: "user", text: "Older question" }] });
  Object.assign(window.goga, { listProjectPipelines: async () => [] });
  render(
    <AssistantProvider owner={project.id} label="Fixture" screen="project-settings"
      section="pipelines" settings={() => {}} navigate={() => {}}>
      <ProjectFlatDocuments kind="pipeline" project={project} store={createSettingsDocuments()} />
    </AssistantProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Pipeline catalog assistant" }));
  const intro = () => screen.queryByRole("region", { name: "How can I help with pipelines?" });
  const guide = await screen.findByRole("region", { name: "How can I help with pipelines?" });
  const header = within(screen.getByRole("button", { name: t("assistant.close") }).closest(".assistant-heading")!);
  const trigger = hintClear(guide);
  const headerTrigger = header.getByRole("button", { name: t("assistant.clear") });
  expect(screen.getAllByRole("button", { name: t("assistant.clear") })).toEqual([headerTrigger, trigger]);
  expect(trigger.textContent).toContain(t("assistant.clear"));
  vi.useFakeTimers();
  try {
    await act(async () => {
      trigger.focus();
      fireEvent.click(trigger);
      // A double click must start the same reset only once.
      fireEvent.click(trigger);
    });
    for (const seconds of [5, 4, 3, 2, 1]) {
      if (seconds !== 5) await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
      expect(intro()).toBe(guide);
      const headerUndo = header.getByRole("button", { name: t("assistant.clearUndo") });
      const hintUndo = within(guide).getByRole("button", { name: t("assistant.clearUndo") });
      expect(headerUndo).toBe(headerTrigger);
      expect(hintUndo).toBe(trigger);
      expect(document.activeElement).toBe(trigger);
      expect(headerUndo.textContent).toContain(t("assistant.clearSeconds", { seconds }));
      expect(hintUndo.textContent).toContain(t("assistant.clearSeconds", { seconds }));
      expect(screen.getAllByRole("button", { name: t("assistant.clearUndo") })).toEqual([headerUndo, hintUndo]);
      expect(screen.getByText("Older question")).toBeTruthy();
    }
    if (outcome === "undo") {
      await act(async () => {
        fireEvent.click(trigger);
        fireEvent.click(headerTrigger);
      });
      expect(intro()).toBe(guide);
      expect(screen.getAllByRole("button", { name: t("assistant.clear") })).toEqual([headerTrigger, trigger]);
      expect(document.activeElement).toBe(trigger);
      expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
      expect(screen.getByText("Older question")).toBeTruthy();
      expect(api.beginReset).toHaveBeenCalledOnce();
      expect(api.undoReset).toHaveBeenCalledExactlyOnceWith(handle, 1, "reset-0");
      return;
    }
    if (outcome === "send") {
      const input = screen.getByRole("textbox", { name: t("assistant.question") });
      fireEvent.change(input, { target: { value: "Next task" } });
      await act(async () => { click("Send"); });
      const historical = intro();
      expect(historical).not.toBeNull();
      expect(within(historical!).queryByRole("button", { name: t("assistant.clearUndo") })).toBeNull();
      expect(screen.getByRole("button", { name: "Undo" }).closest(".assistant-heading")).not.toBeNull();
      expect(header.getByRole("button", { name: t("assistant.clear") })).toHaveProperty("disabled", false);
      await act(async () => reply("New answer"));
    }
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    if (outcome === "send") expect(screen.queryByText(t("assistant.clearExpired"))).toBeNull();
    if (outcome === "expire") expect(screen.getByText(t("assistant.clearExpired"))).toBeTruthy();
    expect(intro()).not.toBeNull();
    expect(within(intro()!).queryByRole("button", { name: t("assistant.clear") })).toBeNull();
    if (outcome === "expire") expect(intro()).toBe(guide);
    expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
    if (outcome === "expire") expect(header.getByRole("button", { name: "Clear conversation" })).toHaveProperty("disabled", true);
    expect(screen.queryByText("Older question")).toBeNull();
    expect(api.beginReset).toHaveBeenCalledOnce();
    expect(api.undoReset).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it.each(["none", "running", "complete"] as const)("keeps Help at Undo expiry without restoring the old history; new turn = %s", async (newTurn) => {
  installHistoryWorker();
  const { api, reply } = fixture();
  const project = { id: "p", name: "Fixture", path: "/synthetic/project" };
  Object.assign(window.goga, { listProjectPipelines: async () => [] });
  render(
    <AssistantProvider owner={project.id} label="Fixture" screen="project-settings"
      section="pipelines" settings={() => {}} navigate={() => {}}>
      <ProjectFlatDocuments kind="pipeline" project={project} store={createSettingsDocuments()} />
    </AssistantProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Pipeline catalog assistant" }));
  const title = "How can I help with pipelines?";
  await screen.findByRole("heading", { name: title });
  expect(screen.getByRole("button", { name: "Clear conversation" })).toHaveProperty("disabled", true);
  await ask("First question");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  const historical = screen.getByRole("region", { name: title });
  expect(within(historical).queryByRole("button", { name: t("assistant.clear") })).toBeNull();
  await act(async () => reply("First answer"));
  await screen.findByText("First answer");
  expect(screen.getByRole("region", { name: title })).toBeTruthy();
  click("Close assistant");
  fireEvent.click(screen.getByRole("button", { name: "Pipeline catalog assistant" }));
  const hint = await screen.findByRole("region", { name: title });
  vi.useFakeTimers();
  try {
    await act(async () => { fireEvent.click(hintClear(hint)); });
    expect(within(hint).getByRole("button", { name: "Undo" })).toBeTruthy();
    const input = screen.getByRole("textbox", { name: t("assistant.question") });
    if (newTurn !== "none") {
      fireEvent.change(input, { target: { value: "Another question" } });
      await act(async () => { click("Send"); });
      if (newTurn === "complete") await act(async () => reply("Another answer"));
    }
    const header = screen.getByRole("button", { name: "Close assistant" }).closest<HTMLElement>(".assistant-heading")!;
    const undo = within(header).getByRole("button", { name: "Undo" });
    act(() => undo.focus());
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    const surviving = screen.getByRole("region", { name: title });
    expect(within(surviving).queryByRole("button", { name: t("assistant.clear") })).toBeNull();
    expect(screen.queryByText("First answer")).toBeNull();
    expect(document.activeElement).toBe(newTurn === "complete"
      ? screen.getByRole("button", { name: "Clear conversation" }) : input);
    if (newTurn === "running") await act(async () => reply("Another answer"));
  } finally {
    vi.useRealTimers();
  }
});

it.each([true, false])("keeps Processes Help local to the visible topic (configured connection: %s)", async configured => {
  const {api, store} = fixture();
  if (!configured) vi.mocked(api.listConnections).mockResolvedValue([]);
  const topic = owner("B");
  function panel(scope: ScopeRef) {
    return <AssistantProvider owner={scope} label="Fixture" screen="processes" settings={() => {}} navigate={() => {}}>
      <AssistantHeader />
      <ProcessesHelp owner={scope} />
    </AssistantProvider>;
  }
  const {rerender} = render(panel(topic));
  click("Processes assistant");
  const title = t("assistantPlaces.processesTitle");
  await screen.findByRole("region", {name:title});
  if (configured) {
    expect(api.open).toHaveBeenCalledWith(topic, "first");
    const saved = store.get(scopeKey(topic) + "first");
    expect(saved?.messages).toEqual([]);
    expect(JSON.stringify(saved)).not.toContain(title);
  } else {
    expect(screen.getByRole("option", {name:t("assistant.noConnection")})).toBeDefined();
    click(t("assistant.close"));
    await act(async () => click(t("assistant.name")));
    expect(screen.queryByRole("region", {name:title})).toBeNull();
    await act(async () => click("Processes assistant"));
    await act(async () => click("Processes assistant"));
    expect(screen.getAllByRole("region", {name:title})).toHaveLength(1);
    for (const name of ["Pipelines", "Workflows", "Profiles"])
      expect(screen.getAllByRole("button", {name:"Remove " + name})).toHaveLength(1);
  }
  rerender(panel(topic.projectId));
  if (configured) await waitFor(() => expect(api.open).toHaveBeenCalledWith(topic.projectId, "first"));
  else {
    expect(api.open).not.toHaveBeenCalled();
    expect(api.saveComposer).not.toHaveBeenCalled();
    expect(store.size).toBe(0);
  }
  expect(screen.queryByRole("region", {name:title})).toBeNull();
  expect(screen.queryByRole("button", {name:"Preview Profiles"})).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
});

it.each([
  {stock:false, setup:false}, {stock:true, setup:false}, {stock:false, setup:true}, {stock:true, setup:true},
])("honors local folder removal after connecting (stock: $stock, via settings: $setup)", async ({stock, setup}) => {
  const {api, store} = fixture();
  const list = vi.mocked(api.listConnections);
  const connections = await list();
  list.mockResolvedValue([]);
  const topic = owner("B");
  const handle = scopeKey(topic) + "first";
  store.set(handle, {handle, generation:0, messages:[],
    ...(stock && {backend:"opencode-native-exa", nativeStockExecution:true}),
    ...(!setup && {composer:{question:"Earlier draft", intent:"screen.help", locale:"en",
      attachments:[{kind:"workflow-catalog", title:".goga/workflows/", text:".goga/workflows/"}]}}),
  });
  const note = {kind:"fragment", title:"Explicit note", text:"An unrelated user selection"};
  render(<AssistantProvider owner={topic} label="Fixture" screen="processes" settings={() => {}} navigate={() => {}}>
    <AssistantHeader /><ProcessesHelp owner={topic} />
    <AssistantIcon owner={topic} intent="editor.fragments" label="Include note"
      prepare={() => ({title:note.title, text:"", fragments:[note], shareFragments:true})} />
  </AssistantProvider>);
  if (setup) await act(async () => click("Include note"));
  click("Processes assistant");
  const remove = await screen.findByRole("button", {name:"Remove Workflows"});
  fireEvent.click(remove);
  expect(screen.queryByRole("button", {name:"Preview Workflows"})).toBeNull();
  expect(api.open).not.toHaveBeenCalled();
  expect(api.saveComposer).not.toHaveBeenCalled();
  if (setup) click(t("assistant.configure"));
  else if (stock) await act(async () => click("Include note")); // replacing the source must not resurrect a removed folder
  list.mockResolvedValue(connections);
  await act(async () => {
    if (setup) click(t("assistant.name"));
    else window.dispatchEvent(new Event("goga-assistant-connections"));
  });
  if (setup) click(t("assistant.restore"));
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(topic, "first"));
  expect(screen.queryByRole("button", {name:"Preview Workflows"})).toBeNull();
  for (const name of ["Pipelines", "Profiles"])
    expect(screen.getAllByRole("button", {name:"Preview " + name})).toHaveLength(1);
  if (setup) {
    // Reread the exact conversation through the generic composer, which exposes
    // local non-native attachments (the stock payload is text-only on save).
    if (stock) {
      store.set(handle, {...store.get(handle)!, backend:undefined, nativeStockExecution:undefined});
      await act(async () => window.dispatchEvent(new Event("goga-assistant-connections")));
    }
    expect(screen.getByRole("button", {name:"Preview " + note.title})).toBeDefined();
  }
  expect(api.send).not.toHaveBeenCalled();
});

it("restores read-only Help with the visible Undo history and keeps it out of other workspaces", async () => {
  const { api, reply } = fixture();
  const handle = scopeKey(owner("B")) + "first";
  render(<View />);
  await openPipelineHint();
  await ask("A first question for B");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  await act(async () => reply("The answer for B"));
  await screen.findByText("The answer for B");

  click("Prepare pipeline catalog");
  const getRows = () => screen.getAllByRole("region", { name: pipelineHintTitle });
  await waitFor(() => expect(getRows()).toHaveLength(2));
  const active = getRows().at(-1)!;
  await act(async () => fireEvent.click(hintClear(active)));
  expect(getRows()).toHaveLength(2);
  expect(within(getRows()[0]!).queryByRole("button", { name: t("assistant.clearUndo") })).toBeNull();
  await act(async () => fireEvent.click(within(active).getByRole("button", { name: t("assistant.clearUndo") })));
  expect(api.undoReset).toHaveBeenCalledExactlyOnceWith(handle, 1, "reset-0");
  expect(getRows()).toHaveLength(2);
  expect(within(getRows()[0]!).queryByRole("button", { name: t("assistant.clear") })).toBeNull();
  expect(getRows()[0]!.compareDocumentPosition(screen.getByText("The answer for B")) & Node.DOCUMENT_POSITION_FOLLOWING)
    .toBeTruthy();

  click("Workspace A");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("A"), "first"));
  expect(screen.queryByRole("region", { name: pipelineHintTitle })).toBeNull();
  expect(screen.queryByText("The answer for B")).toBeNull();
  expect(api.send).toHaveBeenCalledOnce();
});

it("shows the proposed filename and creates it only on explicit approval, once while pending", async () => {
  installHistoryWorker();
  const { api, reply } = fixture();
  const send = vi.mocked(api.send).getMockImplementation()!;
  vi.mocked(api.send).mockImplementation(async (...args) => {
    const result = await send(...args);
    result.messages.at(-1)!.proposal = {
      name: "demo",
      text: "stages: []",
    };
    return result;
  });
  const approve = vi.fn()
    .mockRejectedValueOnce(new Error("A file with this name already exists."))
    .mockImplementationOnce(() => new Promise<boolean>((resolve) => {
      finish = resolve;
    }));
  let finish!: (created: boolean) => void;
  const intent = "project.document.catalog.pipeline";
  render(
    <AssistantProvider
      owner={owner("B")}
      label="B"
      screen="project"
      section="pipelines"
      settings={() => {}}
      navigate={() => {}}
    >
      <AssistantIcon
        owner={owner("B")}
        intent={intent}
        label="Ask about Pipelines"
        prepare={() => ({
          title: ".goga/pipelines/",
          text: "",
          kind: "pipeline",
          applyDraft: approve,
        })}
      />
    </AssistantProvider>,
  );
  click("Ask about Pipelines");
  expect(api.send).not.toHaveBeenCalled();
  await screen.findByRole("textbox", { name: "Question for the assistant" });
  await ask("Prepare a pipeline");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  await act(async () => reply("A proposed pipeline"));
  const response = await screen.findByText("A proposed pipeline"),
    row = within(response.closest("article")!);
  expect(row.getByText("demo.yml")).toBeTruthy();
  expect(row.getByText("stages: []").closest("pre")).toBeTruthy();
  expect(approve).not.toHaveBeenCalled();
  const create = row.getByRole("button", { name: "Create file" });
  fireEvent.click(create);
  await screen.findByText("A file with this name already exists.");
  expect(approve).toHaveBeenLastCalledWith("stages: []", "demo");
  expect(row.getByText("demo.yml")).toBeTruthy();
  fireEvent.click(create);
  fireEvent.click(create);
  expect(approve).toHaveBeenCalledTimes(2);
  await act(async () => finish(true));
  expect((row.getByRole("button", { name: "File created" }) as HTMLButtonElement).disabled).toBe(true);
});

it.each(["pipeline", "workflow"] as const)("rejects a %s file proposal without creating it or clearing the chat", async (kind) => {
  installHistoryWorker();
  const { api, store, reply } = fixture();
  const send = vi.mocked(api.send).getMockImplementation()!;
  const proposal = { name: "review", text: "stages: []" };
  const proposalId = "a".repeat(64);
  vi.mocked(api.send).mockImplementation(async (...args) => {
    const chat = await send(...args);
    Object.assign(chat.messages.at(-1)!, { proposal, catalogProposalId: proposalId });
    store.set(chat.handle, structuredClone(chat));
    return chat;
  });
  let settle!: () => void;
  api.dismissCatalogProposal = vi.fn(async (h, _g, index) => {
    await new Promise<void>(r => { settle = r; });
    const message = store.get(h)!.messages[index];
    delete message.proposal;
    delete message.catalogProposalId;
    message.dismissedCatalogProposal = proposal.name;
  });
  const create = vi.fn();
  const section = kind + "s";
  const view = render(
    <AssistantProvider owner={owner("B")} label="B" screen="project" section={section}
      settings={() => {}} navigate={() => {}}>
      <AssistantIcon owner={owner("B")} intent={"project.document.catalog." + kind} label="Open catalog assistant"
        prepare={() => ({ title: ".goga/" + section + "/", text: "", kind, applyDraft: create })} />
    </AssistantProvider>
  );
  click("Open catalog assistant");
  await screen.findByRole("textbox", { name: "Question for the assistant" });
  await ask("Suggest a new file");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  await act(async () => reply("A design worth keeping"));
  const article = (await screen.findByText("A design worth keeping")).closest("article")!;
  const row = within(article);
  const reject = row.getByRole("button", { name: "Reject" });
  const accept = row.getByRole("button", { name: "Create file" });
  fireEvent.click(reject);
  fireEvent.click(accept);
  fireEvent.click(reject);
  expect(api.dismissCatalogProposal).toHaveBeenCalledExactlyOnceWith(scopeKey(owner("B")) + "first", 0, 1, proposalId);
  expect(create).not.toHaveBeenCalled();
  await act(async () => settle());
  const notice = "Proposal to create review.yml rejected.";
  await row.findByText(notice);
  expect(row.queryByRole("button", { name: "Create file" })).toBeNull();
  expect(row.queryByText(proposal.text)).toBeNull();
  expect(row.getByText("A design worth keeping")).toBeTruthy();
  expect(screen.getByText("Suggest a new file")).toBeTruthy();
  expect(api.send).toHaveBeenCalledOnce();
  expect(api.beginReset).not.toHaveBeenCalled();
  view.unmount();
  render(<View />);
  click("Assistant");
  await screen.findByText(notice);
  expect(screen.queryByText(proposal.text)).toBeNull();
});

it("restores a named proposal as a preview, without write permission from chat history", async () => {
  installHistoryWorker();
  const { store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  store.set(h, {
    handle: h,
    generation: 0,
    messages: [{
      role: "assistant",
      text: "Previously proposed",
      proposal: { name: "draft-workflow", text: "stages: []" },
    }],
  });
  render(<View />);
  click("Assistant");
  const filename = await screen.findByText("draft-workflow.yml"),
    row = within(filename.closest("article")!);
  expect(row.getByText("Previously proposed")).toBeTruthy();
  expect(row.queryByRole("button", { name: "Create file" })).toBeNull();
});

it("opens a workflow proposal from its toolbar and saves it in the originating topic after approval", async () => {
  installHistoryWorker();
  const { api, reply } = fixture();
  const send = vi.mocked(api.send).getMockImplementation()!;
  const proposal = { name: "demo-review", text: "stages: []\n" };
  vi.mocked(api.send).mockImplementation(async (...args) => {
    const conversation = await send(...args);
    conversation.messages.at(-1)!.proposal = proposal;
    return conversation;
  });
  const project = { id: "B", name: "Example", path: "/synthetic/project" };
  const scope = owner("B") as Exclude<ScopeRef, string>;
  const path = ".goga/workflows/demo-review.yml";
  const row = { path, name: proposal.name, editable: true };
  const files: (typeof row)[] = [];
  const save = vi.fn(async () => {
    files.push(row);
    return {
      text: proposal.text,
      exists: true,
      version: "saved",
      relativePath: path,
    };
  });
  const list = vi.fn(async () => files.slice());
  Object.assign(window.goga, { listProjectWorkflows: list, saveProjectDocument: save });
  const store = createSettingsDocuments();
  render(
    <AssistantProvider
      owner={scope}
      label={project.name}
      screen="project-settings"
      section="workflows"
      settings={() => {}}
      navigate={() => {}}
    >
      <ProjectFlatDocuments kind="workflow" project={project} owner={scope} store={store} />
    </AssistantProvider>,
  );
  fireEvent.click(await screen.findByRole("button", { name: "Create a draft with the assistant" }));
  await screen.findByRole("textbox", { name: "Question for the assistant" });
  expect(api.send).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
  await ask("Draft a review workflow");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(vi.mocked(api.send).mock.calls[0][2]).toMatchObject({
    question: "Draft a review workflow",
    intent: "project.document.catalog.workflow",
    attachments: [{ kind: "workflow", title: ".goga/workflows/" }],
  });
  await act(async () => reply("Prepared a review workflow"));
  expect(await screen.findByText("demo-review.yml")).toBeTruthy();
  expect(save).not.toHaveBeenCalled();
  click("Create file");
  await screen.findByRole("button", { name: "File created" });
  expect(save).toHaveBeenCalledExactlyOnceWith(
    scope, { kind: "workflow", name: proposal.name }, proposal.text, "missing",
  );
  expect(await screen.findByRole("button", { name: "File " + path })).toBeTruthy();
  expect(list.mock.calls).toEqual([[scope], [scope]]);
});

it("keeps history controls, excerpts and cursors fenced by workspace, account, and clear generation", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  store.set(h, {
    handle: h,
    generation: 0,
    messages: [{ role: "assistant", text: "from B only" }],
  });
  render(<View />);
  click("Assistant");
  const row = (await screen.findByText("from B only")).closest("article")!;
  fireEvent.click(
    row.querySelector("button[aria-label='Attach to next question']")!,
  );
  const quote = t("assistant.contextPreview", {name: t("assistant.historyReply")});
  const openQuote = async () => {
    const button = await screen.findByRole("button", {name: quote});
    if (button.getAttribute("aria-expanded") !== "true") fireEvent.click(button);
    return screen.getByRole("region", {name: quote});
  };
  expect((await openQuote()).textContent).toBe("from B only");
  click("Workspace A");
  await waitFor(() =>
    expect(api.open).toHaveBeenCalledWith(owner("A"), "first"),
  );
  expect(document.querySelector(".assistant-composer-context .assistant-context-badge-item")).toBeNull();
  click("Workspace B");
  await within(document.querySelector<HTMLElement>(".assistant-transcript")!).findByText(
    "from B only",
  );
  fireEvent.change(screen.getByRole("combobox", { name: "Connection" }), {
    target: { value: "second" },
  });
  await waitFor(() =>
    expect(api.open).toHaveBeenCalledWith(owner("B"), "second"),
  );
  expect(document.querySelector(".assistant-composer-context .assistant-context-badge-item")).toBeNull();
  fireEvent.change(screen.getByRole("combobox", { name: "Connection" }), {
    target: { value: "first" },
  });
  await within(document.querySelector<HTMLElement>(".assistant-transcript")!).findByText(
    "from B only",
  );
  click("Clear conversation");
  await waitFor(() => expect(api.beginReset).toHaveBeenCalledExactlyOnceWith(h, 0, true));
  // Explicitly selected evidence belongs to the next draft, not the history.
  expect((await openQuote()).textContent).toBe("from B only");
  click("Workspace A");
  await waitFor(() => expect(screen.queryByText("from B only")).toBeNull());
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  click("Workspace B");
  expect((await openQuote()).textContent).toBe("from B only");
  expect(document.querySelector(".assistant-transcript")?.textContent).not.toContain("from B only");
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
});

it("renders a temporary Codex answer without its runtime diagnostic or JSON envelope", async () => {
  const { parseReply } = await import("../src/host/assistant/domain");
  const { cleanCodexPlanAnswer } =
    await import("../src/host/assistant/transport");
  const { api, store } = fixture();
  vi.mocked(api.listConnections).mockResolvedValue([
    {
      id: "temporary-codex",
      name: "Codex",
      agent: "codex",
      auth: "chatgpt",
      lifetime: "session",
      endpoint: "",
      model: "",
      envKeys: [],
    },
  ]);
  const warning =
    "Warning: Model metadata for `gpt-6.2-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
  const answer = "GOGA-CODEX-OK";
  vi.mocked(api.send).mockImplementation(async (h, g, packet) => {
    const chat = store.get(h)!;
    const raw = warning + "\n\n" + JSON.stringify({ answer });
    const reply = parseReply(cleanCodexPlanAnswer(raw, "gpt-6.2-sol"), packet);
    chat.messages.push({ role: "user", text: packet.question }, reply);
    return { ...chat, generation: g };
  });
  render(<View />);
  click("Assistant");
  await screen.findByText("Codex", { selector: "option" });
  await ask("Send one verification reply.");
  const reply = await screen.findByText(answer, {
    selector: ".assistant-message.assistant *",
  });
  expect(reply).toHaveProperty("textContent", answer);
  expect(screen.queryByText(/Model metadata|\{"answer"/)).toBeNull();
});

function expandTools(summary: HTMLElement) {
  const details = summary.closest("details") as HTMLDetailsElement;
  expect(details.open).toBe(false);
  act(() => {
    details.open = true;
    fireEvent(details, new Event("toggle"));
  });
  return details;
}

it("shows the first tool before it finishes and updates the same reply through final Markdown", async () => {
  const { api, reply } = fixture();
  installHistoryWorker();
  let snapshot: AssistantTurnProgress | null = null;
  api.progress = vi.fn(async (_h, _g, _token, last) =>
    snapshot && snapshot.revision !== last ? structuredClone(snapshot) : null,
  );
  api.permissions = vi.fn(() => new Promise<AssistantPermission[]>(() => {})); // Must not block progress.
  const original = api.send;
  const receipt = JSON.stringify({ operation: "workspace_search", path: "src" });
  api.send = vi.fn(async (...args: Parameters<AssistantAPI["send"]>) => {
    const result = await original(...args);
    const answer = result.messages.at(-1)!;
    answer.toolActivity = [
      { id: 11, name: "workspace_search", state: "completed", receipt },
      { id: 12, name: "bash_check", state: "failed" },
    ];
    answer.receipts = [receipt, "Legacy extra"];
    return result;
  });
  render(<View />);
  click("Assistant");
  await ask("Check the workspace");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const [handle, generation, , token] = vi.mocked(api.send).mock.calls[0];
  expect(token).toMatch(/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/);
  expect(within(document.querySelector<HTMLElement>(".assistant-transcript")!).getByText("Check the workspace")).toBeTruthy();
  expect(screen.getByText("Thinking")).toBeTruthy();

  snapshot = {
    revision: 1, text: "",
    tools: [{ id: 11, name: "workspace_search", state: "running" }],
  };
  const summary = await screen.findByText("Tools · 1");
  const bubble = summary.closest("article");
  const tools = expandTools(summary);
  expect(within(tools).getByText("Running")).toBeTruthy();

  const transcript = document.querySelector<HTMLElement>(".assistant-transcript")!;
  Object.defineProperties(transcript, { scrollHeight: { value: 800 }, clientHeight: { value: 220 } });
  transcript.scrollTop = 32;
  fireEvent.scroll(transcript);
  snapshot = {
    revision: 2, text: "Opening **visible partial**",
    tools: [
      { id: 11, name: "workspace_search", state: "completed", receipt },
      { id: 12, name: "bash_check", state: "running" },
    ],
  };
  await screen.findByText("Opening **visible partial**");
  expect(transcript.scrollTop).toBe(32);
  expect(screen.queryByText("Thinking")).toBeNull();
  expect(screen.getByText("Tools · 2").closest("details")).toBe(tools);
  expect(tools.open).toBe(true);
  expect(within(tools).getByText("Completed")).toBeTruthy();
  expect(api.progress).toHaveBeenCalledWith(handle, generation, token, 1);
  expect(screen.queryByText("Legacy extra")).toBeNull();

  await act(async () => reply("## Finished response"));
  const ending = await screen.findByRole("heading", { name: "Finished response" });
  expect(ending.closest("article")).toBe(bubble);
  expect(screen.queryByText("Opening **visible partial**")).toBeNull();
  expect(screen.getByText("Tools · 3").closest("details")).toBe(tools);
  expect(within(tools).getByText("Failed")).toBeTruthy();
  expect(within(tools).queryByText("src")).toBeNull();
  expandTools(within(tools).getAllByRole("listitem")[0].querySelector("summary")!);
  expandTools(within(tools).getAllByRole("listitem")[2].querySelector("summary")!);
  expect(within(tools).getAllByText("src")).toHaveLength(1);
  expect(within(tools).getByText("Legacy extra").closest("pre")).toBeTruthy();
  expect(screen.getAllByText("Check the workspace")).toHaveLength(1);
});

it("shows a verified save and real workspace inspections instead of a generic post-approval status", async () => {
  const { api, reply } = fixture();
  let snapshot: AssistantTurnProgress = {
    revision: 1, text: "Preparing the file.",
    tools: [{ id: 8, name: "patch", state: "running" }],
  };
  api.progress = vi.fn(async (_h, _g, _token, last) =>
    snapshot.revision === last ? null : structuredClone(snapshot));
  render(<View />);
  click("Assistant");
  await ask("Create a file");
  expect(await screen.findByText("Still working")).toBeTruthy();
  snapshot = { ...snapshot, revision: 2, tools: [{ id: 8, name: "patch", state: "completed" }] };
  expect(await screen.findByText("File saved. Continuing the reply…")).toBeTruthy();
  snapshot = { ...snapshot, revision: 3, workspaceReads: 4 };
  expect(await screen.findByText("File saved. Workspace reads and searches: 4")).toBeTruthy();
  await act(async () => reply("File is ready."));
  expect(screen.queryByText("File saved. Workspace reads and searches: 4")).toBeNull();
});

it("keeps streamed text and tools visible until a delayed draft replaces the turn status", async () => {
  const { api, reply } = fixture();
  installHistoryWorker();
  const text = "The file has not been created.";
  const tools = [{ id: 8, name: "workspace_search", state: "completed" }] as const;
  let snapshot: AssistantTurnProgress = { revision: 1, text, tools: [...tools] };
  api.progress = vi.fn(async (_h, _g, _token, last) =>
    last === snapshot.revision ? null : structuredClone(snapshot),
  );
  const send = api.send;
  api.send = vi.fn(async (...args: Parameters<AssistantAPI["send"]>) => {
    const chat = await send(...args);
    Object.assign(chat.messages.at(-1)!, {
      proposal: { name: "demo", text: "stages: []" }, toolActivity: [...tools],
    });
    return chat;
  });
  const create = vi.fn(async () => true);
  render(
    <AssistantProvider owner={owner("B")} label="B" screen="project" section="pipelines"
      settings={() => {}} navigate={() => {}}>
      <AssistantIcon owner={owner("B")} intent="project.document.catalog.pipeline" label="Prepare pipeline"
        prepare={() => ({ title: ".goga/pipelines/", text: "", kind: "pipeline", applyDraft: create })} />
    </AssistantProvider>,
  );
  click("Prepare pipeline");
  await screen.findByRole("textbox", { name: "Question for the assistant" });
  await ask("Prepare a pipeline");
  const preview = await screen.findByText(text);
  const article = preview.closest("article")!;
  const row = within(article);
  const status = row.getByRole("status");
  expect(status.textContent).toBe("Still working");
  const activity = expandTools(row.getByText("Tools · 1"));
  expect(within(activity).getByText("Completed")).toBeTruthy();
  snapshot = { ...snapshot, revision: 2, phase: "preparing-draft" };
  expect(await row.findByText("Preparing a draft")).toBe(status);
  expect(row.getByText(text)).toBe(preview);
  expect(row.queryByRole("button", { name: "Create file" })).toBeNull();

  await act(async () => reply(text));
  expect(row.getAllByRole("button", { name: "Create file" })).toHaveLength(1);
  expect(screen.getAllByText("demo.yml")).toHaveLength(1);
  expect(row.queryByRole("status")).toBeNull();
  expect(row.getByText("Tools · 1").closest("details")).toBe(activity);
  expect(create).not.toHaveBeenCalled();
});

it.each([
  ["create_project_pipeline", "Create a pipeline"],
  ["propose_action", "Prepare action for review"],
] as const)("shows the %s failure on the same Tools row during progress and in the final answer", async (operation, label) => {
  const { api, reply } = fixture();
  const refresh = vi.fn();
  installHistoryWorker();
  const failed = {
    id: 73,
    name: operation,
    state: "failed",
    pipelineCreateFailure: "invalid_yaml",
  } as const;
  let snapshot: AssistantTurnProgress | null = null;
  api.progress = vi.fn(async (_h, _g, _token, last) =>
    snapshot && snapshot.revision !== last ? structuredClone(snapshot) : null,
  );
  const original = api.send;
  api.send = vi.fn(async (...args: Parameters<AssistantAPI["send"]>) => {
    const result = await original(...args);
    result.messages.at(-1)!.toolActivity = [failed];
    return result;
  });
  render(<View onFileCreated={refresh} />);
  click("Assistant");
  await ask("Create the debug pipeline");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  snapshot = {
    revision: 1,
    text: "",
    tools: [{ id: 73, name: operation, state: "running" }],
  };
  const tools = expandTools(await screen.findByText("Tools · 1"));
  expect(within(tools).getByText(label)).toBeTruthy();
  expect(within(tools).getByText("Running")).toBeTruthy();
  expandTools(within(tools).getByText(label));
  snapshot = { revision: 2, text: "", tools: [failed] };
  const reason = t("assistant.pipelineCreateError.invalid_yaml");
  expect(await within(tools).findByText(reason)).toBeTruthy();
  expect(within(tools).getByText("Failed")).toBeTruthy();
  await act(async () => reply("Creation attempt finished"));
  expect(await screen.findByText("Creation attempt finished")).toBeTruthy();
  expect(screen.getByText("Tools · 1").closest("details")).toBe(tools);
  expect(within(tools).getAllByText(reason)).toHaveLength(1);
  expect(refresh).not.toHaveBeenCalled();
});

it.each(["Stop", "Workspace A"])(
  "drops late progress after %s even when an IPC request was already running",
  async (action) => {
    const { api, reply } = fixture();
    let resolveProgress!: (value: AssistantTurnProgress) => void;
    api.progress = vi.fn<NonNullable<AssistantAPI["progress"]>>()
      .mockResolvedValueOnce({ revision: 1, text: "Partial reply", tools: [], phase: "preparing-draft" })
      .mockImplementation(() => new Promise<AssistantTurnProgress>((resolve) => { resolveProgress = resolve; }));
    render(<View />);
    click("Assistant");
    await ask("Ask about B");
    await screen.findByText("Preparing a draft");
    await waitFor(() => expect(resolveProgress).toBeTypeOf("function"));
    click(action);
    if (action === "Workspace A")
      await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
    await act(async () => resolveProgress({
      revision: 2, text: "Late workspace B text", phase: "preparing-draft",
      tools: [{ id: 19, name: "workspace_replace", state: "running" }],
    }));
    expect(screen.queryByText("Late workspace B text")).toBeNull();
    expect(screen.queryByText("Tools · 1")).toBeNull();
    expect(screen.queryByText("Thinking")).toBeNull();
    expect(screen.queryByText("Preparing a draft")).toBeNull();
    if (action === "Stop") {
      expect(api.cancel).toHaveBeenCalledExactlyOnceWith(originalHandle, 0, expect.any(String));
    } else {
      expect(api.cancel).not.toHaveBeenCalled();
      await act(async () => reply("Finished in the original workspace"));
      expect(screen.queryByText("Finished in the original workspace")).toBeNull();
    }
  },
);

it("shows no thinking indicator while the agent awaits a manual approval", async () => {
  const { api, reply } = fixture();
  let reviews: AssistantPermission[] = [];
  api.permissions = vi.fn(async () => reviews);
  let snapshot: AssistantTurnProgress | null = null;
  api.progress = vi.fn(async () => snapshot);
  render(<View />);
  click("Assistant");
  await ask("Check approval");
  await screen.findByText("Thinking");
  snapshot = { revision: 1, text: "I checked the file.", tools: [] };
  await screen.findByText("Still working");
  reviews = [{ id: "p", label: "Review copy", detail: "Look at this", mutates: false }];
  await screen.findByText("Look at this");
  await chooseMode("Auto");
  expect(api.decide).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Reject" })).toHaveProperty("disabled", false);
  expect(screen.queryByText("Thinking")).toBeNull();
  expect(screen.queryByText("Still working")).toBeNull();
  click("Approve");
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(questionHandle, 0, "p", true));
  reviews = [];
  await screen.findByText("Still working");
  await act(async () => reply("Done with review"));
  expect(screen.queryByText("Still working")).toBeNull();
});

it("hides draft activity for a live question and does not leave it behind after a failure", async () => {
  const { api, pending } = questionFixture(null);
  let fail!: (error: Error) => void;
  api.send = vi.fn(() => new Promise<AssistantChat>((_resolve, reject) => { fail = reject; }));
  api.progress = vi.fn(async () => ({ revision: 1, phase: "preparing-draft" as const, text: "Draft so far.", tools: [] }));
  render(<View />);
  click("Assistant");
  await ask("Prepare the output");
  await screen.findByText("Preparing a draft");
  pending.value = clarification();
  const card = await screen.findByRole("region", { name: clarificationPrompt });
  expect(screen.queryByText("Preparing a draft")).toBeNull();
  fireEvent.click(within(card).getByRole("radio", { name: "Brief" }));
  fireEvent.click(answerButton(card));
  await screen.findByText("Preparing a draft");
  await act(async () => fail(Error("Connection lost.")));
  await screen.findByText("Connection lost.");
  expect(screen.queryByText("Preparing a draft")).toBeNull();
});

it("undoes in place with Escape, keeping the source, unsent draft and new messages", async () => {
  const { api, store, reply } = fixture();
  const h = scopeKey(owner("B")) + "first";
  store.set(h, { handle: h, generation: 0, messages: [{ role: "assistant", text: "original answer" }] });
  const send = vi.mocked(api.send).getMockImplementation()!;
  vi.mocked(api.send).mockImplementation(async (...args) => {
    const settled = await send(...args);
    const user = settled.messages.find(message => message.role === "user" && message.text === args[2].question);
    if (user) user.attachments = args[2].attachments;
    return settled;
  });
  render(<View />);
  const hint = await openPipelineHint();
  await screen.findByText("original answer");
  const input = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(input, { target: { value: "another question" } });
  const trigger = hintClear(hint);
  fireEvent.click(trigger);
  expect(screen.queryByRole("alertdialog")).toBeNull();
  expect(await within(hint).findByRole("button", { name: "Undo" })).toBe(trigger);
  expect(trigger.textContent).toContain("5 s");
  expect(input).toHaveProperty("value", "another question");
  expect(screen.getByText("Pipeline catalog source")).toBeTruthy();
  expect(screen.getByText("original answer")).toBeTruthy();
  click("Send");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.send).mock.calls[0][1]).toBe(1);
  fireEvent.change(input, { target: { value: "still writing" } });
  fireEvent.keyDown(input, { key: "Escape" });
  await waitFor(() => expect(api.undoReset).toHaveBeenCalledExactlyOnceWith(h, 1, "reset-0"));
  expect(api.cancel).not.toHaveBeenCalled();
  await act(async () => reply("new answer"));
  expect(input).toHaveProperty("value", "still writing");
  expect(screen.getByText("original answer")).toBeTruthy();
  expect(screen.getByText("new answer")).toBeTruthy();
  expect(within(screen.getByText("another question").closest("article")!)
    .getByRole("button", { name: "Preview Pipeline catalog source" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Remove Pipeline catalog source" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Undo" })).toBeNull();
});

it("allows Escape outside the composer to undo only the currently open chat", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  store.set(h, { handle: h, generation: 0, messages: [{ role: "user", text: "saved history" }] });
  render(<View />);
  const hint = await openPipelineHint();
  await screen.findByText("saved history");
  fireEvent.click(hintClear(hint));
  await within(hint).findByRole("button", { name: "Undo" });
  switchConnection("second");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("B"), "second"));
  fireEvent.keyDown(document.body, { key: "Escape" });
  expect(api.undoReset).not.toHaveBeenCalled();
  switchConnection("first");
  await screen.findByRole("button", { name: "Undo" });
  fireEvent.keyDown(document.body, { key: "Escape" });
  await waitFor(() => expect(api.undoReset).toHaveBeenCalledExactlyOnceWith(h, 1, "reset-0"));
});
it("expires only the original history at five seconds, not a subsequent send or draft", async () => {
  const { store, reply, api } = fixture();
  const h = scopeKey(owner("B")) + "first";
  store.set(h, { handle: h, generation: 0, messages: [{ role: "assistant", text: "original answer" }] });
  render(<View />);
  const hint = await openPipelineHint();
  await screen.findByText("original answer");
  vi.useFakeTimers();
  try {
    const trigger = hintClear(hint);
    await act(async () => { fireEvent.click(trigger); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(trigger.textContent).toContain("3 s");
    const headerUndo = within(screen.getByRole("button", { name: "Close assistant" }).closest(".assistant-heading")!)
      .getByRole("button", { name: "Undo" });
    const input = screen.getByRole("textbox", { name: "Question for the assistant" });
    fireEvent.change(input, { target: { value: "new question" } });
    await act(async () => { click("Send"); });
    await act(async () => reply("new answer"));
    fireEvent.change(input, { target: { value: "draft after reset" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(2999); });
    expect(screen.getByText("original answer")).toBeTruthy();
    expect(headerUndo.textContent).toContain("1 s");
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    expect(screen.queryByText("original answer")).toBeNull();
    expect(screen.getByText("new answer")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Clear conversation" })).toBe(headerUndo);
    expect(input).toHaveProperty("value", "draft after reset");
    expect(api.undoReset).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it("sends on Enter, queues during a turn, and preserves the new unsent draft", async () => {
  const { api, reply } = fixture();
  render(<View />);
  click("Assistant");
  const input = await screen.findByRole("textbox", { name: "Question for the assistant" });
  await waitFor(() => expect(api.open).toHaveBeenCalled());
  expect(fireEvent.keyDown(input, { key: "Enter" })).toBe(false);
  expect(fireEvent.keyDown(input, { key: "Enter", repeat: true })).toBe(false);
  expect(fireEvent.keyDown(input, { key: "Enter", shiftKey: true })).toBe(true);
  fireEvent.change(input, { target: { value: "First message" } });
  fireEvent.keyDown(input, { key: "Enter", shiftKey: true });
  fireEvent.keyDown(input, { key: "Enter", isComposing: true, keyCode: 229 });
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  expect(input).toHaveProperty("disabled", false);
  expect(input).toHaveProperty("value", "");
  fireEvent.change(input, { target: { value: "Second message" } });
  fireEvent.keyDown(input, { key: "Enter" });
  fireEvent.change(input, { target: { value: "Third message" } });
  fireEvent.keyDown(input, { key: "Enter", metaKey: true });
  fireEvent.change(input, { target: { value: "Still editing this draft" } });
  const queue = screen.getByRole("region", { name: "Message queue" });
  expect(within(queue).getByText("Second message")).toBeTruthy();
  expect(within(queue).getByText("Third message")).toBeTruthy();
  expect(api.send).toHaveBeenCalledTimes(1);
  await act(async () => reply("First answer"));
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.send).mock.calls[1][2].question).toBe("Second message");
  await act(async () => reply("Second answer"));
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(3));
  expect(vi.mocked(api.send).mock.calls[2][2].question).toBe("Third message");
  await act(async () => reply("Third answer"));
  expect(input).toHaveProperty("value", "Still editing this draft");
  expect(screen.queryByRole("region", { name: "Message queue" })).toBeNull();
});

const directSteeringProfiles = [
  { name: "Codex Account", agent: "codex", auth: "chatgpt", endpoint: "", chatGPTLinked: true, chatGPTAccountId: "test-account" },
  { name: "Codex Custom", agent: "codex", auth: "codex-custom", endpoint: "https://models.example.org/v1" },
  { name: "Qwen", agent: "qwen", endpoint: "http://127.0.0.1:12345/v1" },
] as const;
it.each(directSteeringProfiles.flatMap(profile => (["accepted", "idle"] as const).map(result => ({ ...profile, result }))))(
  "admits two messages into the active $name turn in Auto before the current step finishes ($result)", async ({result, ...profile}) => {
  const { composeOpenCodeAssistant } = await import("../src/host/assistant/opencode-main-composition");
  const { mkdtemp, rm, realpath } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { api: legacy } = fixture();
  vi.mocked(legacy.listConnections).mockResolvedValue([{ ...profile, id: "steer-test", model: "fixture", providerRevision: "revision-one", envKeys: [] }]);
  const home = await mkdtemp(join(await realpath(tmpdir()), "goga-steer-panel-"));
  const inbox: { id: string; text: string; deliver(result: "accepted" | "idle"): void }[] = [];
  const sessionId = "ses_steerFixture";
  let finish!: () => void, ready = false;
  const step = new Promise<void>(resolve => { finish = resolve; });
  const prompt: import("../src/host/assistant/opencode-runtime").OpenCodeRuntimeWorker["session"]["prompt"] = async (_blocks, cb) => {
    cb?.onSteerReady?.((id, blocks, admit) => new Promise(resolve => {
      // Screen metadata is part of the model input, not text the user typed.
      const question = blocks.at(-1);
      expect(question?.type).toBe("text");
      const context = blocks.slice(0, -1);
      expect(context).toEqual([{ type: "text", text: expect.stringContaining('"screen":"Project"') }]);
      inbox.push({ id, text: question?.type === "text" ? question.text : "", deliver: resolve });
      admit?.();
    }));
    ready = true;
    await step;
    cb?.update?.({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "Final diagram" } } });
    return { stopReason: "end_turn" };
  };
  const start: import("../src/host/assistant/opencode-runtime").OpenCodeRuntimeFactory = async () => ({
    session: { sessionId, prompt, cancel: async () => {} }, captureNativeState: async () => Buffer.from("test state"),
    close: async () => {}, qualifyPermission: async () => undefined,
  });
  // Use Desktop's actual direct routing, message journal, progress and projection.
  // Only the live model/worker boundary is controlled, so the current step can be held open.
  const app = composeOpenCodeAssistant(legacy, {
    home, crypto: { seal: s => s, open: s => s }, accountLinked: async () => true,
    accessToken: async () => "fixture", qwenCredential: async () => "fixture", nativeModes: true,
    owner: async () => { throw Error("unexpected fallback"); }, select: () => false, start,
    direct: { select: () => true, start, bind: async () => ({ owner: "test-project",
      workdir: { path: home, dev: 1n, ino: 2n }, checkOwner: async () => {} }) },
  });
  vi.stubGlobal("goga", { assistant: app.assistant });
  const send = vi.spyOn(app.assistant, "send");
  const panel = render(<AssistantProvider owner="test-project" label="Test project" screen="overview"
    navigate={() => {}} settings={() => {}}><AssistantHeader /></AssistantProvider>);
  try {
    click("Assistant");
    await chooseMode("Auto");
    await ask("Draw the process");
    await waitFor(() => expect(ready).toBe(true));
    const input = screen.getByRole("textbox", { name: "Question for the assistant" });
    for (const text of ["Use a dark background", "Label the arrows"]) {
      fireEvent.change(input, { target: { value: text } });
      fireEvent.keyDown(input, { key: "Enter" });
    }
    const transcript = within(document.querySelector<HTMLElement>(".assistant-transcript")!);
    await waitFor(() => expect(inbox.map(row => row.text)).toEqual(["Use a dark background", "Label the arrows"]));
    for (const row of inbox) await transcript.findByText(row.text);
    expect(transcript.getAllByText("Waiting for the agent’s next step")).toHaveLength(2);
    expect(screen.queryByRole("region", { name: "Message queue" })).toBeNull();
    await act(async () => { inbox[0]!.deliver("accepted"); inbox[1]!.deliver(result); });
    await waitFor(() => expect(transcript.queryByText("Waiting for the agent’s next step")).toBeNull());
    const undelivered = "The agent did not receive this message. It was not sent again.";
    expect(Boolean(transcript.queryByText(undelivered))).toBe(result === "idle");
    await act(async () => finish());
    await transcript.findByText("Final diagram");
    for (const row of inbox) expect(transcript.getAllByText(row.text)).toHaveLength(1);
    expect(Boolean(transcript.queryByText(undelivered))).toBe(result === "idle");
    expect(send).toHaveBeenCalledTimes(1);
    expect(legacy.send).not.toHaveBeenCalled();
  } finally {
    panel.unmount();
    for (const row of inbox) row.deliver("idle");
    finish();
    await app.dispose();
    await rm(home, { recursive: true, force: true });
  }
});

it("supplies follow-ups to the same native turn in order and renders them before its answer", async () => {
  const { api, store } = fixture();
  const handle = scopeKey(owner("B")) + "first";
  const origin = { handle, generation: 0, claudeLiveActions: true as const, messages: [] };
  store.set(handle, origin);
  let finish!: (chat: AssistantChat) => void, ack!: (s: "accepted" | "idle") => void;
  vi.mocked(api.send).mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  const steer = vi.fn(async (_h: string, _g: number, _token: string, _id: string, _prompt: AssistantPrompt) =>
    new Promise<"accepted" | "idle">(resolve => { ack = resolve; }));
  Object.assign(api, { steer });
  render(<View />);
  click("Assistant");
  await ask("Initial native request");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const input = screen.getByRole("textbox", { name: "Question for the assistant" });
  for (const text of ["First follow-up", "Second follow-up"]) {
    fireEvent.change(input, { target: { value: text } });
    fireEvent.keyDown(input, { key: "Enter" });
  }
  await waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
  const token = vi.mocked(api.send).mock.calls[0][3];
  const firstId = steer.mock.calls[0][3];
  expect(firstId).toMatch(/^[0-9a-f-]{36}$/);
  expect(steer.mock.calls[0]).toEqual([handle, 0, token, firstId, expect.objectContaining({ question: "First follow-up" })]);
  await act(async () => ack("accepted"));
  await waitFor(() => expect(steer).toHaveBeenCalledTimes(2));
  const secondId = steer.mock.calls[1][3];
  expect(secondId).not.toBe(firstId);
  expect(steer.mock.calls[1]).toEqual([handle, 0, token, secondId, expect.objectContaining({ question: "Second follow-up" })]);
  const transcript = () => document.querySelector(".assistant-transcript")!;
  expect(within(transcript() as HTMLElement).getByText("First follow-up")).toBeTruthy();
  await act(async () => finish({
    ...origin,
    messages: [
      { role: "user", text: "Initial native request", followUps: [
        { id: firstId, text: "First follow-up" },
        { id: secondId, text: "Second follow-up" },
      ] },
      { role: "assistant", text: "Answer after steering" },
    ],
  }));
  // Main can complete the turn before the steering acknowledgement crosses IPC.
  expect(api.send).toHaveBeenCalledTimes(1);
  await act(async () => ack("accepted"));
  await screen.findByText("Answer after steering");
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("region", { name: "Message queue" })).toBeNull();
  expect(Array.from(transcript().querySelectorAll("article")).map(el => el.querySelector(".assistant-markdown")?.textContent)).toEqual([
    "Initial native request", "First follow-up", "Second follow-up", "Answer after steering",
  ]);
});

it.each(["idle", "unknown"] as const)("does not duplicate a %s live delivery when the first answer finishes", async (outcome) => {
  const { api, store, reply } = fixture();
  const handle = scopeKey(owner("B")) + "first";
  store.set(handle, { handle, generation: 0, claudeLiveActions: true, messages: [] });
  let deliver!: () => void;
  const steer = vi.fn(() => new Promise<"idle">((resolve, reject) => {
    deliver = () => outcome === "idle" ? resolve("idle") : reject(Error("transport interrupted"));
  }));
  Object.assign(api, { steer });
  render(<View />);
  click("Assistant");
  await ask("Running first");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const input = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(input, { target: { value: "Next prompt" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(steer).toHaveBeenCalledTimes(1));
  await act(async () => reply("Original answer"));
  expect(api.send).toHaveBeenCalledTimes(1);
  await act(async () => deliver());
  if (outcome === "idle") {
    await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
    expect(vi.mocked(api.send).mock.calls[1][2].question).toBe("Next prompt");
    await act(async () => reply("Follow-up answer"));
  } else {
    await screen.findByText(t("assistant.steerDeliveryUnknown"));
    expect(screen.getByText("Next prompt")).toBeTruthy();
    expect(api.send).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("region", { name: "Message queue" })).toBeNull();
  }
});

it("stops from the composer and preserves queued messages until Resume", async () => {
  const { api, reply, store } = fixture();
  const handle = scopeKey(owner("B")) + "first";
  store.set(handle, { handle, generation: 0, messages: [{ role: "assistant", text: "Earlier reply" }] });
  render(<View />);
  click("Assistant");
  await ask("Running work");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const input = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(input, { target: { value: "Queued work" } });
  fireEvent.click(screen.getByRole("button", { name: "Add to queue" }));
  expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
  fireEvent.keyDown(input, { key: "Escape" });
  expect(api.cancel).toHaveBeenCalledExactlyOnceWith(scopeKey(owner("B")) + "first", 0);
  await act(async () => reply("Late stopped reply"));
  expect(screen.queryByText("Late stopped reply")).toBeNull();
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(within(screen.getByRole("region", { name: "Message queue" })).getByText("Queued work")).toBeTruthy();
  expect(screen.getByRole("button", { name: "Clear conversation" })).toHaveProperty("disabled", false);
  fireEvent.click(screen.getByRole("button", { name: "Resume queue" }));
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.send).mock.calls[1][2].question).toBe("Queued work");
  await act(async () => reply("Resumed answer"));
});

it("finishes the departed turn but pauses its follow-up queue until explicitly resumed in that workspace", async () => {
  const { api, reply } = fixture();
  render(<View />);
  click("Assistant");
  await ask("Running in B");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const input = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(input, { target: { value: "Only for B" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await within(screen.getByRole("region", { name: "Message queue" })).findByText("Only for B");
  click("Workspace A");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("A"), "first"));
  expect(screen.queryByText("Only for B")).toBeNull();
  await act(async () => reply("Finished in B"));
  expect(api.cancel).not.toHaveBeenCalled();
  expect(screen.queryByText("Finished in B")).toBeNull();
  expect(api.send).toHaveBeenCalledTimes(1);
  click("Workspace B");
  const resume = await screen.findByRole("button", { name: "Resume queue" });
  await screen.findByText("Finished in B");
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Only for B")).toBeTruthy();
  fireEvent.click(resume);
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.send).mock.calls[1]).toMatchObject([originalHandle, 0, { question:"Only for B" }]);
  await act(async () => reply("Follow-up also finished in B"));
});

it("keeps a not-yet-dispatched message and a newer draft if saving the composer fails", async () => {
  const { api, reply } = fixture();
  render(<View />);
  click("Assistant");
  const input = await screen.findByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(input, { target: { value: "Original request" } });
  await waitFor(() => expect(api.saveComposer).toHaveBeenCalledWith(
    scopeKey(owner("B")) + "first", 0, expect.objectContaining({ question: "Original request" }),
  ));
  // Reject the pre-dispatch save of the emptied composer, not an earlier typing autosave.
  let fail!: (error: Error) => void;
  vi.mocked(api.saveComposer).mockImplementationOnce(
    () => new Promise<void>((_resolve, reject) => { fail = reject; }),
  );
  click("Send");
  expect(api.saveComposer).toHaveBeenLastCalledWith(
    scopeKey(owner("B")) + "first", 0, expect.objectContaining({ question: "" }),
  );
  fireEvent.change(input, { target: { value: "New draft" } });
  await act(async () => fail(Error("Could not save")));
  expect(api.send).not.toHaveBeenCalled();
  expect(input).toHaveProperty("value", "New draft");
  expect(within(screen.getByRole("region", { name: "Message queue" })).getByText("Original request")).toBeTruthy();
  click("Resume queue");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.send).mock.calls[0][2].question).toBe("Original request");
  await act(async () => reply("Answer"));
  expect(input).toHaveProperty("value", "New draft");
});

it("restores the live draft and pauses only follow-ups if reopening races with persistence", async () => {
  const { api, store, reply } = fixture();
  const key = scopeKey(owner("B")) + "first";
  // Simulate a write still in progress when open reads durable storage.
  let save!: () => void;
  vi.mocked(api.saveComposer).mockImplementationOnce((h, g, draft) =>
    new Promise<void>((resolve) => {
      save = () => {
        const chat = store.get(h)!;
        if (chat.generation === g) chat.composer = draft;
        resolve();
      };
    }),
  );
  render(<View />);
  click("Assistant");
  await ask("Already submitted");
  const input = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(input, { target: { value: "Queued follow-up" } });
  click("Add to queue");
  fireEvent.change(input, { target: { value: "Unsent edit" } });
  click("Workspace A");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("A"), "first"));
  click("Workspace B");
  await screen.findByRole("button", { name: "Resume queue" });
  expect(screen.getByRole("textbox", { name: "Question for the assistant" })).toHaveProperty("value", "Unsent edit");
  expect(within(screen.getByRole("region", { name: "Message queue" })).getByText("Queued follow-up")).toBeTruthy();
  expect(api.send).not.toHaveBeenCalled();
  await act(async () => save());
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.send).mock.calls[0][2].question).toBe("Already submitted");
  await waitFor(() => expect(store.get(key)?.composer?.question).toBe("Unsent edit"));
  await act(async () => reply("After return"));
  await screen.findByText("After return");
  expect(api.send).toHaveBeenCalledTimes(1);
  click("Resume queue");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.send).mock.calls[1][2].question).toBe("Queued follow-up");
  await act(async () => reply("After explicit resume"));
});

it("keeps a stopped queue paused when the next message is added after cancellation settles", async () => {
  const { api, reply } = fixture();
  render(<View />);
  click("Assistant");
  await ask("Only the first is running");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  click("Stop");
  await act(async () => reply("Late reply"));
  const input = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(input, { target: { value: "Added after stop" } });
  click("Add to queue");
  expect(api.send).toHaveBeenCalledTimes(1);
  click("Resume queue");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  await act(async () => reply("Only after resuming"));
});

it.each([
  {
    title: "does not reuse a revoked Auto grant on a queued message",
    revoke: true,
  },
  {
    title:
      "does not revoke or replace a queued Auto grant when reselecting Auto",
    revoke: false,
  },
])("$title", async ({ revoke }) => {
  const { api, reply } = fixture();
  render(<View />);
  click("Assistant");
  await chooseMode("Auto");
  await ask("Started with Auto");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.send).mock.calls[0][2].operationMode).toBe("auto");
  const input = screen.getByRole("textbox", {
    name: "Question for the assistant",
  });
  fireEvent.change(input, {
    target: { value: "Queued with the old Auto grant" },
  });
  fireEvent.keyDown(input, { key: "Enter" });
  click("Stop");
  await act(async () => reply("Stopped"));
  if (revoke) {
    await chooseMode("With approval");
    await expectModeLabel("With approval");
  }
  await chooseMode("Auto");
  await expectModeLabel("Auto");
  await userEvent
    .setup()
    .click(screen.getByRole("button", { name: "Resume queue" }));
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  const queued = vi.mocked(api.send).mock.calls[1][2];
  if (revoke) expect(queued).not.toHaveProperty("operationMode");
  else expect(queued.operationMode).toBe("auto");
  await act(async () => reply("Answer"));
});

it("renders a finished Markdown block before an ACP turn completes, in the same reply as its unfinished tail", async () => {
  const { api, reply } = fixture();
  installHistoryWorker();
  let snapshot: AssistantTurnProgress | null = null;
  api.progress = vi.fn(async (_h, _g, _token, last) =>
    snapshot && snapshot.revision !== last ? structuredClone(snapshot) : null,
  );
  render(<View />);
  click("Assistant");
  await ask("Show a streamed Markdown answer");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  snapshot = { revision: 1, text: "## First section\n\nThe rest is arriv", tools: [] };
  const first = await screen.findByRole("heading", { name: "First section" });
  const article = first.closest("article")!;
  expect(await within(article).findByText("The rest is arriv")).toBeTruthy();
  snapshot = { revision: 2, text: "## First section\n\nThe rest is arriving now", tools: [] };
  await within(article).findByText("The rest is arriving now");
  expect(within(article).getByRole("heading", { name: "First section" })).toBe(first);
  await act(async () => reply("## First section\n\nThe rest is **finished**."));
  expect((await screen.findByText("finished", { selector: "strong" })).closest("article")).toBe(article);
});

it.each(["finish", "stop"] as const)(
  "smooths a long live reply without making %s wait for the pending display",
  async (ending) => {
    stubReducedMotion(false);
    const { api, reply } = fixture();
    let rejectSend!: (reason: Error) => void;
    if (ending === "stop") {
      // A cancelled host request does not write a late response to storage.
      api.send = vi.fn(() => new Promise<AssistantChat>((_resolve, reject) => {
        rejectSend = reject;
      }));
    }
    installHistoryWorker();
    const callbacks = new Map<number, FrameRequestCallback>();
    let nextFrame = 0;
    const schedule = vi.spyOn(window, "requestAnimationFrame").mockImplementation((frame) => {
      callbacks.set(++nextFrame, frame);
      return nextFrame;
    });
    const cancel = vi.spyOn(window, "cancelAnimationFrame").mockImplementation((frame) => {
      callbacks.delete(frame);
    });
    let snapshot: AssistantTurnProgress | null = null;
    api.progress = vi.fn(async (_h, _g, _token, last) =>
      snapshot && snapshot.revision !== last ? structuredClone(snapshot) : null,
    );
    try {
      render(<View />);
      click("Assistant");
      await ask("Show a smooth answer");
      await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
      const live = "The first words appear immediately with a longer continuation that should be revealed gradually.";
      snapshot = { revision: 1, text: live, tools: [] };
      const transcript = document.querySelector<HTMLElement>(".assistant-transcript")!;
      await waitFor(() => expect(transcript.querySelector(".assistant-stream-text")?.textContent).toMatch(/^The /));
      const tail = transcript.querySelector(".assistant-stream-text")!;
      expect(tail.textContent).not.toBe(live);

      if (ending === "stop") {
        click("Stop");
        await waitFor(() => expect(api.cancel).toHaveBeenCalledOnce());
        expect(transcript.querySelector(".assistant-stream-text")).toBeNull();
        act(() => { for (const tick of [...callbacks.values()]) tick(performance.now() + 1_000); });
        expect(transcript.textContent).not.toContain("longer continuation");
        await act(async () => rejectSend(Error("Cancelled")));
        expect(transcript.querySelector(".assistant-stream-text")).toBeNull();
        expect(transcript.textContent).not.toContain("longer continuation");
      } else {
        await act(async () => reply("## Complete answer without waiting"));
        expect(await screen.findByRole("heading", { name: "Complete answer without waiting" })).toBeTruthy();
        expect(transcript.querySelector(".assistant-stream-text")).toBeNull();
      }
    } finally {
      cleanup();
      cancel.mockRestore();
      schedule.mockRestore();
    }
  },
);

it("finishes the interrupted reply explicitly from its checkpoint, in place, without resending or resuming queued commands", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const reason = "The model's context is full.";
  const interrupted = (): AssistantChat => ({
    handle: h, generation: 0,
    messages: [
      { role: "user", text: "Investigate the issue" },
      { role: "assistant", text: "Incomplete turn", toolActivity: [{ id: 1, name: "git_diff", state: "completed" }] },
    ],
    recovery: { id, messageIndex: 1, reason },
  });
  let reject!: (e: Error) => void;
  vi.mocked(api.send).mockImplementationOnce(() => new Promise((_ok, fail) => { reject = fail; }));
  api.progress = vi.fn(async () => ({ revision: 1, text: "Collected answer", tools: [] }));
  let finish!: (c: AssistantChat) => void;
  api.finishFromEvidence = vi.fn(() => new Promise<AssistantChat>(ok => { finish = ok; }));
  render(<View />);
  click("Assistant");
  await ask("Investigate the issue");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const box = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(box, { target: { value: "A queued operation" } });
  click("Add to queue");
  await act(async () => { store.set(h, interrupted()); reject(Error(reason)); });
  const action = await screen.findByRole("button", { name: "Finish from collected results" });
  expect(screen.getAllByText(reason)).toHaveLength(1);
  expect(api.finishFromEvidence).not.toHaveBeenCalled();
  fireEvent.change(box, { target: { value: "Unsent note" } });
  fireEvent.click(action);
  expect(api.finishFromEvidence).toHaveBeenCalledExactlyOnceWith(h, 0, id, expect.any(String));
  expect(screen.getAllByText("Investigate the issue")).toHaveLength(1);
  const transcript = document.querySelector(".assistant-transcript")!;
  expect(transcript.querySelectorAll("article")).toHaveLength(2);
  const checkpointBubble = transcript.querySelectorAll("article")[1];
  await within(checkpointBubble).findByText("Collected answer");
  expect(within(checkpointBubble).getByText(/Tools · 1/)).toBeTruthy();
  const completed = interrupted();
  delete completed.recovery;
  completed.messages[1].text = "Final from evidence";
  await act(async () => finish(completed));
  await screen.findByText("Final from evidence");
  expect(screen.queryByRole("button", { name: "Finish from collected results" })).toBeNull();
  expect(screen.getByRole("button", { name: "Resume queue" })).toBeTruthy();
  expect(box).toHaveProperty("value", "Unsent note");
  expect(api.send).toHaveBeenCalledTimes(1);
});

it("retries a saved request in place after a sign-in failure without draining the queue or losing the draft", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const reason = "Sign in to ChatGPT again.";
  const question = "Investigate the original issue";
  const messages: AssistantChat["messages"] = [
    { role: "user", text: question, attachments: [{ kind: "fragment", title: "Original section", text: "Original evidence" }] },
    { role: "assistant", text: "Incomplete original reply" },
  ];
  const interrupted: AssistantChat = { handle: h, generation: 0, messages, retry: { id, messageIndex: 1, reason } };
  const authFailure = () => Error("Error invoking remote method 'goga:assistant-send': ChatGPTSignInError: " + reason);
  let reject!: (error: Error) => void;
  vi.mocked(api.send).mockImplementationOnce(() => new Promise((_ok, fail) => { reject = fail; }));
  api.progress = vi.fn(async () => ({ revision: 1, text: "Working from the saved request", tools: [] }));
  let retried!: (chat: AssistantChat) => void;
  api.retry = vi.fn<NonNullable<AssistantAPI["retry"]>>()
    .mockRejectedValueOnce(authFailure())
    .mockImplementationOnce(() => new Promise((resolve) => { retried = resolve; }));

  render(<View />);
  click("Assistant");
  await ask(question);
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  const box = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(box, { target: { value: "Queued task" } });
  click("Add to queue");
  fireEvent.change(box, { target: { value: "Keep this unsent note" } });
  await act(async () => { store.set(h, interrupted); reject(authFailure()); });

  const bubble = screen.getByText("Incomplete original reply").closest("article")!;
  expect(await within(bubble).findByRole("button", { name: "Retry request" })).toBeTruthy();
  expect(screen.getAllByText(reason)).toHaveLength(1);
  expect(screen.queryByText(/ChatGPTSignInError|Error invoking/)).toBeNull();
  expect(api.retry).not.toHaveBeenCalled();

  fireEvent.click(within(bubble).getByRole("button", { name: "Retry request" }));
  await within(bubble).findByText("Could not retry the request: " + reason);
  expect(within(bubble).getByRole("button", { name: "Retry request" })).toBeTruthy();
  fireEvent.click(within(bubble).getByRole("button", { name: "Retry request" }));
  expect(api.retry).toHaveBeenCalledTimes(2);
  expect(api.retry).toHaveBeenLastCalledWith(h, 0, id, expect.any(String));
  expect(api.send).toHaveBeenCalledOnce();
  expect(screen.getAllByText(question)).toHaveLength(1);
  const transcript = document.querySelector(".assistant-transcript")!;
  expect(transcript.querySelectorAll("article")).toHaveLength(2);
  expect(screen.queryByRole("button", { name: "Retry request" })).toBeNull();
  await within(bubble).findByText("Working from the saved request");

  await act(async () => retried({
    handle: h, generation: 0, messages: [messages[0], { role: "assistant", text: "Result of retry" }],
  }));
  await within(bubble).findByText("Result of retry");
  expect(screen.getByRole("button", { name: "Resume queue" })).toBeTruthy();
  expect(screen.getByText("Queued task")).toBeTruthy();
  expect(box).toHaveProperty("value", "Keep this unsent note");
  expect(api.send).toHaveBeenCalledOnce();
});

it("pauses queued work when a send returns a saved request for retry", async () => {
  const { api } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  let resolveSend!: (chat: AssistantChat) => void;
  vi.mocked(api.send).mockImplementationOnce(() => new Promise((resolve) => { resolveSend = resolve; }));
  api.retry = vi.fn();
  render(<View />);
  click("Assistant");
  await ask("One request");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  const box = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(box, { target: { value: "Next task" } });
  click("Add to queue");
  await act(async () => resolveSend({
    handle: h, generation: 0,
    messages: [{ role: "user", text: "One request" }, { role: "assistant", text: "Sign-in is required." }],
    retry: { id, messageIndex: 1 },
  }));
  expect(await screen.findByRole("button", { name: "Retry request" })).toBeTruthy();
  expect(screen.getByRole("button", { name: "Resume queue" })).toBeTruthy();
  expect(api.send).toHaveBeenCalledOnce();
  expect(api.retry).not.toHaveBeenCalled();
});

it("retains only the originating editor callback when a retried reply proposes a file", async () => {
  const { api } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const approve = vi.fn(async () => true);
  const user = { role: "user" as const, text: "Prepare a pipeline" };
  vi.mocked(api.send).mockResolvedValueOnce({
    handle: h, generation: 0,
    messages: [user, { role: "assistant", text: "Sign-in is required." }],
    retry: { id, messageIndex: 1 },
  });
  api.retry = vi.fn(async (): Promise<AssistantChat> => ({
    handle: h, generation: 0,
    messages: [user, {
      role: "assistant", text: "Proposed after sign-in",
      proposal: { name: "demo-retried", text: "stages: []" },
    }],
  }));
  render(
    <AssistantProvider owner={owner("B")} label="B" screen="project" section="pipelines"
      settings={() => {}} navigate={() => {}}>
      <AssistantIcon owner={owner("B")} intent="project.document.catalog.pipeline"
        label="Ask about Pipelines" prepare={() => ({
          title: ".goga/pipelines/", text: "", kind: "pipeline", applyDraft: approve,
        })} />
    </AssistantProvider>,
  );
  click("Ask about Pipelines");
  await screen.findByRole("textbox", { name: "Question for the assistant" });
  await ask(user.text);
  fireEvent.click(await screen.findByRole("button", { name: "Retry request" }));
  const result = await screen.findByText("Proposed after sign-in");
  const create = within(result.closest("article")!).getByRole("button", { name: "Create file" });
  expect(approve).not.toHaveBeenCalled();
  fireEvent.click(create);
  await waitFor(() => expect(approve).toHaveBeenCalledExactlyOnceWith("stages: []", "demo-retried"));
});

it("recovers a legacy request as an editable draft without replaying it", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  store.set(h, {
    handle: h, generation: 0,
    messages: [
      { role: "user", text: "An earlier question" },
      { role: "assistant", text: "An earlier answer" },
      {
        role: "user", text: "Original legacy question",
        attachments: [{ kind: "fragment", title: "Legacy evidence", text: "The captured fragment." }],
      },
      { role: "assistant", text: "Old incomplete answer" },
    ],
  });
  api.retry = vi.fn();
  render(<View />);
  click("Assistant");
  const restore = await screen.findByRole("button", { name: "Use as draft" });
  expect(restore.closest("article")?.textContent).toContain("Original legacy question");
  expect(screen.queryByRole("button", { name: "Retry request" })).toBeNull();
  const box = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(box, { target: { value: "Don't replace this draft." } });
  expect(screen.queryByRole("button", { name: "Use as draft" })).toBeNull();
  expect(box).toHaveProperty("value", "Don't replace this draft.");
  fireEvent.change(box, { target: { value: "" } });
  click("Use as draft");
  expect(box).toHaveProperty("value", "Original legacy question");
  expect(document.activeElement).toBe(box);
  expect(document.querySelector(".assistant-attachments")?.textContent).toContain("Legacy evidence");
  expect(api.retry).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

it("keeps an offscreen retry running and shows its result only in the originating chat", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  store.set(h, {
    handle: h, generation: 0,
    messages: [{ role: "user", text: "Saved request" }, { role: "assistant", text: "Interrupted in B" }],
    retry: { id, messageIndex: 1, reason: "Sign in again in B." },
  });
  api.progress = vi.fn(async () => null);
  let finish!: (chat: AssistantChat) => void;
  api.retry = vi.fn(() => new Promise<AssistantChat>((resolve) => { finish = resolve; }));
  render(<View />);
  click("Assistant");
  fireEvent.click(await screen.findByRole("button", { name: "Retry request" }));
  await waitFor(() => expect(api.retry).toHaveBeenCalledExactlyOnceWith(h, 0, id, expect.any(String)));
  click("Workspace A");
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
  expect(api.cancel).not.toHaveBeenCalled();
  const completed: AssistantChat = { handle: h, generation: 0, messages: [{ role: "assistant", text: "Late result in B" }] };
  store.set(h, completed);
  await act(async () => finish(completed));
  expect(screen.queryByText("Late result in B")).toBeNull();
  expect(screen.queryByText("Sign in again in B.")).toBeNull();
  expect(screen.queryByRole("button", { name: "Retry request" })).toBeNull();
  click("Workspace B");
  await screen.findByText("Late result in B");
  expect(api.send).not.toHaveBeenCalled();
});

it("prefers finishing a reply from recorded results to resending it", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  store.set(h, {
    handle: h, generation: 0,
    messages: [{ role: "user", text: "Write an example" }, { role: "assistant", text: "Part of example" }],
    retry: { id, messageIndex: 1 },
    recovery: { id, messageIndex: 1, reason: "Recorded action already ran." },
  });
  api.retry = vi.fn();
  api.finishFromEvidence = vi.fn();
  render(<View />);
  click("Assistant");
  expect(await screen.findByRole("button", { name: "Finish from collected results" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: "Retry request" })).toBeNull();
  expect(api.retry).not.toHaveBeenCalled();
});

it("pauses queued messages when a completed write leaves an unfinished answer", async () => {
  const { api } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const path = ".goga/pipelines/health.yml";
  const receipt = JSON.stringify({ operation: "create_project_pipeline", created: true, path });
  const write = { role: "assistant" as const, text: "Desktop created the pipeline.", receipts: [receipt] };
  const userMessage = { role: "user" as const, text: "Create the pipeline and explain it" };
  const created = vi.fn();
  let interrupted!: (chat: AssistantChat) => void;
  vi.mocked(api.send).mockImplementationOnce(() => new Promise((resolve) => { interrupted = resolve; }));
  api.finishFromEvidence = vi.fn(async () => ({
    handle: h, generation: 0,
    messages: [userMessage, { ...write, text: "The completed pipeline in brief." }],
  }));
  render(<View onFileCreated={created} />);
  click("Assistant");
  await ask(userMessage.text);
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  const box = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(box, { target: { value: "Next task" } });
  click("Add to queue");
  await act(async () => interrupted({
    handle: h, generation: 0, messages: [userMessage, write],
    recovery: { id, messageIndex: 1, reason: "The connection ended." },
  }));

  const action = await screen.findByRole("button", { name: "Finish from collected results" });
  expect(screen.getByRole("button", { name: "Resume queue" })).toBeTruthy();
  expect(within(screen.getByRole("region", { name: "Message queue" })).getByText("Next task")).toBeTruthy();
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(api.finishFromEvidence).not.toHaveBeenCalled();
  expect(created).toHaveBeenCalledExactlyOnceWith(owner("B"), path);

  fireEvent.click(action);
  await screen.findByText("The completed pipeline in brief.");
  expect(api.finishFromEvidence).toHaveBeenCalledExactlyOnceWith(h, 0, id);
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(created).toHaveBeenCalledTimes(1);
  expect(screen.getByText(/Tools · 1/)).toBeTruthy();
  expect(screen.getByRole("button", { name: "Resume queue" })).toBeTruthy();
});

it.each([true, false])("separates a failed finish from the original diagnostic (checkpoint available: %s)", async (retained) => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const reason = "The provider returned an unknown failure.";
  const secondary = "ChatGPT could not finish this response.";
  const messages: AssistantChat["messages"] = [
    { role: "user", text: "Investigate the issue" },
    { role: "assistant", text: "Interrupted B", toolActivity: [{ id: 1, name: "git_diff", state: "completed" }] },
  ];
  store.set(h, { handle: h, generation: 0, messages, recovery: { id, messageIndex: 1, reason } });
  api.finishFromEvidence = vi.fn(async () => {
    if (!retained) store.set(h, { handle: h, generation: 0, messages });
    throw Error(secondary);
  });
  render(<View />);
  click("Assistant");
  const action = await screen.findByRole("button", { name: "Finish from collected results" });
  const bubble = screen.getByText("Interrupted B").closest("article")!;
  fireEvent.click(action);
  const reported = "Could not finish from collected results: " + secondary;
  if (retained) {
    await within(bubble).findByText(reported);
    expect(within(bubble).getByText(reason)).toBeTruthy();
    expect(within(bubble).getByRole("button", { name: "Finish from collected results" })).toBeTruthy();
  } else {
    await waitFor(() => expect(screen.queryByRole("button", { name: "Finish from collected results" })).toBeNull());
    expect(await screen.findByText(reported)).toBeTruthy();
  }
  expect(screen.getAllByText(reported)).toHaveLength(1);
  expect(within(bubble).getByText(/Tools · 1/)).toBeTruthy();
  expect(api.send).not.toHaveBeenCalled();
});

it("keeps an offscreen recovery running and shows its result only in the originating chat", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const prev: AssistantChat = {
    handle: h, generation: 0, messages: [{ role: "assistant", text: "Interrupted B" }],
    recovery: { id, messageIndex: 0, reason: "Failure in B" },
  };
  store.set(h, prev);
  api.progress = vi.fn(async () => null);
  let finish!: (c: AssistantChat) => void;
  api.finishFromEvidence = vi.fn(() => new Promise<AssistantChat>(ok => { finish = ok; }));
  render(<View />);
  click("Assistant");
  const action = await screen.findByRole("button", { name: "Finish from collected results" });
  expect(screen.getByText("Failure in B")).toBeTruthy();
  fireEvent.click(action);
  await waitFor(() => expect(api.finishFromEvidence).toHaveBeenCalledExactlyOnceWith(h, 0, id, expect.any(String)));
  click("Workspace A");
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
  expect(api.cancel).not.toHaveBeenCalled();
  const completed: AssistantChat = { handle: h, generation: 0, messages: [{ role: "assistant", text: "Late in B" }] };
  store.set(h, completed);
  await act(async () => finish(completed));
  expect(screen.queryByText("Late in B")).toBeNull();
  expect(screen.queryByText("Failure in B")).toBeNull();
  expect(screen.queryByRole("button", { name: "Finish from collected results" })).toBeNull();
  click("Workspace B");
  await screen.findByText("Late in B");
  expect(api.send).not.toHaveBeenCalled();
});

it("dismisses only the exact waiting action before clearing without approving or continuing it", async () => {
  const { api, store } = fixture();
  const id = crypto.randomUUID(), h = questionHandle;
  const pending: AssistantChat = {
    handle: h, generation: 0,
    messages: [{ role: "assistant", text: "Waiting for a decision" }],
    interaction: { id, kind: "action", status: "waiting", messageIndex: 0,
      permission: { ...pipelinePermission, id } },
  };
  store.set(h, pending);
  api.resolveInteraction = vi.fn(async (handle, generation, actionId, decision) => {
    expect([handle, generation, actionId, decision]).toEqual([h, 0, id, { kind: "cancel" }]);
    delete pending.interaction;
    return structuredClone(pending);
  });
  api.continueInteraction = vi.fn();
  render(<View dirty={() => false} />);
  click("Assistant");
  await screen.findByRole("button", { name: "Approve" });
  click("Clear conversation");
  const dialog = screen.getByRole("dialog", { name: t("assistant.clearWhileActiveTitle") });
  expect(api.resolveInteraction).not.toHaveBeenCalled();
  fireEvent.click(within(dialog).getByRole("button", { name: "Clear conversation" }));
  await waitFor(() => expect(api.beginReset).toHaveBeenCalledExactlyOnceWith(h, 0, true));
  expect(api.resolveInteraction).toHaveBeenCalledOnce();
  expect(api.continueInteraction).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

it("restores an approval after reopening the chat and continues from its verified receipt without resending", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const permission = { ...pipelinePermission, id, automatic: true as const };
  const restored: AssistantChat = {
    handle: h, generation: 0,
    messages: [
      { role: "user", text: "Create an example" },
      { role: "assistant", text: "Waiting for confirmation" },
    ],
    interaction: { id, kind: "action", status: "waiting", messageIndex: 1, permission },
  };
  store.set(h, restored);
  const receipt = newPipelineReceipt();
  const ready: AssistantChat = {
    ...restored,
    messages: [restored.messages[0], { role: "assistant", text: "Created", receipts: [receipt] }],
    interaction: { ...restored.interaction!, status: "ready" },
  };
  api.resolveInteraction = vi.fn(async () => {
    store.set(h, ready);
    return structuredClone(ready);
  });
  api.continueInteraction = vi.fn(async () => {
    const done: AssistantChat = {
      ...ready,
      interaction: undefined,
      messages: [ready.messages[0], { ...ready.messages[1], text: "Finished after confirmation" }],
    };
    store.set(h, done);
    return structuredClone(done);
  });
  const created = vi.fn();
  render(<View dirty={() => false} onFileCreated={created} />);
  click("Assistant");
  await screen.findByRole("button", { name: "Approve" });
  expect(screen.getByRole("button", { name: "Clear conversation" })).toHaveProperty("disabled", false);
  expect(api.resolveInteraction).not.toHaveBeenCalled();
  click("Assistant");
  click("Assistant");
  const approve = await screen.findByRole("button", { name: "Approve" });
  const reject = screen.getByRole("button", { name: "Reject" });
  const card = approve.closest("section")!;
  expect(within(card).getByText("Approve this action?")).toBeTruthy();
  expect(within(card).getAllByRole("button")).toEqual([reject, approve]);
  expect(approve.classList.contains("primary")).toBe(true);
  expect(reject.classList.contains("primary")).toBe(false);
  fireEvent.click(approve);
  fireEvent.click(approve);
  await screen.findByText("Finished after confirmation");
  expect(api.resolveInteraction).toHaveBeenCalledExactlyOnceWith(h, 0, id, { kind: "action", allow: true });
  expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(h, 0, id);
  expect(created).toHaveBeenCalledExactlyOnceWith(owner("B"), createPipelinePath);
  expect(api.send).not.toHaveBeenCalled();
});

it.each(["file.edit", "workspace_replace"])(
  "keeps the complete %s approval preview keyboard-accessible",
  async (label) => {
    const { api, store } = fixture();
    const h = scopeKey(owner("B")) + "first";
    const id = crypto.randomUUID();
    const detail = "note.txt:1\n" + "− old line\n+ new line\n".repeat(2400) + "+ final change";
    store.set(h, {
      handle: h,
      generation: 0,
      messages: [{ role: "assistant", text: "Waiting for confirmation" }],
      interaction: {
        id, kind: "action", status: "waiting", messageIndex: 0,
        permission: { id, label, detail, path: "note.txt", mutates: true },
      },
    });
    api.resolveInteraction = vi.fn();
    api.continueInteraction = vi.fn();
    render(<View dirty={() => false} />);
    click("Assistant");
    const preview = await screen.findByRole("region", { name: "Proposed file changes" });
    expect(preview.textContent).toBe(detail);
    expect(preview.tabIndex).toBe(0);
    preview.focus();
    expect(document.activeElement).toBe(preview);
    expect(screen.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
    expect(screen.getByRole("button", { name: "Reject" })).toHaveProperty("disabled", false);
    expect(api.resolveInteraction).not.toHaveBeenCalled();
  },
);

it("answers a saved question after returning to its workspace without opening a new user turn", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const question = clarification({ mode: "multiple", id: crypto.randomUUID() });
  const restored: AssistantChat = {
    handle: h, generation: 0,
    messages: [
      { role: "user", text: "Saved original question" },
      { role: "assistant", text: "Waiting for a reply" },
    ],
    interaction: { id: question.id, kind: "question", status: "waiting", messageIndex: 1, question },
  };
  store.set(h, restored);
  api.resolveInteraction = vi.fn(async (): Promise<AssistantChat> => ({
    ...restored, interaction: { ...restored.interaction!, status: "ready" },
  }));
  api.continueInteraction = vi.fn(async (): Promise<AssistantChat> => ({
    ...restored, interaction: undefined,
    messages: [restored.messages[0], { role: "assistant", text: "Saved answer used" }],
  }));
  render(<View />);
  click("Assistant");
  await screen.findByRole("region", { name: question.prompt });
  click("Workspace A");
  await waitFor(() => expect(screen.queryByRole("region", { name: question.prompt })).toBeNull());
  click("Workspace B");
  const card = await screen.findByRole("region", { name: question.prompt });
  fireEvent.click(within(card).getByRole("checkbox", { name: "Brief" }));
  fireEvent.click(answerButton(card));
  await screen.findByText("Saved answer used");
  expect(api.resolveInteraction).toHaveBeenCalledExactlyOnceWith(h, 0, question.id, {
    kind: "question", answer: { action: "accept", optionIds: ["brief"] },
  });
  expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(h, 0, question.id);
  expect(screen.getAllByText("Saved original question")).toHaveLength(1);
  expect(api.send).not.toHaveBeenCalled();
});

it("requires an explicit continue for a ready result restored from storage", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const saved: AssistantChat = {
    handle: h, generation: 0,
    messages: [{ role: "assistant", text: "The file was written before the interruption" }],
    interaction: {
      id, kind: "action", status: "ready", messageIndex: 0,
      permission: { ...pipelinePermission, id },
    },
  };
  store.set(h, saved);
  api.resolveInteraction = vi.fn();
  api.continueInteraction = vi.fn(async (): Promise<AssistantChat> => ({
    ...saved,
    interaction: undefined,
    messages: [{ role: "assistant", text: "Continued once" }],
  }));
  render(<View />);
  click("Assistant");
  const resume = await screen.findByRole("button", { name: "Continue answer" });
  expect(api.resolveInteraction).not.toHaveBeenCalled();
  expect(api.continueInteraction).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  fireEvent.click(resume);
  await screen.findByText("Continued once");
  expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(h, 0, id);
  expect(api.send).not.toHaveBeenCalled();
});

it.each(["success", "fails while away", "fails after returning"] as const)(
  "keeps a manually continued answer scoped to its original chat (%s)", async outcome => {
    const { api, store } = fixture();
    const question = clarification({ id: crypto.randomUUID() });
    const saved: AssistantChat = { handle: originalHandle, generation: 0,
      messages: [
        { role: "user", text: "Original question in B" },
        { role: "assistant", text: "Decision saved" },
      ],
      interaction: { id: question.id, kind: "question", status: "ready", messageIndex: 1, question },
    };
    store.set(originalHandle, saved);
    api.resolveInteraction = vi.fn();
    api.progress = vi.fn(async () => ({ revision: 1, text: "Live continuation from B", tools: [] }));
    let finish!: (value: AssistantChat) => void, reject!: (error: Error) => void;
    api.continueInteraction = vi.fn(() =>
      new Promise<AssistantChat>((resolve, fail) => { finish = resolve; reject = fail; }));
    render(<NavigationView destination={owner("A")} />);
    click("Assistant");
    fireEvent.click(await screen.findByRole("button", { name: "Continue answer" }));
    expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(originalHandle, 0, question.id, expect.any(String));
    await screen.findByText("Live continuation from B");
    click("Visit workspace");
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
    expect(screen.queryByText("Original question in B")).toBeNull();
    expect(screen.queryByText("Live continuation from B")).toBeNull();
    const error = "The test provider disconnected during continuation.";
    if (outcome === "fails while away") {
      await act(async () => reject(Error(error)));
      expect(screen.queryByText(error)).toBeNull();
    }
    click("Return to workspace");
    await screen.findByText("Original question in B");
    expect(screen.getAllByText("Original question in B")).toHaveLength(1);
    if (outcome !== "fails while away") {
      await screen.findByText("Live continuation from B");
      expect(screen.getByRole("button", { name: "Stop" })).toBeTruthy();
      expect(screen.queryByRole("button", { name: "Continue answer" })).toBeNull();
    }
    if (outcome === "success") {
      const final = { ...saved, interaction: undefined, messages: [
        saved.messages[0], { role: "assistant" as const, text: "Finished in the original chat" },
      ] };
      store.set(originalHandle, final);
      await act(async () => finish(final));
      await screen.findByText("Finished in the original chat");
    } else {
      if (outcome === "fails after returning") await act(async () => reject(Error(error)));
      expect((await screen.findByRole("alert")).textContent).toContain(error);
      expect(screen.getByRole("button", { name: "Retry answer" })).toBeTruthy();
    }
    expect(api.continueInteraction).toHaveBeenCalledOnce();
    expect(api.resolveInteraction).not.toHaveBeenCalled();
    expect(api.cancel).not.toHaveBeenCalled();
    expect(api.send).not.toHaveBeenCalled();
  },
);

it.each([false, true])("checks the current editor before granting a new Auto action (dirty: %s)", async (dirty) => {
  const { api } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const pending: AssistantChat = {
    handle: h, generation: 0,
    messages: [
      { role: "user", text: "Create the debug example" },
      { role: "assistant", text: "Action prepared" },
    ],
    interaction: {
      id, kind: "action", status: "waiting", messageIndex: 1,
      permission: { ...pipelinePermission, id, automatic: true },
    },
  };
  const ready: AssistantChat = {
    ...pending, interaction: { ...pending.interaction!, status: "ready" },
  };
  vi.mocked(api.send).mockResolvedValueOnce(pending);
  api.resolveInteraction = vi.fn(async () => ready);
  api.continueInteraction = vi.fn(async (): Promise<AssistantChat> => ({
    ...ready, interaction: undefined,
    messages: [ready.messages[0], { role: "assistant", text: "Automatic action finished" }],
  }));
  render(<View dirty={() => dirty} />);
  click("Assistant");
  await chooseMode("Auto");
  await ask("Create the debug example");
  await waitFor(() => expect(api.resolveInteraction).toHaveBeenCalledExactlyOnceWith(
    h, 0, id, { kind: "action", allow: !dirty },
  ));
  if (dirty) {
    await screen.findByText(t("assistant.autoBlocked"));
    expect(api.continueInteraction).not.toHaveBeenCalled();
  } else {
    await screen.findByText("Automatic action finished");
    expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(h, 0, id);
  }
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
});

function pipelineInterview(h = scopeKey(owner("B")) + "first", request = "Prepare the new pipeline") {
  const { api, store } = fixture();
  const questions = ["Which report?", "Who receives it?"].map((prompt) =>
    clarification({ id: crypto.randomUUID(), prompt }));
  const user = { role: "user" as const, text: request };
  function waiting(question: AssistantUserQuestion): AssistantChat {
    return {
      handle: h, generation: 0, messages: [user, { role: "assistant", text: "Waiting" }],
      interaction: { kind: "question", id: question.id, question, status: "waiting", messageIndex: 1 },
    };
  }
  const save = (chat: AssistantChat) => { store.set(h, chat); return structuredClone(chat); };
  vi.mocked(api.send).mockImplementationOnce(async () => save(waiting(questions[0])));
  api.resolveInteraction = vi.fn(async () => {
    const chat = store.get(h)!;
    return save({ ...chat, interaction: { ...chat.interaction!, status: "ready" } });
  });
  async function answer(question: AssistantUserQuestion) {
    const card = await screen.findByRole("region", { name: question.prompt });
    fireEvent.click(within(card).getByRole("radio", { name: "Brief" }));
    fireEvent.click(answerButton(card));
  }
  return { api, h, questions, request, user, waiting, save, answer };
}

it("does not cover a restored unanswered question with pipeline guidance when opened from its icon", async () => {
  const { api, questions: [q], save, waiting } = pipelineInterview();
  save(waiting(q));
  api.continueInteraction = vi.fn();
  render(
    <AssistantProvider owner={owner("B")} label="B" screen="project" section="pipelines"
      settings={() => {}} navigate={() => {}}>
      <AssistantIcon owner={owner("B")} intent="project.document.catalog.pipeline" label="Pipeline assistant"
        pipelineHint="catalog" prepare={() => ({ title: ".goga/pipelines/", text: "", kind: "pipeline" })} />
    </AssistantProvider>,
  );
  click("Pipeline assistant");
  const question = await screen.findByRole("region", { name: q.prompt });
  expect(within(question).getByRole("radio", { name: "Brief" })).toBeTruthy();
  expect(screen.queryByRole("region", { name: "How can I help with pipelines?" })).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
  expect(api.continueInteraction).not.toHaveBeenCalled();
});

it("keeps the live pipeline catalog Create file button through two interview answers", async () => {
  const { api, h, questions, request, user, waiting, save, answer } = pipelineInterview();
  const create = vi.fn(async () => true);
  const unrelated = vi.fn(async () => true);
  api.continueInteraction = vi.fn<NonNullable<AssistantAPI["continueInteraction"]>>()
    .mockImplementationOnce(async () => save(waiting(questions[1])))
    .mockResolvedValueOnce({
      handle: h, generation: 0, messages: [user, {
        role: "assistant", text: "Report pipeline draft", proposal: { name: "report", text: "draft YAML" },
      }],
    });
  render(
    <AssistantProvider owner={owner("B")} label="B" screen="project" section="pipelines"
      settings={() => {}} navigate={() => {}}>
      <AssistantIcon owner={owner("B")} intent="project.document.catalog.pipeline" label="Prepare pipeline"
        prepare={() => ({ title: ".goga/pipelines/", text: "", kind: "pipeline", applyDraft: create })} />
      <AssistantIcon owner={owner("B")} intent="project.document.catalog.workflow" label="Attach workflow catalog"
        prepare={() => ({ title: ".goga/workflows/", text: "", kind: "workflow", applyDraft: unrelated })} />
    </AssistantProvider>,
  );
  click("Prepare pipeline");
  await screen.findByRole("textbox", { name: "Question for the assistant" });
  await ask(request);
  await answer(questions[0]);
  await screen.findByRole("region", { name: questions[1].prompt });
  click("Attach workflow catalog");
  await screen.findByRole("button", { name: previewBadge(".goga/workflows/") });
  await answer(questions[1]);
  const message = await screen.findByText("Report pipeline draft");
  expect(create).not.toHaveBeenCalled();
  fireEvent.click(within(message.closest("article")!).getByRole("button", { name: "Create file" }));
  await waitFor(() => expect(create).toHaveBeenCalledExactlyOnceWith("draft YAML", "report"));
  expect(unrelated).not.toHaveBeenCalled();
});

it.each(["new", "existing", "changed during interview"] as const)("preserves only the original pipeline editor binding through an interview: %s", async scenario => {
  const { webcrypto } = await import("node:crypto");
  const { SettingsDocument } = await import("../src/renderer/SettingsDocument");
  const { parseReply } = await import("../src/host/assistant/domain");
  vi.stubGlobal("crypto", webcrypto);
  vi.stubGlobal("ResizeObserver", class { observe() {} unobserve() {} disconnect() {} });
  const existing = scenario !== "new";
  const { api, h, questions: [question], request, user, answer } = pipelineInterview(scopeKey("demo") + "first",
    existing ? "Design and draft a review for this existing pipeline" : "Draft a new pipeline");
  const data = createSettingsDocuments();
  if (!existing) data.createPipeline("demo", "report", []);
  const source = { scope: "project" as const, projectId: "demo",
    target: { kind: "pipeline" as const, name: "report" } };
  const path = ".goga/pipelines/report.yml";
  const file = existing ? {
    relativePath: path, text: "name: report\n---\n- name: collect\n", version: "c".repeat(64), exists: true,
  } : data.get(source).document!;
  const initial = existing ? file.text + "# Preserve this pending user note\n" : "";
  const lateEdit = initial + "# Newer manual edit\n";
  const save = vi.fn();
  Object.assign(window.goga, { readProjectDocument: vi.fn(async () => file), saveProjectDocument: save });
  if (existing) {
    await data.open(source);
    data.edit(source, initial);
  }
  const proposed = initial + (existing ? "" : "name: report\n---\n") + "- name: review\n";
  api.continueInteraction = vi.fn(async () => {
    const packet = vi.mocked(api.send).mock.calls[0][2];
    expect(packet).toMatchObject({
      intent: existing ? "project.document" : "project.document.create",
      draftRef: { kind: "pipeline", version: file.version },
      attachments: expect.arrayContaining([expect.objectContaining({ kind: "pipeline", text: initial })]),
    });
    const proposal = parseReply(JSON.stringify({ answer: "Ready for the editor", proposal: { text: proposed } }), packet);
    return { handle: h, generation: 0, messages: [user, proposal] };
  });
  render(
    <AssistantProvider owner="demo" label="Demo" screen="project-settings" settings={() => {}} navigate={() => {}}>
      <SettingsDocument store={data} source={source} path={path}
        title="report.yml" description="Pipeline source" />
    </AssistantProvider>,
  );
  const icon = await screen.findByRole("button", { name: t("assistantPlaces.document") });
  await waitFor(() => expect(icon).toHaveProperty("disabled", false));
  fireEvent.click(icon);
  await screen.findByRole("textbox", { name: "Question for the assistant" });
  await ask(request);
  if (scenario === "changed during interview") {
    await screen.findByRole("region", { name: question.prompt });
    act(() => data.edit(source, lateEdit));
  }
  await answer(question);
  const row = within((await screen.findByText("Ready for the editor")).closest("article")!);
  const accept = row.getByRole("button", { name: "Accept into draft" });
  expect(accept.closest("details")).toBeNull();
  expect(data.get(source).text).toBe(scenario === "changed during interview" ? lateEdit : initial);
  fireEvent.click(accept);
  if (scenario === "changed during interview") {
    await screen.findByText(t("assistant.stale"));
    expect(data.get(source).text).toBe(lateEdit);
  } else {
    await waitFor(() => expect(data.get(source).text).toBe(proposed));
  }
  expect(!!data.get(source).memoryOnly).toBe(!existing);
  expect(save).not.toHaveBeenCalled();
});

it.each(["live Auto", "manual", "reopened Auto", "skipped question", "different operation"] as const)(
  "does not treat an interview answer as a write grant: %s", async (scenario) => {
    const { api, h, questions: [question], request, user, save, answer } = pipelineInterview();
    const id = crypto.randomUUID();
    const permission = { ...pipelinePermission, id, automatic: true as const,
      ...(scenario === "different operation" ? { label: "file.edit", path: "note.txt" } : {}) };
    api.continueInteraction = vi.fn<NonNullable<AssistantAPI["continueInteraction"]>>()
      .mockImplementationOnce(async () => save({
        handle: h, generation: 0, messages: [user, { role: "assistant", text: "Action ready" }],
        interaction: { kind: "action", id, permission, status: "waiting", messageIndex: 1 },
      }))
      .mockImplementationOnce(async () => save({
        handle: h, generation: 0, messages: [user, { role: "assistant", text: "Confirmed write done" }],
      }));
    render(<View dirty={() => false} />);
    click("Assistant");
    await expectModeLabel("With approval");
    if (scenario !== "manual") await chooseMode("Auto");
    await ask(request);
    await screen.findByRole("region", { name: question.prompt });
    await expectModeLabel(scenario === "manual" ? "With approval" : "Auto");
    if (scenario === "reopened Auto") {
      click("Workspace A");
      await waitFor(() => expect(screen.queryByRole("region", { name: question.prompt })).toBeNull());
      click("Workspace B");
    }
    if (scenario === "skipped question")
      fireEvent.click(screen.getByRole("button", { name: "Skip" }));
    else await answer(question);
    if (scenario === "live Auto") {
      await screen.findByText("Confirmed write done");
      expect(api.resolveInteraction).toHaveBeenNthCalledWith(2, h, 0, id, { kind: "action", allow: true });
    } else {
      await screen.findByRole("button", { name: "Approve" });
      expect(api.resolveInteraction).toHaveBeenCalledTimes(1);
    }
  },
);

it("keeps the next queued message behind a restored question until the result is ready", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const question = clarification({ id: crypto.randomUUID() });
  const waiting: AssistantChat = {
    handle: h, generation: 0,
    messages: [{ role: "user", text: "Original task" }, { role: "assistant", text: "Waiting" }],
    interaction: { id: question.id, kind: "question", status: "waiting", messageIndex: 1, question },
  };
  store.set(h, waiting);
  api.resolveInteraction = vi.fn(async (): Promise<AssistantChat> => ({
    ...waiting, interaction: { ...waiting.interaction!, status: "ready" },
  }));
  api.continueInteraction = vi.fn(async (): Promise<AssistantChat> => ({
    ...waiting, interaction: undefined,
    messages: [waiting.messages[0], { role: "assistant", text: "Finished first" }],
  }));
  render(<View />);
  click("Assistant");
  const card = await screen.findByRole("region", { name: question.prompt });
  const input = screen.getByRole("textbox", { name: "Question for the assistant" });
  fireEvent.change(input, { target: { value: "Queued follow-up" } });
  click("Add to queue");
  expect(api.send).not.toHaveBeenCalled();
  expect(screen.getByText("Queued follow-up")).toBeTruthy();
  fireEvent.click(within(card).getByRole("radio", { name: "Brief" }));
  fireEvent.click(answerButton(card));
  await screen.findByText("Finished first");
  expect(api.send).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Resume queue" })).toBeTruthy();
});

it("does not retry an uncertain action after being restored and dismisses the local card", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const saved: AssistantChat = {
    handle: h, generation: 0,
    messages: [{ role: "assistant", text: "The local result is uncertain" }],
    interaction: { id, kind: "action", status: "unknown", permission: { ...pipelinePermission, id } },
  };
  store.set(h, saved);
  api.resolveInteraction = vi.fn(async () => ({ ...saved, interaction: undefined }));
  api.continueInteraction = vi.fn();
  render(<View dirty={() => false} />);
  click("Assistant");
  await screen.findByText(t("assistant.interactionUnknown"));
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(screen.queryByRole("button", { name: "Continue answer" })).toBeNull();
  click("Dismiss");
  await waitFor(() => expect(screen.queryByText(t("assistant.interactionUnknown"))).toBeNull());
  expect(api.resolveInteraction).toHaveBeenCalledExactlyOnceWith(h, 0, id, { kind: "cancel" });
  expect(api.continueInteraction).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

it.each([false, true])("reports a failed automatic continuation next to its retry after an immediate answer (with recovery: %s)", async withRecovery => {
  const { api, h, request, user, questions: [q], save, waiting, answer } = pipelineInterview();
  const reason = "The model service is temporarily overloaded.";
  api.progress = vi.fn(async () => null);
  api.continueInteraction = vi.fn<NonNullable<AssistantAPI["continueInteraction"]>>()
    .mockImplementationOnce(async () => {
      const initial = waiting(q);
      save({ ...initial, interaction: { ...initial.interaction!, status: "ready" },
        messages: [user, { role: "assistant", text: t("assistantHost.deferredQuestionAnswered") }],
        ...(withRecovery && { recovery: { id: crypto.randomUUID(), messageIndex: 1, reason } }) });
      throw Error(reason);
    })
    .mockResolvedValueOnce({ handle: h, generation: 0, messages: [user, { role: "assistant", text: "Continued after overload" }] });
  render(<View />);
  click("Assistant");
  await ask(request);
  await answer(q);
  const retry = await screen.findByRole("button", { name: "Retry answer" });
  const card = retry.closest("section")!;
  const alert = within(card).getByRole("alert");
  expect(alert.textContent).toContain(reason);
  const actions = retry.parentElement!;
  expect(alert.nextElementSibling).toBe(actions);
  expect(within(actions).getByRole("button", { name: "Dismiss" })).toBeTruthy();
  expect(screen.getAllByText(reason, { exact: false })).toHaveLength(1);
  expect(screen.queryByRole("button", { name: "Continue answer" })).toBeNull();
  expect(screen.queryByText(t("assistantHost.deferredQuestionAnswered"))).toBeNull();
  expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(h, 0, q.id, expect.any(String));
  await waitFor(() => expect(retry).toHaveProperty("disabled", false));
  fireEvent.click(retry);
  await screen.findByText("Continued after overload");
  expect(api.continueInteraction).toHaveBeenCalledTimes(2);
  expect(api.resolveInteraction).toHaveBeenCalledTimes(1);
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(screen.queryByText(reason, { exact: false })).toBeNull();
});

it("offers a retry of the answer alone if the model disconnects after a confirmed write", async () => {
  const { api, store } = fixture();
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  const waiting: AssistantChat = {
    handle: h, generation: 0,
    messages: [{ role: "assistant", text: "Waiting on the file preview" }],
    interaction: { id, kind: "action", status: "waiting", messageIndex: 0, permission: { ...pipelinePermission, id } },
  };
  const ready: AssistantChat = {
    ...waiting,
    messages: [{ role: "assistant", text: "File created", receipts: [newPipelineReceipt()] }],
    interaction: { ...waiting.interaction!, status: "ready" },
  };
  store.set(h, waiting);
  api.resolveInteraction = vi.fn(async () => {
    store.set(h, ready);
    return structuredClone(ready);
  });
  api.continueInteraction = vi.fn<NonNullable<AssistantAPI["continueInteraction"]>>()
    .mockRejectedValueOnce(Error("Model disconnected"))
    .mockResolvedValueOnce({
      ...ready, interaction: undefined,
      messages: [{ ...ready.messages[0], text: "Completed answer after reconnect" }],
    });
  render(<View dirty={() => false} />);
  click("Assistant");
  fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
  await screen.findByText("Model disconnected");
  expect(screen.getByText("File created")).toBeTruthy();
  const continueAnswer = await screen.findByRole("button", { name: "Retry answer" });
  await waitFor(() => expect(continueAnswer).toHaveProperty("disabled", false));
  fireEvent.click(continueAnswer);
  await screen.findByText("Completed answer after reconnect");
  expect(api.resolveInteraction).toHaveBeenCalledTimes(1);
  expect(api.continueInteraction).toHaveBeenCalledTimes(2);
  expect(api.send).not.toHaveBeenCalled();
});

it.each(["standalone", "with the write", "with creation", "agent Bash", "shell syntax"] as const)("separates approval context, pipeline inspection, preview and actions: %s", async (mode) => {
  const { store, api } = fixture();
  api.resolveInteraction = vi.fn();
  api.continueInteraction = vi.fn();
  const shell = mode === "shell syntax";
  const h = scopeKey(owner("B")) + "first";
  const id = crypto.randomUUID();
  store.set(h, { handle: h, generation: 0,
    messages: [{ role: "assistant", text: "Waiting for confirmation" }],
    interaction: { id, kind: "action", status: "waiting", messageIndex: 0,
      permission: { id, label: mode === "standalone" ? "bash_check" : mode === "with creation" ? "file.create" : "file.edit", path: shell ? "test.sh" : ".goga/pipelines/отчёт.yml",
        ...(mode !== "standalone" && !shell && { check: "pipeline-info" }),
        ...(mode === "agent Bash" ? { followUpCheck: "pipeline-info" }
          : shell ? { followUpCheck: "shell-syntax" } : {}),
        detail: shell ? "+ fi\n\n[check] bash -n" : mode === "standalone" ? "goga pipeline 'отчёт' --info" : "+ new stage\n\n[check] goga pipeline 'отчёт' --info", mutates: true } },
  });
  render(<View dirty={() => false} />);
  click("Assistant");
  const approve = await screen.findByRole("button", { name: "Approve" });
  const card = approve.closest("section")!;
  const heading = within(card).getByRole("heading", { name: "Approve this action?" }).closest("header")!;
  expect(within(heading).getByText(mode === "standalone" ? /Check saved pipeline/ : mode === "with creation" ? /Create a pipeline/ : /Edit a file/)).toBeTruthy();
  const inspection = within(card).getByText(shell ? /syntax without running the script/ : /Docker.*hooks/).parentElement!;
  if (shell) expect(within(card).queryByText(/Docker.*hooks/)).toBeNull();
  expect(heading.nextElementSibling).toBe(inspection);
  if (mode === "agent Bash")
    expect(within(inspection).getByText(/This approval also lets the assistant check/)).toBeTruthy();
  if (mode === "with the write" || mode === "with creation")
    expect(within(inspection).getByText(/After saving, Desktop will check the pipeline/)).toBeTruthy();
  const preview = within(card).getByText(shell ? /bash -n/ : /goga pipeline 'отчёт' --info/);
  expect(inspection.nextElementSibling).toBe(preview);
  expect(preview.nextElementSibling).toBe(approve.parentElement);
  expect(within(approve.parentElement!).getByRole("button", { name: "Reject" })).toBeTruthy();
});

it("distinguishes valid cards, invalid cards and ordinary Bash checks in Tools", () => {
  const result = { operation: "bash_check", check: "pipeline-info", path: ".goga/pipelines/debug.yml", exitCode: 0 };
  render(<ToolActivity receipts={[
    JSON.stringify({ ...result, stageCount: 3, stageIds: ["collect", "assess", "publish"] }),
    JSON.stringify({ ...result, reason: "invalid_card", diagnostic: { code: "invalid_yaml", line: 12, column: 5 }, output: "PRIVATE RAW OUTPUT" }),
    JSON.stringify({ operation: "bash_check", check: "shell-syntax", exitCode: 0 }),
  ]} />);
  const rows = within(expandTools(screen.getByText("Tools · 3"))).getAllByRole("listitem");
  expect(within(rows[0]).getByText("Check saved pipeline")).toBeTruthy();
  expect(within(rows[0]).queryByText("Stages: 3")).toBeNull();
  rows.forEach((row) => expandTools(row.querySelector("summary")!));
  expect(within(rows[0]).getByText("Stages: 3")).toBeTruthy();
  expect(within(rows[0]).getByText("collect, assess, publish")).toBeTruthy();
  expect(within(rows[1]).getByText("Invalid YAML.")).toBeTruthy();
  expect(within(rows[1]).getByText("Line 12, column 5")).toBeTruthy();
  expect(within(rows[1]).getByText("Failed")).toBeTruthy();
  expect(within(rows[1]).getByText("Exit code: 0")).toBeTruthy();
  expect(within(rows[1]).queryByText("PRIVATE RAW OUTPUT")).toBeNull();
  expect(within(rows[2]).getByText("Run Bash check")).toBeTruthy();
  expect(within(rows[2]).getByText("shell-syntax")).toBeTruthy();
});

it("accepts an empty effective stage list but not an incomplete list or unknown raw diagnostic", () => {
  const result = { operation: "bash_check", check: "pipeline-info", path: ".goga/pipelines/debug.yml", exitCode: 0 };
  render(<ToolActivity receipts={[
    JSON.stringify({ ...result, stageCount: 0, stageIds: [] }),
    JSON.stringify({ ...result, stageCount: 2, stageIds: ["one"] }),
    JSON.stringify({ ...result, exitCode: 1, reason: "command_failed", diagnostic: { code: "PRIVATE ERROR BLOB", line: -1 } }),
  ]} />);
  const rows = within(expandTools(screen.getByText("Tools · 3"))).getAllByRole("listitem");
  expect(within(rows[0]).getByText("Completed")).toBeTruthy();
  rows.forEach((row) => expandTools(row.querySelector("summary")!));
  expect(within(rows[0]).getByText("Stages: 0")).toBeTruthy();
  expect(within(rows[1]).getByText("Failed")).toBeTruthy();
  expect(within(rows[2]).getByText("Failed")).toBeTruthy();
  expect(screen.queryByText(/PRIVATE ERROR BLOB|Line -1/)).toBeNull();
});

it.each(["demo", "отчёт"])("opens independent compact Bash and web rows with only call input and returned evidence (%s)", async (name) => {
  const bash = JSON.stringify({ operation: "bash", check: "pipeline-info",
    path: ".goga/pipelines/" + name + ".yml", exitCode: 0, stageCount: 2, stageIds: ["collect", "report"],
    output: "UNTRUSTED RAW SHELL OUTPUT" });
  const command = "goga pipeline " + name + " --info";
  const sourceUrl = "https://example.com/terminals";
  const search = JSON.stringify({ operation: "web_search", query: "ACP terminal support",
    sources: [{ title: "Terminal documentation", url: sourceUrl }] });
  const fetch = JSON.stringify({ operation: "web_fetch", url: sourceUrl, returnedUrl: sourceUrl,
    title: "Terminals", text: "The <terminal> excerpt." });
  render(<ToolActivity activity={[
    { id: 1, name: "bash", state: "completed", receipt: bash },
    { id: 2, name: "web_search", state: "completed", receipt: search },
    { id: 3, name: "web_fetch", state: "completed", receipt: fetch },
  ]} receipts={[bash, search, fetch]} />);

  const tools = expandTools(screen.getByText("Tools · 3"));
  const [bashRow, searchRow, fetchRow] = within(tools).getAllByRole("listitem");
  expect([bashRow, searchRow, fetchRow].map((row) => row.querySelector("summary")!.textContent))
    .toEqual(["BashCompleted", "web_searchCompleted", "web_fetchCompleted"]);
  expect(within(tools).queryByText("ACP terminal support")).toBeNull();
  expect(within(tools).queryByText(command)).toBeNull();
  expect(within(tools).queryByText(sourceUrl)).toBeNull();

  fireEvent.click(bashRow.querySelector("summary")!);
  expect(await within(bashRow).findByText(command)).toBeTruthy();
  expect(within(bashRow).getByText("Exit code")).toBeTruthy();
  expect(within(bashRow).getByText("0")).toBeTruthy();
  expect(bashRow.querySelector("pre")?.textContent).toMatch(/collect\s+report/);
  expect(within(bashRow).queryByText(/Stages:|UNTRUSTED RAW SHELL OUTPUT/)).toBeNull();
  expect(within(searchRow).queryByText(sourceUrl)).toBeNull();

  fireEvent.click(searchRow.querySelector("summary")!);
  expect(await within(searchRow).findByText("ACP terminal support")).toBeTruthy();
  expect(within(searchRow).getByText("Terminal documentation")).toBeTruthy();
  expect(within(searchRow).getByText(sourceUrl).closest("a")).toBeNull();
  expect(within(searchRow).queryByText(/Sources:|Results:/)).toBeNull();
  expect(bashRow.querySelector("details")!.open).toBe(true);

  fireEvent.click(fetchRow.querySelector("summary")!);
  expect(await within(fetchRow).findByText("The <terminal> excerpt.")).toBeTruthy();
  expect(within(fetchRow).getByText("Terminals")).toBeTruthy();
  expect(within(fetchRow).getAllByText(sourceUrl)).toHaveLength(1);
  expect(fetchRow.querySelector("terminal")).toBeNull();
  fireEvent.click(fetchRow.querySelector("summary")!);
  await waitFor(() => expect(within(fetchRow).queryByText("The <terminal> excerpt.")).toBeNull());
  expect(tools.open).toBe(true);
});

it("preserves an open tool step while replacing its running placeholder with the result", () => {
  const url = "https://example.com/protocol";
  const running = { id: 3, name: "web_fetch", state: "running", argument: url } as const;
  const { rerender } = render(<ToolActivity activity={[running]} />);
  const tools = expandTools(screen.getByText("Tools · 1"));
  const row = within(tools).getByRole("listitem");
  const expanded = expandTools(within(row).getByText("web_fetch"));
  expect(within(row).getByText(url)).toBeTruthy();
  expect(within(row).getByText("No result yet.")).toBeTruthy();
  rerender(<ToolActivity activity={[{ ...running, state: "completed",
    receipt: JSON.stringify({ operation: "web_fetch", url, text: "A returned excerpt." }),
  }]} />);
  expect(expanded.open).toBe(true);
  expect(within(expanded).getByText("Completed")).toBeTruthy();
  expect(within(expanded).getByText("A returned excerpt.")).toBeTruthy();
  expect(within(expanded).queryByText("No result yet.")).toBeNull();
});

it("discloses legacy write warnings without changing the cancelled status", () => {
  const partial = JSON.stringify({ operation: "resolve_git_conflict", path: "sample.txt", status: "partial" });
  const updated = JSON.stringify({ operation: "workspace_replace", path: "other.txt", written: true });
  render(<ToolActivity activity={[{ id: 8, name: "workspace_replace", state: "cancelled", receipt: updated }]}
    receipts={[partial, updated]} />);
  const [cancelled, failed] = within(expandTools(screen.getByText("Tools · 2"))).getAllByRole("listitem");
  expect(within(cancelled).getByText("Cancelled")).toBeTruthy();
  expect(within(failed).getByText("Failed")).toBeTruthy();
  expect(within(cancelled).queryByText(/File updated/)).toBeNull();
  expect(within(failed).queryByText(/changes were applied/)).toBeNull();
  expandTools(cancelled.querySelector("summary")!);
  expandTools(failed.querySelector("summary")!);
  expect(within(cancelled).getByText("File updated before interruption.")).toBeTruthy();
  expect(within(failed).getByText("Some changes were applied.")).toBeTruthy();
});

it("localizes web failures and does not fall back to a raw receipt", () => {
  const url = "https://example.com/protocol";
  const fetch = JSON.stringify({ operation: "web_fetch", url, reason: "timeout", output: "RAW PROVIDER ERROR" });
  render(<ToolActivity receipts={[fetch]} />);
  const row = within(expandTools(screen.getByText("Tools · 1"))).getByRole("listitem");
  const expanded = expandTools(within(row).getByText("web_fetch"));
  expect(within(row).getByText("The Exa request timed out.")).toBeTruthy();
  act(() => setLocale("ru"));
  expect(expanded.open).toBe(true);
  expect(within(row).getByText("Ошибка")).toBeTruthy();
  expect(within(row).getByText("Истекло время ожидания Exa.")).toBeTruthy();
  expect(within(row).getAllByText(url)).toHaveLength(1);
  expect(within(row).queryByText("RAW PROVIDER ERROR")).toBeNull();
});

it("recognizes a saved title-only web response and displays a distinct returned URL", () => {
  const url = "https://example.com/protocol";
  const returnedUrl = "https://example.com/docs/protocol";
  render(<ToolActivity receipts={[JSON.stringify({
    operation: "web_fetch", url, title: "Terminal protocol", returnedUrl,
  })]} />);
  const row = within(expandTools(screen.getByText("Tools · 1"))).getByRole("listitem");
  expect(within(row).getByText("Completed")).toBeTruthy();
  expandTools(within(row).getByText("web_fetch"));
  expect(within(row).getByText("Terminal protocol")).toBeTruthy();
  expect(within(row).getAllByText(url)).toHaveLength(1);
  expect(within(row).getAllByText(returnedUrl)).toHaveLength(1);
});

it.each(["live Auto", "modern Bash", "shell syntax", "other file", "unverified write", "reopened"] as const)(
  "scopes the next repair approval to the live checked file: %s", async (scenario) => {
    const { api, store } = fixture();
    const h = scopeKey(owner("B")) + "first";
    const local = scenario === "shell syntax";
    const path = local ? "safe-script.sh" : ".goga/pipelines/debug.yml";
    const followUp = local ? { followUpCheck: "shell-syntax" as const } : { check: "pipeline-info" as const };
    const initialId = crypto.randomUUID(), repairId = crypto.randomUUID();
    const initial: AssistantChat = { handle: h, generation: 0,
      messages: [{ role: "user", text: "Create and verify debug." }, { role: "assistant", text: "Check proposed" }],
      interaction: { kind: "action", status: "waiting", messageIndex: 1, id: initialId, permission: {
        label: local ? "workspace_replace" : scenario === "modern Bash" ? "bash" : "create_project_pipeline",
        id: initialId, path, detail: "review initial action", ...followUp,
        mutates: true, automatic: true } },
    };
    const next: AssistantChat = { ...initial, interaction: { kind: "action", status: "waiting", messageIndex: 1,
      id: repairId, permission: { id: repairId, label: "workspace_replace", mutates: true, automatic: true,
        path: scenario === "other file" ? ".goga/pipelines/neighbor.yml" : path, detail: "review patch",
        ...(scenario !== "unverified write" && followUp) } } };
    if (scenario === "reopened") store.set(h, initial);
    vi.mocked(api.send).mockResolvedValueOnce(initial);
    api.resolveInteraction = vi.fn(async (_h, _g, id) => {
      const at = id === initialId ? initial : next;
      return { ...at, interaction: { ...at.interaction!, status: "ready" as const } };
    });
    api.continueInteraction = vi.fn<NonNullable<AssistantAPI["continueInteraction"]>>()
      .mockResolvedValueOnce(next)
      .mockResolvedValueOnce({ ...initial, interaction: undefined, messages: [
        initial.messages[0], { role: "assistant", text: "Repair checked" }] });
    render(<View dirty={() => false} />);
    click("Assistant");
    if (scenario === "reopened") {
      fireEvent.click(await screen.findByRole("button", { name: "Approve" }));
    } else {
      await chooseMode("Auto");
      await ask("Create and verify debug.");
    }
    if (scenario === "live Auto" || scenario === "modern Bash" || local) {
      await screen.findByText("Repair checked");
      expect(api.resolveInteraction).toHaveBeenNthCalledWith(2, h, 0, repairId, { kind: "action", allow: true });
    } else {
      await screen.findByText("review patch");
      expect(screen.getByRole("button", { name: "Approve" })).toBeTruthy();
      expect(api.resolveInteraction).toHaveBeenCalledTimes(1);
    }
  },
);

it("shows separate Bash executions around the saved repair in chronological order", async () => {
  const path = ".goga/pipelines/repair.yml";
  const first = JSON.stringify({ operation: "bash", path, check: "pipeline-info",
    exitCode: 9, reason: "command_failed", diagnostic: { code: "invalid_pipeline" } });
  const edit = JSON.stringify({ operation: "workspace_replace", path, written: true });
  const last = JSON.stringify({ operation: "bash", path, check: "pipeline-info",
    exitCode: 0, stageCount: 1, stageIds: ["verify"] });
  render(<ToolActivity receipts={[first, edit, last]} activity={[
    { id: 1, name: "bash", state: "failed", receipt: first },
    { id: 2, name: "propose_action", state: "completed" },
    { id: 3, name: "workspace_replace", state: "completed", receipt: edit },
    { id: 4, name: "bash", state: "completed", receipt: last },
  ]} />);
  const rows = within(expandTools(screen.getByText("Tools · 4"))).getAllByRole("listitem");
  const summary = rows.map((row) => row.querySelector("summary")!.textContent);
  expect(summary).toEqual(["BashFailed", "Prepare action for reviewCompleted", "Edit fileCompleted", "BashCompleted"]);
  for (const row of [rows[0], rows[3]]) {
    fireEvent.click(row.querySelector("summary")!);
    expect(await within(row).findByText("goga pipeline repair --info")).toBeTruthy();
  }
  expect(within(rows[0]).getByText("9")).toBeTruthy();
  expect(within(rows[3]).getByText("0")).toBeTruthy();
});

function sdkAssistantFixture(supported = true, stock = false) {
  const { api, store, reply } = fixture();
  const open = vi.mocked(api.open).getMockImplementation()!;
  const send = vi.mocked(api.send).getMockImplementation()!;
  const native = (row: AssistantChat): AssistantChat => ({
    ...row, backend: "opencode-native-exa", nativeWorkspaceTools: true, ...(supported && { nativeModes: true }),
    ...(stock && { nativeStockExecution: true }),
  });
  vi.mocked(api.open).mockImplementation(async (...args) => native(await open(...args)));
  vi.mocked(api.send).mockImplementation(async (...args) => native(await send(...args)));
  return { api, store, reply, native };
}

const sentBadgePath = "docs/sent-tab.md";
const nextBadgePath = "docs/next-draft.md";
const submittedTerminalOutput = "original output at capture time";
function BadgeFlowView() {
  const [workspace, setWorkspace] = useState("B");
  const scope = owner(workspace);
  return <AssistantProvider owner={scope} label="Fixture" screen="overview" navigate={() => {}} settings={() => {}}>
    <AssistantHeader />
    <button onClick={() => setWorkspace("A")}>Badge workspace A</button>
    <button onClick={() => setWorkspace("B")}>Badge workspace B</button>
    <AssistantIcon owner={scope} intent="overview.file" label="Attach first file" prepare={() => ({
      title: sentBadgePath, text: "Original saved file excerpt", kind: "file",
      nativeSource: { kind: "workspace-file", path: sentBadgePath },
    })} />
    <AssistantIcon owner={scope} intent="overview.file" label="Attach next file" prepare={() => ({
      title: nextBadgePath, text: "Next saved file excerpt", kind: "file",
      nativeSource: { kind: "workspace-file", path: nextBadgePath },
    })} />
    <AssistantIcon owner={scope} intent="terminal.help" label="Attach original terminal" prepare={() => ({
      title: "Test terminal", text: submittedTerminalOutput, kind: "terminal",
      terminalOutput: {
        kind: "terminal-output", title: "Test terminal", output: submittedTerminalOutput,
        command: "goga pipeline example --info", exitCode: 1,
      },
    })} />
  </AssistantProvider>;
}
const removeBadge = (name: string) => t("assistant.remove", { name });
const previewBadge = (name: string) => t("assistant.contextPreview", { name });
const badgeInput = () => screen.getByRole("textbox", { name: t("assistant.question") });
const messageRow = (question: string) => within(screen.getByText(question).closest("article")!);

it.each([
  { name: "Claude Custom", agent: "claude", auth: "claude-custom" },
  { name: "Claude Account", agent: "claude", auth: "claude-account" },
  ...directSteeringProfiles,
] as const)(
  "steers catalog and editor badges into the active $name turn as evidence, not draft bindings", async connection => {
    const claude = connection.agent === "claude";
    const { api, store, reply } = claude ? liveClaudeFixture(true, connection.auth) : sdkAssistantFixture(true, true);
    const scope = owner("B"), handle = scopeKey(scope) + "first";
    if (claude && connection.auth === "claude-custom") store.get(handle)!.claudeLiveDiagnostics = true;
    if (!claude) vi.mocked(api.listConnections).mockResolvedValue([
      { ...connection, id: "first", model: "fixture", envKeys: [] },
    ]);
    const applyDraft = vi.fn(() => true);
    const steer = vi.fn<NonNullable<AssistantAPI["steer"]>>().mockResolvedValue("accepted");
    api.steer = steer;
    const path = ".goga/pipelines/report.yml", raw = "name: report";
    render(<AssistantProvider owner={scope} label="Fixture" screen="project-settings" section="pipelines"
      navigate={() => {}} settings={() => {}}>
      <AssistantHeader />
      <ProjectCatalogHelp kind="pipeline" owner={scope} active disabled={false} catalog={[]} store={createSettingsDocuments()} />
      <AssistantIcon owner={scope} intent="project.document" label="Attach editor" prepare={() => ({
        kind:"pipeline", title:path, text:raw, nativeSource:{kind:"pipeline-file", path},
        draftRef:{kind:"pipeline", path, version:"a".repeat(64), digest:"b".repeat(64)}, applyDraft,
      })} />
    </AssistantProvider>);
    click("Assistant");
    await chooseMode("Auto");
    await ask("Review the configuration");
    await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
    const token = vi.mocked(api.send).mock.calls[0][3];
    for (const [i, [button, correction]] of [
      ["Pipeline catalog assistant", "Not config, the pipelines folder"],
      ["Attach editor", "Use this pipeline"],
    ].entries()) {
      click(button);
      const badgeName = i === 0 ? claude ? ".goga/pipelines/" : "Pipelines" : path;
      await screen.findByRole("button", { name: removeBadge(badgeName) });
      fireEvent.change(badgeInput(), { target: { value: correction } });
      fireEvent.keyDown(badgeInput(), { key: "Enter" });
      await waitFor(() => expect(steer).toHaveBeenCalledTimes(i + 1));
      const [h, g, turn, , p] = steer.mock.calls[i]!;
      expect([h, g, turn, p.question]).toEqual([handle, 0, token, correction]);
      expect(p).not.toHaveProperty("draftRef");
      expect(p).not.toHaveProperty("operationMode");
      if (claude) expect(p.attachments).toContainEqual(i === 0
        ? {kind:"pipeline",title:".goga/pipelines/",text:".goga/pipelines/"}
        : {kind:"pipeline",title:path,text:raw});
      else expect(p.nativeContext).toContainEqual(i === 0 ? {kind:"pipeline-catalog"} : {kind:"pipeline-file", path});
      await waitFor(() => expect(screen.queryByRole("region", {name:"Message queue"})).toBeNull());
      expect(messageRow(correction).getByRole("button", { name: previewBadge(badgeName) })).toBeTruthy();
    }
    await act(async () => reply("Done"));
    expect(api.send).toHaveBeenCalledOnce();
    expect(applyDraft).not.toHaveBeenCalled();
  },
);

it("delivers a clarification after the host acknowledges a live Auto switch without waiting for another tool event", async () => {
  const { api, reply } = liveClaudeFixture();
  let confirmMode!: (applied: boolean) => void;
  api.setLiveAuto = vi.fn(() => new Promise<boolean>(resolve => { confirmMode = resolve; }));
  api.steer = vi.fn<NonNullable<AssistantAPI["steer"]>>().mockResolvedValue("accepted");
  render(<View />);
  click("Assistant");
  await ask("First task");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  await chooseMode("Auto");
  await waitFor(() => expect(api.setLiveAuto).toHaveBeenCalledOnce());
  fireEvent.change(badgeInput(), { target: { value: "While you work" } });
  fireEvent.keyDown(badgeInput(), { key: "Enter" });
  expect(api.steer).not.toHaveBeenCalled();
  await act(async () => confirmMode(true));
  await waitFor(() => expect(api.steer).toHaveBeenCalledOnce());
  expect(vi.mocked(api.steer).mock.calls[0][4]).not.toHaveProperty("operationMode");
  await act(async () => reply("Done"));
  expect(api.send).toHaveBeenCalledOnce();
});

it("sends a file follow-up to native inbox without deciding an open approval", async () => {
  const { api, reply } = sdkAssistantFixture(true, true);
  const permission: AssistantPermission = {
    id: crypto.randomUUID(), label: "read", path: ".goga/workflows/preview.yml",
    detail: "Read workflow", mutates: false,
  };
  vi.mocked(api.permissions).mockResolvedValue([permission]);
  const steer = vi.fn(async (_h: string, _g: number, _token: string, _id: string, _prompt: AssistantPrompt) => "accepted" as const);
  api.steer = steer;
  render(<BadgeFlowView />);
  click("Assistant");
  await ask("Read the first workflow");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  const approve = await screen.findByRole("button", { name: "Approve" });
  click("Attach first file");
  await screen.findByRole("button", { name: removeBadge(sentBadgePath) });
  fireEvent.change(badgeInput(), { target: { value: "Also consider the second file" } });
  fireEvent.keyDown(badgeInput(), { key: "Enter" });
  await waitFor(() => expect(steer).toHaveBeenCalledOnce());
  expect(steer.mock.calls[0][4]).toMatchObject({
    question: "Also consider the second file",
    nativeContext: [{ kind: "workspace-file", path: sentBadgePath }],
  });
  expect(api.decide).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Approve" })).toBe(approve);
  expect(messageRow("Also consider the second file").getByRole("button", { name: previewBadge(sentBadgePath) })).toBeTruthy();
  fireEvent.click(approve);
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(
    vi.mocked(api.send).mock.calls[0][0], 0, permission.id, true,
  ));
  await act(async () => reply("Read the second file"));
  expect(api.send).toHaveBeenCalledOnce();
});

it("moves each OpenCode badge from the composer into its own queued message and keeps a later draft", async () => {
  const { api, native, store } = sdkAssistantFixture(true, true);
  const pending: (() => void)[] = [];
  vi.mocked(api.send).mockImplementation((handle, generation, prompt) =>
    new Promise(resolve => pending.push(() => {
      const chat = native({ handle, generation, messages: [...(store.get(handle)?.messages ?? []),
        { role: "user", text: prompt.question, sentContext: prompt.nativeContext },
        { role: "assistant", text: "Done: " + prompt.question },
      ] });
      store.set(handle, chat);
      resolve(chat);
    })));
  render(<BadgeFlowView />);
  click("Assistant");
  await ask("Hold first response");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());

  click("Attach first file");
  await screen.findByRole("button", { name: removeBadge(sentBadgePath) });
  click("Attach original terminal");
  await screen.findByRole("button", { name: removeBadge("Test terminal") });
  fireEvent.change(badgeInput(), { target: { value: "Use this snapshot" } });
  click("Add to queue");
  expect(screen.getByRole("region", { name: "Message queue" })).toBeTruthy();
  expect(screen.queryByRole("button", { name: removeBadge(sentBadgePath) })).toBeNull();
  expect(screen.queryByRole("button", { name: removeBadge("Test terminal") })).toBeNull();

  click("Attach next file");
  await screen.findByRole("button", { name: removeBadge(nextBadgePath) });
  fireEvent.change(badgeInput(), { target: { value: "Keep editing this draft" } });
  await act(async () => pending.shift()!());
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.send).mock.calls[1][2]).toMatchObject({
    question: "Use this snapshot",
    nativeContext: [
      { kind: "workspace-file", path: sentBadgePath },
      { kind: "terminal-output", title: "Test terminal", output: submittedTerminalOutput,
        command: "goga pipeline example --info", exitCode: 1 },
    ],
  });

  await act(async () => pending.shift()!());
  await screen.findByText("Done: Use this snapshot");
  const history = messageRow("Use this snapshot");
  expect(history.getByRole("button", { name: previewBadge(sentBadgePath) })).toBeTruthy();
  fireEvent.click(history.getByRole("button", { name: previewBadge("Test terminal") }));
  const terminal = history.getByRole("region", { name: previewBadge("Test terminal") });
  expect(within(terminal).getByText(submittedTerminalOutput)).toBeTruthy();
  expect(within(terminal).getByText("goga pipeline example --info")).toBeTruthy();
  expect(history.queryByRole("button", { name: removeBadge(sentBadgePath) })).toBeNull();
  expect(history.queryByRole("button", { name: removeBadge("Test terminal") })).toBeNull();
  expect(screen.getByRole("button", { name: removeBadge(nextBadgePath) })).toBeTruthy();
  expect(badgeInput()).toHaveProperty("value", "Keep editing this draft");

  await ask("Send the next draft");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(3));
  expect(vi.mocked(api.send).mock.calls[2][2].nativeContext).toEqual([
    { kind: "workspace-file", path: nextBadgePath },
  ]);
  await act(async () => pending.shift()!());
});

it("restores unrecorded OpenCode text and badges after transport rejects the send", async () => {
  const { api } = sdkAssistantFixture(true, true);
  let reject!: (reason: Error) => void;
  vi.mocked(api.send).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  render(<BadgeFlowView />);
  click("Assistant");
  await screen.findByRole("button", { name: "Send" });
  click("Attach first file");
  await screen.findByRole("button", { name: removeBadge(sentBadgePath) });
  await ask("This did not reach the chat");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(screen.queryByRole("button", { name: removeBadge(sentBadgePath) })).toBeNull();
  await act(async () => reject(Error("Could not submit the test request")));
  await waitFor(() => expect(badgeInput()).toHaveProperty("value", "This did not reach the chat"));
  expect(screen.getByRole("button", { name: removeBadge(sentBadgePath) })).toBeTruthy();
  expect(within(document.querySelector<HTMLElement>(".assistant-transcript")!)
    .queryByText("This did not reach the chat")).toBeNull();
});

it.each([false, true])("keeps a new draft separate after a lost send reply (recorded %s)", async recorded => {
  const { api, native, store } = sdkAssistantFixture(true, true);
  let reject!: (reason: Error) => void;
  vi.mocked(api.send).mockImplementationOnce((handle, generation, prompt) => new Promise((_resolve, fail) => {
    reject = reason => {
      if (recorded) store.set(handle, native({ handle, generation, messages: [
        { role: "user", text: prompt.question, sentContext: prompt.nativeContext },
        { role: "assistant", nativeInterruption: "disconnected", text: "" },
      ] }));
      fail(reason);
    };
  }));
  render(<BadgeFlowView />);
  click("Assistant");
  await screen.findByRole("button", { name: "Send" });
  click("Attach first file");
  await screen.findByRole("button", { name: removeBadge(sentBadgePath) });
  await ask("Original question before transport error");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  click("Attach next file");
  await screen.findByRole("button", { name: removeBadge(nextBadgePath) });
  fireEvent.change(badgeInput(), { target: { value: "New draft" } });
  await act(async () => reject(Error("Transport error")));
  if (recorded) {
    await screen.findByText("Original question before transport error");
    expect(messageRow("Original question before transport error")
      .getByRole("button", { name: previewBadge(sentBadgePath) })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Message queue" })).toBeNull();
  } else {
    const pending = await screen.findByRole("region", { name: "Message queue" });
    expect(within(pending).getByText("Original question before transport error")).toBeTruthy();
    expect(within(pending).getByRole("button", { name: previewBadge(sentBadgePath) })).toBeTruthy();
    expect(within(pending).getByRole("button", { name: "Resume queue" })).toBeTruthy();
  }
  expect(badgeInput()).toHaveProperty("value", "New draft");
  expect(screen.getByRole("button", { name: removeBadge(nextBadgePath) })).toBeTruthy();
  expect(screen.queryByRole("button", { name: removeBadge(sentBadgePath) })).toBeNull();
  expect(api.send).toHaveBeenCalledOnce(); // No implicit retry after a failed acknowledgement.
});

it("retains an unrecorded background message and its badge only in the originating workspace", async () => {
  const { api } = sdkAssistantFixture(true, true);
  let reject!: (reason: Error) => void;
  vi.mocked(api.send).mockImplementationOnce(() => new Promise((_resolve, fail) => { reject = fail; }));
  render(<BadgeFlowView />);
  click("Assistant");
  await screen.findByRole("button", { name: "Send" });
  click("Attach first file");
  await screen.findByRole("button", { name: removeBadge(sentBadgePath) });
  await ask("Background question");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  click("Badge workspace A");
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
  await act(async () => reject(Error("No delivery")));
  await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("B"), "first"));
  expect(screen.queryByRole("button", { name: previewBadge(sentBadgePath) })).toBeNull();
  expect(screen.queryByText("Background question")).toBeNull();
  click("Badge workspace B");
  const queue = await screen.findByRole("region", { name: "Message queue" });
  expect(within(queue).getByText("Background question")).toBeTruthy();
  expect(within(queue).getByRole("button", { name: previewBadge(sentBadgePath) })).toBeTruthy();
  expect(within(queue).getByRole("button", { name: "Resume queue" })).toBeTruthy();
  expect(api.send).toHaveBeenCalledOnce();
});

it("keeps a Claude file badge as a read-only preview beside the recorded message without resending it", async () => {
  const { api, store } = liveClaudeFixture();
  vi.mocked(api.send).mockImplementation(async (handle, generation, prompt) => {
    const next: AssistantChat = { ...store.get(handle)!, generation, messages: [
      ...(store.get(handle)?.messages ?? []),
      { role: "user", text: prompt.question, attachments: prompt.attachments },
      { role: "assistant", text: "Recorded " + prompt.question },
    ] };
    store.set(handle, next);
    return next;
  });
  render(<BadgeFlowView />);
  click("Assistant");
  await screen.findByRole("button", { name: "Send" });
  click("Attach first file");
  await screen.findByRole("button", { name: removeBadge(sentBadgePath) });
  await ask("Explain attached excerpt");
  await screen.findByText("Recorded Explain attached excerpt");
  let row = messageRow("Explain attached excerpt");
  fireEvent.click(row.getByRole("button", { name: previewBadge(sentBadgePath) }));
  const inspector = row.getByRole("region", { name: previewBadge(sentBadgePath) });
  expect(JSON.parse(inspector.textContent!)).toMatchObject({kind: "file", path: sentBadgePath, capture: "editor-snapshot"});
  expect(inspector.textContent).not.toContain("Original saved file excerpt");
  expect(vi.mocked(api.send).mock.calls[0][2].attachments).toContainEqual(expect.objectContaining({
    title: sentBadgePath, text: "Original saved file excerpt",
  }));
  expect(screen.queryByRole("button", { name: removeBadge(sentBadgePath) })).toBeNull();

  click(t("assistant.close"));
  click("Assistant");
  await screen.findByText("Recorded Explain attached excerpt");
  row = messageRow("Explain attached excerpt");
  expect(row.getByRole("button", { name: previewBadge(sentBadgePath) })).toBeTruthy();
  await ask("Follow-up without attachment");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(vi.mocked(api.send).mock.calls[1][2].attachments).not.toEqual(expect.arrayContaining([
    expect.objectContaining({ title: sentBadgePath }),
  ]));
});

it("keeps unrelated OpenCode badges and draft pinned when sending from a Desktop error", async () => {
  const { api, native, store } = sdkAssistantFixture(true, true);
  const h = scopeKey(owner("B")) + "first";
  store.set(h, native({ handle: h, generation: 0, nativeDiagnostics: true, messages: [] }));
  vi.mocked(api.send).mockImplementationOnce(async (handle, generation, prompt) => {
    const next = native({ handle, generation, nativeDiagnostics: true, messages: [
      { role: "user", text: prompt.question, attachments: [
        { kind: "desktop-error", title: "Recorded error", text: "Exact failure details" },
      ] },
      { role: "assistant", text: "Diagnosed" },
    ] });
    store.set(h, next);
    return next;
  });
  render(<AssistantProvider owner={owner("B")} label="Fixture" screen="overview" navigate={() => {}} settings={() => {}}>
    <AssistantHeader />
    <AssistantIcon owner={owner("B")} intent="overview.file" label="Attach unrelated file" prepare={() => ({
      title: nextBadgePath, text: "", nativeSource: { kind: "workspace-file", path: nextBadgePath },
    })} />
    <AssistantIcon owner={owner("B")} intent="errors.visible" label="Diagnose from Desktop" prepare={() => ({
      title: "Recorded failure", text: "",
      diagnosis: { ref: "9aa66048-973f-4192-a9c9-324889ab1b5c", question: "Check this exact failure" },
    })} />
  </AssistantProvider>);
  click("Assistant");
  await screen.findByRole("button", { name: "Send" });
  click("Attach unrelated file");
  await screen.findByRole("button", { name: removeBadge(nextBadgePath) });
  fireEvent.change(badgeInput(), { target: { value: "Keep my own draft" } });
  click("Diagnose from Desktop");
  await screen.findByText("Diagnosed");
  expect(badgeInput()).toHaveProperty("value", "Keep my own draft");
  expect(screen.getByRole("button", { name: removeBadge(nextBadgePath) })).toBeTruthy();
  const row = messageRow("Check this exact failure");
  fireEvent.click(row.getByRole("button", { name: previewBadge(t("assistantErrors.detailsBadge")) }));
  expect(row.getByText("Exact failure details")).toBeTruthy();
});

it.each(["xhigh", "Deep-v2.1"])("shows the server's effort rejection in the Claude chat without treating it as an assistant reply (%s)", async (effort) => {
  const {store, native, api} = sdkAssistantFixture();
  vi.mocked(api.listConnections).mockResolvedValue([{id:"first",name:"Custom",agent:"claude",auth:"claude-custom",
    endpoint:"https://models.example.org/v1",model:"custom-alias",envKeys:[]}]);
  const handle = scopeKey(owner("B")) + "first";
  store.set(handle,native({handle,generation:0,messages:[
    {role:"user",text:"Hi"}, {role:"assistant",text:"",assistantTurnOutcome:{execution:"unconfirmed",history:"notSaved"},
      nativeIssue:{kind:"unsupported",status:422,rejectedClaudeEffort:effort}},
  ]}));
  render(<View />); click("Assistant");
  const notice = await screen.findByRole("alert");
  expect(notice.textContent).toContain(t("assistantHost.claudeCustomEffortRejected",{effort,status:422}));
  expect(notice.textContent?.match(/HTTP 422/g)).toHaveLength(1);
});

it.each(["qwen", "codex"] as const)("shows model attempts and a connection-specific authorization recovery for %s", async (agent) => {
  const { store, native, api } = sdkAssistantFixture();
  const handle = scopeKey(owner("B")) + "first";
  if (agent === "codex") vi.mocked(api.listConnections).mockResolvedValue([{
    id:"first", name:"Codex", agent, auth:"chatgpt", chatGPTLinked:true, chatGPTAccountId:"linked",
    model:"gpt-test", endpoint:"", envKeys:[],
  }]);
  store.set(handle, native({ handle, generation:0, messages:[
    {role:"user", text:"Hello"},
    {role:"assistant", text:"", nativeInterruption:"disconnected",
      nativeIssue:{kind:"authorization", status:401, modelPhase:"forwarded", round:2}},
  ]}));
  render(<View />);
  click("Assistant");
  const notice = await screen.findByRole("alert");
  expect(notice.textContent).toContain("HTTP 401");
  expect(notice.textContent).toContain("Model request 2");
  if (agent === "qwen") {
    expect(notice.textContent).toMatch(/API key/i);
    expect(notice.textContent).not.toMatch(/ChatGPT/);
  } else expect(notice.textContent).toMatch(/Reconnect.*account/i);
});

it.each([true,false])("shows counted inference attempts and the observed forwarding boundary after a read failure (%s)", async forwarded => {
  const {store,native} = sdkAssistantFixture();
  const handle = scopeKey(owner("B")) + "first";
  store.set(handle,native({handle,generation:0,messages:[
    {role:"user",text:"Hi"}, {role:"assistant",text:"",nativeInterruption:"disconnected",
      nativeIssue:{kind:"streamConnectionLost",status:200,round:1,attempts:2,streamForwarded:forwarded}},
  ]}));
  render(<View />); click("Assistant");
  expect((await screen.findByRole("alert")).textContent).toContain("HTTP 200 · Model request 1 · Attempts: 2 · " +
    (forwarded ? "Response data forwarded to the agent" : "No response data forwarded to the agent"));
});

it.each(["completed", "unknown"] as const)(
  "reports that a file was saved after an interrupted reply only with a verified %s action",
  async (state) => {
    const { store, native, api } = sdkAssistantFixture();
    const handle = scopeKey(owner("B")) + "first";
    store.set(handle, native({
      handle, generation: 0, messages: [
        { role: "user", text: "Create a file" },
        { role: "assistant", text: "I started the reply.", nativeInterruption: "disconnected",
          nativeIssue: { kind: "streamConnectionLost", status: 200, round: 103 },
          toolActivity: [{ id: 1, name: "patch", state }] },
      ],
    }));
    render(<View />);
    click("Assistant");
    await screen.findByText("HTTP 200 · Model request 103");
    expect(screen.queryByText("The file was saved before the reply stopped.") !== null).toBe(state === "completed");
    expect(api.send).not.toHaveBeenCalled();
    expect(api.decide).not.toHaveBeenCalled();
  },
);

it("orders a pending OpenCode approval after the user's live mode switch without approving it implicitly", async () => {
  const { api, reply } = sdkAssistantFixture(true, true);
  let acceptMode!: () => void;
  api.setLiveAuto = vi.fn(() => new Promise<boolean>(resolve => { acceptMode = () => resolve(true); }));
  const manual = { id: "web-already-open", label: "websearch", detail: "public lookup", mutates: false };
  let pending = [manual];
  vi.mocked(api.permissions).mockImplementation(async () => pending);
  vi.mocked(api.decide).mockImplementation(async () => { pending = []; });
  render(<View />);
  click("Assistant");
  await ask("Check the current workspace");
  const approve = await screen.findByRole("button", { name: "Approve" });
  await chooseMode("Auto");
  expect(api.setLiveAuto).toHaveBeenCalledExactlyOnceWith(
    vi.mocked(api.send).mock.lastCall?.[0], 0, vi.mocked(api.send).mock.lastCall?.[3], true,
  );
  expect(screen.getByRole("button", { name: "Approve" })).toBe(approve);
  expect(api.decide).not.toHaveBeenCalled();
  fireEvent.click(approve);
  expect(api.decide).not.toHaveBeenCalled();
  await act(async () => acceptMode());
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(
    vi.mocked(api.send).mock.lastCall?.[0], 0, manual.id, true,
  ));
  expect(api.send).toHaveBeenCalledOnce();
  await act(async () => reply("Done"));
});

it.each(["Auto", "Plan"] as const)("transmits SDK %s and keeps reviewed web permissions actionable", async mode => {
  const { api, reply } = sdkAssistantFixture();
  const approval: AssistantPermission = {
    id: "one", label: "websearch", detail: "synthetic public query", mutates: false,
  };
  let settled = false;
  vi.mocked(api.permissions).mockImplementation(async () => settled ? [] : [approval]);
  vi.mocked(api.decide).mockImplementation(async () => { settled = true; });
  render(<View />);
  click("Assistant");
  await chooseMode(mode);
  await toggleAutonomous();
  await ask("Search public information");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.send).mock.lastCall?.[2]).toMatchObject({
    operationMode: mode.toLowerCase(), autonomous: true,
  });
  await screen.findByText("synthetic public query");
  click("Approve");
  await waitFor(() => expect(api.decide).toHaveBeenCalledTimes(1));
  expect(vi.mocked(api.decide).mock.lastCall?.slice(2)).toEqual(["one", true]);
  expect(vi.mocked(api.saveComposer).mock.calls.every(call =>
    call[2].operationMode === undefined && call[2].autonomous === undefined)).toBe(true);
  await act(async () => reply("Done"));
});

const composerConnections: {
  name: string;
  agent: AssistantConnection["agent"];
  auth?: AssistantConnection["auth"];
  chat: Partial<AssistantChat>;
}[] = [
  { name: "Claude Account", agent: "claude", auth: "claude-account", chat: {} },
  { name: "Claude Custom", agent: "claude", auth: "claude-custom", chat: {} },
  ...directSteeringProfiles.map(profile => ({
    ...profile,
    chat: { backend: "opencode-native-exa" as const, nativeWorkspaceTools: true as const, nativeModes: true as const },
  })),
  { name: "OpenCode (workspace only)", agent: "opencode", chat: { backend: "opencode-native-exa", nativeWorkspaceTools: true } },
  { name: "OpenCode (selected file)", agent: "opencode", chat: { backend: "opencode-native-exa", nativeSelectedFile: true } },
  { name: "OpenCode (no workspace tools)", agent: "opencode", chat: { backend: "opencode-native-exa" } },
  { name: "Other adapter", agent: "cursor", chat: {} },
];

it.each(composerConnections)("shows only controls below the input for $name", async ({name, agent, auth, chat}) => {
  const { api } = fixture();
  vi.mocked(api.listConnections).mockResolvedValue([{id: "fixture", name, agent, auth, model: "test", endpoint: "", envKeys: []}]);
  vi.mocked(api.open).mockResolvedValue({
    handle: "fixture", generation: 0, messages: [{role: "user", text: "Fixture history loaded"}], ...chat,
  });
  render(<View />);
  click("Assistant");
  // Wait for the host-selected route, not its connecting state.
  await screen.findByText("Fixture history loaded");
  const send = screen.getByRole("button", {name: t("assistant.send")});
  expect(send.getAttribute("aria-describedby")).toBeNull();
  const shell = send.closest(".assistant-compose-shell")!;
  expect(shell.querySelector(".assistant-writing")?.textContent?.trim()).toBe("");
  const footer = shell.querySelector(".assistant-footer")!.cloneNode(true) as HTMLElement;
  footer.querySelectorAll("button").forEach(button => button.remove());
  expect(footer.textContent?.trim()).toBe("");
  const mode = within(shell as HTMLElement).queryByRole("button", {name: t("assistant.modeReview")});
  expect(Boolean(mode)).toBe(!chat.backend || !!chat.nativeModes);
  expect(api.send).not.toHaveBeenCalled();
});

it("answers a restored SDK question and continues once without sending the original prompt", async () => {
  const { api, native } = sdkAssistantFixture();
  const open = vi.mocked(api.open).getMockImplementation()!;
  const question = clarification();
  const interaction: NonNullable<AssistantChat["interaction"]> = {
    id: question.id, kind: "question", question, status: "waiting", messageIndex: 1,
  };
  const messages: AssistantChat["messages"] = [
    { role:"user", text:"Old prompt" }, { role:"assistant", text:"Waiting" },
  ];
  vi.mocked(api.open).mockImplementation(async (...args) => {
    const row = await open(...args);
    return typeof args[0] === "object" && args[0]?.projectId === "B"
      ? { ...row, interaction, messages } : row;
  });
  api.resolveInteraction = vi.fn(async (handle, generation) => native({
    handle, generation, messages, interaction: {...interaction, status:"ready"},
  }));
  api.continueInteraction = vi.fn(async (handle, generation) => native({
    handle, generation, messages: [
      messages[0], {role:"assistant",text:"Continued from answer"},
    ],
  }));
  render(<View />);
  click("Assistant");
  const previous = await screen.findByRole("region", {name: clarificationPrompt});
  fireEvent.click(within(previous).getByRole("radio", {name:"Brief"}));
  click("Workspace A");
  await waitFor(() => expect(api.open).toHaveBeenCalledWith(owner("A"), "first"));
  await waitFor(() => expect(screen.queryByRole("region", {name: clarificationPrompt})).toBeNull());
  fireEvent.click(answerButton(previous));
  expect(api.resolveInteraction).not.toHaveBeenCalled();
  click("Workspace B");
  const card = await screen.findByRole("region", {name: clarificationPrompt});
  fireEvent.click(within(card).getByRole("radio", {name:"Brief"}));
  const answer = answerButton(card);
  fireEvent.click(answer);
  fireEvent.click(answer);
  await screen.findByText("Continued from answer");
  expect(api.resolveInteraction).toHaveBeenCalledTimes(1);
  expect(api.continueInteraction).toHaveBeenCalledTimes(1);
  expect(api.send).not.toHaveBeenCalled();
  expect(api.decide).not.toHaveBeenCalled();
});

function liveClaudeFixture(marked = true, auth: "claude-account" | "claude-custom" = "claude-account", scope: ScopeRef | null = owner("B")) {
  const { api, store, reply } = fixture();
  const handle = scopeKey(scope) + "first";
  vi.mocked(api.listConnections).mockResolvedValue([{
    id: "first", name: "Fixture Claude", agent: "claude", auth,
    model: "", endpoint: "", envKeys: [],
  }]);
  store.set(handle, { handle, generation: 0, messages: [], ...(marked && { claudeLiveActions: true }) });
  return { api, handle, reply, store };
}

// Permissions here are exactly the display formats produced by the two
// stock hosts. Opening the preview is not a vote in either native session.
it.each([
  ["claude-account", "goga-desktop:goga-demonstration", true],
  ["claude-custom", "goga-desktop:goga-demonstration", false],
  ["codex", "goga-demonstration", true],
  ["qwen", "goga-demonstration", false],
] as const)("renders the live skill review for %s and sends only the user's decision", async (route, id, allow) => {
  const claude = route === "claude-account" || route === "claude-custom";
  const { api, reply } = claude ? liveClaudeFixture(true, route) : sdkAssistantFixture(true, true);
  if (!claude) vi.mocked(api.listConnections).mockResolvedValue([
    { id: "first", name: "Test connection", agent: route, model: "fixture", endpoint: "", envKeys: [] },
  ]);
  const args = claude ? { skill: id, args: "diagram 1" } : { id };
  const detail = claude ? JSON.stringify(args, null, 2) : "skill\n" + JSON.stringify(args);
  const permission = {id: "review-one-skill", label: "skill", detail, mutates: false};
  vi.mocked(api.permissions).mockResolvedValue([permission]);
  render(<View />);
  click("Assistant");
  await ask("Use the demonstration skill");
  const card = (await screen.findByRole("button", { name: "Approve" })).closest("section")!;
  const review = within(card);
  expect(review.getByRole("heading", {name: "Load this skill?"})).toBeTruthy();
  expect(review.getByText("Goga demonstration")).toBeTruthy();
  const toggle = review.getByText("Call parameters");
  const disclosure = toggle.closest("details") as HTMLDetailsElement;
  expect(disclosure.open).toBe(false);
  fireEvent.click(toggle);
  expect(disclosure.open).toBe(true);
  expect(disclosure.textContent).toContain(id);
  if (claude) expect(disclosure.textContent).toContain("diagram 1");
  expect(api.decide).not.toHaveBeenCalled();
  const decision = review.getByRole("button", {name: allow ? "Approve" : "Reject"});
  fireEvent.click(decision);
  fireEvent.click(decision);
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(scopeKey(owner("B"))+"first", 0, permission.id, allow));
  await act(async () => reply("Done"));
});

it.each([
  ["skill", '{"skill":"another-plugin:goga-demonstration","args":"draft 1"}', "another-plugin:goga-demonstration"],
  ["skill", '{"skill":"a-local-skill"}', "a-local-skill"],
  ["skill", '{"skill":42}', null],
  ["skill", 'not a skill preview', null],
  ["read", '{"skill":"goga-desktop:goga-demonstration"}', null],
] as const)("keeps the exact identity or raw fallback when reviewing %s %s", async (label, detail, unknownId) => {
  const {api,reply} = liveClaudeFixture();
  vi.mocked(api.permissions).mockResolvedValue([{id:"unknown-call", label, detail, mutates:false}]);
  render(<View />);
  click("Assistant");
  await ask("Review the call");
  const card = (await screen.findByRole("button", {name:"Approve"})).closest("section")!;
  const review = within(card);
  expect(review.queryByText("Goga demonstration")).toBeNull();
  if (unknownId) {
    expect(review.getByRole("heading",{name:"Load this skill?"})).toBeTruthy();
    expect(review.getByText(unknownId)).toBeTruthy();
  } else {
    expect(review.getByRole("heading",{name:"Approve this action?"})).toBeTruthy();
    expect(card.querySelector("pre")?.textContent).toBe(detail);
  }
  expect(api.decide).not.toHaveBeenCalled();
  await act(async () => reply("Done"));
});

const liveClaudeDirectory = '/private/tmp/fixture "topic"/workspace/current';
const liveClaudeCommand = "\nprintf '%s\\n' 'one'\n\n  printf '%s\\n' 'two'\n";
const liveClaudeBash: AssistantPermission = {
  id: "live-bash", label: "bash", bashPreview: "command", mutates: true,
  detail: "Working directory: " + JSON.stringify(liveClaudeDirectory) + "\n\n" + liveClaudeCommand,
};

const customDiagnosticRef = "9aa66048-973f-4192-a9c9-324889ab1b5c";
function liveCustomDiagnosticFixture(qualified = true) {
  const f = liveClaudeFixture(false, "claude-custom");
  f.store.set(f.handle, { ...f.store.get(f.handle)!, desktopDiagnostics: true,
    ...(qualified && { claudeLiveDiagnostics: true as const }) });
  return f;
}

function CustomDiagnosticView({ workspaceDirty }: {
  workspaceDirty?: (scope: ScopeRef) => boolean;
} = {}) {
  const scope = owner("B");
  return <AssistantProvider owner={scope} label="Fixture" screen="overview" navigate={() => {}} settings={() => {}}
    workspaceDirty={workspaceDirty}>
    <AssistantHeader />
    <AssistantIcon owner={scope} label="Inspect recorded diagnostic" intent="errors.visible"
      prepare={() => ({ title: "Recorded failure", text: "fixture only",
        diagnosis: { ref: customDiagnosticRef, question: "Investigate the selected failure" } })} />
  </AssistantProvider>;
}

it.each(["ordinary chat", "diagnostic"] as const)("offers the same manual Bash and question cards for qualified Claude Custom: %s", async (source) => {
  const { api, handle, store } = liveCustomDiagnosticFixture();
  const question: AssistantUserQuestion = {
    id: "custom-diagnostic-plan", prompt: "Do you agree with this repair plan?", mode: "binary",
    context: "Review the recorded result, fix the cause, and verify separately.", options: [], allowCustom: true,
  };
  let complete!: (chat: AssistantChat) => void;
  vi.mocked(api.send).mockImplementation(() => new Promise<AssistantChat>(resolve => { complete = resolve; }));
  api.resolveInteraction = vi.fn();
  api.continueInteraction = vi.fn();
  vi.mocked(api.permissions).mockResolvedValue([liveClaudeBash]);
  render(<CustomDiagnosticView />);
  click("Assistant");
  if (source === "diagnostic") click("Inspect recorded diagnostic");
  else await ask("Inspect the project");
  const card = within((await screen.findByRole("heading", { name: "Run Bash command?" })).closest("section")!);
  const packet = vi.mocked(api.send).mock.calls[0]![2];
  expect(packet.diagnosticRef).toBe(source === "diagnostic" ? customDiagnosticRef : undefined);
  expect(packet.operationMode).toBeUndefined();
  expect(api.decide).not.toHaveBeenCalled();
  const approve = card.getByRole("button", { name: "Approve" });
  expect(approve).toHaveProperty("disabled", false);
  fireEvent.click(approve);
  fireEvent.click(approve);
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, liveClaudeBash.id, true));
  await act(async () => complete({ ...store.get(handle)!, messages: [
    { role: "user", text: "Investigate the selected failure" },
    { role: "assistant", text: "Waiting for the plan decision" },
  ], interaction: { kind: "question", id: question.id, status: "waiting", question, messageIndex: 1 } }));
  const plan = await screen.findByRole("region", { name: question.prompt });
  expect(within(plan).getByText(question.context!)).toBeDefined();
  expect(api.resolveInteraction).not.toHaveBeenCalled();
});

it.each([
  ["ordinary chat", true], ["ordinary chat", false],
  ["diagnostic", true], ["diagnostic", false],
] as const)("uses the same workspace draft veto in Auto for Claude Custom (%s, dirty: %s)", async (source, dirty) => {
  const { api, handle, reply } = liveCustomDiagnosticFixture();
  const workspaceDirty = vi.fn(() => dirty);
  vi.mocked(api.permissions).mockResolvedValue([{ ...liveClaudeBash, automatic: true }]);
  render(<CustomDiagnosticView workspaceDirty={workspaceDirty} />);
  click("Assistant");
  await chooseMode("Auto");
  if (source === "diagnostic") click("Inspect recorded diagnostic");
  else await ask("Inspect the project");
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, liveClaudeBash.id, !dirty));
  expect(workspaceDirty).toHaveBeenCalledExactlyOnceWith(owner("B"));
  const packet = vi.mocked(api.send).mock.calls[0]![2];
  expect(packet.diagnosticRef).toBe(source === "diagnostic" ? customDiagnosticRef : undefined);
  expect(packet.operationMode).toBe("auto");
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  await act(async () => reply("Done"));
});

it.each([
  ["unqualified chat", false, false, "With approval", {}],
  ["unqualified diagnostic", false, true, "With approval", {}],
  ["write in Plan chat", true, false, "Plan", { mutates: true }],
  ["write in Plan diagnostic", true, true, "Plan", { mutates: true }],
  ["automatic in With approval", true, true, "With approval", { automatic: true as const }],
  ["unframed", true, true, "With approval", { detail: "printf fixture" }],
] as const)("does not display or submit an invalid Custom Claude Bash permission for %s", async (_reason, qualified, diagnostic, mode, override) => {
  const { api, reply } = liveCustomDiagnosticFixture(qualified);
  vi.mocked(api.permissions).mockResolvedValue([{ ...liveClaudeBash, mutates: false, ...override }]);
  render(<CustomDiagnosticView />);
  click("Assistant");
  await chooseMode(mode);
  if (diagnostic) click("Inspect recorded diagnostic");
  else await ask("This is not a diagnosis");
  await waitFor(() => expect(vi.mocked(api.permissions).mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(api.decide).not.toHaveBeenCalled();
  await act(async () => reply("Done"));
});

it.each([true, false])("resumes a saved Custom Claude question in the selected mode when runtime is qualified (%s)", async (qualified) => {
  const { api, handle, store } = liveCustomDiagnosticFixture(qualified);
  const question = clarification();
  const parked: AssistantChat = { ...store.get(handle)!,
    messages: [{ role: "assistant", text: "Ready to continue" }],
    interaction: { id: question.id, kind: "question", status: "ready", messageIndex: 0, question } };
  store.set(handle, parked);
  api.resolveInteraction = vi.fn();
  let complete!: (chat: AssistantChat) => void;
  api.continueInteraction = vi.fn(() => new Promise<AssistantChat>((resolve) => { complete = resolve; }));
  vi.mocked(api.permissions).mockResolvedValue([{ ...liveClaudeBash, mutates: false }]);
  render(<View />);
  click("Assistant");
  await chooseMode("Plan");
  click(t("assistant.interactionContinue"));
  if (qualified) {
    await waitFor(() => expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(handle, 0, question.id, undefined, {
      operationMode: "plan", autonomous: false,
    }));
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(api.decide).not.toHaveBeenCalled();
    fireEvent.click(approve);
    await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, liveClaudeBash.id, true));
  } else {
    await waitFor(() => expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(handle, 0, question.id));
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(api.decide).not.toHaveBeenCalled();
  }
  expect(api.send).not.toHaveBeenCalled();
  await act(async () => complete({ ...parked, interaction: undefined }));
});

it.each(["clean", "dirty", "missing", "failed"] as const)("uses the whole-workspace veto for exact Auto Claude Bash (%s)", async (state) => {
  const { api, reply, handle } = liveClaudeFixture();
  const workspaceDirty = vi.fn(() => {
    if (state === "failed") throw Error("editor state unavailable");
    return state === "dirty";
  });
  const fileDirty = vi.fn(() => false);
  vi.mocked(api.permissions).mockResolvedValue([{ ...liveClaudeBash, automatic: true }]);
  render(<View dirty={fileDirty} workspaceDirty={state === "missing" ? undefined : workspaceDirty} />);
  click("Assistant");
  await chooseMode("Auto");
  await ask("Inspect this project");
  await waitFor(() => expect(vi.mocked(api.permissions).mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, liveClaudeBash.id, state === "clean");
  if (state !== "missing") expect(workspaceDirty).toHaveBeenCalledExactlyOnceWith(owner("B"));
  expect(fileDirty).not.toHaveBeenCalled();
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  await act(async () => reply("Done"));
});

it.each([false,true])("handles the originating Auto Bash vote once while another project is visible (origin dirty: %s)", async dirty => {
  const {api,handle,reply}=liveClaudeFixture();
  const source=owner("B");
  const check=vi.fn((scope:ScopeRef)=>JSON.stringify(scope)===JSON.stringify(source) ? dirty : !dirty);
  let issue=false;
  vi.mocked(api.permissions).mockImplementation(async h=>h===handle && issue ?
    [{...liveClaudeBash,automatic:true as const,nativeBashUserScope:true as const}] : []);
  render(<View workspaceDirty={check}/>);
  click("Assistant");
  await chooseMode("Auto");
  await ask("Check the original workspace");
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  try {
    click("Workspace A");
    await waitFor(()=>expect(api.open).toHaveBeenLastCalledWith(owner("A"),"first"));
    issue=true;
    await waitFor(()=>expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle,0,liveClaudeBash.id,!dirty));
    expect(check).toHaveBeenCalledExactlyOnceWith(source);
    expect(screen.queryByRole("button",{name:"Approve"})).toBeNull();
    expect(screen.queryByText(t("assistant.autoBlocked"))).toBeNull();
    const prior=vi.mocked(api.permissions).mock.calls.filter(([h])=>h===handle).length;
    click("Workspace B");
    await waitFor(()=>expect(vi.mocked(api.permissions).mock.calls.filter(([h])=>h===handle).length).toBeGreaterThan(prior));
    expect(api.decide).toHaveBeenCalledTimes(1);
  } finally { await act(async()=>reply("Done")); }
});

const nativeProfilePath = ".goga/profiles/postmortems.yml";
const nativeProfileEdit: AssistantPermission = {
  id: "create-profile", label: "file.edit", nativePatch: true, mutates: true,
  path: nativeProfilePath, detail: nativeProfilePath, automatic: true,
};

it.each([
  ["Account", false], ["Account", true], ["Custom", false], ["Custom", true],
] as const)("checks only the original Claude %s Auto patch while another project is visible (dirty: %s)", async (runtime, dirty) => {
  const { api, handle, reply } = runtime === "Account" ? liveClaudeFixture() : liveCustomDiagnosticFixture();
  const check = vi.fn((scope: ScopeRef) => scopeKey(scope) === scopeKey(owner("B")) ? dirty : !dirty);
  const workspaceDirty = vi.fn(() => false);
  const tickets: AssistantPermission[] = [
    pendingAutomaticWrite,
    { ...nativeProfileEdit, id: "generic-edit", nativePatch: undefined },
    { ...nativeProfileEdit, id: "manual", automatic: undefined },
    { ...nativeProfileEdit, id: "combined", followUpCheck: "shell-syntax" },
    { ...nativeProfileEdit, id: "different-path", detail: "unrelated.yml" },
    { ...nativeProfileEdit, id: "outside", path: "../other", detail: "../other" },
    nativeProfileEdit,
  ];
  let issued = false;
  vi.mocked(api.permissions).mockImplementation(async h => h === handle && issued ? tickets : []);
  render(<View dirty={check} workspaceDirty={workspaceDirty} />);
  click("Assistant");
  await chooseMode("Auto");
  await ask("Create the profile");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  try {
    click("Workspace A");
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
    issued = true;
    await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, nativeProfileEdit.id, !dirty));
    expect(check).toHaveBeenCalledExactlyOnceWith(owner("B"), nativeProfilePath);
    expect(workspaceDirty).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(screen.queryByText(t("assistant.autoBlocked"))).toBeNull();
    vi.mocked(api.permissions).mockResolvedValue([nativeProfileEdit]);
    const prior = vi.mocked(api.permissions).mock.calls.length;
    click("Workspace B");
    await waitFor(() => expect(vi.mocked(api.permissions).mock.calls.length).toBeGreaterThan(prior));
    expect(api.decide).toHaveBeenCalledTimes(1);
  } finally { await act(async () => reply("Done")); }
});

it("keeps the Claude native profile patch visible for an explicit manual decision", async () => {
  const { api, handle, reply } = liveClaudeFixture();
  const detail = [JSON.stringify([nativeProfilePath]), "", "--- /dev/null", "+++ " + nativeProfilePath,
    "@@ -0,0 +1,1 @@", "+language: Russian", ""].join("\n");
  vi.mocked(api.permissions).mockImplementation(async h => h === handle
    ? [{ ...nativeProfileEdit, automatic: undefined, detail }] : []);
  render(<View dirty={() => false} />);
  click("Assistant");
  await chooseMode("With approval");
  await ask("Create the profile");
  try {
    const diff = await screen.findByRole("region", { name: "Changes in " + nativeProfilePath });
    expect(diff.textContent).toContain("language: Russian");
    click("Workspace A");
    await waitFor(() => expect(api.open).toHaveBeenLastCalledWith(owner("A"), "first"));
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    click("Workspace B");
    await screen.findByRole("region", { name: "Changes in " + nativeProfilePath });
    expect(api.decide).not.toHaveBeenCalled();
    click("Approve");
    await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, nativeProfileEdit.id, true));
  } finally { await act(async () => reply("Done")); }
});

it("does not decide an Auto Bash ticket after the panel was explicitly closed and the turn cancelled", async () => {
  const {api,handle,reply}=liveClaudeFixture();
  let issue=false;
  vi.mocked(api.permissions).mockImplementation(async()=>issue ?
    [{...liveClaudeBash,automatic:true as const,nativeBashUserScope:true as const}] : []);
  const check=vi.fn(()=>false);
  render(<View workspaceDirty={check}/>);
  click("Assistant"); await chooseMode("Auto"); await ask("Check this workspace");
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  click("Close assistant");
  await waitFor(()=>expect(api.cancel).toHaveBeenCalledOnce());
  expect(vi.mocked(api.cancel).mock.calls[0][0]).toBe(handle);
  issue=true;
  click("Assistant");
  await screen.findByRole("button",{name:"Close assistant"});
  await act(async()=>reply("Stopped"));
  expect(api.decide).not.toHaveBeenCalled();
  expect(check).not.toHaveBeenCalled();
});

it("switches the exact Claude response to Auto without accepting its existing manual card", async () => {
  const { api, handle, reply } = liveClaudeFixture();
  api.progress = vi.fn(async () => null);
  let started = false;
  let wasAuto = false;
  api.setLiveAuto = vi.fn(async (_h, _g, _turn, enabled) => {
    if (!started) {
      started = true;
      return false; // First click can be earlier than host turn registration.
    }
    wasAuto = enabled;
    return true;
  });
  const second = { ...liveClaudeBash, id: "next-bash" };
  let pending = [liveClaudeBash];
  vi.mocked(api.permissions).mockImplementation(async () => pending);
  vi.mocked(api.decide).mockImplementation(async (_h, _g, id) => { pending = pending.filter(p => p.id !== id); });
  render(<View workspaceDirty={() => false} />);
  click("Assistant");
  await ask("Inspect the project");
  const approve = await screen.findByRole("button", { name: "Approve" });
  const token = vi.mocked(api.send).mock.lastCall?.[3];
  expect(token).toBeTruthy();
  const picker = await openActions();
  expect(within(picker).getByText(t("assistant.modeLiveAuto"))).toBeTruthy();
  await userEvent.setup().click(within(picker).getByRole("radio", { name: "Auto" }));
  await waitFor(() => expect(wasAuto).toBe(true));
  expect(api.setLiveAuto).toHaveBeenLastCalledWith(handle, 0, token, true);
  expect(api.decide).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Approve" })).toBe(approve);
  pending = [liveClaudeBash, { ...second, automatic: true }];
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, second.id, true));
  expect(screen.getByRole("button", { name: "Approve" })).toBe(approve);
  await chooseMode("With approval");
  await waitFor(() => expect(wasAuto).toBe(false));
  expect(api.setLiveAuto).toHaveBeenLastCalledWith(handle, 0, token, false);
  fireEvent.click(approve);
  await waitFor(() => expect(api.decide).toHaveBeenLastCalledWith(handle, 0, liveClaudeBash.id, true));
  expect(api.send).toHaveBeenCalledOnce();
  await act(async () => reply("Done"));
});

it("keeps manual file cards actionable after leaving and reentering Auto during a Claude response", async () => {
  const { api, handle, reply } = liveClaudeFixture();
  api.setLiveAuto = vi.fn(async () => true);
  render(<View dirty={() => false} />);
  click("Assistant");
  await chooseMode("Auto");
  await ask("Edit this file");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  await chooseMode("With approval");
  await waitFor(() => expect(api.setLiveAuto).toHaveBeenCalledWith(handle, 0, expect.any(String), false));
  const { automatic: _, ...manual } = pendingAutomaticWrite;
  vi.mocked(api.permissions).mockResolvedValue([manual]);
  const approve = await screen.findByRole("button", { name: "Approve" });
  await chooseMode("Auto");
  await waitFor(() => expect(api.setLiveAuto).toHaveBeenLastCalledWith(handle, 0, expect.any(String), true));
  expect(api.decide).not.toHaveBeenCalled();
  expect(screen.getByRole("button", { name: "Approve" })).toBe(approve);
  fireEvent.click(approve);
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, manual.id, true));
  await act(async () => reply("Done"));
});

it.each(["With approval", "Auto", "Plan"] as const)("shows exact live Claude Bash for manual review in %s", async (mode) => {
  const { api, handle, reply } = liveClaudeFixture();
  vi.mocked(api.permissions).mockResolvedValue([{ ...liveClaudeBash, mutates: mode !== "Plan" }]);
  const dirty = vi.fn(() => true);
  render(<View dirty={dirty} />);
  click("Assistant");
  await chooseMode(mode);
  await ask("Inspect this project");
  const card = within((await screen.findByRole("heading", { name: "Run Bash command?" })).closest("section")!);
  const directory = card.getByRole("region", { name: "Working directory" });
  const reveal = within(directory).getByRole("button", { name: "Full path" });
  fireEvent.click(reveal);
  expect(document.getElementById(reveal.getAttribute("aria-controls")!)?.textContent).toBe(liveClaudeDirectory);
  expect(card.getByRole("region", { name: "Bash command with line numbers" }).querySelector("code")?.textContent)
    .toBe(liveClaudeCommand);
  expect(api.decide).not.toHaveBeenCalled();
  const approve = card.getByRole("button", { name: "Approve" });
  expect(approve).toHaveProperty("disabled", false);
  fireEvent.click(approve);
  fireEvent.click(approve);
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, liveClaudeBash.id, true));
  expect(dirty).not.toHaveBeenCalled();
  await act(async () => reply("Done"));
});

it.each(["With approval", "Auto"] as const)("shows a read-only Claude investigation command as a manual approval in %s", async (mode) => {
  const { api, handle, reply } = liveClaudeFixture();
  vi.mocked(api.permissions).mockResolvedValue([{ ...liveClaudeBash, mutates: false }]);
  render(<View workspaceDirty={() => true} />);
  click("Assistant");
  await chooseMode(mode);
  await ask("Investigate a failure without writing");
  const card = within((await screen.findByRole("heading", { name: "Run Bash command?" })).closest("section")!);
  expect(api.decide).not.toHaveBeenCalled();
  fireEvent.click(card.getByRole("button", { name: "Approve" }));
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, liveClaudeBash.id, true));
  await act(async () => reply("Done"));
});

it.each([
  ["unqualified chat", false, "claude-account", false, "With approval", {}],
  ["custom Claude", true, "claude-custom", false, "With approval", {}],
  ["no workspace", true, "claude-account", true, "With approval", { mutates: false }],
  ["forged file path", true, "claude-account", false, "With approval", { path: "file.txt" }],
  ["unframed command", true, "claude-account", false, "With approval", { detail: "printf fixture" }],
  ["not a command review", true, "claude-account", false, "With approval", { bashPreview: undefined, mutates: false }],
  ["workspace writes in Plan", true, "claude-account", false, "Plan", {}],
  ["automatic Bash", true, "claude-account", false, "Auto", { automatic: true, path: "file.txt" }],
] as const)("does not offer or resolve a live Claude Bash request for %s", async (_reason, marked, auth, home, mode, override) => {
  const scope = home ? null : owner("B");
  const { api, reply } = liveClaudeFixture(marked, auth, scope);
  vi.mocked(api.permissions).mockResolvedValue([{ ...liveClaudeBash, ...override }]);
  render(home ? <AssistantProvider owner={null} label="Home" screen="overview" navigate={() => {}} settings={() => {}}>
    <AssistantHeader />
  </AssistantProvider> : <View dirty={() => false} />);
  click("Assistant");
  await chooseMode(mode);
  await ask("Inspect this project");
  await waitFor(() => expect(vi.mocked(api.permissions).mock.calls.length).toBeGreaterThanOrEqual(2));
  expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  expect(api.decide).not.toHaveBeenCalled();
  await act(async () => reply("Done"));
});

it.each(["Auto", "Plan"] as const)("shows a nonmutating Claude live web review in %s", async (mode) => {
  const { api, handle, reply } = liveClaudeFixture();
  vi.mocked(api.permissions).mockResolvedValue([{ id: "web", label: "web_search", detail: "public query", mutates: false }]);
  render(<View />);
  click("Assistant");
  await chooseMode(mode);
  await ask("Search for public information");
  const approve = await screen.findByRole("button", { name: "Approve" });
  expect(api.decide).not.toHaveBeenCalled();
  fireEvent.click(approve);
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, "web", true));
  await act(async () => reply("Done"));
});

function claudePatchFixture() {
  const path = "src/fixture.ts";
  const detail = workspaceReplacePreview({
    path, edits: [
      { oldText: "  const enabled = false;", newText: "  const enabled = true;" },
      { oldText: "  return null;", newText: "  return result;" },
    ],
  }, [4, 9]);
  return { id: "reviewed-claude-edit", ...detail };
}

it.each([["Account", "Approve", true], ["Custom", "Reject", false]] as const)(
  "shows the shared visual diff for Claude %s and leaves %s to the user",
  async (runtime, label, allow) => {
    const { api, handle, reply } = runtime === "Account"
      ? liveClaudeFixture() : liveCustomDiagnosticFixture();
    const permission = claudePatchFixture();
    let pending = [permission];
    vi.mocked(api.permissions).mockImplementation(async () => pending);
    vi.mocked(api.decide).mockImplementation(async () => { pending = []; });
    render(<View dirty={() => false} />);
    click("Assistant");
    await chooseMode("With approval");
    await ask("Apply the requested edit");
    const heading = await screen.findByRole("heading", { name: "Approve this patch?" });
    const card = within(heading.closest(".assistant-approval")! as HTMLElement);
    const diff = card.getByRole("region", { name: "Changes in src/fixture.ts" });
    expect(diff.querySelector(".assistant-patch-row-removed code")?.textContent).toBe("  const enabled = false;");
    expect(diff.querySelector(".assistant-patch-row-added code")?.textContent).toBe("  const enabled = true;");
    expect(diff.querySelectorAll(".assistant-patch-block")).toHaveLength(2);
    fireEvent.click(card.getByRole("button", { name: "Expand diff" }));
    expect(diff.getAttribute("data-expanded")).toBe("true");
    const raw = card.getByText("View raw patch").closest("details")!;
    act(() => { raw.open = true; fireEvent(raw, new Event("toggle")); });
    expect(card.getByRole("region", { name: "Complete patch for all files" }).textContent).toBe(permission.detail);
    expect(card.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
    expect(card.getByRole("button", { name: "Reject" })).toHaveProperty("disabled", false);
    expect(api.decide).not.toHaveBeenCalled();
    fireEvent.click(card.getByRole("button", { name: label }));
    await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, permission.id, allow));
    expect(api.send).toHaveBeenCalledOnce();
    await act(async () => reply("Done"));
  },
);

it("shows the locked follow-up check outside the visual diff of a saved Claude edit", async () => {
  const { api, handle, store } = liveClaudeFixture();
  const path = ".goga/pipelines/review.yml";
  const command = "goga pipeline review --info";
  const preview = workspaceReplacePreview({ path, edits: [
    { oldText: "description: Before", newText: "description: After" },
  ] }, [2]);
  const id = crypto.randomUUID();
  store.set(handle, {
    ...store.get(handle)!,
    messages: [{ role: "assistant", text: "Waiting for confirmation" }],
    interaction: { id, kind: "action", status: "waiting", messageIndex: 0,
      permission: { id, ...preview, label: "file.edit", check: "pipeline-info", followUpCheck: "pipeline-info",
        detail: preview.detail + "\n\n[check] " + command },
    },
  });
  api.resolveInteraction = vi.fn();
  api.continueInteraction = vi.fn();
  render(<View dirty={() => false} />);
  click("Assistant");
  const heading = await screen.findByRole("heading", { name: "Approve this patch?" });
  const card = within(heading.closest(".assistant-approval")! as HTMLElement);
  const diff = within(card.getByRole("region", { name: "Changes in " + path }));
  expect(diff.getByText("description: After")).toBeTruthy();
  expect(diff.queryByText(command)).toBeNull();
  expect(card.getByText(command)).toBeTruthy();
  expect(card.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
  expect(api.resolveInteraction).not.toHaveBeenCalled();
});

it.each(["Auto", "Plan"] as const)(
  "does not show a Claude file diff for a write permission in %s",
  async (mode) => {
    const { api, handle, reply } = liveClaudeFixture();
    const permission = claudePatchFixture();
    vi.mocked(api.permissions).mockResolvedValue([
      mode === "Auto" ? { ...permission, automatic: true } : permission,
    ]);
    render(<View dirty={() => false} />);
    click("Assistant");
    await chooseMode(mode);
    await ask("Inspect or edit this file");
    await waitFor(() => expect(api.permissions).toHaveBeenCalled());
    if (mode === "Auto")
      await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, permission.id, true));
    else
      expect(api.decide).not.toHaveBeenCalled();
    expect(screen.queryByRole("heading", { name: "Approve this patch?" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    await act(async () => reply("Done"));
  },
);

it.each(["With approval", "Auto"] as const)("checks the current editor before live Claude file approval in %s", async (mode) => {
  const { api, handle, reply } = liveClaudeFixture();
  const dirty = vi.fn(() => true);
  const permission: AssistantPermission = { ...pendingAutomaticWrite };
  if (mode === "With approval") delete permission.automatic;
  vi.mocked(api.permissions).mockResolvedValue([permission]);
  render(<View dirty={dirty} />);
  click("Assistant");
  await chooseMode(mode);
  await ask("Edit the file");
  if (mode === "With approval") {
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(approve).toHaveProperty("disabled", true);
    fireEvent.click(approve);
    expect(api.decide).not.toHaveBeenCalled();
  } else {
    await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, permission.id, false));
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
  }
  expect(dirty).toHaveBeenCalledWith(owner("B"), permission.path);
  await act(async () => reply("Done"));
});

it.each(["Plan", "With approval"] as const)("continues a restored Claude question using %s and polls its live approvals", async (mode) => {
  const { api, handle, store } = liveClaudeFixture();
  const question = clarification();
  const parked: AssistantChat = { ...store.get(handle)!, nativeQuestionPlan: true,
    messages: [{ role: "assistant", text: "Ready to continue" }],
    interaction: { id: question.id, kind: "question", status: "ready", messageIndex: 0, question } };
  store.set(handle, parked);
  api.resolveInteraction = vi.fn();
  let complete!: (chat: AssistantChat) => void;
  api.continueInteraction = vi.fn(() => new Promise<AssistantChat>((resolve) => { complete = resolve; }));
  vi.mocked(api.permissions).mockResolvedValue([{ ...liveClaudeBash, mutates: mode !== "Plan" }]);
  render(<View />);
  click("Assistant");
  await expectModeLabel("Plan");
  if (mode !== "Plan") {
    await chooseMode(mode);
    await toggleAutonomous();
  }
  click(t("assistant.interactionContinue"));
  await waitFor(() => expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(handle, 0, question.id, undefined, {
    operationMode: mode === "Plan" ? "plan" : "review", autonomous: mode !== "Plan",
  }));
  const approve = await screen.findByRole("button", { name: "Approve" });
  expect(api.decide).not.toHaveBeenCalled();
  fireEvent.click(approve);
  await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, liveClaudeBash.id, true));
  expect(api.send).not.toHaveBeenCalled();
  await act(async () => complete({ ...parked, interaction: undefined, nativeQuestionPlan: undefined }));
});

it("does not send picker modes while continuing an already resolved Claude action", async () => {
  const { api, handle, store } = liveClaudeFixture();
  const parked: AssistantChat = { ...store.get(handle)!,
    messages: [{ role: "assistant", text: "Action settled" }], interaction: {
      id: liveClaudeBash.id, kind: "action", status: "ready", messageIndex: 0, permission: liveClaudeBash,
    } };
  store.set(handle, parked);
  api.resolveInteraction = vi.fn();
  api.continueInteraction = vi.fn(async () => ({ ...parked, interaction: undefined }));
  render(<View />);
  click("Assistant");
  await chooseMode("Auto");
  click(t("assistant.interactionContinue"));
  await waitFor(() => expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(handle, 0, liveClaudeBash.id));
  expect(api.send).not.toHaveBeenCalled();
});

it.each(["Auto", "Plan"] as const)("does not auto-approve a live Claude named Bash check in %s", async (mode) => {
  const { api, handle, reply } = liveClaudeFixture();
  const path = ".goga/pipelines/debug.yml";
  vi.mocked(api.permissions).mockResolvedValue([{ id: "named-check", label: "bash_check", path,
    detail: "goga pipeline debug --info", mutates: true }]);
  const dirty = vi.fn(() => false);
  render(<View dirty={dirty} />);
  click("Assistant");
  await chooseMode(mode);
  await ask("Check the saved pipeline");
  if (mode === "Auto") {
    const approve = await screen.findByRole("button", { name: "Approve" });
    expect(api.decide).not.toHaveBeenCalled();
    fireEvent.click(approve);
    await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith(handle, 0, "named-check", true));
    expect(dirty).toHaveBeenCalledWith(owner("B"), path);
  } else {
    await waitFor(() => expect(vi.mocked(api.permissions).mock.calls.length).toBeGreaterThanOrEqual(2));
    expect(screen.queryByRole("button", { name: "Approve" })).toBeNull();
    expect(api.decide).not.toHaveBeenCalled();
  }
  await act(async () => reply("Done"));
});

it.each([true, false])("shows a Claude subscription Bash command and sends one deferred decision (%s)", async (allow) => {
  const { api, store } = fixture();
  vi.mocked(api.listConnections).mockResolvedValue([{
    id: "first", name: "Fixture Claude", agent: "claude", auth: "claude-account",
    model: "", endpoint: "", envKeys: [],
  }]);
  const h = scopeKey(owner("B")) + "first";
  const id = "fixture-bash";
  const workdir = '/private/tmp/fixture "topic"/workspace/current';
  const command = "\nprintf '%s\\n' 'one'\n\n  printf '%s\\n' 'two'\n";
  store.set(h, {
    handle: h, generation: 0,
    messages: [{ role: "assistant", text: "Review the command" }],
    interaction: { id, kind: "action", status: "waiting", messageIndex: 0,
      permission: {
        id, label: "bash", bashPreview: "command", mutates: true,
        detail: "Working directory: " + JSON.stringify(workdir) + "\n\n" + command,
      },
    },
  });
  let complete!: (reply: AssistantChat) => void;
  api.resolveInteraction = vi.fn(async () => new Promise<AssistantChat>((resolve) => { complete = resolve; }));
  api.continueInteraction = vi.fn();
  render(<View />);
  click("Assistant");
  const heading = await screen.findByRole("heading", { name: "Run Bash command?" });
  const review = within(heading.closest("section")!);
  const dir = review.getByRole("region", { name: "Working directory" });
  const fullPath = within(dir).getByRole("button", { name: "Full path" });
  fireEvent.click(fullPath);
  expect(document.getElementById(fullPath.getAttribute("aria-controls")!)?.textContent).toBe(workdir);
  const preview = review.getByRole("region", { name: "Bash command with line numbers" });
  expect(preview.querySelector("code")?.textContent).toBe(command);
  expect(review.getByRole("button", { name: "Approve" })).toHaveProperty("disabled", false);
  expect(api.resolveInteraction).not.toHaveBeenCalled();
  const decision = review.getByRole("button", { name: allow ? "Approve" : "Reject" });
  fireEvent.click(decision);
  fireEvent.click(decision);
  expect(api.resolveInteraction).toHaveBeenCalledExactlyOnceWith(h, 0, id, {kind: "action", allow});
  expect(api.decide).not.toHaveBeenCalled();
  await act(async () => complete({ handle: h, generation: 0, messages: [] }));
});

it("does not exempt a Bash-shaped custom Claude permission from its file approval guard", async () => {
  const { api, store } = fixture();
  vi.mocked(api.listConnections).mockResolvedValue([{
    id: "first", name: "Fixture Custom", agent: "claude", auth: "claude-custom",
    model: "fixture", endpoint: "https://fixture.invalid", envKeys: [],
  }]);
  const h = scopeKey(owner("B")) + "first";
  const id = "fixture-custom";
  store.set(h, {
    handle: h, generation: 0,
    messages: [{ role: "assistant", text: "Review the command" }],
    interaction: { id, kind: "action", status: "waiting", messageIndex: 0,
      permission: { id, label: "bash", mutates: true, bashPreview: "command",
        detail: 'Working directory: "/fixture/clone"\n\nprintf fixture',
      },
    },
  });
  api.resolveInteraction = vi.fn();
  api.continueInteraction = vi.fn();
  render(<View />);
  click("Assistant");
  const approve = await screen.findByRole("button", { name: "Approve" });
  expect(approve).toHaveProperty("disabled", true);
  expect(screen.queryByRole("heading", { name: "Run Bash command?" })).toBeNull();
  fireEvent.click(approve);
  expect(api.resolveInteraction).not.toHaveBeenCalled();
});

it.each([
  ["claude-account", "Plan", false, "plan"],
  ["claude-account", "Auto", false, "auto"],
  ["claude-account", "Plan", true, "plan"],
  ["claude-account", "Auto", true, "auto"],
  ["claude-account", "With approval", true, undefined],
  ["claude-custom", "Plan", false, "plan"],
  ["claude-custom", "Auto", true, "auto"],
] as const)("uses the same selected mode for an error attachment with %s and %s (live: %s)", async (auth, mode, live, expectedMode) => {
  const { api, store } = fixture();
  const scope = owner("B");
  const h = scopeKey(scope) + "first";
  vi.mocked(api.listConnections).mockResolvedValue([{
    id: "first", name: "Fixture Claude", agent: "claude", auth,
    model: auth === "claude-account" ? "" : "fixture",
    endpoint: auth === "claude-account" ? "" : "https://fixture.invalid", envKeys: [],
  }]);
  store.set(h, { handle: h, generation: 0, desktopDiagnostics: true, messages: [],
    ...(live && { claudeLiveActions: true }) });
  vi.mocked(api.send).mockResolvedValue({
    handle: h, generation: 0, desktopDiagnostics: true,
    messages: [{role: "assistant", text: "Finished examining fixture"}],
  });
  const ref = "10cbd159-eaef-4d85-aceb-49888a22f13f";
  render(<AssistantProvider owner={scope} label="Fixture" screen="overview" navigate={() => {}} settings={() => {}}>
    <AssistantHeader />
    <AssistantIcon owner={scope} label="Diagnose fixture" intent="errors.visible"
      prepare={() => ({
        title: "Recorded failure",
        text: "fixture only",
        diagnosis: { ref, question: "Investigate the recorded error" },
      })} />
  </AssistantProvider>);
  click("Assistant");
  await chooseMode(mode);
  await expectModeLabel(mode);
  await toggleAutonomous();
  click("Diagnose fixture");
  await screen.findByText("Finished examining fixture");
  expect(api.send).toHaveBeenCalledExactlyOnceWith(h, 0, {
    question: "Investigate the recorded error", intent: "screen.help", screenContext: {screen: "overview"},
    attachments: [{kind:"screen",title:"Current screen",text:"Project · Topic working copy"}], diagnosticRef: ref,
    locale: "en", ...(expectedMode && {operationMode: expectedMode}), autonomous: true,
  });
});

it("renders the saved Claude turn failure in its own history row with Tools", async () => {
  const {api,handle,store}=liveClaudeFixture(true,"claude-custom");
  store.get(handle)!.messages=[{role:"user",text:"Open the test page"},{role:"assistant",
    text:"Local gateway did not send the image.",claudeFailure:"localImage",
    toolActivity:[{id:1,name:"bash",state:"completed"}]}];
  render(<View />);
  click("Assistant");
  const alert=await screen.findByRole("alert");
  expect(alert.textContent).toBe("Local gateway did not send the image.");
  expect(alert.parentElement?.textContent).toMatch(/Tools.*1/);
  expect(screen.getAllByText(alert.textContent!)).toHaveLength(1);
  expect(api.send).not.toHaveBeenCalled();
});

it.each([
  { name: "Claude Account", agent: "claude", auth: "claude-account" },
  { name: "Claude Custom", agent: "claude", auth: "claude-custom" },
  ...directSteeringProfiles,
  { name: "OpenCode", agent: "opencode", endpoint: "" },
] as const)("keeps a completed and saved $name reply quiet without hiding Tools", async connection => {
  const claude = connection.agent === "claude";
  const { api, store } = claude ? liveClaudeFixture(true, connection.auth) : sdkAssistantFixture(true, true);
  if (!claude) vi.mocked(api.listConnections).mockResolvedValue([
    { ...connection, id: "first", model: "fixture", envKeys: [] },
  ]);
  const handle = scopeKey(owner("B")) + "first";
  store.set(handle, { handle, generation: 0, messages: [
    { role: "user", text: "Commit this change" },
    { role: "assistant", text: "Recorded commit.", assistantTurnOutcome: { execution: "succeeded", history: "saved" },
      toolActivity: [{ id: 1, name: "bash", state: "completed" }] },
  ] });
  render(<View />);
  click("Assistant");
  const row = within((await screen.findByText("Recorded commit.")).closest("article")!);
  expect(row.getByText("Tools · 1")).toBeDefined();
  expect(row.queryByRole("status")).toBeNull();
  expect(row.queryByRole("alert")).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
});

describe.each(["claude-account","claude-custom"] as const)("Claude turn outcome in reopened %s chat", auth => {
  it("shows the reason for an empty reply after a rejected command", async () => {
    const {api,handle,store}=liveClaudeFixture(true,auth);
    store.get(handle)!.messages=[{role:"user",text:"Check fixture"},{role:"assistant",text:"",
      claudeFailure:"noAnswer",assistantTurnOutcome:{execution:"failed",history:"notSaved"},
      toolActivity:[{id:1,name:"bash",state:"cancelled"}]}];
    render(<View />);
    click("Assistant");
    const reason=await screen.findByRole("alert");
    expect(reason.textContent).toContain("Claude Code reported that the turn failed.");
    expect(reason.textContent).toContain("Claude Code ended the turn without a final text response. Earlier actions were not repeated.");
    const row=reason.closest("article")!;
    expect(within(row).getByText("Session state was not saved.")).toBeDefined();
    expect(within(row).getByText(/Tools · 1/)).toBeDefined();
    expect(api.send).not.toHaveBeenCalled();
    expect(api.decide).not.toHaveBeenCalled();
  });
  it.each([
    ["succeeded","notSaved","Claude Code finished the reply. Desktop could not save the session for continuation."],
    ["unconfirmed","notSaved","Claude Code did not confirm that the turn finished."],
  ] as const)("keeps the command separate from %s/%s", async (execution, history, label) => {
    const {api,handle,store}=liveClaudeFixture(true,auth);
    store.get(handle)!.messages=[{role:"user",text:"Commit this change"},{role:"assistant",
      text:"Recorded commit.", assistantTurnOutcome:{execution,history},
      ...(execution==="unconfirmed" && {claudeFailure:"runtimeClosed" as const}),
      toolActivity:[{id:1,name:"bash",state:"completed"}]}];
    render(<View />);
    click("Assistant");
    const row=(await screen.findByText("Recorded commit.")).closest("article")!;
    expect(within(row).getByText(label,{exact:false})).toBeDefined();
    expect(within(row).getByText(/Tools · 1/)).toBeDefined();
    if (execution==="unconfirmed") {
      expect(within(row).getByText(/Communication with Claude Code ended/)).toBeDefined();
      expect(within(row).getByText("Session state was not saved.")).toBeDefined();
    }
    expect(api.send).not.toHaveBeenCalled();
    expect(api.decide).not.toHaveBeenCalled();
  });
});

it.each(["claude-account","claude-custom"] as const)("shows an explicit Stop, not a service error, in reopened %s history", async auth => {
  const {api,handle,store}=liveClaudeFixture(true,auth);
  store.get(handle)!.messages=[{role:"user",text:"Commit this change"},{role:"assistant",text:"",nativeInterruption:"stopped",
    toolActivity:[{id:1,name:"bash",state:"completed"}]}];
  render(<View />);
  click("Assistant");
  const status=await screen.findByText("Stopped. Earlier actions will not be repeated automatically.");
  expect(status.getAttribute("role")).toBe("status");
  expect(within(status.closest("article")!).getByText(/Tools · 1/)).toBeDefined();
  expect(api.send).not.toHaveBeenCalled();
});

it("shows the safe Codex Custom effort rejection after reopening without duplicating its status", async () => {
  const {store,native,api} = sdkAssistantFixture();
  vi.mocked(api.listConnections).mockResolvedValue([{id:"first",name:"Codex Custom",agent:"codex",auth:"codex-custom",
    endpoint:"https://models.example.org/v1",model:"custom-model",envKeys:[]}]);
  const handle = scopeKey(owner("B"))+"first";
  store.set(handle,native({handle,generation:0,messages:[
    {role:"user",text:"Hi"},{role:"assistant",text:"",assistantTurnOutcome:{execution:"unconfirmed",history:"notSaved"},
      nativeIssue:{kind:"unsupported",status:422,rejectedCodexEffort:"Deep_2.V-1"}},
  ]}));
  render(<View/>); click("Assistant");
  const notice = await screen.findByRole("alert");
  expect(notice.textContent).toContain("Deep_2.V-1");
  expect(notice.textContent).toContain(t("assistantHost.codexCustomEffortRejected",{effort:"Deep_2.V-1",status:422}));
  expect(notice.textContent?.match(/HTTP 422/g)).toHaveLength(1);
});
