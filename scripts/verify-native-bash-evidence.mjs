// Only accept receipts from the required smoke processes in the same signed build.
// Do not print prompts, file contents, credentials or model outputs into CI.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { claudeRoutes, openCodeRoutes } from "./native-tool-contract-routes.mjs";

// ACP and JSON model messages carry base64, not decoded file bytes. Claude may
// optimize a PNG to JPEG; use the actual bytes that reached the model.
const crossesOldReadFrame=bytes=>Number.isSafeInteger(bytes)&&4*Math.ceil(bytes/3)>512*1024;

function verifyClaudeReadImages(turn,name) {
  const rows=turn?.finalization??[];
  for(const scenario of ["inlineImageRejected","inlineImage","inlineImageAuto"]){
    const matches=rows.filter(x=>x.scenario===scenario),note=name+": missing or invalid native image evidence ("+scenario+")";
    assert.equal(matches.length,1,note);
    const {issued,decisionCards,approvals,imagesReceived,upstreamFollowUps,savedCompleted,finalSaved,resumedRequests,resumedFinalSaved}=matches[0];
    const denied=scenario==="inlineImageRejected", auto=scenario==="inlineImageAuto";
    assert.deepEqual([issued,decisionCards,approvals,imagesReceived,upstreamFollowUps,savedCompleted,finalSaved],
      [1,auto?0:1,(denied||auto)?0:1,denied?0:1,1,denied?0:1,true],note);
    if(auto)assert.ok(crossesOldReadFrame(matches[0].autoImageBytes),note);
    if(!denied&&!auto)assert.deepEqual([resumedRequests,resumedFinalSaved],[1,true],note);
  }
}

function verifyDiagram(row,name) {
  const note=name+": missing or invalid end-to-end diagram evidence";
  assert.ok(crossesOldReadFrame(row?.autoImageBytes),note);
  assert.deepEqual([row.bashStarts,row.readStarts,row.imagesReceived,row.manualDecisions,
    row.liveDiagram,row.visualProof,row.finalSaved,row.reopened],[1,1,1,0,true,true,true,true],note);
}

function verifyActions(report,name) {
  assert.equal(report?.sharedRead,true,name+": no reviewed native read");
  assert.equal(report.sharedPatch,true,name+": no reviewed native write");
  assert.equal(report.directDocker,"docker version",name+": a Goga inspection is not a direct Docker invocation");
  const {rejectedCommands,confirmedCommands,exitCodes,outputInTools}=report.nativeShell??{};
  assert.ok(Number.isInteger(rejectedCommands) && rejectedCommands>=3,name+": missing ordinary, Docker or Goga rejection");
  assert.ok(Number.isInteger(confirmedCommands) && confirmedCommands>=3,name+": missing independent approval");
  assert.ok(Array.isArray(exitCodes)&&exitCodes.length===confirmedCommands&&exitCodes.every(x=>Number.isInteger(x)&&x>=0&&x<=255)
    &&exitCodes.includes(0)&&exitCodes.some(x=>x!==0),name+": missing verified process exit status");
  assert.equal(outputInTools,true,name+": output was not retained");
  const auto=report.autoShell;
  assert.deepEqual(auto?.starts,["docker","pipeline"],name+": missing or duplicate Auto execution");
  assert.deepEqual(auto.exitCodes,[0,0],name+": Auto failed to reach Docker or inspect the pipeline");
  assert.equal(auto.outputInTools,true,name+": missing saved Auto output");
  assert.equal(auto.manualDecisions,0,name+": wrong consent behavior in Auto");
  const make=report.makeCheck;
  assert.equal(make?.command,"make check",name+": no ordinary Make invocation");
  assert.deepEqual(make.review,{rejectStarts:0,approveStarts:1},name+": wrong With approval launch counts");
  assert.deepEqual(make.auto,{manualDecisions:0,starts:1},name+": wrong Auto launch counts");
  assert.deepEqual(make.dockerConnections,{reject:0,approve:1,auto:1},name+": child failed to reach Docker or was replayed");
  assert.deepEqual(make.exitCodes,[0,0],name+": missing successful make exit codes");
  assert.equal(make.outputInTools,true,name+": missing make output in Tools");
  const connections=make.dockerConnections;
  return "| "+name+" | "+rejectedCommands+" | "+confirmedCommands+" | "+exitCodes.join(", ")+" | "+auto.exitCodes.join(", ")+" | "+
    [connections.reject,connections.approve,connections.auto].join(" / ")+" | "+make.auto.manualDecisions+" | "+make.exitCodes.join(", ")+" |";
}
export function nativeBashSummary(claude, ...open) {
  assert.deepEqual(claude.map(r=>r.auth).sort(),[...claudeRoutes].sort(),"Missing/duplicate Claude connection");
  assert.deepEqual(open.map(r=>r.provider).sort(),[...openCodeRoutes].sort(),"Missing/duplicate OpenCode connection");
  const signedCandidate=claude[0].signedCandidate;
  assert.match(signedCandidate,/^[a-f0-9]{64}$/,"Missing signed candidate identity");
  for(const row of [...claude,...open]) assert.equal(row.signedCandidate,signedCandidate,"Receipts belong to different signed apps");
  const lines=["### Native tools and approval in the signed ARM64 app", "Signed build: `"+signedCandidate+"`", "",
    "| Connection | Rejected (zero starts each) | Approved (one start each) | Tools exit codes | Auto exit codes: Docker, pipeline | make → Docker calls: Reject / Approve / Auto | Auto prompts for make | make exit codes: Approve, Auto |",
    "| --- | ---: | ---: | --- | --- | --- | ---: | --- |"];
  for(const r of claude){
    assert.deepEqual(r.failures,[],r.auth);
    verifyClaudeReadImages(r.turn,r.auth);
    const diagrams=r.turn.finalization.filter(s=>s.scenario==="diagramScreenshot");
    assert.equal(diagrams.length,1,r.auth+": missing/duplicate signed diagram scenario");
    verifyDiagram(diagrams[0],r.auth);
    assert.deepEqual(r.turn.finalization.filter(s=>s.scenario==="emptyAfterBashReject"),[
      {scenario:"emptyAfterBashReject",issued:1,manualRejections:1,commandStarts:0,assistantReason:"noAnswer",savedState:"cancelled",reopened:true},
    ],r.auth+": missing or incorrect empty-turn evidence");
    for(const [scenario,issued,manualDecisions,savedCompleted] of [["autoWrite",4,0,3],["reviewWrite",2,2,1]]){
      const rows=r.turn.finalization.filter(s=>s.scenario===scenario),note=r.auth+": missing/incorrect native Write evidence: "+scenario;
      assert.equal(rows.length,1,note);
      const row=rows[0];
      assert.deepEqual([row.issued,row.manualDecisions,row.savedCompleted,row.finalSaved],[issued,manualDecisions,savedCompleted,true],note);
      if(scenario==="autoWrite") assert.equal(row.invalidWriteReason,"missing-write-arguments",note);
    }
    assert.deepEqual(r.turn?.demonstration,{attaches:2,reviewReject:0,reviewApprove:1,auto:1,
      originalTabPresent:true,savedOutput:true},r.auth+": missing or invalid embedded demonstration evidence");
    lines.push(verifyActions(r.turn,r.auth));
  }
  for(const r of open){
    assert.deepEqual(r.liveSteering,{scope:"primary",mode:"auto",sends:1,admittedBeforeResponse:2,
      receivedInOrder:true,modelRequests:2,bashStarts:1,reopened:true},r.provider+": missing or incorrect native live steer evidence");
    verifyDiagram(r.diagramScreenshot,r.provider);
    const responses=r.provider==="chatgpt"||r.provider.startsWith("codex-");
    assert.equal(r.autoFileContents,true,r.provider+": missing native Auto file content evidence");
    const {autoImageBytes,...readImages}=r.readImages??{};
    assert.ok(crossesOldReadFrame(autoImageBytes),r.provider+": missing screenshot-sized native image");
    assert.deepEqual(readImages,{rejectImages:0,approveImages:1,autoImages:1,autoManualDecisions:0,
      formats:[responses?"function_call_output/input_image":"user/image_url"],reopened:true},
      r.provider+": missing or invalid native image evidence");
    assert.equal(r.architecture,"arm64");assert.equal(r.sameNativeSession,true);assert.equal(r.sameVerifiedExecutable,true);
    assert.match(r.sdkSeal,/^[a-f0-9]{64}$/);assert.equal(r.sdkSeal,open[0].sdkSeal,"OpenCode builds differ");
    assert.ok(Array.isArray(r.nativeTools)&&r.nativeTools.includes("shell"));assert.deepEqual(r.nativeTools,open[0].nativeTools,"Tool catalogs differ");
    lines.push(verifyActions(r,r.provider));
  }
  return lines.join("\n");
}
if(process.argv[1]&&pathToFileURL(process.argv[1]).href===import.meta.url){
  const reports=await Promise.all(process.argv.slice(2).map(async file=>JSON.parse(await readFile(file,"utf8"))));
  console.log(nativeBashSummary(...reports));
}
