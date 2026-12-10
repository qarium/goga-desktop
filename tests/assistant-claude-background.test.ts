import { expect, it, vi } from "vitest";
import { ClaudeBackgroundTasks, claudeBackgroundEvent } from "../src/host/assistant/claude-background-tasks";

it("does not finish the last explicit Stop until the retained session has drained", async () => {
  const registered=vi.fn();
  let drained!:()=>void;
  const released=new Promise<void>(r=>{drained=r;});
  let ack!:(ok:boolean)=>void;
  const nativeStop=new Promise<boolean>(r=>{ack=r;});
  const jobs=new ClaudeBackgroundTasks(()=>true,registered,()=>nativeStop,()=>released);
  jobs.receive({kind:"start",sessionId:"s",id:"j",toolCallId:"c"});
  let stopped=false;
  const stopping=registered.mock.calls[0][0].stop().then(()=>{stopped=true;});
  jobs.receive({kind:"finished",sessionId:"s",id:"j",state:"cancelled"});
  ack(true);
  await new Promise(resolve=>setImmediate(resolve));
  expect(stopped).toBe(false);
  drained(); await stopping;
  expect(stopped).toBe(true);
});

it("publishes only a real approved shell call, never exposes a vendor path or arbitrary summary, and does not invent exit zero", async () => {
  const registered=vi.fn(), stop=vi.fn(async()=>true), idle=vi.fn();
  const job=new ClaudeBackgroundTasks(id=>id==="call",registered,stop,idle);
  const from=(sessionUpdate:string, fields:Record<string,unknown>) => claudeBackgroundEvent({
    sessionId:"session",update:{sessionUpdate,asyncTaskId:"task",...fields}
  },["sensitive-value"])!;
  const spawn=from("async_task_spawned",{toolCallId:"call",taskType:"shell",canStop:true,
    description:"sensitive-value",outputFilePath:"/not-displayed"});
  expect(JSON.stringify(spawn)).not.toMatch(/sensitive|not-displayed/u);
  job.receive({...spawn,toolCallId:"unapproved"} as typeof spawn);
  expect(registered).not.toHaveBeenCalled();
  job.receive(spawn);job.receive(spawn);
  expect(registered).toHaveBeenCalledTimes(1);
  const row=registered.mock.calls[0][0];
  expect(job.hasJobs).toBe(true);
  expect(await row.stop()).toBe(true);
  expect(stop).toHaveBeenCalledTimes(1);
  expect(stop).toHaveBeenCalledWith("task");
  job.receive(from("async_task_state_update",{state:"stopped",summary:"not-for-display"}));
  await expect(row.result).resolves.toEqual({state:"cancelled"});
  expect(job.hasJobs).toBe(false);
  expect(idle).toHaveBeenCalledOnce();
});
it("marks a disconnected task unknown and drops foreign or forged fields", async () => {
  const registered=vi.fn(), job=new ClaudeBackgroundTasks(()=>true,registered,vi.fn(),vi.fn());
  expect(claudeBackgroundEvent({sessionId:"s",update:{sessionUpdate:"async_task_spawned",asyncTaskId:"bad/key",
    toolCallId:"t",taskType:"shell",canStop:true}},[])).toBeUndefined();
  expect(claudeBackgroundEvent({sessionId:"s",update:{sessionUpdate:"async_task_spawned",asyncTaskId:"a",
    toolCallId:"t",taskType:"agent",canStop:true}},[])).toBeUndefined();
  job.receive({sessionId:"s",id:"j",kind:"start",toolCallId:"t"});
  job.disconnect();
  await expect(registered.mock.calls[0][0].result).resolves.toEqual({state:"unknown"});
});
it("retains the channel until the real stop RPC acknowledges even if its terminal event arrives first", async()=>{
  let ack!:(value:boolean)=>void;
  const registered=vi.fn(), idle=vi.fn();
  const job=new ClaudeBackgroundTasks(()=>true,registered,()=>new Promise(r=>{ack=r;}),idle);
  job.receive({sessionId:"s",id:"job",kind:"start",toolCallId:"t"});
  const stopping=registered.mock.calls[0][0].stop();
  job.receive({sessionId:"s",id:"job",kind:"finished",state:"cancelled"});
  expect(idle).not.toHaveBeenCalled();
  ack(true);
  expect(await stopping).toBe(true);
  expect(idle).toHaveBeenCalledOnce();
});

import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { closeClaudeBackgroundOwner } from "../src/host/assistant/claude-background-owner";

it.skipIf(process.platform==="win32").each(process.platform==="darwin"?[false,true]:[false])(
  "waits for the owned group after EOF; unrelated group is preserved (signal 0 denied: %s)",async denied=>{
  const dir=await mkdtemp(path.join(tmpdir(),"goga-owned-group-"));
  const report=path.join(dir,"saved");
  // This orphan inherits its parent's group, not its stdio. The actual OS
  // 'close' notification on the owner occurs before the late profile write.
  const workerScript="setTimeout(()=>require('node:fs').writeFileSync(process.argv[1],'saved'),550)";
  const leader=spawn(process.execPath,["-e",`
    const c=require('node:child_process').spawn(process.execPath,["-e",process.argv[1],process.argv[2]],{stdio:"ignore"});
    c.unref();process.stdout.write("ready");process.stdin.resume();process.stdin.once("end",()=>process.exit(0));
  `,workerScript,report],{detached:true,stdio:["pipe","pipe","ignore"]});
  const neighbor=spawn(process.execPath,["-e","process.stdin.resume()"],{detached:true,stdio:["pipe","ignore","ignore"]});
  const closeNeighbor=once(neighbor,"close");
  const kill=process.kill.bind(process);
  const observed=denied ? vi.spyOn(process,"kill").mockImplementation((pid,sig)=>{
    if(pid===-leader.pid! && sig===0) throw Object.assign(Error("Probe denied"),{code:"EPERM"});
    return kill(pid,sig);
  }) : undefined;
  try{
    await once(leader.stdout,"data");
    await closeClaudeBackgroundOwner(leader);
    expect(await readFile(report,"utf8").catch(()=>"not saved")).toBe("saved");
    expect(neighbor.exitCode).toBe(null);
    expect(neighbor.signalCode).toBe(null);
  }finally{
    observed?.mockRestore();
    neighbor.stdin.end();await closeNeighbor;
    // The purpose-built short worker may still be finishing after a red test.
    await new Promise(resolve=>setTimeout(resolve,650));
    await rm(dir,{recursive:true,force:true});
  }
});

it("joins a naturally finished task during owner drain without issuing a second stop",async()=>{
  const register=vi.fn(),nativeStop=vi.fn(async()=>true);
  let finish!:()=>void;const drain=new Promise<void>(resolve=>{finish=resolve;});
  const tasks=new ClaudeBackgroundTasks(()=>true,register,nativeStop,()=>drain);
  tasks.receive({sessionId:"s",id:"id",kind:"start",toolCallId:"call"});
  tasks.receive({sessionId:"s",id:"id",kind:"finished",state:"completed"});
  let returned=false;
  const joined=register.mock.calls[0][0].stop().then((ok:boolean)=>{returned=true;return ok;});
  await new Promise(resolve=>setImmediate(resolve));expect(returned).toBe(false);
  finish();expect(await joined).toBe(true);expect(nativeStop).not.toHaveBeenCalled();
});

it.each(["before","after"] as const)("records a verified exit independently of owner cleanup (%s end_turn)",async order=>{
  let end!:()=>void;const endTurn=new Promise<void>(r=>{end=r;});
  let rejectRelease!:(e:Error)=>void;const release=new Promise<void>((_,r)=>{rejectRelease=r;});
  void release.catch(()=>{});
  const register=vi.fn();
  const jobs=new ClaudeBackgroundTasks(()=>true,register,vi.fn(),async()=>{await endTurn;await release;},
    async()=>({exitCode:37,output:"masked marker"}));
  jobs.receive({sessionId:"s",id:"j",kind:"start",toolCallId:"c"});
  jobs.receive({sessionId:"s",id:"j",kind:"capture",file:"fixture"});
  if(order==="after")end();
  jobs.receive({sessionId:"s",id:"j",kind:"finished",state:"failed"});
  const observed=vi.fn();void register.mock.calls[0][0].result.then(observed);
  await new Promise(r=>setImmediate(r));
  try { expect(observed).toHaveBeenCalledWith({state:"failed",exitCode:37,output:"masked marker"}); }
  finally{end();rejectRelease(Error("fixture owner unavailable"));}
  await expect(register.mock.calls[0][0].result).resolves.toMatchObject({state:"failed",exitCode:37});
});

it.each(["spawn", "repeat-spawn", "running", "progress", "finish", "late-terminal"] as const)(
  "reads the same approved native receipt when ACP announces the capture at %s", async phase => {
    const register = vi.fn(), read = vi.fn(async () => ({exitCode:37, output:"masked output"}));
    const tasks = new ClaudeBackgroundTasks(id => id==="c", register, vi.fn(), vi.fn(), read);
    const root = "/private/tmp/goga-private-capture", sid = "c61a66ce-3223-49c6-a31d-bef042bb23cd", id = "b1234";
    const {userInfo} = await import("node:os");
    const file = path.join(root,"claude-"+userInfo().uid,"-project",sid,"tasks",id+".output");
    const send = (sessionUpdate:string, fields:Record<string,unknown>) => {
      const event = claudeBackgroundEvent({ sessionId:sid, update:{sessionUpdate,asyncTaskId:id,...fields}}, [], root);
      if (event) tasks.receive(event);
    };
    send("async_task_spawned",{taskType:"shell",canStop:true,toolCallId:"c",...(phase==="spawn"&&{outputFilePath:file})});
    if(phase==="repeat-spawn") send("async_task_spawned",{taskType:"shell",canStop:true,toolCallId:"c",outputFilePath:file});
    if(phase==="running") send("async_task_state_update",{state:"running",outputFilePath:file});
    if(phase==="progress") send("async_task_progress",{outputFilePath:file});
    send("async_task_state_update",{state:"failed",...(phase==="finish"&&{outputFilePath:file})});
    if(phase==="late-terminal"){
      await new Promise(resolve=>setImmediate(resolve));
      send("async_task_state_update",{state:"failed",outputFilePath:file});
    }
    await expect(register.mock.calls[0][0].result).resolves.toEqual({state:"failed",exitCode:37,output:"masked output"});
    expect(read).toHaveBeenCalledExactlyOnceWith(sid,id,"failed",file);
  });
