// Explicit opt-in: disposable synthetic project, no Git/Goga/user data.
import { build } from "esbuild";
import { mkdtemp, mkdir, writeFile, rm } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import path from "node:path";
const parent = path.resolve("work/overview-acceptance");
await mkdir(parent, { recursive: true });
const root = await mkdtemp(path.join(parent, "benchmark-"));
await build({
  stdin: {
    loader: "ts",
    resolveDir: process.cwd(),
    sourcefile: "overview-benchmark.ts",
    contents: `
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { HostService } from './src/host/service';
import { DesktopStateStore } from './src/host/desktop-state';
const base=${JSON.stringify(root)}, root=base+'/project', home=base+'/home';
await mkdir(root); await mkdir(home);
const setup=performance.now();
for(let d=0;d<20;d++){
  const dir='module-'+String(d).padStart(2,'0'); await mkdir(root+'/'+dir);
  await Promise.all(Array.from({length:500},(_,f)=>writeFile(root+'/'+dir+'/file-'+f+'.ts','export const value = '+f+';\\n')));
}
const fixtureSetupMs=performance.now()-setup;
const state=new DesktopStateStore(home,base+'/data');
await state.addProject({id:'benchmark',name:'Synthetic',path:root});
const schema=Array.from({length:20},(_,d)=>({cell:'module-'+String(d).padStart(2,'0'),description:'Synthetic module',types:[],usages:[],dependencies:{},children:[]}));
const counts={schema:0,contract:0};
const host=new HostService({home,dataDir:base+'/data',runner:{command:async (_exe,args)=>{const kind=args[0];counts[kind]++;return {stdout:JSON.stringify(kind==='schema'?schema:{'module-00':{}}),stderr:''};},start:()=>{throw Error('No process allowed')},kill:()=>{}} as any});
const timed=async(fn)=>{const a=performance.now();const value=await fn();return {ms:performance.now()-a,value};};
try{
  const cold=await timed(()=>Promise.all([host.listOverviewDirectory('benchmark',''),host.readOverviewSchema('benchmark')]));
  const callsAfterCold={...counts};
  const file=await timed(()=>host.readOverviewFile('benchmark','module-00/file-0.ts'));
  await host.listOverviewDirectory('benchmark','module-00'); await host.readOverviewContract('benchmark','module-00');
  const samples=[];
  for(let i=0;i<5;i++) samples.push((await timed(()=>Promise.all([host.readOverviewSchema('benchmark'),host.listOverviewDirectory('benchmark',''),host.listOverviewDirectory('benchmark','module-00'),host.readOverviewFile('benchmark','module-00/file-0.ts'),host.readOverviewContract('benchmark','module-00')]))).ms);
  const search=await timed(()=>host.searchOverviewFiles('benchmark','','file-499'));
  const result={synthetic:true,files:10000,directories:20,fixtureSetupMs,coldHostOverviewMs:cold.ms,rootEntries:cold.value[0].entries.length,callsAfterCold,fileOpenHostMs:file.ms,refreshFiveSamplesMs:samples,refreshMedianMs:[...samples].sort((a,b)=>a-b)[2],searchMs:search.ms,searchMatches:search.value.entries.length,searchTruncated:search.value.truncated,realGogaProcesses:0,realGitProcesses:0,note:'First API request, not OS-cold disk. CLI is a synthetic Runner; real filesystem and Host checks. Refresh only loaded folders and open file.'};
  await writeFile(base+'/RESULT.json',JSON.stringify(result,null,2)); console.log(JSON.stringify(result,null,2));
}finally{await host.dispose();await rm(root,{recursive:true,force:true});await rm(home,{recursive:true,force:true});}
`,
  },
  outfile: path.join(root, "benchmark.mjs"),
  bundle: true,
  platform: "node",
  format: "esm",
  packages: "external",
});
const result = spawnSync(process.execPath, [path.join(root, "benchmark.mjs")], {
  stdio: "inherit",
  timeout: 120000,
});
if (result.error) throw result.error;
if (result.status !== 0) process.exitCode = 1;
console.log("Evidence: " + root);
