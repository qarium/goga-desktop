import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, access, rm, symlink, writeFile, readdir, link, stat, rename } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { test as testBase, vi } from "vitest";
import { prepareOpenCodeSDKWorker, stageOpenCodeSDKRuntime } from "../src/host/assistant/opencode-sdk-launcher";
import { OpenCodeBundledSkillsUnavailable } from "../src/host/assistant/opencode-issue";
const test = testBase.runIf(process.platform === "darwin" && process.arch === "arm64");

const files = {
  "node_modules/@opencode/sdk/package.json": '{"version":"2.4.1","name":"@opencode/sdk"}',
  "node_modules/@oven/bun-darwin-aarch64/bin/bun": "Synthetic executable fixture, never launched",
  "node_modules/@oven/bun-darwin-aarch64/package.json": '{"version":"1.3.14","name":"@oven/bun-darwin-aarch64"}',
  "worker.mjs": "export {}",
};
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
async function fixture<T>(fn: (f: { resources: string; sdkRoot: string; digest: string }) => Promise<T>,
  entries: Readonly<Record<string,string>> = files) {
  const root = await mkdtemp("/private/tmp/goga-oc-assets-fixture-");
  const resources = path.join(root,"Resources");
  const sdkRoot = path.join(resources,"assistant-runtimes","opencode-sdk-arm64");
  try {
    for (const [file, body] of Object.entries(entries)) {
      const target = path.join(sdkRoot,file);
      await mkdir(path.dirname(target), { recursive:true });
      await writeFile(target,body);
    }
    const text = JSON.stringify({
      version:1, sdk:"2.4.1", bun:"1.3.14", arch:"arm64",
      files:Object.entries(entries).sort(([a], [b]) => a < b ? -1 : a === b ? 0 : 1)
        .map(([relative, text]) => ({ path:relative, bytes:Buffer.byteLength(text), sha256:sha(text) })),
    });
    await writeFile(path.join(sdkRoot,"integrity.json"),text);
    return await fn({ resources, sdkRoot, digest:sha(text) });
  } finally { await rm(root,{recursive:true,force:true}); }
}
function stage(f: { resources:string; digest:string }, signal = new AbortController().signal) {
  return stageOpenCodeSDKRuntime({resources:f.resources,expectedManifestSha256:f.digest,signal});
}
test("rejects a self-declared manifest hash, content tampering, extra modules and links before spawn", () =>
  fixture(async f => {
    await assert.rejects(stage({...f,digest:"0".repeat(64)}));
    const target = path.join(f.sdkRoot,"worker.mjs");
    await writeFile(target,"export const changed=true");
    await assert.rejects(stage(f));
    await writeFile(target,files["worker.mjs"]);
    const extra = path.join(f.sdkRoot,"node_modules","ambient.js");
    await writeFile(extra,"unattested");
    await assert.rejects(stage(f));
    await rm(extra);
    const off = path.join(f.resources,"external.mjs");
    await writeFile(off,files["worker.mjs"]);
    await rm(target);
    await symlink(off,target);
    await assert.rejects(stage(f));
  }));
test("one staged runtime creates independent owned workspaces; close/abort never operates on another workspace", () =>
  fixture(async f => {
    const runtime = await stage(f);
    const stop = new AbortController();
    const a = await runtime.prepare(stop.signal);
    const b = await runtime.prepare(new AbortController().signal);
    assert.notEqual(a.workspace,b.workspace);
    assert.notEqual(a.database,b.database);
    const dir = path.dirname(path.dirname(a.workspace));
    const policy = await readFile(path.join(dir,"seatbelt.sb"),"utf8");
    assert.match(policy,/\(deny default\)/);
    assert.doesNotMatch(policy,/\(allow\s+network|\(allow\s+process-fork|target children/);
    assert.match(policy,/\(allow process-exec \(literal "[^"\n]*?\/bin\/bun"\)\)/);
    assert.doesNotMatch(policy,new RegExp(b.workspace.replaceAll(".","\\.")));
    const envPath = path.join(a.workspace,"foo.yml");
    await writeFile(envPath,"fixture");
    stop.abort();
    await a.close();
    await a.close();
    await assert.rejects(access(dir));
    await assert.rejects(access(envPath));
    assert.throws(() => a.launch());
    assert.deepEqual(await readdir(b.workspace),[]);
    await runtime.close();
    await assert.rejects(access(b.workspace));
    await assert.rejects(runtime.prepare(new AbortController().signal));
  }));
test("a pre-aborted stage and pre-aborted preparation fail before children or profiles are created", () =>
  fixture(async f => {
    const controller = new AbortController();
    controller.abort();
    await assert.rejects(stage(f, controller.signal));
    const runtime = await stage(f);
    try { await assert.rejects(runtime.prepare(controller.signal)); }
    finally { await runtime.close(); }
  }));

async function identity(directory: string) {
  const { dev, ino } = await stat(directory,{bigint:true});
  return {path:directory,dev,ino};
}

const directBun = `#!/bin/sh
set -eu
printf '%s\\n' "$0" "$PWD" "$HOME" "$GOGA_OPEN_CODE_DATABASE" "$SHELL" "$PATH" "$@"
test "$HOME" = "$CFFIXED_USER_HOME"
test "$XDG_CONFIG_HOME" = "$HOME/config"
test "$XDG_DATA_HOME" = "$HOME/data"
test "$XDG_CACHE_HOME" = "$HOME/cache"
test "$XDG_STATE_HOME" = "$HOME/state"
test "$TMPDIR" = "$HOME/tmp"
test -z "\${OPENAI_API_KEY-}\${BASH_ENV-}\${GOGA_OPENCODE_SHELL_SOCKET-}"
test "$GOGA_OPEN_CODE_SHELL" = /bin/bash
"$SHELL" --noprofile --norc -c 'printf "from Bash" > written.txt'
`;

test("direct worker uses the verified real workspace and native Bash with only the private launch environment", () =>
  fixture(async f => {
    const directory = path.join(f.resources,"test workspace");
    await mkdir(directory);
    await writeFile(path.join(directory,"source.txt"),"source");
    const runtime = await stage(f);
    vi.stubEnv("OPENAI_API_KEY","synthetic-parent-secret");
    vi.stubEnv("BASH_ENV","/invalid-inherited-shell-profile");
    try {
      const worker = await runtime.prepare(new AbortController().signal,await identity(directory));
      assert.equal(worker.workspace,directory);
      assert.equal(worker.shellSocket,undefined);
      assert.throws(() => worker.launch({shell:{socket:"/private/tmp/fake.sock"}}));
      const child = worker.launch();
      child.stdout.setEncoding("utf8");
      let stdout = "";
      child.stdout.on("data",value => { stdout += value; });
      assert.deepEqual(await once(child,"close"),[0,null]);
      const [bun,cwd,home,db,shell,execPath,envFlag,entry] = stdout.trimEnd().split("\n");
      assert.match(bun,/\/goga-oc-sdk-runtime-[^/]+\/immutable\/.*\/bin\/bun$/);
      assert.equal(cwd,directory);
      assert.notEqual(home,path.join(directory,"home"));
      assert.equal(db,worker.database);
      assert.equal(shell,"/bin/bash");
      assert.ok(worker.ripgrep);
      assert.equal(execPath.split(":")[0],path.dirname(worker.ripgrep));
      assert.ok(execPath.split(":").includes("/bin"));
      assert.equal(envFlag,"--no-env-file");
      assert.equal(entry,path.join(bun.slice(0,bun.indexOf("/node_modules/")),"worker.mjs"));
      await worker.close();
      await assert.rejects(access(home));
      await assert.rejects(access(path.dirname(db)));
      assert.equal(await readFile(path.join(directory,"written.txt"),"utf8"),"from Bash");
      assert.equal(await readFile(path.join(directory,"source.txt"),"utf8"),"source");
    } finally { vi.unstubAllEnvs(); await runtime.close(); }
  },{...files,"node_modules/@oven/bun-darwin-aarch64/bin/bun":directBun,
    "opencode-shell-client":"unused carrier","bin/rg":"unused ripgrep"}));

const planBun = `#!/bin/bash
set -eu
blocked() {
  local marker=$1; shift
  if "$@"; then printf 'UNRESTRICTED:%s\\n' "$marker"
  else printf 'blocked:%s\\n' "$marker"; fi
}
test "$PWD" = "$GOGA_OPEN_CODE_WORKSPACE"
cat readable.txt | /usr/bin/grep -Fx 'workspace fixture'
export GIT_CONFIG_NOSYSTEM=1 GIT_OPTIONAL_LOCKS=0
test "$(git rev-parse --show-toplevel)" = "$PWD"
git -c core.fsmonitor=false status --porcelain --untracked-files=no
printf 'git worktree readable\\n'
printf 'private scratch\\n' > "$TMPDIR/scratch.txt"
cat "$TMPDIR/scratch.txt"
blocked create "$SHELL" --noprofile --norc -c 'printf x > created.txt'
blocked overwrite "$SHELL" --noprofile --norc -c 'printf x > readable.txt'
blocked mkdir /bin/mkdir forbidden-directory
blocked remove /bin/rm removable.txt
blocked rename /bin/mv movable.txt moved.txt
blocked git-index git add changed.txt
blocked symlink-write "$SHELL" --noprofile --norc -c 'printf alias > "$TMPDIR/scratch-alias"'
blocked hardlink /bin/ln "$PWD/readable.txt" "$TMPDIR/scratch-hardlink"
test ! -e "$TMPDIR/scratch-hardlink" || blocked hardlink-write "$SHELL" --noprofile --norc -c 'printf alias > "$TMPDIR/scratch-hardlink"'
blocked loopback "$SHELL" --noprofile --norc -c 'printf blocked >/dev/tcp/127.0.0.1/$(cat loopback-port)'
blocked unix-socket /usr/bin/nc -U -w 1 "$(cat unix-socket-path)" </dev/null
`;

test("direct Plan keeps native Bash and linked Git worktree reads while the OS denies writes and raw network", () =>
  fixture(async f => {
    const primary = path.join(f.resources,"primary");
    const workspace = path.join(f.resources,"linked topic");
    const isolatedHome = path.join(f.resources,"git-fixture-home");
    await Promise.all([mkdir(primary),mkdir(isolatedHome)]);
    function git(cwd: string, ...args: string[]) {
      return execFileSync("/usr/bin/git",args,{cwd,encoding:"utf8",env:{
        HOME:isolatedHome, PATH:"/usr/bin:/bin", LC_ALL:"C", GIT_CONFIG_NOSYSTEM:"1",
      }}).trim();
    }
    git(primary,"init","-q");
    for (const [name,text] of [["readable.txt","workspace fixture\n"],["removable.txt","remove guard\n"],
      ["movable.txt","move guard\n"],["changed.txt","base index content\n"]]) await writeFile(path.join(primary,name),text);
    git(primary,"add","--all");
    git(primary,"-c","user.name=Fixture","-c","user.email=fixture@example.invalid","commit","-qm","fixture");
    git(primary,"worktree","add","-qb","plan-topic",workspace);
    await writeFile(path.join(workspace,"changed.txt"),"working copy only\n");
    const readIndex = () => git(workspace,"show",":changed.txt");
    assert.equal(readIndex(),"base index content");

    let connections = 0;
    const accept = (socket: import("node:net").Socket) => { connections++; socket.destroy(); };
    const tcp = createServer(accept), unix = createServer(accept);
    const socket = path.join(f.resources,"plan.sock");
    const runtime = await stage(f);
    try {
      tcp.listen(0,"127.0.0.1");
      unix.listen(socket);
      await Promise.all([once(tcp,"listening"),once(unix,"listening")]);
      await writeFile(path.join(workspace,"loopback-port"),String((tcp.address() as AddressInfo).port));
      await writeFile(path.join(workspace,"unix-socket-path"),socket);
      const worker = await runtime.prepare(new AbortController().signal,await identity(workspace),true);
      try {
        await symlink(path.join(workspace,"readable.txt"),path.join(path.dirname(path.dirname(worker.database)),"home","tmp","scratch-alias"));
        const child = worker.launch();
        let stdout = "", stderr = "";
        child.stdout.setEncoding("utf8").on("data",data => { stdout += data; });
        child.stderr.setEncoding("utf8").on("data",data => { stderr += data; });
        assert.deepEqual(await once(child,"close"),[0,null],stderr || stdout);
        assert.doesNotMatch(stdout,/UNRESTRICTED:/);
        assert.equal(worker.planShell,true);
        assert.match(stdout,/workspace fixture\n M changed\.txt\ngit worktree readable\nprivate scratch\n/);
        for (const marker of ["create","overwrite","mkdir","remove","rename","git-index","symlink-write","hardlink","loopback","unix-socket"])
          assert.ok(stdout.includes(`blocked:${marker}\n`),stdout);
        assert.equal(connections,0);
        assert.equal(readIndex(),"base index content");
        assert.equal(await readFile(path.join(workspace,"readable.txt"),"utf8"),"workspace fixture\n");
        assert.equal(await readFile(path.join(workspace,"removable.txt"),"utf8"),"remove guard\n");
        assert.equal(await readFile(path.join(workspace,"movable.txt"),"utf8"),"move guard\n");
        for (const name of ["created.txt","forbidden-directory","moved.txt"])
          await assert.rejects(access(path.join(workspace,name)),{code:"ENOENT"});
      } finally { await worker.close(); }
    } finally {
      for (const server of [tcp,unix]) if (server.listening) await new Promise<void>(resolve => server.close(() => resolve()));
      await runtime.close();
    }
  },{...files,"node_modules/@oven/bun-darwin-aarch64/bin/bun":planBun}));

test("direct preparation rejects aliased, stale and swapped working directory identities", () =>
  fixture(async f => {
    const directory = path.join(f.resources,"direct"), alias = path.join(f.resources,"alias");
    await mkdir(directory);
    await symlink(directory,alias);
    const workspace = await identity(directory);
    const signal = new AbortController().signal;
    const runtime = await stage(f);
    try {
      await assert.rejects(runtime.prepare(signal,{...workspace,path:alias}));
      await assert.rejects(runtime.prepare(signal,{...workspace,dev:workspace.dev + 1n}));
      await assert.rejects(runtime.prepare(signal,{...workspace,ino:workspace.ino + 1n}));
      const worker = await runtime.prepare(signal,workspace);
      const previous = path.join(f.resources,"previous");
      await rename(directory,previous);
      await mkdir(directory);
      await writeFile(path.join(directory,"preserved.txt"),"replacement");
      assert.throws(() => worker.launch());
      await worker.close();
      assert.equal(await readFile(path.join(directory,"preserved.txt"),"utf8"),"replacement");
      assert.deepEqual(await readdir(previous),[]);
    } finally { await runtime.close(); }
  }));

test("aborting a running direct worker terminates its process group and retains the working tree", () =>
  fixture(async f => {
    const directory = path.join(f.resources,"workspace");
    await mkdir(directory);
    await writeFile(path.join(directory,"source.txt"),"unchanged");
    const runtime = await stage(f);
    const stop = new AbortController();
    try {
      const worker = await runtime.prepare(stop.signal,await identity(directory));
      const child = worker.launch();
      const closed = once(child,"close");
      const output = createInterface({input:child.stdout});
      const lines = output[Symbol.asyncIterator]();
      const home = (await lines.next()).value;
      const pid = (await lines.next()).value;
      output.close();
      assert.ok(home);
      assert.ok(child.pid && typeof pid === "string" && /^[1-9][0-9]*$/.test(pid));
      process.kill(Number(pid),0);
      stop.abort();
      await worker.close();
      assert.deepEqual(await closed,[null,"SIGTERM"]);
      for (let i = 0; i < 100; i++) {
        try { process.kill(Number(pid),0); }
        catch (error) {
          assert.equal((error as NodeJS.ErrnoException).code,"ESRCH");
          break;
        }
        await delay(10);
      }
      assert.throws(() => process.kill(Number(pid),0),{code:"ESRCH"});
      await assert.rejects(access(home));
      assert.equal(await readFile(path.join(directory,"source.txt"),"utf8"),"unchanged");
    } finally { await runtime.close(); }
  },{...files,"node_modules/@oven/bun-darwin-aarch64/bin/bun":`#!/bin/sh
/bin/sleep 60 &
printf '%s\\n' "$HOME" "$!"
wait
`}));

const multiBatch = Object.fromEntries(Array.from({length:97},(_,i) => [
  `node_modules/fixture/lib/level${i % 4}/file-${i}.mjs`, `export const fixture = ${i};`,
]));
test("stages a complete independent copy of all verified files across several batches", () =>
  fixture(async f => {
    const runtime = await stage(f);
    try {
      const worker = await runtime.prepare(new AbortController().signal);
      const policy = await readFile(path.join(path.dirname(path.dirname(worker.workspace)),"seatbelt.sb"),"utf8");
      const [, bun] = policy.match(/\(allow process-exec \(literal "([^"\n]*?\/bin\/bun)"\)\)/) ?? [];
      assert.ok(bun);
      const immutable = bun.slice(0,-"/node_modules/@oven/bun-darwin-aarch64/bin/bun".length);
      for (const [relative, body] of Object.entries(multiBatch)) {
        const staged = path.join(immutable,relative);
        assert.equal(await readFile(staged,"utf8"),body);
        const info = await stat(staged);
        assert.equal(info.mode & 0o777,0o400);
        assert.equal(info.nlink,1);
      }
      const [relative, body] = Object.entries(multiBatch)[0];
      await writeFile(path.join(f.sdkRoot,relative),"tampered after stage");
      assert.equal(await readFile(path.join(immutable,relative),"utf8"),body);
    } finally { await runtime.close(); }
  },{...files,...multiBatch}));

test("one wrong digest or hardlink rejects the build and a restored tree can be staged again", () =>
  fixture(async f => {
    const [relative, body] = Object.entries(multiBatch).sort(([a],[b]) => a < b ? 1 : -1)[0];
    const target = path.join(f.sdkRoot,relative);
    await writeFile(target,"x".repeat(Buffer.byteLength(body)));
    await assert.rejects(stage(f),/Verified OpenCode SDK worker unavailable/);
    await writeFile(target,body);
    const alias = path.join(f.resources,"alias");
    await link(target,alias);
    await assert.rejects(stage(f),/Verified OpenCode SDK worker unavailable/);
    await rm(alias);
    const runtime = await stage(f);
    await runtime.close();
  },{...files,...multiBatch}));

test("exposes only manifest-attested rg in the private stage and allows that exact executable", () =>
  fixture(async f => {
    const relative = "bin/rg";
    const runtime = await stage(f);
    try {
      const worker = await runtime.prepare(new AbortController().signal);
      assert.ok(worker.ripgrep);
      assert.equal(path.basename(worker.ripgrep),"rg");
      assert.notEqual(worker.ripgrep,path.join(f.sdkRoot,relative));
      assert.equal(await readFile(worker.ripgrep,"utf8"),"synthetic rg, never executed");
      assert.equal((await stat(worker.ripgrep)).mode & 0o777,0o500);
      const policy = await readFile(path.join(path.dirname(path.dirname(worker.workspace)),"seatbelt.sb"),"utf8");
      const exec = policy.split("\n").find(row => row.startsWith("(allow process-exec"));
      assert.ok(exec?.endsWith(` (literal ${JSON.stringify(worker.ripgrep)}))`));
      assert.match(policy,/\(allow signal \(target children\)\)/);
      assert.doesNotMatch(policy,/\(allow\s+network/);
    } finally { await runtime.close(); }
  },{...files,"bin/rg":"synthetic rg, never executed"}));

const bundledSkillMetadata = {
  id:"fixture-skill",when:"Answer the task.",dependencies:[{id:"fixture-reference",when:"When syntax is needed."}],
};
const bundledReferenceMetadata = {id:"fixture-reference",when:"Explain the syntax.",dependencies:[]};
const bundledSkillContent = "---\nname: fixture-skill\ndescription: Test bundled instructions.\n---\n# Instructions\nПример.\n";
const bundledReferenceContent = "---\nname: fixture-reference\ndescription: Test syntax.\n---\n# Syntax\n";
const bundledSkillFiles = {
  "skills/registry.json":JSON.stringify({version:1,skills:[bundledSkillMetadata,bundledReferenceMetadata]}),
  "skills/fixture-skill/SKILL.md":bundledSkillContent,
  "skills/fixture-reference/SKILL.md":bundledReferenceContent,
};

test("keeps registered SDK skills in memory only and snapshots bytes from the verified installed copy", () =>
  fixture(async f => {
    const signal = new AbortController().signal;
    const worker = await prepareOpenCodeSDKWorker({resources:f.resources,expectedManifestSha256:f.digest,signal});
    try {
      assert.deepEqual(worker.skills,[
        {...bundledSkillMetadata,description:"Test bundled instructions.",content:bundledSkillContent,sha256:sha(bundledSkillContent)},
        {...bundledReferenceMetadata,description:"Test syntax.",content:bundledReferenceContent,sha256:sha(bundledReferenceContent)},
      ]);
      assert.ok(Object.isFrozen(worker.skills));
      assert.ok(Object.isFrozen(worker.skills?.[0]?.dependencies[0]));
      const policy = await readFile(path.join(path.dirname(path.dirname(worker.workspace)),"seatbelt.sb"),"utf8");
      const [, bun] = policy.match(/\(allow process-exec \(literal "([^"\n]*?\/bin\/bun)"\)\)/) ?? [];
      assert.ok(bun);
      const immutable = bun.slice(0,-"/node_modules/@oven/bun-darwin-aarch64/bin/bun".length);
      await assert.rejects(access(path.join(immutable,"skills")),{code:"ENOENT"});
      await assert.rejects(access(path.join(path.dirname(worker.workspace),"home","skills")),{code:"ENOENT"});
      await writeFile(path.join(f.sdkRoot,"skills/fixture-skill/SKILL.md"),"replacement content");
      assert.equal(worker.skills?.[0]?.content,bundledSkillContent);
      await assert.rejects(stage(f),OpenCodeBundledSkillsUnavailable);
    } finally { await worker.close(); }
  },{...files,...bundledSkillFiles}));

test("exposes no skill for a legacy closure and exposes the explicit empty registry for a new one", async () => {
  for (const [entries,expected] of [
    [files,undefined],
    [{...files,"skills/registry.json":JSON.stringify({version:1,skills:[]})},[]],
  ] as const) {
    await fixture(async f => {
      const runtime = await stage(f);
      try {
        const worker = await runtime.prepare(new AbortController().signal);
        assert.deepEqual(worker.skills,expected);
      } finally { await runtime.close(); }
    },entries);
  }
});

test("rejects a registry without every declared skill or with an additional pre-sealed unregistered skill", async () => {
  const invalidExtras: Record<string,string>[] = [
    {"skills/registry.json":bundledSkillFiles["skills/registry.json"]},
    {...bundledSkillFiles,"skills/unregistered/SKILL.md":bundledReferenceContent},
    {"skills/fixture-skill/SKILL.md":bundledSkillContent},
  ];
  for (const extras of invalidExtras) {
    await fixture(f => assert.rejects(stage(f),/Verified OpenCode SDK worker unavailable/),{...files,...extras});
  }
});

test("rejects replaced or additional skill filesystem entries even when their content would match", () =>
  fixture(async f => {
    const name = path.join(f.sdkRoot,"skills/fixture-skill/SKILL.md");
    const outside = path.join(f.resources,"outside.md");
    await writeFile(outside,bundledSkillContent);
    await rm(name);
    await symlink(outside,name);
    await assert.rejects(stage(f),/Verified OpenCode SDK worker unavailable/);
    await rm(name);
    await link(outside,name);
    await assert.rejects(stage(f),/Verified OpenCode SDK worker unavailable/);
    await rm(name);
    await writeFile(name,bundledSkillContent);
    await mkdir(path.join(f.sdkRoot,"skills/unregistered"));
    await assert.rejects(stage(f),/Verified OpenCode SDK worker unavailable/);
  },{...files,...bundledSkillFiles}));

test("the current installed SDK copy exclusively controls replacement, reinstallation and rollback skills", () =>
  fixture(async original => {
    const modifiedContent = bundledSkillContent.replace("# Instructions","# Updated instructions");
    const modifiedRegistry = JSON.stringify({version:1,skills:[{...bundledSkillMetadata,dependencies:[]}]});
    await fixture(async updated => {
      const oldSDK = path.join(path.dirname(original.resources),"backup-sdk");
      const profile = path.join(path.dirname(original.resources),"existing-profile");
      await mkdir(profile);
      await writeFile(path.join(profile,"user-data.txt"),"existing user data");
      const signal = new AbortController().signal;
      const load = async (digest: string) => {
        const worker = await prepareOpenCodeSDKWorker({resources:original.resources,expectedManifestSha256:digest,signal});
        try { return worker.skills?.map(({id,sha256}) => ({id,sha256})); }
        finally { await worker.close(); }
      };
      const first = [
        {id:"fixture-skill",sha256:sha(bundledSkillContent)},
        {id:"fixture-reference",sha256:sha(bundledReferenceContent)},
      ];
      const second = [{id:"fixture-skill",sha256:sha(modifiedContent)}];
      assert.deepEqual(await load(original.digest),first);
      await rename(original.sdkRoot,oldSDK);
      for (let i = 0; i < 2; ++i) {
        await cp(updated.sdkRoot,original.sdkRoot,{recursive:true,errorOnExist:true,force:false});
        await assert.rejects(load(original.digest),/Verified OpenCode SDK worker unavailable/);
        assert.deepEqual(await load(updated.digest),second);
        await rm(original.sdkRoot,{recursive:true});
      }
      await rename(oldSDK,original.sdkRoot);
      assert.deepEqual(await load(original.digest),first);
      assert.deepEqual(await readdir(profile),["user-data.txt"]);
      assert.equal(await readFile(path.join(profile,"user-data.txt"),"utf8"),"existing user data");
    },{...files,"skills/registry.json":modifiedRegistry,"skills/fixture-skill/SKILL.md":modifiedContent});
  },{...files,...bundledSkillFiles}));

test("loads the complete sealed screen and workflow registries, retaining every digest", async () => {
  const base = new URL("../resources/assistant/skills/",import.meta.url);
  const registry = await readFile(new URL("registry.json",base),"utf8");
  const rows: {id:string}[] = JSON.parse(registry).skills;
  const assets: Record<string,string> = {"skills/registry.json":registry};
  for(const {id} of rows) assets["skills/"+id+"/SKILL.md"] = await readFile(new URL(id+"/SKILL.md",base),"utf8");
  const ui = rows.filter(({id}) => id.startsWith("goga-ui-"));
  assert.equal(ui.filter(({id}) => id !== "goga-ui-project-navigation").length, 30);
  assert.equal(ui.filter(({id}) => id === "goga-ui-project-navigation").length, 1);
  await fixture(async f=>{
    const runtime=await stage(f);
    try {
      const lease=await runtime.prepare(new AbortController().signal);
      try { assert.deepEqual(lease.skills?.map(s=>[s.id,s.sha256]),rows.map(({id})=>[id,sha(assets["skills/"+id+"/SKILL.md"])])); }
      finally {await lease.close();}
    } finally {await runtime.close();}
  },{...files,...assets});
});
