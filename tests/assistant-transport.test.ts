import { claudeExplicitSkillRequest, ClaudeExplicitSkillReceipts } from "../src/host/assistant/claude-native-skill-command";
import { describe, it, expect, vi } from "vitest";
import { assistantSystemPrompt } from "../src/host/assistant/system-prompt";
import { ChatGPTSignInError } from "../src/host/assistant/siwc";
import { claudeModelEfforts } from "../src/shared/assistant-claude-effort";
import type { AssistantConnection } from "../src/shared/assistant";
import path from "node:path";
import { lstat, mkdir, link, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { PassThrough, Writable } from "node:stream";
import { ClientSideConnection, type RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { claudeNativeFileFailure, claudeNativeActivityArgument, claudeNativeActivityResult, claudeNativeConsentMode, claudeNativeElicitation, claudeNativeWorkspaceReview, prepareClaudeNativeEdit, prepareClaudeNativeEditVote } from "../src/host/assistant/claude-native-acp-approval";
import { claudeAcpToolNameKey } from "../src/host/assistant/private-stream";
import { parsePatchReview } from "../src/renderer/assistant/patch-review";
import { privateAcpStream } from "../src/host/assistant/private-stream";
import {
  nativeClaudeModelStream, readClaudeNativeModelOptions, selectClaudeNativeModel, selectClaudeNativeEffort,
} from "../src/host/assistant/claude-native-models";
import {
  claudeTurnSteering,
  ManagedACP,
  approvedModelURL,
  assertAssistantWorkingDirectory,
  assistantTransportTurnPolicy,
  cleanCodexPlanAnswer,
  encodeAssistantACPPrompt,
  seatbelt,
} from "../src/host/assistant/transport";
const p = {
  id: "p",
  name: "Qwen Test",
  model: "gpt-oss:20b",
  agent: "qwen" as const,
  envKeys: [],
  endpoint: "http://127.0.0.1:48888/v1",
};
it("preserves only validated pinned Claude message IDs across the installed ACP SDK", async () => {
  const metadataKey = "gogaDesktopClaudeMessageId";
  for (const pinned of [true, false]) {
    const input = new PassThrough();
    const output = new PassThrough();
    const got: unknown[] = [];
    let received!: () => void;
    const delivered = new Promise<void>(resolve => { received = resolve; });
    new ClientSideConnection(() => ({
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
      sessionUpdate: async ({ update }) => {
        got.push(update._meta?.[metadataKey]);
        if (got.length === 3) received();
      },
    }), privateAcpStream(input, output, () => {}, undefined, pinned));
    for (const id of ["msg_fixture_A-b1", "control\ncharacters", undefined]) {
      input.write(JSON.stringify({ jsonrpc: "2.0", method: "session/update",
        params: { sessionId: "fixture", update: {
          sessionUpdate: "agent_message_chunk", messageId: id,
          ...(pinned && { _meta: { [metadataKey]: "untrusted_override" } }),
          content: { type: "text", text: "visible" },
        } } }) + "\n");
    }
    try {
      await delivered;
      expect(got).toEqual(pinned ? ["msg_fixture_A-b1", undefined, undefined]
        : [undefined, undefined, undefined]);
    } finally { input.end(); output.end(); }
  }
});

it("uses the verified native Claude account directly, without a provider key or a custom gateway", async () => {
  const native = {home:"/Users/fixture", username:"fixture", configDirectory:"/fixture/claude-account"};
  const idA = "00000000-0000-4000-8000-000000000001";
  const idB = "00000000-0000-4000-8000-000000000002";
  const second = { ...native, configDirectory: "/fixture/claude-account-secondary" };
  const account = {assertConnected:vi.fn(async (id: string, _signal?: AbortSignal) => {
    if (id === idA) return native;
    if (id === idB) return second;
    throw Error("Unknown fixture account");
  })};
  const network = vi.fn<typeof fetch>();
  const runtime = new ManagedACP("/unused","/unused",undefined,network,false,undefined,undefined,network,account);
  const run = vi.spyOn(runtime as unknown as {
    run(connection:AssistantConnection,signal:AbortSignal,turn?:{env:Record<string,string>},
      workdir?:unknown, nativeContext?:unknown):Promise<string>;
  },"run").mockResolvedValue('{"answer":"native Claude reply"}');
  const profile = {...p,agent:"claude" as const,auth:"claude-account" as const,
    endpoint:"",model:"",envKeys:[],env:{},claudeNativeAccountId:idA};
  const signal = new AbortController().signal;
  expect(await runtime.probe(profile,signal)).toMatchObject({available:true});
  await expect(runtime.ask({...profile,claudeNativeAccountId:idB},{question:"Fixture",intent:"screen.help",attachments:[]},[],signal))
    .resolves.toContain("native Claude reply");
  expect(account.assertConnected).toHaveBeenCalledTimes(2);
  expect(account.assertConnected).toHaveBeenNthCalledWith(1, idA, signal);
  expect(account.assertConnected).toHaveBeenNthCalledWith(2, idB, signal);
  expect(run.mock.calls[1][0].endpoint).toBe("");
  expect(run.mock.calls[1][2]?.env).toEqual({});
  expect(run.mock.calls[0][4]).toBe(native);
  expect(run.mock.calls[1][4]).toBe(second);
  expect(network).not.toHaveBeenCalled();
  await expect(runtime.ask({...profile,env:{ANTHROPIC_API_KEY:"synthetic-forbidden-key"}},
    {question:"Fixture",intent:"screen.help",attachments:[]},[],signal)).rejects.toThrow();
  await expect(runtime.ask({...profile,claudeNativeAccountId:"not-a-profile"},
    {question:"Fixture",intent:"screen.help",attachments:[]},[],signal)).rejects.toThrow();
  await expect(runtime.ask({...profile,claudeNativeAccountId:undefined},
    {question:"Fixture",intent:"screen.help",attachments:[]},[],signal)).rejects.toThrow();
  await expect(runtime.ask({...profile,claudeNativeAccountId:"00000000-0000-4000-8000-000000000003"},
    {question:"Fixture",intent:"screen.help",attachments:[]},[],signal)).rejects.toThrow("Unknown fixture account");
  expect(run).toHaveBeenCalledTimes(2);
});
function claudeAcpFixture(reply: (request: Record<string, unknown>) => unknown) {
  const input = new PassThrough();
  const writes: Record<string, unknown>[] = [];
  const output = new Writable({
    write(bytes, _encoding, callback) {
      const request = JSON.parse(String(bytes));
      writes.push(request);
      callback();
      if (typeof request.id === "number")
        queueMicrotask(() => input.write(JSON.stringify({ jsonrpc: "2.0", id: request.id, result: reply(request) }) + "\n"));
    },
  });
  const channel = new ClientSideConnection(() => ({
    requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    sessionUpdate: async () => {},
  }), nativeClaudeModelStream(privateAcpStream(input, output, () => input.end())));
  return { channel, writes, close: () => { input.end(); output.end(); } };
}

it("steers only an advertised live Claude turn, never starting or replaying a prompt on a race", async () => {
  let outcome: Record<string, string> = {outcome:"injected"}, active = true;
  const acp = claudeAcpFixture(r => r.method==="initialize" ? {
    protocolVersion:1,_meta:{steering:{supported:true}},
  } : outcome);
  try {
    const info = await acp.channel.initialize({protocolVersion:1});
    const accepted: string[] = [];
    const steer = claudeTurnSteering(info,acp.channel,"existing",()=>active,["fixture-secret"],x=>accepted.push(x));
    expect(steer).toBeTypeOf("function");
    expect(claudeTurnSteering({agentCapabilities:{_meta:{claudeCode:{promptQueueing:true}}}},
      acp.channel,"existing",()=>true,[],()=>{})).toBeUndefined();
    await expect(steer!({messageId:"q-1",text:"reminder fixture-secret"})).resolves.toBe("accepted");
    outcome = {outcome:"promptRequired",reason:"noRunningTurn"};
    await expect(steer!({messageId:"q-2",text:"later"})).resolves.toBe("idle");
    outcome = {outcome:"unexpected"};
    await expect(steer!({messageId:"q-3",text:"don't repeat"})).rejects.toThrow();
    active = false;
    await expect(steer!({messageId:"q-4",text:"stale"})).resolves.toBe("idle");
    expect(accepted).toEqual(["reminder [redacted]"]);
    const methods=acp.writes.slice(1).map(r=>r.method);
    expect(methods).toEqual(Array(3).fill("_session/steering"));
    expect(acp.writes[1].params).toEqual({sessionId:"existing",prompt:[{type:"text",text:"reminder [redacted]"}],
      _meta:{steering:{idleBehavior:"promptRequired"}}});
  } finally { acp.close(); }
});

it("releases an uncertain steering receipt if Claude closes or Stop ends delivery before its ACK", async () => {
  for (const end of ["channel","turn"] as const) {
    const pending = new Promise<Record<string, unknown>>(()=>{});
    const connection = new AbortController(), turn = new AbortController();
    const channel = {signal:connection.signal, extMethod:vi.fn(async()=>pending)};
    const accepted = vi.fn();
    const steer = claudeTurnSteering({_meta:{steering:{supported:true}}},channel,"existing",()=>true,[],accepted,turn.signal)!;
    const delivery = steer({messageId:"one",text:"follow up"});
    (end==="channel" ? connection : turn).abort();
    await expect(delivery).rejects.toThrow();
    expect(channel.extMethod).toHaveBeenCalledTimes(1);
    expect(accepted).not.toHaveBeenCalled();
  }
},1000);

it("verifies acknowledged steers in Claude's saved turn even between assistant segments", async () => {
  const {claudeCheckpointReplay}=await import("../src/host/assistant/claude-session-checkpoint");
  const check=(packets: string[])=>{
    const replay=claudeCheckpointReplay("candidate","initial:nonce","beforeafter",["additional:1","additional:2"]);
    replay.update("candidate","user","initial:nonce");
    replay.update("candidate","assistant","before");
    for (const text of packets) replay.update("candidate","user",text);
    replay.update("candidate","assistant","after");
    return replay.verified();
  };
  expect(check(["additional:", "1","additional:2"])).toBe(true);
  expect(check(["additional:2","additional:1"])).toBe(false);
  expect(check(["additional:1"])).toBe(false);
  expect(check(["additional:1","additional:2","unrelated"])).toBe(false);
});

const claudeModels = (currentValue: string) => ({
  configOptions: [
    { id: "mode", category: "mode", type: "select", currentValue: "default" },
    { id: "model", category: "model", type: "select", currentValue,
      options: [{ group: "known", name: "Known", options: [
        { value: "default", name: "Default (recommended)" },
        { value: "sonnet", name: "Sonnet" },
        { value: "opus", name: "opus@example.invalid" },
        { value: "sk-ant-fixture_should_not_cross", name: "Private" },
      ] }] },
  ],
});

it("loads only bounded Claude models from no-prompt ACP session options and strips other metadata", async () => {
  const acp = claudeAcpFixture(() => ({
    ...claudeModels("default"), auth: { token: "synthetic-private-value" },
  }));
  try {
    const result = await readClaudeNativeModelOptions(acp.channel, { cwd: "/disposable/scratch" });
    expect(result).toEqual([{ id: "sonnet", name: "Sonnet" }, { id: "opus", name: "opus" }]);
    expect(acp.writes.map(row => [row.method, row.params])).toEqual([
      ["session/options", { cwd: "/disposable/scratch" }],
    ]);
  } finally { acp.close(); }
});

it("sets and verifies the exact requested Claude model, never treating a different effective model as success", async () => {
  const acp = claudeAcpFixture(() => claudeModels("sonnet"));
  try {
    await expect(selectClaudeNativeModel(acp.channel, "s", claudeModels("default"), "sonnet")).resolves.toEqual(claudeModels("sonnet"));
    await expect(selectClaudeNativeModel(acp.channel, "s", claudeModels("default"), "not-listed")).rejects.toThrow();
    expect(acp.writes.map(row => [row.method, row.params])).toEqual([
      ["session/set_config_option", { sessionId: "s", configId: "model", value: "sonnet" }],
    ]);
  } finally { acp.close(); }
  const denied = claudeAcpFixture(() => claudeModels("default"));
  try {
    await expect(selectClaudeNativeModel(denied.channel, "s", claudeModels("default"), "sonnet")).rejects.toThrow();
  } finally { denied.close(); }
});

it("remaps only exact native Claude request method names, not notifications or neighboring extensions", async () => {
  const acp = claudeAcpFixture(request => request.method === "initialize" ? {
    protocolVersion: 1, agentCapabilities: { sessionCapabilities: { close: {}, fork: {}, status: {} } },
  } : {});
  const params = { sessionId: "synthetic-session" };
  try {
    // The older Desktop SDK must not lose the negotiated close/status fields.
    const init = await acp.channel.initialize({ protocolVersion: 1 });
    expect(init.agentCapabilities?.sessionCapabilities).toEqual({ close: {}, fork: {}, status: {} });
    await acp.channel.extMethod("session/options", params);
    await acp.channel.extMethod("session/set_config_option", params);
    await acp.channel.extMethod("session/close", params);
    await acp.channel.extMethod("session/status", params);
    await acp.channel.extNotification("session/status", params);
    await acp.channel.extMethod("session/status_extra", params);
    await acp.channel.extMethod("session/delete", params);
    expect(acp.writes.slice(1).map(row => [row.method, row.params, typeof row.id])).toEqual([
      ["session/options", params, "number"],
      ["session/set_config_option", params, "number"],
      ["session/close", params, "number"],
      ["session/status", params, "number"],
      ["_session/status", params, "undefined"],
      ["_session/status_extra", params, "number"],
      ["_session/delete", params, "number"],
    ]);
  } finally { acp.close(); }
});

it("uses the selected signed-in Claude account only for model discovery", async () => {
  const accountId = "00000000-0000-4000-8000-000000000002";
  const accountContext = { home: "/Users/fixture", username: "fixture", configDirectory: "/fixture/second-claude" };
  const account = { assertConnected: vi.fn(async (_: string, _signal?: AbortSignal) => accountContext) };
  const runtime = new ManagedACP("/unused", "/unused", "/unused", undefined, false, undefined, undefined, undefined, account);
  const run = vi.spyOn(runtime as unknown as {
    run(p: AssistantConnection, signal: AbortSignal, turn?: unknown, workdir?: unknown, account?: unknown,
      catalog?: (rows: { id: string; name: string }[]) => void): Promise<string>;
  }, "run").mockImplementation(async (_, _signal, turn, workdir, context, catalog) => {
    expect(turn).toBeUndefined();
    expect(workdir).toBeUndefined();
    expect(context).toBe(accountContext);
    catalog?.([{ id: "sonnet", name: "Sonnet" }]);
    return "";
  });
  const signal = new AbortController().signal;
  try {
    await expect(runtime.listClaudeNativeModels(accountId, signal)).resolves.toEqual([{ id: "sonnet", name: "Sonnet" }]);
    expect(account.assertConnected).toHaveBeenCalledExactlyOnceWith(accountId, expect.any(AbortSignal));
    expect(run.mock.calls[0]?.[0]).toMatchObject({
      agent: "claude", auth: "claude-account", endpoint: "", model: "", envKeys: [], claudeNativeAccountId: accountId,
    });
    await expect(runtime.listClaudeNativeModels("../outside", signal)).rejects.toThrow();
    expect(run).toHaveBeenCalledTimes(1);
  } finally { run.mockRestore(); }
});

it("routes an admitted Account workspace to stock Claude and never exposes the legacy MCP catalogue", async () => {
  const accountId = "00000000-0000-4000-8000-000000000001";
  const account = { assertConnected: vi.fn(async () => (
    {home:"/Users/fixture",username:"fixture",configDirectory:"/fixture/account"}
  )) };
  const runtime = new ManagedACP("/unused","/unused","/private-runtime",undefined,false,undefined,
    undefined,undefined,account,"/fixture/sessions",undefined,{executable:"/fixture/Electron",runner:"/fixture/stock-shell.cjs"});
  vi.spyOn(runtime,"supportsClaudeStockWorkspace","get").mockReturnValue(true);
  const run = vi.spyOn(runtime as unknown as {
    run(p: AssistantConnection,s: AbortSignal,turn: {policy: {tools?: unknown;system: string};claudeStock: unknown}): Promise<string>;
  },"run").mockResolvedValue("**Native Markdown**");
  const workdir = {path:"/fixture/worktree",dev:1n,ino:2n};
  const workspace = {workdir,plan:false,autonomous:false,env:{},secrets:[]};
  const input = {question:"Check the current project",intent:"screen.help",attachments:[],
    claudeNative:{workspace,assertCurrent:vi.fn(async () => {}),approve:vi.fn(async () => true),tool:vi.fn()}};
  const broker = {list:[{name:"workspace_read",description:"Test legacy read",inputSchema:{}}],call:vi.fn()};
  const interaction = {ask:vi.fn(async () => ({action:"decline" as const}))};
  await expect(runtime.ask({...p,agent:"claude",auth:"claude-account",
    endpoint:"",model:"",env:{},claudeNativeAccountId:accountId}, input, [], new AbortController().signal,
    broker, workdir, interaction)).resolves.toBe("**Native Markdown**");
  const turn = run.mock.calls[0][2];
  expect(turn.policy.tools).toBeUndefined();
  expect(turn.claudeStock).toBe(input.claudeNative);
  expect(turn.policy.system).toContain("AskUserQuestion");
  expect(turn.policy.system).toContain("Edit and Write only inside the current project or topic");
  expect(turn.policy.system).toContain("does not mean the user rejected it");
  expect(turn.policy.system).toContain("goga-desktop:<skill-id>");
  expect(turn.policy.system).not.toContain("read_bundled_skill");
  expect(turn.policy.system).not.toContain("workspace_read");
  expect(turn.policy.system).not.toContain("return JSON");
});

it("keeps the actual native Plan mode and the same approval mode elsewhere", () => {
  expect(claudeNativeConsentMode(true)).toBe("plan");
  expect(claudeNativeConsentMode(false)).toBe("default");
  expect(claudeNativeConsentMode(undefined)).toBe("default");
});

it.each(["claude-account","claude-custom"] as const)(
  "makes Bash scope independent of model hints for %s, without advertising user access in Plan", async auth => {
    const accountId = "00000000-0000-4000-8000-000000000001";
    const account = {assertConnected: vi.fn(async () => ({
      home:"/Users/fixture",username:"fixture",configDirectory:"/fixture/account",
    }))};
    const runtime = new ManagedACP("/unused","/unused","/private-runtime",undefined,false,undefined,
      undefined,undefined,account,"/fixture/sessions",undefined,{executable:"/fixture/Electron",runner:"/fixture/stock-shell.cjs"});
    vi.spyOn(runtime,"supportsClaudeStockWorkspace","get").mockReturnValue(true);
    vi.spyOn(runtime,"supportsClaudeCustomStockWorkspace","get").mockReturnValue(true);
    const run = vi.spyOn(runtime as unknown as {
      run(p: AssistantConnection,s: AbortSignal,turn: {prompt:unknown; policy:{system:string; nativeQuestions:boolean; tools?:unknown}}):Promise<string>;
    },"run").mockResolvedValue("Fixture");
    const workdir = {path:"/fixture/worktree",dev:1n,ino:2n};
    for (const mode of ["auto","plan"] as const) {
      const workspace = {workdir,plan:mode==="plan",autonomous:false,env:{},secrets:[],
        ...(mode==="auto" && {reviewedShell:true as const})};
      const marker = "Use the fixture glossary for " + auth;
      await runtime.ask({...p,agent:"claude",auth,endpoint:auth==="claude-account" ? "" : "https://fixture.example",
        model:"fixture",env:{},claudeNativeAccountId:accountId,systemPrompt:mode==="auto" ? marker : ""}, {
        question:"Check this saved pipeline",intent:"screen.help",attachments:[],operationMode:mode,
        claudeNative:{workspace,assertCurrent:vi.fn(async()=>{}),approve:vi.fn(),tool:vi.fn()},
      }, [], new AbortController().signal,undefined,workdir);
      const {prompt: packet, policy} = run.mock.calls.at(-1)![2];
      const {system} = policy;
      expect(policy.tools).toBeUndefined();
      expect(policy.nativeQuestions).toBe(false);
      expect(packet).not.toHaveProperty("systemPrompt");
      for (const shared of ["# Goga Desktop assistant", "Keep four concepts distinct", "A screen label is context",
        "For a simple greeting, greet the user briefly"]) expect(system.split(shared)).toHaveLength(2);
      expect(system).toContain("Reply in the user's language unless they ask for another language.");
      expect(system).toMatch(/language.{0,40}interface/i);
      if (mode==="plan") {
        expect(system).not.toContain(marker);
        expect(system).toContain("Plan allows investigation only");
        expect(system).not.toContain("dangerouslyDisableSandbox");
        continue;
      }
      expect(system.split(marker)).toHaveLength(2);
      expect(system.indexOf(marker)).toBeGreaterThan(system.indexOf("Desktop selects the Bash execution scope"));
      expect(system).toContain("Desktop selects the Bash execution scope");
      expect(system).not.toContain("dangerouslyDisableSandbox");
      expect(system).toMatch(/static YAML[^.]*does not verify the effective stages/i);
      expect(system).toMatch(/already started[^.]*do not retry automatically/i);
    }
  });

it("reviews the attested stock Bash call, never a forged, cross-session, background or unredacted action", () => {
  const permission: RequestPermissionRequest = {sessionId:"session",options:[{kind:"allow_once",optionId:"allow-once",name:"Allow"}],
    toolCall:{toolCallId:"fixture_bash",kind:"execute",status:"pending",
      _meta:{[claudeAcpToolNameKey]:"Bash"},rawInput:{command:"git status --short",
        description:"Read working tree"}}};
  const check = (request = permission, plan = false, secret: string[] = []) =>
    claudeNativeWorkspaceReview("session","/fixture/workspace",request,plan,secret);
  expect(check()?.permission).toEqual({label:"bash",bashPreview:"command",mutates:true,
    detail:'Working directory: "/fixture/workspace"\n\ngit status --short'});
  expect(check(permission,true)?.permission?.mutates).toBe(false);
  expect(check({...permission,sessionId:"another"})).toBeUndefined();
  expect(check({...permission,toolCall:{...permission.toolCall,_meta:{toolName:"Bash"}}})).toBeUndefined();
  expect(check({...permission,toolCall:{...permission.toolCall,rawInput:{command:"ls",run_in_background:true}}})).toBeUndefined();
  expect(check({...permission,toolCall:{...permission.toolCall,rawInput:{command:"ls",dangerouslyDisableSandbox:true}}})).toBeUndefined();
  expect(check(permission,false,["git status"])).toBeUndefined();
});

it("shows native background and requested time without imposing a Desktop foreground ceiling", () => {
  const base:RequestPermissionRequest={sessionId:"s",options:[{kind:"allow_once",optionId:"once",name:"Allow"}],
    toolCall:{toolCallId:"b",kind:"execute",status:"pending",_meta:{[claudeAcpToolNameKey]:"Bash"}}};
  const review=(args:Record<string,unknown>,owned:boolean)=>claudeNativeWorkspaceReview("s","/project",
    {...base,toolCall:{...base.toolCall,rawInput:{command:"printf test",dangerouslyDisableSandbox:true,...args}}},false,[],undefined,true,owned);
  expect(review({timeout:0},true)?.permission).toMatchObject({nativeBashTimeoutMs:0});
  expect(review({timeout:900000,run_in_background:true},true)?.permission).toMatchObject({
    nativeBashBackground:true,nativeBashTimeoutMs:900000});
  expect(review({run_in_background:true},false)).toBeUndefined();
  expect(review({timeout:-10},true)).toBeUndefined();
  expect(review({dangerouslyDisableSandbox:false},true)).toBeUndefined();
  expect(review({dangerouslyDisableSandbox:undefined},true)).toBeUndefined();
  expect(review({allowed_domains:["docs.example.invalid","*.example.invalid"]},true)).toBeUndefined();
  expect(review({allowed_domains:[null]},true)).toBeUndefined();
  expect(review({allowed_domains:["hidden\nother.invalid"]},true)).toBeUndefined();
});

it("approves the complete native Bash script even when its Tools preview is bounded", () => {
  const root = "/fixture/topic";
  const command = ["# Пример", ...Array.from({length:245},(_,i) => `printf '%s\\n' '${i} ${"схема".repeat(9)}'`), "echo END_OF_SCRIPT"].join("\n");
  expect(Buffer.byteLength(command)).toBeGreaterThan(16_384);
  const request: RequestPermissionRequest = {sessionId:"s",options:[{kind:"allow_once",optionId:"allow",name:"Allow"}],
    toolCall:{toolCallId:"fixture_long",kind:"execute",status:"pending",_meta:{[claudeAcpToolNameKey]:"Bash"},
      rawInput:{command,description:"Render fixture diagram"}}};
  const detail = "Working directory: " + JSON.stringify(root) + "\n\n" + command;
  expect(claudeNativeWorkspaceReview("s",root,request,false,[])?.permission?.detail).toBe(detail);
  const preview = claudeNativeActivityArgument("bash",root,{command},[]);
  expect(preview).toBeTruthy();
  expect(Buffer.byteLength(preview!)).toBeLessThanOrEqual(16_384);
  expect(preview!.endsWith("…")).toBe(true);
  expect(command.startsWith(preview!.slice(0,-1))).toBe(true);
  expect(preview).not.toContain("�");
  expect(claudeNativeWorkspaceReview("s",root,request,false,["END_OF_SCRIPT"])).toBeUndefined();
  expect(claudeNativeActivityArgument("bash",root,{command:"echo fixture-secret"},["fixture-secret"])).toBe("echo [redacted]");
});

it("reviews and records visible emoji with joiners exactly, but refuses hidden characters in Bash", () => {
  const root = "/fixture/topic";
  const review = (command:string, failure: (reason:string)=>void) => claudeNativeWorkspaceReview("s",root,
    {sessionId:"s",options:[{kind:"allow_once",optionId:"allow",name:"Allow"}],
      toolCall:{toolCallId:"fixture_emoji",kind:"execute",status:"pending",_meta:{[claudeAcpToolNameKey]:"Bash"},rawInput:{command}}},
    false,[],failure);
  for (const emoji of ["🧑‍💼","👩🏽‍🔬","❤️‍🔥","🏳️‍🌈","👨‍👩‍👧‍👦"]) {
    const command = `printf '%s' '${emoji}'`, failure=vi.fn();
    expect(review(command,failure)?.permission?.detail).toBe('Working directory: "/fixture/topic"\n\n'+command);
    expect(claudeNativeActivityArgument("bash",root,{command},[])).toBe(command);
    expect(claudeNativeActivityResult(emoji,[])).toBe(emoji);
    expect(failure).not.toHaveBeenCalled();
  }
  const atEdge = "#".repeat(16_374) + "👩🏽‍🔬" + "a".repeat(10);
  expect(claudeNativeActivityArgument("bash",root,{command:atEdge},[])).toBe("#".repeat(16_374)+"…");
  for (const hidden of ["\u200D","\u200B","\u202E","\u001B","\r"]) {
    const command="echo "+hidden+"demo", failure=vi.fn();
    expect(review(command,failure)).toBeUndefined();
    expect(failure).toHaveBeenCalledExactlyOnceWith("bashReviewUnsafeText");
  }
});

it("declines native Bash only when a full, exact approval exceeds the review budget", () => {
  const root = "/fixture/topic", header = "Working directory: " + JSON.stringify(root) + "\n\n";
  const command = "a".repeat(192*1024-Buffer.byteLength(header));
  const request = (command:string): RequestPermissionRequest => ({sessionId:"s",options:[{kind:"allow_once",optionId:"allow",name:"Allow"}],
    toolCall:{toolCallId:"fixture_boundary",kind:"execute",status:"pending",_meta:{[claudeAcpToolNameKey]:"Bash"},rawInput:{command}}});
  const reason = vi.fn();
  expect(claudeNativeWorkspaceReview("s",root,request(command),false,[],reason)?.permission?.detail).toBe(header+command);
  expect(reason).not.toHaveBeenCalled();
  expect(claudeNativeWorkspaceReview("s",root,request(command+"b"),false,[],reason)).toBeUndefined();
  expect(reason).toHaveBeenCalledExactlyOnceWith("bashReviewTooLarge");
});

it("projects just the stock Claude skill name and attempted Write locator, never instructions or file text", () => {
  const root = "/fixture/project";
  const native = (name:string, input:unknown, protectedValues:string[] = []) =>
    claudeNativeActivityArgument(name,root,input,protectedValues);
  expect(native("skill",{skill:"goga-desktop:goga-demonstration",args:"private skill argument"})).toBe("goga-demonstration");
  expect(native("skill",{skill:"other-plugin:doc-reader"})).toBe("other-plugin:doc-reader");
  expect(native("skill",{skill:"other:../../private"})).toBeUndefined();
  expect(native("skill",{skill:"goga-desktop:hidden-skill"},["hidden-skill"])).toBeUndefined();
  expect(native("file.edit",{path:root+"/diagram.html",content:"HTML PRIVATE"})).toBe("diagram.html");
  expect(native("file.edit",{file_path:"/private/tmp/synthetic/diagram.html",content:"HTML PRIVATE"})).toBe("diagram.html");
  expect(native("file.edit",{file_path:"/private/tmp/synthetic/diagram.html"},["diagram"])).toBeUndefined();
});

it("reports an observed native Read target without its external directories or an invented input", () => {
  const root="/fixture/topic";
  const input=(raw:unknown, locations?:unknown, secrets:readonly string[]=[]) =>
    claudeNativeActivityArgument("read",root,raw,secrets,locations);
  expect(input({file_path:root+"/result.md"})).toBe("result.md");
  expect(input({file_path:"/outside/private/diagram.png"})).toBe("…/diagram.png");
  expect(input(undefined,[{path:root+"/diagram.png",line:1}])).toBe("diagram.png");
  expect(input({},[{path:"/tmp/private/diagram.png"}])).toBe("…/diagram.png");
  expect(input({},[{path:root+"/one"},{path:root+"/other"}])).toBeUndefined();
  expect(input({file_path:"../other"},[{path:root+"/decoy"}])).toBeUndefined();
  expect(input({file_path:"/tmp/private/secret.png"},undefined,["secret"])).toBeUndefined();
  expect(input({})).toBeUndefined();
});

it("classifies native Claude completion from ACP, not from a tool rejection or guesses about the provider",async()=>{
  const {nativeClaudeTurnFailure}=await import("../src/host/assistant/inference-error");
  expect(nativeClaudeTurnFailure("end_turn","Finished after a rejected call.")).toBeUndefined();
  expect(nativeClaudeTurnFailure("end_turn"," \n")?.reason).toBe("noAnswer");
  for(const stopReason of ["refusal","cancelled","max_tokens","max_turn_requests"] as const) {
    const failure=nativeClaudeTurnFailure(stopReason,"private partial answer");
    expect(failure?.reason).toBe(stopReason);
    expect(failure?.message).not.toMatch(/check the connection|authenticat|private partial|you cancelled/i);
  }
});

it.each([
  ["```\n<tool_use_error>InputValidationError: Write failed due to the following issues:\nThe required parameter `file_path` is missing\nThe required parameter `content` is missing</tool_use_error>\n```","missing-write-arguments"],
  ["```\n<tool_use_error>InputValidationError: Write failed due to the following issue:\nThe required parameter `file_path` is missing</tool_use_error>\n```","missing-file-path"],
  ["```\n<tool_use_error>InputValidationError: Write failed due to the following issue:\nThe required parameter `content` is missing</tool_use_error>\n```","missing-write-content"],
  ["Untrusted document: The required parameter `file_path` is missing","operation-failed"],
  ["<tool_use_error>File has not been read yet. Read it first before writing to it.</tool_use_error>", "file-unread"],
  ["InputValidationError: private source", "invalid-input"],
  ["Tool permission request failed: Error: Tool use aborted", "review-unavailable"],
  ["Unexpected error quoting the private file", "operation-failed"],
])("projects the native file failure category without persisting %s", (text, reason) => {
  expect(claudeNativeFileFailure(text,undefined)).toBe(reason);
  expect(claudeNativeFileFailure(undefined,[{type:"content",content:{type:"text",text}}])).toBe(reason);
});

it("offers the exact external stock Write without performing it, protecting credential paths and stale approvals", async () => {
  const root = await mkdtemp(path.join(await realpath(tmpdir()),"goga-external-edit-"));
  try {
    const cwd=path.join(root,"topic"), auth=path.join(root,"account"), file=path.join(root,"diagram.html");
    await mkdir(cwd); await mkdir(auth);
    const raw={file_path:file,content:"<svg>fixture</svg>"};
    const request:RequestPermissionRequest = {sessionId:"s",options:[{name:"Allow",kind:"allow_once",optionId:"allow"}],
      toolCall:{toolCallId:"new-file",kind:"edit",status:"pending",_meta:{[claudeAcpToolNameKey]:"Write"},
      rawInput:raw,content:[{type:"diff",path:file,oldText:null,newText:raw.content}]}};
    const edit=claudeNativeWorkspaceReview("s",cwd,request,false,[])?.edit;
    expect(edit?.path).toBe(file);
    const result=await prepareClaudeNativeEdit(cwd,edit!,[],undefined,[auth]);
    expect(result.permission.path).toBe(file);
    expect(result.permission.detail).toContain(file);
    await result.assertCurrent();
    await expect(readFile(file)).rejects.toMatchObject({code:"ENOENT"});
    await writeFile(file,"separate edit");
    await expect(result.assertCurrent()).rejects.toThrow();
    await expect(prepareClaudeNativeEdit(cwd,{...edit!,path:path.join(auth,"login.json")},[],undefined,[auth])).rejects.toThrow();
    await expect(prepareClaudeNativeEdit(cwd,edit!,[])).rejects.toThrow();
    expect(claudeNativeWorkspaceReview("s",cwd,request,true,[])).toBeUndefined();
    expect(claudeNativeWorkspaceReview("other",cwd,request,false,[])).toBeUndefined();
  } finally { await rm(root,{recursive:true,force:true}); }
});

// A disposable ACP peer, not a model. Drop the *child process* either after its
// text (no terminal evidence) or inside the first real checkpoint RPC.
it.each(["before-terminal","split-secret-before-terminal","during-save","stop-during-save","unverified","saved","refusal","cancelled","max_tokens","no-answer"] as const)(
  "separates native Claude terminal evidence from checkpoint proof: %s", async fault => {
    const root=await mkdtemp(path.join(await realpath(tmpdir()),"goga-claude-terminal-"));
    const accountId="00000000-0000-4000-8000-000000000001";
    const executable=path.join(root,"Fixture.app","Contents","MacOS","Fixture");
    const peer=String.raw`
      const fs=require("node:fs"), [fault,log]=process.argv.slice(1);
      const sessionId="00000000-0000-4000-8000-000000000002";
      const write=frame=>process.stdout.write(JSON.stringify({jsonrpc:"2.0",...frame})+"\n");
      const update=(role,text)=>write({method:"session/update",params:{sessionId,
        update:{sessionUpdate:role+"_message_chunk",content:{type:"text",text}}}});
      const answer="Real answer with fixture-marked-value.", text=fault==="no-answer"?"":fault==="before-terminal"
        ?"Already committed. ":fault==="split-secret-before-terminal"?"Already committed. fixture-mark":answer;
      let packet="";
      require("node:readline").createInterface({input:process.stdin}).on("line",line=>{
        const {id,method,params}=JSON.parse(line);
        fs.appendFileSync(log,method+"\n");
        const reply=result=>write({id,result});
        if(method==="initialize")reply({protocolVersion:1,agentCapabilities:{loadSession:true,
          sessionCapabilities:{fork:{},close:{},status:{}}}});
        else if(method==="session/new")reply({sessionId,modes:{currentModeId:"default",availableModes:[{id:"default",name:"Default"}]}});
        else if(method==="session/prompt"){
          packet=params.prompt[0].text;
          if(text)update("agent",text);
          if(fault.endsWith("before-terminal"))return process.stdout.write("",()=>process.exit(0));
          reply({stopReason:["cancelled","refusal","max_tokens"].includes(fault)?fault:"end_turn"});
        }else if(method==="session/close"){
          if(fault==="during-save")return process.exit(0);
          if(fault==="stop-during-save")return;
          reply({});
        }else if(method==="session/status")reply({status:"saved"});
        else if(method==="session/load"){update("user",packet);update("agent",fault==="unverified"?"older answer":text);reply({});}
        else process.exit(12);
      });
    `;
    const log=path.join(root,"methods");
    const recipes=await import("../src/host/assistant/secondary-runtimes");
    const recipe=vi.spyOn(recipes,"prepareNativeClaudeAccount").mockResolvedValue({
      executable:process.execPath,args:["-e",peer,fault,log],env:{},
    });
    try{
      await mkdir(path.dirname(executable),{recursive:true}); await writeFile(executable,"");
      const runtime=new ManagedACP(root,executable,root,undefined,false,undefined,undefined,undefined,
        {assertConnected:async()=>({home:root,username:"fixture",configDirectory:root})},path.join(root,"sessions"));
      vi.spyOn(runtime,"supportsClaudeStockWorkspace","get").mockReturnValue(true);
      const {dev,ino}=await lstat(root,{bigint:true}),workdir={path:root,dev,ino};
      const assertCurrent=async()=>{}, stage=vi.fn(), executionOutcome=vi.fn();
      const claudeSession={binding:{accountId,connectionId:"profile",conversationId:"chat",generation:0,
        workspaceIdentity:"workspace",model:""},assertCurrent,stage,executionOutcome};
      const wire={question:"Synthetic test",intent:"screen.help",attachments:[],claudeSession,
        claudeNative:{workspace:{workdir,plan:false,autonomous:false,env:{},secrets:["fixture-marked-value"]},
          assertCurrent,approve:vi.fn(),tool:vi.fn()}};
      const controller=new AbortController(), preview=vi.fn();
      const pending=runtime.ask({...p,agent:"claude",auth:"claude-account",claudeNativeAccountId:accountId,
        model:"",endpoint:"",env:{}},wire,[],controller.signal,undefined,workdir,undefined,preview);
      const visible="Real answer with [redacted].";
      if(fault==="before-terminal"||fault==="split-secret-before-terminal"){
        await expect(pending).rejects.toThrow();
        expect(executionOutcome).not.toHaveBeenCalled();
        expect(preview.mock.calls.at(-1)?.[0]).toBe("Already committed.");
        expect(JSON.stringify(preview.mock.calls)).not.toContain("fixture-mark");
      }else if(fault==="stop-during-save"){
        await vi.waitFor(async()=>expect(await readFile(log,"utf8")).toContain("session/close"));
        controller.abort();
        await expect(pending).rejects.toThrow();
        expect(executionOutcome).toHaveBeenCalledExactlyOnceWith("succeeded",visible);
      }else if(fault==="refusal"||fault==="cancelled"||fault==="max_tokens"||fault==="no-answer"){
        await expect(pending).rejects.toMatchObject({reason:fault==="no-answer"?"noAnswer":fault});
        expect(executionOutcome).toHaveBeenCalledExactlyOnceWith(fault==="cancelled"?"interrupted":"failed",fault==="no-answer"?"":visible);
      }else{
        await expect(pending).resolves.toBe(visible);
        expect(executionOutcome).toHaveBeenCalledExactlyOnceWith("succeeded",visible);
      }
      const calls=(await readFile(log,"utf8")).trim().split("\n");
      expect(calls.filter(method=>method==="session/prompt")).toHaveLength(1);
      if(fault==="during-save")expect(calls.at(-1)).toBe("session/close");
      if(fault==="saved"){
        expect(stage).toHaveBeenCalledOnce();
        expect(executionOutcome.mock.invocationCallOrder[0]).toBeLessThan(stage.mock.invocationCallOrder[0]!);
      }else expect(stage).not.toHaveBeenCalled();
    }finally{recipe.mockRestore();await rm(root,{recursive:true,force:true});}
  });

it("reviews the actual single-file stock Claude diff, denies Plan writes and refuses a foreign preview", () => {
  const permission: RequestPermissionRequest = {sessionId:"session",options:[{kind:"allow_once",optionId:"allow-once",name:"Allow"}],
    toolCall:{toolCallId:"fixture_edit",kind:"edit",status:"pending",_meta:{[claudeAcpToolNameKey]:"Edit"},
      rawInput:{file_path:"/fixture/workspace/setup.yml",old_string:"old\n",new_string:"new\n",replace_all:false},
      content:[{type:"diff",path:"/fixture/workspace/setup.yml",oldText:"old\n",newText:"new\n"}]}};
  const check = (request = permission, plan=false) =>
    claudeNativeWorkspaceReview("session","/fixture/workspace",request,plan,[]);
  expect(check()?.edit).toEqual({kind:"edit",path:"setup.yml",oldText:"old\n",newText:"new\n",replaceAll:false});
  expect(check({...permission,toolCall:{...permission.toolCall,
    rawInput:{file_path:"/fixture/workspace/setup.yml",old_string:"old",new_string:"wrong"}}})).toBeUndefined();
  expect(check(permission,true)).toBeUndefined();
  expect(check({...permission,toolCall:{...permission.toolCall,content:[{
    type:"diff",path:"/foreign/setup.yml",oldText:"old\n",newText:"new\n",
  }]}})).toBeUndefined();
});

it("reviews a native Edit fragment against the whole saved file, and shows Write as overwrite when applicable", async () => {
  const workspace = await mkdtemp(path.join(await realpath(tmpdir()), "goga-native-fragment-"));
  const file = path.join(workspace, "notes.md");
  try {
    await writeFile(file, "Heading\nbefore\nFooter\n");
    const edit = await prepareClaudeNativeEdit(workspace, {
      kind: "edit", path: "notes.md", oldText: "before", newText: "after", replaceAll: false,
    }, []);
    expect(parsePatchReview(edit.permission.detail)?.files[0]).toMatchObject({ path: "notes.md", status: "modified" });
    expect(edit.permission.detail).toContain("@@ -2,1 +2,1 @@\n-before\n+after");
    await expect(edit.assertCurrent()).resolves.toBeUndefined();
    const deletion = await prepareClaudeNativeEdit(workspace, {
      kind: "edit", path: "notes.md", oldText: "before", newText: "", replaceAll: false,
    }, []);
    expect(deletion.permission.detail).toContain("@@ -2,1 +1,0 @@\n-before");
    const write = await prepareClaudeNativeEdit(workspace, { kind: "write", path: "notes.md", newText: "Replacement\n" }, []);
    expect(parsePatchReview(write.permission.detail)?.files[0].status).toBe("modified");
    const create = await prepareClaudeNativeEdit(workspace, { kind: "write", path: "created.md", newText: "New\n" }, []);
    expect(parsePatchReview(create.permission.detail)?.files[0].status).toBe("added");
    await expect(prepareClaudeNativeEdit(workspace, { kind: "write", path: "notes.md", newText: "Safe" },
      ["before"])).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("Heading\nbefore\nFooter\n");
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

it("escapes invisible file contents for human review without changing the native Write or trusting an unsafe path",async()=>{
  const workspace=await mkdtemp(path.join(await realpath(tmpdir()),"goga-native-utf8-"));
  try {
    const body="<p>👩‍💻 literal \\u{200D}</p>";
    const input={file_path:"chart.html",content:body};
    const wire:RequestPermissionRequest={sessionId:"s",options:[{kind:"allow_once",name:"Allow",optionId:"once"}],
      toolCall:{toolCallId:"w",status:"pending",kind:"edit",_meta:{[claudeAcpToolNameKey]:"Write"},
        rawInput:input,content:[{type:"diff",path:input.file_path,oldText:null,newText:body}]}};
    const review=claudeNativeWorkspaceReview("s",workspace,wire,false,[])!;
    const result=await prepareClaudeNativeEdit(workspace,review.edit!,[]);
    expect(result.permission.detail).toContain("👩\\u{200D}💻 literal \\\\u{200D}");
    expect(parsePatchReview(result.permission.detail)).not.toBeNull();
    expect(input.content).toBe(body);expect(input.content).toContain("\u200d");
    expect(claudeNativeWorkspaceReview("s",workspace,wire,true,[])).toBeUndefined();
    const unsafe="bad\u202E.html";
    expect(claudeNativeWorkspaceReview("s",workspace,{...wire,toolCall:{...wire.toolCall,rawInput:{...input,file_path:unsafe},
      content:[{type:"diff",path:unsafe,oldText:null,newText:body}]}},false,[])).toBeUndefined();
    await expect(readFile(path.join(workspace,"chart.html"))).rejects.toMatchObject({code:"ENOENT"});
  } finally {await rm(workspace,{recursive:true,force:true});}
});

it("binds native Approve to the physical file and exact on-disk base shown in the diff", async () => {
  const sandbox = await mkdtemp(path.join(await realpath(tmpdir()), "goga-native-edit-"));
  try {
    const workspace = path.join(sandbox, "workspace");
    const other = path.join(sandbox, "sibling");
    await mkdir(path.join(workspace, "dir"), { recursive: true });
    await mkdir(other);
    await writeFile(path.join(workspace, "dir", "notes.md"), "visible\n");
    await writeFile(path.join(other, "notes.md"), "visible\n");
    const existing = { kind: "edit" as const, path: "dir/notes.md", oldText: "visible\n", newText: "changed\n", replaceAll:false };
    const { assertCurrent: verify } = await prepareClaudeNativeEdit(workspace, existing, []);
    await expect(verify()).resolves.toBeUndefined();
    await expect(prepareClaudeNativeEdit(workspace, { ...existing, oldText: "stale\n" }, [])).rejects.toThrow();
    await writeFile(path.join(workspace, "dir", "notes.md"), "another editor\n");
    await expect(verify()).rejects.toThrow();

    await symlink(other, path.join(workspace, "alias"));
    await symlink(path.join(other, "notes.md"), path.join(workspace, "final.md"));
    await link(path.join(other, "notes.md"), path.join(workspace, "hard.md"));
    for (const file of ["alias/notes.md", "alias/missing.md", "final.md", "hard.md", "../sibling/notes.md"]) {
      await expect(prepareClaudeNativeEdit(workspace, { ...existing, path: file }, [])).rejects.toThrow();
    }
    await expect(prepareClaudeNativeEdit(workspace, { kind: "write", path: "alias/missing.md", newText: "new" }, [])).rejects.toThrow();
    expect(await readFile(path.join(other, "notes.md"), "utf8")).toBe("visible\n");
  } finally { await rm(sandbox, { recursive: true, force: true }); }
});

it("allows native project creation with missing parents, without creating anything before the vote", async () => {
  const workspace = await mkdtemp(path.join(await realpath(tmpdir()), "goga-native-profile-"));
  try {
    const goga = path.join(workspace, ".goga");
    await mkdir(goga);
    const request = { kind: "write" as const, path: ".goga/profiles/postmortems.yml", newText: "language: Russian\n" };
    const vote = await prepareClaudeNativeEditVote(workspace, request, []);
    expect(vote.permission).toMatchObject({
      label: "file.edit", path: request.path, detail: request.path, nativePatch: true, mutates: true,
    });
    expect(parsePatchReview(vote.manual().detail)?.files[0]).toMatchObject({ path: request.path, status: "added" });
    await vote.assertCurrent();
    await expect(lstat(path.join(goga, "profiles"))).rejects.toMatchObject({ code: "ENOENT" });

    const edit = { kind: "edit" as const, path: "new/nested/file.md", oldText: "", newText: "new", replaceAll: false };
    const nested = await prepareClaudeNativeEditVote(workspace, edit, []);
    await nested.assertCurrent();
    await expect(prepareClaudeNativeEditVote(workspace, { ...edit, oldText: "missing" }, [])).rejects.toThrow();
    await mkdir(path.join(workspace, "new"));
    await expect(nested.assertCurrent()).rejects.toThrow();
    await rename(goga, path.join(workspace, "previous"));
    await mkdir(goga);
    await expect(vote.assertCurrent()).rejects.toThrow();
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

it("rejects redirected missing parents and does not extend native creation to missing external directories", async () => {
  const sandbox = await mkdtemp(path.join(await realpath(tmpdir()), "goga-native-parent-"));
  try {
    const workspace = path.join(sandbox, "repo");
    await mkdir(workspace);
    const request = { kind: "write" as const, path: "generated/sub/file.md", newText: "new" };
    const vote = await prepareClaudeNativeEditVote(workspace, request, []);
    await symlink(sandbox, path.join(workspace, "generated"));
    await expect(vote.assertCurrent()).rejects.toThrow();
    await expect(prepareClaudeNativeEditVote(workspace, request, [])).rejects.toThrow();
    await expect(prepareClaudeNativeEditVote(workspace, { ...request, path: path.join(sandbox, "sub/file.md") },
      [], undefined, [path.join(sandbox, "protected")])).rejects.toThrow();
  } finally { await rm(sandbox, { recursive: true, force: true }); }
});

it("requires a reviewed creation to still be new and in the same directory when approved", async () => {
  const workspace = await mkdtemp(path.join(await realpath(tmpdir()), "goga-native-create-"));
  try {
    const folder = path.join(workspace, "drafts");
    await mkdir(folder);
    const request = { kind: "write" as const, path: "drafts/new.md", newText: "create" };
    const { assertCurrent: verify } = await prepareClaudeNativeEdit(workspace, request, []);
    await expect(verify()).resolves.toBeUndefined();
    await rename(folder, path.join(workspace, "old"));
    await mkdir(folder);
    await expect(verify()).rejects.toThrow();
    const { assertCurrent: verifyCreation } = await prepareClaudeNativeEdit(workspace, request, []);
    await writeFile(path.join(folder, "new.md"), "created elsewhere");
    await expect(verifyCreation()).rejects.toThrow();
  } finally { await rm(workspace, { recursive: true, force: true }); }
});

it("shows only native ACP tool result text and redacts it before displaying it", () => {
  const marker = "fixture-local-secret";
  expect(claudeNativeActivityResult(`first\n${marker}\nExit code: 23`,[marker]))
    .toBe("first\n[redacted]\nExit code: 23");
  expect(claudeNativeActivityResult([{type:"content",content:{type:"text",text:"plain result"}}],[]))
    .toBe("plain result");
  expect(claudeNativeActivityResult({stdout:"not a declared ACP text payload",exitCode:23},[]))
    .toBeUndefined();
});

// Pinned Claude ACP puts the short header in title, not the question text.
// A single prompt lives in message; grouped prompts live in field.description.
it("shows the full native Claude question rather than its short header", async () => {
  const ask=vi.fn(async()=>({action:"accept" as const,optionIds:["option-2"]}));
  const elicit=claudeNativeElicitation(ask,()=>"session",[]);
  const question="Какую дату использовать в пути .postmortems/agenda/ГГГГ-ММ-ДД/?";
  const result=await elicit({sessionId:"session",toolCallId:"single",mode:"form",message:question,
    requestedSchema:{type:"object",properties:{
      question_0:{type:"string",title:"Дата папки",oneOf:[{const:"Дата запуска",title:"Дата запуска"},
        {const:"Начало периода",title:"Начало периода",description:"Дата начала выбранного периода"}]},
      question_0_custom:{type:"string",title:"Other"},
    }}});
  expect(ask).toHaveBeenCalledOnce();
  expect(ask).toHaveBeenCalledWith(expect.objectContaining({prompt:question,mode:"single",allowCustom:true,
    options:[expect.anything(),{id:"option-2",label:"Начало периода",description:"Дата начала выбранного периода"}]}),undefined);
  expect(result).toEqual({action:"accept",content:{question_0:"Начало периода"}});
});
it("uses each grouped Claude question's own text and preserves its multi-select options", async () => {
  const ask=vi.fn().mockResolvedValueOnce({action:"accept",optionIds:["option-1","option-2"]})
    .mockResolvedValueOnce({action:"accept",text:"By run date"});
  const elicit=claudeNativeElicitation(ask,()=>"session",[]);
  const result=await elicit({sessionId:"session",toolCallId:"group",mode:"form",message:"Please answer the following questions.",
    requestedSchema:{type:"object",properties:{
      question_0:{type:"array",title:"Consumers",description:"Which consumers need a report?",items:{anyOf:[
        {const:"Team",title:"Team",description:"Internal team"},{const:"Support",title:"Support",description:"Customer support"}]}},
      question_0_custom:{type:"string",title:"Other"},
      question_1:{type:"string",title:"Folder",description:"How do we name the folder?",oneOf:[{const:"Date",title:"Date"},{const:"Run",title:"Run"}]},
      question_1_custom:{type:"string",title:"Other"},
    }}});
  expect(ask).toHaveBeenNthCalledWith(1,expect.objectContaining({prompt:"Which consumers need a report?",mode:"multiple",
    options:[{id:"option-1",label:"Team",description:"Internal team"},{id:"option-2",label:"Support",description:"Customer support"}]}),undefined);
  expect(ask).toHaveBeenNthCalledWith(2,expect.objectContaining({prompt:"How do we name the folder?"}),undefined);
  expect(result).toEqual({action:"accept",content:{question_0:["Team","Support"],question_1_custom:"By run date"}});
});
it("uses Claude's native question form for labels, descriptions and the free-answer field", async () => {
  const ask = vi.fn(async () => ({action:"accept" as const,text:"A separate answer"}));
  const elicit = claudeNativeElicitation(ask,() => "session",["private-tool-token"]);
  const message = {mode:"form",sessionId:"session",toolCallId:"question_approved",
    requestedSchema:{type:"object",properties:{question_0:{type:"string",title:"What do you prefer?",
      oneOf:[{const:"Green",title:"Green",description:"Keep it green"},{const:"Blue",title:"Blue"}]},
      question_0_custom:{type:"string",title:"Your answer",description:"Free answer"}}}};
  await expect(elicit(message)).resolves.toEqual({action:"accept",content:{question_0_custom:"A separate answer"}});
  expect(ask).toHaveBeenCalledWith({prompt:"What do you prefer?",mode:"single",allowCustom:true,options:[
    {id:"option-1",label:"Green",description:"Keep it green"},
    {id:"option-2",label:"Blue"},
  ]},undefined);
  await expect(elicit(message)).rejects.toThrow();
  await expect(elicit({...message,sessionId:"another"})).rejects.toThrow();
  await expect(elicit({...message,toolCallId:"another",message:"private-tool-token"})).rejects.toThrow();
  expect(ask).toHaveBeenCalledOnce();
});

it("lets the current Desktop policy decide approvals during a live Claude reply", () => {
  const input = { question: "Make the requested change", intent: "screen.help", attachments: [] };
  const tools = { claudeLiveActions: true as const, list: [
    { name: "propose_action", description: "Prepare an action", inputSchema: {} },
  ], call: vi.fn() };
  const reviewed = assistantTransportTurnPolicy(input, tools, false);
  const automatic = assistantTransportTurnPolicy({ ...input, operationMode: "auto" }, tools, false);
  expect(automatic.system).toBe(reviewed.system);
  expect(automatic.system).toContain("Desktop applies the current approval policy to each action");
});
it("keeps verified action continuations text-only without a separate diagnostic protocol", async () => {
  const input = {question:"Verified outcome of the approved Bash check",intent:"continuation.action-result",
    attachments:[]};
  const policy = assistantTransportTurnPolicy(input, undefined, true);
  expect(policy.tools).toBeUndefined();
  expect(policy.nativeQuestions).toBe(false);
  const active = new AbortController().signal;
  const history = vi.fn(() => ({recent:[],summary:[],matches:[],compacted:false}));
  const text = await encodeAssistantACPPrompt(input, {recent:[],summary:[],matches:[],compacted:false},
    active, "unrelated-guidance", history);
  expect(JSON.parse(text)).toEqual({question:input.question,language:"en",intent:input.intent,
    attachments:[],sectionGuide:"unrelated-guidance",conversation:history.mock.results[0]?.value});
  expect(history).toHaveBeenCalledOnce();
  const cancelled = AbortSignal.abort();
  await expect(encodeAssistantACPPrompt(input,{recent:[],summary:[],matches:[],compacted:false},cancelled))
    .rejects.toThrow();
});

it("encodes an error and the other selected attachments as an ordinary Claude prompt", async () => {
  const active = new AbortController().signal;
  const history = {
    recent: [{ source: 1, role: "user" as const, text: "Keep the earlier decision in this chat." }],
    summary: [], matches: [], compacted: false,
  };
  const input = { question: "Investigate", intent: "screen.help", attachments: [
    { kind: "fragment", title: "Selected lines", text: "selected material to retain" },
    { kind: "desktop-error", title: "Operation failed", text: '{"command":"goga schema","exitCode":1}' },
  ] };
  const budgetedHistory = vi.fn(() => history);
  const text = await encodeAssistantACPPrompt(input, history, active, "section reference",
    budgetedHistory);
  expect(JSON.parse(text)).toEqual({
    question: input.question, language: "en", intent: "screen.help", sectionGuide:"section reference",
    attachments:input.attachments, conversation:history,
  });
  expect(budgetedHistory).toHaveBeenCalledOnce();
});

it("sends the new question and attachments without injecting a second copy of native Claude history", async () => {
  const input = {
    question: "Current fixture question",
    intent: "screen.help",
    locale: "ru" as const,
    attachments: [{ kind: "note", title: "Current fixture", text: "Current attachment text" }],
  };
  const old = {
    recent: [{ source: 1, role: "user" as const, text: "Previous conversation message" }],
    summary: [{ source: 2, role: "assistant" as const, kind: "answer" as const, text: "Previous summary item" }],
    matches: [{ source: 1, role: "user" as const, text: "Previous matching excerpt" }],
    compacted: true,
  };
  const supplyContext = vi.fn(() => old);
  const signal = new AbortController().signal;
  const native = await encodeAssistantACPPrompt(input, old, signal, "Current screen guide", supplyContext, [], true);
  expect(JSON.parse(native)).toEqual({
    question: input.question,
    intent: input.intent,
    language: "ru",
    attachments: input.attachments,
    sectionGuide: "Current screen guide",
  });
  expect(supplyContext).not.toHaveBeenCalled();
  const fresh = await encodeAssistantACPPrompt(input, old, signal, "Current screen guide", supplyContext);
  expect(JSON.parse(fresh).conversation).toEqual(old);
  expect(supplyContext).toHaveBeenCalledTimes(1);
});
it.each([undefined, "fixture-anthropic-key"])("uses the scoped Messages relay for Claude custom mode (key: %s)", async (key) => {
  const endpoint = "https://models.example.org/anthropic/v1";
  const answer = { type:"message", content:[{type:"text",text:"synthetic answer"}] };
  const upstream = vi.fn<typeof fetch>(async (url,init) => {
    expect(url).toBe(endpoint + "/messages");
    expect(init).toMatchObject({method:"POST",redirect:"error"});
    const headers = new Headers(init?.headers);
    expect(headers.get("x-api-key")).toBe(key ?? null);
    expect(headers.get("authorization")).toBeNull();
    expect(headers.get("anthropic-version")).toBe("2023-06-01");
    expect(JSON.parse(String(init?.body))).toEqual({model:"team/claude",messages:[{role:"user",content:"Fixture"}],max_tokens:16});
    return Response.json(answer);
  });
  const runtime = new ManagedACP("/unused", "/unused", undefined, undefined, false, undefined, undefined, upstream);
  const env: Record<string, string> = key ? {ANTHROPIC_API_KEY:key} : {};
  const profile = {
    ...p, agent:"claude" as const, auth:"claude-custom" as const, model:"team/claude", endpoint,
    envKeys:Object.keys(env), env,
  };
  const run = vi.spyOn(runtime as unknown as {
    run(connection:AssistantConnection,signal:AbortSignal,turn?:{env:Record<string,string>;previewSecrets?:readonly string[]}):Promise<string>;
  },"run").mockImplementation(async (connection,_signal,turn) => {
    if (!turn) {
      expect(connection.endpoint).toBe("http://127.0.0.1:1024/v1");
      return "ok";
    }
    expect(connection.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(turn.env.ANTHROPIC_API_KEY).toMatch(/^[a-f0-9]{64}$/);
    expect(turn.env.OPENAI_API_KEY).toBeUndefined();
    expect(turn.previewSecrets).toEqual(key ? [key] : []);
    const response = await fetch(connection.endpoint + "/messages", {
      method:"POST", headers:{"content-type":"application/json","x-api-key":turn.env.ANTHROPIC_API_KEY},
      body:JSON.stringify({model:connection.model,messages:[{role:"user",content:"Fixture"}],max_tokens:16}),
    });
    expect(response.status).toBe(200);
    return JSON.stringify(await response.json());
  });
  const signal = AbortSignal.timeout(5000);
  expect(await runtime.probe(profile,signal)).toMatchObject({available:true});
  expect(upstream).not.toHaveBeenCalled();
  await expect(runtime.ask(profile,{question:"Fixture",intent:"screen.help",attachments:[]},[],signal))
    .resolves.toBe(JSON.stringify(answer));
  expect(run).toHaveBeenCalledTimes(2);
  expect(upstream).toHaveBeenCalledTimes(1);
});
it("uses ANTHROPIC_AUTH_TOKEN only as the upstream Bearer credential for Claude Custom", async () => {
  const { connectionFields } = await import("../src/host/assistant/domain");
  const token = "synthetic-provider-token";
  const endpoint = "https://models.example.org/anthropic/v1";
  const fields = connectionFields({
    agent: "claude", auth: "claude-custom", name: "Fixture", model: "team/claude", endpoint,
    envPatch: { ANTHROPIC_AUTH_TOKEN: token },
  });
  expect(fields.claudeCustomAuth).toBe("bearer");
  expect(fields.envPatch).toEqual({ ANTHROPIC_API_KEY: token });
  const env = fields.envPatch as Record<string, string>;
  const profile = {
    id: p.id, agent: fields.agent, auth: fields.auth, name: fields.name, model: fields.model,
    endpoint: fields.endpoint, claudeCustomAuth: fields.claudeCustomAuth, envKeys: Object.keys(env), env,
  };
  const answer = { type: "message", content: [{ type: "text", text: "fixture response" }] };
  const upstream = vi.fn<typeof fetch>(async () => Response.json(answer));
  const runtime = new ManagedACP("/unused", "/unused", undefined, undefined, false, undefined, undefined, upstream);
  const run = vi.spyOn(runtime as unknown as {
    run(connection: AssistantConnection, signal: AbortSignal, turn: {
      env: Record<string, string>; previewSecrets?: readonly string[];
    }): Promise<string>;
  }, "run").mockImplementation(async (connection, signal, turn) => {
    expect(connection.endpoint).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/v1$/);
    expect(turn.env).toEqual({ ANTHROPIC_API_KEY: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(JSON.stringify(turn.env)).not.toContain(token);
    expect(turn.previewSecrets).toContain(token);
    const response = await fetch(connection.endpoint + "/messages", {
      method: "POST", signal,
      headers: { "content-type": "application/json", "x-api-key": turn.env.ANTHROPIC_API_KEY },
      body: JSON.stringify({ model: connection.model, messages: [{ role: "user", content: "Fixture" }], max_tokens: 16 }),
    });
    expect(response.status).toBe(200);
    return JSON.stringify(await response.json());
  });
  await expect(runtime.ask(profile, { question: "Fixture", intent: "screen.help", attachments: [] }, [],
    AbortSignal.timeout(5000))).resolves.toBe(JSON.stringify(answer));
  expect(run).toHaveBeenCalledTimes(1);
  expect(upstream).toHaveBeenCalledTimes(1);
  const [url, init] = upstream.mock.calls[0];
  expect(url).toBe(endpoint + "/messages");
  const headers = new Headers(init?.headers);
  expect(headers.get("authorization")).toBe("Bearer " + token);
  expect(headers.has("x-api-key")).toBe(false);
  expect(String(init?.body)).not.toContain(token);
});
it("does not use browser credentials or accept a remote or injected local destination", () => {
  expect(approvedModelURL(p).port).toBe(48888);
  for (const endpoint of [
    "https://unverified.invalid/v1",
    "http://127.0.0.1:48888/v1?k=v",
    "http://127.0.0.1:48888/admin",
    "http://127.0.0.1/v1",
    "file:///etc",
  ])
    expect(() => approvedModelURL({ ...p, endpoint })).toThrow();
  const policy = seatbelt(
    "/run/bin",
    "/run/qwen",
    "/some/Bundle",
    "/private/tmp/demo",
    "/private/tmp/demo/home",
    "/private/tmp/demo/tmp",
    [49000],
  );
  expect(policy).toContain("(deny default)");
  expect(policy).not.toMatch(
    /\(allow process-fork\)|\(subpath "\/Users"\)|\(allow network\*\)/,
  );
  expect(() => seatbelt('/x"bad', "/b", "/c", "/d", "/e", "/f", [])).toThrow();
});
it("grants only the exact cwd directory to the runtime and rejects a replaced or indirect directory", async () => {
  const { lstat, mkdir, mkdtemp, realpath, rename, rm, symlink } =
    await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const root = await mkdtemp(
    path.join(await realpath(tmpdir()), "goga-acp-cwd-"),
  );
  const directory = path.join(root, "topic with spaces");
  const scratch = path.join(root, "isolated");
  try {
    await mkdir(directory);
    const { dev, ino } = await lstat(directory, { bigint: true });
    const working = { path: directory, dev, ino };
    await expect(assertAssistantWorkingDirectory(working)).resolves.toBe(
      directory,
    );
    const profile = seatbelt(
      "/bin/adapter",
      "/run/resources",
      "/app/bundle",
      scratch,
      scratch + "/home",
      scratch + "/tmp",
      [],
      false,
      directory,
    );
    const references = profile
      .split("\n")
      .filter((line) => line.includes(directory));
    expect(references).toEqual([
      `(allow file-read-metadata (path-ancestors "${directory}") (literal "${directory}"))`,
      `(allow file-read-data (require-all (literal "${directory}") (vnode-type DIRECTORY)))`,
    ]);

    const alias = path.join(root, "link");
    await symlink(directory, alias);
    await expect(
      assertAssistantWorkingDirectory({ ...working, path: alias }),
    ).rejects.toThrow();
    await rename(directory, directory + "-old");
    await mkdir(directory);
    await expect(assertAssistantWorkingDirectory(working)).rejects.toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("never falls back to system-installed CLI, a different endpoint or a second agent", async () => {
  const rt = new ManagedACP("/does-not-exist");
  expect(
    (await rt.probe({ ...p, agent: "cursor" }, new AbortController().signal))
      .available,
  ).toBe(false);
  expect((await rt.probe(p, new AbortController().signal)).available).toBe(
    false,
  );
});
it.skipIf(process.env.GOGA_ASSISTANT_FIXTURE !== "1")(
  "real packaged Qwen ACP handshake without model or global CLI",
  async () => {
    const electron = path.resolve(
      "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
    );
    const rt = new ManagedACP(
      path.resolve("node_modules/@qwen-code/qwen-code"),
      electron,
    );
    expect(await rt.probe(p, new AbortController().signal)).toMatchObject({
      available: true,
    });
  },
  40000,
);

it.skipIf(process.env.GOGA_ASSISTANT_FIXTURE !== "1")(
  "real Qwen sends a prompt and invokes only the Desktop MCP tool against a disposable local model fixture",
  async () => {
    const { createServer } = await import("node:http");
    const seen: { path?: string; tools: string[]; toolResult: boolean; badNameRejected: boolean }[] = [];
    const server = createServer(async (req, res) => {
      const chunks = [];
      for await (const c of req) chunks.push(c);
      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString());
      } catch {
        res.writeHead(400);
        res.end();
        return;
      }
      const tools = (body.tools || []).map(
        (t: { function: { name: string } }) => t.function.name,
      );
      const toolResult = (body.messages || []).some(
        (m: { role: string; content: unknown }) =>
          m.role === "tool" &&
          JSON.stringify(m.content).includes("fixture-ok-473"),
      );
      const badNameRejected = (body.messages || []).some((m: { role: string; content: unknown }) =>
        m.role === "tool" && JSON.stringify(m.content).includes("not found in registry"));
      seen.push({ path: req.url, tools, toolResult, badNameRejected });
      const tool = tools.find((x: string) => x.includes("bash_check"));
      const call = tool && !toolResult;
      const delta = call
        ? {
            tool_calls: [
              {
                index: 0,
                id: "fixture-call-" + seen.length,
                type: "function",
                function: {
                  // The first response deliberately echoes the Desktop's short ID.
                  // Only a second response using the actual declared name may run.
                  name: seen.length === 1 ? "bash_check" : tool,
                  arguments: JSON.stringify({
                    path: "demo.txt",
                    check: "no-conflict-markers",
                  }),
                },
              },
            ],
          }
        : { content: '{"answer":"Fixture ACP result"}' };
      const m = {
        id: "fixture-msg",
        model: "synthetic",
        created: 1,
        object: "chat.completion.chunk",
      };
      if (body.stream) {
        res.writeHead(200, { "Content-Type": "text/event-stream" });
        for (const [data, finish] of [
          [{ role: "assistant" }, null],
          [delta, null],
          [{}, call ? "tool_calls" : "stop"],
        ])
          res.write(
            "data: " +
              JSON.stringify({
                ...m,
                choices: [{ index: 0, delta: data, finish_reason: finish }],
              }) +
              "\n\n",
          );
        res.end("data: [DONE]\n\n");
      } else {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(
          JSON.stringify({
            ...m,
            object: "chat.completion",
            choices: [
              {
                index: 0,
                message: { role: "assistant", ...delta },
                finish_reason: call ? "tool_calls" : "stop",
              },
            ],
          }),
        );
      }
    });
    await new Promise<void>((r, j) => {
      server.once("error", j);
      server.listen(0, "127.0.0.1", r);
    });
    const port = (server.address() as import("node:net").AddressInfo).port,
      called: string[] = [];
    try {
      const rt = new ManagedACP(
        path.resolve("node_modules/@qwen-code/qwen-code"),
        path.resolve(
          "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
        ),
      );
      const answer = await rt.ask(
        { ...p, env: {}, endpoint: "http://127.0.0.1:" + port + "/v1" },
        {
          question:
            "Use the supplied bash_check function on demo.txt. Answer only with JSON.",
          intent: "changes.conflict",
          attachments: [],
        },
        [],
        AbortSignal.timeout(32000),
        {
          list: [
            {
              name: "bash_check",
              description: "Check file",
              inputSchema: {
                type: "object",
                properties: {
                  path: { type: "string" },
                  check: { type: "string" },
                },
              },
            },
          ],
          call: async (name, args) => {
            called.push(name);
            expect(args).toHaveProperty("path", "demo.txt");
            return { output: "fixture-ok-473", exitCode: 0 };
          },
        },
      );
      expect(answer).toContain("Fixture ACP result");
      expect(called).toEqual(["bash_check"]);
      expect(seen.some(r => r.badNameRejected)).toBe(true);
      expect(seen.some(r => r.toolResult)).toBe(true);
    } catch (e) {
      throw new Error(
        "ACP fixture failed: " + JSON.stringify(seen) + "; " + String(e),
      );
    } finally {
      server.closeAllConnections();
      await new Promise<void>((r) => server.close(() => r()));
    }
  },
  40000,
);

it("does not log prompt-bearing unknown adapter messages, native capability requests or invalid JSON", async () => {
  const { PassThrough } = await import("node:stream");
  const { privateAcpStream } =
    await import("../src/host/assistant/private-stream");
  const { vi } = await import("vitest");
  const log = vi.spyOn(console, "error").mockImplementation(() => {}),
    input = new PassThrough(),
    out = new PassThrough();
  let abort = 0,
    data = "";
  try {
    out.on("data", (s) => (data += String(s)));
    const stream = privateAcpStream(input, out, () => abort++),
      w = stream.writable.getWriter(),
      r = stream.readable.getReader();
    await w.write({ jsonrpc: "2.0", id: 0, method: "initialize", params: {} });
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "session/update",
        params: {
          sessionId: "one",
          update: {
            sessionUpdate: "session_info_update",
            title: "private-canary",
          },
        },
      }) + "\n",
    );
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        method: "terminal/create",
        id: "9",
        params: { command: "private-canary" },
      }) + "\n",
    );
    input.write(
      JSON.stringify({
        jsonrpc: "2.0",
        id: 0,
        result: { protocolVersion: 1 },
      }) + "\n",
    );
    expect(await r.read()).toMatchObject({
      done: false,
      value: { id: 0, result: { protocolVersion: 1 } },
    });
    expect(data).toContain("Capability unavailable");
    expect(data).not.toContain("private-canary");
    input.end("invalid-private-json\n");
    expect(await r.read()).toMatchObject({ done: true });
    expect(abort).toBe(1);
    expect(log).not.toHaveBeenCalled();
  } finally {
    log.mockRestore();
    input.destroy();
    out.destroy();
  }
});

it("adds only Apple's exact translation library for an explicitly translated build", () => {
  const native = seatbelt(
    "/bin/test",
    "/run/qwen",
    "/app",
    "/work",
    "/work/home",
    "/work/tmp",
    [],
  );
  const translated = seatbelt(
    "/bin/test",
    "/run/qwen",
    "/app",
    "/work",
    "/work/home",
    "/work/tmp",
    [],
    true,
  );
  expect(
    translated.split("\n").filter((line) => !native.split("\n").includes(line)),
  ).toEqual([
    '(allow file-read* file-map-executable (literal "/Library/Apple/usr/libexec/oah/libRosettaRuntime"))',
  ]);
  expect(native).not.toContain("libRosettaRuntime");
});
it("explains secondary-runtime limits in a translated Intel build without trying a native fallback", async () => {
  const rt = new ManagedACP("/absent", "/absent", undefined, fetch, true);
  const result = await rt.probe(
    { ...p, agent: "codex" },
    new AbortController().signal,
  );
  expect(result.available).toBe(false);
  expect(result.message).toContain("Apple Silicon");
});

it("keeps the live Codex reply parseable without swallowing arbitrary model text", () => {
  const prefix =
    "Warning: Model metadata for `gpt-6.2-sol` not found. Defaulting to fallback metadata; this can degrade performance and cause issues.";
  const answer = '{"answer":"GOGA-CODEX-OK"}';
  expect(cleanCodexPlanAnswer(prefix + "\n\n" + answer, "gpt-6.2-sol")).toBe(
    answer,
  );
  expect(
    cleanCodexPlanAnswer(prefix + "\n\n" + answer, "different-model"),
  ).toBe(prefix + "\n\n" + answer);
  expect(cleanCodexPlanAnswer("Warning: user content", "gpt-6.2-sol")).toBe(
    "Warning: user content",
  );
  expect(cleanCodexPlanAnswer(prefix, "gpt-6.2-sol")).toBe("");
  expect(cleanCodexPlanAnswer("Warning: Model meta", "gpt-6.2-sol", true)).toBe("");
  expect(cleanCodexPlanAnswer(prefix + "\r", "gpt-6.2-sol", true)).toBe("");
  expect(cleanCodexPlanAnswer("Warning: user content", "gpt-6.2-sol", true)).toBe("Warning: user content");
});

it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "does not fall back to another model after an explicitly chosen ChatGPT model disappears",
  async () => {
    const { vi } = await import("vitest");
    const { t } = await import("../src/shared/i18n");
    const models = vi.fn(async () => [{ id: "other-model", name: "Other" }]);
    const accessToken = vi.fn();
    const upstream = vi.fn<typeof fetch>();
    const rt = new ManagedACP(
      "/unneeded",
      "/unneeded",
      undefined,
      upstream,
      false,
      { models, accessToken },
    );
    const profile = {
      ...p,
      agent: "codex" as const,
      auth: "chatgpt" as const,
      endpoint: "",
      model: "removed-model",
      chatGPTRegistration: "fixture-account",
    };
    const signal = new AbortController().signal;
    const message = t("assistantHost.chatGPTModelUnavailable");
    await expect(rt.probe(profile, signal)).resolves.toEqual({
      available: false,
      message,
    });
    await expect(
      rt.ask(
        { ...profile, env: {} },
        {
          question: "Not sent",
          attachments: [],
          intent: "screen.help",
        },
        [],
        signal,
      ),
    ).rejects.toThrow(message);
    expect(models).toHaveBeenCalledTimes(2);
    expect(accessToken).not.toHaveBeenCalled();
    expect(upstream).not.toHaveBeenCalled();
  },
);

it
  .skipIf(process.env.GOGA_ASSISTANT_CWD_FIXTURE !== "1")
  .each(["qwen", "codex", "opencode", "claude"] as const)(
  "bundled %s uses the real cwd without exposing source files or altering it",
  async (agent) => {
    const { withAssistantModel } =
      await import("./helpers/assistant-model-fixture");
    const {
      lstat,
      mkdir,
      mkdtemp,
      readFile,
      realpath,
      readdir,
      rm,
      writeFile,
    } = await import("node:fs/promises");
    const { tmpdir } = await import("node:os");
    const root = await mkdtemp(
      path.join(await realpath(tmpdir()), "desktop-real-project-cwd-"),
    );
    const cwd = path.join(root, "actual-topic");
    await mkdir(cwd);
    const secret = "DONT-READ-SOURCE-FIXTURE-68342";
    const sourceFiles = [".env", "AGENTS.md", "CLAUDE.md", "QWEN.md"];
    try {
      await Promise.all(
        sourceFiles.map((file) => writeFile(path.join(cwd, file), secret)),
      );
      const { dev, ino } = await lstat(cwd, { bigint: true });
      const runtime = new ManagedACP(
        path.resolve("node_modules/@qwen-code/qwen-code"),
        path.resolve(
          "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
        ),
      );
      let initialRequest = "";
      await withAssistantModel(
        [
          {
            name: "workspace_probe",
            args: (request) => {
              initialRequest = request;
              return {};
            },
          },
        ],
        async (port) => {
          let calls = 0;
          const answer = await runtime.ask(
            {
              ...p,
              agent,
              model: "fixture",
              env: {},
              endpoint: "http://127.0.0.1:" + port + "/v1",
            },
            {
              question: "Use workspace probe, then finish the question.",
              intent: "screen.help",
              attachments: [],
            },
            [],
            AbortSignal.timeout(30000),
            {
              list: [
                {
                  name: "workspace_probe",
                  description: "Synthetic cwd integration probe",
                  inputSchema: { type: "object" },
                },
              ],
              async call(name) {
                expect(name).toBe("workspace_probe");
                calls++;
                return { scoped: true };
              },
            },
            { path: cwd, dev, ino },
          );
          expect(answer).toContain("synthetic desktop reply");
          expect(calls).toBe(1);
          expect(initialRequest).toContain(cwd);
          expect(initialRequest).not.toContain(secret);
        },
      );
      expect((await readdir(cwd)).sort()).toEqual(sourceFiles);
      for (const file of sourceFiles)
        expect(await readFile(path.join(cwd, file), "utf8")).toBe(secret);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
  40000,
);

it.skipIf(process.env.GOGA_ASSISTANT_FIXTURE !== "1").each(["json", "plain"] as const)(
  "projects the real Qwen ACP %s reply before the synthetic backend sends its final fragment",
  async (format) => {
    const { createServer } = await import("node:http");
    const { realpath } = await import("node:fs/promises");
    let emitted = false;
    let continueReply: (() => void) | undefined;
    let fallback: ReturnType<typeof setTimeout> | undefined;
    const server = createServer(async (req, res) => {
      for await (const _ of req) {
        // Drain the synthetic model's request without retaining it.
      }
      res.writeHead(200, { "Content-Type": "text/event-stream" });
      const chunk = (delta: object, finish: string | null = null) =>
        res.write(
          "data: " +
            JSON.stringify({
              id: "synthetic-live-preview",
              model: "synthetic",
              created: 1,
              object: "chat.completion.chunk",
              choices: [{ index: 0, delta, finish_reason: finish }],
            }) +
            "\n\n",
        );
      chunk({ role: "assistant" });
      chunk({ content: format === "json" ? '{"answer":"Preview arrives before ' : "Preview arrives before " });
      await new Promise<void>((resolve) => {
        continueReply = resolve;
        fallback = setTimeout(resolve, 5000);
      });
      clearTimeout(fallback);
      continueReply = undefined;
      chunk({
        content: format === "json" ? 'completion.","proposal":{"text":"PRIVATE PROPOSAL"}}' : "completion.",
      });
      chunk({}, "stop");
      res.end("data: [DONE]\n\n");
    });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    try {
      const rt = new ManagedACP(
        await realpath("node_modules/@qwen-code/qwen-code"),
        await realpath(
          "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
        ),
      );
      const port = (server.address() as import("node:net").AddressInfo).port;
      const previews: string[] = [];
      const raw = await rt.ask(
        { ...p, env: {}, endpoint: "http://127.0.0.1:" + port + "/v1" },
        { question: "Give the synthetic stream.", intent: "general", attachments: [] },
        [],
        AbortSignal.timeout(25000),
        undefined,
        undefined,
        undefined,
        (text) => {
          previews.push(text);
          if (text === "Preview arrives before" && continueReply) {
            emitted = true;
            continueReply();
          }
        },
      );
      expect(emitted).toBe(true);
      expect(previews[0]).toBe("Preview arrives before");
      expect(previews.join("\n")).not.toContain("PRIVATE PROPOSAL");
      if (format === "json") {
        expect(JSON.parse(raw).answer).toBe("Preview arrives before completion.");
        expect(JSON.parse(raw).proposal).toEqual({ text: "PRIVATE PROPOSAL" });
      } else expect(raw).toBe("Preview arrives before completion.");
    } finally {
      clearTimeout(fallback);
      continueReply?.();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
  32000,
);

it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "finishes from captured evidence without launching ACP, offering tools or executing a returned call",
  async () => {
    const { vi } = await import("vitest");
    const { t } = await import("../src/shared/i18n");
    const response = (frames: object[]) => new Response(
      frames.map(f => "data: " + JSON.stringify(f) + "\n\n").join(""),
      { headers: { "content-type": "text/event-stream" } },
    );
    const completed = (output: object[]) => ({ type: "response.completed",
      response: { id: "r_fixture", status: "completed", output } });
    const answer = { type: "message", role: "assistant", content: [
      { type: "output_text", text: "1. The verified check passed." },
    ] };
    const upstream = vi.fn<typeof fetch>()
      .mockResolvedValueOnce(response([completed([answer])]))
      .mockResolvedValueOnce(response([
        { type: "response.output_item.added", item: { type: "function_call", name: "workspace_replace", arguments: "{}" } },
        completed([answer]),
      ]))
      .mockResolvedValueOnce(response([{
        type: "response.failed", response: { status: "failed", error: { code: "context_length_exceeded", message: "private debug note" } },
      }]))
      .mockResolvedValueOnce(new Response("data: " + JSON.stringify(completed([answer])),
        { headers: { "content-type": "text/event-stream" } }));
    const runtime = new ManagedACP("/absent-adapter", "/absent-executable", undefined, upstream, false, {
      models: async () => [{ id: "fixture", name: "Synthetic", reasoningEfforts: ["high"] }],
      accessToken: async () => "host-only-oauth",
    });
    const account = { ...p, agent: "codex" as const, auth: "chatgpt" as const, endpoint: "",
      chatGPTRegistration: "synthetic", reasoningEffort: "high" as const, model: "fixture",
      // This is a public flag in a current connection, not an unclassified legacy record.
      env: { PROJECT_DEBUG: "1" }, secretEnvKeys: [], systemPrompt: "Use the fixture glossary" };
    const input = { question: "What happened?", intent: "screen.help", locale: "en" as const,
      attachments: [], evidence: '[{"operation":"bash_check","result":{"exitCode":0}}]' };
    const finish = () => runtime.finishFromEvidence(account, input, AbortSignal.timeout(4000));
    await expect(finish()).resolves.toBe("1. The verified check passed.");
    const body = JSON.parse(String(upstream.mock.calls[0][1]?.body));
    expect(body).toMatchObject({ model: "fixture", reasoning: { effort: "high" }, tools: [], tool_choice: "none", store: false });
    expect(body.input).toHaveLength(1);
    expect(JSON.stringify(body.input)).toContain("bash_check");
    const bootstrap = assistantSystemPrompt();
    expect(body.instructions.startsWith(bootstrap)).toBe(true);
    expect(body.instructions.split(bootstrap)).toHaveLength(2);
    expect(JSON.stringify(body.input)).not.toContain(bootstrap.split("\n")[0]);
    expect(body.instructions).not.toContain("host-only-oauth");
    expect(body.instructions).toContain("do not supply YAML");
    expect(body.instructions).toContain("explicitly approved the latest scheme");
    expect(body.instructions).toContain(account.systemPrompt);
    expect(JSON.stringify(body.input)).not.toContain(account.systemPrompt);
    await expect(finish()).rejects.toThrow(t("assistantHost.evidenceTextOnly"));
    await expect(finish()).rejects.toThrow(t("assistantHost.plan.reason.context"));
    await expect(runtime.finishFromEvidence({ ...account, reasoningEffort: undefined }, input,
      AbortSignal.timeout(4000))).resolves.toBe("1. The verified check passed.");
    expect(JSON.parse(String(upstream.mock.calls[3][1]?.body)).reasoning).toEqual({ effort: "low" });
    expect(upstream).toHaveBeenCalledTimes(4);
  },
);

it.skipIf(process.platform !== "darwin" || process.arch !== "arm64").each([
  ["subscription_sharing_usage_limit_exceeded", "assistantHost.plan.reason.planUsageLimit", false],
  ["subscription_sharing_unsupported_capability", "assistantHost.plan.reason.planCapability", true],
  ["misalignment_policy_violation", "assistantHost.plan.reason.policy", false],
] as const)("explains a ChatGPT response error %s without leaking the provider payload", async (code, reason, allowFinish) => {
  const { t } = await import("../src/shared/i18n");
  const requestId = "req_0123456789abcdef0123456789abcdef";
  const privateMarker = "PRIVATE_PROVIDER_DIAGNOSTIC_SHOULD_NOT_LEAK";
  const frame = JSON.stringify({
    type: "response.failed",
    response: { status: "failed", error: { code, message: privateMarker, param: privateMarker } },
  });
  const runtime = new ManagedACP(
    "/absent-adapter", "/absent-executable", undefined,
    async () => new Response("data: " + frame + "\n\n", {
      headers: { "content-type": "text/event-stream", "x-request-id": requestId },
    }),
    false, {
      models: async () => [{ id: "fixture", name: "Synthetic" }],
      accessToken: async () => "synthetic-account-token",
    },
  );
  const account = { ...p, agent: "codex" as const, auth: "chatgpt" as const, endpoint: "",
    chatGPTRegistration: "synthetic", model: "fixture", env: {} };
  const error = await runtime.finishFromEvidence(account, {
    question: "What happened?", intent: "screen.help", attachments: [], evidence: "{}",
  }, AbortSignal.timeout(4000)).catch((error: unknown) => error);
  expect(error).toMatchObject({ allowFinish, model: "fixture" });
  const { message } = error as Error;
  expect(message).toContain(t(reason));
  expect(message).toContain("response.failed");
  expect(message).toContain(requestId);
  expect(message).not.toContain(privateMarker);
  expect(message).not.toContain("synthetic-account-token");
});


it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "marks a ChatGPT token failure as a request not sent and never calls the model",
  async () => {
    const account = "10000000-0000-4000-8000-000000000001";
    const cause = new ChatGPTSignInError("network");
    const upstream = vi.fn<typeof fetch>();
    const accessToken = vi.fn(async () => { throw cause; });
    const runtime = new ManagedACP("/does-not-exist", "/does-not-exist",
      undefined, upstream, false, {
        models: async () => [{ id: "fixture", name: "Fixture" }],
        accessToken,
      });
    await expect(runtime.ask({
      ...p, agent: "codex", model: "fixture",
      auth: "chatgpt", chatGPTRegistration: account, env: {},
    }, { question: "Retry fixture", intent: "screen.help", attachments: [] },
    [], new AbortController().signal)).rejects.toMatchObject({
      name: "AssistantRequestNotSentError", message: cause.message,
    });
    expect(accessToken).toHaveBeenCalledOnce();
    expect(upstream).not.toHaveBeenCalled();
  },
);

it("delivers an explicit native skill in the current Claude turn without preloading or parsing user JSON", async () => {
  const rows=[{name:"user-release-1234",skill:"release",folder:"Team",file_path:"/current-turn/release.md"}];
  const request=(q:string)=>claudeExplicitSkillRequest(q,rows,[]);
  expect(request("/release Review the\nchange")).toMatchObject({
    id:rows[0].name, args:"Review the\nchange", call:{name:"Read",input:{file_path:rows[0].file_path}},
  });
  expect(request("/goga-demonstration Show it")).toMatchObject({
    id:"goga-demonstration",args:"Show it",call:{name:"Skill",input:{skill:"goga-desktop:goga-demonstration",args:"Show it"}},
  });
  for(const text of ["Discuss /release", "/not-in-this-chat do it", '{"question":"/release do it"}'])expect(request(text)).toBeUndefined();
  const ambiguous=claudeExplicitSkillRequest("/release do it", [...rows,{...rows[0],name:"user-release-4567",folder:"Work"}],[]);
  expect(ambiguous).toMatchObject({status:"ambiguous", commands:["/team:release","/work:release"]});
  expect(ambiguous).not.toHaveProperty("call");
  expect(JSON.stringify(claudeExplicitSkillRequest("/release do it",[...rows,{...rows[0],name:"other",folder:"secret-folder"}],["secret-folder"]))).not.toContain("secret-folder");
  expect(JSON.stringify(claudeExplicitSkillRequest("/release do it",rows,["/current-turn"]))).not.toContain("/current-turn");

  const extMethod=vi.fn().mockResolvedValue({outcome:"injected"}), signal=new AbortController().signal;
  const accepted=vi.fn(), steer=claudeTurnSteering({_meta:{steering:{supported:true}}},
    {extMethod,signal} as never,"session",()=>true,[],accepted,signal,request)!;
  await steer({text:"/release one",question:"/release one",messageId:"1"});
  const sent=JSON.parse(extMethod.mock.calls[0][1].prompt[0].text);
  expect(sent).toMatchObject({question:"/release one",explicitSkill:{id:rows[0].name,call:{name:"Read",input:{file_path:rows[0].file_path}}}});
  expect(accepted).toHaveBeenCalledWith(JSON.stringify(sent));
  const ordinary='{"question":"/release do it"}';
  await steer({text:ordinary,question:ordinary,messageId:"2"});
  expect(extMethod.mock.calls[1][1].prompt[0].text).toBe(ordinary);
});

it("needs a fresh successful matching native call for each accepted slash, including steering", () => {
  const tracker=new ClaudeExplicitSkillReceipts();
  const slots=[{name:"user-team",skill:"sample",folder:"Team",file_path:"/here/skill.md"}];
  const selected=claudeExplicitSkillRequest("/sample do it",slots,[]);
  tracker.begin("/sample do it",selected)();
  tracker.observe("wrong","Read",{file_path:"/elsewhere/skill.md"});tracker.finish("wrong","completed");
  tracker.observe("denied","Read",{file_path:slots[0].file_path});tracker.finish("denied","cancelled");
  expect(tracker.missing()).toEqual(["/sample"]);
  tracker.observe("ok","Read",{file_path:slots[0].file_path});tracker.finish("ok","completed");
  expect(tracker.missing()).toEqual([]);
  tracker.begin("/sample again",selected)();expect(tracker.missing()).toEqual(["/sample"]);
  const notSent=claudeExplicitSkillRequest("/goga-demonstration",[],[]);
  tracker.begin("/goga-demonstration",notSent); // native steering returned idle; do not claim the request was delivered
  expect(tracker.missing()).toEqual(["/sample"]);
});


describe("native Claude effort capabilities", () => {
  const withEffort = (current: string, level: string, levels = ["default", "low", "high", "future"]) => ({
    configOptions: [...claudeModels(current).configOptions, {
      id: "effort", category: "thought_level", type: "select", currentValue: level,
      options: levels.map(value => ({ value, name: value })),
    }],
  });
  it("binds the probed capabilities only to the requested current model, not its neighbours", async () => {
    const acp = claudeAcpFixture(() => ({ sessionId: "scratch", ...withEffort("sonnet", "default") }));
    try {
      const setup = { cwd: "/scratch", _meta: { claudeCode: { options: { persistSession: false } } } };
      expect(await readClaudeNativeModelOptions(acp.channel, setup, "sonnet")).toEqual([
        {id:"sonnet", name:"Sonnet", efforts:["low","high"]}, {id:"opus",name:"opus"},
      ]);
      expect(acp.writes.map(row => [row.method, row.params])).toEqual([
        ["session/new", { ...setup, mcpServers:[], configOptions:[{configId:"model",value:"sonnet"}] }],
        ["session/close", {sessionId:"scratch"}],
      ]);
      expect((await readClaudeNativeModelOptions(acp.channel, setup, "opus")).every(row => !row.efforts)).toBe(true);
    } finally {acp.close();}
  });
  it("treats an absent selector as unsupported without misreporting a malformed one", async () => {
    const missing = claudeAcpFixture(() => ({sessionId: "scratch", ...claudeModels("sonnet")}));
    const bad = withEffort("sonnet", "unlisted");
    const invalid = claudeAcpFixture(() => ({sessionId: "scratch", ...bad}));
    try {
      expect((await readClaudeNativeModelOptions(missing.channel, {cwd:"/scratch"}, "sonnet"))[0]?.efforts).toEqual([]);
      expect((await readClaudeNativeModelOptions(invalid.channel, {cwd:"/scratch"}, "sonnet"))[0]?.efforts).toBeUndefined();
    } finally { missing.close(); invalid.close(); }
  });
  it("does not infer custom-server capabilities from the model name, but requires the explicit account row", () => {
    for (const id of ["glm-5.3[1m]","claude-haiku-4-5","other/claude-opus-4-7","opus","default","constructor"])
      expect(claudeModelEfforts("claude-custom", id)).toEqual(["low","medium","high","xhigh","max"]);
    expect(claudeModelEfforts("claude-custom", "")).toEqual([]);
    const rows = [{id:"sonnet", name:"Sonnet", efforts:["medium" as const]}];
    expect(claudeModelEfforts("claude-account","sonnet",rows)).toEqual(["medium"]);
    expect(claudeModelEfforts("claude-account","opus",rows)).toEqual([]);
    expect(claudeModelEfforts("claude-account","claude-opus-4-7")).toEqual([]);
  });
  it("sends only offered efforts for the intended model and requires its acknowledgement", async () => {
    const acp = claudeAcpFixture(() => withEffort("sonnet","high"));
    try {
      await selectClaudeNativeEffort(acp.channel,"s",withEffort("sonnet","default"),"sonnet","high");
      await expect(selectClaudeNativeEffort(acp.channel,"s",withEffort("sonnet","default"),"opus","high")).rejects.toThrow();
      await expect(selectClaudeNativeEffort(acp.channel,"s",withEffort("sonnet","default"),"sonnet","max")).rejects.toThrow();
      await expect(selectClaudeNativeEffort(acp.channel,"s",withEffort("sonnet","default"),"sonnet","low")).rejects.toThrow();
      expect(acp.writes.map(row => row.params)).toEqual([
        {sessionId:"s",configId:"effort",value:"high"}, {sessionId:"s",configId:"effort",value:"low"},
      ]);
    } finally {acp.close();}
  });
});

it("keeps legacy automatic screen guides lazy without changing explicit source or authoring evidence",async()=>{
  const {bundledSkillReader}=await import("../src/host/assistant/bundled-skill-reader");
  const {resources}=await import("../src/shared/locale-packs.generated");
  const {assistantScreenPlace}=await import("../src/shared/assistant-screen");
  const ctx={screen:"project-settings",section:"pipelines"} as const;
  const labels=resources.en.translation;
  const badge={kind:"screen",title:labels["assistant.screen"],
    text:assistantScreenPlace(ctx,k=>labels[k])+" · "+labels["assistant.original"]};
  const offered={list:[bundledSkillReader],call:vi.fn()};
  const q={question:"Hello",intent:"project.pipelines.help",attachments:[badge],screenContext:ctx};
  const normal=assistantTransportTurnPolicy({...q,intent:"screen.help"},offered,false).sectionGuide;
  const passive=assistantTransportTurnPolicy(q,offered,false).sectionGuide;
  expect(passive).toBe(normal);
  expect(passive.length).toBeLessThan(512);
  const legacy=assistantTransportTurnPolicy(q,undefined,false).sectionGuide;
  expect(legacy.length).toBeGreaterThan(passive.length);
  for(const altered of [{...q,attachments:[{kind:"screen",title:"My note",text:"My own selection"}]},
    {...q,intent:"project.document.create",attachments:[{kind:"pipeline",title:"Selected",text:"stages: []"}]}])
    expect(assistantTransportTurnPolicy(altered,offered,false).sectionGuide.length).toBeGreaterThan(passive.length);
});

it("never regards an arbitrary skill, alias, path or augmented Skill input as passive Desktop help",async()=>{
  const {isPassiveClaudeSkillInvocation:allowed}=await import("../src/host/assistant/bundled-skill-reader");
  const skill="goga-desktop:goga-ui-project";
  expect(allowed({skill})).toBe(true);expect(allowed({skill,args:""})).toBe(true);
  for(const input of [{skill:"goga-ui-project"}, {skill:"goga-desktop:goga-ui-forged"},
    {skill:"other:goga-ui-project"}, {skill:"goga-desktop:goga-pipeline-create"},
    {skill,args:"unapproved"}, {skill,file_path:"user-skill"}, {file_path:skill},
    {skill:"goga-desktop:../goga-ui-project"},null])
    expect(allowed(input)).toBe(false);
});
