import {afterEach,describe,expect,it} from "vitest";
import {mkdtemp,readFile,readdir,lstat,symlink,link,writeFile,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import path from "node:path";
import {createAssistantTrace, isAssistantTraceRequested} from "../src/host/assistant/assistant-debug-trace";

const dirs:string[]=[];
async function home(){const dir=await mkdtemp(path.join(tmpdir(),"trace-test-"));dirs.push(dir);return dir;}
afterEach(async()=>{for(const d of dirs.splice(0))await rm(d,{recursive:true,force:true});});
describe("local assistant trace",()=>{
  it("requires opt-in: ordinary builds never open a journal",async()=>{
    const dir=await home();
    expect(isAssistantTraceRequested(dir, undefined)).toBe(false);
    expect(isAssistantTraceRequested(dir, "true")).toBe(false);
    expect(isAssistantTraceRequested(dir, "1")).toBe(true);
    await writeFile(path.join(dir,"goga-assistant-trace.enabled"),"1\n");
    expect(isAssistantTraceRequested(dir, undefined)).toBe(true);
    const trace=createAssistantTrace(dir,false);
    trace.event("app.start"); await trace.flush();expect(await readdir(dir)).toEqual(["goga-assistant-trace.enabled"]);
  });
  it("correlates repeated IDs without ever writing arbitrary input, output or errors",async()=>{
    const dir=await home(), trace=createAssistantTrace(dir,true), secret="test-canary-UNSAFE-123";
    trace.event("app.start",{callId:secret,tool:"bash",exitCode:0,command:secret,reason:secret,output:secret,path:secret});
    trace.event("app.start",{callId:secret,ordinal:27,reason:{message:secret},state:secret,sessionId:"another-id"});
    trace.event(secret,{reason:"unknown"});
    await trace.flush();
    const file=path.join(dir,"assistant-debug","events.jsonl");
    const raw=await readFile(file,"utf8");const rows=raw.trim().split("\n").map(s=>JSON.parse(s));
    expect(rows).toHaveLength(2);expect(raw).not.toContain(secret);expect(raw).not.toContain("another-id");
    expect(rows[0].callId).toBeTruthy();expect(rows[0].callId).toBe(rows[1].callId);expect(rows[1].sessionId).not.toBe(rows[0].callId);
    expect(rows[0]).toMatchObject({v:1,event:"app.start",seq:1,tool:"bash",exitCode:0});
    expect(rows[1]).toMatchObject({seq:2,ordinal:27});expect(rows[1]).not.toHaveProperty("reason");
    expect((await lstat(file)).mode&0o777).toBe(0o600);
    expect((await lstat(path.dirname(file))).mode&0o777).toBe(0o700);
  });
  it("keeps bounded rotated segments and preserves the newest complete event",async()=>{
    const dir=await home(),trace=createAssistantTrace(dir,true,{segmentBytes:512});
    for(let i=0;i<100;i++)trace.event("app.start",{ordinal:i});
    await trace.flush();const traceDir=path.join(dir,"assistant-debug");
    const names=await readdir(traceDir);
    expect(names.sort()).toEqual(["events.1.jsonl","events.2.jsonl","events.jsonl"]);
    for(const n of names)expect((await lstat(path.join(traceDir,n))).size).toBeLessThanOrEqual(512);
    expect(JSON.parse((await readFile(path.join(traceDir,"events.jsonl"),"utf8")).trim().split("\n").at(-1)!)).toMatchObject({ordinal:99});
  });
  it("does not follow a linked directory or append to a linked file; logging failure is nonfatal",async()=>{
    const dir=await home(),external=await home(), traceDir=path.join(dir,"assistant-debug");
    await symlink(external,traceDir);let trace=createAssistantTrace(dir,true);
    trace.event("app.start");await trace.flush();expect(await readdir(external)).toEqual([]);
    await rm(traceDir);trace=createAssistantTrace(dir,true);trace.event("app.start");await trace.flush();
    const out=path.join(traceDir,"events.jsonl"), sensitive=path.join(external,"test.txt");await writeFile(sensitive,"untouched");
    await rm(out);await link(sensitive,out);trace.event("app.start");await trace.flush();
    expect(await readFile(sensitive,"utf8")).toBe("untouched");
  });
});
