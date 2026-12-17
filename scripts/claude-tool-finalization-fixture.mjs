import assert from "node:assert/strict";
import {randomBytes,randomUUID} from "node:crypto";
import {writeFile,readFile,lstat} from "node:fs/promises";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {reply} from "./claude-custom-turn-fixture.mjs";

import {createRequire} from "node:module";
import { fixturePNG, fixtureWidth, fixtureHeight } from "./native-read-image-fixture.mjs";
const require=createRequire(import.meta.url);
const {jpegjs}=createRequire(require.resolve("playwright-core/package.json"))("./lib/utilsBundle.js");

export async function exerciseToolFinalization({assistant,open,cwd,imageTemp=cwd,question,scenario,record,install}){
  if(scenario==="autoWrite" || scenario==="reviewWrite") return exerciseWrite({assistant,open,cwd,question,record,install,auto:scenario==="autoWrite"});
  const image=scenario.startsWith("inlineImage"), reject=scenario==="inlineImageRejected",
    auto=scenario==="inlineImageAuto", suffix=randomUUID(), token=randomUUID();
  const exactFile=path.join(auto?imageTemp:cwd,".fixture-image-"+suffix+".png"), log=path.join(cwd,".fixture-auth-"+suffix+"-invocations");
  const id="toolu_fixture_"+suffix.replaceAll("-",""), secret="private-provider-message-"+suffix, final="Finalized "+suffix;
  const step=image?{id,name:"Read",input:{file_path:exactFile}}:
    {id,name:"Bash",input:{command:"printf 'ok\\n' >> "+JSON.stringify(log)+"; printf 'Fixture returned.'"}};
  const marker=auto?randomBytes(16):undefined;
  const png=image?fixturePNG(auto,marker).toString("base64"):undefined;
  if(image) await writeFile(exactFile,Buffer.from(png,"base64"),{mode:0o600,flag:"wx"});
  Object.assign(record,{issued:0,decisionCards:0,approvals:0,upstreamFollowUps:0,imagesReceived:0});
  const guard=new Set(),chat=await open();
  let fault, settled=false;
  const exactQuestion=question+" Check "+scenario+" "+suffix,followQuestion=question+" Tell me the previously observed result "+suffix;
  const starts=async()=>image?0:await readFile(log,"utf8").then(text=>text.split("\n").filter(Boolean).length,e=>{
    if(e.code==="ENOENT")return 0;throw e;
  });
  install({respond(packet,foreground){
    try{
      const messages=JSON.stringify(packet.messages);
      if(reject)assert.equal(messages.includes(png),false,"Rejected image reached the model");
      if(foreground && messages.includes(followQuestion)){
        // A resumed native Claude session may include the first image again in its history.
        // Its presence in a new model request is not a new tool use or a new permission.
        record.resumedRequests=(record.resumedRequests??0)+1;
        assert.equal(record.resumedRequests,1);return reply(packet,undefined,"Follow-up "+suffix);
      }
      if(!foreground || !messages.includes(exactQuestion))return reply(packet,undefined,"Fixture ancillary response.");
      const results=packet.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(b=>b.type==="tool_result"&&b.tool_use_id===id);
      if(!results.length){assert.equal(++record.issued,1,"Replayed tool request");return reply(packet,step);}
      assert.equal(results.length,1);assert.equal(++record.upstreamFollowUps,1);
      const blocks=results[0].content,images=Array.isArray(blocks)?blocks.filter(v=>v.type==="image"):[];
      record.imagesReceived+=images.length;
      assert.equal(results[0].is_error===true,reject);
      if(reject){assert.equal(record.imagesReceived,0,"Rejected read handed image data to the model");return reply(packet,undefined,final);}
      if(!image)return Response.json({type:"error",error:{type:"authentication_error",message:secret}},{status:401});
      assert.equal(images.length,1);
      const s=images[0].source;assert.equal(s?.type,"base64");assert.equal(typeof s.data,"string");
      if(auto && s.media_type==="image/jpeg"){
        // Stock Claude may optimize images before sending. Verify the decoded
        // size and newly generated pixel marker, not the original PNG encoding.
        const decoded=jpegjs.decode(Buffer.from(s.data,"base64"));
        assert.equal(decoded.width,fixtureWidth);assert.equal(decoded.height,fixtureHeight);
        for(let i=0;i<marker.length;i++){
          const index=(12*fixtureWidth+i*16+8)*4;
          assert.ok(Math.abs(decoded.data[index]-(marker[i]&1?235:20))<20,"Different test image in model input");
        }
      }else{assert.equal(s.media_type,"image/png");assert.equal(s.data===png,true,"Wrong synthetic PNG");}
      if(auto)record.autoImageBytes=Buffer.byteLength(s.data,"base64");
      return reply(packet,undefined,final);
    }catch(e){fault??=e;return Response.json({type:"error",error:{type:"api_error",message:"Synthetic assertion"}},{status:400});}
  }});
  const run=assistant.send(chat.handle,chat.generation,{question:exactQuestion,intent:"screen.help",attachments:[],...(auto&&{operationMode:"auto"})},token)
    .then(value=>({value}),e=>({reason:String(e?.message??e)})).finally(()=>settled=true);
  try{
    const until=Date.now()+60_000;
    while(!settled){
      assert.ok(Date.now()<until,"Timed out waiting for the scoped fixture"); if(fault)throw fault;
      for(const card of await assistant.permissions(chat.handle,chat.generation)){
        if(guard.has(card.id))continue;guard.add(card.id);
        assert.equal(auto,false,"Auto unexpectedly asked to read the image");
        assert.equal(++record.decisionCards,1,"Duplicate permission card");if(!reject)record.approvals++;
        assert.equal(card.label,image?"read":"bash");assert.equal(card.automatic,undefined);
        assert.ok(card.detail?.includes(image?exactFile:step.input.command));assert.equal(await starts(),0);
        await assistant.decide(chat.handle,chat.generation,card.id,!reject);
      }
      await delay(20);
    }
    const {value,reason}=await run;if(fault)throw fault;
    // Record only safe status and counts, never provider text, image bytes or actual tool results.
    const stored=await open(), msg=stored.messages.at(-1),rows=msg?.toolActivity??[];
    assert.ok(!image || !JSON.stringify(stored.messages).includes(png),"Image bytes unexpectedly appeared in visible conversation or Tools");
    assert.equal(stored.messages.filter(m=>m.role==="user"&&m.text===exactQuestion).length,1,"Submitted turn missing or repeated");
    record.savedCompleted=rows.filter(r=>r.state==="completed").length;
    record.started=image?undefined:await starts();
    assert.equal(rows.length,1,"Persisted tool count");assert.equal(rows[0].name,image?"read":"bash");
    if(auto && cwd!==imageTemp){
      assert.ok(rows[0].argument==="…/"+path.basename(exactFile),"Missing temporary Read filename in Tools");
      assert.ok(!JSON.stringify(rows).includes(imageTemp),"Tools stored the private temporary directory");
    }
    assert.equal(rows[0].state,reject?"cancelled":"completed");
    assert.equal(record.decisionCards,auto?0:1);assert.equal(record.approvals,(reject||auto)?0:1);assert.equal(record.issued,1);
    record.finalSaved=Boolean(value&&!reason&&msg?.text.includes(final));
    if(!image){
      assert.equal(record.started,1);
      assert.equal(reason,undefined,"A recorded failure should return the visible chat");
      assert.deepEqual(value?.messages.at(-1),msg,"Reopening lost the result of the approved Bash or the model failure");
      assert.ok(!record.finalSaved && msg.assistantTurnOutcome?.execution!=="succeeded","Upstream failure incorrectly completed the turn");
      assert.equal(msg.assistantTurnOutcome?.history,"notSaved");
      assert.equal(msg.nativeIssue?.kind,"authorization","A verified model authentication failure must have a visible reason");
      assert.equal(msg.nativeIssue?.status,401,"Lost the HTTP status from the model endpoint");
      assert.ok(!JSON.stringify(stored.messages).includes(secret),"Leaked raw provider error");
      record.providerStatus=msg.nativeIssue.status;
    }else{
      assert.equal(record.upstreamFollowUps,1,"Approved inline Read did not reach the test model after the completed tool");
      assert.ok(record.finalSaved,"Missing saved final reply after inline Read");
    }
    assert.equal(record.upstreamFollowUps,1);
    const again=await open();
    assert.deepEqual(again.messages,stored.messages,"Reopening must not run tools or change history");
    assert.equal(await starts(),image?0:1);
    if(scenario==="inlineImage"){
      const nextToken=randomUUID();
      const next=assistant.send(again.handle,again.generation,{question:followQuestion,intent:"screen.help",attachments:[]},nextToken);
      let done=false; const finished=next.then(value=>({value}),error=>({error})).finally(()=>done=true);
      try{
        const expires=Date.now()+60000;
        while(!done){
          assert.ok(Date.now()<expires,"Conversation after approved image did not finish");
          assert.equal((await assistant.permissions(again.handle,again.generation)).length,0,"Replayed permission in later turn");
          await delay(25);
        }
        const {value,error}=await finished;if(error)throw error;
        assert.ok(value && record.resumedRequests===1,"Missing resumed model request");
        const restored=(await open()).messages;
        assert.deepEqual(restored.slice(0,-2),stored.messages);
        assert.deepEqual(restored.at(-1).toolActivity??[],[],"Tools ran again on a text follow-up");
        assert.ok(restored.at(-1).text.includes("Follow-up "+suffix));
        record.resumedFinalSaved=true;
      }finally{if(!done){await assistant.cancel(again.handle,again.generation,nextToken).catch(()=>{});await finished;}}
    }
  }finally{
    if(!settled){await assistant.cancel(chat.handle,chat.generation,token).catch(()=>{});await run;}
    install(undefined);
  }
}

// The incident file was 29,457 UTF-8 bytes in 392 lines and contained a
// Unicode format character. Recreate its shape, not its private contents.
const diagram=(()=>{
  const lines=["<!doctype html><meta charset=utf-8><title>Agenda</title><main>",
    ...Array.from({length:390},(_,i)=>"<section data-stage="+i+">Stage "+i+": review the agenda</section>"),"</main>"];
  lines[1]+="👩\u200d💻<span>two\u200bwords</span>";
  lines[390]+="<!--"+".".repeat(29457-7-Buffer.byteLength(lines.join("\n")+"\n"))+"-->";
  const html=lines.join("\n")+"\n";
  assert.equal(Buffer.byteLength(html),29457);assert.equal(lines.length,392);return html;
})();

/** The native tool actually does the writes; inspect bytes on disk and
 * persisted receipts rather than trusting the model's confirmation. */
async function exerciseWrite({assistant,open,cwd,question,record,install,auto}){
  const suffix=randomUUID(), token=randomUUID(), exactQuestion=question+" Write native HTML fixture "+suffix;
  const final="HTML fixture complete "+suffix;
  const small="<!doctype html><title>Small diagram</title>\n",large="<html>\n"+diagram.replace(/\p{Cf}/gu,"").repeat(3)+"</html>\n";
  const invalidCanary="fixture-private-write-argument-"+suffix;
  const nested=auto?"generated/diagrams/native-small-diagram.html":"review/diagrams/review-agenda.html";
  const specs=auto?[[null,null,false],[nested,small,true],["postmortems-agenda-diagram.html",diagram,true],["large-agenda.html",large,true]]:
    [[nested,diagram,false],[nested,diagram,true]];
  const steps=specs.map(([name,content],i)=>({id:"toolu_fixture_write_"+i+"_"+suffix.replaceAll("-",""),name:"Write",
    input:name ? {file_path:path.join(cwd,name),content} : {not_a_write_parameter:invalidCanary}}));
  for(const step of steps) if(step.input.file_path) await assert.rejects(readFile(step.input.file_path),{code:"ENOENT"});
  const issued=new Set(),decided=new Set(),processed=new Set(),chat=await open();
  let settled=false,err;
  Object.assign(record,{issued:0,manualDecisions:0,savedCompleted:0});
  install({async respond(packet,foreground){
    try{
      if(!foreground||!JSON.stringify(packet.messages).includes(exactQuestion))
        return reply(packet,undefined,"Fixture ancillary response.");
      const results=packet.messages.flatMap(m=>Array.isArray(m.content)?m.content:[])
        .filter(b=>b.type==="tool_result"&&steps.some(s=>b.tool_use_id===s.id));
      assert.deepEqual(results.map(b=>b.tool_use_id),steps.slice(0,results.length).map(s=>s.id));
      for(const [i,result] of results.entries()){
        if(processed.has(i))continue;
        const [name,content,allow]=specs[i],file=steps[i].input.file_path;
        assert.equal(!result.is_error,allow,"Wrong native Write result for "+name);
        if(allow)assert.ok(await readFile(file,"utf8")===content,"Wrong saved HTML: "+name);
        else if(file) await assert.rejects(readFile(file),{code:"ENOENT"});
        else for(const step of steps.slice(1)) await assert.rejects(readFile(step.input.file_path),{code:"ENOENT"});
        processed.add(i);
      }
      const next=steps[results.length]; if(next){assert.ok(!issued.has(next.id),"Repeated native Write");issued.add(next.id);record.issued++;}
      return reply(packet,next,final);
    }catch(e){err=e;return Response.json({type:"error",error:{type:"api_error",message:"Synthetic assertion"}},{status:400});}
  }});
  const send=assistant.send(chat.handle,chat.generation,{question:exactQuestion,intent:"screen.help",attachments:[],...(auto&&{operationMode:"auto"})},token)
    .then(value=>({value}),e=>({reason:e.message})).finally(()=>settled=true);
  try{
    const until=Date.now()+60_000;
    while(!settled){
      if(err)throw err;assert.ok(Date.now()<until,"Timed out waiting for native Write");
      for(const card of await assistant.permissions(chat.handle,chat.generation)){
        if(decided.has(card.id))continue;const i=decided.size;decided.add(card.id);
        if(!card.automatic)record.manualDecisions++;
        assert.equal(card.automatic,auto?true:undefined);assert.equal(card.label,"file.edit");
        const index=auto?specs.findIndex(([name])=>name===card.path):i;
        assert.ok(index>=0&&index<steps.length);assert.equal(card.path,specs[index][0]);
        await assert.rejects(readFile(steps[index].input.file_path),{code:"ENOENT"});
        if(card.path===nested)await assert.rejects(lstat(path.dirname(steps[index].input.file_path)),{code:"ENOENT"});
        if(!auto){
          assert.ok(!/[\u200b\u200d]/u.test(card.detail),"Invisible characters in displayed diff");
          for(const code of ["200B","200D"])assert.match(card.detail,new RegExp("(?:U\\+|\\\\u\\{?)"+code,"i"),"Missing visible code point in displayed diff");
        }
        await assistant.decide(chat.handle,chat.generation,card.id,specs[index][2]);
      }
      await delay(20);
    }
    const response=await send;if(err)throw err;assert.ok(response.value);
    const stored=await open(),last=stored.messages.at(-1);
    assert.equal(issued.size,steps.length);assert.equal(record.manualDecisions,auto?0:2);
    assert.ok(last.text.includes(final),"Final response not saved");record.finalSaved=true;
    assert.equal(last.toolActivity.length,steps.length);
    for(const [i,row] of last.toolActivity.entries()){
      const [name,content,allow]=specs[i];
      assert.equal(row.name,"file.edit");assert.equal(row.argument,name??undefined);
      const receipt=JSON.parse(row.receipt);
      assert.equal(receipt.path,name??undefined);assert.equal(receipt.tool,"Write");
      if(!name){assert.equal(row.state,"failed");assert.equal(receipt.reason,"missing-write-arguments");record.invalidWriteReason=receipt.reason;continue;}
      if(!allow){assert.equal(row.state,"cancelled");assert.equal(receipt.reason,"not-approved");continue;}
      assert.equal(row.state,"completed");assert.equal(receipt.completed,true);
      assert.ok(await readFile(steps[i].input.file_path,"utf8")===content);record.savedCompleted++;
    }
    assert.ok(!JSON.stringify(last.toolActivity).includes("<!doctype html>"),"HTML content stored as tool metadata");
    assert.ok(!JSON.stringify(last.toolActivity).includes(invalidCanary),"Bad model argument leaked into tool activity");
  }finally{if(!settled){await assistant.cancel(chat.handle,chat.generation,token).catch(()=>{});await send;}install(undefined);}
}
