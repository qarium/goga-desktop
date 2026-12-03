// Explicit local/CI candidate preparation. Nothing is fetched at app startup.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { openCodeRipgrepFiles, sealOpenCodeSDKAssets, stageOpenCodeSDKAssets } from "./stage-opencode-sdk-assets.mjs";

const archiveName = "ripgrep-15.1.0-aarch64-apple-darwin";
const rgSha256 = "378e973289176ca0c6054054ee7f631a065874a352bf43f0fa60ef079b6ba715";
const rgURL = "https://github.com/BurntSushi/ripgrep/releases/download/15.1.0/" + archiveName + ".tar.gz";
const [suppliedArchive, ...other] = process.argv.slice(2);
if (process.platform !== "darwin" || process.arch !== "arm64" || other.length)
  throw Error("Usage on Apple Silicon: node scripts/prepare-opencode-native.mjs [pinned-ripgrep-archive]");

const repo = await realpath(process.cwd());
const resources = path.join(repo,"dist-electron");
const target = path.join(resources,"assistant-runtimes/opencode-sdk-arm64");
const existing = await lstat(target).catch(error => { if (error.code !== "ENOENT") throw error; });
if (existing) throw Error("Prepare OpenCode in a clean build directory; the staged SDK already exists");
const temp = await mkdtemp(path.join(await realpath(tmpdir()),"goga-opencode-build-"));
const run = (file,args,options={}) => execFileSync(file,args,{timeout:180_000,stdio:"inherit",...options});
try {
  const archive = path.join(temp,archiveName + ".tar.gz");
  if (suppliedArchive) {
    const size = (await lstat(suppliedArchive)).size;
    if (size < 1 || size > 16 * 1024 * 1024) throw Error("Invalid ripgrep archive");
    await copyFile(suppliedArchive,archive);
  } else {
    run("/usr/bin/curl",["--proto","=https","--fail","--silent","--show-error","--location",
      "--max-filesize","16777216","--max-time","120",rgURL,"--output",archive]);
  }
  if (createHash("sha256").update(await readFile(archive)).digest("hex") !== rgSha256)
    throw Error("The official ripgrep archive does not match the pinned digest");
  const ripgrep = path.join(temp,"search");
  await mkdir(ripgrep,{mode:0o700});
  for (const member of openCodeRipgrepFiles) {
    const bytes = run("/usr/bin/tar",["-xOf",archive,archiveName + "/" + member],{
      stdio:["ignore","pipe","inherit"],maxBuffer:16*1024*1024,
    });
    if (!bytes.length) throw Error("Incomplete ripgrep distribution");
    await writeFile(path.join(ripgrep,member),bytes,{flag:"wx"});
  }
  // Official ripgrep links PCRE2 10.45 statically; keep its upstream notice.
  await copyFile(path.join(repo,"resources/opencode-sdk/notices/PCRE2-LICENSE"),path.join(ripgrep,"PCRE2-LICENSE"));
  for (const name of ["package.json","package-lock.json"])
    await copyFile(path.join(repo,"resources/opencode-sdk",name),path.join(temp,name));
  const lock = JSON.parse(await readFile(path.join(temp,"package-lock.json"),"utf8"));
  for (const [name,row] of Object.entries(lock.packages)) {
    if (name && (!/^https:\/\/registry\.npmjs\.org\//.test(row.resolved ?? "") ||
        !/^sha512-[a-zA-Z0-9+/]+=*$/.test(row.integrity ?? ""))) throw Error("Unpinned SDK dependency");
  }
  run("npm",["ci","--ignore-scripts","--no-bin-links","--omit=dev","--no-audit","--no-fund",
    "--userconfig","/dev/null","--registry=https://registry.npmjs.org"],{cwd:temp});
  const shell = path.join(temp,"opencode-shell-client");
  run("/usr/bin/xcrun",["clang","-O2","-Wall","-Wextra","-Werror","-arch","arm64",
    path.join(repo,"src/native/opencode-shell-client.c"),"-o",shell]);
  await mkdir(resources,{recursive:true});
  await stageOpenCodeSDKAssets({
    modules:path.join(temp,"node_modules"),worker:path.join(repo,"src/native/opencode-sdk-worker.mjs"),
    resources,shell,ripgrep,skills:path.join(repo,"resources/assistant/skills"),
  });
  try {
    const native = ["opencode-shell-client","bin/rg","node_modules/@oven/bun-darwin-aarch64/bin/bun"];
    for (const file of await readdir(path.join(target,"node_modules"),{recursive:true}))
      if (file.endsWith(".node")) native.push("node_modules/" + file);
    for (const name of native) {
      const file = path.join(target,name);
      run("/usr/bin/codesign",["--force","--sign","-","--timestamp=none",file]);
      run("/usr/bin/codesign",["--verify","--strict",file]);
    }
    const seal = await sealOpenCodeSDKAssets(target);
    process.stdout.write(JSON.stringify(seal) + "\n");
  } catch (error) {
    await rm(target,{recursive:true,force:true});
    throw error;
  }
} finally { await rm(temp,{recursive:true,force:true}); }
