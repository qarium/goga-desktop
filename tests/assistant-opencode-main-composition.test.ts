import { mkdtemp, rm } from "node:fs/promises";
import { expect, it, vi } from "vitest";
import { OpenCodeTurnError } from "../src/host/assistant/opencode-issue";
import { ChatGPTSignInError } from "../src/host/assistant/siwc";
import { composeOpenCodeAssistant } from "../src/host/assistant/opencode-main-composition";
import type { AssistantAPI, AssistantChatGPTModel, AssistantConnection } from "../src/shared/assistant";
import type { ScopeRef } from "../src/shared/context";
import type { TopicContextRef } from "../src/shared/worktrees";
import type { OpenCodeRuntimeFactory, OpenCodeRuntimeInput, OpenCodeRuntimeWorker } from "../src/host/assistant/opencode-runtime";

const topic: TopicContextRef = {
  projectId: "fixture", year: "2026", topic: "one", branch: "topic-one",
  contextId: "ctx-" + "a".repeat(64), revision: "386fef99-e274-483d-bf32-80555ff66118",
};
const codex: AssistantConnection = {
  id: "codex", name: "Codex", agent: "codex", model: "gpt-fixture", endpoint: "",
  envKeys: [], auth: "chatgpt", chatGPTLinked: true, chatGPTAccountId: "account-one",
};
const qwen: AssistantConnection = { id: "qwen", name: "Qwen", agent: "qwen", model: "qwen", endpoint: "", envKeys: [] };
const send = (question: string) => ({ question, intent: "overview", attachments: [] });
const sessionId = "ses_exactFixture";
const profileBytes = Buffer.from("opaque checkpoint from the worker");

async function fixture(callback: (f: ReturnType<typeof parts>) => Promise<void>) {
  const root = await mkdtemp("/private/tmp/goga-open-composition-");
  const f = parts(root);
  try { await callback(f); }
  finally { await rm(root, { recursive: true, force: true }); }
}
type Composition = Parameters<typeof composeOpenCodeAssistant>[1];
function parts(home: string) {
  let rows = [codex, qwen];
  let ownerValid = true;
  const legacy = {
    open: vi.fn(async (_s, id) => ({ handle: "legacy-" + id, generation: 0, messages: [] })),
    listConnections: vi.fn(async () => rows),
    ...Object.fromEntries([
      "saveConnection", "removeConnection", "checkConnection", "listSavedArchives", "readSavedArchive", "clearSavedArchive", "archives", "readArchive", "clearArchive",
    ].map((name) => [name, vi.fn()])),
  } as unknown as AssistantAPI;
  const prompt = vi.fn<OpenCodeRuntimeWorker["session"]["prompt"]>(async (_cb, cb) => {
    cb?.update?.({ sessionId, update: { sessionUpdate: "agent_message_chunk", content: { type: "text", text: "fixture response" } } });
    return { stopReason: "end_turn" };
  });
  const restored: OpenCodeRuntimeInput["nativeState"][] = [];
  const start = vi.fn(async (input: OpenCodeRuntimeInput, signal: AbortSignal): Promise<OpenCodeRuntimeWorker> => {
    signal.throwIfAborted();
    await input.owner();
    restored.push(input.nativeState && { ...input.nativeState, bytes: Buffer.from(input.nativeState.bytes) });
    return {
      session: { sessionId, prompt, cancel: async () => {} },
      async captureNativeState() { return Buffer.from(profileBytes); },
      async close() {},
      async qualifyPermission() { return undefined; },
    };
  });
  const accessToken = vi.fn(async (account: string) => "synthetic:" + account);
  const owner = vi.fn(async (scope: TopicContextRef) => ({
    owner: "owner:" + scope.contextId,
    async checkOwner() { if (!ownerValid) throw Error("owner replaced"); },
  }));
  const make = (qualified: boolean, project?: Composition["project"], topicTools?: Composition["topicTools"], workspace?: Composition["workspace"], nativeModes?: boolean) => composeOpenCodeAssistant(legacy, {
    home, crypto: { seal: (text) => text, open: (text) => text },
    owner, accessToken, start, project, topicTools, workspace, nativeModes,
    // A production build without qualifying assets must not pick the new route.
    select: () => qualified,
  });
  return { home, make, legacy, prompt, start, restored, owner, accessToken, disconnect: () => { rows = [{...codex, chatGPTLinked: false}, qwen]; }, replaceOwner: () => { ownerValid = false; } };
}

it.each(["codex-account", "codex-custom", "qwen"] as const)(
  "resolves only this connection's current system instructions on resume (%s)", async kind =>
    fixture(async ({ home, legacy, owner, accessToken, start, prompt, restored }) => {
      const workdir = { path: home + "/workspace", dev: 1n, ino: 5n };
      const profile:AssistantConnection = kind === "codex-account" ? codex : kind === "codex-custom"
        ? { ...codex, auth:"codex-custom", endpoint:"https://fixture.example/v1", chatGPTLinked:undefined, chatGPTAccountId:undefined }
        : { ...qwen, endpoint:"http://127.0.0.1:12345/v1" };
      let current:string|undefined = "first profile instruction";
      vi.mocked(legacy.listConnections).mockImplementation(async () => [
        { ...profile, id:"other", systemPrompt:"another connection's private prompt" },
        { ...profile, systemPrompt:current },
      ]);
      const app = composeOpenCodeAssistant(legacy, {
        home, crypto:{seal:text=>text,open:text=>text}, owner, accessToken, start,
        select:()=>false, nativeModes:true, providerCredential:async()=>"fake-key",
        direct:{ bind:async()=>({ owner:"bound-project",workdir,checkOwner:async()=>{} }), select:()=>true, start },
      });
      try {
        const opened = await app.assistant.open(topic.projectId,profile.id);
        for (current of ["first profile instruction", "second profile instruction", undefined]) {
          const done = await app.assistant.send(opened.handle,opened.generation,send("unchanged question"));
          expect(start.mock.calls.at(-1)?.[0].systemPrompt).toBe(current);
          expect(JSON.stringify(done.messages)).not.toContain("profile instruction");
          expect(JSON.stringify(prompt.mock.calls.at(-1)?.[0])).not.toContain("profile instruction");
        }
        expect(restored.map(value => value?.sessionId)).toEqual([undefined,sessionId,sessionId]);
      } finally { await app.dispose(); }
    }),
);

it("refreshes the project shell on each direct turn, including protected Plan, without adding it to prompt context", async () =>
  fixture(async ({ home, legacy, owner, accessToken, start, prompt }) => {
    const workdir = { path: home + "/workspace", dev: 1n, ino: 5n };
    let reads = 0;
    const projectShell = vi.fn(async () => ({
      env: { PROJECT_VALUE: "non-model-context-" + ++reads, INTERNAL_VALUE: "private-shell-value" },
      secrets: ["private-shell-value"],
    }));
    const directStart = vi.fn(start);
    const app = composeOpenCodeAssistant(legacy, {
      home, crypto: { seal: (text) => text, open: (text) => text }, owner, accessToken, start,
      select: () => false, nativeModes: true,
      direct: {
        bind: async () => ({ owner: "bound-project", workdir, checkOwner: async () => {} }),
        projectShell, select: () => true, start: directStart,
      },
    });
    try {
      const opened = await app.assistant.open(topic.projectId, "codex");
      expect(projectShell).not.toHaveBeenCalled();
      for (const operationMode of [undefined, "plan", "auto"] as const) {
        await app.assistant.send(opened.handle, opened.generation, {
          ...send("ordinary question"), ...(operationMode && { operationMode }),
        });
      }
      expect(projectShell.mock.calls).toEqual(Array.from({ length: 3 }, () =>
        [topic.projectId, "bound-project", workdir, expect.any(AbortSignal)]));
      expect(directStart.mock.calls.map(([input]) => input.projectShell?.env.PROJECT_VALUE))
        .toEqual(["non-model-context-1", "non-model-context-2", "non-model-context-3"]);
      expect(directStart.mock.calls[1][0].plan).toBe(true);
      expect(JSON.stringify(prompt.mock.calls.map(([blocks]) => blocks))).not.toMatch(/private-shell-value|non-model-context/);
    } finally { await app.dispose(); }
  }),
);

it("passes only the current scoped CDP capability into a fresh direct worker, never into the user's prompt", async () =>
  fixture(async ({ home, legacy, owner, accessToken, start, prompt, restored }) => {
    const workdir = { path: home + "/workspace", dev: 1n, ino: 5n };
    const access = (port: number) => ({
      endpoint: "ws://127.0.0.1:" + port + "/devtools/browser/" + "c".repeat(48),
      port, playwright: "/fixture/playwright", node: "/fixture/node",
    });
    const demoAccess = vi.fn<(scope: ScopeRef) => Promise<ReturnType<typeof access> | undefined>>()
      .mockResolvedValueOnce(access(45311)).mockResolvedValueOnce(access(45312)).mockResolvedValueOnce(undefined);
    const app = composeOpenCodeAssistant(legacy, {
      home, crypto: { seal: (text) => text, open: (text) => text }, owner, accessToken, start,
      select: () => false, nativeModes: true, demoAccess,
      direct: {
        bind: async () => ({ owner: "bound-project", workdir, checkOwner: async () => {} }),
        select: () => true, start,
      },
    });
    try {
      const opened = await app.assistant.open(topic, "codex");
      expect(demoAccess).not.toHaveBeenCalled();
      for (const operationMode of [undefined, "plan", "auto", undefined] as const) {
        await app.assistant.send(opened.handle, opened.generation, {
          ...send("Check the current demonstration"), ...(operationMode && { operationMode }),
        });
      }
      expect(demoAccess.mock.calls).toEqual([[topic], [topic], [topic]]);
      expect(start.mock.calls.map(([input]) => input.demoAccess)).toEqual([
        access(45311), undefined, access(45312), undefined,
      ]);
      expect(restored.slice(1).map(state => state?.sessionId)).toEqual([sessionId, sessionId, sessionId]);
      expect(JSON.stringify(prompt.mock.calls.map(([blocks]) => blocks))).not.toMatch(/45311|45312|GD_DEMO_CDP/);
    } finally { await app.dispose(); }
  }),
);

it("returns durable attachment badges through the same router as the Desktop panel", async () =>
  fixture(async ({ home, legacy, owner, accessToken, start, prompt }) => {
    const workdir = { path: home + "/workspace", dev: 1n, ino: 5n };
    const app = composeOpenCodeAssistant(legacy, {
      home, crypto: { seal: text => text, open: text => text }, owner, accessToken, start,
      select: () => false, nativeModes: true,
      direct: { bind: async () => ({ owner: "bound-project", workdir, checkOwner: async () => {} }),
        select: () => true, start },
    });
    const nativeContext = [{ kind: "workspace-file", path: "src/example.ts" },
      { kind: "fragment", title: "Selected lines", text: "captured code" }] as const;
    const question = "Review the attached excerpt";
    try {
      const opened = await app.assistant.open(topic.projectId, "codex");
      const result = await app.assistant.send(opened.handle, opened.generation, { ...send(question), nativeContext });
      expect(result.messages[0]).toEqual({ role: "user", text: question, sentContext: nativeContext });
      const reopened = await app.assistant.open(topic.projectId, "codex");
      expect(reopened.messages).toEqual(result.messages);
      const next = await app.assistant.send(reopened.handle, reopened.generation, send("Follow-up without a badge"));
      expect(next.messages[2]).toEqual({ role: "user", text: "Follow-up without a badge" });
      expect(prompt.mock.calls[1][0]).toEqual([{ type: "text", text: "Follow-up without a badge" }]);
    } finally { await app.dispose(); }
  }),
);

it("attaches only the owned Desktop failure to the same native session without losing context", async () =>
  fixture(async ({ home, legacy, owner, accessToken, start, prompt, restored }) => {
    const workdir = { path: home + "/workspace", dev: 1n, ino: 5n };
    const ref = "5fd8588c-33f4-4afa-a270-ba680ae661a0";
    const report = JSON.stringify({invocation:"goga schema",observedFailure:{exitCode:17,stderr:{text:"fixture schema failed"}}});
    const loadDiagnostic = vi.fn(async () => ({text:report,isCurrent:()=>true}));
    const directStart = vi.fn(start);
    const app = composeOpenCodeAssistant(legacy,{
      home,crypto:{seal:text=>text,open:text=>text},owner,accessToken,start,select:()=>false,nativeModes:true,
      direct:{bind:async()=>({owner:"owner-bound",workdir,checkOwner:async()=>{}}),
        loadDiagnostic,select:()=>true,start:directStart},
    });
    try {
      const chat = await app.assistant.open(topic.projectId,"codex");
      await app.assistant.send(chat.handle,chat.generation,send("Ordinary request"));
      expect(loadDiagnostic).not.toHaveBeenCalled();
      const reply = await app.assistant.send(chat.handle,chat.generation,{
        ...send("Investigate; do not repeat the original operation."),
        diagnosticRef:ref,operationMode:"auto",nativeContext:[
          {kind:"workspace-file",path:"CODEMANIFEST"},{kind:"fragment",title:"My note",text:"Only inspect this section."},
        ],
      });
      expect(loadDiagnostic).toHaveBeenCalledExactlyOnceWith(topic.projectId,"owner-bound",ref,expect.any(AbortSignal));
      expect(restored[1]).toEqual({sessionId,bytes:profileBytes});
      expect(directStart.mock.calls[1][0]).toMatchObject({auto:true,questions:true,directWorkspace:workdir});
      expect(directStart.mock.calls[1][0]).not.toHaveProperty("diagnostics");
      const blocks = prompt.mock.calls[1][0].map(item=>item.type==="text" ? item.text : "");
      expect(blocks[0]).toContain("CODEMANIFEST");
      expect(blocks[1]).toContain("Only inspect this section.");
      expect(blocks[2]).toContain(report);
      expect(blocks[3]).toBe("Investigate; do not repeat the original operation.");
      expect(blocks.join(" ")).not.toContain(ref);
      expect(reply.messages.at(-2)?.attachments).toEqual([{kind:"desktop-error",title:expect.any(String),text:report}]);
      expect(reply.messages[0]).toEqual({role:"user",text:"Ordinary request"});
    } finally { await app.dispose(); }
  }),
);

it("uses the same regular application chat for general errors, without any project authority", async () =>
  fixture(async ({home,legacy,owner,accessToken,start,prompt,restored}) => {
    const workdir = { path:home+"/empty",dev:1n,ino:7n };
    const bindApplication = vi.fn(async () => ({owner:'["local","general"]',workdir,checkOwner:async()=>{}}));
    const ref = "5fd8588c-33f4-4afa-a270-ba680ae661a0";
    const report = '{"invocation":"fixture app operation"}';
    const loadDiagnostic = vi.fn(async () => ({text:report,isCurrent:()=>true}));
    const native = vi.fn<OpenCodeRuntimeFactory>(async (input,signal) => {
      expect(input).toMatchObject({applicationDiagnostics:true,plan:true,directWorkspace:workdir});
      expect(input.auto).toBeUndefined();
      expect(input).not.toHaveProperty("diagnostics");
      return start(input,signal);
    });
    const app = composeOpenCodeAssistant(legacy,{
      home,crypto:{seal:text=>text,open:text=>text},owner,accessToken,start,select:()=>false,nativeModes:true,
      direct:{bind:async()=>{throw Error("must not use project");},bindApplication,loadDiagnostic,
        select:()=>true,start:native},
    });
    try {
      const normal = await app.assistant.open(null,"codex");
      expect(normal.nativeDiagnostics).toBe(true);
      await app.assistant.send(normal.handle,normal.generation,send("Welcome."));
      expect(loadDiagnostic).not.toHaveBeenCalled();
      const alias = await app.assistant.open(null,"codex","app-diagnostics");
      expect(alias.handle).toBe(normal.handle);
      await app.assistant.send(normal.handle,normal.generation,{...send("Investigate"),diagnosticRef:ref});
      expect(JSON.stringify(prompt.mock.calls[1][0])).toContain("fixture app operation");
      expect(restored[1]).toEqual({sessionId,bytes:profileBytes});
      await expect(app.assistant.open(topic,"codex","app-diagnostics")).rejects.toThrow();
    } finally {await app.dispose();}
  }),
);

it.each(["missing","revoked","credential"] as const)
  ("does not start the ordinary worker when the selected record is %s", async failure =>
  fixture(async ({home,legacy,owner,accessToken,start}) => {
    const workdir = {path:home+"/workspace",dev:1n,ino:5n};
    const ref = "5fd8588c-33f4-4afa-a270-ba680ae661a0";
    const loadDiagnostic = vi.fn(async () => failure === "missing" ? undefined : ({
      text:failure === "credential" ? '{"key":"ghp_fixturecredentialcanary0123456789"}' : '{"invocation":"goga schema"}',
      isCurrent:()=>failure !== "revoked",
    }));
    const app = composeOpenCodeAssistant(legacy,{
      home,crypto:{seal:text=>text,open:text=>text},owner,accessToken,start,select:()=>false,nativeModes:true,
      direct:{bind:async()=>({owner:"owner-bound",workdir,checkOwner:async()=>{}}),
        loadDiagnostic,select:()=>true,start},
    });
    try {
      const chat = await app.assistant.open(topic,"codex");
      await expect(app.assistant.send(chat.handle,0,{...send("Investigate"),diagnosticRef:ref})).rejects.toThrow();
      expect(start).not.toHaveBeenCalled();
      expect((await app.assistant.open(topic,"codex")).messages).toEqual([]);
    } finally {await app.dispose();}
  }),
);

it("qualifies one direct worker binding per project or topic without using the projected workspace", async () =>
  fixture(async ({ home, legacy, owner, accessToken, start }) => {
    const topicTwo = { ...topic, topic: "two", branch: "topic-two", contextId: "ctx-" + "b".repeat(64) };
    const scopes: ScopeRef[] = [topic.projectId, topic, topicTwo, "other-project"];
    const identity = (scope: ScopeRef) => typeof scope === "string" ? scope : scope.contextId;
    const roots = new Map(scopes.map((scope, i) => [identity(scope), {
      path: home + "/workspace-" + i, dev: 1n, ino: BigInt(i + 10),
    }]));
    const projection = vi.fn(async () => { throw Error("unexpected legacy projection"); });
    const bind = vi.fn(async (scope: ScopeRef) => ({
      owner: "context:" + identity(scope), workdir: roots.get(identity(scope))!, checkOwner: async () => {},
    }));
    const invocations: string[] = [];
    const metadata: string[][] = [];
    const directStart = vi.fn<OpenCodeRuntimeFactory>(async (input) => {
      const cwd = input.directWorkspace!.path;
      const id = "ses_directScope_" + cwd.at(-1)!;
      expect(input.nativeState?.sessionId ?? id).toBe(id);
      return {
        session: { sessionId: id, cancel: async () => {}, async prompt(blocks, callbacks) {
          const parts = blocks.flatMap(block => block.type === "text" ? [block.text] : []);
          const text = parts.at(-1);
          metadata.push(parts.slice(0, -1));
          expect(text).toBeTruthy();
          invocations.push(text!);
          callbacks?.update?.({ sessionId: id, update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: "reply: " + text },
          } });
          return { stopReason: "end_turn" };
        } },
        async captureNativeState() { return Buffer.from(profileBytes); },
        async close() {},
        async qualifyPermission() { return undefined; },
      };
    });
    vi.mocked(legacy.open).mockImplementation(async scope => ({
      handle: "legacy:" + JSON.stringify(scope), generation: 0, messages: [],
    }));
    const mount = () => composeOpenCodeAssistant(legacy, {
      home, crypto: { seal: (text) => text, open: (text) => text },
      owner, accessToken, start, select: () => false, workspace: projection,
      direct: { bind, select: () => true, start: directStart }, nativeModes: true,
    });
    const first = mount();
    let restored: ReturnType<typeof mount> | undefined;
    try {
      const views = await Promise.all(scopes.map(scope => first.assistant.open(scope, "codex")));
      expect(views.map(view => view.backend)).toEqual(scopes.map(() => "opencode-native-exa"));
      expect(new Set(views.map(view => view.handle)).size).toBe(scopes.length);
      expect((await first.assistant.open(topic, "codex")).handle).toBe(views[1].handle);
      expect(accessToken).not.toHaveBeenCalled();
      const selected = { kind: "pipeline" as const, path: ".goga/pipelines/example.yml", version: "1", digest: "0".repeat(64) };
      for (const [i, view] of views.entries())
        await first.assistant.send(view.handle, view.generation, {
          ...send("private " + i), ...(i === 1 && { draftRef: selected }),
        });
      expect(metadata).toEqual([[], ['Selected saved project file: ".goga/pipelines/example.yml"'], [], []]);
      expect(directStart.mock.calls[1][0].projectedFile).toBeUndefined();
      await first.dispose();

      restored = mount();
      const reopened = await Promise.all(scopes.map(scope => restored!.assistant.open(scope, "codex")));
      expect(reopened.map(view => view.messages.map(message => message.text))).toEqual(
        scopes.map((_, i) => ["private " + i, "reply: private " + i]));
      expect(invocations).toHaveLength(scopes.length);
      const reset = await restored.assistant.beginReset(reopened[1].handle, reopened[1].generation, true);
      expect(reset.messages).toEqual([]);
      expect((await restored.assistant.open(topicTwo, "codex")).messages).toEqual(reopened[2].messages);
      await restored.assistant.send(reopened[0].handle, reopened[0].generation, send("after reopen"));
      expect(directStart.mock.lastCall?.[0].nativeState?.sessionId).toBe("ses_directScope_0");
      expect(directStart.mock.calls.map(([input]) => input.directWorkspace?.path)).toEqual(
        [...roots.values(), roots.get(topic.projectId)!].map(root => root.path));
      expect(projection).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      expect(legacy.open).not.toHaveBeenCalled();
    } finally {
      await first.dispose();
      await restored?.dispose();
    }
  }),
);

it("uses the linked account's exact model window for native OpenCode and reuses the catalogue across turns", async () => fixture(async ({ make, legacy, start }) => {
  const catalogue = vi.fn(async () => [
    { id: "another-model", name: "Other model", contextWindowTokens: 8_192 },
    { id: codex.model, name: "Selected model", contextWindowTokens: 250_000 },
  ]);
  legacy.listChatGPTModels = catalogue;
  const mounted = make(true, undefined, undefined, undefined, true);
  try {
    const chat = await mounted.assistant.open(topic, "codex");
    expect(catalogue).not.toHaveBeenCalled();
    await mounted.assistant.send(chat.handle, chat.generation, send("First turn"));
    await mounted.assistant.send(chat.handle, chat.generation, send("Second turn"));
    expect(catalogue).toHaveBeenCalledExactlyOnceWith(codex.chatGPTAccountId);
    expect(start.mock.calls.map(([runtime]) => runtime)).toMatchObject([
      { model: codex.model, contextWindowTokens: 128_000 },
      { model: codex.model, contextWindowTokens: 128_000 },
    ]);
  } finally { await mounted.dispose(); }
}));

it.each([undefined, 8_192, NaN, 30_000.5, 0])("validates the optional catalogue context window (%s) before SDK start", async (contextWindowTokens) => fixture(async ({ make, legacy, start }) => {
  legacy.listChatGPTModels = vi.fn(async () => [{ id: codex.model, name: "Selected model", contextWindowTokens }]);
  const mounted = make(true, undefined, undefined, undefined, true);
  try {
    const chat = await mounted.assistant.open(topic, "codex");
    const reply = await mounted.assistant.send(chat.handle, chat.generation, send("Read the file"));
    expect(reply.messages.at(-1)?.text).toBe("fixture response");
    expect(start.mock.calls[0][0].contextWindowTokens).toBe(contextWindowTokens === 8_192 ? 8_192 : undefined);
  } finally { await mounted.dispose(); }
}));

it("does not apply another model's limit or block the chat when the catalogue rejects", async () => fixture(async ({ make, legacy, start }) => {
  const catalogue = vi.fn<NonNullable<AssistantAPI["listChatGPTModels"]>>()
    .mockRejectedValueOnce(Error("Offline catalogue"))
    .mockResolvedValue([{ id: "another-model", name: "Other model", contextWindowTokens: 90_000 }]);
  legacy.listChatGPTModels = catalogue;
  const clock = vi.spyOn(Date, "now");
  const now = Date.now();
  clock.mockReturnValue(now);
  const mounted = make(true, undefined, undefined, undefined, true);
  try {
    const chat = await mounted.assistant.open(topic, "codex");
    await mounted.assistant.send(chat.handle, chat.generation, send("First turn"));
    await mounted.assistant.send(chat.handle, chat.generation, send("Second turn"));
    expect(catalogue).toHaveBeenCalledTimes(1);
    clock.mockReturnValue(now + 60_000);
    await mounted.assistant.send(chat.handle, chat.generation, send("After retry window"));
    expect(catalogue).toHaveBeenCalledTimes(2);
    expect(start.mock.calls).toHaveLength(3);
    for (const [runtime] of start.mock.calls) expect(runtime).not.toHaveProperty("contextWindowTokens");
  } finally { clock.mockRestore(); await mounted.dispose(); }
}));

it("starts with the conservative fallback if metadata is slow, then uses the completed in-flight lookup", async () => fixture(async ({ make, legacy, start }) => {
  let finish!: (models: AssistantChatGPTModel[]) => void;
  const delayedCatalogue = new Promise<AssistantChatGPTModel[]>(resolve => { finish = resolve; });
  const catalogue = vi.fn(() => delayedCatalogue);
  legacy.listChatGPTModels = catalogue;
  const mounted = make(true, undefined, undefined, undefined, true);
  try {
    const chat = await mounted.assistant.open(topic, "codex");
    const first = await mounted.assistant.send(chat.handle, chat.generation, send("Don't block on model metadata"));
    expect(first.messages.at(-1)?.text).toBe("fixture response");
    expect(start.mock.calls[0][0]).not.toHaveProperty("contextWindowTokens");
    finish([{ id: codex.model, name: "Selected model", contextWindowTokens: 96_000 }]);
    await mounted.assistant.send(chat.handle, chat.generation, send("Use the verified capacity"));
    expect(start.mock.calls[1][0]).toHaveProperty("contextWindowTokens", 96_000);
    expect(catalogue).toHaveBeenCalledTimes(1);
  } finally { await mounted.dispose(); }
}));

it("commits native state with visible history and restores it without replay on a new application instance", async () => fixture(async ({make,restored,prompt,accessToken}) => {
  const first = make(true);
  const open = await first.assistant.open(topic,"codex");
  expect(open.backend).toBe("opencode-native-exa");
  expect(accessToken).not.toHaveBeenCalled();
  const before = await first.assistant.send(open.handle,open.generation,send("first"));
  await first.dispose();
  const second = make(true);
  const after = await second.assistant.open(topic,"codex");
  expect(after.messages).toEqual(before.messages);
  await second.assistant.send(after.handle,after.generation,send("second"));
  expect(restored[1]).toEqual({ sessionId, bytes: profileBytes });
  expect(prompt.mock.calls.map(([blocks])=>blocks.map((block)=>block.type==="text" && block.text))).toEqual([["first"],["second"]]);
  await second.dispose();
}));

it.each(["before-receipt","settle","capture","store"] as const)(
  "keeps the measured continuation stage across a cold reopen without retrying the prompt: %s", async stage =>
  fixture(async ({make,start,prompt}) => {
    const original=start.getMockImplementation()!;
    start.mockImplementationOnce(async (...args)=>{
      const worker=await original(...args);
      return {...worker,async captureNativeState(signal){
        if (stage==="capture") throw Error("private fixture detail");
        if (stage==="store") return Buffer.alloc(0); // Capture returns; the vault rejects this data.
        return worker.captureNativeState(signal);
      }};
    });
    prompt.mockImplementationOnce(async (_,cb)=>{
      cb?.textSnapshot?.(sessionId,"Saved and verified.");
      if (stage!=="before-receipt") cb?.executionOutcome?.("succeeded");
      if (stage==="before-receipt" || stage==="settle")
        throw new OpenCodeTurnError({kind:"worker",status:200,round:7,modelPhase:"forwarded"});
      return {stopReason:"end_turn"};
    });
    const app=make(true);
    try {
      const chat=await app.assistant.open(topic,"codex");
      await app.assistant.send(chat.handle,chat.generation,send("finish the work"));
    } finally { await app.dispose(); }
    const cold=make(true);
    try {
      const result=(await cold.assistant.open(topic,"codex")).messages.at(-1);
      expect(result?.text).toBe("Saved and verified.");
      expect(result?.nativeIssue?.continuationStage).toBe(stage==="before-receipt"?undefined:stage);
      expect(result?.openCodeOutcome).toEqual({execution:stage==="before-receipt"?"unconfirmed":"succeeded",history:"notSaved"});
      if (stage==="settle") expect(result?.nativeIssue).toMatchObject({kind:"worker",status:200,round:7,modelPhase:"forwarded"});
      expect(JSON.stringify(result)).not.toContain("private fixture detail");
      expect(prompt).toHaveBeenCalledOnce();
    } finally { await cold.dispose(); }
  }),
);

it("never starts the worker for other providers, unqualified builds or a changed owner/account", async () => fixture(async ({make,start,owner,accessToken,disconnect,replaceOwner}) => {
  await expect(make(false).assistant.open(topic,"codex")).resolves.not.toHaveProperty("backend");
  const active = make(true);
  await expect(active.assistant.open(topic,"qwen")).rejects.toThrow();
  await expect(active.assistant.open("fixture","codex")).resolves.not.toHaveProperty("backend");
  expect(owner).not.toHaveBeenCalled();
  const chat = await active.assistant.open(topic,"codex");
  replaceOwner();
  await expect(active.assistant.send(chat.handle,chat.generation,send("never send"))).rejects.toThrow();
  disconnect();
  await expect(active.assistant.open(topic,"codex")).rejects.toThrow();
  expect(accessToken).not.toHaveBeenCalled();
  expect(start).not.toHaveBeenCalled();
  await active.dispose();
}));

it("binds a selected saved file to the existing managed topic, not to a tool or another project", async () => fixture(async ({make,start}) => {
  const prepared=vi.fn(async () => ({ projectedFile: { relative: ".goga/pipelines/fixture.yml", baseText: "name: old\n", async prepare() { return undefined; } } }));
  const chat = make(true, prepared);
  const selected=await chat.assistant.open(topic,"codex");
  const p=send("Review this selected file");
  const draftRef={kind:"pipeline" as const,path:".goga/pipelines/fixture.yml",version:"src-v1",digest:"digest"};
  await chat.assistant.send(selected.handle,selected.generation,{...p,draftRef});
  expect(prepared).toHaveBeenCalledExactlyOnceWith(topic,draftRef.path,expect.any(AbortSignal));
  expect(start.mock.calls[0][0].projectedFile).toMatchObject({relative:draftRef.path});
  await expect(chat.assistant.send(selected.handle,selected.generation,{...p,draftRef:{...draftRef,path:"../../outside.yml"}})).rejects.toThrow();
  expect(prepared).toHaveBeenCalledOnce();
  expect(start).toHaveBeenCalledOnce();
  await chat.dispose();
}));

it("revokes an active native turn when signing out, before legacy sign-out can finish", async () => fixture(async ({make,start,legacy}) => {
  let finish!: () => void;
  const wait = new Promise<void>(resolve => { finish = resolve; });
  legacy.signOutChatGPTAccount = vi.fn(async () => { await wait; return {remoteRevoked: true}; });
  const instance=make(true);
  start.mockImplementationOnce(async (_input, signal) => new Promise((_,reject) => {
    signal.addEventListener("abort", () => reject(Error("revoked before worker startup")), {once:true});
  }));
  const chat=await instance.assistant.open(topic,"codex");
  const result=expect(instance.assistant.send(chat.handle,chat.generation,send("wait"))).rejects.toThrow();
  await vi.waitFor(()=>expect(start).toHaveBeenCalledOnce());
  const revoke=instance.assistant.signOutChatGPTAccount!("account-one");
  try {
    await vi.waitFor(()=>expect(start.mock.calls[0][1].aborted).toBe(true));
    await result;
    await expect(instance.assistant.open(topic,"codex")).rejects.toThrow();
  } finally { finish(); }
  await revoke;
  await instance.dispose();
}));


it("scopes a settled turn's background job across navigation, later Stop, sign-out and a retried application quit",async()=>fixture(async f=>{
  const {home,legacy,owner,start,accessToken,prompt}=f;
  let settled!: (value:{state:"cancelled"})=>void;
  const result=new Promise<{state:"cancelled"}>(resolve=>{settled=resolve;});
  const nativeStop=vi.fn(async()=>{settled({state:"cancelled"});return true;}).mockResolvedValueOnce(false);
  const activate=vi.fn();
  const project={path:home,dev:1n,ino:2n};
  legacy.signOutChatGPTAccount=vi.fn(async()=>{f.disconnect();return {remoteRevoked:true};});
  const app=composeOpenCodeAssistant(legacy,{
    home,crypto:{seal:t=>t,open:t=>t},owner,start,accessToken,nativeModes:true,select:()=>false,
    direct:{select:()=>true,bind:async scope=>({workdir:project,owner:JSON.stringify(scope),checkOwner:async()=>{}}),
      start:async (input,signal)=>({...await start(input,signal),qualifyPermission:async()=>({
        label:"stock_exec",mutates:true,detail:"fixture command in background",prepare:async()=>({activate})
      })})}
  });
  const chat=await app.assistant.open(topic,"codex");
  prompt.mockImplementationOnce(async(_,callbacks)=>{
    const ballot=await callbacks?.approve?.({sessionId,toolCall:{toolCallId:"bg1",kind:"execute"},options:[]},new AbortController().signal);
    if(!ballot)throw Error("expected a single approved native job");
    ballot.activate();
    callbacks?.backgroundTask?.({id:"native_job",toolCallId:"bg1",result,stop:nativeStop});
    callbacks?.update?.({sessionId,update:{sessionUpdate:"agent_message_chunk",content:{type:"text",text:"started"}}});
    return {stopReason:"end_turn"};
  });
  const reply=app.assistant.send(chat.handle,0,send("start in background"));
  await vi.waitFor(async()=>expect(await app.assistant.permissions(chat.handle,0)).toHaveLength(1));
  await app.assistant.decide(chat.handle,0,(await app.assistant.permissions(chat.handle,0))[0].id,true);
  await reply;
  expect(activate).toHaveBeenCalledOnce();
  const [job]=await app.assistant.backgroundTasks!(chat.handle,0);
  expect(job).toMatchObject({state:"running"});
  const other=await app.assistant.open("other-project","codex");
  expect(await app.assistant.backgroundTasks!(other.handle,0)).toEqual([]);
  expect(await app.assistant.stopBackgroundTask!(other.handle,0,job.id)).toBe(false);
  const back=await app.assistant.open(topic,"codex");
  expect(await app.assistant.backgroundTasks!(back.handle,0)).toEqual([job]);

  let finishNext!:()=>void;
  const next=new Promise<void>(resolve=>{finishNext=resolve;});
  prompt.mockImplementationOnce(async()=>{await next;return {stopReason:"cancelled"};});
  const second=app.assistant.send(back.handle,0,send("new turn"),"new-ticket");
  await vi.waitFor(()=>expect(prompt).toHaveBeenCalledTimes(2));
  try {await app.assistant.cancel(back.handle,0,"new-ticket");} finally {finishNext();await second.catch(()=>{});}
  expect(await app.assistant.backgroundTasks!(back.handle,0)).toEqual([job]);

  await app.assistant.signOutChatGPTAccount!("account-one");
  await expect(app.assistant.send(back.handle,0,send("not permitted"))).rejects.toThrow();
  // This old chat is not an account-independent task manager; its handle
  // grants neither inference nor action authority once its principal is gone.
  await expect(app.assistant.stopBackgroundTask!(back.handle,0,job.id)).rejects.toThrow();
  expect(accessToken).toHaveBeenCalledTimes(2);
  expect(nativeStop).not.toHaveBeenCalled();
  await expect(app.dispose()).rejects.toThrow();
  await app.dispose(); // Re-check the actual live job, do not reuse the first failed attempt.
  expect(nativeStop).toHaveBeenCalledTimes(2);
  expect(activate).toHaveBeenCalledOnce();
}));

it("on quit, stops an approved background job before aborting its still-thinking worker, without waiting for the model",async()=>fixture(async ({home,legacy,owner,start,accessToken,prompt})=>{
  let nativeOutcome!: (value:{state:"unknown"|"cancelled"})=>void, started!:()=>void;
  const jobResult=new Promise<{state:"unknown"|"cancelled"}>(r=>{nativeOutcome=r;});
  const ready=new Promise<void>(r=>{started=r;});
  const events:string[]=[];
  const mount=()=>composeOpenCodeAssistant(legacy,{
    home,crypto:{seal:t=>t,open:t=>t},owner,start,accessToken,nativeModes:true,select:()=>false,
    direct:{select:()=>true,bind:async()=>({workdir:{path:home,dev:1n,ino:2n},owner:"fixture",checkOwner:async()=>{}}),
      start:async (input,signal)=>{
        signal.addEventListener("abort",()=>{events.push("abort-worker");nativeOutcome({state:"unknown"});},{once:true});
        return {...await start(input,signal),qualifyPermission:async()=>({label:"stock_exec",mutates:true,
          detail:"background fixture",prepare:async()=>({activate:()=>{events.push("approve");}})})};
      }}
  });
  const app=mount();
  const chat=await app.assistant.open(topic,"codex");
  prompt.mockImplementationOnce(async(_,cb)=>{
    const ballot=await cb!.approve!({sessionId,toolCall:{toolCallId:"busy-bg",kind:"execute"},options:[]},new AbortController().signal);
    if(!ballot) throw Error("no ballot");
    ballot.activate();
    cb!.backgroundTask!({id:"native-bg",toolCallId:"busy-bg",result:jobResult,
      stop:async()=>{events.push("native-stop");nativeOutcome({state:"cancelled"});return true;}});
    started();
    return new Promise(()=>{}); // Simulated inference has not responded yet.
  });
  const reply=app.assistant.send(chat.handle,0,send("start native job")).catch(()=>{});
  await vi.waitFor(async()=>expect(await app.assistant.permissions(chat.handle,0)).toHaveLength(1));
  await app.assistant.decide(chat.handle,0,(await app.assistant.permissions(chat.handle,0))[0].id,true);
  await ready;
  await app.dispose();
  await reply;
  expect(events).toEqual(["approve","native-stop","abort-worker"]);
  expect(await jobResult).toEqual({state:"cancelled"});
  const restarted=mount();
  try {
    const again=await restarted.assistant.open(topic,"codex");
    expect(again.messages.flatMap(m=>m.toolActivity ?? [])).toContainEqual(expect.objectContaining({
      name:"shell",background:expect.objectContaining({state:"cancelled"})
    }));
    expect(prompt).toHaveBeenCalledOnce();
  } finally {await restarted.dispose();}
}));

it("qualifies topic Bash without requiring a selected file or starting it for other connections", async () => fixture(async ({make,start}) => {
  const pipelineInfo = { qualify: vi.fn(async () => undefined) };
  const topicTools = vi.fn(async () => ({ pipelineInfo }));
  const project = vi.fn();
  const mounted = make(true, project, topicTools);
  await expect(mounted.assistant.open(topic, "qwen")).rejects.toThrow();
  await mounted.assistant.open("fixture", "codex");
  expect(topicTools).not.toHaveBeenCalled();
  const chat = await mounted.assistant.open(topic, "codex");
  expect(topicTools).not.toHaveBeenCalled();
  await mounted.assistant.send(chat.handle, chat.generation, send("Check a saved pipeline"));
  expect(topicTools).toHaveBeenCalledExactlyOnceWith(topic, expect.any(AbortSignal));
  expect(start.mock.calls[0][0]).toMatchObject({ pipelineInfo });
  expect(start.mock.calls[0][0].projectedFile).toBeUndefined();
  expect(project).not.toHaveBeenCalled();
  await mounted.dispose();
}));

it("keeps a failed account refresh in the same chat after restart and retries its exact user turn once", async () => fixture(async ({make, start, prompt, accessToken}) => {
  accessToken.mockRejectedValueOnce(new ChatGPTSignInError("refreshResponse"));
  const first=make(true);
  const open=await first.assistant.open(topic,"codex");
  const question="Please check the saved pipeline";
  const failed=await first.assistant.send(open.handle,open.generation,send(question));
  expect(failed.messages).toMatchObject([
    {role:"user",text:question}, {role:"assistant",nativeFailure:"refresh"},
  ]);
  expect(failed.retry).toMatchObject({messageIndex:1});
  expect(start).not.toHaveBeenCalled();
  expect(prompt).not.toHaveBeenCalled();
  await first.dispose();

  const second=make(true);
  const again=await second.assistant.open(topic,"codex");
  expect(again.messages).toEqual(failed.messages);
  expect(again.retry).toEqual(failed.retry);
  const id=again.retry!.id;
  const run=()=>second.assistant.retry!(again.handle,again.generation,id,"retry-token");
  const results=await Promise.allSettled([run(),run()]);
  expect(results.filter(x=>x.status==="fulfilled")).toHaveLength(1);
  expect(results.filter(x=>x.status==="rejected")).toHaveLength(1);
  const finished=await second.assistant.open(topic,"codex");
  expect(finished.messages).toEqual([
    {role:"user",text:question}, {role:"assistant",text:"fixture response",openCodeOutcome:{execution:"succeeded",history:"saved"}},
  ]);
  expect(finished.retry).toBeUndefined();
  expect(prompt).toHaveBeenCalledTimes(1);
  expect(prompt.mock.calls[0][0]).toEqual([{type:"text",text:question}]);
  await expect(run()).rejects.toThrow();
  await second.dispose();
}));

it("persists a ChatGPT rejection as a safe in-chat diagnostic with no unsafe retry claim", async () => fixture(async ({make,prompt}) => {
  const first=make(true);
  const open=await first.assistant.open(topic,"codex");
  const issue={kind:"permission" as const, status:403, round:2, requestId:"req_"+"b".repeat(24)};
  prompt.mockRejectedValueOnce(new OpenCodeTurnError(issue));
  const failed=await first.assistant.send(open.handle,open.generation,send("Fixture question"));
  expect(failed.messages).toEqual([
    {role:"user",text:"Fixture question"},
    {role:"assistant",text:"",nativeInterruption:"disconnected",nativeIssue:issue,openCodeOutcome:{execution:"unconfirmed",history:"notSaved"}},
  ]);
  expect(failed.retry).toBeUndefined();
  await first.dispose();
  const second=make(true);
  const reopened=await second.assistant.open(topic,"codex");
  expect(reopened.messages).toEqual(failed.messages);
  expect(reopened.retry).toBeUndefined();
  expect(prompt).toHaveBeenCalledOnce();
  await second.dispose();
}));

it.each([
  ["a completed session with a draft", false, "Keep this unsent"],
  ["a completed session without a draft", false, undefined],
  ["a startup error with an empty composer", true, ""],
] as const)("clears %s immediately in the real vault without replay", async (_case, failStartup, draft) => fixture(async ({make,start,restored,prompt}) => {
  const first = make(true);
  const chat = await first.assistant.open(topic, "codex");
  if (failStartup) start.mockRejectedValueOnce(Error("Synthetic startup failure"));
  try {
    const previous = await first.assistant.send(chat.handle, chat.generation, send("Previous context"));
    expect(previous.messages).toHaveLength(2);
    if (draft !== undefined) await first.assistant.saveComposer(chat.handle, chat.generation, send(draft));
    const cleared = await first.assistant.beginReset(chat.handle, chat.generation, true);
    expect(cleared).toMatchObject({handle:chat.handle,generation:chat.generation+1,messages:[]});
    expect(cleared.composer?.question).toBe(draft);
    expect(cleared.resetUndo).toBeUndefined();
    expect(cleared.retry).toBeUndefined();
    expect(start).toHaveBeenCalledTimes(1);
    await expect(first.assistant.beginReset(chat.handle, chat.generation, true)).rejects.toThrow();
  } finally { await first.dispose(); }

  const restarted = make(true);
  try {
    const reopened = await restarted.assistant.open(topic, "codex");
    expect(reopened).toMatchObject({generation:chat.generation+1,messages:[]});
    expect(reopened.composer?.question).toBe(draft);
    expect(reopened.resetUndo).toBeUndefined();
    expect(start).toHaveBeenCalledTimes(1);
    const next = await restarted.assistant.send(reopened.handle,reopened.generation,send("Fresh context"));
    expect(next.messages.map(row=>row.text)).toEqual(["Fresh context","fixture response"]);
    expect(restored.at(-1)).toBeUndefined();
    expect(prompt.mock.calls.at(-1)?.[0]).toEqual([{type:"text",text:"Fresh context"}]);
  } finally { await restarted.dispose(); }
}));

it("keeps the routed handle usable after reset expiry without reopening or restoring the cleared native profile", async () => fixture(async ({ make, restored, prompt, accessToken }) => {
  const clock = vi.spyOn(Date, "now");
  let now = Date.now();
  clock.mockImplementation(() => now);
  const instance = make(true);
  const { assistant } = instance;
  try {
    const chat = await assistant.open(topic, "codex");
    const committed = await assistant.send(chat.handle, chat.generation, send("old context"));
    const pending = await assistant.beginReset(chat.handle, chat.generation);
    expect(pending).toMatchObject({
      handle: chat.handle,
      generation: chat.generation + 1,
      messages: [],
      resetUndo: { previousMessages: committed.messages },
    });
    const undo = await assistant.undoReset(chat.handle, pending.generation, pending.resetUndo!.token);
    expect(undo.messages).toEqual(committed.messages);
    const cleared = await assistant.beginReset(chat.handle, undo.generation);
    await assistant.saveComposer(chat.handle, cleared.generation, send("next draft"));
    now += 6_000;
    const next = await assistant.send(chat.handle, cleared.generation, send("fresh context"));
    expect(next).toMatchObject({ handle: chat.handle, generation: cleared.generation, messages: [
      {role:"user",text:"fresh context"}, {role:"assistant",text:"fixture response"},
    ] });
    expect(next.resetUndo).toBeUndefined();
    expect(restored).toEqual([undefined, undefined]);
    expect(prompt.mock.calls.map(([blocks]) => blocks.map(block => block.type === "text" && block.text)))
      .toEqual([["old context"], ["fresh context"]]);
    expect(accessToken).toHaveBeenCalledTimes(2);
    await expect(assistant.send(chat.handle, chat.generation, send("stale"))).rejects.toThrow();
    expect(prompt).toHaveBeenCalledTimes(2);
  } finally {
    await instance.dispose();
    clock.mockRestore();
  }
}));

it("passes the owned connection and session to the injected runtime without any Docker configuration", async () => fixture(async ({ make, start, legacy }) => {
  const mounted = make(true);
  try {
    const chat = await mounted.assistant.open(topic, "codex");
    const result = await mounted.assistant.send(chat.handle, chat.generation, send("Native runtime fixture"));
    expect(result.messages.at(-1)?.text).toBe("fixture response");
    expect(legacy.open).not.toHaveBeenCalled();
    expect(start).toHaveBeenCalledOnce();
    expect(start.mock.calls[0][0]).toEqual({
      owner: expect.any(Function),
      model: "gpt-fixture",
      token: "synthetic:account-one",
    });
  } finally {
    await mounted.dispose();
  }
}));


it("uses the same workspace authority for catalog and document turns without a UI file grant", async () => fixture(async ({make, start, prompt}) => {
  const project = vi.fn();
  const bindWorkspace = vi.fn(async () => ({
    source: {path:"/test-owned-topic",dev:1n,ino:2n},
    project,
  }));
  const selectedOnly = vi.fn();
  const mounted = make(true,selectedOnly,undefined,bindWorkspace);
  const chat = await mounted.assistant.open(topic,"codex");
  try {
    expect(chat.nativeWorkspaceTools).toBe(true);
    const next = await mounted.assistant.send(chat.handle,chat.generation,{...send("catalog"),intent:"project-pipelines"});
    const path = ".goga/pipelines/fixture.yml";
    await mounted.assistant.send(next.handle,next.generation,{...send("document"),draftRef:{
      kind:"pipeline",path,version:"version",digest:"digest",
    }});
    expect(bindWorkspace).toHaveBeenCalledTimes(2);
    for (const call of bindWorkspace.mock.calls) expect(call).toEqual([topic,expect.any(AbortSignal)]);
    for (const [input] of start.mock.calls) {
      expect(input.workspace).toMatchObject({source:{path:"/test-owned-topic"},project});
      expect(input.projectedFile).toBeUndefined();
    }
    expect(selectedOnly).not.toHaveBeenCalled();
    expect(project).not.toHaveBeenCalled();
    expect(prompt.mock.calls[1][0]).toContainEqual({type:"text",text:"Selected saved project file: " + JSON.stringify(path)});
  } finally { await mounted.dispose(); }
}));

it("routes Qwen and ChatGPT through the same SDK, but never through each other's credentials or session", async () => fixture(async ({home,legacy,owner,start,accessToken,restored})=>{
  const profile={...qwen, endpoint:"http://127.0.0.1:12345/v1",providerRevision:"qwen-identity-1"};
  let selected={...profile};
  vi.mocked(legacy.listConnections).mockImplementation(async()=>[codex, selected]);
  const qwenCredential=vi.fn(async()=>"fixture-private-key");
  const accountLinked=vi.fn(async()=>true);
  const workspace={path:home,dev:1n,ino:2n};
  const app=composeOpenCodeAssistant(legacy,{
    home,crypto:{seal:s=>s,open:s=>s},owner,start,accessToken,accountLinked,qwenCredential,select:()=>false,nativeModes:true,
    direct:{bind:async()=>({owner:"primary-or-topic",workdir:workspace,checkOwner:async()=>{}}),select:()=>true,start},
  });
  try {
    const q=await app.assistant.open(topic,"qwen");
    expect(q).toMatchObject({backend:"opencode-native-exa",nativeStockExecution:true,nativeModes:true});
    await app.assistant.send(q.handle,q.generation,send("first Qwen turn"));
    expect(start.mock.calls.at(-1)?.[0]).toMatchObject({model:profile.model,provider:{kind:"qwen",endpoint:profile.endpoint},token:"fixture-private-key",directWorkspace:workspace});
    expect(qwenCredential).toHaveBeenCalledOnce();
    expect(accountLinked).not.toHaveBeenCalled();
    expect(accessToken).not.toHaveBeenCalled();
    const c=await app.assistant.open(topic,"codex");
    expect(c.messages).toHaveLength(0);
    await app.assistant.send(c.handle,c.generation,send("ChatGPT independent"));
    expect(start.mock.calls.at(-1)?.[0].token).toBe("synthetic:account-one");
    expect(restored.at(-1)).toBeUndefined();
    expect((await app.assistant.open(topic,"qwen")).messages[0].text).toBe("first Qwen turn");
    selected={...selected,providerRevision:"qwen-identity-2"};
    await expect(app.assistant.send(q.handle,q.generation,send("stale Qwen turn"))).rejects.toThrow();
    expect((await app.assistant.open(topic,"qwen")).messages).toHaveLength(0);
    expect(qwenCredential).toHaveBeenCalledOnce();
    expect(legacy.open).not.toHaveBeenCalled();
  } finally { await app.dispose(); }
}));

it("does not silently run Qwen through legacy ACP when the direct SDK is unavailable", async () => fixture(async ({make,legacy})=>{
  vi.mocked(legacy.listConnections).mockResolvedValue([{...qwen,endpoint:"http://127.0.0.1:12345/v1"}]);
  const app=make(true);
  try {
    await expect(app.assistant.open(topic,"qwen")).rejects.toThrow();
    expect(legacy.open).not.toHaveBeenCalled();
  } finally {await app.dispose();}
}));

it.each([
  ["codex",undefined,"http://127.0.0.1:50329/v1"],
  ["codex","codex-custom","https://models.example.org/v1"],
  ["opencode",undefined,"http://127.0.0.1:50329/v1"],
] as const)("uses the selected %s endpoint in native OpenCode rather than another harness (%s)",async(agent,auth,endpoint)=>fixture(async ({home,legacy,owner,start,accessToken})=>{
  const profile:AssistantConnection={id:"model-provider",name:"Model provider",agent,auth,endpoint,model:"test-model",envKeys:["OPENAI_API_KEY"],providerRevision:"rev"};
  if (auth === "codex-custom") profile.reasoningEffort = "Deep.v2_Custom-1";
  vi.mocked(legacy.listConnections).mockResolvedValue([profile]);
  const workspace={path:home,dev:1n,ino:2n};
  const key=vi.fn(async()=>"native-provider-private-key");
  const app=composeOpenCodeAssistant(legacy,{
    home,crypto:{seal:s=>s,open:s=>s},owner,start,accessToken,accountLinked:vi.fn(async()=>false),qwenCredential:key,select:()=>false,nativeModes:true,
    direct:{select:()=>true,bind:async()=>({owner:"primary-or-topic",workdir:workspace,checkOwner:async()=>{}}),start},
  });
  try {
    const chat=await app.assistant.open(topic,profile.id);
    expect(chat).toMatchObject({backend:"opencode-native-exa",nativeStockExecution:true,nativeModes:true});
    await app.assistant.send(chat.handle,chat.generation,send("endpoint turn"));
    expect(start.mock.calls.at(-1)?.[0]).toMatchObject({model:profile.model,provider:{kind:agent,endpoint,...(auth==="codex-custom" && {reasoningEffort:"Deep.v2_Custom-1"})},token:"native-provider-private-key",directWorkspace:workspace});
    expect(key).toHaveBeenCalledOnce();
    expect(accessToken).not.toHaveBeenCalled();
    expect(legacy.open).not.toHaveBeenCalled();
    if (auth === "codex-custom") {
      // The open chat owns an immutable provider binding, not a stale effort.
      // Keep the same handle/history for new settings and for clearing the field.
      for (const value of ["Next_Mode.v2", undefined]) {
        vi.mocked(legacy.listConnections).mockResolvedValue([{...profile,reasoningEffort:value}]);
        await app.assistant.send(chat.handle,chat.generation,send("next " + (value || "default")));
        const target = start.mock.lastCall?.[0].provider;
        expect(target?.reasoningEffort).toBe(value);
        if (!value) expect(target).not.toHaveProperty("reasoningEffort");
      }
    }
    expect((await app.assistant.open(topic,profile.id)).messages[0].text).toBe("endpoint turn");
  } finally {await app.dispose();}
}));

it.each(["codex-account","codex-custom","qwen"] as const)(
  "binds live folder membership before first model request across restart and reset (%s)", async kind =>
    fixture(async ({home,legacy,owner,start,accessToken}) => {
      const {mkdir,writeFile,rename}=await import("node:fs/promises");
      const {AssistantSkillLibrary}=await import("../src/host/assistant/skill-library");
      const library=new AssistantSkillLibrary(home), folder=home+"/team-skills";
      const create=async(name:string)=>{await mkdir(folder+"/"+name,{recursive:true});await writeFile(folder+"/"+name+"/SKILL.md","body:"+name);};
      await create("original");await create("excluded");
      const selected=await library.pick(folder);await library.add(selected.id,"Engineering");
      const profile:AssistantConnection=kind==="codex-account"?codex:kind==="qwen"?{...qwen,endpoint:"http://127.0.0.1:12345/v1"}:
        {...codex,auth:"codex-custom",endpoint:"https://fixture.example/v1",chatGPTLinked:undefined,chatGPTAccountId:undefined};
      let excluded="excluded";
      vi.mocked(legacy.listConnections).mockImplementation(async()=>[{...profile,skillExclusions:{[selected.id]:[excluded]}}]);
      const workdir={path:home+"/workspace",dev:1n,ino:5n};
      const make=()=>composeOpenCodeAssistant(legacy,{home,crypto:{seal:t=>t,open:t=>t},owner,accessToken,start,
        select:()=>false,nativeModes:true,providerCredential:async()=>"fixture-key",
        direct:{bind:async()=>({owner:"skills-fixture",workdir,checkOwner:async()=>{}}),select:()=>true,start},
        skillLibrary:new AssistantSkillLibrary(home),
      });
      let app=make();
      try{
        let chat=await app.assistant.open(topic.projectId,profile.id);
        expect(chat.skillCommands).toEqual([{command:"/original",label:"original",folder:"Engineering"}]);
        expect(JSON.stringify(chat.skillCommands)).not.toContain(folder);
        await create("later");excluded="original";
        const offered=async()=>{await app.assistant.send(chat.handle,chat.generation,send("ordinary question"));return start.mock.calls.at(-1)![0].externalSkills??[];};
        expect((await offered()).map(s=>s.skillName)).toEqual(["original"]);
        await app.dispose();app=make();chat=await app.assistant.open(topic.projectId,profile.id);
        expect(chat.skillCommands?.map(r=>r.command)).toEqual(["/original"]);
        expect((await offered()).map(s=>s.skillName)).toEqual(["original"]);
        chat=await app.assistant.clear(chat.handle,chat.generation);await create("post-reset");
        const refreshed=await offered();expect(refreshed.map(s=>s.skillName)).toEqual(["excluded","later"]);
        expect(chat.skillCommands?.map(r=>r.command)).toEqual(["/excluded","/later"]);
        const cap=refreshed.find(s=>s.skillName==="excluded")!;expect(await cap.read()).toBe("body:excluded");
        await rename(folder,folder+"-absent");await expect(cap.read()).rejects.toThrow();
        expect(await library.list()).toMatchObject([{id:selected.id,unavailable:true}]);
        expect((await offered()).map(s=>s.skillName)).toEqual(["excluded","later"]);
        chat=await app.assistant.clear(chat.handle,chat.generation);expect(await offered()).toEqual([]);
        expect(chat.skillCommands).toEqual([]);
      } finally {await app.dispose();}
    }),
);
