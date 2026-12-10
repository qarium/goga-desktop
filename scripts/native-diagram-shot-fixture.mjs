// A real browser-rendered workflow and a fresh visual proof. The marker lives
// only in canvas pixels: it isn't in the command, DOM text or shell output.
import assert from "node:assert/strict";
import {randomUUID} from "node:crypto";
import {createRequire} from "node:module";
import path from "node:path";

const require=createRequire(import.meta.url);
const {PNG,jpegjs}=createRequire(require.resolve("playwright-core/package.json"))("./lib/utilsBundle.js");

function draw() {
  const el=document.getElementById("agenda");
  const w=el.width,h=el.height, ctx=el.getContext("2d");
  const im=ctx.createImageData(w,h),pixels=im.data;
  // A varied background makes the screenshot genuinely cross the old frame
  // size, even when Claude's real reader converts it to a JPEG before delivery.
  for(let i=0;i<pixels.length;i+=65536)
    crypto.getRandomValues(pixels.subarray(i,Math.min(i+65536,pixels.length)));
  for(let i=3;i<pixels.length;i+=4)pixels[i]=255;
  ctx.putImageData(im,0,0);
  ctx.fillStyle="#091a29";ctx.fillRect(0,354,w,190);
  ctx.font="bold 25px sans-serif";ctx.fillStyle="white";
  ctx.fillText("Postmortems: agenda",48,396);
  ["Collect messages","Incident cards","Compose message"].forEach((label,i)=>{
    const x=48+i*407;
    ctx.fillStyle=["#127244","#235dbb","#854699"][i];ctx.fillRect(x,420,300,80);
    ctx.fillStyle="white";ctx.font="bold 22px sans-serif";ctx.fillText(label,x+28,468);
    if(i<2){
      ctx.fillStyle="#ffbe3b";ctx.fillRect(x+300,456,105,8);
      ctx.beginPath();ctx.moveTo(x+404,460);ctx.lineTo(x+387,447);ctx.lineTo(x+387,473);ctx.fill();
    }
  });
  const bits=crypto.getRandomValues(new Uint8Array(32));
  for(let i=0;i<bits.length;i++){
    ctx.fillStyle=bits[i]&1?"#ededed":"#171717";ctx.fillRect(12*i,0,12,24);
  }
}

export function diagramShotFixture({file,connector}){
  assert.ok(path.isAbsolute(file));
  assert.ok(connector==="claude" || connector==="opencode");
  const title="Synthetic postmortems agenda "+randomUUID();
  const script=[
    'ELECTRON_RUN_AS_NODE=1 "$GD_PLAYWRIGHT_NODE" <<\'NODE\'',
    'let stage="connect to demonstration";',
    // This deadline applies only to our synthetic Node child (not Desktop or
    // user Bash). Even a lost newPage/close event must yield a tool result.
    'const watchdog=setTimeout(()=>{console.error("Diagram timed out: "+stage);process.exit(1)},45000);watchdog.unref();',
    '(async()=>{',
    connector==="claude"
      ? 'const b=await require(process.env.GD_PLAYWRIGHT_CONNECT).connectClaudeDemo();'
      : 'const b=await require(process.env.GD_PLAYWRIGHT_CORE).chromium.connectOverCDP(process.env.GD_DEMO_CDP,{noDefaults:true,timeout:8000});',
    'try {stage="open diagram tab";const p=await b.contexts()[0].newPage();',
    'stage="activate diagram tab";await p.bringToFront();',
    'stage="load diagram";await p.setContent('+JSON.stringify('<!doctype html><title>'+title+'</title><style>*{margin:0}html,body,canvas{width:100%;height:100%;overflow:hidden}canvas{display:block;image-rendering:pixelated}</style><canvas id="agenda" width="1248" height="928" aria-label="Postmortems agenda"></canvas>')+',{waitUntil:"domcontentloaded",timeout:20000});',
    'stage="draw diagram";await p.evaluate('+draw.toString()+');',
    'stage="capture screenshot";await p.screenshot({path:'+JSON.stringify(file)+',scale:"device",animations:"disabled",timeout:20000});',
    '}catch(e){throw new Error(stage+": "+e.message)}finally{stage="disconnect";await b.close()}',
    'console.log("Rendered postmortems agenda");',
    '})().catch(e=>{console.error("Diagram: "+e.message);process.exitCode=1}).finally(()=>clearTimeout(watchdog));','NODE',
  ];
  return {title,command:script.join("\n"),verify(mime,bytes){
    assert.ok(mime==="image/png" || mime==="image/jpeg","Native Read returned no supported screenshot");
    const d=mime==="image/png"?PNG.sync.read(bytes):jpegjs.decode(bytes);
    // Capture the native embedded surface. Emulating another window size can
    // capture the offscreen page's initial backing store, not its live output.
    // Claude may downscale the full screenshot: sample in logical diagram
    // coordinates rather than rejecting the harness's lossless visual result.
    assert.ok(d.width>=700 && d.height>=350 && Math.abs(d.width/d.height-1100/578)<0.02,"Unexpected embedded viewport");
    const rgb=(x,y)=>{const i=4*(Math.floor(y*d.height/928)*d.width+Math.floor(x*d.width/1248));return [...d.data.subarray(i,i+3)];};
    const color=(x,y,c)=>{
      const v=rgb(x,y);
      assert.ok(v.every((n,i)=>Math.abs(n-c[i])<27),"Wrong diagram pixel "+x+","+y+": "+v.join(",")+" instead of "+c.join(","));
    };
    for(const [i,c] of [[0,[18,114,68]],[1,[35,93,187]],[2,[133,70,153]]])
      color(62+i*407,435,c);
    for(const x of [373,780])color(x,460,[255,190,59]);
    return Array.from({length:32},(_,i)=>rgb(12*i+6,12)[0]>128?"1":"0").join("");
  }};
}
