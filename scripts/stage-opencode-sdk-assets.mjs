// Offline packaging helper; never installs or executes npm code. Re-run
// sealOpenCodeSDKAssets after nested signing and embed only its returned digest.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { chmod, cp, lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { readOpenCodeSkillTree } from "../src/host/assistant/opencode-bundled-skills.mjs";

const sha = value => createHash("sha256").update(value).digest("hex");
const manifest = "integrity.json";
const resource = "opencode-sdk-arm64";
const sdk = "2.4.1", bun = "1.3.14";
const required = {
  "node_modules/@opencode/sdk/package.json": ["@opencode/sdk",sdk],
  "node_modules/@oven/bun-darwin-aarch64/package.json": ["@oven/bun-darwin-aarch64",bun],
};
export const openCodeRipgrepFiles = Object.freeze(["rg","COPYING","LICENSE-MIT","UNLICENSE"]);
export const openCodeSearchFiles = Object.freeze([...openCodeRipgrepFiles,"PCRE2-LICENSE"]);
const executable = /^(?:node_modules\/@oven\/bun-darwin-aarch64\/bin\/bun|opencode-shell-client|bin\/rg)$/;
const excluded = name => name.toLowerCase().split("/").includes("gitlab-ai-provider");
const allowed = name => !excluded(name) &&
  (name === "worker.mjs" || name === "opencode-shell-client" || name.startsWith("node_modules/") ||
    openCodeSearchFiles.some(file => name === "bin/" + file));
const absolute = p => typeof p === "string" && path.isAbsolute(p) && path.normalize(p) === p && p !== "/" &&
  !/[\x00-\x1f\x7f]/.test(p);

/** Re-seal AFTER signing Bun/helper/native addons and before sealing the
 * outer application. The build must embed this digest in Main, not read it
 * from the same unsigned directory at runtime. */
export async function sealOpenCodeSDKAssets(root) {
  if (!absolute(root) || await realpath(root) !== root || !(await lstat(root)).isDirectory())
    throw Error("Invalid staged SDK resource root");
  const skills = await readOpenCodeSkillTree(path.join(root,"skills"));
  const rows = [...(skills?.assets ?? [])].map(([name,bytes]) => ({path:name,bytes:bytes.length,sha256:sha(bytes)}));
  let total = rows.reduce((sum,row) => sum + row.bytes,0);
  async function visit(directory, relative="") {
    for (const entry of await readdir(directory,{withFileTypes:true})) {
      const name = relative ? relative + "/" + entry.name : entry.name;
      const current = path.join(directory,entry.name);
      if (name === manifest && entry.isFile()) continue;
      if (name === "skills" && skills && entry.isDirectory()) continue; // validated exact tree above
      if (name === "node_modules" && entry.isDirectory()) { await visit(current,name); continue; }
      if (name === "bin" && entry.isDirectory()) { await visit(current,name); continue; }
      if (!allowed(name) || !/^[\x20-\x7e]{1,720}$/.test(name) || name.includes("\\"))
        throw Error("Invalid SDK asset path");
      if (entry.isDirectory()) { await visit(current,name); continue; }
      if (!entry.isFile()) throw Error("SDK module closure contains an unsupported link or file type");
      const file = await open(current,constants.O_RDONLY | constants.O_NOFOLLOW);
      try {
        const info = await file.stat();
        if (!info.isFile() || info.nlink !== 1 || info.mode & 0o022 || info.size > 96 * 1024 ** 2)
          throw Error("Unsafe SDK asset");
        if ((total += info.size) > 768 * 1024 ** 2 || rows.length >= 60_000)
          throw Error("SDK module closure exceeds its explicit bounds");
        const bytes = await file.readFile();
        if (bytes.length !== info.size) throw Error("SDK asset changed while sealing");
        if (Object.hasOwn(required,name)) {
          const [identity,version] = required[name];
          const actual = JSON.parse(bytes);
          if (actual.name !== identity || actual.version !== version) throw Error("Unexpected SDK dependency");
        }
        rows.push({path:name,bytes:bytes.length,sha256:sha(bytes)});
      } finally { await file.close(); }
    }
  }
  await visit(root);
  rows.sort((a,b) => a.path < b.path ? -1 : a.path === b.path ? 0 : 1);
  const normalized = new Set(rows.map(row=>row.path.toLowerCase()));
  if (normalized.size !== rows.length ||
      ![...Object.keys(required),"node_modules/@oven/bun-darwin-aarch64/bin/bun","worker.mjs"]
        .every(name=>rows.some(row=>row.path===name&&row.bytes>0)))
    throw Error("Incomplete or ambiguous SDK module closure");
  const bytes = JSON.stringify({version:1,sdk,bun,arch:"arm64",files:rows});
  const unused = path.join(root,manifest+".pending");
  await writeFile(unused,bytes,{flag:"wx",mode:0o444});
  await rename(unused,path.join(root,manifest));
  return Object.freeze({manifestSha256:sha(bytes),files:rows.length,bytes:total});
}

export async function stageOpenCodeSDKAssets({modules,worker,resources,shell,ripgrep,skills}) {
  for (const dir of [modules,worker,resources,...(shell ? [shell] : []),...(ripgrep ? [ripgrep] : [])])
    if (!absolute(dir) || await realpath(dir) !== dir) throw Error("SDK staging requires exact canonical paths");
  if (skills !== undefined && !absolute(skills)) throw Error("Invalid bundled OpenCode skills source");
  const bundled = skills === undefined ? undefined : await readOpenCodeSkillTree(skills);
  if (skills !== undefined && !bundled) throw Error("Missing bundled OpenCode skills");
  const root = path.join(resources,"assistant-runtimes",resource);
  await mkdir(path.dirname(root),{recursive:true,mode:0o755});
  await mkdir(root,{mode:0o755});
  try {
    await cp(modules,path.join(root,"node_modules"),{
      recursive:true,errorOnExist:true,force:false,mode:constants.COPYFILE_FICLONE,verbatimSymlinks:true,
      // npm convenience execution links are not required by ESM import.
      filter(from) {
        const relative = path.relative(modules,from).split(path.sep).join("/");
        // Disabled integrations are deliberately absent from the package.
        // OpenCode resolves this provider only if the GitLab integration is in use.
        return !excluded(relative) && !relative.split("/").some(part =>
          [".bin",".DS_Store",".package-lock.json"].includes(part));
      },
    });
    await cp(worker,path.join(root,"worker.mjs"),{force:false,errorOnExist:true});
    if (shell) await cp(shell,path.join(root,"opencode-shell-client"),{force:false,errorOnExist:true});
    if (ripgrep) {
      await mkdir(path.join(root,"bin"),{mode:0o755});
      for (const name of openCodeSearchFiles) {
        const source = path.join(ripgrep,name);
        if ((await realpath(source)) !== source || !(await lstat(source)).isFile())
          throw Error("Invalid ripgrep distribution");
        await cp(source,path.join(root,"bin",name),{force:false,errorOnExist:true});
      }
      await chmod(path.join(root,"bin","rg"),0o755);
    }
    if (bundled) {
      for (const [name, bytes] of bundled.assets) {
        const target = path.join(root,name);
        await mkdir(path.dirname(target),{recursive:true,mode:0o755});
        await writeFile(target,bytes,{flag:"wx",mode:0o444});
      }
    }
    const bunFile=path.join(root,"node_modules/@oven/bun-darwin-aarch64/bin/bun");
    if (!executable.test(path.relative(root,bunFile))) throw Error("Unexpected executable path");
    await chmod(bunFile,0o755);
    if (shell) await chmod(path.join(root,"opencode-shell-client"),0o755);
    return await sealOpenCodeSDKAssets(root);
  } catch (error) {
    await rm(root,{recursive:true,force:true});
    throw error;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [first,second,third,fourth,fifth,...other] = process.argv.slice(2);
  if (first === "--seal" && second && !third)
    console.log(JSON.stringify(await sealOpenCodeSDKAssets(second)));
  else if (first && second && third && !other.length)
    console.log(JSON.stringify(await stageOpenCodeSDKAssets({modules:first,worker:second,resources:third,shell:fourth,skills:fifth})));
  else
    throw Error("Usage: stage-assets.mjs MODULE_TREE WORKER_ENTRY RESOURCES [SHELL_CLIENT [SKILLS_DIRECTORY]] | --seal STAGED_SDK_ROOT");
}
