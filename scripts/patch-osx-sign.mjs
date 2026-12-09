// Build-time only. Never changes the app, user files, or the signing policy.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";
const project = fileURLToPath(new URL("../", import.meta.url));
const patch = path.join(project, "patches/electron-osx-sign-1.3.3.patch");
const original =
  "9c7fad52d41d72b4c5c2ccd85a9bbdf3bc88d72b98c2de4eae2a029a4a3e1595";
const patched =
  "5863df6fe877c77b7279b37449eb28ed567c6f5a2e081528ceb6bf623750564a";
const digest = (file) =>
  createHash("sha256").update(readFileSync(file)).digest("hex");
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
export function patchOsxSign(root = project, { check = false } = {}) {
  const modules = path.join(root, "node_modules");
  const dep = path.join(modules, "@electron/osx-sign");
  const manifest = path.join(dep, "package.json");
  const signer = json(manifest);
  const classifier = json(
    createRequire(manifest).resolve("isbinaryfile/package.json"),
  );
  const util = path.join(dep, "dist/cjs/util.js");
  const fail = () => {
    throw Error(
      "macOS signing requires the reviewed @electron/osx-sign 1.3.3 and isbinaryfile 4.0.10 sources. Run npm ci or review/remove the patch when upgrading.",
    );
  };
  if (
    signer.name !== "@electron/osx-sign" ||
    signer.version !== "1.3.3" ||
    classifier.name !== "isbinaryfile" ||
    classifier.version !== "4.0.10" ||
    digest(patch) !==
      "21652b6c8c6a26f9d52dc0446fe05bc7210a337a9bfc718a1640c4b1d53b3f8a"
  )
    fail();
  const current = digest(util);
  if (current === patched) return "already-applied";
  if (current !== original || check) fail();
  const args = ["--batch", "--forward", "-p1", "-i", patch];
  execFileSync("/usr/bin/patch", ["--dry-run", ...args], {
    cwd: modules,
    stdio: "pipe",
  });
  execFileSync("/usr/bin/patch", args, { cwd: modules, stdio: "pipe" });
  if (digest(util) !== patched) fail();
  return "applied";
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  // osx-sign is a devDependency; an intentionally production-only install has no signer.
  const omitDev =
    (process.env.npm_config_omit ?? "").split(/[\s,]+/).includes("dev") ||
    process.env.NODE_ENV === "production";
  if (
    !omitDev ||
    existsSync(
      path.join(project, "node_modules/@electron/osx-sign/package.json"),
    )
  )
    console.log("macOS signing walker: " + patchOsxSign());
}
