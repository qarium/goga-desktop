import { describe, expect, it, vi } from "vitest";
import { NativeBackgroundTasks, type NativeBackgroundResult } from "../src/host/assistant/native-background-tasks";

function command() {
  let finish!: (result: NativeBackgroundResult)=>void;
  const result = new Promise<NativeBackgroundResult>(r => { finish=r; });
  return {id:"native-only",toolCallId:"native-call",stop:vi.fn(async()=>true),result,finish};
}
describe("native background tasks",()=>{
  it("binds one opaque ID per native command; current and subsequent turns do not restart or cancel it",async()=>{
    const tasks=new NativeBackgroundTasks(), job=command(), persist=vi.fn(async()=>{});
    const row=tasks.track("chat","turn1",job,persist);
    expect(tasks.track("chat","turn1",job,persist).id).toBe(row.id);
    expect(row.id).not.toBe(job.id);
    expect(tasks.list("different")).toEqual([]);
    expect(await tasks.stop("different",row.id)).toBe(false);
    expect(job.stop).not.toHaveBeenCalled();
    job.finish({state:"failed",exitCode:37}); await job.result; await tasks.flush();
    expect(tasks.list("chat")).toEqual([{id:row.id,state:"failed",exitCode:37}]);
    expect(persist).toHaveBeenCalledTimes(1);
    expect(await tasks.stop("chat",row.id)).toBe(false);
  });
  it("coalesces double clicks and waits for observed terminal state on quit, not just a positive stop reply",async()=>{
    const tasks=new NativeBackgroundTasks(), job=command(), other=command();
    const a=tasks.track("a","one",job,async()=>{}); tasks.track("b","two",other,async()=>{});
    await Promise.all([tasks.stop("a",a.id),tasks.stop("a",a.id)]);
    expect(job.stop).toHaveBeenCalledTimes(1);
    let drained=false;
    const drain=tasks.shutdown().then(()=>{drained=true;});
    await new Promise(r=>setTimeout(r,2)); expect(drained).toBe(false);
    expect(other.stop).toHaveBeenCalledTimes(1);
    job.finish({state:"cancelled"}); other.finish({state:"completed",exitCode:0});
    await drain; expect(job.stop).toHaveBeenCalledTimes(1);
  });
  it("does not present a lost link as stopped; a declined native stop can be retried",async()=>{
    const tasks=new NativeBackgroundTasks(), job=command(); job.stop.mockResolvedValueOnce(false);
    const a=tasks.track("a","one",job,async()=>{});
    expect(await tasks.stop("a",a.id)).toBe(false); expect(tasks.list("a")[0].state).toBe("running");
    expect(await tasks.stop("a",a.id)).toBe(true); job.finish({state:"unknown"});
    await job.result; await tasks.flush(); expect(tasks.list("a")[0].state).toBe("unknown");
  });
  it("joins an in-flight user Stop at quit even when the native terminal event arrived before the RPC/EOF",async()=>{
    const tasks=new NativeBackgroundTasks(), job=command();
    let acknowledge!:()=>void, published!:()=>void;
    const persisted=new Promise<void>(r=>{published=r;});
    job.stop.mockImplementationOnce(()=>new Promise<boolean>(r=>{acknowledge=()=>r(true);}));
    const row=tasks.track("owner","turn",job,async()=>{published();});
    const clicked=tasks.stop("owner",row.id);
    await Promise.resolve(); // The native stop is now waiting for its own adapter.
    job.finish({state:"cancelled"});
    await persisted;
    expect(tasks.list("owner")).toEqual([{id:row.id,state:"cancelled"}]);
    let closed=false;
    const quit=tasks.shutdown().then(()=>{closed=true;});
    try {
      await new Promise<void>(r=>setImmediate(r));
      expect(closed).toBe(false);
      expect(job.stop).toHaveBeenCalledOnce();
    } finally { acknowledge(); await quit; }
    expect(await clicked).toBe(true);
    expect(job.stop).toHaveBeenCalledOnce();
  });
  it.each(["declined","disconnected"] as const)("does not claim a confirmed quit on a %s stop with a lost native result",async reason=>{
    const tasks=new NativeBackgroundTasks(), job=command();
    let reply!:()=>void, published!:()=>void;
    const persisted=new Promise<void>(r=>{published=r;});
    job.stop.mockImplementationOnce(()=>new Promise<boolean>((resolve,reject)=>{
      reply=()=>reason==="declined"?resolve(false):reject(Error("native stop connection lost"));
    }));
    const row=tasks.track("owner","turn",job,async()=>{published();});
    const clicked=tasks.stop("owner",row.id);
    await Promise.resolve();
    job.finish({state:"unknown"});
    await persisted;
    const quitting=tasks.shutdown().then(()=>true,()=>false);
    reply();
    expect(await quitting).toBe(false);
    expect(await clicked).toBe(false);
    expect(tasks.list("owner")).toEqual([{id:row.id,state:"unknown"}]);
    expect(job.stop).toHaveBeenCalledOnce();
  });
  it.each([
    {end:{state:"cancelled"} as const, confirmed:false},
    {end:{state:"failed",exitCode:17} as const, confirmed:true},
  ])("preserves the native $end.state result if a simultaneous Stop was not accepted",async({end,confirmed})=>{
    const tasks=new NativeBackgroundTasks(),job=command();
    let reply!:(ok:boolean)=>void;
    job.stop.mockImplementationOnce(()=>new Promise<boolean>(resolve=>{reply=resolve;}));
    const row=tasks.track("owner","turn",job,async()=>{});
    const clicked=tasks.stop("owner",row.id);
    await Promise.resolve();
    job.finish(end);
    await new Promise<void>(r=>setImmediate(r));
    const quitting=tasks.shutdown().then(()=>true,()=>false);
    reply(false);
    expect(await quitting).toBe(confirmed);
    expect(await clicked).toBe(false);
    expect(tasks.list("owner")).toEqual([{id:row.id,...end}]);
    expect(job.stop).toHaveBeenCalledOnce();
  });
});

it.each(["success","failure"] as const)("persists a natural exit first, then independently confirms owner release (%s)",async outcome=>{
  const tasks=new NativeBackgroundTasks(), job=command();
  let finishOwner!:()=>void;
  let pending=true;
  const release=vi.fn(()=>new Promise<void>((resolve,reject)=>{finishOwner=()=>{
    if(outcome==="failure" && pending) {pending=false;reject(Error("unconfirmed"));}
    else resolve();
  };}));
  const saved=vi.fn(async()=>{});
  tasks.track("chat","turn",{...job,release},saved);
  job.finish({state:"failed",exitCode:37});await new Promise(r=>setImmediate(r));await tasks.flush();
  expect(saved).toHaveBeenCalledWith(expect.objectContaining({state:"failed",exitCode:37}));
  let closed=false;const quit=tasks.shutdown().then(()=>{closed=true;return true;},()=>false);
  await new Promise(r=>setImmediate(r));expect(closed).toBe(false);
  expect(release).toHaveBeenCalledOnce();
  finishOwner();expect(await quit).toBe(outcome==="success");
  expect(tasks.list("chat")[0]).toMatchObject({state:"failed",exitCode:37});expect(job.stop).not.toHaveBeenCalled();
  if(outcome==="failure"){
    const retry=tasks.shutdown();await new Promise(r=>setImmediate(r));
    expect(release).toHaveBeenCalledTimes(2);
    finishOwner();await retry;
  }
});
