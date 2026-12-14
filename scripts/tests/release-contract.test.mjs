import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { parse } from "yaml";
import { spawnSync } from "node:child_process";
const load = async (name) =>
  parse(
    await readFile(
      new URL(`../../.github/workflows/${name}.yml`, import.meta.url),
      "utf8",
    ),
  );
const pins = new Set([
  "actions/setup-go@924ae3a1cded613372ab5595356fb5720e22ba16",
  "actions/cache@5a3ec84eff668545956fd18022155c47e93e2684",
  "actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683",
  "actions/setup-node@49933ea5288caeca8642d1e84afbd3f7d6820020",
  "actions/upload-artifact@ea165f8d65b6e75b540449e92b4886f43607fa02",
  "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093",
]);
test("CI and release use pinned actions, read-only builds and explicit native-test disable", async () => {
  for (const name of ["ci", "intel-tests", "release"]) {
    const w = await load(name);
    assert.deepEqual(w.permissions, { contents: "read" });
    for (const [id, j] of Object.entries(w.jobs)) {
      const ceilings = name === "release" && id === "build"
        ? j.strategy.matrix.include.map(row => row.buildMinutes) : [j["timeout-minutes"]];
      assert.ok(ceilings.every(n => Number.isInteger(n) && n > 0 && n <= 60));
      for (const s of j.steps)
        if (s.uses) {
          assert.ok(pins.has(s.uses), s.uses);
          if (s.uses.startsWith("actions/checkout@"))
            assert.equal(s.with["persist-credentials"], false);
        }
      if (id !== "publish" && id !== "complete") {
        assert.notEqual(j.permissions?.contents, "write");
        if (id !== "verify-ci")
          assert.equal(j.env.GOGA_TOPIC_READONLY_CLI, "/nonexistent/disabled");
        const commands = j.steps.map((s) => s.run ?? "").join("\n");
        const required =
          id === "verify-ci"
            ? [
                "scripts/verify-release-ci.mjs",
                "scripts/release-version.mjs --check",
                "git merge-base --is-ancestor",
              ]
            : id === "git-compatibility"
              ? [
                  "npm ci",
                  "node scripts/test-git-compatibility.mjs",
                  "scripts/test-summary.mjs",
                ]
              : ["tests", "workspace-tests", "remaining-tests"].includes(id)
                ? [
                    "npm ci",
                    "--testTimeout=15000",
                    name === "ci" ? "--maxWorkers=3" : "--maxWorkers=1",
                    "scripts/test-summary.mjs",
                  ]
                : name === "release" && id === "build"
                  ? [
                      "scripts/release-step.mjs install",
                      "scripts/release-step.mjs build",
                    ]
                  : ["npm ci", "npm run build"];
        for (const command of required)
          assert.ok(commands.includes(command), `${name}: ${command}`);
      }
    }
  }
});
test("both packaged F12 checks install the pinned Go project SDK before navigating", async () => {
  const lock = JSON.parse(await readFile(new URL("../../scripts/navigation/servers.lock.json", import.meta.url), "utf8"));
  const version = lock.servers.golang.inputs[0].toolchain.replace(/^go/, "");
  for (const [config, name] of [["ci", "claude-packaged-contract"], ["release", "build"]]) {
    const job = (await load(config)).jobs[name];
    const setup = job.steps.findIndex(s => s.uses?.startsWith("actions/setup-go@"));
    const verify = job.steps.findIndex(s => s.run?.includes("NAVIGATION_GO_BINARY="));
    assert.ok(setup >= 0 && setup < verify, config + ": missing native project SDK before F12");
    assert.equal(job.steps[setup].with["go-version"], version);
    assert.equal(job.steps[setup].with.cache, false);
  }
});
test("release gates native two-architecture builds and narrowly scoped publisher", async () => {
  const w = await load("release");
  assert.deepEqual(w.on.push.tags, ["v*"]);
  assert.equal(w.concurrency["cancel-in-progress"], false);
  assert.deepEqual(w.jobs.build.strategy.matrix.include, [
    {
      arch: "arm64",
      runner: "macos-15",
      buildMinutes: 60, verifyMinutes: 35,
    },
    {
      arch: "x64",
      runner: "macos-15-intel",
      buildMinutes: 40, verifyMinutes: 12,
    },
  ]);
  assert.equal(w.jobs.publish.needs, "build");
  assert.deepEqual(w.jobs.publish.permissions, {
    contents: "write",
    actions: "read",
  });
  const commands = w.jobs.build.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(commands.includes("git merge-base --is-ancestor"));
  assert.ok(commands.includes("origin/main"));
  assert.ok(commands.includes("uname -m"));
  assert.ok(commands.includes("process.arch"));
  assert.ok(
    commands.indexOf("release-version.mjs --check") <
      commands.indexOf("scripts/release-step.mjs install"),
  );
  assert.ok(
    commands.indexOf("npm run release:version") <
      commands.indexOf("scripts/release-step.mjs build"),
  );
  assert.ok(commands.includes("scripts/verify-dmg.mjs"));
  for (const j of Object.values(w.jobs))
    for (const s of j.steps)
      if (s.run)
        assert.ok(
          !s.run.includes("${{ github.ref"),
          "Tag must be passed via env, not shell interpolation",
        );
});
test("packaging keeps adhoc-only settings and architecture-qualified names", async () => {
  const p = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  assert.equal(p.build.artifactName, "Goga-Desktop-${version}-${arch}.${ext}");
  assert.equal(p.build.mac.identity, null);
  assert.equal(p.build.mac.notarize, false);
  assert.equal(p.build.afterPack, "scripts/sign-local.mjs");
  assert.ok(
    p.build.mac.target.some(
      (t) =>
        t.target === "dmg" &&
        t.arch.includes("arm64") &&
        t.arch.includes("x64"),
    ),
  );
  assert.ok(
    p.build.dmg.contents.some(
      (c) => c.type === "link" && c.path === "/Applications",
    ),
  );
  assert.ok(
    p.scripts["package:release"].includes("CSC_IDENTITY_AUTO_DISCOVERY=false"),
  );
});

test("automatic CI is ARM-only; full Intel is manual and cannot gate a release", async () => {
  const arm = await load("ci"),
    intel = await load("intel-tests");
  assert.deepEqual(Object.keys(intel.on), ["workflow_dispatch"]);
  assert.deepEqual(arm.on.push.branches, ["main"]);
  assert.ok(Object.hasOwn(arm.on, "pull_request"));
  assert.equal(arm.jobs.tests["runs-on"], "macos-15");
  assert.equal(arm.jobs.check["runs-on"], "macos-15");
  assert.deepEqual(arm.jobs.check.needs, ["git-compatibility"]);
  assert.equal(arm.jobs.check.if, "${{ !cancelled() }}");
  for (const command of [
    "npm run test:release",
    "npm run typecheck",
    "npm run build",
  ])
    assert.ok(arm.jobs.check.steps.some((s) => s.run === command));
  assert.equal(intel.jobs.tests["runs-on"], "macos-15-intel");
  assert.equal(intel.jobs.tests.env.EXPECTED_ARCH, "x64");
  assert.equal(intel.jobs.tests.env.GOGA_TEST_PROFILE, "slow-git");
  assert.equal(intel.jobs.tests.env.GOGA_CI_DOMAIN, undefined);
  assert.deepEqual(
    intel.jobs.tests.strategy.matrix.shard,
    [1, 2, 3, 4, 5, 6, 7, 8],
  );
  assert.equal(intel.jobs.check["runs-on"], "macos-15-intel");
  assert.deepEqual(arm.jobs.complete.needs, [
    "tests",
    "workspace-tests",
    "remaining-tests",
    "git-compatibility",
    "check",
    "claude-packaged-contract",
  ]);
  assert.equal(arm.jobs.complete.if, "always()");
  const gate = arm.jobs.complete.steps[0];
  assert.equal(gate.env.RESULTS, "${{ toJSON(needs) }}");
  assert.match(gate.run, /result !== 'success'/);
  assert.match(gate.run, /exit\(1\)/);
  assert.ok(!JSON.stringify(arm).includes("macos-15-intel"));
});
test("both ordinary Claude routes gate the same normal Apple Silicon app build", async () => {
  const { jobs } = await load("ci");
  const contract = jobs["claude-packaged-contract"];
  assert.equal(contract["runs-on"], "macos-15");
  assert.equal(contract.if, undefined, "Contract must also run on pull requests");
  assert.notEqual(contract["continue-on-error"], true);
  assert.ok(jobs.complete.needs.includes("claude-packaged-contract"));
  for (const script of ["electron-builder --mac dir", "node scripts/smoke-claude-contract.mjs", "node scripts/ci-claude-foreground.mjs"]) {
    const step = contract.steps.find(step => step.run?.includes(script));
    assert.ok(step, script);
    assert.equal(step.if, undefined, "Neither required phase may be skipped");
    assert.notEqual(step["continue-on-error"], true);
  }
  const commands = contract.steps.map(step => step.run ?? "").join("\n");
  assert.match(commands, /electron-builder --mac dir --arm64 --publish never/);
  assert.match(commands, /Goga Desktop\.app/);
  assert.match(commands, /\/usr\/bin\/codesign --verify --deep --strict/);
  const prepare=contract.steps.findIndex(s=>s.run?.includes('smoke-claude-contract.mjs "$APP" --prepare-runtime'));
  const foreground=contract.steps.findIndex(s=>s.run?.includes('ci-claude-foreground.mjs "$APP" "$GOGA_CI_CLAUDE_FIXTURE"'));
  const background=contract.steps.findIndex(s=>s.run?.includes('smoke-native-background.mjs "$APP" --all "$GOGA_CI_CLAUDE_FIXTURE"'));
  assert.ok(contract.steps.findIndex(s=>s.run?.includes("electron-builder --mac dir"))<prepare &&
    prepare>=0 && foreground>prepare && background>foreground, "Prepare public binaries once; test every route on the same sealed build");
  assert.equal(commands.split("--prepare-runtime").length,2);
  assert.match(contract.steps[prepare].run,/GOGA_CI_CLAUDE_FIXTURE=%s/);
  assert.doesNotMatch(commands,/--custom-only|\bretry\b/i);
  assert.doesNotMatch(JSON.stringify(contract), /GOGA_CLAUDE_NATIVE_PARITY|GOGA_ASSISTANT_SECONDARY_FIXTURE|continue-on-error/);
});

test("the same signed direct OpenCode route gates ARM CI and all ARM releases, never Intel", async () => {
  const workflow = await load("release"), build = workflow.jobs.build;
  const job = (await load("ci")).jobs["claude-packaged-contract"];
  assert.equal(workflow.on.workflow_dispatch.inputs.native_opencode_candidate, undefined);
  for (const flag of ["GOGA_BUILD_NATIVE_OPENCODE", "GOGA_BUILD_DIRECT_OPENCODE"]) {
    assert.equal(build.env[flag], "${{ matrix.arch == 'arm64' && '1' || '0' }}");
    assert.equal(job.env[flag], "1");
  }
  for (const [j, buildCmd, prepareIf] of [[job, "npm run build", undefined],
    [build, "node scripts/release-step.mjs build", "matrix.arch == 'arm64'"]]) {
    const prep = j.steps.find(s=>s.run === "node scripts/prepare-opencode-native.mjs");
    const compile = j.steps.find(s=>s.run === buildCmd);
    assert.ok(prep && compile && j.steps.indexOf(prep) < j.steps.indexOf(compile));
    assert.equal(prep.if, prepareIf);
    assert.notEqual(prep["continue-on-error"], true);
  }
  const packaged = job.steps.find(s => s.run?.includes("electron-builder --mac dir --arm64"));
  const smoke = job.steps.find(s=>s.run?.includes('node scripts/smoke-opencode-chatgpt.mjs "$APP"'));
  assert.ok(packaged && smoke && job.steps.indexOf(packaged) < job.steps.indexOf(smoke));
  assert.equal(smoke.if, undefined);
  assert.notEqual(smoke["continue-on-error"], true);
});

test("ordinary PR app stages the release navigation profile and exercises cross-file UI before CI succeeds", async () => {
  const { jobs } = await load("ci");
  const job = jobs["claude-packaged-contract"];
  assert.ok(jobs.complete.needs.includes("claude-packaged-contract"));
  assert.equal(job.env.GOGA_BUILD_NAVIGATION, undefined);
  assert.ok(job["timeout-minutes"] >= 35);
  const stage = job.steps.findIndex(s => s.run === "npm run navigation:stage");
  const pack = job.steps.findIndex(s => s.run?.includes("electron-builder --mac dir"));
  const verify = job.steps.findIndex(s => s.run?.includes("overview-navigation-packaged.mjs"));
  assert.ok(stage >= 0 && stage < pack && pack < verify, "stage production defaults, then verify the bundle that was built");
  const smoke = job.steps[verify];
  assert.equal(smoke.shell, "bash");
  assert.match(smoke.run, /command -v go/);
  assert.match(smoke.run, /overview-navigation-packaged\.mjs "\$APP" python/);
  assert.match(smoke.run, /overview-navigation-packaged\.mjs "\$APP" golang/);
  for (const i of [stage, pack, verify]) {
    assert.equal(job.steps[i].if, undefined);
    assert.equal(job.steps[i]["continue-on-error"], undefined);
  }
});

test("domain matrix covers eight areas and complete numbered subgroups", async () => {
  const w = await load("ci"),
    j = w.jobs.tests;
  const manifest = JSON.parse(
    await readFile(new URL("../ci-test-domains.json", import.meta.url), "utf8"),
  );
  const matrix = [
    j,
    w.jobs["workspace-tests"],
    w.jobs["remaining-tests"],
  ].flatMap((job) => job.strategy.matrix.include);
  assert.deepEqual(
    Object.fromEntries(
      Object.keys(manifest).map((domain) => [
        domain,
        matrix.filter((row) => row.domain === domain).length,
      ]),
    ),
    {
      "git-workspace": 3,
      "git-conflicts": 8,
      "git-safety": 1,
      topics: 3,
      terminal: 1,
      launches: 1,
      documents: 1,
      shell: 1,
    },
  );
  assert.deepEqual(
    [...new Set(matrix.map((row) => row.domain))].sort(),
    Object.keys(manifest).sort(),
  );
  for (const domain of Object.keys(manifest)) {
    const rows = matrix.filter((row) => row.domain === domain),
      count = rows[0].count;
    assert.ok(rows.every((row) => row.count === count));
    assert.deepEqual(
      rows.map((row) => row.shard).sort((a, b) => a - b),
      Array.from({ length: count }, (_, i) => i + 1),
    );
  }
  assert.equal(j.env.GOGA_CI_DOMAIN, "${{ matrix.domain }}");
  assert.equal(j.env.TEST_SHARD, "${{ matrix.shard }}/${{ matrix.count }}");
  for (const [name, id] of [
    ["ci", "tests"],
    ["ci", "workspace-tests"],
    ["ci", "remaining-tests"],
    ["intel-tests", "tests"],
  ]) {
    const job = (await load(name)).jobs[id];
    assert.equal(job.strategy["fail-fast"], false);
    assert.notEqual(job["continue-on-error"], true);
    const commands = job.steps.map((s) => s.run ?? "").join("\n");
    for (const expected of [
      name === "ci" ? "--maxWorkers=3" : "--maxWorkers=1",
      "--testTimeout=15000",
      "--reporter=verbose",
      "--reporter=json",
      '--shard="$TEST_SHARD"',
    ])
      assert.ok(commands.includes(expected));
    assert.doesNotMatch(commands, /--(?:exclude|retry|bail|passWithNoTests)/);
    const report = job.steps.find(
      (s) => s.name === "Exact skipped test report",
    );
    assert.equal(report.if, "always()");
    assert.equal(report.env.TEST_OUTCOME, "${{ steps.tests.outcome }}");
    for (const step of job.steps)
      assert.notEqual(step["continue-on-error"], true);
  }
});

test("Vitest shards partition every discovered test file exactly once", async () => {
  const { spawnSync } = await import("node:child_process");
  const { fileURLToPath } = await import("node:url");
  const cwd = fileURLToPath(new URL("../../", import.meta.url));
  // `vitest list --filesOnly` intentionally bypasses sharding. Exercise the
  // configured sequencer used by the real runner against discovered specs.
  for (const count of [4, 8]) {
    const p = spawnSync(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `
    import { createVitest } from 'vitest/node';
    const groups = [];
    let all;
    for (let index = 1; index <= ${count}; index++) {
      const ctx = await createVitest({ watch: false, shard: index + '/${count}' });
      try {
        const specs = await ctx.globTestSpecifications();
        all = specs.map(s => s.moduleId);
        const sequencer = new ctx.config.sequence.sequencer(ctx);
        groups.push((await sequencer.shard(specs)).map(s => s.moduleId));
      } finally { await ctx.close(); }
    }
    console.log(JSON.stringify({ all, shards: groups }));
  `,
      ],
      { cwd, encoding: "utf8", timeout: 30000 },
    );
    assert.equal(p.status, 0, p.stderr);
    const { all, shards } = JSON.parse(p.stdout);
    assert.ok(all.length > 0);
    assert.ok(shards.every((files) => files.length > 0));
    const combined = shards.flat();
    assert.equal(
      new Set(combined).size,
      combined.length,
      "No duplicates between shards",
    );
    assert.deepEqual(
      combined.sort(),
      all.sort(),
      "No omitted test files, including future additions",
    );
  }
});

test("release reuses successful exact-commit CI and never reruns the full suite", async () => {
  const w = await load("release");
  assert.equal(w.jobs.tests, undefined);
  const gate = w.jobs["verify-ci"];
  assert.ok(gate);
  assert.deepEqual(gate.permissions, { contents: "read", actions: "read" });
  const gateCommands = gate.steps.map((s) => s.run ?? "").join("\n");
  assert.ok(gateCommands.includes("node scripts/verify-release-ci.mjs"));
  assert.ok(gateCommands.includes("git merge-base --is-ancestor"));
  assert.equal(w.jobs.build.needs, "verify-ci");
  const all = Object.values(w.jobs)
    .flatMap((j) => j.steps.map((s) => s.run ?? ""))
    .join("\n");
  assert.doesNotMatch(all, /npm test|vitest run|--shard/);
  assert.doesNotMatch(all, /npm run test:release|npm run typecheck/);
  assert.match(all, /verify-dmg\.mjs.*--ui/);
  const steps = w.jobs.publish.steps;
  const check = steps.findIndex((s) =>
    (s.run ?? "").includes("verify-release-ci.mjs"),
  );
  const publish = steps.findIndex((s) =>
    (s.run ?? "").includes("publish-release.mjs publish"),
  );
  assert.ok(
    check >= 0 && check < publish,
    "Recheck CI before creating the release",
  );
  assert.equal(w.jobs.publish.permissions.actions, "read");
});

test("lower Git compatibility is isolated, checksummed and required in addition to all domains", async () => {
  const workflow = await load("ci");
  const j = workflow.jobs["git-compatibility"];
  assert.ok(j, "Additional lower-Git job required");
  assert.equal(j.strategy, undefined);
  assert.equal(j.env.GOGA_COMPAT_SHARD, undefined);
  assert.equal(j["runs-on"], "macos-15");
  assert.equal(j.env.GOGA_TEST_PROFILE, "slow-git");
  assert.notEqual(j["continue-on-error"], true);
  const commands =
    j.steps.map((s) => s.run ?? "").join("\n") +
    (await readFile(new URL("../build-ci-git.sh", import.meta.url), "utf8"));
  assert.match(commands, /git-2\.45\.2\.tar\.xz/);
  assert.match(
    commands,
    /51bfe87eb1c02fed1484051875365eeab229831d30d0cec5d89a14f9e40e9adb/,
  );
  assert.match(commands, /shasum -a 256 -c/);
  assert.match(commands, /\$RUNNER_TEMP/);
  assert.doesNotMatch(
    commands,
    /sudo|brew (?:install|unlink|link)|--retry|continue-on-error/,
  );
  assert.match(commands, /node scripts\/test-git-compatibility\.mjs/);
  assert.ok(workflow.jobs.complete.needs.includes("git-compatibility"));
  const report = j.steps.find((s) => s.name === "Compatibility test report");
  assert.equal(report.if, "always()");
  assert.match(report.run, /test-summary.mjs work\/git-compatibility.json/);
});

test("both native releases use only bounded packaged viability smoke, with no repeated regression or types", async () => {
  const w = await load("release"),
    steps = w.jobs.build.steps;
  const commands = steps.map((s) => s.run ?? "").join("\n");
  assert.doesNotMatch(
    commands,
    /npm (?:test|run (?:test:release|typecheck))|vitest|--shard/,
  );
  assert.equal(w.jobs.build.env.GOGA_TEST_PROFILE, undefined);
  assert.equal(w.jobs.build["timeout-minutes"], "${{ matrix.buildMinutes }}");
  for (const phase of ["install", "build", "package"])
    assert.ok(commands.includes("node scripts/release-step.mjs " + phase));
  const smoke = steps.find((s) => (s.run ?? "").includes("verify-dmg.mjs"));
  assert.equal(smoke.if, undefined);
  assert.equal(smoke["timeout-minutes"], "${{ matrix.verifyMinutes }}");
  const {dmgWorkBudgetMs} = await import("../verify-dmg.mjs");
  for (const row of w.jobs.build.strategy.matrix.include) {
    const ms = dmgWorkBudgetMs({ui:true,directOpenCode:row.arch === "arm64"});
    assert.ok(row.verifyMinutes * 60_000 >= ms + 20_000 + 60_000,
      row.arch + ": retain the independent detach budget plus time to write diagnostics and copy the verified artifact");
    assert.ok(row.buildMinutes - row.verifyMinutes >= 25, row.arch + ": leave room for cold packaging");
  }
  assert.equal(smoke.shell, "bash"); // explicit errexit/pipefail before copying an artifact
  assert.equal(smoke["continue-on-error"], undefined);
  assert.equal(w.jobs.build["continue-on-error"], undefined);
  assert.equal(w.jobs.build.env.GOGA_BUILD_NAVIGATION, undefined, "qualify the default installer, not the extended developer candidate");
  assert.match(smoke.run, /command -v go/);
  assert.match(smoke.run, /node scripts\/verify-dmg\.mjs "release\/Goga-Desktop-\$VERSION-\$EXPECTED_ARCH\.dmg" "\$EXPECTED_ARCH" --ui\s*\n/);
  assert.ok(smoke.run.indexOf("verify-dmg.mjs") < smoke.run.indexOf("cp "));
  const dmgUpload = steps.find(s => s.uses?.startsWith("actions/upload-artifact@") && s.with.name === "dmg-${{ matrix.arch }}");
  assert.ok(dmgUpload && steps.indexOf(dmgUpload) > steps.indexOf(smoke));
  assert.equal(dmgUpload.if, undefined, "only verified DMGs may reach publish");
  assert.equal(dmgUpload.with["if-no-files-found"], "error");
  const diagnostics = steps.find(
    (s) => s.name === "Upload release diagnostics",
  );
  assert.equal(diagnostics.if, "always()");
  assert.equal(diagnostics.with.name, "release-diagnostics-${{ matrix.arch }}");
  assert.equal(diagnostics.with.path, "work/release-report/");
  const cache = steps.find((s) => s.name === "Cache verified tool downloads");
  assert.ok(cache.with.key.includes("runner.arch"));
  assert.ok(cache.with.key.includes("package-lock.json"));
  assert.ok(cache.with.key.includes("steps.toolchain.outputs.key"));
  assert.match(cache.with.path, /downloads\/electron/);
  assert.match(cache.with.path, /home\/\.electron-gyp/);
  assert.doesNotMatch(cache.with.path, /node_modules|app\.asar|release-report/);
  for (const name of ["verify-ci", "publish"])
    assert.ok(!w.jobs[name].steps.some((s) => s.with?.cache === "npm"));
});

test("expensive domains start before short domains without skipping checks on a failed dependency", async () => {
  const w = await load("ci"),
    priority = w.jobs.tests,
    remaining = w.jobs["remaining-tests"];
  assert.equal(priority.needs, undefined);
  assert.deepEqual(
    priority.strategy.matrix.include.map((row) => row.domain),
    [
      "git-conflicts",
      "git-conflicts",
      "git-conflicts",
      "git-conflicts",
      "git-conflicts",
      "git-conflicts",
      "git-conflicts",
      "git-conflicts",
      "topics",
      "topics",
      "topics",
    ],
  );
  assert.equal(priority.env.GOGA_TEST_PROFILE, "slow-git");
  assert.equal(w.jobs["git-compatibility"].needs, undefined);
  assert.deepEqual(w.jobs["workspace-tests"].needs, ["git-compatibility"]);
  assert.equal(w.jobs["workspace-tests"].if, "${{ !cancelled() }}");
  assert.equal(w.jobs["workspace-tests"].env.GOGA_TEST_PROFILE, "slow-git");
  assert.deepEqual(w.jobs["workspace-tests"].strategy.matrix.include, [
    { domain: "git-workspace", shard: 1, count: 3 },
    { domain: "git-workspace", shard: 2, count: 3 },
    { domain: "git-workspace", shard: 3, count: 3 },
  ]);
  assert.deepEqual(remaining.needs, ["check"]);
  assert.equal(remaining.if, "${{ !cancelled() }}");
  assert.equal(remaining.env.GOGA_TEST_PROFILE, "default");
  for (const job of [
    priority,
    remaining,
    w.jobs["workspace-tests"],
    w.jobs.check,
  ]) {
    assert.equal(job["timeout-minutes"], 15);
    assert.notEqual(job["continue-on-error"], true);
  }
  assert.equal(w.jobs["git-compatibility"]["timeout-minutes"], 18);
  assert.notEqual(w.jobs["git-compatibility"]["continue-on-error"], true);
});


test("manual release validation cannot publish and still requires exact-commit CI", async () => {
  const w = await load("release");
  assert.equal(w.on.workflow_dispatch.inputs.validation_tag.required, true);
  assert.equal(w.on.workflow_dispatch.inputs.validation_tag.type, "string");
  assert.equal(w.env.RELEASE_TAG, "${{ github.event_name == 'workflow_dispatch' && inputs.validation_tag || github.ref_name }}");
  assert.equal(w.jobs.publish.if, "${{ github.event_name == 'push' && startsWith(github.ref, 'refs/tags/v') }}");
  assert.equal(w.jobs.build.needs, "verify-ci");
  for (const name of ["verify-ci", "build"]) {
    const job = w.jobs[name];
    assert.equal(job.steps.find(s => s.uses?.startsWith("actions/checkout@")).with.ref, "${{ github.sha }}");
    assert.equal(job.permissions?.contents ?? w.permissions.contents, "read");
  }
  assert.ok(w.jobs["verify-ci"].steps.some(s => s.run === "node scripts/verify-release-ci.mjs"));
  assert.ok(w.jobs.publish.steps.some(s => s.run === "node scripts/verify-release-ci.mjs"));
});

test("release admission permits only real tags or non-publishing main validation", async () => {
  const w = await load("release");
  const sha = "a".repeat(40);
  for (const name of ["verify-ci", "build"]) {
    const admission = w.jobs[name].steps.find(s => s.run?.includes("git merge-base --is-ancestor")).run;
    const fakeGit = `git() {
      case "$*" in
        "rev-parse HEAD") printf '%s\\n' "$GITHUB_SHA";;
        "rev-parse $RELEASE_TAG^{commit}") printf '%s\\n' "$TAG_SHA";;
        "merge-base --is-ancestor $GITHUB_SHA origin/main") test "$MAIN_ANCESTRY" = yes;;
        *) return 88;;
      esac
    }
`;
    const run = (event, ref, extra = {}) => spawnSync("/bin/bash", ["-e", "-c", fakeGit + admission], {
      env: {PATH: process.env.PATH, RELEASE_TAG: "v0.1.51", GITHUB_SHA: sha, TAG_SHA: sha,
        MAIN_ANCESTRY: "yes", GITHUB_EVENT_NAME: event, GITHUB_REF: ref, ...extra},
      cwd: new URL("../..", import.meta.url), encoding: "utf8",
    }).status;
    assert.equal(run("push", "refs/tags/v0.1.51"), 0, name);
    assert.equal(run("workflow_dispatch", "refs/heads/main"), 0, name);
    assert.notEqual(run("workflow_dispatch", "refs/heads/other"), 0, name);
    assert.notEqual(run("workflow_dispatch", "refs/tags/v0.1.51"), 0, name);
    assert.notEqual(run("push", "refs/heads/main"), 0, name);
    assert.notEqual(run("pull_request", "refs/heads/main"), 0, name);
    assert.notEqual(run("push", "refs/tags/v0.1.51", {TAG_SHA: "b".repeat(40)}), 0, name);
    assert.notEqual(run("workflow_dispatch", "refs/heads/main", {MAIN_ANCESTRY: "no"}), 0, name);
    assert.notEqual(run("workflow_dispatch", "refs/heads/main", {RELEASE_TAG: "main"}), 0, name);
  }
});

test("release cache uses runtime environment, not unsupported runner context in job env", async () => {
  const w = await load("release");
  for (const job of Object.values(w.jobs))
    assert.doesNotMatch(JSON.stringify(job.env ?? {}), /\$\{\{[^}]*\brunner\./);
  const steps = w.jobs.build.steps;
  const setup = steps.findIndex(s => s.run?.includes('ELECTRON_BUILDER_CACHE=$RUNNER_TEMP/goga-release-builder-cache'));
  const cache = steps.findIndex(s => s.uses?.startsWith("actions/cache@"));
  assert.ok(setup >= 0 && setup < cache);
  assert.ok(steps[setup].run.includes('>> "$GITHUB_ENV"'));
  assert.ok(steps[cache].with.path.includes('${{ env.ELECTRON_BUILDER_CACHE }}'));
});

test("approved Goga application icon is portable and included in packaging and runtime builds", async () => {
  const p = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  assert.equal(p.build.mac.icon, "resources/icon.icns");
  assert.equal(p.scripts["icon:generate"], "sh scripts/generate-icon.sh");
  const generator = await readFile(
    new URL("../generate-icon.sh", import.meta.url),
    "utf8",
  );
  assert.match(generator, /swiftc -module-cache-path/);
  assert.match(generator, /trap 'rm -rf/);
  const png = await readFile(
    new URL("../../resources/icon.png", import.meta.url),
  );
  assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
  assert.equal(png.readUInt32BE(16), 1024);
  assert.equal(png.readUInt32BE(20), 1024);
  assert.equal(png[25], 6, "PNG must preserve transparent corners");
  const icns = await readFile(
    new URL("../../resources/icon.icns", import.meta.url),
  );
  assert.equal(icns.toString("ascii", 0, 4), "icns");
  assert.equal(icns.readUInt32BE(4), icns.length);
  const svg = await readFile(
    new URL("../../resources/icon.svg", import.meta.url),
    "utf8",
  );
  assert.match(svg, /viewBox="0 0 1024 1024"/);
  assert.match(svg, /#20d4bf/);
  assert.match(svg, /#e4ebf6/);
  assert.match(svg, /#0d1323/);
  assert.doesNotMatch(svg, /<text|font-family|<image|href=/);
  const build = await readFile(
    new URL("../build-main.mjs", import.meta.url),
    "utf8",
  );
  assert.match(
    build,
    /copyFile\("resources\/icon.png", "dist-electron\/assets\/icon.png"\)/,
  );
  assert.doesNotMatch(build, /swift|generate-icon/);
  assert(p.build.files.includes("dist-electron/**"));
  const main = await readFile(
    new URL("../../src/main/index.ts", import.meta.url),
    "utf8",
  );
  assert.match(main, /installApplicationIcon\(app, __dirname\)/);
  assert.match(main, /icon,/);
  assert(
    main.indexOf("installApplicationIcon(app, __dirname)") >
      main.indexOf(".whenReady()"),
  );
});

// CVE-2026-115570: keep the TLS certificate fix in the shipped runtime.
test("release runtime is pinned to patched Electron in manifest and lockfile", async () => {
  const p = JSON.parse(
    await readFile(new URL("../../package.json", import.meta.url), "utf8"),
  );
  const lock = JSON.parse(
    await readFile(new URL("../../package-lock.json", import.meta.url), "utf8"),
  );
  assert.equal(p.devDependencies.electron, "44.9.1");
  assert.equal(lock.packages[""].devDependencies.electron, "44.9.1");
  assert.equal(lock.packages["node_modules/electron"].version, "44.9.1");
});

test("each selectable connection must present signed-app approval, Docker and file receipts to the blocking job",async()=>{
  const {openCodeRoutes,claudeRoutes}=await import("../native-tool-contract-routes.mjs");
  // Derive the expected matrix from the real connection selector. A new selectable
  // mode cannot silently ship without a row; an unavailable agent is not a pass.
  const {build}=await import("esbuild"), {fileURLToPath}=await import("node:url");
  const {outputFiles:[form]}=await build({stdin:{
    contents:'export {names,agentModes} from "./src/renderer/assistant/connection-form-model";',
    resolveDir:fileURLToPath(new URL("../../",import.meta.url))},platform:"node",format:"esm",bundle:true,write:false});
  const {names,agentModes}=await import("data:text/javascript;base64,"+Buffer.from(form.text).toString("base64"));
  const selectable=Object.keys(names).flatMap(agent=>agentModes(agent,true,true)
    .map(mode=>mode==="api" || mode==="local"?agent+"-"+mode:mode)).sort();
  assert.deepEqual([...claudeRoutes,...openCodeRoutes].sort(),selectable);
  const job=(await load("ci")).jobs["claude-packaged-contract"];
  const steps=job.steps, summary=steps.findIndex(s=>s.run?.includes("node scripts/verify-native-bash-evidence.mjs"));
  const claudeJob=steps.findIndex(s=>s.run?.includes("node scripts/ci-claude-foreground.mjs"));
  const openJob=steps.findIndex(s=>s.run?.includes("node scripts/smoke-opencode-chatgpt.mjs"));
  assert.ok(claudeJob>=0 && openJob>=0 && summary>claudeJob && summary>openJob);
  for(const i of [claudeJob,openJob,summary]){
    assert.equal(steps[i].if,undefined); assert.notEqual(steps[i]["continue-on-error"],true);
    assert.doesNotMatch(steps[i].run,/--custom-only|\|\|\s*true/);
  }
  const required=["chatgpt","codex-api","codex-local","codex-custom","qwen-api","qwen-local","opencode-api","opencode-local"];
  assert.deepEqual(openCodeRoutes,required); assert.deepEqual(claudeRoutes,["claude-account","claude-custom","claude-api","claude-local"]);
  assert.ok(steps[openJob].run.includes("for provider in "+required.join(" ")+";"));
  assert.ok(steps[openJob].run.includes('smoke-opencode-chatgpt.mjs "$APP" "$provider"'));
  assert.ok(steps[claudeJob].run.includes('node scripts/smoke-demo.mjs --embedded --claude-app "$APP" || failed=1'),
    "The embedded Claude restart probe must use the same signed app and block the job on failure");
  assert.ok(steps[openJob].run.trimEnd().endsWith('exit "$failed"'),"A failing provider must still fail the job");
  const {nativeBashSummary}=await import("../verify-native-bash-evidence.mjs");
  const autoEvidence={starts:["docker","pipeline"],exitCodes:[0,0],outputInTools:true};
  const makeCheck={command:"make check",review:{rejectStarts:0,approveStarts:1},auto:{manualDecisions:0,starts:1},
    dockerConnections:{reject:0,approve:1,auto:1},exitCodes:[0,0],outputInTools:true};
  const observed={makeCheck,nativeShell:{confirmedCommands:3,rejectedCommands:3,exitCodes:[0,0,17],outputInTools:true},
    directDocker:"docker version",sharedRead:true,sharedPatch:true};
  const signedCandidate="f".repeat(64);
  const liveSteering={scope:"primary",mode:"auto",sends:1,admittedBeforeResponse:2,receivedInOrder:true,modelRequests:2,bashStarts:1,reopened:true};
  const demonstration={attaches:2,reviewReject:0,reviewApprove:1,auto:1,originalTabPresent:true,savedOutput:true};
  const diagramScreenshot={bashStarts:1,readStarts:1,imagesReceived:1,liveDiagram:true,visualProof:true,
    finalSaved:true,reopened:true,manualDecisions:0,autoImageBytes:800000};
  const finalization=["inlineImageRejected","inlineImage","inlineImageAuto"].map((scenario,i)=>({scenario,issued:1,
    decisionCards:i===2?0:1,approvals:i===1?1:0,imagesReceived:i===0?0:1,upstreamFollowUps:1,savedCompleted:i===0?0:1,
    finalSaved:true,...(i===2&&{autoImageBytes:800000}),...(i===1&&{resumedRequests:1,resumedFinalSaved:true})}));
  finalization.push({scenario:"diagramScreenshot",...diagramScreenshot},{scenario:"autoWrite",issued:4,manualDecisions:0,savedCompleted:3,invalidWriteReason:"missing-write-arguments",finalSaved:true},
    {scenario:"reviewWrite",issued:2,manualDecisions:2,savedCompleted:1,finalSaved:true},
    {scenario:"emptyAfterBashReject",issued:1,manualRejections:1,commandStarts:0,assistantReason:"noAnswer",savedState:"cancelled",reopened:true});
  const claude=claudeRoutes.map(auth=>({auth,failures:[],signedCandidate,turn:{...observed,demonstration,finalization,autoShell:{...autoEvidence,manualDecisions:0}}}));
  const opens=required.map(provider=>({...observed,diagramScreenshot,liveSteering,autoFileContents:true,autoShell:{...autoEvidence,manualDecisions:0},provider,signedCandidate,architecture:"arm64",sameNativeSession:true,sameVerifiedExecutable:true,
    readImages:{rejectImages:0,approveImages:1,autoImages:1,autoManualDecisions:0,reopened:true,autoImageBytes:800000,
      formats:[provider==="chatgpt"||provider.startsWith("codex-")?"function_call_output/input_image":"user/image_url"]},
    sdkSeal:"a".repeat(64),nativeTools:["read","shell"]}));
  assert.match(nativeBashSummary(claude,...opens),/qwen-local/);
  for(const row of claude){
    for(const invalid of [undefined,finalization.slice(0,2),[finalization[0],finalization[0],finalization[2]],
      finalization.map((s,i)=>i===1?{...s,resumedFinalSaved:false}:s),finalization.map((s,i)=>i===0?{...s,imagesReceived:1}:s),
      finalization.map((s,i)=>i===1?{...s,decisionCards:2}:s),finalization.map((s,i)=>i===2?{...s,finalSaved:false}:s),finalization.map((s,i)=>i===2?{...s,autoImageBytes:72}:s)]){
      assert.throws(()=>nativeBashSummary(claude.map(r=>r===row?{...r,turn:{...r.turn,finalization:invalid}}:r),...opens),/image/i);
    }
  }
  for(const invalid of [undefined,{...diagramScreenshot,liveDiagram:false},{...diagramScreenshot,visualProof:false},
    {...diagramScreenshot,readStarts:2},{...diagramScreenshot,bashStarts:0},{...diagramScreenshot,manualDecisions:1},
    {...diagramScreenshot,imagesReceived:0},{...diagramScreenshot,reopened:false},{...diagramScreenshot,finalSaved:false},
    {...diagramScreenshot,autoImageBytes:100}]){
    assert.throws(()=>nativeBashSummary(claude,...opens.map((r,i)=>i?r:{...r,diagramScreenshot:invalid})),/diagram/i);
    const incomplete=finalization.filter(x=>x.scenario!=="diagramScreenshot");
    if(invalid) incomplete.push({scenario:"diagramScreenshot",...invalid});
    assert.throws(()=>nativeBashSummary(claude.map((r,i)=>i?r:{...r,turn:{...r.turn,finalization:incomplete}}),...opens),/diagram/i);
  }
  for(const row of opens){
    for(const bad of [undefined,...[{admittedBeforeResponse:0},{admittedBeforeResponse:1},{receivedInOrder:false},
      {sends:2},{modelRequests:3},{bashStarts:2},{reopened:false}].map(change=>({...liveSteering,...change}))]){
      assert.throws(()=>nativeBashSummary(claude,...opens.map(r=>r===row?{...r,liveSteering:bad}:r)),/steer/i);
    }
    const good=row.readImages;
    for(const missing of [undefined,false])
      assert.throws(()=>nativeBashSummary(claude,...opens.map(r=>r===row?{...r,autoFileContents:missing}:r)),/Auto file content/);
    for(const invalid of [undefined,{...good,formats:[]},{...good,formats:[good.formats[0]==="user/image_url"?"function_call_output/input_image":"user/image_url"]},
      {...good,rejectImages:1},{...good,approveImages:0},{...good,autoImages:0},{...good,autoManualDecisions:1},{...good,autoImageBytes:72},{...good,reopened:false}]){
      assert.throws(()=>nativeBashSummary(claude,...opens.map(r=>r===row?{...r,readImages:invalid}:r)),/image/i);
    }
  }
  for (const row of claude) for(const kind of ["autoWrite","reviewWrite"]){
    for (const invalid of [
      finalization.filter(s=>s.scenario!==kind),[...finalization,finalization.find(s=>s.scenario===kind)],
      ...(kind==="autoWrite"?[finalization.map(s=>s.scenario===kind?{...s,invalidWriteReason:"operation-failed"}:s)]:[]),
      ...[{manualDecisions:1},{issued:0},{savedCompleted:0},{finalSaved:false}].map(change=>
        finalization.map(s=>s.scenario===kind?{...s,...change}:s)),
    ]) assert.throws(()=>nativeBashSummary(claude.map(r=>r===row?{...r,turn:{...r.turn,finalization:invalid}}:r),...opens),/write/i);
  }
  for(const row of claude){
    for(const invalid of [finalization.filter(s=>s.scenario!=="emptyAfterBashReject"),...[
      {commandStarts:1},{issued:2},{manualRejections:0},{reopened:false},{assistantReason:"unknown"},{savedState:"completed"}
    ].map(change=>finalization.map(s=>s.scenario==="emptyAfterBashReject"?{...s,...change}:s))]){
      assert.throws(()=>nativeBashSummary(claude.map(r=>r===row?{...r,turn:{...r.turn,finalization:invalid}}:r),...opens),/empty-turn/i);
    }
  }
  for(const bad of [undefined,{...demonstration,attaches:0},{...demonstration,reviewReject:1},
    {...demonstration,auto:0},{...demonstration,originalTabPresent:false},{...demonstration,savedOutput:false}]){
    const first={...claude[0],turn:{...claude[0].turn,demonstration:bad}};
    assert.throws(()=>nativeBashSummary([first,...claude.slice(1)],...opens),/demonstration/);
  }
  for(const rows of [opens.slice(1),[opens[1],...opens.slice(1)]]) assert.throws(()=>nativeBashSummary(claude,...rows));
  assert.throws(()=>nativeBashSummary(claude.slice(1),...opens));assert.throws(()=>nativeBashSummary([claude[1],...claude.slice(1)],...opens));
  for(const bad of [undefined, {...autoEvidence,starts:["docker"]}, {...autoEvidence,exitCodes:[0,1]},
    {...autoEvidence,outputInTools:false}, {...autoEvidence,manualDecisions:1}]) {
    assert.throws(()=>nativeBashSummary(claude, {...opens[0],autoShell:bad}, ...opens.slice(1)));
    assert.throws(()=>nativeBashSummary([{...claude[0],turn:{...claude[0].turn,autoShell:bad}},...claude.slice(1)],...opens));
  }
  for(const invalid of [undefined,{...makeCheck,command:"docker version"},{...makeCheck,review:{rejectStarts:1,approveStarts:1}},
    {...makeCheck,review:{rejectStarts:0,approveStarts:2}},{...makeCheck,auto:{manualDecisions:1,starts:1}},
    {...makeCheck,dockerConnections:{reject:0,approve:1,auto:0}},{...makeCheck,exitCodes:[0,1]},
    {...makeCheck,outputInTools:false}]) {
    assert.throws(()=>nativeBashSummary(claude, {...opens[0],makeCheck:invalid}, ...opens.slice(1)));
    assert.throws(()=>nativeBashSummary([{...claude[0],turn:{...claude[0].turn,makeCheck:invalid}},...claude.slice(1)],...opens));
  }
  for(const key of ["sharedRead","sharedPatch","directDocker"]) {
    assert.throws(()=>nativeBashSummary(claude,...opens.map((r,i)=>i===1?{...r,[key]:false}:r)));
    assert.throws(()=>nativeBashSummary(claude.map((r,i)=>i===2?{...r,turn:{...r.turn,[key]:false}}:r),...opens));
  }
  assert.throws(()=>nativeBashSummary([{...claude[0],signedCandidate:"e".repeat(64)},...claude.slice(1)],...opens));
  for (const changed of [{signedCandidate:"e".repeat(64)},{signedCandidate:undefined},{sdkSeal:"b".repeat(64)},{nativeTools:["workspace_read"]},{nativeShell:{...observed.nativeShell,outputInTools:false}},{sameVerifiedExecutable:false}])
    assert.throws(()=>nativeBashSummary(claude, {...opens[0],...changed}, ...opens.slice(1)));
});

test("the ordinary signed ARM64 gate cannot pass on missing native background decisions",async()=>{
  const w=await load("ci"), steps=w.jobs["claude-packaged-contract"].steps;
  const s=steps.find(s=>s.run?.includes("scripts/smoke-native-background.mjs"));
  assert.ok(s&&!s.if&&!s["continue-on-error"]&&s.run.includes('"$APP" --all'));
  assert.match(s.run,/scripts\/smoke-assistant-background-quit\.mjs "\$APP"/);
  assert.match(s.run,/scripts\/smoke-assistant-background-quit\.mjs "\$APP" --claude-local "\$GOGA_CI_CLAUDE_FIXTURE"/);
  const cli=new URL("../smoke-native-background.mjs",import.meta.url);
  const help=spawnSync(process.execPath,[cli.pathname,"--help"],{encoding:"utf8"});
  assert.equal(help.status,0);assert.match(help.stdout,/connection/);
  const {checkBackgroundEvidence}=await import(cli);
  const sig="a".repeat(64),routes=["chatgpt","claude-custom"];
  const bg={rejected:1,approved:2,commandStarts:[0,1,1],chatAvailable:true,stopConfirmed:true,quitConfirmed:true,
    naturalExit:{state:"failed",code:37,savedCode:37,starts:1,maskedOutput:true}};
  const reports=[{provider:"chatgpt",background:bg,signedCandidate:sig},
    {auth:"claude-custom",provider:["Bash"],background:bg,signedCandidate:sig,failures:[]}];
  assert.ok(checkBackgroundEvidence(reports,routes,sig));
  for(const invalid of [[],[reports[0],reports[0]],[reports[0],{...reports[1],failures:["stopped before approval"]}],
    [reports[0],{...reports[1],signedCandidate:"b".repeat(64)}],
    [reports[0],{...reports[1],background:{...bg,commandStarts:[1,1,1]}}],
    [reports[0],{...reports[1],background:{...bg,naturalExit:{...bg.naturalExit,code:null}}}],
    [reports[0],{...reports[1],background:{...bg,chatAvailable:false}}]])
    assert.throws(()=>checkBackgroundEvidence(invalid,routes,sig));
});

test("Processes cannot ship without staging its pinned compiler and real signed-bundle checks", async () => {
  const pkg = JSON.parse(await readFile(new URL("../../package.json", import.meta.url), "utf8"));
  for (const hook of ["prepackage", "prepackage:release"])
    assert.match(pkg.scripts[hook], /npm run processes:stage(?: &&|$)/);
  assert.deepEqual(pkg.build.extraResources.find(resource => resource.to === "processes-runtime"), {
    from: "dist-electron/processes-runtime", to: "processes-runtime",
  });
  const ci = await load("ci");
  const steps = ci.jobs["claude-packaged-contract"].steps;
  const index = fragment => steps.findIndex(step => (step.run || "").includes(fragment));
  const stage = index("npm run processes:stage"), pack = index("electron-builder --mac dir");
  const signature = index("codesign --verify"), qualify = index("npm run processes:qualify");
  assert.ok(stage >= 0 && stage < pack && pack < signature && signature < qualify);
  for (const step of [steps[stage], steps[qualify]])
    assert.equal(step["continue-on-error"], undefined);
  assert.match(steps[qualify].run, /npm run processes:qualify -- "\$APP\/Contents\/Resources\/processes-runtime"/);
  assert.match(steps[qualify].run, /npm run processes:smoke -- "\$APP"/);
  assert.ok(index("npm run processes:schema-ui") >= 0);
});
