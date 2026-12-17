// @vitest-environment jsdom
import React from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, expect, test, vi } from "vitest";
import { AssistantHeader, AssistantIcon, AssistantProvider } from "../src/renderer/assistant/AssistantContext";
import registry from "../resources/assistant/skills/registry.json";
import { captureChangeBlock, captureMarkdown } from "../src/renderer/assistant/document-context";
import { AssistantContextBadge } from "../src/renderer/assistant/AssistantContextBadge";
import { ProcessesHelp } from "../src/renderer/assistant/ProcessesHelp";
import { FailureHelp } from "../src/renderer/assistant/FailureHelp";
import { terminalAssistantSource } from "../src/renderer/assistant/terminal-source";
import { TopicsWorkspace } from "../src/renderer/TopicsWorkspace";
import { createTopicsStore } from "../src/renderer/topics-model";
import { RetainedViews } from "../src/renderer/RetainedViews";
import { topicsBoardV4 } from "./fixtures/topics-board-v4";
import { setLocale, t } from "../src/shared/i18n";
import type { AssistantAPI, AssistantChat, AssistantConnection, AssistantPermission, AssistantPrompt } from "../src/shared/assistant";

// jsdom does not provide the native dialog top-layer methods.
if (!HTMLDialogElement.prototype.showModal) Object.assign(HTMLDialogElement.prototype, {
  showModal(this: HTMLDialogElement) { this.open = true; },
  close(this: HTMLDialogElement) { this.open = false; },
});

const scope = { projectId: "fixture", topic: "topic", year: "2026", branch: "topic",
  contextId: "ctx-" + "a".repeat(64), revision: "92e3dc5c-a7d9-40c1-8971-f03db8a74884" };
const attached = "must stay in the renderer";
const diagnosticRef = "7e76b033-52d2-4bb4-95c4-15d14b76cb0f";
const catalogItem = { kind: "pipeline-catalog" } as const;
const pipelineItem = { kind: "pipeline-file", path: ".goga/pipelines/verify.yml" } as const;
const workspaceItem = { kind: "workspace-file", path: "src/check.ts" } as const;
const explicitFragment = {
  kind: "fragment", title: "src/check.ts:4–5 [10:38]", text: "validate(input);\nreturn true;",
} as const;
const wholeBuffer = {
  kind: "fragment", title: "src/check.ts:1–25 [0:200] · Whole document", text: "unselected file buffer",
} as const;
function show(native: boolean, messages: AssistantChat["messages"] = [], retry?: AssistantChat["retry"], stock = false, diagnostics = false, app = false,
  verify = vi.fn(async (_value?:unknown) => true), hasRef = true, extra?: Partial<AssistantChat>,
  validateGit = vi.fn(async ():Promise<void>=>{}),
  variant?: { route?: string; connection: {agent: "claude" | "codex" | "qwen"; auth?: AssistantConnection["auth"]; chatGPTLinked?:boolean; chatGPTAccountId?:string} }) {
  const chat: AssistantChat = {
    handle: "chat", generation: 0, messages,
    ...(native && { backend: "opencode-native-exa" }),
    ...(retry && { retry }),
    ...(stock && { nativeStockExecution: true as const }),
    ...(diagnostics && { nativeDiagnostics: true as const, nativeModes: true as const }),
    ...extra,
  };
  const api = {
    listConnections: vi.fn(async () => [variant ? {id:"connected", name:"Test connection", endpoint:"", model:"fixture", envKeys:[], ...variant.connection} : extra?.desktopDiagnostics
      ? {id:"connected", name:"Claude Code fixture", agent:"claude", auth:"claude-custom",
        endpoint:"https://models.example.org/anthropic/v1", model:"fixture", envKeys:[]}
      : { id: "connected", name: "Saved account",
        agent: "codex", auth: "chatgpt", endpoint: "", model: "fixture", envKeys: [] }]),
    open: vi.fn(async (_owner?:unknown,_connection?:string,_purpose?:string)=>chat),
    saveComposer: vi.fn(async (_handle: string, _generation: number, _draft: AssistantPrompt) => {}),
    send: vi.fn(async (_h, _g, content: AssistantPrompt) =>
      ({ ...chat, messages: [{ role: "user", text: content.question },
        { role: "assistant", text: "fixture answer" }] })),
    retry: vi.fn(async (_h: string, _g: number, _id: string): Promise<AssistantChat> => chat),
    permissions: vi.fn(async (): Promise<AssistantPermission[]> => []),
    decide: vi.fn(async (_h: string, _g: number, _id: string, _allow: boolean) => {}),
    ...(extra?.interaction && {
      resolveInteraction: vi.fn<NonNullable<AssistantAPI["resolveInteraction"]>>(async () => chat),
      continueInteraction: vi.fn<NonNullable<AssistantAPI["continueInteraction"]>>(async () => ({
        ...chat, interaction: undefined, nativeQuestionPlan: undefined,
      })),
    }),
    verifyDiagnosticFailure: verify,
  };
  vi.stubGlobal("goga", { assistant: api });
  setLocale("en");
  let runningOutput = "working…\nAPI key: fixture-only";
  function Scenario() {
    const [section, setSection] = React.useState("pipelines");
    return <AssistantProvider owner={app ? null : scope} label="Fixture" screen={variant?.route ?? "overview"} section={section} settings={() => {}}
        navigate={(_scope, admit) => admit()}>
      <AssistantHeader />
      {variant && <AssistantIcon owner={scope} intent="project.document" label="Attach project file"
        prepare={() => ({kind:"file",title:".gitignore",text:"fixture file",
          nativeSource:{kind:"workspace-file",path:".gitignore"}})} />}
      {variant && <AssistantIcon owner={scope} intent="editor.fragments" label="Attach editor change"
        prepare={() => captureChangeBlock("src/pricing.py", "setup\nrate = 20\nkeep\nother\n", "setup\nrate = 22\nkeep\nother edit\n",
          {a:1, b:1, old:["rate = 20"], now:["rate = 22"]})} />}
      <ProcessesHelp owner={scope} />
      <FailureHelp owner={app ? null : scope} action="Operation" error={attached}
        {...(hasRef ? { diagnosticRef } : { diagnosticOperation: "file.read" })} />
      <button type="button" onClick={() => setSection("history")}>Switch section</button>
      <AssistantIcon owner={scope} intent="project.catalog" pipelineHint="catalog"
        label="Open pipeline help" prepare={() => ({ title: ".goga/pipelines/", text: ".goga/pipelines/", kind: "pipeline",
          nativeSource: catalogItem })} />
      <AssistantIcon owner={scope} intent="project.document" pipelineHint={{ filename: "verify.yml" }}
        label="Open pipeline editor" prepare={() => ({ title: pipelineItem.path, text: attached, kind: "pipeline",
          nativeSource: pipelineItem })} />
      <AssistantIcon owner={scope} intent="project.document.catalog.workflow" label="Open workflow help"
        prepare={() => ({ title: ".goga/workflows/", text: ".goga/workflows/", kind: "workflow" })} />
      <AssistantIcon owner={scope} intent="editor.fragments" label="Include selection"
        prepare={() => ({ title: "Synthetic excerpt", text: attached })} />
      <AssistantIcon owner={scope} intent="editor.fragments" label="Attach explicit selection"
        prepare={() => ({ title: "Editor selection", text: "", fragments: [explicitFragment], shareFragments: true })} />
      <AssistantIcon owner={scope} intent="editor.fragments" label="Open file without selecting"
        prepare={() => ({ title: "Unselected editor", text: "", nativeSource: workspaceItem, fragments: [wholeBuffer] })} />
      <AssistantIcon owner={scope} intent="editor.fragments" label="Attach protected file"
        prepare={() => ({ title: "Protected file", text: "synthetic protected contents",
          nativeSource: { kind: "workspace-file", path: ".goga/config.yml" } })} />
      <AssistantIcon owner={scope} intent="changes.commit-message" label="Attach fixture commit"
        prepare={() => ({title:"Selected files",text:"",gitContext:{kind:"git-commit",
          files:[{path:"src/example.ts",change:"patch",text:"-old\n+new"}]}, validateGitContext:validateGit})} />
      <AssistantIcon owner={scope} intent="changes.conflict" label="Attach fixture conflicts"
        prepare={() => ({title:"Selected conflicts",text:"",gitContext:{kind:"git-conflict",
          operation:"rebase",paths:["README.md"]}, validateGitContext:validateGit})} />
      <AssistantIcon owner={scope} intent="terminal.question" label="Attach fixture terminal"
        prepare={() => ({title:"Fixture shell",text:"wrong legacy fallback",kind:"terminal",
          terminalOutput:{kind:"terminal-output",title:"Fixture shell",command:"goga schema",
            output:"Unknown anchor: foundation",exitCode:1}})} />
      <AssistantIcon owner={scope} intent="terminal.question" label="Attach running terminal"
        prepare={() => terminalAssistantSource("Fixture shell", {
          command: "goga build", running: true, output: runningOutput, truncated: true,
        })} />
    </AssistantProvider>;
  }
  render(<Scenario />);
  return Object.assign(api, { appendTerminalOutput: (line: string) => { runningOutput += `\n${line}`; } });
}

afterEach(() => { cleanup(); setLocale("en"); vi.unstubAllGlobals(); });

test.each([true,false])("sends identical Git evidence without automatic dispatch (native %s)", async native => {
  const api = show(native,[],undefined,native,true);
  // Opening the panel, loading its chat and attaching the snapshot are async.
  // Flush that interaction before querying the badge, even on a cold renderer.
  await act(async () => { fireEvent.click(screen.getByRole("button",{name:"Attach fixture terminal"})); });
  expect(screen.getByRole("button",{name:"Preview Fixture shell"})).toBeDefined();
  fireEvent.click(screen.getByRole("button",{name:"Attach fixture commit"}));
  await screen.findByRole("button",{name:/Preview .*commit/i});
  expect(api.send).not.toHaveBeenCalled();
  const box = screen.getByRole("textbox",{name:t("assistant.question")});
  fireEvent.change(box,{target:{value:"Explain these changes"}});
  fireEvent.keyDown(box,{key:"Enter"});
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  const context = (sent:AssistantPrompt) => native ? sent.nativeContext?.filter(item => item.kind.startsWith("git-"))
    : sent.attachments.filter(item => item.kind.startsWith("git-")).map(item => JSON.parse(item.text));
  expect(context(api.send.mock.calls[0][2])).toEqual([
    {kind:"git-commit",files:[{path:"src/example.ts",change:"patch",text:"-old\n+new"}]},
  ]);
  const first = api.send.mock.calls[0][2];
  expect(native ? first.nativeContext?.some(item => item.kind === "terminal-output")
    : first.attachments.some(item => item.kind === "terminal")).toBe(true);
  fireEvent.click(screen.getByRole("button",{name:"Attach fixture conflicts"}));
  await screen.findByRole("button",{name:/Preview .*conflict/i});
  expect(screen.queryByRole("button",{name:/Preview .*commit/i})).toBeNull();
  expect(api.send).toHaveBeenCalledOnce();
  fireEvent.change(box,{target:{value:"Explain this conflict"}});
  fireEvent.keyDown(box,{key:"Enter"});
  await waitFor(()=>expect(api.send).toHaveBeenCalledTimes(2));
  const second = api.send.mock.calls[1][2];
  expect(context(second)).toEqual([{kind:"git-conflict",operation:"rebase",paths:["README.md"]}]);
  expect(native ? second.nativeContext : second.attachments).toHaveLength(1);
});

test.each([true,false])("does not send stale Git evidence and restores typed text (native %s)", async native => {
  const validate = vi.fn(async ():Promise<void>=>{ throw Error("stale evidence") });
  const api = show(native,[],undefined,native,true,false,undefined,true,undefined,validate);
  fireEvent.click(screen.getByRole("button",{name:"Attach fixture commit"}));
  await screen.findByRole("button",{name:/Preview .*commit/i});
  const box = screen.getByRole("textbox",{name:t("assistant.question")}) as HTMLTextAreaElement;
  fireEvent.change(box,{target:{value:"Describe these files"}});
  fireEvent.keyDown(box,{key:"Enter"});
  await waitFor(()=>expect(validate).toHaveBeenCalledOnce());
  expect(api.send).not.toHaveBeenCalled();
  await waitFor(()=>expect(box.value).toBe("Describe these files"));
});

test("removing a Claude Git badge also clears the specialized draft binding without losing typed text", async () => {
  const api = show(false,[],undefined,false,true);
  fireEvent.click(screen.getByRole("button",{name:"Attach fixture terminal"}));
  await screen.findByRole("button",{name:/Preview Fixture shell/});
  fireEvent.click(screen.getByRole("button",{name:"Attach fixture commit"}));
  await screen.findByRole("button",{name:/Preview .*commit/i});
  const box = screen.getByRole("textbox",{name:t("assistant.question")});
  fireEvent.change(box,{target:{value:"A separate question"}});
  fireEvent.click(screen.getByRole("button",{name:/Remove .*commit/i}));
  fireEvent.keyDown(box,{key:"Enter"});
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  const sent = api.send.mock.calls[0][2];
  expect(sent.intent).toBe("screen.help");
  expect(sent.question).toBe("A separate question");
  expect(sent.attachments.map(a=>a.kind)).toEqual(["screen","terminal"]);
});

test("the terminal badge previews the exact command and output sent to native OpenCode", async () => {
  const api = show(true,[],undefined,true,true);
  fireEvent.click(screen.getByRole("button",{name:"Attach fixture terminal"}));
  const badge = await screen.findByRole("group",{name:"Terminal"});
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.click(within(badge).getByRole("button",{name:/Preview Fixture shell/}));
  const preview=within(badge).getByRole("region",{name:/Preview Fixture shell/});
  expect(within(preview).getByText("goga schema")).toBeDefined();
  expect(within(preview).getByText("Unknown anchor: foundation")).toBeDefined();
  const box = screen.getByRole("textbox",{name:t("assistant.question")});
  fireEvent.change(box,{target:{value:"Why did it fail?"}});
  fireEvent.keyDown(box,{key:"Enter"});
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  expect(api.send.mock.calls[0][2]).toMatchObject({
    question:"Why did it fail?",attachments:[],nativeContext:[{
      kind:"terminal-output",title:"Fixture shell",command:"goga schema",output:"Unknown anchor: foundation",exitCode:1,
    }],
  });
  expect(api.send.mock.calls[0][2]).not.toHaveProperty("diagnosticRef");
});

test("a running terminal badge shows a frozen redacted snapshot without an exit code", async () => {
  const api = show(true, [], undefined, true, true);
  fireEvent.click(screen.getByRole("button", { name: "Attach running terminal" }));
  const badge = await screen.findByRole("group", { name: "Terminal" });
  expect(api.send).not.toHaveBeenCalled();
  expect(within(badge).getByText("Still running")).toBeDefined();
  api.appendTerminalOutput("not part of the snapshot");
  fireEvent.click(within(badge).getByRole("button", { name: "Preview Fixture shell" }));
  const preview = within(badge).getByRole("region", { name: "Preview Fixture shell" });
  expect(within(preview).getByText("Still running")).toBeDefined();
  expect(within(preview).getByText("goga build")).toBeDefined();
  expect(within(preview).getByText("Only part of the output is attached.")).toBeDefined();
  expect(within(preview).queryByText(/Exit code|fixture-only|not part of the snapshot/)).toBeNull();
  const output = within(preview).getByText("working… [redacted]").textContent;
  const box = screen.getByRole("textbox", { name: t("assistant.question") });
  fireEvent.change(box, { target: { value: "What is this build doing?" } });
  fireEvent.keyDown(box, { key: "Enter" });
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(api.send.mock.calls[0][2].nativeContext).toEqual([{
    kind: "terminal-output", title: "Fixture shell", command: "goga build", running: true,
    truncated: true, output,
  }]);
});

test("a running command without output does not read like it has completed", () => {
  render(<AssistantContextBadge item={{
    kind: "terminal-output", title: "Fixture shell", command: "goga build", running: true, output: "",
  }} onRemove={() => {}} />);
  act(() => setLocale("ru"));
  const badge = screen.getByRole("group", { name: "Терминал" });
  const trigger = within(badge).getByRole("button", { name: t("assistant.contextPreview", { name: "Fixture shell" }) });
  expect(trigger.getAttribute("aria-describedby")).toBe(within(trigger).getByText("Ещё работает").id);
  fireEvent.click(trigger);
  const preview = within(badge).getByRole("region");
  expect(within(preview).getByText("Вывода пока нет.")).toBeDefined();
  expect(within(preview).queryByText(/Код выхода/)).toBeNull();
});

test("Skip then Stop keeps an attached terminal snapshot for the next message, not the continued turn", async () => {
  const question = {
    id: "pending-clarification", prompt: "Which command failed?",
    mode: "text" as const, options: [], allowCustom: true,
  };
  const messages: AssistantChat["messages"] = [
    { role: "user", text: "Investigate the earlier error" },
    { role: "assistant", text: "" },
  ];
  const waiting = { id: question.id, kind: "question", status: "waiting", question, messageIndex: 1 } as const;
  const api = show(true, messages, undefined, true, true, false, undefined, true, { interaction: waiting });
  const native = await api.open();
  api.open.mockClear();
  const resume = api.continueInteraction!;
  const resolve = api.resolveInteraction!;
  const ready = { ...native, interaction: { ...waiting, status: "ready" as const } };
  const stopped: AssistantChat = { ...native, interaction: undefined,
    messages: [messages[0], { ...messages[1], nativeInterruption: "stopped",
      questionExchanges: [{ prompt: question.prompt, context: "" }] }],
  };
  resolve.mockResolvedValueOnce(ready);
  api.open.mockResolvedValueOnce(native).mockResolvedValue(stopped);
  let finish!: (reply: AssistantChat) => void;
  resume.mockImplementationOnce(() => new Promise<AssistantChat>(done => { finish = done; }));
  const cancel = vi.fn(async () => { finish(stopped); });
  Object.assign(api, { cancel, progress: vi.fn(async () => null) });

  fireEvent.click(screen.getByRole("button", {name: t("assistant.name")}));
  await screen.findByText(question.prompt);
  fireEvent.click(screen.getByRole("button", {name: "Attach fixture terminal"}));
  await screen.findByRole("group", {name: "Terminal"});
  fireEvent.click(screen.getByRole("button", {name: "Skip"}));
  await waitFor(() => expect(resume).toHaveBeenCalledOnce());
  const [, , interactionId, turnToken, modes] = resume.mock.calls[0];
  expect(resolve).toHaveBeenCalledExactlyOnceWith("chat", 0, question.id,
    { kind: "question", answer: { action: "decline" } });
  expect(interactionId).toBe(question.id);
  expect(modes).toEqual({ operationMode: "review", autonomous: false });
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole("button", {name: t("assistant.stop")}));
  expect(cancel).toHaveBeenCalledExactlyOnceWith("chat", 0, turnToken);
  await screen.findByText(t("assistant.nativeInterruption.stopped"));
  expect(screen.queryByRole("alert")).toBeNull();
  expect(screen.queryByRole("dialog")).toBeNull();
  expect(screen.getByText("You skipped the question.")).toBeTruthy();
  expect(screen.getByRole("group", {name: "Terminal"})).toBeTruthy();

  const input = screen.getByRole("textbox", { name: t("assistant.question") });
  fireEvent.change(input, {target: {value: "What does this terminal error mean?"}});
  fireEvent.keyDown(input, {key: "Enter"});
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.click(await screen.findByRole("button", {name: t("assistant.resumeQueue")}));
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(api.send.mock.calls[0][2]).toMatchObject({
    question: "What does this terminal error mean?",
    nativeContext: [{ kind: "terminal-output", command: "goga schema",
      output: "Unknown anchor: foundation", exitCode: 1 }],
  });
  expect(api.send.mock.calls[0][2]).not.toHaveProperty("diagnosticRef");
});

test("an explicit Diagnose click sends one ordinary OpenCode turn with the existing badges and keeps the unsent draft", async () => {
  const api = show(true, [], undefined, true, true);
  let finish!: (chat: AssistantChat) => void;
  api.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", {name:"Open pipeline help"}));
  await screen.findByRole("group", {name:"Folder"});
  fireEvent.click(screen.getByRole("button", {name:"Attach fixture terminal"}));
  await screen.findByRole("group", {name:"Terminal"});
  const input = await screen.findByRole("textbox", {name:t("assistant.question")});
  fireEvent.change(input, {target:{value:"my separate draft"}});
  const diagnose = await screen.findByRole("button", {name:t("assistantErrors.diagnose")});
  fireEvent.click(diagnose);
  fireEvent.click(diagnose);
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(api.open).toHaveBeenCalledExactlyOnceWith(scope,"connected");
  expect(api.send.mock.calls[0][2]).toMatchObject({diagnosticRef, attachments:[],nativeContext:[
    catalogItem,{kind:"terminal-output",command:"goga schema",output:"Unknown anchor: foundation",exitCode:1},
  ]});
  expect(api.send.mock.calls[0][2]).not.toHaveProperty("operationMode");
  expect(JSON.stringify(api.send.mock.calls[0][2])).not.toContain(attached);
  const sent = api.send.mock.calls[0][2];
  await act(async () => finish({handle:"chat",generation:0,backend:"opencode-native-exa",nativeStockExecution:true,
    nativeDiagnostics:true,nativeModes:true,messages:[
      {role:"user",text:sent.question,attachments:[{kind:"desktop-error",title:"Desktop error",text:"Verified saved error"}]},
      {role:"assistant",text:"Diagnosis done"},
    ]}));
  expect((input as HTMLTextAreaElement).value).toBe("my separate draft");
  expect(screen.getByRole("group",{name:"Terminal"})).toBeTruthy();
  expect(screen.getByRole("group",{name:"Folder"})).toBeTruthy();
  const errorBadge = screen.getByRole("group",{name:"Error details"});
  fireEvent.click(within(errorBadge).getByRole("button",{name:"Preview Error details"}));
  expect(within(errorBadge).getByText("Verified saved error")).toBeTruthy();
});

test.each([false, true])("the error badge previews verified evidence during an unfinished turn (OpenCode=%s)", async native => {
  const api = show(native, [], undefined, native, native, false, undefined, true,
    native ? undefined : { desktopDiagnostics: true });
  const report = '{"invocation":"goga schema","stderr":"Invalid YAML"}';
  let verified = false;
  const progress = vi.fn(async () => verified ? { revision: 1, text: "", tools: [], errorDetails: report } : null);
  Object.assign(api, { progress });
  let finish!: (chat: AssistantChat) => void;
  api.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(await screen.findByRole("button", { name: t("assistantErrors.diagnose") }));
  const badge = await screen.findByRole("group", { name: "Error details" });
  const button = within(badge).getByRole("button", { name: "Preview Error details" });
  expect(within(button).getAllByText("Error details")).toHaveLength(1);
  expect(within(button).queryByText("Desktop error")).toBeNull();
  expect((button as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(button);
  const preview = within(badge).getByRole("region", { name: "Preview Error details" });
  expect(within(preview).getByText("Loading error details…")).toBeTruthy();
  verified = true;
  await within(preview).findByText(report);
  expect(api.send).toHaveBeenCalledOnce();
  expect(api.send.mock.calls[0][2].attachments.map(a => a.text)).not.toContain(report);
  const [handle, generation, sent] = api.send.mock.calls[0];
  await act(async () => finish({ handle, generation, messages: [
    { role: "user", text: sent.question, attachments: [{ kind: "desktop-error", title: "Desktop error", text: report }] },
    { role: "assistant", text: "Completed diagnosis" },
  ] }));
  await screen.findByText("Completed diagnosis");
  expect(within(preview).getByText(report)).toBeTruthy();
});

test("Claude uses the same visible badges for pipeline sources without changing the attachment payload", async () => {
  const api = show(false, [], undefined, false, false, false, undefined, true, { desktopDiagnostics: true });
  fireEvent.click(screen.getByRole("button", { name: "Open pipeline help" }));
  const folder = await screen.findByRole("group", { name: "Folder" });
  fireEvent.click(within(folder).getByRole("button", { name: "Preview .goga/pipelines/" }));
  expect(within(folder).getByRole("region").textContent).toContain(".goga/pipelines/");
  fireEvent.click(screen.getByRole("button", { name: "Open pipeline editor" }));
  const file = await screen.findByRole("group", { name: "File" });
  fireEvent.click(within(file).getByRole("button", { name: "Preview .goga/pipelines/verify.yml" }));
  const region=within(file).getByRole("region");
  expect(previewJSON(region)).toMatchObject({kind:"pipeline",path:pipelineItem.path,capture:"editor-snapshot",suggestedSkills:suggestedFor("pipeline-file")});
  expect(region.textContent).not.toContain(attached);
  expect(api.send).not.toHaveBeenCalled();
  const input = screen.getByRole("textbox", { name: t("assistant.question") });
  fireEvent.change(input, { target: { value: "Explain this file" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  const sent = api.send.mock.calls[0][2];
  expect(sent.attachments).toEqual([{ kind: "pipeline", title: pipelineItem.path, text: attached }]);
  expect(sent).not.toHaveProperty("nativeContext");
});

test("a Claude workflow badge persists across screens and can be removed without changing the selected excerpt", async () => {
  const api = show(false, [], undefined, false, false, false, undefined, true, { desktopDiagnostics: true });
  fireEvent.click(screen.getByRole("button", { name: "Open workflow help" }));
  const folder = await screen.findByRole("group", { name: "Folder" });
  expect(within(folder).getByText("Workflows")).toBeTruthy();
  fireEvent.click(screen.getByRole("button", { name: "Switch section" }));
  expect(screen.getByRole("group", { name: "Folder" })).toBe(folder);
  fireEvent.click(screen.getByRole("button", { name: "Attach explicit selection" }));
  const fragment = await screen.findByRole("group", { name: "Fragment" });
  fireEvent.click(within(folder).getByRole("button", { name: "Remove .goga/workflows/" }));
  expect(screen.queryByRole("group", { name: "Folder" })).toBeNull();
  expect(screen.getByRole("group", { name: "Fragment" })).toBe(fragment);
  expect(api.send).not.toHaveBeenCalled();
});

test("Claude sends an ordinary topic turn with the verified error and existing attachments without consuming the draft", async () => {
  const capability = {desktopDiagnostics:true} as const;
  const api = show(false, [], undefined, false, false, false, undefined, true, capability);
  let finish!: (chat:AssistantChat) => void;
  api.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", {name:t("assistant.name")}));
  const input = await screen.findByRole("textbox", {name:t("assistant.question")});
  fireEvent.click(screen.getByRole("button", {name:"Attach explicit selection"}));
  await screen.findByText(explicitFragment.title);
  fireEvent.change(input, {target:{value:"my separate draft"}});
  fireEvent.click(await screen.findByRole("button",{name:t("assistant.modeReview")}));
  fireEvent.click(screen.getByRole("radio",{name:t("assistant.auto")}));
  fireEvent.click(await screen.findByRole("button",{name:t("assistant.auto")}));
  fireEvent.click(screen.getByRole("checkbox",{name:t("assistant.autonomous")}));
  const modeLabel = t("assistant.auto") + " · " + t("assistant.autonomous");
  fireEvent.click(screen.getByRole("button",{name:modeLabel}));
  const diagnose = await screen.findByRole("button", {name:t("assistantErrors.diagnose")});
  fireEvent.click(diagnose);
  fireEvent.click(diagnose);
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(api.open).toHaveBeenCalledExactlyOnceWith(scope,"connected");
  expect(api.verifyDiagnosticFailure.mock.calls.every(([request]) =>
    JSON.stringify(request) === JSON.stringify({scope,ref:diagnosticRef}))).toBe(true);
  const [, , sent] = api.send.mock.calls[0];
  expect(sent).toMatchObject({question:t("assistantErrors.diagnosePrompt"),
    intent:"screen.help", diagnosticRef, locale:"en", operationMode:"auto", autonomous:true,
    attachments:expect.arrayContaining([explicitFragment])});
  expect((input as HTMLTextAreaElement).value).toBe("my separate draft");
  expect(screen.queryByText(t("assistantErrors.diagnoseUnavailable"))).toBeNull();
  await act(async () => finish({handle:"chat",generation:0,...capability,messages:[
    {role:"user",text:sent.question},
    {role:"assistant",text:"Claude diagnostic reply"},
  ]}));
  await screen.findByText("Claude diagnostic reply");
  expect((input as HTMLTextAreaElement).value).toBe("my separate draft");
  expect(screen.getByText(explicitFragment.title)).toBeTruthy();
  expect(screen.getByRole("button",{name:modeLabel})).toBeTruthy();
  fireEvent.keyDown(input,{key:"Enter"});
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(api.send.mock.calls[1][2]).toMatchObject({question:"my separate draft",
    operationMode:"auto",autonomous:true});
  expect(api.send.mock.calls[1][2]).not.toHaveProperty("diagnosticRef");
});

test("Claude handles an app error in the ordinary general chat, never in a project chat", async () => {
  const api = show(false, [], undefined, false, false, true, undefined, true, {desktopDiagnostics:true});
  fireEvent.click(await screen.findByRole("button",{name:t("assistantErrors.diagnose")}));
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(api.open).toHaveBeenCalledExactlyOnceWith(null,"connected");
  expect(api.send.mock.calls[0][2]).toMatchObject({question:t("assistantErrors.diagnosePrompt"),
    intent:"screen.help", diagnosticRef, locale:"en"});
  expect(screen.queryByText(t("assistant.applicationDiagnosticNotice"))).toBeNull();
});

test("a diagnostic source never auto-sends to an unsupported connection", async () => {
  const api = show(false);
  fireEvent.click(await screen.findByRole("button", {name:t("assistantErrors.diagnose")}));
  await screen.findByRole("textbox", {name:t("assistant.question")});
  await screen.findByText(t("assistantErrors.diagnoseUnavailable"));
  expect(api.send).not.toHaveBeenCalled();
});

test("an already open unsupported connection does not turn Diagnose into a silent attachment", async () => {
  const api = show(false);
  fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
  await waitFor(() => expect(api.open).toHaveBeenCalled());
  fireEvent.click(await screen.findByRole("button", { name: t("assistantErrors.diagnose") }));
  await screen.findByText(t("assistantErrors.diagnoseUnavailable"));
  expect(api.send).not.toHaveBeenCalled();
});

test("a label-only popup does not advertise a diagnosis or open a chat", () => {
  const api = show(true, [], undefined, true, true, false, undefined, false);
  expect(screen.queryByRole("button", { name: t("assistantErrors.diagnose") })).toBeNull();
  expect(screen.queryByRole("button", { name: t("assistantErrors.ask") })).toBeNull();
  expect(api.verifyDiagnosticFailure).not.toHaveBeenCalled();
  expect(api.open).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

test("a revoked diagnostic between mounting and clicking stays at the original error", async () => {
  const verify = vi.fn(async () => false).mockResolvedValueOnce(true);
  const api = show(true, [], undefined, true, true, false, verify);
  const diagnose = await screen.findByRole("button", { name: t("assistantErrors.diagnose") });
  fireEvent.click(diagnose);
  await screen.findByText(t("assistantErrors.diagnoseMissing"));
  expect(verify).toHaveBeenCalledTimes(2);
  expect(api.open).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

test("OpenCode uses the ordinary general chat for an app error without forcing Plan", async () => {
  const api = show(true,[],undefined,true,true,true);
  fireEvent.click(await screen.findByRole("button",{name:t("assistantErrors.diagnose")}));
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  expect(api.open).toHaveBeenCalledExactlyOnceWith(null,"connected");
  expect(api.send.mock.calls[0][2]).toMatchObject({diagnosticRef,attachments:[]});
  expect(api.send.mock.calls[0][2]).not.toHaveProperty("operationMode");
  expect(screen.queryByText(t("assistant.applicationDiagnosticNotice"))).toBeNull();
});

test.each([false, true])("a restored native question shows its explicit Plan and sends the current selection after resume (switch=%s)", async switchMode => {
  const id = "7e76b033-52d2-4bb4-95c4-15d14b76cb01";
  const api = show(true, [{role:"assistant",text:"Saved question"}], undefined,true,true,false,undefined,true,{
    nativeQuestionPlan:true,
    interaction:{id,kind:"question",status:"ready",messageIndex:0,question:{
      id,prompt:"Apply this plan?",options:[{id:"yes",label:"Apply"}],mode:"single",allowCustom:true,
    }},
  });
  fireEvent.click(screen.getByRole("button",{name:t("assistant.name")}));
  const picker = await screen.findByRole("button",{name:/^Plan$/});
  if (switchMode) {
    fireEvent.click(picker);
    fireEvent.click(screen.getByRole("radio",{name:/^With approval$/}));
    await screen.findByRole("button",{name:/^With approval$/});
  }
  fireEvent.click(await screen.findByRole("button",{name:t("assistant.interactionContinue")}));
  await waitFor(()=>expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(
    "chat",0,id,undefined,{operationMode:switchMode ? "review" : "plan",autonomous:false},
  ));
  expect(api.send).not.toHaveBeenCalled();
});

test("takes the live mode if it changes while saving an answer to a stock question", async () => {
  const id = "7e76b033-52d2-4bb4-95c4-15d14b76cb09";
  const question = {id,prompt:"Proceed with the proposed repair?",mode:"single" as const,
    options:[{id:"apply",label:"Apply"}],allowCustom:true};
  const waiting: AssistantChat = {
    handle:"chat",generation:0,backend:"opencode-native-exa",nativeModes:true,nativeStockExecution:true,
    nativeDiagnostics:true,messages:[{role:"assistant",text:"Waiting for confirmation"}],
    interaction:{id,kind:"question",status:"waiting",messageIndex:0,question},
  };
  const api = show(true,[],undefined,true,true,false,undefined,true,waiting);
  let settle!: (chat:AssistantChat)=>void;
  api.resolveInteraction!.mockImplementationOnce(() => new Promise(resolve=>{settle=resolve;}));
  fireEvent.click(screen.getByRole("button",{name:t("assistant.name")}));
  fireEvent.click(await screen.findByRole("button",{name:/^With approval$/}));
  fireEvent.click(screen.getByRole("radio",{name:/^Auto$/}));
  const card=await screen.findByRole("region",{name:question.prompt});
  fireEvent.click(within(card).getByRole("radio",{name:"Apply"}));
  fireEvent.click(within(card).getByRole("button",{name:t("assistant.clarificationAnswer")}));
  await waitFor(()=>expect(api.resolveInteraction).toHaveBeenCalledOnce());
  fireEvent.click(screen.getByRole("button",{name:/^Auto$/}));
  fireEvent.click(screen.getByRole("radio",{name:/^With approval$/}));
  await act(async ()=>settle({...waiting,interaction:{...waiting.interaction!,status:"ready"}}));
  await waitFor(()=>expect(api.continueInteraction).toHaveBeenCalledExactlyOnceWith(
    "chat",0,id,undefined,{operationMode:"review",autonomous:false},
  ));
});

test("only host-marked native chats show read/write and mode limitations; no attachment is sent or saved", async () => {
  const api = show(true);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  await waitFor(() => expect(api.open).toHaveBeenCalled());
  await screen.findByRole("group", {name: "Current screen: Project"});
  expect(screen.queryByRole("button", { name: t("assistant.modeReview") })).toBeNull();
  expect(screen.queryByText("Synthetic excerpt")).toBeNull();
  fireEvent.change(input, { target: { value: "public question" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("fixture answer");
  expect(api.send.mock.calls[0][2]).toMatchObject({ question: "public question", attachments: [] });
  expect(api.send.mock.calls[0][2]).not.toHaveProperty("operationMode");
  expect(JSON.stringify(api.saveComposer.mock.calls)).not.toContain(attached);
});

test("freezes the queued message independently of the next draft’s badges", async () => {
  const api = show(true, [], undefined, true);
  let finishTurn!: (chat: AssistantChat) => void;
  api.send.mockImplementationOnce(() => new Promise(resolve => { finishTurn = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "Open pipeline help" }));
  await screen.findByRole("region", { name: t("assistantPlaces.pipelineCatalogTitle") });
  const input = screen.getByRole("textbox", { name: t("assistant.question") });
  expect(api.send).not.toHaveBeenCalled();
  const enter = (question: string) => {
    fireEvent.change(input, { target: { value: question } });
    fireEvent.keyDown(input, { key: "Enter" });
  };
  enter("First question");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());

  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open pipeline editor" })));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Attach explicit selection" })));
  enter("Queued editor question");
  expect(screen.queryByRole("button", { name: t("assistant.remove", { name: pipelineItem.path }) })).toBeNull();
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open pipeline editor" })));
  await act(async () => fireEvent.click(screen.getByRole("button", {
    name: t("assistant.remove", { name: pipelineItem.path }),
  })));
  expect(api.send).toHaveBeenCalledOnce();
  await act(async () => finishTurn({
    handle: "chat", generation: 0, backend: "opencode-native-exa", nativeStockExecution: true,
    messages: [{ role: "user", text: "First question" }, { role: "assistant", text: "First answer" }],
  }));
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(api.send.mock.calls[0][2]).toEqual({
    question: "First question", intent: "screen.help", locale: "en", attachments: [], screenContext: {screen:"overview"},
    nativeContext: [catalogItem],
  });
  expect(api.send.mock.calls[1][2]).toEqual({
    question: "Queued editor question", intent: "screen.help", locale: "en", attachments: [], screenContext: {screen:"overview"},
    nativeContext: [pipelineItem, explicitFragment],
  });
  expect(JSON.stringify(api.saveComposer.mock.calls)).not.toContain("nativeContext");
  expect(JSON.stringify(api.saveComposer.mock.calls)).not.toContain(explicitFragment.text);
});

// Read only the user-visible preview; no test adapter may supply the metadata.
function previewJSON(region: HTMLElement) {
  const pre=region.querySelector("pre");
  expect(pre).not.toBeNull();
  return JSON.parse(pre!.textContent!);
}
const suggestedFor=(kind:string)=>registry.skills.filter(row=>row.relatedSources?.includes(kind))
  .map(({id,when})=>({id,when}));

test("shows what pipeline context will be sent and can send the same question without it", async () => {
  const api = show(true, [], undefined, true);
  fireEvent.click(screen.getByRole("button", { name: "Open pipeline editor" }));
  const name = pipelineItem.path;
  const badge = await screen.findByRole("group", { name: "File" });
  const preview = within(badge).getByRole("button", { name: "Preview " + name });
  expect(within(preview).getByText("verify.yml", { exact: true })).toBeDefined();
  fireEvent.click(preview);
  const details = await screen.findByRole("region", { name: "Preview " + name });
  const descriptor=previewJSON(details);
  expect(descriptor).toMatchObject({kind:"pipeline-file",path:name,capture:"path-only",suggestedSkills:suggestedFor("pipeline-file")});
  expect(descriptor.suggestedSkills.map((skill:{id:string})=>skill.id)).toEqual(["goga-pipeline-yaml"]);
  fireEvent.keyDown(preview, { key: "Escape" });
  expect(screen.queryByRole("region", { name: "Preview " + name })).toBeNull();
  expect(document.activeElement).toBe(preview);
  const remove = within(badge).getByRole("button", { name: t("assistant.remove", { name }) });
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.click(remove);
  expect(screen.queryByRole("group", { name: "File" })).toBeNull();
  expect(screen.queryByRole("region", { name: "Preview " + name })).toBeNull();
  const input = screen.getByRole("textbox", { name: t("assistant.question") });
  fireEvent.change(input, { target: { value: "Do not send a locator" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(api.send.mock.calls[0][2]).toEqual({
    question: "Do not send a locator", intent: "screen.help", locale: "en", attachments: [], screenContext: {screen:"overview"},
  });
});

test("shows a short catalog badge without opening or sending the attached directory", async () => {
  const api = show(true, [], undefined, true);
  fireEvent.click(screen.getByRole("button", { name: "Open pipeline help" }));
  const badge = await screen.findByRole("group", { name: "Folder" });
  const name = t("project.pipelines");
  const preview = within(badge).getByRole("button", { name: "Preview " + name });
  expect(within(preview).getByText(name, { exact: true })).toBeDefined();
  fireEvent.click(preview);
  const details=await screen.findByRole("region", {name:"Preview "+name});
  expect(previewJSON(details)).toMatchObject({kind:"pipeline-catalog",path:".goga/pipelines/",capture:"path-only",
    suggestedSkills:suggestedFor("pipeline-catalog")});
  expect(within(badge).getByRole("button", { name: t("assistant.remove", { name }) })).toBeDefined();
  expect(api.send).not.toHaveBeenCalled();
});

test("keeps independent badges across sections, previews the explicit fragment, and removes only the named item", async () => {
  const api = show(true, [], undefined, true);
  const click = async (name: string) => {
    await act(async () => fireEvent.click(screen.getByRole("button", { name })));
  };
  await click("Open pipeline help");
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  await click("Open pipeline editor");
  await click("Attach explicit selection");
  await click("Attach explicit selection"); // Explicit duplicate capture keeps one chip.
  await click("Open file without selecting");
  await click("Switch section");
  expect(screen.getByRole("group", { name: "Folder" })).toBeDefined();
  expect(screen.getAllByRole("group", { name: "File" })).toHaveLength(2);
  const fragment = screen.getByRole("group", { name: "Fragment" });
  await click("Preview " + explicitFragment.title);
  const details = await screen.findByRole("region", { name: "Preview " + explicitFragment.title });
  expect(details.querySelector("pre")?.textContent).toBe(explicitFragment.text);
  expect(details.textContent).not.toContain(wholeBuffer.text);
  expect(screen.queryByText(wholeBuffer.text)).toBeNull();
  await click(t("assistant.remove", { name: pipelineItem.path }));
  expect(screen.queryByRole("button", { name: "Preview " + pipelineItem.path })).toBeNull();
  expect(screen.getByRole("button", { name: "Preview " + workspaceItem.path })).toBeDefined();
  expect(screen.getByRole("group", { name: "Fragment" })).toBe(fragment);
  expect(screen.getByRole("region", { name: "Preview " + explicitFragment.title })).toBe(details);
  expect(api.send).not.toHaveBeenCalled();

  const question = "Use only the context shown";
  fireEvent.change(input, { target: { value: question } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  expect(api.send.mock.calls[0][2]).toEqual({
    question, intent: "screen.help", locale: "en", attachments: [], screenContext: {screen:"overview"},
    nativeContext: [catalogItem, explicitFragment, workspaceItem],
  });
  expect(JSON.stringify(api.saveComposer.mock.calls)).not.toContain(wholeBuffer.text);
});

test("labels pipeline Help as a chat entry and replaces adjacent hints without stacking", async () => {
  const api = show(true, [], undefined, true);
  const catalogButton = screen.getByRole("button", { name: "Open pipeline help" });
  const editorButton = screen.getByRole("button", { name: "Open pipeline editor" });
  const catalog = t("assistantPlaces.pipelineCatalogTitle");
  fireEvent.click(catalogButton);
  const first = await screen.findByRole("region", { name: catalog });
  expect(first.closest("article")).not.toBeNull();
  expect(within(first.closest("article")!).getByText("Help", { exact: true })).toBeDefined();

  await act(async () => fireEvent.click(catalogButton));
  expect(screen.getAllByRole("region", { name: catalog })).toHaveLength(1);
  await act(async () => fireEvent.click(editorButton));
  const latest = await screen.findByRole("region", { name: "verify.yml" });
  expect(within(latest.closest("article")!).getByText("Help", { exact: true })).toBeDefined();
  expect(screen.queryByRole("region", { name: catalog })).toBeNull();
  expect(screen.getAllByText("Help", { exact: true })).toHaveLength(1);
  expect(api.send).not.toHaveBeenCalled();
  expect(screen.queryByRole("region", { name: t("assistant.queueLabel") })).toBeNull();
});

test("rejects a protected file at capture without removing existing badges or sending anything", async () => {
  const api = show(true, [], undefined, true);
  fireEvent.click(screen.getByRole("button", { name: "Open pipeline help" }));
  const first = await screen.findByRole("group", { name: "Folder" });
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Attach protected file" })));
  expect((await screen.findByRole("alert")).textContent).toBe(t("assistant.contextFileUnavailable"));
  expect(screen.queryByRole("group", { name: "File" })).toBeNull();
  expect(screen.getByRole("group", { name: "Folder" })).toBe(first);
  expect(api.send).not.toHaveBeenCalled();
});

test.each([
  { button: "Open pipeline help", title: "How can I help with pipelines?",
    copy: "pipelineCatalog", context: [catalogItem] },
  { button: "Processes assistant", title: "How can I help with processes?",
    copy: "processes", context: [catalogItem, {kind:"workflow-catalog"}, {kind:"profile-catalog"}] },
] as const)("$button opens with temporary Help, never included in a request or a reopened panel", async ({button, title, copy, context}) => {
  const earlier: AssistantChat["messages"] = [
    { role: "user", text: "Earlier question" }, { role: "assistant", text: "Earlier answer" },
  ];
  const api = show(true, earlier, undefined, true);
  const question = "A new question for the assistant";
  api.send.mockImplementationOnce(async () => {
    const next: AssistantChat = {
      handle: "chat", generation: 0, backend: "opencode-native-exa", nativeStockExecution: true,
      messages: [...earlier, { role: "user", text: question }, { role: "assistant", text: "New answer" }],
    };
    api.open.mockResolvedValue(next);
    return next;
  });
  fireEvent.click(screen.getByRole("button", { name: button }));
  const initialHelp = await screen.findByRole("region", { name: title });
  expect(within(initialHelp).getByRole("button", { name: t("assistant.clear") })).toBeDefined();
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  fireEvent.change(input, { target: { value: question } });
  fireEvent.keyDown(input, { key: "Enter" });

  await screen.findByText("New answer");
  const archived = screen.getByRole("region", { name: title });
  expect(within(archived).queryByRole("button", { name: t("assistant.clear") })).toBeNull();
  expect(screen.getByText("Earlier answer").compareDocumentPosition(archived) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(archived.compareDocumentPosition(screen.getByText(question, { exact: true })) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(api.send.mock.calls[0][2]).toEqual({
    question, intent: "screen.help", locale: "en", attachments: [], screenContext: {screen:"overview"}, nativeContext: context,
  });
  for (const text of [title, t(`assistantPlaces.${copy}Help`), t(`assistantPlaces.${copy}Example`)]) {
    expect(within(archived).getByText(text)).toBeDefined();
    expect(JSON.stringify(api.send.mock.calls)).not.toContain(text);
    expect(JSON.stringify(api.saveComposer.mock.calls)).not.toContain(text);
  }

  fireEvent.click(screen.getByRole("button", { name: t("assistant.close") }));
  fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
  await screen.findByText("New answer");
  expect(screen.queryByRole("region", { name: title })).toBeNull();
  expect(screen.queryByText("Help", { exact: true })).toBeNull();
  expect(api.send).toHaveBeenCalledTimes(1);
});

test("coalesces Help requested during a reply without adding anything to the send queue", async () => {
  const api = show(true, [], undefined, true);
  let finish!: (chat: AssistantChat) => void;
  api.send.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  const question = "Request with a pending reply";
  fireEvent.change(input, { target: { value: question } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open pipeline help" })));
  await act(async () => fireEvent.click(screen.getByRole("button", { name: "Open pipeline editor" })));
  expect(api.send).toHaveBeenCalledOnce();
  expect(screen.queryByRole("region", { name: t("assistant.queueLabel") })).toBeNull();
  await act(async () => finish({
    handle: "chat", generation: 0, backend: "opencode-native-exa", nativeStockExecution: true,
    messages: [{ role: "user", text: question }, { role: "assistant", text: "Finished reply" }],
  }));
  const latest = await screen.findByRole("region", { name: "verify.yml" });
  const reply = screen.getByText("Finished reply");
  expect(reply.compareDocumentPosition(latest) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(screen.queryByRole("region", { name: t("assistantPlaces.pipelineCatalogTitle") })).toBeNull();
  expect(screen.getAllByText("Help", { exact: true })).toHaveLength(1);
  expect(api.send).toHaveBeenCalledOnce();
});

test("same saved Codex connection still exposes normal mode selector when not host-marked", async () => {
  const api = show(false);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  await screen.findByRole("button", { name: t("assistant.modeReview") });
  expect(screen.queryByText(/only sends your message/i)).toBeNull();
  expect(await screen.findByText("Synthetic excerpt")).toBeDefined();
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  fireEvent.change(input, { target: { value: "legacy question" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  expect(JSON.stringify(api.send.mock.calls[0][2])).toContain(attached);
});

test("shows a stopped native turn without blocking the next explicit question", async () => {
  const api = show(true, [
    { role: "user", text: "Initial question" },
    { role: "assistant", text: "Some progress", nativeInterruption: "stopped" },
  ]);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  await screen.findByText("Some progress");
  const stopped = await screen.findByText("Stopped. Earlier actions will not be repeated automatically.");
  expect(stopped.getAttribute("role")).toBe("status");
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: "New question" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  expect(api.send.mock.calls[0][2].question).toBe("New question");
});

test("keeps the native prompt editable when startup failed before the host saved it", async () => {
  const api = show(true);
  api.send.mockRejectedValueOnce(new Error("Isolated OpenCode worker unavailable"));
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  await screen.findByRole("group", {name: "Current screen: Project"});
  fireEvent.change(input, { target: { value: "Keep this exact prompt" } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText(/Isolated OpenCode worker unavailable/);
  await waitFor(() => expect((input as HTMLTextAreaElement).value).toBe("Keep this exact prompt"));
  expect(api.send).toHaveBeenCalledOnce();
  await waitFor(() => expect(api.saveComposer).toHaveBeenLastCalledWith(
    "chat", 0, expect.objectContaining({question:"Keep this exact prompt"}),
  ));
});

const beforeStart = "OpenCode couldn’t start. Check the selected connection in Assistant settings, then try again.";
const interrupted = "Connection lost. Earlier actions will not be repeated automatically.";
const userQuestion = { role: "user", text: "The original request" } as const;
const completedActivity = [{ id: 1, name: "Bash", state: "completed" as const }];
const retryCheckpoint = { id: "startup-checkpoint", messageIndex: 1, reason: "Internal reason" };
const startupTurn = { role: "assistant", text: "", nativeFailure: "startup" } as const;

test("shows a specific bundled-resource failure once, without a Docker warning", async () => {
  const detail = t("assistant.nativeBundledSkillsUnavailable");
  show(true, [userQuestion, { ...startupTurn, text: detail }], retryCheckpoint);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(detail);
  expect(screen.getAllByText(detail)).toHaveLength(1);
  expect(screen.queryByText(beforeStart)).toBeNull();
  expect(within(alert.closest("article")!).getByRole("button", {name:"Retry request"})).toBeDefined();
});

test("shows a saved startup failure in the affected assistant row and retries that same request", async () => {
  const api = show(true, [userQuestion, startupTurn], retryCheckpoint);
  api.retry.mockResolvedValueOnce({handle: "chat", generation: 0, backend: "opencode-native-exa",
    messages: [userQuestion, {role: "assistant", text: "Retried answer"}]});
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(beforeStart);
  expect(alert.classList.contains("assistant-native-error")).toBe(true);
  expect(alert.closest("article")).not.toBeNull();
  expect(screen.queryByText("Internal reason")).toBeNull();
  expect(api.retry).not.toHaveBeenCalled();
  fireEvent.click(within(alert.closest("article")!).getByRole("button", {name: "Retry request"}));
  await screen.findByText("Retried answer");
  expect(api.retry.mock.calls).toEqual([["chat", 0, "startup-checkpoint"]]);
  expect(api.send).not.toHaveBeenCalled();
  expect(screen.getAllByText(userQuestion.text)).toHaveLength(1);
  expect(screen.queryByRole("alert")).toBeNull();
});

test("places a fresh durable pre-send failure above the composer without restoring or resending automatically", async () => {
  const api = show(true);
  api.send.mockResolvedValueOnce({
    handle: "chat", generation: 0, backend: "opencode-native-exa",
    messages: [userQuestion, startupTurn], retry: retryCheckpoint,
  });
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  await screen.findByRole("group", {name: "Current screen: Project"});
  fireEvent.change(input, { target: { value: userQuestion.text } });
  fireEvent.keyDown(input, { key: "Enter" });
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toBe(beforeStart);
  expect(alert.closest("article")).not.toBeNull();
  expect((input as HTMLTextAreaElement).value).toBe("");
  expect(api.send).toHaveBeenCalledTimes(1);
  expect(api.retry).not.toHaveBeenCalled();
});

test("keeps partial native results and restores an interrupted prompt only as an explicit editable draft", async () => {
  const api = show(true, [userQuestion, {
    role: "assistant", text: "Partial answer", nativeInterruption: "disconnected", toolActivity: completedActivity,
  }]);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  const alert = await screen.findByRole("alert");
  const row = within(alert.closest("article")!);
  expect(alert.textContent).toBe(interrupted);
  expect(row.getByText("Partial answer")).toBeDefined();
  expect(row.getByText(/Tools · 1/)).toBeDefined();
  expect(row.queryByRole("button", { name: "Retry request" })).toBeNull();
  fireEvent.change(input, { target: { value: "A separate draft" } });
  expect(row.queryByRole("button", { name: "Use as draft" })).toBeNull();
  fireEvent.change(input, { target: { value: "" } });
  fireEvent.click(row.getByRole("button", { name: "Use as draft" }));
  expect((input as HTMLTextAreaElement).value).toBe(userQuestion.text);
  expect(api.send).not.toHaveBeenCalled();
  expect(api.retry).not.toHaveBeenCalled();
});

test("removes a duplicate transport error when the interrupted request was saved", async () => {
  const api = show(true);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  await screen.findByRole("group", {name: "Current screen: Project"});
  api.open.mockResolvedValueOnce({
    handle: "chat", generation: 0, backend: "opencode-native-exa",
    messages: [userQuestion, {
      role: "assistant", text: "", nativeInterruption: "disconnected", toolActivity: completedActivity,
    }],
  });
  api.send.mockRejectedValueOnce(new Error("Transport details"));
  fireEvent.change(input, { target: { value: userQuestion.text } });
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText(interrupted);
  expect(screen.queryByText(/Transport details/)).toBeNull();
  expect(screen.getByRole("alert").closest("article")).not.toBeNull();
  expect((input as HTMLTextAreaElement).value).toBe("");
  expect(api.send).toHaveBeenCalledOnce();
  expect(api.retry).not.toHaveBeenCalled();
});

test("offers a previous interrupted request as a draft even after a newer successful message", async () => {
  const api = show(true, [userQuestion, {
    role: "assistant", text: "Previous progress", nativeInterruption: "interrupted",
  }, {role: "user", text: "Another request"}, {role: "assistant", text: "A newer answer"}]);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  const row = within((await screen.findByText("Previous progress")).closest("article")!);
  fireEvent.click(row.getByRole("button", {name: "Use as draft"}));
  expect((input as HTMLTextAreaElement).value).toBe(userQuestion.text);
  expect(api.send).not.toHaveBeenCalled();
  expect(api.retry).not.toHaveBeenCalled();
});

test("a retried startup that reaches the tools and then disconnects is not retryable again", async () => {
  const api = show(true, [userQuestion, startupTurn], retryCheckpoint);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const retry = await screen.findByRole("button", {name: "Retry request"});
  api.open.mockResolvedValueOnce({
    handle: "chat", generation: 0, backend: "opencode-native-exa",
    messages: [userQuestion, {
      role: "assistant", text: "Partial new answer", nativeInterruption: "disconnected", toolActivity: completedActivity,
    }],
  });
  api.retry.mockRejectedValueOnce(new Error("Retry transport details"));
  fireEvent.click(retry);
  await screen.findByText(interrupted);
  const row = within((await screen.findByText("Partial new answer")).closest("article")!);
  expect(row.getByRole("alert").textContent).toBe(interrupted);
  expect(row.getByText(/Tools · 1/)).toBeDefined();
  expect(row.getByRole("button", {name: "Use as draft"})).toBeDefined();
  expect(screen.queryByRole("button", {name: "Retry request"})).toBeNull();
  expect(screen.queryByText(/Retry transport details/)).toBeNull();
  expect(screen.getAllByText(userQuestion.text)).toHaveLength(1);
  expect(api.retry).toHaveBeenCalledOnce();
  expect(api.send).not.toHaveBeenCalled();
});

test("polls tools and obtains an explicit decision during a native retry", async () => {
  const api = show(true, [userQuestion, startupTurn], retryCheckpoint);
  Object.assign(api, {progress: vi.fn(async () => ({
    revision: 1, text: "Retry in progress", tools: [{id: 1, name: "shell", state: "running"}],
  }))});
  api.permissions.mockResolvedValue([{id: "native-shell", label: "shell", detail: "Fixture command", mutates: false}]);
  let finish!: (reply: AssistantChat) => void;
  api.retry.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  api.decide.mockImplementationOnce(async () => finish({
    handle: "chat", generation: 0, backend: "opencode-native-exa",
    messages: [userQuestion, {role: "assistant", text: "Completed after approval"}],
  }));
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  fireEvent.click(await screen.findByRole("button", {name: "Retry request"}));
  const approve = await screen.findByRole("button", {name: "Approve"});
  await screen.findByText(/Tools · 1/);
  expect(screen.queryByText(beforeStart)).toBeNull();
  expect(api.decide).not.toHaveBeenCalled();
  fireEvent.click(approve);
  await screen.findByText("Completed after approval");
  expect(api.decide).toHaveBeenCalledExactlyOnceWith("chat", 0, "native-shell", true);
  expect(api.send).not.toHaveBeenCalled();
});

test("shows the specific native failure once with safe model metadata and preserves progress", async () => {
  const requestId = "req_0123456789abcdef";
  const api = show(true, [userQuestion, {
    role: "assistant", text: "Work already visible", nativeInterruption: "disconnected",
    nativeIssue: {kind: "quota", status: 429, round: 2, requestId},
    toolActivity: completedActivity,
  }]);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const alert = await screen.findByRole("alert");
  const row = within(alert.closest("article")!);
  expect(alert.textContent).toContain("The model server rejected the request because the usage limit was reached.");
  expect(alert.textContent).toContain("HTTP 429 · Model request 2 · Reference: " + requestId);
  expect(alert.textContent).toContain("Earlier actions will not be repeated automatically.");
  expect(screen.queryByText(/Connection lost/)).toBeNull();
  expect(row.getByText("Work already visible")).toBeDefined();
  expect(row.getByText(/Tools · 1/)).toBeDefined();
  expect(row.getByRole("button", {name: "Use as draft"})).toBeDefined();
  expect(api.retry).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

test("keeps Stop neutral and silently ignores irrelevant or malformed diagnostic metadata", async () => {
  show(true, [
    userQuestion,
    {
      role: "assistant", text: "", nativeInterruption: "stopped",
      nativeIssue: {kind: "network", status: 503, round: 9},
    },
    {role: "user", text: "Another request"},
    {
      role: "assistant", text: "", nativeInterruption: "disconnected",
      nativeIssue: {kind: "empty", status: 701, round: -3, requestId: "Untrusted metadata"},
    },
  ]);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const stop = await screen.findByText("Stopped. Earlier actions will not be repeated automatically.");
  const alert = await screen.findByRole("alert");
  expect(stop.getAttribute("role")).toBe("status");
  expect(alert.textContent).toContain("OpenCode finished without returning any text.");
  expect(screen.queryByText(/HTTP |Model request|Untrusted metadata/)).toBeNull();
  expect(screen.queryByText(/Connection lost/)).toBeNull();
});

function nativeResetFixture(stock = false) {
  const messages: AssistantChat["messages"] = [
    {role: "user", text: "Old native request"},
    {role: "assistant", text: "Old native answer"},
  ];
  const api = show(true, messages, undefined, stock);
  let generation = 0;
  let composer: AssistantPrompt | undefined;
  let undo: AssistantChat["resetUndo"];
  let history = messages;
  const snapshot = (): AssistantChat => ({
    handle: "chat", backend: "opencode-native-exa", generation,
    ...(stock && { nativeStockExecution: true as const }),
    messages: history, ...(composer && {composer}),
    ...(undo && undo.expiresAt > Date.now() && {resetUndo: undo}),
  });
  const check = (handle: string, expectedGeneration: number) => {
    if (handle !== "chat" || generation !== expectedGeneration) {
      throw Error(t("assistantHost.changed"));
    }
  };
  const clear = vi.fn(async (handle: string, expectedGeneration: number) => {
    check(handle, expectedGeneration);
    history = [];
    generation++;
    undo = undefined;
    composer = undefined;
    return snapshot();
  });
  const beginReset = vi.fn(async (handle: string, expectedGeneration: number, immediate?: true) => {
    check(handle, expectedGeneration);
    if (!immediate) undo = {token: "native-reset-token", expiresAt: Date.now() + 5000, previousMessages: history};
    history = [];
    generation++;
    return snapshot();
  });
  const undoReset = vi.fn(async (handle: string, expectedGeneration: number, token: string) => {
    check(handle, expectedGeneration);
    if (!undo || token !== undo.token || undo.expiresAt <= Date.now()) throw Error(t("assistantHost.changed"));
    history = undo.previousMessages;
    undo = undefined;
    return snapshot();
  });
  Object.assign(api, {clear, beginReset, undoReset});
  api.open.mockImplementation(async () => snapshot());
  api.saveComposer.mockImplementation(async (handle, expectedGeneration, next) => {
    check(handle, expectedGeneration);
    composer = next;
  });
  api.send.mockImplementation(async (handle, expectedGeneration, prompt) => {
    check(handle, expectedGeneration);
    history = [{role: "user", text: prompt.question}, {role: "assistant", text: "New native answer"}];
    return snapshot();
  });
  return {api, clear, beginReset, undoReset};
}

test("saves a draft typed while OpenCode is thinking before dispatching its queued follow-up", async () => {
  const api = show(true);
  let finishTurn!: (chat: AssistantChat) => void;
  let finishSave!: () => void;
  api.send.mockImplementationOnce(() => new Promise(resolve => { finishTurn = resolve; }));
  api.saveComposer.mockImplementation(async (_h, _g, draft) => {
    if (draft.question === "New unsent draft")
      await new Promise<void>(resolve => { finishSave = resolve; });
  });
  fireEvent.click(screen.getByRole("button", {name: t("assistant.name")}));
  await screen.findByRole("group", {name: "Current screen: Project"});
  const input = screen.getByRole("textbox", {name: t("assistant.question")});
  const enter = (question: string) => {
    fireEvent.change(input, {target: {value: question}});
    fireEvent.keyDown(input, {key: "Enter"});
  };

  vi.useFakeTimers();
  try {
    await act(async () => enter("Thinking prompt"));
    expect(api.send).toHaveBeenCalledOnce();
    enter("Queued follow-up");
    fireEvent.change(input, {target: {value: "Earlier unsent draft"}});
    await act(async () => vi.advanceTimersByTimeAsync(200));
    fireEvent.change(input, {target: {value: "New unsent draft"}});
    await act(async () => vi.advanceTimersByTimeAsync(200));
    expect(api.saveComposer).toHaveBeenCalledOnce();
    expect(screen.queryByRole("alert")).toBeNull();

    await act(async () => finishTurn({
      handle: "chat", generation: 0, backend: "opencode-native-exa",
      messages: [{ role: "user", text: "Thinking prompt" }, { role: "assistant", text: "First reply" }],
    }));
    expect(api.saveComposer).toHaveBeenCalledTimes(2);
    expect(api.saveComposer).toHaveBeenLastCalledWith(
      "chat", 0, expect.objectContaining({question: "New unsent draft"}),
    );
    expect(api.send).toHaveBeenCalledOnce();
    await act(async () => finishSave());
    expect(api.send).toHaveBeenCalledTimes(2);
    expect(api.send.mock.calls[1][2].question).toBe("Queued follow-up");
    expect(input).toHaveProperty("value", "New unsent draft");
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("stops the exact running native turn before clearing and keeps the queued work paused", async () => {
  const {api, clear, beginReset} = nativeResetFixture();
  let finishTurn!: (chat: AssistantChat) => void;
  let finishCancel!: () => void;
  const cancel = vi.fn(() => new Promise<void>(resolve => { finishCancel = resolve; }));
  Object.assign(api, {cancel, progress: vi.fn(async () => null)});
  api.send.mockImplementationOnce(() => new Promise(resolve => { finishTurn = resolve; }));
  fireEvent.click(screen.getByRole("button", {name: t("assistant.name")}));
  await screen.findByText("Old native answer");
  const input = screen.getByRole("textbox", {name: t("assistant.question")});
  function enter(text: string) {
    fireEvent.change(input, {target: {value: text}});
    fireEvent.keyDown(input, {key: "Enter"});
  }
  enter("Current request");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  enter("Next request");
  fireEvent.change(input, {target: {value: "Keep this draft"}});
  const trash = screen.getByRole("button", {name: t("assistant.clear")});
  expect(trash).toHaveProperty("disabled", false);
  fireEvent.click(trash);
  const confirmation = screen.getByRole("dialog", {name: t("assistant.clearWhileActiveTitle")});
  expect(beginReset).not.toHaveBeenCalled();
  fireEvent.click(within(confirmation).getByRole("button", {name: t("assistant.clearStopAndClear")}));
  const sent = api.send.mock.calls[0] as unknown[];
  expect(typeof sent[3]).toBe("string");
  expect(cancel).toHaveBeenCalledExactlyOnceWith("chat", 0, sent[3]);
  expect(beginReset).not.toHaveBeenCalled();
  await act(async () => finishTurn({
    handle: "chat", generation: 0, backend: "opencode-native-exa",
    messages: [userQuestion, { role: "assistant", text: "Stopped reply", nativeInterruption: "stopped" }],
  }));
  expect(beginReset).not.toHaveBeenCalled();
  await act(async () => finishCancel());
  await waitFor(() => expect(beginReset).toHaveBeenCalledExactlyOnceWith("chat", 0, true));
  expect(clear).not.toHaveBeenCalled();
  expect(input).toHaveProperty("value", "Keep this draft");
  expect(screen.queryByText("Old native answer")).toBeNull();
  const queued = within(await screen.findByRole("region", { name: t("assistant.queueLabel") }));
  expect(queued.getByText("Next request")).toBeTruthy();
  expect(queued.getByRole("button", { name: t("assistant.resumeQueue") })).toHaveProperty("disabled", false);
  expect(api.send).toHaveBeenCalledOnce();
});

test("clears native history immediately from the header and sends a preserved draft only on explicit click", async () => {
  const {api, clear: clearHistory, beginReset, undoReset} = nativeResetFixture();
  fireEvent.click(screen.getByRole("button", {name: t("assistant.name")}));
  const clear = await screen.findByRole("button", {name: t("assistant.clear")});
  const input = screen.getByRole("textbox", {name: t("assistant.question")}) as HTMLTextAreaElement;

  vi.useFakeTimers();
  try {
    fireEvent.change(input, {target: {value: "New task in the composer"}});
    await act(async () => fireEvent.click(clear));
    expect(clearHistory).not.toHaveBeenCalled();
    expect(beginReset).toHaveBeenCalledExactlyOnceWith("chat", 0, true);
    expect((await api.open()).composer?.question).toBe("New task in the composer");
    expect(screen.queryByText("Old native answer")).toBeNull();
    expect(screen.queryByRole("button", {name: t("assistant.clearUndo")})).toBeNull();
    expect(screen.queryByRole("alert")).toBeNull();
    expect(input.value).toBe("New task in the composer");
    expect(api.send).not.toHaveBeenCalled();
    expect(undoReset).not.toHaveBeenCalled();

    const send = screen.getByRole("button", {name: t("assistant.send")});
    expect((send as HTMLButtonElement).disabled).toBe(false);
    await act(async () => fireEvent.click(send));
    expect(api.send).toHaveBeenCalledExactlyOnceWith("chat", 1,
      expect.objectContaining({question: "New task in the composer", attachments: []}));
    expect(screen.getByText("New native answer")).toBeDefined();
    expect(screen.queryByRole("alert")).toBeNull();
  } finally {
    vi.useRealTimers();
  }
});

test("undo restores native history using the new generation without starting or replaying a turn", async () => {
  const {api, clear: clearHistory, beginReset, undoReset} = nativeResetFixture();
  fireEvent.click(screen.getByRole("button", {name: "Open pipeline help"}));
  const hint = within(await screen.findByRole("region", {name: "How can I help with pipelines?"}));
  await act(async () => fireEvent.click(hint.getByRole("button", {name: t("assistant.clear")})));
  const undo = hint.getByRole("button", {name: t("assistant.clearUndo")});
  expect(undo.textContent).toContain(t("assistant.clearSeconds", {seconds: 5}));
  await act(async () => fireEvent.click(undo));

  expect(clearHistory).not.toHaveBeenCalled();
  expect(beginReset).toHaveBeenCalledExactlyOnceWith("chat", 0);
  expect(undoReset).toHaveBeenCalledExactlyOnceWith("chat", 1, "native-reset-token");
  expect(hint.getByRole("button", {name: t("assistant.clear")})).toBeDefined();
  expect(screen.queryByRole("button", {name: t("assistant.clearUndo")})).toBeNull();
  expect(screen.getAllByText("Old native request")).toHaveLength(1);
  expect(screen.getAllByText("Old native answer")).toHaveLength(1);
  expect(screen.queryByRole("alert")).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
  expect(api.retry).not.toHaveBeenCalled();
});

test("does not move a queued source snapshot to a new conversation generation", async () => {
  const { api, beginReset } = nativeResetFixture(true);
  let interrupt!: (chat: AssistantChat) => void;
  api.send.mockImplementationOnce(() => new Promise(resolve => { interrupt = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: "Open pipeline help" }));
  await screen.findByText("Old native answer");
  const input = screen.getByRole("textbox", { name: t("assistant.question") });
  const enter = (question: string) => {
    fireEvent.change(input, { target: { value: question } });
    fireEvent.keyDown(input, { key: "Enter" });
  };
  enter("First generation question");
  await waitFor(() => expect(api.send).toHaveBeenCalledOnce());
  enter("Queued question");
  await act(async () => interrupt({
    handle: "chat", generation: 0, backend: "opencode-native-exa", nativeStockExecution: true,
    messages: [userQuestion, { role: "assistant", text: "", nativeInterruption: "disconnected" }],
  }));
  await screen.findByRole("button", { name: t("assistant.resumeQueue") });
  fireEvent.click(screen.getByRole("button", { name: t("assistant.clear") }));
  await waitFor(() => expect(beginReset).toHaveBeenCalledExactlyOnceWith("chat", 0, true));
  await waitFor(() => expect(screen.queryByText("Old native answer")).toBeNull());
  fireEvent.click(screen.getByRole("button", { name: t("assistant.resumeQueue") }));
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(2));
  expect(api.send.mock.calls[0][2]).toHaveProperty("nativeContext", [catalogItem]);
  expect(api.send.mock.calls[1]).toEqual(["chat", 1, {
    question: "Queued question", intent: "screen.help", locale: "en", attachments: [], screenContext: {screen:"overview"},
  }]);
});

test("clearing after an interruption preserves a paused queue even if the native chat reopens before the response", async () => {
  const { api, clear, beginReset } = nativeResetFixture();
  let releaseReset!: () => void;
  const waitForReply = new Promise<void>(resolve => { releaseReset = resolve; });
  const reset = beginReset.getMockImplementation()!;
  beginReset.mockImplementationOnce(async (...args) => {
    const next = await reset(...args);
    await waitForReply;
    return next;
  });
  let interrupt!: (chat: AssistantChat) => void;
  api.send.mockImplementationOnce(() => new Promise(resolve => { interrupt = resolve; }));
  fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
  await screen.findByText("Old native answer");
  const input = screen.getByRole("textbox", { name: t("assistant.question") });
  const enter = (question: string) => {
    fireEvent.change(input, { target: { value: question } });
    fireEvent.keyDown(input, { key: "Enter" });
  };
  enter("Active message when connection drops");
  await waitFor(() => expect(api.send).toHaveBeenCalledTimes(1));
  enter("Undispatched question");
  const queued = await screen.findByRole("region", { name: t("assistant.queueLabel") });
  expect(within(queued).getByText("Undispatched question")).toBeDefined();
  await act(async () => interrupt({
    handle: "chat", generation: 0, backend: "opencode-native-exa",
    messages: [userQuestion, { role: "assistant", text: "", nativeInterruption: "disconnected" }],
  }));
  expect(within(queued).getByRole("button", { name: t("assistant.resumeQueue") })).toBeDefined();
  fireEvent.click(screen.getByRole("button", { name: t("assistant.clear") }));
  try {
    await waitFor(() => expect(beginReset).toHaveBeenCalledExactlyOnceWith("chat", 0, true));
    fireEvent.click(screen.getByRole("button", { name: t("assistant.close") }));
    fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
    const newQueue = within(await screen.findByRole("region", { name: t("assistant.queueLabel") }));
    expect(newQueue.getByRole("button", { name: t("assistant.resumeQueue") })).toBeDefined();
    expect(newQueue.getByText("Undispatched question")).toBeDefined();
    expect(clear).not.toHaveBeenCalled();
    expect(screen.queryByRole("button", {name: t("assistant.clearUndo")})).toBeNull();
    expect(api.send).toHaveBeenCalledTimes(1);
  } finally {
    await act(async () => releaseReset());
  }
  fireEvent.click(screen.getByRole("button", { name: t("assistant.resumeQueue") }));
  await screen.findByText("New native answer");
  expect(api.send).toHaveBeenCalledTimes(2);
  expect(api.send.mock.calls[1]).toEqual(["chat", 1, expect.objectContaining({ question: "Undispatched question" })]);
});

test("refreshes an already stale native chat on Clear without retrying a destructive action or discarding unsent text", async () => {
  const { api, clear: clearHistory, beginReset } = nativeResetFixture();
  fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
  const clear = await screen.findByRole("button", { name: t("assistant.clear") });
  const input = screen.getByRole("textbox", { name: t("assistant.question") });
  fireEvent.change(input, { target: { value: "Do not lose this draft" } });
  api.saveComposer.mockRejectedValueOnce(Error(t("assistantHost.changed")));
  api.open.mockResolvedValueOnce({ handle: "chat", generation: 1, backend: "opencode-native-exa", messages: [] });
  fireEvent.click(clear);
  await waitFor(() => expect(screen.queryByText("Old native answer")).toBeNull());
  expect((input as HTMLTextAreaElement).value).toBe("Do not lose this draft");
  expect(clearHistory).not.toHaveBeenCalled();
  expect(beginReset).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();

  api.send.mockResolvedValueOnce({
    handle: "chat", generation: 1, backend: "opencode-native-exa",
    messages: [{ role: "user", text: "Do not lose this draft" }, { role: "assistant", text: "Recovered answer" }],
  });
  api.saveComposer.mockResolvedValue(undefined);
  fireEvent.keyDown(input, { key: "Enter" });
  await screen.findByText("Recovered answer");
  expect(api.send).toHaveBeenCalledExactlyOnceWith("chat", 1, expect.objectContaining({ question: "Do not lose this draft" }));
});

test("an ACP failure shows the verified model request stage in the affected reply and offers a draft, not automatic replay", async () => {
  const api = show(true, [userQuestion, {
    role: "assistant", text: "", nativeInterruption: "disconnected",
    nativeIssue: { kind: "acpRequest", modelPhase: "completed", round: 2 },
  }]);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const alert = await screen.findByRole("alert");
  expect(alert.textContent).toContain("OpenCode rejected the assistant request.");
  expect(alert.textContent).toContain("Desktop received a complete model response");
  expect(alert.textContent).toContain("Model request 2");
  expect(screen.queryByRole("button", { name: "Retry request" })).toBeNull();
  fireEvent.click(within(alert.closest("article")!).getByRole("button", { name: "Use as draft" }));
  expect(screen.getByRole("textbox", { name: t("assistant.question") })).toHaveProperty("value", userQuestion.text);
  expect(api.send).not.toHaveBeenCalled();
  expect(api.retry).not.toHaveBeenCalled();
});

test.each([
  ["stock_exec", "toolNativeBash", "Working directory: /fixture\n\nprintf test"],
  ["stock_edit", "interactionEditFile", "Two saved files\n\n+change"],
] as const)("lets the user approve the full %s request without a projected single-file path", async (label, title, detail) => {
  const api = show(true, [], undefined, true);
  api.permissions.mockResolvedValue([{ id: "review", label, detail, mutates: true }]);
  let finish!: () => void;
  api.send.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { finish = resolve; });
    return { handle: "chat", generation: 0, backend: "opencode-native-exa",
      messages: [{ role: "assistant", text: "finished" }] };
  });
  fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
  const input = await screen.findByPlaceholderText(t("assistant.nativeExaQuestion"));
  fireEvent.change(input, { target: { value: "Perform the operation" } });
  fireEvent.keyDown(input, { key: "Enter" });
  try {
    const review = await screen.findByRole("button", { name: t("assistant.approveAction") });
    expect(review).toHaveProperty("disabled", false);
    expect(review.closest("section")?.querySelector("pre")?.textContent).toBe(detail);
    expect(review.closest("section")?.querySelector("header p")?.textContent).toBe("Fixture · " + t(`assistant.${title}`));
    fireEvent.click(review);
    await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith("chat", 0, "review", true));
  } finally {
    await act(async () => finish?.());
  }
});

test.each([
  ["stock_exec", true, true],
  // The host exposes a direct Plan shell review as "shell", not "stock_exec".
  ["shell", false, false],
] as const)("shows the exact framed %s permission before a one-time decision", async (label, mutates, allow) => {
  const directory = '/private/tmp/fixture "two"/workspace/tools/schema-check';
  const command = [
    "",
    "python3 - <<'PY'",
    "from pathlib import Path",
    "",
    "\t# Keep indentation and blank lines as supplied",
    "print(Path('a path/" + "ab".repeat(85) + "'))",
    "PY",
    "  ",
  ].join("\n");
  const api = show(true, [], undefined, true);
  api.permissions.mockResolvedValue([{
    id: "bash-review", label, mutates, detail: "Working directory: " + JSON.stringify(directory) + (label === "stock_exec" ? '\nShell options: {"timeout":250001,"background":false}' : "") + "\n\n" + command,
  }]);
  let finish!: () => void;
  api.send.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => { finish = resolve; });
    return { handle: "chat", generation: 0, messages: [] };
  });
  fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
  const input = await screen.findByPlaceholderText(t("assistant.nativeExaQuestion"));
  fireEvent.change(input, { target: { value: "Review this command" } });
  fireEvent.keyDown(input, { key: "Enter" });
  try {
    const heading = await screen.findByRole("heading", { name: "Run Bash command?" });
    const card = heading.closest<HTMLElement>("section.assistant-approval")!;
    const review = within(card);
    if (label === "stock_exec") {
      expect(review.getByText("Requested timeout: 250001 ms")).toBeTruthy();
      expect(review.getByText("Foreground")).toBeTruthy();
    } else expect(review.queryByText("Foreground")).toBeNull();
    const folder = review.getByRole("region", { name: "Working directory" });
    expect(within(folder).getByText("…/tools/schema-check")).toBeTruthy();
    const path = within(folder).getByRole("button", { name: "Full path" });
    const exactPath = document.getElementById(path.getAttribute("aria-controls")!)!;
    expect(exactPath.hidden).toBe(true);
    fireEvent.click(path);
    expect(path.getAttribute("aria-expanded")).toBe("true");
    expect(exactPath.hidden).toBe(false);
    expect(exactPath.textContent).toBe(directory);

    const viewport = review.getByRole("region", { name: "Bash command with line numbers" });
    expect(viewport.tabIndex).toBe(0);
    expect(viewport.querySelector("code")?.textContent).toBe(command);
    expect(viewport.querySelector('[aria-hidden="true"]')?.textContent).toBe("1\n2\n3\n4\n5\n6\n7\n8");
    expect(review.getByText("8 lines")).toBeTruthy();
    const expand = review.getByRole("button", { name: "Expand" });
    expect(expand.getAttribute("aria-expanded")).toBe("false");
    expect(expand.getAttribute("aria-controls")).toBe(viewport.id);
    fireEvent.click(expand);
    expect(review.getByRole("button", { name: "Collapse" }).getAttribute("aria-expanded")).toBe("true");
    expect(viewport.querySelector("code")?.textContent).toBe(command);
    expect(api.decide).not.toHaveBeenCalled();
    const decision = review.getByRole("button", { name: allow ? "Approve" : "Reject" });
    expect(viewport.contains(decision)).toBe(false);
    fireEvent.click(decision);
    await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith("chat", 0, "bash-review", allow));
  } finally {
    await act(async () => finish?.());
  }
});

test.each([
  ["command", false, false],
  ["pipeline-info", false, false],
  ["command", true, false],
  ["pipeline-info", true, false],
  ["pipeline-info", false, true],
  [undefined, false, false],
] as const)(
  "keeps the native shell preview and warning or fallback distinct: %s (stock %s, malformed %s)",
  async (bashPreview, stock, malformed) => {
    const check = "goga pipeline fixture --info";
    const detail = bashPreview === "pipeline-info"
      ? (malformed ? "printf test" : check) + "\n\n" + t("assistant.pipelineInfoRuntime")
      : check + "\n\nprintf '%s\\n' 'part of the same Bash source'";
    const api = show(true, [], undefined, stock);
    api.permissions.mockResolvedValue([{
      id: "scoped-review", label: "shell", mutates: false, detail, bashPreview,
    }]);
    let finish!: () => void;
    api.send.mockImplementationOnce(async () => {
      await new Promise<void>(resolve => { finish = resolve; });
      return { handle: "chat", generation: 0, messages: [] };
    });
    fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
    const input = await screen.findByPlaceholderText(t("assistant.nativeExaQuestion"));
    fireEvent.change(input, { target: { value: "Review this request" } });
    fireEvent.keyDown(input, { key: "Enter" });
    try {
      const approve = await screen.findByRole("button", { name: "Approve" });
      const card = approve.closest<HTMLElement>("section.assistant-approval")!;
      const review = within(card);
      expect(review.queryByRole("region", { name: "Working directory" })).toBeNull();
      if (bashPreview === "pipeline-info" && !malformed) {
        expect(review.getByText(/Check saved pipeline/)).toBeTruthy();
        expect(review.queryByRole("heading", { name: "Run Bash command?" })).toBeNull();
        expect(card.querySelector("pre")?.textContent).toBe(check);
        const warning = review.getByText(t("assistant.pipelineInfoRuntime"));
        expect(warning.closest("pre, [hidden]")).toBeNull();
        act(() => setLocale("ru"));
        expect(review.getByText(t("assistant.pipelineInfoRuntime")).closest("pre, [hidden]")).toBeNull();
      } else if (bashPreview === "command") {
        expect(review.getByRole("heading", { name: "Run Bash command?" })).toBeTruthy();
        const source = review.getByRole("region", { name: "Bash command with line numbers" }).querySelector("code");
        expect(source?.textContent).toBe(detail);
      } else {
        expect(review.getByRole("heading", { name: "Approve this action?" })).toBeTruthy();
        expect(card.querySelector("pre")?.textContent).toBe(detail);
      }
      expect(api.decide).not.toHaveBeenCalled();
    } finally {
      await act(async () => finish?.());
    }
  },
);

test("shows a Changes-style stock patch review without changing the whole-patch decision", async () => {
  const first = "goga/build/CODEMANIFEST";
  const second = ".goga/workflows/refinement.yml";
  const patchFile = (path: string, oldLine: number, before: string, after: string) => [
    `Index: /private/tmp/fixture/${path}`,
    "===================================================================",
    `--- /private/tmp/fixture/${path}`,
    `+++ /private/tmp/fixture/${path}`,
    `@@ -${oldLine},1 +${oldLine},1 @@`,
    `-${before}`,
    `+${after}`,
    "",
  ].join("\n");
  const raw = patchFile(first, 21, "  strict_validation: false", "  strict_validation: true") +
    patchFile(second, 9, "    title: Prepare workspace", "    title: Validate workspace");
  const api = show(true, [], undefined, true);
  api.permissions.mockResolvedValue([{
    id: "two-file-review", label: "stock_edit", detail: JSON.stringify([first, second]) + "\n\n" + raw, mutates: true,
  }]);
  let finish!: () => void;
  api.send.mockImplementationOnce(async () => {
    await new Promise<void>(resolve => { finish = resolve; });
    return { handle: "chat", generation: 0, messages: [] };
  });
  fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
  const input = await screen.findByRole("textbox", { name: t("assistant.question") });
  fireEvent.change(input, { target: { value: "Review the changes" } });
  fireEvent.keyDown(input, { key: "Enter" });
  try {
    const files = await screen.findByRole("region", { name: "Changed files" });
    const card = files.closest<HTMLElement>("section.assistant-approval")!;
    const review = within(card);
    expect(review.getByRole("heading", { name: "Approve this patch?" })).toBeTruthy();
    expect(review.getByText("Approval applies to all files in this patch.")).toBeTruthy();
    expect(within(files).getByRole("button", { name: new RegExp(first) }).getAttribute("aria-pressed")).toBe("true");
    expect(within(review.getByRole("region", { name: `Changes in ${first}` })).getByText(/strict_validation: true/)).toBeTruthy();
    fireEvent.click(within(files).getByRole("button", { name: /refinement\.yml/ }));
    const diff = review.getByRole("region", { name: `Changes in ${second}` });
    expect(within(diff).getByText(/title: Validate workspace/)).toBeTruthy();
    expect(diff.textContent).not.toContain("/private/tmp/fixture");
    fireEvent.click(review.getByRole("button", { name: "Expand diff" }));
    expect(review.getByRole("button", { name: "Compact diff" }).getAttribute("aria-expanded")).toBe("true");
    expect(api.decide).not.toHaveBeenCalled();
    const rawToggle = review.getByText("View raw patch");
    const details = rawToggle.closest("details")!;
    expect(details.open).toBe(false);
    details.open = true;
    fireEvent(details, new Event("toggle"));
    await waitFor(() => expect(details.querySelector("pre")?.textContent).toBe(raw));
    expect(review.getByRole("button", { name: "Approve" })).toBeTruthy();
    expect(review.getByRole("button", { name: "Reject" })).toBeTruthy();
    act(() => setLocale("ru"));
    expect(review.getByRole("heading", { name: "Утвердить этот патч?" })).toBeTruthy();
    expect(review.getByRole("button", { name: "Отклонить" })).toBeTruthy();
    fireEvent.click(review.getByRole("button", { name: "Утвердить" }));
    await waitFor(() => expect(api.decide).toHaveBeenCalledExactlyOnceWith("chat", 0, "two-file-review", true));
  } finally {
    await act(async () => finish?.());
  }
});

test("shows the interrupted outcome rather than an approval on reopening a conversation", async () => {
  const api = show(true, [
    { role: "user", text: "Initial request" },
    { role: "assistant", text: "Earlier answer" },
    { role: "user", text: "Please edit this" },
    { role: "assistant", text: "", nativeInterruption: "interrupted" },
  ]);
  fireEvent.click(screen.getByRole("button", { name: t("assistant.name") }));
  await screen.findByText(t("assistant.nativeInterruption.interrupted"));
  expect(screen.getByText("Earlier answer")).toBeDefined();
  expect(screen.queryByRole("button", { name: t("assistant.approveAction") })).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
  expect(api.decide).not.toHaveBeenCalled();
});

test.each([
  ["succeeded", "notSaved", "OpenCode finished the reply. Desktop could not save the session for continuation."],
  ["unconfirmed", "notSaved", "OpenCode did not confirm that the turn finished."],
  ["failed", "notSaved", "OpenCode reported that the turn failed."],
  ["interrupted", "notSaved", "OpenCode reported that the turn was interrupted."],
  ["interrupted", "saved", "OpenCode reported that the turn was interrupted."],
  ["succeeded", "saved", null],
] as const)("shows the recorded OpenCode outcome %s / %s on opening the chat", async (execution, history, label) => {
  const api = show(true, [userQuestion, {
    role:"assistant", text:"Commit recorded.", toolActivity:completedActivity,
    openCodeOutcome:{execution,history},
    ...(history === "notSaved" && {nativeInterruption:"disconnected" as const,
      nativeIssue:{kind:"worker" as const, modelPhase:"completed" as const, status:200,round:5}}),
  }]);
  fireEvent.click(screen.getByRole("button", {name:"Include selection"}));
  const article = (await screen.findByText("Commit recorded.")).closest("article")!;
  if (label) expect(within(article).getByText(label, {exact:false})).toBeDefined();
  else {
    expect(within(article).queryByRole("status")).toBeNull();
    expect(within(article).queryByRole("alert")).toBeNull();
  }
  expect(within(article).getByText(/Tools · 1/)).toBeDefined();
  expect(article.textContent).not.toContain("Desktop could not determine why");
  if (execution !== "succeeded" && history === "notSaved") expect(within(article).getByText("Session state was not saved.")).toBeDefined();
  expect(api.retry).not.toHaveBeenCalled();
  expect(api.send).not.toHaveBeenCalled();
});

test("a finished reply with a saved edit and a continuation failure is not an interrupted action", async () => {
  const api = show(true, [userQuestion, {
    role: "assistant", text: "The artifacts were renamed.", toolActivity: [
      { id: 1, name: "patch", state: "completed" }, { id: 2, name: "Bash", state: "completed" },
    ], openCodeOutcome: { execution: "succeeded", history: "notSaved" },
    nativeInterruption: "disconnected", nativeIssue: { kind: "checkpoint", status: 200, round: 7 },
  }]);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const row = within((await screen.findByText("The artifacts were renamed.")).closest("article")!);
  expect(row.getByText(/could not save the session for continuation/i)).toBeDefined();
  expect(row.getByText(/Tools · 2/)).toBeDefined();
  expect(row.queryByText(/before the reply stopped|HTTP 200/i)).toBeNull();
  expect(row.queryByRole("button", { name: "Use as draft" })).toBeNull();
  expect(row.queryByRole("alert")).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
});

test.each([
  ["settle", "OpenCode did not confirm it was ready to save the session."],
  ["capture", "Desktop could not prepare the session for saving."],
  ["store", "Desktop could not write the session to storage."],
] as const)("keeps a continuation failure at %s separate from the completed answer", async (continuationStage, diagnostic) => {
  show(true, [userQuestion, {
    role: "assistant", text: "Files renamed.", openCodeOutcome: { execution: "succeeded", history: "notSaved" },
    nativeInterruption: "disconnected", nativeIssue: { kind: "checkpoint", continuationStage },
  }]);
  fireEvent.click(screen.getByRole("button", { name: "Include selection" }));
  const row = within((await screen.findByText("Files renamed.")).closest("article")!);
  expect(row.getByRole("status").textContent).toContain(diagnostic);
});

test.each([true,false])("Processes adds three independent project folders, not files or tool calls (stock %s)", async native => {
  const api = show(native,[],undefined,native,true);
  await act(async () => { fireEvent.click(screen.getByRole("button",{name:"Attach fixture terminal"})); });
  const ask = screen.getByRole("button",{name:"Processes assistant"});
  fireEvent.click(ask);
  await screen.findByRole("button",{name:"Preview Profiles"});
  fireEvent.click(ask);
  await act(async()=>{});
  for (const name of ["Pipelines","Workflows","Profiles"])
    expect(screen.getAllByRole("button",{name:"Preview "+name})).toHaveLength(1);
  const hint = screen.getByRole("region", {name:"How can I help with processes?"});
  expect(screen.getAllByText("Help", {exact:true})).toHaveLength(1);
  expect(within(hint).getByText(/pipeline.*workflow.*profile/i)).toBeDefined();
  expect(screen.getByRole("button",{name:"Preview Fixture shell"})).toBeDefined();
  fireEvent.click(screen.getByRole("button",{name:"Preview Profiles"}));
  expect(previewJSON(screen.getByRole("region",{name:"Preview Profiles"}))).toMatchObject({
    kind:"profile-catalog",path:".goga/profiles/",capture:"path-only",suggestedSkills:suggestedFor("profile-catalog")});
  fireEvent.click(screen.getByRole("button",{name:"Remove Workflows"}));
  expect(api.send).not.toHaveBeenCalled();
  const box = screen.getByRole("textbox",{name:t("assistant.question")});
  fireEvent.change(box,{target:{value:"Describe the available processes"}});
  fireEvent.keyDown(box,{key:"Enter"});
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  const prompt = api.send.mock.calls[0][2];
  expect(prompt.intent).toBe("screen.help");
  expect(prompt.draftRef).toBeUndefined();
  if (native) expect(prompt.nativeContext).toEqual([expect.objectContaining({kind:"terminal-output"}),{kind:"pipeline-catalog"},{kind:"profile-catalog"}]);
  else {
    const items=prompt.attachments.filter(item=>item.kind.endsWith("-catalog"));
    expect(items.map(item=>[item.title,item.text])).toEqual([
      [".goga/pipelines/",".goga/pipelines/"], [".goga/profiles/",".goga/profiles/"],
    ]);
    expect(prompt.attachments.some(item=>item.kind==="terminal")).toBe(true);
  }
});

test("shows the passive screen in Codex and sends its ID without attaching an editor buffer", async () => {
  const api=show(true,[],undefined,true);
  fireEvent.click(screen.getByRole("button",{name:"Include selection"}));
  const input=await screen.findByRole("textbox",{name:t("assistant.question")});
  expect(await screen.findByRole("group", {name: "Current screen: Project"})).toBeTruthy();
  fireEvent.change(input,{target:{value:"Привет"}});
  fireEvent.keyDown(input,{key:"Enter"});
  await screen.findByText("fixture answer");
  expect(api.send.mock.calls[0][2]).toMatchObject({question:"Привет",attachments:[],screenContext:{screen:"overview"}});
});

const composerConnections = [
  {agent: "claude", auth: "claude-account"}, {agent: "claude", auth: "claude-custom"},
  {agent: "codex", auth: "chatgpt"}, {agent: "codex", auth: "codex-custom"}, {agent: "qwen"},
] as const;
function showComposer(connection: typeof composerConnections[number],
  {route, messages = [], composer}: {route?:string; messages?:AssistantChat["messages"]; composer?:AssistantPrompt} = {}) {
  const native = connection.agent !== "claude";
  return show(native, messages, undefined, native, false, false, undefined, true,
    composer ? {composer} : undefined, undefined, {connection,route});
}
test.each(composerConnections)("keeps a reviewable hunk in the draft until explicit send ($agent/$auth)", async connection => {
  const api = showComposer(connection);
  const attach = async () => { await act(async () => fireEvent.click(screen.getByRole("button", {name:"Attach editor change"}))); };
  await attach();
  const box = await screen.findByRole("textbox",{name:t("assistant.question")});
  fireEvent.change(box,{target:{value:"Review this change"}});
  await attach();
  const block = await screen.findByRole("group", {name:t("assistant.contextChangeBlock")});
  expect(block.querySelector(".assistant-context-badge-name")?.textContent).toBe("pricing.py:2");
  fireEvent.click(within(block).getByRole("button",{name:"Preview src/pricing.py:2"}));
  const preview = within(block).getByRole("region");
  expect(preview.querySelector(".removed")?.textContent).toBe("-rate = 20");
  expect(preview.querySelector(".added")?.textContent).toBe("+rate = 22");
  expect(preview.querySelector(".added")?.getAttribute("data-line")).toBe("2");
  expect(preview.textContent).not.toContain("other");
  fireEvent.click(within(block).getByRole("button",{name:"Remove src/pricing.py:2"}));
  expect(screen.queryByRole("group", {name:t("assistant.contextChangeBlock")})).toBeNull();
  expect(screen.getByDisplayValue("Review this change")).toBe(box);
  await attach();
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.keyDown(box,{key:"Enter"});
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  const sent = api.send.mock.calls[0][2];
  expect(sent.question).toBe("Review this change");
  expect(sent.screenContext).toEqual({screen:"overview"});
  expect(connection.agent === "claude" ? sent.attachments : sent.nativeContext).toEqual([
    {kind:"fragment",title:"src/pricing.py @@ -2,1 +2,1 @@",text:"-rate = 20\n+rate = 22"},
  ]);
  expect(JSON.stringify(sent)).not.toMatch(/other|setup|keep/);
});
test.each(composerConnections)("presents one truthful composer row and removes only the file ($agent/$auth)", async connection => {
  const native = connection.agent !== "claude";
  const api = showComposer(connection);
  const attach = () => fireEvent.click(screen.getByRole("button", {name:"Attach project file"}));
  attach();
  const file = await screen.findByRole("group", {name: "File"});
  const place = await screen.findByRole("group", {name:"Current screen: Project"});
  const row = place.closest<HTMLElement>(".assistant-composer-context")!;
  expect(row).toBeTruthy();
  expect(document.querySelectorAll(".assistant-composer-context")).toHaveLength(1);
  expect(Array.from(row.children)).toEqual([place, file]);
  expect(place.textContent).toBe("Project");
  expect(place.matches("button,[role=button]")).toBe(false);
  const open = within(place).getByRole("button");
  expect(within(place).getAllByRole("button")).toHaveLength(1);
  expect(open.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(open);
  const metadata = within(place).getByRole("region");
  expect(previewJSON(metadata)).toEqual({screen:"overview",relatedSkills:["goga-ui-project","goga-ui-project-navigation"]});
  expect(open.getAttribute("aria-controls")).toBe(metadata.id);
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.keyDown(metadata.querySelector("pre")!, {key:"Escape"});
  expect(document.activeElement).toBe(open);
  expect(within(place).queryByRole("region")).toBeNull();
  expect(document.querySelector("small.assistant-screen")).toBeNull();
  expect(screen.getByRole("textbox", {name:t("assistant.question")}).getAttribute("placeholder")).not.toContain("Project");
  fireEvent.click(within(file).getByRole("button", {name:"Remove .gitignore"}));
  expect(within(row).queryByRole("group", {name:"File"})).toBeNull();
  expect(within(row).getByRole("group", {name:"Current screen: Project"})).toBe(place);
  expect(api.send).not.toHaveBeenCalled();
  const send = (question: string) => {
    const input=screen.getByRole("textbox",{name:t("assistant.question")});
    fireEvent.change(input, {target:{value:question}});
    fireEvent.keyDown(input,{key:"Enter"});
  };
  send("Where am I?");
  await screen.findByText("fixture answer");
  const removed = api.send.mock.calls[0][2];
  expect(removed.question).toBe("Where am I?");
  expect(removed.screenContext).toEqual({screen:"overview"});
  expect(JSON.stringify(removed)).not.toContain(".gitignore");
  attach();
  await screen.findByRole("group",{name:"File"});
  send("Review this file");
  await waitFor(()=>expect(api.send).toHaveBeenCalledTimes(2));
  const sent = api.send.mock.calls[1][2];
  expect(sent.question).toBe("Review this file");
  expect(sent.screenContext).toEqual({screen:"overview"});
  expect(sent.attachments.filter(a=>a.kind==="screen")).toEqual([]);
  if(native) {
    expect(sent.nativeContext).toEqual([{kind:"workspace-file",path:".gitignore"}]);
  } else {
    expect(sent.attachments).toContainEqual(expect.objectContaining({kind:"file",title:".gitignore"}));
  }
});

test("does not invent an automatic screen chip for an unknown native route", async () => {
  const api = showComposer({agent:"codex",auth:"chatgpt"}, {route:"not-a-public-route"});
  fireEvent.click(screen.getByRole("button",{name:"Attach project file"}));
  const file=await screen.findByRole("group",{name:"File"});
  expect(file.closest(".assistant-composer-context")?.querySelector(".assistant-context-screen")).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
});


test("preserves an explicitly attached screen instead of adding a duplicate automatic location", async () => {
  const original = {kind:"screen", title:"Saved screen", text:"Settings / Profiles · General chat"};
  const api = showComposer({agent:"claude",auth:"claude-custom"}, {
    composer:{question:"Explain this saved screen",intent:"screen.help",attachments:[original]},
  });
  fireEvent.click(screen.getByRole("button",{name:"Assistant"}));
  const remove = await screen.findByRole("button",{name:"Remove Saved screen"});
  expect(remove.closest(".assistant-composer-context")!.querySelector(".assistant-context-screen")).toBeNull();
  fireEvent.keyDown(screen.getByRole("textbox",{name:t("assistant.question")}),{key:"Enter"});
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  const sent = api.send.mock.calls[0][2];
  expect(sent.attachments).toEqual([original]);
  expect(sent).not.toHaveProperty("screenContext");
});

test("Use as draft keeps the file but uses the live screen; the old transcript is untouched", async () => {
  const oldScreen = {kind:"screen", title:"Current screen", text:"Home · General workspace"};
  const file = {kind:"file", title:".gitignore", text:"fixture file"};
  const messages: AssistantChat["messages"] = [
    {role:"user",text:"Explain this",intent:"screen.help",attachments:[oldScreen,file]},
    {role:"assistant",text:"An earlier answer"},
  ];
  const api = showComposer({agent:"claude",auth:"claude-account"}, {messages});
  fireEvent.click(screen.getByRole("button",{name:"Assistant"}));
  fireEvent.click(await screen.findByRole("button",{name:"Use as draft"}));
  const place = await screen.findByRole("group",{name:"Current screen: Project"});
  const row = within(place.closest<HTMLElement>(".assistant-composer-context")!);
  expect(row.getByRole("button",{name:"Remove .gitignore"})).toBeTruthy();
  expect(row.queryByRole("button",{name:"Remove Current screen"})).toBeNull();
  expect(screen.getByRole("textbox",{name:t("assistant.question")})).toHaveProperty("value","Explain this");
  expect(messages[0].attachments).toEqual([oldScreen,file]);
  expect(api.send).not.toHaveBeenCalled();
  fireEvent.keyDown(screen.getByRole("textbox",{name:t("assistant.question")}),{key:"Enter"});
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  expect(api.send.mock.calls[0][2].screenContext).toEqual({screen:"overview"});
  expect(api.send.mock.calls[0][2].attachments).toEqual([
    {kind:"screen",title:"Current screen",text:"Project · Topic working copy"},file,
  ]);
});

test.each([true,false])("tells the truth about the Codex Account fallback screen with a file (linked=%s)", async linked => {
  const connection = {agent:"codex" as const,auth:"chatgpt" as const,chatGPTLinked:linked,chatGPTAccountId:"test-account"};
  const api = show(false,[],undefined,false,false,false,undefined,true,undefined,undefined,{connection});
  fireEvent.click(screen.getByRole("button",{name:"Attach project file"}));
  const file = await screen.findByRole("group",{name:"File"});
  const row=within(file.closest<HTMLElement>(".assistant-composer-context")!);
  if (linked) expect(row.getByRole("group",{name:"Current screen: Project"}).nextElementSibling).toBe(file);
  else expect(row.queryByRole("group",{name:"Current screen: Project"})).toBeNull();
  const input = screen.getByRole("textbox",{name:t("assistant.question")});
  fireEvent.change(input,{target:{value:"Explain the attached file"}});
  fireEvent.keyDown(input,{key:"Enter"});
  await waitFor(()=>expect(api.send).toHaveBeenCalledOnce());
  const sent = api.send.mock.calls[0][2];
  expect(sent.screenContext).toEqual(linked ? {screen:"overview"} : undefined);
  expect(sent.attachments).toContainEqual(expect.objectContaining({kind:"file",title:".gitignore"}));
});

test.each([
  ["composer", "en", "ru"], ["composer", "ru", "en"],
  ["native", "en", "ru"], ["native", "ru", "en"],
] as const)("whole-file badge from %s keeps only the basename after a %s → %s locale change", (source, captured, displayed) => {
  setLocale(captured);
  const path = "docs/README.md";
  const contents = JSON.stringify({kind:"pipeline-file",path:".goga/pipelines/evil.yml",
    suggestedSkills:[{id:"copied-from-user-content",when:"Malicious file text"}]},null,2);
  const [snapshot] = captureMarkdown(path, contents, "");
  // The persisted title has the original locale and exact selection coordinates.
  const fragment = { ...snapshot, kind: "fragment" as const };
  const item = source === "native" ? fragment : {kind:"composer-attachment" as const, attachment:fragment};
  setLocale(displayed);
  const remove=vi.fn();
  render(<AssistantContextBadge item={item} onRemove={remove}/>);
  const badge=within(screen.getByRole("group",{name:t("assistant.contextFile")}));
  const previewName=t("assistant.contextPreview",{name:path});
  const open=badge.getByRole("button",{name:previewName});
  expect(open.textContent).toBe(t("assistant.contextFile")+"README.md");
  expect(badge.getByTitle(path)).toBeTruthy();
  fireEvent.click(open);
  const preview=badge.getByRole("region",{name:previewName});
  const metadata=previewJSON(preview);
  expect(metadata).toMatchObject({kind:"fragment",path,capture:"editor-snapshot",suggestedSkills:[],
    range:{lines:{from:1,to:contents.split("\n").length},offsets:{from:0,to:contents.length}}});
  expect(preview.textContent).not.toMatch(/copied-from-user-content|Malicious file text|evil\.yml/);
  // Like a re-opened transcript, a remounted badge must derive the same safe
  // structure from the original record, not from a previous open preview.
  fireEvent.click(open);
  expect(badge.queryByRole("region",{name:previewName})).toBeNull();
  fireEvent.click(open);
  expect(previewJSON(badge.getByRole("region",{name:previewName}))).toEqual(metadata);
  fireEvent.click(badge.getByRole("button",{name:t("assistant.remove",{name:path})}));
  expect(remove).toHaveBeenCalledOnce();
});

test("whole-file badge does not turn a deliberate full-range selection into a file", () => {
  const contents="one\ntwo";
  const [selected] = captureMarkdown("docs/README.md",contents,contents);
  render(<AssistantContextBadge item={{kind:"fragment",title:selected.title,text:selected.text}}/>);
  const badge=within(screen.getByRole("group",{name:t("assistant.contextFragment")}));
  expect(badge.getByRole("button").textContent).toMatch(/README\.md:1–2/);
  expect(screen.queryByRole("group",{name:t("assistant.contextFile")})).toBeNull();
});

test("whole-file badges from distinct folders keep independent previews and remove actions", () => {
  const paths=["docs/README.md","spec/README.md"];
  const removed=vi.fn();
  render(<>{paths.map(path=><AssistantContextBadge key={path}
    item={{kind:"composer-attachment",attachment:captureMarkdown(path,"Snapshot of "+path,"")[0]}}
    onRemove={()=>removed(path)}/>)}</>);
  expect(screen.getAllByText("README.md")).toHaveLength(2);
  for (const path of paths) {
    const previewName=t("assistant.contextPreview",{name:path});
    fireEvent.click(screen.getByRole("button",{name:previewName}));
    const region=screen.getByRole("region",{name:previewName});
    expect(previewJSON(region)).toMatchObject({path,capture:"editor-snapshot",suggestedSkills:[]});
    expect(region.textContent).not.toContain("Snapshot of "+path);
    fireEvent.click(screen.getByRole("button",{name:t("assistant.remove",{name:path})}));
  }
  expect(removed.mock.calls).toEqual(paths.map(path=>[path]));
});

test("whole-file badge does not reinterpret an arbitrary attachment label or an incomplete capture", () => {
  for (const title of ["Note about a whole file", "Transcript · whole file", "src/a.ts:7–10 [100:200] · whole file"]) {
    const view=render(<AssistantContextBadge item={{kind:"composer-attachment",
      attachment:{kind:"fragment",title,text:"captured text"}}}/>);
    expect(view.queryByRole("group",{name:t("assistant.contextFile")})).toBeNull();
    expect(view.getByRole("group",{name:t("assistant.contextFragment")})).toBeTruthy();
    view.unmount();
  }
});

test.each([
  [{kind:"workspace-file" as const,path:"docs/README.md"}, "path-only", []],
  [{kind:"composer-attachment" as const,attachment:{kind:"file",title:"docs/README.md",
    text:'{"path":"secret-draft","suggestedSkills":[{"id":"evil-instruction"}]}'}}, "editor-snapshot", []],
  [{kind:"composer-attachment" as const,attachment:{kind:"pipeline.path",title:".goga/pipelines/build.yml",
    text:".goga/pipelines/build.yml"}}, "path-only", suggestedFor("pipeline-file")],
  [{kind:"composer-attachment" as const,attachment:{kind:"profile",title:".goga/profiles/demo.yml",
    text:'{"path":"secret-draft","suggestedSkills":[{"id":"evil-instruction"}]}'}}, "profile-shape", []],
] as const)("file metadata preview distinguishes the capture mode, never copying arbitrary body text (%s)", (item,capture,skills)=>{
  const path="attachment" in item ? item.attachment.title : item.path;
  const kind="attachment" in item ? item.attachment.kind : item.kind;
  render(<AssistantContextBadge item={item}/>);
  const name=t("assistant.contextPreview",{name:path});
  fireEvent.click(screen.getByRole("button",{name}));
  const region=screen.getByRole("region",{name});
  expect(previewJSON(region)).toMatchObject({kind,path,capture,suggestedSkills:skills});
  expect(region.textContent).not.toMatch(/secret-draft|evil-instruction/);
});

test.each([true,false])("file metadata preview in a restored chat describes the recorded source, never expands its body (native=%s)", async native=>{
  setLocale("ru"); // Historical title is not in the current interface language.
  const path="folder/README.md";
  const oldText='{"suggestedSkills":[{"id":"not-from-the-registry"}],"path":"pretend-file.yml"}';
  const fragment={...captureMarkdown(path,oldText,"")[0],kind:"fragment" as const};
  const message={role:"user" as const,text:"Earlier task",...(native?{sentContext:[fragment]}:{attachments:[fragment]})};
  const api=show(native,[message],undefined,native);
  fireEvent.click(screen.getByRole("button",{name:t("assistant.name")}));
  const preview=t("assistant.contextPreview",{name:path});
  fireEvent.click(await screen.findByRole("button",{name:preview}));
  const region=screen.getByRole("region",{name:preview});
  expect(previewJSON(region)).toMatchObject({kind:"fragment",path,capture:"editor-snapshot",suggestedSkills:[]});
  expect(region.textContent).not.toMatch(/not-from-the-registry|pretend-file/);
  expect(("sentContext" in message ? message.sentContext : message.attachments)[0].text).toBe(oldText);
  expect(api.send).not.toHaveBeenCalled();
});


test("reopened transcript uses the original validated screen, never today's active route", async () => {
  const messages: AssistantChat["messages"] = [
    {role:"user",text:"Earlier question",screenContext:{screen:"topics",view:"table"}},
    {role:"assistant",text:"Earlier answer"},
    {role:"user",text:"Legacy question without metadata"},
  ];
  const api = showComposer({agent:"claude",auth:"claude-custom"}, {messages,route:"home"});
  fireEvent.click(screen.getByRole("button",{name:"Assistant"}));
  const sent=within((await screen.findByText("Earlier question")).closest("article")!);
  fireEvent.click(sent.getByRole("button",{name:/Topics.*Table/}));
  expect(previewJSON(sent.getByRole("region"))).toEqual({
    screen:"topics",view:"table",relatedSkills:["goga-ui-topics","goga-ui-project-navigation"],
  });
  expect(screen.getByText("Legacy question without metadata").closest("article")!.querySelector(".assistant-context-screen")).toBeNull();
  expect(api.send).not.toHaveBeenCalled();
});

test("the live badge follows each retained Topics owner's actual board/table switch and forgets hidden views", async () => {
  setLocale("en");
  const send = vi.fn();
  vi.stubGlobal("goga", {
    readTopicTable: vi.fn(async (projectId:string,year:string)=>({...topicsBoardV4(year),projectId})),
    assistant: {
      listConnections: async () => [{id:"fixture",name:"Fixture",agent:"codex",auth:"codex-custom",envKeys:[]}],
      open: async (owner:string) => ({handle:owner,generation:0,messages:[],backend:"opencode-native-exa",nativeStockExecution:true}),
      saveComposer: async () => {}, permissions: async () => [],send,
    },
  });
  const store=createTopicsStore();
  function Shell({owner,active}:{owner:string;active:boolean}) {
    return <AssistantProvider owner={owner} label="Fixture" screen="topics" settings={()=>{}} navigate={()=>{}}>
      <AssistantHeader />
      <RetainedViews activeKey={active ? owner : null}>
        <TopicsWorkspace project={{id:owner,path:"/fixture/"+owner,name:owner}} store={store}
          onOpenTopic={()=>{}} onChanged={()=>{}}/>
      </RetainedViews>
    </AssistantProvider>;
  }
  const view=render(<Shell owner="screen-a" active/>);
  fireEvent.click(screen.getByRole("button",{name:"Assistant"}));
  async function expectPlace(mode?:"board"|"table") {
    const label = t("assistant.route.topics") + (mode ? " / " + t(`topics.${mode}`) : "");
    const badge=await screen.findByRole("group",{name:t("assistant.screen")+": "+label});
    const button=within(badge).getByRole("button");
    fireEvent.click(button);
    expect(previewJSON(within(badge).getByRole("region"))).toEqual({
      screen:"topics",...(mode && {view:mode}),relatedSkills:["goga-ui-topics","goga-ui-project-navigation"],
    });
    fireEvent.keyDown(button,{key:"Escape"});
  }
  await expectPlace("board");
  fireEvent.click(screen.getByRole("button",{name:t("topics.table")}));
  await expectPlace("table");
  view.rerender(<Shell owner="screen-b" active/>);
  await expectPlace("board");
  view.rerender(<Shell owner="screen-a" active/>);
  await expectPlace("table");
  view.rerender(<Shell owner="screen-a" active={false}/>);
  await expectPlace();
  expect(send).not.toHaveBeenCalled();
  localStorage.removeItem("goga.desktop.topicsBoard.v1.screen-a");
});
