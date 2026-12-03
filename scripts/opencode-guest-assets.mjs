import { createHash } from "node:crypto";
import { constants, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, open, readdir, realpath, rename, rm } from "node:fs/promises";
import path from "node:path";
import { Transform, Writable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { fileURLToPath } from "node:url";
import release from "../resources/assistant/distributions/opencode-guest.json" with { type: "json" };

const bundleDir = path.join("assistant-runtimes", "opencode-guest");
const fail = () => Error("Invalid or missing OpenCode guest asset");
const digest = (value) => /^[a-f0-9]{64}$/.test(value);
const absent = (err) => err?.code === "ENOENT";
async function exists(file) {
  try { return await lstat(file); }
  catch (error) { if (absent(error)) return undefined; throw error; }
}
async function directory(dir, create = false) {
  if (!path.isAbsolute(dir)) throw fail();
  if (create) {
    await directory(path.dirname(dir));
    try { await mkdir(dir); }
    catch (error) { if (error?.code !== "EEXIST") throw error; }
  }
  if ((await realpath(dir)) !== dir || !(await lstat(dir)).isDirectory())
    throw fail();
}

function assets(pin) {
  if (pin.platform !== "linux/arm64" || pin.version !== "2.4.1" ||
      !/^sha256:[a-f0-9]{64}$/.test(pin.image) ||
      pin.archive.name !== "opencode-linux-arm64.tar.gz" ||
      !Number.isSafeInteger(pin.archive.bytes) ||
      pin.archive.bytes < 1 || pin.archive.bytes > 160 * 1024 ** 2)
    throw fail();
  const helpers = Object.entries(pin.helpers);
  if (!helpers.length ||
      helpers.some(([name]) => !/^[a-z][a-z0-9-]*\.py$/.test(name)))
    throw fail();
  return [
    { name: pin.archive.name, expected: pin.archive.sha256, bytes: pin.archive.bytes,
      max: pin.archive.bytes },
    ...helpers.map(([name, expected]) => ({ name, expected, max: 65536 })),
    { name: "LICENSE", expected: pin.license, max: 65536,
      source: path.join("distributions", "opencode", "LICENSE") },
  ].map((asset) => {
    if (!digest(asset.expected)) throw fail();
    return asset;
  });
}

async function checkedCopy(source, asset, output, bundle) {
  if (!path.isAbsolute(source) || (await realpath(source)) !== source) throw fail();
  const fd = await open(source, constants.O_RDONLY | constants.O_NOFOLLOW);
  try {
    const stat = await fd.stat();
    if (!stat.isFile() || stat.nlink !== 1 || stat.mode & 0o022 ||
        stat.size <= 0 || stat.size > asset.max ||
        (asset.bytes !== undefined && stat.size !== asset.bytes))
      throw fail();
    const hash = createHash("sha256");
    let received = 0;
    const verify = new Transform({
      transform(chunk, _encoding, done) {
        received += chunk.length;
        if (received > asset.max) return done(fail());
        hash.update(chunk);
        done(null, chunk);
      },
      flush(done) {
        done(received !== stat.size || hash.digest("hex") !== asset.expected
          ? fail() : undefined);
      },
    });
    await pipeline(
      fd.createReadStream({ autoClose: false }),
      verify,
      output ? createWriteStream(output, { flags: "wx", mode: 0o600 })
        : new Writable({ write(_chunk, _encoding, done) { done(); } }),
    );
    if (output && bundle) await chmod(output, 0o444);
  } finally {
    await fd.close();
  }
}

async function checkTree(dir, list) {
  await directory(dir);
  const names = (await readdir(dir)).sort();
  const expected = list.map((asset) => asset.name).sort();
  if (names.length !== expected.length ||
      names.some((name, i) => name !== expected[i]))
    throw fail();
}

async function publish(dest, list, source, bundle = false) {
  await directory(path.dirname(dest), true);
  if (await exists(dest)) throw fail();
  const tmp = await mkdtemp(path.join(path.dirname(dest), ".opencode-guest-build-"));
  try {
    for (const asset of list)
      await checkedCopy(source(asset), asset, path.join(tmp, asset.name), bundle);
    if (bundle) await chmod(tmp, 0o755);
    if (await exists(dest)) throw fail();
    await rename(tmp, dest);
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/** Build-input path is explicit only. This operation never downloads or invokes Docker. */
export async function stageOpenCodeGuestAssets(project, archive, pin = release) {
  const list = assets(pin);
  const dest = path.join(project, "dist-electron", bundleDir);
  const source = (asset) => asset.bytes !== undefined ? archive
    : path.join(project, "resources", "assistant", asset.source ?? asset.name);
  if (await exists(dest)) {
    await checkTree(dest, list);
    for (const asset of list) {
      await checkedCopy(path.join(dest, asset.name), asset);
      await checkedCopy(source(asset), asset);
    }
  } else {
    await directory(path.join(project, "dist-electron"), true);
    await publish(dest, list, source);
  }
  return dest;
}

/** Linux guest resources are sealed by the outer app, not signed as macOS code. */
export function isPackagedOpenCodeGuestAsset(app, file) {
  return path.dirname(file) === path.join(app, "Contents", "Resources", bundleDir) &&
    assets(release).some(({ name }) => path.basename(file) === name);
}

/** Invoke before the existing outer app signature (no change to normal builds). */
export async function copyOpenCodeGuestAssets(app, project, pin = release) {
  const prepared = path.join(project, "dist-electron", bundleDir);
  if (!(await exists(prepared))) return false;
  const list = assets(pin);
  await checkTree(prepared, list);
  await publish(path.join(app, "Contents", "Resources", bundleDir), list,
    (asset) => path.join(prepared, asset.name), true);
  return true;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const archive = process.argv[2];
  if (!archive || process.argv.length !== 3)
    throw Error("Usage: npm run assistant:stage:opencode-guest -- <verified-release-archive>");
  const project = await realpath(fileURLToPath(new URL("..", import.meta.url)));
  await stageOpenCodeGuestAssets(project, path.resolve(archive));
  process.stdout.write("Verified OpenCode Linux guest assets staged for the next signed app build.\n");
}
