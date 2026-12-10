// Real embedded Chromium from the candidate's own helper binary; raw CDP
// never leaves the fixture. No real Desktop instance or browser profile.
import assert from "node:assert/strict";
import {spawn} from "node:child_process";
import {randomUUID} from "node:crypto";
import {once} from "node:events";
import {mkdir,mkdtemp} from "node:fs/promises";
import {createRequire} from "node:module";
import {createServer} from "node:net";
import path from "node:path";
import {setTimeout as delay} from "node:timers/promises";

const require=createRequire(import.meta.url);
const {createAgentBroker,createPipeTarget}=require("../src/host/demonstrations/transport.cjs");
const {createEmbeddedControl}=require("../src/host/demonstrations/embedded-control.cjs");

export const demoCommand = [
  'ELECTRON_RUN_AS_NODE=1 "$GD_PLAYWRIGHT_NODE" <<\'NODE\'',
  '(async () => {',
  '  const browser = await require(process.env.GD_PLAYWRIGHT_CONNECT).connectClaudeDemo();',
  '  try {',
  '    const pages = browser.contexts()[0].pages();',
  "    console.log('Open tabs:', pages.length);",
  "    for (const page of pages) console.log('title:', await page.title());",
  '  } finally { await browser.close(); }',
  "})().catch(e => { console.error('Demonstration connection unavailable:', e.message); process.exitCode=1; });",
  'NODE',
].join("\n");

export async function startClaudeDemo({root,executable,resourcesPath}) {
  const home=await mkdtemp(path.join(root,"embedded-demo-")), temp=path.join(home,"tmp");
  await mkdir(temp,{recursive:true,mode:0o700});
  const proc=spawn(executable,["--user-data-dir="+path.join(home,"profile"),"--remote-debugging-pipe",
    "--no-first-run","--no-default-browser-check","--disable-extensions","--disable-sync",
    "--disable-background-networking","--disable-component-update","--disable-default-apps","--disable-breakpad",
    "--password-store=basic","--use-mock-keychain","--window-size=1100,665","--hide-scrollbars",
    "--force-device-scale-factor=2","--goga-demonstration-helper"], {
    cwd:home, env:{HOME:home,CFFIXED_USER_HOME:home,TMPDIR:temp,PATH:"/usr/bin:/bin",LANG:"en_US.UTF-8"},
    stdio:["pipe","pipe","ignore","pipe","pipe"],
  });
  const ended=once(proc,"exit").catch(()=>{}),control=createEmbeddedControl(proc),pipe=createPipeTarget(proc,undefined,control);
  let attaches=0;
  const slot="test-demo-"+randomUUID(), broker=createAgentBroker({resolveUpstream:id=>{
    assert.equal(id,slot); attaches++; return pipe;
  }});
  const close=async()=>{
    try { await broker.close(); } finally {
      proc.kill("SIGTERM");
      if (await Promise.race([ended.then(()=>true),delay(1800,false,{ref:false})])!==true) {
        proc.kill("SIGKILL"); await ended;
      }
    }
  };
  try {
    await pipe.command("Browser.getVersion");
    const title="embedded-tab-"+randomUUID(), url="data:text/html,<title>"+title+"</title>";
    const {targetId}=await control.call("Target.createTarget",{url});
    const assertPage=async()=>{
      let ok=false;
      for(let n=0;n<60 && !ok;n++){
        const {targetInfos}=await pipe.command("Target.getTargets");
        const pages=targetInfos.filter(t=>t.type==="page");
        ok=pages.length===1 && pages[0].targetId===targetId && pages[0].title===title;
        if(!ok) await delay(40);
      }
      assert.ok(ok,"The original isolated demonstration tab is not present");
    };
    await assertPage();
    const reserve=createServer();reserve.listen(0,"127.0.0.1");await once(reserve,"listening");
    const port=reserve.address().port;await new Promise(r=>reserve.close(r));
    await broker.arm(slot,port);
    const diagramTarget=async(titleToFind)=>{
      // Inspect the owner's existing pipe. This must not simulate a second
      // Playwright attachment or create a replacement page after the tool ran.
      const {targetInfos}=await pipe.command("Target.getTargets");
      const pages=targetInfos.filter(t=>t.type==="page");
      assert.ok(pages.some(t=>t.targetId===targetId && t.title===title),"Original demonstration tab disappeared");
      const matches=pages.filter(t=>t.title===titleToFind && t.targetId!==targetId);
      assert.equal(matches.length,1,"Missing or duplicated diagram tab");return matches[0].targetId;
    };
    return {title,assertPage,close,attaches:()=>attaches,
      assertDiagram:async(diagram)=>{await diagramTarget(diagram);},
      removeDiagram:async(diagram)=>{await control.call("Target.closeTarget",{targetId:await diagramTarget(diagram)});await assertPage();},
      access:async()=>{
      const addr=await broker.assistantEndpoint(slot);
      assert.ok(addr,"The isolated show did not issue a live agent lease (broker: "+broker.state().phase+")");
      return {...addr,playwright:path.join(resourcesPath,"assistant-runtimes","playwright-core","index.js"),node:executable};
    }};
  } catch(error){await close(); throw error;}
}
