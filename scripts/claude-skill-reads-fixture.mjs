// Optional packaged skill contract: only trained model responses are simulated.
// ACP, native Read, per-call decisions and all three local Git pulls are real.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {mkdir,writeFile,readFile,realpath} from "node:fs/promises";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";
import {reply} from "./claude-custom-turn-fixture.mjs";

export async function createClaudeSkillReadsFixture({root,home,AssistantSkillLibrary}){
  const origin=path.join(root,"skill-origin"),checkout=path.join(root,"skill-checkout");
  const git=(cwd,...args)=>execFileSync("/usr/bin/git",["-C",cwd,"-c","core.hooksPath=/dev/null",
    "-c","commit.gpgsign=false","-c","user.name=Fixture","-c","user.email=fixture@example.invalid",...args],{stdio:"pipe"});
  await mkdir(origin);
  git(origin,"init");await writeFile(path.join(origin,"SKILL.md"),"original-"+randomUUID());
  git(origin,"add","SKILL.md");git(origin,"commit","-qm","Initial");git(root,"clone",origin,checkout);
  const library=new AssistantSkillLibrary(home);
  const chosen=await library.pick(checkout);await library.add(chosen.id,"Repository skills");
  const canaries=[],observed=[],decisions=new Set();
  let slot,failure;
  const builtinTask="Report which skill was invoked, without taking other actions.", builtinQuestion="/goga-demonstration "+builtinTask;
  const ignoredQuestion="/skill-checkout Check the status", ignoredText="The current status was checked.";
  let externalQuestion;
  const report={sourceRegistrations:1,priorTurnsWithoutRead:0,gitPulls:0,approvedReads:0,rejectedReads:0,builtinCalls:0,builtinResults:0};
  return {library,report,
    async respond(packet,foreground){
      if(!packet.tools?.length)return reply(packet,undefined,"Title");
      try {
        const sys=typeof packet.system==="string"?packet.system:packet.system.map(x=>x.text).join("\n");
        assert.ok(!sys.includes(checkout),"The model received a source path");
        assert.ok(!sys.includes("/readable-user-skills/"),"The retained system instructions have an expiring file locator");
        const lastPacket=packet.messages.flatMap(m=>m.role!=="user"?[]:typeof m.content==="string"?[m.content]:
          Array.isArray(m.content)?m.content.filter(x=>x.type==="text").map(x=>x.text):[]).flatMap(text=>{
          try{const obj=JSON.parse(text);return Array.isArray(obj.availableUserSkills)?[obj]:[]}catch{return []}
        }).at(-1);
        if(lastPacket?.question===ignoredQuestion){
          assert.equal(lastPacket.explicitSkill?.call?.name,"Read");
          return reply(packet,undefined,ignoredText); // deliberately ignore the requested skill
        }
        if(lastPacket?.question===builtinQuestion){
          assert.deepEqual(lastPacket.explicitSkill?.call,{name:"Skill",input:{skill:"goga-desktop:goga-demonstration",args:builtinTask}});
          const result=packet.messages.flatMap(m=>Array.isArray(m.content)?m.content:[]).find(x=>x.type==="tool_result" && x.tool_use_id==="toolu_fixture_builtin");
          if(result){assert.ok(!result.is_error);report.builtinResults++;return reply(packet,undefined,"Built-in skill completed.");}
          assert.equal(report.builtinCalls++,0,"Bundled skill invoked twice");
          return reply(packet,{id:"toolu_fixture_builtin",...lastPacket.explicitSkill.call});
        }
        if(!foreground)return reply(packet,undefined,"Title");
        assert.equal(lastPacket?.question,externalQuestion,"The slash command and its task must reach the model unchanged");
        const advertised=lastPacket?.availableUserSkills.find(row=>row.folder==="Repository skills")?.file_path;
        assert.deepEqual(lastPacket.explicitSkill?.call,{name:"Read",input:{file_path:advertised}});
        assert.equal(lastPacket.explicitSkill?.args,externalQuestion.substring(externalQuestion.indexOf(" ")+1));
        assert.ok(advertised?.startsWith(path.join(root,"app-tmp")+path.sep) && await realpath(advertised)===advertised,
          "Current turn's exact isolated native Read slot missing from the model");
        if(slot)assert.equal(slot,advertised);else slot=advertised;
        const results=packet.messages.flatMap(m=>m.role==="user"&&Array.isArray(m.content)?m.content:[]).filter(x=>x.type==="tool_result" && x.tool_use_id?.startsWith("toolu_fixture_read_"));
        if(results.length){
          const last=results.at(-1);
          observed.push({error:!!last.is_error,body:JSON.stringify(last.content)});
        }
        if(results.length===3)return reply(packet,undefined,"Native skill reads complete.");
        const j=results.length;assert.equal(j,report.gitPulls,"Unexpected extra model invocation or replay");
        const marker="fresh-"+randomUUID();canaries.push(marker);
        await writeFile(path.join(origin,"SKILL.md"),marker);
        git(origin,"commit","-qam","Update");git(checkout,"pull","--ff-only");report.gitPulls++;
        return reply(packet,{id:"toolu_fixture_read_"+j,...lastPacket.explicitSkill.call});
      }catch(error){failure=error;return reply(packet,undefined,"Fixture failed.");}
    },
    async exercise(assistant,chat,turnToken,prompt,reopen){
      // Create and finish a real turn without loading a skill. Reopening the
      // same Desktop chat must offer a current native Read locator, not the
      // previous process's cleaned private directory.
      await assistant.send(chat.handle,chat.generation,{...prompt,question:builtinQuestion,operationMode:"auto"},randomUUID());
      if(failure)throw failure;
      assert.equal(report.builtinCalls,1);assert.equal(report.builtinResults,1);
      assert.equal(report.gitPulls,0);
      chat=await reopen();
      assert.equal(chat.messages.filter(m=>m.role==="user").at(-1)?.text,builtinQuestion);
      assert.equal(chat.messages.at(-1)?.text,"Built-in skill completed.");
      report.priorTurnsWithoutRead++;
      let settled=false;
      externalQuestion="/skill-checkout "+prompt.question;
      const run=assistant.send(chat.handle,chat.generation,{...prompt,question:externalQuestion},turnToken).finally(()=>settled=true);
      run.catch(()=>{});
      for(const deadline=Date.now()+65000;!settled;){
        if(failure)throw failure;
        assert.ok(Date.now()<deadline,"Native Read or permission did not finish");
        for(const card of await assistant.permissions(chat.handle,chat.generation)){
          if(decisions.has(card.id))continue;
          assert.equal(card.label,"read");assert.equal(JSON.parse(card.detail).file_path,slot);
          assert.equal(await readFile(slot,"utf8"),"","Residual or pre-approval skill text in the native Read slot");
          decisions.add(card.id);const allow=decisions.size<=2;
          await assistant.decide(chat.handle,chat.generation,card.id,allow);
          if(allow)report.approvedReads++;else report.rejectedReads++;
        }
        await delay(20);
      }
      await run;if(failure)throw failure;
      assert.equal(report.gitPulls,3);assert.equal(report.approvedReads,2);assert.equal(report.rejectedReads,1);assert.equal(observed.length,3);
      for(const i of [0,1])assert.ok(!observed[i].error&&observed[i].body.includes(canaries[i]),"The model did not receive the current source on read "+(i+1));
      assert.ok(observed[2].error&&!observed[2].body.includes(canaries[2]),"A rejected read returned new data");
      chat=await reopen();
      assert.equal(chat.messages.filter(m=>m.role==="user").at(-1)?.text,externalQuestion);
      assert.equal(chat.messages.at(-1)?.text,"Native skill reads complete.");
      await assistant.send(chat.handle,chat.generation,{...prompt,question:ignoredQuestion},randomUUID());
      if(failure)throw failure;
      const saved=await reopen(),ignored=saved.messages.at(-1);
      assert.ok(ignored?.text.includes(ignoredText) && ignored.text.includes("/skill-checkout"),
        "The saved answer did not identify which requested native skill was not loaded");
      assert.equal(ignored.toolActivity?.length??0,0,"Ignoring the request may not fabricate a tool receipt");
      report.missingSkillIdentified=1;
    },
  };
}
