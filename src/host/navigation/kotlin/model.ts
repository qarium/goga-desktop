import path from "node:path";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  lstat,
  mkdir,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { homedir } from "node:os";

function unavailable(): never {
  throw Error("toolchain-unavailable");
}
const hash = (s: string) => createHash("sha256").update(s).digest("hex");
const clean = (s: unknown): s is string =>
  typeof s === "string" && !!s && !/[\x00-\x1f]/.test(s);
const absolute = (s: unknown): s is string =>
  clean(s) && path.isAbsolute(s) && path.normalize(s) === s;
const inside = (parent: string, child: string) =>
  child.startsWith(parent + path.sep);
function sourcePath(root: string, relative: string) {
  if (
    !clean(relative) ||
    relative.includes("\\") ||
    relative.split("/").some((p) => !p || p === ".." || p === ".")
  )
    return undefined;
  return path.join(root, relative);
}
function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.length <= 16000 && value.every(absolute);
}

/** Only the actual owning source set can answer. An unknown model is never 'all files'. */
export function selectKotlinSource(
  root: string,
  relativeSource: string,
  rows: unknown,
) {
  const src = sourcePath(root, relativeSource);
  if (
    !src ||
    !src.endsWith(".kt") ||
    !Array.isArray(rows) ||
    rows.length > 4096
  )
    return unavailable();
  const candidates = rows.filter(
    (r) =>
      r && strings(r.roots) && r.roots.some((dir: string) => inside(dir, src)),
  );
  if (candidates.length !== 1) return unavailable();
  const { id, roots, visible, classpath, unavailable: bad } = candidates[0];
  if (
    bad ||
    !clean(id) ||
    !strings(visible) ||
    !visible.length ||
    !strings(classpath) ||
    !classpath.length ||
    !visible.every((p) => inside(root, p) && !p.includes(path.delimiter)) ||
    !roots.every((p: string) => visible.includes(p)) ||
    !classpath.every((p) => !p.includes(path.delimiter)) ||
    !classpath.some((p) =>
      /^kotlin-stdlib(-[\w.]+)?\.jar$/.test(path.basename(p)),
    )
  )
    return unavailable();
  const documentVisible = (relative: string) => {
    const p = sourcePath(root, relative);
    return !!p && p.endsWith(".kt") && visible.some((dir) => inside(dir, p));
  };
  return { id, roots: roots as string[], visible, classpath, documentVisible };
}

interface ModelInputs {
  projectDirs: string[];
  inputs: string[];
  sourceDirectories?: string[];
}
function metadata(root: string, m: unknown, init: string): ModelInputs {
  if (!m || typeof m !== "object") return unavailable();
  const v = m as Record<string, unknown>;
  if (
    v.version !== 2 ||
    !strings(v.projectDirs) ||
    !strings(v.inputs) ||
    !strings(v.sourceDirectories) ||
    !v.projectDirs.includes(root)
  )
    return unavailable();
  // The sole out-of-workspace script allowed is Desktop's own pinned init script.
  if (
    !v.projectDirs.every((p) => p === root || inside(root, p)) ||
    !v.inputs.every((p) => p === init || inside(root, p))
  )
    return unavailable();
  return {
    projectDirs: v.projectDirs,
    inputs: v.inputs.filter((p) => p !== init),
    sourceDirectories: v.sourceDirectories.filter((p) => inside(root, p)),
  };
}
// No warm project-tree scan. Gradle tells us which projects, scripts (including
// apply-from), and source roots it used. Only build logic/configuration directories
// are traversed; ordinary src/, assets and other registered roots are not.
export async function kotlinBuildStamp(
  root: string,
  model: ModelInputs = { projectDirs: [root], inputs: [] },
  changedSince?: bigint,
) {
  const h = createHash("sha256");
  let entries = 0;
  const add = (v: unknown) => h.update(JSON.stringify(v));
  async function stamp(file: string, deep: boolean) {
    if (++entries > 20000) unavailable();
    let s;
    try {
      s = await lstat(file, { bigint: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        add([file, null]);
        return;
      }
      throw e;
    }
    if (
      s.isSymbolicLink() ||
      (s.isFile() && changedSince !== undefined && s.ctimeNs >= changedSince)
    )
      unavailable();
    if (s.isDirectory()) {
      if (!deep) {
        add([file, "directory"]);
        return;
      }
      for (const e of (await readdir(file)).sort())
        if (![".gradle", ".git", ".kotlin", "build", "out"].includes(e))
          await stamp(path.join(file, e), true);
    } else if (s.isFile())
      add([file, s.ino.toString(), s.ctimeNs.toString(), s.size.toString()]);
    else unavailable();
  }
  const files = new Set(model.inputs);
  for (const dir of model.projectDirs) {
    for (const name of [
      "settings.gradle",
      "settings.gradle.kts",
      "build.gradle",
      "build.gradle.kts",
      "gradle.properties",
      "gradle.lockfile",
    ])
      files.add(path.join(dir, name));
  }
  for (const file of [...files].sort()) await stamp(file, false);
  for (const file of [...new Set(model.sourceDirectories ?? [])].sort())
    await stamp(file, false);
  for (const file of ["gradle", "buildSrc", "build-logic"])
    await stamp(path.join(root, file), true);
  return h.digest("hex");
}
const checkSignal = (s?: AbortSignal) => s?.throwIfAborted();
function sandbox(root: string, gradle: boolean) {
  const quoted = JSON.stringify(root);
  return (
    "(version 1)(allow default)(deny file-write* (subpath " +
    quoted +
    "))" +
    (gradle
      ? '(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))'
      : "(deny network*)")
  );
}
// Gradle's single-use daemon creates its own process group. Freeze the owned
// launcher first, discover actual descendants by numeric parent PID (never by
// matching names), freeze them before collecting children, then kill bottom-up.
async function stopGradleTree(rootPid: number) {
  const send = (pid: number, sig: NodeJS.Signals) => {
    try {
      process.kill(pid, sig);
      return true;
    } catch {
      return false;
    }
  };
  if (!send(-rootPid, "SIGSTOP")) return;
  const owned = new Set<number>([rootPid]);
  try {
    for (let i = 0; i < 4; i++) {
      const { stdout } = await promisify(execFile)(
        "/bin/ps",
        ["-axo", "pid=,ppid="],
        {
          timeout: 1500,
          maxBuffer: 4 * 1024 * 1024,
          encoding: "utf8",
          env: { PATH: "/usr/bin:/bin" },
        },
      );
      const rows = stdout
        .trim()
        .split("\n")
        .map((s) => s.trim().split(/\s+/).map(Number));
      const before = owned.size,
        queue = [...owned];
      while (queue.length) {
        const pid = queue.shift();
        for (const [child, parent] of rows)
          if (
            parent === pid &&
            child > 1 &&
            !owned.has(child) &&
            send(child, "SIGSTOP")
          ) {
            owned.add(child);
            queue.push(child);
          }
      }
      if (before === owned.size) break;
    }
  } finally {
    for (const pid of [...owned].reverse())
      if (pid !== rootPid) send(pid, "SIGKILL");
    send(-rootPid, "SIGKILL");
  }
}
async function runGradle(
  root: string,
  gradle: string,
  args: string[],
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
) {
  checkSignal(signal);
  await new Promise<void>((resolve, reject) => {
    const child = spawn(
      "/usr/bin/sandbox-exec",
      ["-p", sandbox(root, true), gradle, ...args],
      { cwd: root, env, detached: true, stdio: "ignore" },
    );
    let stopped = false;
    let stopping: Promise<void> | undefined;
    const kill = () => {
      if (stopped) return;
      stopped = true;
      if (child.pid && child.exitCode === null && child.signalCode === null)
        stopping = stopGradleTree(child.pid).catch(() => {});
    };
    const timeout = setTimeout(kill, 150000);
    const done = (ok: boolean) => {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", kill);
      if (ok && !stopped) resolve();
      else
        void Promise.resolve(stopping).then(() =>
          reject(Error("toolchain-unavailable")),
        );
    };
    child.once("error", () => done(false));
    child.once("close", (code) => done(code === 0));
    signal?.addEventListener("abort", kill, { once: true });
    if (signal?.aborted) kill();
  });
}
export interface KotlinSourceInput {
  root: string;
  relativeSource: string;
  assets: string;
  cache: string;
  env: NodeJS.ProcessEnv;
  signal?: AbortSignal;
}
async function physicalDirectory(p: unknown) {
  if (!absolute(p)) return unavailable();
  const resolved = await realpath(p);
  if (!(await stat(resolved)).isDirectory()) return unavailable();
  return resolved;
}
const projectToolError = (
  code: "kotlin-jdk-unavailable" | "kotlin-gradle-unavailable",
) => Object.assign(Error(code), { code });
async function macJavaHome() {
  if (process.platform !== "darwin") return unavailable();
  const { stdout } = await promisify(execFile)(
    "/usr/libexec/java_home",
    ["-F", "-v", "17+"],
    { timeout: 3000, maxBuffer: 8192, env: { PATH: "/usr/bin:/bin" } },
  );
  return stdout.trim();
}
export async function preparedJavaHome(
  env: NodeJS.ProcessEnv,
  locate = macJavaHome,
) {
  try {
    const jdk = await physicalDirectory(env.JAVA_HOME ?? (await locate()));
    await Promise.all(
      ["java", "javac"].map((name) =>
        access(path.join(jdk, "bin", name), constants.X_OK),
      ),
    );
    const release = await readFile(path.join(jdk, "release"), "utf8");
    if (!(Number(/^JAVA_VERSION="(\d+)/m.exec(release)?.[1]) >= 17))
      return unavailable();
    return jdk;
  } catch {
    throw projectToolError("kotlin-jdk-unavailable");
  }
}
const userGradleHome = (env: NodeJS.ProcessEnv) =>
  env.GRADLE_USER_HOME ?? path.join(homedir(), ".gradle");
export async function preparedGradleHome(root: string, env: NodeJS.ProcessEnv) {
  try {
    if (env.GRADLE_HOME !== undefined) {
      const dir = await physicalDirectory(env.GRADLE_HOME);
      await access(path.join(dir, "bin/gradle"), constants.X_OK);
      return dir;
    }
    const file = path.join(root, "gradle/wrapper/gradle-wrapper.properties");
    if ((await realpath(file)) !== file || (await lstat(file)).size > 16384)
      return unavailable();
    const props = new Map<string, string>();
    for (const raw of (await readFile(file, "utf8")).split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || /^[!#]/.test(line)) continue;
      // Strict subset of wrapper properties: never interpret continuations, custom
      // escapes, path expressions, credentials or environment variables as commands.
      const item = /^([a-zA-Z_][a-zA-Z0-9_]*)\s*=\s*(.*)$/.exec(line);
      if (!item || props.has(item[1]) || item[2].endsWith("\\"))
        return unavailable();
      props.set(item[1], item[2]);
    }
    for (const [k, v] of [
      ["distributionBase", "GRADLE_USER_HOME"],
      ["zipStoreBase", "GRADLE_USER_HOME"],
      ["distributionPath", "wrapper/dists"],
      ["zipStorePath", "wrapper/dists"],
    ])
      if ((props.get(k) ?? v) !== v) return unavailable();
    const url = (props.get("distributionUrl") ?? "").replace(
      /^https\\:/,
      "https:",
    );
    const match =
      /^https:\/\/(?:services|downloads)\.gradle\.org\/distributions\/(gradle-(\d+(?:\.\d+){1,2}(?:-(?:rc|milestone)-\d+)?)-(?:all|bin))\.zip$/.exec(
        url,
      );
    if (!match) return unavailable();
    // Gradle PathAssembler uses unsigned MD5→base36 for its URL cache key.
    // This is a directory identifier, NOT a cryptographic integrity check.
    const urlKey = BigInt(
      "0x" + createHash("md5").update(url).digest("hex"),
    ).toString(36);
    const gh = await physicalDirectory(userGradleHome(env));
    const slot = path.join(gh, "wrapper/dists", match[1], urlKey);
    const marker = path.join(slot, match[1] + ".zip.ok");
    const dir = path.join(slot, "gradle-" + match[2]);
    if (
      (await realpath(dir)) !== dir ||
      (await realpath(marker)) !== marker ||
      !(await lstat(marker)).isFile()
    )
      return unavailable();
    const launcher = path.join(
      dir,
      "lib",
      "gradle-launcher-" + match[2] + ".jar",
    );
    if (
      (await realpath(launcher)) !== launcher ||
      !(await lstat(launcher)).isFile()
    )
      return unavailable();
    const executable = path.join(dir, "bin/gradle");
    if (
      (await realpath(executable)) !== executable ||
      !(await lstat(executable)).isFile()
    )
      return unavailable();
    await access(executable, constants.X_OK);
    return dir;
  } catch {
    throw projectToolError("kotlin-gradle-unavailable");
  }
}
async function boundedJSON(file: string) {
  const info = await lstat(file);
  if (!info.isFile() || info.size > 8 * 1024 * 1024 || info.nlink !== 1)
    unavailable();
  return JSON.parse(await readFile(file, "utf8")) as unknown;
}
export async function resolveKotlinSource({
  root,
  relativeSource,
  assets,
  cache,
  env,
  signal,
}: KotlinSourceInput) {
  checkSignal(signal);
  root = await physicalDirectory(root);
  assets = await physicalDirectory(assets);
  if (!absolute(cache) || cache === root || inside(root, cache))
    return unavailable();
  await mkdir(cache, { recursive: true, mode: 0o700 });
  cache = await physicalDirectory(cache);
  if (cache === root || inside(root, cache)) return unavailable();
  const source = sourcePath(root, relativeSource);
  if (!source || !source.endsWith(".kt") || (await realpath(source)) !== source)
    return unavailable();
  const info = await lstat(source);
  if (!info.isFile() || info.nlink !== 1) return unavailable();
  const [javaHome, gradleHome] = await Promise.all([
    preparedJavaHome(env),
    preparedGradleHome(root, env),
  ]);
  const seed = await physicalDirectory(
    env.GRADLE_RO_DEP_CACHE ?? path.join(userGradleHome(env), "caches"),
  );
  await physicalDirectory(path.join(seed, "modules-2"));
  const gradle = path.join(gradleHome, "bin/gradle"),
    init = path.join(assets, "model.init.gradle");
  await access(
    path.join(assets, "config/kotlin-language-server/classpath"),
    constants.X_OK,
  );
  const home = path.join(cache, "kotlin-home"),
    tmp = path.join(home, "tmp");
  await mkdir(tmp, { recursive: true, mode: 0o700 });
  const environment: Record<string, string> = {
    HOME: home,
    CFFIXED_USER_HOME: home,
    TMPDIR: tmp,
    PATH: "/usr/bin:/bin",
    JAVA_HOME: javaHome,
    // Launcher parses options using xargs; avoid any interpretation of shell metacharacters.
    JAVA_OPTS: javaUserHome(home),
    XDG_CONFIG_HOME: path.join(assets, "config"),
    XDG_CACHE_HOME: path.join(home, "cache"),
  };
  const base = hash(
    JSON.stringify([
      root,
      assets,
      javaHome,
      gradleHome,
      seed,
      await readFile(init, "utf8"),
    ]),
  );
  const modelFile = path.join(home, "model-" + base + ".json");
  let model: Record<string, unknown> | undefined,
    signature = "";
  try {
    const stored = (await boundedJSON(modelFile)) as {
      stamp: string;
      model: Record<string, unknown>;
    };
    const observed = await kotlinBuildStamp(
      root,
      metadata(root, stored.model, init),
    );
    if (observed === stored.stamp) {
      model = stored.model;
      signature = hash(base + observed);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
  }
  if (!model) {
    const output = path.join(home, "model-" + randomUUID() + ".tmp");
    const before = await kotlinBuildStamp(root);
    const startedAt = BigInt(Date.now() + 1) * 1_000_000n;
    try {
      await runGradle(
        root,
        gradle,
        [
          "--offline",
          "--no-daemon",
          "--no-problems-report",
          "--max-workers=2",
          "--no-configuration-cache",
          "--no-build-cache",
          "--console=plain",
          "--project-cache-dir",
          path.join(home, "project-cache"),
          "-I",
          init,
          ":gogaNavigationModel",
        ],
        {
          ...environment,
          GRADLE_USER_HOME: path.join(home, "gradle"),
          GRADLE_RO_DEP_CACHE: seed,
          GRADLE_OPTS: "-Djava.net.preferIPv4Stack=true " + javaUserHome(home),
          GOGA_KOTLIN_MODEL_OUTPUT: output,
        },
        signal,
      );
      checkSignal(signal);
      model = (await boundedJSON(output)) as Record<string, unknown>;
      const observed = await kotlinBuildStamp(
        root,
        metadata(root, model, init),
        startedAt,
      );
      if (before !== (await kotlinBuildStamp(root))) return unavailable();
      signature = hash(base + observed);
      await writeFile(output, JSON.stringify({ stamp: observed, model }), {
        mode: 0o600,
      });
      await rename(output, modelFile);
    } finally {
      await rm(output, { force: true });
    }
  }
  const result = selectKotlinSource(root, relativeSource, model.rows);
  // Even if a directory was swapped for a link after Gradle evaluated it,
  // never publish an allow-list pointing outside the working copy.
  await Promise.all(
    result.visible.map(async (p) => {
      if ((await physicalDirectory(p)) !== p) unavailable();
    }),
  );
  const key = hash(
    JSON.stringify([signature, result.id, result.visible, result.classpath]),
  );
  const artifacts = path.join(home, key);
  await mkdir(artifacts, { recursive: true, mode: 0o700 });
  environment.GOGA_KOTLIN_SOURCE_ROOTS_FILE = path.join(
    artifacts,
    "source-roots",
  );
  environment.GOGA_KOTLIN_CLASSPATH_FILE = path.join(artifacts, "classpath");
  // Atomic replacement matters when two requests inspect a warm source set.
  const put = async (file: string, data: string) => {
    const next = file + "." + randomUUID();
    await writeFile(next, data, { mode: 0o600 });
    await rename(next, file);
  };
  await Promise.all([
    put(
      environment.GOGA_KOTLIN_SOURCE_ROOTS_FILE,
      result.visible.join("\n") + "\n",
    ),
    put(
      environment.GOGA_KOTLIN_CLASSPATH_FILE,
      result.classpath.join(path.delimiter),
    ),
  ]);
  checkSignal(signal);
  return {
    key,
    javaHome,
    sandboxProfile: sandbox(root, false),
    environment,
    documentVisible: result.documentVisible,
  };
}
function javaUserHome(home: string) {
  if (!clean(home) || /["\\`$]/.test(home)) return unavailable();
  return '"-Duser.home=' + home + '"';
}
