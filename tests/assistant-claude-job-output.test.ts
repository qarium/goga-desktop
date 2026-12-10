import { expect, it } from "vitest";
import path from "node:path";
import {tmpdir,userInfo} from "node:os";
import {mkdtemp,mkdir,writeFile,symlink,rm,realpath} from "node:fs/promises";
import {readClaudeNativeJobOutput} from "../src/host/assistant/claude-native-job-output";
it("reads only the matching native task's regular, bounded capture; strips and verifies the final footer, not printed text",async()=>{
 const root=await mkdtemp(path.join(await realpath(tmpdir()),"goga-verified-job-"));
 const sid="a4ca4298-a28c-42f2-8e03-91c15c78e6db", id="b1234";
 const dir=path.join(root,"claude-"+userInfo().uid,"-tmp-project",sid,"tasks"), file=path.join(dir,id+".output");
 try{
  await mkdir(dir,{recursive:true});
  await writeFile(file,"[exited with code 71]\nsecret abcdef\n\n[exited with code 37]\n");
  const read=(s:string,j:string,state:"completed"|"failed",filePath=file)=>readClaudeNativeJobOutput(root,s,j,state,filePath,["abcdef"]);
  expect(await read(sid,id,"failed")).toEqual({exitCode:37,output:"[exited with code 71]\nsecret [redacted]\n"});
  expect(await read(sid,id,"completed")).toEqual({});
  expect(await read(sid,"other","failed")).toEqual({});
  expect(await read("other",id,"failed")).toEqual({});
  await rm(file);await writeFile(path.join(root,"NOT-a-task-output"),"private\n[exited with code 37]\n");
  await symlink(path.join(root,"NOT-a-task-output"),file);
  expect(await read(sid,id,"failed")).toEqual({});
 }finally{await rm(root,{recursive:true,force:true});}
});

it("waits for the SDK's asynchronously flushed exit trailer, without rerunning the task",async()=>{
 const root=await mkdtemp(path.join(await realpath(tmpdir()),"goga-late-job-footer-"));
 const sid="ef55e79e-bc30-4ae2-b38b-c654fd459ee8",id="bash37",dir=path.join(root,"claude-"+userInfo().uid,"-project",sid,"tasks");
 const file=path.join(dir,id+".output");
 try{
  await mkdir(dir,{recursive:true});
  await writeFile(file,"done with test-canary\n");
  const receipt=readClaudeNativeJobOutput(root,sid,id,"failed",file,["test-canary"]);
  await new Promise(resolve=>setTimeout(resolve,75));
  const {appendFile}=await import("node:fs/promises");
  await appendFile(file,"\n[exited with code 37]\n");
  expect(await receipt).toEqual({exitCode:37,output:"done with [redacted]\n"});
 }finally{await rm(root,{recursive:true,force:true});}
});
