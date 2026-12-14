import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import { composeOpenCodeAssistant } from "../src/host/assistant/opencode-main-composition";
import { OpenCodeTurnError } from "../src/host/assistant/opencode-issue";
import type { OpenCodeRuntimeFactory } from "../src/host/assistant/opencode-runtime";
import type { AssistantAPI, AssistantConnection } from "../src/shared/assistant";

const scope = {
  projectId: "fixture", year: "2026", topic: "fixture", branch: "fixture",
  contextId: "ctx-" + "a".repeat(64), revision: "15316386-70ab-4548-b921-aa7de86b333d",
};
// The signed-shell qualification and release CI use this same list. A newly
// selectable route must enter this suite or fail with an unsupported shape.
const {openCodeRoutes}: {openCodeRoutes: readonly string[]} =
  await import(new URL("../scripts/native-tool-contract-routes.mjs", import.meta.url).href);
function profileFor(id: string): AssistantConnection {
  if (id === "chatgpt") return {id,name:"Codex",agent:"codex",model:"fixture",auth:"chatgpt",
    chatGPTLinked:true,chatGPTAccountId:"test",endpoint:"",envKeys:[]};
  const [agent, mode] = id.split("-");
  if ((agent !== "codex" && agent !== "qwen" && agent !== "opencode") ||
      !["api","local","custom"].includes(mode) || (mode === "custom" && agent !== "codex"))
    throw Error("Missing test fixture for OpenCode route " + id);
  return {id, name:id, agent, model:"fixture", ...(mode === "custom" && {auth:"codex-custom"}),
    endpoint:mode === "local" ? "http://127.0.0.1:12345/v1" :
      mode === "custom" ? "https://models.example.org/compat/v1" : "https://api.openai.com/v1",
    envKeys:["OPENAI_API_KEY"]};
}
const sessionId = "ses_fixture";
const callId = "call_git";
const finalText = "The change is committed.";
// The router, consent lifecycle, native reply controller, disk vault and Git are real.
// Inject transport loss and checkpoint failure at the harness boundary. Never start a model.
for (const route of openCodeRoutes) {
  const profile=profileFor(route);
  it.each(["before-terminal", "after-terminal", "success"] as const)(`${profile.id}: %s preserves exactly one approved commit on cold reopen`, async scenario => {
    const temp = await realpath(await mkdtemp(path.join(tmpdir(), "goga-turn-outcome-")));
    const cwd = path.join(temp,"repository");
    const env = {HOME:temp, PATH:process.env.PATH, GIT_CONFIG_NOSYSTEM:"1", GIT_CONFIG_GLOBAL:"/dev/null"};
    const git = (...args:string[]) => execFileSync("git",args,{cwd, env, encoding:"utf8", stdio:["ignore","pipe","pipe"]}).trim();
    const arguments_ = ["-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "commit.gpgSign=false", "-c", "core.hooksPath=/dev/null", "commit", "--allow-empty", "-m", "One commit"];
    const command = "git " + arguments_.map(a => "'" + a + "'").join(" ");
    const issued = () => git("rev-list", "--all", "--count");
    const start = vi.fn<OpenCodeRuntimeFactory>(async (_input, signal) => ({
      session:{
        sessionId, cancel:async () => {},
        async prompt(_blocks, cb) {
          const permit = await cb?.approve?.({ sessionId, toolCall:{toolCallId:callId,kind:"execute"}, options:[] }, signal);
          if (!permit) throw Error("Expected explicit approval of the exact command");
          permit.activate();
          const output = git(...arguments_);
          cb?.update?.({ sessionId, update:{sessionUpdate:"tool_call_update", toolCallId:callId, status:"completed",
            rawOutput:{metadata:{exit:0},output}} });
          cb?.update?.({sessionId, update:{ sessionUpdate:"agent_message_chunk", content:{type:"text", text:finalText} }});
          if (scenario === "before-terminal") throw new OpenCodeTurnError({kind:"acpTransport",status:200,modelPhase:"completed"});
          cb?.executionOutcome?.("succeeded");
          return {stopReason:"end_turn"};
        },
      },
      async qualifyPermission() { return {label:"stock_exec", detail:command, mutates:true, prepare:async () => ({activate() {}})}; },
      async captureNativeState() {
        if (scenario === "after-terminal") throw Error("Injected native checkpoint failure");
        return Buffer.from("verified fixture checkpoint bytes");
      },
      async close() {},
    }));
    const legacy = {...Object.fromEntries(["saveConnection","removeConnection","checkConnection","listSavedArchives","readSavedArchive","clearSavedArchive","archives","readArchive","clearArchive"].map(name => [name, () => { throw Error("Unexpected legacy method " + name); }])),
      listConnections:async () => [profile],
      listChatGPTModels:async () => [{id:"fixture",contextWindowTokens:64_000}],
      open:vi.fn(() => { throw Error("Unexpected legacy route"); }),
    } as unknown as AssistantAPI;
    let app: ReturnType<typeof composeOpenCodeAssistant> | undefined;
    try {
      await mkdir(cwd); git("init", "-q");
      const {dev,ino} = await lstat(cwd,{bigint:true});
      const bind = async () => ({owner:"fixture",workdir:{path:cwd,dev,ino},async checkOwner(){}});
      const mount = () => composeOpenCodeAssistant(legacy, {
        home:temp, crypto:{seal:x=>x, open:x=>x}, owner:bind,
        start:async () => {throw Error("Unexpected projected route");}, select:() => false,
        accessToken:async () => "fixture-only", providerCredential:async () => "fixture-only", nativeModes:true,
        direct:{bind,start,select:() => true},
      });
      app = mount();
      const api = app.assistant, chat = await api.open(scope, profile.id);
      const sending = api.send(chat.handle,chat.generation,{question:"Commit",intent:"overview",attachments:[]});
      const card = await vi.waitFor(async () => {
        const permissions = await api.permissions(chat.handle,chat.generation);
        expect(permissions).toHaveLength(1);
        return permissions[0]!;
      });
      expect(card).toMatchObject({label:"stock_exec",detail:command});
      expect(issued()).toBe("0");
      await api.decide(chat.handle,chat.generation,card.id,true);
      const sent = await sending;
      expect(issued()).toBe("1");
      const hash = git("rev-parse","HEAD");
      await app.dispose();
      app = mount();
      const reopened = await app.assistant.open(scope,profile.id);
      expect(reopened.messages).toEqual(sent.messages);
      expect(reopened.messages).toHaveLength(2);
      const answer = reopened.messages.at(-1)!;
      expect(answer.toolActivity).toHaveLength(1);
      expect(answer.toolActivity?.[0]).toMatchObject({ name:"shell",state:"completed",argument:command });
      expect(JSON.parse(answer.toolActivity![0]!.receipt!)).toMatchObject({operation:"shell",exitCode:0,output:expect.stringContaining(hash.slice(0,7))});
      expect(answer).toMatchObject({ role:"assistant",text:finalText,openCodeOutcome:{
        execution:scenario === "before-terminal" ? "unconfirmed" : "succeeded",
        history:scenario === "success" ? "saved" : "notSaved",
      }});
      expect(start).toHaveBeenCalledOnce();
      expect(start.mock.calls[0]![0].provider).toEqual(route === "chatgpt" ? undefined : {
        kind:profile.agent,endpoint:profile.endpoint,...(route === "codex-custom" && {custom:true}),
      });
      expect(await app.assistant.permissions(reopened.handle,reopened.generation)).toEqual([]);
      expect(issued()).toBe("1");
      expect(git("rev-parse","HEAD")).toBe(hash);
    } finally {
      await app?.dispose(); await rm(temp,{recursive:true, force:true});
    }
  });
}
