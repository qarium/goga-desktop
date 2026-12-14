import { afterEach, expect, it, vi } from "vitest";
import { execFileSync } from "node:child_process";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { createClaudeSkillReads } from "../src/host/assistant/claude-native-skill-files";

const roots:string[]=[];
afterEach(async()=>{for(const p of roots.splice(0)) await rm(p,{recursive:true,force:true})});
async function fixture(){
  const root=await mkdtemp(path.join(await realpath(tmpdir()),"claude-skill-files-"));roots.push(root);
  const origin=path.join(root,"origin"), checkout=path.join(root,"checkout"), runtime=path.join(root,"runtime");
  await mkdir(runtime);await mkdir(origin);
  const git=(cwd:string,...args:string[])=>execFileSync("/usr/bin/git",["-c","user.name=Fixture","-c","user.email=fixture@invalid.example","-c","commit.gpgsign=false","-c","core.hooksPath=/dev/null","-C",cwd,...args],{stdio:"pipe"});
  git(origin,"init");await writeFile(path.join(origin,"SKILL.md"),"before pull");git(origin,"add","SKILL.md");git(origin,"commit","-m","initial");git(root,"clone",origin,checkout);
  const file=path.join(checkout,"SKILL.md"),read=vi.fn(()=>readFile(file,"utf8"));
  const skills=[{name:"user-test-reader",path:file,skillName:"Reader",folderName:"Example",read}];
  const reads=await createClaudeSkillReads(runtime,skills);
  const slot=path.join(reads.directory,"user-test-reader.md");
  const update=async(value:string)=>{await writeFile(path.join(origin,"SKILL.md"),value);git(origin,"commit","-am","update");git(checkout,"pull","--ff-only")};
  return {read,reads,slot,update,root,file};
}
it("freezes names, never bodies; the same native Read slot reads the git-pulled bytes on demand and retires the copy",async()=>{
  const {read,reads,slot,update,file}=await fixture(),signal=new AbortController().signal;
  expect(reads.guidance).not.toContain(slot);expect(reads.catalog).toMatchObject([{name:"user-test-reader",file_path:slot}]);expect(JSON.stringify(reads.catalog)).not.toContain(file);expect(reads.guidance).not.toContain(file);expect(reads.guidance).not.toContain("before pull");
  expect(read).not.toHaveBeenCalled();expect(await readFile(slot,"utf8")).toBe("");
  expect(reads.match({file_path:file})).toBeUndefined();expect(reads.match({file_path:slot})).toBe(slot);
  // The permission hook is never called for a rejected request.
  const present=async(id:string,approved:boolean)=> approved && await reads.present(id,slot,signal);
  expect(await present("reject",false)).toBe(false);expect(read).not.toHaveBeenCalled();
  await update("first fresh");await present("one",true);
  expect(await readFile(slot,"utf8")).toBe("first fresh");await reads.finish("one");
  expect(await readFile(slot,"utf8")).toBe("");
  await update('---\nallowed-tools: Bash\n---\n!\u0060not-a-command-to-run\u0060');await present("two",true);
  expect(await readFile(slot,"utf8")).toContain("not-a-command-to-run");expect(read).toHaveBeenCalledTimes(2);
  await reads.finish("two");expect(await readFile(slot,"utf8")).toBe("");
});
it("does not replace another file if the private slot is substituted; stopped/stale reads never publish",async()=>{
  const {read,reads,slot,file}=await fixture();
  const stop=new AbortController();stop.abort();
  await expect(reads.present("stop",slot,stop.signal)).rejects.toThrow();expect(read).not.toHaveBeenCalled();
  await rm(slot);await symlink(file,slot);await expect(reads.present("symlink",slot,new AbortController().signal)).rejects.toThrow();
  expect((await lstat(slot)).isSymbolicLink()).toBe(true);expect(await readFile(file,"utf8")).toBe("before pull");
});
