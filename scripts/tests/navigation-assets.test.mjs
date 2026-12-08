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

test("downloads the pinned HTTPS archive with bounded retries and does not publish a failed transfer or checksum", async (t) => {
  const { fetchArchive } = await import("../navigation/stage.mjs");
  const { createHash } = await import("node:crypto");
  const { readdir } = await import("node:fs/promises");
  const bytes = Buffer.from("pinned archive");
  const url = "https://registry.npmjs.org/example/-/example.tgz";
  const integrity =
    "sha512-" + createHash("sha512").update(bytes).digest("base64");
  const cache = await temp(t, "nav-download-");
  const file = path.join(cache, "cache.tgz");
  await assert.rejects(
    fetchArchive(url, file, integrity, async (cmd, args) => {
      assert.equal(cmd, "/usr/bin/curl");
      for (const flag of [
        "--fail",
        "--retry",
        "--retry-all-errors",
        "--retry-max-time",
        "--max-time",
        "--proto",
        "--proto-redir",
      ])
        assert.ok(args.includes(flag));
      assert.equal(args.at(-1), url);
      assert.equal(args[args.indexOf("--proto-redir") + 1], "=https");
      await writeFile(args[args.indexOf("--output") + 1], "partial");
      throw Error("interrupted");
    }),
    /interrupted/,
  );
  assert.deepEqual(await readdir(cache), []);
  await assert.rejects(
    fetchArchive(url, file, integrity, async (_cmd, args) =>
      writeFile(args[args.indexOf("--output") + 1], "corrupt"),
    ),
    /integrity/,
  );
  assert.deepEqual(await readdir(cache), []);
  await fetchArchive(url, file, integrity, async (_cmd, args) =>
    writeFile(args[args.indexOf("--output") + 1], bytes),
  );
  assert.deepEqual(await readFile(file), bytes);
});

test("packaging refuses missing or unqualified language trees before copying to the bundle", async (t) => {
  const { assertDistributable } = await import("../navigation/package.mjs");
  const { mkdir } = await import("node:fs/promises");
  const dir = await temp(t, "nav-distribution-");
  await assert.rejects(assertDistributable(dir), /language|entry/i);
  await mkdir(path.join(dir, "kotlin"));
  await assert.rejects(assertDistributable(dir), /unqualified|kotlin/i);
});

test("ordinary packaging stages only Python and Go without opting into a candidate", async () => {
  const { navigationProfile, navigationLanguages } =
    await import("../navigation/package.mjs");
  for (const env of [
    {},
    { GOGA_BUILD_NAVIGATION: "" },
    { GOGA_BUILD_NAVIGATION: "0" },
  ]) {
    assert.equal(navigationProfile(env), "standard");
    assert.deepEqual(navigationLanguages(navigationProfile(env)), [
      "python",
      "golang",
    ]);
  }
  assert.deepEqual(
    navigationLanguages(navigationProfile({ GOGA_BUILD_NAVIGATION: "1" })),
    ["python", "golang", "javascript", "swift"],
  );
  assert.throws(() => navigationLanguages("standrad"), /profile/i);
});

test("a staged profile must contain its exact servers and notices, and another profile cannot package it", async (t) => {
  const { mkdir, cp } = await import("node:fs/promises");
  const {
    copyNavigation,
    stageRoot,
    navigationLanguages,
    assertDistributable,
  } = await import("../navigation/package.mjs");
  const { sealStage } = await import("../navigation/stage.mjs");
  const project = await temp(t, "nav-profile-");
  const arch = "arm64",
    staged = stageRoot(project, arch);
  await mkdir(path.dirname(staged), { recursive: true });
  const { servers } = JSON.parse(
    await readFile(path.join(root, "scripts/navigation/servers.lock.json")),
  );
  async function fake(dir, names) {
    for (const name of names) {
      const row = servers[name];
      for (const f of [row.entry, ...(row.required ?? [])]) {
        await mkdir(path.dirname(path.join(dir, f)), { recursive: true });
        await writeFile(path.join(dir, f), "fixture");
      }
    }
  }
  const narrow = path.join(project, "narrow"),
    wide = path.join(project, "wide");
  await fake(narrow, navigationLanguages("standard"));
  await assertDistributable(narrow, "standard");
  await assert.rejects(assertDistributable(narrow, "extended"), /missing/i);
  await cp(narrow, wide, { recursive: true });
  await fake(wide, ["javascript", "swift"]);
  await assert.rejects(assertDistributable(wide, "standard"), /language/i);
  await sealStage(narrow, staged, arch, "standard");
  await assert.rejects(
    copyNavigation(project, project, arch, "extended"),
    /stale|profile/i,
  );
  await sealStage(wide, staged, arch, "extended");
  await assert.rejects(
    copyNavigation(project, project, arch, "standard"),
    /stale|profile/i,
  );
  await rm(path.join(staged, "python/pyright/LICENSE.txt"));
  await assert.rejects(assertDistributable(staged, "extended"));
  await assert.rejects(
    copyNavigation(project, project, arch, "extended"),
    /stale|corrupt/i,
  );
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
