import { spawn } from "node:child_process";
import { lstat, mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { constants, userInfo } from "node:os";
import path from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { AssistantWorkingDirectory } from "./domain";
import { hasAssistantSecret, maskAssistantSecrets } from "./env-secret-values";

export const maxClaudeWorkspaceBashCommandBytes = 16_384;
const outputBytes = 8_192;
const commandControls = /[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const safePath = (value: string): boolean =>
  path.isAbsolute(value) && path.normalize(value) === value &&
  value !== "/" && !/[\x00-\x1f\x7f"\\]/.test(value) && Buffer.byteLength(value) <= 4096;
const inside = (root: string, p: string) => p === root || p.startsWith(root + "/");
const denied = () => Error("Claude Code Bash could not start in the protected workspace");
const changed = () => Error("The Bash working copy changed");
const envName = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const blockedName = /^(?:HOME|LOGNAME|USER|PWD|OLDPWD|PATH|SHELL|SHLVL|TMP|TEMP|TMPDIR|BASH.*|ENV|IFS|SHELLOPTS|PROMPT_COMMAND|PS[0-9]+|TERM|NODE_OPTIONS|NODE_PATH|NPM_CONFIG.*|PYTHON.*|RUBY(?:OPT|LIB)|PERL5.*|PERL_LOCAL_LIB_ROOT|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|JDK_JAVA_OPTIONS|CDPATH|GLOBIGNORE|GIT_.*|GD_.*|GOGA_DESKTOP_.*|XDG_.*|DYLD_.*|LD_.*|CLAUDE.*|ANTHROPIC.*|OPENAI.*|SSH_.*|AWS_.*|GCP_.*|AZURE_.*|.*PROXY|DOCKER_.*|DEVELOPER_DIR)$/i;
const executables = [
  "/bin", "/sbin", "/usr/bin", "/usr/sbin",
  "/Library/Developer/CommandLineTools",
  "/Applications/Xcode.app/Contents/Developer",
  "/opt/homebrew/bin", "/opt/homebrew/sbin", "/opt/homebrew/opt", "/opt/homebrew/Cellar",
  "/usr/local/bin", "/usr/local/sbin", "/usr/local/opt", "/usr/local/Cellar",
] as const;
const systemData = [
  "/System/Library", "/usr/lib", "/usr/share",
  "/opt/homebrew/lib", "/opt/homebrew/share",
  "/usr/local/lib", "/usr/local/share",
] as const;
type Shell = { env: Readonly<Record<string, string>>; secrets: readonly string[] };
type Result = { stdout: string; stderr: string; exitCode: number; truncated?: true };

export function isClaudeWorkspaceBashCommand(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0 && !commandControls.test(value) &&
    Buffer.byteLength(value) <= maxClaudeWorkspaceBashCommandBytes;
}

async function directoryCurrent(workdir: AssistantWorkingDirectory) {
  try {
    if (!safePath(workdir.path)) throw changed();
    const [actual, st] = await Promise.all([realpath(workdir.path), lstat(workdir.path, { bigint: true })]);
    if (actual !== workdir.path || !st.isDirectory() || st.dev !== workdir.dev || st.ino !== workdir.ino)
      throw changed();
  } catch { throw changed(); }
}

async function sensitiveTrees(h: string) {
  const app = path.join(h, "Library", "Application Support", "Goga Desktop");
  const override = process.env.GOGA_DESKTOP_DATA_DIR;
  const data = [app, ...(override && safePath(override) ? [override] : [])];
  const physical = await Promise.all(data.map(dir => realpath(dir).catch(() => dir)));
  return [...new Set([
    ...[".ssh", ".claude", ".codex", ".aws", ".gnupg", ".docker", ".kube", ".config",
      "Library/Keychains", "Library/Cookies", "Library/Application Support/Claude",
    ].map(name => path.join(h, name)),
    ...data, ...physical,
  ])].filter(safePath);
}

const appleTools = "/Library/Developer/CommandLineTools";
async function appleToolchain() {
  // /usr/bin/git and other platform stubs may invoke xcrun. Use an
  // immutable-to-the-shell installation, not a project-controlled override.
  const selected = await realpath("/private/var/db/xcode_select_link").catch(() => "");
  const installed = /^\/Applications\/Xcode[ A-Za-z0-9_.-]*\.app\/Contents\/Developer$/.test(selected);
  for (const candidate of [appleTools, ...(installed ? [selected] : [])]) {
    try {
      const info = await lstat(candidate);
      if (await realpath(candidate) !== candidate || !info.isDirectory() || info.uid !== 0 || (info.mode & 0o022))
        continue;
      return candidate;
    } catch { /* Prefer the system fallback if the selected install is gone. */ }
  }
}
/** These are package-manager executable/venv trees, never a general
 * private HOME grant. An arbitrary PATH component or symlink to another
 * directory cannot introduce a new trusted root. */
const localInstallTrees = (home: string) =>
  ["bin", "pipx/venvs", "share/pipx/venvs", "share/uv/tools", "share/uv/python"]
    .map(dir => path.join(home, ".local", dir));
async function localInstallRoots(home: string, workdir: string, env: Shell["env"]) {
  const [aliases, ...managers] = localInstallTrees(home);
  const requested = (env.PATH ?? "").split(":").filter(Boolean).slice(0, 48)
    .map(entry => path.resolve(workdir, entry));
  const usesAliases = requested.includes(aliases);
  const chosen = [...requested, ...(env.GD_GOGA_BIN ? [env.GD_GOGA_BIN] : [])];
  const candidates = [...(usesAliases ? [aliases] : []),
    ...managers.filter(prefix => usesAliases || chosen.some(entry => inside(prefix, entry)))];
  const owner = userInfo().uid;
  const admitted: string[] = [];
  for (const candidate of candidates) {
    if (!safePath(candidate) || inside(workdir, candidate) || inside(candidate, workdir)) continue;
    try {
      const stat = await lstat(candidate);
      if (stat.isDirectory() && stat.uid === owner && !(stat.mode & 0o022) &&
          await realpath(candidate) === candidate) admitted.push(candidate);
    } catch { /* Unavailable optional install directory, not arbitrary fallback. */ }
  }
  return admitted;
}
function policy(workdir: string, scratch: string, protectedPaths: readonly string[], readOnly: boolean,
  localRoots: readonly string[], developer?: string) {
  const sub = (p: string) => "(subpath " + JSON.stringify(p) + ")";
  const lit = (p: string) => "(literal " + JSON.stringify(p) + ")";
  const exact = ["/dev/null", "/dev/random", "/dev/urandom", "/private/var/db/xcode_select_link",
    "/private/etc/localtime", "/private/etc/paths", "/private/etc/shells",
    ...(developer?.endsWith("/Contents/Developer") ? [path.join(path.dirname(developer), "Info.plist")] : [])];
  const tools = [...executables, ...localRoots, ...(developer ? [developer] : [])];
  const libraries = developer?.endsWith("/Contents/Developer")
    ? [...["Frameworks", "SharedFrameworks", "PlugIns"].map(dir => path.join(path.dirname(developer), dir)),
      "/Library/Developer/PrivateFrameworks"]
    : [];
  const read = [...tools, ...systemData, ...libraries, workdir, scratch];
  const parents = (p: string) => "(path-ancestors " + JSON.stringify(p) + ")";
  return [
    "(version 1)", "(deny default)", '(import "dyld-support.sb")',
    "(allow process-fork)", "(allow sysctl-read)",
    "(allow process-info* (target self) (target children))",
    "(allow signal (target self) (target children))",
    // This is a path scope, not a command/tool allowlist; programs and
    // interpreters in the selected checkout can be used like system tooling.
    "(allow process-exec " + [...tools, workdir, scratch].map(sub).join(" ") + ")",
    "(allow file-read* " + [...read.map(sub), ...exact.map(lit)].join(" ") + ")",
    "(allow file-read-metadata " + [...read, ...exact].map(parents).join(" ") + ")",
    "(allow file-map-executable " + read.map(sub).join(" ") + ")",
    "(allow file-write* " + [sub(scratch), ...(!readOnly ? [sub(workdir)] : [])].join(" ") + ")",
    '(allow file-ioctl file-write-data (literal "/dev/null"))',
    "(deny file-link)", "(deny network*)", "(deny mach-lookup)",
    ...(protectedPaths.length ? [
      "(deny file-read* file-write* file-map-executable process-exec " + protectedPaths.map(sub).join(" ") + ")",
    ] : []),
  ].join("\n");
}

function knownValues(secrets: readonly string[]) {
  if (secrets.length > 256 || secrets.some(s => typeof s !== "string" || Buffer.byteLength(s) > 64 * 1024) ||
    secrets.reduce((n, s) => n + Buffer.byteLength(s), 0) > 128 * 1024) throw denied();
  return [...new Set(secrets.filter(Boolean))].sort((a, b) => b.length - a.length);
}
async function prepareEnvironment(shell: Shell, workdir: string, home: string, tmp: string,
  localRoots: readonly string[], developer?: string) {
  const vars: Record<string, string> = Object.create(null);
  const allowed = (p: string) => safePath(p) &&
    (inside(workdir, p) || executables.some(root => inside(root, p)) ||
      localRoots.some(root => inside(root, p)) || (!!developer && inside(developer, p)));
  const canonical = async (requested: string, file: boolean) => {
    if (!safePath(requested)) return;
    try {
      const target = await realpath(requested);
      if (!allowed(target)) return;
      const info = await lstat(target);
      if (file ? info.isFile() && (info.mode & 0o111) !== 0 : info.isDirectory()) return target;
    } catch { /* A stale or unapproved installation is not imported. */ }
  };
  const search = new Set<string>();
  for (const dir of (shell.env.PATH ?? "").split(":").filter(Boolean).slice(0, 48)) {
    const p = await canonical(path.resolve(workdir, dir), false);
    if (p && !p.includes(":")) search.add(p);
  }
  search.add("/usr/bin");
  search.add("/bin");
  // This is the explicit project launch environment, not the model
  // client's credentials. Marked project secrets are usable by Bash;
  // only emitted text (not the child's environment) is masked.
  for (const [name, value] of Object.entries(shell.env)) {
    if (!envName.test(name) || blockedName.test(name) ||
      typeof value !== "string" || value.includes("\0") || Buffer.byteLength(value) > 64 * 1024)
      continue;
    vars[name] = value;
  }
  const gd = shell.env.GD_GOGA_BIN;
  if (gd !== undefined && typeof gd === "string") {
    const exe = await canonical(gd, true);
    if (exe) vars.GD_GOGA_BIN = exe;
  }
  const result = {
    ...vars, HOME: home, TMPDIR: tmp, PATH: [...search].join(":"),
    LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_TERMINAL_PROMPT: "0", PYTHONNOUSERSITE: "1", TERM: "dumb", NO_COLOR: "1",
    ...(developer && { DEVELOPER_DIR: developer }),
  };
  if (Object.entries(result).reduce((size, [name, value]) => size + name.length + Buffer.byteLength(value), 0) > 128 * 1024)
    throw denied();
  return result;
}

function capture(limit: number) {
  const pieces: Buffer[] = [];
  let size = 0;
  let truncated = false;
  return {
    append(bytes: Buffer) {
      const take = Math.min(bytes.length, limit - size);
      if (take > 0) { pieces.push(bytes.subarray(0, take)); size += take; }
      if (take !== bytes.length) truncated = true;
    },
    read: () => ({ raw: Buffer.concat(pieces, size).toString("utf8"), truncated }),
  };
}
function printable(input: string) {
  return stripVTControlCharacters(input).replace(/\r\n/g, "\n")
    .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/gu, "");
}
function scrubOutput(captured: ReturnType<ReturnType<typeof capture>["read"]>, secrets: string[], guard: number) {
  // Mask explicitly provided values before and after terminal control
  // sequences are stripped (including values split across stream chunks).
  const normalizedSecrets = secrets.map(printable);
  let text = maskAssistantSecrets(
    printable(maskAssistantSecrets(captured.raw, secrets)),
    normalizedSecrets,
  );
  // No partial secret at the far edge of an already capped capture is emitted.
  if (captured.truncated) text = text.slice(0, Math.max(0, text.length - guard));
  const bytes = Buffer.from(text);
  return {
    text: bytes.length > outputBytes ? bytes.subarray(0, outputBytes).toString("utf8").replace(/\ufffd$/, "") : text,
    truncated: captured.truncated || bytes.length > outputBytes,
  };
}

// This starts inside Seatbelt. Worktree identity is rechecked after chdir and
// before acknowledging that the user's approved command is about to run. The
// handshake FD is closed before the user's command/any descendant can see it.
const launch =
  'identity="$(/usr/bin/stat -f "%d:%i" .)" || exit 125\n' +
  'test "$identity" = "$2" || exit 125\n' +
  'printf started >&3 || exit 125\n' +
  'exec 3>&-\n' +
  'exec /bin/bash --noprofile --norc -p -c "$1"';

export function createClaudeWorkspaceBashRunner(hostHome = () => userInfo().homedir) {
  return (workdir: AssistantWorkingDirectory, shell: Shell, command: string, signal: AbortSignal,
    readOnly = false): Promise<Result> =>
    run(workdir, shell, command, signal, readOnly, hostHome());
}
export const runClaudeWorkspaceBash = createClaudeWorkspaceBashRunner();

async function run(workdir: AssistantWorkingDirectory, shell: Shell, command: string, signal: AbortSignal,
  readOnly: boolean, homePath: string): Promise<Result> {
  signal.throwIfAborted();
  if (process.platform !== "darwin" || !isClaudeWorkspaceBashCommand(command) || !safePath(homePath)) throw denied();
  const secrets = knownValues(shell.secrets);
  if (hasAssistantSecret(command, secrets)) throw denied();
  const protectedPaths = await sensitiveTrees(homePath);
  // The native auth directories, the system/toolchain trees and any broader
  // directory that contains one are not writable project working copies.
  const overlapsWorkspace = (p: string) => inside(p, workdir.path) || inside(workdir.path, p);
  if ([...protectedPaths, ...executables, ...systemData, ...localInstallTrees(homePath)].some(overlapsWorkspace))
    throw denied();
  await directoryCurrent(workdir);
  const scratch = await mkdtemp("/private/tmp/goga-claude-workspace-");
  try {
    const home = path.join(scratch, "home"), tmp = path.join(scratch, "tmp");
    if (inside(workdir.path, scratch) || inside(scratch, workdir.path)) throw denied();
    await Promise.all([mkdir(home, { mode: 0o700 }), mkdir(tmp, { mode: 0o700 })]);
    const [developer, localRoots] = await Promise.all([
      appleToolchain(), localInstallRoots(homePath, workdir.path, shell.env),
    ]);
    if (developer && overlapsWorkspace(developer)) throw denied();
    const env = await prepareEnvironment(shell, workdir.path, home, tmp, localRoots, developer);
    const profile = policy(workdir.path, scratch, protectedPaths, readOnly, localRoots, developer);
    await directoryCurrent(workdir);
    signal.throwIfAborted();
    const guard = Math.max(128, ...secrets.map(value => Buffer.byteLength(value)));
    const stdout = capture(outputBytes + guard), stderr = capture(outputBytes + guard);
    const child = spawn("/usr/bin/sandbox-exec", [
      "-p", profile, "/bin/bash", "--noprofile", "--norc", "-p", "-c", launch, "goga-workspace-bash",
      command, `${workdir.dev}:${workdir.ino}`,
    ], {
      cwd: workdir.path, detached: true, env, stdio: ["ignore", "pipe", "pipe", "pipe"],
    });
    const handshake = child.stdio[3]!;
    let started = "";
    let drain: ReturnType<typeof setTimeout> | undefined;
    const kill = () => {
      if (child.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); } catch { /* process group already gone */ }
      }
    };
    child.stdout!.on("data", bytes => stdout.append(bytes));
    child.stderr!.on("data", bytes => stderr.append(bytes));
    handshake.on("data", bytes => { if (started.length < 8) started += String(bytes).slice(0, 8); });
    for (const stream of [child.stdout, child.stderr, handshake])
      stream!.on("error", kill);
    signal.addEventListener("abort", kill, { once: true });
    const status = await new Promise<number>((resolve, reject) => {
      child.once("error", () => reject(denied()));
      child.once("exit", () => {
        kill();
        // Output from a command that detaches is not allowed to keep the
        // main-process promise waiting indefinitely for inherited pipes.
        drain = setTimeout(() => {
          child.stdout!.destroy(); child.stderr!.destroy(); handshake.destroy();
        }, 250).unref();
      });
      child.once("close", (code, sig) => {
        if (started !== "started") { reject(denied()); return; }
        const signalCode = sig && constants.signals[sig];
        if (code === null && !signalCode) { reject(denied()); return; }
        resolve(code ?? (128 + Number(signalCode)));
      });
      if (signal.aborted) kill();
    }).finally(() => {
      clearTimeout(drain);
      signal.removeEventListener("abort", kill);
    });
    signal.throwIfAborted();
    await directoryCurrent(workdir);
    signal.throwIfAborted();
    const out = scrubOutput(stdout.read(), secrets, guard);
    const err = scrubOutput(stderr.read(), secrets, guard);
    return {
      stdout: out.text, stderr: err.text, exitCode: status,
      ...(out.truncated || err.truncated ? { truncated: true as const } : {}),
    };
  } finally { await rm(scratch, { recursive: true, force: true }); }
}
