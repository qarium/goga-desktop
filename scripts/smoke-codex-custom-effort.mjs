// Packaged Codex Custom contract. Real connection store, router, bundled
// OpenCode worker and gateway; only the external HTTPS provider is a fixture.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {mkdir,mkdtemp,realpath,rm} from "node:fs/promises";
import {createServer} from "node:http";
import {createRequire} from "node:module";
import {tmpdir} from "node:os";
import path from "node:path";
import {fileURLToPath} from "node:url";
import {assertDisposableRoot,isolatedEnvironment} from "./packaged-app-smoke.mjs";
import {runSmokeCommand} from "./smoke-command.mjs";

const script=fileURLToPath(import.meta.url);
const [candidate,mode,...args]=process.argv.slice(2);
if (!candidate || (mode!==undefined && mode!=="--owned") || args.length!==(mode?1:0)) throw Error("Usage: node smoke-codex-custom-effort.mjs APP");
const app=await realpath(candidate), executable=path.join(app,"Contents/MacOS/Goga Desktop");
if (!mode) {
  const root=await mkdtemp(path.join(await realpath(tmpdir()),"goga-effort-contract-"));
  try {
    await assertDisposableRoot(root);
    for(const dir of ["app-home","app-tmp","app-data"]) await mkdir(path.join(root,dir),{mode:0o700});
    const result=await runSmokeCommand(executable,[script,app,"--owned",root],{cwd:root,
      env:{...isolatedEnvironment(root),ELECTRON_RUN_AS_NODE:"1"},timeout:180_000,maxBuffer:32_000,
      onStderr:chunk=>process.stderr.write(chunk)});
    process.stdout.write(result.stdout);
  } finally {await rm(root,{force:true,recursive:true});}
} else {
  const root=await realpath(args[0]); assert.equal(root,process.cwd()); assert.match(path.basename(root),/^goga-effort-contract-[A-Za-z0-9]{6}$/);
  const home=path.join(root,"app-home"), userData=path.join(root,"app-data"), project=path.join(root,"project");
  assert.equal(process.env.HOME,home); assert.equal(await realpath(process.execPath),executable);
  assert.equal(process.env.ELECTRON_RUN_AS_NODE,"1"); await mkdir(project,{mode:0o700});
  const resourcesPath=path.join(app,"Contents/Resources"), appPath=path.join(resourcesPath,"app.asar"), req=createRequire(import.meta.url);
  const {createDesktopAssistant,DesktopStateStore,HostService}=req(path.join(appPath,"dist-electron/claude-contract-host.cjs"));
  const {bundledOpenCodeSDK,mountDesktopOpenCode}=req(path.join(appPath,"dist-electron/opencode-contract-host.cjs"));
  const runtime=bundledOpenCodeSDK(true,resourcesPath); assert.equal(runtime?.direct,true);
  const service=new HostService({home,dataDir:userData}), scope=randomUUID(), crypto={
    seal:s=>Buffer.from(s).toString("base64"), open:s=>Buffer.from(s,"base64").toString(),
  };
  await new DesktopStateStore(home,userData).addProject({id:scope,name:"Reasoning fixture",path:project});
  const model="custom-model", endpoint="https://fixture.example.org/compat/v1", token="fixture-"+randomUUID();
  const typed="Deep.V2_custom-1", refused="Vendor-mode.X", results=[], reasoningBodies=[];
  const frame=(type,seq,fields)=>"event: "+type+"\ndata: "+JSON.stringify({type,sequence_number:seq,...fields})+"\n\n";
  const stream=text=>{
    const id="msg_"+randomUUID(), part={type:"output_text",text,annotations:[]}, pos={output_index:0,item_id:id,content_index:0};
    const msg={id,type:"message",role:"assistant",status:"completed",content:[part]};
    const response={id:"resp_"+randomUUID(),object:"response",model,status:"in_progress",output:[]};
    return [["response.created",{response}],["response.output_item.added",{output_index:0,item:{...msg,status:"in_progress",content:[]}}],
      ["response.content_part.added",{...pos,part:{...part,text:""}}],["response.output_text.delta",{...pos,delta:text}],
      ["response.output_text.done",{...pos,text}],["response.content_part.done",{...pos,part}],
      ["response.output_item.done",{output_index:0,item:msg}],["response.completed",{response:{...response,status:"completed",output:[msg],usage:{input_tokens:3,output_tokens:1,total_tokens:4}}}]]
      .map(([type,fields],seq)=>frame(type,seq,fields)).join("");
  };
  let question, answer, selected, calls=0, backendError, native, legacy;
  const backend=createServer(async(request,res)=>{
    try {
      assert.equal(request.method,"POST"); assert.equal(request.url,"/compat/v1/responses");
      assert.equal(request.headers.authorization,"Bearer "+token);
      let raw=""; for await(const chunk of request){raw+=chunk;assert.ok(raw.length<8*1024*1024);}
      const body=JSON.parse(raw); assert.equal(body.model,model); assert.equal(body.reasoning_effort,undefined);
      assert.ok(!raw.includes(token));
      const foreground=!!question && body.tools?.length && JSON.stringify(body.input).includes(question);
      if (foreground) {
        calls++; results.push(body.reasoning?.effort??null); reasoningBodies.push(body.reasoning);
        if (selected) assert.equal(body.reasoning?.effort,selected,"Saved value must reach reasoning.effort unchanged");
        if (selected===refused) {res.writeHead(400,{"content-type":"application/json"});res.end(JSON.stringify(
          {error:{type:"invalid_request_error",param:"reasoning.effort",code:"invalid_value",message:"Invalid reasoning effort"}}));return;}
      }
      res.writeHead(200,{"content-type":"text/event-stream"});res.end(stream(foreground?answer:"Fixture"));
    } catch(e) {backendError=e;res.writeHead(400);res.end();}
  });
  try {
    await new Promise((resolve,reject)=>{backend.once("error",reject);backend.listen(0,"127.0.0.1",resolve);});
    const origin="http://127.0.0.1:"+backend.address().port;
    const forward=(url,init)=>{assert.equal(String(url),endpoint+"/responses");return fetch(origin+"/compat/v1/responses",init);};
    const mount=async()=>{
      legacy=await createDesktopAssistant({packaged:true,home,userData,service,appPath,resourcesPath,executable,crypto,
        privateRuntimeRoot:path.join(userData,"assistant-private-runtimes"),nativeClaude:{has:async()=>false}});
      await legacy.unlockSavedConnections();
      native=mountDesktopOpenCode({ipc:{},window:{},shellURL:"",home,service,crypto,runtime,legacy,providerUpstream:forward,
        providerCredential:(row,signal)=>legacy.openCodeEndpointCredential(row,signal)});
      return native.assistant;
    };
    const close=async()=>{try{await native?.dispose();} finally{native=undefined;legacy?.dispose();legacy=undefined;}};
    let id, previousAnswer;
    for(const value of [undefined,typed,undefined,refused]) {
      console.error("Testing saved Codex Custom effort:",value ?? "(unchanged default)");
      let api=await mount();
      const saved=await api.saveConnection({id,name:"Custom fixture",model,agent:"codex",auth:"codex-custom",endpoint,
        ...(value && {reasoningEffort:value}),...(!id && {envPatch:{OPENAI_API_KEY:token}})});
      id=saved.id; await close(); api=await mount();
      const restored=(await api.listConnections()).find(row=>row.id===id); assert.ok(restored);
      assert.equal(restored.reasoningEffort,value); assert.deepEqual(restored.envKeys,["OPENAI_API_KEY"]);
      selected=value; question="Reply to probe "+randomUUID(); answer="Confirmed "+randomUUID(); calls=0;
      const chat=await api.open(scope,id); assert.equal(chat.backend,"opencode-native-exa");
      if(previousAnswer) assert.ok(chat.messages.some(row=>row.text?.includes(previousAnswer)),"Effort changes must not lose chat history");
      const transcript=await api.send(chat.handle,chat.generation,{intent:"screen.help",question,attachments:[]},randomUUID());
      if(backendError) throw backendError;
      assert.equal(calls,1,"Exactly one foreground request, including on explicitly rejected effort");
      const last=transcript.messages.at(-1);
      if(value===refused) {
        assert.equal(last?.nativeIssue?.rejectedCodexEffort,value,JSON.stringify(last?.nativeIssue));
        assert.equal(last.nativeIssue.status,400);
        const again=await api.open(scope,id);
        assert.equal(again.messages.at(-1)?.nativeIssue?.rejectedCodexEffort,value);
      } else {assert.ok(last?.text?.includes(answer),"No final model reply: "+JSON.stringify(last?.nativeIssue)); previousAnswer=answer;}
      await close();
    }
    assert.deepEqual(reasoningBodies[2],reasoningBodies[0],"Clearing must restore the original reasoning object");
    assert.equal(results.length,4); assert.deepEqual(results,[results[0],typed,results[0],refused]); assert.notEqual(results[0],typed);
    console.log(JSON.stringify({provider:"codex-custom",backend:"packaged-opencode",restored:true,wireEfforts:results,rejectedWithoutReplay:true}));
  } finally {
    try {await native?.dispose();} finally {legacy?.dispose();await service.dispose();backend.closeAllConnections();await new Promise(resolve=>backend.close(resolve));}
  }
}
