// Opt-in regression: two real Vite rebuilds and a renderer-only Electron child.
// No product main, Host, Goga, Git, user settings, running window or dist is used.
// Usage: node scripts/smoke-renderer-assets.mjs [report.json]
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import { build as bundle } from "esbuild";
import { build } from "vite";
import electron from "electron";

const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const temporaryRoot = await fs.mkdtemp(
  path.join(os.tmpdir(), "goga-renderer-smoke-"),
);
const root = await fs.realpath(temporaryRoot);
const source = path.join(root, "dist");
const reportPath = path.resolve(
  process.argv[2] ?? "work/renderer-assets-smoke.json",
);
const entry = path.join(root, "entry.tsx");
const home = path.join(root, "home");
const temp = path.join(root, "temp");
const quoted = (relative) => JSON.stringify(path.join(repo, relative));
const frontend = `
import React, {useRef,useState} from ${quoted("node_modules/react/index.js")};
import {createRoot} from ${quoted("node_modules/react-dom/client.js")};
import {flushSync} from ${quoted("node_modules/react-dom/index.js")};
import {OverviewEditor} from ${quoted("src/renderer/overview/OverviewEditor.tsx")};
import {RetainedViews,useViewActive} from ${quoted("src/renderer/RetainedViews.tsx")};
import {EditorView} from ${quoted("node_modules/@codemirror/view/dist/index.js")};
import {language} from ${quoted("node_modules/@codemirror/language/dist/index.js")};
import {undo,undoDepth} from ${quoted("node_modules/@codemirror/commands/dist/index.js")};
import {loadOverviewLanguage} from ${quoted("src/renderer/overview/languages.ts")};
const original='def alpha():\\r\\n    return "hello"\\r\\n\\r\\nalpha()\\r\\n';
const docs={},memories={};let change,setState,commands,report,cached;
function Editor({state}){const active=useViewActive();const handle=useRef(null);commands=handle;return <OverviewEditor path={state.path} value={docs[state.path]??original} memory={memories[state.path]??={}} onChange={v=>{docs[state.path]=v;change=v}} commands={handle} active={active} readOnly={state.readOnly} onNavigationChange={v=>report=v}/>}
function App(){const[state,set]=useState({path:'initial.txt',active:true,readOnly:false});setState=set;return <RetainedViews activeKey={state.active?'editor':'other'}>{state.active?<Editor state={state}/>:<div>Other view</div>}</RetainedViews>}
flushSync(()=>createRoot(document.querySelector('#root')).render(<App/>));
const view=()=>{const host=document.querySelector('.yaml-code-editor');if(host)cached=EditorView.findFromDOM(host.shadowRoot.querySelector('.cm-content'));return cached};
window.fixture={original,set:next=>flushSync(()=>setState(old=>({...old,...next}))),load:()=>loadOverviewLanguage('main.py').then(s=>({ok:true,name:s?.language.name}),e=>({ok:false,error:String(e)})),edit:()=>{const v=view();v.dispatch({changes:{from:0,insert:'# edit\\r\\n'},selection:{anchor:3}})},undo:()=>undo(view()),go:()=>{const v=view();v.dispatch({selection:{anchor:v.state.doc.toString().lastIndexOf('alpha')}});commands.current.goToDefinition()},back:()=>commands.current.goBack(),data:()=>{const v=view();return {connected:v.dom.isConnected,grammar:v.state.facet(language)?.name??null,doc:v.state.doc.toString(),selection:v.state.selection.main.head,selectionFrom:v.state.selection.main.from,undo:undoDepth(v.state),readOnly:v.state.readOnly,report,stylesheets:v.root.adoptedStyleSheets.length,tokens:[...v.dom.querySelectorAll('[class*=overview-]')].map(n=>({text:n.textContent,class:n.className,color:getComputedStyle(n).color}))}}};
`;
let generation = 0;
async function rebuild() {
  await fs.writeFile(
    entry,
    frontend + `\nwindow.__generation=${++generation};`,
  );
  await fs.writeFile(
    path.join(root, "index.html"),
    '<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src \'self\'; script-src \'self\'; style-src \'self\'; connect-src \'none\'"></head><body><div id="root"></div><script type="module" src="./entry.tsx"></script></body></html>',
  );
  await build({
    configFile: false,
    root,
    base: "./",
    logLevel: "error",
    build: { outDir: source, emptyOutDir: true, minify: false },
  });
}

const main = `
const {app,BrowserWindow}=require('electron');
const fs=require('node:fs/promises');const path=require('node:path');
const assert=require('node:assert/strict');const readline=require('node:readline');
const {prepareRendererAssets}=require('./renderer-assets.cjs');
const root=${JSON.stringify(root)},source=${JSON.stringify(source)};
for(const[key,sub]of[['userData','profile'],['sessionData','session'],['crashDumps','crashes']]){require('node:fs').mkdirSync(path.join(root,sub),{recursive:true});app.setPath(key,path.join(root,sub))}
app.setAppLogsPath(path.join(root,'logs'));app.setName('Disposable renderer assets check');
app.on('window-all-closed',()=>{});const input=readline.createInterface({input:process.stdin});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
const deadline=setTimeout(()=>app.exit(1),60000);let pending;
input.on('line',line=>{if(line==='rebuilt'&&pending){pending();pending=null}});
const rebuild=()=>new Promise(resolve=>{pending=resolve;console.log('GOGA_RENDERER_REBUILD')});
async function check(snapshot){
 const runtime=await prepareRendererAssets(source,!snapshot);
 const win=new BrowserWindow({show:false,width:1100,height:800,webPreferences:{sandbox:true,contextIsolation:true,nodeIntegration:false,backgroundThrottling:false}});
 const errors=[];win.webContents.on('console-message',(_e,...args)=>{const d=typeof args[0]==='object'?args[0]:{level:args[0],message:args[1]};if(d.level==='error'||d.level===3)errors.push(String(d.message))});
 const js=s=>win.webContents.executeJavaScript(s,true);
 const wait=async(fn,label)=>{const until=Date.now()+10000;while(Date.now()<until){if(await fn())return;await pause(20)}throw Error('Timed out: '+label)};
 const states=[];const sample=async label=>{const data=await js('fixture.data()');states.push({label,...data});return data};
 try{
  await win.loadFile(runtime.html);assert.equal(win.webContents.getURL(),require('node:url').pathToFileURL(runtime.html).href);await wait(()=>js('!!window.fixture'),'fixture');
  const before=await sample('before-rebuild');assert.equal(before.grammar,null);
  await rebuild();
  await js('fixture.set({path:"main.py"})');
  if(snapshot)await wait(()=>js('fixture.data().grammar==="python"'),'lazy Python');else await pause(400);
  const opened=await sample('python-after-rebuild');assert.equal(opened.grammar,snapshot?'python':null);assert.equal(opened.tokens.length>0,snapshot);
  await js('fixture.edit()');const edited=await sample('dirty-python');assert.equal(edited.undo,1);assert.equal(edited.doc,'# edit\\r\\n'+before.doc);
  await js('fixture.set({path:"other.txt"})');await js('fixture.set({path:"main.py"})');
  if(snapshot)await wait(()=>js('fixture.data().grammar==="python"'),'reopened Python');else await pause(100);
  const reopened=await sample('reopened-python');assert.equal(reopened.grammar,snapshot?'python':null);assert.equal(reopened.doc,edited.doc);assert.equal(reopened.undo,1);assert.equal(reopened.selection,3);
  if(snapshot){
   await js('fixture.go()');assert.equal((await sample('definition')).selectionFrom,edited.doc.indexOf('alpha'));await js('fixture.back()');assert.equal((await sample('back')).selection,edited.doc.lastIndexOf('alpha'));
   for(let i=0;i<12;i++){await js('fixture.set({active:false})');await js('fixture.set({active:true})')}
   await js('fixture.set({readOnly:true})');const readonly=await sample('read-only');assert.equal(readonly.readOnly,true);assert.equal(readonly.grammar,'python');
   await js('fixture.set({readOnly:false})');const resumed=await sample('resumed');assert.equal(resumed.stylesheets,1);assert.equal(resumed.undo,1);
   for(const[category,color]of[['keyword','rgb(201, 175, 245)'],['string','rgb(184, 217, 155)'],['comment','rgb(135, 154, 179)']])assert.equal(resumed.tokens.find(t=>t.class.includes('overview-'+category)).color,color);
   assert.equal(await js('fixture.undo()'),true);assert.equal((await sample('undo')).doc,before.doc);
  }
  await js('fixture.set({path:"new.py"})');if(snapshot)await wait(()=>js('fixture.data().grammar==="python"'),'new Python');else await pause(100);
  const fresh=await sample('new-python');assert.equal(fresh.grammar,snapshot?'python':null);assert.equal(fresh.tokens.length>0,snapshot);
  const loaded=await js('fixture.load()');assert.equal(loaded.ok,snapshot);if(!snapshot)assert.match(loaded.error,/Failed to fetch dynamically imported module/);
  return{snapshot,html:runtime.html,states,load:loaded,errors};
 }finally{win.destroy();await runtime.dispose();if(snapshot){await assert.rejects(fs.access(path.dirname(runtime.html)));await fs.access(path.join(source,'index.html'))}}
}
app.whenReady().then(async()=>{try{const negative=await check(false);const positive=await check(true);assert.deepEqual(positive.errors,[]);await fs.writeFile(path.join(root,'RESULT.json'),JSON.stringify({passed:true,negative,positive},null,2));clearTimeout(deadline);app.exit(0)}catch(error){console.error(error);await fs.writeFile(path.join(root,'RESULT.json'),JSON.stringify({passed:false,error:String(error),stack:error.stack},null,2));app.exit(1)}});
`;
let child;
try {
  await fs.mkdir(home);
  await fs.mkdir(temp);
  await rebuild();
  await bundle({
    entryPoints: [path.join(repo, "src/main/renderer-assets.ts")],
    outfile: path.join(root, "renderer-assets.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
  });
  await fs.writeFile(path.join(root, "main.cjs"), main);
  child = spawn(
    electron,
    [
      path.join(root, "main.cjs"),
      "--use-mock-keychain",
      "--disable-background-networking",
    ],
    {
      env: {
        HOME: home,
        CFFIXED_USER_HOME: home,
        TMPDIR: path.join(temporaryRoot, "temp"),
        XDG_CONFIG_HOME: path.join(home, "config"),
        XDG_CACHE_HOME: path.join(home, "cache"),
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        LANG: "en_US.UTF-8",
      },
      stdio: ["pipe", "pipe", "inherit"],
    },
  );
  let output = "";
  let rebuilding = Promise.resolve();
  child.stdout.on("data", (chunk) => {
    output += chunk;
    let end;
    while ((end = output.indexOf("\n")) >= 0) {
      const line = output.slice(0, end).trim();
      output = output.slice(end + 1);
      if (line === "GOGA_RENDERER_REBUILD") {
        rebuilding = rebuilding
          .then(rebuild)
          .then(() => child.stdin.write("rebuilt\n"));
        rebuilding.catch((error) => {
          console.error(error);
          child.kill();
        });
      } else if (line) console.log(line);
    }
  });
  const status = await new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  await rebuilding;
  const result = JSON.parse(
    await fs.readFile(path.join(root, "RESULT.json"), "utf8"),
  );
  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(
    reportPath,
    JSON.stringify(
      { ...result, viteGenerations: generation, productProfileUsed: false },
      null,
      2,
    ),
  );
  assert.equal(status, 0);
  assert.equal(result.passed, true);
  console.log(`Renderer assets smoke passed: ${reportPath}`);
} finally {
  if (child && child.exitCode === null) child.kill();
  await fs.rm(root, { recursive: true, force: true });
}
