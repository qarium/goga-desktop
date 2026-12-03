import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createReadStream } from "node:fs";
import { Readable } from "node:stream";
import { expect, it, vi } from "vitest";
import { createPrivateClaudeInstaller, snapshotPrivateClaude } from "../src/host/assistant/private-claude";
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
      const turn = path.join(path.dirname(f.root),"turn");
      await mkdir(turn,{mode:0o700});
      const snapshot = await snapshotPrivateClaude(f.root,turn);
      expect(snapshot.kind).toBe("standalone");
      expect(path.basename(snapshot.entry)).toBe("claude-agent-acp");
      expect(path.basename(snapshot.native)).toBe("claude");
      expect((await lstat(snapshot.native)).size).toBe(363855808);
    } finally { await installer.close(); await f.close(); }
  },
  6 * 60_000,
);
