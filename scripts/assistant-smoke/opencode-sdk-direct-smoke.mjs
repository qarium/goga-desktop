// Opt-in: node opencode-sdk-direct-smoke.mjs <worker.mjs> <SDK node_modules> [Bun] [previous-worker.mjs]
// Uses a scripted model and disposable projects only. No Desktop, account or network.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const [workerArg, modulesArg, bunArg, previousWorkerArg] = process.argv.slice(2);
if (!workerArg || !modulesArg) throw new Error("Provide the worker and sealed SDK directory");
const [worker, modules] = await Promise.all([realpath(workerArg), realpath(modulesArg)]);
const bun = await realpath(bunArg ?? join(modules, "@oven/bun-darwin-aarch64/bin/bun"));
const model = "gpt-6.1-sol", marker = "Synthetic direct stock smoke", final = "Direct fixture complete.";
const followup = "Remember the previous turn without replaying it.";
const before = "checks:\n    verified: false\n", after = "checks:\n    verified: true\n";
const patchText = ["*** Begin Patch", "*** Update File: process.yml", "@@", "-    verified: false",
  "+    verified: true", "*** Add File: added.txt", "+native add", "*** End Patch"].join("\n");
const command = "eval '/bin/bash ./child.sh'";
const exaUrl = "https://mcp.exa.ai/mcp", resultUrl = "https://example.com/goga-stock-fixture";
const query = "native Goga stock fixture", found = "Synthetic public fixture page.";
const call = (name, input) => ({type:"function_call", id:"fc_" + name, call_id:"call_" + name,
  name, arguments:JSON.stringify(input), status:"completed"});
let count = 0;
function response(result) {
  const index = ++count;
  const response = {id:"resp_" + index, object:"response", model, status:"in_progress", output:[]};
  const frames = [];
  const event = (type, detail) => frames.push({type, sequence_number:frames.length, ...detail});
  event("response.created", {response});
  if (typeof result === "string") {
    const where = {output_index:0, item_id:"msg_" + index};
    const pos = {...where, content_index:0};
    const part = {type:"output_text", text:result, annotations:[]};
    result = {type:"message", id:where.item_id, role:"assistant", status:"completed", content:[part]};
    event("response.output_item.added", {...where, item:{...result, status:"in_progress", content:[]}});
    event("response.content_part.added", {...pos, part:{...part, text:""}});
    event("response.output_text.delta", {...pos, delta:part.text});
    event("response.output_text.done", {...pos, text:part.text});
    event("response.content_part.done", {...pos, part});
  } else {
    const where = {output_index:0, item_id:result.id};
    event("response.output_item.added", {...where, item:{...result, status:"in_progress", arguments:""}});
    event("response.function_call_arguments.delta", {...where, delta:result.arguments});
    event("response.function_call_arguments.done", {...where, arguments:result.arguments});
  }
  event("response.output_item.done", {output_index:0, item_id:result.id, item:result});
  event("response.completed", {response:{...response, status:"completed", output:[result],
    usage:{input_tokens:25, output_tokens:5, total_tokens:30}}});
  return Buffer.from(frames.map(f => "event: " + f.type + "\ndata: " + JSON.stringify(f) + "\n\n").join(""));
}

function assertInteractionPolicy(request, names, {plan, questions}) {
  const system = request.input.filter(item => item.role === "developer" || item.role === "system")
    .map(item => typeof item.content === "string" ? item.content
      : item.content.map(part => part.text ?? "").join("\n")).join("\n");
  const heading = "You are the Goga Desktop assistant.";
  assert.equal(system.split(heading).length, 2, "Attach one common Desktop policy per request");
  const policy = system.slice(system.indexOf(heading));
  assert.ok(policy.length < 2_000, "Do not load workflow playbooks into the base policy");
  assert.match(policy, /Continue the active task using the conversation/);
  assert.match(policy, /not a new assignment\s+or permission/);
  assert.match(policy, /Approve \/ Reject/);
  assert.match(policy, /Do not bypass a denial or replay completed actions from history/);
  assert.equal(policy.includes("`question`"), questions);
  assert.equal(policy.includes("Inspect and propose. Do not write files or run commands."), plan);
  assert.equal(policy.includes("configured Goga command"), false);
  assert.match(system, /Working directory:/, "Retain stock workspace instructions");
  assert.equal(system.includes("# Code Mode"), false);
  const eligible = new Set(["read","grep","glob","patch","shell","question","websearch","webfetch"]);
  assert.deepEqual(names.filter(name => !eligible.has(name)), [],
    "The SDK must not advertise roles or tools that the Desktop relay will reject");
}

async function run(mode, previousWorker) {
  const plan = mode === "plan", questions = mode !== "reject";
  const root = await mkdtemp("/private/tmp/goga-oc-sdk-direct-fixture-");
  const workspace = join(root, "workspace outside profile"), neighbor = join(root, "other topic");
  const owned = join(root, "owned"), home = join(owned, "home"), database = join(owned, "state", "opencode.db");
  const entry = join(root,"worker.mjs");
  const file = join(workspace,"process.yml"), addition = join(workspace,"added.txt");
  const output = join(workspace,"exec.log"), sibling = join(neighbor,"process.yml");
  const started = join(workspace,"exec-started");
  let child, exited, deadline;
  const launch = () => {
    child = spawn(bun,[entry],{cwd:workspace,env:{
      HOME:home,CFFIXED_USER_HOME:home,PATH:"/usr/bin:/bin",SHELL:"/bin/bash",
      XDG_CONFIG_HOME:join(home,"config"),XDG_DATA_HOME:join(home,"data"),
      XDG_CACHE_HOME:join(home,"cache"),XDG_STATE_HOME:join(home,"state"),
      GOGA_OPEN_CODE_WORKSPACE:workspace,GOGA_OPEN_CODE_DATABASE:database,GOGA_OPEN_CODE_SHELL:"/bin/bash",
    },stdio:["pipe","pipe","pipe"]});
    exited = once(child,"close");
    child.stderr.resume();
    child.stdin.on("error",()=>{});
    clearTimeout(deadline);
    deadline = setTimeout(()=>child.kill("SIGKILL"),23_000);
    return row => child.stdin.write(JSON.stringify(row) + "\n");
  };
  const web = mode === "approve";
  const start = {type:"start",model,direct:true,shell:!plan,web,exa:web,workspaceTools:true,...(questions && {questions:true}),...(plan && {plan:true})};
  const reply = (send, id, result, contentType) => {
    const data = contentType ? Buffer.from(result) : response(result);
    send({type:"fetchHead",id,status:200,contentType:contentType ?? "text/event-stream"});
    send({type:"fetchChunk",id,base64:data.toString("base64")});
    send({type:"fetchEnd",id});
  };
  try {
    for (const dir of [workspace,neighbor]) await mkdir(dir,{mode:0o755});
    for (const dir of [owned,home,dirname(database)]) await mkdir(dir,{mode:0o700});
    await writeFile(file,before);
    await writeFile(sibling,"neighbor unchanged\n");
    await writeFile(join(workspace,"child.sh"), [
      "#!/bin/bash", "set -euo pipefail", "[[ $(pwd -P) == " + JSON.stringify(workspace) + " ]]",
      String.raw`[[ $(/bin/cat process.yml) == $'checks:\n    verified: true' ]]`,
      "test -z \"\${GOGA_OPENCODE_SHELL_SOCKET:-}\"",
      ...(mode==="stop"?[": > exec-started","/bin/sleep 2"]:[]),
      String.raw`printf '%s\n' 'executed once' >> exec.log`,
      String.raw`printf '%s\n' 'native shell succeeded'`,
    ].join("\n") + "\n");
    await copyFile(previousWorker ?? worker,entry);
    await symlink(modules,join(root,"node_modules"));
    const send = launch();
    const read = file => readFile(file,"utf8");
    const noFile = file => assert.rejects(access(file),{code:"ENOENT"});
    const results = [];
    let rounds = 0, asks = 0, webRequests = 0, checkpoint = false, streamed = "", sessionId;
    send(start);
    for await (const line of createInterface({input:child.stdout})) {
      const frame = JSON.parse(line);
      switch (frame.type) {
        case "ready":
          sessionId = frame.sessionId;
          send({type:"prompt",content:[{type:"text",text:marker}]}); break;
        case "fetch": {
          if (frame.url === exaUrl) {
            assert.equal(web,true);
            assert.equal(asks,3);
            assert.equal(++webRequests,1);
            assert.equal(frame.method,"POST");
            assert.deepEqual(JSON.parse(frame.body),{jsonrpc:"2.0",id:1,method:"tools/call",
              params:{name:"web_search_exa",arguments:{query,numResults:8}}});
            reply(send,frame.id,JSON.stringify({jsonrpc:"2.0",id:1,result:{content:[{type:"text",
              text:"Title: Fixture\nURL: " + resultUrl + "\nText: " + found}]}}),"application/json");
            break;
          }
          if (frame.url === resultUrl) {
            assert.equal(web,true);
            assert.equal(asks,4);
            assert.equal(++webRequests,2);
            assert.equal(frame.method,"GET");
            assert.equal(frame.body,undefined);
            reply(send,frame.id,found,"text/plain");
            break;
          }
          assert.equal(frame.url,"https://model.goga.invalid/v1/responses");
          const request = JSON.parse(frame.body);
          const names = (request.tools ?? []).flatMap(item=>item.tools??[item]).map(item=>item.name);
          let result = "Synthetic title";
          if (names.length && frame.body.includes(marker)) {
            if (previousWorker) assert.ok(names.includes("execute"), "Seed the saved Code Mode catalog using a previous worker");
            else assertInteractionPolicy(request,names,{plan,questions});
            assert.equal(names.includes("patch"),!plan);
            assert.equal(names.includes("shell"),!plan);
            if (plan) result = final;
            else switch (++rounds) {
              case 1: result = call("patch",{patchText}); break;
              case 2:
                assert.equal(await read(file),after);
                assert.equal(await read(addition),"native add\n");
                await noFile(output);
                result = call("shell",{command,timeout:10_000});
                break;
              case 3: {
                const output = request.input.find(i=>i.call_id==="call_shell"&&i.type==="function_call_output")?.output;
                assert.match(JSON.stringify(output),mode==="reject"?/The user rejected this action/:/native shell succeeded/);
                result = web ? call("websearch",{query}) : final;
                break;
              }
              case 4: {
                assert.equal(web,true);
                assert.ok(frame.body.includes(resultUrl));
                result = call("webfetch",{url:resultUrl,format:"text"});
                break;
              }
              case 5: {
                assert.equal(web,true);
                assert.match(JSON.stringify(request.input.find(i=>i.call_id==="call_webfetch" &&
                  i.type==="function_call_output")?.output), /Synthetic public fixture page/);
                result = final;
                break;
              }
              default: assert.fail("Unexpected model request");
            }
          }
          reply(send,frame.id,result);
          break;
        }
        case "permission": {
          const tool = frame.request.toolCall;
          assert.equal(plan,false);
          assert.deepEqual(frame.request.options.map(o=>o.optionId),["once","reject"]);
          if (++asks <= 2) await noFile(output);
          if (asks === 1) {
            assert.equal(tool.toolCallId,"call_patch");
            assert.equal(tool.kind,"edit");
            assert.equal(tool.rawInput.stock,"edit");
            assert.deepEqual(tool.rawInput.paths.map(p=>p.replace(workspace+"/","")),["process.yml","added.txt"]);
            assert.match(tool.rawInput.diff,/verified: false/);
            assert.match(tool.rawInput.diff,/native add/);
            assert.equal(tool.content,undefined,"Desktop must not reconstruct or apply a second diff");
            assert.equal(await read(file),before);
            await noFile(addition);
          } else if (asks === 2) {
            assert.equal(tool.toolCallId,"call_shell");
            assert.equal(tool.kind,"execute");
            assert.deepEqual(tool.rawInput,{stock:"exec",command,workdir:workspace});
            assert.equal(await read(file),after);
          } else if (asks === 3) {
            assert.equal(web,true);
            assert.equal(tool.toolCallId,"call_websearch");
            assert.deepEqual(tool.rawInput,{query});
          } else {
            assert.equal(web,true);
            assert.equal(asks,4);
            assert.equal(tool.toolCallId,"call_webfetch");
            assert.deepEqual(tool.rawInput,{url:resultUrl,format:"text"});
          }
          send({type:"decision",id:frame.id,allow:!(mode==="reject" && asks===2)});
          if (mode==="stop" && asks===2) {
            const limit = Date.now() + 1000;
            while (!await access(started).then(()=>true,()=>false) && Date.now()<limit)
              await new Promise(resolve=>setTimeout(resolve,15));
            await access(started);
            send({type:"cancel"});
          }
          break;
        }
        case "update": {
          const item = frame.notice.update;
          if (item.sessionUpdate==="tool_call_update") results.push([item.toolCallId,item.status,item.rawOutput?.metadata?.exit]);
          if (item.sessionUpdate==="agent_message_chunk") streamed += item.content.text;
          break;
        }
        case "complete":
          assert.equal(frame.stopReason,mode==="stop"?"cancelled":"end_turn");
          send({type:"checkpoint"});
          break;
        case "checkpointed": checkpoint=true; child.stdin.end(); break;
        case "fetchCancel": break;
        default: assert.fail("Unexpected worker frame: " + frame.type);
      }
    }
    assert.deepEqual(await exited,[0,null]);
    assert.equal(checkpoint,true);
    assert.equal(streamed,mode==="stop"?"":final);
    assert.equal(asks,plan?0:web?4:2);
    assert.equal(webRequests,web?2:0);
    assert.deepEqual(results,plan?[]:[["call_patch","completed",undefined],
      ...(mode==="stop"?[]:[["call_shell",mode==="reject"?"failed":"completed",mode==="reject"?undefined:0]]),
      ...(web?[["call_websearch","completed",undefined],["call_webfetch","completed",undefined]]:[])]);
    if (plan) {
      assert.equal(await read(file),before);
      await noFile(addition);
    }
    if (mode==="approve") assert.equal(await read(output),"executed once\n");
    else {
      if (mode==="stop") await new Promise(resolve=>setTimeout(resolve,2100));
      await noFile(output);
    }
    if (previousWorker) await copyFile(worker,entry);
    const resume = launch();
    resume({...start,resumeSessionId:sessionId});
    let restored = false, restoredText = "";
    for await (const line of createInterface({input:child.stdout})) {
      const frame = JSON.parse(line);
      switch (frame.type) {
        case "ready":
          assert.equal(frame.sessionId,sessionId);
          resume({type:"prompt",content:[{type:"text",text:followup}]});
          break;
        case "fetch":
          assert.equal(frame.url,"https://model.goga.invalid/v1/responses");
          assert.ok(frame.body.includes(followup));
          assert.ok(frame.body.includes(marker),"OpenCode remembers the earlier message, not a Desktop replay");
          const request = JSON.parse(frame.body);
          assertInteractionPolicy(request,request.tools.map(tool => tool.name),{plan,questions});
          reply(resume,frame.id,final);
          break;
        case "update":
          assert.equal(frame.notice.update.sessionUpdate,"agent_message_chunk");
          restoredText += frame.notice.update.content.text;
          break;
        case "complete":
          assert.equal(frame.stopReason,"end_turn");
          resume({type:"checkpoint"});
          break;
        case "checkpointed": restored=true; child.stdin.end(); break;
        case "fetchCancel": break;
        default: assert.fail("Unexpected frame or replay on resume: " + frame.type);
      }
    }
    assert.deepEqual(await exited,[0,null]);
    assert.equal(restored,true);
    assert.equal(restoredText,final);
    if (mode==="approve") assert.equal(await read(output),"executed once\n");
    else await noFile(output);
    assert.equal(await read(sibling),"neighbor unchanged\n");
    console.log(JSON.stringify({mode,approvals:asks,webRequests,directWorkspace:true,checkpoint,restored,nativeBash:mode==="approve",...(previousWorker && {migrated:true})}));
  } finally {
    clearTimeout(deadline);
    child?.kill();
    await exited?.catch(()=>{});
    await rm(root,{recursive:true,force:true});
  }
}
for (const mode of ["approve","reject","plan","stop"]) await run(mode);

if (previousWorkerArg) await run("approve",await realpath(previousWorkerArg));
