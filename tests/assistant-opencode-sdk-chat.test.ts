import { assistantDesktopInstructions } from "../src/host/assistant/system-prompt";
import { lstat, mkdtemp, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { runInNewContext } from "node:vm";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import ts from "typescript";
import { expect, it, vi } from "vitest";
import { startDirectOpenCodeSDKChat, startOpenCodeSDKChat } from "../src/host/assistant/opencode-sdk-chat";

function checkpoint() {
  const bytes = Buffer.alloc(512);
  bytes.write("SQLite format 3\0"); bytes.writeUInt16BE(512,16);
  bytes[18] = bytes[19] = 1; bytes.writeUInt32BE(1,28);
  return bytes;
}

async function fixture() {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), "goga-sdk-chat-test-")));
  const workspace = path.join(root,"workspace");
  const database = path.join(root,"session.db");
  await mkdir(workspace);
  const source = `
    import { createInterface } from 'node:readline';
    import { existsSync, writeFileSync } from 'node:fs';
    const write = value => console.log(JSON.stringify(value));
    for await (const line of createInterface({input:process.stdin})) {
      const m = JSON.parse(line);
      if (m.type === 'start') {
        if (m.resumeSessionId && !existsSync(process.argv[1])) process.exit(42);
        writeFileSync(process.argv[1] + '.start', JSON.stringify(m), {mode:0o600});
        write({type:'ready', sessionId:m.resumeSessionId || 'ses_example_fixture'});
      } else if (m.type === 'prompt') {
        if (m.content[0].text === 'fixture workspace activity') {
          for (const [callId, argument] of [['grep-1','synthetic-private-setting'],['grep-2','fixture-only'],['grep-3','ordinary query']]) {
            write({type:'workspaceActivity',sessionId:'ses_example_fixture',callId,name:'grep',state:'running',argument});
            write({type:'workspaceActivity',sessionId:'ses_example_fixture',callId,name:'grep',state:'completed'});
          }
          write({type:'complete',stopReason:'end_turn'});
          continue;
        }
        if (m.content[0].text.startsWith('direct ')) {
          const variant = m.content[0].text.slice(7);
          const execute = variant.endsWith('exec');
          const concealed = variant.startsWith('secret-');
          const marker=String.fromCodePoint(0x200D), unsafe='bad'+marker+'path';
          const unicodeDiff='--- first.txt\\n+++ first.txt\\n@@ -1 +1 @@\\n-old\\n+joined'+marker+'emoji';
          const diff=variant==='formatting-edit'?unicodeDiff:variant==='formatting-header'?unicodeDiff.replace('--- first.txt','--- '+unsafe):
            variant==='formatting-after-hunk'?unicodeDiff+'\\n+++ '+unsafe:
            variant==='formatting-malformed'?unicodeDiff.replace('@@ -1 +1 @@','@@ -1,10 +1,10 @@'):undefined;
          write({type:'permission', id:'perm-1', request:{
            sessionId:'ses_example_fixture',
            options:[{optionId:'one',name:'Approve',kind:'allow_once'},{optionId:'no',name:'Reject',kind:'reject_once'}],
            toolCall:{toolCallId:'tool-1',kind:variant.endsWith('read')?'read':execute?'execute':'edit',title:variant.endsWith('read')?'read':'not the preview',rawInput:variant.endsWith('read')?{stock:'inspect',name:'read',args:{path:variant==='external-read'?'/private/external/diagram.png':'file.txt',offset:2}}:execute
              ? {stock:'exec',command:concealed?'echo opaque-key-for-fixture':'echo first\\nmkdir second',workdir:'/different/declared/workdir',...(variant==='long-exec' && {command:'echo ok #'+ 'x'.repeat(132000),timeout:250001,background:false})}
              : {stock:'edit',paths:[variant==='formatting-path'?unsafe:'first.txt','second.txt'],diff:diff??(concealed?'@@ + opaque-key-for-fixture':variant==='unknown'?'\\x1b[1mredacted':'@@ first\\n-old\\n+new')},
            },
          }});
          continue;
        }
        if (m.content[0].text === 'park a question') {
          write({type:'parkedQuestion', sessionId:'ses_example_fixture', question:{
            formId:'frm_example_fixture', toolCallId:'tool-fixture',
            spec:{prompt:'Continue?',mode:'single',allowCustom:true,options:[
              {id:'o1',label:'Yes'},{id:'o2',label:'No'},
            ]},
          }});
          continue;
        }
        write({type:'update',notice:{sessionId:'ses_example_fixture',update:{
          sessionUpdate:'agent_message_chunk',content:{type:'text',text:'streamed local reply'},
        }}});
        write({type:'complete',stopReason:'end_turn'});
      } else if (m.type === 'decision') {
        writeFileSync(process.argv[1] + '.decision', JSON.stringify(m), {mode:0o600});
        write({type:'complete',stopReason:'end_turn'});
      } else if (m.type === 'checkpoint') {
        if (!existsSync(process.argv[1])) writeFileSync(process.argv[1],Buffer.from(process.argv[2],'base64'),{mode:0o600});
        write({type:'checkpointed'});
        process.exit(Number(process.argv[3]));
      }
    }
  `;
  let processFixture: ChildProcessWithoutNullStreams | undefined;
  let exited: Promise<void> | undefined;
  const close=vi.fn(async () => {
    if (processFixture && processFixture.exitCode === null && processFixture.signalCode === null)
      processFixture.kill();
    await exited;
    await rm(root,{recursive:true,force:true});
  });
  const lease = {workspace, database, close, launch:vi.fn(() => {
    const child = spawn(process.execPath,["--input-type=module","-e",source,database,checkpoint().toString("base64"),"0"],
      {stdio:"pipe",env:{},cwd:workspace});
    exited = new Promise(resolve => child.once("close",()=>resolve()));
    return processFixture = child;
  })};
  return {lease, source, input:{model:"fixture",token:"fixture-only",owner: vi.fn(async()=>{})}};
}

async function directFixture() {
  const { lease, input } = await fixture();
  const workspace = await realpath(lease.workspace);
  const { dev, ino } = await lstat(workspace,{bigint:true});
  const directWorkspace = { path:workspace,dev,ino };
  const prepare = vi.fn(async(_signal:AbortSignal, _workspace?:typeof directWorkspace, planShell?:boolean)=>
    planShell ? {...lease,planShell:true as const} : lease);
  return { lease, input:{ ...input,directWorkspace,prepare } };
}

type TextEvent = readonly [kind: "delta" | "ended", ordinal: number, text: string];
type WorkerOutcomeCase = {
  outcome: "succeeded" | "failed" | "interrupted";
  cleanup?: "wait" | "quiet";
  beforeDelivery?: boolean;
  frames: unknown[];
};
async function workerAnswer(events: readonly TextEvent[], limit = 120_000, probe?: WorkerOutcomeCase) {
  // Exercise the shipped collector and prompt boundary; no model, native SDK or profile is needed.
  const worker = await readFile(new URL("../src/native/opencode-sdk-worker.mjs", import.meta.url), "utf8");
  const source = ts.createSourceFile("worker.mjs", worker, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const names = ["prompt", "passiveScreenBytes", "collect", "closeSteers", "notice", "recordAnswerText", "requiredSkill", "applySteeredSkill", "validSkillSelection"];
  const declarations = source.statements.filter(statement =>
    ts.isFunctionDeclaration(statement) && names.includes(statement.name?.text ?? ""));
  const frames: unknown[] = probe?.frames ?? [];
  let deliver!: (id: string) => void;
  const dispatched = new Promise<string>(resolve => { deliver = resolve; });
  const session = {id:"ses_fixture"};
  await runInNewContext(declarations.map(statement => statement.getText(source)).join("\n") +
    '\nprompt({type:"prompt", content:[{type:"text",text:"q"}]})', {
    ready:true, closing:false, turn:undefined, config:{direct:true, ...(probe && {executionOutcomes:true})}, session,
    hasKeys:() => true, strictId:() => true, join:(...key:unknown[]) => JSON.stringify(key),
    bytes:(text:string, budget:number) => Buffer.byteLength(text) <= budget, textLimit:limit, Buffer,
    invalid:() => Error("invalid worker event"), AbortController, randomUUID:() => "test",
    options:() => ({}), pendingFetch:new Map(), quiet:async () => {if(probe?.cleanup === "quiet") throw Error("post-execution quiet");}, emit:(frame:unknown) => frames.push(frame),
    sdk:{sessions:{prompt:async (args:{id:string;sessionID:string}) => { deliver(args.id); return args; }},
      experimental:{session:{wait:async () => {if(probe?.cleanup === "wait") throw Error("post-execution wait");}}},
      events:{async *subscribe() {
        yield {type:"server.connected"};
        if(probe?.beforeDelivery) {
          yield {type:"session.inbox.delivered",data:{sessionID:session.id,inboxID:"other_input"}};
          yield {type:"session.execution.failed",data:{sessionID:session.id}};
        }
        yield {type:"session.inbox.delivered",data:{sessionID:session.id,inboxID:await dispatched}};
        if(probe?.beforeDelivery) yield {type:"session.execution.failed",data:{sessionID:"ses_other"}};
        for (const [kind, ordinal, text] of events) yield {type:"session.text." + kind, data:{
          sessionID:session.id, assistantMessageID:"msg_one", ordinal, [kind === "delta" ? "delta" : "text"]:text,
        }};
        yield {type:"session.execution."+(probe?.outcome ?? "succeeded"),data:{sessionID:session.id}};
      }}},
  });
  return frames;
}
const chunk = (text:string) => ({type:"update",notice:{sessionId:"ses_fixture",update:{
  sessionUpdate:"agent_message_chunk",content:{type:"text",text},
}}});
const snapshot = (text:string) => ({type:"textSnapshot",sessionId:"ses_fixture",text});
const complete = {type:"complete",stopReason:"end_turn"};

it.each(["wait","quiet"] as const)("reports confirmed foreground success before a late %s failure", async cleanup => {
  const frames: unknown[] = [];
  await expect(workerAnswer([["ended",0,"Done."]],120_000,{outcome:"succeeded",cleanup,beforeDelivery:true,frames}))
    .rejects.toThrow("post-execution "+cleanup);
  expect(frames).toEqual([chunk("Done."),{type:"executionOutcome",sessionId:"ses_fixture",outcome:"succeeded"}]);
});

it.each(["failed","interrupted"] as const)("preserves SDK %s after text, never as successful completion", async outcome => {
  const frames: unknown[] = [];
  await expect(workerAnswer([["ended",0,"Done."]],120_000,{outcome,frames})).rejects.toThrow("invalid worker event");
  expect(frames).toEqual([chunk("Done."),{type:"executionOutcome",sessionId:"ses_fixture",outcome}]);
});

it("streams normal SDK deltas, appending only a missing suffix at the authoritative end", async () => {
  expect(await workerAnswer([["delta",0,"a"],["delta",0,"b"],["ended",0,"abc"],["ended",1,"d"]]))
    .toEqual([chunk("a"),chunk("b"),chunk("c"),chunk("d"),complete]);
});

it("reconciles an authoritative SDK correction once without losing other interleaved text", async () => {
  expect(await workerAnswer([["delta",0,"old"],["delta",1," b"],["delta",0,"!"],["delta",1," c"],
    ["ended",0,"new"],["ended",1," b c"],["ended",2,"."]]))
    .toEqual([chunk("old"),chunk(" b"),chunk("!"),chunk(" c"),snapshot("new b c"),chunk("."),complete]);
});

it("admits shorter, empty and UTF-8 corrections under the visible answer byte limit", async () => {
  expect(await workerAnswer([["delta",0,"🟠"],["delta",1,"!"],["ended",0,"🟢"],["ended",1,""]],5))
    .toEqual([chunk("🟠"),chunk("!"),snapshot("🟢!"),snapshot("🟢"),complete]);
  await expect(workerAnswer([["delta",0,"x"],["delta",1,"!!"],["ended",0,"🟢"]],5))
    .rejects.toThrow("invalid worker event");
});

it("retains only the file name of an external Read in OpenCode's Plan activity", async () => {
  const worker = await readFile(new URL("../src/native/opencode-sdk-worker.mjs",import.meta.url),"utf8");
  const source = ts.createSourceFile("worker.mjs",worker,ts.ScriptTarget.Latest,false,ts.ScriptKind.JS);
  const decl=source.statements.find(node=>ts.isFunctionDeclaration(node) && node.name?.text==="workspaceToolArgument")!;
  const project=runInNewContext(decl.getText(source)+";workspaceToolArgument",{path,workspace:"/fixture/topic"});
  expect(project("read",{path:"/tmp/private/diagram.png"})).toBe("…/diagram.png");
  expect(project("read",{path:"/fixture/topic/diagram.png"})).toBe("diagram.png");
  for(const target of ["../other","/tmp/.git/private","skill://namespace/id"])
    expect(project("read",{path:target})).toBeUndefined();
});

async function emittedDirectInstructions(flags: { direct?: boolean; connectionInstructions?: string; questions?: boolean; plan?: boolean;
  planShell?: boolean; auto?: boolean; applicationDiagnostics?: boolean }) {
  // Run the real worker context hook in Node without loading Bun/OpenCode or a
  // model. Extract whole declarations, not prompt substrings or line ranges.
  const worker = await readFile(new URL("../src/native/opencode-sdk-worker.mjs", import.meta.url), "utf8");
  const source = ts.createSourceFile("opencode-sdk-worker.mjs", worker, ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
  const names = ["directInteractionInstructions", "omitRetiredInstructions", "interactionPolicy", "requiredSkill", "applySteeredSkill"];
  const declarations = source.statements.filter(statement => ts.isFunctionDeclaration(statement) &&
    names.includes(statement.name?.text ?? ""));
  expect(declarations).toHaveLength(names.length);
  return await runInNewContext(`${declarations.map(statement => statement.getText(source)).join("\n")}
    (async () => {
      const request = { system: [], messages: [] };
      const dispose = await interactionPolicy(options).setup({session: {
        hook(event, callback) {
          if (event === 'context') callback(request);
          return { dispose() {} };
        },
      }});
      dispose();
      return request.system.map(part => part.text).join('\\n\\n');
    })()`, {
    turn:undefined, options: { direct: true, ...flags },
    provider: "goga", SystemPart: { make: (text: string) => ({text}) },
  }) as string;
}

it.each([true,false])("appends connection preferences after the original SDK system policy (direct=%s)", async direct => {
  const base = await emittedDirectInstructions({direct,questions:true,plan:true});
  const extra = "Additional instructions for this connection:\nKeep examples short.\nPreserve this line.";
  expect(base).toContain("Plan");
  expect(await emittedDirectInstructions({direct,questions:true,plan:true,connectionInstructions:extra}))
    .toBe(base + "\n\n" + extra);
});

it.each([
  ["With approval", {}], ["Auto", {auto:true}], ["Plan", {plan:true,planShell:true}],
] as const)("keeps the common question instructions and no failure-specific policy (%s)", async (_mode, flags) => {
  const policy = await emittedDirectInstructions({ ...flags, questions:true });
  expect(policy).toContain("Do not add the assistant or model as a co-author");
  expect(policy).toMatch(/question/i);
  expect(policy).not.toContain("Desktop.RepairPlan");
  expect(policy).not.toContain("read_desktop_diagnostics");
});

it.each([
  ["Autonomous", {}], ["application", {applicationDiagnostics:true,plan:true}],
] as const)("does not propose interactive decisions in %s mode", async (_mode, flags) => {
  const policy = await emittedDirectInstructions(flags);
  expect(policy).toContain("Do not ask the user questions");
});

it.each([false, true])("installs Goga's shared system context for Codex (custom=%s) without granting tools", async custom => {
  const { lease, input } = await directFixture();
  const extra = "Test-only connection preference.";
  const worker = await startDirectOpenCodeSDKChat({
    ...input, systemPrompt:extra, applicationDiagnostics:true, plan:true,
    ...(custom && {provider:{kind:"codex",custom:true,endpoint:"https://custom.example/v1"}}),
  }, new AbortController().signal);
  try {
    const frame = JSON.parse(await readFile(lease.database + ".start","utf8"));
    const system = await emittedDirectInstructions(frame);
    expect(system).toContain("This chat is not associated with a project or topic.");
    for (const shared of ["# Goga Desktop assistant", "Keep four concepts distinct", "A screen label is context",
      "For a simple greeting, greet the user briefly"]) expect(system.split(shared)).toHaveLength(2);
    expect(system.endsWith("Additional instructions for this connection:\n" + extra)).toBe(true);
    expect(system).not.toContain("Available tools for this turn:");
  } finally { await worker.close(); await lease.close(); }
});

it.each([false, true])("sends project shell values only on the private stock-worker channel (Plan=%s)", async plan => {
  const { lease, input } = await directFixture();
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  const projectShell = {env:{GD_GOGA_BIN:path.join(lease.workspace,"bin","goga"), TEST_SECRET:"synthetic-secret"},
    secrets:["synthetic-secret"]};
  try {
    worker=await startDirectOpenCodeSDKChat({...input,systemPrompt:"prefer concise replies",...(plan && {plan:true as const}),projectShell},new AbortController().signal);
    if (plan) expect(input.prepare).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal),input.directWorkspace,true);
    else expect(input.prepare).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal),input.directWorkspace);
    expect(lease.launch).toHaveBeenCalledExactlyOnceWith(undefined);
    const start = JSON.parse(await readFile(lease.database + ".start","utf8"));
    expect(start.shell).toBe(true);
    expect(start.planShell).toBe(plan ? true : undefined);
    expect(start.projectShell).toEqual(projectShell);
    expect(start.connectionInstructions).toBe(assistantDesktopInstructions + "\n\nAdditional instructions for this connection:\nprefer concise replies");
  } finally { await worker?.close(); await lease.close(); }
});

it("hides account and project secrets from workspace activity without losing the tool rows", async () => {
  const { lease, input } = await directFixture();
  const projectShell = { env:{ EXAMPLE:"synthetic-private-setting" }, secrets:["synthetic-private-setting"] };
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  try {
    worker = await startDirectOpenCodeSDKChat({...input, projectShell}, new AbortController().signal);
    const workspaceActivity = vi.fn();
    await worker.session.prompt([{type:"text",text:"fixture workspace activity"}],{workspaceActivity});
    expect(workspaceActivity.mock.calls.flat()).toEqual([
      {callId:"grep-1",name:"grep",state:"running"}, {callId:"grep-1",name:"grep",state:"completed"},
      {callId:"grep-2",name:"grep",state:"running"}, {callId:"grep-2",name:"grep",state:"completed"},
      {callId:"grep-3",name:"grep",state:"running",argument:"ordinary query"}, {callId:"grep-3",name:"grep",state:"completed"},
    ]);
  } finally { await worker?.close(); await lease.close(); }
});

it.each(["exec", "edit"] as const)("does not present a stock %s approval containing a declared value", async variant => {
  const { lease, input } = await directFixture();
  const secret = "opaque-key-for-fixture";
  const projectShell = { env: { EXAMPLE: secret }, secrets: [secret] };
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  try {
    worker = await startDirectOpenCodeSDKChat({ ...input, projectShell }, new AbortController().signal);
    const approve = vi.fn(async (request: RequestPermissionRequest, signal: AbortSignal) => {
      const review = await worker!.qualifyPermission(request);
      return review?.prepare(signal);
    });
    await worker.session.prompt([{ type: "text", text: "direct secret-" + variant }], { approve });
    expect(approve).toHaveBeenCalledOnce();
    expect(JSON.parse(await readFile(lease.database + ".decision", "utf8")))
      .toMatchObject({ allow: false, reason: "unavailable" });
  } finally { await worker?.close(); await lease.close(); }
});

it("starts the stock worker in the authorized directory without a projection or shell carrier", async () => {
  const { lease,input } = await directFixture();
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  try {
    const alreadySaved = path.join(lease.workspace,"first.txt");
    await writeFile(alreadySaved,"untouched");
    worker=await startDirectOpenCodeSDKChat(input,new AbortController().signal);
    expect(input.prepare).toHaveBeenCalledExactlyOnceWith(expect.any(AbortSignal),input.directWorkspace);
    expect(lease.launch).toHaveBeenCalledExactlyOnceWith(undefined);
    expect(JSON.parse(await readFile(lease.database + ".start","utf8"))).toEqual({
      type:"start",model:"fixture",executionOutcomes:true,shell:true,exa:false,web:false,direct:true,
      connectionInstructions:assistantDesktopInstructions,
    });
    await expect(readFile(alreadySaved,"utf8")).resolves.toBe("untouched");
  } finally { await worker?.close(); await lease.close(); }
});

it("uses installed registry associations for context without adding them to the worker tool protocol", async () => {
  const { lease,input } = await directFixture();
  const reference = { id: "goga-pipeline-yaml", when: "Explain YAML", description: "YAML reference",
    dependencies: [], content: "fixture guide", sha256: "a".repeat(64) };
  const creation = { ...reference, id: "goga-pipeline-create", sha256: "b".repeat(64) };
  const skills = [
    { ...reference, relatedSources: ["pipeline-catalog", "pipeline-file"] as const },
    { ...creation, relatedSources: ["pipeline-catalog"] as const },
  ];
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  try {
    worker = await startDirectOpenCodeSDKChat({
      ...input,
      prepare: async () => ({ ...lease, skills }),
    }, new AbortController().signal);
    expect(worker.relatedSkillIds?.("pipeline-catalog")).toEqual([reference.id, creation.id]);
    expect(worker.relatedSkillIds?.("pipeline-file")).toEqual([reference.id]);
    const request = JSON.parse(await readFile(lease.database + ".start", "utf8"));
    expect(request.skills).toEqual([reference, creation]);
  } finally { await worker?.close(); await lease.close(); }
});

it("rejects mixed inputs, unavailable workspace identity and an unrelated prepared folder before launch", async () => {
  const { lease,input } = await directFixture();
  try {
    const active = new AbortController().signal;
    const projectedFile = {relative:"first.txt",baseText:"never staged",prepare:async()=>undefined};
    await expect(startDirectOpenCodeSDKChat({...input,projectedFile}, active)).rejects.toMatchObject({issue:{kind:"workspace"}});
    await expect(startDirectOpenCodeSDKChat({...input,directWorkspace:{...input.directWorkspace,ino:0n}},active))
      .rejects.toMatchObject({issue:{kind:"workspace"}});
    expect(input.prepare).not.toHaveBeenCalled();
    const another = await realpath(path.dirname(lease.workspace));
    input.prepare.mockResolvedValueOnce({...lease,workspace:another});
    await expect(startDirectOpenCodeSDKChat(input,active)).rejects.toMatchObject({issue:{kind:"workspace"}});
    expect(lease.launch).not.toHaveBeenCalled();
  } finally { await lease.close(); }
});

it("does not restore a session database into the direct working directory", async () => {
  const { lease,input } = await directFixture();
  try {
    const database = path.join(input.directWorkspace.path,"private-session.db");
    input.prepare.mockResolvedValueOnce({...lease,database,close:vi.fn(async()=>{})});
    await expect(startDirectOpenCodeSDKChat({...input,
      nativeState:{sessionId:"ses_example_fixture",bytes:checkpoint()},
    },new AbortController().signal)).rejects.toMatchObject({issue:{kind:"workspace"}});
    await expect(lstat(database)).rejects.toMatchObject({code:"ENOENT"});
    expect(lease.launch).not.toHaveBeenCalled();
  } finally { await lease.close(); }
});

it.each([
  {text:"external-read", decision:{label:"read",detail:'read\n{"path":"/private/external/diagram.png","offset":2}',activityArgument:"…/diagram.png"}},
  {text:"read", decision:{label:"read",detail:'read\n{"path":"file.txt","offset":2}'}},
  {text:"edit", decision:{label:"stock_edit",detail:'["first.txt","second.txt"]\n\n@@ first\n-old\n+new',mutates:true}},
  {text:"formatting-edit", decision:{label:"stock_edit",detail:'["first.txt","second.txt"]\n\n--- first.txt\n+++ first.txt\n@@ -1 +1 @@\n-old\n+joined\\u{200D}emoji',mutates:true}},
  {text:"long-exec",decision:{label:"stock_exec",detail:'Working directory: "/different/declared/workdir"\nShell options: {"timeout":250001,"background":false}\n\necho ok #'+'x'.repeat(132000),mutates:true}},
  {text:"exec", decision:{label:"stock_exec",detail:'Working directory: "/different/declared/workdir"\n\necho first\nmkdir second',mutates:true}},
])("forwards exact stock $text consent to the worker without applying it again", async ({text,decision}) => {
  const { lease,input } = await directFixture();
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  const file = path.join(lease.workspace,"first.txt");
  try {
    await writeFile(file,"old");
    const active = new AbortController().signal;
    worker=await startDirectOpenCodeSDKChat(input,active);
    const approve = vi.fn(async (request: RequestPermissionRequest, signal: AbortSignal) => {
      const qualification = await worker?.qualifyPermission(request);
      if(text==="formatting-edit"){
        const raw=request.toolCall.rawInput as {diff:string};
        expect(raw.diff).toContain("+joined\u200Demoji");
      }
      expect(qualification).toMatchObject(decision);
      expect(qualification).not.toHaveProperty("local");
      expect(qualification).not.toHaveProperty("path");
      return qualification?.prepare(signal);
    });
    await expect(worker.session.prompt([{type:"text",text:"direct " + text}],{approve})).resolves.toMatchObject({stopReason:"end_turn"});
    expect(approve).toHaveBeenCalledTimes(1);
    expect(JSON.parse(await readFile(lease.database + ".decision","utf8"))).toEqual({type:"decision",id:"perm-1",allow:true});
    await expect(readFile(file,"utf8")).resolves.toBe("old");
  } finally { await worker?.close(); await lease.close(); }
});

it.each([{plan:true,text:"edit"},{plan:true,text:"formatting-edit"},{plan:false,text:"unknown"},
  {plan:false,text:"formatting-path"},{plan:false,text:"formatting-header"},{plan:false,text:"formatting-after-hunk"},{plan:false,text:"formatting-malformed"},
])("keeps Plan non-mutating and rejects unsafe previews ($text)", async ({plan,text})=>{
  const { lease,input } = await directFixture();
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  try {
    worker=await startDirectOpenCodeSDKChat({...input,...(plan && {plan:true})},new AbortController().signal);
    expect(JSON.parse(await readFile(lease.database + ".start","utf8"))).toMatchObject({shell:true,direct:true});
    const qualify=vi.fn(async (request: RequestPermissionRequest,signal: AbortSignal) =>
      (await worker?.qualifyPermission(request))?.prepare(signal));
    await worker.session.prompt([{type:"text",text:"direct " + text}],{approve:qualify});
    expect(qualify).toHaveResolvedTimes(1);
    expect(JSON.parse(await readFile(lease.database + ".decision","utf8"))).toMatchObject({allow:false,reason:"unavailable"});
  } finally { await worker?.close(); await lease.close(); }
});

it("refuses to start a Plan shell when the native launcher cannot attest write protection", async () => {
  const { lease,input } = await directFixture();
  input.prepare.mockResolvedValue(lease);
  try {
    await expect(startDirectOpenCodeSDKChat({...input,plan:true},new AbortController().signal))
      .rejects.toMatchObject({issue:{kind:"workspace"}});
    expect(lease.launch).not.toHaveBeenCalled();
  } finally { await lease.close(); }
});

it("qualifies stock Bash in attested Plan using the unchanged stock approval handshake", async () => {
  const { lease,input } = await directFixture();
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  try {
    worker=await startDirectOpenCodeSDKChat({...input,plan:true},new AbortController().signal);
    await worker.session.prompt([{type:"text",text:"direct exec"}], {
      async approve(request,signal) {
        const qualified=await worker!.qualifyPermission(request);
        expect(qualified).toMatchObject({label:"stock_plan_exec",local:true});
        expect(qualified).not.toHaveProperty("mutates");
        return qualified!.prepare(signal);
      },
    });
    expect(JSON.parse(await readFile(lease.database+".decision","utf8"))).toMatchObject({allow:true});
  } finally { await worker?.close(); await lease.close(); }
});

it("does not forward approval after the authorized working directory is replaced", async () => {
  const { lease,input } = await directFixture();
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  try {
    worker=await startDirectOpenCodeSDKChat(input,new AbortController().signal);
    await expect(worker.session.prompt([{type:"text",text:"direct edit"}],{
      async approve(request, signal) {
        const qualification = await worker!.qualifyPermission(request);
        expect(qualification).toBeDefined();
        const approval = await qualification!.prepare(signal);
        await rename(input.directWorkspace.path,input.directWorkspace.path + ".old");
        await mkdir(input.directWorkspace.path);
        return approval;
      },
    })).rejects.toMatchObject({issue:{kind:"workspace"}});
    expect(JSON.parse(await readFile(lease.database + ".decision","utf8"))).toMatchObject({allow:false});
  } finally { await worker?.close(); await lease.close(); }
});

it("never transforms a direct working-directory request into a projected turn", async () => {
  const setup = vi.fn(async () => { throw Error("projection entered"); });
  await expect(startOpenCodeSDKChat({
    model: "fixture", token: "fixture-only", owner: async () => {},
    directWorkspace: { path: "/fixture/project", dev: 1n, ino: 1n },
    prepare: setup,
  }, new AbortController().signal)).rejects.toMatchObject({ issue: { kind: "workspace" } });
  expect(setup).not.toHaveBeenCalled();
});

it("projects only the chosen file, restores the same id and waits for clean checkpoint exit", async () => {
  const {lease,input}=await fixture();
  let worker: Awaited<ReturnType<typeof startOpenCodeSDKChat>> | undefined;
  try {
    worker=await startOpenCodeSDKChat({...input,prepare:async()=>lease,
      nativeState:{sessionId:"ses_example_fixture",bytes:checkpoint()},
      projectedFile:{relative:".goga/pipelines/example.yml",baseText:"selected-only",prepare:async()=>undefined},
    },new AbortController().signal);
    expect(await readFile(path.join(lease.workspace,".goga/pipelines/example.yml"),"utf8")).toBe("selected-only");
    expect(worker.session.sessionId).toBe("ses_example_fixture");
    const frame = JSON.parse(await readFile(lease.database + ".start","utf8"));
    expect(frame.connectionInstructions).toBe(assistantDesktopInstructions);
    const update=vi.fn();
    await expect(worker.session.prompt([{type:"text",text:"new request"}],{update})).resolves.toMatchObject({stopReason:"end_turn"});
    expect(update).toHaveBeenCalledTimes(1);
    await expect(worker.captureNativeState(new AbortController().signal)).resolves.toEqual(checkpoint());
  } finally { await worker?.close(); await lease.close(); }
});

it("discards a child checkpoint when the process exits unsuccessfully", async () => {
  const {lease,source,input}=await fixture();
  lease.launch.mockImplementation(() => spawn(process.execPath,
    ["--input-type=module","-e",source,lease.database,checkpoint().toString("base64"),"7"],{stdio:"pipe",env:{}}));
  let worker: Awaited<ReturnType<typeof startOpenCodeSDKChat>> | undefined;
  try {
    worker=await startOpenCodeSDKChat({...input,prepare:async()=>lease},new AbortController().signal);
    await worker.session.prompt([{type:"text",text:"ask"}]);
    await expect(worker.captureNativeState(new AbortController().signal)).rejects.toMatchObject({issue:{kind:"checkpoint"}});
  } finally { await worker?.close(); await lease.close(); }
});

it("restores and recaptures a native SQLite image larger than the former host-only budget", async () => {
  const {lease,input}=await directFixture();
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  try {
    const prepared=path.join(path.dirname(lease.database),"saved.db");
    const db=new DatabaseSync(prepared);
    try { db.exec("CREATE TABLE part(data BLOB); INSERT INTO part VALUES(zeroblob(7340032))"); }
    finally { db.close(); }
    const bytes=await readFile(prepared);
    worker=await startDirectOpenCodeSDKChat({...input,nativeState:{sessionId:"ses_example_fixture",bytes}},new AbortController().signal);
    expect((await readFile(lease.database)).equals(bytes)).toBe(true);
    await expect(worker.session.prompt([{type:"text",text:"continue"}])).resolves.toMatchObject({stopReason:"end_turn"});
    expect((await worker.captureNativeState(new AbortController().signal)).equals(bytes)).toBe(true);
  } finally { await worker?.close(); await lease.close(); }
});

it("does not launch for a mismatched native profile", async () => {
  const {lease,input}=await fixture();
  try {
    await expect(startOpenCodeSDKChat({...input,prepare:async()=>lease,
      nativeState:{sessionId:"not-a-session",bytes:Buffer.from("invalid")},
    },new AbortController().signal)).rejects.toMatchObject({issue:{kind:"checkpoint"}});
    expect(lease.launch).not.toHaveBeenCalled();
  } finally { await lease.close(); }
});


it("passes only enabled Plan and question capabilities to the native SDK start", async () => {
  const {lease,input}=await fixture();
  const pipeline = {qualify:vi.fn(async()=>undefined)};
  let worker: Awaited<ReturnType<typeof startOpenCodeSDKChat>> | undefined;
  try {
    worker=await startOpenCodeSDKChat({...input,prepare:async()=>lease,
      plan:true,questions:true,pipelineInfo:pipeline,
    },new AbortController().signal);
    expect(JSON.parse(await readFile(lease.database + ".start","utf8"))).toEqual({
      type:"start",model:"fixture",executionOutcomes:true,shell:false,exa:false,web:false,plan:true,questions:true,
      connectionInstructions:assistantDesktopInstructions,
    });
    await worker.session.prompt([{type:"text",text:"plan"}]);
    expect(pipeline.qualify).not.toHaveBeenCalled();
  } finally { await worker?.close(); await lease.close(); }
});

it.each([
  ["With approval", {questions:true}, {questions:true}],
  ["Auto", {auto:true,questions:true}, {auto:true,questions:true}],
  ["Plan", {plan:true,questions:true}, {plan:true,planShell:true,questions:true}],
  ["With approval + Autonomous", {}, {}],
  ["Auto + Autonomous", {auto:true}, {auto:true}],
  ["Plan + Autonomous", {plan:true}, {plan:true,planShell:true}],
] as const)("keeps the selected %s mode and ordinary web tools for a focused workspace error", async (_mode, flags, expected) => {
  const { lease, input } = await directFixture();
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  try {
    worker = await startDirectOpenCodeSDKChat({
      ...input,
      exa: vi.fn<typeof fetch>(),
      web: vi.fn(async () => ({body:Buffer.from("fixture"),contentType:"text/plain"})),
      ...flags,
    }, new AbortController().signal);
    const start = JSON.parse(await readFile(lease.database + ".start", "utf8"));
    expect(start).toEqual({
      type: "start", model: "fixture", direct: true, executionOutcomes: true,
      connectionInstructions:assistantDesktopInstructions,
      shell: true, exa: true, web: true,
      ...expected,
    });
  } finally { await worker?.close(); await lease.close(); }
});

it("uses a normal attachment-only application chat without a journal tool or workspace permissions", async () => {
  const { lease, input } = await directFixture();
  let worker: Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>> | undefined;
  try {
    const diagnostics = { read: vi.fn(async () => "{}") };
    for (const flags of [
      {},
      {plan:true,auto:true},
      {plan:true,questions:true},
    ] as const)
      await expect(startDirectOpenCodeSDKChat({ ...input, applicationDiagnostics:true, ...flags },
        new AbortController().signal)).rejects.toThrow();
    const staleInput = { ...input, applicationDiagnostics:true as const, plan:true as const, diagnostics };
    await expect(startDirectOpenCodeSDKChat(staleInput,new AbortController().signal)).rejects.toThrow();
    expect(input.prepare).not.toHaveBeenCalled();
    worker=await startDirectOpenCodeSDKChat({
      ...input, applicationDiagnostics:true, plan:true,
    }, new AbortController().signal);
    expect(JSON.parse(await readFile(lease.database + ".start","utf8"))).toEqual({
      type:"start",model:"fixture",executionOutcomes:true,direct:true,applicationDiagnostics:true,
      connectionInstructions:assistantDesktopInstructions,
      shell:false,exa:false,web:false,plan:true,
    });
    await expect(worker.session.prompt([
      {type:"text",text:"Attached Desktop error: application startup failed"},
      {type:"text",text:"Explain the failure. Do not repeat the operation."},
    ])).resolves.toEqual({stopReason:"end_turn"});
  } finally { await worker?.close(); await lease.close(); }
});

it("rejects every retired diagnostics launch option before preparing a native worker", async () => {
  const { lease,input } = await directFixture();
  try {
    const diagnostics = { read: vi.fn(async () => "{}") };
    for (const flags of [
      {diagnostics},
      {diagnosticContext:true},
      {diagnosticFocus:true},
      {diagnosticRepair:true},
    ] as const)
      await expect(startDirectOpenCodeSDKChat({ ...input, ...flags },
        new AbortController().signal)).rejects.toThrow();
    expect(input.prepare).not.toHaveBeenCalled();
  } finally { await lease.close(); }
});

it("passes the selected model's bounded context window in the private SDK start frame", async () => {
  const { lease, input } = await fixture();
  let worker: Awaited<ReturnType<typeof startOpenCodeSDKChat>> | undefined;
  try {
    worker = await startOpenCodeSDKChat({
      ...input, prepare: async () => lease, contextWindowTokens: 128_000,
    }, new AbortController().signal);
    expect(JSON.parse(await readFile(lease.database + ".start", "utf8"))).toEqual({
      type: "start", model: "fixture", executionOutcomes:true, shell: false, exa: false, web: false, contextWindowTokens: 128_000,
      connectionInstructions:assistantDesktopInstructions,
    });
  } finally { await worker?.close(); await lease.close(); }
});


it("returns a typed stock question and commits its clean worker checkpoint before closing", async () => {
  const {lease,input}=await fixture();
  let worker: Awaited<ReturnType<typeof startOpenCodeSDKChat>> | undefined;
  try {
    worker=await startOpenCodeSDKChat({...input,prepare:async()=>lease,questions:true},new AbortController().signal);
    await expect(worker.session.prompt([{type:"text",text:"park a question"}])).resolves.toEqual({
      stopReason:"end_turn", question:{formId:"frm_example_fixture", toolCallId:"tool-fixture",spec:{
        prompt:"Continue?",mode:"single",allowCustom:true,options:[{id:"o1",label:"Yes"},{id:"o2",label:"No"}],
      }},
    });
    await expect(worker.captureNativeState(new AbortController().signal)).resolves.toEqual(checkpoint());
  } finally { await worker?.close(); await lease.close(); }
});

it("sends only verified installed screen guides into the Home worker, never an external or unknown UI-prefixed skill",async()=>{
  const {lease,input}=await directFixture();
  const skill=(id:string)=>({id,when:"fixture",description:"fixture",dependencies:[],content:id,sha256:"a".repeat(64)});
  const skills=["goga-pipeline-yaml","goga-ui-home","goga-ui-not-shipped","goga-ui-settings-general"].map(skill);
  let worker:Awaited<ReturnType<typeof startDirectOpenCodeSDKChat>>|undefined;
  try {
    worker=await startDirectOpenCodeSDKChat({...input,applicationDiagnostics:true,plan:true,
      prepare:async()=>({...lease,skills}),
      externalSkills:[{name:"user-example",folderName:"folder",skillName:"skill",path:"fixture/skill/SKILL.md",read:vi.fn()}],
    },new AbortController().signal);
    const start=JSON.parse(await readFile(lease.database+".start","utf8"));
    expect(start.skills?.map((s:{id:string})=>s.id)).toEqual(["goga-ui-home","goga-ui-settings-general"]);
    expect(start.skills.every((s:{screenHelp?:true})=>s.screenHelp===true)).toBe(true);
    expect(start).toMatchObject({shell:false,web:false,exa:false,plan:true});
    expect(start).not.toHaveProperty("externalSkills");
  }finally{await worker?.close();await lease.close();}
});

it("handles an uninstalled screen hint without inventing a guide or issuing a tool call",async()=>{
  const policy=await emittedDirectInstructions({applicationDiagnostics:true,plan:true});
  expect(policy).toContain("a hinted guide is not in the current skill catalogue");
});

it("keeps worker registry quotas and digest checks separate; only marked package help skips ordinary approval",async()=>{
  const {createHash}=await import("node:crypto");
  const worker=await readFile(new URL("../src/native/opencode-sdk-worker.mjs",import.meta.url),"utf8");
  const ast=ts.createSourceFile("worker.mjs",worker,ts.ScriptTarget.Latest,false,ts.ScriptKind.JS);
  const names=["bytes","hasKeys","object","bundledSkillId","routingLine","trustedBundledSkills","toolConfig"];
  const selected=ast.statements.filter(s=>ts.isVariableStatement(s)
    ? s.declarationList.declarations.every(d=>names.includes(d.name.getText(ast)))
    : ts.isFunctionDeclaration(s)&&names.includes(s.name?.text??""));
  const {validate,rules}=runInNewContext(selected.map(s=>s.getText(ast)).join("\n")+
    "\n({validate:trustedBundledSkills,rules:toolConfig})",{Buffer,createHash,provider:"goga"});
  const rows=(n:number,ui:boolean,bytes:number)=>Array.from({length:n},(_,i)=>{
    const content="x".repeat(bytes);
    return {id:(ui?"goga-ui-fixture-":"fixture-")+i,description:"Fixture",when:"test",dependencies:[],content,
      sha256:createHash("sha256").update(content).digest("hex"),...(ui&&{screenHelp:true})};
  });
  expect(validate([...rows(16,false,8192),...rows(32,true,32768)])).toBe(true);
  for(const bad of [rows(17,false,1), rows(33,true,1), rows(16,false,8193), rows(32,true,32769),rows(1,true,65537),
    [{...rows(1,true,1)[0],sha256:"0".repeat(64)}],[{...rows(1,false,1)[0],screenHelp:true}]]) expect(validate(bad)).toBe(false);
  const skills=[...rows(1,false,1),...rows(1,true,1)], externalSkills=[{id:"user-fixture",description:"fixture"}];
  const permissions=rules({direct:true,skills,externalSkills,model:"fixture"}).permissions;
  expect(permissions.filter((r:{action:string})=>r.action==="skill")).toEqual([
    {action:"skill",resource:"*",effect:"deny"},
    {action:"skill",resource:skills[0].id,effect:"ask"},
    {action:"skill",resource:skills[1].id,effect:"allow"},
    {action:"skill",resource:"user-fixture",effect:"ask"},
  ]);
});
