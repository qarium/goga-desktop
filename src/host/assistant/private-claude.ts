import { constants } from "node:fs";
import {
  open,
  lstat,
  realpath,
  readdir,
  mkdir,
  mkdtemp,
  rename,
  rm,
  statfs,
} from "node:fs/promises";
import { randomUUID, createHash } from "node:crypto";
import path from "node:path";
import pinned from "../../../resources/assistant/distributions/private-claude.json";
import standalone from "../../../resources/assistant/distributions/private-claude-standalone.json";
import type { PrivateClaudeRuntimeStatus } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { downloadPrivateClaude } from "./private-claude-download";
const invalid = () => new Error(t("assistantRuntime.invalid"));
type RuntimeDistribution = Readonly<{ id: string; files: readonly {
  name: string; bytes: number; sha256: string; executable: boolean;
}[] }>;
async function directory(dir: string) {
  if (
    !path.isAbsolute(dir) ||
    path.normalize(dir) !== dir ||
    (await realpath(dir)) !== dir ||
    (await lstat(dir)).isDirectory() !== true
  )
    throw invalid();
}
/** Read only the two approved files from fixed, no-follow descriptors. Never
 * load or execute the source. Re-check identity after copying; only our verified
 * private output, not a mutable import path, may ever be used by the runtime. */
async function verifiedCopy(
  source: string,
  dest: string | undefined,
  signal?: AbortSignal,
  manifest: RuntimeDistribution = pinned,
) {
  await directory(source);
  if (dest !== undefined) await directory(dest);
  const names = (await readdir(source)).filter((n) => n !== ".DS_Store").sort();
  if (
    JSON.stringify(names) !==
    JSON.stringify(manifest.files.map((f) => f.name).sort())
  )
    throw invalid();
  for (const f of manifest.files) {
    signal?.throwIfAborted();
    const src = path.join(source, f.name);
    if ((await realpath(src)) !== src) throw invalid();
    const input = await open(
      src,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    try {
      const before = await input.stat({ bigint: true });
      if (!before.isFile() || before.size !== BigInt(f.bytes)) throw invalid();
      const output = dest === undefined ? undefined :
        await open(path.join(dest, f.name), "wx", f.executable ? 0o500 : 0o400);
      try {
        const hash = createHash("sha256"),
          buffer = Buffer.allocUnsafe(256 * 1024);
        let position = 0;
        while (position < f.bytes) {
          signal?.throwIfAborted();
          const { bytesRead } = await input.read(
            buffer,
            0,
            Math.min(buffer.length, f.bytes - position),
            position,
          );
          if (!bytesRead) throw invalid();
          const data = buffer.subarray(0, bytesRead);
          hash.update(data);
          let written = 0;
          while (output && written < bytesRead) {
            const { bytesWritten } = await output.write(
              data,
              written,
              bytesRead - written,
              position + written,
            );
            if (!bytesWritten) throw invalid();
            written += bytesWritten;
          }
          position += bytesRead;
        }
        const after = await input.stat({ bigint: true }),
          atName = await lstat(src, { bigint: true });
        if (
          hash.digest("hex") !== f.sha256 ||
          after.size !== before.size ||
          after.ctimeNs !== before.ctimeNs ||
          atName.dev !== before.dev ||
          atName.ino !== before.ino
        )
          throw invalid();
      } finally {
        await output?.close();
      }
    } finally {
      await input.close();
    }
  }
  await directory(source);
}
async function userRoot(dir: string, create: boolean) {
  await directory(path.dirname(dir));
  if (create)
    await mkdir(dir, { mode: 0o700 }).catch((e) => {
      if (e.code !== "EEXIST") throw e;
    });
  await directory(dir);
  const st = await lstat(dir);
  if ((st.mode & 0o077) !== 0 || st.uid !== process.getuid?.()) throw invalid();
}
const active = new Set<string>();
const supportedClaudePlatform = () => process.platform === "darwin" && process.arch === "arm64";

/** Lightweight capability hint for route selection only. The selected
 * standalone runtime must still pass the pinned installation's full verification. */
export async function hasStandalonePrivateClaude(privateRoot: string): Promise<boolean> {
  if (!supportedClaudePlatform()) return false;
  try {
    await userRoot(privateRoot, false);
    const slot = path.join(privateRoot, standalone.id);
    await userRoot(slot, false);
    for (const { name, bytes, executable } of standalone.files) {
      const info = await lstat(path.join(slot, name));
      if (!info.isFile() || info.uid !== process.getuid?.() || info.size !== bytes ||
          (info.mode & 0o022) !== 0 || (executable && (info.mode & 0o100) === 0)) return false;
    }
    return true;
  } catch { return false; }
}
async function publishSlot(staged: string, privateRoot: string, manifest: RuntimeDistribution) {
  const dest = path.join(privateRoot, manifest.id);
  if (await lstat(dest).catch((error) => {
    if (error.code === "ENOENT") return null;
    throw error;
  })) {
    await directory(dest);
    // An identical installation/import must not change the identity of a
    // live executable. A different release has a different immutable slot ID.
    if (await intactInstallation(privateRoot, manifest)) return;
    // Do not merge into old code or remove a working copy until the new
    // complete slot is published. The manual legacy slot is a different ID.
    const retired = path.join(privateRoot, ".previous-" + randomUUID());
    await rename(dest, retired);
    try { await rename(staged, dest); }
    catch (error) { await rename(retired, dest); throw error; }
    await rm(retired, { recursive: true, force: true }).catch(() => {});
  } else await rename(staged, dest);
}
export async function importPrivateClaude(source: string, privateRoot: string) {
  if (
    !supportedClaudePlatform() ||
    active.has(privateRoot)
  )
    throw invalid();
  active.add(privateRoot);
  try {
    await userRoot(privateRoot, true);
    const staged = await mkdtemp(path.join(privateRoot, ".import-"));
    try {
      await verifiedCopy(source, staged);
      await publishSlot(staged, privateRoot, pinned);
    } finally {
      await rm(staged, { recursive: true, force: true });
    }
  } catch {
    throw invalid();
  } finally {
    active.delete(privateRoot);
  }
}

type InstallOptions = {
  supported?: boolean;
  download?: typeof downloadPrivateClaude;
  distribution?: RuntimeDistribution;
  legacyDistribution?: RuntimeDistribution;
};
/** Main only. No renderer-supplied destinations, archives, or command line. */
export function createPrivateClaudeInstaller(privateRoot: string, options: InstallOptions = {}) {
  const supported = options.supported ?? supportedClaudePlatform();
  const distribution = options.distribution ?? standalone;
  const legacyDistribution = options.legacyDistribution ?? pinned;
  const download = options.download ?? downloadPrivateClaude;
  let state: PrivateClaudeRuntimeStatus | undefined;
  let initialCheck: Promise<boolean> | undefined;
  let closed = false;
  let operation: {abort: AbortController; result: Promise<"installed"|"cancelled">} | undefined;

  async function verifiedInstalled(manifests: readonly RuntimeDistribution[], signal?: AbortSignal) {
    try { await userRoot(privateRoot, false); }
    catch { signal?.throwIfAborted(); return false; }
    for (const manifest of manifests) {
      if (await intactInstallation(privateRoot, manifest, signal)) return true;
    }
    return false;
  }
  async function status(): Promise<PrivateClaudeRuntimeStatus> {
    if (!supported) return {state:"unsupported"};
    if (state) return state;
    initialCheck ??= verifiedInstalled([distribution, legacyDistribution]);
    const installed = await initialCheck;
    state ??= {state: installed ? "installed" : "missing"};
    return state;
  }
  async function install(): Promise<"installed"|"cancelled"> {
    if (!supported || closed) throw invalid();
    if (operation) return operation.result;
    if (active.has(privateRoot)) throw invalid();
    active.add(privateRoot);
    const abort = new AbortController(), {signal} = abort;
    state = {state:"checking"};
    const result = (async () => {
      let work: string | undefined;
      try {
        if (await verifiedInstalled([distribution], signal)) {
          signal.throwIfAborted();
          state = {state:"installed"};
          return "installed";
        }
        signal.throwIfAborted();
        await userRoot(privateRoot, true);
        // The archive and expanded pair coexist only in the install staging
        // directory. Keep the previous installations out of this budget.
        const fs = await statfs(privateRoot, {bigint:true});
        const needed = standalone.archiveBytes + distribution.files.reduce((sum, file)=>sum + file.bytes,0) + 8 * 1024 * 1024;
        if (fs.bavail * fs.bsize < BigInt(needed)) throw invalid();
        work = await mkdtemp(path.join(privateRoot, ".install-"));
        signal.throwIfAborted();
        state = {state:"downloading",downloadedBytes:0,totalBytes:standalone.archiveBytes};
        const prepared = await download(work, signal, (phase, downloadedBytes, totalBytes) => {
          if (!signal.aborted) state = phase === "downloading" ?
            {state:phase,downloadedBytes,totalBytes} : {state:phase};
        });
        signal.throwIfAborted();
        const unpackStage = path.dirname(prepared.directory);
        if (path.dirname(unpackStage) !== work ||
            !/^\.claude-download-[A-Za-z0-9]{6}$/.test(path.basename(unpackStage)) ||
            path.basename(prepared.directory) !== "runtime") throw invalid();
        await verifiedCopy(prepared.directory, undefined, signal, distribution);
        signal.throwIfAborted();
        state = {state:"installing"};
        await publishSlot(prepared.directory, privateRoot, distribution);
        state = {state:"installed"};
        return "installed";
      } catch {
        if (signal.aborted) { state = {state:"cancelled"}; return "cancelled"; }
        state = {state:"failed"};
        throw new Error(t("assistantRuntime.installFailed"));
      } finally {
        if (work) await rm(work, {recursive:true,force:true}).catch(() => {});
        active.delete(privateRoot);
        operation = undefined;
      }
    })();
    operation = {abort,result};
    return result;
  }
  async function cancel() {
    const current = operation;
    if (!current) return;
    if (state?.state !== "installing") current.abort.abort();
    await current.result.catch(() => {});
  }
  return {status, install, cancel, async close() { closed = true; await cancel(); }};
}
// Installed slots are atomically published from a private verified staging
// directory. Execute from that slot, never the user's import/download source.
// Keep the executables' macOS identity across turns/restarts; per-request
// cwd, state, permissions, and cleanup must not own either executable.
const verifiedInstallations = new Map<string, string>();

async function installationIdentity(root: string, manifest: RuntimeDistribution) {
  await userRoot(root, false);
  const slot = path.join(root, manifest.id);
  await userRoot(slot, false);
  const parent = await lstat(root, { bigint: true });
  const dir = await lstat(slot, { bigint: true });
  const entries = (await readdir(slot)).filter(name => name !== ".DS_Store").sort();
  if (JSON.stringify(entries) !== JSON.stringify(manifest.files.map(f=>f.name).sort())) throw invalid();
  const files = await Promise.all(manifest.files.map(async f=>{
    const meta = await lstat(path.join(slot,f.name),{bigint:true});
    if (!meta.isFile() || meta.uid !== dir.uid || meta.nlink !== 1n ||
        (meta.mode & 0o222n) !== 0n || (meta.mode & 0o7000n) !== 0n ||
        Boolean(meta.mode & 0o100n) !== f.executable || meta.size !== BigInt(f.bytes)) throw invalid();
    return [meta.dev,meta.ino,meta.uid,meta.mode,meta.size,meta.mtimeNs,meta.ctimeNs].join(":");
  }));
  // A different installation in the same private root does not invalidate an
  // active one. Only the root directory's identity/permissions and this exact
  // version's directory and files matter. Ignore read-induced atime changes.
  return [parent.dev,parent.ino,parent.uid,parent.mode,dir.dev,dir.ino,dir.uid,dir.mode,
    dir.mtimeNs,dir.ctimeNs,...files].join("|");
}

async function intactInstallation(root: string, manifest: RuntimeDistribution, signal?: AbortSignal) {
  try {
    const identity = await installationIdentity(root, manifest);
    await verifiedCopy(path.join(root, manifest.id), undefined, signal, manifest);
    return identity === await installationIdentity(root, manifest);
  } catch {
    signal?.throwIfAborted();
    return false;
  }
}

export async function verifiedPrivateClaudeRuntime(
  privateRoot: string,
  signal?: AbortSignal,
  options?: {standaloneOnly:true},
) {
  signal?.throwIfAborted();
  try {
    await userRoot(privateRoot,false);
    for (const [manifest,kind,entryName] of [
      [standalone, "standalone", "claude-agent-acp"],
      ...(options?.standaloneOnly ? [] : [[pinned, "legacy", "adapter.mjs"]] as const),
    ] as const) {
      const slot = path.join(privateRoot,manifest.id);
      const exists = await lstat(slot).catch((e:NodeJS.ErrnoException)=>{
        if(e.code==="ENOENT") return undefined;
        throw e;
      });
      if (!exists) continue;
      // A present but invalid standalone install must NOT fall back to legacy.
      const identity = await installationIdentity(privateRoot,manifest);
      const assertCurrent = async () => {
        if (await installationIdentity(privateRoot,manifest) !== identity) throw invalid();
      };
      if (verifiedInstallations.get(slot) !== identity) {
        await verifiedCopy(slot,undefined,signal,manifest);
        await assertCurrent();
        if (!verifiedInstallations.has(slot) && verifiedInstallations.size >= 8)
          verifiedInstallations.delete(verifiedInstallations.keys().next().value!);
        verifiedInstallations.set(slot,identity);
      }
      signal?.throwIfAborted();
      return {directory:slot,entry:path.join(slot,entryName),native:path.join(slot,"claude"),kind,assertCurrent};
    }
  } catch {
    signal?.throwIfAborted();
  }
  throw invalid();
}
