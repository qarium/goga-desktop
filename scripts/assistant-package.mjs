// electron-builder's file collector excludes nested node_modules inside extraResources.
// Preserve the complete pinned dependency tree outside ASAR and verify the executable
// from the distribution before sealing the outer app.
import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { cp, lstat, readFile, readdir, realpath, rm } from "node:fs/promises";
import path from "node:path";
import { copyOpenCodeGuestAssets, isPackagedOpenCodeGuestAsset } from "./opencode-guest-assets.mjs";
import { readOpenCodeSkillTree } from "../src/host/assistant/opencode-bundled-skills.mjs";
const sdkResource = "opencode-sdk-arm64";
const sdkManifest = "integrity.json";

const manifest = new URL(
  "../resources/assistant/distributions/artifacts.json",
  import.meta.url,
);
async function checkPackagedArtifact(file, expected) {
  if ((await realpath(file)) !== file || !(await lstat(file)).isFile())
    throw Error("Unexpected adapter artifact: " + path.basename(file));
  const hash = createHash("sha256");
  for await (const buffer of createReadStream(file)) hash.update(buffer);
  if (hash.digest("hex") !== expected)
    throw Error("Adapter integrity check failed: " + path.basename(file));
}
async function checkPackagedSkills(root, manifestRows) {
  if ((await readdir(root)).some(name => name !== "skills" && name.toLowerCase() === "skills"))
    throw Error("Unexpected bundled OpenCode skill directory name");
  const tree = await readOpenCodeSkillTree(path.join(root,"skills"));
  const assets = new Map(tree?.assets), rows = manifestRows.filter(row => {
    if (typeof row?.path !== "string") return false;
    const first = row.path.split("/")[0].toLowerCase();
    return first === "skills";
  });
  if (assets.size !== rows.length) throw Error("Unexpected bundled OpenCode skill assets");
  for (const row of rows) {
    const bytes = assets.get(row.path);
    if (!bytes || bytes.length !== row.bytes || createHash("sha256").update(bytes).digest("hex") !== row.sha256)
      throw Error("Integrity check failed for bundled OpenCode skill asset");
    assets.delete(row.path);
  }
}

/** The Darwin asset tree is signed/sealed offline before Main is compiled.
 * An unqualified build copies no SDK resources. A native-qualified build
 * must not package the retired Linux backend as an implicit dependency. */
export async function copyPackagedOpenCodeSDK(app, project) {
  const compiledMain = await readFile(path.join(project,"dist-electron","index.cjs"),"utf8").catch(error => {
    if (error?.code === "ENOENT") return "";
    throw error;
  });
  const matches = [...compiledMain.matchAll(/^[ \t]*(?:(?:var|let|const) +)?desktopNativeOpenCodeManifestSHA = "([a-f0-9]{64})";[ \t]*$/gm)];
  if (matches.length > 1) throw Error("Ambiguous OpenCode SDK seal in Main");
  const compiled = matches[0]?.[1];
  if (!compiled) return false;
  const root = path.join(project,"dist-electron","assistant-runtimes",sdkResource);
  const manifest = path.join(root,sdkManifest);
  if (await realpath(root) !== root || !(await lstat(root)).isDirectory())
    throw Error("Invalid pre-sealed OpenCode SDK tree");
  if (await realpath(manifest) !== manifest || !(await lstat(manifest)).isFile())
    throw Error("Unexpected adapter artifact: " + sdkManifest);
  const manifestBytes = await readFile(manifest);
  if (createHash("sha256").update(manifestBytes).digest("hex") !== compiled)
    throw Error("Adapter integrity check failed: " + sdkManifest);
  const raw = JSON.parse(manifestBytes.toString("utf8"));
  if (raw?.arch !== "arm64" || raw?.sdk !== "2.4.1" || raw?.bun !== "1.3.14" || !Array.isArray(raw.files))
    throw Error("Invalid pre-sealed OpenCode SDK manifest");
  // Electron signs the outer application around these already signed native
  // files. Check their exact pre-sealed bytes before accepting the copy.
  const required = ["worker.mjs","opencode-shell-client","node_modules/@oven/bun-darwin-aarch64/bin/bun",
    "bin/rg","bin/COPYING","bin/LICENSE-MIT","bin/UNLICENSE","bin/PCRE2-LICENSE"];
  for (const name of required) {
    const entry = raw.files.filter(file => file?.path === name);
    if (entry.length !== 1 || typeof entry[0].sha256 !== "string" || !/^[a-f0-9]{64}$/.test(entry[0].sha256))
      throw Error("Native OpenCode requires the sealed worker, Bun, shell carrier and licensed ripgrep");
    await checkPackagedArtifact(path.join(root,name),entry[0].sha256);
  }
  await checkPackagedSkills(root,raw.files);
  const parent = path.join(app,"Contents","Resources","assistant-runtimes");
  if (await realpath(parent) !== parent || !(await lstat(parent)).isDirectory())
    throw Error("Invalid packaged SDK resource parent");
  const target = path.join(parent,sdkResource);
  await cp(root,target,{recursive:true,force:false,errorOnExist:true,preserveTimestamps:true,verbatimSymlinks:true});
  try {
    await checkPackagedArtifact(path.join(target,sdkManifest),compiled);
    await checkPackagedSkills(target,raw.files);
    return true;
  } catch (error) {
    await rm(target,{recursive:true,force:true});
    throw error;
  }
}

/** Extra resources silently skip a missing source in electron-builder.
 * A signed app without the bundled browser client cannot qualify. */
export async function verifyPackagedPlaywright(app, project) {
  const root = path.join(app, "Contents", "Resources", "assistant-runtimes", "playwright-core");
  const invalid = () => Error("Missing or invalid packaged Playwright Core");
  try {
    const lock = JSON.parse(await readFile(path.join(project, "package-lock.json"), "utf8"));
    const pin = lock.packages?.["node_modules/playwright-core"];
    if (!pin || !/^\d+\.\d+\.\d+$/.test(pin.version) ||
        await realpath(root) !== root || !(await lstat(root)).isDirectory()) throw invalid();
    for (const name of ["package.json", "index.js", "lib/coreBundle.js", "lib/utilsBundle.js"]) {
      const file = path.join(root, name);
      const stat = await lstat(file);
      if (!stat.isFile() || !stat.size || await realpath(file) !== file) throw invalid();
    }
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    if (pkg.name !== "playwright-core" || pkg.version !== pin.version) throw invalid();
  } catch { throw invalid(); }
}

export async function copyAssistantModules(app, project, arch = process.arch) {
  if (arch !== "arm64") return;
  const root = path.join(app, "Contents", "Resources", "assistant-runtimes");
  const artifacts = JSON.parse(await readFile(manifest, "utf8"));
  for (const name of ["codex", "opencode"]) {
    const from = path.join(
      project,
      "dist-electron",
      "assistant-runtimes",
      name,
      "node_modules",
    );
    if ((await realpath(from)) !== from || !(await lstat(from)).isDirectory())
      throw Error("Unstaged pinned ACP runtime: " + name);
    const to = path.join(root, name, "node_modules");
    await cp(from, to, {
      recursive: true,
      preserveTimestamps: true,
      verbatimSymlinks: true,
    });
    for (const [rel, digest] of artifacts[name])
      await checkPackagedArtifact(path.join(to, rel), digest);
  }
  if (!await copyPackagedOpenCodeSDK(app,project))
    await copyOpenCodeGuestAssets(app, project);
}
export function preserveVendorCode(app, file) {
  // The Linux archive is a sealed resource, never host executable code.
  if (isPackagedOpenCodeGuestAsset(app, file)) return true;
  // These hashes are allowlisted by Desktop itself. Preserve original vendor
  // signatures; the outer app seal still authenticates its resource contents.
  const dir = path.join(app, "Contents", "Resources", "assistant-runtimes");
  return file.startsWith(path.join(dir,sdkResource) + path.sep) ||
    ["codex", "opencode"].some((name) =>
      file.startsWith(path.join(dir, name, "node_modules") + path.sep),
    );
}
