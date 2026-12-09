// Offline Apple Silicon release gate. The Electron process loads production code
// exclusively from this candidate's signed ASAR, not the source checkout.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, statSync } from "node:fs";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { createRequire, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isolatedEnvironment, assertDisposableRoot } from "./packaged-app-smoke.mjs";
import { runSmokeCommand } from "./smoke-command.mjs";

const script = fileURLToPath(import.meta.url);
const connection = { id:"fixture", agent:"codex", auth:"chatgpt", chatGPTLinked:true,
  chatGPTAccountId:"synthetic-account", model:"gpt-6.1-sol" };
async function hash(file) {
  const digest = createHash("sha256");
  for await (const chunk of createReadStream(file)) digest.update(chunk);
  return digest.digest("hex");
}
function responsesStream(id, final, provisional = final) {
  const response = {id:"resp_"+id, object:"response", model:connection.model, status:"in_progress", output:[]};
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
async function verify(root, app) {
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
  const {dev,ino} = await lstat(topic,{bigint:true});
  const launches = [];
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
  const requests = [], prompts = ["first-"+randomUUID(),"second-"+randomUUID()];
  const answers = ["Fixture answer "+randomUUID(),"Verified final wording "+randomUUID()];
  const provisional = "Provisional stream text "+randomUUID();
  const owner = "synthetic-owner", token = "disposable-credential";
  const crypto = { seal:s=>Buffer.from(s).toString("base64"), open:s=>Buffer.from(s,"base64").toString() };
  const originalFetch = globalThis.fetch;
  let live, backend, seq=0, turn=0, backendError;
  try {
    const require = createRequire(import.meta.url);
    const host = require(path.join(resources,"app.asar","dist-electron","opencode-contract-host.cjs"));
    const runtime = host.bundledOpenCodeSDK(true,resources);
    assert.ok(runtime?.type==="sdk" && runtime.direct===true,"The packaged app does not enable native direct ChatGPT");
    assert.equal(runtime.manifestSha256,await hash(path.join(resources,"assistant-runtimes",host.openCodeSDKPin.resource,"integrity.json")),
      "The bundled SDK does not match the compile-time seal");
    const bun = path.join(resources,"assistant-runtimes",host.openCodeSDKPin.resource,host.openCodeSDKPin.bunPath);
    const bunHash = await hash(bun);
    backend = createServer(async (req,res)=>{
      try {
        assert.equal(req.method,"POST"); assert.equal(req.url,"/responses");
        let body = "";
        for await (const chunk of req) { body+=chunk; assert.ok(body.length<1_000_000); }
        const input = JSON.parse(body).input;
        const foreground = Array.isArray(input) && input.some(item=>item.type==="additional_tools" && item.tools?.length);
        if (foreground) {
          assert.ok(body.includes(prompts[turn]),"Missing current message in provider input");
          if (turn===1) assert.ok(body.includes(prompts[0]) && body.includes(answers[0]),"Native session did not retain the first exchange");
          requests.push(turn);
        }
        res.writeHead(200,{"content-type":"text/event-stream"}); res.end(foreground ?
          responsesStream(++seq,answers[turn],turn===1 ? provisional : answers[turn]) : responsesStream(++seq,"Fixture title"));
      } catch (err) { backendError=err; res.writeHead(400); res.end(); }
    });
    await new Promise((resolve,reject)=>{backend.once("error",reject);backend.listen(0,"127.0.0.1",resolve);});
    const origin = "http://127.0.0.1:"+backend.address().port;
    // Only model I/O is replaced: the real worker and its local gateway still
    // exchange native requests. No synthetic credentials leave this process.
    globalThis.fetch = (url,options)=>{
      const address = new URL(typeof url==="string" || url instanceof URL ? url : url.url);
      if (address.hostname==="127.0.0.1") return originalFetch(url,options);
      assert.equal(address.origin,"https://api.openai.com"); assert.equal(options?.method,"POST");
      return originalFetch(origin+"/responses",{method:"POST",body:options.body,signal:options.signal});
    };
    const legacy = new Proxy({
      listConnections:async()=>[connection],listChatGPTModels:async()=>[{id:connection.model,contextWindowTokens:128000}],
    },{get:(target,key)=>key in target?target[key]:()=>{throw Error("Unexpected legacy route: "+String(key));}});
    live=host.mountOpenCodeChatGPT({ipc:{},window:{},shellURL:"",home,runtime,crypto,legacy,
      account:{accessToken:async()=>token,list:async()=>[{id:connection.chatGPTAccountId,connected:true,planPermission:true}]},
      service:{assistantOwner:async()=>owner,assistantWorkingDirectory:async()=>({path:topic,dev,ino}),
        assistantProjectShell:async()=>({env:{PATH:"/usr/bin:/bin"},secrets:[]})}});
    const api=live.assistant, scope={projectId:"fixture",topic:"demo",year:"2026",branch:"fixture-topic",
      contextId:"ctx-"+"b".repeat(64),revision:randomUUID()};
    const key=host.openCodeStorageKey(owner,host.openCodeChatGPTPrincipal(connection),connection.id);
    let chat=await api.open(scope,connection.id), sessionId;
    for (turn=0;turn<2;turn++) {
      chat=await api.send(chat.handle,chat.generation,{question:prompts[turn],intent:"screen.help",attachments:[]});
      if (backendError) throw backendError;
      const answer=chat.messages.at(-1);
      assert.equal(answer?.role,"assistant"); assert.equal(answer.text,answers[turn],"Final model answer was not displayed");
      assert.equal(answer.nativeIssue,undefined); assert.equal(answer.nativeInterruption,undefined);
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
    return {route:"Codex / ChatGPT → native OpenCode SDK (direct)",architecture:process.arch,
      requests:requests.length,finalAnswers:2,sameNativeSession:true,sameVerifiedExecutable:true,externalRequests:0};
  } finally {
    try {await live?.dispose();} finally {
      globalThis.fetch=originalFetch;childProcess.spawn=realSpawn;syncBuiltinESMExports();
      if(backend?.listening){backend.closeAllConnections();await new Promise(resolve=>backend.close(resolve));}
    }
  }
}
async function main() {
  assert.equal(process.platform,"darwin"); assert.equal(process.arch,"arm64","This release gate is Apple Silicon only");
  const [first,...args] = process.argv.slice(2);
  if (first==="--inside") {
    assert.equal(args.length,2);const [root,app]=args;
    process.stdout.write(JSON.stringify(await verify(root,app))+"\n");return;
  }
  assert.ok(first && !args.length && path.isAbsolute(first),"Usage: node scripts/smoke-opencode-chatgpt.mjs /absolute/path/Goga.app");
  const app=await realpath(first);assert.ok(app.endsWith(".app"));
  childProcess.execFileSync("/usr/bin/codesign",["--verify","--deep","--strict",app]);
  const executable=path.join(app,"Contents","MacOS","Goga Desktop");
  const root=await mkdtemp(path.join(await realpath(tmpdir()),"goga-opencode-packaged-contract-"));
  try {
    await assertDisposableRoot(root);
    for(const dir of ["app-home","app-data","app-tmp"])await mkdir(path.join(root,dir),{mode:0o700});
    const result=await runSmokeCommand(executable,[script,"--inside",root,app],{
      cwd:root,env:{...isolatedEnvironment(root),ELECTRON_RUN_AS_NODE:"1"},timeout:140_000,maxBuffer:64_000});
    const report=JSON.parse(result.stdout);
    assert.ok(report.sameNativeSession && report.sameVerifiedExecutable && report.finalAnswers===2 && report.requests===2);
    process.stdout.write(JSON.stringify(report)+"\n");
  } finally {await rm(root,{recursive:true,force:true});}
}
await main().catch(error=>{console.error(error.stack ?? error.message);process.exitCode=1;});
