// Offline Apple Silicon release gate. The Electron process loads production code
// exclusively from this candidate's signed ASAR, not the source checkout.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { createServer as createSocketServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedEnvironment, assertDisposableRoot } from "./packaged-app-smoke.mjs";
import { runSmokeCommand } from "./smoke-command.mjs";

import {nativeBackgroundFixture} from "./native-background-contract-fixture.mjs";
import {startClaudeDemo} from "./claude-demonstration-fixture.mjs";
import {liveSteeringFixture} from "./opencode-live-steering-fixture.mjs";
import {readImageFixture} from "./opencode-read-image-fixture.mjs";
import {openCodeRoutes,signedCandidateIdentity} from "./native-tool-contract-routes.mjs";

const script = fileURLToPath(import.meta.url);
const chatGPTConnection = { id:"fixture", agent:"codex", auth:"chatgpt", chatGPTLinked:true,
  chatGPTAccountId:"synthetic-account", model:"gpt-6.1-sol" };
async function hash(file) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}
function responsesStream(id, final, provisional = final, model=chatGPTConnection.model) {
  const response = {id:"resp_"+id, object:"response", model, status:"in_progress", output:[]};
  const where = {output_index:0, item_id:"msg_"+id}, pos = {...where,content_index:0};
  const part = {type:"output_text",text:final,annotations:[]};
  const item = {type:"message",id:where.item_id,role:"assistant",status:"completed",content:[part]};
  const events = [
    ["response.created",{response}],
    ["response.output_item.added",{...where,item:{...item,status:"in_progress",content:[]}}],
    ["response.content_part.added",{...pos,part:{...part,text:""}}],
    ["response.output_text.delta",{...pos,delta:provisional}],
    ["response.output_text.done",{...pos,text:final}],
    ["response.content_part.done",{...pos,part}],
    ["response.output_item.done",{output_index:0,item}],
    ["response.completed",{response:{...response,status:"completed",output:[item],
      usage:{input_tokens:10,output_tokens:3,total_tokens:13}}}],
  ];
  return events.map(([type,fields],i)=>"event: "+type+"\ndata: "+
    JSON.stringify({type,sequence_number:i,...fields})+"\n\n").join("");
}
const argsFor = action => action.args ?? (action.tool === "read" ? {path:action.path} : action.tool === "patch" ? {patchText:action.patchText} : {command:action.command,timeout:action.timeout??10_000});
function nativeCallStream(id, action, model=chatGPTConnection.model) {
  const callId=action.id;
  const item = {type:"function_call",id:"fc_"+callId,call_id:"call_"+callId,
    name:action.tool ?? "shell",status:"completed",arguments:JSON.stringify(argsFor(action))};
  const response={id:"resp_"+id,object:"response",model,status:"in_progress",output:[]};
  const where={output_index:0,item_id:item.id};
  return [
    ["response.created",{response}],
    ["response.output_item.added",{...where,item:{...item,status:"in_progress",arguments:""}}],
    ["response.function_call_arguments.delta",{...where,delta:item.arguments}],
    ["response.function_call_arguments.done",{...where,arguments:item.arguments}],
    ["response.output_item.done",{...where,item}],
    ["response.completed",{response:{...response,status:"completed",output:[item],
      usage:{input_tokens:10,output_tokens:3,total_tokens:13}}}],
  ].map(([type,fields],i)=>"event: "+type+"\ndata: "+JSON.stringify({type,sequence_number:i,...fields})+"\n\n").join("");
}
// Emulate only the provider's public model protocol. Everything from the
// mounted host interface to OpenCode's native Bash process is production code.
function chatCompletionStream(id, model, {text, action}) {
  const call = action && {index:0,id:"call_"+action.id,type:"function",
    function:{name:action.tool ?? "shell",arguments:JSON.stringify(argsFor(action))}};
  const frames = [
    {delta:{role:"assistant",...(call ? {tool_calls:[call]} : {content:text})},finish_reason:null},
    {delta:{},finish_reason:call ? "tool_calls" : "stop"},
  ];
  return frames.map(choice=>"data: "+JSON.stringify({id:"chatcmpl-"+id,object:"chat.completion.chunk",
    created:1000,model,choices:[{index:0,...choice}]})+"\n\n").join("")+"data: [DONE]\n\n";
}
async function awaitDecision(api,chat,prior,signal,label="stock_exec") {
  const deadline=Date.now()+25_000;
  do {
    if (signal.aborted) throw signal.reason;
    const found=(await api.permissions(chat.handle,chat.generation)).filter(item=>!prior.has(item.id));
    if (found.length) {assert.equal(found.length,1);assert.equal(found[0].label,label);return found[0];}
    await delay(40);
  } while(Date.now()<deadline);
  throw Error(label+" did not offer a new approval");
}
async function verify(root, app, provider, background) {
  const chatgpt=provider === "chatgpt", local=provider.endsWith("-local"), custom=provider==="codex-custom";
  const agent=chatgpt ? "codex" : provider.split("-")[0], completions=agent!=="codex";
  const backendPath=completions ? "/v1/chat/completions" : "/v1/responses";
  const resources = path.join(app,"Contents","Resources"), executable = path.join(app,"Contents","MacOS","Goga Desktop");
  assert.equal(await realpath(process.execPath),executable);
  assert.equal(process.env.ELECTRON_RUN_AS_NODE,"1");
  assert.equal(process.cwd(),root);
  assert.match(path.basename(root),/^goga-opencode-packaged-contract-[a-zA-Z0-9]{6}$/);
  const privateDir = await lstat(root);
  assert.ok(privateDir.isDirectory() && (privateDir.mode & 0o077) === 0 &&
    privateDir.uid === process.getuid() && await realpath(root) === root);
  const home = path.join(root,"app-home"), topic = path.join(root,"topic");
  assert.equal(process.env.HOME,home); assert.equal(process.env.TMPDIR,path.join(root,"app-tmp"));
  await mkdir(topic,{mode:0o700});
  // Short path stays below Darwin's AF_UNIX limit even under a long TMPDIR.
  const socketDir=await mkdtemp(path.join(await realpath("/tmp"),"goga-oc-socket-"));
  const socketPath=path.join(socketDir,"s"), visits=[], tokens={docker:randomUUID(),pipeline:randomUUID(),ordinary:randomUUID()};
  const startsFile=path.join(topic,"fixture-invocations"), makeTrace=path.join(topic,"make-invocations");
  const makeCommand="make check", makeReplies=[];
  const makeCounts=async()=>{
    const trace=(await readFile(makeTrace,"utf8")).split("\n").filter(Boolean);
    const count=trace.filter(tag=>tag==="make").length;
    assert.deepEqual(trace,Array.from({length:count},()=>["make","recipe"]).flat(),"A real make invocation did not reach exactly one recipe");
    return {starts:count,connections:visits.filter(tag=>tag==="make").length};
  };
  const tokenFor=c=>{
    if(c.key!=="make") return tokens[c.key];
    const nonce=makeReplies[c.id==="autoMake"?1:0];
    assert.ok(nonce,"make did not receive a fresh daemon result");
    return nonce;
  };
  const patchFile="reviewed-change.html", patchLine="<!doctype html><main>reviewed👩\u200D💻-"+randomUUID()+
    "</main>\n<!-- "+"fixture ".repeat(3600)+"-->";
  const addFile=(file,body)=>["*** Begin Patch","*** Add File: "+file,...body.split("\n").map(line=>"+"+line),"*** End Patch"].join("\n");
  const patchText=addFile(patchFile,patchLine);
  const autoEdits=[{id:"autoUnicodePatch",file:"auto-review.html",body:patchLine},
    {id:"autoLargePatch",file:"auto-large.html",body:"<!doctype html><!-- "+"fixture ".repeat(6400)+"-->"}];
  const issuedAutoEdits=[];
  const issuedReviewedEdits=[];
  const readName="private-test-notes.txt", readMarker="file-secret-marker-"+randomUUID();
  const images=background?undefined:await readImageFixture(topic);
  const toolChecks=[
    ["glob",{pattern:"private-test-notes.*"},readName],
    ["grep",{pattern:"file-secret-marker",include:"*.txt"},readMarker],
    ["skill",{id:"goga-pipeline-yaml"},"Goga Desktop skill revision:"],
    ["websearch",{query:"no private data; fixture search"},undefined],
    ["webfetch",{url:"https://example.org/public-fixture",format:"markdown"},undefined],
  ].flatMap(([tool,args,success])=>(success?[false,true]:[false]).map(allow=>({
    tool,args,success,allow,id:tool+(allow?"Yes":"No")
  })));
  const questions = ["Which fixture step can be skipped?", "Which fixture option should be used?"]
    .map((prompt,i) => ({tool:"question",id:"inspectionQuestion"+i,args:{questions:[{
      header:"Choice",question:prompt,options:[
        {label:"First option",description:"First fixture choice."},
        {label:"Second option",description:"Second fixture choice."},
      ]}]}}));
  const workspaceChecks = toolChecks.filter(c=>!c.tool.startsWith("web"));
  const webChecks = toolChecks.filter(c=>c.tool.startsWith("web"));
  const inspectionOrder = [...workspaceChecks, ...questions, ...webChecks].map(c=>c.id);
  const issuedInspection = [];
  const starts=async()=> (await readFile(startsFile,"utf8")).split("\n").filter(Boolean);
  const secret="fixture-secret-"+randomUUID();
  const jobs=background?nativeBackgroundFixture(topic,{secret}):undefined,jobTrace=[];
  const daemon=createSocketServer(peer=>{
    peer.setEncoding("utf8"); let input="";
    peer.on("data",chunk=>{
      input+=chunk;
      if (!input.endsWith("\n")) return;
      const action=input.trim(); visits.push(action);
      const nonce=action==="make"?randomUUID():tokens[action];
      if(action==="make") makeReplies.push(nonce);
      peer.end((nonce ?? "unexpected")+"\n"+(action==="ordinary" ? "界".repeat(750) : ""));
    });
  });
  const commands=[
    ["docker","docker version",0],
    ["pipeline","goga pipeline postmortems:agenda --info",0],
    ["make",makeCommand,0],
    ["ordinary",'printf "ordinary\\n" >> "$FIXTURE_STARTS"; printf "ordinary\\n" | /usr/bin/nc -U "$FIXTURE_SOCKET" && printf "%s\\n" "$FIXTURE_SECRET" >&2; exit 23',23],
  ];
  const cases=commands.flatMap(([key,body,exit])=>{
    const command=key==="ordinary" ? "# reviewed long input ".repeat(1200)+"\n"+body+" # fixture-end-of-command" : body;
    return [false,true].map(allow=>({command,allow,key,exit,...(key==="make"&&{args:{command}}),timeout:key==="ordinary"?250001:10000,id:key+(allow?"Yes":"No")}));
  });
  const autoCases=[
    {key:"docker",id:"autoDocker",command:"docker version"},
    {key:"pipeline",id:"autoPipeline",command:`"$GD_GOGA_BIN" pipeline 'postmortems:agenda' --info | /usr/bin/grep -v '^$'`},
    {key:"make",id:"autoMake",command:makeCommand,args:{command:makeCommand}},
  ];
  const projectBin=path.join(root,"fixture project bin"), goga=path.join(projectBin,"goga");
  const {dev,ino} = await lstat(topic,{bigint:true});
  const launches = [];
  let nativeTools, sdkSeal;
  const realSpawn = childProcess.spawn;
  // Observe the actual native child. Never inject a program, flag, or argument.
  childProcess.spawn = function(file,args,...rest) {
    const target = file === "/usr/bin/sandbox-exec" ? args[args.indexOf("-p")+2] : file;
    const id = target && path.basename(target)==="bun" ? statSync(target,{bigint:true}) : undefined;
    const child = realSpawn.call(this,file,args,...rest);
    if (id) launches.push({path:target,dev:id.dev,ino:id.ino,pid:child.pid});
    return child;
  };
  syncBuiltinESMExports();
  const steering=liveSteeringFixture(topic), primary="synthetic-primary";
  const requests = [], prompts = ["first-"+randomUUID(),"second-"+randomUUID()];
  const answers = ["Fixture answer "+randomUUID(),"Verified final wording "+randomUUID()];
  const provisional = "Provisional stream text "+randomUUID();
  const owner = "synthetic-owner", token = "disposable-"+provider+"-"+randomUUID();
  const crypto = { seal:s=>Buffer.from(s).toString("base64"), open:s=>Buffer.from(s,"base64").toString() };
  const originalFetch = globalThis.fetch;
  let live, demo, backend, connection, seq=0, turn=0, backendError;
  try {
    await new Promise((resolve,reject)=>{daemon.once("error",reject);daemon.listen(socketPath,resolve);});
    await mkdir(projectBin,{mode:0o700});
    await writeFile(startsFile,"",{mode:0o600,flag:"wx"});
    await writeFile(path.join(topic,readName),readMarker+"\n",{mode:0o600,flag:"wx"});
    await writeFile(makeTrace,"",{mode:0o600,flag:"wx"});
    // GNU make records entry while parsing and executing its actual recipe.
    // Only the child docker can contact the socket; neither its name nor the
    // socket path or response is encoded in the model's tool arguments.
    await writeFile(path.join(topic,"Makefile"),[
      'invocation := $(shell echo make >> "$(FIXTURE_MAKE_TRACE)")',
      ".PHONY: check", "check:", '\t@echo recipe >> "$$FIXTURE_MAKE_TRACE"',
      '\t@GOGA_FIXTURE_ORIGIN=make docker version', "",
    ].join("\n"),{mode:0o600,flag:"wx"});
    await writeFile(path.join(projectBin,"docker"),["#!/bin/sh","set -eu",'test "$#" -eq 1 && test "$1" = version || exit 97','printf "%s\\n" "${GOGA_FIXTURE_ORIGIN:-docker}" >> "$FIXTURE_STARTS"','printf "%s\\n" "${GOGA_FIXTURE_ORIGIN:-docker}" | /usr/bin/nc -U "$FIXTURE_SOCKET"',''].join("\n"),{mode:0o700});
    await writeFile(goga,["#!/bin/sh","set -eu", 'printf "pipeline\\n" >> "$FIXTURE_STARTS"', 'test -z "${OPENAI_API_KEY:-}${QWEN_API_KEY:-}${CHATGPT_ACCESS_TOKEN:-}" || exit 98', 'test "$#" -eq 3 && test "$1" = pipeline && test "$2" = postmortems:agenda && test "$3" = --info || exit 97',
      'printf "pipeline\\n" | /usr/bin/nc -U "$FIXTURE_SOCKET"', 'printf "%s\\n" "$FIXTURE_SECRET"', ""].join("\n"),{mode:0o700});
    const require = createRequire(import.meta.url);
    const host = require(path.join(resources,"app.asar","dist-electron","opencode-contract-host.cjs"));
    const runtime = host.bundledOpenCodeSDK(true,resources);
    assert.ok(runtime?.type==="sdk" && runtime.direct===true,"The packaged app does not enable native direct ChatGPT");
    assert.equal(runtime.manifestSha256,await hash(path.join(resources,"assistant-runtimes",host.openCodeSDKPin.resource,"integrity.json")),
      "The bundled SDK does not match the compile-time seal");
    const bun = path.join(resources,"assistant-runtimes",host.openCodeSDKPin.resource,host.openCodeSDKPin.bunPath);
    const bunHash = await hash(bun); sdkSeal=runtime.manifestSha256;
    backend = createServer(async (req,res)=>{
      try {
        assert.equal(req.method,"POST"); assert.equal(req.url,backendPath);
        assert.equal(req.headers.authorization,"Bearer "+token,"Connection must use only its configured backend credential");
        let body = "";
        for await (const chunk of req) { body+=chunk; assert.ok(body.length<12*1024*1024); }
        assert.ok(!body.includes(token) && !body.includes(secret),"Credentials or a project secret reached model input");
        images?.checkModelRequest(body);
        const payload=JSON.parse(body);
        assert.equal(payload.model,connection.model);
        const input=completions ? payload.messages : payload.input;
        assert.ok(Array.isArray(input));
        const names = completions ? payload.tools?.map(t=>t.function?.name)
          : chatgpt ? input.find(i=>i.type==="additional_tools")?.tools?.map(t=>t.name)
          : payload.tools?.map(t=>t.name);
        const foreground=Boolean(names?.length);
        if (foreground) {
          assert.ok(names.includes("shell") && names.every(n=>typeof n==="string"),"Missing OpenCode's stock Shell");
          const catalog=[...new Set(names)].sort();
          if(nativeTools) assert.deepEqual(catalog,nativeTools); else nativeTools=catalog;
        }
        let replyText="Fixture title", action, draft=replyText;
        // A real small-context model receives stock OpenCode checkpoint prompts.
        // Honor that lifecycle in the model stub too, without replaying a tool
        // or claiming progress the model has not actually received.
        const last=input.at(-1);
        const requestText=last?.role==="user"?JSON.stringify(last.content):"";
        const checkpointPrefix="Fixture shell receipt sequence: ";
        const compact=requestText.includes("You MUST summarize the conversation above into a structured summary") ||
          requestText.includes("Update the existing checkpoint in the conversation above into one consolidated summary");
        const observedPatch=id=>"Fixture witnessed file result "+id+".";
        // The pinned worker can compact between large native tool calls. Carry
        // only receipts present in model input, never the fixture's issued list.
        const completedPatches=["patchNo","patchYes",...autoEdits.map(e=>e.id)].filter(id=>
          input.some(i=>(completions ? i.role==="tool" && i.tool_call_id : i.type==="function_call_output" && i.call_id)==="call_"+id) ||
          body.includes(observedPatch(id)));
        if (turn===10 && foreground) {
          const next=await steering.model(input,completions); action=next.action;draft=replyText=next.text??"";
        } else if (jobs && foreground) {
          const ids=input.filter(i=>completions ? i.role==="tool" : i.type==="function_call_output")
            .map(i=>String(completions?i.tool_call_id:i.call_id).replace(/^call_/,""));
          const proof=input.filter(i=>completions?i.role==="tool":i.type==="function_call_output").at(-1);
          const result=JSON.stringify((completions?proof?.content:proof?.output)??"");
          jobTrace.push([ids,result.replaceAll(token,"[masked]").replaceAll(secret,"[masked]").slice(0,300)]);
          const step=jobs.next(ids);
          if(step)action={tool:"shell",id:step.id,args:{command:step.command,background:true}};
          draft=replyText=jobs.follow?"Chat is free.":"Background fixture received.";
        } else if (foreground && compact) {
          const receipts=input.filter(i=>completions?i.role==="tool":i.type==="function_call_output")
            .map(i=>completions?i.tool_call_id:i.call_id).filter(id=>cases.some(c=>"call_"+c.id===id));
          for(const id of receipts){
            const c=cases.find(c=>"call_"+c.id===id);
            const proof=input.find(i=>(completions?i.tool_call_id:i.call_id)===id && (completions?i.role==="tool":i.type==="function_call_output"));
            if(c.allow)assert.ok(JSON.stringify(proof).includes(tokenFor(c)),"A checkpoint lost the real shell result for "+id);
          }
          draft=replyText=["## Objective","- Exercise reviewed native tools.","## Requirements","- One decision per action.",
            "## Decisions","- Do not repeat completed actions.","## Work State","### Completed","- "+checkpointPrefix+receipts.join(","),
            ...completedPatches.map(id=>"- "+observedPatch(id)),"### Active","- Finish the current request.","### Blocked","- (none)","## Next Move","1. Continue from the last receipt.",
            "## Relevant Files","- (none)","## Important Context","- Preserve the pending native conversation."].join("\n");
        } else if (foreground && (turn===7 || turn===8)) {
          const next=await images.upstream({input,completions,turn});action=next.action;draft=replyText=next.text;
        } else if (foreground && turn===9) {
          const ids=completedPatches.filter(id=>autoEdits.some(e=>e.id===id));
          assert.deepEqual(ids,autoEdits.slice(0,ids.length).map(e=>e.id));
          const step=autoEdits[ids.length];
          if(step) {
            assert.ok(!issuedAutoEdits.includes(step.id),"Auto edit was reissued");
            issuedAutoEdits.push(step.id);action={tool:"patch",id:step.id,patchText:addFile(step.file,step.body)};
          }
          draft=replyText="Auto file changes complete.";
        } else if (foreground && turn===2) {
          const outputs=input.filter(i=> (completions ? i.role==="tool" : i.type==="function_call_output") &&
            cases.some(c=>(completions ? i.tool_call_id : i.call_id)==="call_"+c.id));
          assert.ok(outputs.length <= cases.length);
          for (const [index,result] of outputs.entries()) {
            const c=cases[index]; assert.equal(completions ? result.tool_call_id : result.call_id,"call_"+c.id);
            if(c.allow) assert.ok(JSON.stringify(completions ? result.content : result.output).includes(tokenFor(c)),"Model never received output for "+c.id);
          }
          const completeCheckpoint=body.includes(checkpointPrefix+cases.map(c=>"call_"+c.id).join(","));
          action=completeCheckpoint?undefined:cases[outputs.length]; draft=replyText="Stock shell checks complete.";
        } else if (foreground && turn===6) {
          const results=input.filter(i=>(completions ? i.role==="tool" : i.type==="function_call_output") &&
            autoCases.some(a=>(completions ? i.tool_call_id : i.call_id)==="call_"+a.id));
          assert.ok(results.length<=autoCases.length,"Repeated Auto shell");
          for(const [i,r] of results.entries()) {
            assert.equal(completions?r.tool_call_id:r.call_id,"call_"+autoCases[i].id);
            assert.ok(JSON.stringify(completions?r.content:r.output).includes(tokenFor(autoCases[i])),
              "Missing actual daemon response in Auto: "+autoCases[i].key);
          }
          action=autoCases[results.length]; draft=replyText="Auto shell checks complete.";
        } else if (foreground && turn===3) {
          assert.ok(names.includes("patch"),"Native patch missing from the provider catalog");
          const order=["patchNo","patchYes"];
          const results=completedPatches.filter(id=>order.includes(id));
          assert.deepEqual(results,order.slice(0,results.length));
          const step=order[results.length];
          if(step) {
            assert.ok(!issuedReviewedEdits.includes(step),"Reviewed edit was reissued: "+step);
            issuedReviewedEdits.push(step);action={tool:"patch",id:step,patchText};
          }
          draft=replyText="Reviewed file change complete.";
        } else if(foreground && turn===4) {
          const results=input.filter(i=>(completions ? i.role==="tool" : i.type==="function_call_output") &&
            ["call_readNo","call_readYes"].includes(completions ? i.tool_call_id : i.call_id));
          assert.ok(results.length<=2);
          if (results.length) assert.ok(!JSON.stringify(results[0]).includes(readMarker),"Rejected Read sent file content");
          if (results.length===2) assert.ok(JSON.stringify(results[1]).includes(readMarker),"Approved Read did not send file content");
          else action={tool:"read",id:results.length?"readYes":"readNo",path:readName};
          draft=replyText="Reviewed read complete.";
        } else if(foreground && turn===5) {
          // A stock question parks the request. Desktop supplies the user's decision
          // on continuation in a new user message, not as another approval / tool output.
          const user=input.findLast(i=>i.role==="user");
          const message=typeof user?.content==="string" ? user.content :
            (user?.content??[]).map(part=>part.text??"").join("");
          const answer=message.includes("Answer to the previous OpenCode question ");
          if (answer && message.includes("The user skipped this question. No action was approved.")) {
            action=questions[1];
          } else {
            if(answer) assert.ok(message.includes(": Second option"),"Model did not receive the selected answer");
            const checks=answer?webChecks:workspaceChecks;
            const results=input.filter(i=>(completions ? i.role==="tool" : i.type==="function_call_output") &&
              checks.some(c=>(completions?i.tool_call_id:i.call_id)==="call_"+c.id));
            assert.ok(results.length<=checks.length);
            for(const [i,result] of results.entries()){
              const c=checks[i];assert.equal(completions?result.tool_call_id:result.call_id,"call_"+c.id);
              if(c.success){
                const content=JSON.stringify(completions?result.content:result.output);
                assert.equal(content.includes(c.success),c.allow,"Wrong decision on "+c.id+": "+content.slice(0,180));
              }
            }
            action=checks[results.length]??(answer?undefined:questions[0]);
          }
          if(action) {
            assert.equal(action.id,inspectionOrder[issuedInspection.length],"Repeated or reordered native tool in inspection");
            issuedInspection.push(action.id);
          }
          draft=replyText="Reviewed catalog complete.";
        } else if (foreground) {
          assert.ok(body.includes(prompts[turn]),"Missing current message in provider input");
          if (turn===1) assert.ok(body.includes(prompts[0]) && body.includes(answers[0]),"Native session did not retain the first exchange");
          requests.push(turn); replyText=answers[turn]; draft=turn===1 ? provisional : replyText;
        }
        res.writeHead(200,{"content-type":"text/event-stream"});
        res.end(completions ? chatCompletionStream(++seq,connection.model,{text:replyText,action})
          : action ? nativeCallStream(++seq,action,connection.model) : responsesStream(++seq,replyText,draft,connection.model));
      } catch (err) { backendError=err; res.writeHead(400); res.end(); }
    });
    await new Promise((resolve,reject)=>{backend.once("error",reject);backend.listen(0,"127.0.0.1",resolve);});
    const origin = "http://127.0.0.1:"+backend.address().port;
    const apiBase=custom ? "https://models.example.org/compat/v1" : "https://api.openai.com/v1";
    connection=chatgpt ? chatGPTConnection : {id:provider+"-fixture",name:provider+" fixture",agent,auth:custom?"codex-custom":undefined,
      model:agent+"-fixture",endpoint:local ? origin+"/v1" : apiBase,envKeys:["OPENAI_API_KEY"]};
    // Never allow egress from this disposable smoke. The normal gateway chooses its
    // saved backend; substitute only its final TLS hop with the local scripted model.
    const forward = (url,options)=>{
      const address=new URL(typeof url==="string" || url instanceof URL ? url : url.url);
      if(address.hostname==="127.0.0.1") return originalFetch(url,options);
      assert.equal(address.origin,custom?"https://models.example.org":"https://api.openai.com");
      assert.equal(options?.method,"POST");
      assert.equal(new Headers(options.headers).get("authorization"),"Bearer "+token);
      return originalFetch(origin+backendPath,{method:"POST",headers:{authorization:"Bearer "+token},body:options.body,signal:options.signal});
    };
    globalThis.fetch=forward;
    const legacy = new Proxy({
      listConnections:async()=>[connection],listChatGPTModels:async()=>{
        assert.ok(chatgpt,"Qwen requested ChatGPT models");return [{id:connection.model,contextWindowTokens:128000}];
      },
    },{get:(target,key)=>key in target?target[key]:()=>{throw Error("Unexpected legacy route: "+String(key));}});
    const mount=host.mountDesktopOpenCode ?? host.mountOpenCodeChatGPT; // The old export is an alias, never a provider choice.
    live=mount({ipc:{},window:{},shellURL:"",home,runtime,crypto,legacy,
      account:{accessToken:async()=>{assert.ok(chatgpt,"Qwen requested a ChatGPT account token");return token;},
        list:async()=>{assert.ok(chatgpt,"Qwen enumerated ChatGPT accounts");return [{id:connection.chatGPTAccountId,connected:true,planPermission:true}];}},
      demoAccess:async ref=>{if(ref===primary)return undefined;assert.deepEqual(ref,scope);return demo?.access();},
      providerUpstream:forward, providerCredential:async(profile,signal)=>{
        assert.ok(!chatgpt);assert.equal(profile.id,connection.id);signal.throwIfAborted();return token;
      },
      service:{assistantOwner:async ref=>ref===primary?"steering-owner":owner,assistantWorkingDirectory:async()=>({path:topic,dev,ino}),
        assistantProjectShell:async()=>({env:{PATH:projectBin+":/usr/bin:/bin",GD_GOGA_BIN:goga,FIXTURE_SOCKET:socketPath,FIXTURE_STARTS:startsFile,FIXTURE_MAKE_TRACE:makeTrace,FIXTURE_SECRET:secret},secrets:[secret]})}});
    const api=live.assistant;
    if (!chatgpt) {
      const checked=await api.checkConnection(connection.id);
      assert.equal(checked.available,true,"Qwen adapter check must verify the same native SDK");
      assert.equal(seq,0,"Checking the Qwen runtime sent a model request");
      assert.equal(launches.length,0,"Checking the Qwen runtime launched a session");
    }
    const scope={projectId:"fixture",topic:"demo",year:"2026",branch:"fixture-topic",
      contextId:"ctx-"+"b".repeat(64),revision:randomUUID()};
    let chat=await api.open(scope,connection.id), sessionId;
    assert.equal(chat.backend,"opencode-native-exa","Connection must open the normal native OpenCode chat");
    if(jobs){
      await jobs.run({api,chat,debug:()=>[seq,jobTrace,backendError?.message],send:(c,f)=>api.send(c.handle,c.generation,{question:f?"Reply while both jobs run.":"Review three native background commands.",intent:"screen.help",attachments:[]}),
        reopen:()=>api.open(scope,connection.id),shutdown:()=>live.dispose()});
      return {provider,background:jobs.report,architecture:process.arch};
    }
    const assertTurn=(answer,expected)=>{
      if(backendError) throw backendError;
      assert.equal(answer?.role,"assistant");
      // Safe structural diagnostics if the backend request was rejected before reaching the fixture.
      assert.equal(answer.nativeIssue,undefined,JSON.stringify({provider,turn,seq,requests,issue:answer.nativeIssue,
        ...(turn===3 && {tools:answer.toolActivity?.map(r=>[r.name,r.state]).slice(-4)})}));
      assert.equal(answer.nativeInterruption,undefined);
      assert.equal(answer.text,expected,"Final model answer was not displayed");
    };
    const key=host.openCodeStorageKey(owner,host.openCodePrincipal(connection),connection.id);
    for (turn=0;turn<2;turn++) {
      chat=await api.send(chat.handle,chat.generation,{question:prompts[turn],intent:"screen.help",attachments:[]});
      if (backendError) throw backendError;
      const answer=chat.messages.at(-1);
      assertTurn(answer,answers[turn]);
      // Independent, one-shot reader after each durable send. Holding a second
      // vault across writes correctly detects an external change and refuses it.
      const vault=host.createOpenCodeVault(home,crypto);
      const saved=await vault.load(key);
      sessionId??=saved?.sessionId;
      assert.ok(sessionId && saved.sessionId===sessionId && (await vault.loadNativeProfile(key,sessionId)).length>0,
        "Second request must use the original native session");
      assert.equal(saved.messages.at(-1).text,answers[turn]);
    }
    assert.deepEqual(requests,[0,1],"Expected exactly two foreground requests");
    assert.equal(launches.length,2,"Two different real worker processes are required");
    const [a,b]=launches;
    assert.ok(a.pid && b.pid && a.pid!==b.pid);
    assert.ok(a.path===b.path && a.dev===b.dev && a.ino===b.ino,"The second request must reuse the verified executable");
    assert.equal(await hash(a.path),bunHash,"The executing Bun must be the pinned one in this app");
    // Exercise the same session and real packaged Bash; the fake executable has
    // no Docker dependency. The unpredictable outputs can only come from the test socket.
    const ended=new AbortController(), sent=api.send(chat.handle,chat.generation,{
      question:"Exercise the fixture shell in the current topic.",intent:"screen.help",attachments:[]});
    void sent.then(()=>ended.abort(Error("Turn ended before its approval")),e=>ended.abort(e));
    const prior=new Set(), expectedVisits=[], made=Object.create(null);
    for(const c of cases){
      const item=await awaitDecision(api,chat,prior,ended.signal);
      assert.ok(item.detail.includes(c.command) && item.detail.includes(topic),"Incorrect Bash approval "+c.id);
      if(c.key==="ordinary") assert.ok(item.detail.includes('Shell options: {"timeout":250001}'),"The full approved timeout must be presented");
      assert.deepEqual(await starts(),expectedVisits,"Command entered before approval or after rejection");
      assert.deepEqual(visits,expectedVisits,"Unix service reached before approval or after rejection");
      assert.notEqual(item.automatic,true,"With approval must never silently vote");
      if(c.key==="make"){
        assert.equal(c.command,makeCommand); assert.deepEqual(c.args,{command:makeCommand});
        assert.equal(item.detail.split("\n\n").at(-1),makeCommand);
        const before=await makeCounts();
        assert.deepEqual(before,{starts:0,connections:0},"make or its Docker child started without consent");
        if(c.allow) made.rejected=before; // All previous calls, including the rejected make, have settled.
      }
      prior.add(item.id);
      await api.decide(chat.handle,chat.generation,item.id,c.allow);
      if(c.allow) expectedVisits.push(c.key);
    }
    const done=await sent;
    if(backendError) throw backendError;
    const terminal=done.messages.at(-1);
    if(terminal?.nativeIssue) throw Error("Shell turn did not settle: "+JSON.stringify({provider,phase:terminal.nativeIssue,modelRequests:seq,
      cards:prior.size,starts:await starts(),socketVisits:visits,tools:terminal.toolActivity?.map(row=>({name:row.name,state:row.state,...(row.receipt&&{exit:JSON.parse(row.receipt).exitCode})}))}));
    assertTurn(terminal,"Stock shell checks complete.");
    const actualStarts=await starts();
    assert.deepEqual(actualStarts,["docker","pipeline","make","ordinary"],"Only approved native commands should have run");
    assert.deepEqual(visits,actualStarts,"Command did not reach the fixture service");
    made.approved=await makeCounts(); assert.deepEqual(made.approved,{starts:1,connections:1});
    let reviewCode;
    const verifyTools=message=>{
      assert.ok(!JSON.stringify(message).includes(secret),"Unmasked project secret in Tools");
      const tools=message.toolActivity;
      assert.equal(tools.length,cases.length);
      const receipts=[], rejected=[];
      cases.forEach((c,i)=>{
        const row=tools[i]; assert.equal(row.name,"shell");
        if(!c.allow){
          assert.notEqual(row.state,"completed");
          assert.equal(row.receipt && JSON.parse(row.receipt).exitCode,undefined,"Reject unexpectedly has a process exit code");
          rejected.push(row.id); return;
        }
        const receipt=JSON.parse(row.receipt);
        assert.equal(row.state,c.exit===0?"completed":"failed");
        assert.equal(receipt.exitCode,c.exit);
        assert.ok(receipt.output?.includes(tokenFor(c)),"Missing real Bash output in Tools for "+c.id);
        assert.ok(Buffer.byteLength(receipt.output)<=2048 && !receipt.output.includes("\uFFFD"),"Incomplete or oversized output");
        if(c.key==="make"){
          assert.ok(row.argument?.endsWith("\n\n"+makeCommand),"Tools must show the actual make invocation");
          reviewCode=receipt.exitCode;
        }
        if(c.key==="ordinary") assert.equal(receipt.truncated,true);
        else if (c.key==="pipeline") assert.ok(receipt.output.includes("[redacted]"),"Missing redacted output from the configured executable");
        receipts.push(receipt);
      });
      return {confirmedCommands:actualStarts.length,rejectedCommands:rejected.length,exitCodes:receipts.map(r=>r.exitCode),
        outputInTools:receipts.length===visits.length && receipts.every((r,i)=>r.output.includes(tokenFor(cases.filter(c=>c.allow)[i])))};
    };
    const nativeShell=verifyTools(done.messages.at(-1));
    assert.deepEqual(verifyTools((await host.createOpenCodeVault(home,crypto).load(key)).messages.at(-1)),nativeShell);
    const restored=await api.open(scope,connection.id);
    assert.equal(restored.messages.at(-1)?.text,"Stock shell checks complete.","Reopen lost this topic’s last turn");
    assert.deepEqual(verifyTools(restored.messages.at(-1)),nativeShell);
    assert.deepEqual(await starts(),actualStarts,"Reopen replayed a native command");
    assert.deepEqual(visits,actualStarts,"Reopen repeated the fixture service request");
    // The SDK has a model-family editing policy. Advertising a tool is not
    // enough: verify that the callback is the same real native edit path.
    turn=3;
    const editingEnded=new AbortController(), edit=api.send(restored.handle,restored.generation,{
      question:"Create a reviewed fixture file.",intent:"screen.help",attachments:[]});
    void edit.then(()=>editingEnded.abort(Error("Edit ended before its approval")),err=>editingEnded.abort(err));
    const previousEdits=new Set();
    for (const approve of [false,true]) {
      const decision=await awaitDecision(api,restored,previousEdits,editingEnded.signal,"stock_edit");
      assert.ok(decision.detail.includes(patchFile) && decision.detail.includes(patchLine.split("\n")[0].replace("\u200D","\\u{200D}")) &&
        !decision.detail.includes("\u200D"),"File approval did not safely show the real diff");
      await assert.rejects(lstat(path.join(topic,patchFile)),{code:"ENOENT"},"Patch wrote before approval");
      previousEdits.add(decision.id);
      await api.decide(restored.handle,restored.generation,decision.id,approve);
    }
    const edited=await edit;
    assertTurn(edited.messages.at(-1),"Reviewed file change complete.");
    assert.deepEqual(issuedReviewedEdits,["patchNo","patchYes"]);
    const patchRows=edited.messages.at(-1).toolActivity;
    assert.equal(patchRows.length,2);
    assert.equal(patchRows[0].name,"patch");assert.notEqual(patchRows[0].state,"completed");
    assert.equal(patchRows[1].name,"patch");assert.equal(patchRows[1].state,"completed");
    const applied=await readFile(path.join(topic,patchFile),"utf8");
    assert.equal(applied,patchLine+"\n");
    assert.deepEqual(await starts(),actualStarts,"The file edit replayed a shell command");
    turn=4;
    const reading=api.send(edited.handle,edited.generation,{question:"Read the fixture notes with approval.",intent:"screen.help",attachments:[]});
    const readEnd=new AbortController();
    void reading.then(()=>readEnd.abort(Error("Read finished before decision")),err=>readEnd.abort(err));
    const readIds=new Set();
    for(const allow of [false,true]){
      const card=await awaitDecision(api,edited,readIds,readEnd.signal,"read");
      assert.ok(card.detail.includes(readName)); readIds.add(card.id);
      await api.decide(edited.handle,edited.generation,card.id,allow);
    }
    const readResult=await reading; assertTurn(readResult.messages.at(-1),"Reviewed read complete.");
    const recorded=await api.open(scope,connection.id), reads=recorded.messages.at(-1).toolActivity;
    assert.equal(reads.length,2); assert.equal(reads[0].name,"read"); assert.notEqual(reads[0].state,"completed");
    assert.equal(reads[1].name,"read"); assert.equal(reads[1].state,"completed");
    turn=5;
    const inspectionIds=new Set();
    const questionChecks={skipped:0,answered:0,extraApprovals:0,webApprovals:0};
    let inspection=api.send(recorded.handle,recorded.generation,{
      question:"Review the built-in workspace and interaction tools.",intent:"screen.help",attachments:[]});
    async function reviewTools(checks,flight) {
      const ended=new AbortController();
      void flight.then(chat=>ended.abort(Error("Inspection finished before tool decision: "+JSON.stringify({
        decisions:inspectionIds.size,interaction:chat.interaction?.kind,issue:chat.messages.at(-1)?.nativeIssue,
      }))),e=>ended.abort(e));
      for(const c of checks){
        const card=await awaitDecision(api,recorded,inspectionIds,ended.signal,c.tool);
        assert.ok(typeof card.detail==="string" && card.detail.length>0,"Missing tool input: "+c.id);
        inspectionIds.add(card.id);await api.decide(recorded.handle,recorded.generation,card.id,c.allow);
        if(webChecks.includes(c)) questionChecks.webApprovals++;
      }
    }
    await reviewTools(workspaceChecks,inspection);
    for(const [i,q] of questions.entries()){
      const guard=new AbortController();
      let parked;
      try {
        parked=await Promise.race([inspection,awaitDecision(api,recorded,inspectionIds,guard.signal,"question")
          .then(()=>{throw Error("Question unexpectedly requires tool approval");})]);
      } finally { guard.abort(); }
      const card=parked.interaction,spec=q.args.questions[0];
      assert.equal(card?.kind,"question",JSON.stringify({expected:q.id,issued:issuedInspection,
        issue:parked.messages.at(-1)?.nativeIssue,receipts:parked.messages.at(-1)?.toolActivity?.map(t=>[t.name,t.state])}));
      assert.equal(card.status,"waiting");
      assert.equal(card.question.prompt,spec.question);
      assert.deepEqual(card.question.options.map(o=>o.label),spec.options.map(o=>o.label));
      const pending=await api.permissions(parked.handle,parked.generation);
      questionChecks.extraApprovals+=pending.length;
      assert.deepEqual(pending,[]);
      const reopened=await api.open(scope,connection.id);
      assert.equal(reopened.interaction?.id,card.id);
      const answer=i===0?{action:"decline"}:{action:"accept",optionIds:[card.question.options[1].id]};
      const resolved=await api.resolveInteraction(parked.handle,parked.generation,card.id,{kind:"question",answer});
      const exchange=resolved.messages.flatMap(m=>m.questionExchanges??[]).findLast(e=>e.prompt===spec.question);
      assert.ok(exchange,"Missing question receipt");
      assert.equal(exchange.answer,i===0?undefined:spec.options[1].label);
      questionChecks[i===0?"skipped":"answered"]++;
      inspection=api.continueInteraction(parked.handle,parked.generation,card.id);
    }
    await reviewTools(webChecks,inspection);
    assertTurn((await inspection).messages.at(-1),"Reviewed catalog complete.");
    assert.deepEqual(issuedInspection,inspectionOrder);
    // Auto must not wait for a manual click. No call to decide is made in
    // this turn, including when an unknown command starts a Docker child.
    turn=6;
    const autoDone=await api.send(recorded.handle,recorded.generation,{
      question:"Inspect the fixture daemon and effective stages in Auto.",intent:"screen.help",operationMode:"auto",attachments:[]});
    const autoAnswer=autoDone.messages.at(-1);
    assertTurn(autoAnswer,"Auto shell checks complete.");
    function verifyAuto(message) {
      assert.equal(message.toolActivity?.length,autoCases.length);
      return message.toolActivity.map((row,i)=>{
        assert.equal(row.name,"shell");assert.equal(row.state,"completed");
        assert.ok(row.argument?.includes(topic) && row.argument.endsWith("\n\n"+autoCases[i].command),"Wrong Auto Bash input in Tools");
        const receipt=JSON.parse(row.receipt);
        assert.equal(receipt.exitCode,0); assert.ok(receipt.output?.includes(tokenFor(autoCases[i])),"Auto output absent from Tools");
        assert.ok(!JSON.stringify(row).includes(secret));
        return receipt.exitCode;
      });
    }
    const exitCodes=verifyAuto(autoAnswer);
    const reopenedAuto=await api.open(scope,connection.id);
    assert.deepEqual(verifyAuto(reopenedAuto.messages.at(-1)),exitCodes);
    const autoStarts=(await starts()).slice(actualStarts.length);
    assert.deepEqual(autoStarts,autoCases.map(c=>c.key));
    assert.deepEqual(visits,[...actualStarts,...autoStarts],"Reopen or model replayed Auto commands");
    const afterAuto=await makeCounts();
    assert.deepEqual(afterAuto,{starts:2,connections:2},"Reopening must not replay make or its child");
    assert.equal(new Set(makeReplies).size,2);
    const makeIndex=autoCases.findIndex(step=>step.key==="make");
    const makeCheck={command:makeCommand,review:{rejectStarts:made.rejected.starts,approveStarts:made.approved.starts-made.rejected.starts},
      auto:{manualDecisions:0,starts:afterAuto.starts-made.approved.starts},
      dockerConnections:{reject:made.rejected.connections,approve:made.approved.connections-made.rejected.connections,auto:afterAuto.connections-made.approved.connections},
      exitCodes:[reviewCode,exitCodes[makeIndex]],outputInTools:true};
    const autoShell={manualDecisions:0,starts:autoStarts.filter(key=>key!=="make"),
      exitCodes:exitCodes.filter((_,i)=>i!==makeIndex),outputInTools:true};
    const {readImages,diagramScreenshot}=await images.run({api,chat:reopenedAuto,reopen:()=>api.open(scope,connection.id),assertTurn,
      setTurn:value=>{turn=value;},awaitDecision,
      startDemo:async()=>demo=await startClaudeDemo({root,executable,resourcesPath:resources})});
    turn=9;
    const forEdit=await api.open(scope,connection.id);
    const editsDone=await api.send(forEdit.handle,forEdit.generation,{
      question:"Create the two fixture files in Auto.",intent:"screen.help",operationMode:"auto",attachments:[]});
    const last=editsDone.messages.at(-1);
    assertTurn(last,"Auto file changes complete.");
    assert.deepEqual(issuedAutoEdits,autoEdits.map(e=>e.id));
    assert.deepEqual(last.toolActivity.map(t=>[t.name,t.state]),autoEdits.map(()=>["patch","completed"]));
    for(const e of autoEdits) assert.equal(await readFile(path.join(topic,e.file),"utf8"),e.body+"\n");
    turn=10;
    const openPrimary=()=>api.open(primary,connection.id);
    const liveSteering=await steering.run({api,chat:await openPrimary(),reopen:openPrimary});
    return {provider,nativeTools,sdkSeal,nativeShell,autoShell,makeCheck,
      questionChecks,readImages,diagramScreenshot,liveSteering,autoFileContents:true,directDocker:"docker version",sharedRead:true,sharedPatch:applied===patchLine+"\n",route:provider+" → native OpenCode SDK (direct)",architecture:process.arch,
      requests:requests.length,finalAnswers:2,sameNativeSession:true,sameVerifiedExecutable:true,externalRequests:0};
  } catch (error) {
    throw backendError ?? error;
  } finally {
    try {try{await live?.dispose();}finally{await demo?.close();}} finally {
      globalThis.fetch=originalFetch;childProcess.spawn=realSpawn;syncBuiltinESMExports();
      if(daemon.listening) await new Promise(resolve=>daemon.close(resolve));
      await rm(socketDir,{recursive:true,force:true});
      if(backend?.listening){backend.closeAllConnections();await new Promise(resolve=>backend.close(resolve));}
    }
  }
}
async function main() {
  assert.equal(process.platform,"darwin"); assert.equal(process.arch,"arm64","This release gate is Apple Silicon only");
  const argv=process.argv.slice(2),background=argv.at(-1)==="--background";if(background)argv.pop();
  const [first,...args]=argv;
  if (first==="--inside") {
    assert.equal(args.length,3);const [root,app,provider]=args;assert.ok(openCodeRoutes.includes(provider));
    process.stdout.write(JSON.stringify(await verify(root,app,provider,background))+"\n");return;
  }
  assert.ok(first && (args.length===0 || (args.length===1 && (args[0]==="--qwen" || openCodeRoutes.includes(args[0])))) && path.isAbsolute(first),
    "Usage: node scripts/smoke-opencode-chatgpt.mjs /absolute/path/Goga.app [connection]");
  const provider=args[0]==="--qwen"?"qwen-local":args[0]??"chatgpt";
  const app=await realpath(first);assert.ok(app.endsWith(".app"));
  const signedCandidate=signedCandidateIdentity(app);
  const executable=path.join(app,"Contents","MacOS","Goga Desktop");
  const root=await mkdtemp(path.join(await realpath(tmpdir()),"goga-opencode-packaged-contract-"));
  try {
    await assertDisposableRoot(root);
    for(const dir of ["app-home","app-data","app-tmp"])await mkdir(path.join(root,dir),{mode:0o700});
    const result=await runSmokeCommand(executable,[script,"--inside",root,app,provider,...(background?["--background"]:[])],{
      cwd:root,env:{...isolatedEnvironment(root),ELECTRON_RUN_AS_NODE:"1"},timeout:140_000,maxBuffer:64_000});
    const report={...JSON.parse(result.stdout),signedCandidate};
    assert.equal(report.provider,provider);
    if(background){assert.ok(report.background?.quitConfirmed);process.stdout.write(JSON.stringify(report)+"\n");return;}
    assert.equal(report.sharedPatch,true); assert.ok(report.nativeTools.includes("shell") && /^[a-f0-9]{64}$/.test(report.sdkSeal));
    assert.ok(report.sameNativeSession && report.sameVerifiedExecutable && report.finalAnswers===2 && report.requests===2);
    assert.deepEqual(report.makeCheck,{command:"make check",review:{rejectStarts:0,approveStarts:1},
      auto:{manualDecisions:0,starts:1},dockerConnections:{reject:0,approve:1,auto:1},exitCodes:[0,0],outputInTools:true},
      "Missing signed-app evidence for make and its Docker child");
    assert.deepEqual(report.questionChecks,{skipped:1,answered:1,extraApprovals:0,webApprovals:2});
    assert.ok(report.nativeShell?.outputInTools && report.nativeShell.confirmedCommands===4 && report.nativeShell.rejectedCommands===4);
    process.stdout.write(JSON.stringify(report)+"\n");
  } finally {await rm(root,{recursive:true,force:true});}
}
await main().catch(error=>{console.error(error.stack ?? error.message);process.exitCode=1;});
