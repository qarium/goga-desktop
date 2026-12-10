import { constants } from "node:fs";
import {open, realpath} from "node:fs/promises";
import path from "node:path";
import {userInfo} from "node:os";
import {setTimeout as delay} from "node:timers/promises";
import { maskAssistantSecrets } from "./env-secret-values";

export const nativeJobDirectory="native-background-output";
export function nativeClaudeJobPath(root:string, session:string, id:string, file:unknown):file is string{
  if (typeof file!=="string" || Buffer.byteLength(file)>4096 || path.normalize(file)!==file ||
      !/^[a-f0-9-]{36}$/iu.test(session) || !/^[A-Za-z0-9_-]{1,128}$/u.test(id)) return false;
  const parts=path.relative(root,file).split(path.sep);
  return parts.length===5 && parts[0]==="claude-"+userInfo().uid && /^[\w.-]+$/u.test(parts[1]) &&
    parts[1]!=="." && parts[1]!==".." && parts[2]===session && parts[3]==="tasks" && parts[4]===id+".output";
}
type Receipt={exitCode?:number;output?:string;truncated?:true};
/** Read ONLY the native runtime's private capture for this recorded task, never
 * a user-supplied path or arbitrary log. The SDK appends the final footer after
 * the process exit; Bash and native file tools cannot alter this directory. */
export async function readClaudeNativeJobOutput(root:string,session:string,id:string,state:string,file:unknown,
  secrets:readonly string[]):Promise<Receipt>{
  if ((state!=="completed" && state!=="failed") || !nativeClaudeJobPath(root,session,id,file)) return {};
  // The adapter may announce the exit before the SDK has flushed its trailer.
  // Retry only the private file read, never the Bash process.
  const deadline=performance.now()+2_000;
  for(let backoff=20;;backoff=Math.min(200,backoff*2)){
    const receipt=await readCaptureOnce(file,state,secrets);
    if(receipt!==undefined) return receipt;
    const remaining=deadline-performance.now();
    if(remaining<=0)return {};
    await delay(Math.min(backoff,remaining));
  }
}
// undefined: file not created yet or SDK still appending. {}: invalid target.
async function readCaptureOnce(file:string,state:string,secrets:readonly string[]):Promise<Receipt|undefined>{
  try{
    if (await realpath(file)!==file) return {};
    const fd=await open(file,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
    try {
      const st=await fd.stat();
      if(!st.isFile() || st.nlink!==1 || st.uid!==userInfo().uid || !Number.isSafeInteger(st.size)) return {};
      if(st.size===0)return undefined;
      const max=96*1024, large=st.size>max, bytes=Buffer.alloc(large?64:st.size);
      const read=await fd.read(bytes,0,bytes.length,st.size-bytes.length);
      if(read.bytesRead!==bytes.length) return undefined;
      const text=bytes.toString("utf8");
      const footer=/\n\[exited with code (0|[1-9]\d{0,2})\]\n$/u.exec(text);
      // This is the last footer of a terminated native job, not a string in
      // stdout or a guess that a finished dispatch returned zero.
      if(!footer)return undefined;
      if((Number(footer[1])===0)!==(state==="completed") || Number(footer[1])>255) return {};
      const exitCode=Number(footer[1]);
      if(large) return {exitCode,truncated:true};
      const filtered=maskAssistantSecrets(text.slice(0,footer.index),secrets);
      let output="",size=0;
      for(const char of filtered){const n=Buffer.byteLength(char);if(n+size>2048)break;size+=n;output+=char;}
      return {exitCode,...(output && {output}),...(output!==filtered && {truncated:true})};
    }finally{await fd.close();}
  }catch(error){return (error as NodeJS.ErrnoException).code==="ENOENT" ? undefined : {};}
}
