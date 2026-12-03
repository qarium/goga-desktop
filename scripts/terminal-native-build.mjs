import path from "node:path";
import os from "node:os";
import { execFileSync } from "node:child_process";
import {
  mkdir,
  readFile,
  writeFile,
  unlink,
  lstat,
  readdir,
  mkdtemp,
  rename,
  rm,
} from "node:fs/promises";
import { createHash } from "node:crypto";

export function assertNativeArchitecture(output, arch) {
  if (
    !["arm64", "x64"].includes(arch) ||
    output.trim() !== (arch === "x64" ? "x86_64" : "arm64")
  )
    throw Error("Terminal native binary architecture mismatch.");
}
export function assertPackageTarget(context, arch = process.arch) {
  if (
    context.electronPlatformName !== "darwin" ||
    !["arm64", "x64"].includes(arch) ||
    context.arch !== (arch === "arm64" ? 3 : 1)
  )
    throw Error(
      "Terminal packaging requires a native macOS arm64/x64 build; cross-build is not supported.",
    );
}
export function terminalPackageFiles(app) {
  const resources = path.join(app, "Contents/Resources");
  return [
    path.join(resources, "terminal/terminal-inspect"),
    ...["pty.node", "spawn-helper"].map((f) =>
      path.join(
        resources,
        "app.asar.unpacked/node_modules/node-pty/build/Release",
        f,
      ),
    ),
  ];
}
export function nativeBuildCommands({
  root,
  platform,
  arch,
  machine,
  electronVersion,
  node,
}) {
  if (
    platform !== "darwin" ||
    !["arm64", "x64"].includes(arch) ||
    machine !== (arch === "arm64" ? "arm64" : "x86_64") ||
    !path.isAbsolute(root) ||
    path.normalize(root) !== root ||
    !/^\d+\.\d+\.\d+$/.test(electronVersion) ||
    !path.isAbsolute(node)
  )
    throw Error(
      "Terminal build requires a native macOS target and installed stable Electron.",
    );
  return [
    {
      file: node,
      args: [
        path.join(root, "node_modules/@electron/rebuild/lib/cli.js"),
        "--version",
        electronVersion,
        "--module-dir",
        root,
        "--only",
        "node-pty",
        "--arch",
        arch,
        "--force",
        "--build-from-source",
      ],
    },
    {
      file: "/usr/bin/clang",
      args: [
        "-Wall",
        "-Wextra",
        "-Werror",
        "-O2",
        "-arch",
        arch === "x64" ? "x86_64" : "arm64",
        path.join(root, "src/native/terminal-inspect.c"),
        "-lproc",
        "-o",
        path.join(root, "dist-electron/native/terminal-inspect"),
      ],
    },
  ];
}
const digest = async (file) =>
  createHash("sha256")
    .update(await readFile(file))
    .digest("hex");
// From the matching official Electron headers SHASUMS256.txt. Refresh with the
// Electron lockfile version; build runners must not choose headers dynamically.
const electronHeaders = Object.freeze({
  "44.9.1": {
    bytes: 349913,
    sha256: "761d2595a05d3d41b129d8fd9b7ad45a6175a0ccce311fe20341d21f8275007a",
  },
});

/** Retry only the immutable download, never a checksum failure or compilation.
 * node-gyp receives the verified local tarball and does not need a second
 * network request for either the headers or their checksum file. */
export async function stageElectronHeaders(
  downloads,
  version,
  pin,
  env,
  execute = execFileSync,
) {
  if (
    !/^\d+\.\d+\.\d+$/.test(version) ||
    !pin ||
    !Number.isSafeInteger(pin.bytes) ||
    pin.bytes <= 0 ||
    !/^[a-f0-9]{64}$/.test(pin.sha256)
  )
    throw Error("No locked headers for the installed Electron version.");
  const file = `node-v${version}-headers.tar.gz`;
  const archive = path.join(downloads, file);
  const verify = async (candidate) => {
    const stat = await lstat(candidate);
    if (
      !stat.isFile() ||
      stat.isSymbolicLink() ||
      stat.nlink !== 1 ||
      stat.size !== pin.bytes ||
      (await digest(candidate)) !== pin.sha256
    )
      throw Error("Electron headers archive integrity check failed.");
  };
  try {
    await verify(archive);
    return archive;
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
  }
  const temp = await mkdtemp(path.join(downloads, ".headers-"));
  try {
    const fetched = path.join(temp, file);
    await execute(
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
        "--retry",
        "3",
        "--retry-all-errors",
        "--retry-delay",
        "1",
        "--retry-max-time",
        "55",
        "--connect-timeout",
        "8",
        "--max-time",
        "18",
        "--max-filesize",
        String(pin.bytes),
        "--output",
        fetched,
        `https://artifacts.electronjs.org/headers/dist/v${version}/${file}`,
      ],
      {
        env,
        stdio: "inherit",
        timeout: 80000,
        killSignal: "SIGTERM",
      },
    );
    await verify(fetched);
    await rename(fetched, archive);
    return archive;
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
}
export async function verifyNativeFiles(files, arch, execute = execFileSync) {
  for (const file of files) {
    const s = await lstat(file);
    if (
      !s.isFile() ||
      s.isSymbolicLink() ||
      (!file.endsWith(".node") && (s.mode & 0o111) === 0)
    )
      throw Error("Terminal native artifact must be a regular file.");
    assertNativeArchitecture(
      execute("/usr/bin/lipo", ["-archs", file], {
        encoding: "utf8",
        timeout: 10000,
      }),
      arch,
    );
  }
}
function developmentFiles(root) {
  return [
    path.join(root, "dist-electron/native/terminal-inspect"),
    ...["pty.node", "spawn-helper"].map((f) =>
      path.join(root, "node_modules/node-pty/build/Release", f),
    ),
  ];
}
async function assertPtyVersion(root) {
  const installed = JSON.parse(
    await readFile(
      path.join(root, "node_modules/node-pty/package.json"),
      "utf8",
    ),
  );
  if (installed.version !== "1.1.0")
    throw Error("Unsupported installed node-pty version.");
}
/** Electron 44 downloads lazily; a clean npm ci does not create dist.
 * Invoke only the installed lockfile package's installer with isolated build env,
 * then keep the existing native-architecture gate before rebuilding node-pty. */
export async function prepareElectronRuntime(
  root,
  arch,
  env,
  execute = execFileSync,
  verify = verifyNativeFiles,
) {
  execute(
    process.execPath,
    [path.join(root, "node_modules/electron/install.js")],
    {
      cwd: root,
      env,
      stdio: "inherit",
      timeout: 180000,
      killSignal: "SIGTERM",
    },
  );
  await verify(
    [
      path.join(
        root,
        "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
      ),
    ],
    arch,
  );
}
async function assertCacheTree(root) {
  const stack = [root];
  let count = 0;
  while (stack.length) {
    const directory = stack.pop();
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    for (const entry of entries) {
      if (++count > 100000)
        throw Error("Isolated build cache exceeds inspection limit");
      const file = path.join(directory, entry.name);
      const stat = await lstat(file);
      if (stat.isSymbolicLink())
        throw Error(
          "Symbolic links are not allowed inside restored build caches",
        );
      if (stat.isDirectory()) stack.push(file);
      else if (!stat.isFile() || stat.nlink !== 1)
        throw Error("Build cache entry must be a regular single-link file");
    }
  }
}
/** Download caches remain in the disposable build tree; never inherit user HOME
 * or Electron/Node injection settings. Native binaries are always rebuilt. */
export async function terminalBuildEnvironment(root, parent = process.env) {
  if (
    !path.isAbsolute(root) ||
    path.normalize(root) !== root ||
    /[\x00-\x1f\x7f]/.test(root)
  )
    throw Error("Invalid isolated build root");
  const cache = path.join(root, "work/terminal-native-build");
  const downloads = path.join(cache, "downloads/electron");
  for (const target of [
    downloads,
    ...["home", "tmp", "npm-cache", "home/.electron-gyp"].map((part) =>
      path.join(cache, part),
    ),
  ]) {
    let cursor = path.parse(target).root;
    for (const part of target.slice(cursor.length).split(path.sep)) {
      cursor = path.join(cursor, part);
      try {
        if ((await lstat(cursor)).isSymbolicLink())
          throw Error(
            "Symbolic links are not allowed in isolated build caches",
          );
      } catch (error) {
        if (error.code !== "ENOENT") throw error;
      }
    }
  }
  for (const target of [
    downloads,
    ...["home", "tmp", "npm-cache"].map((part) => path.join(cache, part)),
  ])
    await assertCacheTree(target);
  return {
    PATH: parent.PATH ?? "/usr/bin:/bin",
    HOME: path.join(cache, "home"),
    TMPDIR: path.join(cache, "tmp"),
    LANG: "en_US.UTF-8",
    LC_ALL: "en_US.UTF-8",
    npm_config_userconfig: "/dev/null",
    npm_config_cache: path.join(cache, "npm-cache"),
    electron_config_cache: downloads,
  };
}
export async function buildTerminalNative(root = process.cwd()) {
  await assertPtyVersion(root);
  const electronVersion = JSON.parse(
    await readFile(
      path.join(root, "node_modules/electron/package.json"),
      "utf8",
    ),
  ).version;
  const commands = nativeBuildCommands({
    root,
    platform: process.platform,
    arch: process.arch,
    machine: os.machine(),
    electronVersion,
    node: process.execPath,
  });
  const env = await terminalBuildEnvironment(root);
  const cache = path.join(root, "work/terminal-native-build");
  const out = path.join(root, "dist-electron/native");
  for (const dir of [
    out,
    env.electron_config_cache,
    ...["home", "tmp", "npm-cache"].map((d) => path.join(cache, d)),
  ])
    await mkdir(dir, { recursive: true });
  const manifest = path.join(out, "manifest.json");
  await unlink(manifest).catch((e) => {
    if (e.code !== "ENOENT") throw e;
  });
  await prepareElectronRuntime(root, process.arch, env);
  const headers = await stageElectronHeaders(
    env.electron_config_cache,
    electronVersion,
    electronHeaders[electronVersion],
    env,
  );
  for (const command of commands)
    execFileSync(command.file, command.args, {
      cwd: root,
      env:
        command === commands[0] ? { ...env, npm_config_tarball: headers } : env,
      stdio: "inherit",
      timeout: 600000,
      killSignal: "SIGTERM",
    });
  const files = developmentFiles(root);
  await verifyNativeFiles(files, process.arch);
  await writeFile(
    manifest,
    JSON.stringify(
      {
        schemaVersion: 1,
        arch: process.arch,
        electronVersion,
        nodePtyVersion: "1.1.0",
        sha256: await Promise.all(files.map(digest)),
      },
      null,
      2,
    ) + "\n",
    { mode: 0o600 },
  );
}
export async function verifyTerminalBuild(
  root,
  electronVersion,
  arch = process.arch,
  execute = execFileSync,
) {
  await assertPtyVersion(root);
  const manifest = JSON.parse(
    await readFile(
      path.join(root, "dist-electron/native/manifest.json"),
      "utf8",
    ),
  );
  if (
    manifest.schemaVersion !== 1 ||
    manifest.arch !== arch ||
    manifest.electronVersion !== electronVersion ||
    manifest.nodePtyVersion !== "1.1.0"
  )
    throw Error("Terminal build manifest is stale; rebuild before packaging.");
  const files = developmentFiles(root);
  await verifyNativeFiles(files, arch, execute);
  if (
    JSON.stringify(await Promise.all(files.map(digest))) !==
    JSON.stringify(manifest.sha256)
  )
    throw Error("Terminal native files changed since the verified build.");
}
