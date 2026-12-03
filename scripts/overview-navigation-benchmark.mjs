// Opt-in native macOS qualification; Node 24. No GUI, user projects, package downloads or publication.
// Usage: node scripts/overview-navigation-benchmark.mjs ABSOLUTE_ASSET_ROOT ABSOLUTE_GOGA [30] [python,javascript,golang,swift,kotlin]
// A Kotlin run additionally uses JAVA_HOME, GRADLE_HOME and a pre-provisioned read-only GRADLE_RO_DEP_CACHE.
// NAV_BENCH_KOTLIN_EDITS_ONLY=1 measures repeated unsaved edits (pass 30 kotlin).
// NAV_BENCH_QUALIFY_ONLY=1 runs the real two-owner fixture checks without churn. NAV_BENCH_PATH sets the
// project's tool PATH. Each run gets a new private HOME; the only durable output is its printed RESULT.json.
// Runtimes are IP-isolated as a group or individually when a backend already uses its own OS policy.
import { channel, tracingChannel } from "node:diagnostics_channel";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { cpus, release, tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { fixtures } from "./navigation/fixtures.mjs";

const script = fileURLToPath(import.meta.url),
  repo = path.dirname(path.dirname(script));
const denyIP =
  "(version 1)(allow default)(deny network-outbound (remote ip))(deny network-inbound (local ip))";
const primaryEntries = [
  "javascript/typescript-language-server/lib/cli.mjs",
  "python/pyright/langserver.index.js",
  "golang/gopls",
  "swift/bin/sourcekit-lsp",
  "kotlin/server/bin/kotlin-language-server",
];
export function runtimeKind(assets, args) {
  if (primaryEntries.some((entry) => args.includes(path.join(assets, entry))))
    return "primary";
  if (
    args.includes("--offline") &&
    args.some((arg) => path.basename(String(arg)) === "gradle")
  )
    return "model";
  return null;
}
// No faked service, transport or protocol results. Add a real OS policy to native child launches.
// Kotlin already supplies its own stricter server/Gradle profiles (macOS cannot nest them).
function guardPrimaryProcesses(assets) {
  const child = createRequire(import.meta.url)("node:child_process"),
    native = child.spawn;
  child.spawn = function (file, args, ...rest) {
    if (
      file !== "/usr/bin/sandbox-exec" &&
      Array.isArray(args) &&
      runtimeKind(assets, [file, ...args]) === "primary"
    )
      return native(
        "/usr/bin/sandbox-exec",
        ["-p", denyIP, file, ...args],
        ...rest,
      );
    return native(file, args, ...rest);
  };
  return () => {
    child.spawn = native;
  };
}
export function distribution(values) {
  if (!values.length) return null;
  const sorted = values.toSorted((a, b) => a - b),
    q = (p) => sorted[Math.ceil(sorted.length * p) - 1];
  return { n: sorted.length, p50: q(0.5), p95: q(0.95) };
}
// Model exactly the renderer snapshots: the target starts closed, is opened already
// edited, gets new unsaved revisions, and finally disappears after discard.
export function editSteps(count) {
  return [
    { kind: "disk", offset: 0, version: 0 },
    ...Array.from({ length: count }, (_, i) => ({
      kind: i ? "didChange" : "didOpen",
      offset: 2 + (i % 2),
      version: i + 2,
    })),
    { kind: "didClose", offset: 0, version: 0 },
  ];
}
export function verifyTarget(result, file, line, character) {
  return (
    result?.kind === "found" &&
    result.targets.length === 1 &&
    result.targets[0].path === file &&
    result.targets[0].start.line === line &&
    result.targets[0].start.character === character
  );
}
const exec = (file, args, opts = {}) =>
  execFileSync(file, args, {
    encoding: "utf8",
    timeout: 120000,
    ...opts,
  }).trim();
const kb = (dir) => Number(exec("/usr/bin/du", ["-sk", dir]).split(/\s+/)[0]);
const ms = (t) => Math.round((performance.now() - t) * 10) / 10;
async function materialize(root, f, index) {
  const files = { ...f.files },
    target = f.queries.at(-1)[2];
  files[target] = "\n".repeat(index * 2) + files[target];
  for (const [name, text] of Object.entries({
    ...files,
    ".goga/config.yml": "language: " + f.language + "\n",
  })) {
    const dest = path.join(root, name);
    await mkdir(path.dirname(dest), { recursive: true });
    // Don't stale a SwiftPM index prepared immediately before the offline run.
    if ((await readFile(dest, "utf8").catch(() => null)) !== text)
      await writeFile(dest, text);
  }
  return files;
}
async function outer([
  assets,
  goga,
  count = "30",
  only = "python,javascript,golang,swift,kotlin",
]) {
  if (
    process.platform !== "darwin" ||
    !process.version.startsWith("v24.") ||
    !path.isAbsolute(assets || "") ||
    !path.isAbsolute(goga || "") ||
    !/^([1-9]|[1-9][0-9])$/.test(count)
  )
    throw Error(
      "Usage (native macOS, Node 24): node scripts/overview-navigation-benchmark.mjs ABSOLUTE_STAGED_ASSETS ABSOLUTE_GOGA [switches=30] [comma-separated languages]",
    );
  const box = await realpath(
    await mkdtemp(path.join(tmpdir(), "overview-nav-benchmark-")),
  );
  const work = path.join(box, "scratch");
  await mkdir(work);
  console.log("Evidence:", path.join(box, "RESULT.json"));
  try {
    const { build } = await import("esbuild");
    await build({
      stdin: {
        contents: `export { bundledNavigationLaunch } from "./src/host/navigation/assets"; export { HostService } from "./src/host/service";export { DesktopStateStore } from "./src/host/desktop-state"; export {CloneStore,managedCloneLocation} from "./src/host/clone-store";`,
        resolveDir: repo,
      },
      bundle: true,
      platform: "node",
      format: "cjs",
      external: ["electron", "node-pty"],
      outfile: path.join(work, "host.cjs"),
      logLevel: "silent",
    });
    exec("/usr/bin/xcrun", [
      "clang",
      "-O2",
      path.join(repo, "scripts/overview-navigation-benchmark.c"),
      "-o",
      path.join(work, "sample"),
    ]);
    const home = path.join(work, "home"),
      tmp = path.join(work, "tmp");
    await mkdir(home);
    await mkdir(tmp);
    const env = {
      PATH:
        process.env.NAV_BENCH_PATH ||
        "/opt/homebrew/opt/go/bin:/usr/local/go/bin:/usr/bin:/bin:/usr/sbin:/sbin",
      PYTHONDONTWRITEBYTECODE: "1",
      HOME: home,
      CFFIXED_USER_HOME: home,
      TMPDIR: tmp,
      LANG: "en_US.UTF-8",
      ELECTRON_RUN_AS_NODE: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_TERMINAL_PROMPT: "0",
      GOTELEMETRY: "off",
      GOPROXY: "off",
      GOSUMDB: "off",
      GOTOOLCHAIN: "local",
    };
    const cache = path.join(work, "cache");
    await mkdir(cache);
    Object.assign(env, {
      XDG_CACHE_HOME: cache,
      GOCACHE: path.join(cache, "gobuild"),
      GOMODCACHE: path.join(cache, "gomod"),
      GOPATH: path.join(cache, "gopath"),
      CLANG_MODULE_CACHE_PATH: path.join(cache, "clang"),
      SWIFTPM_MODULECACHE_OVERRIDE: path.join(cache, "swift"),
    });
    if (
      only.split(",").includes("kotlin") &&
      process.env.GRADLE_HOME &&
      process.env.JAVA_HOME &&
      process.env.GRADLE_RO_DEP_CACHE
    ) {
      for (const name of ["GRADLE_HOME", "JAVA_HOME", "GRADLE_RO_DEP_CACHE"]) {
        if (!path.isAbsolute(process.env[name]))
          throw Error("Kotlin benchmark requires absolute tool/cache paths");
        env[name] = process.env[name];
      }
      env.GRADLE_USER_HOME = path.join(cache, "gradle");
      await mkdir(env.GRADLE_USER_HOME);
      env.NAV_BENCH_PER_SERVER = "1";
    }
    for (const key of ["NAV_BENCH_QUALIFY_ONLY", "NAV_BENCH_KOTLIN_EDITS_ONLY"])
      if (process.env[key] === "1") env[key] = "1";
    if (only.split(",").includes("swift")) {
      // SwiftPM applies its own manifest sandbox; prepare dependency-free fixtures before
      // imposing the *additional* offline sandbox on the host and its descendants.
      const f = fixtures.find((f) => f.prepareSwift);
      for (let i = 0; i < 2; i++) {
        const root = path.join(work, "swift-" + i);
        await materialize(root, f, i);
        try {
          exec("/usr/bin/xcrun", ["swift", "build", "--enable-index-store"], {
            cwd: root,
            env,
          });
        } catch {
          await writeFile(path.join(root, ".preparation-failed"), "1");
        }
      }
      env.SOURCEKIT_TOOLCHAIN_PATH = path.dirname(
        path.dirname(path.dirname(exec("/usr/bin/xcrun", ["--find", "swift"]))),
      );
    }
    if (only.split(",").includes("swift")) {
      exec(process.execPath, [script, "--prepare-swift", work, assets], {
        env,
      });
    }
    const workerArgs = [script, "--worker", box, assets, goga, count, only];
    const r =
      env.NAV_BENCH_PER_SERVER === "1"
        ? spawnSync(process.execPath, workerArgs, { env, stdio: "inherit" })
        : spawnSync(
            "/usr/bin/sandbox-exec",
            ["-p", denyIP, process.execPath, ...workerArgs],
            { env, stdio: "inherit" },
          );
    if (r.status !== 0)
      throw Error(
        "Benchmark incomplete: " + (r.error?.message ?? r.signal ?? r.status),
      );
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
async function worker([box, assets, goga, switchCount, only]) {
  const switches = Number(switchCount),
    work = path.join(box, "scratch"),
    home = process.env.HOME;
  const restoreSpawn =
    process.env.NAV_BENCH_PER_SERVER === "1"
      ? guardPrimaryProcesses(assets)
      : () => {};
  const { HostService, DesktopStateStore, CloneStore, managedCloneLocation } =
    createRequire(import.meta.url)(path.join(work, "host.cjs"));
  const state = new DesktopStateStore(home, path.join(work, "data")),
    registry = new CloneStore(home);
  const host = new HostService({
    home,
    dataDir: path.join(work, "data"),
    goga,
    navigationResources: assets,
    shellPath: async () => process.env.PATH,
  });
  const report = {
    architecture: process.arch,
    cpu: cpus()[0].model,
    os: release(),
    node: process.version,
    index:
      "Explicit SwiftPM build and local LSP manifest prewarm before IP deny. No definition query in fixture preparation. Others server-built on first open.",
    processNetwork:
      process.env.NAV_BENCH_PER_SERVER === "1"
        ? "Per-server OS IP deny for JS/Go/Python/Swift. Production Kotlin Gradle allows loopback only and uses --offline + read-only dependency cache; Kotlin server uses production profile. Goga config runs in synthetic HOME."
        : "Host and descendants under IP deny",
    switches,
    registered: [],
    qualification: [],
    scenarios: [],
    cold: [],
    note: "Host-only, staged executables, real config CLI. Not GUI or packaged acceptance. Cache includes isolated configured cache, HOME cache directories and TMPDIR. Physical footprint is a simultaneous group-and-descendant sum sampled every 200 ms; high water is a lower bound. Kqueue count is not the number of watched paths. Idle CPU is the group CPU delta over a recorded 1-second quiet interval.",
  };
  if (only.split(",").includes("kotlin")) {
    const jar = path.join(assets, "kotlin/server/lib/server-1.3.13.jar");
    report.kotlinServerSHA256 = await readFile(jar).then(
      (bytes) => createHash("sha256").update(bytes).digest("hex"),
      () => null,
    );
  }
  const persist = () =>
    writeFile(
      path.join(box, "RESULT.json"),
      JSON.stringify(report, null, 2) + "\n",
    );
  let phase = "",
    groups = new Set(),
    active = new Set(),
    launches = [],
    configs = [],
    samples = [],
    maxActive = 0;
  const models = new Set(),
    modelCommands = [];
  const tr = tracingChannel("child_process.spawn");
  const obs = {
    start: ({ options, process: child }) => {
      const args = options.args || [],
        kind = runtimeKind(assets, args),
        isLsp = kind === "primary";
      const isConfig =
        options.file === goga &&
        args.includes("config") &&
        args.includes("language");
      if (kind === "model") {
        const at = performance.now(),
          record = { phase };
        modelCommands.push(record);
        child.once("spawn", () => models.add(child.pid));
        child.once("close", () => {
          models.delete(child.pid);
          record.ms = ms(at);
        });
        return;
      }
      if (!isLsp && !isConfig) return;
      const at = performance.now(),
        cwd = path.relative(work, options.cwd ?? work),
        record = { phase, cwd };
      if (isConfig) {
        configs.push(record);
        child.once("close", () => (record.ms = ms(at)));
        return;
      }
      launches.push(record);
      child.once("spawn", () => {
        record.pid = child.pid;
        active.add(child.pid);
        groups.add(child.pid);
        maxActive = Math.max(maxActive, active.size);
      });
      child.once("exit", () => active.delete(child.pid));
    },
  };
  const roots = new Map(),
    rootTimes = new Map(),
    rootEvents = [];
  const protocol = channel("goga.overviewNavigation.root"),
    onRoot = ({ event, uri, pid }) => {
      if (event === "retired") {
        roots.delete(pid);
        rootTimes.delete(pid);
        return;
      }
      if (event === "initialize") {
        roots.set(pid, uri);
        rootTimes.set(pid, performance.now());
      }
      rootEvents.push({
        event,
        phase,
        root: path.relative(work, fileURLToPath(uri)),
        count: roots.size,
        ...(event === "ready" ? { initializeMs: ms(rootTimes.get(pid)) } : {}),
      });
    };
  protocol.subscribe(onRoot);
  tr.subscribe(obs);
  const seenBirths = new Map();
  const cacheSize = (dir) =>
    [
      dir,
      path.join(home, "Library/Caches"),
      path.join(home, ".cache"),
      process.env.TMPDIR,
    ]
      .filter(existsSync)
      .reduce((sum, p) => sum + kb(p), 0);
  const observedSurvivors = () => {
    if (!seenBirths.size) return [];
    const text = exec(
      path.join(work, "sample"),
      Array.from(seenBirths.keys(), (pid) => "p" + pid),
    );
    return text
      .split("\n")
      .filter(Boolean)
      .map((line) => line.split(" ").map(Number))
      .filter((r) => seenBirths.get(r[1]) === r[6])
      .map((r) => r[1]);
  };
  function sample() {
    const rows =
      active.size || models.size
        ? exec(path.join(work, "sample"), [
            ...Array.from(active, String),
            ...Array.from(models, (pid) => "t" + pid),
          ])
            .split("\n")
            .filter(Boolean)
            .map((row) => row.split(" ").map(Number))
        : [];
    for (const row of rows) seenBirths.set(row[1], row[6]);
    const sum = (i) => rows.reduce((a, r) => a + r[i], 0);
    return {
      time: performance.now(),
      processes: rows.length,
      footprint: sum(2),
      cpuNs: sum(3),
      fds: sum(4),
      kqueues: sum(5),
      pids: rows.map((r) => r[1]).sort((a, b) => a - b),
    };
  }
  function liveRetired() {
    return [...groups].filter(
      (id) =>
        !active.has(id) &&
        (() => {
          try {
            process.kill(-id, 0);
            return true;
          } catch (e) {
            if (e.code === "ESRCH") return false;
            throw e;
          }
        })(),
    );
  }
  // Keep the exact same SwiftPM manifest environment throughout the run. Measure deltas per phase.
  const cacheDirectory = process.env.XDG_CACHE_HOME;
  const langId = (k) => (k === "golang" ? "go" : k);
  const owners = new Map();
  async function createFixture(f, index) {
    const id = f.language + "-" + index,
      root = path.join(work, id),
      files = await materialize(root, f, index);
    const [line, token, target, targetLine, targetWord] = f.queries.at(-1),
      shift = index * 2;
    exec("/usr/bin/git", ["init", "-q", "-b", "main", root]);
    if (
      f.prepareSwift &&
      (await readFile(path.join(root, ".preparation-failed")).then(
        () => true,
        () => false,
      ))
    )
      throw Error("swift-index-preparation-failed");
    await state.addProject({ id, name: id, path: root });
    return {
      id,
      root,
      lang: f.language,
      source: f.source,
      point: {
        line,
        character: files[f.source].split("\n")[line].indexOf(token) + 1,
      },
      target,
      line: targetLine + shift,
      char: files[target].split("\n")[targetLine + shift].indexOf(targetWord),
      checks: f.queries.slice(0, -1).map(([line, token, p, n, word]) => {
        const targetLine = n + (p === target ? shift : 0);
        return {
          point: {
            line,
            character: files[f.source].split("\n")[line].indexOf(token) + 1,
          },
          target: p,
          line: targetLine,
          char: files[p].split("\n")[targetLine].indexOf(word),
        };
      }),
      doc: {
        path: f.source,
        languageId: langId(f.language),
        version: 1,
        text: files[f.source],
      },
      fixture: f.name,
      files: Object.keys(files).length,
      bytes: Object.values(files).reduce((a, s) => a + Buffer.byteLength(s), 0),
    };
  }
  let current;
  async function query(o, same = false) {
    const lease = same ? current : randomUUID();
    current = lease;
    const t = performance.now(),
      start = same ? null : await host.startOverviewNavigation(o.id, lease),
      startMs = same ? 0 : ms(t);
    if (start && start.kind !== "ready")
      throw Error(start.kind + ":" + start.reason);
    const a = performance.now(),
      result = await host.overviewDefinition(
        o.id,
        lease,
        [o.doc],
        o.source,
        o.point,
      );
    if (!verifyTarget(result, o.target, o.line, o.char))
      throw Error("wrong target: " + JSON.stringify(result));
    return {
      language: o.lang,
      owner: o.id,
      readyMs: startMs,
      definitionMs: ms(a),
      totalMs: ms(t),
    };
  }
  const qualified = [];
  try {
    for (const language of only.split(",")) {
      const f = fixtures.find((f) => f.language === language);
      if (!f) throw Error("Unknown fixture " + language);
      const before = {
        cfg: configs.length,
        models: modelCommands.length,
        primary: launches.length,
      };
      try {
        const copies = [await createFixture(f, 0), await createFixture(f, 1)];
        owners.set(language, copies);
        for (const o of copies) {
          await query(o);
          for (const where of o.checks) await query({ ...o, ...where }, true);
        }
        qualified.push(language);
        report.qualification.push({
          language,
          fixture: f.name,
          queriesPerRoot: f.queries.length,
          files: copies[0].files,
          bytes: copies[0].bytes,
          correct: true,
        });
      } catch (e) {
        report.qualification.push({
          language,
          correct: false,
          reason: String(e.message).slice(0, 500),
        });
      }
      await host.stopOverviewNavigation();
      Object.assign(report.qualification.at(-1), {
        modelRuns: modelCommands.length - before.models,
        modelMs: modelCommands.slice(before.models).map((x) => x.ms),
        starts: launches.length - before.primary,
        configReads: configs.length - before.cfg,
      });
      await persist();
    }
    if (!qualified.length)
      throw Error("No correct cross-file backend: see RESULT");
    if (process.env.NAV_BENCH_QUALIFY_ONLY === "1") {
      report.probeOnly = true;
      return;
    }
    if (process.env.NAV_BENCH_KOTLIN_EDITS_ONLY === "1") {
      if (!qualified.includes("kotlin")) throw Error("Kotlin did not qualify");
      // Each row requires both overloads, with a range that selects the whole identifier.
      // No edits are written to disk. They exercise the public HostService snapshot path.
      const o = owners.get("kotlin")[0],
        f = fixtures.find((f) => f.name === o.fixture);
      const disk = await readFile(path.join(o.root, o.target), "utf8");
      const rows = [],
        marks = [],
        snapshots = [];
      const c0 = configs.length,
        m0 = modelCommands.length,
        p0 = launches.length;
      const lease = randomUUID(),
        cache0 = cacheSize(cacheDirectory);
      report.edits = { count: switches, rows, marks };
      phase = "kotlin-hidden-edits";
      const timer = setInterval(() => snapshots.push(sample()), 200);
      try {
        const start = await host.startOverviewNavigation(o.id, lease);
        if (start.kind !== "ready") throw Error(start.kind);
        for (const step of editSteps(switches)) {
          const docs = [
            o.doc,
            ...(step.version
              ? [
                  {
                    languageId: "kotlin",
                    path: o.target,
                    version: step.version,
                    text: "\n".repeat(step.offset) + disk,
                  },
                ]
              : []),
          ];
          for (const [n, q] of [...f.queries, f.queries[0]].entries()) {
            const [line, name, target, targetLine, word] = q;
            const point = {
              line,
              character: o.doc.text.split("\n")[line].indexOf(name) + 1,
            };
            const at = performance.now();
            const result = await host.overviewDefinition(
              o.id,
              lease,
              docs,
              o.source,
              point,
            );
            const elapsedMs = ms(at);
            const l = targetLine + step.offset,
              col = disk.split("\n")[targetLine].indexOf(word);
            const ok =
              verifyTarget(result, target, l, col) &&
              result.targets[0].end.line === l &&
              result.targets[0].end.character === col + word.length;
            rows.push({
              ...step,
              n,
              elapsedMs,
              ok,
              start: result.targets?.[0]?.start,
              end: result.targets?.[0]?.end,
            });
            if (!ok) throw Error("Kotlin hidden draft: unexpected exact range");
          }
          const s = sample();
          snapshots.push(s);
          marks.push({
            kind: step.kind,
            version: step.version,
            footprint: s.footprint,
            fds: s.fds,
            kqueues: s.kqueues,
          });
        }
        const idleStart = sample();
        await sleep(1000);
        const idleEnd = sample();
        report.edits = {
          count: switches,
          rows,
          marks,
          starts: launches.length - p0,
          configReads: configs.length - c0,
          modelRuns: modelCommands.length - m0,
          peakSampledFootprint: Math.max(...snapshots.map((s) => s.footprint)),
          peakFDs: Math.max(...snapshots.map((s) => s.fds)),
          firstAfterEditMs: distribution(
            rows.filter((r) => r.version && r.n === 0).map((r) => r.elapsedMs),
          ),
          unchangedWarmMs: distribution(
            rows
              .filter((r) => r.version && r.n === f.queries.length)
              .map((r) => r.elapsedMs),
          ),
          idleCpuPercent:
            idleStart.pids.join() === idleEnd.pids.join()
              ? (100 * (idleEnd.cpuNs - idleStart.cpuNs)) /
                ((idleEnd.time - idleStart.time) * 1e6)
              : null,
          attachedCacheDeltaKiB: cacheSize(cacheDirectory) - cache0,
        };
      } catch (error) {
        report.edits.failure = String(error.message).slice(0, 250);
        throw error;
      } finally {
        clearInterval(timer);
        await host.stopOverviewNavigation();
        report.retainedGroups = liveRetired();
        report.retainedObservedProcesses = observedSurvivors();
      }
      report.edits.cacheAfterReleaseDeltaKiB =
        cacheSize(cacheDirectory) - cache0;
      if (
        report.edits.starts !== 1 ||
        report.edits.modelRuns !== 1 ||
        report.retainedGroups.length ||
        report.retainedObservedProcesses.length
      )
        throw Error("Kotlin edits: ownership changed or processes retained");
      report.complete = true;
      return;
    }
    const baseline = owners.get(qualified[0])[0];
    phase = "registry";
    const project = { id: baseline.id, path: baseline.root };
    let registered = 0;
    for (const n of [1, 100]) {
      for (; registered < n; registered++) {
        const identity = {
          year: "2026",
          projectId: project.id,
          topic: "sample-" + registered,
          branch: "topic-" + registered,
        };
        const common = path.join(project.path, ".git"),
          loc = managedCloneLocation(home, project, common, identity);
        const row = {
          ...identity,
          ...loc,
          revision: randomUUID(),
          storageKind: "clone",
          sourceCommonDir: common,
          gitCommonDir: path.join(loc.path, ".git"),
          projectPath: project.path,
          ownership: "managed",
          state: "ready",
        };
        await registry.reserve(row);
        exec("/usr/bin/git", ["init", "-q", "-b", row.branch, row.path]);
        await registry.claimGit(row);
        const git = (...args) =>
          exec("/usr/bin/git", ["-C", row.path, ...args]);
        await mkdir(path.join(row.path, ".goga"));
        await writeFile(
          path.join(row.path, ".goga/config.yml"),
          "language: " + baseline.lang + "\n",
        );
        git("add", ".goga/config.yml");
        git(
          "-c",
          "user.name=Benchmark",
          "-c",
          "user.email=benchmark@example.invalid",
          "-c",
          "commit.gpgsign=false",
          "commit",
          "-qm",
          "Synthetic fixture",
        );
        git("remote", "add", "desktop-source", project.path);
        git("remote", "set-url", "--push", "desktop-source", "/dev/null");
      }
      const i = launches.length,
        j = configs.length;
      const listed = await host.listTopicContexts(project.id);
      const board = {
        rows: listed.length,
        active: active.size,
        attachedRoots: roots.size,
        retainedGroups: liveRetired().length,
        readyRows: listed.filter((r) => r.state === "ready").length,
        starts: launches.length - i,
        configReads: configs.length - j,
      };
      await query(baseline);
      const code = {
        starts: launches.length - i,
        configReads: configs.length - j,
        active: active.size,
        roots: [...roots.values()].map((uri) =>
          path.relative(work, fileURLToPath(uri)),
        ),
      };
      if (
        board.active ||
        board.attachedRoots ||
        board.retainedGroups ||
        board.starts ||
        board.configReads ||
        board.rows !== n ||
        board.readyRows !== n ||
        code.starts !== 1 ||
        code.configReads !== 1 ||
        code.active !== 1 ||
        code.roots.length !== 1
      )
        throw Error("Registration isolation failed");
      report.registered.push({ count: n, board, code });
      await host.stopOverviewNavigation();
      await persist();
    }
    for (const lang of qualified) {
      const cache = cacheDirectory,
        before = cacheSize(cache),
        times = [],
        warm = [],
        activeCache = [];
      phase = "cold-" + lang;
      const c0 = configs.length;
      for (let i = 0; i < 5; i++) {
        const o = owners.get(lang)[i % 2];
        times.push(await query(o));
        warm.push((await query(o, true)).totalMs);
        activeCache.push(cacheSize(cache) - before);
        sample();
        await host.stopOverviewNavigation();
        if (liveRetired().length || observedSurvivors().length)
          throw Error("Process survived cold restart");
      }
      report.cold.push({
        language: lang,
        description:
          "Fresh server; not OS-cold; initialized indexes/caches may persist",
        totalMs: distribution(times.map((r) => r.totalMs)),
        configMs: distribution(
          configs
            .slice(c0)
            .map((r) => r.ms)
            .filter(Number.isFinite),
        ),
        initializeMs: distribution(
          rootEvents
            .filter((e) => e.phase === phase && e.event === "ready")
            .map((e) => e.initializeMs),
        ),
        definitionMs: distribution(times.map((r) => r.definitionMs)),
        warmMs: distribution(warm),
        peakAttachedCacheDeltaKiB: Math.max(...activeCache),
        cacheDeltaKiB: cacheSize(cache) - before,
      });
      await persist();
    }
    for (const kind of ["stable", "same-language", "mixed"]) {
      const cache = cacheDirectory;
      phase = kind;
      const before = cacheSize(cache),
        results = [],
        old = groups;
      groups = new Set();
      active.clear();
      samples = [];
      maxActive = 0;
      const interval = setInterval(() => samples.push(sample()), 200);
      const markers = [],
        cfg = configs.length,
        wall = performance.now();
      try {
        for (let i = 0; i <= switches; i++) {
          const lang =
            kind === "mixed" ? qualified[i % qualified.length] : qualified[0];
          const copies = owners.get(lang),
            o =
              copies[
                kind === "stable"
                  ? 0
                  : kind === "mixed"
                    ? Math.floor(i / qualified.length) % 2
                    : i % 2
              ];
          const result = await query(o, kind === "stable" && i > 0);
          const warm = await query(o, true);
          results.push({
            ...result,
            warmMs: warm.totalMs,
            attachedCacheDeltaKiB: cacheSize(cache) - before,
          });
          const snap = sample();
          samples.push(snap);
          if (
            !snap.processes ||
            roots.size !== 1 ||
            active.size !== 1 ||
            liveRetired().length
          )
            throw Error("Unexpected live processes after switching");
          if (i % 5 === 0 || i === switches)
            markers.push({
              i,
              language: lang,
              footprint: snap.footprint,
              fds: snap.fds,
              kqueues: snap.kqueues,
              processes: snap.processes,
              cacheKiB: cacheSize(cache),
            });
        }
        const idleStart = sample();
        await sleep(1000);
        const idleEnd = sample(),
          idleMs = idleEnd.time - idleStart.time;
        report.scenarios.push({
          kind,
          languages: kind === "mixed" ? qualified : [qualified[0]],
          fiveLanguageGate: kind === "mixed" && qualified.length === 5,
          wallMs: ms(wall),
          maxActive,
          modelRequests: modelCommands.filter((r) => r.phase === kind).length,
          modelMs: distribution(
            modelCommands
              .filter((r) => r.phase === kind && Number.isFinite(r.ms))
              .map((r) => r.ms),
          ),
          cacheDeltaKiB: cacheSize(cache) - before,
          markers,
          results,
          peakSampledFootprint: Math.max(...samples.map((s) => s.footprint)),
          peakFDs: Math.max(...samples.map((s) => s.fds)),
          peakAttachedCacheDeltaKiB: Math.max(
            ...results.map((r) => r.attachedCacheDeltaKiB),
          ),
          samples: samples.length,
          idleWindowMs: idleMs,
          idleCpuPercent:
            idleStart.pids.join() === idleEnd.pids.join()
              ? (100 * (idleEnd.cpuNs - idleStart.cpuNs)) / (idleMs * 1e6)
              : null,
          maxRoots: Math.max(
            0,
            ...rootEvents.filter((e) => e.phase === kind).map((e) => e.count),
          ),
          initializeMs: distribution(
            rootEvents
              .filter((e) => e.phase === kind && e.event === "ready")
              .map((e) => e.initializeMs),
          ),
          configMs: distribution(
            configs
              .slice(cfg)
              .map((c) => c.ms)
              .filter(Number.isFinite),
          ),
          readyMs: distribution(results.map((r) => r.readyMs)),
          firstCorrectMs: distribution(results.map((r) => r.totalMs)),
          warmMs: distribution(results.map((r) => r.warmMs)),
          afterSwitchMs:
            kind === "stable"
              ? null
              : distribution(results.slice(1).map((r) => r.totalMs)),
        });
      } finally {
        clearInterval(interval);
        await host.stopOverviewNavigation();
        report.retainedGroups = liveRetired();
        report.retainedObservedProcesses = observedSurvivors();
        for (const g of old) groups.add(g);
      }
      if (
        report.retainedGroups.length ||
        report.retainedObservedProcesses.length
      )
        throw Error("Navigation process retained");
      await persist();
      console.log("Measured", kind);
    }
    report.complete = true;
  } finally {
    await host.dispose();
    restoreSpawn();
    tr.unsubscribe(obs);
    protocol.unsubscribe(onRoot);
    await persist();
  }
}
if (process.argv[1] && path.resolve(process.argv[1]) === script) {
  if (process.argv[2] === "--prepare-swift") {
    const [work, assets] = process.argv.slice(3),
      { bundledNavigationLaunch } = createRequire(import.meta.url)(
        path.join(work, "host.cjs"),
      );
    const { prepareSwiftManifest } = await import("./navigation/qualify.mjs");
    for (let i = 0; i < 2; i++) {
      const root = path.join(work, "swift-" + i);
      try {
        const { command, args, env } = await bundledNavigationLaunch(
          assets,
          root,
          "swift",
          { PATH: process.env.PATH },
        );
        await prepareSwiftManifest(command, args, root, env);
      } catch {
        await writeFile(path.join(root, ".preparation-failed"), "1");
      }
    }
  } else if (process.argv[2] === "--worker")
    await worker(process.argv.slice(3));
  else await outer(process.argv.slice(2));
}
