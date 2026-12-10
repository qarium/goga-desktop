// The model is synthetic, not the worker, original prompt, tool, or native
// inbox. Deliberately keep one ordinary HTTP response open until Desktop
// confirms admission of BOTH instructions. This distinguishes admission from
// waiting for delivery at the next native step; a second send cannot pass.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {readFile} from "node:fs/promises";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";

export function liveSteeringFixture(workdir) {
  const original="Start a diagram of the sample workflow "+randomUUID();
  const text=["Use the dark design "+randomUUID(),"Use an amber accent "+randomUUID()];
  const ids=text.map(()=>randomUUID()),ticket=randomUUID(),first=Promise.withResolvers(),release=Promise.withResolvers();
  const bashId="live_steer_shell", proof=randomUUID(), outputFile="native-live-steer-starts";
  const final="Rendered the corrected design: "+text.join(" / ");
  let calls=0,sends=0,active=false,modelSawBoth=false;

  async function timeout(p,what){
    const stop=new AbortController();
    try{
      // Test watchdog only; never changes Desktop or the native turn lifetime.
      return await Promise.race([p,delay(10000,null,{ref:false,signal:stop.signal}).then(()=>{throw Error(what);})]);
    }finally{stop.abort();}
  }
  return {
    async model(input,completions) {
      const users=input.filter(x=>x.role==="user").map(x=>JSON.stringify(x.content)).join("\n");
      assert.ok(users.includes(original),"Wrong original session in live steering test");
      if(++calls===1) {
        assert.ok(text.every(x=>!users.includes(x)),"Steering must not be present in the original model request");
        first.resolve(); await release.promise;
        return {action:{id:bashId,tool:"shell",args:{command:"printf '%s\\n' "+proof+" >> ./"+outputFile+"; printf '%s\\n' "+proof}}};
      }
      assert.equal(calls,2,"A steer triggered a duplicate model follow-up");
      const results=input.filter(x=>(completions?x.role==="tool":x.type==="function_call_output") &&
        (completions?x.tool_call_id:x.call_id)==="call_"+bashId);
      assert.equal(results.length,1);
      assert.ok(JSON.stringify(results[0]).includes(proof),"No actual Bash receipt");
      modelSawBoth=active && users.indexOf(text[0])<users.indexOf(text[1]) &&
        text.every(x=>users.split(x).length===2);
      return {text:modelSawBoth?final:"No matching correction in the original turn."};
    },
    async run({api,chat,reopen}) {
      const prompt=question=>({question,intent:"screen.help",attachments:[],operationMode:"auto"});
      sends++;active=true;
      const ongoing=api.send(chat.handle,chat.generation,prompt(original),ticket).finally(()=>{active=false;});
      const early=ongoing.then(()=>{throw Error("Original turn completed while the model response was held");});
      // The normal completion also settles this sentinel after the races have finished.
      void early.catch(()=>{});
      const admissions=[];
      try{
        await timeout(Promise.race([first.promise,early]),"Model never received the original prompt");
        for(const [n,message] of text.entries()){
          admissions.push(await timeout(Promise.race([
            api.steer(chat.handle,chat.generation,ticket,ids[n],prompt(message)),early,
          ]),"Steering stayed in the composer until a model response instead of being admitted to the native inbox"));
        }
        assert.deepEqual(admissions,["admitted","admitted"],"Admission is not model delivery");
        const accepted=(await reopen()).messages.find(m=>m.role==="user" && m.text===original);
        assert.deepEqual(accepted?.followUps?.map(x=>[x.id,x.text,x.delivery]),ids.map((id,i)=>[id,text[i],"waiting"]),
          "Both instructions must be visible, ordered, and pending *inside* the original chat");
      } finally { release.resolve(); void ongoing.catch(()=>{}); }
      const complete=await ongoing, saved=await reopen(), msg=complete.messages.at(-1);
      assert.equal(modelSawBoth,true,"The model did not receive both instructions exactly once before finishing the original turn");
      assert.equal(msg?.text,final);
      assert.deepEqual(complete.messages.map(x=>x.role),["user","assistant"],"Steering started another user turn");
      assert.deepEqual(complete.messages[0].followUps?.map(x=>[x.id,x.text,x.delivery]),ids.map((id,i)=>[id,text[i],undefined]));
      assert.deepEqual(msg.toolActivity?.map(r=>[r.name,r.state]),[["shell","completed"]]);
      assert.equal(await readFile(path.join(workdir,outputFile),"utf8"),proof+"\n","Native Bash was missing or replayed");
      assert.deepEqual(saved.messages,complete.messages);
      return {scope:"primary",mode:"auto",sends,admittedBeforeResponse:admissions.length,
        receivedInOrder:modelSawBoth,modelRequests:calls,bashStarts:1,reopened:true};
    },
  };
}
