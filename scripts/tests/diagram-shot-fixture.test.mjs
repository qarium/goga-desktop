import assert from "node:assert/strict";
import test from "node:test";
import {runInNewContext} from "node:vm";
import {diagramShotFixture} from "../native-diagram-shot-fixture.mjs";

// Exercise the actual JavaScript handed to native Bash, not a second render
// implementation. The signed-app matrix separately checks real browser pixels.
async function exercise(connector, closed) {
  let active=false, draws=0, shots=0, disconnects=0;
  const errors=[];
  const page={
    async bringToFront(){active=true;},
    async setContent(){},
    async evaluate(){draws++;},
    async screenshot(options){
      shots++;
      if(closed)throw Error("Page closed");
      assert.ok(active,"new offscreen tab never activated");
      assert.ok(options.timeout>0,"capture has an unlimited timeout");
    },
  };
  const browser={contexts:()=>[{newPage:async()=>page}],async close(){disconnects++;}};
  const process={env:{},exitCode:0};
  const command=diagramShotFixture({file:"/tmp/diagram.png",connector}).command;
  await runInNewContext(command.split("\n").slice(1,-1).join("\n"),{
    require:()=>({connectClaudeDemo:async()=>browser,chromium:{connectOverCDP:async()=>browser}}),
    process,setTimeout,clearTimeout,console:{log(){},error:(...parts)=>errors.push(parts.join(" "))},
  });
  return {errors,code:process.exitCode,draws,shots,disconnects};
}

for(const connector of ["claude","opencode"]) {
  test(connector+": capture the selected tab once and disconnect",async()=>{
    assert.deepEqual(await exercise(connector,false),{errors:[],code:0,draws:1,shots:1,disconnects:1});
  });
  test(connector+": a lost page is a capture failure, never a missing connection or a replay",async()=>{
    const result=await exercise(connector,true);
    assert.equal(result.code,1);
    assert.equal(result.draws,1);assert.equal(result.shots,1);assert.equal(result.disconnects,1);
    assert.match(result.errors.join(" "),/screenshot.*Page closed/i);
  });
}
