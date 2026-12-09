import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { createPrivateClaudeInstaller, verifiedPrivateClaudeRuntime } from "../src/host/assistant/private-claude";
import { downloadPrivateClaude } from "../src/host/assistant/private-claude-download";

const contents = { "claude-agent-acp": "adapter fixture", claude: "native fixture" } as const;
const files = (Object.entries(contents) as [keyof typeof contents, string][]).map(([name, value]) => ({
  name, executable: true, bytes: Buffer.byteLength(value), sha256: createHash("sha256").update(value).digest("hex"),
}));
const distribution = { id: "synthetic-standalone", files };
async function fixture() {
  const parent = await realpath(await mkdtemp(path.join(tmpdir(), "goga-claude-install-test-")));
  const root = path.join(parent, "runtimes");
  async function writeRuntime(work: string, diff?: string) {
    const directory = path.join(await mkdtemp(path.join(work,".claude-download-")), "runtime");
    await mkdir(directory, {mode:0o700});
    for (const [name, data] of Object.entries(contents))
      await writeFile(path.join(directory,name), name === "claude" && diff !== undefined ? diff : data, {mode:0o500});
    return {directory,files};
  }
  return {root,writeRuntime,close:()=>rm(parent,{recursive:true,force:true})};
}

it("installs the standalone component when an older verified import is already usable", async () => {
  const f = await fixture();
  const legacy = {...distribution,id:"synthetic-legacy-import"};
  const download = vi.fn((work: string) => f.writeRuntime(work));
  try {
    const existing = path.join(f.root,legacy.id);
    await mkdir(existing,{recursive:true,mode:0o700});
    for (const [name, data] of Object.entries(contents))
      await writeFile(path.join(existing,name),data,{mode:0o500});
    const installer = createPrivateClaudeInstaller(f.root,{supported:true,download,distribution,legacyDistribution:legacy});
    expect(await installer.status()).toEqual({state:"installed"});
    await expect(installer.install()).resolves.toBe("installed");
    expect(download).toHaveBeenCalledOnce();
    expect((await readdir(f.root)).sort()).toEqual([legacy.id,distribution.id].sort());
  } finally {await f.close();}
});

it("installs verified files in a private slot, reports progress and never downloads twice", async () => {
  const f = await fixture();
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let notify!: () => void;
  const reported = new Promise<void>(resolve => { notify = resolve; });
  const download = vi.fn(async (temp: string, signal: AbortSignal, progress: (phase:"downloading"|"verifying", bytes?:number, total?:number)=>void) => {
    progress("downloading",12,20);
    notify();
    await gate;
    signal.throwIfAborted();
    progress("verifying");
    return f.writeRuntime(temp);
  });
  try {
    const installer = createPrivateClaudeInstaller(f.root,{supported:true,download,distribution});
    expect(await installer.status()).toEqual({state:"missing"});
    const first = installer.install();
    await reported;
    expect(await installer.status()).toEqual({state:"downloading",downloadedBytes:12,totalBytes:20});
    const same = installer.install();
    release();
    await expect(Promise.all([first,same])).resolves.toEqual(["installed","installed"]);
    expect(await installer.status()).toEqual({state:"installed"});
    expect(await readdir(f.root)).toEqual([distribution.id]);
    expect(await readFile(path.join(f.root,distribution.id,"claude"),"utf8")).toBe(contents.claude);
    expect((await lstat(path.join(f.root,distribution.id,"claude"))).mode & 0o777).toBe(0o500);
    expect(await installer.install()).toBe("installed");
    expect(download).toHaveBeenCalledTimes(1);
  } finally { release(); await f.close(); }
});

it("discards partial downloads on cancel, rejects unverified files and leaves the previous slot alone", async () => {
  const f = await fixture();
  let notify!: () => void;
  const reported = new Promise<void>(resolve => { notify = resolve; });
  const download = vi.fn<(temp:string,signal:AbortSignal,progress:(phase:"downloading"|"verifying",bytes?:number,total?:number)=>void)=>ReturnType<typeof f.writeRuntime>>()
    .mockImplementationOnce(async (temp,signal,report) => {
      await writeFile(path.join(temp,"partial.zip"),"incomplete",{mode:0o600});
      report("downloading",1,20); notify();
      await new Promise<void>((_,reject)=>signal.addEventListener("abort",()=>reject(signal.reason),{once:true}));
      assert.fail("cancelled");
    }).mockImplementationOnce(temp=>f.writeRuntime(temp,"wrong contents"));
  try {
    await mkdir(f.root,{mode:0o700});
    const old = path.join(f.root,distribution.id);
    await mkdir(old,{mode:0o700});
    await writeFile(path.join(old,"keep"),"keep",{mode:0o600});
    const installer = createPrivateClaudeInstaller(f.root,{supported:true,download,distribution});
    const first = installer.install();
    await reported;
    await installer.cancel();
    expect(await first).toBe("cancelled");
    expect(await installer.status()).toEqual({state:"cancelled"});
    await expect(installer.install()).rejects.toThrow();
    expect((await installer.status()).state).toBe("failed");
    expect(await readdir(f.root)).toEqual([distribution.id]);
    expect(await readFile(path.join(old,"keep"),"utf8")).toBe("keep");
  } finally { await f.close(); }
});

it("never attempts a network operation on unsupported platforms", async () => {
  const f = await fixture();
  const download = vi.fn();
  try {
    const installer = createPrivateClaudeInstaller(f.root,{supported:false,download,distribution});
    expect(await installer.status()).toEqual({state:"unsupported"});
    await expect(installer.install()).rejects.toThrow();
    expect(download).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

// Explicit opt-in: the public download is ~203 MB; no account or model is used.
const genuineArchive = process.env.GOGA_CLAUDE_ARCHIVE_FIXTURE;
for (const {label, enabled, download} of [
  {label:"verified upstream archive fixture", enabled:!!genuineArchive, download:(work:string, signal:AbortSignal, report:Parameters<typeof downloadPrivateClaude>[2]) =>
    downloadPrivateClaude(work,signal,report,{fetcher:async () => new Response(
      Readable.toWeb(createReadStream(genuineArchive!)) as ReadableStream<Uint8Array>,
    )})},
  {label:"live upstream server",enabled:process.env.GOGA_CLAUDE_INSTALL_LIVE === "1",download:downloadPrivateClaude},
]) it.runIf(enabled && process.platform === "darwin" && process.arch === "arm64")(
  `installs the pinned upstream runtime into an isolated profile: ${label}`,
  async () => {
    const f = await fixture();
    const installer = createPrivateClaudeInstaller(f.root,{download});
    try {
      expect(await installer.status()).toEqual({state:"missing"});
      await expect(installer.install()).resolves.toBe("installed");
      expect(await installer.status()).toEqual({state:"installed"});
      expect(await readdir(f.root)).toEqual(["claude-acp-0.109.1-standalone-arm64-v1"]);
      const installed = await verifiedPrivateClaudeRuntime(f.root,undefined,{standaloneOnly:true});
      expect(installed.kind).toBe("standalone");
      expect(installed.directory).toBe(path.join(f.root,"claude-acp-0.109.1-standalone-arm64-v1"));
      expect(path.basename(installed.entry)).toBe("claude-agent-acp");
      expect(path.basename(installed.native)).toBe("claude");
      expect((await lstat(installed.native)).size).toBe(363855808);
      await installed.assertCurrent();
    } finally { await installer.close(); await f.close(); }
  },
  6 * 60_000,
);

// Exercise launch with tiny pinned artifacts. No account, model, OS keychain,
// downloaded executables or launch of the real application.
it("launches only the installed, verified version without ever making a per-turn binary copy", async () => {
  const f = await fixture(), legacy = {id: "synthetic-legacy", files: [
    {...files[0],name:"adapter.mjs",executable:false}, files[1],
  ]};
  const standaloneModule = "../resources/assistant/distributions/private-claude-standalone.json";
  const legacyModule = "../resources/assistant/distributions/private-claude.json";
  vi.resetModules();
  vi.doMock(standaloneModule, () => ({default: distribution}));
  vi.doMock(legacyModule, () => ({default: legacy}));
  try {
    const { verifiedPrivateClaudeRuntime } = await import("../src/host/assistant/private-claude");
    const installed = path.join(f.root, distribution.id), legacySlot = path.join(f.root, legacy.id);
    await mkdir(legacySlot,{recursive:true,mode:0o700});
    await writeFile(path.join(legacySlot,"claude"),contents.claude,{mode:0o500});
    await writeFile(path.join(legacySlot,"adapter.mjs"),contents["claude-agent-acp"],{mode:0o400});
    const legacyRuntime = await verifiedPrivateClaudeRuntime(f.root);
    expect(legacyRuntime.kind).toBe("legacy");
    await expect(verifiedPrivateClaudeRuntime(f.root,undefined,{standaloneOnly:true})).rejects.toThrow();
    const installer = createPrivateClaudeInstaller(f.root,{supported:true,download:w=>f.writeRuntime(w),distribution});
    try {await installer.install();} finally {await installer.close();}
    await legacyRuntime.assertCurrent(); // publishing a distinct version does not revoke an in-flight sibling
    const original = await verifiedPrivateClaudeRuntime(f.root);
    expect(original).toMatchObject({kind:"standalone",directory:installed,entry:path.join(installed,"claude-agent-acp"),native:path.join(installed,"claude")});
    const inode = (await lstat(original.native,{bigint:true})).ino;
    for(const next of await Promise.all([verifiedPrivateClaudeRuntime(f.root),verifiedPrivateClaudeRuntime(f.root)])) {
      await next.assertCurrent();
      expect(next.native).toBe(original.native);
      expect((await lstat(next.native,{bigint:true})).ino).toBe(inode);
    }
    expect((await readdir(f.root)).sort()).toEqual([legacy.id,distribution.id].sort());
    const cancelled = AbortSignal.abort();
    await expect(verifiedPrivateClaudeRuntime(f.root,cancelled)).rejects.toThrow();
    // Same name, size and mode, but now with a different inode and bad digest.
    await rename(original.native, path.join(f.root,"moved"));
    await writeFile(original.native, "X".repeat(contents.claude.length),{mode:0o500});
    await expect(original.assertCurrent()).rejects.toThrow();
    await expect(verifiedPrivateClaudeRuntime(f.root)).rejects.toThrow(); // never downgrade past a broken standalone installation
    await rm(original.native);
    await symlink(path.join(f.root,"moved"),original.native);
    await expect(verifiedPrivateClaudeRuntime(f.root)).rejects.toThrow();
    await rm(original.native);
    await link(path.join(f.root,"moved"),original.native);
    await expect(verifiedPrivateClaudeRuntime(f.root)).rejects.toThrow();
    await rm(original.native);
    await rename(path.join(f.root,"moved"),original.native);
    await chmod(original.native,0o700);
    await expect(verifiedPrivateClaudeRuntime(f.root)).rejects.toThrow();
    await chmod(original.native,0o500);
    const repaired = await verifiedPrivateClaudeRuntime(f.root);
    await repaired.assertCurrent();
    await writeFile(path.join(installed,"unexpected.dylib"),"fixture",{mode:0o400});
    await expect(repaired.assertCurrent()).rejects.toThrow();
  } finally {
    vi.doUnmock(standaloneModule);vi.doUnmock(legacyModule);vi.resetModules();
    await f.close();
  }
});

it("repairs unsafe permissions instead of reporting a non-launchable installed slot as ready",async()=>{
  const f=await fixture(), download=vi.fn((work:string)=>f.writeRuntime(work));
  try {
    await mkdir(f.root,{mode:0o700});
    const existing=path.join(f.root,distribution.id);
    await mkdir(existing,{mode:0o700});
    for (const [name,data] of Object.entries(contents))
      await writeFile(path.join(existing,name),data,{mode:name==="claude" ? 0o700 : 0o500});
    const native=path.join(existing,"claude"),before=(await lstat(native,{bigint:true})).ino;
    const installer=createPrivateClaudeInstaller(f.root,{supported:true,download,distribution,legacyDistribution:distribution});
    try {
      expect(await installer.status()).toEqual({state:"missing"});
      await expect(installer.install()).resolves.toBe("installed");
      expect(download).toHaveBeenCalledOnce();
      const repaired=await lstat(native,{bigint:true});
      expect(repaired.ino).not.toBe(before);
      expect(Number(repaired.mode & 0o777n)).toBe(0o500);
      await installer.install();
      expect((await lstat(native,{bigint:true})).ino).toBe(repaired.ino);
      expect(download).toHaveBeenCalledOnce();
    }finally{await installer.close();}
  }finally{await f.close();}
});

it("reuses both installed files across host restarts and switches the pair only for a new pinned release", async () => {
  const f = await fixture();
  const manifest = "../resources/assistant/distributions/private-claude-standalone.json";
  async function openHost(pin: typeof distribution) {
    vi.resetModules();
    vi.doMock(manifest, () => ({default:pin}));
    return (await import("../src/host/assistant/private-claude")).verifiedPrivateClaudeRuntime;
  }
  async function install(pin: typeof distribution, body?: string) {
    const installer = createPrivateClaudeInstaller(f.root, {
      supported:true, distribution:pin, download:work=>f.writeRuntime(work,body),
    });
    try { await installer.install(); } finally { await installer.close(); }
  }
  const identify = async (pair: {entry:string;native:string}) =>
    Promise.all([pair.entry,pair.native].map(async name=>[name,(await lstat(name,{bigint:true})).ino] as const));
  try {
    await install(distribution);
    const v1 = await (await openHost(distribution))(f.root);
    const original = await identify(v1);
    expect(await identify(await (await openHost(distribution))(f.root))).toEqual(original);
    const body = "native release 2";
    const v2pin = { id:"synthetic-standalone-v2", files:files.map(file=>file.name!=="claude" ? file :
      {...file, bytes:Buffer.byteLength(body), sha256:createHash("sha256").update(body).digest("hex")}) };
    await install(v2pin,body);
    const lookup = await openHost(v2pin);
    const next = await lookup(f.root);
    expect(next.directory).toBe(path.join(f.root,v2pin.id));
    const updated = await identify(next);
    for (const i of [0,1]) expect(updated[i]![1]).not.toBe(original[i]![1]);
    expect(await identify(await lookup(f.root,undefined,{standaloneOnly:true}))).toEqual(updated);
    await v1.assertCurrent();
  } finally {
    vi.doUnmock(manifest);vi.resetModules();await f.close();
  }
});
