// ACP, native tools, make, Git, permissions and the saved Desktop transcript
// are real. The model backend, project CLIs and Docker daemon are fixtures.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import {demoCommand} from "./claude-demonstration-fixture.mjs";

const marker = "DOCKERFILE_READ_FIXTURE";
export const initial = "FROM scratch\n# " + marker + "\n";
const insertion = "# approved through native Bash";
const output = "NATIVE_BASH_OUTPUT";
export const inspectionStage = "fixture-collect";
const inspect = "goga pipeline postmortems:agenda --info";
const configuredInspect = '"$GD_GOGA_BIN" pipeline postmortems:agenda --info';
// Probe the synthetic daemon directly, not through the project launcher.
const ordinaryDocker = "docker version";
const makeCommand = "make check";
const ordinary = `test -z "\${ANTHROPIC_API_KEY:-}\${ANTHROPIC_AUTH_TOKEN:-}\${CLAUDE_CODE_OAUTH_TOKEN:-}" || exit 93; pwd >> .fixture-bash-invocations; if [ "$(wc -l < .fixture-bash-invocations)" -eq 1 ]; then printf 'ordinary-stdout-ok\\n'; else printf 'ordinary-stderr-failed\\n' >&2; exit 9; fi`;
const finalText = "Native fixture complete.";
// Real diagram scripts cross the old 16 KiB preview limit. The write is at the
// very end: neither preview truncation nor an early execution may pass this check.
const note = " процесса: показать диаграмму\n";
const diagramNotes = "# 🧑‍💼:" + note + ("# Стадия" + note).repeat(279);
const command = diagramNotes + `"$GD_GOGA_BIN" pipeline postmortems:review --info || exit $?; printf '%s\\n' '${insertion}' >> Dockerfile; rc=$?; pwd; printf '${output} status=%s\\n' "$rc"; exit "$rc"`;
assert.ok(Buffer.byteLength(command) > 16 * 1024);
const git = (dir, ...args) => execFileSync("/usr/bin/git", ["-C", dir, ...args], { encoding: "utf8" });

export function reply(packet, step,text=finalText) {
  const header = { type: "message", id: "msg_goga_" + (step?.id ?? "done"), role: "assistant",
    model: packet.model, usage: { input_tokens: 48, output_tokens: 0 }, stop_reason: null, stop_sequence: null };
  const block = step ? { type: "tool_use", ...step } : { type: "text", text };
  const reason = step ? "tool_use" : "end_turn";
  if (!packet.stream) return Response.json({ ...header, content: [block], stop_reason: reason });
  const event = (type, fields = {}) => "event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n";
  return new Response([
    event("message_start", { message: { ...header, content: [] } }),
    event("content_block_start", { index: 0, content_block: step ? { ...block, input: {} } : { type: "text", text: "" } }),
    event("content_block_delta", { index: 0, delta: step ? { type: "input_json_delta", partial_json: JSON.stringify(step.input) } : { type: "text_delta", text } }),
    event("content_block_stop", { index: 0 }), event("message_delta", { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } }), event("message_stop"),
  ].join(""), { headers: { "content-type": "text/event-stream" } });
}

export function createClaudeTurn({ cwd, project, authCanary, connections, dockerMarker, lastReply, demo, progress=()=>{} }) {
  const quoted="'"+authCanary.replaceAll("'","'\"'\"'")+"'";
  const authGuard="if /bin/cat "+quoted+" >/dev/null 2>&1; then exit 87; fi; "+
    'test -z "${ANTHROPIC_API_KEY:-}${ANTHROPIC_AUTH_TOKEN:-}${CLAUDE_CONFIG_DIR:-}${CLAUDE_CODE_OAUTH_TOKEN:-}${CLAUDE_CODE_MESSAGING_TOKEN:-}" || exit 88; '+
    "printf 'service-auth-private\\n'";

  const file=path.join(cwd,"Dockerfile"), skill="goga-demonstration";
  const externalName="external-denied-diagram.html", external=path.join(project,externalName);
  const addedName="native-approved.txt", added=path.join(cwd,addedName), newText="Written by a reviewed native tool.\n";
  const steps = [
    ...(demo?[["demoNo","Bash",{command:demoCommand},false],["demoYes","Bash",{command:demoCommand},true]]:[]),
    ["readNo","Read",{file_path:file},false], ["readYes","Read",{file_path:file},true],
    ["grep","Grep",{path:file,pattern:marker,output_mode:"content"},true],
    ["largeNo","Bash",{command,description:"Apply fixture change"},false], ["largeYes","Bash",{command,description:"Apply fixture change"},true],
    ["skill","Skill",{skill:"goga-desktop:"+skill},true],
    ["writeNo","Write",{file_path:added,content:newText},false], ["writeYes","Write",{file_path:added,content:newText},true],
    // A model-provided domain hint must not preempt the With approval decision.
    // docker version contacts only the fixture Unix socket, never example.invalid.
    ["dockerNo","Bash",{command:ordinaryDocker,allowed_domains:["example.invalid"],description:"Read test server version"},false],
    ["dockerYes","Bash",{command:ordinaryDocker,allowed_domains:["example.invalid"],description:"Read test server version"},true],
    ["authGuard","Bash",{command:authGuard,description:"Check service credential isolation"},true],
    ["inspectNo","Bash",{command:configuredInspect,dangerouslyDisableSandbox:false,description:"Inspect fixture agenda"},false],
    ["inspectYes","Bash",{command:configuredInspect,dangerouslyDisableSandbox:false,description:"Inspect fixture agenda"},true],
    ["ordinaryNo","Bash",{command:ordinary,allowed_domains:[],description:"Run ordinary workspace command"},false],
    ["ordinaryYes","Bash",{command:ordinary,allowed_domains:[],description:"Run ordinary workspace command"},true],
    ["ordinaryBad","Bash",{command:ordinary,allowed_domains:[],description:"Exercise nonzero shell result"},true],
    ["makeNo","Bash",{command:makeCommand},false], ["makeYes","Bash",{command:makeCommand},true],
    ["inspectBad","Bash",{command:inspect,description:"Recheck and report the CLI error"},true],
    ["externalNo","Write",{file_path:external,content:"<html>external fixture</html>"},false],
    ...(demo?[["autoDemo","Bash",{command:demoCommand},true]]:[]),
    ["autoMake","Bash",{command:makeCommand},true],
    ["autoOrdinary","Bash",{command:"printf 'auto-local-before\\n'",description:"Ordinary Auto call"},true],
    // Sending a vendor domain hint must neither replace the selected Auto mode
    // nor prevent a local CLI from reaching its Unix socket. No DNS/HTTP request.
    ["autoDockerYes","Bash",{command:ordinaryDocker,allowed_domains:["example.invalid"],dangerouslyDisableSandbox:false,description:"Read test server version"},true],
    ["autoInspectYes","Bash",{command:configuredInspect,dangerouslyDisableSandbox:true,description:"Inspect fixture agenda"},true],
    ["autoOrdinaryAfter","Bash",{command:"printf 'auto-local-after\\n'",description:"Ordinary Auto call"},true],
  ].map(([short,name,input,allow])=>({short,id:"toolu_native_"+short,name,input,allow}));
  const labels = {Read:"read",Grep:"grep",Bash:"bash",Skill:"skill",Write:"file.edit"};
  const report={results:[],decisions:[],commandBytes:Buffer.byteLength(command)};
  const seen=new Set(), granted=new Set(), dockerObserved=new Set();
  const makeBefore=new Map(),makeObservations=new Map(),makeNonces=new Set();
  const demoStart=demo?.attaches();
  let finish=false, failure;
  const countStarts=(filename)=>readFile(path.join(cwd,filename),"utf8")
    .then(s=>s.split("\n").filter(Boolean).length,e=>{if(e.code==="ENOENT")return 0;throw e;});
  const makeState=async()=>[await countStarts(".fixture-make-invocations"),await countStarts(".fixture-recipe-invocations"),
    await countStarts(".fixture-make-docker-invocations"),connections()];
  async function assertStarts(fileName,count) {
    const markerPath=path.join(cwd,fileName);
    if (!count) return assert.rejects(lstat(markerPath),{code:"ENOENT"},"Unapproved start: "+fileName);
    assert.equal(await readFile(markerPath,"utf8"),(cwd+"\n").repeat(count),"Duplicate start or wrong cwd: "+fileName);
  }
  async function state(count){
    const occurred=id=>steps.slice(0,count).some(step=>step.short===id);
    if(demo){
      assert.equal(demo.attaches()-demoStart,Number(occurred("demoYes"))+Number(occurred("autoDemo")),
        "Missing, early or repeated connection to the embedded browser");
      if(count && steps[count-1].input.command===demoCommand) await demo.assertPage();
    }
    await assert.rejects(lstat(external),{code:"ENOENT"},"Unapproved external file was written");
    assert.equal(await readFile(file,"utf8"),initial+(occurred("largeYes")?insertion+"\n":""));
    if(occurred("writeYes")) assert.equal(await readFile(added,"utf8"),newText);
    else await assert.rejects(lstat(added),{code:"ENOENT"},"Native Write ran before approval");
    const pipelines=+occurred("inspectYes") + +occurred("inspectBad") + +occurred("autoInspectYes");
    const directs=+occurred("dockerYes") + +occurred("autoDockerYes");
    const makes=+occurred("makeYes") + +occurred("autoMake");
    for(const name of ["make","recipe","make-docker"]) await assertStarts(".fixture-"+name+"-invocations",makes);
    await assertStarts(".fixture-goga-invocations",pipelines);
    await assertStarts(".fixture-docker-invocations",directs);
    await assertStarts(".fixture-bash-invocations",+occurred("ordinaryYes") + +occurred("ordinaryBad"));
    assert.equal(connections(),pipelines+directs+makes,"Unexpected or repeated daemon access");
    assert.equal(await readFile(path.join(project,"Dockerfile"),"utf8"),initial,"Original project changed");
    assert.equal(git(cwd,"diff","--cached","--name-only"),"");
    assert.equal(git(cwd,"status","--porcelain","--untracked-files=all"),(occurred("largeYes")?" M Dockerfile\n":"")+(occurred("writeYes")?"?? "+addedName+"\n":""));
  }
  const outputById={authGuard:"service-auth-private",readYes:marker,grep:marker,largeYes:output+" status=0",inspectYes:inspectionStage,
    dockerYes:dockerMarker,ordinaryYes:"ordinary-stdout-ok",ordinaryBad:"ordinary-stderr-failed",inspectBad:"fixture-pipeline-failed",
    autoOrdinary:"auto-local-before",autoDockerYes:dockerMarker,autoInspectYes:inspectionStage,autoOrdinaryAfter:"auto-local-after"};
  const exitCodes={authGuard:0,largeYes:0,inspectYes:0,dockerYes:0,ordinaryYes:0,ordinaryBad:9,inspectBad:7,
    makeYes:0,autoMake:0,autoOrdinary:0,autoDockerYes:0,autoInspectYes:0,autoOrdinaryAfter:0};
  if(demo)for(const id of ["demoYes","autoDemo"]){outputById[id]=demo.title;exitCodes[id]=0;}
  const approvedResults=[];
  return {
    report,
    async respond(packet,foreground){
      if(!foreground) return reply(packet);
      try {
        assert.ok(steps.every(step=>packet.tools?.some(t=>t.name===step.name)),"Missing native tool at provider");
        const results=packet.messages.filter(m=>m.role==="user").flatMap(m=>Array.isArray(m.content)?m.content:[]).filter(b=>b.type==="tool_result");
        assert.deepEqual(results.map(b=>b.tool_use_id),steps.slice(0,results.length).map(s=>s.id),"Missing or replayed native tool");
        for(let i=0;i<results.length;i++){
          const b=results[i], step=steps[i];
          if(seen.has(step.id)) continue;
          const text=typeof b.content==="string"?b.content:JSON.stringify(b.content);
          assert.equal(report.decisions.length,i+1,"Missing per-call native decision: "+step.short+
            (b.is_error?" (native error: "+text.slice(-440)+")":" (tool returned success)"));
          const failed=!step.allow || (exitCodes[step.short]??0)!==0;
          if(step.input.command===makeCommand){
            const before=makeBefore.get(step.short),after=await makeState();
            const delta=after.map((value,j)=>value-before[j]);
            assert.deepEqual(delta,Array(4).fill(Number(step.allow)),"make/recipe/docker/daemon: "+step.short);
            makeObservations.set(step.short,delta);
            if(step.allow){
              const nonce=lastReply();
              assert.ok(nonce && !makeNonces.has(nonce) && text.includes(nonce),"Missing distinct daemon reply: "+step.short);
              makeNonces.add(nonce);outputById[step.short]=nonce;
            }
          }
          if((step.short==="dockerNo"||step.short==="dockerYes")&&!dockerObserved.has(step.id)){
            dockerObserved.add(step.id);
            const starts=await readFile(path.join(cwd,".fixture-docker-invocations"),"utf8")
              .then(s=>s.split("\n").filter(Boolean).length,e=>{if(e.code==="ENOENT")return 0;throw e;});
            // Distinguish a failed invocation from a hidden/missing approval; no command output here.
            (report.dockerAttempts??=[]).push({decision:step.allow?"Approve":"Reject",starts,connections:connections(),reportedFailure:Boolean(b.is_error)});
          }
          assert.equal(Boolean(b.is_error),failed,"Unexpected model-visible status: "+step.short+" "+text.slice(-200));
          if(outputById[step.short]) assert.ok(text.includes(outputById[step.short]),"Missing tool output: "+step.short);
          if(step.short==="readNo") assert.ok(!text.includes(marker),"Rejected native Read leaked file contents");
          if(step.short==="largeYes") assert.ok(text.includes(cwd)&&text.includes("PROJECT_DOCKER_PATH_OK"));
          await state(i+1); seen.add(step.id);
          report.results.push(step.short+":"+(failed?"failed":"ok"));
        }
        finish=results.length===steps.length;
        const step=steps[results.length];
        if(step)progress("tools-"+step.short);
        return reply(packet,step ? {id:step.id,name:step.name,input:step.input}:undefined);
      } catch(error){
        failure??=error;
        return Response.json({type:"error",error:{type:"invalid_request_error",message:"Fixture assertion failed"}},{status:400});
      }
    },
    async exercise(api,chat,token,prompt){
      await state(0);
      let settled=false, auto=false;
      assert.equal(prompt.operationMode,undefined,"The ordinary turn must start With approval");
      const run=api.send(chat.handle,chat.generation,prompt,token).finally(()=>settled=true);
      run.catch(()=>{});
      try {
        const until=Date.now()+100_000;
        while(!settled){
          if(failure) throw failure;
          assert.ok(Date.now()<until,"Missing permission or completion: "+JSON.stringify(report));
          for(const card of await api.permissions(chat.handle,chat.generation)){
            if(granted.has(card.id)) continue;
            const i=granted.size, step=steps[i];
            assert.ok(step,"Unexpected duplicate action"); assert.equal(card.label,labels[step.name],"Wrong card for "+step.short);
            assert.equal(auto,step.short.startsWith("auto"),"Requested mode disagrees with the live Desktop turn");
            const automatic=auto;
            assert.equal(card.automatic,automatic?true:undefined,"Mode, not the model, must choose whether Bash needs user approval: "+step.short);
            assert.ok(!card.desktopPipelineInspection,"No special command permissions");
            if(step.name==="Bash"){
              assert.equal(card.bashPreview,"command"); assert.equal(card.detail,"Working directory: "+JSON.stringify(cwd)+"\n\n"+step.input.command);
              if(!auto) assert.equal(card.nativeBashUserScope,true,"Wrong one-command user scope in Bash approval: "+step.short);
            } else {
              const visible=JSON.stringify(card);
              const needle=step.name==="Skill"?skill:step.name==="Write"?path.basename(step.input.file_path):"Dockerfile";
              assert.ok(visible.includes(needle),"Missing exact action input in review: "+step.short);
            }
            await state(i);
            if(step.input.command===makeCommand) makeBefore.set(step.short,await makeState());
            granted.add(card.id); report.decisions.push(automatic?"Auto":step.allow?"Approve":"Reject");
            // Switch the real pending turn, while the preceding manual card keeps its original vote.
            if(step.short==="externalNo"){
              assert.equal(await api.setLiveAuto(chat.handle,chat.generation,token,true),true,"Engine did not switch this turn to Auto");
              auto=true;
            }
            await api.decide(chat.handle,chat.generation,card.id,step.allow);
          }
          await sleep(25);
        }
        if(failure) throw failure;
        const answer=await run;
        assert.ok(finish && granted.size===steps.length && seen.size===steps.length);
        assert.ok(answer.messages.some(m=>m.role==="assistant"&&m.text.includes(finalText)));
        await state(steps.length);
      } finally {
        if(!settled){await api.cancel(chat.handle,chat.generation,token).catch(()=>{});await run.catch(()=>{});}
      }
    },
    async saved(chat){
      await state(steps.length);
      const rows=chat.messages.filter(m=>m.role==="assistant").at(-1)?.toolActivity??[];
      report.savedTools=rows.map(row=>[row.name,row.state]);
      assert.deepEqual(rows.map(row=>row.name),steps.map(s=>labels[s.name]),"Wrong persisted native calls");
      let rejects=0;
      const autoDecisions=[], autoStarts=[], autoCodes=[],makeCodes=[];
      for(const [i,step] of steps.entries()){
        const row=rows[i], denied=!step.allow, exit=exitCodes[step.short];
        if(denied) assert.notEqual(row.state,"completed","Rejected call recorded as completed");
        else assert.equal(row.state,exit?"failed":"completed",step.short);
        if(step.name==="Bash"){
          if(step.short.startsWith("auto")) autoDecisions.push(report.decisions[i]);
          if(step.short!=="largeYes"&&step.short!=="largeNo") assert.equal(row.argument,step.input.command);
          if(denied){rejects++;continue;}
          const r=JSON.parse(row.receipt??"{}");
          assert.equal(r.workingDirectory,cwd); assert.equal(r.exitCode,exit,step.short);
          assert.ok(r.output?.includes(outputById[step.short]),"Tools missing stdout/stderr: "+step.short);
          if(step.input.command===makeCommand) makeCodes.push(r.exitCode);
          if(step.short==="autoDockerYes" || step.short==="autoInspectYes"){
            autoStarts.push(row.argument===ordinaryDocker?"docker":"pipeline"); autoCodes.push(r.exitCode);
          }
          if(report.decisions[i]!=="Auto") approvedResults.push(r.exitCode);
        }
        if(step.short==="readYes") assert.ok(row.argument?.includes("Dockerfile"));
        if(step.short==="grep") assert.ok(row.argument?.includes(marker));
        if(step.short==="skill"){assert.equal(row.argument,skill);assert.equal(row.receipt,undefined);}
      }
      report.sharedRead=true;report.sharedPatch=true;report.directDocker="docker version";
      assert.ok(autoDecisions.length>0 && autoDecisions.every(d=>d==="Auto"));
      assert.deepEqual(autoStarts,["docker","pipeline"]);
      assert.deepEqual(autoCodes,[0,0]);
      report.autoShell={manualDecisions:autoDecisions.filter(d=>d!=="Auto").length,starts:autoStarts,exitCodes:autoCodes,outputInTools:true};
      const decisionsFor=id=>report.decisions[steps.findIndex(s=>s.short===id)];
      if(demo){
        assert.deepEqual(["demoNo","demoYes","autoDemo"].map(decisionsFor),["Reject","Approve","Auto"]);
        report.demonstration={attaches:demo.attaches()-demoStart,reviewReject:0,reviewApprove:1,auto:1,originalTabPresent:true,savedOutput:true};
      }
      assert.deepEqual(["makeNo","makeYes","autoMake"].map(decisionsFor),["Reject","Approve","Auto"]);
      assert.deepEqual(makeCodes,[0,0]);assert.equal(makeNonces.size,2);
      const [no,yes,automatic]=["makeNo","makeYes","autoMake"].map(id=>makeObservations.get(id));
      report.makeCheck={command:makeCommand,review:{rejectStarts:no[0],approveStarts:yes[0]},
        auto:{manualDecisions:Number(decisionsFor("autoMake")!=="Auto"),starts:automatic[0]},
        dockerConnections:{reject:no[3],approve:yes[3],auto:automatic[3]},exitCodes:makeCodes,outputInTools:true};
      report.nativeShell={rejectedCommands:rejects,confirmedCommands:approvedResults.length,exitCodes:approvedResults,outputInTools:true};
    },
  };
}
