import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { fixturePNG } from "./native-read-image-fixture.mjs";
import { diagramShotFixture } from "./native-diagram-shot-fixture.mjs";

export async function readImageFixture(topic) {
  const reviewed=await Promise.all(["imageRejected","imageApproved"].map(async(id)=>{
    const bytes=fixturePNG(), file=id+".png";
    await writeFile(path.join(topic,file),bytes,{flag:"wx",mode:0o600});
    return {id,tool:"read",path:file,uri:"data:image/png;base64,"+bytes.toString("base64")};
  }));
  const filename="agenda-diagram-"+randomUUID()+".png", file=path.join(topic,filename);
  const diagram=diagramShotFixture({file,connector:"opencode"});
  const shell={id:"drawAgenda",tool:"shell",command:diagram.command,timeout:25_000};
  const read={id:"readAgenda",tool:"read",path:filename};
  const requests=[], formats=new Set(), final=["Image was received "+randomUUID(),undefined];
  const cards=[];
  const outputs=(input,completions)=>input.filter(i=>completions?i.role==="tool":i.type==="function_call_output");
  function findImage(input,step,completions) {
    const id="call_"+step.id; let source,tag;
    const matches=outputs(input,completions).filter(i=>(completions?i.tool_call_id:i.call_id)===id);
    assert.equal(matches.length,1,"No matching native Read result");
    if(completions){
      // Chat Completions attaches the native read media in a user message
      // following its tool response. Never match an image from a previous turn.
      const start=input.indexOf(matches[0]);
      for(const item of input.slice(start+1)){
        if(item.role==="assistant" || item.role==="tool")break;
        if(item.role!=="user" || !Array.isArray(item.content))continue;
        for(const p of item.content) if(p?.type==="image_url"){
          assert.equal(source,undefined,"Duplicate image");
          source=typeof p.image_url==="string"?p.image_url:p.image_url?.url; tag="user/image_url";
        }
      }
    } else {
      assert.ok(Array.isArray(matches[0].output));
      for(const p of matches[0].output)if(p.type==="input_image"){
        assert.equal(source,undefined,"Duplicate image");
        source=p.image_url;tag="function_call_output/input_image";
      }
    }
    assert.ok(typeof source==="string" && source.startsWith("data:image/"),"Model did not receive the image from the matching native Read");
    formats.add(tag);
    return source;
  }
  let autoImageBytes=0, visualReads=0, diagramScreenshot, mediaSample;
  return {
    checkModelRequest(body){
      assert.ok(!body.includes(reviewed[0].uri.split(",")[1]),"Rejected image content reached the model");
    },
    async upstream({input,completions,turn}){
      const group=turn===7?reviewed:[shell,read];
      const ids=outputs(input,completions).map(i=>completions?i.tool_call_id:i.call_id)
        .filter(id=>group.some(s=>"call_"+s.id===id));
      assert.deepEqual(ids,group.slice(0,ids.length).map(s=>"call_"+s.id));
      const action=group[ids.length];
      if(action){
        if(action===read){
          const result=outputs(input,completions).find(i=>(completions?i.tool_call_id:i.call_id)==="call_"+shell.id);
          const receipt=JSON.stringify(completions?result?.content:result?.output);
          assert.ok(receipt?.includes("Rendered postmortems agenda"),"Native shell did not confirm rendering the new demonstration tab: "+receipt?.slice(0,1000));
        }
        assert.ok(!requests.includes(action.id),"The model was asked for a native tool more than once");
        requests.push(action.id);
      }else if(turn===7){
        assert.equal(findImage(input,reviewed[1],completions)===reviewed[1].uri,true,"Wrong reviewed image");
      }else{
        assert.equal(++visualReads,1,"Duplicate screenshot response");
        const uri=findImage(input,read,completions), match=/^data:(image\/(?:png|jpeg));base64,/.exec(uri);
        assert.ok(match,"Invalid native screenshot format");
        const bytes=Buffer.from(uri.slice(match[0].length),"base64");
        const visual=diagram.verify(match[1],bytes);
        assert.equal(typeof visual,"string");assert.ok(visual.length>0);
        final[1]="Visual proof: "+visual;
        assert.equal(diagram.verify("image/png",await readFile(file)),visual,"Returned pixels do not match the new browser tab");
        autoImageBytes=bytes.length;
        mediaSample=uri.slice(Math.floor(uri.length/2),Math.floor(uri.length/2)+72);
      }
      return {action,text:final[turn-7]??"Preparing the demonstration."};
    },
    async run({api,chat,reopen,assertTurn,setTurn,awaitDecision,startDemo}) {
      let demo, attaches;
      for(const [n,group] of [reviewed,[shell,read]].entries()){
        if(n){
          await assert.rejects(readFile(file),{code:"ENOENT"});
          demo=await startDemo();await demo.assertPage();attaches=demo.attaches();
        }
        setTurn(7+n);
        const end=new AbortController(), sent=api.send(chat.handle,chat.generation,{intent:"screen.help",attachments:[],
          question:n?"Show the agenda process as a diagram in the demonstration. Read the screenshot and tell me what you see.":
            "Inspect the reviewed fixture images.",...(n&&{operationMode:"auto"})});
        void sent.then(()=>end.abort(Error("Image turn ended before its review")),e=>end.abort(e));
        if(!n) for(const [i,step] of group.entries()){
          const p=await awaitDecision(api,chat,new Set(cards),end.signal,"read");
          assert.notEqual(p.automatic,true);
          assert.ok(p.detail.includes(step.path));cards.push(p.id);
          await api.decide(chat.handle,chat.generation,p.id,Boolean(i));
        }
        const settled=await sent, last=settled.messages.at(-1);
        assertTurn(last,final[n]);
        assert.deepEqual(last.toolActivity.map(t=>[t.name,t.state]),group.map(s=>[s.tool,s===reviewed[0]?"cancelled":"completed"]));
        const serialized=JSON.stringify(last);
        assert.ok(!serialized.includes("data:image/") && reviewed.every(s=>!serialized.includes(s.uri.split(",")[1])),
          "Image bytes were stored in visible tool activity");
        if(n){
          assert.ok(mediaSample && !serialized.includes(mediaSample),"Screenshot bytes leaked into the saved tool card");
          assert.equal(JSON.parse(last.toolActivity[0].receipt).exitCode,0,"Diagram Shell did not succeed");
          assert.equal(last.toolActivity[1].argument,filename,"Missing screenshot path in Tools");
          assert.equal(demo.attaches()-attaches,1,"Missing or duplicate native Shell CDP connection");
          await demo.assertDiagram(diagram.title);
        }
        const count=requests.length; chat=await reopen();
        assert.deepEqual(chat.messages.at(-1).toolActivity,last.toolActivity);
        assert.equal(chat.messages.at(-1).text,final[n]);
        assert.equal(requests.length,count,"Reopening requested a tool again");
        if(n){
          assert.equal(demo.attaches()-attaches,1);
          diagramScreenshot={bashStarts:1,readStarts:1,imagesReceived:visualReads,autoImageBytes,liveDiagram:true,visualProof:true,
            finalSaved:true,reopened:true,manualDecisions:0};
        }
      }
      assert.deepEqual(requests,[...reviewed,shell,read].map(s=>s.id));assert.equal(cards.length,2);
      return {diagramScreenshot,readImages:{rejectImages:0,approveImages:1,autoImages:1,autoManualDecisions:0,autoImageBytes,formats:[...formats],reopened:true}};
    },
  };
}
