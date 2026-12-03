import { execFile } from "node:child_process";
import { access, opendir, readdir, stat } from "node:fs/promises";
import { constants } from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

const exec = promisify(execFile);
/** Compilers and SDKs belong to the project; the LSP itself comes from the signed bundle. */
export async function swiftToolchain(env: NodeJS.ProcessEnv, root: string) {
  const options = { cwd: root, env, timeout: 5000, maxBuffer: 16384 };
  const run = async (cmd: string, args: string[]) =>
    (await exec(cmd, args, options)).stdout.trim();
  const sdk =
    env.SDKROOT ||
    (await run("/usr/bin/xcrun", ["--sdk", "macosx", "--show-sdk-path"]));
  const swiftc = env.SOURCEKIT_TOOLCHAIN_PATH
    ? path.join(env.SOURCEKIT_TOOLCHAIN_PATH, "usr/bin/swiftc")
    : await run("/usr/bin/xcrun", ["--find", "swiftc"]);
  if (
    !path.isAbsolute(sdk) ||
    !path.isAbsolute(swiftc) ||
    !(await stat(sdk)).isDirectory()
  )
    throw Error("SDK unavailable");
  const toolchain = path.resolve(path.dirname(swiftc), "../..");
  const version = await run(swiftc, ["--version"]);
  // This source-built server is pinned to the same SwiftPM and index store ABI.
  if (!/Swift version 5\.9\.2\b/.test(version))
    throw Error("Unqualified toolchain");
  for (const part of [
    "libIndexStore.dylib",
    "sourcekitdInProc.framework/sourcekitdInProc",
  ])
    await access(path.join(toolchain, "usr/lib", part), constants.R_OK);
  return { SDKROOT: sdk, SOURCEKIT_TOOLCHAIN_PATH: toolchain };
}
/** Only called after an empty server response. Never run a build to manufacture an index. */
export async function swiftIndexMissing(root: string) {
  if (
    !(await stat(path.join(root, "Package.swift")).catch(() => null))?.isFile()
  )
    return false;
  const build = path.join(root, ".build");
  for (const triple of await readdir(build, { withFileTypes: true }).catch(
    () => [],
  )) {
    if (!triple.isDirectory() || !triple.name.includes("-apple-")) continue;
    for (const config of ["debug", "release"]) {
      const store = path.join(build, triple.name, config, "index/store");
      for (const version of await readdir(store, { withFileTypes: true }).catch(
        () => [],
      )) {
        if (!version.isDirectory() || !/^v[0-9]+$/.test(version.name)) continue;
        const units = await opendir(
          path.join(store, version.name, "units"),
        ).catch(() => null);
        if (units)
          for await (const unit of units) if (unit.isFile()) return false;
      }
    }
  }
  return true;
}
