import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { stageOpenCodeGuestAssets, copyOpenCodeGuestAssets } from "../opencode-guest-assets.mjs";

const archiveName="opencode-linux-arm64.tar.gz", helper="opencode-guest-bootstrap.py";
const rootResources=path.join("assistant-runtimes","opencode-guest");
const archiveBody=Buffer.from("synthetic release bytes");
const scriptBody=Buffer.from("never executable in this test");
const license=Buffer.from("synthetic license");
const sha=data=>createHash("sha256").update(data).digest("hex");
const pin=Object.freeze({
  version:"2.4.1",platform:"linux/arm64",image:"sha256:"+"a".repeat(64),
  archive:{name:archiveName,sha256:sha(archiveBody),bytes:archiveBody.length},
  helpers:{[helper]:sha(scriptBody)}, license:sha(license),
});
async function fixture(run){
  const raw = await mkdtemp(path.join(os.tmpdir(),"goga-linux-assets-test-"));
  const { realpath } = await import("node:fs/promises");
  const root=await realpath(raw);
  try {
    const archive=path.join(root,"approved.tgz");
    const stage=path.join(root,"dist-electron",rootResources);
    const app=path.join(root,"Synthetic.app");
    const bundle=path.join(app,"Contents","Resources",rootResources);
    const files=path.join(root,"resources","assistant");
    await mkdir(path.join(files,"distributions","opencode"),{recursive:true});
    await writeFile(path.join(files,helper),scriptBody);
    await writeFile(path.join(files,"distributions","opencode","LICENSE"),license);
    await writeFile(archive,archiveBody);
    await mkdir(path.join(app,"Contents","Resources"),{recursive:true});
    await run({root,stage,archive,app,bundle});
  } finally { await rm(root,{recursive:true,force:true}); }
}
test("offline stages exact known assets and copies only those bytes before signing",()=>fixture(async x=>{
  assert.equal(await stageOpenCodeGuestAssets(x.root,x.archive,pin),x.stage);
  assert.equal(await stageOpenCodeGuestAssets(x.root,x.archive,pin),x.stage);
  assert.equal(await copyOpenCodeGuestAssets(x.app,x.root,pin),true);
  assert.deepEqual((await readdir(x.bundle)).sort(),["LICENSE",helper,archiveName].sort());
  assert.deepEqual(await readFile(path.join(x.bundle,archiveName)),archiveBody);
  assert.deepEqual(await readFile(path.join(x.bundle,helper)),scriptBody);
  assert.equal((await lstat(x.bundle)).mode & 0o777, 0o755);
  assert.equal((await lstat(path.join(x.bundle,helper))).mode & 0o777, 0o444);
}));
test("ordinary packages do not select any unprepared guest bundle",()=>fixture(async x=>{
  assert.equal(await copyOpenCodeGuestAssets(x.app,x.root,pin),false);
}));
test("rejects tampered archive, helper and unlisted data before publishing",()=>fixture(async x=>{
  await writeFile(x.archive,Buffer.alloc(archiveBody.length));
  await assert.rejects(stageOpenCodeGuestAssets(x.root,x.archive,pin),/guest asset/);
  await assert.rejects(readdir(x.stage),{code:"ENOENT"});
  await writeFile(x.archive,archiveBody);
  await stageOpenCodeGuestAssets(x.root,x.archive,pin);
  await writeFile(path.join(x.stage,helper),Buffer.alloc(scriptBody.length));
  await assert.rejects(copyOpenCodeGuestAssets(x.app,x.root,pin),/guest asset/);
  await assert.rejects(readdir(x.bundle),{code:"ENOENT"});
  await writeFile(path.join(x.stage,helper),scriptBody);
  await writeFile(path.join(x.stage,"unlisted"),"not part of package");
  await assert.rejects(copyOpenCodeGuestAssets(x.app,x.root,pin),/guest asset/);
}));
test("rejects an archive or a prepared bundle symlink",()=>fixture(async x=>{
  const link = path.join(x.root,"symlink.tgz");
  await symlink(x.archive,link);
  await assert.rejects(stageOpenCodeGuestAssets(x.root,link,pin),/guest asset/);
  await stageOpenCodeGuestAssets(x.root,x.archive,pin);
  const helperPath=path.join(x.stage,helper);
  await rm(helperPath);
  await symlink(path.join(x.root,"resources","assistant",helper),helperPath);
  await assert.rejects(copyOpenCodeGuestAssets(x.app,x.root,pin),/guest asset/);
}));
test("does not write through a symlinked packaging resource parent",()=>fixture(async x=>{
  await stageOpenCodeGuestAssets(x.root,x.archive,pin);
  const unrelated = path.join(x.root,"unrelated");
  const resources = path.join(x.app,"Contents","Resources");
  await mkdir(unrelated);
  await rm(resources,{recursive:true,force:true});
  await symlink(unrelated,resources);
  await assert.rejects(copyOpenCodeGuestAssets(x.app,x.root,pin),/guest asset/);
  assert.deepEqual(await readdir(unrelated),[]);
}));
