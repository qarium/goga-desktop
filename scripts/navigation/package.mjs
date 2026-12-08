import path from "node:path";
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, lstat, readFile, readdir } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { verifyNativeFiles } from "../terminal-native-build.mjs";

export async function treeDigest(root) {
  const hash = createHash("sha256");
  async function walk(dir) {
    if (!(await lstat(dir)).isDirectory())
      throw Error("Expected a regular directory, not a link");
    for (const name of (await readdir(dir)).sort()) {
      const file = path.join(dir, name),
        stat = await lstat(file);
      if (stat.isDirectory()) await walk(file);
      else {
        if (!stat.isFile() || stat.nlink !== 1)
          throw Error("Expected a regular single-link resource");
        hash.update(
          JSON.stringify([
            path.relative(root, file),
            stat.size,
            Boolean(stat.mode & 0o111),
          ]),
        );
        for await (const bytes of createReadStream(file)) hash.update(bytes);
      }
    }
  }
  await walk(root);
  return hash.digest("hex");
}
export function stageRoot(project, arch) {
  if (!["arm64", "x64"].includes(arch))
    throw Error("Unsupported navigation architecture");
  return path.join(project, "dist-electron/navigation-runtimes", arch);
}
export async function lockDigest() {
  const h = createHash("sha256");
  for (const name of [
    "servers.lock.json",
    "go-inputs.json",
    "swift-inputs.json",
  ])
    h.update(await readFile(new URL(name, import.meta.url)));
  return h.digest("hex");
}
/** Base installer guarantee, independent of developer-only qualification targets. */
export function navigationProfile(env = process.env) {
  return env.GOGA_BUILD_NAVIGATION === "1" ? "extended" : "standard";
}
export function navigationLanguages(profile) {
  if (profile === "standard") return ["python", "golang"];
  if (profile === "extended")
    return ["python", "golang", "javascript", "swift"];
  throw Error("Unknown navigation profile");
}
export async function assertDistributable(dir, profile = navigationProfile()) {
  const { servers } = JSON.parse(
    await readFile(new URL("servers.lock.json", import.meta.url), "utf8"),
  );
  const selected = navigationLanguages(profile);
  const names = await readdir(dir);
  for (const key of names)
    if (!selected.includes(key) || !servers[key] || servers[key].excluded)
      throw Error("Unknown or unqualified language: " + key);
  for (const key of selected) {
    const row = servers[key];
    if (!names.includes(key)) throw Error("Missing language: " + key);
    const required = [row.entry, ...(row.required ?? [])];
    for (const file of required) {
      if (!(await lstat(path.join(dir, file))).isFile())
        throw Error("Missing language entry: " + file);
    }
  }
}
export async function copyNavigation(
  app,
  project,
  arch,
  profile = navigationProfile(),
) {
  const root = stageRoot(project, arch);
  const seal = JSON.parse(await readFile(root + ".json", "utf8"));
  if (
    seal.schemaVersion !== 2 ||
    seal.profile !== profile ||
    seal.arch !== arch ||
    seal.inputs !== (await lockDigest()) ||
    seal.sha256 !== (await treeDigest(root))
  )
    throw Error("Stale or corrupt navigation staging; re-run navigation:stage");
  await assertDistributable(root, profile);
  const dest = path.join(app, "Contents/Resources/navigation-runtimes");
  await cp(root, dest, { recursive: true, force: false, errorOnExist: true });
  if ((await treeDigest(dest)) !== seal.sha256)
    throw Error("Mismatched packaged navigation files");
  const native = ["golang/gopls"];
  if ((await readdir(dest)).includes("swift")) {
    native.push("swift/bin/sourcekit-lsp");
    const libs = await readdir(path.join(dest, "swift/lib")).catch((e) => {
      if (e.code === "ENOENT") return [];
      throw e;
    });
    for (const lib of libs) {
      if (!lib.endsWith(".dylib"))
        throw Error("Unexpected Swift runtime library");
      native.push("swift/lib/" + lib);
    }
  }
  const files = native.map((f) => path.join(dest, f));
  await verifyNativeFiles(files, arch);
  return files;
}
export function verifyNavigationSignatures(files) {
  for (const f of files)
    execFileSync("/usr/bin/codesign", ["--verify", "--strict", f], {
      timeout: 20000,
    });
}
