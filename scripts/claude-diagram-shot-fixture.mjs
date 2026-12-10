// Real Bash → embedded Chromium → screenshot → stock Read → local model.
// Sending a canned "completed" text, inspecting the screenshot separately, or
// reading a pre-created test PNG cannot satisfy the per-turn visual proof.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {diagramShotFixture} from "./native-diagram-shot-fixture.mjs";
import {reply} from "./claude-custom-turn-fixture.mjs";

export async function exerciseDiagramScreenshot({assistant,open,imageTemp,question,demo,record,install}){
  const uid=randomUUID(),file=path.join(imageTemp,"postmortems-agenda-"+uid+".png");
  const shot=diagramShotFixture({file,connector:"claude"});
  const request=question+" Display this postmortems agenda in the demonstration, read its screenshot and finish. "+uid;
  const steps=[{id:"toolu_render_"+uid,name:"Bash",input:{command:shot.command}},
    {id:"toolu_capture_"+uid,name:"Read",input:{file_path:file}}];
  const before=demo.attaches(),chat=await open(),token=randomUUID();
  Object.assign(record,{bashStarts:0,readStarts:0,imagesReceived:0,manualDecisions:0});
  let final,done=false,fault,hasDiagram=false,phase="first foreground model request";
  install({async respond(packet,foreground){
    try{
      if(!foreground || !packet.messages.some(m=>typeof m.content==="string"?m.content.includes(request):
        Array.isArray(m.content)&&m.content.some(c=>c.type==="text"&&c.text.includes(request))))
        return reply(packet,undefined,"Synthetic ancillary reply.");
      const results=packet.messages.flatMap(m=>Array.isArray(m.content)?m.content:[])
        .filter(b=>b.type==="tool_result"&&steps.some(s=>s.id===b.tool_use_id));
      assert.deepEqual(results.map(b=>b.tool_use_id),steps.slice(0,results.length).map(s=>s.id));
      if(!results.length){assert.equal(++record.bashStarts,1,"Replayed native render");phase="native Bash result";return reply(packet,steps[0]);}
      assert.ok(!results[0].is_error,"Rendering failed: "+String(Array.isArray(results[0].content)?results[0].content.find(c=>c.type==="text")?.text:results[0].content).slice(-420));
      assert.ok(JSON.stringify(results[0].content).includes("Rendered postmortems agenda"));
      assert.equal(demo.attaches()-before,1);
      phase="diagram tab on original browser";await demo.assertDiagram(shot.title);hasDiagram=true;record.liveDiagram=true;
      if(results.length===1){assert.equal(++record.readStarts,1,"Replayed native screenshot Read");phase="native Read result";return reply(packet,steps[1]);}
      assert.ok(!results[1].is_error,"Native screenshot Read failed");
      const media=Array.isArray(results[1].content)?results[1].content.filter(c=>c.type==="image"):[];
      assert.equal(media.length,1);assert.equal(++record.imagesReceived,1);
      assert.equal(media[0].source?.type,"base64");
      const image=Buffer.from(media[0].source.data,"base64"),proof=shot.verify(media[0].source.media_type,image);
      record.autoImageBytes=image.length;
      assert.ok(media[0].source.data.length>512*1024,"Model didn't see a screenshot exceeding the former ACP limit");
      assert.equal(proof,shot.verify("image/png",await readFile(file)),"Model saw a different screenshot");
      record.visualProof=true;
      final="Postmortems agenda displayed and checked: Collect messages → Incident cards → Compose message. Image proof: "+proof;
      phase="persist final answer";return reply(packet,undefined,final);
    }catch(e){fault??=e;return Response.json({type:"error",error:{type:"api_error",message:"Synthetic assertion"}},{status:400});}
  }});
  const send=assistant.send(chat.handle,chat.generation,{question:request,intent:"screen.help",operationMode:"auto",attachments:[]},token)
    .then(value=>({value}),err=>({err})).finally(()=>done=true);
  try{
    const handled=new Set(),expires=Date.now()+90000;
    while(!done){if(fault)throw fault;
      assert.ok(Date.now()<expires,"Diagram turn timed out waiting for "+phase+
        " (Bash="+record.bashStarts+", CDP attaches="+(demo.attaches()-before)+", Read="+record.readStarts+
        ", model images="+record.imagesReceived+")");
      const cards=await assistant.permissions(chat.handle,chat.generation);
      for(const card of cards){
        if(handled.has(card.id))continue;
        if(card.automatic!==true)record.manualDecisions++;
        assert.equal(card.automatic,true,"Auto asked for a manual decision");
        assert.ok(card.label==="bash" && card.detail.includes(shot.command),"Unexpected automatic action");
        handled.add(card.id);await assistant.decide(chat.handle,chat.generation,card.id,true);
      }
      await delay(20);}
    const answer=await send;if(fault)throw fault;
    const stored=await open(),msg=stored.messages.at(-1),rows=msg?.toolActivity??[];
    assert.ok(!answer.err && final && msg.text.includes(final),"No final answer after screenshot: "+(msg?.claudeFailure??"unknown"));
    assert.deepEqual(rows.map(r=>[r.name,r.state]),[["bash","completed"],["read","completed"]]);
    assert.equal(rows[1].argument,"…/"+path.basename(file));record.finalSaved=true;
    const again=await open();assert.deepEqual(again.messages,stored.messages);
    assert.deepEqual([record.bashStarts,record.readStarts,record.imagesReceived,demo.attaches()-before],[1,1,1,1]);record.reopened=true;
  }finally{if(!done){await assistant.cancel(chat.handle,chat.generation,token).catch(()=>{});await send;}
    install(undefined);
    if(hasDiagram) await demo.removeDiagram(shot.title);
  }
}
