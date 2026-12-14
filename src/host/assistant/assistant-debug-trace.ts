// Local diagnostics only. The writer never receives transcripts or unvalidated SDK envelopes.
import {createHash,randomUUID} from "node:crypto";
import {constants,readFileSync} from "node:fs";
import {lstat,mkdir,open,rename} from "node:fs/promises";
import path from "node:path";
import {claudeTraceEvents,claudeTraceValues} from "./assistant-debug-claude-vocabulary";
import {opencodeTraceEvents,opencodeTraceValues} from "./assistant-debug-opencode-vocabulary";

const eventNames=new Set<string>(["app.start","app.shutdown","trace.gap","ui.tool.state",...claudeTraceEvents,...opencodeTraceEvents]);
const values=new Set<string>(["bash","running","failed","unknown","persisted","missing_task","visible_again","host","renderer",...claudeTraceValues,...opencodeTraceValues]);
const ids=new Set(["chatId","scopeId","sessionId","turnId","callId","toolCallId","jobId","connectionId","messageId","traceId","requestId"]);
const enums=new Set(["tool","route","mode","state","status","reason","operation","provider","decision","source","outcome","stage","connection"]);
const numbers=new Set(["activityId","generation","messageIndex","timeoutMs","durationMs","exitCode","count","ordinal","index","attempt"]);
const flags=new Set(["hasOutput","hasExit","background"]);
const maxQueue=4096;
const nofollow=constants.O_NOFOLLOW;
type Fields=Record<string,unknown>;
type Journal={event:(event:string,fields?:Fields)=>void;flush:()=>Promise<void>};

export function isAssistantTraceRequested(resources:string,env:string|undefined):boolean {
  if(env==="1")return true;
  try{return readFileSync(path.join(resources,"goga-assistant-trace.enabled"),"utf8").trim()==="1";}catch{return false;}
}

function safeFields(fields:Fields) {
  const out:Record<string,string|number|boolean>={};
  for(const [key,value] of Object.entries(fields)){
    if(ids.has(key) && typeof value==="string" && value.length>0 && value.length<=8192)
      out[key]=createHash("sha256").update("goga-local-trace-v1\0").update(value).digest("hex").slice(0,24);
    else if(enums.has(key) && typeof value==="string" && values.has(value))out[key]=value;
    else if(numbers.has(key) && typeof value==="number" && Number.isSafeInteger(value) && value>=0 && value<=Number.MAX_SAFE_INTEGER)out[key]=value;
    else if(flags.has(key) && typeof value==="boolean")out[key]=value;
  }
  return out;
}
const inactive:Journal={event:()=>{},flush:async()=>{}};
const missing=(e:unknown)=>(e as NodeJS.ErrnoException|null)?.code==="ENOENT";
export function createAssistantTrace(userData:string,enabled:boolean,opts:{segmentBytes?:number}={}):Journal {
  if(!enabled)return inactive;
  const directory=path.join(userData,"assistant-debug");
  const filename=(n:number)=>path.join(directory,n?"events."+n+".jsonl":"events.jsonl");
  const segmentBytes=opts.segmentBytes??2*1024*1024, boot=randomUUID();
  let queue:string[]=[], seq=0, dropped=0, pending:Promise<void>|undefined;
  const line=(event:string,fields:Fields={})=>JSON.stringify({v:1,at:new Date().toISOString(),boot,seq:++seq,event,...safeFields(fields)})+"\n";
  async function rotate(){
    for(const n of [1,0]){
      try{await rename(filename(n),filename(n+1));}catch(e){if(!missing(e))throw e;}
    }
  }
  async function write(batch:string[]){
    await mkdir(directory,{mode:0o700}).catch(e=>{if(e.code!=="EEXIST")throw e;});
    const dir=await lstat(directory);
    if(!dir.isDirectory() || (dir.mode&0o077)!==0 || (process.getuid && dir.uid!==process.getuid()))throw Error("unsafe directory");
    let i=0;
    while(i<batch.length){
      const fd=await open(filename(0),constants.O_CREAT|constants.O_WRONLY|constants.O_APPEND|nofollow,0o600);
      let full=false;
      try{
        const stat=await fd.stat();
        if(!stat.isFile()||stat.nlink!==1||(stat.mode&0o077)!==0||(process.getuid && stat.uid!==process.getuid()))throw Error("unsafe file");
        let size=stat.size;const start=i;
        while(i<batch.length){
          const length=Buffer.byteLength(batch[i]);
          if(size>0 && size+length>segmentBytes){full=true;break;}
          size+=length;i++;
        }
        if(i>start)await fd.writeFile(batch.slice(start,i).join(""));
      }finally{await fd.close();}
      if(full)await rotate();
    }
  }
  function schedule(){
    if(pending)return;
    pending=Promise.resolve().then(async()=>{
      while(queue.length){
        const batch=queue;queue=[];
        // Never change a command's outcome (or write to stdout) if tracing fails.
        try{await write(batch);}catch{dropped+=batch.length;break;}
        if(dropped){queue.push(line("trace.gap",{count:dropped}));dropped=0;}
      }
    }).finally(()=>{pending=undefined;if(queue.length)schedule();});
  }
  return {event(event,fields={}){
    if(!eventNames.has(event))return;
    try{
      if(queue.length>=maxQueue){dropped++;return;}
      queue.push(line(event,fields));schedule();
    }catch{/* Diagnostics must not break tool delivery. */}
  },async flush(){while(pending)await pending;}};
}
let installed:Journal=inactive;
export function configureAssistantDebugTrace(userData:string,enabled:boolean){installed=createAssistantTrace(userData,enabled);}
export function traceAssistantEvent(event:string,fields?:Fields){installed.event(event,fields);}
export function assistantTraceEnabled(){return installed!==inactive;}
export function flushAssistantDebugTrace(){return installed.flush();}
