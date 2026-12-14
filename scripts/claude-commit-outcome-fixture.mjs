// Real approved Bash, Git, and Claude ACP. Only inference uses the existing
// local Messages fixture. The transient test project already has a base commit.
import assert from "node:assert/strict";
import {execFileSync} from "node:child_process";
import {randomUUID} from "node:crypto";
import {setTimeout as delay} from "node:timers/promises";
import {reply} from "./claude-custom-turn-fixture.mjs";

export async function exerciseClaudeCommitOutcome({assistant,chat,cwd,question,install,reopenCold}){
  const git=(...args)=>execFileSync("/usr/bin/git",["-C",cwd,...args],{encoding:"utf8"}).trim();
  const initial=git("rev-parse","HEAD"), nonce=randomUUID(), id="toolu_"+nonce.replaceAll("-","");
  const exactQuestion=question+" Commit fixture "+nonce, final="Commit saved "+nonce,token=randomUUID();
  const command="git -c user.name=Fixture -c user.email=fixture@example.invalid -c commit.gpgSign=false -c core.hooksPath=/dev/null commit --allow-empty -m fixture-"+nonce;
  const newCommits=()=>Number(git("rev-list","--count",initial+"..HEAD"));
  let issued=0, observed=0, fault,settled=false;
  install({respond(packet,foreground){
    try{
      if(!foreground||!JSON.stringify(packet.messages).includes(exactQuestion))return reply(packet,undefined,"Ancillary response.");
      const results=packet.messages.flatMap(m=>m.role==="user"&&Array.isArray(m.content)?m.content:[]).filter(b=>b.type==="tool_result"&&b.tool_use_id===id);
      if(!results.length){
        assert.equal(++issued,1,"Commit was requested more than once");
        return reply(packet,{id,name:"Bash",input:{command}});
      }
      assert.equal(results.length,1);assert.notEqual(results[0].is_error,true);
      assert.ok(JSON.stringify(results[0].content).includes(nonce),"Commit output did not reach Claude");
      assert.equal(++observed,1);
      return reply(packet,undefined,final);
    }catch(error){fault=error;return Response.json({type:"error",error:{type:"api_error",message:"Synthetic assertion"}},{status:400});}
  }});
  const ids=new Set(),send=assistant.send(chat.handle,chat.generation,{question:exactQuestion,intent:"screen.help",attachments:[]},token)
    .then(value=>({value}),error=>({error})).finally(()=>settled=true);
  try{
    const until=Date.now()+60_000;
    while(!settled){
      if(fault)throw fault;
      assert.ok(Date.now()<until,"Timed out waiting for the commit");
      for(const card of await assistant.permissions(chat.handle,chat.generation)){
        if(ids.has(card.id))continue;
        assert.equal(ids.size,0);ids.add(card.id);
        assert.equal(card.label,"bash");assert.equal(card.automatic,undefined);assert.ok(card.detail?.includes(command));
        assert.equal(newCommits(),0);await assistant.decide(chat.handle,chat.generation,card.id,true);
      }
      await delay(25);
    }
    const {error}=await send;if(fault)throw fault;if(error)throw error;
    assert.equal(newCommits(),1);
    const head=git("rev-parse","HEAD"), restored=await reopenCold(), msg=restored.messages.at(-1);
    assert.equal(restored.messages.length,2);assert.equal(restored.messages[0].text,exactQuestion);
    assert.equal(msg.text,final);assert.deepEqual(msg.assistantTurnOutcome,{execution:"succeeded",history:"saved"});
    assert.equal(msg.toolActivity.length,1); const row=msg.toolActivity[0];
    assert.equal(row.name,"bash");assert.equal(row.state,"completed");assert.ok(row.argument?.includes(command));
    const receipt=JSON.parse(row.receipt);assert.equal(receipt.operation,"bash");assert.equal(receipt.exitCode,0);
    assert.ok(receipt.output.includes(head.slice(0,7)),"Persisted output is not the actual Git result");
    assert.equal(ids.size,1);assert.equal(issued,1);assert.equal(observed,1);
    assert.equal(git("rev-parse","HEAD"),head);assert.equal(newCommits(),1);
    return {approvals:ids.size,commits:newCommits(),resumedToolCalls:0,exitCode:receipt.exitCode,stdoutMatchesCommit:true,
      coldReopened:true,execution:msg.assistantTurnOutcome.execution,history:msg.assistantTurnOutcome.history};
  }finally{
    if(!settled){await assistant.cancel(chat.handle,chat.generation,token).catch(()=>{});await send;}
    install(undefined);
  }
}
