import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import standalone from "../../../resources/assistant/distributions/private-claude-standalone.json";
import type { ClaudeNativeAccountStatus } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { snapshotPrivateClaude } from "./private-claude";

export type ClaudeNativeAccountContext = {
  readonly configDirectory: string;
  readonly home: string;
  readonly username: string;
};

/** The native runtime (not Goga) owns the normal macOS login session and the
 * credentials attached to its private CLAUDE_CONFIG_DIR. No ambient API
 * secrets, alternate endpoint, shell, custom config path, or proxy. */
export function claudeNativeAccountEnvironment(
  context: ClaudeNativeAccountContext,
  temporaryDirectory: string,
): Record<string, string> {
  return {
    HOME: context.home,
    USER: context.username,
    LOGNAME: context.username,
    CLAUDE_CONFIG_DIR: context.configDirectory,
    XDG_CONFIG_HOME: context.configDirectory,
    TMPDIR: temporaryDirectory,
    PATH: "/usr/bin:/bin",
    LANG: "en_US.UTF-8",
    TERM: "xterm-256color",
    NO_COLOR: "1",
    DISABLE_AUTOUPDATER: "1",
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
  };
}

type AuthCommand = {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: Record<string, string>;
  signal: AbortSignal;
};
type AuthResult = { code: number | null; status?: string };
const controlTimeoutMs = 15_000;
const statusBytesLimit = 16 * 1024;

/** stdout is admitted only for the documented status query. In particular
 * launch sign-in without a PTY or capturing its URL/code/error streams, and
 * let the stock child open the browser and handle its own localhost callback.
 * Keep the unused stdin pipe open so the CLI does not see EOF during login. */
export function invokeClaudeAuth(command: AuthCommand): Promise<AuthResult> {
  const login = command.args[1] === "login";
  const readsStatus = command.args[1] === "status";
  command.signal.throwIfAborted();
  const signal = login ? command.signal
    : AbortSignal.any([command.signal, AbortSignal.timeout(controlTimeoutMs)]);
  return new Promise((resolve, reject) => {
    const child = spawn(command.executable, command.args, {
      cwd: command.cwd,
      env: command.env,
      stdio: [login ? "pipe" : "ignore", readsStatus ? "pipe" : "ignore", "ignore"],
      detached: true,
    });
    child.stdin?.on("error", () => {});
    let length = 0;
    let stopped = false;
    const buffers: Buffer[] = [];
    let kill: ReturnType<typeof setTimeout> | undefined;
    function signalGroup(value: NodeJS.Signals) {
      if (child.pid === undefined) return;
      try { process.kill(-child.pid, value); } catch { /* already exited */ }
    }
    function stop() {
      if (stopped) return;
      stopped = true;
      signalGroup("SIGTERM");
      kill = setTimeout(() => signalGroup("SIGKILL"), 2_000);
      kill.unref();
    }
    function dispose() {
      signal.removeEventListener("abort", stop);
      if (kill) clearTimeout(kill);
      child.stdin?.destroy();
    }
    child.stdout?.on("data", (bytes: Buffer) => {
      length += bytes.length;
      if (length > statusBytesLimit) stop();
      else buffers.push(bytes);
    });
    child.stdout?.on("error", stop);
    child.once("error", () => { dispose(); reject(Error("Claude Code unavailable")); });
    child.once("close", (code) => {
      dispose();
      if (stopped || signal.aborted) { reject(Error("Claude Code interrupted")); return; }
      resolve(readsStatus ? { code, status: Buffer.concat(buffers, length).toString("utf8") } : { code });
    });
    signal.addEventListener("abort", stop, { once: true });
    if (signal.aborted) stop();
  });
}

export type ClaudeNativeAccountOptions = {
  platformSupported?: boolean;
  snapshot?: typeof snapshotPrivateClaude;
  invoke?: typeof invokeClaudeAuth;
  runtimePool?: ReturnType<typeof createClaudeAccountRuntimePool>;
};
type StandaloneSnapshot = Awaited<ReturnType<typeof snapshotPrivateClaude>>;
type Runtime = { installed: string; sealed: string; snapshot: StandaloneSnapshot };
type Profile = { context: ClaudeNativeAccountContext; dev: bigint; ino: bigint };
type Operation = {
  action: "login" | "logout";
  abort: AbortController;
  result: Promise<ClaudeNativeAccountStatus>;
};
const state = (value: ClaudeNativeAccountStatus["state"]): ClaudeNativeAccountStatus => ({ state: value });
const unavailable = () => Error(t("assistantRuntime.claudeNativeConnectRequired"));

async function ownedDirectory(directory: string) {
  if (!path.isAbsolute(directory) || path.normalize(directory) !== directory ||
      await realpath(directory) !== directory) throw unavailable();
  const info = await lstat(directory, { bigint: true });
  if (!info.isDirectory() || info.uid !== BigInt(userInfo().uid) || (info.mode & 0o077n))
    throw unavailable();
  return info;
}

async function runtimeStamp(directory: string) {
  const info = await ownedDirectory(directory);
  const files = await Promise.all(standalone.files.map(async ({ name }) => {
    const file = path.join(directory, name);
    const stat = await lstat(file, { bigint: true });
    if (!stat.isFile() || !(stat.mode & 0o100n) || (stat.mode & 0o022n) ||
        stat.uid !== info.uid) throw unavailable();
    return [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs, stat.mode].join(":");
  }));
  return [info.dev, info.ino, info.mtimeNs, info.ctimeNs, ...files].join(":");
}

// Display-only data. Admit a bounded mailbox address, not a display name,
// provider message or anything from the CLI's credential store.
function displayEmail(value: unknown) {
  if (typeof value !== "string" || value.length > 254 || /[^!-~]/.test(value)) return;
  const [local, domain, extra] = value.split("@");
  if (!local || local.length > 64 || !domain || extra !== undefined ||
      !/^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*$/i.test(local) ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(domain))
    return;
  return value;
}

function classify(result: AuthResult, profile: string): ClaudeNativeAccountStatus {
  if (typeof result.status !== "string" || Buffer.byteLength(result.status) > statusBytesLimit)
    return state("failed");
  try {
    const { loggedIn, configDirectory, authMethod, email } = JSON.parse(result.status) as {
      loggedIn: unknown; configDirectory?: unknown; authMethod: unknown; email?: unknown;
    };
    if (configDirectory !== undefined && configDirectory !== profile) return state("failed");
    if (loggedIn === false && result.code === 1) return state("signed-out");
    if (loggedIn === true && result.code === 0 &&
        configDirectory === profile && authMethod === "claude.ai") {
      const address = displayEmail(email);
      return address ? { state: "connected", email: address } : state("connected");
    }
  } catch { /* never pass provider text through to the renderer */ }
  return state("failed");
}

/** Only runtime bytes/cwd creation are shared. Account HOME/argv and native
 * credential state are selected separately for every stock CLI process. */
export function createClaudeAccountRuntimePool(
  privateRuntimeRoot: string,
  takeSnapshot = snapshotPrivateClaude,
) {
  const lifetime = new AbortController();
  let runtime: Runtime | undefined;
  let runtimeCheck: Promise<Runtime | undefined> | undefined;
  let temp: Promise<string> | undefined;
  let closing: Promise<void> | undefined;

  function scratchRoot() {
    return temp ??= realpath(tmpdir()).then(root => mkdtemp(path.join(root, "goga-claude-account-")));
  }
  async function prepareRuntime(): Promise<Runtime | undefined> {
    const installedDirectory = path.join(privateRuntimeRoot, standalone.id);
    try {
      lifetime.signal.throwIfAborted();
      await ownedDirectory(privateRuntimeRoot);
      const installed = await runtimeStamp(installedDirectory);
      if (runtime?.installed === installed &&
          runtime.sealed === await runtimeStamp(runtime.snapshot.directory).catch(() => undefined))
        return runtime;
      const work = await scratchRoot();
      const snapshot = await takeSnapshot(privateRuntimeRoot, work, lifetime.signal);
      if (snapshot.kind !== "standalone" || path.dirname(snapshot.directory) !== work ||
          snapshot.native !== path.join(snapshot.directory, "claude") ||
          installed !== await runtimeStamp(installedDirectory)) return;
      return runtime = { installed, sealed: await runtimeStamp(snapshot.directory), snapshot };
    } catch {
      lifetime.signal.throwIfAborted();
      return;
    }
  }
  function ensureRuntime() {
    if (runtimeCheck) return runtimeCheck;
    const reading = prepareRuntime();
    runtimeCheck = reading;
    void reading.then(
      () => { if (runtimeCheck === reading) runtimeCheck = undefined; },
      () => { if (runtimeCheck === reading) runtimeCheck = undefined; },
    );
    return reading;
  }
  function close() {
    return closing ??= (async () => {
      lifetime.abort();
      await runtimeCheck?.catch(() => {});
      const directory = await temp?.catch(() => undefined);
      if (directory) await rm(directory, { recursive: true, force: true }).catch(() => {});
    })();
  }
  return { ensureRuntime, scratchRoot, abort: () => lifetime.abort(), close };
}

/** Single account slot and operations scoped to a host-owned userData path.
 * Never open, list, copy, remove, or decrypt any credential storage. */
export function createClaudeNativeAccount(
  privateRuntimeRoot: string,
  profileRoot: string,
  options: ClaudeNativeAccountOptions = {},
) {
  const supported = options.platformSupported ?? (process.platform === "darwin" && process.arch === "arm64");
  const invoke = options.invoke ?? invokeClaudeAuth;
  const pool = options.runtimePool ?? createClaudeAccountRuntimePool(privateRuntimeRoot, options.snapshot);
  const lifetime = new AbortController();
  const pending = new Set<Promise<unknown>>();
  let operation: Operation | undefined;
  let statusCheck: Promise<ClaudeNativeAccountStatus> | undefined;
  let closing: Promise<void> | undefined;

  function track<T>(value: Promise<T>): Promise<T> {
    pending.add(value);
    void value.then(() => pending.delete(value), () => pending.delete(value));
    return value;
  }
  async function profile(): Promise<Profile> {
    const parent = path.dirname(profileRoot);
    if (path.resolve(profileRoot) !== profileRoot || parent === profileRoot ||
        path.dirname(parent) === parent || await realpath(parent) !== parent)
      throw unavailable();
    const parentInfo = await lstat(parent);
    if (!parentInfo.isDirectory() || parentInfo.uid !== userInfo().uid || (parentInfo.mode & 0o022))
      throw unavailable();
    await mkdir(profileRoot, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "EEXIST") throw error;
    });
    const { dev, ino } = await ownedDirectory(profileRoot);
    const { homedir: home, username } = userInfo();
    if (!path.isAbsolute(home) || !username) throw unavailable();
    return { context: { configDirectory: profileRoot, home, username }, dev, ino };
  }
  async function sameProfile(known: Profile) {
    const { dev, ino } = await ownedDirectory(known.context.configDirectory);
    if (dev !== known.dev || ino !== known.ino) throw unavailable();
  }
  async function command(known: Profile, pinned: Runtime, args: readonly string[], signal: AbortSignal) {
    signal.throwIfAborted();
    const cwd = await mkdtemp(path.join(await pool.scratchRoot(), "run-"));
    try {
      if (pinned.sealed !== await runtimeStamp(pinned.snapshot.directory)) throw unavailable();
      await sameProfile(known);
      signal.throwIfAborted();
      const result = await invoke({
        executable: pinned.snapshot.native,
        args, cwd,
        env: claudeNativeAccountEnvironment(known.context, cwd),
        signal,
      });
      signal.throwIfAborted();
      await sameProfile(known);
      return result;
    } finally {
      await rm(cwd, { recursive: true, force: true }).catch(() => {});
    }
  }
  async function readStatus(known: Profile, pinned: Runtime, signal: AbortSignal) {
    return classify(await command(known, pinned, ["auth", "status", "--json"], signal), profileRoot);
  }
  async function inspect(signal: AbortSignal) {
    if (!supported || lifetime.signal.aborted) return { status: state("unsupported") };
    const pinned = await pool.ensureRuntime();
    signal.throwIfAborted();
    if (!pinned) return { status: state("runtime-required") };
    const known = await profile();
    return { pinned, known, status: await readStatus(known, pinned, signal) };
  }
  function status(signal?: AbortSignal): Promise<ClaudeNativeAccountStatus> {
    if (!supported || lifetime.signal.aborted) return Promise.resolve(state("unsupported"));
    if (operation) return operation.action === "login" ? Promise.resolve(state("signing-in")) : operation.result;
    if (signal) return track(inspect(AbortSignal.any([signal, lifetime.signal]))
      .then(row => row.status, () => state("failed")));
    if (statusCheck) return statusCheck;
    const current = track(inspect(lifetime.signal).then(row => row.status, () => state("failed")));
    statusCheck = current;
    void current.then(() => { if (statusCheck === current) statusCheck = undefined; });
    return current;
  }
  function change(action: Operation["action"]): Promise<ClaudeNativeAccountStatus> {
    if (!supported || lifetime.signal.aborted) return Promise.resolve(state("unsupported"));
    if (operation) return operation.action === action ? operation.result
      : Promise.resolve(operation.action === "login" ? state("signing-in") : state("failed"));
    const abort = new AbortController();
    const signal = AbortSignal.any([lifetime.signal, abort.signal]);
    const previousStatus = statusCheck;
    const current = track((async () => {
      try {
        await previousStatus;
        const { status: before, known, pinned } = await inspect(signal);
        if (before.state !== (action === "login" ? "signed-out" : "connected") || !known || !pinned)
          return before;
        const result = await command(known, pinned,
          action === "login" ? ["auth", "login", "--claudeai"] : ["auth", "logout"], signal);
        if (result.code !== 0) return state("failed");
        const after = await readStatus(known, pinned, signal);
        return after.state === (action === "login" ? "connected" : "signed-out") ? after : state("failed");
      } catch {
        if (!lifetime.signal.aborted && abort.signal.aborted && action === "login")
          return inspect(lifetime.signal).then(row => row.status, () => state("failed"));
        return state(lifetime.signal.aborted ? "unsupported" : "failed");
      }
    })());
    operation = { action, abort, result: current };
    void current.then(() => { if (operation?.result === current) operation = undefined; });
    return current;
  }
  async function cancel() {
    const call = operation;
    if (call?.action !== "login") return status();
    call.abort.abort();
    return call.result;
  }
  async function assertConnected(signal?: AbortSignal): Promise<ClaudeNativeAccountContext> {
    if (operation || lifetime.signal.aborted) throw unavailable();
    try {
      const active = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal;
      const inspection = await track(inspect(active));
      active.throwIfAborted();
      if (operation || inspection.status.state !== "connected" || !inspection.known) throw unavailable();
      return inspection.known.context;
    } catch { throw unavailable(); }
  }
  function close() {
    return closing ??= (async () => {
      lifetime.abort();
      const ownsRuntimePool = options.runtimePool === undefined;
      if (ownsRuntimePool) pool.abort();
      await Promise.allSettled(pending);
      if (ownsRuntimePool) await pool.close();
    })();
  }
  return { status, signIn: () => change("login"), cancel, signOut: () => change("logout"), close, assertConnected };
}

export type ClaudeNativeAccount = ReturnType<typeof createClaudeNativeAccount>;
