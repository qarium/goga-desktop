import assert from "node:assert/strict";
import { test } from "node:test";
import { openCodeSkillLimits as limits, parseOpenCodeSkillAssets as parse }
  from "../../src/host/assistant/opencode-bundled-skills.mjs";

function make(ordinary, screens, size=0) {
  const ids=[...Array.from({length:ordinary},(_,i)=>"domain-"+i),...Array.from({length:screens},(_,i)=>"goga-ui-test-"+i)];
  const map=new Map(ids.map(id=>["skills/"+id+"/SKILL.md",Buffer.from("---\nname: "+id+"\ndescription: Example\n---\n"+"x".repeat(size+1))]));
  map.set("skills/registry.json",Buffer.from(JSON.stringify({version:1,skills:ids.map(id=>({id,when:"help",dependencies:[]}))})));
  return map;
}
test("screen help has a separate count and byte budget; neither catalogue can consume the other's allocation",()=>{
  assert.equal(parse(make(limits.count,limits.screenCount)).length,limits.count+limits.screenCount);
  assert.throws(()=>parse(make(limits.count+1,0)));
  assert.throws(()=>parse(make(0,limits.screenCount+1)));
  assert.throws(()=>parse(make(3,0,51_000)));
  assert.throws(()=>parse(make(0,20,56_000)));
  assert.throws(()=>parse(make(0,1,limits.assetBytes)));
  assert.equal(parse(make(0,15,56_000)).length,15);
});
