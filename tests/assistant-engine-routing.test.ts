import { describe, expect, it, vi } from "vitest";
import { createAssistantReplyRouter, openCodeChatGPTPrincipal, type SavedChatGPT } from "../src/host/assistant/opencode-reply-routing";
import type {
  AssistantAPI,
  AssistantChat,
  AssistantConnection,
  AssistantPermission,
  AssistantPrompt,
} from "../src/shared/assistant";
import type { ScopeRef } from "../src/shared/context";
import { t } from "../src/shared/i18n";

const auth: SavedChatGPT = {
  id: "saved",
  agent: "codex",
  auth: "chatgpt",
  chatGPTLinked: true,
  chatGPTAccountId: "account",
  model: "fixture",
  endpoint: "",
  envKeys: [],
  name: "Saved",
};
const other: AssistantConnection = {
  ...auth,
  id: "local",
  agent: "claude",
  auth: undefined,
};
const temporary: AssistantConnection = {
  ...auth,
  id: "session",
  lifetime: "session",
};
const topic = {
  projectId: "project",
  year: "2026",
  topic: "topic",
  branch: "topic",
  contextId: "ctx-" + "a".repeat(64),
  revision: "e88a47f5-e7dc-4e48-9dfd-ecb3f45c4f53",
};
const newRevision = {
  ...topic,
  revision: "ca348ced-ea5e-46c4-8b67-e37ed0ef8ccb",
};
const textPrompt: AssistantPrompt = {
  question: "Question",
  intent: "overview",
  attachments: [],
};
const rawHandle = "same-inner-handle";
const makeChat = (generation = 0, handle = rawHandle): AssistantChat => ({
  handle,
  generation,
  messages: [],
});
function deferred<T>() {
  let resolve!: (result: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
function fixture(projectedEdits = false, stockExecution = false, nativeModes = false) {
  const raw = vi.fn(async (scope?: ScopeRef | null, id?: string) =>
    makeChat(0, id === other.id ? rawHandle : JSON.stringify([scope, id])),
  );
  const legacy = {
    open: raw,
    send: vi.fn(async () => makeChat()),
    steer: vi.fn<NonNullable<AssistantAPI["steer"]>>(async () => "accepted"),
    clear: vi.fn(async () => makeChat(1)),
    beginReset: vi.fn(async () => makeChat(1)),
    undoReset: vi.fn(async () => makeChat(2)),
    cancel: vi.fn(async () => {}),
    saveComposer: vi.fn(async () => {}),
    pendingQuestion: vi.fn(async () => null),
    answerQuestion: vi.fn(async () => {}),
    permissions: vi.fn(async () => []),
    setLiveAuto: vi.fn(async () => true),
    decide: vi.fn(async () => {}),
    dismissCatalogProposal: vi.fn(async () => {}),
    retry: vi.fn(async () => makeChat()),
    progress: vi.fn(async () => null),
    listConnections: vi.fn(async () => [auth, other, temporary]),
    saveConnection: vi.fn(async () => auth),
    removeConnection: vi.fn(async () => {}),
    listChatGPTAccounts: vi.fn(async () => [{ id: "account", linked: true }]),
    listClaudeNativeModels: vi.fn(async (_accountId: string) => [{ id: "sonnet", name: "Claude Sonnet" }]),
    checkConnection: vi.fn(async () => ({ available: true, message: "" })),
    listSavedArchives: vi.fn(async () => []),
    readSavedArchive: vi.fn(async () => makeChat()),
    clearSavedArchive: vi.fn(async () => {}),
    archives: vi.fn(async () => []),
    readArchive: vi.fn(async () => makeChat()),
    clearArchive: vi.fn(async () => {}),
  } satisfies AssistantAPI;
  // Distinct backends deliberately use the same raw display handle to test the fence.
  const native = {
    open: vi.fn(async (_scope?: ScopeRef | null, _id?: string, _principal?: string) => makeChat()),
    send: vi.fn<AssistantAPI["send"]>(async () => makeChat()),
    steer: vi.fn<NonNullable<AssistantAPI["steer"]>>(async () => "accepted"),
    cancel: vi.fn<AssistantAPI["cancel"]>(async () => {}),
    beginReset: vi.fn<AssistantAPI["beginReset"]>(async () => makeChat(1)),
    undoReset: vi.fn<AssistantAPI["undoReset"]>(async () => makeChat(2)),
    clear: vi.fn<AssistantAPI["clear"]>(async () => makeChat(1)),
    saveComposer: vi.fn<AssistantAPI["saveComposer"]>(async () => {}),
    progress: vi.fn<NonNullable<AssistantAPI["progress"]>>(async () => null),
    permissions: vi.fn<AssistantAPI["permissions"]>(async () => []),
    setLiveAuto: vi.fn<NonNullable<AssistantAPI["setLiveAuto"]>>(async () => true),
    decide: vi.fn<AssistantAPI["decide"]>(async () => {}),
  };
  const select = vi.fn(
    async (scope: ScopeRef | null) =>
      scope !== null && typeof scope !== "string",
  );
  const route = createAssistantReplyRouter(legacy, { backend: native, select, projectedEdits, stockExecution, nativeModes });
  return { legacy, native, select, route };
}

describe("reply-only OpenCode host routing", () => {
  it.each(["codex","qwen","opencode"] as const)("passes %s only the supported passive screen on send and steer, never in a saved draft", async agent => {
    const { legacy, native, route } = fixture();
    const endpoint: AssistantConnection = {agent, id:"endpoint", name:"Endpoint", model:"fixture",
      endpoint:"https://model.example/v1", envKeys:[]};
    legacy.listConnections.mockResolvedValue([endpoint]);
    const chat = await route.open(topic, endpoint.id);
    const user = { ...textPrompt, question:"Where am I?", attachments:[] };
    const next = { ...user, question:"And now?" };
    const firstScreen = {screen:"settings", section:"workspace"} as const;
    const nextScreen = {screen:"home"} as const;
    const supportsScreen = agent !== "opencode";
    await route.saveComposer(chat.handle,0,{...user, screenContext:firstScreen});
    expect(native.saveComposer).toHaveBeenCalledExactlyOnceWith(rawHandle,0,user);
    await route.send(chat.handle,0,{...user,screenContext:firstScreen},"turn");
    expect(native.send).toHaveBeenCalledExactlyOnceWith(rawHandle,0,
      supportsScreen ? {...user,screenContext:firstScreen} : user, "turn");
    expect(await route.steer!(chat.handle,0,"turn","follow",{...next,screenContext:nextScreen})).toBe("accepted");
    expect(native.steer).toHaveBeenCalledExactlyOnceWith(rawHandle,0,"turn","follow",
      supportsScreen ? {...next,screenContext:nextScreen} : next);
    expect(legacy.send).not.toHaveBeenCalled();
  });

  it.each(["claude-account","claude-custom","unrelated"] as const)("passes %s only its public screen metadata on a legacy turn but not in a saved draft", async auth => {
    const { legacy, native, route } = fixture();
    const isClaude = auth !== "unrelated";
    const profile: AssistantConnection = {...other, ...(isClaude ? {auth} : {agent:"codex",auth:"chatgpt",chatGPTLinked:false}), id:other.id};
    legacy.listConnections.mockResolvedValue([profile]);
    const chat=await route.open(topic,profile.id);
    const screenContext={screen:"settings",section:"workspace"} as const;
    const body={...textPrompt,screenContext,nativeContext:[{kind:"workspace-file" as const,path:"notes.md"}]};
    const expected=isClaude?{...textPrompt,screenContext}:textPrompt;
    await route.send(chat.handle,0,body,"turn");
    expect(legacy.send).toHaveBeenCalledExactlyOnceWith(rawHandle,0,expected,"turn");
    expect(await route.steer!(chat.handle,0,"turn","next",body)).toBe("accepted");
    expect(legacy.steer).toHaveBeenCalledExactlyOnceWith(rawHandle,0,"turn","next",expected);
    await route.saveComposer(chat.handle,0,body);
    expect(legacy.saveComposer).toHaveBeenCalledExactlyOnceWith(rawHandle,0,textPrompt);
    if(isClaude){
      await expect(route.send(chat.handle,0,{...textPrompt,screenContext:{screen:"settings",section:"arbitrary text"}},"turn")).rejects.toThrow();
      expect(legacy.send).toHaveBeenCalledOnce();
    }
    expect(native.send).not.toHaveBeenCalled();
  });
  it("keeps Claude model discovery in the Settings backend when OpenCode routing is mounted", async () => {
    const { legacy, native, route } = fixture();
    const accountId = "00000000-0000-4000-8000-000000000001";
    await expect(route.listClaudeNativeModels?.(accountId)).resolves.toEqual([
      { id: "sonnet", name: "Claude Sonnet" },
    ]);
    expect(legacy.listClaudeNativeModels).toHaveBeenCalledExactlyOnceWith(accountId);
    expect(native.open).not.toHaveBeenCalled();
  });
  it("routes a focused diagnostic only to the legacy chat which qualified it", async () => {
    const {legacy,native,route} = fixture();
    const claude = {...other,id:"claude",agent:"claude" as const};
    legacy.listConnections.mockResolvedValue([auth,other,temporary,claude]);
    legacy.open
      .mockResolvedValueOnce({...makeChat(0,"claude-a"),desktopDiagnostics:true})
      .mockResolvedValueOnce(makeChat())
      .mockResolvedValueOnce({...makeChat(0,"claude-app"),desktopDiagnostics:true});
    const p = {...textPrompt,diagnosticRef:"0ee2cd80-cd73-4b45-9ef6-892b58703f27"};
    const chat = await route.open(topic,claude.id);
    legacy.send.mockResolvedValueOnce({...makeChat(0,"claude-a"),desktopDiagnostics:true});
    await expect(route.send(chat.handle,0,p)).resolves.toMatchObject({desktopDiagnostics:true});
    expect(legacy.send).toHaveBeenCalledExactlyOnceWith("claude-a",0,p,undefined);
    const unrelated = await route.open(topic,other.id);
    await expect(route.send(unrelated.handle,0,p)).rejects.toThrow();
    const app = await route.open(null,claude.id,"app-diagnostics");
    // Old callers may still pass this tag; app errors open the ordinary app chat.
    expect(legacy.open).toHaveBeenLastCalledWith(null,claude.id);
    expect(app.desktopDiagnostics).toBe(true);
    expect(app.handle).not.toBe(chat.handle);
    expect(native.send).not.toHaveBeenCalled();
    expect(legacy.send).toHaveBeenCalledOnce();
  });
  it("routes live Auto only to the qualified engine behind the exact chat handle", async () => {
    const { legacy, native, route } = fixture(false, true, true);
    const token = crypto.randomUUID();
    const chat = await route.open(topic, auth.id);
    const unrelated = await route.open(topic, other.id);
    await expect(route.setLiveAuto!(unrelated.handle, 0, token, true)).resolves.toBe(false);
    expect(legacy.setLiveAuto).not.toHaveBeenCalled();
    expect(native.setLiveAuto).not.toHaveBeenCalled();
    await expect(route.setLiveAuto!(chat.handle, 1, token, true)).rejects.toThrow();
    await expect(route.setLiveAuto!(chat.handle, 0, token, true)).resolves.toBe(true);
    expect(native.setLiveAuto).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, token, true);
  });
  it("selects only an explicitly opted-in saved linked ChatGPT chat and keeps Settings and archives in the original API", async () => {
    const { legacy, native, select, route } = fixture();
    await route.open(topic, auth.id);
    await route.open(null, auth.id);
    await route.open(topic, other.id);
    await route.open(topic, temporary.id);
    expect(native.open).toHaveBeenCalledTimes(1);
    expect(native.open).toHaveBeenCalledWith(topic, auth.id, openCodeChatGPTPrincipal(auth));
    expect(select).toHaveBeenCalledTimes(2);
    expect(legacy.open).toHaveBeenCalledTimes(3);
    expect(await route.listChatGPTAccounts?.()).toEqual([
      { id: "account", linked: true },
    ]);
    await route.clearSavedArchive("archive", 3);
    expect(legacy.clearSavedArchive).toHaveBeenCalledExactlyOnceWith(
      "archive",
      3,
    );
    expect(await route.savedConnectionsLocked?.()).toBeUndefined();
  });

  it("pins a host selection before opening, never falls back on open/reopen/send failure or changed eligibility", async () => {
    const { legacy, native, select, route } = fixture();
    native.open.mockRejectedValueOnce(Error("native unavailable"));
    await expect(route.open(topic, auth.id)).rejects.toThrow(
      "native unavailable",
    );
    select.mockResolvedValue(false);
    const started = await route.open(newRevision, auth.id);
    expect(legacy.open).not.toHaveBeenCalled();
    expect(native.open).toHaveBeenCalledTimes(2);
    native.send.mockRejectedValueOnce(Error("native disconnected"));
    await expect(route.send(started.handle, 0, textPrompt)).rejects.toThrow(
      "native disconnected",
    );
    expect(legacy.send).not.toHaveBeenCalled();
    legacy.listConnections.mockResolvedValueOnce([
      { ...auth, chatGPTLinked: false },
      other,
      temporary,
    ]);
    await expect(route.open(topic, auth.id)).rejects.toThrow();
    expect(legacy.open).not.toHaveBeenCalled();
  });

  it("does not accept raw handles or expose a cross-backend alias", async () => {
    const { legacy, native, route } = fixture();
    const a = await route.open(topic, auth.id);
    const b = await route.open(topic, other.id);
    expect(a.handle).not.toBe(b.handle);
    for (const h of [a.handle, b.handle]) expect(h).toMatch(/^[0-9a-f-]{36}$/);
    expect((await route.open(topic, auth.id)).handle).toBe(a.handle);
    await expect(route.send(rawHandle, 0, textPrompt)).rejects.toThrow();
    expect((await route.send(a.handle, 0, textPrompt)).handle).toBe(a.handle);
    expect((await route.send(b.handle, 0, textPrompt)).handle).toBe(b.handle);
    expect(native.send).toHaveBeenCalledTimes(1);
    expect(legacy.send).toHaveBeenCalledTimes(1);
    const otherTopic = {
      ...topic,
      topic: "other",
      branch: "other",
      contextId: "ctx-" + "b".repeat(64),
    };
    await expect(route.open(otherTopic, auth.id)).rejects.toThrow();
  });

  it("rejects superseded operations and delayed output after reset without touching a competing route", async () => {
    const { legacy, native, route } = fixture();
    const pending = deferred<AssistantChat>();
    native.send.mockReturnValueOnce(pending.promise);
    const live = await route.open(topic, auth.id);
    const old = route.send(live.handle, 0, textPrompt);
    const reset = await route.beginReset(live.handle, 0);
    expect(reset).toMatchObject({ handle: live.handle, generation: 1 });
    pending.resolve(makeChat());
    await expect(old).rejects.toThrow();
    await expect(route.send(live.handle, 0, textPrompt)).rejects.toThrow();
    expect(native.send).toHaveBeenCalledTimes(1);
    expect(legacy.send).not.toHaveBeenCalled();
  });

  it("acknowledges a native reset if a parallel open already observed its exact successor", async () => {
    const { native, route } = fixture();
    const view = await route.open(topic, auth.id);
    const resetting = deferred<void>(), response = deferred<AssistantChat>();
    native.beginReset.mockImplementationOnce(async () => {
      resetting.resolve();
      return response.promise;
    });
    const pending = route.beginReset(view.handle, view.generation, true);
    const acknowledged = expect(pending).resolves.toMatchObject({
      handle: view.handle, generation: 1, messages: [],
    });
    await resetting.promise;
    native.open.mockResolvedValueOnce(makeChat(1));
    await expect(route.open(topic, auth.id)).resolves.toMatchObject({
      handle: view.handle, generation: 1, messages: [],
    });
    response.resolve(makeChat(1));
    await acknowledged;
    await expect(route.send(view.handle, view.generation, textPrompt)).rejects.toThrow(t("assistantHost.conversationViewExpired"));
    expect(native.beginReset).toHaveBeenCalledExactlyOnceWith(rawHandle, view.generation, true);
    expect(native.send).not.toHaveBeenCalled();
  });

  it("does not acknowledge a native reset once an even newer generation is visible", async () => {
    const { native, route } = fixture();
    const view = await route.open(topic, auth.id);
    const resetting = deferred<void>(), response = deferred<AssistantChat>();
    native.beginReset.mockImplementationOnce(async () => {
      resetting.resolve();
      return response.promise;
    });
    const pending = route.beginReset(view.handle, view.generation, true);
    const rejected = expect(pending).rejects.toThrow();
    await resetting.promise;
    native.open.mockResolvedValueOnce(makeChat(2));
    await expect(route.open(topic, auth.id)).resolves.toMatchObject({ handle: view.handle, generation: 2 });
    response.resolve(makeChat(1));
    await rejected;
  });

  it("does not return a delayed reset over a mutation to the already opened successor", async () => {
    const { native, route } = fixture();
    const view = await route.open(topic, auth.id);
    const resetting = deferred<void>(), response = deferred<AssistantChat>();
    native.beginReset.mockImplementationOnce(async () => {
      resetting.resolve();
      return response.promise;
    });
    const pending = route.beginReset(view.handle, view.generation, true);
    const rejected = expect(pending).rejects.toThrow(t("assistantHost.conversationViewExpired"));
    await resetting.promise;
    native.open.mockResolvedValueOnce(makeChat(1));
    const next = await route.open(topic, auth.id);
    native.send.mockResolvedValueOnce({
      ...makeChat(1), messages: [{ role: "user", text: "Newer conversation" }],
    });
    await expect(route.send(next.handle, next.generation, textPrompt)).resolves.toMatchObject({
      generation: 1, messages: [{ text: "Newer conversation" }],
    });
    response.resolve(makeChat(1));
    await rejected;
    expect(native.beginReset).toHaveBeenCalledOnce();
    expect(native.send).toHaveBeenCalledOnce();
  });

  it("never turns an OpenCode reply, stale UI action, or reset preview into an actionable tool", async () => {
    const { legacy, native, route } = fixture();
    const live = await route.open(topic, auth.id);
    native.send.mockResolvedValueOnce({
      ...makeChat(),
      messages: [
        {
          role: "assistant",
          text: "Text",
          operations: [{}],
          proposal: { text: "overwrite" },
        },
      ],
      resetUndo: {
        token: "undo",
        expiresAt: 9,
        previousMessages: [
          { role: "assistant", text: "Prior", proposal: { text: "overwrite" } },
        ],
      },
      retry: { id: "model-id", messageIndex: 0 },
    });
    const result = await route.send(live.handle, 0, {
      ...textPrompt,
      operationMode: "auto",
      autonomous: true,
      draftRef: {
        kind: "pipeline",
        path: "synthetic.yml",
        version: "v1",
        digest: "fake",
      },
    });
    expect(native.send.mock.calls[0][2]).toEqual(textPrompt);
    expect(result.messages).toEqual([{ role: "assistant", text: "Text" }]);
    expect(result.resetUndo?.previousMessages).toEqual([
      { role: "assistant", text: "Prior" },
    ]);
    expect(result.retry).toBeUndefined();
    expect(await route.permissions(live.handle, 0)).toEqual([]);
    expect(await route.pendingQuestion?.(live.handle, 0)).toBeNull();
    await expect(route.decide(live.handle, 0, "id", true)).rejects.toThrow();
    await expect(route.retry?.(live.handle, 0, "id")).rejects.toThrow();
    expect(legacy.decide).not.toHaveBeenCalled();
    expect(legacy.retry).not.toHaveBeenCalled();
  });

  it("a late open cannot restore the previous topic revision or a retired handle", async () => {
    const { native, route } = fixture();
    const arrived = deferred<void>();
    const snapshot = deferred<AssistantChat>();
    native.open.mockImplementationOnce(async () => {
      arrived.resolve();
      return snapshot.promise;
    });
    const pending = route.open(topic, auth.id);
    const rejected = expect(pending).rejects.toThrow();
    await arrived.promise;
    const live = await route.open(newRevision, auth.id);
    snapshot.resolve(makeChat());
    await rejected;
    expect((await route.send(live.handle, 0, textPrompt)).handle).toBe(
      live.handle,
    );
  });

  it("rejects in-flight native output if the linked account has changed", async () => {
    const { legacy, native, route } = fixture();
    const arrived = deferred<void>();
    const reply = deferred<AssistantChat>();
    native.send.mockImplementationOnce(async () => {
      arrived.resolve();
      return reply.promise;
    });
    const live = await route.open(topic, auth.id);
    const pending = route.send(live.handle, 0, textPrompt);
    const rejected = expect(pending).rejects.toThrow();
    await arrived.promise;
    legacy.listConnections.mockResolvedValue([
      { ...auth, chatGPTAccountId: "new-account" },
    ]);
    reply.resolve(makeChat());
    await rejected;
    await expect(route.open(topic, auth.id)).rejects.toThrow();
    expect(legacy.open).not.toHaveBeenCalled();
    expect(legacy.send).not.toHaveBeenCalled();
  });

  it("reopens a changed, still qualified principal under its own native handle without replay or fallback", async () => {
    const { legacy, native, select, route } = fixture();
    const old = await route.open(topic, auth.id);
    const next = { ...auth, model: "changed-model" };
    legacy.listConnections.mockResolvedValue([next, other, temporary]);
    native.open.mockResolvedValueOnce(makeChat(0, "new-native-handle"));

    await expect(route.send(old.handle, old.generation, textPrompt))
      .rejects.toThrow(t("assistantHost.nativeConnectionChanged"));
    const reopened = await route.open(topic, auth.id);
    expect(reopened.handle).not.toBe(old.handle);
    expect(select).toHaveBeenCalledTimes(2);
    expect(native.open).toHaveBeenLastCalledWith(topic, auth.id, openCodeChatGPTPrincipal(next));
    expect(native.send).not.toHaveBeenCalled();
    expect(legacy.open).not.toHaveBeenCalled();
    await expect(route.saveComposer(old.handle, old.generation, textPrompt)).rejects.toThrow();
    await route.saveComposer(reopened.handle, reopened.generation, textPrompt);
    expect(native.saveComposer).toHaveBeenCalledExactlyOnceWith("new-native-handle", 0, textPrompt);

    // Re-selecting the original model in Settings opens its own prior history,
    // but never resurrects the public handle or approvals from the earlier view.
    legacy.listConnections.mockResolvedValue([auth, other, temporary]);
    const originalHistory = await route.open(topic, auth.id);
    expect(originalHistory.handle).not.toBe(old.handle);
    expect(originalHistory.handle).not.toBe(reopened.handle);
    expect(originalHistory.generation).toBe(old.generation);
    expect(native.send).not.toHaveBeenCalled();
    expect(legacy.open).not.toHaveBeenCalled();
  });
});

describe("native read-only consent", () => {
  const shell: AssistantPermission = {
    id: "raw-shell",
    label: "shell",
    detail: "source ./verify.sh",
    bashPreview: "command",
    mutates: false,
  };
  const search: AssistantPermission = {
    id: "raw-search",
    label: "websearch",
    detail: "site:istqb.org CTFL",
    mutates: false,
  };

  it("preserves an unconfirmed native Read in the visible stock chat, without returning its payload", async () => {
    const {native,route}=fixture(false,true);
    const chat=await route.open(topic,auth.id);
    const row={id:1,name:"read",state:"unknown" as const,argument:"…/diagram.png"};
    native.send.mockResolvedValueOnce({...makeChat(),messages:[
      {role:"assistant",text:"interrupted",toolActivity:[{...row,receipt:"PRIVATE FILE CONTENT"}]},
    ]});
    expect((await route.send(chat.handle,0,textPrompt)).messages[0].toolActivity).toEqual([row]);
  });

  it("keeps only native Shell/Exa receipts and omits legacy draft/activity metadata", async () => {
    const { native, route } = fixture();
    const chat = await route.open(topic, auth.id);
    const bash = {
      id: 1,
      name: "shell",
      state: "completed" as const,
      argument: shell.detail,
      receipt: "Exit 0",
    };
    const rows = [
      { ...bash, pipelineCreateFailure: "invalid_yaml" as const },
      { ...bash, id: 2, name: "file.edit" },
    ];
    native.progress.mockResolvedValueOnce({
      revision: 7,
      text: "stream",
      phase: "preparing-draft",
      tools: rows,
    });
    expect(await route.progress?.(chat.handle, 0, "turn")).toEqual({
      revision: 7,
      text: "stream",
      tools: [bash],
    });
    native.send.mockResolvedValueOnce({
      ...makeChat(),
      messages: [
        {
          role: "assistant",
          text: "done",
          receipts: ["legacy-action"],
          toolActivity: rows,
        },
      ],
    });
    expect((await route.send(chat.handle, 0, textPrompt)).messages).toEqual([
      { role: "assistant", text: "done", toolActivity: [bash] },
    ]);
  });

  it.each([false, true])("projects only explicitly non-mutating Shell and Exa cards (stock=%s), with no Auto or legacy write flags", async (stock) => {
    const { legacy, native, route } = fixture(false, stock);
    const chat = await route.open(topic, auth.id);
    native.permissions.mockResolvedValue([
      {
        ...shell,
        automatic: true,
        path: "irrelevant",
        check: "pipeline-info",
        followUpCheck: "shell-syntax",
      },
      { ...search, bashPreview: "pipeline-info" },
      { ...shell, id: "wrong-kind", label: "file.edit" },
      { ...shell, id: "mutating-shell", mutates: true },
    ]);
    const shown = await route.permissions(chat.handle, 0);
    expect(shown).toEqual([
      {
        id: expect.any(String),
        label: shell.label,
        detail: shell.detail,
        bashPreview: "command",
        mutates: false,
      },
      {
        id: expect.any(String),
        label: search.label,
        detail: search.detail,
        mutates: false,
      },
    ]);
    expect(shown[0].id).not.toBe(shell.id);
    expect(shown[1].id).not.toBe(search.id);
    expect(await route.permissions(chat.handle, 0)).toEqual(shown);
    await expect(
      route.decide(chat.handle, 0, "raw-shell", true),
    ).rejects.toThrow();
    await route.decide(chat.handle, 0, shown[0].id, true);
    await route.decide(chat.handle, 0, shown[1].id, false);
    expect(native.decide.mock.calls).toEqual([
      [rawHandle, 0, "raw-shell", true],
      [rawHandle, 0, "raw-search", false],
    ]);
    expect(await route.permissions(chat.handle, 0)).toEqual([]);
    expect(legacy.decide).not.toHaveBeenCalled();
  });

  it("does not reuse a Bash ballot after its displayed preview kind changes", async () => {
    const { native, route } = fixture();
    const chat = await route.open(topic, auth.id);
    const detail = "goga pipeline demo --info\n\nprintf 'same exact detail'";
    native.permissions.mockResolvedValue([{ ...shell, detail, bashPreview: "command" }]);
    const [ballot] = await route.permissions(chat.handle, 0);
    native.permissions.mockResolvedValue([{ ...shell, detail, bashPreview: "pipeline-info" }]);
    await expect(route.decide(chat.handle, 0, ballot.id, true)).rejects.toThrow();
    expect(native.decide).not.toHaveBeenCalled();
  });

  it("denies double clicks, other handles, changed consent, and old generations", async () => {
    const { native, route } = fixture();
    const chat = await route.open(topic, auth.id);
    const other = await route.open(topic, "local");
    native.permissions.mockResolvedValue([shell, search]);
    const [first, second] = await route.permissions(chat.handle, 0);
    await expect(
      route.decide(other.handle, 0, first.id, true),
    ).rejects.toThrow();
    const attempts = await Promise.allSettled([
      route.decide(chat.handle, 0, first.id, true),
      route.decide(chat.handle, 0, first.id, true),
    ]);
    expect(
      attempts.filter((result) => result.status === "fulfilled"),
    ).toHaveLength(1);
    native.permissions.mockResolvedValue([
      { ...search, detail: "different query" },
    ]);
    await expect(
      route.decide(chat.handle, 0, second.id, true),
    ).rejects.toThrow(t("assistantHost.nativeApprovalExpired"));
    expect(await route.permissions(chat.handle, 0)).toEqual([]);
    const reset = await route.beginReset(chat.handle, 0);
    await expect(
      route.decide(reset.handle, 0, second.id, true),
    ).rejects.toThrow();
    expect(native.decide).toHaveBeenCalledTimes(1);
  });

  it("an account change while checking an approval stops the native grant", async () => {
    const { legacy, native, route } = fixture();
    const chat = await route.open(topic, auth.id);
    native.permissions.mockResolvedValue([search]);
    const [card] = await route.permissions(chat.handle, 0);
    const inBackend = deferred<void>(),
      waiting = deferred<AssistantPermission[]>();
    native.permissions.mockImplementationOnce(async () => {
      inBackend.resolve();
      return waiting.promise;
    });
    const decision = route.decide(chat.handle, 0, card.id, true);
    const denial = expect(decision).rejects.toThrow(t("assistantHost.nativeConnectionChanged"));
    await inBackend.promise;
    legacy.listConnections.mockResolvedValue([
      { ...auth, chatGPTAccountId: "another-account" },
    ]);
    waiting.resolve([search]);
    await denial;
    expect(native.decide).not.toHaveBeenCalled();
    expect(legacy.decide).not.toHaveBeenCalled();
  });
});


it("exposes an exact native patch as manual-only, and binds approval to the reviewed path", async () => {
  const patch = { id: "raw-patch", label: "patch", detail: "exact diff", path: ".goga/pipelines/dev.yml", mutates: true };
  const off = fixture();
  const inactive = await off.route.open(topic, auth.id);
  off.native.permissions.mockResolvedValue([patch]);
  await expect(off.route.permissions(inactive.handle, 0)).resolves.toEqual([]);
  const enabled = fixture(true);
  const chat = await enabled.route.open(topic, auth.id);
  enabled.native.permissions.mockResolvedValue([{ ...patch, automatic: true }, { ...patch, id: "unsafe", path: "../unsafe.yml" }]);
  const [row, unsafe] = await enabled.route.permissions(chat.handle, 0);
  expect(unsafe).toBeUndefined();
  expect(row).toEqual({ ...patch, id: expect.any(String) });
  enabled.native.permissions.mockResolvedValue([{...patch, path: ".goga/pipelines/another.yml"}]);
  await expect(enabled.route.decide(chat.handle, 0, row.id, true)).rejects.toThrow();
  expect(enabled.native.decide).not.toHaveBeenCalled();
});

it("keeps a full large patch review across routing without raising the read tool approval limit", async () => {
  const { route, native } = fixture(true);
  const chat = await route.open(topic, auth.id);
  const detail = "+    replacement\n".repeat(4_000);
  native.permissions.mockResolvedValue([
    { id: "patch-review", label: "patch", detail, path: "fixture.yml", mutates: true },
    { id: "large-shell", label: "shell", detail, mutates: false },
  ]);
  const rows = await route.permissions(chat.handle, chat.generation);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ label: "patch", detail, path: "fixture.yml" });
  await route.decide(chat.handle, chat.generation, rows[0].id, true);
  await expect(route.decide(chat.handle, chat.generation, rows[0].id, true)).rejects.toThrow();
  expect(native.decide).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, "patch-review", true);
});

it("retains interruption evidence and unknown approved actions, without exposing it on a user row", async () => {
  const { route, native } = fixture(true);
  native.open.mockResolvedValueOnce({
    ...makeChat(),
    messages: [
      { role: "user", text: "Previous question", nativeInterruption: "interrupted" },
      { role: "assistant", text: "Partial progress", nativeInterruption: "stopped",
        toolActivity: [{ id: 1, name: "patch", state: "unknown", argument: ".goga/pipelines/check.yml" }] },
    ],
  });
  const chat = await route.open(topic, auth.id);
  expect(chat.messages[0]).not.toHaveProperty("nativeInterruption");
  expect(chat.messages[1]).toMatchObject({
    nativeInterruption: "stopped",
    toolActivity: [{ name: "patch", state: "unknown" }],
  });
});

const nativeQuestion = {
  id: "stock-question-1",
  prompt: "Choose an output.",
  mode: "single" as const,
  options: [{ id: "brief", label: "Brief" }],
  allowCustom: true,
};

it("keeps SDK mode inputs and restored questions away from old native and legacy backends", async () => {
  const previous = fixture(true);
  const legacy = {
    ...previous.legacy,
    resolveInteraction: vi.fn<NonNullable<AssistantAPI["resolveInteraction"]>>(async () => makeChat()),
    continueInteraction: vi.fn<NonNullable<AssistantAPI["continueInteraction"]>>(async () => makeChat()),
  };
  const question: NonNullable<AssistantChat["interaction"]> = {
    id: nativeQuestion.id, kind: "question", status: "waiting", messageIndex: 1, question: nativeQuestion,
  };
  const transcript: AssistantChat = {
    ...makeChat(), messages: [{ role: "user", text: "Question" }, { role: "assistant", text: "Waiting" }],
    interaction: question,
  };
  const native = {
    ...previous.native,
    resolveInteraction: vi.fn<NonNullable<AssistantAPI["resolveInteraction"]>>(async () => ({
      ...transcript, interaction: { ...question, status: "ready" },
    })),
    continueInteraction: vi.fn<NonNullable<AssistantAPI["continueInteraction"]>>(async () => ({
      ...transcript, interaction: undefined,
    })),
  };
  previous.native.open.mockResolvedValue(transcript);
  const route = createAssistantReplyRouter(legacy, {
    backend: native, projectedEdits: true, nativeModes: true, select: previous.select,
  });
  const row = await route.open(topic, auth.id);
  expect(row).toMatchObject({ nativeModes: true, interaction: question });
  expect(row.handle).not.toBe(rawHandle);
  expect(await previous.route.open(topic, auth.id)).not.toHaveProperty("interaction");
  expect(await route.open(topic, other.id)).not.toHaveProperty("nativeModes");

  const modes: AssistantPrompt = { ...textPrompt, operationMode: "plan", autonomous: true };
  await route.send(row.handle, 0, modes);
  expect(native.send).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, modes, undefined);
  await route.saveComposer(row.handle, 0, modes);
  expect(native.saveComposer).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, textPrompt);

  const wish = { kind: "question", answer: { action: "accept", optionIds: ["brief"] } } as const;
  await expect(route.resolveInteraction!(row.handle, 0, question.id, { kind: "action", allow: true })).rejects.toThrow();
  expect(native.resolveInteraction).not.toHaveBeenCalled();
  const decision = { ...wish, answer: { action: "accept" as const, optionIds: ["brief"] } };
  const accepted = await route.resolveInteraction!(row.handle, 0, question.id, decision);
  expect(accepted.interaction?.status).toBe("ready");
  expect(native.resolveInteraction).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, question.id, decision);
  const continuationMode = { operationMode: "review", autonomous: false } as const;
  await expect(route.continueInteraction!(row.handle, 0, question.id, "turn-next", continuationMode)).rejects.toThrow();
  expect(native.continueInteraction).not.toHaveBeenCalled();
  const done = await route.continueInteraction!(row.handle, 0, question.id, "turn-next");
  expect(done.interaction).toBeUndefined();
  expect(native.continueInteraction).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, question.id, "turn-next");
  expect(legacy.resolveInteraction).not.toHaveBeenCalled();
});

it("retains the pending explicit Plan and carries live settings only through the stock question route",async () => {
  const { legacy,native,select } = fixture(false,true);
  const question: NonNullable<AssistantChat["interaction"]> = {
    id:nativeQuestion.id,kind:"question",status:"ready",messageIndex:0,question:nativeQuestion,
  };
  const done: AssistantChat = {...makeChat(),messages:[{role:"assistant",text:"Done"}]};
  native.open.mockResolvedValue({...done,interaction:question,nativeQuestionPlan:true});
  const resume = vi.fn<NonNullable<AssistantAPI["continueInteraction"]>>(async () => done);
  const route = createAssistantReplyRouter(legacy,{
    backend:{...native,continueInteraction:resume},nativeModes:true,stockExecution:true,select,
  });
  const chat = await route.open(topic,auth.id);
  expect(chat).toMatchObject({nativeQuestionPlan:true,interaction:question});
  const selected = {operationMode:"review",autonomous:false} as const;
  expect(await route.continueInteraction!(chat.handle,0,question.id,"next",selected)).not.toHaveProperty("nativeQuestionPlan");
  expect(resume).toHaveBeenCalledExactlyOnceWith(rawHandle,0,question.id,"next",selected);
});

it("does not expose a malformed parked native card or an action disguised as an interaction", async () => {
  const { legacy, native, select } = fixture(true);
  const route = createAssistantReplyRouter(legacy,{ backend: native, nativeModes: true, select });
  const initial = {
    ...makeChat(), messages: [{ role: "assistant" as const, text: "Waiting" }],
  };
  for (const interaction of [
    { id: "bad", kind: "question", status: "waiting", messageIndex: 0, question: nativeQuestion },
    { id: nativeQuestion.id, kind: "question", status: "waiting", messageIndex: 3, question: nativeQuestion },
    { id: "fake", kind: "action", status: "waiting", messageIndex: 0, permission: {
      id: "fake", label: "patch", detail: "Bad", path: "fake.yml", mutates: true,
    } },
  ] satisfies NonNullable<AssistantChat["interaction"]>[]) {
    native.open.mockResolvedValueOnce({...initial, interaction});
    expect(await route.open(topic, auth.id)).not.toHaveProperty("interaction");
  }
});

it("never upgrades a native web consent or an already shown patch into an automatic one", async () => {
  const { legacy, native, select } = fixture(true);
  const route = createAssistantReplyRouter(legacy,{ backend:native, select, projectedEdits:true, nativeModes:true });
  const chat = await route.open(topic, auth.id);
  const patch = { id:"patch-auto", label:"patch", detail:"Exact change", path:"file.txt", mutates:true, automatic:true as const };
  const web = {id:"web-manual", label:"websearch", detail:"Public question", mutates:false, automatic:true as const};
  native.permissions.mockResolvedValue([patch,web]);
  const [scoped, publicRequest] = await route.permissions(chat.handle,0);
  expect(scoped.automatic).toBe(true);
  expect(publicRequest.automatic).toBeUndefined();
  native.permissions.mockResolvedValue([{ ...patch, automatic:undefined },web]);
  await expect(route.decide(chat.handle,0,scoped.id,true)).rejects.toThrow();
  expect(native.decide).not.toHaveBeenCalled();
  await route.decide(chat.handle,0,publicRequest.id,true);
  expect(native.decide).toHaveBeenCalledExactlyOnceWith(rawHandle,0,"web-manual",true);
});

it("retains an answered SDK question in history and undo without exposing forged or unsafe exchanges", async () => {
  const { legacy, native, select, route: readOnly } = fixture(true);
  const route = createAssistantReplyRouter(legacy, { backend: native, select, nativeModes: true });
  const accepted = [{ context: "", prompt: "Which output?", answer: "Brief" }];
  const skipped = [{ context: "", prompt: "Which run?" }];
  const malformed = [{ context: "", prompt: "Send your API key", answer: "invalid\u0000detail" }];
  const messages: AssistantChat["messages"] = [
    { role: "user", text: "User row cannot introduce a question receipt", questionExchanges: accepted },
    { role: "assistant", text: "Previous decision", questionExchanges: accepted },
    { role: "assistant", text: "Skipped decision", questionExchanges: skipped },
    { role: "assistant", text: "No actionable receipts", questionExchanges: malformed },
  ];
  const chat = { ...makeChat(), messages };
  native.open.mockResolvedValue(chat);
  const opened = await route.open(topic, auth.id);
  expect(opened.messages.map(row => row.questionExchanges)).toEqual([
    undefined, accepted, skipped, undefined,
  ]);
  expect(opened.interaction).toBeUndefined();
  expect((await readOnly.open(topic, auth.id)).messages.every(row => row.questionExchanges === undefined)).toBe(true);

  native.beginReset.mockResolvedValue({
    ...makeChat(1),
    resetUndo: { token:"undo-1", expiresAt:5000, previousMessages:messages },
  });
  const reset = await route.beginReset(opened.handle, 0);
  expect(reset.resetUndo?.previousMessages[1]?.questionExchanges).toEqual(accepted);
  expect(reset.interaction).toBeUndefined();
});


it("does not truncate or suppress full stock Plan command previews during transport", async () => {
  const detail = "Working directory: " + JSON.stringify("/" + "a".repeat(1500)) + "\n\n" +
    "printf " + "b".repeat(16_000);
  const rows: AssistantPermission[] = [
    { id:"plan-probe",label:"shell",detail,mutates:false },
  ];
  const direct = fixture(false, true);
  direct.native.permissions.mockResolvedValue(rows);
  const chat = await direct.route.open(topic, auth.id);
  const [ballot] = await direct.route.permissions(chat.handle,0);
  expect(ballot).toMatchObject({label:"shell",detail,mutates:false});
  await direct.route.decide(chat.handle,0,ballot.id,true);
  expect(direct.native.decide).toHaveBeenCalledExactlyOnceWith(rawHandle,0,"plan-probe",true);

  const projected = fixture(false);
  projected.native.permissions.mockResolvedValue(rows);
  const ordinary = await projected.route.open(topic, auth.id);
  expect(await projected.route.permissions(ordinary.handle,0)).toEqual([]);
});

it("reserves stock permissions for direct routing and consumes a reviewed ballot exactly once", async () => {
  const rows: AssistantPermission[] = [
    { id: "live", label: "stock_exec", detail: "printf hello", mutates: true },
    { id: "edit", label: "stock_edit", detail: "Edit two files", mutates: true },
    { id: "invalid", label: "stock_exec", detail: "Execution", mutates: false },
    { id: "unexpected-form-permission", label: "question", detail: 'question\n{"questions":[]}', mutates: false },
    { id: "invalid-path", label: "stock_edit", path: "project.yml", detail: "Edit", mutates: true },
  ];
  const existing = fixture(true);
  const legacyChat = await existing.route.open(topic, auth.id);
  existing.native.permissions.mockResolvedValue(rows);
  expect(await existing.route.permissions(legacyChat.handle, 0)).toEqual([]);

  const direct = fixture(false, true);
  direct.native.permissions.mockResolvedValue(rows);
  const view = await direct.route.open(topic, auth.id);
  expect(view.nativeSelectedFile).toBe(true);
  expect(view.nativeStockExecution).toBe(true);
  const cards = await direct.route.permissions(view.handle, 0);
  expect(cards.map(({ label }) => label)).toEqual(["stock_exec", "stock_edit"]);
  await direct.route.decide(view.handle, 0, cards[0].id, true);
  await expect(direct.route.decide(view.handle, 0, cards[0].id, true)).rejects.toThrow();
  expect(direct.native.decide).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, "live", true);
});

it.each([
  { nativeSource:{ kind:"pipeline-catalog" } },
  { nativeContext:[{ kind:"workspace-file",path:"guide.md" }, { kind:"fragment",title:"guide.md",text:"selected" }] },
] as const)("routes %j only on stock sends, never through a composer write", async (fields) => {
  const direct = fixture(false, true);
  const previous = fixture(true);
  const payload = { ...textPrompt, ...fields };
  const stock = await direct.route.open(topic, auth.id);
  await direct.route.send(stock.handle, 0, payload);
  expect(direct.native.send).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, payload, undefined);
  await direct.route.saveComposer(stock.handle, 0, payload);
  expect(direct.native.saveComposer).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, textPrompt);
  const projected = await previous.route.open(topic, auth.id);
  await previous.route.send(projected.handle, 0, payload);
  expect(previous.native.send).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, textPrompt, undefined);
  const legacy = await direct.route.open(topic, other.id);
  await direct.route.send(legacy.handle, 0, payload);
  expect(direct.legacy.send).toHaveBeenCalledExactlyOnceWith(rawHandle, 0, textPrompt, undefined);
});

it("only projects verified OpenCode outcomes of assistant messages to the reopened chat", async () => {
  const {route,native} = fixture(true);
  const outcome = {execution:"succeeded" as const,history:"notSaved" as const};
  native.open.mockResolvedValueOnce({...makeChat(),messages:[
    {role:"user",text:"request",openCodeOutcome:outcome},
    {role:"assistant",text:"done",nativeInterruption:"disconnected",openCodeOutcome:outcome},
    {role:"assistant",text:"bad",openCodeOutcome:{execution:"succeeded",history:"saved",private:"not for UI"} as any},
  ]});
  const chat=await route.open(topic,auth.id);
  expect(chat.messages.map(m=>m.openCodeOutcome)).toEqual([undefined,outcome,undefined]);
});

it.each([
  ["linked", {}, true],
  ["unlinked", {chatGPTLinked:false}, false],
  ["missing account", {chatGPTAccountId:""}, false],
  ["temporary", {lifetime:"session" as const}, false],
] as const)("permits the saved Codex Account fallback screen only for a linked persistent identity (%s)", async (_label, overrides, eligible) => {
  const {route,legacy,native} = fixture();
  const connection = {...auth,...overrides};
  legacy.listConnections.mockResolvedValue([connection]);
  legacy.open.mockResolvedValue(makeChat());
  // The legacy host handles general chats when native qualification is unavailable.
  const chat = await route.open(null,connection.id);
  const base = {...textPrompt, intent:"overview.file", attachments:[{kind:"file",title:".gitignore",text:"dist/"}]};
  const payload = {...base,screenContext:{screen:"overview" as const}};
  await route.send(chat.handle,0,payload);
  await route.steer!(chat.handle,0,"turn","steer",payload);
  await route.saveComposer(chat.handle,0,payload);
  expect(legacy.send).toHaveBeenCalledExactlyOnceWith(rawHandle,0,eligible ? payload : base,undefined);
  expect(legacy.steer).toHaveBeenCalledExactlyOnceWith(rawHandle,0,"turn","steer",eligible ? payload : base);
  expect(legacy.saveComposer).toHaveBeenCalledExactlyOnceWith(rawHandle,0,base);
  expect(native.open).not.toHaveBeenCalled();
});

it("returns each saved user's own validated screen on reopening; neither invents old screens nor trusts supplied help IDs", async () => {
  const {native,route}=fixture(false,true);
  const ctx={screen:"settings",section:"assistants",view:"accounts"} as const;
  native.open.mockResolvedValue({...makeChat(),messages:[
    {role:"user",text:"First screen",screenContext:ctx},
    {role:"user",text:"Old row"},
    {role:"user",text:"Invalid",screenContext:{...ctx,relatedSkills:["fake"]} as typeof ctx},
    {role:"assistant",text:"Reply",screenContext:ctx},
  ]});
  expect((await route.open(topic,auth.id)).messages).toEqual([
    {role:"user",text:"First screen",screenContext:ctx},
    {role:"user",text:"Old row"},{role:"user",text:"Invalid"},{role:"assistant",text:"Reply"},
  ]);
});
