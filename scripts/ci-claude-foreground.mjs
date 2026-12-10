// Share immutable, verified executables only. The stock packaged smoke owns
// its per-route deadline, process groups, workspace, HOME and browser.
import assert from "node:assert/strict";
import {execFile} from "node:child_process";
import path from "node:path";
import {createInterface} from "node:readline";
import {fileURLToPath} from "node:url";
import {promisify} from "node:util";
import {claudeRoutes, signedCandidateIdentity} from "./native-tool-contract-routes.mjs";
import {isClaudeFixturePhase} from "./claude-contract-progress.mjs";

const exec = promisify(execFile);
const smoke = fileURLToPath(new URL("./smoke-claude-contract.mjs",import.meta.url));
export const routeArguments = (app,runtime,route) => [smoke,app,runtime,"--route="+route];
export function safePhase(route,line) {
  const match=/^claude-contract route=(claude-[a-z]+) phase=([A-Za-z0-9_-]{1,60}) status=(?:started|passed|failed|timeout|active) elapsed=[0-9]{1,12}$/u.exec(line);
  return match?.[0]===line && match?.[1]===route && claudeRoutes.includes(route) && isClaudeFixturePhase(match[2]);
}

async function runRoute(app,runtime,route) {
  // Do not give the containing process a second, competing deadline: the
  // packaged smoke must reap its own children before another route runs.
  const child=exec(process.execPath, routeArguments(app,runtime,route), {maxBuffer:1024*1024});
  const phases=createInterface({input:child.child.stderr,crlfDelay:Infinity});
  phases.on("line",line=>{if(safePhase(route,line)) console.error(line);});
  try {return JSON.parse((await child).stdout);}
  finally {phases.close();}
}

export async function collectForeground(candidate,run,log=console.error) {
  assert.match(candidate,/^[a-f0-9]{64}$/u,"Signed candidate required");
  const rows=new Map(), failed=new Set();
  let next=0;
  async function worker() {
    while(next<claudeRoutes.length) {
      const route=claudeRoutes[next++];
      log("stage=foreground-contract route="+route+" status=started");
      try {
        const evidence=await run(route);
        const row=Array.isArray(evidence) && evidence.length===1 && evidence[0];
        if(!row || row.auth!==route || row.signedCandidate!==candidate ||
           !Array.isArray(row.failures) || row.failures.length) throw Error("Invalid route evidence");
        rows.set(route,row);
        log("stage=foreground-contract route="+route+" status=passed");
      } catch(error) {
        failed.add(route);
        // The exception can contain tool output, fixture data or paths.
        const code=Number.isInteger(error?.code)?" exit="+error.code:"";
        log("stage=foreground-contract route="+route+" status=failed"+code);
      }
    }
  }
  await Promise.all([worker(),worker()]);
  if(failed.size) throw Error("Failed foreground routes: "+claudeRoutes.filter(r=>failed.has(r)).join(", "));
  return claudeRoutes.map(route=>rows.get(route));
}

async function main() {
  const [app,runtime,...rest]=process.argv.slice(2);
  assert.ok(app && path.isAbsolute(app) && app.endsWith(".app") && runtime && path.isAbsolute(runtime) && !rest.length,
    "Expected an absolute signed app and verified runtime path");
  let candidate;
  try {candidate=signedCandidateIdentity(app);}
  catch {throw Error("Could not verify signed foreground candidate");}
  const rows=await collectForeground(candidate, route=>runRoute(app,runtime,route));
  process.stdout.write(JSON.stringify(rows)+"\n");
}
if(process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url))
  await main().catch(error=>{console.error(error.message);process.exitCode=1;});
