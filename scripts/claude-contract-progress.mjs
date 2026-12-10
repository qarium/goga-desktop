// Fixture protocol: only fixed phase names, never model text, command arguments,
// paths, adapter stderr, credentials or environment values are progress records.
export const scenarios = Object.freeze(["provider401","inlineImageRejected","inlineImage","inlineImageAuto","autoWrite","reviewWrite","emptyAfterBashReject","diagramScreenshot"]);
const toolSteps = "demoNo demoYes readNo readYes grep largeNo largeYes skill writeNo writeYes dockerNo dockerYes authGuard inspectNo inspectYes ordinaryNo ordinaryYes ordinaryBad makeNo makeYes inspectBad externalNo autoOrdinary autoDockerYes autoInspectYes autoMake autoDemo autoOrdinaryAfter".split(" ");
const phases = new Set(["launch","project","runtime-install","runtime-verify","route","demo","host","account-model","connection","chat",
  "workspace-turn","saved-tools","background","cleanup-host","cleanup-demo","cleanup-acp","cleanup-account","cleanup-project","complete",
  ...scenarios.map(s=>"scenario-"+s),...toolSteps.map(s=>"tools-"+s)]);
export const isClaudeFixturePhase = phase => phases.has(phase);
export const fixturePhase = value => {
  if (!phases.has(value)) throw Error("Unrecognized Claude fixture phase");
  process.stderr.write("goga-fixture-phase:"+value+"\n");
};
export const routeBudget = (mode) => ({prepare:22*60_000,foreground:4*60_000,background:3*60_000})[mode];
export function observeClaudePhases(route, log = console.error, now = performance.now.bind(performance)) {
  const start=now(); let phase="launch", pending="", discard=false;
  const status = value => log(`claude-contract route=${route} phase=${phase} status=${value} elapsed=${Math.round(now()-start)}`);
  // stderr may split a line between chunks, include multiple updates or
  // contain unrelated runtime output: only whole, known records are emitted.
  function stderr(data){
    for(const part of data.toString("utf8").split(/(?<=\n)/u)){
      if(!discard) {pending+=part;if(pending.length>128){pending="";discard=true;}}
      if(!part.endsWith("\n"))continue;
      if(!discard && pending==="goga-fixture-deadline\n")status("timeout");
      const match=/^goga-fixture-phase:([\w-]+)\n$/u.exec(pending);
      if(!discard && match && phases.has(match[1]) && phase!==match[1]){phase=match[1];status("started");}
      pending="";discard=false;
    }
  }
  return {stderr,status,get phase(){return phase;}};
}
