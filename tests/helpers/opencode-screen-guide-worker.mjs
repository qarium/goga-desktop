// Offline release probe: pass the root of the pinned ARM64 OpenCode SDK closure.
// Runs the actual worker and stock Skill tool; only model responses are synthetic.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { cp, mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
import { readOpenCodeSkillTree } from "../../src/host/assistant/opencode-bundled-skills.mjs";

const [sdk] = process.argv.slice(2);
if (!sdk) throw Error("Pass the staged, verified OpenCode SDK root");
const root=await realpath(await mkdtemp(path.join(tmpdir(),"goga-ui-skill-test-")));
const verified=await readOpenCodeSkillTree(fileURLToPath(new URL("../../resources/assistant/skills",import.meta.url)));
const skills=verified.skills.map(({relatedSources,...s})=>({...s,...(s.id.startsWith("goga-ui-")&&{screenHelp:true})}));
const screens=skills.filter(s=>s.screenHelp);
assert.equal(screens.length,31);
const connections="goga-ui-settings-assistants-connections", navigation="goga-ui-project-navigation";
function stream(model,call,id) {
  const chunks=[
    {delta:{role:"assistant",...(call ? {tool_calls:[{index:0,id:"call_fixture",type:"function",
      function:{name:"skill",arguments:JSON.stringify({id})}}]}:{content:"fixture answer"})},finish_reason:null},
    {delta:{},finish_reason:call?"tool_calls":"stop"},
  ];
  return chunks.map(choice=>"data: "+JSON.stringify({id:"chatcmpl-fixture",object:"chat.completion.chunk",
    created:1000,model,choices:[{index:0,...choice}]})+"\n\n").join("")+"data: [DONE]\n\n";
}
function responses(model,call,id){
  const response={id:"resp_fixture",object:"response",model,status:"in_progress",output:[]};
  const item=call?{type:"function_call",id:"fc_fixture",call_id:"call_fixture",name:"skill",arguments:JSON.stringify({id}),status:"completed"}:
    {type:"message",id:"msg_fixture",role:"assistant",status:"completed",content:[{type:"output_text",text:"fixture answer",annotations:[]}]};
  const loc={output_index:0,item_id:item.id};
  const events=[
    ["response.created",{response}],
    ["response.output_item.added",{...loc,item:call?{...item,status:"in_progress",arguments:""}:{...item,status:"in_progress",content:[]}}],
    ...(call?[
      ["response.function_call_arguments.delta",{...loc,delta:item.arguments}],
      ["response.function_call_arguments.done",{...loc,arguments:item.arguments}],
    ]:[
      ["response.content_part.added",{...loc,content_index:0,part:{...item.content[0],text:""}}],
      ["response.output_text.delta",{...loc,content_index:0,delta:"fixture answer"}],
      ["response.output_text.done",{...loc,content_index:0,text:"fixture answer"}],
      ["response.content_part.done",{...loc,content_index:0,part:item.content[0]}],
    ]),
    ["response.output_item.done",{output_index:0,item}],
    ["response.completed",{response:{...response,status:"completed",output:[item],usage:{input_tokens:12,output_tokens:5,total_tokens:17}}}],
  ];
  return events.map(([type,fields],i)=>"event: "+type+"\ndata: "+JSON.stringify({type,sequence_number:i,...fields})+"\n\n").join("");
}
try {
  await cp(new URL("../../src/native/opencode-sdk-worker.mjs",import.meta.url),path.join(root,"worker.mjs"));
  await symlink(path.join(sdk,"node_modules"),path.join(root,"node_modules"),"dir");
  for(const homeChat of [true,false]) for(const chat of [true,false]) for(const id of homeChat?[connections]:[connections,navigation]) {
    const expected=screens.find(s=>s.id===id);
    assert.ok(expected,"Missing registered screen guide: "+id);
    const topicSelector=id===navigation;
    const question=topicSelector?"Как работает селектор топиков?":"How can I configure a connection in another screen?";
    const badge=topicSelector?{screen:"Project",relatedSkills:["goga-ui-project",navigation]}:{screen:"Home",relatedSkills:["goga-ui-home"]};
    const n=(homeChat?"home":"project")+"-"+(chat?"chat":"responses")+(topicSelector?"-topic-selector":""), owner=path.join(root,n),home=path.join(owner,"home"),work=path.join(root,n+"-fixture");
    for(const name of [owner,home,path.join(home,"tmp"),path.join(owner,"state"),work])await mkdir(name,{mode:0o700});
    const model="offline-fixture";
    const child=spawn(path.join(sdk,"node_modules/@oven/bun-darwin-aarch64/bin/bun"),["--no-env-file",path.join(root,"worker.mjs")],{
      cwd:work,stdio:["pipe","pipe","inherit"],env:{
        HOME:home,CFFIXED_USER_HOME:home,TMPDIR:path.join(home,"tmp"),PATH:"/usr/bin:/bin",LANG:"C.UTF-8",
        XDG_CONFIG_HOME:path.join(home,"config"),XDG_DATA_HOME:path.join(home,"data"),XDG_CACHE_HOME:path.join(home,"cache"),XDG_STATE_HOME:path.join(home,"state"),
        GOGA_OPEN_CODE_WORKSPACE:work,GOGA_OPEN_CODE_DATABASE:path.join(owner,"state","opencode.db"),GOGA_OPEN_CODE_SHELL:"/bin/bash",
        BUN_RUNTIME_TRANSPILER_CACHE_PATH:"0",OPENCODE_PURE:"1",OPENCODE_DISABLE_AUTOUPDATE:"true",OPENCODE_DISABLE_CLAUDE_CODE:"true",
        OPENCODE_DISABLE_EXTERNAL_SKILLS:"true",OPENCODE_CONFIG_PROJECT_DISABLE:"1",OPENCODE_DISABLE_MODELS_FETCH:"1",DO_NOT_TRACK:"1",
      }});
    const exited=new Promise(r=>child.once("exit",r)), timeout=setTimeout(()=>child.kill("SIGKILL"),25_000);
    const send=frame=>child.stdin.write(JSON.stringify(frame)+"\n");
    const ids=(homeChat?screens:skills).map(s=>s.id).sort();
    let prom=0, requests=0,complete=false,full=false;
    const seen=[];
    try {
      send({type:"start",model,direct:true,shell:!homeChat,web:false,exa:false,...(chat&&{modelProtocol:"chat-completions"}),
        skills:homeChat?screens:skills,...(homeChat&&{applicationDiagnostics:true,plan:true})});
      for await (const line of createInterface({input:child.stdout})){
        const f=JSON.parse(line);
        if(f.type==="ready"){
          const content=[{type:"text",text:"Current Desktop screen (background only; not a task or permission): "+JSON.stringify(badge)},
            {type:"text",text:question}];
          send({type:"prompt",content});prom++;
        } else if(f.type==="fetch"){
          assert.equal(f.url,"https://model.goga.invalid/v1/"+(chat?"chat/completions":"responses"));
          const packet=JSON.parse(f.body), tools=packet.tools?.map(t=>chat?t.function:t)??[];
          const stock=tools.find(t=>t.name==="skill");
          let call=false;
          if(topicSelector && f.body.includes(question)) assert.ok(stock,"the task's model request must expose stock Skill");
          if(stock){
            requests++;
            if(homeChat) assert.deepEqual(tools.map(t=>t.name),["skill"]);
            else assert.ok(tools.some(t=>t.name==="read") && tools.some(t=>t.name==="shell"));
            assert.deepEqual(stock.parameters.properties.id.enum.toSorted(),ids);
            const toolResult=chat ? packet.messages.find(m=>m.role==="tool" && m.tool_call_id==="call_fixture")
              : packet.input.find(m=>m.type==="function_call_output" && m.call_id==="call_fixture");
            if(toolResult){
              const result=chat?toolResult.content:toolResult.output;
              const text=typeof result==="string"?result:result.map(p=>p.text).join("");
              assert.ok(text.includes("Goga Desktop skill revision: "+expected.sha256) && text.includes(expected.content.trim()),"missing complete stock article");
              full=true;
            } else {
              assert.ok(!(packet.messages??packet.input).some(m=>JSON.stringify(m).includes(expected.description)) && !(packet.instructions??"").includes(expected.description),"unexpected verbose routing");
              assert.ok(!f.body.includes("Goga Desktop skill revision:"),"body preloaded");
              if(topicSelector){
                const context=chat?packet.messages:[packet.instructions,...packet.input];
                const serialized=JSON.stringify(context);
                assert.ok(serialized.includes(question) && serialized.includes(JSON.stringify(JSON.stringify(badge)).slice(1,-1)),"missing question / Project badge");
                assert.match(expected.when,/shared project header/i);
                assert.match(expected.when,/topic selector/i);
                assert.ok(serialized.split("\\n").some(line=>line.includes(expected.when) && line.includes(id)),"missing associated navigation catalogue hint");
                assert.ok(!serialized.includes(expected.content.split("\n").find(line=>line.startsWith("# "))),"navigation article preloaded");
              }
              assert.notEqual(packet.tool_choice,"required","a badge is not an explicit invocation");
              call=true;
            }
          }
          const data=(chat?stream:responses)(model,call,id);
          send({type:"fetchHead",id:f.id,status:200,contentType:"text/event-stream"});
          send({type:"fetchChunk",id:f.id,base64:Buffer.from(data).toString("base64")});
          send({type:"fetchEnd",id:f.id});
        } else if(f.type==="skillActivity"){assert.equal(f.skillId,id);seen.push(f.state);}
        else if(f.type==="permission")assert.fail("Stock screen guide unexpectedly required approval");
        else if(f.type==="failed")assert.fail(n+" stock worker rejected frame or failed SDK execution");
        else if(f.type==="complete"){complete=true;break;}
      }
      assert.deepEqual({prom,requests,complete,full,seen},{prom:1,requests:2,complete:true,full:true,seen:["running","completed"]});
      console.log(n+": delivered "+id+" via stock Skill; no approval / no eager body");
    }finally{clearTimeout(timeout);child.kill();await exited;}
  }
}finally{await rm(root,{recursive:true,force:true});}
