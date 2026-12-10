import {nativeClaudeJobPath} from "./claude-native-job-output";
import { hasAssistantSecret } from "./env-secret-values";

export type ClaudeBackgroundResult = {state:"completed"|"failed"|"cancelled"|"unknown";exitCode?:number;output?:string;truncated?:true};
export type ClaudeBackgroundJob = {id:string;toolCallId:string;stop:()=>Promise<boolean>;result:Promise<ClaudeBackgroundResult>;release:()=>Promise<void>};
type Event = {sessionId:string;id:string} & ({kind:"start";toolCallId:string;file?:string}|{kind:"capture";file:string}|{kind:"finished";state:ClaudeBackgroundResult["state"];file?:string});
const plain=(v:unknown):v is Record<string,unknown>=>v!==null && typeof v==="object" && !Array.isArray(v);
const safeId=(v:unknown,secrets:readonly string[]):v is string=>typeof v==="string" &&
  /^[a-zA-Z0-9_.:-]{1,160}$/u.test(v) && !hasAssistantSecret(v,secrets);

/** The pinned adapter, but not the public ACP schema used by our other clients,
 * emits these notifications. Do not forward summaries, filesystem output paths,
 * ids from another session, or raw command output from this extension. */
export function claudeBackgroundEvent(params:unknown,secrets:readonly string[],privateJobRoot?:string):Event|undefined {
  if (!plain(params) || !safeId(params.sessionId,secrets) || !plain(params.update)) return;
  const {sessionId,update}=params,id=update.asyncTaskId;
  if (!safeId(id,secrets)) return;
  // The ACP extension de-duplicates the path across all updates. It can
  // first appear on spawn, progress, running state, or terminal metadata.
  const file=privateJobRoot && nativeClaudeJobPath(privateJobRoot,sessionId,id,update.outputFilePath)
    ? update.outputFilePath : undefined;
  if (update.sessionUpdate==="async_task_spawned" && update.taskType==="shell" && update.canStop===true &&
      safeId(update.toolCallId,secrets)) return {sessionId,id,kind:"start",toolCallId:update.toolCallId,...(file && {file})};
  if (update.sessionUpdate==="async_task_state_update" &&
      (update.state==="completed" || update.state==="failed" || update.state==="stopped"))
    return {sessionId,id,kind:"finished",state:update.state==="stopped"?"cancelled":update.state,...(file && {file})};
  if (file && (update.sessionUpdate==="async_task_progress" || update.sessionUpdate==="async_task_state_update"))
    return {sessionId,id,kind:"capture",file};
}

/** Projects the state of native Claude jobs. No process execution, log scraping,
 * synthetic exit code, permission grant or replay happens here. */
export class ClaudeBackgroundTasks {
  private readonly jobs=new Map<string,(value:ClaudeBackgroundResult)=>void>();
  private pendingStops=0;
  private captures=new Map<string,string>();
  // A separate terminal metadata update can carry the first path. Retain
  // only for already approved local jobs; never search for output by filename.
  private readonly awaitingCapture=new Map<string,(file?:string)=>void>();
  private waitForCapture(id:string):Promise<string|undefined> {
    return new Promise(resolve=>{
      const finish=(file?:string)=>{clearTimeout(timer);this.awaitingCapture.delete(id);resolve(file);};
      const timer=setTimeout(finish,2_000);
      this.awaitingCapture.set(id,finish);
    });
  }
  private readonly announcedCalls=new Map<string,string>(); // approved call → native task ID
  constructor(
    private approved:(call:string)=>boolean,
    private register:(job:ClaudeBackgroundJob)=>void,
    private stopNative:(id:string)=>Promise<boolean>,
    private idle:()=>void|Promise<void>,
    private receipt?:(s:string,id:string,state:string,file:string)=>Promise<Omit<ClaudeBackgroundResult,"state">>,
  ) {}
  get hasJobs(){return this.jobs.size>0 || this.pendingStops>0;}
  receive(event:Event) {
    if(event.file && (event.kind!=="start" || this.announcedCalls.get(event.toolCallId)===event.id)){
      this.awaitingCapture.get(event.id)?.(event.file);
      if(this.jobs.has(event.id)) this.captures.set(event.id,event.file);
    }
    if(event.kind==="capture")return;
    if (event.kind==="finished") {
      const resolve=this.jobs.get(event.id);
      if (!resolve) return;
      const file=this.captures.get(event.id);
      this.captures.delete(event.id);
      this.jobs.delete(event.id);
      const settle=(details:Omit<ClaudeBackgroundResult,"state">)=>{
        resolve({state:event.state,...details});
        if (!this.hasJobs) void Promise.resolve(this.idle()).catch(()=>{});

      };
      if(this.receipt && (event.state==="completed" || event.state==="failed")){
        this.pendingStops++; // hold the private capture until the last read
        const receipt=this.receipt;
        const path=file ? Promise.resolve(file) : this.waitForCapture(event.id);
        void path.then(f=>f ? receipt(event.sessionId,event.id,event.state,f) : {}).catch(()=>({})).then(details=>{
          this.pendingStops--;settle(details);
        });
      }else settle({});
      return;
    }
    if (this.jobs.has(event.id) || this.announcedCalls.has(event.toolCallId) || !this.approved(event.toolCallId)) return;
    this.announcedCalls.set(event.toolCallId,event.id);
    if(event.file) this.captures.set(event.id,event.file);
    const result=new Promise<ClaudeBackgroundResult>(resolve=>this.jobs.set(event.id,resolve));
    let stopping:Promise<boolean>|undefined;
    this.register({id:event.id,toolCallId:event.toolCallId,result,release:async()=>{if(!this.hasJobs) await this.idle();},stop:()=>{
      // The native terminal event came first, but its last private receipt
      // may still be draining. Quit must join it, not issue another RPC.
      if (!this.jobs.has(event.id)) return result.then(async r=>{if(!this.hasJobs) await this.idle();return r.state!=="unknown";});
      if (stopping) return stopping;
      this.pendingStops++;
      return stopping=this.stopNative(event.id).catch(()=>false).finally(()=>{
        stopping=undefined;this.pendingStops--;
        if (!this.hasJobs) return this.idle();
      });
    }});
  }
  disconnect(){
    for(const resolve of this.jobs.values()) resolve({state:"unknown"});
    this.jobs.clear();this.captures.clear();
    for(const finish of this.awaitingCapture.values())finish();
    void Promise.resolve(this.idle()).catch(()=>{});
  }
}
