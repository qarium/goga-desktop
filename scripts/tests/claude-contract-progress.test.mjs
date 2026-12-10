import assert from "node:assert/strict";
import { test } from "node:test";
import { observeClaudePhases, routeBudget } from "../claude-contract-progress.mjs";
test("a stalled route reports its last fixed fixture phase, not model or adapter output", () => {
  const lines=[],r=observeClaudePhases("claude-custom",s=>lines.push(s),()=>200);
  r.stderr(Buffer.from("goga-fixture-"));r.stderr(Buffer.from("phase:scenario-diagramScreenshot\nraw secret\ngoga-fixture-phase:secret\n"));
  r.stderr(Buffer.from("x".repeat(150)));r.stderr(Buffer.from("goga-fixture-phase:complete\n"));
  r.status("timeout");
  assert.deepEqual(lines,["claude-contract route=claude-custom phase=scenario-diagramScreenshot status=started elapsed=0",
    "claude-contract route=claude-custom phase=scenario-diagramScreenshot status=timeout elapsed=0"]);
});
test("route watchdogs are independent of the installation's supported time", () => {
  assert.ok(routeBudget("prepare") > 20*60_000);
  assert.equal(routeBudget("foreground"),240_000);
  assert.equal(routeBudget("background"),180_000);
});

test("a timed-out route cannot consume another route's run or fabricate evidence for it", async () => {
  const {gatherClaudeEvidence} = await import("../smoke-claude-contract.mjs");
  const calls=[], statuses=[];
  const rows=await gatherClaudeEvidence(["claude-account","claude-custom","claude-api"],"sealed",async auth=>{
    calls.push(auth);
    if(auth==="claude-account")throw Error("timed out during workspace-turn");
    return {watch:{status(s){statuses.push(s);}},stdout:JSON.stringify([{auth: auth==="claude-api"?"claude-custom":auth,failures:[]}])};
  });
  assert.deepEqual(calls,["claude-account","claude-custom","claude-api"]);
  assert.equal(rows[0].failures[0],"timed out during workspace-turn");
  assert.equal(rows[1].auth,"claude-custom");assert.deepEqual(rows[1].failures,[]);
  assert.match(rows[2].failures[0],/exactly its own record/);
  assert.deepEqual(statuses,["passed","failed"]);
});
