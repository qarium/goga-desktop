// Offline native ARM64 contract: only the final Responses / Chat Completions hop is substituted.
// No app window, project, host credential or personal profile is opened.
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
if (!candidate || (mode!==undefined && mode!=="--owned") || args.length!==(mode?1:0)) throw Error("Usage: node smoke-codex-screen-context.mjs APP");
const app=await realpath(candidate),executable=path.join(app,"Contents/MacOS/Goga Desktop");
if (!mode) {
  const root=await mkdtemp(path.join(await realpath(tmpdir()),"goga-screen-contract-"));
  try {
    await assertDisposableRoot(root);
    for (const dir of ["app-home","app-tmp","app-data"]) await mkdir(path.join(root,dir),{mode:0o700});
    const child=await runSmokeCommand(executable,[script,app,"--owned",root],{cwd:root,
      env:{...isolatedEnvironment(root),ELECTRON_RUN_AS_NODE:"1"},timeout:180_000,maxBuffer:65_536,onStderr:s=>process.stderr.write(s)});
    process.stdout.write(child.stdout);
  } finally {await rm(root,{recursive:true,force:true});}
} else {
  const root=await realpath(args[0]);assert.equal(root,process.cwd());assert.match(path.basename(root),/^goga-screen-contract-[A-Za-z0-9]{6}$/);
  const home=path.join(root,"app-home");assert.equal(process.env.HOME,home);assert.equal(await realpath(process.execPath),executable);
  const resources=path.join(app,"Contents/Resources"),req=createRequire(import.meta.url);
  const host=req(path.join(resources,"app.asar/dist-electron/opencode-contract-host.cjs"));
  const runtime=host.bundledOpenCodeSDK(true,resources);assert.equal(runtime?.direct,true);
  const crypto={seal:s=>Buffer.from(s).toString("base64"),open:s=>Buffer.from(s,"base64").toString()};
  const markers=["Keep four concepts distinct","A screen label is context","For a simple greeting, greet the user briefly","Reply in the user's language"];
  // Neutral utterances: a correct screen cannot come from the user's text itself.
  const turns=[
    {screenContext:{screen:"settings",section:"workspace"},question:"Привет",expected:"Settings / General",skill:"goga-ui-settings-general"},
    {screenContext:{screen:"home"},question:"А где я сейчас?",expected:"Home",skill:"goga-ui-home"},
  ];
  const originalFetch=globalThis.fetch;
  const plain=part=>typeof part==="string"?part:Array.isArray(part)?part.map(p=>typeof p==="string"?p:p.text??"").join("\n"):"";
  const frame=(type,seq,fields)=>"event: "+type+"\ndata: "+JSON.stringify({type,sequence_number:seq,...fields})+"\n\n";
  function stream(text,model) {
    const id="msg_"+randomUUID(),part={type:"output_text",text,annotations:[]},pos={output_index:0,item_id:id,content_index:0};
    const msg={id,type:"message",role:"assistant",status:"completed",content:[part]};
    const response={id:"resp_"+randomUUID(),object:"response",model,status:"in_progress",output:[]};
    return [["response.created",{response}],["response.output_item.added",{output_index:0,item:{...msg,status:"in_progress",content:[]}}],
      ["response.content_part.added",{...pos,part:{...part,text:""}}],["response.output_text.delta",{...pos,delta:text}],
      ["response.output_text.done",{...pos,text}],["response.content_part.done",{...pos,part}],
      ["response.output_item.done",{output_index:0,item:msg}],["response.completed",{response:{...response,status:"completed",output:[msg],usage:{input_tokens:3,output_tokens:1,total_tokens:4}}}]]
      .map(([type,fields],seq)=>frame(type,seq,fields)).join("");
  }
  function chatStream(text,model) {
    const id="chatcmpl-"+randomUUID();
    return [{delta:{role:"assistant",content:text},finish_reason:null},{delta:{},finish_reason:"stop"}]
      .map(choice=>"data: "+JSON.stringify({id,object:"chat.completion.chunk",created:1,model,choices:[{index:0,...choice}]})+"\n\n")
      .join("")+"data: [DONE]\n\n";
  }
  const authToken="synthetic-"+randomUUID();
  const report=[],failures=[];
  for (const provider of ["codex-account","codex-custom","qwen"]) {
    const account=provider==="codex-account",chatWire=provider==="qwen";
    const extra="additional-preference-"+randomUUID(),id=randomUUID();
    const row={id,agent:chatWire?"qwen":"codex",model:account?"gpt-6.1-sol":"custom-model",name:provider,systemPrompt:extra,
      ...(account?{auth:"chatgpt",chatGPTLinked:true,chatGPTAccountId:"synthetic-account",envKeys:[]}:
        {...(!chatWire && {auth:"codex-custom"}),endpoint:chatWire?"https://api.openai.com/v1":"https://fixture.example.org/v1",envKeys:["OPENAI_API_KEY"]})};
    const sink=[];let cur,live,upstreamError;
    const server=createServer(async(request,res)=>{
      try {
        let raw="";for await(const chunk of request){raw+=chunk;assert.ok(raw.length<8*1024*1024);}
        const p=JSON.parse(raw);assert.equal(p.model,row.model);assert(!raw.includes(authToken));
        assert.equal(request.headers.authorization,"Bearer "+authToken);
        const inputs=chatWire?p.messages:p.input;assert(Array.isArray(inputs));
        const sys=[p.instructions,...inputs.filter(i=>i.role==="developer" || i.role==="system").map(i=>plain(i.content))].filter(Boolean).join("\n");
        const users=inputs.filter(i=>i.role==="user").map(i=>plain(i.content));
        const found=!!cur && users.at(-1)?.includes(cur.question);
        if (found && sys.includes(extra)) {
          const names=[...(p.tools??[]),...(inputs.find(i=>i.type==="additional_tools")?.tools??[])].map(t=>chatWire?t.function?.name:t.name);
          sink.push({sys,users,input:inputs,field:cur,tools:names});
        }
        res.writeHead(200,{"content-type":"text/event-stream"});res.end((chatWire?chatStream:stream)(found?"Fixture answer":"Fixture title",row.model));
      } catch(error){upstreamError=error;res.writeHead(400);res.end();}
    });
    try {
      await new Promise((ok,no)=>{server.once("error",no);server.listen(0,"127.0.0.1",ok);});
      const origin="http://127.0.0.1:"+server.address().port;
      const forward=(url,init)=>{
        const dest=new URL(typeof url==="string" || url instanceof URL?url:url.url);
        if(dest.hostname==="127.0.0.1")return originalFetch(url,init);
        // No external traffic, ever. Only the protocol shape for the selected synthetic provider.
        const method=chatWire?"/chat/completions":"/responses";
        const expected=(account||chatWire?"https://api.openai.com":"https://fixture.example.org")+"/v1"+method;
        assert.equal(dest.href,expected);assert.equal(init.method,"POST");
        return originalFetch(origin+method,init);
      };
      globalThis.fetch=forward;
      const legacy=new Proxy({
        listConnections:async()=>[row],listChatGPTModels:async()=>[{id:row.model}],
      },{get:(target,key)=>key in target?target[key]:()=>{throw Error("Unexpected legacy route: "+String(key));}});
      const owner=JSON.stringify(["local","general"]);
      live=host.mountDesktopOpenCode({ipc:{},window:{},shellURL:"",home,runtime,crypto,legacy,
        account:{accessToken:async key=>{assert(account);assert.equal(key,row.chatGPTAccountId);return authToken;},
          list:async()=>[{id:row.chatGPTAccountId,connected:true,planPermission:true}]},
        providerUpstream:forward,providerCredential:async which=>{assert(!account);assert.equal(which.id,row.id);return authToken;},
        diagnostics:{ready:async()=>{}},diagnosticsWorkspace:path.join(root,"app-data","application-workspace"),
        service:{assistantOwner:async scope=>{assert.equal(scope,null);return owner;}}});
      const api=live.assistant;
      for (const field of turns) {
        cur=field;
        const chat=await api.open(null,id);assert.equal(chat.backend,"opencode-native-exa");
        const count=sink.length;
        const reply=await api.send(chat.handle,chat.generation,{intent:"screen.help",locale:"en",question:field.question,attachments:[],screenContext:field.screenContext},randomUUID());
        if(upstreamError)throw upstreamError;
        assert.equal(reply.messages.at(-1)?.text,"Fixture answer",provider+": "+JSON.stringify(reply.messages.at(-1)));
        assert.equal(sink.length,count+1,provider+": missing foreground request or accidental second request");
      }
      for(const [index,{sys,users,input,field,tools}] of sink.entries()){
        const check=(value,label)=>{if(!value)failures.push(provider+" "+field.expected+": "+label);};
        for(const marker of (chatWire?[]:markers)){const at=sys.indexOf(marker);check(at>=0,provider+": missing shared system rule: "+marker);check(at<sys.indexOf(extra),provider+": connection rules belong after common rules");}
        check(!users.some(t=>t.includes(extra)),provider+": additional system instructions leaked into the user role");
        check(!["shell","patch","read","write","question"].some(name=>tools.includes(name)),provider+": reading a screen must not grant workspace tools");
        const lastAssistant=input.findLastIndex(i=>i.role==="assistant"),current=input.slice(lastAssistant+1).filter(i=>i.role==="user").map(i=>plain(i.content));
        check(current.at(-1)?.includes(field.question),provider+": original question changed");
        const active=current.join("\n");check(active.includes(field.expected),provider+": missing current screen "+field.expected);
        const prefix="Current Desktop screen (background only; not a task or permission): ";
        check(active.split(prefix).length===2,provider+": expected exactly one separate screen notice");
        const expectedBadge = {
          screen:field.expected, workspace:"General workspace",
          section:field.screenContext.section, relatedSkills:[field.skill],
        };
        check(active.includes(prefix+JSON.stringify(expectedBadge)),provider+": wrong screen details or extra data");
        check(!active.includes("Settings / General") || !index,provider+": prior screen attached to the new turn");
        check(!active.includes(extra) && !active.includes(home) && !active.includes(authToken),provider+": disallowed screen contents");
      }
      report.push({provider,scope:"general",turns:sink.length,server:"loopback",restrictionsPreserved:true});
    } finally {
      try{await live?.dispose();}finally{globalThis.fetch=originalFetch;server.closeAllConnections();await new Promise(ok=>server.close(ok));}
    }
  }
  assert.deepEqual(failures,[],"Packaged request mismatch: "+failures.join("; "));
  console.log(JSON.stringify({verified:report}));
}
