import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdir, mkdtemp, rm, readFile, readdir, realpath, writeFile, lstat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import {
  AssistantDomain,
  connectionFields,
  type AgentTransport,
  type FocusedDesktopDiagnostic,
  parseReply,
} from "../src/host/assistant/domain";
import type { ScopeRef } from "../src/shared/context";
import { assistantExecutor } from "../src/host/assistant/tools";
import { AssistantToolLedger } from "../src/host/assistant/turn-tool-activity";
import { assistantTransportTurnPolicy, encodeAssistantACPPrompt } from "../src/host/assistant/transport";
import { createDeferredActionExecutor } from "../src/host/assistant/deferred-actions";
import { createToolServer } from "../src/host/assistant/tool-server";
import { t } from "../src/shared/i18n";
import { LEGACY_CLAUDE_ACCOUNT_ID } from "../src/shared/assistant";
import { AssistantRequestNotSentError, ClaudeTurnFailure } from "../src/host/assistant/inference-error";
import type {
  AssistantChat,
  AssistantChatGPTModel,
  AssistantConnectionInput,
  AssistantPrompt,
} from "../src/shared/assistant";
// These lifecycle cases exercise many real fsync/owned-lock boundaries on disk.
vi.setConfig({ testTimeout: 25000 });
const crypto = {
  seal: (v: string) => Buffer.from(v).toString("base64"),
  open: (v: string) => Buffer.from(v, "base64").toString(),
};
const base = {
  name: "Account",
  agent: "qwen" as const,
  model: "local",
  endpoint: "http://127.0.0.1:9001/v1",
};
const emptyConversationContext = {
  recent: [], summary: [], matches: [], compacted: false,
};
const input = (question: string): AssistantPrompt => ({
  question,
  intent: "screen.help",
  attachments: [],
});
const copy = (projectId: string) => ({
  projectId,
  year: "2026",
  topic: "common",
  branch: "common",
  contextId: "ctx-" + "a".repeat(64),
  revision: randomUUID(),
});
let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(await realpath(tmpdir()), "desktop-acp-owner-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});
it("offers the bundled Git skill to Claude by task and returns only the requested skill", async () => {
  const id = "goga-git-conflict-resolution";
  const toolName = "read_bundled_skill";
  const bodyMarker = "Identify the actual operation";
  const legacyMarker = "Use the standard tools in the named checkout";
  const { dev, ino } = await lstat(dir, { bigint: true });
  let prompts = 0;
  const ask = vi.fn<AgentTransport["ask"]>(async (_model, prompt, memory, signal, offered) => {
    const policy = assistantTransportTurnPolicy(prompt, offered, false);
    const encoded = await encodeAssistantACPPrompt(prompt, memory, signal, policy.sectionGuide);
    expect(policy.tools?.list.map(({ name }) => name)).toContain(toolName);
    expect(policy.system).toContain(id);
    expect(policy.system).not.toContain(bodyMarker);
    expect(policy.sectionGuide).not.toContain(bodyMarker);
    expect(encoded).not.toContain(bodyMarker);
    expect(policy.system).toMatch(/context.*not.*(permission|instruction)/i);
    if (++prompts === 1) {
      expect(prompt.attachments).toEqual([]);
      expect(policy.sectionGuide).not.toContain(`relatedSkills: ${id}`);
      return '{"answer":"Ordinary reply"}';
    }
    expect(policy.sectionGuide).toContain(`relatedSkills: ${id}`);
    expect(encoded).toContain(`relatedSkills: ${id}`);
    expect(policy.sectionGuide).toContain("Explain both sides of this conflict");
    expect(policy.sectionGuide).not.toContain(legacyMarker);
    const fallback = assistantTransportTurnPolicy(prompt, undefined, false);
    expect(fallback.sectionGuide).toContain(legacyMarker);
    expect(fallback.sectionGuide).not.toContain(`relatedSkills: ${id}`);
    expect(fallback.system).not.toContain(id);
    if (prompts === 2) return '{"answer":"The attached context does not change this question"}';
    const call = (arg: unknown) => policy.tools!.call(toolName, arg);
    await expect(call({ id: "../../malicious" })).rejects.toThrow();
    await expect(call({ id: "missing-skill" })).rejects.toThrow();
    await expect(call({ id, path: "/untrusted" })).rejects.toThrow();
    const result = await call({ id });
    expect(result).toMatchObject({ id, content: expect.stringContaining(bodyMarker) });
    expect(JSON.stringify(result)).not.toContain("goga-pipeline-create");
    return '{"answer":"Read the selected skill"}';
  });
  const d = new AssistantDomain(dir, crypto, async () => "project-owner", {
    ask,
    probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => ({ path: dir, dev, ino }));
  try {
    const connection = await d.saveConnection({ ...base, agent: "claude", auth: "claude-custom",
      endpoint: "https://models.example.org/anthropic" });
    const chat = await d.open("project", connection.id);
    await d.send(chat.handle, chat.generation, { ...input("What is a Git branch?"), operationMode: "plan" });
    const context: Pick<AssistantPrompt, "intent" | "operationMode" | "attachments"> = {
      intent: "changes.conflict", operationMode: "plan",
      attachments: [{ kind: "git-conflict", title: "guide.md", text: JSON.stringify({
        kind: "git-conflict", operation: "merge", paths: ["guide.md"], focus: { path: "guide.md" },
      }) }],
    };
    const unrelated = await d.send(chat.handle, chat.generation,
      { ...input("What does Git stand for?"), ...context }, randomUUID());
    expect(unrelated.messages.at(-1)?.toolActivity).toBeUndefined();
    const reply = await d.send(chat.handle, chat.generation,
      { ...input("Help resolve the selected block"), ...context }, randomUUID());
    expect(ask).toHaveBeenCalledTimes(3);
    expect(reply.messages.at(-1)?.text).toBe("Read the selected skill");
    expect(reply.messages.at(-1)?.toolActivity).toEqual([
      { id: 1, name: "skill", argument: id, state: "completed" },
    ]);
    expect(JSON.stringify(reply)).not.toContain(bodyMarker);
  } finally { d.dispose(); }
});
it.each(["claude-account","claude-custom"] as const)("serves only packaged screen help through the general chat reader for %s", async auth => {
  const id = "goga-ui-settings-general";
  const asset = await readFile(new URL("../resources/assistant/skills/"+id+"/SKILL.md",import.meta.url),"utf8");
  const { createHash } = await import("node:crypto");
  const description = asset.split("\n")[2].slice("description: ".length);
  const ask = vi.fn<AgentTransport["ask"]>(async (_model, prompt, memory, signal, offered, cwd) => {
    expect(cwd).toBeUndefined();
    const policy = assistantTransportTurnPolicy(prompt, offered, false);
    const packet = await encodeAssistantACPPrompt(prompt, memory, signal, policy.sectionGuide);
    expect(packet).not.toContain(description);
    expect(packet).not.toContain(asset.split("\n")[5]);
    expect(policy.system).not.toContain(description);
    expect(policy.system).not.toContain("goga-pipeline-create");
    expect(policy.tools?.list.map(tool=>tool.name)).toEqual(["read_bundled_skill"]);
    const reader = policy.tools!.list[0];
    const ids = (reader.inputSchema as {properties:{id:{enum:string[]}}}).properties.id.enum;
    expect(ids).toContain(id); expect(ids).toContain("goga-ui-project-navigation"); expect(ids).toHaveLength(31);
    expect(JSON.parse(packet).screenContext).toMatchObject({relatedSkills:["goga-ui-processes","goga-ui-project-navigation"]});
    if(prompt.question==="Hi") return '{"answer":"Hello"}';
    for(const input of [{id:"goga-pipeline-create"},{id:"goga-ui-not-installed"},{id,path:"ignored"}, {id:"../../x"}])
      await expect(policy.tools!.call(reader.name,input)).rejects.toThrow();
    for(const name of ["workspace_read","Read","Skill","Bash","user_skill"])
      await expect(policy.tools!.call(name,{id})).rejects.toThrow();
    expect(await policy.tools!.call(reader.name,{id})).toEqual({id,content:asset,sha256:createHash("sha256").update(asset).digest("hex")});
    return '{"answer":"Read the General settings guide"}';
  });
  const d = new AssistantDomain(dir,crypto,async()=>"owner",{ask,probe:async()=>({available:true,message:"ok"})});
  try {
    const connection=await d.saveConnection(auth==="claude-account" ? claudeAccount : customClaude);
    // Each first turn has no history tool. Only the selected UI reference becomes available.
    const chat=await d.open(null,connection.id);
    const send=(question:string)=>d.send(chat.handle,chat.generation,{...input(question),operationMode:"plan",screenContext:{screen:"processes"}});
    const greeting=await send("Hi");
    expect(greeting.messages.at(-1)?.toolActivity).toBeUndefined();
    const next=await d.clear(chat.handle,chat.generation);
    const result=await d.send(next.handle,next.generation,{...input("Where can I change the UI language?"),operationMode:"plan",screenContext:{screen:"processes"}});
    expect(result.messages.at(-1)?.text).toBe("Read the General settings guide");
    expect(JSON.stringify(result)).not.toContain(description);
    expect(ask).toHaveBeenCalledTimes(2);
  } finally {d.dispose()}
});
it("regular chat derives process folder hints from the installed registry, not renderer-supplied content", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"fixture"}');
  const d = new AssistantDomain(dir, crypto, async () => "project-owner", {ask,probe:async()=>({available:true,message:"ok"})});
  try {
    const connection = await d.saveConnection(base);
    const chat = await d.open("project",connection.id);
    const send = (title:string,text:string) => d.send(chat.handle,chat.generation,{...input("Explain this profile"),attachments:[{kind:"profile-catalog",title,text}]});
    const path = ".goga/profiles/";
    await expect(send(path,"secret file contents")).rejects.toThrow();
    await expect(send("../personal",path)).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
    await send(path,path);
    expect(JSON.parse(ask.mock.calls[0][1].attachments[0].text)).toEqual({kind:"profile-catalog",path,relatedSkills:["goga-profile-yaml"]});
  } finally { d.dispose(); }
});
it("sends only canonical checked Git JSON and rejects a selected field with a private connection value", async () => {
  const secret = "opaque-synthetic-credential";
  const duplicate = '{"kind":"git-commit","files":[{"path":"notes.txt","change":"text","text":"PRIVATE_TOKEN=ignored-synthetic","text":"expected work"}]}';
  const ask = vi.fn<AgentTransport["ask"]>(async (_model, prompt) => {
    expect(prompt.attachments[0].text).toBe('{"kind":"git-commit","files":[{"path":"notes.txt","change":"text","text":"expected work"}]}');
    return '{"answer":"fixture"}';
  });
  const d = new AssistantDomain(dir, crypto, async () => "project-owner", {
    ask, probe:async () => ({available:true,message:"ok"}),
  });
  try {
    const connection = await d.saveConnection({ ...base, envPatch:{ FIXTURE_TOKEN:secret } });
    const chat = await d.open("project", connection.id);
    const send = (text:string) => d.send(chat.handle,chat.generation,{
      ...input("Review this"),intent:"changes.commit-message",attachments:[{kind:"git-commit",title:"Selected",text}],
    });
    await send(duplicate);
    await expect(send(duplicate.replace("expected work",secret))).rejects.toThrow();
    await expect(send(duplicate.replace("expected work","FIXTURE_TOKEN=reject-before-dispatch")))
      .rejects.toThrow(t("assistantHost.gitAttachmentRejected"));
    expect(ask).toHaveBeenCalledOnce();
  } finally { d.dispose(); }
});
it("restores explicit connection secret marks without exposing stored values and preserves them when editing other fields", async () => {
  const options = {
    ask: vi.fn<AgentTransport["ask"]>(async () => '{"answer":"fixture"}'),
    probe: async () => ({ available: true, message: "ok" }),
  };
  const make = () => new AssistantDomain(dir, crypto, async () => "project-owner", options);
  const first = make();
  const p = await first.saveConnection({
    ...base, env: { FLAG: "nonsecret fixture", REGION: "private fixture", OPENAI_API_KEY: "key fixture" },
    secretEnvKeys: ["REGION"],
  });
  expect(p).toMatchObject({ envKeys: ["FLAG", "OPENAI_API_KEY", "REGION"], secretEnvKeys: ["OPENAI_API_KEY", "REGION"] });
  expect(JSON.stringify(p)).not.toMatch(/(?:nonsecret|private|key) fixture/);
  first.dispose();
  const second = make();
  try {
    expect(await second.listConnections()).toEqual([p]);
    const renamed = await second.saveConnection({ ...base, id: p.id, name: "Changed" });
    expect(renamed).toMatchObject({ secretEnvKeys: ["OPENAI_API_KEY", "REGION"] });
    const updated = await second.saveConnection({ ...base, id: p.id, secretEnvKeys: [] });
    expect(updated).toMatchObject({ secretEnvKeys: ["OPENAI_API_KEY"] });
    await expect(second.saveConnection({ ...base, id: p.id, secretEnvKeys: ["MISSING"] })).rejects.toThrow();
  } finally { second.dispose(); }
});
it("round-trips per-connection system instructions without replacing an open chat or exposing credentials", async () => {
  const original = "  Use numbered steps.\r\n\tKeep indentation.  \n";
  const replacement = "Ответь кратко.\n\n  Сохрани отступ.";
  const key = "fixture-private-key";
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"fixture reply"}');
  const make = () => new AssistantDomain(dir, crypto, async () => "owner", {
    ask, probe: async () => ({ available: true, message: "ok" }),
  });
  const first = make();
  try {
    const configured = await first.saveConnection({ ...base, env: { OPENAI_API_KEY: key }, systemPrompt: original });
    expect(configured.systemPrompt).toBe(original);
    expect(JSON.stringify(configured)).not.toContain(key);
    const unconfigured = await first.saveConnection({ ...base, name: "Other" });
    expect(unconfigured).not.toHaveProperty("systemPrompt");
    const chat = await first.open("project", configured.id);
    const send = (question: string) => first.send(chat.handle, chat.generation, input(question), randomUUID());
    await send("First");
    await first.saveConnection({ ...base, id: configured.id, name: "Renamed" });
    expect((await first.listConnections()).find(p => p.id === configured.id)?.systemPrompt).toBe(original);
    const edited = await first.saveConnection({ ...base, id: configured.id, systemPrompt: replacement });
    expect(edited.providerRevision).toBe(configured.providerRevision);
    const reply = await send("Second");
    expect(ask.mock.calls.map(([profile]) => profile.systemPrompt)).toEqual([original, replacement]);
    expect(ask.mock.calls[1][0].env.OPENAI_API_KEY).toBe(key);
    expect(reply.messages.filter(row => row.role === "user").map(row => row.text)).toEqual(["First", "Second"]);
    expect(JSON.stringify(reply)).not.toContain("Сохрани отступ.");
    expect(await first.archives("project")).toEqual([]);
    first.dispose();
    const restored = make();
    try {
      expect(await restored.listConnections()).toEqual([edited, unconfigured]);
      const reopened = await restored.open("project", configured.id);
      expect(reopened.messages).toEqual(reply.messages);
      const cleared = await restored.saveConnection({ ...base, id: configured.id, systemPrompt: "" });
      expect(cleared).not.toHaveProperty("systemPrompt");
      expect(cleared.providerRevision).toBe(configured.providerRevision);
      await restored.send(reopened.handle, reopened.generation, input("Third"));
      expect(ask.mock.calls.at(-1)![0]).not.toHaveProperty("systemPrompt");
      const again = make();
      try {
        expect(await again.listConnections()).toEqual([cleared, unconfigured]);
        await again.saveConnection({ ...base, id: configured.id, systemPrompt: original });
        const blank = await again.saveConnection({ ...base, id: configured.id, systemPrompt: " \n\t" });
        expect(blank).toEqual(cleared);
      }
      finally { again.dispose(); }
    } finally { restored.dispose(); }
  } finally { first.dispose(); }
});
it("validates optional system instructions for every selectable connection without changing authentication", () => {
  const prompt = "\n  " + "x".repeat(16_100) + "\n";
  const supported: AssistantConnectionInput[] = [
    ...(["qwen","opencode","codex","claude"] as const).map(agent => ({ ...base, agent })),
    { ...base, agent:"codex", auth:"codex-custom", endpoint:"https://fixtures.example/v1" },
    { ...base, agent:"claude", auth:"claude-custom", endpoint:"https://fixtures.example/v1" },
    { ...base, agent:"codex", auth:"chatgpt", endpoint:"", chatGPTAccountId:randomUUID() },
    { ...base, agent:"claude", auth:"claude-account", endpoint:"", model:"", claudeNativeAccountId:randomUUID() },
  ];
  for (const connection of supported) {
    expect(connectionFields({ ...connection, systemPrompt:prompt })).toEqual({ ...connectionFields(connection), systemPrompt:prompt });
  }
  for (const invalid of [false, {}, null, "\x00", "hidden\x1b[2J"]) {
    expect(() => connectionFields({ ...base, systemPrompt:invalid } as AssistantConnectionInput)).toThrow();
  }
});
it("uses only declared project and connection values at the prompt, tool and chat boundaries", async () => {
  const connectionSecret = "runtime-private-cfg";
  const projectSecret = "stage-private-cfg";
  const publicValue = "plain-fixture-cfg";
  const { dev, ino } = await lstat(dir, { bigint: true });
  const workdir = { path: dir, dev, ino };
  const resolveProjectSecrets = vi.fn(async (scope, owner, cwd, signal) => {
    expect([scope, owner, cwd, signal.aborted]).toEqual(["project", "project-owner", workdir, false]);
    return [projectSecret];
  });
  const createTools = vi.fn<NonNullable<ConstructorParameters<typeof AssistantDomain>[4]>>(
    (_scope, _approve, _signal, _verify, _record, _workdir, _seeCheck, secrets) => {
      expect(secrets).toEqual([connectionSecret, projectSecret]);
      return { list: [], call: async () => undefined };
    },
  );
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, memory, signal) => {
    const sent = await encodeAssistantACPPrompt(prompt, memory, signal);
    expect(sent).toContain(publicValue);
    expect(sent).toContain("PATTERN_TOKEN=harmless-example");
    expect(sent).toContain("debugSecret: another-example");
    expect(sent).not.toContain(connectionSecret);
    expect(sent).not.toContain(projectSecret);
    expect(sent).not.toContain("protectedValues");
    return JSON.stringify({ answer: `${publicValue}: ${connectionSecret}, ${projectSecret}` });
  });
  const domain = new AssistantDomain(dir, crypto, async () => "project-owner",
    { ask, probe: async () => ({ available: true, message: "ok" }) },
    createTools, undefined, undefined, undefined, async () => workdir, undefined,
    undefined, undefined, undefined, resolveProjectSecrets);
  try {
    const profile = await domain.saveConnection({
      ...base, env: { MODE: connectionSecret, SECRET_IN_NAME: publicValue }, secretEnvKeys: ["MODE"],
    });
    const chat = await domain.open("project", profile.id);
    const result = await domain.send(chat.handle, chat.generation, {
      ...input(`Question about ${publicValue} and ${connectionSecret}; PATTERN_TOKEN=harmless-example`),
      attachments: [{ kind: "fragment", title: "fixture.txt", text: `Value was ${projectSecret}\ndebugSecret: another-example` }],
    });
    const saved = JSON.stringify(result.messages);
    expect(saved).toContain(publicValue);
    expect(saved).not.toContain(connectionSecret);
    expect(saved).not.toContain(projectSecret);
    expect(resolveProjectSecrets).toHaveBeenCalledOnce();
    expect(createTools).toHaveBeenCalledOnce();
  } finally { domain.dispose(); }
});
describe("Claude Desktop failure diagnosis", () => {
  const claude = { ...base, agent: "claude" as const, auth: "claude-custom" as const,
    endpoint: "https://models.example.org/anthropic" };
  const question = (ref: string): AssistantPrompt => ({
    ...input("Investigate this exact failure."), diagnosticRef: ref,
    operationMode: "auto", autonomous: true,
  });
  const probe: AgentTransport["probe"] = async () => ({ available: true, message: "ok" });
  it("attaches the selected application failure to the normal application chat without workspace tools", async () => {
    const ref = randomUUID();
    const failure = { invocation: "Desktop app shutdown", exitCode: 1 };
    const reader = vi.fn<FocusedDesktopDiagnostic>(async (scope, owner, selected) => {
      expect([scope, owner, selected]).toEqual([null, "application", ref]);
      return { text: JSON.stringify(failure), isCurrent: () => true };
    });
    const shell = vi.fn(() => { throw Error("Application diagnostics have no workspace tools"); });
    const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, memory, _signal, tools, workdir) => {
      expect(workdir).toBeUndefined();
      expect(reader).toHaveBeenCalledOnce();
      expect(prompt).not.toHaveProperty("diagnosticRef");
      expect(prompt.attachments).toEqual([{
        kind: "desktop-error", title: t("assistantErrors.diagnosisAttachment"), text: JSON.stringify(failure),
      }]);
      expect(memory.recent).toEqual([]);
      const policy = assistantTransportTurnPolicy(prompt, tools, false);
      expect(policy.tools?.list.map(tool => tool.name)).toEqual(["read_bundled_skill"]);
      await expect(policy.tools!.call("read_bundled_skill",{id:"goga-pipeline-create"})).rejects.toThrow();
      return "**Shutdown failed.**";
    });
    const transport = { ask, probe, supportsDesktopDiagnosticTools: true };
    const d = new AssistantDomain(dir, crypto, async scope => scope === null ? "application" : "project",
      transport, shell, undefined, undefined, undefined, undefined, undefined, undefined, reader);
    try {
      const p = await d.saveConnection(claude);
      const app = await d.open(null, p.id);
      expect((await d.open(null, p.id, "app-diagnostics")).handle).toBe(app.handle);
      const answer = await d.send(app.handle, 0, question(ref));
      expect(answer.messages.at(-1)?.text).toBe("**Shutdown failed.**");
      expect(reader).toHaveBeenCalledTimes(1);
      expect(shell).not.toHaveBeenCalled();
    } finally { d.dispose(); }
  });
  it("adds only the selected record alongside ordinary attachments without touching the composer", async () => {
    const ref = randomUUID();
    const detail = JSON.stringify({invocation:"goga schema",exitCode:1,error:"invalid fixture schema"});
    const fragment = {kind:"fragment",title:"Selected lines",text:"existing project attachment"};
    const read = vi.fn<FocusedDesktopDiagnostic>(async (_scope, owner, refRead) =>
      owner === "project-A" && refRead === ref
        ? {text:detail, isCurrent:() => true} : undefined);
    const tools = vi.fn();
    const { dev, ino } = await lstat(dir, { bigint: true });
    const workingDirectory = { path: dir, dev, ino };
    const directory = vi.fn(async () => workingDirectory);
    const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, memory, _signal, offered, workdir) => {
      expect(workdir).toEqual(workingDirectory);
      expect(prompt).not.toHaveProperty("diagnosticRef");
      expect(prompt).toMatchObject({ operationMode: "auto", autonomous: true });
      expect(prompt.attachments).toEqual([fragment, {
        kind:"desktop-error", title:t("assistantErrors.diagnosisAttachment"), text:detail,
      }]);
      expect(memory).toEqual(emptyConversationContext);
      expect(read).toHaveBeenCalledOnce();
      const policy = assistantTransportTurnPolicy(prompt, offered, false);
      expect(policy.tools?.list.map(tool => tool.name) ?? []).not.toContain("read_desktop_diagnostics");
      return '{"answer":"The fixture was invalid."}';
    });
    const d = new AssistantDomain(dir, crypto, async scope => "project-" + scope,
      {ask,probe,supportsDesktopDiagnosticTools:true}, tools, undefined, undefined, undefined, directory,
      undefined, undefined, read);
    try {
      const p = await d.saveConnection(claude);
      const chat = await d.open("A", p.id);
      expect(chat.desktopDiagnostics).toBe(true);
      const draft = input("unsent draft");
      await d.saveComposer(chat.handle, 0, draft);
      const answer = await d.send(chat.handle, 0, {...question(ref), attachments:[fragment]});
      expect(answer.desktopDiagnostics).toBe(true);
      expect(answer.composer).toEqual(draft);
      expect(answer.messages[1]).toMatchObject({text:"The fixture was invalid."});
      expect(answer.messages[1].toolActivity).toBeUndefined();
      expect(JSON.stringify(answer)).not.toContain(ref);
      expect(answer.messages[0].attachments).toEqual([fragment, {
        kind:"desktop-error", title:t("assistantErrors.diagnosisAttachment"), text:detail,
      }]);
      expect(ask).toHaveBeenCalledOnce();
      expect(read).toHaveBeenCalledOnce();
      expect(tools).toHaveBeenCalledOnce();
      expect(directory).toHaveBeenCalledExactlyOnceWith("A","project-A");
      expect((await d.beginReset(chat.handle, 0, true)).desktopDiagnostics).toBe(true);
    } finally { d.dispose(); }
  });
  it("rejects foreign, missing and stale evidence before inference, including forged draft and unsupported connection", async () => {
    const ref = randomUUID();
    const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"must not dispatch"}');
    const read = vi.fn<FocusedDesktopDiagnostic>(async () => undefined);
    const d = new AssistantDomain(dir, crypto, async scope => "project-" + scope,
      {ask,probe,supportsDesktopDiagnosticTools:true}, undefined,undefined,undefined,undefined,undefined,undefined,undefined,read);
    try {
      const p = await d.saveConnection(claude);
      const chat = await d.open("A", p.id);
      const sibling = await d.open("B", p.id);
      const unsupported = await d.open("A", (await d.saveConnection(base)).id);
      expect(unsupported.desktopDiagnostics).toBeUndefined();
      await expect(d.saveComposer(chat.handle,0,question(ref))).rejects.toThrow();
      await expect(d.send(sibling.handle,0,question(ref))).rejects.toThrow();
      await expect(d.send(chat.handle,0,question(ref))).rejects.toThrow();
      await expect(d.send(unsupported.handle,0,question(ref))).rejects.toThrow();
      expect(read.mock.calls.map(call => call.slice(1,3))).toEqual([["project-B",ref],["project-A",ref]]);
      expect((await d.open("A", p.id)).messages).toEqual([]);
      expect((await d.open("B", p.id)).messages).toEqual([]);
      expect(ask).not.toHaveBeenCalled();
    } finally { d.dispose(); }
  });
  it("does not dispatch or offer retry when the selected application record became stale", async () => {
    const ref = randomUUID();
    const read = vi.fn<FocusedDesktopDiagnostic>(async () =>
      ({text:'{"kind":"error"}',isCurrent:() => false}));
    const ask = vi.fn<AgentTransport["ask"]>();
    const d = new AssistantDomain(dir, crypto, async scope => scope === null ? "application" : JSON.stringify(scope),
      {ask,probe,supportsDesktopDiagnosticTools:true}, undefined,undefined,undefined,undefined,undefined,undefined,undefined,read);
    try {
      const p = await d.saveConnection(claude);
      const normal = await d.open(null,p.id);
      const app = await d.open(null,p.id,"app-diagnostics");
      expect(normal.desktopDiagnostics).toBe(true);
      expect(app.desktopDiagnostics).toBe(true);
      expect(app.handle).toBe(normal.handle);
      await expect(d.send(normal.handle,0,question(ref))).rejects.toThrow(t("assistantErrors.diagnoseMissing"));
      expect(read).toHaveBeenCalledOnce();
      expect(ask).not.toHaveBeenCalled();
      expect((await d.open(null,p.id)).messages).toEqual([]);
      const again = await d.open(null,p.id,"app-diagnostics");
      expect(again.retry).toBeUndefined();
      expect(again.messages).toEqual([]);
    } finally { d.dispose(); }
  });
  it("does not forward an escaped connection credential embedded in a selected fact", async () => {
    const key = 'fixture"opaque';
    const details = JSON.stringify({kind:"error", invocation:{command: "fixture argument " + key}});
    const ask = vi.fn<AgentTransport["ask"]>();
    const read = vi.fn<FocusedDesktopDiagnostic>(async () => ({text:details,isCurrent:() => true}));
    const d = new AssistantDomain(dir,crypto,async () => "owner",{ask,probe,supportsDesktopDiagnosticTools:true},
      undefined,undefined,undefined,undefined,undefined,undefined,undefined,read);
    try {
      const p = await d.saveConnection({...claude,env:{ANTHROPIC_API_KEY:key}});
      const chat = await d.open("A",p.id);
      await expect(d.send(chat.handle,0,question(randomUUID()))).rejects.toThrow(t("assistantErrors.diagnoseMissing"));
      expect(ask).not.toHaveBeenCalled();
      expect(JSON.stringify((await d.open("A",p.id)).messages)).not.toContain("opaque");
    } finally { d.dispose(); }
  });
  it("does not attach journal records to unsupported runtimes", async () => {
    const ask = vi.fn<AgentTransport["ask"]>();
    const read = vi.fn<FocusedDesktopDiagnostic>();
    const d = new AssistantDomain(dir,crypto,async () => "owner",{ask,probe},
      undefined,undefined,undefined,undefined,undefined,undefined,undefined,read);
    try {
      const p = await d.saveConnection(claude);
      const chat = await d.open("project",p.id);
      expect(chat.desktopDiagnostics).toBeUndefined();
      await expect(d.open(null,p.id,"app-diagnostics")).rejects.toThrow();
      await expect(d.send(chat.handle,0,question(randomUUID()))).rejects.toThrow();
      expect(ask).not.toHaveBeenCalled();
      expect(read).not.toHaveBeenCalled();
    } finally { d.dispose(); }
  });
});
describe("owner and clear boundaries", () => {
  it("clears history immediately without Undo or losing the saved composer", async () => {
    const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"ok"}');
    const domain = new AssistantDomain(dir, crypto, async scope => JSON.stringify(scope), {
      ask, probe: async () => ({ available: true, message: "ok" }),
    });
    try {
      const profile = await domain.saveConnection(base);
      const chat = await domain.open("A", profile.id);
      await domain.send(chat.handle, 0, input("old context"));
      const draft = input("unsent text");
      await domain.saveComposer(chat.handle, 0, draft);
      const cleared = await domain.beginReset(chat.handle, 0, true);
      expect(cleared).toMatchObject({generation: 1, messages: [], composer: draft});
      expect(cleared.resetUndo).toBeUndefined();
      const reopened = await domain.open("A", profile.id);
      expect(reopened).toMatchObject({generation: 1, messages: [], composer: draft});
      expect(reopened.resetUndo).toBeUndefined();
      await domain.send(reopened.handle, reopened.generation, input("new request"));
      expect(ask.mock.calls[1][2]).toEqual(emptyConversationContext);
    } finally { domain.dispose(); }
  });

  it("starts a clean context immediately and restores only the selected history around an in-flight new reply", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    let release!: () => void, started!: () => void;
    const waiting = new Promise<void>(resolve => { started = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, history) => {
      if (prompt.question === "new") {
        expect(history).toEqual(emptyConversationContext);
        started(); await gate;
      }
      return JSON.stringify({ answer: "Answer: " + prompt.question });
    });
    const domain = new AssistantDomain(dir, crypto, async scope => JSON.stringify(scope), {
      ask, probe: async () => ({ available: true, message: "ok" }),
    });
    try {
      const profile = await domain.saveConnection(base);
      const otherProfile = await domain.saveConnection({ ...base, name: "Other" });
      const chat = await domain.open("A", profile.id);
      const other = await domain.open("B", profile.id);
      const otherConnection = await domain.open("A", otherProfile.id);
      const old = await domain.send(chat.handle, 0, { ...input("old"),
        attachments: [{ kind: "fragment", title: "old selection", text: "private old selection" }] });
      await domain.send(other.handle, 0, input("other workspace"));
      await domain.send(otherConnection.handle, 0, input("other connection"));
      const draft = input("unsent");
      await domain.saveComposer(chat.handle, 0, draft);
      const clean = await domain.beginReset(chat.handle, 0);
      expect(clean).toMatchObject({ generation: 1, messages: [], composer: draft });
      const undo = clean.resetUndo!;
      expect(undo.previousMessages).toEqual(old.messages);
      expect((await domain.open("A", profile.id)).resetUndo).toEqual(undo);
      await expect(domain.undoReset(other.handle, 0, undo.token)).rejects.toThrow();
      await expect(domain.undoReset(otherConnection.handle, 0, undo.token)).rejects.toThrow();
      expect((await domain.open("B", profile.id)).messages[0].text).toBe("other workspace");
      expect((await domain.open("A", otherProfile.id)).messages[0].text).toBe("other connection");
      await expect(domain.undoReset(chat.handle, 0, undo.token)).rejects.toThrow();

      const response = domain.send(chat.handle, 1, input("new"));
      await waiting;
      await expect(domain.beginReset(chat.handle, 1)).rejects.toThrow();
      await domain.saveComposer(chat.handle, 1, input("new draft"));
      const restored = await domain.undoReset(chat.handle, 1, undo.token);
      expect(restored).toMatchObject({ messages: old.messages, generation: 1, composer: input("new draft") });
      expect(restored.resetUndo).toBeUndefined();
      await expect(domain.undoReset(chat.handle, 1, undo.token)).rejects.toThrow();
      release();
      const updated = await response;
      expect(updated.messages.map(m => m.text)).toEqual(["old", "Answer: old", "new", "Answer: new"]);
      expect(updated.composer?.question).toBe("new draft");
      expect(ask).toHaveBeenCalledTimes(4); // Undo never dispatches a model or tool request.
    } finally { release(); domain.dispose(); vi.useRealTimers(); }
  });
  it("keeps an already submitted request isolated even when undo wins the asynchronous owner check", async () => {
    let unlock!: () => void, checking!: () => void, pauseNext = false;
    const paused = new Promise<void>(resolve => { checking = resolve; });
    const gate = new Promise<void>(resolve => { unlock = resolve; });
    const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"ok"}');
    const domain = new AssistantDomain(dir, crypto, async () => {
      if (pauseNext) { pauseNext = false; checking(); await gate; }
      return "fixture-owner";
    }, { ask, probe: async () => ({ available: true, message: "ok" }) });
    try {
      const profile = await domain.saveConnection(base);
      const chat = await domain.open("A", profile.id);
      await domain.send(chat.handle, 0, input("previous context"));
      const reset = await domain.beginReset(chat.handle, 0);
      pauseNext = true;
      const sending = domain.send(chat.handle, 1, input("submitted before undo"));
      await paused;
      await domain.undoReset(chat.handle, 1, reset.resetUndo!.token);
      unlock();
      expect((await sending).messages.map(m => m.text)).toEqual([
        "previous context", "ok", "submitted before undo", "ok",
      ]);
      expect(ask.mock.calls[1][2]).toEqual(emptyConversationContext);
      await domain.send(chat.handle, 1, input("submitted after undo"));
      expect(ask.mock.calls[2][2].recent.map(m => m.text)).toContain("previous context");
    } finally { unlock(); domain.dispose(); }
  });
  it("expires only the matching temporary history, without touching later messages or a new reset", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const runtime = {
      ask: async () => '{"answer":"ok"}',
      probe: async () => ({ available: true, message: "ok" }),
    };
    const domain = new AssistantDomain(dir, crypto, async () => "A", runtime);
    try {
      const profile = await domain.saveConnection(base);
      const chat = await domain.open("A", profile.id);
      await domain.send(chat.handle, 0, input("first"));
      const first = await domain.beginReset(chat.handle, 0);
      expect(first.resetUndo!.expiresAt).toBe(Date.now() + 5000);
      await domain.send(chat.handle, 1, input("second"));
      vi.advanceTimersByTime(3000);
      const second = await domain.beginReset(chat.handle, 1);
      await domain.send(chat.handle, 2, input("third"));
      vi.advanceTimersByTime(2000);
      await expect(domain.undoReset(chat.handle, 2, first.resetUndo!.token)).rejects.toThrow();
      expect((await domain.open("A", profile.id)).resetUndo).toEqual(second.resetUndo);
      // A suspended/busy event loop must not extend the host deadline, even
      // before the timer callback has had an opportunity to remove the entry.
      vi.setSystemTime(second.resetUndo!.expiresAt);
      await expect(domain.undoReset(chat.handle, 2, second.resetUndo!.token)).rejects.toThrow();
      expect(await domain.open("A", profile.id)).toMatchObject({ messages: [
        { text: "third" }, { text: "ok" },
      ] });
      await domain.beginReset(chat.handle, 2);
      domain.dispose();
      const restarted = new AssistantDomain(dir, crypto, async () => "A", runtime);
      try {
        const reopened = await restarted.open("A", profile.id);
        expect(reopened.messages).toEqual([]);
        expect(reopened.resetUndo).toBeUndefined();
      } finally { restarted.dispose(); }
    } finally { domain.dispose(); vi.useRealTimers(); }
  });
  it("never returns an empty stale refresh after undo completed during owner validation", async () => {
    let release!: () => void, validating!: () => void, checksUntilPause = 0;
    const paused = new Promise<void>(resolve => { validating = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const domain = new AssistantDomain(dir, crypto, async () => {
      if (--checksUntilPause === 0) { validating(); await gate; }
      return "owner";
    }, { ask: async () => '{"answer":"ok"}', probe: async () => ({ available: true, message: "ok" }) });
    try {
      const profile = await domain.saveConnection(base);
      const chat = await domain.open("A", profile.id);
      const initial = await domain.send(chat.handle, 0, input("original"));
      const reset = await domain.beginReset(chat.handle, 0);
      checksUntilPause = 2;
      const refresh = domain.open("A", profile.id);
      await paused;
      await domain.undoReset(chat.handle, 1, reset.resetUndo!.token);
      release();
      expect((await refresh).messages).toEqual(initial.messages);
    } finally { release(); domain.dispose(); }
  });
  it("permanent clear invalidates even an undo already admitted before the redundant clear", async () => {
    let release!: () => void, checking!: () => void, pause = false;
    const paused = new Promise<void>(resolve => { checking = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const domain = new AssistantDomain(dir, crypto, async () => {
      if (pause) { pause = false; checking(); await gate; }
      return "owner";
    }, { ask: async () => '{"answer":"ok"}', probe: async () => ({ available: true, message: "ok" }) });
    try {
      const profile = await domain.saveConnection(base);
      const chat = await domain.open("A", profile.id);
      await domain.send(chat.handle, 0, input("never restore"));
      const reset = await domain.beginReset(chat.handle, 0);
      pause = true;
      const pending = domain.undoReset(chat.handle, 1, reset.resetUndo!.token);
      await paused;
      await domain.clear(chat.handle, 0);
      release();
      await expect(pending).rejects.toThrow();
      await expect(domain.undoReset(chat.handle, 1, reset.resetUndo!.token)).rejects.toThrow();
      expect((await domain.open("A", profile.id)).messages).toEqual([]);
    } finally { release(); domain.dispose(); }
  });
  it("restarts with private history and composer; no cross-talk across project, topic, recreated copy, or account", async () => {
    const topics = [copy("A"), copy("B")],
      seen: string[] = [],
      epochs: Record<string, string> = { A: "old", B: "one" };
    const owner = async (s: ScopeRef | null) =>
      typeof s !== "object"
        ? s
        : s === null
          ? "general"
          : s.projectId + ":" + epochs[s.projectId] + ":" + s.contextId;
    const runtime: AgentTransport = {
      probe: async () => ({ available: true, message: "ok" }),
      async ask(_p, p, h) {
        seen.push(JSON.stringify([p, h]));
        return '{"answer":"test reply"}';
      },
    };
    let a = new AssistantDomain(dir, crypto, owner, runtime);
    const profile = await a.saveConnection(base),
      p2 = await a.saveConnection({ ...base, name: "Other" });
    let original = await a.open("A", profile.id),
      one = await a.open(topics[0], profile.id),
      other = await a.open(topics[1], profile.id),
      acct = await a.open(topics[0], p2.id);
    const stable = await a.open(topics[0], profile.id);
    expect(stable.handle).toBe(one.handle);
    await a.send(one.handle, 0, input("topic-A-private"));
    await a.saveComposer(one.handle, 0, input("A-draft"));
    for (const x of [original, other, acct])
      await a.send(x.handle, 0, input("elsewhere"));
    expect(seen.slice(1).join("")).not.toContain("topic-A-private");
    a.dispose();
    a = new AssistantDomain(dir, crypto, owner, runtime);
    one = await a.open(topics[0], profile.id);
    expect(one.messages[0].text).toBe("topic-A-private");
    expect(one.composer?.question).toBe("A-draft");
    const data = await readdir(join(dir, ".goga", "desktop"));
    for (const f of data.filter((f) => f.endsWith(".json")))
      expect(
        await readFile(join(dir, ".goga", "desktop", f), "utf8"),
      ).not.toContain("topic-A-private");
    const clean = await a.clear(one.handle, 0);
    expect(clean.generation).toBe(1);
    expect(clean.composer).toBeUndefined();
    await expect(a.saveComposer(one.handle, 0, input("old"))).rejects.toThrow();
    await a.send(clean.handle, 1, input("after reset"));
    expect(seen.at(-1)).not.toContain("topic-A-private");
    await expect(a.clear(clean.handle, 0)).rejects.toThrow();
    expect((await a.open(topics[0], p2.id)).messages[0].text).toBe("elsewhere");
    epochs.A = "replaced";
    await expect(a.send(clean.handle, 1, input("wrong"))).rejects.toThrow();
    await expect(
      a.saveComposer(clean.handle, 1, input("orphan write")),
    ).rejects.toThrow();
    expect((await a.open(topics[0], profile.id)).messages).toEqual([]);
  });
  it("clearing an in-flight turn fences its late reply, even when transport ignores cancel", async () => {
    let started!: () => void, release!: (s: string) => void;
    const start = new Promise<void>((r) => (started = r));
    const d = new AssistantDomain(dir, crypto, async () => "owner", {
      async ask() {
        started();
        return new Promise((r) => (release = r));
      },
      probe: async () => ({ available: false, message: "offline" }),
    });
    const p = await d.saveConnection(base),
      c = await d.open("A", p.id);
    const pending = d.send(c.handle, 0, input("old"));
    await start;
    await d.clear(c.handle, 0);
    release("late");
    await expect(pending).rejects.toThrow();
    expect((await d.open("A", p.id)).messages).toEqual([]);
  });
  it("protects private env and strips credentials; model cannot grant itself a draft or tool action", async () => {
    let outgoing = "";
    const d = new AssistantDomain(dir, crypto, async () => "owner", {
      probe: async () => ({ available: true, message: "ok" }),
      ask: async (p, v) => {
        outgoing = JSON.stringify(v);
        expect(p.env).toEqual({
          OPENAI_API_KEY: "dont-leak",
          CUSTOM_REGION: "fixture-only",
        });
        return '{"answer":"ok","proposal":{"text":"bad"},"operations":[{"delete":"/"}]}';
      },
    });
    const p = await d.saveConnection({
      ...base,
      env: { OPENAI_API_KEY: "dont-leak", OBSOLETE: "old" },
    });
    expect(JSON.stringify(await d.listConnections())).not.toContain(
      "dont-leak",
    );
    expect(() =>
      d.saveConnection({ ...base, env: { NODE_OPTIONS: "--other" } }),
    ).toThrow();
    const edited = await d.saveConnection({
      ...base,
      id: p.id,
      envPatch: { CUSTOM_REGION: "fixture-only", OBSOLETE: null },
    });
    expect(edited.envKeys).toEqual(["CUSTOM_REGION", "OPENAI_API_KEY"]);
    expect(JSON.stringify(edited)).not.toContain("fixture-only");
    for (const key of [
      "PATH",
      "CODEX_HOME",
      "HTTPS_PROXY",
      "DYLD_INSERT_LIBRARIES",
      "OPENAI_BASE_URL",
    ])
      expect(() =>
        d.saveConnection({ ...base, id: p.id, envPatch: { [key]: "unsafe" } }),
      ).toThrow();
    const c = await d.open("A", p.id),
      done = await d.send(c.handle, 0, {
        ...input("why"),
        intent: "error.help",
        attachments: [
          { kind: "error", title: "Update", text: "API_KEY=secret-value" },
        ],
      });
    expect(outgoing).not.toContain("secret-value");
    const moved = await d.saveConnection({
      ...base,
      id: p.id,
      endpoint: "http://127.0.0.1:9002/v1",
    });
    expect(moved.envKeys).toEqual(["CUSTOM_REGION"]);

    expect(done.messages.at(-1)).toEqual({
      role: "assistant",
      text: "ok",
      intent: "error.help",
    });
    expect(
      parseReply('{"answer":"try", "proposal":{"text":"draft"}}', {
        ...input("draft"),
        intent: "project.document",
      }).proposal,
    ).toEqual({ text: "draft" });
  });
});

describe("assistant reply envelopes", () => {
  const catalog = {
    ...input("Draft a new pipeline."),
    intent: "project.document.catalog.pipeline",
  };

  it("keeps only a completed answer when unescaped YAML quotes break an envelope", () => {
    const raw = '{"answer":"Подготовил черновик.\\nФайл не создан.","proposal":{"name":"debug","text":"description: "raw YAML""},"sources":[1,3]}';
    expect(parseReply(raw, catalog)).toEqual({
      role: "assistant",
      text: "Подготовил черновик.\nФайл не создан.",
    });
  });

  it("does not expose a partial or non-text answer or the rest of its envelope", () => {
    for (const raw of [
      '{"answer":"A partial answer, not for the transcript',
      '{"proposal":{"name":"debug","text":"internal draft"',
    ]) {
      expect(parseReply(raw, catalog)).toEqual({
        role: "assistant",
        text: t("assistantHost.invalidReplyFormat"),
      });
    }
    expect(parseReply(JSON.stringify({
      unrelated: 42,
      answer: { internal: "internal structured data" },
      proposal: { name: "debug", text: "stages: {}" },
    }), catalog)).toEqual({
      role: "assistant",
      text: t("assistantHost.invalidReplyFormat"),
    });
  });

  it("isolates malformed optional metadata from a valid answer and authorized draft", () => {
    const reply = {
      answer: "Prepared a draft. Nothing was written.",
      proposal: { name: "debug", text: "stages: {}" },
      sources: [1, 3],
      operations: "invalid optional operations",
    };
    expect(parseReply(JSON.stringify(reply), catalog)).toEqual({
      role: "assistant",
      text: reply.answer,
      proposal: reply.proposal,
    });
    expect(parseReply(JSON.stringify(reply), { ...catalog, operationMode: "plan" })).toEqual({
      role: "assistant",
      text: reply.answer,
    });
  });

  it("does not mistake ordinary Markdown or unrelated JSON for a reply envelope", () => {
    for (const raw of [
      'A Markdown answer with a code example.\n\n```json\n{"answer":"not a reply envelope"}\n```',
      '{"other":"not a reply envelope"}',
    ]) {
      expect(parseReply(raw, catalog)).toEqual({ role: "assistant", text: raw });
    }
  });
});

const catalogProposal = {
  answer: "A draft for review.",
  proposal: { name: "fixture", text: "stages: {}\n" },
};
it.each(["pipeline", "workflow"])("dismisses only the selected %s catalog proposal durably without dispatching anything", async kind => {
  let owner = "A";
  const ask = vi.fn<AgentTransport["ask"]>(async () => JSON.stringify(catalogProposal));
  const createTools = vi.fn(() => ({ list: [], call: vi.fn() }));
  const make = () => new AssistantDomain(dir, crypto, async scope => scope === "A" ? owner : "B",
    { ask, probe: vi.fn() }, createTools);
  const prompt = { ...input("Draft a new file."), intent: "project.document.catalog." + kind };
  let domain = make();
  try {
    const profile = await domain.saveConnection(base);
    const { handle: h } = await domain.open("A", profile.id);
    const { handle: other } = await domain.open("B", profile.id);
    const otherReply = await domain.send(other, 0, prompt);
    const first = await domain.send(h, 0, prompt);
    const next = await domain.send(h, 0, prompt); // same name, source and answer, different turn
    const ticket = first.messages[1].catalogProposalId!;
    expect(ticket).toEqual(expect.any(String));
    expect(next.messages[1].catalogProposalId).toBe(ticket);
    expect(next.messages[3].catalogProposalId).not.toBe(ticket);
    await domain.saveComposer(h, 0, input("keep this unsent"));
    const toolCalls = createTools.mock.calls.length;
    await expect(domain.dismissCatalogProposal(other, 0, 1, ticket)).rejects.toThrow();
    await expect(domain.dismissCatalogProposal(h, 0, 3, ticket)).rejects.toThrow();
    await expect(domain.dismissCatalogProposal(h, 0, 0, ticket)).rejects.toThrow();
    await expect(domain.dismissCatalogProposal(h, 1, 1, ticket)).rejects.toThrow();
    owner = "B";
    await expect(domain.dismissCatalogProposal(h, 0, 1, ticket)).rejects.toThrow();
    owner = "A";
    await domain.dismissCatalogProposal(h, 0, 1, ticket);
    const after = await domain.open("A", profile.id);
    expect(after.messages).toEqual([next.messages[0], {
      role: "assistant", intent: prompt.intent, text: catalogProposal.answer, dismissedCatalogProposal: "fixture",
    }, ...next.messages.slice(2)]);
    expect(after.composer?.question).toBe("keep this unsent");
    expect((await domain.open("B", profile.id)).messages).toEqual(otherReply.messages);
    expect(ask).toHaveBeenCalledTimes(3);
    expect(createTools).toHaveBeenCalledTimes(toolCalls);
    domain.dispose(); domain = make();
    const reopened = await domain.open("A", profile.id);
    expect(reopened.messages[1]).toEqual(after.messages[1]);
    expect(reopened.messages[3].proposal).toEqual(catalogProposal.proposal);
    await domain.send(reopened.handle, reopened.generation, prompt);
    const history = ask.mock.lastCall![2].recent;
    expect(history.find(m => m.source === 2)).not.toHaveProperty("proposal");
    expect(history.find(m => m.source === 4)?.proposal).toEqual(catalogProposal.proposal);
  } finally { domain.dispose(); }
});
it("does not dismiss an identical restored catalog proposal through a stale pre-Undo card", async () => {
  const domain = new AssistantDomain(dir, crypto, async () => "A", {
    ask: async () => JSON.stringify(catalogProposal), probe: vi.fn(),
  });
  try {
    const profile = await domain.saveConnection(base);
    const { handle } = await domain.open("A", profile.id);
    const prompt = { ...input("pipeline draft"), intent: "project.document.catalog.pipeline" };
    await domain.send(handle, 0, prompt);
    const clean = await domain.beginReset(handle, 0);
    const fresh = await domain.send(handle, 1, prompt);
    const restored = await domain.undoReset(handle, 1, clean.resetUndo!.token);
    await expect(domain.dismissCatalogProposal(handle, 1, 1, fresh.messages[1].catalogProposalId!)).rejects.toThrow();
    expect((await domain.open("A", profile.id)).messages).toEqual(restored.messages);
    await domain.dismissCatalogProposal(handle, 1, 3, restored.messages[3].catalogProposalId!);
    expect((await domain.open("A", profile.id)).messages[1].proposal).toEqual(catalogProposal.proposal);
  } finally { domain.dispose(); }
});
it("does not let a delayed open resurrect a dismissed catalog proposal", async () => {
  let checksToPause = 0, release!: () => void, atOwnerCheck!: () => void;
  const paused = new Promise<void>(resolve => { atOwnerCheck = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const domain = new AssistantDomain(dir, crypto, async () => {
    if (checksToPause && --checksToPause === 0) { atOwnerCheck(); await gate; }
    return "A";
  }, { ask: async () => JSON.stringify(catalogProposal), probe: vi.fn() });
  try {
    const profile = await domain.saveConnection(base);
    const { handle } = await domain.open("A", profile.id);
    const result = await domain.send(handle, 0, { ...input("draft"), intent: "project.document.catalog.workflow" });
    checksToPause = 2; // hold the final ownership check, after open has read the active draft
    const opening = domain.open("A", profile.id);
    await paused;
    await domain.dismissCatalogProposal(handle, 0, 1, result.messages[1].catalogProposalId!);
    release();
    const { messages } = await opening;
    expect(messages[1].dismissedCatalogProposal).toBe("fixture");
    expect(messages[1].proposal).toBeUndefined();
  } finally { release(); domain.dispose(); }
});
it.each(["pipeline", "workflow"])(
  "accepts a named %s catalog proposal but never a model-selected destination",
  (kind) => {
    const prompt = { ...input("Draft a new file."), intent: "project.document.catalog." + kind };
    expect(parseReply(JSON.stringify({
      ...catalogProposal,
      proposal: { ...catalogProposal.proposal, path: "../other.yml", kind: "config" },
    }), prompt)).toEqual({ role: "assistant", text: catalogProposal.answer, proposal: catalogProposal.proposal });
    expect(parseReply(JSON.stringify(catalogProposal), {
      ...prompt, operationMode: "plan",
    }).proposal).toBeUndefined();
    for (const proposal of [
      { text: "stages: {}" },
      { name: "a.yml", text: "stages: {}" },
      { name: "a.yaml", text: "stages: {}" },
      { name: "../a", text: "stages: {}" },
      { name: 123, text: "stages: {}" },
      { name: "a", text: "\n  " },
      { name: "a", text: "[redacted]" },
      { name: "a", text: "API_KEY: fake-secret" },
    ]) {
      expect(parseReply(JSON.stringify({ ...catalogProposal, proposal }), prompt)).toEqual({
        role: "assistant",
        text: catalogProposal.answer,
      });
    }
  },
);

it.each([undefined, "auto"] as const)(
  "a %s catalog read cannot obtain a write grant from another operation",
  async (operationMode) => {
    const mutate = vi.fn();
    const owner = copy("fixture");
    const observed = vi.fn();
    const domain = new AssistantDomain(
      dir, crypto, async (scope) => JSON.stringify(scope),
      {
        probe: async () => ({ available: true, message: "ok" }),
        async ask(_connection, prompt, memory, _signal, tools) {
          observed(memory);
          expect(prompt.intent).toBe("project.document.catalog.pipeline");
          expect(tools?.list.map(({ name }) => name)).toEqual(expect.arrayContaining(["workspace_replace", "workspace_read"]));
          // A readable source never performs a write even if other tools properly support mutations.
          expect(await tools?.call("workspace_read", {})).toEqual({ read: true });
          return JSON.stringify(catalogProposal);
        },
      },
      (scope, approve) => {
        expect(scope).toEqual(owner);
        return ({
          list: ["workspace_read", "workspace_replace", "resolve_git_conflict"].map((name) => ({
            name, description: name, inputSchema: {},
          })),
          async call(name) {
            if (await approve({ label: "workspace_replace", detail: "fixture", path: "fixture.yml", mutates: true }))
              mutate(name);
            return { read: true };
          },
        });
      },
    );
    try {
      const profile = await domain.saveConnection(base);
      const chat = await domain.open(owner, profile.id);
      const prompt = { ...input("A new draft"), intent: "project.document.catalog.pipeline", operationMode };
      const result = await domain.send(chat.handle, chat.generation, prompt);
      expect(result.messages.at(-1)?.proposal).toEqual(catalogProposal.proposal);
      await domain.send(chat.handle, chat.generation, { ...prompt, question: "Refine it" });
      const previous = JSON.stringify(observed.mock.lastCall?.[0]);
      expect(previous).toContain("A new draft");
      // The current intent is still honored, but the previous proposal could
      // contain material from the workspace tool used in that answer.
      expect(previous).not.toContain(catalogProposal.proposal.text);
      const general = await domain.open(null, profile.id);
      await expect(domain.send(general.handle, general.generation, prompt)).rejects.toThrow();
      expect(observed).toHaveBeenCalledTimes(2);
      expect(mutate).not.toHaveBeenCalled();
    } finally {
      domain.dispose();
    }
  },
);

it("archived account is explicitly readable/erasable by its owner without becoming a new live handle", async () => {
  const d = new AssistantDomain(dir, crypto, async (s) => JSON.stringify(s), {
    probe: async () => ({ available: true, message: "ok" }),
    ask: async () => '{"answer":"ok"}',
  });
  const p = await d.saveConnection(base),
    c = await d.open("one", p.id);
  await d.send(c.handle, 0, input("account-a"));
  await d.removeConnection(p.id);
  const [row] = await d.archives("one");
  expect(row.label).toBe(base.name);
  expect((await d.readArchive("one", row.id)).messages[0].text).toBe(
    "account-a",
  );
  await expect(d.send(row.id, 0, input("not a capability"))).rejects.toThrow();
  expect(await d.archives("two")).toEqual([]);
  await expect(d.clearArchive("two", row.id, 0)).rejects.toThrow();
  await d.clearArchive("one", row.id, 0);
  expect(await d.archives("one")).toEqual([]);
});
it("preserves an in-flight turn across another open without allowing a renderer-supplied wizard or model to choose a write target", async () => {
  let start!: () => void, release!: () => void;
  const entered = new Promise<void>((r) => (start = r)),
    latch = new Promise<void>((r) => (release = r));
  const d = new AssistantDomain(dir, crypto, async (s) => JSON.stringify(s), {
    probe: async () => ({ available: true, message: "ok" }),
    ask: async (_p, wire) => {
      expect(wire.draftRef).toBeUndefined();
      start();
      await latch;
      return JSON.stringify({
        answer: "ok",
        proposal: { text: "safe" },
        draftRef: { path: "evil" },
      });
    },
  });
  const p = await d.saveConnection(base),
    a = await d.open("one", p.id);
  const ref = {
    kind: "workflow" as const,
    path: ".goga/workflows/demo.yml",
    version: "a".repeat(64),
    digest: "c".repeat(64),
  };
  const pending = d.send(a.handle, 0, {
    ...input("please draft"),
    intent: "project.document.workflow",
    draftRef: ref,
  });
  await entered;
  expect((await d.open("one", p.id)).handle).toBe(a.handle);
  release();
  expect((await pending).messages.at(-1)).toMatchObject({
    draftRef: ref,
    proposal: { text: "safe" },
  });
});
it("checks tree citations and complete reviewed operations only against the explicitly selected tree packet", () => {
  const packet = {
    directory: "src",
    entries: [
      { kind: "file", path: "src/demo" },
      { kind: "directory", path: "src/new" },
    ],
    selected: ["src/demo"],
    partial: false,
  };
  const p = {
    ...input("plan"),
    intent: "overview.file-tree",
    attachments: [
      { kind: "tree-plan", title: "Tree", text: JSON.stringify(packet) },
    ],
  };
  const operation = {
    kind: "move",
    path: "src/demo",
    destination: "src/new/test",
  };
  const raw = (operations: unknown) =>
    JSON.stringify({
      answer: "review",
      sources: ["src/demo", "../bad"],
      operations,
    });
  expect(parseReply(raw([operation]), p)).toMatchObject({
    sources: ["src/demo"],
    operations: [operation],
  });
  expect(
    parseReply(raw([{ ...operation, destination: "src/hidden/test" }]), p)
      .operations,
  ).toBeUndefined();
  expect(
    parseReply(raw([operation]), {
      ...p,
      attachments: [{ ...p.attachments[0], kind: "tree-search" }],
    }).operations,
  ).toBeUndefined();
});

it("never replays interactive grants into another owner or cleared generation, and retains executed receipts on a failed turn", async () => {
  let entering!: () => void;
  const entered = () => new Promise<void>((r) => (entering = r));
  const runtime: AgentTransport = {
    probe: async () => ({ available: true, message: "ok" }),
    ask: async (_p, _wire, _memo, _signal, tools) => {
      await tools!.call("bash_check", {});
      throw Error("failure after real check");
    },
  };
  const d = new AssistantDomain(
    dir,
    crypto,
    async (s) => JSON.stringify(s),
    runtime,
    (_scope, approve, signal, verify, receipt) => ({
      list: [{ name: "bash_check", description: "fixture", inputSchema: {} }],
      call: async () => {
        const pending = approve({
          label: "bash_check",
          detail: "synthetic check",
          mutates: false,
        });
        entering();
        if (!(await pending) || signal.aborted) throw Error("not allowed");
        await verify();
        receipt("actual exit code 0");
        return {};
      },
    }),
  );
  const p = await d.saveConnection(base),
    a = await d.open("A", p.id),
    b = await d.open("B", p.id);
  const ask = input("check");
  const first = entered(),
    pending = expect(d.send(a.handle, 0, ask)).rejects.toThrow();
  await first;
  const [grant] = await d.permissions(a.handle, 0);
  await expect(d.decide(b.handle, 0, grant.id, true)).rejects.toThrow();
  expect(await d.permissions(b.handle, 0)).toEqual([]);
  await d.clear(a.handle, 0);
  await pending;
  await expect(d.decide(a.handle, 1, grant.id, true)).rejects.toThrow();
  const second = entered(),
    later = expect(d.send(a.handle, 1, ask)).rejects.toThrow();
  await second;
  const [grant2] = await d.permissions(a.handle, 1);
  await d.decide(a.handle, 1, grant2.id, true);
  await later;
  await expect(d.decide(a.handle, 1, grant2.id, true)).rejects.toThrow();
  expect((await d.open("A", p.id)).messages.at(-1)?.receipts).toEqual([
    "actual exit code 0",
  ]);
});

it("remembers the answer visible in chat across tasks without replaying either terminal attachment", async () => {
  const { buildAssistantConversationContext } = await import("../src/shared/assistant-memory");
  const q = {
    ...input("why"),
    intent: "terminal.question",
    attachments: [{ kind: "context", title: "Terminal one", text: "log-A" }],
  };
  const history = [
    {
      role: "user" as const,
      text: "why",
      intent: q.intent,
      attachments: q.attachments,
    },
    {
      role: "assistant" as const,
      text: "The dependency is missing; restore it and retry.",
      intent: q.intent,
    },
  ];
  for (const current of [
    { ...q, question: "follow up" },
    { ...q, attachments: [{ ...q.attachments[0], text: "log-B" }] },
    { ...q, intent: "error.help" },
  ]) {
    const packed = JSON.stringify(buildAssistantConversationContext(history, current));
    expect(packed).toContain('"text":"why"');
    expect(packed).toContain("The dependency is missing; restore it and retry.");
    expect(packed).not.toMatch(/log-A|log-B|Terminal one/);
  }
});

it("Settings can deliberately erase an orphan without exposing live or temporarily unverifiable owners", async () => {
  let epoch: string | null = "first",
    uncertain = false;
  const d = new AssistantDomain(
    dir,
    crypto,
    async (s) => {
      if (s === "old" && !epoch) throw Error("removed");
      return s === "old" ? epoch! : "neighbor";
    },
    {
      probe: async () => ({ available: true, message: "ok" }),
      ask: async () => '{"answer":"archived"}',
    },
    undefined,
    async (s) => {
      if (uncertain) throw Error("busy");
      return {
        owner: s === "old" ? epoch : "neighbor",
        label: s === "old" ? "Project · 2026 · stale-topic" : "Neighbor",
      };
    },
  );
  const p = await d.saveConnection(base),
    a = await d.open("old", p.id),
    b = await d.open("neighbor", p.id);
  await d.send(a.handle, 0, input("older owner"));
  await d.send(b.handle, 0, input("private neighbor"));
  expect(await d.listSavedArchives()).toEqual([]);
  uncertain = true;
  expect(await d.listSavedArchives()).toEqual([]);
  epoch = null;
  uncertain = false;
  const archive = (await d.listSavedArchives())[0];
  expect(archive).toMatchObject({
    label: base.name,
    ownerLabel: "Project · 2026 · stale-topic",
  });
  expect(JSON.stringify(archive)).not.toContain("older owner");
  expect((await d.readSavedArchive(archive.id)).messages[0].text).toBe(
    "older owner",
  );
  epoch = "first";
  await expect(d.clearSavedArchive(archive.id, 0)).rejects.toThrow();
  await expect(d.readSavedArchive(archive.id)).rejects.toThrow();
  epoch = "second";
  const replacement = await d.open("old", p.id);
  expect(replacement.messages).toHaveLength(0);
  await expect(
    d.send(archive.id, 0, input("do not grant access")),
  ).rejects.toThrow();
  await d.clearSavedArchive(archive.id, 0);
  expect(await d.listSavedArchives()).toEqual([]);
  expect((await d.open("neighbor", p.id)).messages[0].text).toBe(
    "private neighbor",
  );
});

it("restores a crash-interrupted request and durable tool evidence without resending it", async () => {
  let started!: () => void, done!: () => void;
  const latch = new Promise<void>((r) => (started = r)),
    stuck = new Promise<void>((r) => (done = r));
  const owner = async () => "unit-owner";
  const d = new AssistantDomain(
    dir,
    crypto,
    owner,
    {
      probe: async () => ({ available: true, message: "ok" }),
      ask: async (_p, _in, _history, _sig, tools) => {
        await tools!.call("sample", {});
        started();
        await stuck;
        return "late";
      },
    },
    (_s, _a, _sig, _verify, receipt) => ({
      list: [{ name: "sample", description: "fixture", inputSchema: {} }],
      call: async () => {
        await receipt("real fixture receipt");
        return {};
      },
    }),
  );
  const p = await d.saveConnection(base),
    chat = await d.open("x", p.id);
  const flight = expect(
    d.send(chat.handle, 0, input("actual question before restart")),
  ).rejects.toThrow();
  await latch;
  expect((await d.open("x", p.id)).messages).toHaveLength(0);
  d.dispose();
  done();
  await flight;
  let calls = 0;
  const reopened = new AssistantDomain(dir, crypto, owner, {
    probe: async () => ({ available: true, message: "ok" }),
    ask: async () => {
      calls++;
      return "answer";
    },
  });
  const restored = await reopened.open("x", p.id);
  expect(restored.messages.map((m) => m.role)).toEqual(["user", "assistant"]);
  expect(restored.messages[0].text).toContain("actual question before restart");
  expect(restored.messages[1].receipts).toEqual(["real fixture receipt"]);
  expect(calls).toBe(0);
  expect((await reopened.clear(restored.handle, 0)).messages).toEqual([]);
  reopened.dispose();
});

it("only offers additive shape-validated profile flags, never raw replacement or existing/secret keys", () => {
  const p: AssistantPrompt = {
    question: "flag",
    intent: "project.document",
    draftRef: {
      kind: "profile",
      mode: "profile-add",
      path: ".goga/profiles/local.yml",
      digest: "a".repeat(64),
      version: "a".repeat(64),
    },
    attachments: [
      {
        kind: "profile",
        title: ".goga/profiles/local.yml",
        text: JSON.stringify({
          keys: [
            { path: "features", type: "mapping" },
            { path: "features.oldFlag", type: "boolean" },
          ],
          partial: true,
        }),
      },
    ],
  };
  const raw = (parent: string[], key: string) =>
    JSON.stringify({
      answer: "suggestion",
      proposal: { text: "overwrite secrets" },
      profilePatch: { op: "add-flag", parent, key, value: true },
    });
  const ok = parseReply(raw(["features"], "newFlag"), p);
  expect(ok.profilePatch).toMatchObject({
    parent: ["features"],
    key: "newFlag",
  });
  expect(ok.proposal).toBeUndefined();
  for (const [path, key] of [
    [["features"], "oldFlag"],
    [["credentials"], "visible"],
    [["unknown"], "visible"],
  ] as [string[], string][])
    expect(parseReply(raw(path, key), p).profilePatch).toBeUndefined();
  expect(
    parseReply(raw([], "safeFlag"), {
      ...p,
      attachments: [{ ...p.attachments[0], title: "another.yml" }],
    }).profilePatch,
  ).toBeUndefined();
});

const accountA = "10000000-0000-4000-8000-000000000001";
const accountB = "10000000-0000-4000-8000-000000000002";
const modelA = { id: "test-model-a", name: "Model A" };
const modelB = { id: "test-model-b", name: "Model B" };
const chatGPTConnection = {
  name: "Codex account",
  agent: "codex" as const,
  auth: "chatgpt" as const,
  endpoint: "",
  model: modelA.id,
  chatGPTAccountId: accountA,
};

function browserAccounts() {
  const rows = [accountA, accountB].map((id, index) => ({
    id,
    email: `demo-${index}@example.invalid`,
    connected: false,
    planPermission: true,
  }));
  return {
    rows,
    signIn: vi.fn(async (id = accountA, signal?: AbortSignal) => {
      if (signal?.aborted) throw Error("cancelled");
      const row = rows.find((r) => r.id === id)!;
      row.connected = true;
      return { ...row };
    }),
    list: vi.fn(async () => rows.map((row) => ({ ...row }))),
    signOut: vi.fn(async (id: string) => {
      rows.find((row) => row.id === id)!.connected = false;
      return { remoteRevoked: false };
    }),
    models: vi.fn(
      async (id: string, _signal?: AbortSignal): Promise<AssistantChatGPTModel[]> =>
        id === accountA ? [modelA, modelB] : [modelB],
    ),
  };
}

it("authorizes a saved ChatGPT account before a connection and exposes only its own verified models", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"test"}');
  const manager = browserAccounts();
  const hasSaved = vi.fn(async () => manager.rows.some((row) => row.connected));
  const service = () =>
    new AssistantDomain(
      dir,
      crypto,
      async () => "general",
      { ask, probe: async () => ({ available: true, message: "ok" }) },
      undefined,
      undefined,
      manager,
      { hasSaved },
    );
  const domain = service();
  expect(hasSaved).not.toHaveBeenCalled();
  expect(await domain.listChatGPTAccounts()).toEqual([]);
  expect(manager.list).not.toHaveBeenCalled();
  expect(await domain.signInChatGPTAccount()).toEqual({
    id: accountA,
    linked: true,
    label: "demo-0@example.invalid",
  });
  expect(await domain.listConnections()).toEqual([]);
  expect(await domain.listChatGPTModels(accountA)).toEqual([modelA, modelB]);
  await expect(domain.listChatGPTModels(accountB)).rejects.toThrow();
  expect(manager.models).not.toHaveBeenCalledWith(accountB, expect.anything());
  expect(manager.signIn).toHaveBeenCalledTimes(1);

  domain.dispose();
  hasSaved.mockClear();
  manager.list.mockClear();
  const reopened = service();
  expect(hasSaved).not.toHaveBeenCalled();
  expect(manager.list).not.toHaveBeenCalled();
  const [connections, accounts, locked] = await Promise.all([
    reopened.listConnections(),
    reopened.listChatGPTAccounts(),
    reopened.savedConnectionsLocked(),
  ]);
  expect(connections).toEqual([]);
  expect(accounts).toContainEqual({
    id: accountA,
    linked: true,
    label: "demo-0@example.invalid",
  });
  expect(locked).toBe(false);
  expect(hasSaved).toHaveBeenCalledOnce();
  expect(manager.list).toHaveBeenCalledOnce();
  expect(manager.signIn).toHaveBeenCalledTimes(1);
  expect(await reopened.listChatGPTModels(accountA)).toEqual([modelA, modelB]);
  expect(await reopened.signInChatGPTAccount(accountB)).toMatchObject({
    id: accountB,
    linked: true,
  });
  expect(manager.signOut).not.toHaveBeenCalled();
  expect(ask).not.toHaveBeenCalled();
});

it("keeps an unreadable saved account locked until an explicit retry", async () => {
  const manager = browserAccounts();
  manager.rows[0].connected = true;
  manager.list.mockRejectedValueOnce(Error("Account protection denied"));
  const domain = new AssistantDomain(
    dir,
    crypto,
    async () => "general",
    { ask: async () => "", probe: async () => ({ available: true, message: "ok" }) },
    undefined,
    undefined,
    manager,
    { hasSaved: async () => true },
  );

  expect(await Promise.all([
    domain.listConnections(),
    domain.listChatGPTAccounts(),
    domain.savedConnectionsLocked(),
  ])).toEqual([[], [], true]);
  expect(await domain.listChatGPTAccounts()).toEqual([]);
  expect(await domain.savedConnectionsLocked()).toBe(true);
  await expect(domain.signInChatGPTAccount()).rejects.toThrow();
  await expect(domain.saveConnection(base)).rejects.toThrow();
  expect(manager.list).toHaveBeenCalledOnce();
  expect(manager.signIn).not.toHaveBeenCalled();
  expect(manager.signOut).not.toHaveBeenCalled();
  expect(manager.models).not.toHaveBeenCalled();

  expect(await domain.unlockSavedConnections()).toEqual([]);
  expect(await domain.savedConnectionsLocked()).toBe(false);
  expect(await domain.listChatGPTAccounts()).toContainEqual(
    expect.objectContaining({ id: accountA, linked: true }),
  );
  expect(manager.signIn).not.toHaveBeenCalled();
});

it("saves ChatGPT connections only with a linked account and available explicit model; removal keeps sign-in", async () => {
  const manager = browserAccounts();
  const ask = vi.fn<AgentTransport["ask"]>(
    async () => '{"answer":"GOGA-CODEX-OK"}',
  );
  const domain = new AssistantDomain(
    dir,
    crypto,
    async () => "general",
    { ask, probe: async () => ({ available: true, message: "ok" }) },
    undefined,
    undefined,
    manager,
  );
  expect(() =>
    domain.saveConnection({
      ...chatGPTConnection,
      endpoint: "http://127.0.0.1:5000/v1",
    }),
  ).toThrow();
  expect(() =>
    domain.saveConnection({ ...chatGPTConnection, agent: "claude" }),
  ).toThrow();
  expect(() =>
    domain.saveConnection({
      ...chatGPTConnection,
      env: { OPENAI_API_KEY: "no" },
    }),
  ).toThrow();
  await expect(domain.saveConnection(chatGPTConnection)).rejects.toThrow();
  await expect(
    domain.saveConnection({
      ...chatGPTConnection,
      chatGPTAccountId: undefined,
      lifetime: "session",
    }),
  ).rejects.toThrow();
  await domain.signInChatGPTAccount();
  await domain.signInChatGPTAccount(accountB);
  await expect(
    domain.saveConnection({ ...chatGPTConnection, model: "" }),
  ).rejects.toThrow();
  await expect(
    domain.saveConnection({
      ...chatGPTConnection,
      chatGPTAccountId: undefined,
    }),
  ).rejects.toThrow();
  await expect(
    domain.saveConnection({ ...chatGPTConnection, chatGPTAccountId: accountB }),
  ).rejects.toThrow();
  const prev = await domain.saveConnection({
    name: "Former API",
    agent: "codex",
    endpoint: "https://api.openai.com/v1",
    model: "gpt-fixture",
    env: { OPENAI_API_KEY: "process-fixture" },
  });
  const switched = await domain.saveConnection({
    ...chatGPTConnection,
    id: prev.id,
  });
  expect(switched).toMatchObject({
    auth: "chatgpt",
    envKeys: [],
    chatGPTAccountId: accountA,
    model: modelA.id,
  });
  const chat = await domain.open(null, switched.id);
  expect(
    (
      await domain.send(chat.handle, chat.generation, input("hello"))
    ).messages.at(-1)?.text,
  ).toBe("GOGA-CODEX-OK");
  expect(ask.mock.calls[0][0]).toMatchObject({
    chatGPTRegistration: accountA,
    model: modelA.id,
    env: {},
  });
  await domain.saveConnection({
    id: switched.id,
    name: "API again",
    agent: "codex",
    endpoint: "https://api.openai.com/v1",
    model: "gpt-fixture",
  });
  const newConnection = await domain.saveConnection(chatGPTConnection);
  await domain.removeConnection(newConnection.id);
  expect(manager.signOut).not.toHaveBeenCalled();
  expect(
    (await domain.listChatGPTAccounts()).filter((row) => row.linked),
  ).toHaveLength(2);
});

it("edits a saved ChatGPT selection during model discovery or an outage, but still checks account and selection changes", async () => {
  const manager = browserAccounts();
  manager.models.mockResolvedValue([{ ...modelA, reasoningEfforts: ["low", "high"] }]);
  const mount = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask: vi.fn<AgentTransport["ask"]>(), probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, manager);
  let domain = mount();
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  try {
    await domain.signInChatGPTAccount();
    await domain.signInChatGPTAccount(accountB);
    const selection = { ...chatGPTConnection, reasoningEffort: "high" as const };
    const { id } = await domain.saveConnection(selection);
    domain.dispose();
    domain = mount();
    const edit = { ...selection, id, name: "Renamed", systemPrompt: "Be brief" };
    manager.models.mockClear().mockRejectedValue(Error("offline")).mockImplementationOnce(async () => {
      await waiting;
      return [modelA];
    });
    const discovery = domain.listChatGPTModels(accountA);
    try {
      await vi.waitFor(() => expect(manager.models).toHaveBeenCalledTimes(1));
      await expect(domain.saveConnection(edit)).resolves.toMatchObject(edit);
    } finally { finish(); await discovery; }
    await expect(domain.listChatGPTModels(accountA)).rejects.toThrow("offline");
    await expect(domain.saveConnection(edit)).resolves.toMatchObject(edit);
    expect(manager.models).toHaveBeenCalledTimes(2);
    for (const change of [{ chatGPTAccountId: accountB }, { model: modelB.id }, { reasoningEffort: "low" }])
      await expect(domain.saveConnection({ ...edit, ...change })).rejects.toThrow("offline");
    await domain.signOutChatGPTAccount(accountA);
    await expect(domain.saveConnection(edit)).rejects.toThrow(t("assistantHost.connectChatGPT"));
    expect(await domain.listConnections()).toMatchObject([edit]);
  } finally { domain.dispose(); }
});

it("does not overwrite a concurrent model change with an offline metadata edit", async () => {
  const manager = browserAccounts();
  const domain = new AssistantDomain(dir, crypto, async () => "general", {
    ask: vi.fn<AgentTransport["ask"]>(), probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, manager);
  let finish!: () => void;
  const waiting = new Promise<void>(resolve => { finish = resolve; });
  try {
    await domain.signInChatGPTAccount();
    const { id } = await domain.saveConnection(chatGPTConnection);
    manager.list.mockClear().mockImplementationOnce(async () => {
      await waiting;
      return manager.rows;
    });
    const stale = domain.saveConnection({ ...chatGPTConnection, id, name: "Stale edit" });
    await vi.waitFor(() => expect(manager.list).toHaveBeenCalledTimes(1));
    const replacement = { ...chatGPTConnection, id, model: modelB.id };
    await domain.saveConnection(replacement);
    finish();
    await expect(stale).rejects.toThrow(t("assistantHost.changed"));
    expect(await domain.listConnections()).toMatchObject([replacement]);
  } finally { finish(); domain.dispose(); }
});

it("accepts reasoning only when the chosen ChatGPT model advertises that level", async () => {
  const manager = browserAccounts();
  manager.models.mockResolvedValue([
    { ...modelA, reasoningEfforts: ["low", "high"] as const },
    modelB,
  ]);
  const domain = new AssistantDomain(
    dir,
    crypto,
    async () => "general",
    {
      ask: async () => '{"answer":"test"}',
      probe: async () => ({ available: true, message: "ok" }),
    },
    undefined,
    undefined,
    manager,
  );
  await domain.signInChatGPTAccount();
  const catalog = await domain.listChatGPTModels(accountA);
  expect(catalog).toEqual([
    { ...modelA, reasoningEfforts: ["low", "high"] },
    modelB,
  ]);
  const custom = { ...chatGPTConnection, reasoningEffort: "high" as const };
  expect(await domain.saveConnection(custom)).toMatchObject({
    reasoningEffort: "high",
  });
  await expect(
    domain.saveConnection({ ...custom, reasoningEffort: "medium" }),
  ).rejects.toThrow(t("assistantHost.chatGPTReasoningUnavailable"));
  await expect(
    domain.saveConnection({ ...custom, model: modelB.id }),
  ).rejects.toThrow(t("assistantHost.chatGPTReasoningUnavailable"));
  expect(() =>
    domain.saveConnection({
      ...custom,
      reasoningEffort: "unknown" as AssistantConnectionInput["reasoningEffort"],
    }),
  ).toThrow();

  const before = manager.models.mock.calls.length;
  const nonChatGPT: AssistantConnectionInput[] = [
    {
      name: "Official",
      agent: "codex",
      endpoint: "https://api.openai.com/v1",
      model: "fixture",
    },
    { ...base },
  ];
  for (const row of nonChatGPT) {
    expect(() =>
      domain.saveConnection({ ...row, reasoningEffort: "low" }),
    ).toThrow();
    await domain.saveConnection(row);
  }
  expect(manager.models).toHaveBeenCalledTimes(before);
});

it("persists the reasoning override, passes it to a turn, and clears it without changing the chat identity", async () => {
  const manager = browserAccounts();
  manager.models.mockResolvedValue([
    { ...modelA, reasoningEfforts: ["low", "high", "xhigh"] as const },
  ]);
  const ask = vi.fn<AgentTransport["ask"]>(
    async () => '{"answer":"keep this chat"}',
  );
  const service = () =>
    new AssistantDomain(
      dir,
      crypto,
      async () => "general",
      { ask, probe: async () => ({ available: true, message: "ok" }) },
      undefined,
      undefined,
      manager,
    );
  const domain = service();
  await domain.signInChatGPTAccount();
  const profile = await domain.saveConnection({
    ...chatGPTConnection,
    reasoningEffort: "xhigh",
  });
  const initial = await domain.open(null, profile.id);
  await domain.send(initial.handle, initial.generation, input("first"));
  domain.dispose();
  expect(ask.mock.calls[0][0]).toMatchObject({ reasoningEffort: "xhigh" });

  const reopened = service();
  expect(await reopened.listConnections()).toMatchObject([
    { id: profile.id, reasoningEffort: "xhigh" },
  ]);
  const resume = await reopened.open(null, profile.id);
  const changed = await reopened.saveConnection({
    ...chatGPTConnection,
    id: profile.id,
    reasoningEffort: "high",
  });
  expect(changed.reasoningEffort).toBe("high");
  expect((await reopened.open(null, profile.id)).handle).toBe(resume.handle);
  await reopened.send(resume.handle, resume.generation, input("second"));
  expect(ask.mock.calls[1][0]).toMatchObject({ reasoningEffort: "high" });
  expect(JSON.stringify(ask.mock.calls[1][2])).toContain("keep this chat");

  const cleared = await reopened.saveConnection({
    ...chatGPTConnection,
    id: profile.id,
  });
  expect(cleared).not.toHaveProperty("reasoningEffort");
  expect((await reopened.open(null, profile.id)).handle).toBe(resume.handle);
  await reopened.send(resume.handle, resume.generation, input("third"));
  expect(ask.mock.calls[2][0]).not.toHaveProperty("reasoningEffort");
});

it("keeps chat when changing ChatGPT model, but never transfers it to another ChatGPT account", async () => {
  const manager = browserAccounts();
  const ask = vi.fn<AgentTransport["ask"]>(
    async () => '{"answer":"private-A"}',
  );
  const domain = new AssistantDomain(
    dir,
    crypto,
    async () => "general",
    { ask, probe: async () => ({ available: true, message: "ok" }) },
    undefined,
    undefined,
    manager,
  );
  await domain.signInChatGPTAccount();
  await domain.signInChatGPTAccount(accountB);
  const c = await domain.saveConnection(chatGPTConnection);
  const first = await domain.open(null, c.id);
  await domain.send(first.handle, first.generation, input("private question"));
  const second = await domain.saveConnection({
    ...chatGPTConnection,
    id: c.id,
    model: modelB.id,
  });
  expect((await domain.open(null, second.id)).handle).toBe(first.handle);
  await domain.send(first.handle, first.generation, input("same account"));
  expect(ask.mock.calls[1][0].model).toBe(modelB.id);
  expect(JSON.stringify(ask.mock.calls[1][2])).toContain("private-A");

  const changed = await domain.saveConnection({
    ...chatGPTConnection,
    id: c.id,
    model: modelB.id,
    chatGPTAccountId: accountB,
  });
  await expect(
    domain.send(first.handle, first.generation, input("old handle")),
  ).rejects.toThrow();
  const third = await domain.open(null, changed.id);
  expect(third.handle).not.toBe(first.handle);
  expect(third.messages).toEqual([]);
  await domain.send(third.handle, third.generation, input("separate"));
  expect(ask.mock.calls[2][0].chatGPTRegistration).toBe(accountB);
  expect(ask.mock.calls[2][2]).toEqual(emptyConversationContext);
});

it("signs out independently, blocks and cancels the account's requests, and retains the chat for reauthorization", async () => {
  const manager = browserAccounts();
  let confirmSignOut!: () => void;
  const finishesSignOut = new Promise<void>((resolve) => {
    confirmSignOut = resolve;
  });
  manager.signOut.mockImplementationOnce(async () => {
    await finishesSignOut;
    manager.rows[0].connected = false;
    return { remoteRevoked: false };
  });
  let began!: () => void;
  const activeSend = new Promise<void>((resolve) => {
    began = resolve;
  });
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"kept-A"}');
  ask.mockImplementationOnce(async (_p, _prompt, _memory, sig) => {
    return new Promise<string>((_, reject) => {
      sig.addEventListener("abort", () => reject(Error("cancelled request")), {
        once: true,
      });
      began();
    });
  });
  const domain = new AssistantDomain(
    dir,
    crypto,
    async () => "general",
    { ask, probe: async () => ({ available: true, message: "ok" }) },
    undefined,
    undefined,
    manager,
  );
  await domain.signInChatGPTAccount();
  await domain.signInChatGPTAccount(accountB);
  const otherConnection = await domain.saveConnection({
    ...chatGPTConnection,
    chatGPTAccountId: accountB,
    model: modelB.id,
  });
  const otherChat = await domain.open(null, otherConnection.id);
  const c = await domain.saveConnection(chatGPTConnection);
  const c2 = await domain.saveConnection({
    ...chatGPTConnection,
    name: "Same login",
  });
  const chat = await domain.open(null, c.id);
  const shared = await domain.open(null, c2.id);
  const pending = domain
    .send(chat.handle, chat.generation, input("kept question"))
    .catch((e: Error) => e);
  await activeSend;
  const signingOut = domain.signOutChatGPTAccount(accountA);
  try {
    await expect(
      domain.send(shared.handle, shared.generation, input("during logout")),
    ).rejects.toThrow();
    expect(await pending).toEqual(
      expect.objectContaining({ message: "cancelled request" }),
    );
    expect(ask).toHaveBeenCalledTimes(1);
    await expect(domain.listChatGPTModels(accountA)).rejects.toThrow();
    await domain.send(otherChat.handle, otherChat.generation, input("other account"));
    expect(ask.mock.calls.at(-1)?.[0].chatGPTRegistration).toBe(accountB);
  } finally {
    confirmSignOut();
  }
  expect(await signingOut).toEqual({ remoteRevoked: false });
  const disconnected = await domain.open(null, c.id);
  expect(disconnected.messages[0]?.text).toBe("kept question");
  expect(disconnected.handle).not.toBe(chat.handle);
  const blocked = await domain.send(
    disconnected.handle,
    disconnected.generation,
    input("signed out"),
  );
  expect(blocked.retry).toMatchObject({ messageIndex: 3, reason: t("assistantHost.connectChatGPT") });
  expect(ask).toHaveBeenCalledTimes(2);
  await domain.signInChatGPTAccount(accountA);
  const recovered = await domain.open(null, c.id);
  expect(recovered.messages[0]?.text).toBe("kept question");
  expect(recovered.handle).not.toBe(chat.handle);
  expect(recovered.retry).toEqual(blocked.retry);
  await expect(
    domain.send(chat.handle, chat.generation, input("previous session handle")),
  ).rejects.toThrow();
  const completed = await domain.retry(recovered.handle, recovered.generation, recovered.retry!.id);
  expect(completed.retry).toBeUndefined();
  expect(completed.messages.slice(2).map(({ text }) => text)).toEqual(["signed out", "kept-A"]);
  expect(ask).toHaveBeenCalledTimes(3);
});

it("preserves the saved legacy ChatGPT registration and conversation when choosing a first explicit model", async () => {
  const manager = browserAccounts();
  const ask = vi.fn<AgentTransport["ask"]>(
    async () => '{"answer":"legacy reply"}',
  );
  const conn = randomUUID();
  const identity = randomUUID();
  const root = join(dir, ".goga", "desktop");
  const { mkdir, writeFile } = await import("node:fs/promises");
  await mkdir(root, { recursive: true });
  await writeFile(
    join(root, "assistant-connections.json"),
    JSON.stringify({
      version: 1,
      sealed: crypto.seal(
        JSON.stringify([
          {
            id: conn,
            identity,
            name: "Old browser link",
            agent: "codex",
            auth: "chatgpt",
            endpoint: "",
            model: "",
            env: {},
            envKeys: [],
            chatGPTRegistration: accountA,
          },
        ]),
      ),
    }),
    { mode: 0o600 },
  );
  manager.rows[0].connected = true;
  const domain = new AssistantDomain(
    dir,
    crypto,
    async () => "general",
    { ask, probe: async () => ({ available: true, message: "ok" }) },
    undefined,
    undefined,
    manager,
    { hasSaved: async () => true },
  );
  expect(await domain.listConnections()).toMatchObject([
    { id: conn, chatGPTAccountId: accountA, model: "" },
  ]);
  expect(await domain.savedConnectionsLocked()).toBe(false);
  expect(await domain.listChatGPTAccounts()).toContainEqual(
    expect.objectContaining({ id: accountA, linked: true }),
  );
  const before = await domain.open(null, conn);
  await domain.send(before.handle, before.generation, input("legacy question"));
  await domain.saveConnection({ ...chatGPTConnection, id: conn });
  const after = await domain.open(null, conn);
  expect(after.handle).toBe(before.handle);
  expect(after.messages.map((x) => x.text)).toEqual([
    "legacy question",
    "legacy reply",
  ]);
  expect(manager.signIn).not.toHaveBeenCalled();
  expect(manager.signOut).not.toHaveBeenCalled();
});

it("rejects a late ChatGPT model validation after sign-out without writing a connection", async () => {
  const manager = browserAccounts();
  const ask = vi.fn<AgentTransport["ask"]>();
  const domain = new AssistantDomain(
    dir,
    crypto,
    async () => "general",
    { ask, probe: async () => ({ available: true, message: "ok" }) },
    undefined,
    undefined,
    manager,
  );
  let started!: (signal: AbortSignal | undefined) => void;
  const pendingLookup = new Promise<AbortSignal | undefined>((resolve) => {
    started = resolve;
  });
  let deliver!: (value: (typeof modelA)[]) => void;
  const pendingModels = new Promise<(typeof modelA)[]>((resolve) => {
    deliver = resolve;
  });
  manager.models.mockImplementationOnce(async (_id, signal?: AbortSignal) => {
    started(signal);
    return pendingModels;
  });
  await domain.signInChatGPTAccount();
  const pendingSave = domain
    .saveConnection(chatGPTConnection)
    .catch((e: Error) => e);
  const signal = await pendingLookup;
  await domain.signOutChatGPTAccount(accountA);
  expect(signal?.aborted).toBe(true);
  await domain.signInChatGPTAccount(accountA);
  deliver([modelA]);
  expect(await pendingSave).toBeInstanceOf(Error);
  expect(await domain.listConnections()).toEqual([]);
  expect(ask).not.toHaveBeenCalled();
});

it("uses neither Keychain nor persisted assistant state for a temporary Codex chat, even with a saved catalogue", async () => {
  const lockedCrypto = {
    seal: vi.fn(() => {
      throw Error("unexpected Keychain write");
    }),
    open: vi.fn(() => {
      throw Error("unexpected Keychain read");
    }),
  };
  const { mkdir, writeFile } = await import("node:fs/promises");
  const root = join(dir, ".goga", "desktop"),
    marker = join(root, "assistant-connections.json");
  await mkdir(root, { recursive: true });
  await writeFile(marker, "remembered catalogue", { mode: 0o600 });
  const memoryAccounts = {
    signIn: vi.fn(async () => ({
      id: "memory-only",
      connected: true,
      planPermission: true,
    })),
    list: vi.fn(async () => [
      { id: "memory-only", connected: true, planPermission: true },
    ]),
    signOut: vi.fn(async () => ({ remoteRevoked: true })),
  };
  const permanentAccounts = { ...memoryAccounts, signIn: vi.fn() };
  const service = () =>
    new AssistantDomain(
      dir,
      lockedCrypto,
      async () => "general",
      {
        ask: async (p) => {
          expect(p.lifetime).toBe("session");
          expect(p.chatGPTRegistration).toBe("memory-only");
          return '{"answer":"temporary reply"}';
        },
        probe: async () => ({ available: true, message: "ok" }),
      },
      undefined,
      undefined,
      permanentAccounts,
      { accounts: memoryAccounts, hasSaved: async () => true },
    );
  const domain = service();
  expect(await domain.savedConnectionsLocked()).toBe(true);
  expect(await domain.listConnections()).toEqual([]);
  const row = await domain.saveConnection({
    name: "One session",
    agent: "codex",
    auth: "chatgpt",
    lifetime: "session",
    endpoint: "",
    model: "",
  });
  await domain.linkChatGPT(row.id);
  expect(permanentAccounts.signIn).not.toHaveBeenCalled();
  const chat = await domain.open(null, row.id);
  await domain.saveComposer(
    chat.handle,
    chat.generation,
    input("test question"),
  );
  expect(
    (
      await domain.send(chat.handle, chat.generation, input("test question"))
    ).messages.at(-1)?.text,
  ).toBe("temporary reply");
  expect(await domain.listSavedArchives()).toEqual([]);
  expect(await domain.archives(null)).toEqual([]);
  await domain.clear(chat.handle, chat.generation);
  expect(await readdir(root)).toEqual(["assistant-connections.json"]);
  expect(await readFile(marker, "utf8")).toBe("remembered catalogue");
  expect(lockedCrypto.open).not.toHaveBeenCalled();
  expect(lockedCrypto.seal).not.toHaveBeenCalled();
  domain.dispose();
  const reopened = service();
  expect(await reopened.listConnections()).toEqual([]);
  await expect(reopened.open(null, row.id)).rejects.toThrow();
});

const customCodex = {
  name: "Own server",
  agent: "codex" as const,
  auth: "codex-custom" as const,
  endpoint: "https://models.example.org/team/v1/",
  model: "team/codex",
};
it("accepts only an explicit Codex HTTPS custom service with a selected model and optional key", () => {
  expect(connectionFields(customCodex)).toMatchObject({
    auth: "codex-custom",
    endpoint: "https://models.example.org/team/v1",
    model: "team/codex",
  });
  const invalid: Partial<AssistantConnectionInput>[] = [
    { agent: "qwen" },
    { model: "" },
    { lifetime: "session" as const },
    { endpoint: "http://models.example.org/v1" },
    { endpoint: "https://user:pass@models.example.org/v1" },
    { endpoint: "https://models.example.org/v1?token=key" },
    { endpoint: "https://127.0.0.1/v1" },
    { model: "x".repeat(129) },
    { env: { OPENAI_API_KEY: "" } },
    { env: { OPENAI_API_KEY: "contains spaces" } },
    { env: { ANTHROPIC_API_KEY: "not-for-this-server" } },
  ];
  for (const changes of invalid)
    expect(() => connectionFields({ ...customCodex, ...changes })).toThrow();
  expect(
    connectionFields({ ...customCodex, env: { OPENAI_API_KEY: "fixture-key" } })
      .env,
  ).toEqual({ OPENAI_API_KEY: "fixture-key" });
});
it("persists and clears a typed Codex Custom effort without altering its spelling, credentials or chat identity", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"custom-effort-ok"}');
  const mount = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask, probe: async () => ({ available:true, message:"ok" }),
  });
  let domain = mount();
  const token = "Deep.v2_Custom-1";
  try {
    const original = await domain.saveConnection({ ...customCodex, envPatch:{OPENAI_API_KEY:"fixture-private"} });
    expect(original).not.toHaveProperty("reasoningEffort");
    const chat = await domain.open(null, original.id);
    await domain.send(chat.handle, chat.generation, input("first"));
    expect(ask.mock.calls.at(-1)?.[0]).not.toHaveProperty("reasoningEffort");
    const saved = await domain.saveConnection({...customCodex, id:original.id, reasoningEffort:token});
    expect(saved).toMatchObject({id:original.id, reasoningEffort:token, envKeys:["OPENAI_API_KEY"]});
    expect(JSON.stringify(saved)).not.toContain("fixture-private");
    domain.dispose(); domain = mount();
    expect(await domain.listConnections()).toMatchObject([{id:original.id, reasoningEffort:token}]);
    const reopened = await domain.open(null, original.id);
    expect(reopened.messages.at(-1)?.text).toBe("custom-effort-ok");
    await domain.send(reopened.handle, reopened.generation, input("second"));
    expect(ask.mock.calls.at(-1)?.[0]).toMatchObject({reasoningEffort:token, env:{OPENAI_API_KEY:"fixture-private"}});
    const cleared = await domain.saveConnection({...customCodex, id:original.id, reasoningEffort:""});
    expect(cleared).not.toHaveProperty("reasoningEffort");
    expect(cleared.envKeys).toEqual(["OPENAI_API_KEY"]);
    domain.dispose(); domain = mount();
    expect((await domain.listConnections())[0]).not.toHaveProperty("reasoningEffort");
    const reset = await domain.open(null, original.id);
    await domain.send(reset.handle, reset.generation, input("third"));
    expect(ask.mock.calls.at(-1)?.[0]).not.toHaveProperty("reasoningEffort");
    expect(ask).toHaveBeenCalledTimes(3);
  } finally { domain.dispose(); }
});
it("keeps manual reasoning token validation scoped to Codex Custom", () => {
  const limit = "x".repeat(64);
  expect(connectionFields({...customCodex, reasoningEffort:limit}).reasoningEffort).toBe(limit);
  for (const invalid of [limit+"x", "high ", "\nlow", "-flag", "a\u0000b", "low/effort", "много"])
    expect(() => connectionFields({...customCodex, reasoningEffort:invalid})).toThrow();
  for (const other of [base, customClaude, claudeAccount, chatGPTConnection])
    for (const value of ["", "Deep.v2_Custom-1"])
      expect(() => connectionFields({...other, reasoningEffort:value})).toThrow();
});

it("does not carry the saved key or history to a new Codex custom destination", async () => {
  const ask = vi.fn(async () => '{"answer":"custom-ok"}');
  const assistant = new AssistantDomain(dir, crypto, async () => "general", {
    ask,
    probe: async () => ({ available: true, message: "ok" }),
  });
  const saved = await assistant.saveConnection({
    ...customCodex,
    env: { OPENAI_API_KEY: "old-private-key", TEAM: "fixture" },
  });
  expect(JSON.stringify(saved)).not.toContain("old-private-key");
  const first = await assistant.open(null, saved.id);
  const moved = await assistant.saveConnection({
    ...customCodex,
    id: saved.id,
    endpoint: "https://second.example.org/v1",
  });
  expect(moved.envKeys).toEqual(["TEAM"]);
  const second = await assistant.open(null, saved.id);
  expect(second.handle).not.toBe(first.handle);
  await expect(
    assistant.send(first.handle, first.generation, input("stale")),
  ).rejects.toThrow();
  expect(
    (
      await assistant.send(second.handle, second.generation, input("second"))
    ).messages.at(-1)?.text,
  ).toBe("custom-ok");
  expect(ask).toHaveBeenCalledWith(
    expect.objectContaining({
      auth: "codex-custom",
      endpoint: "https://second.example.org/v1",
      env: { TEAM: "fixture" },
    }),
    expect.anything(),
    emptyConversationContext,
    expect.anything(),
    undefined,
    undefined,
  );
});

it("separates the official API key from custom Codex mode even at the same URL", async () => {
  const runtime: AgentTransport = {
    ask: async () => '{"answer":"ok"}',
    probe: async () => ({ available: true, message: "ok" }),
  };
  const assistant = new AssistantDomain(
    dir,
    crypto,
    async () => "general",
    runtime,
  );
  const official = {
    name: "Official API",
    agent: "codex" as const,
    endpoint: "https://api.openai.com/v1",
    model: "test",
  };
  const original = await assistant.saveConnection({
    ...official,
    env: { OPENAI_API_KEY: "official-fixture" },
  });
  const changed = await assistant.saveConnection({
    ...official,
    id: original.id,
    auth: "codex-custom",
  });
  expect(changed.envKeys).toEqual([]);
  await assistant.saveConnection({
    ...official,
    id: original.id,
    auth: "codex-custom",
    envPatch: { OPENAI_API_KEY: "custom-fixture" },
  });
  assistant.dispose();
  const reopened = new AssistantDomain(
    dir,
    crypto,
    async () => "general",
    runtime,
  );
  expect(await reopened.listConnections()).toEqual([
    expect.objectContaining({
      id: original.id,
      auth: "codex-custom",
      envKeys: ["OPENAI_API_KEY"],
    }),
  ]);
  expect(
    await reopened.saveConnection({ ...official, id: original.id }),
  ).toMatchObject({ envKeys: [] });
});

const customClaude = {
  name: "Claude custom",
  agent: "claude" as const,
  auth: "claude-custom" as const,
  endpoint: "https://MODELS.example.org/team/v1/",
  model: "team/claude",
};
const claudeAccount = {
  name: "Claude Code account",
  agent: "claude" as const,
  auth: "claude-account" as const,
  endpoint: "",
  model: "",
  claudeNativeAccountId: LEGACY_CLAUDE_ACCOUNT_ID,
};

it.each([claudeAccount,customClaude].flatMap(connection=>
  (["saved","lateFailure","beforeTerminal","successNoCheckpoint","failed","interrupted"] as const)
    .map(scenario=>({connection,scenario}))))("stores Claude execution separately from the current checkpoint: $connection.auth/$scenario",async({connection,scenario})=>{
  const scope=copy("claude-outcome"), {dev,ino}=await lstat(dir,{bigint:true});
  const secret="test-injected-secret";
  const cp={ownerKey:"a".repeat(64),sessionId:randomUUID()};
  const ask=vi.fn<AgentTransport["ask"]>(async(_p,wire)=>{
    wire.claudeNative!.tool({toolCallId:"one",name:"bash",state:"completed",argument:"echo ok",exitCode:0,result:"ok"});
    if(scenario!=="beforeTerminal"){
      const execution=scenario==="failed" || scenario==="interrupted"?scenario:"succeeded";
      wire.claudeSession!.executionOutcome?.(execution,"Model reply: "+secret);
    }
    if(scenario==="saved" || scenario==="lateFailure") wire.claudeSession!.stage(cp);
    if(scenario!=="saved" && scenario!=="successNoCheckpoint") throw Error("dropped");
    return "Model reply: "+secret;
  });
  const mount=()=>new AssistantDomain(dir,crypto,async()=>"owner",{ask,supportsClaudeNativeSessions:true,
    supportsClaudeStockWorkspace:true,supportsClaudeCustomStockWorkspace:true,supportsClaudeCustomSessions:true,
    probe:async()=>({available:true,message:"ok"})},undefined,undefined,undefined,undefined,
    async()=>({path:dir,dev,ino}),undefined,{prepare:vi.fn(),execute:vi.fn()},undefined,async()=>true,
    async()=>[secret],{shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
  let domain=mount();
  try{
    const profile=await domain.saveConnection(connection), chat=await domain.open(scope,profile.id);
    const outcome=await domain.send(chat.handle,chat.generation,input("fixture"));
    if(scenario==="saved") await domain.cancel(chat.handle,chat.generation);
    domain.dispose();domain=mount();
    const cold=await domain.open(scope,profile.id),last=cold.messages.at(-1);
    expect(last).toEqual(outcome.messages.at(-1));
    expect(last).toMatchObject({assistantTurnOutcome:{execution:scenario==="beforeTerminal"?"unconfirmed":
      scenario==="failed" || scenario==="interrupted"?scenario:"succeeded",history:scenario==="saved"?"saved":"notSaved"},
      toolActivity:[{state:"completed",receipt:expect.stringContaining('"exitCode":0')}]});
    if(scenario!=="beforeTerminal") expect(last?.text).toContain("Model reply:");
    expect(JSON.stringify(cold)).not.toContain(secret);
    expect(ask).toHaveBeenCalledTimes(1);
  }finally{domain.dispose();}
});

it.each(["cold","coldBeforeTerminal","lateStop","earlyStop","disconnect","lateCallback","lateNotSent","declined"] as const)("recovers only evidence owned by the native Claude turn: %s",async scenario=>{
  const scope=copy("claude-lifecycle"),{dev,ino}=await lstat(dir,{bigint:true});
  const secret="fixture-private-token";
  let waiting!:()=>void, proceed!:()=>void, key="";
  const paused=new Promise<void>(resolve=>{waiting=resolve}), released=new Promise<void>(resolve=>{proceed=resolve});
  const ask=vi.fn<AgentTransport["ask"]>(async(_p,wire,_history,signal,_tools,_cwd,_interaction,preview)=>{
    key=wire.claudeSession!.binding.conversationId;
    if(scenario!=="lateNotSent")
      wire.claudeNative!.tool({toolCallId:"done",name:"bash",state:"completed",argument:"pwd",result:"fixture",exitCode:0});
    preview?.("Only evidence: "+secret);
    if(scenario==="cold" || scenario==="lateStop" || scenario==="lateNotSent"){
      wire.claudeSession!.executionOutcome!("succeeded","Final: "+secret);
      wire.claudeSession!.stage({ownerKey:"a".repeat(64),sessionId:randomUUID()});
    }
    if(scenario==="declined"){
      const allow=await wire.claudeNative!.approve({label:"read",detail:"file.txt",mutates:false},signal,"read");
      if(allow) throw Error("Fixture approval should be denied");
      wire.claudeNative!.tool({toolCallId:"read",name:"read",state:"cancelled",argument:"file.txt"});
      wire.claudeSession!.executionOutcome!("interrupted","");
      throw new ClaudeTurnFailure("cancelled");
    }
    waiting();await released;
    if(scenario==="lateNotSent") throw new AssistantRequestNotSentError("outcome save failed");
    if(scenario==="lateCallback")
      setImmediate(()=>wire.claudeSession!.executionOutcome!("succeeded","Unrelated late callback"));
    throw Error("checkpoint unavailable");
  });
  const mount=()=>new AssistantDomain(dir,crypto,async()=>"owner",{ask,supportsClaudeNativeSessions:true,
    supportsClaudeStockWorkspace:true,supportsClaudeCustomStockWorkspace:true,supportsClaudeCustomSessions:true,
    probe:async()=>({available:true,message:"ok"})},undefined,undefined,undefined,undefined,
    async()=>({path:dir,dev,ino}),undefined,{prepare:vi.fn(),execute:vi.fn()},undefined,async()=>true,
    async()=>[secret],{shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
  let domain=mount();
  try{
    const profile=await domain.saveConnection(customClaude),chat=await domain.open(scope,profile.id);
    const sending=domain.send(chat.handle,chat.generation,input("fixture")).catch(()=>undefined);
    if(scenario==="declined"){
      await vi.waitFor(async()=>{
        const [permission]=await domain.permissions(chat.handle,chat.generation);
        expect(permission).toBeDefined();await domain.decide(chat.handle,chat.generation,permission.id,false);
      });
    }else{
      await paused;
      if(scenario==="cold" || scenario==="coldBeforeTerminal"){
        // Wait for the real atomic encrypted transcript write, not another open()
        // or a clean turn completion. No native checkpoint was committed yet.
        await vi.waitFor(async()=>{
          const name=join(dir,".goga","desktop","assistant-chat-"+key+".json");
          const row=JSON.parse(crypto.open(JSON.parse(await readFile(name,"utf8")).sealed));
          expect(row.pending.nativeClaude).toBe(true);
          if(scenario==="cold") expect(row.messages.at(-1).assistantTurnOutcome?.execution).toBe("succeeded");
          else{
            expect(row.messages.at(-1).assistantTurnOutcome).toBeUndefined();
            expect(row.messages.at(-1).text).toContain("Only evidence:");
          }
          expect(row.claudeCheckpoint).toBeUndefined();
        });
        domain.dispose();domain=mount();
      }
      if(scenario==="earlyStop" || scenario==="lateStop") await domain.cancel(chat.handle,chat.generation);
      proceed();
    }
    await sending; domain.dispose();domain=mount();
    const restored=await domain.open(scope,profile.id), last=restored.messages.at(-1);
    expect(restored.retry).toBeUndefined();
    if(scenario!=="lateNotSent") expect(last?.toolActivity?.[0]).toMatchObject({name:"bash",state:"completed"});
    if(scenario==="lateStop" || scenario==="cold" || scenario==="lateNotSent"){
      expect(last).toMatchObject({assistantTurnOutcome:{execution:"succeeded",history:"notSaved"},text:expect.stringContaining("Final:")});
      expect(last?.nativeInterruption).toBeUndefined();
    }else if(scenario==="earlyStop"){
      expect(last?.assistantTurnOutcome).toBeUndefined();expect(last?.nativeInterruption).toBe("stopped");
    }else if(scenario==="declined"){
      expect(last?.assistantTurnOutcome).toBeUndefined();expect(last?.toolActivity?.at(-1)?.state).toBe("cancelled");
    }else{
      expect(last).toMatchObject({assistantTurnOutcome:{execution:"unconfirmed",history:"notSaved"},text:expect.stringContaining("Only evidence:")});
    }
    expect(JSON.stringify(last)).not.toContain(secret);expect(ask).toHaveBeenCalledOnce();
  }finally{proceed();domain.dispose();}
});

it("does not promote an earlier Claude checkpoint to the current turn on reopen",async()=>{
  const scope=copy("claude-cp"),{dev,ino}=await lstat(dir,{bigint:true});
  const cp={ownerKey:"a".repeat(64),sessionId:randomUUID()};
  const ask=vi.fn<AgentTransport["ask"]>()
    .mockImplementationOnce(async(_p,wire)=>{
      wire.claudeSession!.executionOutcome!("succeeded","First.");
      wire.claudeSession!.stage(cp);return "First.";
    })
    .mockImplementationOnce(async(_p,wire)=>{
      expect(wire.claudeSession!.previous).toEqual(cp);
      wire.claudeSession!.executionOutcome!("succeeded","Second.");
      throw Error("Could not obtain the new resume checkpoint");
    })
    .mockImplementationOnce(async(_p,wire)=>{
      expect(wire.claudeSession!.previous).toBeUndefined();return "Third.";
    });
  const mount=()=>new AssistantDomain(dir,crypto,async()=>"owner",{ask,supportsClaudeNativeSessions:true,
    supportsClaudeStockWorkspace:true,probe:async()=>({available:true,message:"ok"})},undefined,undefined,undefined,undefined,
    async()=>({path:dir,dev,ino}),undefined,{prepare:vi.fn(),execute:vi.fn()},undefined,async()=>true,
    undefined,{shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
  let domain=mount();try{
    const profile=await domain.saveConnection(claudeAccount),chat=await domain.open(scope,profile.id);
    await domain.send(chat.handle,chat.generation,input("1"));
    await domain.send(chat.handle,chat.generation,input("2"));
    domain.dispose();domain=mount();
    const cold=await domain.open(scope,profile.id);
    expect(cold.messages.filter(m=>m.role==="assistant").map(m=>m.assistantTurnOutcome))
      .toEqual([{execution:"succeeded",history:"saved"},{execution:"succeeded",history:"notSaved"}]);
    await domain.send(cold.handle,cold.generation,input("3"));
    expect(ask).toHaveBeenCalledTimes(3);
  }finally{domain.dispose();}
});

it.each([false, true])("opens a native Claude Account workspace with a marked project value: %s", async marked => {
  const { dev, ino } = await lstat(dir, { bigint: true });
  const value = "synthetic-private-marker";
  const ask = vi.fn<AgentTransport["ask"]>(async (_p, wire, _history, _signal, tools, cwd) => {
    expect(cwd?.path).toBe(dir);
    expect(wire.claudeNative?.workspace.secrets).toEqual(marked ? [value] : []);
    expect(tools).toBeUndefined();
    return "Native reply";
  });
  const domain = new AssistantDomain(dir, crypto, async () => "workspace", {
    ask, supportsClaudeStockWorkspace: true, probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => ({path:dir,dev,ino}), undefined,
  {prepare:vi.fn(),execute:vi.fn()}, undefined, async () => true,
  async () => marked ? [value] : [], {shell:async () => ({env:{},secrets:[]}), demo:async () => undefined});
  try {
    const connection = await domain.saveConnection(claudeAccount);
    const chat = await domain.open(copy("ordinary-account"), connection.id);
    expect((await domain.send(chat.handle, chat.generation, input("Use the workspace."))).messages.at(-1)?.text).toBe("Native reply");
    expect(ask).toHaveBeenCalledOnce();
  } finally { domain.dispose(); }
});

it("continues a saved legacy Account question with native tools in the original workspace", async () => {
  const scope = copy("continued-account"), {dev,ino} = await lstat(dir,{bigint:true});
  const start = vi.fn<AgentTransport["ask"]>(async (_profile,_wire,_history,_signal,tools) => {
    await tools!.call("ask_desktop_user",{prompt:"Choose the next step?",mode:"binary",options:[],allowCustom:true});
    return '{"answer":"Waiting."}';
  });
  const resumed = vi.fn<AgentTransport["ask"]>(async (_profile,wire,_history,_signal,tools,cwd) => {
    expect(wire.claudeNative?.workspace.workdir.path).toBe(dir);
    expect(wire.question).toContain("Proceed");
    expect(cwd?.path).toBe(dir);
    expect(tools).toBeUndefined();
    return "Continued without repeating the question.";
  });
  const make = (stock:boolean) => new AssistantDomain(dir,crypto,async () => "original",{
    supportsUserQuestions:true, supportsClaudeNativeSessions:true, supportsClaudeStockWorkspace:stock,
    ask:stock ? resumed : start, probe:async () => ({available:true,message:"ok"}),
  },undefined,undefined,undefined,undefined,async () => ({path:dir,dev,ino}),undefined,
  { prepare:vi.fn(),execute:vi.fn() },undefined,async () => true,undefined,
  {shell:async () => ({env:{},secrets:[]}),demo:async () => undefined});
  let domain=make(false);
  try {
    const connection=await domain.saveConnection(claudeAccount);
    let chat=await domain.open(scope,connection.id);
    chat=await domain.send(chat.handle,chat.generation,input("Continue the original task."));
    const id=chat.interaction!.id;
    await domain.resolveInteraction(chat.handle,chat.generation,id,{kind:"question",answer:{action:"accept",text:"Proceed"}});
    domain.dispose(); domain=make(true);
    chat=await domain.open(scope,connection.id);
    const done=await domain.continueInteraction(chat.handle,chat.generation,id);
    expect(done.messages.at(-1)?.text).toBe("Continued without repeating the question.");
    expect(start).toHaveBeenCalledOnce();expect(resumed).toHaveBeenCalledOnce();
  } finally { domain.dispose(); }
});

it.each([
  [claudeAccount, true], [claudeAccount, false], [customClaude, true], [customClaude, false],
] as const)(
  "uses stock $0.auth without Desktop tools and applies only the exact Bash vote ($1)",
  async (connection, approve) => {
  const scope = copy("native-owner");
  const stats = await lstat(dir, { bigint: true });
  const physical = { path: dir, dev: stats.dev, ino: stats.ino };
  const endpoint = "ws://127.0.0.1:30123/devtools/browser/" + "a".repeat(48);
  const secret = "fixture-native-project-secret-67e";
  const demo = { endpoint, port: 30123, playwright: join(dir, "playwright.js"), node: "/test/node" };
  const detail = 'Working directory: ' + JSON.stringify(dir) + '\n\nprintf demo';
  const plainResponse = '{"answer":"This is literal JSON, not a Desktop envelope."}';
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, history, signal, tools, workdir) => {
    expect(tools).toBeUndefined();
    expect(workdir).toEqual(physical);
    expect(prompt.claudeNative?.workspace.demo).toEqual(demo);
    expect(prompt.claudeNative?.workspace.env).toEqual({ FIXTURE: secret });
    const encoded = await encodeAssistantACPPrompt(prompt, history, signal);
    expect(JSON.stringify(encoded)).not.toContain(endpoint);
    expect(JSON.stringify(encoded)).not.toContain(secret);
    const request = new AbortController();
    const native = prompt.claudeNative!;
    expect(await native.approve({ label: "bash", bashPreview: "command", detail: detail + secret, mutates: true },
      request.signal)).toBe(false);
    // The pinned adapter announces the tool before it supplies rawInput.
    native.tool({ toolCallId: "native-bash-1", name: "bash", state: "running" });
    native.tool({ toolCallId: "native-bash-1", name: "bash", state: "running", argument: "printf demo" });
    const accepted = await native.approve({ label: "bash", bashPreview: "command", detail, mutates: true },
      request.signal);
    expect(accepted).toBe(approve);
    native.tool({ toolCallId: "native-bash-1", name: "bash", state: accepted ? "completed" : "cancelled",
      ...(accepted && { result: "demo " + secret, exitCode: 0 }) });
    request.abort();
    return plainResponse;
  });
  const domain = new AssistantDomain(dir, crypto, async () => "native-owner", {
    ask, supportsClaudeStockWorkspace: true, supportsClaudeCustomStockWorkspace: true, supportsUserQuestions: true,
    probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => physical, undefined,
  { prepare: vi.fn(), execute: vi.fn() }, undefined, async () => true, undefined, {
    shell: async () => ({ env: { FIXTURE: secret }, secrets: [secret] }), demo: async () => demo,
  });
  try {
    const profile = await domain.saveConnection(connection);
    const chat = await domain.open(scope, profile.id);
    expect(connection.auth === "claude-account" ? chat.claudeLiveActions : chat.claudeLiveDiagnostics).toBe(true);
    const pending = domain.send(chat.handle, chat.generation, input("Use the demonstration."), randomUUID());
    const grant = await vi.waitFor(async () => {
      const [card] = await domain.permissions(chat.handle, chat.generation);
      expect(card).toMatchObject({ label: "bash", detail, bashPreview: "command", mutates: true });
      return card;
    });
    await domain.decide(chat.handle, chat.generation, grant.id, approve);
    const result = await pending;
    expect(result.messages.at(-1)).toMatchObject({
      text: plainResponse, toolActivity: [expect.objectContaining({ name: "bash", state: approve ? "completed" : "cancelled",
        argument: "printf demo",
        ...(approve && { receipt: expect.stringContaining('"output":"demo [redacted]"') }) })],
    });
    expect(JSON.stringify(result)).not.toContain(secret);
    expect(JSON.stringify(result)).not.toContain(endpoint);
  } finally { domain.dispose(); }
});

it.each([claudeAccount,customClaude])("loads a read-only UI Skill in a reviewed native $auth workspace without a permission ticket",async connection=>{
  const {dev,ino}=await lstat(dir,{bigint:true});
  const {claudeNativeWorkspaceReview}=await import("../src/host/assistant/claude-native-acp-approval");
  const {claudeAcpToolNameKey}=await import("../src/host/assistant/private-stream");
  const ask:AgentTransport["ask"]=async(_profile,wire)=>{
    const native=wire.claudeNative!;
    const input={skill:"goga-desktop:goga-ui-processes"};
    const review=claudeNativeWorkspaceReview("session",dir,{sessionId:"session",
      toolCall:{toolCallId:"one",status:"pending",_meta:{[claudeAcpToolNameKey]:"Skill"},rawInput:input},
      options:[{kind:"allow_once",optionId:"once",name:"Approve"}]},native.workspace.plan,[]);
    expect(review?.permission).toBeDefined();
    const abort=AbortSignal.timeout(300);
    expect(await native.approve(review!.permission!,abort,"one")).toBe(true);
    return "Done.";
  };
  const domain=new AssistantDomain(dir,crypto,async()=>"owner",{
    ask,supportsClaudeCustomStockWorkspace:true,supportsClaudeStockWorkspace:true,probe:async()=>({available:true,message:"ok"}),
  },undefined,undefined,undefined,undefined,async()=>({path:dir,dev,ino}),undefined,
  {prepare:vi.fn(),execute:vi.fn()},undefined,undefined,undefined,{shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
  try {
    const profile=await domain.saveConnection(connection),chat=await domain.open("project",profile.id);
    for(const mode of [undefined,"plan"] as const) {
      const reply=await domain.send(chat.handle,chat.generation,{...input("Explain this screen"),operationMode:mode});
      expect(reply.messages.at(-1)?.text).toBe("Done.");
    }
  } finally {domain.dispose()}
});
it("keeps safe native file outcomes and qualified skill names after reopening, not documents or tool instructions", async () => {
  const scope = copy("native-activity");
  const { dev, ino } = await lstat(dir,{bigint:true});
  const ask:AgentTransport["ask"] = async(_profile,wire) => {
    const tool=wire.claudeNative!.tool;
    tool({toolCallId:"skill",name:"skill",state:"running"});
    tool({toolCallId:"skill",name:"skill",state:"completed",argument:"other-plugin:diagram-skill",result:"PRIVATE INSTRUCTIONS"});
    tool({toolCallId:"write",name:"file.edit",state:"running",argument:"diagram.html"});
    tool({toolCallId:"write",name:"file.edit",state:"failed",nativeFileTool:"Write",fileReason:"outside-workspace",result:"PRIVATE HTML /private/tmp/other/diagram.html"});
    tool({toolCallId:"edit",name:"file.edit",state:"failed",nativeFileTool:"Edit",fileReason:"invalid-input",result:"PRIVATE MISSING INPUT"});
    tool({toolCallId:"ok",name:"file.edit",state:"completed",argument:"docs/diagram.html",result:"PRIVATE WRITTEN HTML"});
    return "Done.";
  };
  const domain = new AssistantDomain(dir,crypto,async()=>"native-activity",{
    ask,supportsClaudeCustomStockWorkspace:true,supportsUserQuestions:true,probe:async()=>({available:true,message:"ok"}),
  },undefined,undefined,undefined,undefined,async()=>({path:dir,dev,ino}),undefined,
    {prepare:vi.fn(),execute:vi.fn()},undefined,undefined,undefined,{shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
  try {
    const profile=await domain.saveConnection(customClaude), chat=await domain.open(scope,profile.id);
    await domain.send(chat.handle,chat.generation,input("Check the file changes."));
    const rows=(await domain.open(scope,profile.id)).messages.at(-1)?.toolActivity ?? [];
    expect(rows).toHaveLength(4);
    expect(rows[0]).toMatchObject({name:"skill",argument:"other-plugin:diagram-skill",state:"completed"});
    expect(rows[0].receipt).toBeUndefined();
    expect(JSON.parse(rows[1].receipt!)).toEqual({operation:"file.edit",tool:"Write",path:"diagram.html",reason:"outside-workspace"});
    expect(JSON.parse(rows[2].receipt!)).toEqual({operation:"file.edit",tool:"Edit",reason:"invalid-input"});
    expect(JSON.parse(rows[3].receipt!)).toEqual({operation:"file.edit",path:"docs/diagram.html",completed:true});
    expect(JSON.stringify(rows)).not.toMatch(/PRIVATE|private\/tmp/);
  } finally {domain.dispose();}
});

it("persists a native job exit during final ownership verification, not the old running snapshot", async () => {
  const scope = copy("native-job-race");
  const { dev, ino } = await lstat(dir, { bigint: true });
  let resolveJob!: (r: {state:"failed";exitCode:number;output:string})=>void;
  const result = new Promise<{state:"failed";exitCode:number;output:string}>(r=>{resolveJob=r;});
  let reached!: ()=>void, release!: ()=>void;
  const atVerification = new Promise<void>(r=>{reached=r;});
  const resume = new Promise<void>(r=>{release=r;});
  let modelReturned=false, pauseOwner=false;
  const original=AssistantToolLedger.prototype.settleRunning;
  const finish=vi.spyOn(AssistantToolLedger.prototype,"settleRunning").mockImplementation(function(this:AssistantToolLedger,state) {
    original.call(this,state);
    if(modelReturned) pauseOwner=true;
  });
  const owner=async()=>{
    if(pauseOwner){pauseOwner=false;reached();await resume;}
    return "native-job-race";
  };
  const ask=vi.fn<AgentTransport["ask"]>(async(_profile,wire)=>{
    const native=wire.claudeNative!;
    native.tool({toolCallId:"job-call",name:"bash",state:"running",argument:"fixture"});
    native.backgroundTask!({id:"job",toolCallId:"job-call",result,stop:async()=>false});
    native.tool({toolCallId:"job-call",name:"bash",state:"completed"});
    modelReturned=true;
    return "Started.";
  });
  const domain=new AssistantDomain(dir,crypto,owner,{
    ask,supportsClaudeCustomStockWorkspace:true,supportsUserQuestions:true,probe:async()=>({available:true,message:"ok"}),
  },undefined,undefined,undefined,undefined,async()=>({path:dir,dev,ino}),undefined,
  {prepare:vi.fn(),execute:vi.fn()},undefined,undefined,undefined,{shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
  let send:Promise<AssistantChat>|undefined;
  try {
    const profile=await domain.saveConnection(customClaude),chat=await domain.open(scope,profile.id);
    send=domain.send(chat.handle,chat.generation,input("Start the fixture."));
    await Promise.race([atVerification,send.then(()=>{throw Error("No final ownership check");})]);
    const expected={state:"failed",exitCode:37,output:"fixture-result"} as const;
    resolveJob(expected);
    await vi.waitFor(async()=>expect(await domain.backgroundTasks(chat.handle,chat.generation)).toEqual([expect.objectContaining(expected)]));
    release();
    await send;
    const saved=await domain.open(scope,profile.id);
    expect(saved.messages.at(-1)?.toolActivity?.[0].background).toMatchObject(expected);
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {release();await send?.catch(()=>{});finish.mockRestore();domain.dispose();}
});

it("retains a native Bash failure without inventing its command or exit status", async () => {
  const scope = copy("native-failed-bash"), secret = "synthetic-diagnostic-marker";
  const { dev, ino } = await lstat(dir, { bigint: true });
  const ask: AgentTransport["ask"] = async (_profile, wire) => {
    const report = wire.claudeNative!.tool;
    report({ toolCallId: "before-input", name: "bash", state: "running" });
    report({ toolCallId: "before-input", name: "bash", state: "failed", result: "Invalid input " + secret });
    report({ toolCallId: "exit-only", name: "bash", state: "failed", exitCode: 17 });
    report({ toolCallId: "no-evidence", name: "bash", state: "failed" });
    return "Done.";
  };
  const domain = new AssistantDomain(dir, crypto, async () => "native-failed-bash", {
    ask, supportsClaudeCustomStockWorkspace: true, supportsUserQuestions: true,
    probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => ({path:dir, dev, ino}), undefined,
  { prepare: vi.fn(), execute: vi.fn() }, undefined, undefined, undefined, {
    shell: async () => ({ env:{}, secrets:[secret] }), demo: async () => undefined,
  });
  try {
    const connection = await domain.saveConnection(customClaude);
    const chat = await domain.open(scope, connection.id);
    await domain.send(chat.handle, chat.generation, input("Check the recorded result."));
    const saved = await domain.open(scope, connection.id);
    const rows = saved.messages.at(-1)?.toolActivity ?? [];
    expect(rows.map(r => [r.name,r.state])).toEqual(Array(3).fill(["bash","failed"]));
    const receipt = (i: number) => rows[i].receipt && JSON.parse(rows[i].receipt!);
    expect(receipt(0)).toEqual({operation:"bash", workingDirectory:dir, output:"Invalid input [redacted]"});
    expect(receipt(1)).toMatchObject({operation:"bash",workingDirectory:dir,exitCode:17});
    expect(receipt(1)).not.toHaveProperty("command");
    expect(receipt(2)).toBeUndefined();
    expect(JSON.stringify(rows)).not.toContain(secret);
  } finally { domain.dispose(); }
});

it("looks up the current show again on each message in the same Claude Custom topic", async () => {
  const scope = copy("native-demo-owner");
  const { dev, ino } = await lstat(dir, { bigint: true });
  const workdir = { path: dir, dev, ino };
  const started = { endpoint: "ws://127.0.0.1:30123/devtools/browser/" + "a".repeat(48),
    port: 30123, playwright: join(dir, "core.js"), node: "/test/node" };
  const demo = vi.fn<() => Promise<typeof started | { unavailable: "not-open" | "in-use" }>>()
    .mockResolvedValueOnce({ unavailable: "not-open" }).mockResolvedValueOnce(started).mockResolvedValueOnce({ unavailable: "in-use" });
  const nativeSession = { ownerKey: "a".repeat(64), sessionId: randomUUID() };
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, wire) => {
    wire.claudeSession!.stage(nativeSession);
    return "Done.";
  });
  const domain = new AssistantDomain(dir, crypto, async () => "native-demo-owner", {
    ask, supportsClaudeCustomDiagnostics: true, supportsClaudeCustomSessions: true,
    supportsClaudeCustomStockWorkspace: true, supportsUserQuestions: true,
    probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => workdir, undefined,
  { prepare: vi.fn(), execute: vi.fn() }, undefined, undefined, undefined, {
    shell: async () => ({ env: {}, secrets: [] }), demo,
  });
  try {
    const connection = await domain.saveConnection(customClaude);
    const chat = await domain.open(scope, connection.id);
    for (const text of ["First question", "Draw in the demonstration", "Another question"])
      await domain.send(chat.handle, chat.generation, input(text));
    const turns = ask.mock.calls.map(([, wire]) => wire);
    expect(demo.mock.calls).toEqual([[scope], [scope], [scope]]);
    expect(turns.map(t => t.claudeNative!.workspace.demo)).toEqual([undefined, started, undefined]);
    expect(turns.map(t => t.claudeNative!.workspace.demoUnavailable)).toEqual(["not-open", undefined, "in-use"]);
    expect(turns.map(t => t.claudeSession!.previous)).toEqual([undefined, nativeSession, nativeSession]);
  } finally { domain.dispose(); }
});

it("budgets and sends only model fields, without inspecting or changing opaque native state", async () => {
  const { packAssistantConversationContext } = await import("../src/shared/assistant-memory");
  const p = { ...input("Find the failure"), locale: "ru" as const,
    attachments: [{ kind: "note", title: "Attached", text: "Actual outcome" }] };
  const originals = [{ source: 1, role: "user" as const, text: "Keep this earlier decision." }];
  const secret = "test-private-host-setting";
  const native = Object.freeze({ dev: 90n, ino: 42n, env: Object.freeze({ VALUE: secret }),
    get permission() { throw Error("Host-only capabilities must not be read by the model packet"); } });
  const rich = Object.freeze({ ...p, protectedValues: [secret], runtimeState: native,
    attachments: [{ ...p.attachments[0], privateHostRecord: native }] });
  const expected = packAssistantConversationContext(originals, p, { contextWindowTokens: 2000 });
  const pack = () => packAssistantConversationContext(originals, rich, { contextWindowTokens: 2000 });
  const serialized = await encodeAssistantACPPrompt(rich, expected, new AbortController().signal, "Guide", pack);
  expect(JSON.parse(serialized)).toEqual({ sectionGuide: "Guide", language: "ru", intent: p.intent,
    question: p.question, attachments: p.attachments, conversation: expected });
  expect(pack()).toEqual(expected);
  expect(rich.runtimeState).toBe(native);
  expect(rich.runtimeState.ino).toBe(42n);
  expect(rich.runtimeState.env.VALUE).toBe(secret);
});

it("migrates a Claude Custom topic from broker to stock without replay and keeps its project separate", async () => {
  const project = "ordinary-project", topic = copy(project);
  const owner = async (s: ScopeRef | null) => typeof s === "string" ? s : s?.contextId ?? "app";
  const { dev, ino } = await lstat(dir, { bigint: true });
  const physical = { path: dir, dev, ino };
  const ask = vi.fn<AgentTransport["ask"]>();
  const openDomain = (stock: boolean) => new AssistantDomain(dir, crypto, owner, {
    ask, supportsClaudeCustomDiagnostics: true, supportsClaudeCustomSessions: true,
    supportsClaudeCustomStockWorkspace: stock, supportsClaudeNativeSessions: true, supportsUserQuestions: true,
    probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => physical, undefined,
  { prepare: vi.fn(), execute: vi.fn() }, undefined, undefined, undefined, {
    shell: async () => ({ env: {}, secrets: [] }), demo: async () => undefined,
  });
  const old = { ownerKey: "a".repeat(64), sessionId: randomUUID() };
  const current = { ownerKey: "b".repeat(64), sessionId: randomUUID() };
  let d = openDomain(false);
  try {
    const connection = await d.saveConnection(customClaude), before = await d.open(topic, connection.id);
    let conversationId: string | undefined;
    ask.mockImplementationOnce(async (_p, wire, _memory, _signal, tools) => {
      expect(wire.claudeNative).toBeUndefined();
      expect(tools).toBeDefined();
      conversationId = wire.claudeSession!.binding.conversationId;
      wire.claudeSession!.stage(old);
      return '{"answer":"Previous confirmed decision."}';
    });
    await d.send(before.handle, before.generation, input("Remember our decision."));
    d.dispose();
    d = openDomain(true);
    const migrated = await d.open(topic, connection.id);
    expect(migrated.messages.at(-1)?.text).toBe("Previous confirmed decision.");
    ask.mockImplementationOnce(async (_p, wire, memory, _signal, tools, cwd, question) => {
      expect(wire.claudeNative?.workspace.workdir).toEqual(physical);
      expect(cwd).toEqual(physical);
      expect(wire.claudeNativeWeb).toBeDefined();
      expect(wire.claudeSession?.binding.conversationId).toBe(conversationId);
      expect(wire.claudeSession?.previous).toBeUndefined();
      expect(tools).toBeUndefined();
      expect(question?.ask).toBeTypeOf("function");
      expect(JSON.stringify(memory.recent)).toContain("Previous confirmed decision.");
      wire.claudeSession!.stage(current);
      return "Now using stock tools.";
    });
    expect((await d.send(migrated.handle, migrated.generation, input("Continue."))).messages.at(-1)?.text)
      .toBe("Now using stock tools.");
    d.dispose();
    d = openDomain(true);
    const reopened = await d.open(topic, connection.id);
    ask.mockImplementationOnce(async (_p, wire, _memory, _signal, tools) => {
      expect(tools).toBeUndefined();
      expect(wire.claudeSession?.previous).toEqual(current);
      return "Same topic.";
    });
    await d.send(reopened.handle, reopened.generation, input("Continue this topic."));
    const main = await d.open(project, connection.id);
    expect(main.messages).toEqual([]);
    ask.mockImplementationOnce(async (_p, wire, _memory, _signal, tools, cwd) => {
      expect(tools).toBeUndefined();
      expect(cwd).toEqual(physical);
      expect(wire.claudeNative?.workspace.workdir).toEqual(physical);
      expect(wire.claudeSession?.previous).toBeUndefined();
      expect(wire.claudeSession?.binding.conversationId).not.toBe(conversationId);
      return "Independent project.";
    });
    await d.send(main.handle, main.generation, input("Use the primary project."));
    expect(ask).toHaveBeenCalledTimes(4);
  } finally { d.dispose(); }
});

it("reviews exact native Claude web input in Auto without overlapping a desktop question", async () => {
  const scope = copy("web-owner");
  const query = "synthetic public test query";
  const markedValue = "fixture-private-value-74e593";
  const detail = query + "\nAllowed domains: example.org";
  const request = new AbortController();
  let rejectedCompetingQuestion: boolean | undefined;
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _history, _signal, tools) => {
    const web = prompt.claudeNativeWeb!;
    expect(await web.approve("web_fetch", `https://example.org/\nExtract ${markedValue}`, request.signal)).toBe(false);
    web.started("fixture-call", "web_search", query);
    const approved = web.approve("web_search", detail, request.signal);
    // The simulated stock worker is waiting for ACP approval, not a new user turn.
    await vi.waitFor(async () => expect(await domain.permissions(chat.handle, chat.generation)).toHaveLength(1));
    rejectedCompetingQuestion = await tools!.call("ask_desktop_user", {
      prompt: "Competing question?", mode: "binary", options: [], allowCustom: true,
    }).then(() => false, () => true);
    expect(await approved).toBe(true);
    await expect(tools!.call("ask_desktop_user", {
      prompt: "Question while the approved call is still running?", mode: "binary", options: [], allowCustom: true,
    })).rejects.toThrow();
    request.abort();
    web.finished("fixture-call", "completed");
    return '{"answer":"Search returned."}';
  });
  const domain = new AssistantDomain(dir, crypto, async ref => JSON.stringify(ref), {
    ask, supportsClaudeCustomDiagnostics: true, supportsClaudeCustomSessions: true,
    probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => ({ path: dir, dev: 1n, ino: 2n }),
  undefined, { prepare: vi.fn(), execute: vi.fn() }, undefined, undefined, async () => [markedValue]);
  const profile = await domain.saveConnection(customClaude);
  const chat = await domain.open(scope, profile.id);
  try {
    const sent = domain.send(chat.handle, chat.generation, {
      ...input("Find an example."), operationMode: "auto",
    }, randomUUID());
    void sent.catch(() => {});
    // Let the mock issue its competing question before the user's decision.
    await vi.waitFor(() => expect(rejectedCompetingQuestion).toBeDefined());
    expect(rejectedCompetingQuestion).toBe(true);
    const card = await vi.waitFor(async () => {
      const rows = await domain.permissions(chat.handle, chat.generation);
      expect(rows).toHaveLength(1);
      return rows[0];
    });
    expect(card).toMatchObject({ label: "web_search", detail, mutates: false });
    expect(card.automatic).toBeUndefined();
    expect(await domain.permissions((await domain.open("other", profile.id)).handle, chat.generation)).toEqual([]);
    await domain.decide(chat.handle, chat.generation, card.id, true);
    expect((await sent).messages.at(-1)).toMatchObject({ text: "Search returned.", toolActivity: [
      { name: "web_search", state: "completed", argument: query },
    ] });
  } finally { request.abort(); domain.dispose(); }
});

it("restores native Claude web on a verified retry before dispatch, but not in the global chat", async () => {
  const { AssistantRequestNotSentError } = await import("../src/host/assistant/inference-error");
  const ask = vi.fn<AgentTransport["ask"]>()
    .mockRejectedValueOnce(new AssistantRequestNotSentError("Synthetic request was not sent"))
    .mockResolvedValue('{"answer":"The request finished."}');
  const domain = new AssistantDomain(dir, crypto, async ref => JSON.stringify(ref), {
    ask, supportsClaudeCustomDiagnostics: true, supportsClaudeCustomSessions: true,
    probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => ({ path: dir, dev: 1n, ino: 2n }),
  undefined, { prepare: vi.fn(), execute: vi.fn() });
  try {
    const profile = await domain.saveConnection(customClaude);
    const chat = await domain.open("web-owner", profile.id);
    const failed = await domain.send(chat.handle, chat.generation, input("Find an example."));
    expect(failed.retry).toBeDefined();
    const retried = await domain.retry(chat.handle, chat.generation, failed.retry!.id);
    expect(retried.messages.at(-1)?.text).toBe("The request finished.");
    expect(ask.mock.calls[1]?.[1].claudeNativeWeb?.approve).toBeTypeOf("function");
    const home = await domain.open(null, profile.id);
    await domain.send(home.handle, home.generation, input("A global question."));
    expect(ask.mock.calls[2]?.[1].claudeNativeWeb).toBeUndefined();
  } finally { domain.dispose(); }
});

it("stores only a completed Claude checkpoint and rebuilds visible history after failure without exposing session IDs", async () => {
  const completed = { ownerKey: "a".repeat(64), sessionId: randomUUID() };
  const completedDiagnosis = { ownerKey: completed.ownerKey, sessionId: randomUUID() };
  const interrupted = { ownerKey: completed.ownerKey, sessionId: randomUUID() };
  const errorRef = randomUUID();
  const attached = JSON.stringify({invocation:"readOverviewSchema",command:"goga schema",exitCode:1});
  const reader = vi.fn<FocusedDesktopDiagnostic>(async (_scope,_owner,ref) => ref === errorRef
    ? {text:attached,isCurrent:() => true} : undefined);
  const checked: unknown[] = [];
  const conversationIds: string[] = [];
  const newDomain = () => new AssistantDomain(dir, crypto, async () => "topic-owner", {
    supportsClaudeNativeSessions: true, supportsUserQuestions: true, supportsDesktopDiagnosticTools:true,
    probe: async () => ({ available: true, message: "ok" }),
    ask: async (_p, prompt, memory) => {
      expect(prompt.claudeSession).toBeDefined();
      checked.push(prompt.claudeSession!.previous);
      conversationIds.push(prompt.claudeSession!.binding.conversationId);
      if (prompt.question === "diagnose") {
        expect(prompt.attachments).toContainEqual({
          kind:"desktop-error",title:t("assistantErrors.diagnosisAttachment"),text:attached,
        });
        prompt.claudeSession!.stage(completedDiagnosis);
        return '{"answer":"Verified the saved failure without running schema."}';
      }
      if (prompt.question === "interrupted") {
        prompt.claudeSession!.stage(interrupted);
        throw Error("interrupted fixture");
      }
      if (prompt.question === "resumed") expect(JSON.stringify(memory.recent)).toContain("Visible Claude reply.");
      prompt.claudeSession!.stage(completed);
      return '{"answer":"Visible Claude reply."}';
    },
  }, undefined, undefined, undefined, undefined,
  async () => ({ path: dir, dev: 1n, ino: 2n }),
  undefined, { prepare: vi.fn(), execute: vi.fn() }, reader, async () => true);
  let domain = newDomain();
  const scope = copy("A");
  try {
    const profile = await domain.saveConnection(claudeAccount);
    const chat = await domain.open(scope, profile.id);
    const initial = await domain.send(chat.handle, chat.generation, input("first"));
    expect(initial.messages.at(-1)?.text).toBe("Visible Claude reply.");
    expect(JSON.stringify(initial)).not.toContain(completed.sessionId);
    const diagnosed = await domain.send(chat.handle, chat.generation, {...input("diagnose"),diagnosticRef:errorRef});
    expect(diagnosed.messages.at(-1)?.text).toBe("Verified the saved failure without running schema.");
    expect(conversationIds[1]).toBe(conversationIds[0]);
    expect(reader).toHaveBeenCalledOnce();
    expect(JSON.stringify(diagnosed)).not.toContain(completedDiagnosis.sessionId);
    await domain.send(chat.handle, chat.generation, input("interrupted")).catch(() => undefined);
    domain.dispose();
    domain = newDomain();
    const reopened = await domain.open(scope, profile.id);
    expect(JSON.stringify(reopened)).not.toContain(completed.sessionId);
    expect(JSON.stringify(reopened)).not.toContain(interrupted.sessionId);
    const resumed = await domain.send(reopened.handle, reopened.generation, input("resumed"));
    const cleared = await domain.clear(resumed.handle, resumed.generation);
    await domain.send(cleared.handle, cleared.generation, input("new conversation"));
    expect(checked).toEqual([undefined, completed, completedDiagnosis, undefined, undefined]);
  } finally { domain.dispose(); }
});

it("offers Claude search without a keyword, shows the exact query, and cannot send a rejected query", async () => {
  const query = "YAML anchors official documentation";
  const ask = vi.fn<AgentTransport["ask"]>(async (_p, prompt, _history, _signal, offered) => {
    const policy = assistantTransportTurnPolicy(prompt, offered, false);
    expect(policy.tools?.list.map(tool => tool.name)).toContain("web_search");
    expect(policy.tools?.claudeLiveActions).toBe(true);
    expect(policy.system).not.toContain("copied exactly");
    await expect(policy.tools!.call("web_fetch", { url: "https://docs.example.org/not-provided" })).rejects.toThrow();
    expect(await policy.tools!.call("web_search", { query })).toEqual({ error: "declined" });
    await expect(policy.tools!.call("web_search", { query })).rejects.toThrow();
    return '{"answer":"The query was declined."}';
  });
  const domain = new AssistantDomain(dir, crypto, async () => "topic-owner", {
    ask, supportsClaudeNativeSessions: true, supportsUserQuestions: true, probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => ({ path: dir, dev: 1n, ino: 2n }),
  undefined, { prepare: vi.fn(), execute: vi.fn() }, undefined, async () => true);
  try {
    const profile = await domain.saveConnection(claudeAccount);
    const chat = await domain.open(copy("A"), profile.id);
    const sent = domain.send(chat.handle, chat.generation, {
      ...input("What is the recommended way to reuse YAML?"), operationMode: "auto",
    }, randomUUID());
    void sent.catch(() => {});
    let permission: Awaited<ReturnType<AssistantDomain["permissions"]>>[number] | undefined;
    await vi.waitFor(async () => {
      [permission] = await domain.permissions(chat.handle, chat.generation);
      expect(permission).toMatchObject({ label: "web_search", detail: query, mutates: false });
      expect(permission?.automatic).toBeUndefined();
    });
    await domain.decide(chat.handle, chat.generation, permission!.id, false);
    expect((await sent).messages.at(-1)).toMatchObject({ text: "The query was declined.", toolActivity: [
      expect.objectContaining({ name: "web_search", state: "failed" }),
    ] });
    expect(ask).toHaveBeenCalledOnce();
  } finally { domain.dispose(); }
});

it.each(["permissions", "progress"] as const)(
  "keeps a Claude Custom turn and its pending approval after a transient owner error in %s",
  async (poll) => {
    const scope = copy("A");
    const command = "printf fixture";
    let ownerUnavailable = false;
    let modelSignal: AbortSignal | undefined;
    const execute = vi.fn<import("../src/host/assistant/deferred-actions").DeferredActionExecutor["execute"]>();
    const prepare: import("../src/host/assistant/deferred-actions").DeferredActionExecutor["prepare"] =
      async (_scope, wd, _input, _signal, verify) => {
        await verify();
        return { kind: "shell.exec", command, settingsVersion: "a".repeat(64), ownerFingerprint: "c".repeat(64),
          directory: { path: wd.path, dev: wd.dev.toString(), ino: wd.ino.toString() },
          permission: { label: "bash", detail: "Working directory: " + JSON.stringify(wd.path) + "\n\n" + command,
            mutates: true, bashPreview: "command" } };
      };
    const ask = vi.fn<AgentTransport["ask"]>(async (_p, _prompt, _history, signal, tools, _wd, _interaction, preview) => {
      modelSignal = signal;
      preview?.("The turn is still active.");
      expect(await tools!.call("bash", { command })).toMatchObject({ status: "declined" });
      return '{"answer":"The approval was declined in the same turn."}';
    });
    const domain = new AssistantDomain(dir, crypto, async (ref) => {
      if (ownerUnavailable && typeof ref !== "string" && ref?.projectId === "A")
        throw Error("Transient owner lookup failure");
      return JSON.stringify(ref);
    }, { ask, supportsClaudeCustomDiagnostics: true, probe: async () => ({ available: true, message: "ok" }) },
    undefined, undefined, undefined, undefined, async () => ({ path: dir, dev: 1n, ino: 2n }),
    undefined, { prepare, execute });
    try {
      const profile = await domain.saveConnection(customClaude);
      const chat = await domain.open(scope, profile.id);
      const token = randomUUID();
      const sent = domain.send(chat.handle, chat.generation, input("Inspect fixture."), token);
      void sent.catch(() => {});
      const [permission] = await vi.waitFor(async () => {
        const permissions = await domain.permissions(chat.handle, chat.generation);
        expect(permissions).toHaveLength(1);
        return permissions;
      });
      expect((await domain.open("B", profile.id)).messages).toEqual([]);
      const returned = await domain.open(scope, profile.id);
      expect(returned.handle).toBe(chat.handle);
      ownerUnavailable = true;
      if (poll === "permissions") expect(await domain.permissions(returned.handle, returned.generation)).toEqual([]);
      else expect(await domain.progress(returned.handle, returned.generation, token)).toBeNull();
      expect(modelSignal?.aborted).toBe(false);
      ownerUnavailable = false;
      expect(await domain.permissions(returned.handle, returned.generation)).toEqual([permission]);
      expect(await domain.progress(returned.handle, returned.generation, token)).toMatchObject({ text: "The turn is still active." });
      await domain.decide(returned.handle, returned.generation, permission.id, false);
      expect((await sent).messages.at(-1)?.text).toBe("The approval was declined in the same turn.");
      expect(execute).not.toHaveBeenCalled();
      expect(ask).toHaveBeenCalledOnce();
    } finally {
      ownerUnavailable = false;
      domain.dispose();
    }
  },
);

it.each([undefined, "plan"] as const)("keeps a Claude Bash result in the live turn and enforces the selected mode (%s)", async (operationMode) => {
  const command = "printf test";
  let modelTurns = 0;
  const prepare = vi.fn<import("../src/host/assistant/deferred-actions").DeferredActionExecutor["prepare"]>(
    async (_scope, wd, _input, _signal, verify, _finding, options) => {
      await verify();
      expect(options).toEqual(operationMode === "plan" ? { claudeShell: true, claudeShellReadOnly: true } : { claudeShell: true });
      return { kind: "shell.exec", command, settingsVersion: "a".repeat(64), ownerFingerprint: "c".repeat(64),
        directory: { path: wd.path, dev: wd.dev.toString(), ino: wd.ino.toString() },
        ...(operationMode === "plan" && { readOnly: true as const }),
        permission: { label: "bash", detail: "Working directory: " + JSON.stringify(wd.path) + "\n\n" + command,
          mutates: true, bashPreview: "command" } };
    });
  const execute = vi.fn<import("../src/host/assistant/deferred-actions").DeferredActionExecutor["execute"]>(
    async (_scope, _wd, action, _signal, verify) => {
      await verify();
      expect(action.kind === "shell.exec" && action.readOnly === true).toBe(operationMode === "plan");
      const value = { operation: "bash", command, workingDirectory: ".", stdout: "test", stderr: "", exitCode: 0 };
      return { value, receipt: JSON.stringify(value) };
    });
  const ask: AgentTransport["ask"] = async (_p, prompt, _history, _signal, tools) => {
    modelTurns++;
    const policy = assistantTransportTurnPolicy(prompt, tools, false);
    expect(policy.tools?.list.filter(tool => tool.name === "bash")).toHaveLength(1);
    const result = await policy.tools!.call("bash", { command });
    expect(result).toMatchObject({ stdout: "test", exitCode: 0 });
    return '{"answer":"Still in the same turn."}';
  };
  const domain = new AssistantDomain(dir, crypto, async () => "topic-owner", {
    ask, supportsClaudeNativeSessions: true, supportsUserQuestions: true, probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => ({ path: dir, dev: 1n, ino: 2n }),
  undefined, { prepare, execute }, undefined, async () => true);
  try {
    const profile = await domain.saveConnection(claudeAccount);
    const chat = await domain.open(copy("A"), profile.id);
    const token = randomUUID();
    const sent = domain.send(chat.handle, chat.generation, { ...input("Run the local check."), operationMode }, token);
    void sent.catch(() => {});
    let permission: Awaited<ReturnType<AssistantDomain["permissions"]>>[number] | undefined;
    await vi.waitFor(async () => {
      [permission] = await domain.permissions(chat.handle, chat.generation);
      expect(permission).toMatchObject({ label: "bash", mutates: operationMode !== "plan", bashPreview: "command" });
    });
    if (operationMode === "plan") {
      expect(await domain.setLiveAuto(chat.handle, chat.generation, token, true)).toBe(false);
      expect(await domain.permissions(chat.handle, chat.generation)).toEqual([permission]);
    }
    expect(execute).not.toHaveBeenCalled();
    await domain.decide(chat.handle, chat.generation, permission!.id, true);
    const result = await sent;
    expect(result.interaction).toBeUndefined();
    expect(result.messages.at(-1)).toMatchObject({ text: "Still in the same turn.", toolActivity: [
      expect.objectContaining({ name: "bash", state: "completed" }),
    ] });
    expect(modelTurns).toBe(1);
    expect(execute).toHaveBeenCalledOnce();
  } finally { domain.dispose(); }
});

it.each(["claude-account", "claude-custom"] as const)(
  "changes subsequent Claude approvals in the same turn and revokes a racing automatic decision (%s)",
  async (auth) => {
    const commands = ["printf first", "printf second", "printf third"];
    const execute = vi.fn<import("../src/host/assistant/deferred-actions").DeferredActionExecutor["execute"]>(
      async (_scope, _wd, action, _signal, verify) => {
        await verify();
        if (action.kind !== "shell.exec") throw Error("Expected a shell action");
        const value = { operation: "bash", command: action.command, workingDirectory: ".", stdout: "", stderr: "", exitCode: 0 };
        return { value, receipt: JSON.stringify(value) };
      },
    );
    const prepare = vi.fn<import("../src/host/assistant/deferred-actions").DeferredActionExecutor["prepare"]>(
      async (_scope, wd, payload, _signal, verify) => {
        await verify();
        if (!payload || typeof payload !== "object" || !("kind" in payload) || payload.kind !== "shell.exec" ||
            !("command" in payload) || typeof payload.command !== "string") throw Error("Expected a shell request");
        const { command } = payload;
        return { kind: "shell.exec", command, settingsVersion: "a".repeat(64), ownerFingerprint: "c".repeat(64),
          directory: { path: wd.path, dev: wd.dev.toString(), ino: wd.ino.toString() },
          permission: { label: "bash", detail: "Working directory: " + JSON.stringify(wd.path) + "\n\n" + command,
            mutates: true, bashPreview: "command" } };
      },
    );
    const ask = vi.fn<AgentTransport["ask"]>(async (_p, prompt, _history, _signal, tools) => {
      const available = assistantTransportTurnPolicy(prompt, tools, false).tools!;
      for (const command of commands) expect(await available.call("bash", { command })).toMatchObject({ exitCode: 0 });
      return '{"answer":"Completed the existing turn."}';
    });
    let holdDecisionOwner: (() => Promise<void>) | undefined;
    const owner = async (scope: ScopeRef | null) => {
      const pause = holdDecisionOwner;
      holdDecisionOwner = undefined;
      await pause?.();
      return JSON.stringify(scope);
    };
    const domain = new AssistantDomain(dir, crypto, owner, {
      ask, supportsClaudeNativeSessions: true, supportsClaudeCustomDiagnostics: true, supportsUserQuestions: true,
      probe: async () => ({ available: true, message: "ok" }),
    }, undefined, undefined, undefined, undefined, async () => ({ path: dir, dev: 1n, ino: 2n }),
    undefined, { prepare, execute }, undefined, async () => true);
    try {
      const profile = await domain.saveConnection(auth === "claude-account" ? claudeAccount : {
        ...base, agent: "claude", auth, endpoint: "https://models.example.org/anthropic",
      });
      const chat = await domain.open(copy("A"), profile.id);
      const other = await domain.open(copy("B"), profile.id);
      const { handle, generation } = chat;
      const token = randomUUID();
      const permissionFor = (command: string, inactiveId?: string) => vi.waitFor(async () => {
        const row = (await domain.permissions(handle, generation)).find(item =>
          item.label === "bash" && item.detail.endsWith("\n\n" + command) && item.id !== inactiveId);
        expect(row).toBeDefined();
        return row!;
      });
      const sent = domain.send(handle, generation, input("Run the checks"), token);
      void sent.catch(() => {});
      const manual = await permissionFor(commands[0]);
      expect(manual.automatic).toBeUndefined();
      expect(await domain.setLiveAuto(handle, generation + 1, token, true)).toBe(false);
      expect(await domain.setLiveAuto(handle, generation, randomUUID(), true)).toBe(false);
      expect(await domain.setLiveAuto(other.handle, other.generation, token, true)).toBe(false);
      expect(await domain.setLiveAuto(handle, generation, token, true)).toBe(true);
      expect(await domain.permissions(handle, generation)).toEqual([manual]);
      expect(execute).not.toHaveBeenCalled();
      await domain.decide(handle, generation, manual.id, true);

      const automatic = await permissionFor(commands[1]);
      expect(automatic.automatic).toBe(true);
      let decisionStarted!: () => void;
      let decisionMayContinue!: () => void;
      const committing = new Promise<void>(resolve => { decisionStarted = resolve; });
      const mayContinue = new Promise<void>(resolve => { decisionMayContinue = resolve; });
      holdDecisionOwner = () => {
        decisionStarted();
        return mayContinue;
      };
      const staleDecision = expect(domain.decide(handle, generation, automatic.id, true)).rejects.toThrow();
      await committing;
      try {
        expect(await domain.setLiveAuto(handle, generation, token, false)).toBe(true);
      } finally {
        decisionMayContinue();
      }
      await staleDecision;
      const downgraded = await permissionFor(commands[1], automatic.id);
      expect(downgraded.automatic).toBeUndefined();
      expect(execute).toHaveBeenCalledTimes(1);
      await domain.decide(handle, generation, downgraded.id, true);

      const third = await permissionFor(commands[2]);
      expect(third.automatic).toBeUndefined();
      await domain.decide(handle, generation, third.id, true);
      expect((await sent).messages.at(-1)?.text).toBe("Completed the existing turn.");
      expect(ask).toHaveBeenCalledOnce();
      expect(execute.mock.calls.map(([, , action]) => action.kind === "shell.exec" && action.command)).toEqual(commands);
      expect(await domain.setLiveAuto(handle, generation, token, true)).toBe(false);
    } finally { domain.dispose(); }
  },
);

it("can inspect, patch and verify in one Claude turn without repeating any approved action", async () => {
  const path = "fixture.sh", file = join(dir, path), command = "bash -n fixture.sh";
  const original = "if true; then\n", replacement = "if true; then :; fi\n";
  await writeFile(file, original);
  const { dev, ino } = await lstat(dir, { bigint: true });
  const workdir = { path: dir, dev, ino };
  const settingsVersion = "a".repeat(64);
  const replace = vi.fn(async (_scope, edited, wd, approve, _signal, verify) => {
    await verify();
    expect(wd).toEqual(workdir);
    expect(await readFile(join(wd.path, edited.path), "utf8")).toBe(original);
    expect(edited.edits).toEqual([{ oldText: original, newText: replacement }]);
    expect(await approve({ path: edited.path, detail: edited.preview })).toBe(true);
    await writeFile(file, replacement);
    return { path, replaced: true as const };
  });
  const service = {
    assistantOwner: async () => "topic-owner",
    assistantProjectShell: async (_scope: unknown, _owner: unknown, _wd: unknown,
      _signal: unknown, version?: (value: string) => void) => {
      version?.(settingsVersion);
      return { env: { PATH: "/usr/bin:/bin" }, secrets: [] };
    },
    assistantReplaceWorkspace: replace,
  } as unknown as Parameters<typeof createDeferredActionExecutor>[0];
  // The domain and action preparation are real; only the execution endpoints
  // are fixtures. Use the real prepared edit preview for the service stub.
  let editDetail = "";
  const executeBash = vi.fn(async () => {
    const saved = await readFile(file, "utf8");
    expect([original, replacement]).toContain(saved);
    return saved === original ? { stdout: "", stderr: "unexpected end of file", exitCode: 2 }
      : { stdout: "", stderr: "", exitCode: 0 };
  });
  const runner = createDeferredActionExecutor({
    ...service,
    assistantReplaceWorkspace: (scope, edited, wd, approve, signal, verify) =>
      replace(scope, { ...edited, preview: editDetail }, wd, approve, signal, verify),
  }, executeBash);
  const ask = vi.fn<AgentTransport["ask"]>(async (_p, prompt, _memory, _signal, offered) => {
    const tools = assistantTransportTurnPolicy(prompt, offered, false).tools!;
    expect(await tools.call("bash", { command })).toMatchObject({ exitCode: 2, stderr: "unexpected end of file" });
    expect(await tools.call("propose_action", { kind: "file.edit", path, edits: [
      { oldText: original, newText: replacement },
    ] })).toMatchObject({ operation: "workspace_replace", path, written: true });
    expect(await tools.call("bash", { command })).toMatchObject({ exitCode: 0 });
    return '{"answer":"The patched file passed the check."}';
  });
  const domain = new AssistantDomain(dir, crypto, async () => "topic-owner", {
    ask, supportsClaudeNativeSessions: true, supportsUserQuestions: true, probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => workdir, undefined, runner, undefined, async () => true);
  try {
    const profile = await domain.saveConnection(claudeAccount);
    const chat = await domain.open(copy("A"), profile.id);
    const result = domain.send(chat.handle, chat.generation, input("Check and repair fixture.sh."), randomUUID());
    void result.catch(() => {});
    const seen = new Set<string>();
    for (const expected of ["bash", "workspace_replace", "bash"]) {
      let permission: Awaited<ReturnType<AssistantDomain["permissions"]>>[number] | undefined;
      await vi.waitFor(async () => {
        permission = (await domain.permissions(chat.handle, chat.generation)).find(p => !seen.has(p.id));
        expect(permission?.label).toBe(expected);
      });
      seen.add(permission!.id);
      if (expected === "workspace_replace") editDetail = permission!.detail;
      await domain.decide(chat.handle, chat.generation, permission!.id, true);
    }
    expect((await result).messages.at(-1)).toMatchObject({
      text: "The patched file passed the check.",
      toolActivity: [
        { name: "bash", state: "failed" },
        { name: "workspace_replace", state: "completed" },
        { name: "bash", state: "completed" },
      ],
    });
    expect(await readFile(file,"utf8")).toBe(replacement);
    expect(ask).toHaveBeenCalledOnce();
    expect(replace).toHaveBeenCalledOnce();
    expect(executeBash).toHaveBeenCalledTimes(2);
  } finally { domain.dispose(); }
});

it("reviews a native Claude Bash command once and reports the verified outcome without replaying the Desktop failure", async () => {
  const selectedFailure = randomUUID();
  const command = '"$GD_GOGA_BIN" lint';
  const result = { operation: "bash", command, workingDirectory: ".", stdout: "goga 2.1\nexit=1\n",
    stderr: "invalid fixture schema\n", exitCode: 1 };
  const receipt = JSON.stringify(result);
  const readFailure = vi.fn<FocusedDesktopDiagnostic>(async (_scope, _owner, ref) => ref === selectedFailure ? {
    text: '{"invocation":"readOverviewSchema","command":"goga schema","exitCode":1}', isCurrent: () => true,
  } : undefined);
  const prepare = vi.fn<import("../src/host/assistant/deferred-actions").DeferredActionExecutor["prepare"]>(async (_scope, wd, request, _signal, verify) => {
    await verify();
    expect(request).toEqual({ kind: "shell.exec", command });
    return { kind: "shell.exec", command, settingsVersion: "a".repeat(64), ownerFingerprint: "c".repeat(64),
      directory: { path: wd.path, dev: wd.dev.toString(), ino: wd.ino.toString() },
      permission: { label: "bash", detail: "Working directory: " + JSON.stringify(dir) + "\n\n" + command,
        mutates: true, bashPreview: "command" } } as const;
  });
  const execute = vi.fn<import("../src/host/assistant/deferred-actions").DeferredActionExecutor["execute"]>(async (_scope, wd, action, _signal, verify) => {
    await verify();
    expect(wd.path).toBe(dir);
    expect(action).toMatchObject({ kind: "shell.exec", command });
    return { value: result, receipt };
  });
  const ask = vi.fn<AgentTransport["ask"]>(async (_p, prompt, memory, _signal, tools) => {
    const policy = assistantTransportTurnPolicy(prompt, tools, false);
    if (prompt.intent === "continuation.action-result") {
      expect(policy.tools).toBeUndefined();
      expect(prompt.question).toContain("invalid fixture schema");
      expect(memory).toEqual(emptyConversationContext);
      expect(prompt.question).not.toContain('"originalDesktopFailure":');
      expect(prompt.question).not.toContain(selectedFailure);
      return '{"answer":"The check exited 1."}';
    }
    expect(JSON.parse(prompt.attachments.find(a => a.kind === "desktop-error")!.text))
      .toMatchObject({invocation:"readOverviewSchema",command:"goga schema",exitCode:1});
    expect(policy.tools?.list.map(tool => tool.name)).not.toContain("read_desktop_diagnostics");
    expect(policy.tools?.list.filter(tool => tool.name === "bash")).toHaveLength(1);
    expect(policy.tools?.list.map(tool => tool.name)).not.toContain("bash_check");
    await expect(policy.tools!.call("bash", { command, cwd: "/elsewhere" })).rejects.toThrow();
    expect(await policy.tools!.call("bash", { command })).toMatchObject({ state: "waiting" });
    return '{"answer":"Waiting for approval."}';
  });
  const domain = new AssistantDomain(dir, crypto, async () => "topic-owner", {
    ask, supportsUserQuestions: true, supportsDesktopDiagnosticTools: true, probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => ({ path: dir, dev: 1n, ino: 2n }),
  undefined, { prepare, execute }, readFailure, async () => true);
  try {
    const profile = await domain.saveConnection(claudeAccount);
    let chat = await domain.open(copy("A"), profile.id);
    chat = await domain.send(chat.handle, chat.generation, {
      ...input("Investigate the failure. Verify the local command independently."), diagnosticRef: selectedFailure,
    });
    expect(chat.interaction).toMatchObject({ kind: "action", status: "waiting",
      permission: { label: "bash", bashPreview: "command" } });
    expect(execute).not.toHaveBeenCalled();
    const key = chat.interaction!.id;
    const decision = { kind: "action", allow: true } as const;
    chat = await domain.resolveInteraction(chat.handle, chat.generation, key, decision);
    expect(chat.messages.at(-1)?.toolActivity).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "bash", state: "failed", receipt }),
    ]));
    await domain.resolveInteraction(chat.handle, chat.generation, key, decision);
    readFailure.mockResolvedValueOnce(undefined);
    chat = await domain.continueInteraction(chat.handle, chat.generation, key);
    expect(chat.messages.at(-1)?.text).toBe("The check exited 1.");
    expect(chat.messages.at(-1)?.toolActivity?.find(tool => tool.name === "bash")?.receipt).toBe(receipt);
    expect(prepare).toHaveBeenCalledOnce();
    expect(execute).toHaveBeenCalledOnce();
    expect(readFailure).toHaveBeenCalledOnce();
  } finally { domain.dispose(); }
});

it.skipIf(process.platform !== "darwin")("reviews and runs a separate Claude Bash check in the selected topic, without replaying schema", async () => {
  const workspace = join(dir, "topic");
  const goga = join(workspace, "bin", "goga");
  const originalCount = vi.fn();
  await mkdir(join(workspace, "bin"), { recursive: true });
  await writeFile(join(dir, "original-only"), "outside the topic\n");
  await writeFile(goga, [
    "#!/bin/bash",
    'case "$1" in',
    '  --version) printf "fixture-goga 2.1\\n" ;;',
    '  schema) printf "unexpected original operation\\n" >> replays; exit 98 ;;',
    '  lint) printf "lint check\\n" >> executions; test ! -r ../original-only || exit 99',
    '          printf "invalid fixture schema\\n" >&2; exit 1 ;;',
    '  *) exit 7 ;;',
    "esac",
    "",
  ].join("\n"), { mode: 0o755 });
  const { dev, ino } = await lstat(workspace, { bigint: true });
  const workdir = { path: workspace, dev, ino };
  const service = {
    assistantOwner: async () => "fixture-topic",
    assistantProjectShell: async (_scope, _owner, _cwd, _signal, observe) => {
      observe?.("b".repeat(64));
      return { env: { PATH: join(workspace, "bin"), GD_GOGA_BIN: goga }, secrets: [] };
    },
    assistantPipelineInfo: originalCount,
  } satisfies Pick<Parameters<typeof createDeferredActionExecutor>[0],
    "assistantOwner" | "assistantProjectShell" | "assistantPipelineInfo">;
  const executor = createDeferredActionExecutor(service as unknown as Parameters<typeof createDeferredActionExecutor>[0]);
  const report = '{"invocation":"readOverviewSchema","command":"goga schema","exitCode":1}';
  const command = 'command -v goga; goga --version; "$GD_GOGA_BIN" lint; rc=$?; echo "exit=$rc"; exit "$rc"';
  const ask: AgentTransport["ask"] = async (_profile, prompt, _history, signal, offered) => {
    const policy = assistantTransportTurnPolicy(prompt, offered, false);
    if (prompt.intent === "continuation.action-result") {
      expect(policy.tools).toBeUndefined();
      expect(prompt.question).toContain("invalid fixture schema");
      return '{"answer":"The command failed with exit code 1."}';
    }
    const server = await createToolServer(policy.tools!, signal);
    const request = async (id: number, method: string, params: object) => (await fetch(server.mcp.url, {
      method: "POST", headers: Object.fromEntries(server.mcp.headers.map(({ name, value }) => [name, value])),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    })).json();
    try {
      await request(1, "initialize", {});
      const { result } = await request(2, "tools/list", {});
      const names = result.tools.map(({ name }: { name: string }) => name);
      expect(names).toContain("bash");
      expect(names).not.toContain("read_desktop_diagnostics");
      expect(prompt.attachments.find(a=>a.kind === "desktop-error")?.text).toBe(report);
      const call = await request(3, "tools/call", { name: "bash", arguments: { command } });
      expect(call.result.isError).toBeUndefined();
      expect(JSON.parse(call.result.content[0].text).state).toBe("waiting");
      return '{"answer":"Waiting for approval."}';
    } finally {
      await server.close();
    }
  };
  const domain = new AssistantDomain(dir, crypto, async () => "fixture-topic", {
    ask, supportsUserQuestions: true, supportsDesktopDiagnosticTools: true, probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => workdir,
  undefined, executor, async () => ({ text: report, isCurrent: () => true }), async () => true);
  try {
    const profile = await domain.saveConnection(claudeAccount);
    let chat = await domain.open(copy("A"), profile.id);
    chat = await domain.send(chat.handle, chat.generation, {
      ...input("Investigate this specific overview failure."), diagnosticRef: randomUUID(),
    });
    const approval = chat.interaction!.id;
    await expect(readFile(join(workspace, "executions"))).rejects.toMatchObject({ code: "ENOENT" });
    expect(chat.interaction).toMatchObject({status: "waiting", permission: {label: "bash", bashPreview: "command"}});
    const decision = { kind: "action", allow: true } as const;
    chat = await domain.resolveInteraction(chat.handle, chat.generation, approval, decision);
    const actual = chat.messages.at(-1)?.toolActivity?.find(tool => tool.name === "bash");
    expect(actual?.state).toBe("failed");
    expect(JSON.parse(actual!.receipt!)).toMatchObject({
      command, exitCode: 1, stdout: expect.stringContaining("fixture-goga 2.1\nexit=1\n"),
      stderr: "invalid fixture schema\n",
    });
    await domain.resolveInteraction(chat.handle, chat.generation, approval, decision);
    await domain.continueInteraction(chat.handle, chat.generation, approval);
    expect(await readFile(join(workspace, "executions"), "utf8")).toBe("lint check\n");
    await expect(readFile(join(workspace, "replays"))).rejects.toMatchObject({code:"ENOENT"});
    expect(originalCount).not.toHaveBeenCalled();
  } finally { domain.dispose(); }
});

it("lists and persists only models advertised for the selected native Claude account", async () => {
  const primary = LEGACY_CLAUDE_ACCOUNT_ID;
  const secondary = randomUUID();
  const primaryModel = { id: "sonnet", name: "Claude Sonnet" };
  const secondaryModel = { id: "opus[1m]", name: "Claude Opus (1M)" };
  const invalidModel = { id: "not a model", name: "Discard malformed model" };
  const catalog = vi.fn(async (accountId: string, _signal: AbortSignal) =>
    accountId === primary
      ? [primaryModel, invalidModel, { id: "default", name: "Default" }]
      : [secondaryModel]);
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"fixture reply"}');
  const make = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask,
    probe: async () => ({ available: true, message: "ok" }),
    listClaudeNativeModels: catalog,
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  async (accountId) => accountId === primary || accountId === secondary);
  const domain = make();
  let savedId: string;
  try {
    await expect(domain.listClaudeNativeModels(primary)).resolves.toEqual([primaryModel]);
    await expect(domain.listClaudeNativeModels(secondary)).resolves.toEqual([secondaryModel]);
    await expect(domain.listClaudeNativeModels(randomUUID())).rejects.toThrow();
    expect(catalog).toHaveBeenCalledTimes(2);
    await expect(domain.saveConnection({ ...claudeAccount, model: secondaryModel.id })).rejects.toThrow();
    expect(catalog.mock.calls.at(-1)?.[0]).toBe(primary);
    const saved = await domain.saveConnection({
      ...claudeAccount, claudeNativeAccountId: secondary, model: secondaryModel.id,
    });
    expect(saved).toMatchObject({ claudeNativeAccountId: secondary, model: secondaryModel.id });
    savedId = saved.id;
    const modelRequests = catalog.mock.calls.length;
    await expect(domain.saveConnection(claudeAccount)).resolves.toMatchObject({ model: "" });
    expect(catalog).toHaveBeenCalledTimes(modelRequests);
  } finally { domain.dispose(); }
  const reopened = make();
  try {
    const chat = await reopened.open(null, savedId!);
    await reopened.send(chat.handle, chat.generation, input("Use the saved model"));
    expect(ask.mock.calls.at(-1)?.[0]).toMatchObject({
      claudeNativeAccountId: secondary, model: secondaryModel.id,
    });
  } finally { reopened.dispose(); }
});

it("edits a saved Claude model and effort offline without bypassing account or selection checks", async () => {
  const registered = vi.fn(async () => true);
  const catalog = vi.fn(async () => [{ id: "sonnet", name: "Sonnet", efforts: ["low", "high"] as const }]);
  const mount = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask: vi.fn<AgentTransport["ask"]>(), probe: async () => ({ available: true, message: "ok" }),
    listClaudeNativeModels: catalog,
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, registered);
  let domain = mount();
  try {
    const selection = { ...claudeAccount, model: "sonnet", claudeEffort: "high" as const };
    const { id } = await domain.saveConnection(selection);
    domain.dispose();
    domain = mount();
    catalog.mockClear().mockRejectedValue(Error("offline"));
    const edit = { ...selection, id, name: "Renamed", skillExclusions: { [randomUUID()]: ["excluded"] } };
    await expect(domain.saveConnection(edit)).resolves.toMatchObject(edit);
    expect(catalog).not.toHaveBeenCalled();
    for (const change of [{ claudeNativeAccountId: randomUUID() }, { model: "opus" }, { claudeEffort: "low" }])
      await expect(domain.saveConnection({ ...edit, ...change })).rejects.toThrow();
    expect(catalog).toHaveBeenCalledTimes(3);
    registered.mockResolvedValue(false);
    await expect(domain.saveConnection(edit)).rejects.toThrow(t("assistantHost.changed"));
    expect(await domain.listConnections()).toMatchObject([edit]);
  } finally { domain.dispose(); }
});

it("coalesces native Claude model lookups and rejects late models and saves when their account is retired", async () => {
  const primary = LEGACY_CLAUDE_ACCOUNT_ID;
  const secondary = randomUUID();
  const model = { id: "sonnet", name: "Claude Sonnet" };
  type Lookup = { signal: AbortSignal; reply: (rows: (typeof model)[]) => void };
  const started = new Map<string, Lookup>();
  // A deliberately noncooperative transport still must not leak stale results.
  const catalog = vi.fn((accountId: string, signal: AbortSignal) =>
    new Promise<(typeof model)[]>(reply => { started.set(accountId, { signal, reply }); }));
  const domain = new AssistantDomain(dir, crypto, async () => "general", {
    ask: async () => '{"answer":"fixture reply"}',
    probe: async () => ({ available: true, message: "ok" }),
    listClaudeNativeModels: catalog,
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  async (accountId) => accountId === primary || accountId === secondary);
  try {
    const unaffected = domain.listClaudeNativeModels(primary);
    void unaffected.catch(() => {});
    const save = domain.saveConnection({ ...claudeAccount, claudeNativeAccountId: secondary, model: model.id });
    void save.catch(() => {});
    await vi.waitFor(() => expect(started.has(secondary)).toBe(true));
    const duplicate = domain.listClaudeNativeModels(secondary);
    void duplicate.catch(() => {});
    expect(catalog).toHaveBeenCalledTimes(2);
    await domain.retireClaudeNativeAccount(secondary);
    expect(started.get(secondary)?.signal.aborted).toBe(true);
    expect(started.get(primary)?.signal.aborted).toBe(false);
    started.get(secondary)?.reply([model]);
    await expect(save).rejects.toThrow();
    await expect(duplicate).rejects.toThrow();
    started.get(primary)?.reply([model]);
    await expect(unaffected).resolves.toEqual([model]);
    expect(await domain.listConnections()).toEqual([]);
  } finally {
    for (const request of started.values()) request.reply([model]);
    domain.dispose();
  }
});

it("keeps simultaneous effort lookups isolated by model even within one account", async () => {
  const account = LEGACY_CLAUDE_ACCOUNT_ID;
  const rows = {
    sonnet: [{id:"sonnet", name:"Sonnet", efforts:["low", "high"] as const}],
    haiku: [{id:"haiku", name:"Haiku", efforts:[] as const}],
  };
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const catalog = vi.fn(async (_id:string, _signal:AbortSignal, model?:string) => {
    await gate;
    return rows[model as keyof typeof rows] ?? [];
  });
  const domain = new AssistantDomain(dir, crypto, async () => "general", {
    ask: async () => '{"answer":"ok"}', probe: async () => ({available:true, message:"ok"}), listClaudeNativeModels:catalog,
  });
  try {
    const results = Promise.all(["sonnet", "haiku", "sonnet"].map(model => domain.listClaudeNativeModels(account,model)));
    release();
    expect(await results).toEqual([rows.sonnet, rows.haiku, rows.sonnet]);
    expect(catalog).toHaveBeenCalledTimes(2);
  } finally { release(); domain.dispose(); }
});

it("bounds parallel native Claude model discovery and cancels it on dispose", async () => {
  const accounts: string[] = Array.from({ length: 5 }, () => randomUUID());
  const catalog = vi.fn((_accountId: string, signal: AbortSignal) =>
    new Promise<never>((_reply, reject) => {
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
    }));
  const domain = new AssistantDomain(dir, crypto, async () => "general", {
    ask: async () => '{"answer":"fixture reply"}',
    probe: async () => ({ available: true, message: "ok" }),
    listClaudeNativeModels: catalog,
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined,
  async (accountId) => accounts.includes(accountId));
  const pending = accounts.slice(0, 4).map((account) => domain.listClaudeNativeModels(account));
  const finish = Promise.allSettled(pending);
  try {
    await vi.waitFor(() => expect(catalog).toHaveBeenCalledTimes(4));
    await expect(domain.listClaudeNativeModels(accounts[4])).rejects.toThrow();
    expect(catalog).toHaveBeenCalledTimes(4);
  } finally {
    domain.dispose();
    expect((await finish).every((entry) => entry.status === "rejected")).toBe(true);
    expect(catalog.mock.calls.every(([, signal]) => signal.aborted)).toBe(true);
  }
});

it("restores the legacy Claude identity and only retires chats and checks for the selected account", async () => {
  const legacyConnectionId = randomUUID();
  const legacyIdentity = randomUUID();
  const secondAccountId = randomUUID();
  const { claudeNativeAccountId: _missingLegacyReference, ...legacyFields } = claudeAccount;
  const legacy = { ...legacyFields, id: legacyConnectionId, identity: legacyIdentity, env: {}, envKeys: [] };
  const home = join(dir, ".goga", "desktop");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "assistant-connections.json"), JSON.stringify({
    version: 1, sealed: crypto.seal(JSON.stringify([legacy])),
  }), { mode: 0o600 });

  const verify = vi.fn(async (accountId: string) =>
    accountId === LEGACY_CLAUDE_ACCOUNT_ID || accountId === secondAccountId);
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"fixture reply"}');
  const probe = vi.fn<AgentTransport["probe"]>(
    async () => ({ available: true, message: "ok" }),
  );
  const make = () => new AssistantDomain(dir, crypto, async () => "general", { ask, probe },
    undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, verify);
  const first = make();
  let secondConnectionId!: string;
  try {
    const previous = await first.open(null, legacy.id);
    await first.send(previous.handle, previous.generation, input("legacy history"));
    expect(ask.mock.calls.at(-1)?.[0].claudeNativeAccountId).toBe(LEGACY_CLAUDE_ACCOUNT_ID);
    await expect(first.saveConnection({ ...claudeAccount, claudeNativeAccountId: randomUUID() })).rejects.toThrow();
    await expect(first.saveConnection(legacyFields)).rejects.toThrow();
    const second = await first.saveConnection({
      ...claudeAccount, name: "Second", claudeNativeAccountId: secondAccountId,
    });
    secondConnectionId = second.id;
    const secondChat = await first.open(null, secondConnectionId);
    await first.send(secondChat.handle, secondChat.generation, input("second history"));
    expect(ask.mock.calls.at(-1)?.[0].claudeNativeAccountId).toBe(secondAccountId);
  } finally { first.dispose(); }

  const reopened = make();
  let remainingCheck: Promise<unknown> | undefined;
  let finishRemainingCheck: (() => void) | undefined;
  try {
    expect(await reopened.listConnections()).toEqual([
      expect.objectContaining({ id: legacy.id, claudeNativeAccountId: LEGACY_CLAUDE_ACCOUNT_ID }),
      expect.objectContaining({ id: secondConnectionId, claudeNativeAccountId: secondAccountId }),
    ]);
    const legacyChat = await reopened.open(null, legacy.id);
    const secondChat = await reopened.open(null, secondConnectionId);
    expect(legacyChat.messages[0]?.text).toBe("legacy history");
    expect(secondChat.messages[0]?.text).toBe("second history");
    // Saving the newly explicit legacy ID must not archive or fork its transcript.
    await reopened.saveConnection({ ...claudeAccount, id: legacy.id });
    expect((await reopened.open(null, legacy.id)).handle).toBe(legacyChat.handle);

    let didStart!: () => void;
    const started = new Promise<void>((resolve) => { didStart = resolve; });
    probe.mockImplementationOnce(async (_profile, signal) => new Promise((resolve, reject) => {
      finishRemainingCheck = () => resolve({ available: true, message: "ok" });
      signal.addEventListener("abort", () => reject(signal.reason), { once: true });
      didStart();
    }));
    remainingCheck = reopened.checkConnection(legacy.id);
    void remainingCheck.catch(() => {});
    await started;
    await reopened.retireClaudeNativeAccount(secondAccountId);
    expect(probe.mock.calls.at(-1)?.[1].aborted).toBe(false);
    finishRemainingCheck?.();
    await expect(remainingCheck).resolves.toMatchObject({ available: true });
    await expect(reopened.send(secondChat.handle, secondChat.generation, input("stale second chat"))).rejects.toThrow();
    expect((await reopened.open(null, secondConnectionId)).messages).toEqual([]);
    expect((await reopened.open(null, legacy.id)).handle).toBe(legacyChat.handle);
    const archives = await reopened.archives(null);
    expect(archives.map((entry) => entry.label)).toEqual(["Second"]);

    await reopened.saveConnection({ ...claudeAccount, id: legacy.id, claudeNativeAccountId: secondAccountId });
    await expect(reopened.send(legacyChat.handle, legacyChat.generation, input("stale credential target"))).rejects.toThrow();
    const switched = await reopened.open(null, legacy.id);
    expect(switched.messages).toEqual([]);
    await reopened.send(switched.handle, switched.generation, input("new credential target"));
    expect(ask.mock.calls.at(-1)?.[0].claudeNativeAccountId).toBe(secondAccountId);
    expect(ask.mock.calls.at(-1)?.[2]).toEqual(emptyConversationContext);
  } finally {
    finishRemainingCheck?.();
    reopened.dispose();
    await remainingCheck?.catch(() => {});
  }
});
it("qualifies a Claude Code account without a configured endpoint, model, or credential", () => {
  expect(connectionFields(claudeAccount)).toEqual(claudeAccount);
  expect(connectionFields({ ...claudeAccount, model: "sonnet" }).model).toBe("sonnet");
  const invalid = [
    { agent: "codex" },
    { endpoint: customClaude.endpoint },
    { model: "a".repeat(129) },
    { lifetime: "session" },
    { reasoningEffort: "low" },
    { claudeCustomAuth: "bearer" },
    { chatGPTAccountId: randomUUID() },
    { env: { ANTHROPIC_API_KEY: "fixture-key" } },
    { envPatch: { ANTHROPIC_AUTH_TOKEN: "fixture-token" } },
    { envPatch: { TEAM: null } },
    { env: { ANTHROPIC_BASE_URL: "https://should-not-travel.example" } },
  ];
  for (const changes of invalid) expect(() =>
    connectionFields({ ...claudeAccount, ...changes } as AssistantConnectionInput),
  ).toThrow();
  expect(() => connectionFields({ ...customClaude, claudeNativeAccountId: randomUUID() })).toThrow();
});

it.each(["claude-account", "claude-custom"] as const)("round-trips an optional Claude effort and restores the native default: %s", async (auth) => {
  const selected = auth === "claude-account" ? "sonnet" : "claude-opus-4-6";
  const spec = { ...(auth === "claude-account" ? claudeAccount : customClaude), model: selected };
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"ok"}');
  const registered = async () => true;
  const catalog = vi.fn(async (_id: string, _signal: AbortSignal, model?: string) => [
    { id: selected, name: "Selected", ...(model === selected && {efforts: ["low", "high"] as const}) },
  ]);
  const mount = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask, listClaudeNativeModels: catalog, probe: async () => ({available: true, message: "ok"}),
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, registered);
  let app = mount();
  try {
    const saved = await app.saveConnection({...spec, claudeEffort: "high"});
    expect(saved.claudeEffort).toBe("high");
    app.dispose(); app = mount();
    expect((await app.listConnections())[0].claudeEffort).toBe("high");
    const chat = await app.open(null, saved.id);
    await app.send(chat.handle, chat.generation, input("fixture"));
    expect(ask.mock.calls.at(-1)?.[0].claudeEffort).toBe("high");
    if (auth === "claude-account") {
      // Only levels advertised for this account and this model can be saved.
      await expect(app.saveConnection({...spec, id: saved.id, claudeEffort: "medium"})).rejects.toThrow();
    }
    const edited = await app.saveConnection({...spec, id: saved.id});
    expect(edited).not.toHaveProperty("claudeEffort");
    expect((await app.listConnections())[0]).not.toHaveProperty("claudeEffort");
  } finally { app.dispose(); }
});

it("accepts a manual level on arbitrary custom models without metadata but not on other connection types", () => {
  for (const model of ["team/example[1m]", "glm-5.3", "my-proxy-model"]) {
    expect(connectionFields({...customClaude, model, claudeEffort:"xhigh"}).claudeEffort).toBe("xhigh");
  }
  for (const profile of [claudeAccount, customCodex, base]) {
    expect(() => connectionFields({...profile, claudeEffort:"high"})).toThrow();
  }
});

it("round-trips a verbatim custom effort offline, forwards it and clears it without changing credentials", async () => {
  const spec = { ...customClaude, model:"glm-5.3[1m]" };
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"ok"}');
  const mount = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask, probe: async () => ({available:true, message:"ok"}),
  });
  let app = mount();
  try {
    const original = await app.saveConnection({...spec, envPatch:{ANTHROPIC_API_KEY:"test-only-key"}, claudeEffort:"Deep.v2_Custom-1"});
    app.dispose(); app = mount();
    expect(await app.listConnections()).toEqual([expect.objectContaining({id:original.id, claudeEffort:"Deep.v2_Custom-1"})]);
    const chat = await app.open(null, original.id);
    await app.send(chat.handle, chat.generation, input("fixture"));
    expect(ask.mock.calls.at(-1)?.[0].claudeEffort).toBe("Deep.v2_Custom-1");
    const cleared = await app.saveConnection({...spec, id:original.id, claudeEffort:""});
    expect(cleared).not.toHaveProperty("claudeEffort");
    expect(cleared.envKeys).toContain("ANTHROPIC_API_KEY");
    app.dispose(); app = mount();
    expect((await app.listConnections())[0]).not.toHaveProperty("claudeEffort");
  } finally { app.dispose(); }
});

it("rejects malformed custom efforts and does not widen account or other agents' contracts", () => {
  for (const level of ["x".repeat(65), "space separated", "high\n", "-flag", "tainted\u0000"])
    expect(() => connectionFields({...customClaude, claudeEffort:level})).toThrow();
  for (const profile of [{...claudeAccount, model:"sonnet"}, customCodex, base])
    for (const claudeEffort of ["Deep.v2_Custom-1", ""])
      expect(() => connectionFields({...profile, claudeEffort})).toThrow();
});

it("only allows one final [1m] modifier on a valid custom Claude model ID", () => {
  const model = "glm-5.3[1m]";
  expect(connectionFields({ ...customClaude, model }).model).toBe(model);
  for (const invalid of ["[1m]", "glm[1m]x", "glm[1m][1m]", "glm[2m]", "glm [1m]", "g".repeat(125) + "[1m]"]) {
    expect(() => connectionFields({ ...customClaude, model: invalid })).toThrow();
  }
  for (const connection of [customCodex, base, { ...customClaude, auth: undefined, endpoint: "https://api.anthropic.com/v1" }]) {
    expect(() => connectionFields({ ...connection, model })).toThrow();
  }
});

it("reopens a custom Claude [1m] connection without replacing or exposing its saved key", async () => {
  const model = "glm-5.3[1m]", token = "test-only-bearer";
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"fixture-ok"}');
  const mount = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask, probe: async () => ({ available: true, message: "ok" }),
  });
  const spec = { ...customClaude, endpoint: "https://glm-fixture.example.org/api/anthropic/v1", claudeCustomAuth: "bearer" as const };
  let app = mount();
  try {
    const saved = await app.saveConnection({ ...spec, envPatch: { ANTHROPIC_API_KEY: token } });
    await app.saveConnection({ ...spec, id: saved.id, name: "Updated", model });
    app.dispose();
    app = mount();
    const [visible] = await app.listConnections();
    expect(visible).toMatchObject({ id: saved.id, model, claudeCustomAuth: "bearer", envKeys: ["ANTHROPIC_API_KEY"] });
    expect(JSON.stringify(visible)).not.toContain(token);
    const chat = await app.open(null, saved.id);
    const reply = await app.send(chat.handle, chat.generation, input("test connection"));
    expect(reply.messages.at(-1)?.text).toBe("fixture-ok");
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0]?.[0]).toMatchObject({ model, env: { ANTHROPIC_API_KEY: token } });
  } finally {
    app.dispose();
  }
});

it("restores a native Claude account preset without carrying previous server credentials or changing a separate Z.AI preset", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"ok"}');
  const make = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask, probe: async () => ({ available: true, message: "ok" }),
  });
  const first = make();
  let accountId: string;
  let separateId: string;
  try {
    const previous = await first.saveConnection({
      ...customClaude, claudeCustomAuth: "bearer", env: {
        ANTHROPIC_API_KEY: "old-preset-key", CUSTOM_TOKEN: "old-preset-token",
        TEAM: "old-team",
      },
    });
    const separate = await first.saveConnection({
      ...customClaude, endpoint: "https://z-ai-fixture.example.net/api/anthropic",
      claudeCustomAuth: "bearer", env: { ANTHROPIC_API_KEY: "z-ai-fixture-key" },
    });
    separateId = separate.id;
    const old = await first.open(null, previous.id);
    await first.send(old.handle, old.generation, input("previous server history"));
    const account = await first.saveConnection({ ...claudeAccount, id: previous.id });
    accountId = account.id;
    expect(account).toMatchObject({ ...claudeAccount, envKeys: [] });
    expect(account.claudeCustomAuth).toBeUndefined();
    await expect(first.send(old.handle, old.generation, input("stale"))).rejects.toThrow();
  } finally { first.dispose(); }

  const reopened = make();
  try {
    expect(await reopened.listConnections()).toEqual([
      expect.objectContaining({ ...claudeAccount, id: accountId, envKeys: [] }),
      expect.objectContaining({ id: separateId, auth: "claude-custom",
        claudeCustomAuth: "bearer", envKeys: ["ANTHROPIC_API_KEY"] }),
    ]);
    const fresh = await reopened.open(null, accountId);
    expect(fresh.messages).toEqual([]);
    await reopened.send(fresh.handle, fresh.generation, input("native account mode"));
    expect(ask.mock.calls.at(-1)?.[0]).toMatchObject({ ...claudeAccount, env: {} });
    const custom = await reopened.open(null, separateId);
    await reopened.send(custom.handle, custom.generation, input("separate server"));
    expect(ask.mock.calls.at(-1)?.[0].env).toEqual({ ANTHROPIC_API_KEY: "z-ai-fixture-key" });
  } finally { reopened.dispose(); }
});

it("retires active native Claude chats before an account change without altering Z.AI chats", async () => {
  let didStart!: () => void;
  const started = new Promise<void>(resolve => { didStart = resolve; });
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _memory, signal) => {
    if (prompt.question === "wait for sign-out") return new Promise((_resolve, reject) => {
      signal.addEventListener("abort", () => reject(Error("retired fixture")), { once: true });
      didStart();
    });
    return '{"answer":"ok"}';
  });
  const make = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask, probe: async () => ({ available: true, message: "ok" }),
  });
  const first = make();
  let accountId: string;
  let customId: string;
  try {
    accountId = (await first.saveConnection(claudeAccount)).id;
    customId = (await first.saveConnection({ ...customClaude, claudeCustomAuth: "bearer",
      env: { ANTHROPIC_API_KEY: "keep-z-ai-fixture" } })).id;
    const native = await first.open(null, accountId);
    const custom = await first.open(null, customId);
    await first.send(native.handle, native.generation, input("previous subscription history"));
    await first.send(custom.handle, custom.generation, input("Z.AI history"));
    const pending = first.send(native.handle, native.generation, input("wait for sign-out"));
    void pending.catch(() => {});
    await started;
    await first.retireClaudeNativeAccount();
    await expect(pending).rejects.toThrow();
    expect(ask.mock.calls.at(-1)?.[3].aborted).toBe(true);
    await expect(first.send(native.handle, native.generation, input("stale"))).rejects.toThrow();
    expect((await first.open(null, customId)).handle).toBe(custom.handle);
  } finally { first.dispose(); }

  const reopened = make();
  try {
    const native = await reopened.open(null, accountId);
    expect(native.messages).toEqual([]);
    await reopened.send(native.handle, native.generation, input("new subscription"));
    expect(ask.mock.calls.at(-1)?.[2]).toEqual(emptyConversationContext);
    const custom = await reopened.open(null, customId);
    expect(custom.messages[0]?.text).toBe("Z.AI history");
    expect((await reopened.listConnections()).find(p => p.id === customId)).toMatchObject({
      auth: "claude-custom", claudeCustomAuth: "bearer", envKeys: ["ANTHROPIC_API_KEY"],
    });
  } finally { reopened.dispose(); }
});

it("accepts only explicit Claude HTTPS custom connections with Anthropic credentials", () => {
  expect(connectionFields(customClaude)).toMatchObject({
    auth: "claude-custom",
    endpoint: "https://models.example.org/team/v1",
    model: "team/claude",
  });
  expect(connectionFields({
    ...customClaude,
    env: { ANTHROPIC_API_KEY: "fixture-model-key" },
  }).env).toEqual({ ANTHROPIC_API_KEY: "fixture-model-key" });
  const invalid: Partial<AssistantConnectionInput>[] = [
    { agent: "codex" },
    { auth: "codex-custom" },
    { auth: undefined },
    { model: "" },
    { model: "a".repeat(129) },
    { model: "contains spaces" },
    { reasoningEffort: "low" },
    { lifetime: "session" },
    { endpoint: "http://models.example.org/v1" },
    { endpoint: "https://127.0.0.1/v1" },
    { endpoint: "https://localhost/v1" },
    { endpoint: "https://models.example.org/v1/messages" },
    { endpoint: "https://models.example.org/v1/messages/count_tokens" },
    { endpoint: "https://models.example.org/v1/responses" },
    { endpoint: "https://models.example.org/v1/chat/completions" },
    { endpoint: "https://user:pass@models.example.org/v1" },
    { endpoint: "https://models.example.org/v1?key=fixture" },
    { env: { OPENAI_API_KEY: "wrong-provider" } },
    { envPatch: { OPENAI_API_KEY: "wrong-provider" } },
    { env: { ANTHROPIC_API_KEY: "" } },
    { env: { ANTHROPIC_API_KEY: "contains spaces" } },
  ];
  for (const changes of invalid)
    expect(() => connectionFields({ ...customClaude, ...changes })).toThrow();
});

it("accepts the Anthropic token alias only for a Claude Custom credential, never as a runtime variable", () => {
  const env = { ANTHROPIC_AUTH_TOKEN: "fixture-secret", REGION: "test" };
  const normalized = connectionFields({ ...customClaude, env, secretEnvKeys: ["ANTHROPIC_AUTH_TOKEN"] });
  expect(normalized).toMatchObject({ claudeCustomAuth: "bearer", secretEnvKeys: ["ANTHROPIC_API_KEY"] });
  expect(normalized.env).toEqual({ ANTHROPIC_API_KEY: "fixture-secret", REGION: "test" });
  expect(env).toEqual({ ANTHROPIC_AUTH_TOKEN: "fixture-secret", REGION: "test" });
  for (const preset of [customCodex, claudeAccount, chatGPTConnection, base,
    { ...customClaude, auth: undefined, endpoint: "https://api.anthropic.com/v1" }]) {
    expect(() => connectionFields({ ...preset, env })).toThrow();
    expect(() => connectionFields({ ...preset, envPatch: { ANTHROPIC_AUTH_TOKEN: null } })).toThrow();
  }
  for (const token of ["", "Bearer token", "bad\nheader", "a".repeat(4097)]) {
    expect(() => connectionFields({ ...customClaude, envPatch: { ANTHROPIC_AUTH_TOKEN: token } })).toThrow();
  }
  expect(() => connectionFields({ ...customClaude, env: { ...env, ANTHROPIC_API_KEY: "another" } })).toThrow();
  expect(() => connectionFields({ ...customClaude, envPatch: { ANTHROPIC_BASE_URL: customClaude.endpoint } })).toThrow();
  expect(connectionFields({
    ...customClaude, envPatch: { ANTHROPIC_AUTH_TOKEN: "new-token", ANTHROPIC_API_KEY: null },
  })).toMatchObject({ claudeCustomAuth: "bearer", envPatch: { ANTHROPIC_API_KEY: "new-token" } });
});

it("reopens and clears a protected custom token without exposing it or inheriting it at another URL", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"ok"}');
  const make = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask, probe: async () => ({ available: true, message: "ok" }),
  });
  const token = "synthetic-custom-secret";
  let app = make();
  try {
    const setup = { ...customClaude, envPatch: { ANTHROPIC_AUTH_TOKEN: token }, secretEnvKeys: [] };
    const { id } = await app.saveConnection(setup);
    app.dispose();
    app = make();
    const [visible] = await app.listConnections();
    expect(visible).toMatchObject({ id, claudeCustomAuth: "bearer", envKeys: ["ANTHROPIC_API_KEY"] });
    expect(JSON.stringify(visible)).not.toContain(token);
    const keep = { ...customClaude, id, name: "Renamed", claudeCustomAuth: "bearer" as const };
    await app.saveConnection(keep);
    const chat = await app.open(null, id);
    await app.send(chat.handle, chat.generation, input("fixture"));
    const sent = ask.mock.calls.at(-1)![0];
    expect(sent.env).toEqual({ ANTHROPIC_API_KEY: token });
    expect(sent.secretEnvKeys).toContain("ANTHROPIC_API_KEY");
    expect(sent.claudeCustomAuth).toBe("bearer");
    expect((await app.saveConnection({ ...keep, envPatch: { ANTHROPIC_AUTH_TOKEN: null } })).envKeys).toEqual([]);
    await app.saveConnection({ ...setup, id });
    expect((await app.saveConnection({ ...keep, endpoint: "https://other.example.org/anthropic" })).envKeys).toEqual([]);
  } finally {
    app.dispose();
  }
});

it("allows the Bearer header option only for Claude Custom server", () => {
  const claudeCustomAuth = "bearer" as const;
  expect(connectionFields({ ...customClaude, claudeCustomAuth }))
    .toMatchObject({ claudeCustomAuth: "bearer" });
  const invalid: AssistantConnectionInput[] = [
    { ...base, claudeCustomAuth },
    { ...customCodex, claudeCustomAuth },
    { ...chatGPTConnection, claudeCustomAuth },
    { ...customClaude, auth: undefined, endpoint: "https://api.anthropic.com/v1", claudeCustomAuth },
    { ...customClaude, claudeCustomAuth: "reference" as "bearer" },
  ];
  for (const profile of invalid)
    expect(() => connectionFields(profile)).toThrow();
  expect(connectionFields(customClaude).claudeCustomAuth).toBeUndefined();
});

it("revokes live Claude turns on header changes but keeps the same server's secret and restores the chosen format", async () => {
  let started!: () => void;
  const waiting = new Promise<void>(resolve => { started = resolve; });
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _memory, signal) => {
    if (prompt.question === "wait for format change") {
      return new Promise((_resolve, reject) => {
        signal.addEventListener("abort", () => reject(new Error("aborted fixture")), { once: true });
        started();
      });
    }
    return '{"answer":"ok"}';
  });
  const make = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask, probe: async () => ({ available: true, message: "ok" }),
  });
  const env = { ANTHROPIC_API_KEY: "format-private-fixture" };
  const first = make();
  let id: string;
  try {
    const standard = await first.saveConnection({ ...customClaude, env });
    id = standard.id;
    const old = await first.open(null, id);
    const pending = first.send(old.handle, old.generation, input("wait for format change"));
    void pending.catch(() => {});
    await waiting;
    const bearer = await first.saveConnection({ ...customClaude, id, claudeCustomAuth: "bearer" });
    expect(bearer).toMatchObject({ claudeCustomAuth: "bearer", envKeys: ["ANTHROPIC_API_KEY"] });
    expect(JSON.stringify(bearer)).not.toContain(env.ANTHROPIC_API_KEY);
    await expect(pending).rejects.toThrow();
    expect(ask.mock.calls[0]?.[3].aborted).toBe(true);
    await expect(first.send(old.handle, old.generation, input("stale"))).rejects.toThrow();
  } finally { first.dispose(); }

  const reopened = make();
  try {
    expect(await reopened.listConnections()).toEqual([
      expect.objectContaining({ id, claudeCustomAuth: "bearer", envKeys: ["ANTHROPIC_API_KEY"] }),
    ]);
    const bearer = await reopened.open(null, id);
    expect(bearer.messages).toEqual([]);
    await reopened.send(bearer.handle, bearer.generation, input("send with Bearer"));
    expect(ask.mock.calls.at(-1)?.[0]).toMatchObject({ claudeCustomAuth: "bearer", env });

    const standard = await reopened.saveConnection({ ...customClaude, id });
    expect(standard.claudeCustomAuth).toBeUndefined();
    expect(standard.envKeys).toEqual(["ANTHROPIC_API_KEY"]);
    const moved = await reopened.saveConnection({
      ...customClaude, id, claudeCustomAuth: "bearer", endpoint: "https://models.example.org/elsewhere/v1",
    });
    expect(moved.envKeys).toEqual([]);
  } finally { reopened.dispose(); }
});

it("keeps a legacy Claude custom key when the same provider prefix is resaved with /v1", async () => {
  const id = randomUUID();
  const legacy = { ...customClaude, endpoint: "https://models.example.org/team", id,
    identity: randomUUID(), env: { ANTHROPIC_API_KEY: "legacy-fixture-key" }, envKeys: ["ANTHROPIC_API_KEY"] };
  const home = join(dir, ".goga", "desktop");
  await mkdir(home, { recursive: true });
  await writeFile(join(home, "assistant-connections.json"), JSON.stringify({
    version: 1, sealed: crypto.seal(JSON.stringify([legacy])),
  }), { mode: 0o600 });
  const domain = new AssistantDomain(dir, crypto, async () => "general", {
    ask: async () => '{"answer":"ok"}',
    probe: async () => ({ available: true, message: "ok" }),
  });
  try {
    const saved = await domain.saveConnection({ ...customClaude, id, claudeCustomAuth: "bearer" });
    expect(saved).toMatchObject({ endpoint: "https://models.example.org/team/v1", envKeys: ["ANTHROPIC_API_KEY"] });
  } finally { domain.dispose(); }
});

it("restores a custom Claude profile but never carries its key or active history to another address or mode", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"fixture-ok"}');
  const make = () => new AssistantDomain(dir, crypto, async () => "general", {
    ask,
    probe: async () => ({ available: true, message: "ok" }),
  });
  const official = {
    name: "Claude official",
    agent: "claude" as const,
    endpoint: "https://api.anthropic.com/v1",
    model: "team/claude",
  };
  const first = make();
  let id: string;
  try {
    const saved = await first.saveConnection({
      ...official,
      env: { ANTHROPIC_API_KEY: "official-fixture-key", TEAM: "fixture" },
    });
    id = saved.id;
    const custom = await first.saveConnection({ ...customClaude, id, endpoint: official.endpoint });
    expect(custom.envKeys).toEqual(["TEAM"]);
    const withKey = await first.saveConnection({
      ...customClaude,
      id,
      envPatch: { ANTHROPIC_API_KEY: "custom-fixture-key" },
    });
    expect(withKey.envKeys).toEqual(["ANTHROPIC_API_KEY", "TEAM"]);
    expect(JSON.stringify(withKey)).not.toContain("custom-fixture-key");
    const old = await first.open(null, id);
    await first.send(old.handle, old.generation, input("old Claude context"));
    const normalized = await first.saveConnection({
      ...customClaude,
      id,
      endpoint: "https://models.example.org/team/v1",
    });
    expect(normalized.envKeys).toEqual(["ANTHROPIC_API_KEY", "TEAM"]);
    expect((await first.open(null, id)).handle).toBe(old.handle);
  } finally { first.dispose(); }

  const reopened = make();
  try {
    expect(await reopened.listConnections()).toEqual([
      expect.objectContaining({
        id,
        auth: "claude-custom",
        endpoint: "https://models.example.org/team/v1",
        envKeys: ["ANTHROPIC_API_KEY", "TEAM"],
      }),
    ]);
    const old = await reopened.open(null, id);
    expect(old.messages[0]?.text).toBe("old Claude context");
    const moved = await reopened.saveConnection({
      ...customClaude,
      id,
      endpoint: "https://second.example.org/v1",
    });
    expect(moved.envKeys).toEqual(["TEAM"]);
    await expect(reopened.send(old.handle, old.generation, input("stale"))).rejects.toThrow();
    const fresh = await reopened.open(null, id);
    expect(fresh.handle).not.toBe(old.handle);
    expect(fresh.messages).toEqual([]);
    await reopened.send(fresh.handle, fresh.generation, input("new Claude context"));
    expect(ask.mock.calls.at(-1)?.[0].env).toEqual({ TEAM: "fixture" });
    expect(ask.mock.calls.at(-1)?.[0]).toMatchObject({
      auth: "claude-custom",
      endpoint: "https://second.example.org/v1",
    });
    expect(ask.mock.calls.at(-1)?.[2]).toEqual(emptyConversationContext);
    await reopened.saveConnection({
      ...customClaude,
      id,
      endpoint: official.endpoint,
      envPatch: { ANTHROPIC_API_KEY: "custom-fixture-key" },
    });
    expect(await reopened.saveConnection({ ...official, id })).toMatchObject({ envKeys: ["TEAM"] });
  } finally { reopened.dispose(); }
});

it("automatically offers bound workspace tools after Send without trusting switches or autonomy", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(
    async (_p, _prompt, _memory, _signal, tools) => {
      if (tools) await tools.call("workspace_list", {});
      return JSON.stringify({
        answer: tools ? "The list includes the expected file." : "plain",
      });
    },
  );
  const toolFactory = vi.fn<import("../src/host/assistant/tools").ToolFactory>(
    (_scope, _approve, _signal, _verify, receipt) => ({
      list: [{ name: "workspace_list", description: "", inputSchema: {} }],
      call: async () => { await receipt('{"operation":"workspace_list","read":true}'); return ["unshared-workspace-entry"]; },
    }),
  );
  const d = new AssistantDomain(
    dir,
    crypto,
    async (scope) => JSON.stringify(scope),
    { ask, probe: async () => ({ available: true, message: "ok" }) },
    toolFactory,
  );

  const profile = await d.saveConnection(base);
  const topic = copy("A");
  const chat = await d.open(topic, profile.id);
  const question = input("browse");
  await d.saveComposer(chat.handle, chat.generation, question);
  expect((await d.open(topic, profile.id)).composer).toEqual(question);
  expect(toolFactory).not.toHaveBeenCalled();
  const answer = await d.send(chat.handle, chat.generation, question);
  expect(answer.composer).toBeUndefined();
  expect(answer.messages.at(-1)?.workspaceRead).toBe(true);
  expect(toolFactory.mock.calls[0]?.[0]).toEqual(topic);
  expect(ask.mock.calls[0]?.[1]).not.toHaveProperty("readWorkspace");

  const autonomous = { ...input("continue"), autonomous: true };
  await d.send(chat.handle, chat.generation, autonomous);
  expect(ask.mock.calls[1]?.[1].autonomous).toBe(true);
  expect(ask.mock.calls[0]?.[4]?.list.map(t => t.name)).toEqual(["workspace_list"]);
  expect(ask.mock.calls[1]?.[4]?.list.map(t => t.name).sort()).toEqual(["read_conversation_message", "workspace_list"]);
  const previous = JSON.stringify(ask.mock.calls[1]?.[2]);
  expect(previous).toContain("browse");
  expect(previous).toContain("The list includes the expected file.");
  expect(previous).not.toMatch(/unshared-workspace-entry|workspace_list|receipts/);

  const primary = await d.open("A", profile.id);
  await d.send(primary.handle, primary.generation, input("primary"));
  expect(toolFactory.mock.calls[2]?.[0]).toBe("A");
  const general = await d.open(null, profile.id);
  await d.send(general.handle, general.generation, {
    ...autonomous,
    ...{ tools: true, toolPaths: ["file.txt"], readWorkspace: true },
  });
  expect(ask.mock.calls[3]?.[4]).toBeUndefined();
  expect(ask.mock.calls[3]?.[1]).not.toHaveProperty("toolPaths");
  expect(ask.mock.calls[3]?.[1]).not.toHaveProperty("tools");
  expect(toolFactory).toHaveBeenCalledTimes(3);
  expect(ask).toHaveBeenCalledTimes(4);
});

it("cancels a workspace turn during its asynchronous owner preflight", async () => {
  let markChecking!: () => void;
  let release!: () => void;
  const checking = new Promise<void>((done) => (markChecking = done));
  const gate = new Promise<void>((done) => (release = done));
  let pause = false;
  const ask = vi.fn(async () => "should not reach the model");
  const factory = vi.fn(() => ({ list: [], call: async () => [] }));
  const d = new AssistantDomain(
    dir,
    crypto,
    async (owner) => {
      if (pause) {
        markChecking();
        await gate;
      }
      return JSON.stringify(owner);
    },
    { ask, probe: async () => ({ available: true, message: "ok" }) },
    factory,
  );
  const p = await d.saveConnection(base);
  const c = await d.open("A", p.id);
  pause = true;
  const turn = d.send(c.handle, c.generation, input("read"));
  const finished = expect(turn).rejects.toThrow();
  await checking;
  try {
    await d.cancel(c.handle, c.generation);
  } finally {
    release();
  }
  await finished;
  expect(ask).not.toHaveBeenCalled();
  expect(factory).not.toHaveBeenCalled();
  expect((await d.open("A", p.id)).messages).toEqual([]);
});

it("binds native working directory only from the active host-owned workspace", async () => {
  const bytes = {
    A: { path: "/fixture/original", dev: 1n, ino: 10n },
    topic: { path: "/fixture/topic", dev: 1n, ino: 20n },
  };
  const copyA = copy("A");
  const ask = vi.fn<AgentTransport["ask"]>(async () => "ok");
  const dirFor = vi.fn(async (scope: ScopeRef, owner: string) => {
    expect(owner).toBe(JSON.stringify(scope));
    return typeof scope === "string" ? bytes.A : bytes.topic;
  });
  const d = new AssistantDomain(
    dir,
    crypto,
    async (scope) => JSON.stringify(scope),
    { ask, probe: async () => ({ available: true, message: "ok" }) },
    undefined,
    undefined,
    undefined,
    undefined,
    dirFor,
  );
  const p = await d.saveConnection(base);
  for (const [scope, expected] of [
    ["A", bytes.A],
    [copyA, bytes.topic],
    [null, undefined],
  ] as const) {
    const chat = await d.open(scope, p.id);
    await d.send(chat.handle, chat.generation, input("inspect"));
    expect(ask.mock.calls.at(-1)?.[5]).toEqual(expected);
  }
  expect(dirFor.mock.calls.map(([scope]) => scope)).toEqual(["A", copyA]);
  const chat = await d.open(copyA, p.id);
  dirFor.mockRejectedValueOnce(Error("workspace unavailable"));
  await expect(d.send(chat.handle, chat.generation, input("unavailable"))).rejects.toThrow(
    "workspace unavailable",
  );
  expect(ask).toHaveBeenCalledTimes(3);
});

it("keeps actual contextual evidence but does not save or send retired Guidance", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"fixture"}');
  const domain = new AssistantDomain(dir, crypto, async () => "project", {
    ask,
    probe: async () => ({ available: true, message: "ok" }),
  });
  const profile = await domain.saveConnection(base);
  const chat = await domain.open("project", profile.id);
  const evidence = { kind: "fragment", title: "Selection", text: "actual excerpt" };
  const prompt: AssistantPrompt = {
    ...input("Explain this excerpt"),
    intent: "editor.fragments",
    attachments: [
      { kind: "skill.git", title: "Retired Guidance", text: "git" },
      evidence,
    ],
  };
  try {
    await domain.saveComposer(chat.handle, chat.generation, prompt);
    expect((await domain.open("project", profile.id)).composer).toMatchObject({
      intent: prompt.intent,
      attachments: [evidence],
    });
    const sent = await domain.send(chat.handle, chat.generation, prompt);
    expect(ask.mock.calls[0][1]).toMatchObject({
      intent: prompt.intent,
      attachments: [evidence],
    });
    expect(sent.messages[0].attachments).toEqual([evidence]);
  } finally {
    domain.dispose();
  }
});

const interactiveChoice = {
  prompt: "Which behavior belongs in the example?",
  mode: "single" as const,
  options: [{ id: "one", label: "First" }, { id: "two", label: "Second" }],
  allowCustom: true,
};
const awaitUserQuestion = (domain: AssistantDomain, handle: string, generation: number) =>
  vi.waitFor(async () => {
    const value = await domain.pendingQuestion(handle, generation);
    expect(value).not.toBeNull();
    return value!;
  }, { timeout: 3000 });

it("accepts one reply only from the exact live question and continues the same runtime turn", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(
    async (_p, _prompt, _memory, _signal, _tools, _workdir, interaction) => {
      const response = await interaction!.ask(interactiveChoice);
      return JSON.stringify({ answer: response.action === "accept" ? "resumed" : "not answered" });
    },
  );
  const domain = new AssistantDomain(dir, crypto, async (ref) => JSON.stringify(ref), {
    supportsUserQuestions: true,
    ask,
    probe: async () => ({ available: true, message: "ok" }),
  });
  const connection = await domain.saveConnection(base);
  const scope = copy("A");
  const wanted = await domain.open(scope, connection.id);
  const another = await domain.open(copy("B"), connection.id);
  const result = domain.send(wanted.handle, wanted.generation, { ...input("Clarify"), operationMode: "auto" });
  void result.catch(() => {});
  try {
    const question = await awaitUserQuestion(domain, wanted.handle, wanted.generation);
    expect(question.prompt).toBe(interactiveChoice.prompt);
    expect(await domain.pendingQuestion(another.handle, another.generation)).toBeNull();
    await expect(domain.answerQuestion(another.handle, another.generation, question.id, {action:"decline"})).rejects.toThrow();
    await expect(domain.answerQuestion(wanted.handle, wanted.generation + 1, question.id, {action:"decline"})).rejects.toThrow();
    await expect(domain.answerQuestion(wanted.handle, wanted.generation, question.id, {action:"accept", optionIds:["invalid"]})).rejects.toThrow();
    expect(await domain.permissions(wanted.handle, wanted.generation)).toEqual([]);
    await domain.answerQuestion(wanted.handle, wanted.generation, question.id, {action:"accept", text:"Synthetic answer"});
    expect((await result).messages.at(-1)?.text).toBe("resumed");
    expect(ask).toHaveBeenCalledOnce();
    expect(await domain.pendingQuestion(wanted.handle, wanted.generation)).toBeNull();
    await expect(domain.answerQuestion(wanted.handle, wanted.generation, question.id, {action:"decline"})).rejects.toThrow();
    expect(JSON.stringify((await domain.open(scope, connection.id)).messages)).not.toContain("Synthetic answer");
  } finally { domain.dispose(); }
});

it("gives the general chat a question tool only, and discards old replies after Stop", async () => {
  const toolList: string[][] = [];
  const outcome: unknown[] = [];
  const ask = vi.fn<AgentTransport["ask"]>(async (_p, _prompt, _memory, _signal, tools) => {
    toolList.push(tools!.list.map((tool) => tool.name));
    outcome.push(await tools!.call("ask_desktop_user", {
      prompt: "What should the example include?",
      mode: "multiple",
      options: [{id:"a", label:"First"}, {id:"b", label:"Second"}],
      allowCustom: true,
    }));
    return '{"answer":"done"}';
  });
  const domain = new AssistantDomain(dir, crypto, async () => "general", {
    supportsUserQuestions: true,
    ask,
    probe: async () => ({ available: true, message: "ok" }),
  });
  try {
    const connection = await domain.saveConnection(base);
    const chat = await domain.open(null, connection.id);
    const first = domain.send(chat.handle, chat.generation, input("ask"));
    void first.catch(() => {});
    const q = await awaitUserQuestion(domain, chat.handle, chat.generation);
    await domain.answerQuestion(chat.handle, chat.generation, q.id, {action:"decline"});
    await first;
    expect(toolList[0]).toEqual(["ask_desktop_user"]);
    expect(outcome[0]).toEqual({action:"decline"});

    const stopped = domain.send(chat.handle, chat.generation, input("ask again"));
    const finished = expect(stopped).rejects.toThrow();
    const q2 = await awaitUserQuestion(domain, chat.handle, chat.generation);
    const cancelling = domain.cancel(chat.handle, chat.generation);
    await expect(domain.answerQuestion(chat.handle, chat.generation, q2.id, {action:"accept", optionIds:["a"]})).rejects.toThrow();
    await cancelling;
    await finished;
    expect(outcome.at(-1)).toEqual({action:"cancel"});
  } finally { domain.dispose(); }
});

it("keeps a live question separate from tools and verifies working copy identity", async () => {
  let identity = "old working copy";
  const calls = vi.fn(async () => ({ ok: true }));
  let entered!: () => void;
  let endTool!: () => void;
  let startQuestionCheck!: () => void;
  let finishQuestionCheck!: () => void;
  const startQuestion = new Promise<void>((resolve) => { startQuestionCheck = resolve; });
  const endQuestion = new Promise<void>((resolve) => { finishQuestionCheck = resolve; });
  const toolStarted = new Promise<void>((resolve) => { entered = resolve; });
  const toolMayFinish = new Promise<void>((resolve) => { endTool = resolve; });
  const domain = new AssistantDomain(
    dir,
    crypto,
    async () => identity,
    {
      supportsUserQuestions: true,
      async ask(_p, _prompt, _memory, _signal, tools, _cwd, interaction) {
        const work = tools!.call("test_write", {});
        await toolStarted;
        await expect(interaction!.ask(interactiveChoice)).rejects.toThrow();
        endTool();
        await work;
        const question = interaction!.ask(interactiveChoice);
        void question.catch(() => {});
        await startQuestion;
        try {
          await expect(tools!.call("test_write", {})).rejects.toThrow();
        } finally {
          finishQuestionCheck();
        }
        expect(await question).toEqual({ action: "cancel" });
        return '{"answer":"not resumed"}';
      },
      probe: async () => ({ available: true, message: "ok" }),
    },
    () => ({
      list: [{ name: "test_write", description: "Synthetic write", inputSchema: {} }],
      async call() {
        entered();
        await toolMayFinish;
        return calls();
      },
    }),
  );
  try {
    const profile = await domain.saveConnection(base);
    const chat = await domain.open(copy("A"), profile.id);
    const send = domain.send(chat.handle, chat.generation, input("test"));
    const stopped = expect(send).rejects.toThrow();
    const question = await awaitUserQuestion(domain, chat.handle, chat.generation);
    startQuestionCheck();
    await endQuestion;
    identity = "different copy at the same path";
    await expect(domain.pendingQuestion(chat.handle, chat.generation)).resolves.toBeNull();
    await expect(domain.answerQuestion(chat.handle, chat.generation, question.id, { action: "decline" })).rejects.toThrow();
    await domain.cancel(chat.handle, chat.generation);
    await stopped;
    expect(calls).toHaveBeenCalledOnce();
  } finally {
    domain.dispose();
    endTool();
    startQuestionCheck();
  }
});

it("times out an unanswered question and cancels the same turn without choosing an answer", async () => {
  const outcome = vi.fn();
  const domain = new AssistantDomain(
    dir, crypto, async () => "general",
    {
      supportsUserQuestions: true,
      async ask(_p, _prompt, _memory, _signal, _tools, _cwd, interaction) {
        outcome(await interaction!.ask(interactiveChoice));
        return '{"answer":"not resumed"}';
      },
      probe: async () => ({ available: true, message: "ok" }),
    },
    undefined, undefined, undefined, undefined, undefined, 150,
  );
  try {
    const profile = await domain.saveConnection(base);
    const chat = await domain.open(null, profile.id);
    await expect(domain.send(chat.handle, chat.generation, input("test"))).rejects.toThrow(
      t("assistantHost.questionTimeout"),
    );
    expect(outcome).toHaveBeenCalledExactlyOnceWith({ action: "cancel" });
    expect(await domain.pendingQuestion(chat.handle, chat.generation)).toBeNull();
  } finally {
    domain.dispose();
  }
});

it("invalidates an abandoned MCP question without ending the provider turn", async () => {
  const adapter = new AbortController();
  const observed = vi.fn();
  const domain = new AssistantDomain(dir, crypto, async () => "general", {
    supportsUserQuestions: true,
    async ask(_p, _prompt, _memory, signal, tools) {
      observed(await tools!.call("ask_desktop_user", interactiveChoice, adapter.signal));
      expect(signal.aborted).toBe(false);
      return '{"answer":"continued without an answer"}';
    },
    probe: async () => ({ available: true, message: "ok" }),
  });
  try {
    const profile = await domain.saveConnection(base);
    const chat = await domain.open(null, profile.id);
    const send = domain.send(chat.handle, chat.generation, input("test"));
    void send.catch(() => {});
    const question = await awaitUserQuestion(domain, chat.handle, chat.generation);
    adapter.abort();
    expect((await send).messages.at(-1)?.text).toBe("continued without an answer");
    expect(observed).toHaveBeenCalledExactlyOnceWith({ action: "cancel" });
    expect(await domain.pendingQuestion(chat.handle, chat.generation)).toBeNull();
    await expect(domain.answerQuestion(chat.handle, chat.generation, question.id, { action: "decline" })).rejects.toThrow();
  } finally {
    adapter.abort();
    domain.dispose();
  }
});

it("makes Plan a host-enforced read-only turn, but permits a real clarification", async () => {
  const writes = vi.fn();
  const domain = new AssistantDomain(
    dir, crypto, async () => "primary",
    {
      supportsUserQuestions: true,
      async ask(_p, prompt, _memory, _signal, tools, _cwd, interaction) {
        expect(prompt.operationMode).toBe("plan");
        expect(tools?.list.map((tool) => tool.name)).toEqual([
          "workspace_read", "bash_check", "ask_desktop_user",
        ]);
        await expect(tools!.call("workspace_replace", {})).rejects.toThrow();
        await expect(tools!.call("resolve_git_conflict", {})).rejects.toThrow();
        await expect(tools!.call("unknown", {})).rejects.toThrow();
        expect(await tools!.call("workspace_read", {})).toEqual({ read: true });
        expect(await interaction!.ask(interactiveChoice)).toEqual({ action: "decline" });
        return JSON.stringify({ answer: "Proposed plan", proposal: { text: "Untrusted action" } });
      },
      probe: async () => ({ available: true, message: "ok" }),
    },
    (_scope, approve) => ({
      list: ["workspace_read", "bash_check", "workspace_replace", "resolve_git_conflict", "unknown"]
        .map((name) => ({ name, description: name, inputSchema: {} })),
      async call(name) {
        // Even a buggy read-side tool cannot obtain a mutating grant.
        if (await approve({ label: "workspace_replace", detail: "replace", path: "safe.txt", mutates: true }))
          writes(name);
        return { read: true };
      },
    }),
  );
  try {
    const profile = await domain.saveConnection(base);
    const chat = await domain.open(copy("a"), profile.id);
    const result = domain.send(chat.handle, chat.generation, {
      ...input("Plan the change"),
      intent: "project.document.workflow",
      operationMode: "plan",
    });
    void result.catch(() => {});
    const question = await awaitUserQuestion(domain, chat.handle, chat.generation);
    expect(await domain.permissions(chat.handle, chat.generation)).toEqual([]);
    await domain.answerQuestion(chat.handle, chat.generation, question.id, { action: "decline" });
    expect((await result).messages.at(-1)).toMatchObject({ text: "Proposed plan" });
    expect((await result).messages.at(-1)).not.toHaveProperty("proposal");
    expect(writes).not.toHaveBeenCalled();
  } finally {
    domain.dispose();
  }
});

it("lets Auto mark only known mutations and never grants one before the trusted renderer responds", async () => {
  const writes = vi.fn();
  const abandoned = new AbortController();
  const root = copy("a");
  const domain = new AssistantDomain(
    dir, crypto, async (scope) => JSON.stringify(scope),
    {
      async ask(_p, prompt, _memory, _signal, tools) {
        if (prompt.operationMode === "auto") {
          expect(tools?.list.map((tool) => tool.name)).not.toContain("unknown");
          await expect(tools!.call("unknown", {})).rejects.toThrow();
        }
        await tools!.call(
          "workspace_replace",
          { forbidden: prompt.operationMode === "auto" },
          prompt.question === "abandon" ? abandoned.signal : undefined,
        );
        return '{"answer":"done"}';
      },
      probe: async () => ({ available: true, message: "ok" }),
    },
    (_scope, approve) => ({
      list: ["workspace_replace", "resolve_git_conflict", "unknown"]
        .map((name) => ({ name, description: name, inputSchema: {} })),
      async call(name, request, requestSignal) {
        if ((request as { forbidden: boolean }).forbidden) {
          expect(await approve({ label: "arbitrary_mutation", detail: "test", path: "safe.txt", mutates: true })).toBe(false);
          expect(await approve({ label: name, detail: "missing path", mutates: true })).toBe(false);
        }
        if (await approve({ label: name, detail: "replace", path: "safe.txt", mutates: true }, requestSignal)) writes();
      },
    }),
  );
  try {
    const connection = await domain.saveConnection(base);
    const chat = await domain.open(root, connection.id);
    const sibling = await domain.open(copy("b"), connection.id);
    const auto = { ...input("apply"), operationMode: "auto" as const };
    const ticket = () => vi.waitFor(async () => {
      const reviews = await domain.permissions(chat.handle, chat.generation);
      expect(reviews).toHaveLength(1);
      return reviews[0];
    });
    const send = domain.send(chat.handle, chat.generation, auto);
    void send.catch(() => {});
    const pending = await ticket();
    expect(pending.automatic).toBe(true);
    expect(writes).not.toHaveBeenCalled();
    await expect(domain.decide(sibling.handle, sibling.generation, pending.id, true)).rejects.toThrow();
    await domain.decide(chat.handle, chat.generation, pending.id, false);
    await send;
    expect(writes).not.toHaveBeenCalled();
    const applying = domain.send(chat.handle, chat.generation, auto);
    void applying.catch(() => {});
    const current = await ticket();
    await expect(domain.decide(chat.handle, chat.generation, pending.id, true)).rejects.toThrow();
    await domain.decide(chat.handle, chat.generation, current.id, true);
    await applying;
    expect(writes).toHaveBeenCalledOnce();
    const cancelled = domain.send(chat.handle, chat.generation, auto);
    const cancellationResult = expect(cancelled).rejects.toThrow();
    const late = await ticket();
    const stopping = domain.cancel(chat.handle, chat.generation);
    await expect(domain.decide(chat.handle, chat.generation, late.id, true)).rejects.toThrow();
    await stopping;
    await cancellationResult;
    expect(writes).toHaveBeenCalledOnce();
    const abandoning = domain.send(chat.handle, chat.generation, { ...auto, question: "abandon" });
    void abandoning.catch(() => {});
    const abandonedTicket = await ticket();
    abandoned.abort();
    await expect(domain.decide(chat.handle, chat.generation, abandonedTicket.id, true)).rejects.toThrow();
    await abandoning;
    expect(writes).toHaveBeenCalledOnce();

    const manual = domain.send(chat.handle, chat.generation, input("manual"));
    void manual.catch(() => {});
    const manualTicket = await ticket();
    expect(manualTicket).not.toHaveProperty("automatic");
    await domain.decide(chat.handle, chat.generation, manualTicket.id, false);
    await manual;
  } finally {
    domain.dispose();
  }
});

it("makes Autonomous suppress both question channels without persisting a turn's policy", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(async (_p, prompt, _memory, _signal, tools, _cwd, interaction) => {
    expect(prompt.autonomous).toBe(true);
    expect(interaction).toBeUndefined();
    expect(tools?.list.map((x) => x.name) ?? []).not.toContain("ask_desktop_user");
    if (tools) await expect(tools.call("ask_desktop_user", interactiveChoice)).rejects.toThrow();
    return '{"answer":"I assumed the first choice."}';
  });
  const scope = copy("a");
  const domain = new AssistantDomain(dir, crypto, async () => "primary", {
    supportsUserQuestions: true,
    ask,
    probe: async () => ({ available: true, message: "ok" }),
  });
  try {
    const profile = await domain.saveConnection(base);
    const chat = await domain.open(scope, profile.id);
    const prompt = { ...input("Check"), operationMode: "plan" as const, autonomous: true };
    await domain.saveComposer(chat.handle, chat.generation, prompt);
    const composer = (await domain.open(scope, profile.id)).composer;
    expect(composer).toBeDefined();
    expect(composer).not.toHaveProperty("operationMode");
    expect(composer).not.toHaveProperty("autonomous");
    expect((await domain.send(chat.handle, chat.generation, prompt)).messages.at(-1)?.text).toContain("assumed");
    expect(await domain.pendingQuestion(chat.handle, chat.generation)).toBeNull();
    expect(ask).toHaveBeenCalledOnce();
  } finally {
    domain.dispose();
  }
});

it("preserves native Claude web and the committed question while reopening the same Custom continuation", async () => {
  const scope = copy("A");
  const other = "B";
  let releaseContinuation!: () => void;
  let continuationEntered!: () => void;
  const hold = new Promise<void>(resolve => { releaseContinuation = resolve; });
  const entered = new Promise<void>(resolve => { continuationEntered = resolve; });
  let modelSignal: AbortSignal | undefined;
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _memory, signal, tools, _wd, _interaction, preview) => {
    if (prompt.question === "Original request in A") {
      await tools!.call("ask_desktop_user", {
        prompt: "Should I continue?", mode: "binary", options: [], allowCustom: true,
      });
      return '{"answer":"Waiting for your answer."}';
    }
    expect(prompt.question).toContain("Original request in A");
    modelSignal = signal;
    preview?.("Preview from the original continuation.");
    continuationEntered();
    await hold;
    return '{"answer":"Finished the original continuation."}';
  });
  const domain = new AssistantDomain(dir, crypto, async ref => JSON.stringify(ref), {
    ask, supportsUserQuestions: true, supportsClaudeCustomDiagnostics: true, supportsClaudeCustomSessions: true,
    probe: async () => ({ available: true, message: "ok" }),
  }, undefined, undefined, undefined, undefined, async () => ({ path: dir, dev: 1n, ino: 2n }),
  undefined, { prepare: vi.fn(), execute: vi.fn() });
  let continuing: Promise<AssistantChat> | undefined;
  try {
    const profile = await domain.saveConnection(customClaude);
    const opening = await domain.open(scope, profile.id);
    const parked = await domain.send(opening.handle, opening.generation, input("Original request in A"));
    expect(parked.interaction).toMatchObject({ kind: "question", status: "waiting" });
    const id = parked.interaction!.id;
    const ready = await domain.resolveInteraction(opening.handle, opening.generation, id, {
      kind: "question", answer: { action: "accept", text: "Proceed" },
    });
    expect(ready.interaction).toMatchObject({ id, status: "ready" });
    expect(ready.messages.map(({ text }) => text)).toEqual([
      "Original request in A", t("assistantHost.deferredQuestionAnswered"),
    ]);
    const token = randomUUID();
    continuing = domain.continueInteraction(opening.handle, opening.generation, id, token, {
      operationMode: "review", autonomous: false,
    });
    void continuing.catch(() => {});
    await entered;
    expect(ask.mock.calls[1]?.[1].claudeNativeWeb?.approve).toBeTypeOf("function");
    expect(ask.mock.calls[0]?.[1].claudeSession?.binding.conversationId).toBeDefined();
    expect(ask.mock.calls[1]?.[1].claudeSession?.binding.conversationId)
      .toBe(ask.mock.calls[0]?.[1].claudeSession?.binding.conversationId);
    expect((await domain.open(other, profile.id)).messages).toEqual([]);
    const returned = await domain.open(scope, profile.id);
    expect(returned.handle).toBe(opening.handle);
    expect(modelSignal?.aborted).toBe(false);
    expect(returned.messages).toEqual(ready.messages);
    expect(await domain.progress(returned.handle, returned.generation, token)).toMatchObject({
      text: "Preview from the original continuation.",
    });
    releaseContinuation();
    const finished = await continuing;
    expect(finished.messages.map(({ text }) => text)).toEqual([
      "Original request in A", "Finished the original continuation.",
    ]);
    expect(finished.interaction).toBeUndefined();
    expect(ask).toHaveBeenCalledTimes(2);
  } finally {
    releaseContinuation();
    await continuing?.catch(() => {});
    domain.dispose();
  }
});

it("reports the first Desktop tool while running and presents only the exact live turn", async () => {
  let release!: () => void;
  const working = new Promise<void>((resolve) => { release = resolve; });
  let finish!: () => void;
  const waitingForFinal = new Promise<void>((resolve) => { finish = resolve; });
  const transport: AgentTransport = {
    async ask(_p, _prompt, _memory, _signal, tools, _workdir, _interaction, preview) {
      expect(preview).toBeTypeOf("function");
      await tools!.call("workspace_read", { private: "RAW_TOOL_ARGUMENT_410" });
      await expect(tools!.call("git_diff", { path: "tracked.md" })).rejects.toThrow();
      preview!("Visible preliminary text.");
      await waitingForFinal;
      return '{"answer":"The authoritative final answer."}';
    },
    probe: async () => ({ available: true, message: "ok" }),
  };
  const domain = new AssistantDomain(
    dir, crypto, async (ref) => JSON.stringify(ref), transport,
    (_scope, _approve, _signal, _verify, record) => ({
      list: ["workspace_read", "git_diff"].map((name) => ({ name, description: name, inputSchema: {} })),
      async call(op, _args, _requestSignal, onReceipt) {
        if (op === "git_diff") throw Error("PRIVATE_TOOL_FAILURE_252");
        await working;
        const receipt = JSON.stringify({ operation: op, path: "example.md", read: true });
        await record(receipt);
        onReceipt?.(receipt);
        return { body: "RAW_TOOL_RESULT_247" };
      },
    }),
  );
  try {
    const connection = await domain.saveConnection(base);
    const scope = copy("primary");
    const chat = await domain.open(scope, connection.id);
    const unrelated = await domain.open(copy("unrelated"), connection.id);
    const token = randomUUID();
    const pending = domain.send(chat.handle, chat.generation, input("Check"), token);
    void pending.catch(() => {});
    const first = await vi.waitFor(async () => {
      const current = await domain.progress(chat.handle, chat.generation, token);
      expect(current?.tools).toEqual([{ id: expect.any(Number), name: "workspace_read", state: "running" }]);
      return current!;
    });
    expect(first.text).toBe("");
    expect(await domain.progress(chat.handle, chat.generation, token, first.revision)).toBeNull();
    expect(await domain.progress(chat.handle, chat.generation, randomUUID())).toBeNull();
    expect(await domain.progress(chat.handle, chat.generation + 1, token)).toBeNull();
    expect(await domain.progress(unrelated.handle, unrelated.generation, token)).toBeNull();
    expect((await domain.open(scope, connection.id)).messages).toEqual([]);
    release();
    const interim = await vi.waitFor(async () => {
      const current = await domain.progress(chat.handle, chat.generation, token, first.revision);
      expect(current?.text).toBe("Visible preliminary text.");
      return current!;
    });
    expect(interim.tools).toEqual([
      { id: first.tools[0].id, name: "workspace_read", state: "completed", receipt: expect.stringContaining("example.md") },
      { id: expect.any(Number), name: "git_diff", state: "failed", argument: "tracked.md", readFailure: "unavailable" },
    ]);
    expect(interim.tools[1].id).not.toBe(first.tools[0].id);
    expect(JSON.stringify(interim)).not.toMatch(/RAW_TOOL|PRIVATE_TOOL/);
    finish();
    const outcome = (await pending).messages.at(-1)!;
    expect(outcome.text).toBe("The authoritative final answer.");
    expect(outcome.toolActivity).toEqual(interim.tools);
    expect(outcome.receipts).toHaveLength(1);
    expect(JSON.stringify((await domain.open(scope, connection.id)).messages)).not.toContain("Visible preliminary text");
    expect(await domain.progress(chat.handle, chat.generation, token)).toBeNull();
  } finally {
    release();
    finish();
    domain.dispose();
  }
});

it("discards stopped live text immediately and retains an interrupted tool record without reviving it", async () => {
  let release!: () => void;
  const wait = new Promise<void>((resolve) => { release = resolve; });
  let latePreview: ((text: string) => void) | undefined;
  const transport: AgentTransport = {
    async ask(_p, _prompt, _memory, _signal, tools, _workdir, _interaction, preview) {
      latePreview = preview;
      preview?.("Transient partial answer");
      await tools!.call("git_status", {});
      return '{"answer":"Must not persist"}';
    },
    probe: async () => ({ available: true, message: "ok" }),
  };
  const domain = new AssistantDomain(dir, crypto, async () => "owned", transport, () => ({
    list: [{ name: "git_status", description: "Inspect status", inputSchema: {} }],
    call: async () => { await wait; return {}; },
  }));
  try {
    const connection = await domain.saveConnection(base);
    const scope = copy("topic");
    const chat = await domain.open(scope, connection.id);
    const token = randomUUID();
    const pending = domain.send(chat.handle, chat.generation, input("Check"), token);
    const interrupted = expect(pending).rejects.toThrow();
    await vi.waitFor(async () => {
      const progress = await domain.progress(chat.handle, chat.generation, token);
      expect(progress?.text).toBe("Transient partial answer");
      expect(progress?.tools[0]?.state).toBe("running");
    });
    const stopped = domain.cancel(chat.handle, chat.generation);
    latePreview?.("LATE_TEXT");
    expect(await domain.progress(chat.handle, chat.generation, token)).toBeNull();
    release();
    await stopped;
    await interrupted;
    const reopened = await domain.open(scope, connection.id);
    expect(reopened.messages.at(-1)).toMatchObject({
      role: "assistant",
      text: t("assistantHost.incompleteTurn"),
      toolActivity: [{ name: "git_status", state: "cancelled" }],
    });
    expect(JSON.stringify(reopened.messages)).not.toMatch(/Transient partial answer|LATE_TEXT|Must not persist/);
  } finally {
    release();
    domain.dispose();
  }
});

it("polls a change of draft phase independently of text and releases only the finished proposal", async () => {
  const text = "The proposed design is ready.";
  let update: Parameters<AgentTransport["ask"]>[7];
  let finish!: () => void;
  const wait = new Promise<void>((resolve) => { finish = resolve; });
  const proposal = { name: "synthetic", text: "name: Example\n" };
  const domain = new AssistantDomain(dir, crypto, async () => "owner", {
    async ask(_p, _prompt, _memory, _signal, _tools, _wd, _questions, preview) {
      update = preview;
      preview?.(text);
      await wait;
      return JSON.stringify({ answer: text, proposal });
    },
    probe: async () => ({ available: true, message: "ok" }),
  });
  try {
    const connection = await domain.saveConnection(base);
    const { handle, generation } = await domain.open(copy("active"), connection.id);
    const token = randomUUID();
    const result = domain.send(handle, generation, {
      question: "Propose a pipeline draft", intent: "project.document.catalog.pipeline", attachments: [],
    }, token);
    const before = await vi.waitFor(async () => {
      const value = await domain.progress(handle, generation, token);
      expect(value?.text).toBe(text);
      return value!;
    });
    expect(before.phase).toBeUndefined();
    update?.(text, "preparing-draft");
    const next = await domain.progress(handle, generation, token, before.revision);
    expect(next).toEqual({ revision: before.revision + 1, text, tools: [], phase: "preparing-draft" });
    update?.(text, "preparing-draft");
    expect(await domain.progress(handle, generation, token, next!.revision)).toBeNull();
    finish();
    expect((await result).messages.at(-1)?.proposal).toMatchObject(proposal);
    expect(await domain.progress(handle, generation, token)).toBeNull();
  } finally {
    finish();
    domain.dispose();
  }
});

it("does not expose a changed snapshot when the physical workspace disappears", async () => {
  let currentOwner = true;
  let emit: ((text: string) => void) | undefined;
  let finish!: () => void;
  const tail = new Promise<void>((resolve) => { finish = resolve; });
  const scope = copy("topic");
  const domain = new AssistantDomain(dir, crypto, async () => {
    if (!currentOwner) throw new Error("Missing synthetic owner");
    return "known owner";
  }, {
    async ask(_p, _prompt, _memory, _signal, _tools, _workdir, _interaction, preview) {
      emit = preview;
      emit?.("First safe line");
      await tail;
      return '{"answer":"not published"}';
    },
    probe: async () => ({ available: true, message: "ok" }),
  });
  try {
    const connection = await domain.saveConnection(base);
    const { handle, generation } = await domain.open(scope, connection.id);
    const token = randomUUID();
    const run = domain.send(handle, generation, input("Check"), token);
    const failure = run.then(() => false, () => true);
    const before = await vi.waitFor(async () => {
      const value = await domain.progress(handle, generation, token);
      expect(value?.text).toBe("First safe line");
      return value!;
    });
    currentOwner = false;
    emit?.("Should not be visible");
    expect(await domain.progress(handle, generation, token, before.revision)).toBeNull();
    finish();
    expect(await failure).toBe(true);
  } finally {
    finish();
    domain.dispose();
  }
});

it("cancels only the named active turn and does not stop the next queued turn in the same conversation", async () => {
  const started: { signal: AbortSignal; complete: () => void }[] = [];
  const finished: Promise<"completed" | "cancelled">[] = [];
  const domain = new AssistantDomain(dir, crypto, async () => "owner", {
    async ask(_connection, _prompt, _memory, signal) {
      await new Promise<void>((resolve) => started.push({ signal, complete: resolve }));
      return '{"answer":"finished"}';
    },
    probe: async () => ({ available: true, message: "ok" }),
  });
  try {
    const { id } = await domain.saveConnection(base);
    const { handle, generation } = await domain.open(copy("topic"), id);
    const a = randomUUID();
    const b = randomUUID();
    const run = (token: string) => {
      const result = domain.send(handle, generation, input("Check"), token).then(
        () => "completed" as const,
        () => "cancelled" as const,
      );
      finished.push(result);
      return result;
    };

    const first = run(a);
    await vi.waitFor(() => expect(started).toHaveLength(1));
    await domain.cancel(handle, generation, b);
    expect(started[0].signal.aborted).toBe(false);
    const stopping = domain.cancel(handle, generation, a);
    expect(started[0].signal.aborted).toBe(true);
    await stopping;
    started[0].complete();
    expect(await first).toBe("cancelled");

    const second = run(b);
    await vi.waitFor(() => expect(started).toHaveLength(2));
    await domain.cancel(handle, generation, a);
    await expect(domain.cancel(handle, generation, "not-a-uuid")).rejects.toThrow();
    await expect(domain.cancel(handle, generation + 1, b)).rejects.toThrow();
    expect(started[1].signal.aborted).toBe(false);
    started[1].complete();
    expect(await second).toBe("completed");
  } finally {
    domain.dispose();
    for (const turn of started) turn.complete();
    await Promise.all(finished);
  }
});

describe("retrying an assistant request that was not dispatched", () => {
  const reason = "The ChatGPT session could not be renewed.";

  async function beforeDispatchFailure() {
    const { AssistantRequestNotSentError } = await import("../src/host/assistant/inference-error");
    return new AssistantRequestNotSentError(reason);
  }
  it("reissues a retry after undo only if the original undispatched request is still last", async () => {
    const failure = await beforeDispatchFailure();
    const ask = vi.fn<AgentTransport["ask"]>().mockRejectedValueOnce(failure).mockResolvedValue('{"answer":"new"}');
    const domain = new AssistantDomain(dir, crypto, async () => "owner", {
      ask, probe: async () => ({ available: true, message: "ok" }),
    });
    try {
      const profile = await domain.saveConnection(base);
      const chat = await domain.open("A", profile.id);
      const failed = await domain.send(chat.handle, 0, input("not delivered"));
      const reset = await domain.beginReset(chat.handle, 0);
      expect(reset.retry).toBeUndefined();
      const restored = await domain.undoReset(chat.handle, 1, reset.resetUndo!.token);
      expect(restored.retry).toMatchObject({ messageIndex: 1 });
      expect(restored.retry!.id).not.toBe(failed.retry!.id);
      await expect(domain.retry(chat.handle, 1, failed.retry!.id)).rejects.toThrow();
      expect(ask).toHaveBeenCalledOnce();
      const second = await domain.beginReset(chat.handle, 1);
      await domain.send(chat.handle, 2, input("new"));
      expect((await domain.undoReset(chat.handle, 2, second.resetUndo!.token)).retry).toBeUndefined();
    } finally { domain.dispose(); }
  });

  it.each(["auto", "plan"] as const)(
    "reopens the same failed turn and preserves its original input while retrying in %s",
    async (mode) => {
      const failure = await beforeDispatchFailure();
      const manager = browserAccounts();
      manager.rows[0].connected = true;
      const ask = vi.fn<AgentTransport["ask"]>()
        .mockRejectedValueOnce(failure)
        .mockRejectedValueOnce(failure)
        .mockResolvedValueOnce('{"answer":"The request finished."}');
      const owner = copy("retry-owner");
      const make = () => new AssistantDomain(
        dir, crypto, async (scope) => JSON.stringify(scope),
        { ask, probe: async () => ({ available: true, message: "ok" }) },
        undefined, undefined, manager,
      );
      let domain = make();
      const prompt: AssistantPrompt = {
        ...input("Investigate the fixture."),
        attachments: [{ kind: "fragment", title: "run.log", text: "fixture evidence" }],
        operationMode: mode,
        autonomous: true,
        locale: "en",
      };
      try {
        const profile = await domain.saveConnection(chatGPTConnection);
        const opened = await domain.open(owner, profile.id);
        const failed = await domain.send(opened.handle, opened.generation, prompt);
        expect(failed.retry).toMatchObject({ id: expect.any(String), messageIndex: 1, reason });
        expect(failed.messages.map(({ role }) => role)).toEqual(["user", "assistant"]);
        expect(failed.messages[0]).toMatchObject({ text: prompt.question, attachments: prompt.attachments });
        expect(ask).toHaveBeenCalledOnce();

        await domain.saveComposer(opened.handle, opened.generation, input("A separate unsent draft"));
        domain.dispose();
        domain = make();
        const reopened = await domain.open(owner, profile.id);
        expect(reopened.retry).toEqual(failed.retry);
        expect(ask).toHaveBeenCalledOnce();

        const stillFailed = await domain.retry(reopened.handle, reopened.generation, reopened.retry!.id);
        expect(stillFailed.retry).toEqual(failed.retry);
        expect(stillFailed.messages).toHaveLength(2);
        expect(stillFailed.composer?.question).toBe("A separate unsent draft");

        const done = await domain.retry(reopened.handle, reopened.generation, reopened.retry!.id);
        expect(done.retry).toBeUndefined();
        expect(done.messages).toHaveLength(2);
        expect(done.messages[0]).toEqual(failed.messages[0]);
        expect(done.messages[1]).toMatchObject({ text: "The request finished." });
        expect(done.composer?.question).toBe("A separate unsent draft");
        expect(ask).toHaveBeenCalledTimes(3);
        for (const [, retriedPrompt] of ask.mock.calls.slice(1)) {
          expect(retriedPrompt).toMatchObject({
            question: prompt.question, attachments: prompt.attachments, locale: prompt.locale, autonomous: true,
          });
          expect(retriedPrompt.operationMode).toBe(mode === "plan" ? "plan" : undefined);
        }
        await expect(domain.retry(reopened.handle, reopened.generation, reopened.retry!.id)).rejects.toThrow();
        expect(ask).toHaveBeenCalledTimes(3);
      } finally {
        domain.dispose();
      }
    },
  );

  it("preserves a request blocked before the adapter so reconnecting the same account can retry it", async () => {
    const manager = browserAccounts();
    manager.rows[0].connected = true;
    const ask = vi.fn<AgentTransport["ask"]>(async () => '{"answer":"Connected again."}');
    const domain = new AssistantDomain(
      dir, crypto, async (scope) => JSON.stringify(scope),
      { ask, probe: async () => ({ available: true, message: "ok" }) },
      undefined, undefined, manager,
    );
    try {
      const profile = await domain.saveConnection(chatGPTConnection);
      const chat = await domain.open("project", profile.id);
      manager.rows[0].connected = false;

      const deferred = await domain.send(chat.handle, chat.generation, input("Keep this input."));
      expect(deferred.retry).toMatchObject({ messageIndex: 1, reason: t("assistantHost.connectChatGPT") });
      expect(ask).not.toHaveBeenCalled();
      expect((await domain.open("project", profile.id)).retry).toEqual(deferred.retry);

      expect(await domain.signInChatGPTAccount(accountA)).toMatchObject({ id: accountA, linked: true });
      const completed = await domain.retry(deferred.handle, deferred.generation, deferred.retry!.id);
      expect(completed.retry).toBeUndefined();
      expect(completed.messages.map(({ text }) => text)).toEqual(["Keep this input.", "Connected again."]);
      expect(ask).toHaveBeenCalledOnce();
    } finally {
      domain.dispose();
    }
  });

  it("keeps the retry ticket inside its workspace and prevents concurrent execution", async () => {
    const failure = await beforeDispatchFailure();
    const manager = browserAccounts();
    manager.rows[0].connected = true;
    let finish!: () => void, enter!: () => void;
    const started = new Promise<void>((resolve) => { enter = resolve; });
    const released = new Promise<void>((resolve) => { finish = resolve; });
    const ask = vi.fn<AgentTransport["ask"]>()
      .mockRejectedValueOnce(failure)
      .mockImplementationOnce(async () => {
        enter();
        await released;
        return '{"answer":"Completed once."}';
      });
    const domain = new AssistantDomain(
      dir, crypto, async (scope) => JSON.stringify(scope),
      { ask, probe: async () => ({ available: true, message: "ok" }) },
      undefined, undefined, manager,
    );
    try {
      const profile = await domain.saveConnection(chatGPTConnection);
      const active = await domain.open("project-one", profile.id);
      const other = await domain.open("project-two", profile.id);
      const otherProfile = await domain.saveConnection({ ...chatGPTConnection, name: "Other profile" });
      const otherChat = await domain.open("project-one", otherProfile.id);
      const failed = await domain.send(active.handle, active.generation, input("Test one writer"));
      const ticket = failed.retry!.id;
      await expect(domain.retry(other.handle, other.generation, ticket)).rejects.toThrow();
      await expect(domain.retry(otherChat.handle, otherChat.generation, ticket)).rejects.toThrow();
      await expect(domain.retry(active.handle, active.generation + 1, ticket)).rejects.toThrow();
      expect(ask).toHaveBeenCalledOnce();

      const retried = domain.retry(active.handle, active.generation, ticket, randomUUID());
      await started;
      await expect(domain.retry(active.handle, active.generation, ticket, randomUUID())).rejects.toThrow();
      finish();
      expect((await retried).messages.at(-1)).toMatchObject({ text: "Completed once." });
      expect(ask).toHaveBeenCalledTimes(2);
      const reset = await domain.clear(active.handle, active.generation);
      await expect(domain.retry(reset.handle, reset.generation, ticket)).rejects.toThrow();
      expect(ask).toHaveBeenCalledTimes(2);
    } finally {
      finish();
      domain.dispose();
    }
  });

  it("clears the not-sent status if the retry then fails after tool work", async () => {
    const failure = await beforeDispatchFailure();
    const manager = browserAccounts();
    manager.rows[0].connected = true;
    const read = vi.fn(async () => ({ inspected: true }));
    const ask = vi.fn<AgentTransport["ask"]>()
      .mockRejectedValueOnce(failure)
      .mockImplementationOnce(async (_p, _input, _memory, _signal, tools) => {
        await tools!.call("workspace_read", {});
        throw new Error("Connection dropped after the tool returned");
      });
    const domain = new AssistantDomain(
      dir, crypto, async (scope) => JSON.stringify(scope),
      { ask, probe: async () => ({ available: true, message: "ok" }) },
      () => ({
        list: [{ name: "workspace_read", description: "Inspect fixture", inputSchema: {} }],
        call: read,
      }),
      undefined, manager,
    );
    try {
      const profile = await domain.saveConnection(chatGPTConnection);
      const chat = await domain.open("project", profile.id);
      const deferred = await domain.send(chat.handle, chat.generation, input("Inspect its contents"));
      expect(deferred.messages.at(-1)?.text).toBe(t("assistantHost.requestNotSent"));
      await expect(domain.retry(chat.handle, chat.generation, deferred.retry!.id))
        .rejects.toThrow("Connection dropped after the tool returned");
      const reopened = await domain.open("project", profile.id);
      expect(reopened.retry).toBeUndefined();
      expect(reopened.messages).toHaveLength(2);
      expect(reopened.messages.at(-1)?.text).toBe(t("assistantHost.incompleteTurn"));
      expect(read).toHaveBeenCalledOnce();
      expect(ask).toHaveBeenCalledTimes(2);
    } finally {
      domain.dispose();
    }
  });

  it("does not offer whole-turn retry after an admitted tool already did work", async () => {
    const failure = await beforeDispatchFailure();
    const manager = browserAccounts();
    manager.rows[0].connected = true;
    const read = vi.fn(async () => ({ inspected: true }));
    const ask = vi.fn<AgentTransport["ask"]>(async (_p, _input, _memory, _signal, tools) => {
      await tools!.call("workspace_read", {});
      throw failure;
    });
    const domain = new AssistantDomain(
      dir, crypto, async (scope) => JSON.stringify(scope),
      { ask, probe: async () => ({ available: true, message: "ok" }) },
      () => ({
        list: [{ name: "workspace_read", description: "Inspect fixture", inputSchema: {} }],
        call: read,
      }),
      undefined, manager,
    );
    try {
      const profile = await domain.saveConnection(chatGPTConnection);
      const chat = await domain.open("project", profile.id);
      await expect(domain.send(chat.handle, chat.generation, input("Inspect its contents"))).rejects.toThrow(reason);
      expect((await domain.open("project", profile.id)).retry).toBeUndefined();
      expect(read).toHaveBeenCalledOnce();
      expect(ask).toHaveBeenCalledOnce();
    } finally {
      domain.dispose();
    }
  });
});

describe("explicit finish from collected evidence", () => {
  async function fixture() {
    const { AssistantInferenceError } =
      await import("../src/host/assistant/inference-error");
    const manager = browserAccounts();
    manager.rows[0].connected = true;
    const root = copy("workspace"),
      neighbour = copy("neighbour");
    let owner = "v1",
      permitted = true,
      work = 0;
    const answer = vi.fn<NonNullable<AgentTransport["finishFromEvidence"]>>(
      async () => "Summary",
    );
    const ask = vi.fn<AgentTransport["ask"]>(
      async (_p, _input, _memory, _signal, tools) => {
        for (let index = 0; index < 40; index++)
          await tools!.call(
            index === 13 ? "workspace_replace" : "workspace_read",
            { index },
          );
        throw new AssistantInferenceError("Normalized failure", permitted);
      },
    );
    const create = () =>
      new AssistantDomain(
        dir,
        crypto,
        async (s) => owner + JSON.stringify(s),
        {
          ask,
          finishFromEvidence: answer,
          probe: async () => ({ available: true, message: "ok" }),
        },
        (_scope, _approve, _signal, _verify, durable) => ({
          list: ["workspace_read", "workspace_replace"].map((name) => ({
            name,
            description: "Fixture",
            inputSchema: {},
          })),
          call: async (name, args, _signal, receipt) => {
            work++;
            const n = (args as { index: number }).index;
            const proof = JSON.stringify(
              name === "workspace_replace"
                ? { operation: name, path: "changed.yml", written: true }
                : { operation: name, path: "read.yml", read: true },
            );
            await durable(proof);
            receipt?.(proof);
            return name === "workspace_replace"
              ? { replaced: true }
              : {
                  text: "evidence-" + n,
                  token: "synthetic-private-value",
                  note: "Bearer synthetic-private-token",
                  value: "synthetic-private-environment",
                  trace: "embedded Z~ credential",
                };
          },
        }),
        undefined,
        manager,
      );
    const domain = create(),
      p = await domain.saveConnection({
        ...chatGPTConnection,
        env: {
          TEST_VALUE: "synthetic-private-environment", PROJECT_DEBUG: "1", SERVICE_TOKEN: "Z~",
          TEST_DATA: "synthetic-private-value", TEST_HEADER: "synthetic-private-token",
        },
        secretEnvKeys: ["TEST_VALUE", "SERVICE_TOKEN", "TEST_DATA", "TEST_HEADER"],
      });
    const chat = await domain.open(root, p.id);
    const q = {
      ...input("Trace 1 issue"),
      intent: "project.document.pipeline",
      locale: "ru" as const,
    };
    const send = () => domain.send(chat.handle, 0, q, randomUUID());
    const open = () => domain.open(root, p.id);
    return {
      domain,
      chat,
      p,
      root,
      neighbour,
      q,
      create,
      ask,
      answer,
      send,
      open,
      calls: () => work,
      changeOwner: () => {
        owner = "v2";
      },
      disallow: () => {
        permitted = false;
      },
    };
  }
  it.each(["detached", "early-reply", "network", "policy"] as const)(
    "offers text-only recovery of an approved action immediately, without replay (%s)",
    async (failureKind) => {
      const { AssistantInferenceError } = await import("../src/host/assistant/inference-error");
      const manager = browserAccounts();
      manager.rows[0].connected = true;
      const scope = copy("workspace");
      const file = "approved.txt";
      const operation = "workspace_replace";
      const proof = JSON.stringify({ operation, path: file, written: true });
      const controller = new AbortController();
      let shown!: () => void;
      const published = new Promise<void>((resolve) => { shown = resolve; });
      const mutate = vi.fn(async () => ({ path: file, replaced: true }));
      const complete = vi.fn<NonNullable<AgentTransport["finishFromEvidence"]>>(
        async () => "The approved file was updated; here is the result.",
      );
      const ask = vi.fn<AgentTransport["ask"]>(async (...args) => {
        const [profile, , , modelSignal, tools] = args;
        expect(profile.model).toBe("");
        args[8]?.(modelA.id);
        const pending = tools!.call(operation, {}, controller.signal);
        void pending.catch(() => {});
        await published;
        if (failureKind === "early-reply") return '{"answer":"The file was not yet updated."}';
        if (failureKind === "network") throw new AssistantInferenceError("Provider was interrupted.", true, modelA.id);
        if (failureKind === "policy") throw new AssistantInferenceError("Provider declined the request.", false, modelA.id);
        if (!modelSignal.aborted)
          await new Promise<void>((resolve) => modelSignal.addEventListener("abort", () => resolve(), { once: true }));
        // This is a result of Desktop closing only the stale channel, not a
        // user Stop or a provider refusing further inference.
        throw new AssistantInferenceError("Old model channel cancelled.", false, modelA.id);
      });
      const domain = new AssistantDomain(dir, crypto, async () => "workspace owner",
        { ask, finishFromEvidence: complete, probe: async () => ({ available: true, message: "ok" }) },
        (_scope, approve, _signal, verify, durable) => ({
          list: [{ name: operation, description: "Replace file", inputSchema: {} }],
          call: async (_name, _args, signal, observe) => {
            const decision = approve({ label: operation, path: file, detail: "One verified edit", mutates: true }, signal);
            shown();
            if (!(await decision)) throw Error("declined");
            await verify();
            const result = await mutate();
            await durable(proof);
            observe?.(proof);
            return result;
          },
        }),
        undefined, undefined, { accounts: manager, hasSaved: async () => false },
      );
      try {
        const profile = await domain.saveConnection({
          name: "session", auth: "chatgpt", agent: "codex", endpoint: "", model: "", lifetime: "session",
        });
        await domain.linkChatGPT(profile.id);
        const chat = await domain.open(scope, profile.id);
        const sent = domain.send(chat.handle, chat.generation, input("Investigate the issue and edit the file."), randomUUID());
        void sent.catch(() => {});
        await published;
        if (failureKind === "detached") controller.abort();
        const [review] = await domain.permissions(chat.handle, chat.generation);
        await domain.decide(chat.handle, chat.generation, review.id, true);
        const interrupted = await sent;
        const local = interrupted.messages.at(-1)!;
        expect(local.receipts).toEqual([proof]);
        expect(local.text).toContain(t("assistantHost.confirmedActionCompleted"));
        expect(complete).not.toHaveBeenCalled();
        if (failureKind === "policy") {
          expect(local.text).toContain("Provider declined the request.");
          expect(interrupted.recovery).toBeUndefined();
        } else {
          expect(interrupted.recovery).toMatchObject({ messageIndex: 1 });
          expect((await domain.open(scope, profile.id)).recovery).toEqual(interrupted.recovery);
          manager.models.mockResolvedValue([modelB, modelA]);
          const final = await domain.finishFromEvidence(chat.handle, chat.generation, interrupted.recovery!.id);
          expect(complete.mock.calls[0][0].model).toBe(modelA.id);
          expect(complete.mock.calls[0][1].evidence).toContain("approved.txt");
          expect(final.messages).toHaveLength(2);
          expect(final.messages.at(-1)).toMatchObject({
            text: "The approved file was updated; here is the result.", receipts: [proof],
            toolActivity: local.toolActivity,
          });
        }
        expect(mutate).toHaveBeenCalledOnce();
        expect(ask).toHaveBeenCalledOnce();
      } finally {
        controller.abort();
        domain.dispose();
      }
    },
  );

  it("reuses 40 confirmed results without another tool execution; replaces only the original message", async () => {
    const f = await fixture();
    try {
      await expect(f.send()).rejects.toThrow("Normalized failure");
      const { recovery, messages } = await f.open();
      expect(recovery).toMatchObject({
        messageIndex: 1,
        reason: "Normalized failure",
      });
      expect(JSON.stringify(messages)).not.toContain("evidence-");
      await expect(
        f.domain.finishFromEvidence(f.chat.handle, 1, recovery!.id),
      ).rejects.toThrow();
      const other = await f.domain.open(f.neighbour, f.p.id);
      expect(other.recovery).toBeUndefined();
      await expect(
        f.domain.finishFromEvidence(other.handle, 0, recovery!.id),
      ).rejects.toThrow();
      const { AssistantInferenceError } =
        await import("../src/host/assistant/inference-error");
      f.answer.mockRejectedValueOnce(new AssistantInferenceError("Recovery was offline"));
      await expect(
        f.domain.finishFromEvidence(f.chat.handle, 0, recovery!.id),
      ).rejects.toThrow();
      expect((await f.open()).recovery).toEqual(recovery);
      const done = await f.domain.finishFromEvidence(
        f.chat.handle,
        0,
        recovery!.id,
      );
      expect(f.ask).toHaveBeenCalledTimes(1);
      expect(f.calls()).toBe(40);
      const packet = f.answer.mock.calls.at(-1)![1];
      expect(packet.question).toBe(f.q.question);
      expect(packet.locale).toBe("ru");
      expect(packet.evidence).toContain("evidence-0");
      expect(packet.evidence).toContain("evidence-19");
      expect(packet.evidence).toContain("evidence-39");
      expect(packet.evidence).not.toMatch(/synthetic-private|KEYCHAIN|Z~/);
      expect(done.messages).toHaveLength(2);
      expect(done.messages[1]).toMatchObject({
        text: "Summary",
        workspaceRead: true,
      });
      expect(done.messages[1].toolActivity).toHaveLength(40);
      expect(done.messages[1].receipts).toHaveLength(40);
      expect(packet.evidence).toContain("workspace_replace");
      expect(done.recovery).toBeUndefined();
      await expect(
        f.domain.finishFromEvidence(f.chat.handle, 0, recovery!.id),
      ).rejects.toThrow();
    } finally {
      f.domain.dispose();
    }
  });
  it("uses the same bounded conversation snapshot in the text-only finish", async () => {
    const f = await fixture();
    try {
      f.ask.mockResolvedValueOnce('{"answer":"Understood."}');
      await f.domain.send(f.chat.handle, 0, input("Always answer in Russian."));
      await expect(f.send()).rejects.toThrow("Normalized failure");
      const recovery = (await f.open()).recovery!;
      await f.domain.finishFromEvidence(f.chat.handle, 0, recovery.id);
      const history = f.ask.mock.calls[1][2];
      expect(JSON.stringify(history)).toContain("Always answer in Russian.");
      expect(f.answer.mock.lastCall![1].conversation).toEqual(history);
      expect(f.calls()).toBe(40);
      expect(f.ask).toHaveBeenCalledTimes(2);
    } finally { f.domain.dispose(); }
  });
  it("reissues only an explicit text-only recovery on undo without repeating any tool", async () => {
    const f = await fixture();
    try {
      await expect(f.send()).rejects.toThrow();
      const old = (await f.open()).recovery!;
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
      const reset = await f.domain.beginReset(f.chat.handle, 0);
      expect(JSON.stringify(reset)).not.toContain("evidence-");
      await expect(f.domain.finishFromEvidence(f.chat.handle, 0, old.id)).rejects.toThrow();
      const undo = f.domain.undoReset(f.chat.handle, 1, reset.resetUndo!.token);
      vi.advanceTimersByTime(5000); // admitted click is not late just because owner checks take time
      const restored = await undo;
      expect(restored.recovery).toMatchObject({ messageIndex: 1 });
      expect(restored.recovery!.id).not.toBe(old.id);
      expect(f.answer).not.toHaveBeenCalled();
      await f.domain.finishFromEvidence(f.chat.handle, 1, restored.recovery!.id);
      expect(f.answer).toHaveBeenCalledOnce();
      expect(f.calls()).toBe(40);
    } finally { f.domain.dispose(); vi.useRealTimers(); }
  });
  it("keeps evidence off disk and fences stale generations, physical owners and policy refusals", async () => {
    const f = await fixture();
    const reopened = f.create();
    try {
      await expect(f.send()).rejects.toThrow();
      const id = (await f.open()).recovery!.id;
      expect((await reopened.open(f.root, f.p.id)).recovery).toBeUndefined();
      await f.domain.clear(f.chat.handle, 0);
      expect((await f.open()).recovery).toBeUndefined();
      await expect(
        f.domain.finishFromEvidence(f.chat.handle, 0, id),
      ).rejects.toThrow();
      await expect(
        f.domain.send(f.chat.handle, 1, f.q, randomUUID()),
      ).rejects.toThrow();
      const next = (await f.open()).recovery!.id;
      f.changeOwner();
      await expect(
        f.domain.finishFromEvidence(f.chat.handle, 1, next),
      ).rejects.toThrow();
      const c = await f.open();
      expect(c.recovery).toBeUndefined();
      f.disallow();
      await expect(
        f.domain.send(c.handle, c.generation, f.q, randomUUID()),
      ).rejects.toThrow();
      expect((await f.open()).recovery).toBeUndefined();
      expect(f.answer).not.toHaveBeenCalled();
    } finally {
      f.domain.dispose();
      reopened.dispose();
    }
  });
  it("cannot revive cleared or stopped synthesis even when transport ignores cancellation", async () => {
    const f = await fixture();
    try {
      await expect(f.send()).rejects.toThrow();
      const id = (await f.open()).recovery!.id;
      for (const clear of [false, true]) {
        let release!: () => void;
        const wait = new Promise<void>((r) => {
          release = r;
        });
        let late!: (text: string) => void;
        f.answer.mockImplementationOnce(
          async (_p, _input, _signal, preview) => {
            late = preview!;
            late("progress");
            await wait;
            late("late answer");
            return "must not be saved";
          },
        );
        const token = randomUUID();
        const pending = f.domain.finishFromEvidence(
          f.chat.handle,
          0,
          id,
          token,
        );
        const stopped = expect(pending).rejects.toThrow();
        try {
          await vi.waitFor(async () => {
            expect(
              (await f.domain.progress(f.chat.handle, 0, token))?.text,
            ).toBe("progress");
          });
          await expect(
            f.domain.finishFromEvidence(f.chat.handle, 0, id),
          ).rejects.toThrow();
          if (clear) await f.domain.clear(f.chat.handle, 0);
          else await f.domain.cancel(f.chat.handle, 0, token);
          late("do not expose");
          expect(await f.domain.progress(f.chat.handle, 0, token)).toBeNull();
        } finally {
          release();
        }
        await stopped;
        const reopened = await f.open();
        expect(JSON.stringify(reopened)).not.toMatch(
          /late answer|must not be saved/,
        );
        if (clear) expect(reopened.messages).toHaveLength(0);
        else expect(reopened.recovery?.id).toBe(id);
      }
      expect(f.calls()).toBe(40);
    } finally {
      f.domain.dispose();
    }
  });
  it("does not synthesize for a different account/model and drops a checkpoint when a new turn supersedes it", async () => {
    const f = await fixture();
    try {
      await expect(f.send()).rejects.toThrow();
      const id = (await f.open()).recovery!.id;
      const other = await f.domain.saveConnection({
        ...chatGPTConnection,
        name: "other profile",
      });
      const otherChat = await f.domain.open(f.root, other.id);
      await expect(
        f.domain.finishFromEvidence(otherChat.handle, 0, id),
      ).rejects.toThrow();
      await f.domain.saveConnection({
        ...chatGPTConnection,
        id: f.p.id,
        model: modelB.id,
      });
      expect((await f.open()).recovery).toBeUndefined();
      await expect(
        f.domain.finishFromEvidence(f.chat.handle, 0, id),
      ).rejects.toThrow();
      f.ask.mockResolvedValueOnce('{"answer":"new result"}');
      await f.send();
      await f.domain.saveConnection({ ...chatGPTConnection, id: f.p.id });
      await expect(
        f.domain.finishFromEvidence(f.chat.handle, 0, id),
      ).rejects.toThrow();
      expect(f.answer).not.toHaveBeenCalled();
    } finally {
      f.domain.dispose();
    }
  });
  it("pins the actual inferred model when the next model catalogue changes order", async () => {
    const { AssistantInferenceError } =
      await import("../src/host/assistant/inference-error");
    const manager = browserAccounts();
    let catalogue = [modelA, modelB];
    const finish = vi.fn<NonNullable<AgentTransport["finishFromEvidence"]>>(
      async (p) => {
        expect(p.model).toBe(modelA.id);
        return "Recovered";
      },
    );
    const invoke = vi.fn(async () => ({ lines: ["verified line"] }));
    let providerModel: string | undefined;
    const domain = new AssistantDomain(
      dir,
      crypto,
      async () => "physical",
      {
        ask: async (p, _q, _m, _s, tools) => {
          expect(p.model).toBe("");
          await tools!.call("git_status", {});
          throw new AssistantInferenceError(
            "Normalized failure",
            true,
            providerModel,
          );
        },
        probe: async () => ({ available: true, message: "ok" }),
        finishFromEvidence: finish,
      },
      (_scope, _ap, _signal, _verify, durable) => ({
        list: [{ name: "git_status", description: "status", inputSchema: {} }],
        call: async (_name, _args, _sig, receipt) => {
          const r = JSON.stringify({ operation: "git_status", read: true });
          await durable(r);
          receipt?.(r);
          return invoke();
        },
      }),
      undefined,
      undefined,
      { accounts: manager, hasSaved: async () => false },
    );
    try {
      const profile = await domain.saveConnection({
        name: "temp",
        auth: "chatgpt",
        agent: "codex",
        lifetime: "session",
        endpoint: "",
        model: "",
      });
      await domain.linkChatGPT(profile.id);
      const scope = copy("workspace");
      const chat = await domain.open(scope, profile.id);
      for (const actual of [undefined, "invalid model/\n", catalogue[0].id]) {
        providerModel = actual;
        await expect(
          domain.send(chat.handle, 0, input("Trace"), randomUUID()),
        ).rejects.toThrow("Normalized failure");
        const row = (await domain.open(scope, profile.id)).recovery;
        if (actual === modelA.id) {
          catalogue = [modelB, modelA];
          manager.models.mockResolvedValue(catalogue);
          expect(row).toBeDefined();
          const done = await domain.finishFromEvidence(chat.handle, 0, row!.id);
          expect(done.messages.at(-1)?.text).toBe("Recovered");
        } else expect(row).toBeUndefined();
      }
      expect(finish).toHaveBeenCalledOnce();
      expect(invoke).toHaveBeenCalledTimes(3);
    } finally {
      domain.dispose();
    }
  });
  it("keeps a refusal, already performed work, and no new finish capability on a policy denial from synthesis", async () => {
    const f = await fixture();
    const { AssistantInferenceError } =
      await import("../src/host/assistant/inference-error");
    try {
      await expect(f.send()).rejects.toThrow();
      const id = (await f.open()).recovery!.id;
      f.answer.mockRejectedValueOnce(
        new AssistantInferenceError("Policy decision", false),
      );
      await expect(
        f.domain.finishFromEvidence(f.chat.handle, 0, id),
      ).rejects.toThrow("Policy decision");
      expect((await f.open()).recovery).toBeUndefined();
      await expect(
        f.domain.finishFromEvidence(f.chat.handle, 0, id),
      ).rejects.toThrow();
      expect(f.calls()).toBe(40);
      expect((await f.open()).messages.at(-1)?.toolActivity).toHaveLength(40);
    } finally {
      f.domain.dispose();
    }
  });
  it("fences a model change during synthesis even after switching back", async () => {
    const f = await fixture();
    try {
      await expect(f.send()).rejects.toThrow();
      const id = (await f.open()).recovery!.id;
      let release!: () => void;
      const wait = new Promise<void>((r) => {
        release = r;
      });
      f.answer.mockImplementationOnce(async () => {
        await wait;
        return "old model result";
      });
      const pending = expect(
        f.domain.finishFromEvidence(f.chat.handle, 0, id),
      ).rejects.toThrow();
      try {
        await vi.waitFor(() => expect(f.answer).toHaveBeenCalledOnce());
        await f.domain.saveConnection({
          ...chatGPTConnection,
          id: f.p.id,
          model: modelB.id,
        });
        await f.domain.saveConnection({ ...chatGPTConnection, id: f.p.id });
      } finally {
        release();
      }
      await pending;
      expect((await f.open()).recovery).toBeUndefined();
      expect((await f.open()).messages[1].text).not.toContain(
        "old model result",
      );
    } finally {
      f.domain.dispose();
    }
  });
  it("keeps only verified bounded, sanitized output and reports omitted facts explicitly", async () => {
    const { AssistantTurnEvidence } =
      await import("../src/host/assistant/turn-evidence");
    const e = new AssistantTurnEvidence(["injected-secret", "never-expose"]);
    e.record("workspace_read", undefined, "not verified");
    e.record(
      "workspace_read",
      '{"operation":"git_status","read":true}',
      "wrong tool",
    );
    expect(e.snapshot()).toBeUndefined();
    for (let i = 0; i < 100; i++) {
      e.record(
        "workspace_read",
        JSON.stringify({
          operation: "workspace_read",
          path: "same.yml",
          read: true,
        }),
        {
          before: "injected-secret",
          secret: "never-expose",
          pattern: "APP_TOKEN=Harmless",
          text: "😀".repeat(4_000) + i,
        },
      );
    }
    const s = e.snapshot()!;
    expect(Buffer.byteLength(s)).toBeLessThanOrEqual(65536);
    expect(s).not.toMatch(
      /injected-secret|never-expose|not verified|wrong tool/,
    );
    expect(s).toContain("APP_TOKEN=Harmless");
    const compact = JSON.parse(s);
    expect(compact.results.length + compact.omitted).toBe(100);
    expect(compact.results[0].shortened).toBe(true);
  });
});

describe("conversation context across Desktop restarts", () => {
  const screen = (question: string, section: "Pipelines" | "History" = "Pipelines") => ({
    ...input(question),
    attachments: [{
      kind: "screen",
      title: t("assistant.screen"),
      text: t("assistant.route.project-settings") + " / " +
        t(section === "History" ? "project.history" : "project.pipelines") +
        " · " + t("assistant.original"),
    }],
  });

  it.each([false, true])("delivers the full visible review on a bare confirmation after reopening, without replaying tools (workspace read: %s)", async privateSource => {
    const contracts = Array.from({ length: 30 }, (_, index) =>
      `Источник ${index + 1}: исполнитель извлекает ссылку и контрольную сумму; проверяющий сопоставляет их с исходным изменением. При неполной выдаче стадия записи не запускается.`
    ).join("\n");
    const first = "Схема v1: прочитать задачу, собрать связанные изменения и подготовить обновление.\n" + contracts;
    const revision = [
      "Схема v2 — дополнение описания по MR и коммитам.",
      "load-issue проверяет ссылку, извлекает ключ и передаёт issue.json с исходным описанием и ревизией.",
      "collect-mrs читает связанные MR и коммиты, сохраняет SHA и ссылки на подтверждения; отсутствие страницы не считается пустым списком.",
      "draft-description готовит description.json с предлагаемым блоком и ревизией. Её evidence-reviewer возвращает неподтверждённые утверждения владельцу стадии.",
      "update-issue записывает проверенный блок в тестовый трекер и перечитывает карточку; несовпадение ревизии блокирует запись.",
      contracts,
      "Подтвердите схему. Она предполагает запись, а не только предпросмотр Markdown.",
    ].join("\n\n");
    expect(revision.length).toBeGreaterThan(600); // A normal chat reply, longer than a question card.
    expect(Buffer.byteLength(first + revision)).toBeGreaterThan(14 * 1024); // Former unconditional cap.
    const rawAttachment = "PRIVATE_ATTACHMENT_BODY_784";
    const rawResult = "PRIVATE_WORKSPACE_READ_592";
    const tool = privateSource ? "workspace_read" : "read_pipeline_authoring_guide";
    const read = vi.fn(async () => privateSource ? { text: rawResult } : { guide: "GUIDE_ONLY_RETURN_MARKER" });
    const ask = vi.fn<AgentTransport["ask"]>(async (_p, prompt, _context, _signal, tools) => {
      if (prompt.question === "Design the pipeline.") {
        await tools!.call(tool, {});
        return JSON.stringify({ answer: first });
      }
      if (prompt.question === "Include commits and check the revision before writing.") {
        await tools!.call(tool, {});
        return JSON.stringify({ answer: revision });
      }
      return '{"answer":"OK"}';
    });
    const make = () => new AssistantDomain(dir, crypto, async scope => JSON.stringify(scope),
      { ask, probe: async () => ({ available: true, message: "ok" }) },
      () => ({ list: [{ name: tool, description: "Fixture read", inputSchema: {} }], call: read }));
    let domain = make();
    try {
      const profile = await domain.saveConnection(base);
      const topic = copy("alpha");
      let chat = await domain.open(topic, profile.id);
      const prompt = { ...input("Design the pipeline."), intent: "project.document.catalog.pipeline",
        attachments: privateSource ? [{ kind: "fragment", title: "Fixture context", text: rawAttachment }]
          : [{ kind: "pipeline", title: ".goga/pipelines/", text: ".goga/pipelines/" }] };
      await domain.send(chat.handle, chat.generation, prompt, randomUUID());
      const edit = "Include commits and check the revision before writing.";
      chat = await domain.send(chat.handle, chat.generation, { ...prompt, question: edit }, randomUUID());
      expect(chat.interaction).toBeUndefined();
      expect(Boolean(chat.messages.at(-1)?.workspaceRead)).toBe(privateSource);
      expect(chat.messages.at(-1)?.text).toBe(revision);
      if (privateSource) expect(chat.messages.at(-1)?.toolActivity).toEqual([
        expect.objectContaining({ name: tool, state: "completed" }),
      ]);
      domain.dispose();
      domain = make();
      chat = await domain.open(topic, profile.id);
      expect(chat.messages.map(m => m.text)).toEqual([prompt.question, first, edit, revision]);
      await domain.send(chat.handle, chat.generation, screen("Подтверждаю"));
      const memory = ask.mock.lastCall![2];
      expect(memory.compacted).toBe(false);
      expect(memory.recent.map(({ text }) => text)).toEqual([prompt.question, first, edit, revision]);
      expect(JSON.stringify(memory)).not.toMatch(/PRIVATE_ATTACHMENT_BODY_784|PRIVATE_WORKSPACE_READ_592|GUIDE_ONLY_RETURN_MARKER|toolActivity|workspace_read/);
      expect(read).toHaveBeenCalledTimes(2);
    } finally { domain.dispose(); }
  });

  it("keeps the opening request after a tool call and a section change without carrying old reads", async () => {
    const read = vi.fn(async () => ({ text: "PRIVATE_WORKSPACE_RESULT_MARKER" }));
    const ask = vi.fn<AgentTransport["ask"]>(async (_p, prompt, _history, _signal, tools) => {
      if (prompt.question.startsWith("Opening")) {
        await tools!.call("workspace_read", {});
        return '{"answer":"I checked the applicable configuration."}';
      }
      return prompt.question.startsWith("Options")
        ? '{"answer":"1. Keep the local copy. 2. Open an independent preview."}'
        : '{"answer":"done"}';
    });
    const domain = new AssistantDomain(
      dir, crypto, async (scope) => JSON.stringify(scope),
      { ask, probe: async () => ({ available: true, message: "ok" }) },
      () => ({ list: [{ name: "workspace_read", inputSchema: {}, description: "read" }], call: read }),
    );
    try {
      const account = await domain.saveConnection(base);
      const chat = await domain.open("A", account.id);
      await domain.send(chat.handle, chat.generation, screen("Opening instruction: answer in Russian."));
      await domain.send(chat.handle, chat.generation, screen("Options for the preview?", "History"));
      await domain.send(chat.handle, chat.generation, screen("Use the second option.", "History"));
      const memory = JSON.stringify(ask.mock.calls[2][2]);
      expect(memory).toContain("Opening instruction: answer in Russian.");
      expect(memory).toContain("I checked the applicable configuration.");
      expect(memory).toContain("1. Keep the local copy. 2. Open an independent preview.");
      expect(memory).not.toContain("PRIVATE_WORKSPACE_RESULT_MARKER");
      expect(read).toHaveBeenCalledOnce();
    } finally { domain.dispose(); }
  });

  it.each(["guide only", "workspace before guide", "workspace after guide"])(
    "retains the displayed design and the author's actual choice regardless of read order (%s)", async (order) => {
      const guide = "read_pipeline_authoring_guide";
      const projectFile = join(dir, "design.md");
      await writeFile(projectFile, "PRIVATE_PROJECT_EVIDENCE");
      const read = vi.fn(async () => ({ text: await readFile(projectFile, "utf8") }));
      const ask = vi.fn<AgentTransport["ask"]>(async (_p, prompt, _memory, _s, tools, _cwd, interaction) => {
        if (prompt.question === "Design a process.") {
          const inspect = () => tools!.call("workspace_read", { path: "design.md" });
          if (order === "workspace before guide") await inspect();
          await tools!.call(guide, {});
          if (order === "workspace after guide") await inspect();
          await interaction!.ask(interactiveChoice);
          return '{"answer":"Design decision recorded."}';
        }
        return '{"answer":"done"}';
      });
      const domain = new AssistantDomain(
        dir, crypto, async (scope) => JSON.stringify(scope),
        { ask, supportsUserQuestions: true, probe: async () => ({ available: true, message: "ok" }) },
        assistantExecutor({ assistantReadWorkspace: read } as unknown as Parameters<typeof assistantExecutor>[0]),
      );
      try {
        const profile = await domain.saveConnection(base);
        const chat = await domain.open("A", profile.id);
        const turn = domain.send(chat.handle, chat.generation, screen("Design a process."));
        void turn.catch(() => {});
        const q = await awaitUserQuestion(domain, chat.handle, chat.generation);
        await domain.answerQuestion(chat.handle, chat.generation, q.id, { action: "accept", optionIds: ["two"] });
        const reply = (await turn).messages.at(-1);
        expect(Boolean(reply?.workspaceRead)).toBe(order !== "guide only");
        await domain.send(chat.handle, chat.generation, screen("Which choice did I make?"));
        const memory = JSON.stringify(ask.mock.lastCall![2]);
        for (const expected of [interactiveChoice.prompt, "Second", "Design decision recorded."])
          expect(memory).toContain(expected);
        expect(memory).not.toMatch(/Start with the author, not with YAML|PRIVATE_PROJECT_EVIDENCE/);
        expect(read).toHaveBeenCalledTimes(order === "guide only" ? 0 : 1);
      } finally { domain.dispose(); }
    },
  );

  it("remembers the displayed question, selected label and own words, never unselected options or a raw read", async () => {
    const ask = vi.fn<AgentTransport["ask"]>(async (_p, prompt, _history, _signal, tools, _cwd, interaction) => {
      if (prompt.question === "Decide after reading the private file.") {
        await tools!.call("workspace_read", {});
        expect(await interaction!.ask({
          prompt: "Use the existing retention rule?",
          mode: "multiple",
          options: [{ id: "reuse", label: "Reuse the rule" }, { id: "ignore", label: "Another rule" }],
          allowCustom: true,
        })).toEqual({ action: "accept", optionIds: ["reuse"], text: "My confirmed exception." });
      }
      return '{"answer":"done"}';
    });
    const domain = new AssistantDomain(
      dir, crypto, async (scope) => JSON.stringify(scope),
      { ask, supportsUserQuestions: true, probe: async () => ({ available: true, message: "ok" }) },
      () => ({ list: [{ name: "workspace_read", inputSchema: {}, description: "read" }], call: async () => "PRIVATE_ASK_CONTEXT" }),
    );
    try {
      const profile = await domain.saveConnection(base);
      const c = await domain.open("A", profile.id);
      const original = domain.send(c.handle, c.generation, screen("Decide after reading the private file."));
      void original.catch(() => {});
      const q = await awaitUserQuestion(domain, c.handle, c.generation);
      await domain.answerQuestion(c.handle, c.generation, q.id, {
        action: "accept", optionIds: ["reuse"], text: "My confirmed exception.",
      });
      await original;
      await domain.send(c.handle, c.generation, screen("What exception did I choose?"));
      const history = JSON.stringify(ask.mock.lastCall![2]);
      expect(history).toContain("My confirmed exception.");
      expect(history).toContain("Use the existing retention rule?");
      expect(history).toContain("Reuse the rule");
      expect(history).not.toMatch(/PRIVATE_ASK_CONTEXT|Another rule/);
    } finally { domain.dispose(); }
  });

  it("retrieves a middle-of-chat user choice and opening instruction after reopening Desktop, with no prior tool replays", async () => {
    const read = vi.fn(async () => ({ text: "UNSHARED_TOOL_RESULT_MARKER" }));
    const ask = vi.fn<AgentTransport["ask"]>(async (_p, prompt, memory, _signal, tools, _cwd, interaction) => {
      if (prompt.question === "Read the pipeline once.") {
        await tools!.call("workspace_read", {});
        return '{"answer":"Quartz handoff decision: the existing stage consumes the ledger as JSON, not Markdown."}';
      }
      if (prompt.question === "What was the Quartz handoff decision?") {
        const source = memory.matches.find(row => row.role === "assistant" && row.text.includes("Quartz handoff"))?.source;
        expect(source).toBe(4);
        const original = await tools!.call("read_conversation_message", { source });
        expect(original).toMatchObject({ source, role: "assistant",
          text: "Quartz handoff decision: the existing stage consumes the ledger as JSON, not Markdown." });
        expect(JSON.stringify(original)).not.toMatch(/UNSHARED_TOOL_RESULT_MARKER|private-config-marker|toolActivity/);
      }
      if (prompt.question === "What did we choose for Aurora and Quartz?")
        expect(tools?.list.map(tool => tool.name)).not.toContain("read_conversation_message");
      if (prompt.question === "Set the Aurora routing policy.") {
        const answer = await interaction!.ask({
          prompt: "Which routing lane should Aurora use?",
          mode: "single",
          options: [{ id: "blue", label: "Blue Ledger lane" }, { id: "gold", label: "Gold river lane" }],
          allowCustom: false,
        });
        expect(answer).toEqual({ action: "accept", optionIds: ["blue"] });
        return '{"answer":"I recorded your choice."}';
      }
      return '{"answer":"Reviewed the latest turn."}';
    });
    const make = () => new AssistantDomain(
      dir, crypto, async (scope) => JSON.stringify(scope),
      { ask, supportsUserQuestions: true, probe: async () => ({ available: true, message: "ok" }) },
      () => ({ list: [{ name: "workspace_read", inputSchema: {}, description: "read" }], call: read }),
    );
    let domain = make();
    try {
      const project = copy("A"), other = copy("B");
      const account = await domain.saveConnection({ ...base, env: { PRIVATE_VALUE: "private-config-marker" } });
      const separate = await domain.saveConnection({ ...base, name: "Separate account" });
      let chat = await domain.open(project, account.id);
      const send = (q: string, section?: "Pipelines" | "History") => domain.send(chat.handle, chat.generation, screen(q, section));
      await send("Always report reasoning in Russian. Keep existing test data.");
      await send("Read the pipeline once.");
      for (let i = 0; i < 4; i++) await send(`Explore archive sector ${i}: ${"An ordinary source description about the archival experiments. ".repeat(170)}`);
      const pending = send("Set the Aurora routing policy.");
      void pending.catch(() => {});
      const question = await awaitUserQuestion(domain, chat.handle, chat.generation);
      await domain.answerQuestion(chat.handle, chat.generation, question.id, { action: "accept", optionIds: ["blue"] });
      await pending;
      for (let i = 0; i < 18; i++) await send(`Explore later synthetic sector ${i}: ${"An unrelated performance note about build assets. ".repeat(205)}`);
      await send("This ordinary passage contains private-config-marker.");
      domain.dispose();
      domain = make();

      chat = await domain.open(project, account.id);
      expect(chat.messages).toHaveLength(52);
      expect(chat).not.toHaveProperty("clarifications");
      await send("Which routing lane did we choose for Aurora?", "History");
      const memory = ask.mock.lastCall![2];
      expect(memory).toMatchObject({
        compacted: true,
        matches: expect.arrayContaining([
          expect.objectContaining({ kind: "clarification", text: "Blue Ledger lane" }),
        ]),
      });
      const packed = JSON.stringify(memory);
      expect(packed).toContain("Always report reasoning in Russian. Keep existing test data.");
      expect(packed).toContain("Blue Ledger lane");
      expect(packed).not.toMatch(/UNSHARED_TOOL_RESULT_MARKER|private-config-marker|Gold river lane/);
      expect(read).toHaveBeenCalledOnce();

      await send("What was the Quartz handoff decision?", "History");
      expect(ask.mock.lastCall![2].matches).toContainEqual(expect.objectContaining({
        role: "assistant", source: 4,
        text: "Quartz handoff decision: the existing stage consumes the ledger as JSON, not Markdown.",
      }));
      expect(read).toHaveBeenCalledOnce(); // Retrieve the old answer, not the file that informed it.

      for (const c of [await domain.open(other, account.id), await domain.open(project, separate.id), await domain.clear(chat.handle, chat.generation)]) {
        await domain.send(c.handle, c.generation, screen("What did we choose for Aurora and Quartz?", "History"));
        expect(JSON.stringify(ask.mock.lastCall![2])).not.toMatch(/Blue Ledger lane|Always report reasoning|the ledger as JSON/);
      }
      expect(read).toHaveBeenCalledOnce();
    } finally { domain.dispose(); }
  });
});

it.each([
  ["screen.help", undefined, true, true],
  ["screen.help", "auto", true, true],
  ["screen.help", "plan", false, false],
  ["project.document.catalog.pipeline", undefined, true, true],
  ["project.document.catalog.pipeline", undefined, true, false],
  ["project.document.catalog.pipeline", "auto", true, true],
  ["project.document.catalog.pipeline", "plan", false, false],
  ["project.document.catalog.workflow", "auto", true, true],
  ["project.document", undefined, true, false],
] as const)("gates a pipeline creation from %s in mode %s through the current Desktop permission (approval %s)", async (intent, mode, offered, allow) => {
  const operation = "create_project_pipeline";
  const path = ".goga/pipelines/debug.yml";
  const saved = vi.fn();
  const scope = copy("owner");
  const domain = new AssistantDomain(dir, crypto, async (value) => JSON.stringify(value), {
    async ask(_connection, _request, _memory, _signal, tools) {
      const names = tools!.list.map((tool) => tool.name);
      expect(names.includes(operation)).toBe(offered);
      expect(names.includes("workspace_replace")).toBe(mode !== "plan");
      if (!offered || !allow) await expect(tools!.call(operation, {})).rejects.toThrow();
      else await tools!.call(operation, {});
      return JSON.stringify({ answer: "done", proposal: { name: "debug", text: "stages: []" } });
    },
    probe: async () => ({ available: true, message: "ready" }),
  }, (_scope, approve) => ({
    list: [operation, "workspace_replace"].map((name) => ({ name, description: name, inputSchema: {} })),
    async call() {
      if (await approve({ label: operation, path, detail: "Synthetic YAML", mutates: true })) {
        saved();
        return { path, created: true };
      }
      throw Error("not approved");
    },
  }), undefined, undefined, undefined, async () => ({ path: "/synthetic/owner", dev: 1n, ino: 2n }));
  try {
    const connection = await domain.saveConnection(base);
    const chat = await domain.open(scope, connection.id);
    const sent = domain.send(chat.handle, chat.generation, { ...input("Create the debug pipeline"), intent,
      ...(mode !== undefined && { operationMode: mode }),
    });
    void sent.catch(() => {});
    if (offered) {
      const ticket = await vi.waitFor(async () => {
        const rows = await domain.permissions(chat.handle, chat.generation);
        expect(rows).toHaveLength(1);
        return rows[0];
      });
      expect(ticket).toMatchObject({ label: operation, path, mutates: true });
      expect(ticket.automatic).toBe(mode === "auto" ? true : undefined);
      expect(saved).not.toHaveBeenCalled();
      await domain.decide(chat.handle, chat.generation, ticket.id, allow);
    }
    const completed = await sent;
    if (intent.startsWith("project.document") && (offered || mode === "plan"))
      expect(completed.messages.at(-1)).not.toHaveProperty("proposal");
    expect(saved).toHaveBeenCalledTimes(offered && allow ? 1 : 0);
  } finally {
    domain.dispose();
  }
});

it.each(["approve", "reject", "stop", "owner-changed", "owner-unavailable", "connected", "early-reply"] as const)(
  "keeps a manual decision owned by Desktop without a user wait deadline (%s)",
  async (decision) => {
    const operation = "workspace_replace";
    const path = "synthetic.txt";
    const result = { path, replaced: true };
    const receipt = JSON.stringify({ operation, path, written: true });
    const provider = new AbortController();
    let opened!: () => void;
    const waiting = new Promise<void>((resolve) => { opened = resolve; });
    let toolResult: Promise<unknown> | undefined;
    let owner = "original owner";
    let ownerMissing = false;
    const write = vi.fn();
    const ask = vi.fn<AgentTransport["ask"]>(async (_p, _request, _memory, _signal, tools) => {
      toolResult = tools!.call(operation, { path }, provider.signal);
      void toolResult.catch(() => {});
      if (decision === "connected") {
        await toolResult;
        return '{"answer":"Normal response after the review."}';
      }
      if (decision === "early-reply") {
        await waiting;
        return '{"answer":"The unapproved action succeeded."}';
      }
      await new Promise<void>((resolve) => provider.signal.addEventListener("abort", () => resolve(), { once: true }));
      // The MCP caller has disconnected. Starting another mutation in this
      // logical turn may not bypass the review that is already on screen.
      if (decision === "approve")
        await expect(tools!.call(operation, { path: "second.txt" })).rejects.toThrow();
      throw Error("adapter disconnected");
    });
    const domain = new AssistantDomain(dir, crypto, async () => {
      if (ownerMissing) throw Error("workspace disappeared");
      return owner;
    }, {
      ask, probe: async () => ({ available: true, message: "ready" }),
    }, (_scope, approve, turnSignal, verify, record) => ({
      list: [{ name: operation, description: operation, inputSchema: {} }],
      async call(_name, _args, requestSignal, onReceipt) {
        const accepted = approve({ label: operation, path, detail: "replace one word", mutates: true }, requestSignal);
        opened();
        if (!(await accepted)) throw Error("declined or cancelled");
        turnSignal.throwIfAborted();
        requestSignal?.throwIfAborted();
        await verify();
        write();
        onReceipt?.(receipt);
        await record(receipt);
        return result;
      },
    }));
    try {
      const profile = await domain.saveConnection(base);
      const chat = await domain.open(copy("A"), profile.id);
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
      const sent = domain.send(chat.handle, chat.generation, input("Replace a word."));
      void sent.catch(() => {});
      await waiting;
      if (decision !== "connected" && decision !== "early-reply") provider.abort();
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000);
      vi.useRealTimers();
      const [ticket] = await domain.permissions(chat.handle, chat.generation);
      expect(ticket).toMatchObject({ label: operation, path });
      expect(write).not.toHaveBeenCalled();
      if (decision === "stop" || decision === "owner-changed" || decision === "owner-unavailable") {
        if (decision === "stop") await domain.cancel(chat.handle, chat.generation);
        else {
          ownerMissing = decision === "owner-unavailable";
          if (!ownerMissing) owner = "replacement owner";
          await expect(domain.permissions(chat.handle, chat.generation)).resolves.toEqual([]);
        }
        await expect(domain.decide(chat.handle, chat.generation, ticket.id, true)).rejects.toThrow();
        await expect(sent).rejects.toThrow();
        await expect(toolResult).rejects.toThrow();
      } else {
        await domain.decide(chat.handle, chat.generation, ticket.id, decision !== "reject");
        await expect(domain.decide(chat.handle, chat.generation, ticket.id, true)).rejects.toThrow();
        const reply = (await sent).messages.at(-1);
        if (decision === "reject") {
          expect(reply?.text).toBe(t("assistantHost.confirmedActionDeclined"));
          expect(reply?.receipts).toBeUndefined();
          await expect(toolResult).rejects.toThrow();
        } else {
          expect(reply?.text).toBe(decision === "connected" ? "Normal response after the review." :
            t("assistantHost.confirmedActionCompleted"));
          expect(reply?.receipts).toEqual([receipt]);
          await expect(toolResult).resolves.toEqual(result);
        }
      }
      expect(write).toHaveBeenCalledTimes(["approve", "connected", "early-reply"].includes(decision) ? 1 : 0);
      expect(ask).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
      provider.abort();
      domain.dispose();
    }
  },
);

it("retains a verified pipeline creation published across a late cancellation without replay", async () => {
  const operation = "create_project_pipeline";
  const path = ".goga/pipelines/debug.yml";
  const receipt = JSON.stringify({ operation, path, created: true });
  const scope = copy("owner");
  const workdir = { path: "/synthetic/owner", dev: 1n, ino: 2n };
  let completeWrite!: () => void;
  const readyToReport = new Promise<void>((resolve) => { completeWrite = resolve; });
  let called: Promise<unknown> | undefined;
  const written = vi.fn();
  const domain = new AssistantDomain(dir, crypto, async (value) => JSON.stringify(value), {
    async ask(_connection, _prompt, _memory, turnSignal, tools) {
      called = tools!.call(operation, {});
      void called.catch(() => {});
      return new Promise<string>((_, reject) =>
        turnSignal.addEventListener("abort", () => reject(Error("stopped")), { once: true }));
    },
    probe: async () => ({ available: true, message: "ready" }),
  }, (_scope, approve, _signal, verify, record) => ({
    list: [{ name: operation, description: operation, inputSchema: {} }],
    async call(_actual, _args, _requestSignal, observed) {
      if (!(await approve({ label: operation, path, detail: "Synthetic YAML", mutates: true })))
        throw Error("not approved");
      await verify();
      written();
      // A file was already published; the receipt can arrive after ACP exits.
      await readyToReport;
      observed?.(receipt);
      await record(receipt);
      return { path, created: true };
    },
  }), undefined, undefined, undefined, async () => workdir);
  try {
    const profile = await domain.saveConnection(base);
    const chat = await domain.open(scope, profile.id);
    const sent = domain.send(chat.handle, chat.generation, input("Create the debug pipeline"), randomUUID());
    void sent.catch(() => {});
    const grant = await vi.waitFor(async () => {
      const [first] = await domain.permissions(chat.handle, chat.generation);
      expect(first).toBeDefined();
      return first;
    });
    await domain.decide(chat.handle, chat.generation, grant.id, true);
    await vi.waitFor(() => expect(written).toHaveBeenCalledOnce());
    await domain.cancel(chat.handle, chat.generation);
    await expect(sent).rejects.toThrow("stopped");
    completeWrite();
    await expect(called).resolves.toEqual({ path, created: true });
    const opened = await domain.open(scope, profile.id);
    expect(opened.messages.at(-1)?.receipts).toEqual([receipt]);
    expect(written).toHaveBeenCalledOnce();
  } finally {
    completeWrite();
    domain.dispose();
  }
});

it("persists the broker's safe failed pipeline tool reason without inventing a creation receipt", async () => {
  const { AssistantPipelineCreateError } = await import("../src/host/assistant/pipeline-create-error");
  const operation = "create_project_pipeline";
  const scope = copy("owner");
  const runtime: AgentTransport = {
    async ask(_connection, _prompt, _memory, _signal, tools) {
      await expect(tools!.call(operation, {})).rejects.toBeInstanceOf(AssistantPipelineCreateError);
      return '{"answer":"Nothing has been created."}';
    },
    probe: async () => ({ available: true, message: "ready" }),
  };
  const createDomain = () => new AssistantDomain(
    dir, crypto, async (value) => JSON.stringify(value), runtime,
    () => ({
      list: [{ name: operation, description: operation, inputSchema: {} }],
      async call() { throw new AssistantPipelineCreateError("invalid_yaml"); },
    }),
    undefined, undefined, undefined,
    async () => ({ path: "/synthetic/owner", dev: 1n, ino: 2n }),
  );
  let domain = createDomain();
  try {
    const profile = await domain.saveConnection(base);
    const chat = await domain.open(scope, profile.id);
    const sent = await domain.send(chat.handle, chat.generation, input("Create the debug pipeline"), randomUUID());
    expect(sent.messages.at(-1)?.receipts).toBeUndefined();
    const expected = [{ id: 1, name: operation, state: "failed", pipelineCreateFailure: "invalid_yaml" }];
    expect(sent.messages.at(-1)?.toolActivity).toEqual(expected);
    domain.dispose();
    domain = createDomain();
    const reopened = await domain.open(scope, profile.id);
    expect(reopened.messages.at(-1)?.toolActivity).toEqual(expected);
    expect(reopened.messages.at(-1)?.receipts).toBeUndefined();
  } finally {
    domain.dispose();
  }
});

it("releases only the selected Qwen model credential in Main and never to a retargeted endpoint", async () => {
  const d=new AssistantDomain(dir,crypto,async()=>"fixture",{} as AgentTransport);
  try {
    const p=await d.saveConnection({...base,env:{OPENAI_API_KEY:"fixture-key-one",UNRELATED:"other-key"}});
    const a=new AbortController();
    expect(await d.qwenOpenCodeCredential(p,a.signal)).toBe("fixture-key-one");
    const p2=await d.saveConnection({...base,id:p.id,name:"Cosmetic change"});
    expect(p2.providerRevision).toBe(p.providerRevision);
    const p3=await d.saveConnection({...base,id:p.id,envPatch:{OPENAI_API_KEY:"fixture-key-two"}});
    expect(p3.providerRevision).not.toBe(p.providerRevision);
    await expect(d.qwenOpenCodeCredential(p,a.signal)).rejects.toThrow();
    expect(await d.qwenOpenCodeCredential(p3,a.signal)).toBe("fixture-key-two");
    const local=await d.saveConnection({...base,id:p.id,endpoint:"http://127.0.0.1:9888/v1"});
    expect(await d.qwenOpenCodeCredential(local,a.signal)).toBeUndefined();
    await expect(d.qwenOpenCodeCredential({...local,endpoint:p.endpoint},a.signal)).rejects.toThrow();
    await expect(d.qwenOpenCodeCredential({...local,model:"other"},a.signal)).rejects.toThrow();
    a.abort();
    await expect(d.qwenOpenCodeCredential(local,a.signal)).rejects.toThrow();
    expect(JSON.stringify(await d.listConnections())).not.toMatch(/fixture-key|other-key/u);
  } finally {d.dispose();}
});

it.each([claudeAccount, customClaude])("keeps each simultaneous native $auth read vote after switching to Auto", async connection => {
  const scope = copy("parallel-reads");
  const {dev,ino} = await lstat(dir,{bigint:true});
  const decisions:boolean[]=[];
  const token=randomUUID();
  const ask:AgentTransport["ask"]=async (_profile,prompt,_history,signal) => {
    const grant=(label:string,detail:string,id:string) =>
      prompt.claudeNative!.approve({label,detail,mutates:false},signal,id);
    decisions.push(...await Promise.all([grant("read",'{ "file_path": "alpha.txt" }',"read1"),
      grant("grep",'{ "pattern": "fixture" }',"grep1")]));
    // In-flight approvals remain human decisions. A subsequent normal read
    // uses the current Auto preference without consuming either earlier vote.
    decisions.push(await grant("glob",'{ "pattern": "*.ts" }',"glob1"));
    return "Checked the recorded files.";
  };
  const domain=new AssistantDomain(dir,crypto,async()=>"parallel-reads",{
    ask,supportsClaudeStockWorkspace:true,supportsClaudeCustomStockWorkspace:true,supportsUserQuestions:true,
    probe:async()=>({available:true,message:"ok"}),
  },undefined,undefined,undefined,undefined,async()=>({path:dir,dev,ino}),undefined,
  {prepare:vi.fn(),execute:vi.fn()},undefined,async()=>true,undefined,
  {shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
  try {
    const profile=await domain.saveConnection(connection);
    const {handle,generation}=await domain.open(scope,profile.id);
    const done=domain.send(handle,generation,input("Check file and search in parallel."),token);
    const votes=await vi.waitFor(async()=>{
      const cards=await domain.permissions(handle,generation);
      expect(cards.map(c=>c.label).sort()).toEqual(["grep","read"]);
      return cards;
    });
    expect(await domain.setLiveAuto(handle,generation,token,true)).toBe(true);
    expect((await domain.permissions(handle,generation)).map(c=>c.id)).toEqual(votes.map(c=>c.id));
    for (const c of votes) await domain.decide(handle,generation,c.id,c.label==="grep");
    await done;
    expect(decisions).toEqual([false,true,true]);
  } finally {domain.dispose();}
});

it.each([claudeAccount,customClaude])("holds separate simultaneous native $auth Bash approvals without silently denying or sharing a vote", async connection => {
  const scope=copy("parallel-bash"), {dev,ino}=await lstat(dir,{bigint:true});
  const decisions:boolean[]=[];
  const ask:AgentTransport["ask"]=async (_profile,prompt,_history,signal) => {
    const grant=(name:string)=>prompt.claudeNative!.approve({label:"bash",bashPreview:"command",
      nativeBashUserScope:true,mutates:true,detail:"Working directory: "+JSON.stringify(dir)+"\n\n"+name},signal,name);
    decisions.push(...await Promise.all([grant("alpha"),grant("beta")]));
    return "Both decisions were recorded.";
  };
  const domain=new AssistantDomain(dir,crypto,async()=>"parallel-bash",{
    ask,supportsClaudeStockWorkspace:true,supportsClaudeCustomStockWorkspace:true,supportsUserQuestions:true,
    probe:async()=>({available:true,message:"ok"}),
  },undefined,undefined,undefined,undefined,async()=>({path:dir,dev,ino}),undefined,
  {prepare:vi.fn(),execute:vi.fn()},undefined,async()=>true,undefined,
  {shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
  try {
    const profile=await domain.saveConnection(connection);
    const {handle,generation}=await domain.open(scope,profile.id);
    const done=domain.send(handle,generation,input("Run the two proposed commands."),randomUUID());
    void done.catch(()=>{});
    const cards=await vi.waitFor(async()=>{
      const result=await domain.permissions(handle,generation);
      expect(result).toHaveLength(2); return result;
    });
    const beta=cards.find(c=>c.detail.endsWith("beta"))!, alpha=cards.find(c=>c.detail.endsWith("alpha"))!;
    expect(alpha.id).not.toBe(beta.id);
    await domain.decide(handle,generation,beta.id,true);
    expect(await domain.permissions(handle,generation)).toMatchObject([{id:alpha.id}]);
    await domain.decide(handle,generation,alpha.id,false);
    await done;
    expect(decisions).toEqual([false,true]);
  } finally {domain.dispose();}
});

it.each([claudeAccount,customClaude])("uses the current mode for each native $auth Bash call and never reuses a pending vote", async connection => {
  const owner="live-bash", scope=copy(owner), {dev,ino}=await lstat(dir,{bigint:true});
  const runs:string[]=[];
  const commands=["make first","make check","make third","make fourth"];
  const domain=new AssistantDomain(dir,crypto,async()=>owner,{
    ask:async (_profile,prompt,_history,signal) => {
      expect(prompt.claudeNative!.workspace.reviewedShell).toBe(true);
      for(const command of commands){
        const approved=await prompt.claudeNative!.approve({label:"bash",bashPreview:"command",
          nativeBashUserScope:true,mutates:true,detail:"Working directory: "+JSON.stringify(dir)+"\n\n"+command},signal,command);
        if(approved) runs.push(command);
      }
      return "Completed.";
    },
    supportsClaudeStockWorkspace:true,supportsClaudeCustomStockWorkspace:true,supportsUserQuestions:true,
    probe:async()=>({available:true,message:"ok"}),
  },undefined,undefined,undefined,undefined,async()=>({path:dir,dev,ino}),undefined,
  {prepare:vi.fn(),execute:vi.fn()},undefined,async()=>true,undefined,
  {shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
  try {
    const profile=await domain.saveConnection(connection);
    const {handle,generation}=await domain.open(scope,profile.id), token=randomUUID();
    const sent=domain.send(handle,generation,input("Run each native command"),token);
    void sent.catch(()=>{});
    const card=(command:string)=>vi.waitFor(async()=>{
      const cards=await domain.permissions(handle,generation);
      expect(cards).toHaveLength(1);
      expect(cards[0].detail).toContain(command);
      return cards[0];
    });
    const first=await card(commands[0]);
    expect(first.automatic).toBeUndefined();
    await domain.setLiveAuto(handle,generation,token,true);
    expect(await domain.permissions(handle,generation)).toEqual([first]);
    expect(runs).toEqual([]);
    await domain.decide(handle,generation,first.id,false);
    const second=await card(commands[1]);
    expect(second.automatic).toBe(true); // renderer veto; no user-facing question
    expect(runs).toEqual([]);
    await domain.decide(handle,generation,second.id,true);
    const third=await card(commands[2]);
    expect(third.automatic).toBe(true);
    await domain.setLiveAuto(handle,generation,token,false);
    await expect(domain.decide(handle,generation,third.id,true)).rejects.toThrow();
    const fresh=await card(commands[2]);
    expect(fresh.id).not.toBe(third.id);
    expect(fresh.automatic).toBeUndefined();
    await domain.decide(handle,generation,fresh.id,true);
    const fourth=await card(commands[3]);
    expect(fourth.automatic).toBeUndefined();
    const stopped=expect(sent).rejects.toThrow();
    await domain.cancel(handle,generation,token);
    await stopped;
    await expect(domain.decide(handle,generation,fourth.id,true)).rejects.toThrow();
    await expect(domain.decide(handle,generation,fresh.id,true)).rejects.toThrow();
    expect(runs).toEqual([commands[1],commands[2]]);
  } finally {domain.dispose();}
});

it.each([claudeAccount,customClaude])("never promotes an automatic $auth file ticket to a human decision without the real diff", async connection=>{
  const owner="lazy-file-diff", scope=copy(owner), {dev,ino}=await lstat(dir,{bigint:true});
  const base={label:"file.edit",nativePatch:true as const,path:"diagram.html",detail:"diagram.html",mutates:true};
  const manual=vi.fn(()=>({...base,detail:'["diagram.html"]\n\n--- /dev/null\n+++ diagram.html\n@@ -0,0 +1,1 @@\n+diagram'}));
  const results:boolean[]=[];
  const domain=new AssistantDomain(dir,crypto,async()=>owner,{
    ask:async (_p,wire,_history,signal)=>{
      results.push(await wire.claudeNative!.approve(base,signal,"first",manual));
      results.push(await wire.claudeNative!.approve(base,signal,"second",manual));
      return "Done.";
    },
    supportsClaudeStockWorkspace:true,supportsClaudeCustomStockWorkspace:true,supportsUserQuestions:true,
    probe:async()=>({available:true,message:"ok"}),
  },undefined,undefined,undefined,undefined,async()=>({path:dir,dev,ino}),undefined,
    {prepare:vi.fn(),execute:vi.fn()},undefined,async()=>true,undefined,
    {shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
  try{
    const p=await domain.saveConnection(connection), {handle,generation}=await domain.open(scope,p.id), token=randomUUID();
    const done=domain.send(handle,generation,{...input("Write a diagram"),operationMode:"auto"},token);
    void done.catch(()=>{});
    const card=(skip?:string)=>vi.waitFor(async()=>{
      const cards=await domain.permissions(handle,generation); expect(cards).toHaveLength(1);
      expect(cards[0].id).not.toBe(skip); return cards[0];
    });
    const first=await card(); expect(first.automatic).toBe(true); expect(manual).not.toHaveBeenCalled();
    await domain.decide(handle,generation,first.id,false); // veto from an unsaved editor
    const second=await card(first.id);expect(second.automatic).toBe(true);
    expect(await domain.setLiveAuto(handle,generation,token,false)).toBe(true);
    const human=await card(second.id); expect(human.automatic).toBeUndefined();
    expect(human.detail).toContain("+diagram");expect(manual).toHaveBeenCalledOnce();
    await expect(domain.decide(handle,generation,second.id,true)).rejects.toThrow();
    await domain.decide(handle,generation,human.id,true);await done;
    expect(results).toEqual([false,true]);
  }finally{domain.dispose();}
});

it.each([claudeAccount, customClaude])("delivers the file and public screen separately to $auth, without consuming attachment slots", async connection => {
  const ask=vi.fn<AgentTransport["ask"]>(async (_profile, prompt, memory, signal) => {
    const payload=JSON.parse(await encodeAssistantACPPrompt(prompt, memory, signal));
    expect(payload.screenContext).toEqual({screen:"Settings / Profiles",section:"profiles",relatedSkills:["goga-ui-settings-profiles"]});
    expect(payload.attachments).toHaveLength(32);
    expect(payload.attachments[0]).toEqual({kind:"file",title:".gitignore",text:"dist/"});
    expect(payload.question).toBe("Explain this file");
    return '{"answer":"fixture"}';
  });
  const domain = new AssistantDomain(dir,crypto,async () => "project", {ask,probe:async()=>({available:true,message:"ok"})});
  try {
    const profile=await domain.saveConnection(connection);
    const {handle,generation}=await domain.open("project",profile.id);
    const data={question:"Explain this file",intent:"editor.fragments", locale:"en" as const,
      attachments:[{kind:"file",title:".gitignore",text:"dist/"},
        ...Array.from({length:31},(_,i)=>({kind:"fragment",title:"Excerpt "+i,text:"example"}))],
      screenContext:{screen:"settings" as const,section:"profiles"}};
    await expect(domain.send(handle,generation,{...data,screenContext:{...data.screenContext,section:"private-field-value"}})).rejects.toThrow();
    expect(ask).not.toHaveBeenCalled();
    const done=await domain.send(handle,generation,data);
    expect((await domain.open("project",profile.id)).messages.at(-2)?.screenContext).toEqual(data.screenContext);
    expect(ask).toHaveBeenCalledOnce();
    expect(done.messages.at(-1)?.text).toBe("fixture");
  } finally {domain.dispose();}
});

it.each([claudeAccount, customClaude])("delivers a follow-up once inside the active $auth turn and keeps it on reopen", async connection => {
  const {dev,ino} = await lstat(dir, {bigint:true});
  const secret = "secret-steering-marker";
  let release!:()=>void;
  const gate = new Promise<void>(r=>{release=r});
  const delivered = vi.fn(async (_message:{messageId:string;text:string}) => "accepted" as const);
  const ask = vi.fn<AgentTransport["ask"]>(async (_p, wire) => {
    wire.onSteerReady!(delivered);
    await gate;
    return "one final answer";
  });
  const domain = new AssistantDomain(dir,crypto,async () => "steer-owner", {
    ask,supportsClaudeStockWorkspace:true,supportsClaudeCustomStockWorkspace:true,probe:async()=>({available:true,message:"ok"}),
  },undefined,undefined,undefined,undefined,async()=>({path:dir,dev,ino}),undefined,
  {prepare:vi.fn(),execute:vi.fn()},undefined,async()=>true,undefined,{
    shell:async()=>({env:{},secrets:[secret]}),demo:async()=>undefined
  });
  const scope = copy("steer-owner");
  try {
    const conn=await domain.saveConnection(connection);
    const {handle,generation}=await domain.open(scope,conn.id);
    const token=randomUUID(), messageId=randomUUID();
    const turn=domain.send(handle,generation,input("initial"),token);
    const p={...input("step two " + secret),screenContext:{screen:"processes" as const},attachments:[{kind:"fragment",title:"notes",text:"use this evidence"}]};
    const send=()=>domain.steer(handle,generation,token,messageId,p);
    try {
      expect(await domain.steer(handle,generation,randomUUID(),randomUUID(),p)).toBe("idle");
      expect(await Promise.all([send(),send()])).toEqual(["accepted","accepted"]);
      expect(delivered).toHaveBeenCalledTimes(1);
      expect(delivered.mock.calls[0][0].text).toContain("step two");
      expect(delivered.mock.calls[0][0].text).toContain("use this evidence");
      expect(JSON.parse(delivered.mock.calls[0][0].text).screenContext).toEqual({screen:"Processes",relatedSkills:["goga-ui-processes","goga-ui-project-navigation"]});
      expect(delivered.mock.calls[0][0].text).not.toContain(secret);
    } finally { release(); await turn; }
    expect(ask).toHaveBeenCalledTimes(1);
    expect((await domain.open(scope,conn.id)).messages).toMatchObject([
      {role:"user",text:"initial",followUps:[{id:messageId,text:"step two [redacted]",screenContext:{screen:"processes"}}]},
      {role:"assistant",text:"one final answer"}
    ]);
    expect(await domain.steer(handle,generation,token,randomUUID(),p)).toBe("idle");
  } finally {release();domain.dispose();}
});

it("settles early input, a racing final answer, and uncertain delivery without starting or replaying a turn", async () => {
  const {LiveFollowUps} = await import("../src/host/assistant/live-follow-ups");
  const endedBeforeStart = new LiveFollowUps<string>();
  const early = endedBeforeStart.submit("first","early");
  await endedBeforeStart.finish();
  expect(await early).toBe("idle");

  let accept!:()=>void;
  const delivery = new Promise<void>(r=>{accept=r});
  const input = new LiveFollowUps<string>();
  const native = vi.fn(async (id:string)=>{await delivery; if(id==="lost") throw Error("no receipt"); return "accepted" as const;});
  const first = input.submit("first","keep this"), duplicate=input.submit("first","keep this");
  input.bind(native);
  await vi.waitFor(()=>expect(native).toHaveBeenCalledTimes(1));
  await expect(input.submit("first","different")).rejects.toThrow();
  const next=input.submit("next","too late");
  let closed=false;
  const final = input.finish().then(()=>{closed=true});
  await Promise.resolve();
  expect(closed).toBe(false);
  accept();
  expect(await Promise.all([first,duplicate,next])).toEqual(["accepted","accepted","idle"]);
  await final;
  expect(native).toHaveBeenCalledTimes(1);
  const lost=new LiveFollowUps<string>();
  lost.bind(native);
  await expect(lost.submit("lost","help")).rejects.toThrow("no receipt");
  await expect(lost.submit("lost","help")).rejects.toThrow("no receipt");
  await lost.finish();
  expect(native).toHaveBeenCalledTimes(2);
});

it.each(["endpointAuth", "localImage", "noAnswer", "runtimeClosed", "runtimeLimit", "runtimeStream"] as const)("saves the Claude turn failure %s with its original tool outcome, without retrying", async reason => {
  const cancelled = reason==="noAnswer" || reason.startsWith("runtime");
  const scope = copy("native-failed-turn");
  const { dev, ino } = await lstat(dir, { bigint:true });
  const {ClaudeTurnFailure} = await import("../src/host/assistant/inference-error");
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile,wire) => {
    wire.claudeNative!.tool(cancelled ? {toolCallId:"declined",name:"bash",state:"cancelled"}
      : {toolCallId:"already-executed",name:"bash",state:"completed",exitCode:0,result:"fixture output"});
    wire.claudeNative!.tool({toolCallId:"read-pending",name:"read",state:"running",argument:"figure.png"});
    throw new ClaudeTurnFailure(reason);
  });
  const domain = new AssistantDomain(dir,crypto,async () => "native-failed-turn", {
    ask,supportsClaudeCustomStockWorkspace:true,supportsUserQuestions:true,probe:async () => ({available:true,message:"ok"}),
  },undefined,undefined,undefined,undefined,async () => ({path:dir,dev,ino}),undefined,
  {prepare:vi.fn(),execute:vi.fn()},undefined,undefined,undefined,{shell:async () => ({env:{},secrets:[]}),demo:async () => undefined});
  try {
    const connection=await domain.saveConnection(customClaude);
    const chat=await domain.open(scope,connection.id);
    const reply=await domain.send(chat.handle,chat.generation,input("Show the test page"));
    for (const view of [reply,await domain.open(scope,connection.id)]) {
      expect(view.messages).toHaveLength(2);
      expect(view.messages[1]).toMatchObject({role:"assistant",text:new ClaudeTurnFailure(reason).message,
        claudeFailure:reason,toolActivity:[{name:"bash",state:cancelled?"cancelled":"completed"},
          {name:"read",state:"unknown",argument:"figure.png"}]});
      if(reason==="noAnswer") expect(view.messages[1].text).toBe((await import("../src/shared/i18n")).t("assistantHost.claudeStop.noAnswer"));
      expect(view.retry).toBeUndefined();
      expect(view.recovery).toBeUndefined();
    }
    expect(ask).toHaveBeenCalledTimes(1);
  } finally {domain.dispose();}
});

it.each([claudeAccount, customClaude])("binds actual folder membership on open, not first send; reopens and resets $auth", async (connection) => {
  const { AssistantSkillLibrary } = await import("../src/host/assistant/skill-library");
  const folder = join(dir,"external-library"), home = join(dir,"desktop");
  await mkdir(home,{mode:0o700}); const library = new AssistantSkillLibrary(home);
  const create = async(name:string) => {await mkdir(join(folder,name),{recursive:true});await writeFile(join(folder,name,"SKILL.md"),"external body: "+name);};
  await create("original");await create("excluded");
  const chosen=await library.pick(folder);await library.add(chosen.id,"Team");
  const scope=copy("skill-fixture"), {dev,ino}=await lstat(dir,{bigint:true});
  const ask=vi.fn<AgentTransport["ask"]>(async()=> "Model reply, no skill was read");
  const make=()=>new AssistantDomain(home,crypto,async()=>"bound-owner",{ask,supportsClaudeNativeSessions:true,
    supportsClaudeStockWorkspace:true,supportsClaudeCustomStockWorkspace:true,supportsClaudeCustomSessions:true,
    probe:async()=>({available:true,message:"ok"})},undefined,undefined,undefined,undefined,async()=>({path:dir,dev,ino}),
    undefined,undefined,undefined,async()=>true,undefined,{shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined},
    false,new AssistantSkillLibrary(home));
  let domain=make();
  try {
    const profile=await domain.saveConnection({...connection,skillExclusions:{[chosen.id]:["excluded"]}});
    let chat=await domain.open(scope,profile.id);
    expect(chat.skillCommands).toEqual([{command:"/original",label:"original",folder:"Team"}]);
    expect(JSON.stringify(chat.skillCommands)).not.toContain(folder);
    await create("after-open");
    await domain.saveConnection({...connection,id:profile.id,skillExclusions:{[chosen.id]:["original"]}});
    const offered=async()=>{await domain.send(chat.handle,chat.generation,input("ordinary request"));return ask.mock.calls.at(-1)![1].externalSkills??[];};
    expect((await offered()).map(x=>x.skillName)).toEqual(["original"]);
    domain.dispose();domain=make();chat=await domain.open(scope,profile.id);
    expect(chat.skillCommands?.map(r=>r.command)).toEqual(["/original"]);
    expect((await offered()).map(x=>x.skillName)).toEqual(["original"]);
    chat=await domain.clear(chat.handle,chat.generation);
    await create("after-reset");
    const fromNewChat=await offered();expect(fromNewChat.map(x=>x.skillName)).toEqual(["after-open","excluded"]);
    expect(chat.skillCommands?.map(r=>r.command)).toEqual(["/after-open","/excluded"]);
    const cap=fromNewChat.find(s=>s.skillName==="excluded")!;
    await writeFile(join(folder,"excluded","SKILL.md"),"latest");
    expect(await cap.read()).toBe("latest");
    await rm(folder,{recursive:true});await expect(cap.read()).rejects.toThrow();
    expect(await library.list()).toMatchObject([{id:chosen.id, unavailable:true}]);
    expect((await offered()).map(x=>x.skillName)).toEqual(["after-open","excluded"]);
    chat=await domain.clear(chat.handle,chat.generation);expect(await offered()).toEqual([]);
    expect(chat.skillCommands).toEqual([]);
    expect(JSON.stringify(chat.messages)).not.toContain(folder);
  }finally{domain.dispose();}
});

it.each([claudeAccount,customClaude])("rejects an ambiguous slash locally, including live steering, without reading instructions ($auth)",async connection=>{
  const { AssistantSkillLibrary }=await import("../src/host/assistant/skill-library");
  const home=join(dir,"desktop");await mkdir(home,{mode:0o700});
  const lib=new AssistantSkillLibrary(home), read=vi.fn(async()=>"never read");
  const members=["First","Second"].map((folderName,i)=>({name:"user-review-"+i,skillName:"review",folderName,path:join(dir,"source","SKILL.md"),read}));
  vi.spyOn(lib,"forChat").mockResolvedValue(members);
  const scope=copy("ambiguous-skill"),{dev,ino}=await lstat(dir,{bigint:true});
  let finish!:()=>void, started!:()=>void;
  const ready=new Promise<void>(resolve=>{started=resolve}),pending=new Promise<void>(resolve=>{finish=resolve});
  const ask=vi.fn<AgentTransport["ask"]>(async()=>{started();await pending;return "done"});
  const domain=new AssistantDomain(home,crypto,async()=>"owner",{ask,supportsClaudeNativeSessions:true,
    supportsClaudeStockWorkspace:true,supportsClaudeCustomStockWorkspace:true,supportsClaudeCustomSessions:true,
    probe:async()=>({available:true,message:"ok"})},undefined,undefined,undefined,undefined,async()=>({path:dir,dev,ino}),
    undefined,undefined,undefined,async()=>true,undefined,{shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined},false,lib);
  const token=randomUUID();
  try{
    const p=await domain.saveConnection(connection),chat=await domain.open(scope,p.id);
    const blocked=domain.send(chat.handle,chat.generation,input("/review Check this"));
    // A broken implementation must not hang this test waiting for the model.
    const result=await Promise.race([blocked.then(()=>"",e=>String(e)),ready.then(()=>"unexpected model request")]);
    expect(result).toContain("/first:review");expect(result).toContain("/second:review");
    expect(ask).not.toHaveBeenCalled();expect(read).not.toHaveBeenCalled();
    expect((await domain.open(scope,p.id)).messages).toHaveLength(0);
    const active=domain.send(chat.handle,chat.generation,input("normal message"),token);
    await ready;
    expect(await domain.steer(chat.handle,chat.generation,token,randomUUID(),input("/review help"))).toBe("idle");
    finish();await active;
    expect(ask).toHaveBeenCalledTimes(1);expect(read).not.toHaveBeenCalled();
  }finally{finish();domain.dispose();}
});
