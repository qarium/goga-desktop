import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {lstat} from "node:fs/promises";
import path from "node:path";
import {setTimeout as sleep} from "node:timers/promises";
import {reply} from "./claude-custom-turn-fixture.mjs";

// Real native Bash/ACP and Desktop. Only the selected model is a fixture:
// after a rejected invocation its normal end_turn intentionally contains no
// visible reply. This is neither a user-initiated Stop nor a provider error.
export async function exerciseClaudeEmptyTurn({assistant,open,cwd,question,record,install}){
  const nonce=randomUUID(), token=randomUUID(), chat=await open();
  const exactQuestion=question+" Empty completion "+nonce;
  const marker=path.join(cwd,".denied-command-"+nonce), untouched=()=>assert.rejects(lstat(marker),{code:"ENOENT"});
  const step={id:"toolu_cancel_"+nonce.replaceAll("-",""),name:"Bash",input:{command:"printf x >> "+JSON.stringify(marker)}};
  const seen=new Set(); let issued=0,rejected=false,settled=false,fault;
  await untouched();
  install({respond(packet,foreground){
    try {
      if(!foreground || !JSON.stringify(packet.messages).includes(exactQuestion))return reply(packet,undefined,"Ancillary response.");
      const results=packet.messages.flatMap(m=>m.role==="user" && Array.isArray(m.content)?m.content:[]).filter(b=>b.tool_use_id===step.id);
      if(!results.length){assert.equal(++issued,1,"Rejected Bash must not be replayed");return reply(packet,step);}
      assert.equal(results.length,1);assert.equal(results[0].is_error,true);rejected=true;
      return reply(packet,undefined," ");
    }catch(e){fault=e;return Response.json({type:"error",error:{type:"api_error",message:"Fixture failed"}},{status:400});}
  }});
  const send=assistant.send(chat.handle,chat.generation,{question:exactQuestion,intent:"screen.help",attachments:[]},token)
    .then(value=>({value}),error=>({error})).finally(()=>settled=true);
  try {
    const until=Date.now()+60_000;
    while(!settled){
      if(fault)throw fault;assert.ok(Date.now()<until,"Timed out waiting for native Bash/turn completion");
      for(const card of await assistant.permissions(chat.handle,chat.generation)){
        if(seen.has(card.id))continue;
        assert.equal(seen.size,0);assert.equal(card.label,"bash");assert.equal(card.automatic,undefined);
        assert.ok(card.detail.includes(step.input.command));seen.add(card.id);await untouched();
        await assistant.decide(chat.handle,chat.generation,card.id,false);
      }
      await sleep(5);
    }
    const {value,error}=await send;if(fault)throw fault;if(error)throw error;
    assert.ok(rejected);assert.equal(issued,1);assert.equal(seen.size,1);await untouched();
    for(const view of [value,await open()]){
      const m=view.messages.at(-1);assert.equal(m.claudeFailure,"noAnswer");
      assert.equal(m.text.trim(),"","An empty Claude reply must not be replaced with assistant prose");
      assert.deepEqual(m.assistantTurnOutcome,{execution:"unconfirmed",history:"notSaved"});
      assert.equal(m.nativeInterruption,undefined);assert.equal(m.toolActivity?.length,1);
      assert.equal(m.toolActivity[0].name,"bash");assert.equal(m.toolActivity[0].state,"cancelled");assert.equal(view.retry,undefined);
    }
    await untouched();assert.equal(issued,1);
    Object.assign(record,{issued,manualRejections:seen.size,commandStarts:0,assistantReason:"noAnswer",savedState:"cancelled",reopened:true});
  } finally {
    if(!settled){await assistant.cancel(chat.handle,chat.generation,token).catch(()=>{});await send;}
    install(undefined);
  }
}
