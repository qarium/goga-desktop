import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, writeFile, readFile, symlink, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
const root = fileURLToPath(new URL("../../", import.meta.url));
async function temp(t, prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
test("inventory includes pinned inputs, prerequisites and launch paths for all five languages", async () => {
  const { servers } = JSON.parse(
    await readFile(path.join(root, "scripts/navigation/servers.lock.json")),
  );
  assert.deepEqual(Object.keys(servers).sort(), [
    "golang",
    "javascript",
    "kotlin",
    "python",
    "swift",
  ]);
  for (const server of Object.values(servers)) {
    assert.ok(
      server.version && server.license && server.prerequisites && server.entry,
    );
    assert.ok(server.inputs.length);
    assert.deepEqual(server.architectures, ["arm64", "x64"]);
  }
});
test("packaging detects modified, additional and symlinked navigation resources", async (t) => {
  const { treeDigest } = await import("../navigation/package.mjs");
  const dir = await temp(t, "nav-seal-");
  await writeFile(path.join(dir, "server"), "one");
  const seal = await treeDigest(dir);
  await writeFile(path.join(dir, "server"), "two");
  assert.notEqual(await treeDigest(dir), seal);
  await writeFile(path.join(dir, "server"), "one");
  await writeFile(path.join(dir, "helper"), "extra");
  assert.notEqual(await treeDigest(dir), seal);
  await symlink("server", path.join(dir, "link"));
  await assert.rejects(treeDigest(dir), /link|regular/i);
});
test("unverified archive bytes are never extracted", async () => {
  const { verifyArchive } = await import("../navigation/stage.mjs");
  assert.throws(
    () => verifyArchive(Buffer.from("tampered"), "sha256:" + "0".repeat(64)),
    /integrity/i,
  );
});

test("packaging refuses missing or unqualified language trees before copying to the bundle", async (t) => {
  const { assertDistributable } = await import("../navigation/package.mjs");
  const { mkdir } = await import("node:fs/promises");
  const dir = await temp(t, "nav-distribution-");
  await assert.rejects(assertDistributable(dir), /language|entry/i);
  await mkdir(path.join(dir, "kotlin"));
  await assert.rejects(assertDistributable(dir), /unqualified|kotlin/i);
});

test("normal packaging skips navigation provisioning unless opted in", async () => {
  const { execFileSync } = await import("node:child_process");
  const env = { ...process.env, GOGA_BUILD_NAVIGATION: "" };
  const out = execFileSync(
    process.execPath,
    [path.join(root, "scripts/navigation/stage.mjs"), "--if-enabled"],
    { env, encoding: "utf8", timeout: 5000 },
  );
  assert.match(out, /skip/i);
});

test("local-only Kotlin candidates cannot enter normal, CI or distributable builds", async () => {
  const { assertLocalKotlinBuild } =
    await import("../navigation/local-kotlin.mjs");
  const env = { GOGA_BUILD_NAVIGATION: "1", GOGA_LOCAL_KOTLIN_CANDIDATE: "1" };
  assert.doesNotThrow(() => assertLocalKotlinBuild({ targets: [] }, env));
  for (const options of [
    { targets: [{ name: "dmg" }] },
    { targets: [{ name: "zip" }] },
    {},
  ])
    assert.throws(() => assertLocalKotlinBuild(options, env), /local/i);
  for (const bad of [
    { GOGA_BUILD_NAVIGATION: "0" },
    { CI: "true" },
    { npm_lifecycle_event: "package:release" },
  ])
    assert.throws(
      () => assertLocalKotlinBuild({ targets: [] }, { ...env, ...bad }),
      /local/i,
    );
});
test("packaged qualification rejects unsigned/non-Goga bundles before probing an executable", async (t) => {
  const { qualificationApp } =
    await import("../navigation/qualification-app.mjs");
  const { mkdir } = await import("node:fs/promises");
  const work = await temp(t, "nav-app-proof-"),
    app = path.join(work, "Synthetic.app");
  await mkdir(path.join(app, "Contents", "Resources", "navigation-runtimes"), {
    recursive: true,
  });
  await mkdir(path.join(app, "Contents", "MacOS"), { recursive: true });
  await writeFile(
    path.join(app, "Contents", "MacOS", "Goga Desktop"),
    "fixture",
  );
  let ops = [];
  const run = (bin, args) => {
    ops.push(bin);
    if (bin.includes("codesign")) return "";
    return args[1].includes("CFBundleIdentifier")
      ? "local.goga.desktop"
      : "Goga Desktop";
  };
  const context = await qualificationApp(app, run);
  assert.ok(
    context.assets.endsWith(
      "Synthetic.app/Contents/Resources/navigation-runtimes",
    ),
  );
  assert.ok(
    context.nodeRuntime.endsWith("Synthetic.app/Contents/MacOS/Goga Desktop"),
  );
  assert.ok(ops[0].includes("codesign"));
  await assert.rejects(
    qualificationApp(app, () => {
      throw Error("unsigned");
    }),
    /unsigned/,
  );
  await assert.rejects(
    qualificationApp(app, (bin) =>
      bin.includes("codesign") ? "" : "other.product",
    ),
    /Goga/,
  );
});

test(
  "missing five-language candidate is an explicit failed qualification, never a skipped success",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const { spawnSync } = await import("node:child_process");
    const empty = await temp(t, "nav-no-kotlin-");
    for (const args of [[], ["--drafts"]]) {
      const proc = spawnSync(
        process.execPath,
        [path.join(root, "scripts/navigation/qualify.mjs"), ...args, "kotlin"],
        {
          cwd: root,
          encoding: "utf8",
          timeout: 10000,
          env: {
            ...process.env,
            NAVIGATION_APP: "",
            NAVIGATION_ASSET_ROOT: empty,
            NAVIGATION_KOTLIN_CANDIDATE: process.execPath,
          },
        },
      );
      assert.equal(proc.status, 1, proc.stderr);
      const report = JSON.parse(proc.stdout);
      assert.equal(report.packaged, false);
      assert.equal(report.signatureVerified, false);
      assert.deepEqual(
        report.rows.map((r) => [r.language, r.pass]),
        [["kotlin", false]],
      );
      assert.match(report.rows[0].error, /verified sibling|ENOENT/);
    }
  },
);
