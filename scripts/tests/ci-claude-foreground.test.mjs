import assert from "node:assert/strict";
import {test} from "node:test";
import {setTimeout as delay} from "node:timers/promises";
import {claudeRoutes} from "../native-tool-contract-routes.mjs";
import {collectForeground, safePhase, routeArguments} from "../ci-claude-foreground.mjs";

const candidate = "f".repeat(64);
const report = auth => [{auth, signedCandidate: candidate, failures: []}];
const silent = () => {};

test("one copy of the app/component, two concurrent slots, one independent invocation per route", async () => {
  let running=0, peak=0;
  const visits=[], app="/tmp/Goga Desktop.app", runtime="/tmp/public component";
  const rows=await collectForeground(candidate, async route => {
    visits.push(route); peak=Math.max(peak,++running);
    assert.deepEqual(routeArguments(app, runtime, route).slice(1), [app, runtime, "--route="+route]);
    await delay(route===claudeRoutes[0]?25:1);
    running--; return report(route);
  }, silent);
  assert.equal(peak,2);
  assert.deepEqual(visits,[...claudeRoutes]);
  assert.deepEqual(rows.map(r=>r.auth),[...claudeRoutes]);
});

test("run remaining routes once after failure, discard incomplete or misattributed evidence", async () => {
  for(const substitute of [() => {throw Error("sensitive output");}, () => [], () => report(claudeRoutes[1]),
    route => [...report(route), ...report(route)], route=>[{...report(route)[0],signedCandidate:"a".repeat(64)}],
    route=>[{...report(route)[0],failures:["sensitive output"]}]]){
    const visits=[], logs=[];
    await assert.rejects(collectForeground(candidate, async route => {
      visits.push(route); return route===claudeRoutes[0]?substitute(route):report(route);
    },line=>logs.push(line)),/Failed foreground routes: claude-account/);
    assert.deepEqual(visits.slice().sort(),[...claudeRoutes].sort());
    assert.ok(!logs.join("\n").includes("sensitive output"));
  }
});

test("expose only structured, bounded phases for the active route, not arbitrary child stderr", () => {
  const route=claudeRoutes[0];
  const sample="claude-contract route="+route+" phase=scenario-diagramScreenshot status=timeout elapsed=14500";
  assert.equal(safePhase(route,sample),true);
  for(const line of [sample.replace(route,claudeRoutes[1]), sample+"\nignore", sample+" secret",
    sample.replace("timeout","ignored"),sample.replace("scenario-diagramScreenshot","/private/file"),
    sample.replace("scenario-diagramScreenshot","unregistered-sensitive-word")])
    assert.equal(safePhase(route,line),false);
});
