// Runs the packaged host, ACP adapter and native Skill against synthetic account
// and custom models. No user profile, real credentials or paid model request.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { localAccountModel } from "./claude-account-model-fixture.mjs";
import { qualifyClaudeModelFixture } from "./claude-packaged-model-fixture.mjs";
import { reply } from "./claude-custom-turn-fixture.mjs";

await qualifyClaudeModelFixture(fileURLToPath(import.meta.url),async ctx=>{
  const {root,entry,scope,createDesktopAssistant,...appOptions}=ctx;
  const config=path.join(root,"account");
  await mkdir(config,{mode:0o700});
  const base="https://fixture.example.org/api/anthropic", token=randomUUID(), accountId=randomUUID();
  for(const auth of ["claude-custom","claude-account"]){
    const account=auth==="claude-account", skill="goga-ui-processes", marker="Выбор и общая строка действий";
    const queries=["Hello "+randomUUID(),"What does the save icon on a YAML file do? "+randomUUID()];
    let step=-1,issued=0,delivered=0,checked=0,failed;
    const respond=(packet)=>{
      try{
        const full=JSON.stringify(packet), foreground=step>=0 && packet.tools?.length && full.includes(queries[step]);
        if(!foreground)return reply(packet,null,"Title");
        checked++;
        assert.ok(full.includes(skill),"Missing screen help ID");
        if(!issued) {
          assert.ok(!full.includes("Explain interface language and autosave"),"An unselected UI description was advertised");
          assert.ok(!full.includes("Explain Home dashboard controls"),"An unselected UI description was advertised");
        }
        assert.ok(!full.includes("ЛИЧНОЕ · НА ЭТОМ КОМПЬЮТЕРЕ"),"An unrelated article reached this question");
        if(!step){assert.ok(!full.includes(marker));return reply(packet,null,"GREETING_OK");}
        if(full.includes(marker)){assert.equal(issued,1);delivered++;return reply(packet,null,"FILE_SAVE_OK");}
        assert.equal(issued++,0,"Repeated skill request without actual article");
        assert.ok(packet.tools.some(tool=>tool.name==="Skill"));
        return reply(packet,{id:"toolu_help_fixture",name:"Skill",input:{skill:"goga-desktop:"+skill}});
      }catch(e){failed=e;return reply(packet,null,"FIXTURE_ERROR");}
    };
    const fixture=account?await localAccountModel({root,home:ctx.home,config,entry,respond,expectedSessions:2,allowModelLookup:true}):undefined;
    const api=await createDesktopAssistant({...appOptions,packaged:true,
      crypto:{seal:s=>Buffer.from(s).toString("base64"),open:s=>Buffer.from(s,"base64").toString("utf8")},
      nativeClaude:{has:async id=>id===accountId,assertConnected:async id=>{assert.equal(id,accountId);return {home:ctx.home,configDirectory:config,username:userInfo().username};}},
      customUpstream:async(url,opts)=>{assert.ok(!account);const u=new URL(url);assert.equal(u.origin,new URL(base).origin);assert.equal(new Headers(opts.headers).get("authorization"),"Bearer "+token);
        if(u.pathname.endsWith("/count_tokens"))return Response.json({input_tokens:42});assert.ok(u.pathname.endsWith("/messages"));return respond(JSON.parse(String(opts.body)));},
      observeClaudeSession:record=>{assert.equal(record.auth,auth);fixture?.assertRouted();},
    });
    try{
      const model=account?(await api.listClaudeNativeModels(accountId)).find(x=>/sonnet|opus/i.test(x.id))?.id:"fixture-model";
      assert.ok(model);
      const {id}=await api.saveConnection({name:auth,auth,agent:"claude",model,...(account?{claudeNativeAccountId:accountId,endpoint:""}:{endpoint:base+"/v1",claudeCustomAuth:"bearer",envPatch:{ANTHROPIC_API_KEY:token}})});
      for(step=0;step<2;step++){
        const chat=await api.open(scope,id);
        const result=await api.send(chat.handle,chat.generation,{question:queries[step],intent:"screen.help",locale:"en",screenContext:{screen:"processes",view:"yaml"},attachments:[]},randomUUID());
        if(failed)throw failed;
        assert.ok(result.messages.at(-1)?.text.includes(step?"FILE_SAVE_OK":"GREETING_OK"),"No checked final answer: "+JSON.stringify(result.messages.at(-1)).slice(0,300));
      }
      assert.ok(checked>=3);assert.equal(issued,1);assert.equal(delivered,1);
      console.log(JSON.stringify({auth,greetingWithoutArticle:true,loadedSkill:skill,approvals:0,reachedNativeModel:true}));
    }finally{api.dispose();await fixture?.close();}
  }
});
