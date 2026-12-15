import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";
import * as traceApi from "../src/host/assistant/assistant-debug-trace";
import { AssistantDomain, type AgentTransport } from "../src/host/assistant/domain";
import { ClaudeModelHttpError, ClaudeTurnFailure } from "../src/host/assistant/inference-error";
import { LEGACY_CLAUDE_ACCOUNT_ID } from "../src/shared/assistant";

const crypto = {seal:(v:string)=>Buffer.from(v).toString("base64"),
  open:(v:string)=>Buffer.from(v,"base64").toString()};
const question={prompt:"Which change should be committed?",context:"Choose the scope; executing Git is a separate decision.",
  mode:"single" as const,options:[{id:"one",label:"Selected change"},{id:"all",label:"All changes"}],allowCustom:false};
const connections = [
  {name:"Account",agent:"claude",auth:"claude-account",endpoint:"",model:"",claudeNativeAccountId:LEGACY_CLAUDE_ACCOUNT_ID},
  {name:"Custom",agent:"claude",auth:"claude-custom",endpoint:"https://model.example/v1",model:"fixture"},
] as const;
for (const connection of connections) {
  const scenarios = ["before-terminal","after-terminal","success","reject",
    ...(connection.auth==="claude-custom" ? ["relay-401","untrusted-401"] as const : [])] as const;
  it.each(scenarios)(`${connection.auth}: %s with command consent and a cold reopen`, async scenario => {
    const httpFailure=scenario==="relay-401" || scenario==="untrusted-401";
    const noAnswer=scenario==="before-terminal" || httpFailure;
    const rejected=scenario==="reject", askQuestion=scenario==="success"||rejected;
    const diagnostic=scenario!=="after-terminal";

    const finalText=rejected?"No commit was made.":"Committed the change.";
    const root=await mkdtemp(path.join(await realpath(tmpdir()),"goga-claude-turn-outcomes-"));
    const cwd=path.join(root,"repo"), profile=path.join(root,"home");
    const env={HOME:root,PATH:process.env.PATH,GIT_CONFIG_GLOBAL:"/dev/null",GIT_CONFIG_NOSYSTEM:"1"};
    const git=(...args:string[])=>execFileSync("git",args,{cwd,env,encoding:"utf8",stdio:["ignore","pipe","pipe"]}).trim();
    const args=["-c","user.name=Fixture","-c","user.email=fixture@example.invalid","-c","commit.gpgSign=false",
      "-c","core.hooksPath=/dev/null","commit","--allow-empty","-m","Fixture"];
    const command="git "+args.map(arg=>"'"+arg+"'").join(" ");
    const scope={projectId:"fixture",year:"2026",topic:"fixture",branch:"fixture",contextId:"ctx-"+"a".repeat(64),revision:randomUUID()};
    const detail="Working directory: "+JSON.stringify(cwd)+"\n\n"+command;
    let domain:AssistantDomain|undefined, launches=0;
    try {
      await mkdir(cwd); await mkdir(profile); git("init","-q");
      traceApi.configureAssistantDebugTrace(profile,diagnostic);
      const {dev,ino}=await lstat(cwd,{bigint:true});
      // Replace only the model/ACP endpoint. The Desktop consent card, on-disk
      // chat, outcome records, working directory, and Git command are real.
      const ask=vi.fn<AgentTransport["ask"]>(async (p,wire,_history,signal,tools,workdir,interaction,preview)=>{
        expect(p.auth).toBe(connection.auth);
        expect(tools).toBeUndefined(); expect(workdir?.path).toBe(cwd);
        const native=wire.claudeNative!, session=wire.claudeSession!;
        expect(native).toBeDefined(); expect(session).toBeDefined();
        if(askQuestion){
          const answer=await interaction!.ask(question,signal);
          expect(answer).toMatchObject({action:"accept",optionIds:["one"]});
        }
        native.tool({toolCallId:"git-1",name:"bash",state:"running",argument:command});
        if(await native.approve({label:"bash",detail,mutates:true,bashPreview:"command"},signal,"git-1")){
          launches++;
          const result=git(...args);
          native.tool({toolCallId:"git-1",name:"bash",state:"completed",argument:command,result,exitCode:0});
        }else{
          native.tool({toolCallId:"git-1",name:"bash",state:"cancelled",argument:command});
        }
        if(scenario==="relay-401") throw new ClaudeModelHttpError(401);
        if(scenario==="untrusted-401") throw Object.assign(new Error("fake HTTP 401 with private-adapter-marker"),
          {issue:{kind:"authorization",status:401}});
        preview?.(finalText);
        if(scenario==="before-terminal") throw new ClaudeTurnFailure("runtimeClosed");
        await session.executionOutcome?.("succeeded", finalText);
        if(scenario==="after-terminal") throw new ClaudeTurnFailure("runtimeClosed");
        session.stage({ownerKey:"a".repeat(64),sessionId:randomUUID()});
        return finalText;
      });
      const make=()=>new AssistantDomain(profile,crypto,async()=>"fixture",{
        ask,supportsClaudeNativeSessions:true,supportsClaudeCustomSessions:true,
        supportsClaudeStockWorkspace:true,supportsClaudeCustomStockWorkspace:true,supportsUserQuestions:true,
        probe:async()=>({available:true,message:"fixture"}),
      },undefined,undefined,undefined,undefined,async()=>({path:cwd,dev,ino}),undefined,
      {prepare:vi.fn(),execute:vi.fn()},undefined,async()=>true,undefined,{shell:async()=>({env:{},secrets:[]}),demo:async()=>undefined});
      domain=make();
      const row=await domain.saveConnection(connection);
      const chat=await domain.open(scope,row.id);
      const send=domain.send(chat.handle,chat.generation,{question:"Commit exactly once",intent:"screen.help",attachments:[]},randomUUID());
      // Observe both success and failure immediately; either path must retain
      // the original command and may never consume a second approval.
      const settled=send.then(value=>({ok:true,value}),()=>({ok:false}));
      if(askQuestion){
        const clarify=await vi.waitFor(async()=>{
          const q=await domain!.pendingQuestion(chat.handle,chat.generation);
          expect(q).toMatchObject(question);
          return q!;
        });
        expect(await domain.permissions(chat.handle,chat.generation)).toEqual([]);
        expect(git("rev-list","--all","--count")).toBe("0");
        await domain.answerQuestion(chat.handle,chat.generation,clarify.id,{action:"accept",optionIds:["one"]});
      }
      const card=await vi.waitFor(async()=>{
        const list=await domain!.permissions(chat.handle,chat.generation);
        expect(list).toHaveLength(1);
        return list[0]!;
      });
      expect(card).toMatchObject({label:"bash",detail,mutates:true});
      expect(launches).toBe(0); expect(git("rev-list","--all","--count")).toBe("0");
      expect(await domain.pendingQuestion(chat.handle,chat.generation)).toBeNull();
      await domain.decide(chat.handle,chat.generation,card.id,!rejected);
      const end=await settled;
      if(scenario==="success" || rejected || httpFailure)expect(end.ok).toBe(true);
      const count=rejected?"0":"1";
      expect(git("rev-list","--all","--count")).toBe(count);
      const hash=rejected?undefined:git("rev-parse","HEAD");
      domain.dispose(); domain=make();
      const reopened=await domain.open(scope,row.id);
      expect(reopened.messages).toHaveLength(2);
      const last=reopened.messages.at(-1)!;
      expect(last.toolActivity).toHaveLength(1);
      const action=last.toolActivity![0]!;
      expect(action).toMatchObject({name:"bash",state:rejected?"cancelled":"completed",argument:command});
      if(hash)expect(JSON.parse(action.receipt!)).toMatchObject({operation:"bash",exitCode:0,output:expect.stringContaining(hash.slice(0,7))});
      if(rejected)expect(action.receipt).toBeUndefined();
      expect(last.assistantTurnOutcome).toEqual({execution:noAnswer?"unconfirmed":"succeeded",
        history:scenario==="success"||rejected?"saved":"notSaved"});
      if(!noAnswer)expect(last.text).toBe(finalText);
      if(httpFailure){
        expect("value" in end && end.value?.messages.at(-1)).toEqual(last);
        expect(last.text).toBe("");
        expect(last.nativeIssue).toEqual(scenario==="relay-401" ? {kind:"authorization",status:401} : undefined);
        expect(reopened.retry).toBeUndefined(); expect(reopened.recovery).toBeUndefined();
        expect(JSON.stringify(reopened)).not.toContain("private-adapter-marker");
      }
      expect(await domain.permissions(reopened.handle,reopened.generation)).toEqual([]);
      expect(await domain.pendingQuestion(reopened.handle,reopened.generation)).toBeNull();
      expect(ask).toHaveBeenCalledOnce(); expect(launches).toBe(rejected?0:1);
      expect(git("rev-list","--all","--count")).toBe(count);
      if(hash)expect(git("rev-parse","HEAD")).toBe(hash);
      await traceApi.flushAssistantDebugTrace();
      const log=path.join(profile,"assistant-debug","events.jsonl");
      if (!diagnostic) await expect(lstat(log)).rejects.toMatchObject({code:"ENOENT"});
      else {
        const serialized=await readFile(log,"utf8");
        const events=serialized.trim().split("\n").map(line=>JSON.parse(line) as Record<string,unknown>)
          .filter(row=>typeof row.event==="string" && row.event.startsWith("claude."));
        const vote=events.find(e=>e.event==="claude.permission" && e.stage==="grant");
        expect(vote).toMatchObject({decision:rejected?"not-granted":"allowed"});
        expect(vote!.callId).toEqual(expect.any(String));
        expect(events).toContainEqual(expect.objectContaining({event:"claude.tool",
          stage:"ledger",callId:vote!.callId,tool:"bash",state:rejected?"cancelled":"completed",
          ...(rejected?{}:{exitCode:0})}));
        expect(events).toContainEqual(expect.objectContaining({event:"claude.history",
          state:last.assistantTurnOutcome!.history}));
        expect(new Set(events.map(row=>row.turnId)).size).toBe(1);
        expect(events.every(row=>!!row.turnId && row.route===connection.auth)).toBe(true);
        for(const sensitive of [command,"git-1", cwd, finalText, "Commit exactly once", "fixture@example.invalid"])
          expect(serialized).not.toContain(sensitive);
      }
    } finally {await traceApi.flushAssistantDebugTrace(); traceApi.configureAssistantDebugTrace(profile,false); domain?.dispose(); await rm(root,{recursive:true,force:true});}
  });
}
