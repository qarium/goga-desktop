import assert from "node:assert/strict";
import {readFile} from "node:fs/promises";
import test from "node:test";
import {runInNewContext} from "node:vm";
import ts from "typescript";

// Run the shipped worker's prompt and collector, with only the SDK, transport
// and clock-independent quiescence probes replaced. No tool can execute here.
const file = new URL("../../src/native/opencode-sdk-worker.mjs", import.meta.url);
const source = ts.createSourceFile(file.pathname, await readFile(file,"utf8"), ts.ScriptTarget.Latest, false, ts.ScriptKind.JS);
const functions = source.statements.filter(node=>ts.isFunctionDeclaration(node) && !["quiet","emit","observeShellJob"].includes(node.name?.text))
  .map(node => node.getText(source)).join("\n");
const sessionID = "ses_owner";
const msg = (id,content) => ({id,type:"assistant",content});
const part = (id,name,status,extras={}) => ({id,name,type:"tool",executed:false,
  state:{status,input:{},content:[{type:"text",text:"DO NOT COPY A READ RESULT"}],...extras}});

async function simulate({calls,history,leftover=false,missing,stopDuringProbe=false,traceEvents=false}) {
  const frames = [], lookedUp = [];
  let resolveInput, contextTurn, answer, quiet = false, retired = false;
  const dispatched = new Promise(resolve => {resolveInput=resolve;});
  const pendingFetch = new Map();
  const sdk = {
    sessions:{
      async prompt(prompt) { resolveInput(prompt.id); return prompt; },
      interrupt:async()=>({interrupted:false}),
      message:{async get({sessionID:id,messageID},{signal}) {
        assert.equal(id,sessionID);
        assert.equal(quiet,true,"only reconcile after the SDK is quiescent");
        lookedUp.push(messageID);
        return history(messageID,signal,()=>answer({type:"cancel"}));
      }},
    },
    events:{async *subscribe() {
      const event = (type,data) => ({type,data:{sessionID,...data}});
      yield {type:"server.connected"};
      yield event("session.tool.input.started",{assistantMessageID:"msg_prior",id:"old",name:"read"});
      yield event("session.inbox.delivered",{inboxID:await dispatched});
      for(const [assistantMessageID,id,name,live] of calls) {
        yield event("session.tool.input.started",{assistantMessageID,id,name});
        yield event("session.tool.called",{assistantMessageID,id,executed:false,input:{path:"one.md"}});
        if(live) yield event("session.tool.success",{assistantMessageID,id,executed:false});
      }
      yield event("session.execution.succeeded",{});
    }},
    experimental:{session:{wait:async () => {}}},
  };
  await runInNewContext(functions+'\nbindTurn(()=>turn,dispatch);prompt(request)',{
    request:{type:"prompt",content:[{type:"text",text:"q"}],...(missing && {toolHistoryRecovery:true})},
    session:{id:sessionID},sdk,config:{direct:true,plan:true,executionOutcomes:true,...(traceEvents && {traceEvents:true})},failed:false,
    turn:undefined,ready:true,closing:false,AbortController,AbortSignal,lifetime:new AbortController(),
    guarded:f=>f(),Buffer,setTimeout,clearTimeout,randomUUID:()=>"id",
    hasKeys:()=>true,object:v=>v!=null && typeof v==="object",strictId:()=>true,
    bytes:(s,n)=>Buffer.byteLength(s)<=n,textLimit:120_000,options:signal=>({signal}),
    invalid:()=>Error("invalid worker event"),join:(...a)=>JSON.stringify(a),
    workspaceToolNames:new Set(["read","glob","grep"]),pendingFetch,emit:row=>{
      if(row.type==="reconcileTools") queueMicrotask(()=>answer(stopDuringProbe ? {type:"cancel"}
        : {type:"reconcileTools",sessionId:sessionID,callIds:missing}));
      frames.push(row);
    },
    workspace:"/fixture",path:await import("node:path"), quiet:async () => {
      quiet=true;
      if(leftover) pendingFetch.set("summary",{active:contextTurn(),model:true,
        stop(){retired=true; pendingFetch.delete("summary");}});
    },bindTurn:(t,d)=>{contextTurn=t; answer=d;},
  });
  return {frames:JSON.parse(JSON.stringify(frames)),lookedUp,retired};
}

test("one history read per observed assistant message, no receipt from sibling calls, duplicates, or provider tools",async () => {
  const calls=[
    ["m1","done","read"],["m1","errored","glob"],["m1","ambiguous","read"],["m1","provider","read"],
    ["m2","wrong","read"],["m3","no_message","read"],["m4","already_live","read",true],
  ];
  const {frames,lookedUp}=await simulate({calls,history(id) {
    if(id==="m1") return msg(id,[part("wrong","read","completed"),part("done","read","completed"),
      part("errored","glob","error",{error:{message:"SECRET ERROR"}}),
      part("ambiguous","read","completed"),part("ambiguous","read","error"),
      {...part("provider","read","completed"),executed:true}]);
    if(id==="m2") return msg("m1",[part("wrong","read","completed")]);
    throw Error("SECRET HISTORY FAILURE");
  }});
  assert.deepEqual(lookedUp,["m1","m2","m3"]);
  const receipts=frames.filter(f=>f.type==="workspaceActivity" && f.state!=="running");
  assert.deepEqual(receipts.map(f=>[f.callId,f.state]),[["already_live","completed"],["done","completed"],["errored","failed"]]);
  for(const f of receipts) assert.deepEqual(Object.keys(f).sort(),["type","sessionId","callId","name","state"].sort());
  assert.equal(JSON.stringify(frames).includes("SECRET"),false);
  assert.deepEqual(frames.at(-1),{type:"complete",stopReason:"end_turn"});
});

test("a failed history read leaves the call unconfirmed without keeping an unrelated summary request alive",async () => {
  const {frames,retired}=await simulate({calls:[["msg","unknown","read"]],leftover:true,history(){throw Error("unavailable");}});
  assert.equal(retired,true);
  assert.deepEqual(frames.filter(f=>f.type==="workspaceActivity").map(f=>f.state),["running"]);
  assert.deepEqual(frames.at(-1),{type:"complete",stopReason:"end_turn"});
});

test("re-reads only the live terminal missing downstream, using this turn's exact native message",async () => {
  const {frames,lookedUp}=await simulate({calls:[["m1","lost","read",true],["m2","kept","read",true]],
    missing:["lost","not_in_this_turn"],history(id){return msg(id,[part("lost","read","error")]);}});
  assert.deepEqual(lookedUp,["m1"]);
  assert.deepEqual(frames.filter(f=>f.type==="workspaceActivity" && f.state!=="running")
    .map(f=>[f.callId,f.state]),[["lost","completed"],["kept","completed"],["lost","failed"]]);
});

test("Stop aborts the pending history read, never an execution retry or a success receipt",async () => {
  let abortedDuringRead=false;
  const {frames}=await simulate({calls:[["m","x","read"]],history(_id,signal,stop){
    stop(); abortedDuringRead=signal.aborted;
    return msg("m",[part("x","read","completed")]);
  }});
  assert.equal(abortedDuringRead,true);
  assert.deepEqual(frames.at(-1),{type:"complete",stopReason:"cancelled"});
  assert.deepEqual(frames.filter(f=>f.type==="workspaceActivity").map(f=>f.state),["running"]);
});

test("Stop retires the negotiated journal probe even when the host never sends its list", {timeout:1_000},async () => {
  const {frames,lookedUp}=await simulate({calls:[["m","x","read",true]],missing:[],stopDuringProbe:true,
    history(){throw Error("no history read on Stop");}});
  assert.deepEqual(lookedUp,[]);
  assert.equal(frames.some(f=>f.type==="reconcileTools"),true);
  assert.deepEqual(frames.at(-1),{type:"complete",stopReason:"cancelled"});
});

test("a reused provider call ID in another model step cannot settle the first visible call",async () => {
  const {frames,lookedUp}=await simulate({calls:[["first","reused","read"],["next","reused","read",true]],
    missing:["reused"],history(id){return msg(id,[part("reused","read",id==="first"?"error":"completed")]);}});
  assert.deepEqual(lookedUp,["first"]);
  assert.deepEqual(frames.filter(f=>f.type==="workspaceActivity").map(f=>f.state),["running","failed"]);
});

test("terminal shell receipts require the exact exit; background dispatch attaches an observer, not an exit",async () => {
  const activeTools=new Map(), frames=[],jobs=[],messageID="m_shell";
  const call=(id,activated=true)=>activeTools.set(JSON.stringify([messageID,id]),{name:"shell",reviewed:true,activated});
  for(const id of ["ok","nonzero","noexit","bg","unfinished","wrong_name","rejected"]) call(id,id!=="rejected");
  const row=(id,status,metadata)=>part(id,"shell",status,{metadata,
    content:[{type:"text",text:"bounded shell output"},{type:"file",uri:"SECRET ATTACHMENT",mime:"text/plain"}]});
  const m=msg(messageID,[row("ok","completed",{exit:0}),row("nonzero","completed",{exit:23}),
    row("bg","completed",{status:"running",shellID:"sh_abcdefgh"}),row("noexit","completed",{}),
    row("unfinished","running",{exit:0}),part("wrong_name","read","completed",{metadata:{exit:0}}),
    row("rejected","completed",{exit:0})]);
  const turn={activeTools,abort:new AbortController()};
  await runInNewContext(functions+"\nreconcileTools(turn)",{turn,session:{id:sessionID},
    sdk:{sessions:{message:{async get(){return m;}}}},AbortController,AbortSignal,
    options:signal=>({signal}),workspaceToolNames:new Set(),Buffer,TextDecoder,config:{projectShell:true,direct:true},
    jobID:id=>id==="sh_abcdefgh",emit:row=>frames.push(row),observeShellJob:(id,job)=>jobs.push([id,job])});
  assert.deepEqual(jobs,[["bg","sh_abcdefgh"]]);
  const results=frames.map(row=>row.notice.update);
  assert.deepEqual(results.map(row=>[row.toolCallId,row.status,row.rawOutput.metadata.exit,row.rawOutput.output]),
    [["ok","completed",0,"bounded shell output"],["nonzero","failed",23,"bounded shell output"]]);
  assert.equal(JSON.stringify(frames).includes("SECRET"),false);
  assert.equal(activeTools.size,4);
});

test("a diagnostic build distinguishes reconciliation causes without emitting inputs or history",async()=>{
  const calls=[["m1","absent","read"],["m1","twins","grep"],["m1","still","glob"],["m1","valid","read"],["m2","compacted","read"]];
  const history=id=>{
    if(id==="m2")throw Error("private error and path in the diagnostic fixture");
    return msg(id,[part("twins","grep","completed"),part("twins","grep","error"),
      part("still","glob","running"),part("valid","read","completed")]);
  };
  const off=await simulate({calls,history});
  assert.equal(off.frames.some(x=>x.type==="traceObservation"),false);
  const on=await simulate({calls,history,traceEvents:true});
  assert.deepEqual(on.frames.filter(x=>x.type!=="traceObservation"),off.frames);
  const rows=on.frames.filter(x=>x.type==="traceObservation");
  assert.equal(rows.filter(x=>x.stage==="requested").length,calls.length);
  assert.deepEqual(rows.filter(x=>x.stage==="history_reconcile").map(x=>[x.callId,x.reason]),[
    ["absent","call_missing"],["twins","call_ambiguous"],["still","nonterminal"],["valid","matched"],["compacted","read_error"],
  ]);
  assert.equal(rows.every(x=>x.sessionId===sessionID && (x.messageId==="m1" || x.messageId==="m2")),true);
  assert.doesNotMatch(JSON.stringify(rows),/private error|DO NOT COPY|one\.md/);
});
