import { randomUUID } from "node:crypto";
import type { AssistantBackgroundTask, AssistantToolActivity, AssistantMessage } from "../../shared/assistant";

export type NativeBackgroundResult = { state: Exclude<AssistantBackgroundTask["state"],"running">; exitCode?: number; output?:string; truncated?:true };
export interface NativeBackgroundTask {
  id: string;
  toolCallId: string;
  stop(): Promise<boolean>;
  result: Promise<NativeBackgroundResult>;
  /** Independent owner teardown after the observed command exit. No replay. */
  release?(): Promise<void>;
}
type Entry = {
  owner: string; key: string; view: AssistantBackgroundTask;
  job?: NativeBackgroundTask; stopping?: Promise<boolean>; finished: Promise<void>;
  release?: ()=>Promise<void>; releasing?: Promise<void>;
};

/** Bookkeeping for already started native jobs. No commands, PIDs, credentials
 * or native task handles cross IPC; this class cannot launch or replay anything. */
export class NativeBackgroundTasks {
  private rows=new Map<string, Entry>();
  private writes=new Set<Promise<void>>();
  private closing=false;
  track(owner:string, turn:string, task:NativeBackgroundTask,
    persist:(status:AssistantBackgroundTask)=>Promise<void>): AssistantBackgroundTask {
    const key=JSON.stringify([turn,task.toolCallId,task.id]);
    for(const e of this.rows.values()) if(e.owner===owner && e.key===key) return {...e.view};
    const id=randomUUID(), e:Entry={owner,key,view:{id,state:"running"},job:task,finished:Promise.resolve(),release:task.release};
    this.rows.set(id,e);
    e.finished=task.result.catch(():NativeBackgroundResult=>({state:"unknown"})).then(value=>{
      e.view={id,state:value.state,...(Number.isSafeInteger(value.exitCode) && {exitCode:value.exitCode}),
        ...(typeof value.output==="string" && Buffer.byteLength(value.output)<=2048 && {output:value.output}),
        ...(value.truncated===true && {truncated:true})};
      delete e.job;
      // A native terminal notification and completion of the earlier Stop
      // RPC (which may own an adapter until EOF) are independent events.
      // Publish the result now, but keep the in-flight stop joinable at quit.
      const stopping=e.stopping;
      if(stopping) void stopping.then(()=>{
        if(e.stopping===stopping) delete e.stopping;
        this.trim();
      });
      const write=Promise.resolve().then(()=>persist({...e.view}));
      this.writes.add(write);
      void write.then(()=>{this.writes.delete(write);this.trim();},()=>{this.writes.delete(write);});
      // Closing the harness can take longer (or fail) after a real command
      // exit. Do not turn a verified exit into unknown, or delay its write.
      if(e.release) void this.release(e).catch(()=>{});
      // Terminal state remains available in memory even if saving it failed.
    });
    if(this.closing) void this.stop(owner,id).catch(()=>{});
    return {...e.view};
  }
  private release(e:Entry):Promise<void> {
    if (!e.release) return Promise.resolve();
    if (!e.releasing) {
      e.releasing=Promise.resolve().then(e.release).then(()=>{
        delete e.release;this.trim();
      }).finally(()=>{delete e.releasing;});
    }
    return e.releasing;
  }
  private trim(){
    if(this.rows.size<=512) return;
    for(const [id,e] of this.rows) if(!e.job && !e.stopping && !e.release && this.rows.size>512) this.rows.delete(id);
  }
  list(owner:string){return [...this.rows.values()].filter(e=>e.owner===owner).map(e=>({...e.view}));}
  stop(owner:string,id:string):Promise<boolean>{
    const e=this.rows.get(id); if(e?.owner!==owner || !e.job) return Promise.resolve(false);
    if(!e.stopping){
      const task=e.job;
      const stop=Promise.resolve().then(()=>task.stop()).catch(()=>false);
      e.stopping=stop;
      void stop.then(ok=>{if(!ok && e.stopping===stop) delete e.stopping;});
    }
    return e.stopping;
  }
  async flush(){await Promise.all([...this.writes]);}
  /** Confirm native outcomes while the foreground worker is still alive.
   * Do not wait on history writes here: those may require the turn to finish. */
  async stopRunning(){
    this.closing=true;
    try{
      for(;;){
        const pending=[...this.rows.values()].filter(e=>e.job || e.stopping || e.release);
        if(!pending.length) break;
        let timer:ReturnType<typeof setTimeout>|undefined;
        try{
          await Promise.race([
            Promise.all(pending.map(async e=>{
              if(e.job || e.stopping) {
                const ok=await (e.stopping ?? this.stop(e.owner,e.view.id));
                if(!ok && (e.job || e.view.state==="cancelled")) throw Error("Native stop not confirmed");
                await e.finished;
                if(e.view.state==="unknown") throw Error("Native process outcome unknown");
              }
              await this.release(e);
            })),
            new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error("Native stop not confirmed")),10_000);timer.unref();})
          ]);
        }finally{clearTimeout(timer);}
      }
    }catch(error){this.closing=false;throw error;}
  }
  async shutdown(){await this.stopRunning();await this.flush();}
}
/** Update the original call in place; never attach a late event to the last turn. */
export function settleBackgroundRow(messages: AssistantMessage[], task: AssistantBackgroundTask) {
  for(const m of messages) for(const row of m.toolActivity ?? []) if(row.background?.id===task.id){
    row.background={...task}; return true;
  }
  return false;
}
export function attachBackgroundRow(row: AssistantToolActivity, task: AssistantBackgroundTask){row.background={...task};}
