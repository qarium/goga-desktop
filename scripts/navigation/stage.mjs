// Build-time only. Do not import this file from Desktop host/renderer.
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import {
  chmod,
  copyFile,
  lstat,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  assertDistributable,
  lockDigest,
  navigationLanguages,
  navigationProfile,
  stageRoot,
  treeDigest,
} from "./package.mjs";
const project = fileURLToPath(new URL("../../", import.meta.url));
const readInput = async (name) =>
  JSON.parse(await readFile(new URL(name, import.meta.url), "utf8"));
const exists = async (f) =>
  lstat(f).then(
    () => true,
    (e) => {
      if (e.code === "ENOENT") return false;
      throw e;
    },
  );
const sha256 = (b) => createHash("sha256").update(b).digest("hex");
export function verifyArchive(bytes, integrity) {
  const actual = integrity.startsWith("sha512-")
    ? "sha512-" + createHash("sha512").update(bytes).digest("base64")
    : "sha256:" + sha256(bytes);
  if (actual !== integrity)
    throw Error("Navigation archive integrity check failed");
}
/** Build-only transfer. Respect the builder's normal HTTPS/proxy configuration,
 * bound transient retries, and expose only verified bytes to extraction. */
export async function fetchArchive(
  url,
  archive,
  integrity,
  run = execFileSync,
) {
  const temp = await mkdtemp(path.join(path.dirname(archive), ".download-"));
  try {
    const file = path.join(temp, "input.tgz");
    await run(
      "/usr/bin/curl",
      [
        "--disable",
        "--fail",
        "--silent",
        "--show-error",
        "--location",
        "--proto",
        "=https",
        "--proto-redir",
        "=https",
        "--connect-timeout",
        "15",
        "--max-time",
        "180",
        "--retry",
        "2",
        "--retry-all-errors",
        "--retry-delay",
        "1",
        "--retry-max-time",
        "200",
        "--output",
        file,
        "--",
        url,
      ],
      { stdio: "inherit", timeout: 385000 },
    );
    verifyArchive(await readFile(file), integrity);
    await rename(file, archive);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
async function unpack(input, dir, cache) {
  const integrity = input.integrity ?? "sha256:" + input.sha256;
  const archive = path.join(cache, sha256(integrity) + ".tgz");
  if (!(await exists(archive)))
    await fetchArchive(input.url, archive, integrity);
  else verifyArchive(await readFile(archive), integrity);
  await mkdir(dir, { recursive: true });
  // Only pinned, pre-audited archives. bsdtar rejects absolute and traversal paths.
  execFileSync("/usr/bin/tar", [
    "xf",
    archive,
    "--strip-components",
    "1",
    "-C",
    dir,
  ]);
}
async function licenses(dir, dest, recursive = true) {
  let count = 0;
  async function visit(src, rel) {
    for (const item of await readdir(src, { withFileTypes: true })) {
      const n = item.name,
        from = path.join(src, n),
        target = path.join(dest, rel, n);
      if (item.isDirectory() && recursive && ![".git", ".build"].includes(n))
        await visit(from, path.join(rel, n));
      else if (
        item.isFile() &&
        /^(?:LICEN[SC]E|NOTICE|COPYING|THIRDPARTY)(?:$|[. _-])/i.test(n)
      ) {
        // Use a flat notice namespace to avoid colliding with packaged docs filters.
        const file = path.join(
          dest,
          path.relative(dest, target).split(path.sep).join("__"),
        );
        await mkdir(dest, { recursive: true });
        await copyFile(from, file);
        count++;
      }
    }
  }
  await visit(dir, "");
  if (!count)
    throw Error("Missing third-party notices in " + path.basename(dir));
}
async function goBuild(out, cache, row, archives) {
  const env = {
    PATH: process.env.PATH,
    HOME: cache,
    GOPATH: path.join(cache, "gopath"),
    GOCACHE: path.join(cache, "build"),
    GOMODCACHE: path.join(cache, "modules"),
    GOBIN: path.join(cache, "bin"),
    GOENV: "off",
    GOWORK: "off",
    GOTOOLCHAIN: "local",
    GOTELEMETRY: "off",
    CGO_ENABLED: "0",
    GOFLAGS: "-trimpath",
    GOPROXY: "https://proxy.golang.org",
    GOSUMDB: "sum.golang.org",
  };
  let command = "go";
  const go = (args) =>
    execFileSync(command, args, {
      env,
      cwd: cache,
      encoding: "utf8",
      timeout: 600000,
    });
  const input = row.inputs[0];
  let installed;
  try {
    installed = go(["env", "GOVERSION"]).trim();
  } catch (e) {
    if (e.code !== "ENOENT") throw e;
  }
  if (installed !== input.toolchain) {
    // Builder-only bootstrap into the disposable build root. Never install globally
    // or use this toolchain for the user's project after installation.
    const toolchain = path.join(cache, "go-toolchain");
    await unpack(input.buildToolchains[process.arch], toolchain, archives);
    command = path.join(toolchain, "bin/go");
    if (go(["env", "GOVERSION"]).trim() !== input.toolchain)
      throw Error("Wrong build toolchain");
  }
  go(["install", "-ldflags=-s -w -buildid=", input.module + "@" + row.version]);
  const exe = path.join(env.GOBIN, "gopls"),
    build = JSON.parse(go(["version", "-m", "-json", exe]));
  const modules = [build.Main, ...build.Deps];
  if (
    build.GoVersion !== input.toolchain ||
    JSON.stringify(modules) !== JSON.stringify(await readInput(input.modules))
  )
    throw Error("Unexpected gopls build graph");
  if (sha256(await readFile(exe)) !== input.binarySha256[process.arch])
    throw Error("Unexpected gopls executable integrity");
  await mkdir(out, { recursive: true });
  await copyFile(exe, path.join(out, "gopls"));
  for (const mod of modules) {
    const dir = path.join(
      env.GOMODCACHE,
      mod.Path.replace(/[A-Z]/g, (c) => "!" + c.toLowerCase()) +
        "@" +
        mod.Version,
    );
    await licenses(dir, path.join(out, "notices", mod.Path));
  }
  const goroot = go(["env", "GOROOT"]).trim();
  const goLicense = (await exists(path.join(goroot, "LICENSE")))
    ? goroot
    : path.dirname(goroot);
  await licenses(goLicense, path.join(out, "notices", "go-runtime"), false);
}
async function swiftBuild(out, cache, archives) {
  const inputs = await readInput("swift-inputs.json");
  const env = {
    PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
    ...(process.env.DEVELOPER_DIR
      ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR }
      : {}),
    HOME: path.join(cache, "home"),
    CFFIXED_USER_HOME: path.join(cache, "home"),
    TMPDIR: path.join(cache, "tmp"),
    SWIFT_MODULECACHE_PATH: path.join(cache, "modules"),
    CLANG_MODULE_CACHE_PATH: path.join(cache, "modules"),
    SWIFTCI_USE_LOCAL_DEPS: "1",
  };
  const opts = { env, encoding: "utf8", timeout: 1200000 };
  for (const dir of [env.HOME, env.TMPDIR])
    await mkdir(dir, { recursive: true });
  if (
    !/Swift version 5\.9\.2\b/.test(
      execFileSync("/usr/bin/xcrun", ["swift", "--version"], opts),
    )
  )
    throw Error(
      "Select a Swift 5.9.2 developer toolchain for this pinned build",
    );
  for (const input of inputs) {
    const dir = path.join(cache, input.name);
    await unpack(input, dir, archives);
    await licenses(dir, path.join(out, "notices", input.name));
  }
  const cwd = path.join(cache, "sourcekit-lsp");
  const { patch } = (await readInput("servers.lock.json")).servers.swift
    .inputs[0];
  const patchFile = fileURLToPath(new URL(patch.name, import.meta.url));
  verifyArchive(await readFile(patchFile), "sha256:" + patch.sha256);
  execFileSync("/usr/bin/patch", ["-p1", "-i", patchFile], { cwd });
  await copyFile(
    patchFile,
    path.join(out, "notices/sourcekit-lsp", patch.name),
  );
  const args = [
    "swift",
    "build",
    "--disable-dependency-cache",
    "--manifest-cache",
    "local",
    "--cache-path",
    path.join(cache, "home/cache"),
    "--config-path",
    path.join(cache, "home/config"),
    "-c",
    "release",
    "--product",
    "sourcekit-lsp",
    "-j",
    "4",
  ];
  execFileSync("/usr/bin/xcrun", args, { ...opts, cwd, stdio: "inherit" });
  const dir = execFileSync("/usr/bin/xcrun", [...args, "--show-bin-path"], {
    ...opts,
    cwd,
  }).trim();
  await installSwiftOutput(dir, out);
}
export async function installSwiftOutput(dir, out) {
  const copied = new Set();
  async function install(name, subdir) {
    if (copied.has(name)) return;
    copied.add(name);
    const src = path.join(dir, name),
      target = path.join(out, subdir, name);
    await mkdir(path.dirname(target), { recursive: true });
    await copyFile(src, target);
    await chmod(target, 0o755);
    const linked = execFileSync("/usr/bin/otool", ["-L", src], {
      encoding: "utf8",
    })
      .trimEnd()
      .split("\n")
      .slice(1)
      .map((l) => l.trim().split(" (")[0]);
    for (const ref of linked) {
      if (ref.startsWith("/usr/lib/") || ref.startsWith("/System/Library/"))
        continue;
      if (
        ref.startsWith("@rpath/libswift") &&
        /^@rpath\/libswift[A-Z_][\w]*\.dylib$/.test(ref)
      )
        continue;
      if (!/^@rpath\/[\w.-]+\.dylib$/.test(ref))
        throw Error("Unexpected Swift library: " + ref);
      const dep = path.basename(ref);
      if (dep === name) continue;
      await install(dep, "lib");
      execFileSync("/usr/bin/install_name_tool", [
        "-change",
        ref,
        (subdir === "bin" ? "@executable_path/../lib/" : "@loader_path/") + dep,
        target,
      ]);
    }
    // Drop build-machine rpaths. System Swift runtimes use /usr/lib/swift.
    const load = execFileSync("/usr/bin/otool", ["-l", target], {
      encoding: "utf8",
    });
    for (const m of load.matchAll(
      /cmd LC_RPATH\n\s*cmdsize \d+\n\s*path (.+?) \(offset/g,
    )) {
      if (
        !["@loader_path", "@executable_path", "/usr/lib/swift"].includes(m[1])
      )
        execFileSync("/usr/bin/install_name_tool", [
          "-delete_rpath",
          m[1],
          target,
        ]);
    }
    execFileSync("/usr/bin/codesign", ["-f", "-s", "-", target]);
  }
  await install("sourcekit-lsp", "bin");
}

export async function stage() {
  const args = process.argv.slice(2);
  // --if-enabled was used by older packaging scripts. It no longer disables
  // the base installer guarantee; only the expanded candidate needs opting in.
  const arch = args.find((a) => a !== "--if-enabled") ?? process.arch;
  const profile = navigationProfile();
  if (process.platform !== "darwin" || arch !== process.arch)
    throw Error("Stage on a native Mac matching the target architecture");
  const { servers } = await readInput("servers.lock.json");
  const dir = stageRoot(project, arch);
  await mkdir(path.dirname(dir), { recursive: true });
  const build = await mkdtemp(path.join(tmpdir(), "goga-nav-build-")),
    out = await mkdtemp(path.join(path.dirname(dir), ".stage-"));
  const archives = path.join(build, "archives");
  await mkdir(archives);
  try {
    for (const key of navigationLanguages(profile)) {
      if (key === "golang") {
        await goBuild(path.join(out, key), build, servers[key], archives);
      } else if (key === "swift") {
        await swiftBuild(path.join(out, key), path.join(build, key), archives);
      } else {
        for (const item of servers[key].inputs)
          await unpack(item, path.join(out, key, item.name), archives);
      }
    }
    await sealStage(out, dir, arch, profile);
  } finally {
    if (await exists(path.join(build, "modules")))
      execFileSync("/bin/chmod", ["-R", "u+w", path.join(build, "modules")]);
    await rm(build, { recursive: true, force: true });
    await rm(out, { recursive: true, force: true });
  }
}
export async function sealStage(out, dir, arch, profile = navigationProfile()) {
  await assertDistributable(out, profile);
  await chmod(out, 0o755);
  const seal = {
    schemaVersion: 2,
    profile,
    arch,
    inputs: await lockDigest(),
    sha256: await treeDigest(out),
  };
  // Replace only a known, previously generated tree. Never delete an unrecognized directory.
  if (await exists(dir)) {
    const old = JSON.parse(await readFile(dir + ".json", "utf8"));
    if (
      ![1, 2].includes(old.schemaVersion) ||
      old.arch !== arch ||
      old.sha256 !== (await treeDigest(dir))
    )
      throw Error(
        "Refusing to replace unrecognized or modified navigation assets",
      );
    await rm(dir, { recursive: true });
  }
  await rename(out, dir);
  await writeFile(dir + ".json", JSON.stringify(seal, null, 2) + "\n");
}
if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href)
  await stage();
