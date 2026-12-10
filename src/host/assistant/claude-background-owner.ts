import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";

// Some macOS policies disallow even signal 0. Read only the status of a
// query scoped to our own group, never process names, arguments or even PIDs.
function macGroupExists(pgid:number):Promise<boolean> {
  return new Promise((resolve,reject)=>{
    const probe=spawn("/usr/bin/pgrep",["-g",String(pgid)],{
      stdio:"ignore",env:{LC_ALL:"C"},timeout:750,
    });
    probe.once("error",reject);
    probe.once("close",code=>{
      if(code===0 || code===1) resolve(code===0);
      else reject(Error("Could not confirm Claude session exit"));
    });
  });
}

/** Called only for our detached ACP child, after its last native background
 * task has settled. A closed leader can leave the SDK finishing its private
 * transcript in the same process group, with no inherited pipes.
 * Signal 0 only observes existence; never signal members of a recycled PGID. */
export async function closeClaudeBackgroundOwner(owner:ChildProcess, drainMs=6_000):Promise<void> {
  const pgid=owner.pid;
  if(pgid===undefined || !Number.isSafeInteger(pgid) || pgid<=1) throw Error("Claude session owner unavailable");
  const deadline=performance.now()+drainMs;
  if(owner.exitCode===null && owner.signalCode===null) owner.stdin?.end();
  let useMacQuery=false;
  for(;;) {
    if(!useMacQuery) {
      try { process.kill(-pgid,0); } catch(error) {
        const {code}=error as NodeJS.ErrnoException;
        if(code==="ESRCH") return;
        if(process.platform!=="darwin" || code!=="EPERM") throw error;
        useMacQuery=true;
      }
    }
    if(useMacQuery && !await macGroupExists(pgid)) return;
    if(performance.now()>=deadline) throw Error("Claude session owner has not exited");
    await delay(35);
  }
}
