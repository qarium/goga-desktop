import { test } from "node:test";
import assert from "node:assert/strict";
import {
  createVerificationRoot,
  validateMetadata,
  verifyInstalledOpenCodeSkills,
  verifyPackagedNavigation,
  verifyMountedProcesses,
  withMountedDmg,
} from "../verify-dmg.mjs";
import { createHash } from "node:crypto";
import { appendFile, cp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { readOpenCodeSkillTree } from "../../src/host/assistant/opencode-bundled-skills.mjs";

test("the signed SDK must contain the exact skills from this checkout, not a consistent older seal", async (t) => {
  const root = await createVerificationRoot();
  t.after(() => rm(root,{recursive:true,force:true}));
  const skills = join(root,"skills");
  await cp(new URL("../../resources/assistant/skills/",import.meta.url), skills, {recursive:true});
  const hash = bytes => createHash("sha256").update(bytes).digest("hex");
  async function reseal() {
    const {assets} = await readOpenCodeSkillTree(skills);
    const files = [...assets].map(([path,bytes]) => ({path,bytes:bytes.length,sha256:hash(bytes)}));
    const seal = JSON.stringify({files});
    await writeFile(join(root,"integrity.json"),seal);
    return hash(seal);
  }
  const seal = await reseal();
  const registry = JSON.parse(await readFile(join(skills,"registry.json"),"utf8"));
  assert.deepEqual(await verifyInstalledOpenCodeSkills(root,seal), registry.skills.map(x=>x.id));
  const id = "goga-demonstration";
  await appendFile(join(skills,id,"SKILL.md"), "\nOlder but correctly sealed instructions.\n");
  await assert.rejects(verifyInstalledOpenCodeSkills(root,await reseal()),/release source/);
  await rm(join(skills,id),{recursive:true});
  registry.skills = registry.skills.filter(x=>x.id!==id);
  await writeFile(join(skills,"registry.json"),JSON.stringify(registry)+"\n");
  await assert.rejects(verifyInstalledOpenCodeSkills(root,await reseal()),/release source/);
});

const correct = {
  arch: "arm64",
  version: "1.2.3-rc.1",
  shortVersion: "1.2.3-rc.1",
  bundleVersion: "1.2.3-rc.1",
  rendererVersion: true,
  terminalNativeLoaded: true,
  signature: "Signature=adhoc\n",
  macho: "arm64",
};
test("valid native adhoc artifact metadata", () =>
  assert.doesNotThrow(() => validateMetadata(correct, "v1.2.3-rc.1", "arm64")));
for (const [field, value] of Object.entries({
  arch: "x64",
  version: "0.0.0",
  shortVersion: "0.0.0",
  bundleVersion: "0.0.0",
  rendererVersion: false,
  terminalNativeLoaded: false,
  signature: "Authority=Developer ID Application\n",
  macho: "arm64 x86_64",
}))
  test(`reject wrong ${field}`, () =>
    assert.throws(() =>
      validateMetadata({ ...correct, [field]: value }, "v1.2.3-rc.1", "arm64"),
    ));
test("mount readonly without Finder and always detach on verification failure", async () => {
  const calls = [];
  const run = async (...args) => {
    calls.push(args);
    return { stdout: "", stderr: "" };
  };
  await assert.rejects(
    withMountedDmg(
      "/tmp/test.dmg",
      "/tmp/mount",
      async () => {
        throw Error("verification failed");
      },
      run,
    ),
    /verification failed/,
  );
  assert.deepEqual(calls[0][1], [
    "attach",
    "-readonly",
    "-nobrowse",
    "-noautoopen",
    "-mountpoint",
    "/tmp/mount",
    "/tmp/test.dmg",
  ]);
  assert.deepEqual(calls.at(-1)[1], ["detach", "/tmp/mount"]);
});
test("mount cleanup retries forced detach and does not ignore failure", async () => {
  const calls = [];
  const run = async (command, args) => {
    calls.push(args);
    if (args[0] === "detach") throw Error("busy");
    return { stdout: "", stderr: "" };
  };
  await assert.rejects(
    withMountedDmg("/tmp/test.dmg", "/tmp/mount", async () => {}, run),
    /busy/,
  );
  assert.deepEqual(calls.at(-1), ["detach", "-force", "/tmp/mount"]);
});

test("partial attach failure still attempts detach", async () => {
  const calls = [];
  const run = async (_command, args) => {
    calls.push(args);
    if (args[0] === "attach") throw Error("attach failed");
    return { stdout: "", stderr: "" };
  };
  await assert.rejects(
    withMountedDmg(
      "/tmp/test.dmg",
      "/tmp/mount",
      async () => assert.fail("must not verify"),
      run,
    ),
    /attach failed/,
  );
  assert.deepEqual(calls.at(-1), ["detach", "/tmp/mount"]);
});
test("UI smoke invokes the real mounted executable through Node controller and requires its receipt", async (t) => {
  const { runPackagedUI } = await import("../verify-dmg.mjs");
  assert.equal(typeof runPackagedUI, "function");
  const { mkdtemp, mkdir, writeFile, rm } = await import("node:fs/promises");
  const root = await mkdtemp("/private/tmp/goga-receipt-test-");
  t.after(() => rm(root, { recursive: true, force: true }));
  let calls = 0;
  const command = async (file, args, options) => {
    calls++;
    assert.equal(file, process.execPath);
    assert.ok(
      options.env,
      "Node controller must not inherit caller environment",
    );
    assert.equal(options.env.NODE_OPTIONS, undefined);
    assert.equal(options.env.NODE_PATH, undefined);
    assert.equal(options.env.ELECTRON_RUN_AS_NODE, undefined);
    assert.equal(options.env.GITHUB_TOKEN, undefined);
    assert.ok(args[0].endsWith("/scripts/packaged-app-smoke.mjs"));
    assert.deepEqual(args.slice(1), [
      "/mounted/Goga Desktop.app/Contents/MacOS/Goga Desktop",
      root,
      "1.2.3",
      "arm64",
      "/mounted/Goga Desktop.app/Contents/Resources/app.asar",
    ]);
    await mkdir(root + "/report");
    await writeFile(
      root + "/report/packaged-app-smoke.json",
      JSON.stringify({
        schemaVersion: 1,
        kind: "real-packaged-app",
        version: "1.2.3",
        arch: "arm64",
        outcome: "passed",
        elapsedMs: 100,
        exit: { code: 0, signal: null },
        phases: Object.fromEntries(
          ["startup", "settings", "git", "terminal", "shutdown"].map((name) => [
            name,
            { outcome: "passed", elapsedMs: 10 },
          ]),
        ),
      }),
    );
  };
  await runPackagedUI(
    "/mounted/Goga Desktop.app/Contents/MacOS/Goga Desktop",
    root,
    "1.2.3",
    "arm64",
    "/mounted/Goga Desktop.app/Contents/Resources/app.asar",
    command,
  );
  assert.equal(calls, 1);
  const { unlink } = await import("node:fs/promises");
  await unlink(root + "/report/packaged-app-smoke.json");
  await assert.rejects(
    runPackagedUI("/exe", root, "1.2.3", "arm64", "/asar", async () => {}),
    /ENOENT|receipt/i,
  );
});

test("diagnostics copy only bounded allowlisted regular files, never profiles or repositories", async (t) => {
  const { collectSmokeDiagnostics } = await import("../verify-dmg.mjs");
  const { mkdtemp, mkdir, writeFile, readFile, symlink, rm } =
    await import("node:fs/promises");
  const dir = await mkdtemp("/private/tmp/goga-diagnostics-test-");
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = dir + "/fixture",
    dest = dir + "/artifacts";
  await mkdir(root + "/report", { recursive: true });
  await writeFile(root + "/report/app-stderr.log", "bounded");
  await writeFile(root + "/report/credentials.json", "must not upload");
  await collectSmokeDiagnostics(root, dest);
  assert.equal(await readFile(dest + "/app-stderr.log", "utf8"), "bounded");
  await assert.rejects(readFile(dest + "/credentials.json"), /ENOENT/);
  await symlink(
    root + "/report/credentials.json",
    root + "/report/failure.png",
  );
  await assert.rejects(
    collectSmokeDiagnostics(root, dir + "/other"),
    /regular|symlink|diagnostic/i,
  );
});

test("disposable verification root canonicalizes symlinked temp ancestors", async (t) => {
  const { mkdtemp, mkdir, symlink, realpath, lstat, rm } =
    await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const path = await import("node:path");
  const fixture = await mkdtemp(
    path.join(await realpath(tmpdir()), "goga-temp-root-test-"),
  );
  t.after(() => rm(fixture, { recursive: true, force: true }));
  const actualParent = path.join(fixture, "actual");
  await mkdir(path.join(actualParent, "nested"), { recursive: true });
  const linkedParent = path.join(fixture, "alias");
  await symlink(actualParent, linkedParent);
  const root = await createVerificationRoot(path.join(linkedParent, "nested"));
  assert.equal(
    root,
    await realpath(root),
    "Disposable HOME parent must be canonical before app noSymlinks checks",
  );
  assert.equal(path.dirname(root), path.join(actualParent, "nested"));
  for (
    let current = root;
    current !== path.dirname(current);
    current = path.dirname(current)
  ) {
    assert.equal((await lstat(current)).isSymbolicLink(), false, current);
  }
});

test("packaged runtime smoke loads the native terminal addon without launching a shell", async () => {
  const { readFile } = await import("node:fs/promises");
  const script = await readFile(
    new URL("../verify-dmg.mjs", import.meta.url),
    "utf8",
  );
  assert.match(script, /require\(p.join\(root,'node_modules','node-pty'\)\)/);
  assert.match(script, /terminalNativeLoaded/);
  assert.doesNotMatch(script, /pty\.spawn\(/);
});

test("timed-out normal detach reserves time for forced detach within the cleanup budget", async () => {
  const { createDmgCleanup } = await import("../verify-dmg.mjs");
  let now = 0;
  const calls = [];
  const cleanup = createDmgCleanup({
    now: () => now,
    run: async (_file, args, options) => {
      calls.push({ args, timeout: options.timeout });
      if (!args.includes("-force")) {
        now += options.timeout + 1000;
        throw Error("normal detach timed out");
      }
      return { stdout: "", stderr: "" };
    },
  });
  await withMountedDmg(
    "/tmp/synthetic.dmg",
    "/tmp/synthetic-mount",
    async () => {},
    async () => ({}),
    cleanup,
  );
  assert.deepEqual(
    calls.map((c) => c.timeout),
    [8000, 10000],
  );
  assert.deepEqual(calls[1].args, ["detach", "-force", "/tmp/synthetic-mount"]);
  now = 20000;
  await assert.rejects(
    cleanup("hdiutil", ["detach", "-force", "/tmp/synthetic-mount"]),
    /deadline/,
  );
});

const navigationReceipts = {
  python: ["use.py", "module.py", "deliver"],
  golang: ["main.go", "lib/exports.go", "Deliver"],
};
function navigationResult(language) {
  const [source, target, selected] = navigationReceipts[language];
  return { language, arch: "arm64", packaged: true, back: source, realF12: source + " → " + target,
    selected, configReads: 1, sourceFilesUnchanged: true };
}

test("mounted app must resolve both the Python and Go definition in another file", async () => {
  const app = "/tmp/mount/Goga Desktop.app", calls = [];
  const receipts = await verifyPackagedNavigation(app, "arm64", "/tmp/disposable", async (exe, args, options) => {
    calls.push(args.at(-1));
    assert.equal(exe, process.execPath);
    assert.ok(args[0].endsWith("/overview-navigation-packaged.mjs"));
    assert.equal(args[1], app);
    assert.equal(options.env.HOME, "/tmp/disposable/home");
    assert.ok(!Object.hasOwn(options.env, "GOGA_BUILD_NAVIGATION"));
    return { stdout: JSON.stringify(navigationResult(args.at(-1))) };
  });
  assert.deepEqual(calls, ["python", "golang"]);
  assert.deepEqual(receipts.map(receipt => receipt.realF12), ["use.py → module.py", "main.go → lib/exports.go"]);
});

test("mounted app verification cannot pass with a Go same-file fallback", async () => {
  await assert.rejects(verifyPackagedNavigation("/tmp/mount/Goga Desktop.app", "arm64", "/tmp/disposable",
    async (_exe, args) => {
      const result = navigationResult(args.at(-1));
      if (result.language === "golang") result.realF12 = "main.go → main.go";
      return { stdout: JSON.stringify(result) };
    }), /golang/);
});

test("direct OpenCode release smoke must exercise the mounted application and failures propagate", async () => {
  const { verifyMountedOpenCodeProviders } = await import("../verify-dmg.mjs");
  const app = "/private/tmp/release-fixture/mount/Goga Desktop.app";
  const root = "/private/tmp/release-fixture", env = { HOME: root };
  let calls = 0;
  const failing = async (file,args,options) => {
    calls++;
    assert.equal(file, process.execPath);
    assert.equal(args.length, 3);
    assert.match(args[0], /\/scripts\/smoke-opencode-chatgpt\.mjs$/);
    assert.equal(args[1], app);
    assert.deepEqual(options, {cwd:root, env, timeout:180_000});
    throw Error("offline smoke failed");
  };
  await assert.rejects(verifyMountedOpenCodeProviders(app, root, env, failing), /offline smoke failed/);
  assert.equal(calls, 1);
  const providers = [];
  await assert.rejects(verifyMountedOpenCodeProviders(app,root,env,async (file,args,options) => {
    assert.equal(file,process.execPath);
    assert.equal(args[1],app);
    assert.equal(options.cwd,root);
    providers.push(args.slice(2));
    if(args[2]==="opencode-local") throw Error("Qwen did not use OpenCode");
  }), /Qwen did not use OpenCode/);
  const {openCodeRoutes}=await import("../native-tool-contract-routes.mjs");
  assert.deepEqual(providers,openCodeRoutes.map(id=>[id]));
});

test("mounted verification reserves time for all serial route contracts without taking the UI or unmount allowance", async () => {
  const {createDmgWorkBudget, dmgWorkBudgetMs, verifyMountedOpenCodeProviders} = await import("../verify-dmg.mjs");
  const {openCodeRoutes} = await import("../native-tool-contract-routes.mjs");
  let now = 0;
  const invocations = [];
  const budget = createDmgWorkBudget({ui:true,directOpenCode:true},{
    now: () => now,
    run: async (_file,args,{timeout}) => {
      invocations.push([args.at(-1),timeout]);
      now += timeout - 1; // valid on a slow runner; no retries or concurrent routes
      return {};
    }
  });
  assert.equal(dmgWorkBudgetMs({ui:true,directOpenCode:false}), 580_000);
  await verifyMountedOpenCodeProviders("/fixture/Goga Desktop.app","/fixture",{},budget.run);
  assert.deepEqual(invocations,openCodeRoutes.map(id => [id,180_000]));
  assert.ok(budget.check() >= 580_000, "separate allowance for signature, SDK, UI, Processes and navigation");
  await budget.run("next",["ui"]);
  assert.equal(invocations.at(-1)[1],90_000, "ordinary commands retain their limit");
  now = dmgWorkBudgetMs({ui:true,directOpenCode:true});
  await assert.rejects(budget.run("overdue",["navigation"]), /deadline/i);
});

test("mounted Processes qualification uses the shipped runtime and signed UI, never a staged build or real profile", async (t) => {
  const app = "/private/tmp/mounted DMG/Goga Desktop.app", root = await createVerificationRoot();
  t.after(() => rm(root, {recursive:true,force:true}));
  const calls = [];
  const receipt = {ok:true, sourcesRewrittenBySwitch:0, yamlEditors:3};
  assert.deepEqual(await verifyMountedProcesses(app, root, async (node,args,options) => {
    assert.equal(node, process.execPath);
    assert.equal(options.cwd, root);
    assert.equal(options.env.HOME, join(root,"home"));
    assert.equal(options.env.TMPDIR, root);
    calls.push(args);
    return {stdout:JSON.stringify(receipt)};
  }), receipt);
  assert.match(calls[0][0], /processes\/qualify\.mjs$/);
  assert.equal(calls[0][1], join(app, "Contents/Resources/processes-runtime"));
  assert.match(calls[1][0], /processes\/packaged\.mjs$/);
  assert.equal(calls[1][1], app);
  await assert.rejects(verifyMountedProcesses(app,root,async () => ({stdout:'{"ok":false}'})),/real UI transaction/);
});

test("Processes: a stalled UI fails once at its last checkpoint and leaves no disposable profile", async (t) => {
  const { runPackagedProcesses } = await import("../processes/packaged-supervisor.mjs");
  const { readdir } = await import("node:fs/promises");
  const base = await createVerificationRoot();
  t.after(() => rm(base, {recursive:true,force:true}));
  let attempts = 0;
  const stages = [];
  await assert.rejects(runPackagedProcesses("/fixture.app", {base, report: s => stages.push(s),
    command: async (_exe, args, options) => {
      attempts++;
      assert.equal(args[2], "--owned");
      assert.equal(options.timeout, 90_000);
      await writeFile(join(args[3], "test-profile"), "synthetic");
      options.onStderr(Buffer.from("processes-stage:first-"));
      options.onStderr(Buffer.from("page\nprocesses-stage:untrusted-value\n"));
      throw Error("Smoke command timed out");
    }}), /^Error: Processes smoke timed out at stage: first-page$/);
  assert.deepEqual(stages, ["first-page"]);
  assert.equal(attempts, 1);
  assert.deepEqual(await readdir(base), []);
});
