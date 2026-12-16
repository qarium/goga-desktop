import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { constants, lstatSync, realpathSync, type BigIntStats } from "node:fs";
import {
  chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rm, writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { AssistantWorkingDirectory } from "./domain";
import {
  isOpenCodeSkillAsset, openCodeSkillLimits, openCodeSkillRegistryAsset, parseOpenCodeSkillAssets,
  type OpenCodeBundledSkill,
} from "./opencode-bundled-skills.mjs";
import { OpenCodeBundledSkillsUnavailable } from "./opencode-issue";

export const openCodeSDKPin = Object.freeze({
  sdk: "2.4.1",
  bun: "1.3.14",
  arch: "arm64",
  resource: "opencode-sdk-arm64",
  worker: "worker.mjs",
  shellClient: "opencode-shell-client",
  ripgrepPath: "bin/rg",
  bunPath: "node_modules/@oven/bun-darwin-aarch64/bin/bun",
  bunManifest: "node_modules/@oven/bun-darwin-aarch64/package.json",
  sdkManifest: "node_modules/@opencode/sdk/package.json",
});
const platformPaths = ["/System/Library", "/usr/lib", "/usr/share/icu", "/usr/share/zoneinfo.default"];
const sandbox = "/usr/bin/sandbox-exec";
const nativeBash = "/bin/bash";
const nativePath = "/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin";
const manifestName = "integrity.json";
const maxManifest = 12 * 1024 * 1024;
const maxFiles = 60_000;
const maxFile = 96 * 1024 * 1024;
const maxAssets = 768 * 1024 * 1024;
const stageBatchFiles = 32;
const stageBatchBytes = 24 * 1024 * 1024;
const shaPattern = /^[a-f0-9]{64}$/;
const invalid = () => Error("Verified OpenCode SDK worker unavailable");
const terminated = () => Error("OpenCode SDK worker did not terminate");
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const isRecord = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
const exactly = (v: Record<string, unknown>, fields: readonly string[]) =>
  Object.keys(v).length === fields.length && fields.every(key => Object.hasOwn(v,key));
const canonical = (p: string) =>
  path.isAbsolute(p) && p !== "/" && path.normalize(p) === p && !/[\x00-\x1f\x7f]/.test(p);
const matchesWorkingDirectory = (expected: AssistantWorkingDirectory, observed: BigIntStats) =>
  observed.isDirectory() && observed.dev === expected.dev && observed.ino === expected.ino;

async function verifyWorkingDirectory(expected: AssistantWorkingDirectory) {
  try {
    if (canonical(expected.path) && await realpath(expected.path) === expected.path &&
        matchesWorkingDirectory(expected,await lstat(expected.path,{bigint:true}))) return;
  } catch { /* Do not leak host path or details from a failed filesystem check. */ }
  throw invalid();
}
function verifyWorkingDirectoryBeforeSpawn(expected: AssistantWorkingDirectory) {
  try {
    if (realpathSync(expected.path) === expected.path &&
        matchesWorkingDirectory(expected,lstatSync(expected.path,{bigint:true}))) return;
  } catch { /* The directory might have vanished since prepare. */ }
  throw invalid();
}
const assetPath = (p: unknown): p is string =>
  typeof p === "string" && p.length <= 720 &&
  (p === openCodeSDKPin.worker || p === openCodeSDKPin.shellClient || p === openCodeSDKPin.ripgrepPath ||
    ["bin/COPYING","bin/LICENSE-MIT","bin/UNLICENSE","bin/PCRE2-LICENSE"].includes(p) ||
    p.startsWith("node_modules/") || isOpenCodeSkillAsset(p)) &&
  p.split("/").every(part => part.length > 0 && part.length <= 255 &&
    part !== "." && part !== ".." && part.toLowerCase() !== "gitlab-ai-provider" && /^[\x20-\x7e]+$/.test(part) && !part.includes("\\"));
type Entry = { path: string; bytes: number; sha256: string };
type Manifest = { version: 1; sdk: string; bun: string; arch: string; files: Entry[] };

function parseManifest(raw: Buffer): Manifest {
  let value: unknown;
  try { value = JSON.parse(raw.toString("utf8")); } catch { throw invalid(); }
  if (!isRecord(value) || !exactly(value,["version","sdk","bun","arch","files"]) ||
      value.version !== 1 || value.sdk !== openCodeSDKPin.sdk || value.bun !== openCodeSDKPin.bun ||
      value.arch !== openCodeSDKPin.arch || !Array.isArray(value.files) ||
      !value.files.length || value.files.length > maxFiles) throw invalid();

  let last = "", total = 0;
  const seen = new Set<string>();
  const files: Entry[] = [];
  for (const entry of value.files) {
    if (!isRecord(entry) || !exactly(entry,["path","bytes","sha256"]) ||
        !assetPath(entry.path) || entry.path <= last ||
        seen.has(entry.path.toLowerCase()) ||
        typeof entry.bytes !== "number" || !Number.isSafeInteger(entry.bytes) ||
        entry.bytes < 0 || entry.bytes > maxFile ||
        (entry.path === openCodeSDKPin.ripgrepPath && entry.bytes === 0) ||
        typeof entry.sha256 !== "string" || !shaPattern.test(entry.sha256)) throw invalid();
    if ((total += entry.bytes) > maxAssets) throw invalid();
    last = entry.path;
    seen.add(entry.path.toLowerCase());
    files.push({ path: entry.path, bytes: entry.bytes, sha256: entry.sha256 });
  }
  if (![openCodeSDKPin.worker,openCodeSDKPin.bunPath,openCodeSDKPin.bunManifest,openCodeSDKPin.sdkManifest]
    .every(p => files.some(file => file.path === p && file.bytes > 0))) throw invalid();
  return {version:1,sdk:openCodeSDKPin.sdk,bun:openCodeSDKPin.bun,arch:openCodeSDKPin.arch,files};
}

async function ordinaryFile(file: string, limit: number, signal: AbortSignal) {
  signal.throwIfAborted();
  if (await realpath(file) !== file) throw invalid();
  const descriptor = await open(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const first = await descriptor.stat({bigint:true});
    if (!first.isFile() || first.nlink !== 1n || first.size > BigInt(limit) ||
        (first.mode & 0o022n) !== 0n) throw invalid();
    const bytes = await descriptor.readFile({signal});
    const last = await descriptor.stat({bigint:true});
    const here = await lstat(file,{bigint:true});
    if (BigInt(bytes.length) !== first.size || first.size !== last.size ||
        first.mtimeNs !== last.mtimeNs || first.ctimeNs !== last.ctimeNs ||
        here.dev !== first.dev || here.ino !== first.ino || here.mtimeNs !== first.mtimeNs ||
        here.ctimeNs !== first.ctimeNs || !here.isFile()) throw invalid();
    return bytes;
  } finally { await descriptor.close(); }
}
async function allowedTree(root: string, manifest: Manifest, signal: AbortSignal) {
  const skillEntry = (name: string) => name === "skills" || name.startsWith("skills/");
  const files = new Set(manifest.files.map(f => f.path));
  const dirs = new Set<string>();
  for (const file of files) {
    for (let parent = path.posix.dirname(file); parent !== "."; parent = path.posix.dirname(parent)) {
      if (dirs.has(parent)) break;
      if (files.has(parent)) throw invalid();
      dirs.add(parent);
    }
  }
  let manifestFound = false;
  async function visit(directory: string, relative = "") {
    signal.throwIfAborted();
    for (const row of await readdir(directory,{withFileTypes:true})) {
      const name = relative ? relative + "/" + row.name : row.name;
      if (name === manifestName && row.isFile()) { manifestFound = true; continue; }
      if (row.isDirectory() && dirs.delete(name)) await visit(path.join(directory,row.name),name);
      else if (!(row.isFile() && files.delete(name)))
        throw skillEntry(name) ? new OpenCodeBundledSkillsUnavailable() : invalid();
    }
  }
  await visit(root);
  if ([...files, ...dirs].some(skillEntry)) throw new OpenCodeBundledSkillsUnavailable();
  if (files.size || dirs.size || !manifestFound) throw invalid();
}

async function ownedTemp(prefix: "runtime" | "turn") {
  const root = await mkdtemp("/private/tmp/goga-oc-sdk-" + prefix + "-");
  const boundary = await lstat(root,{bigint:true});
  if (!boundary.isDirectory() || boundary.uid !== BigInt(process.getuid?.() ?? -1) ||
      boundary.mode & 0o077n || await realpath(root) !== root) throw invalid();
  async function remove() {
    const now = await lstat(root,{bigint:true}).catch((error: unknown) => {
      if (isRecord(error) && error.code === "ENOENT") return undefined;
      throw invalid();
    });
    if (!now) return;
    if (!now.isDirectory() || now.dev !== boundary.dev || now.ino !== boundary.ino ||
        now.uid !== boundary.uid) throw invalid();
    await rm(root,{recursive:true,force:false,maxRetries:2});
  }
  return {root,remove};
}
function workerProfile(immutable: string, owner: string, bun: string, ripgrep: string | undefined,
  shell?: {client:string; socket:string}) {
  const literal = (target: string) => "(literal " + JSON.stringify(target) + ")";
  const subpath = (target: string) => "(subpath " + JSON.stringify(target) + ")";
  const ancestors = new Set<string>();
  for (const target of [immutable,owner])
    for (let parent = path.dirname(target); !ancestors.has(parent); parent = path.dirname(parent))
      ancestors.add(parent);
  const carrierExecutables = [...(ripgrep ? [ripgrep] : []), ...(shell ? [shell.client] : [])].map(literal);
  return [
    "(version 1)", "(deny default)", '(import "dyld-support.sb")',
    "(allow sysctl-read)", "(allow process-info* (target self))", "(allow signal (target self))",
    // Stock search uses its own child process group. Let the SDK cancel its
    // own descendants, without exposing other processes to the worker.
    ...(ripgrep ? ["(allow signal (target children))"] : []),
    '(allow mach-lookup (global-name "com.apple.logd") (global-name "com.apple.system.logger") (global-name "com.apple.bsd.dirhelper"))',
    '(allow file-ioctl file-read-data file-write-data (literal "/dev/null"))',
    "(allow process-exec " + [literal(bun), ...carrierExecutables].join(" ") + ")",
    // Child processes inherit this profile; only exact attested executables may run.
    ...(carrierExecutables.length ? ["(allow process-fork)"] : []),
    ...(shell ? [
      "(allow network-outbound (remote unix-socket (path-literal " + JSON.stringify(shell.socket) + ")))",
    ] : []),
    "(allow file-read-metadata " + Array.from(ancestors,literal).join(" ") + ")",
    "(allow file-read* " + [
      ...platformPaths.map(subpath), ...["/dev/null","/dev/random","/dev/urandom"].map(literal),
      subpath(immutable), subpath(owner),
    ].join(" ") + ")",
    "(allow file-map-executable " + [
      ...platformPaths.map(subpath), literal(bun), subpath(path.join(immutable,"node_modules")),
      ...carrierExecutables,
    ].join(" ") + ")",
    "(allow file-write* " + subpath(owner) + ")",
  ].join("\n");
}

/** Direct Plan keeps the real cwd and the SDK's foreground Shell. The OS
 * applies this before Bun starts, so the policy also covers system tools,
 * redirects, scripts and every subprocess, regardless of what was approved. */
export function planWorkerProfile({immutable,owner,workspace}: {
  immutable: string; owner: string; workspace: string;
}): string {
  const inside = (parent: string, child: string) =>
    child === parent || child.startsWith(parent + path.sep);
  if (![immutable,owner,workspace].every(canonical) ||
      [immutable,workspace].some(root => inside(root,owner) || inside(owner,root)))
    throw invalid();
  return [
    "(version 1)", "(deny default)", '(import "dyld-support.sb")',
    "(allow sysctl-read)", "(allow process-info* (target self) (target children))",
    "(allow signal (target self) (target children))",
    "(allow process-exec process-fork file-map-executable)",
    '(allow mach-lookup (global-name "com.apple.logd") (global-name "com.apple.system.logger") (global-name "com.apple.bsd.dirhelper"))',
    // Reads have the same permissions as the desktop user, including a linked
    // worktree's Git metadata. Writes are restricted everywhere, not only cwd.
    "(allow file-read*)",
    '(allow file-ioctl file-read-data file-write-data (literal "/dev/null"))',
    "(allow file-write* (subpath " + JSON.stringify(owner) + "))",
    "(deny file-link)",
    "(deny network*)",
  ].join("\n");
}

export type PreparedOpenCodeSDKWorker = Readonly<{
  workspace: string;
  database: string;
  /** Only present if the exact Main-attested executable is packaged. */
  shellSocket?: string;
  /** Exact Main-attested search executable, never taken from PATH. */
  ripgrep?: string;
  /** Main-attested bundle contents. Never written into the worker's filesystem. */
  skills?: readonly OpenCodeBundledSkill[];
  /** This launcher uses an inherited OS no-write policy for direct Plan. */
  planShell?: true;
  launch(options?: {shell?: {socket:string}}): ChildProcessWithoutNullStreams;
  close(): Promise<void>;
}>;
export type OpenCodeSDKRuntimeOptions = Readonly<{
  /** Electron resource path, provided by Main, never IPC. */
  resources: string;
  /** Digest embedded in the separately signed app code at build time. */
  expectedManifestSha256: string;
  signal: AbortSignal;
}>;

async function prepareWorker(immutable: string, hasShell: boolean, hasRipgrep: boolean,
  skills: readonly OpenCodeBundledSkill[] | undefined, signal: AbortSignal, retired: () => void,
  directWorkspace?: AssistantWorkingDirectory, planShell?: true): Promise<PreparedOpenCodeSDKWorker> {
  signal.throwIfAborted();
  // Take a local snapshot of the host-provided identity. Never use the real
  // working tree as the owned lifecycle/cleanup root.
  const direct = directWorkspace && { ...directWorkspace };
  if (planShell && !direct) throw invalid();
  if (direct) await verifyWorkingDirectory(direct);
  signal.throwIfAborted();
  const lease = await ownedTemp("turn");
  const { root } = lease;
  const owner = path.join(root,"owned"), home = path.join(owner,"home");
  const workspace = direct?.path ?? path.join(owner,"workspace"), database = path.join(owner,"state","opencode.db");
  const policy = path.join(root,"seatbelt.sb"), bun = path.join(immutable,openCodeSDKPin.bunPath);
  const shellPolicy = path.join(root,"seatbelt-shell.sb");
  const ripgrep = hasRipgrep ? path.join(immutable,openCodeSDKPin.ripgrepPath) : undefined;
  const shell = !direct && hasShell
    ? {client:path.join(immutable,openCodeSDKPin.shellClient),socket:path.join(root,"shell.sock")}
    : undefined;
  const dirs = [owner,home,...(direct ? [] : [workspace]),path.dirname(database),
    ...["config","data","cache","state","tmp"].map(n=>path.join(home,n))];
  try {
    for (const directory of dirs) await mkdir(directory,{mode:0o700});
    if (!direct) {
      // Projected workers retain the existing profile and exact executable allowlist.
      await writeFile(policy,workerProfile(immutable,owner,bun,ripgrep),{flag:"wx",mode:0o400});
      if (shell) await writeFile(shellPolicy,workerProfile(immutable,owner,bun,ripgrep,shell),{flag:"wx",mode:0o400});
    } else if (planShell) {
      await writeFile(policy,planWorkerProfile({immutable,owner,workspace}),{flag:"wx",mode:0o400});
    }
    signal.throwIfAborted();
  } catch (error) {
    await lease.remove().catch(() => {});
    throw error;
  }
  let child: ChildProcessWithoutNullStreams | undefined;
  let shellProcessGroup = false;
  let exited: Promise<void> = Promise.resolve();
  let observedExit = false;
  let closing: Promise<void> | undefined;
  const interrupted = () => { void close().catch(() => {}); };
  function killChild(kind: "SIGTERM" | "SIGKILL") {
    if (!child?.pid) return;
    if (shellProcessGroup) {
      try { process.kill(-child.pid,kind); }
      catch (error) { if (!isRecord(error) || error.code !== "ESRCH") throw invalid(); }
    } else if (child.exitCode === null && child.signalCode === null) child.kill(kind);
  }
  function close() {
    if (closing) return closing;
    signal.removeEventListener("abort",interrupted);
    closing = (async () => {
      if (child && !observedExit) {
        const process = child;
        process.stdin.destroy();
        killChild("SIGTERM");
        const escalate = setTimeout(() => {
          if (!observedExit) try { killChild("SIGKILL"); } catch { /* Deadline handles failure. */ }
        }, 800).unref();
        let deadline: NodeJS.Timeout | undefined;
        try {
          await Promise.race([
            exited,
            new Promise<never>((_,reject) => { deadline = setTimeout(() => reject(terminated()),4_000).unref(); }),
          ]);
        } finally { clearTimeout(escalate); if (deadline) clearTimeout(deadline); }
      }
      await lease.remove();
      retired();
    })();
    return closing;
  }
  signal.addEventListener("abort",interrupted,{once:true});
  if (signal.aborted) { await close(); signal.throwIfAborted(); }
  return Object.freeze({
    workspace,database,close,
    ...(shell && {shellSocket:shell.socket}),
    ...(ripgrep && {ripgrep}),
    ...(skills && {skills}),
    ...(planShell && {planShell}),
    launch(options) {
      signal.throwIfAborted();
      if (closing || child) throw invalid();
      const selected = options?.shell;
      if (selected && (!shell || selected.socket !== shell.socket ||
          Buffer.byteLength(selected.socket) > 99 || realpathSync(selected.socket) !== selected.socket))
        throw invalid();
      if (selected) {
        const socket = lstatSync(selected.socket);
        if (!socket.isSocket() || socket.uid !== process.getuid?.()) throw invalid();
      }
      shellProcessGroup = direct !== undefined || selected !== undefined || ripgrep !== undefined;
      const env = {
        HOME:home, CFFIXED_USER_HOME:home,
        XDG_CONFIG_HOME:path.join(home,"config"), XDG_DATA_HOME:path.join(home,"data"),
        XDG_CACHE_HOME:path.join(home,"cache"), XDG_STATE_HOME:path.join(home,"state"), TMPDIR:path.join(home,"tmp"),
        GOGA_OPEN_CODE_WORKSPACE:workspace, GOGA_OPEN_CODE_DATABASE:database,
        ...(ripgrep && {GOGA_OPEN_CODE_RIPGREP:ripgrep}),
        ...(selected && shell && {
          GOGA_OPEN_CODE_SHELL:shell.client, GOGA_OPENCODE_SHELL_SOCKET:shell.socket, GOGA_OPENCODE_SHELL_CWD:workspace,
        }),
        ...(direct && {SHELL:nativeBash,GOGA_OPEN_CODE_SHELL:nativeBash}),
        ...(planShell && {GOGA_OPEN_CODE_PLAN_SHELL:"1"}),
        PATH:direct ? (ripgrep ? `${path.dirname(ripgrep)}:${nativePath}` : nativePath)
          : ripgrep ? path.dirname(ripgrep) : "/usr/bin:/bin",
        LANG:"C.UTF-8", LC_ALL:"C.UTF-8", NO_COLOR:"1", DO_NOT_TRACK:"1",
        BUN_RUNTIME_TRANSPILER_CACHE_PATH:"0", OPENCODE_PURE:"1", OPENCODE_DISABLE_AUTOUPDATE:"true",
        OPENCODE_DISABLE_CLAUDE_CODE:"true", OPENCODE_DISABLE_EXTERNAL_SKILLS:"true",
        OPENCODE_CONFIG_PROJECT_DISABLE:"1", OPENCODE_DISABLE_MODELS_FETCH:"1",
      };
      const workerArgs = ["--no-env-file",path.join(immutable,openCodeSDKPin.worker)];
      const confined = !direct || planShell;
      const executable = confined ? sandbox : bun;
      const args = confined ? ["-f",selected ? shellPolicy : policy,bun,...workerArgs] : workerArgs;
      if (direct) verifyWorkingDirectoryBeforeSpawn(direct);
      child = spawn(executable,args,{
        cwd:workspace,env,stdio:"pipe",detached:shellProcessGroup,
      });
      // The channel owner consumes stdout. No native stderr is ever forwarded.
      child.stderr.resume();
      child.on("error",() => {});
      child.stdin.on("error",() => {});
      if (shellProcessGroup) child.once("exit", () => {
        // The child leader has just exited; clean its own inherited process
        // group promptly, before it becomes a stale PID across invocations.
        try { killChild("SIGKILL"); } catch { /* Already gone. */ }
      });
      exited = new Promise<void>(resolve => child!.once("close",() => {
        observedExit = true; resolve();
      }));
      if (signal.aborted) interrupted();
      return child;
    },
  });
}

/** Bound the files and bytes in flight (except one individually bounded large
 * file). Drain a failed batch before the caller removes its private directory. */
async function copyVerifiedAssets(source: string, immutable: string, files: Entry[], signal: AbortSignal) {
  const directories = new Map<string,Promise<void>>();
  async function copy(entry: Entry) {
    const from = path.join(source,entry.path), to = path.join(immutable,entry.path);
    const bytes = await ordinaryFile(from,entry.bytes,signal);
    if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) throw invalid();
    if (entry.path === openCodeSDKPin.bunManifest || entry.path === openCodeSDKPin.sdkManifest) {
      const vendor = entry.path === openCodeSDKPin.bunManifest;
      const metadata: unknown = JSON.parse(bytes.toString("utf8"));
      if (!isRecord(metadata) || metadata.version !== (vendor ? openCodeSDKPin.bun : openCodeSDKPin.sdk) ||
          metadata.name !== (vendor ? "@oven/bun-darwin-aarch64":"@opencode/sdk")) throw invalid();
    }
    const parent = path.dirname(to);
    if (parent !== immutable) {
      let created = directories.get(parent);
      if (!created) {
        created = mkdir(parent,{recursive:true,mode:0o700}).then(() => {});
        directories.set(parent,created);
      }
      await created;
    }
    const executable = entry.path === openCodeSDKPin.bunPath || entry.path === openCodeSDKPin.shellClient ||
      entry.path === openCodeSDKPin.ripgrepPath;
    await writeFile(to,bytes,{flag:"wx",mode:executable ? 0o500 : 0o400,signal});
  }
  for (let begin = 0; begin < files.length;) {
    signal.throwIfAborted();
    let end = begin + 1, bytes = files[begin].bytes;
    for (; end < files.length && end - begin < stageBatchFiles && bytes + files[end].bytes <= stageBatchBytes; end++)
      bytes += files[end].bytes;
    const results = await Promise.allSettled(files.slice(begin,end).map(copy));
    const failure = results.find(result => result.status === "rejected");
    if (failure) throw failure.reason;
    begin = end;
  }
}

async function readVerifiedSkills(source: string, files: Entry[], signal: AbortSignal) {
  if (files.length > openCodeSkillLimits.count + openCodeSkillLimits.screenCount + 1) throw new OpenCodeBundledSkillsUnavailable();
  let screenBytes = 0, domainBytes = 0;
  const assets = new Map<string,Buffer>();
  try {
    for (const entry of files) {
      if (entry.bytes < 1 || entry.bytes > openCodeSkillLimits.assetBytes ||
          (entry.path !== openCodeSkillRegistryAsset && (entry.path.startsWith("skills/goga-ui-")
            ? (screenBytes += entry.bytes) > openCodeSkillLimits.screenBodyBytes
            : (domainBytes += entry.bytes) > openCodeSkillLimits.bodyBytes)))
        throw invalid();
      const bytes = await ordinaryFile(path.join(source,entry.path),entry.bytes,signal);
      if (bytes.length !== entry.bytes || sha256(bytes) !== entry.sha256) throw invalid();
      assets.set(entry.path,bytes);
    }
    return parseOpenCodeSkillAssets(assets);
  } catch {
    signal.throwIfAborted();
    throw new OpenCodeBundledSkillsUnavailable();
  }
}

/** Stage once per app lifetime. Code and providers still run exclusively in
 * short-lived child processes. Validation does not execute anything, install
 * packages, follow symlinks or fall back to an unverified runtime. */
export async function stageOpenCodeSDKRuntime(options: OpenCodeSDKRuntimeOptions) {
  const { resources, expectedManifestSha256, signal } = options;
  signal.throwIfAborted();
  if (process.platform !== "darwin" || process.arch !== openCodeSDKPin.arch ||
      !canonical(resources) || !shaPattern.test(expectedManifestSha256)) throw invalid();
  const source = path.join(resources,"assistant-runtimes",openCodeSDKPin.resource);
  if (await realpath(source) !== source || !(await lstat(source)).isDirectory()) throw invalid();
  const raw = await ordinaryFile(path.join(source,manifestName),maxManifest,signal);
  if (sha256(raw) !== expectedManifestSha256) throw invalid();
  const manifest = parseManifest(raw);
  await allowedTree(source,manifest,signal);
  const skills = await readVerifiedSkills(source,manifest.files.filter(entry => isOpenCodeSkillAsset(entry.path)),signal);
  const stage = await ownedTemp("runtime");
  const immutable = path.join(stage.root,"immutable");
  const hasShell = manifest.files.some(entry => entry.path === openCodeSDKPin.shellClient && entry.bytes > 0);
  const hasRipgrep = manifest.files.some(entry => entry.path === openCodeSDKPin.ripgrepPath);
  try {
    await mkdir(immutable,{mode:0o700});
    await copyVerifiedAssets(source,immutable,manifest.files.filter(entry => !isOpenCodeSkillAsset(entry.path)),signal);
    await chmod(immutable,0o500);
    signal.throwIfAborted();
  } catch (error) {
    await chmod(immutable,0o700).catch(() => {});
    await stage.remove().catch(() => {});
    throw error;
  }

  const workers = new Set<Promise<PreparedOpenCodeSDKWorker>>();
  let closing: Promise<void> | undefined;
  const interrupted = () => { void close().catch(() => {}); };
  function close() {
    if (closing) return closing;
    signal.removeEventListener("abort",interrupted);
    closing = (async () => {
      const errors = await Promise.allSettled([...workers].map(async promise => {
        let worker: PreparedOpenCodeSDKWorker;
        try { worker = await promise; } catch { return; }
        await worker.close();
      }));
      if (errors.some(row => row.status === "rejected")) throw terminated();
      await chmod(immutable,0o700);
      await stage.remove();
    })();
    return closing;
  }

  signal.addEventListener("abort",interrupted,{once:true});
  if (signal.aborted) { await close(); signal.throwIfAborted(); }
  return Object.freeze({
    async prepare(workerSignal: AbortSignal, directWorkspace?: AssistantWorkingDirectory, planShell?: true) {
      signal.throwIfAborted();
      workerSignal.throwIfAborted();
      if (closing) throw invalid();
      const combined = AbortSignal.any([signal,workerSignal]);
      const creating = prepareWorker(immutable,hasShell,hasRipgrep,skills,combined,() => workers.delete(creating),directWorkspace,planShell);
      workers.add(creating);
      try {
        const result = await creating;
        if (closing) { await result.close(); throw invalid(); }
        return result;
      } catch (error) { workers.delete(creating); throw error; }
    },
    close,
  });
}

export async function prepareOpenCodeSDKWorker(options: OpenCodeSDKRuntimeOptions): Promise<PreparedOpenCodeSDKWorker> {
  const runtime = await stageOpenCodeSDKRuntime(options);
  try {
    const worker = await runtime.prepare(options.signal);
    return Object.freeze({
      workspace:worker.workspace,database:worker.database,launch:worker.launch,
      ...(worker.shellSocket && {shellSocket:worker.shellSocket}),
      ...(worker.ripgrep && {ripgrep:worker.ripgrep}),
      ...(worker.skills && {skills:worker.skills}), close:runtime.close,
    });
  } catch (error) {
    await runtime.close().catch(() => {});
    throw error;
  }
}
