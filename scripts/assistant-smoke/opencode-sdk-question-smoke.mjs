// Opt-in worker smoke: node opencode-sdk-question-smoke.mjs <worker.mjs> <SDK node_modules> [Bun executable]
// Use trusted local build inputs. The parent supplies synthetic model responses;
// there is no Desktop, account, network request, or host checkout in the fixture.
// GOGA_SMOKE_SCENARIO=long-turn exercises the old 100-finished-tool failure.
// GOGA_SMOKE_SCENARIO=indented-update exercises literal YAML patch bytes.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const [workerArg, modulesArg, bunArg, ...extraArgs] = process.argv.slice(2);
if (!workerArg || !modulesArg || extraArgs.length) {
  console.error("Usage: node opencode-sdk-question-smoke.mjs <worker.mjs> <SDK node_modules> [Bun executable]");
  process.exit(2);
}
const [worker, modules] = await Promise.all([realpath(workerArg), realpath(modulesArg)]);
const bun = await realpath(bunArg ?? join(modules, "@oven/bun-darwin-aarch64/bin/bun"));
const { version: sdkVersion } = JSON.parse(await readFile(join(modules, "@opencode/sdk/package.json"), "utf8"));
const model = "gpt-6.1-sol";
const scenario = process.env.GOGA_SMOKE_SCENARIO ?? "pipeline";
const surfaces = {
  pipeline: ["Design a synthetic pipeline DELTA17.", "How should the pipeline collect its input?",
    "The pipeline will read inputs and prepare a summary."],
  "long-turn": ["Review many sample inputs DELTA17.", "How should we review the remaining examples?",
    "The remaining examples can be reviewed in one of two ways."],
  overview: ["Organize this sample document from Overview, DELTA17.", "How should the document group examples?",
    "The document will group examples by topic."],
  terminal: ["Investigate the output from this sample Terminal session, DELTA17.", "How should the output be sorted?",
    "The output can be reviewed using one consistent order."],
  "indented-update": ["Update a synthetic YAML pipeline, DELTA17.", "How should the pipeline use its fixture?",
    "The pipeline keeps the existing surrounding stage configuration."],
};
assert.ok(Object.hasOwn(surfaces, scenario), "Unknown smoke scenario");
const [marker, question, proposal] = surfaces[scenario];
const rejectPatch = scenario === "terminal";
const readRounds = scenario === "long-turn" ? 31 : 1;
const answer = "The synthetic question answer was used.";
const receipt = "SYNTHETIC_PRE_PARK_RECEIPT";
const callId = { read: "smoke_read", batch: "smoke_batch_question", question: "smoke_question", patch: "smoke_patch" };
const withBatch = process.env.GOGA_SMOKE_BATCH_QUESTION === "1";
const tooMany = process.env.GOGA_SMOKE_BATCH_QUESTION === "options";
const correction = withBatch || tooMany;
const questionPrompt = {
  question,header:"Shape",options:[
    {label:"Sequential",description:"One stage at a time"},
    {label:"Parallel",description:"Independent stages"},
  ],
};
const tool = (name, input, wireName=name) => ({
  type: "function_call", id: "fc_" + callId[name], call_id: callId[name],
  name:wireName, arguments: JSON.stringify(input), status: "completed",
});
function reads(round) {
  // 100 settled calls through round 30, then more in response 31. The
  // actual in-flight batch is always small, and none requires a grant.
  if (readRounds === 1 || round === 1) return [tool("read",{path:"input.txt"})];
  const count = round <= 20 ? 3 : round === 30 ? 6 : 4;
  return Array.from({length:count},(_,i)=>{
    const id=`smoke_read_${round}_${i}`;
    return {type:"function_call",id:"fc_"+id,call_id:id,name:"read",
      arguments:JSON.stringify({path:"input.txt"}),status:"completed"};
  });
}

let responseCount = 0;
function modelResponse(output) {
  const items = Array.isArray(output) ? output : [output];
  const finished = [];
  const response = { id: "resp_smoke_" + (++responseCount), object: "response", model, status: "in_progress", output: [] };
  const events = [];
  const event = (type, data) => events.push({ type, sequence_number: events.length, ...data });
  event("response.created", { response });
  for (const [ordinal, content] of items.entries()) {
  output = content;
  if (typeof output === "string") {
    const index = { output_index: ordinal, item_id: "msg_smoke_" + responseCount + "_" + ordinal };
    const partIndex = { ...index, content_index: 0 };
    const part = { type: "output_text", text: output, annotations: [] };
    output = { type: "message", id: index.item_id, role: "assistant", status: "completed", content: [part] };
    event("response.output_item.added", { ...index, item: { ...output, status: "in_progress", content: [] } });
    event("response.content_part.added", { ...partIndex, part: { ...part, text: "" } });
    event("response.output_text.delta", { ...partIndex, delta: part.text });
    event("response.output_text.done", { ...partIndex, text: part.text });
    event("response.content_part.done", { ...partIndex, part });
  } else {
    const index = { output_index: ordinal, item_id: output.id };
    event("response.output_item.added", { ...index, item: { ...output, status: "in_progress", arguments: "" } });
    event("response.function_call_arguments.delta", { ...index, delta: output.arguments });
    event("response.function_call_arguments.done", { ...index, arguments: output.arguments });
  }
  event("response.output_item.done", { output_index: ordinal, item_id: output.id, item: output });
  finished.push(output);
  }
  event("response.completed", { response: { ...response, status: "completed", output: finished,
    usage: { input_tokens: 25, output_tokens: 5, total_tokens: 30 } } });
  return Buffer.from(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""));
}

const root = await mkdtemp(join(await realpath(tmpdir()),"goga-stock-question-worker-"));
const owner = join(root,"owner"), home = join(owner,"home"), workspace = join(owner,"workspace");
const database = join(owner,"state","opencode.db"), entry = join(root,"worker.mjs");
const indented = scenario === "indented-update";
const targetName = indented ? "pipeline.yml" : "target.txt";
const target = join(workspace,targetName);
const oldLine = (indented ? "    " : "") + "approved: false";
const newLine = oldLine.replace("false", "true");
const before = indented ? [
  "stage:", "    input: fixture", "    output: fixture", "    mode: fixture",
  "    first: fixture", "    second: fixture", oldLine, "    next: keep",
].join("\n") + "\n" : oldLine + "\n";
const after = before.replace(oldLine, newLine);
const patchText = ["*** Begin Patch", "*** Update File: " + targetName, "@@",
  "-" + oldLine, "+" + newLine, "*** End Patch"].join("\n");
const settings = { type:"start", model, workspaceTools:true, questions:true, shell:false, exa:false, web:false };
async function drive(resume) {
  const child=spawn(bun,[entry],{cwd:workspace,env:{
    HOME:home,CFFIXED_USER_HOME:home,PATH:"/usr/bin:/bin",
    XDG_CONFIG_HOME:join(home,"config"),XDG_DATA_HOME:join(home,"data"),
    XDG_CACHE_HOME:join(home,"cache"),XDG_STATE_HOME:join(home,"state"),
    GOGA_OPEN_CODE_WORKSPACE:workspace,GOGA_OPEN_CODE_DATABASE:database,
  },stdio:["pipe","pipe","pipe"]});
  const exited=once(child,"close");
  child.stderr.resume();
  child.stdin.on("error",()=>{});
  const deadline=setTimeout(()=>child.kill("SIGKILL"),20_000);
  const send=frame=>child.stdin.write(JSON.stringify(frame)+"\n");
  const linked=resume && "Answer to stock question " + resume.question.formId + ": Parallel";
  const modelInput=resume ? linked : marker;
  let returned, rounds=0, approvals=0, workspaceReads=0, finished=false, text="", sessionId, proof=false;
  const toolResults=[], executionOutcomes=[];
  send({...settings,executionOutcomes:true,...(resume ? {resumeSessionId:resume.sessionId} : {plan:true})});
  try {
    for await(const line of createInterface({input:child.stdout})) {
      const row=JSON.parse(line);
      if(row.type==="ready"){
        sessionId=row.sessionId;
        if(resume) assert.equal(sessionId,resume.sessionId);
        send({type:"prompt",content:[{type:"text",text:modelInput}]});
      } else if(row.type==="fetch"){
        assert.equal(row.url,"https://model.goga.invalid/v1/responses");
        const req=JSON.parse(row.body);
        const names=(req.tools??[]).flatMap(v=>v.tools??[v]).map(v=>v.name);
        const out=id=>req.input?.find(p=>p.type==="function_call_output"&&p.call_id===callId[id])?.output;
        let statement="Fixture title";
        if(names.length&&row.body.includes(modelInput)){
          const policy="Goga Desktop interaction rules:";
          const rules=req.input.filter(p=>p.type==="message" && p.role==="developer")
            .map(p=>JSON.stringify(p.content)).join("\n");
          assert.equal(rules.split(policy).length-1,1,"Every agent round must carry one trusted global interaction policy");
          assert.match(rules,/`question` tool/);
          assert.match(rules,/plain chat/);
          assert.match(rules,/Approve \/ Reject/);
          assert.match(rules,/never grants permission/);
          assert.equal(req.input.some(p=>p.role==="user"&&JSON.stringify(p.content).includes(policy)),false);
          assert.equal(req.input.filter(p=>p.role==="user"&&JSON.stringify(p.content).includes(modelInput)).length,1);
          assert.ok(names.includes("question"));
          assert.equal(names.includes("patch"),!!resume,"Plan must hide the stock writer");
          rounds++;
          if(!resume){
            if(rounds>1 && rounds<=readRounds+1){
              for(const call of reads(rounds-1)) {
                const result=req.input.find(p=>p.type==="function_call_output"&&p.call_id===call.call_id);
                assert.match(JSON.stringify(result?.output),/SYNTHETIC_PRE_PARK_RECEIPT/);
              }
            }
            if(rounds<=readRounds) statement=reads(rounds);
            else if(rounds===readRounds+1) {
              proof=true;
              statement=correction ? tool("batch",{
                questions: withBatch ? [questionPrompt,{...questionPrompt,question:"Should the report include links?"}] :
                  [{...questionPrompt,options:Array.from({length:6},(_,i)=>({label:"Shape "+(i+1),description:"Synthetic option"}))}],
              },"question") : [proposal,tool("question",{questions:[questionPrompt]})];
            } else if (rounds===readRounds+2 && correction) {
              assert.match(JSON.stringify(out("batch")),/Ask one question at a time/);
              statement=[proposal,tool("question",{questions:[questionPrompt]})];
            } else assert.fail("The worker must not infer after the question parks");
          }else{
            assert.ok(row.body.includes(marker) && row.body.includes(question) && out("question")!==undefined);
            assert.match(JSON.stringify(out("read")),/SYNTHETIC_PRE_PARK_RECEIPT/);
            if (correction) assert.match(JSON.stringify(out("batch")),/Ask one question at a time/);
            proof=true;
            if(rounds===1) statement=tool("patch",{patchText});
            else if(rounds===2 && !rejectPatch) {
              assert.ok(out("patch")!==undefined);
              statement=answer;
            } else assert.fail("Unexpected additional request after resume");
          }
        }
        const body=modelResponse(statement);
        send({type:"fetchHead",id:row.id,status:200,contentType:"text/event-stream"});
        send({type:"fetchChunk",id:row.id,base64:body.toString("base64")});
        send({type:"fetchEnd",id:row.id});
      } else if(row.type==="update"){
        const update=row.notice.update;
        if(update.sessionUpdate==="agent_message_chunk") text+=update.content.text;
        if(update.sessionUpdate==="tool_call_update") toolResults.push([update.toolCallId,update.status]);
      } else if(row.type==="workspaceRead"){
        assert.deepEqual(row,{type:"workspaceRead",sessionId});
        workspaceReads++;
      } else if(row.type==="executionOutcome"){
        assert.equal(row.sessionId,sessionId);
        executionOutcomes.push(row.outcome);
      } else if(row.type==="parkedQuestion"){
        assert.deepEqual(executionOutcomes,[],"A parked form does not end the user task");
        assert.ok(!resume);
        assert.equal(row.sessionId,sessionId);
        assert.equal(row.question.toolCallId,callId.question);
        assert.match(row.question.formId,/^frm_/);
        assert.equal(text,proposal);
        assert.deepEqual(row.question.spec,{prompt:question,mode:"single",allowCustom:true,context:proposal,
          options:[{id:"o1",label:"Sequential",description:"One stage at a time"},{id:"o2",label:"Parallel",description:"Independent stages"}]});
        returned=row;
        send({type:"checkpoint"});
      } else if(row.type==="permission"){
        assert.ok(resume);
        assert.equal(++approvals,1);
        const call = row.request.toolCall;
        assert.equal(call.toolCallId,callId.patch);
        assert.deepEqual(call.content, [{type:"diff",path:"/lab/project/"+targetName,oldText:before,newText:after}]);
        assert.deepEqual(call.rawInput, {patchText});
        assert.deepEqual(row.request.options.map(x=>x.name),["Approve","Reject"]);
        assert.equal(await readFile(target,"utf8"),before);
        send({type:"decision",id:row.id,allow:!rejectPatch});
      } else if(row.type==="complete"){
        assert.ok(resume);
        assert.equal(row.stopReason,rejectPatch?"refusal":"end_turn");
        assert.deepEqual(executionOutcomes,rejectPatch?[]:["succeeded"]);
        if(rejectPatch){
          finished=true;
          child.stdin.end();
        }else{
          assert.equal(text,answer);
          send({type:"checkpoint"});
        }
      } else if(row.type==="checkpointed"){
        finished=true;
        child.stdin.end();
      } else if(row.type!=="fetchCancel") {
        assert.fail(`Unexpected worker frame: ${row.type} after model request ${rounds}`);
      }
    }
    assert.deepEqual(await exited,[0,null]);
    assert.equal(rounds,resume?(rejectPatch?1:2):readRounds+1+Number(correction));
    assert.equal(approvals,resume?1:0);
    assert.equal(workspaceReads,resume?0:Array.from({length:readRounds},(_,index)=>reads(index+1).length)
      .reduce((total,count)=>total+count,0));
    assert.ok(proof&&finished);
    if(!rejectPatch) assert.deepEqual(toolResults,resume?[[callId.patch,"completed"]]:[]);
    assert.equal(await readFile(target,"utf8"),resume&&!rejectPatch?after:before);
    return returned;
  } finally {
    clearTimeout(deadline);
    child.kill();
    await exited.catch(()=>{});
  }
}
try {
  await mkdir(owner,{mode:0o700});
  for(const dir of [home,workspace,dirname(database)]) await mkdir(dir,{mode:0o700});
  await writeFile(join(workspace,"input.txt"),receipt+"\n",{mode:0o600});
  await writeFile(target,before,{mode:0o600});
  await copyFile(worker,entry);
  await symlink(modules,join(root,"node_modules"));
  await drive(await drive());
  console.log(`OpenCode SDK ${sdkVersion} (${scenario}): trusted policy, parked question, same-session continuation, ${rejectPatch ? "rejected write" : "confirmed write"}.`);
} finally {
  await rm(root,{recursive:true,force:true});
}
