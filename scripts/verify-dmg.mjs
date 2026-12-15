import { assertDistributable } from "./navigation/package.mjs";
import { fixtures } from "./navigation/fixtures.mjs";
import { runPackagedProcesses } from "./processes/packaged-supervisor.mjs";
import { smokeBudget } from "./smoke-budget.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { isOpenCodeSkillAsset, readOpenCodeSkillTree } from "../src/host/assistant/opencode-bundled-skills.mjs";
import { runSmokeCommand } from "./smoke-command.mjs";
import {
  mkdtemp,
  mkdir,
  lstat,
  readlink,
  realpath,
  rm,
  rmdir,
  readFile,
  writeFile,
  copyFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { constants } from "node:fs";
import {openCodeRoutes} from "./native-tool-contract-routes.mjs";
import { assertReceipt } from "./packaged-app-smoke.mjs";
import { versionFromTag } from "./release-version.mjs";
const execute = runSmokeCommand;
const run = (file, args, options = {}) =>
  execute(file, args, {
    timeout: 90000,
    maxBuffer: 8 * 1024 * 1024,
    ...options,
  });

export async function verifyInstalledOpenCodeSkills(sdk, expectedSeal) {
  assert.match(expectedSeal ?? "", /^[a-f0-9]{64}$/);
  const seal = await readFile(path.join(sdk,"integrity.json"));
  const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
  assert.equal(sha256(seal),expectedSeal,"Packaged Main and SDK seal must match");
  const bundle = await readOpenCodeSkillTree(path.join(sdk,"skills"));
  assert.ok(bundle,"Missing bundled OpenCode skills");
  const sealed = JSON.parse(seal.toString("utf8")).files.filter(row => isOpenCodeSkillAsset(row.path));
  assert.equal(sealed.length,bundle.assets.size);
  for (const [name,bytes] of bundle.assets) {
    assert.deepEqual(sealed.filter(row => row.path === name),
      [{path:name,bytes:bytes.length,sha256:sha256(bytes)}]);
  }
  // A stale staging tree can be internally consistent and correctly signed.
  // Compare against the release checkout, not another copy inside the package.
  const canonical = await readOpenCodeSkillTree(fileURLToPath(new URL("../resources/assistant/skills", import.meta.url)));
  assert.ok(canonical, "Missing OpenCode skills in release source");
  assert.deepEqual([...bundle.assets.keys()].sort(), [...canonical.assets.keys()].sort(),
    "Packaged OpenCode skill asset set differs from release source");
  for (const [name,bytes] of canonical.assets) {
    assert.ok(bundle.assets.get(name).equals(bytes), "Packaged OpenCode skill differs from release source: " + name);
  }
  return bundle.skills.map(skill => skill.id);
}

export function validateMetadata(data, tag, arch) {
  const version = versionFromTag(tag);
  assert.ok(["arm64", "x64"].includes(arch), "Unsupported architecture");
  assert.equal(
    data.macho.trim(),
    arch === "x64" ? "x86_64" : "arm64",
    "Mach-O must have exactly the expected architecture",
  );
  assert.equal(data.arch, arch, "Native executable process.arch");
  for (const key of ["version", "shortVersion", "bundleVersion"])
    assert.equal(data[key], version, key);
  assert.equal(
    data.rendererVersion,
    true,
    "Built renderer must contain the release version",
  );
  assert.equal(
    data.terminalNativeLoaded,
    true,
    "Packaged terminal native addon must load",
  );
  assert.match(data.signature, /^Signature=adhoc$/m);
  assert.doesNotMatch(
    data.signature,
    /^Authority=/m,
    "Developer ID signing is not permitted",
  );
}
export async function withMountedDmg(
  dmg,
  mountpoint,
  verify,
  command = run,
  cleanupCommand = command,
) {
  // Even partial attach failures reach cleanup; no Finder or user application opens here.
  try {
    await command("/usr/bin/hdiutil", [
      "attach",
      "-readonly",
      "-nobrowse",
      "-noautoopen",
      "-mountpoint",
      mountpoint,
      dmg,
    ]);
    return await verify(mountpoint);
  } finally {
    try {
      await cleanupCommand("/usr/bin/hdiutil", ["detach", mountpoint]);
    } catch {
      await cleanupCommand("/usr/bin/hdiutil", [
        "detach",
        "-force",
        mountpoint,
      ]);
    }
  }
}
export async function createVerificationRoot(parent = tmpdir()) {
  // macOS /var and /tmp may be symlink aliases. Keep application path guards intact.
  return mkdtemp(path.join(await realpath(parent), "goga-dmg-verify-"));
}
/** Keep normal detach from consuming the forced-detach reserve. */
export function createDmgCleanup({ run: command = run, now } = {}) {
  let cleanup;
  return (file, args) =>
    (cleanup ??= smokeBudget(20000, { run: command, now })).run(file, args, {
      timeout: args.includes("-force") ? 10000 : 8000,
    });
}
export async function runPackagedUI(
  executable,
  root,
  version,
  arch,
  asar,
  command,
) {
  await command(
    process.execPath,
    [
      fileURLToPath(new URL("./packaged-app-smoke.mjs", import.meta.url)),
      executable,
      root,
      version,
      arch,
      asar,
    ],
    {
      cwd: root,
      env: {
        PATH: "/usr/bin:/bin:/usr/sbin:/sbin",
        HOME: path.join(root, "home"),
        CFFIXED_USER_HOME: path.join(root, "home"),
        TMPDIR: await realpath(tmpdir()),
        LANG: "en_US.UTF-8",
        LC_ALL: "en_US.UTF-8",
      },
    },
  );
  const file = path.join(root, "report/packaged-app-smoke.json");
  const stat = await lstat(file);
  assert.ok(
    stat.isFile() &&
      !stat.isSymbolicLink() &&
      stat.nlink === 1 &&
      stat.size <= 65536,
    "Invalid packaged smoke receipt",
  );
  const receipt = JSON.parse(await readFile(file, "utf8"));
  assertReceipt(receipt, version, arch);
  return receipt;
}
// The foreground gate runs every route serially. Reserve its full bounded
// runtime without consuming the existing packaging/UI/navigation allowance.
const mountedProviderTimeoutMs = 180_000;
export function dmgWorkBudgetMs({ui, directOpenCode}) {
  // Give the mounted Processes runtime and real editor their own 2 × 90 s.
  return (ui ? 580_000 : 160_000) + (directOpenCode ? openCodeRoutes.length * mountedProviderTimeoutMs : 0);
}
export function createDmgWorkBudget(options, {run: execute = run, now} = {}) {
  return smokeBudget(dmgWorkBudgetMs(options), {
    run: execute, now, maxCommandMs: options.directOpenCode ? mountedProviderTimeoutMs : 90_000,
  });
}
// Use the signed app inside the mounted DMG and a local, deterministic model.
export async function verifyMountedOpenCodeProviders(app, root, env, command) {
  const script = fileURLToPath(new URL("./smoke-opencode-chatgpt.mjs", import.meta.url));
  for (const provider of openCodeRoutes)
    await command(process.execPath,[script,app,provider],{cwd:root,env,timeout:mountedProviderTimeoutMs});
}
// Both native architectures exercise the compiler actually shipped in the DMG,
// then drive the signed UI over normal preload/main IPC in a separate profile.
export async function verifyMountedProcesses(app, root, command) {
  const smoke = name => fileURLToPath(new URL("./processes/" + name, import.meta.url));
  const home = path.join(root, "home");
  const options = {
    cwd: root, timeout: 90_000,
    env: {HOME: home, CFFIXED_USER_HOME: home, TMPDIR: root,
      PATH: process.env.PATH || "/usr/bin:/bin", LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8"},
  };
  await command(process.execPath, [smoke("qualify.mjs"), path.join(app, "Contents/Resources/processes-runtime")], options);
  const stdout = await runPackagedProcesses(app, { command, options, base: root });
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true, "Processes smoke must report a completed real UI transaction");
  assert.equal(result.yamlEditors, 3);
  assert.equal(result.sourcesRewrittenBySwitch, 0);
  return result;
}
// Drive the signed renderer from the mounted release, not an app or servers from the checkout.
export async function verifyPackagedNavigation(app, arch, root, command) {
  const script = fileURLToPath(new URL("./overview-navigation-packaged.mjs", import.meta.url));
  const home = path.join(root, "home");
  const env = {
    PATH: process.env.PATH || "/usr/bin:/bin",
    HOME: home, CFFIXED_USER_HOME: home, TMPDIR: await realpath(tmpdir()),
    LANG: "en_US.UTF-8", LC_ALL: "en_US.UTF-8",
  };
  if (process.env.NAVIGATION_GO_BINARY) {
    assert.ok(path.isAbsolute(process.env.NAVIGATION_GO_BINARY), "Expected an absolute Go SDK path");
    env.NAVIGATION_GO_BINARY = process.env.NAVIGATION_GO_BINARY;
  }
  const receipts = [];
  for (const language of ["python", "golang"]) {
    const fixture = fixtures.find(f => f.language === language);
    const [, , target, , symbol] = fixture.queries.at(-1);
    assert.notEqual(fixture.source, target, "The navigation fixture must cross a file boundary");
    const { stdout } = await command(process.execPath, [script, app, language], { cwd: root, env });
    const receipt = JSON.parse(stdout.trim());
    for (const [field, value] of Object.entries({
      arch, language, packaged: true, sourceFilesUnchanged: true, configReads: 1,
      back: fixture.source, selected: symbol, realF12: fixture.source + " → " + target,
    })) assert.equal(receipt[field], value, language + " navigation: " + field);
    receipts.push(receipt);
  }
  return receipts;
}
const diagnosticNames = [
  "packaged-app-smoke.json",
  "dmg-verification.json",
  "app-stdout.log",
  "app-stderr.log",
  "failure.png",
];
export async function collectSmokeDiagnostics(root, destination) {
  assert.ok(
    path.isAbsolute(destination) && path.normalize(destination) === destination,
    "Absolute diagnostic destination required",
  );
  assert.ok(
    destination !== root && !destination.startsWith(root + path.sep),
    "Diagnostic destination must survive temporary cleanup",
  );
  let cursor = path.parse(destination).root;
  for (const part of destination.slice(cursor.length).split(path.sep)) {
    cursor = path.join(cursor, part);
    try {
      assert.equal(
        (await lstat(cursor)).isSymbolicLink(),
        false,
        "Diagnostic destination symlink",
      );
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }
  await mkdir(destination, { recursive: true });
  for (const name of diagnosticNames) {
    const source = path.join(root, "report", name);
    let stat;
    try {
      stat = await lstat(source);
    } catch (error) {
      if (error.code === "ENOENT") continue;
      throw error;
    }
    assert.ok(
      stat.isFile() &&
        !stat.isSymbolicLink() &&
        stat.nlink === 1 &&
        stat.size <= 4 * 1024 * 1024,
      "Invalid regular diagnostic file",
    );
    await copyFile(
      source,
      path.join(destination, name),
      constants.COPYFILE_EXCL,
    );
  }
}
export async function verifyDmg(
  dmg,
  arch,
  tag,
  {
    ui = false,
    reportDirectory = process.env.GOGA_RELEASE_REPORT_DIR,
    nativeSDK = process.env.GOGA_BUILD_NATIVE_OPENCODE === "1",
    directOpenCode = process.env.GOGA_BUILD_DIRECT_OPENCODE === "1",
  } = {},
) {
  // With the UI enabled, launch two additional offline editor fixtures (one per language).
  assert.ok(!directOpenCode || (nativeSDK && arch === "arm64"), "Direct OpenCode requires the sealed Apple Silicon SDK");
  const budget = createDmgWorkBudget({ui, directOpenCode});
  const command = budget.run;
  // Cleanup gets 20 seconds total, even after the shared work deadline expires.
  const cleanupCommand = createDmgCleanup();
  const version = versionFromTag(tag);
  assert.equal(
    process.platform,
    "darwin",
    "DMG verification requires native macOS",
  );
  assert.equal(
    process.arch,
    arch,
    "Run on the target architecture, not through cross-build",
  );
  assert.equal(path.basename(dmg), `Goga-Desktop-${version}-${arch}.dmg`);
  const stat = await lstat(dmg);
  assert.ok(
    stat.isFile() && stat.size > 0 && stat.nlink === 1,
    "Expected a nonempty regular DMG",
  );
  const root = await createVerificationRoot();
  const mountpoint = path.join(root, "mount"),
    home = path.join(root, "home");
  await mkdir(mountpoint);
  await mkdir(home);
  const env = {
    ...process.env,
    HOME: home,
    CFFIXED_USER_HOME: home,
    TMPDIR: root,
    GOGA_DESKTOP_DATA_DIR: path.join(root, "data"),
    GOGA_TOPIC_READONLY_CLI: "/nonexistent/disabled",
  };
  // Never inherit Node injection flags or an Electron run mode from the caller.
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  delete env.ELECTRON_RUN_AS_NODE;
  const started = performance.now();
  let verified = false;
  let navigation, processes;
  try {
    const result = await withMountedDmg(
      path.resolve(dmg),
      mountpoint,
      async (mounted) => {
        const app = path.join(mounted, "Goga Desktop.app");
        assert.ok(
          (await lstat(app)).isDirectory(),
          "Expected Goga Desktop.app (not a symlink)",
        );
        const applications = path.join(mounted, "Applications");
        assert.ok((await lstat(applications)).isSymbolicLink());
        assert.equal(await readlink(applications), "/Applications");
        const contents = path.join(app, "Contents"),
          executable = path.join(contents, "MacOS", "Goga Desktop"),
          asar = path.join(contents, "Resources", "app.asar");
        assert.ok((await lstat(asar)).isFile(), "Packaged ASAR is required");
        await command("/usr/bin/codesign", [
          "--verify",
          "--deep",
          "--strict",
          app,
        ]);
        const signature = await command("/usr/bin/codesign", [
          "-dv",
          "--verbose=4",
          app,
        ]);
        const macho = await command("/usr/bin/lipo", ["-archs", executable]);
        const plist = (key) =>
          command("/usr/libexec/PlistBuddy", [
            "-c",
            `Print :${key}`,
            path.join(contents, "Info.plist"),
          ]);
        const runtimeScript = `
          const fs=require('node:fs'),p=require('node:path');
          const root=process.env.GOGA_VERIFY_ASAR;
          const pkg=require(p.join(root,'package.json'));
          const pty=require(p.join(root,'node_modules','node-pty'));
          if(typeof pty.spawn!=='function')throw Error('Packaged terminal addon unavailable');
          const playwright=process.env.GOGA_VERIFY_PLAYWRIGHT;
          const playwrightEntry=p.join(playwright,'index.js');
          const playwrightVersion=require(p.join(playwright,'package.json')).version;
          if(!fs.lstatSync(playwrightEntry).isFile() ||
             playwrightVersion!==pkg.dependencies['playwright-core'] ||
             typeof require(playwrightEntry).chromium?.connectOverCDP!=='function')
            throw Error('Packaged Playwright Core SDK unavailable');
          if(fs.existsSync(p.join(root,'node_modules','playwright-core','index.js')))
            throw Error('Unexpected duplicate Playwright Core SDK in ASAR');
          const assets=p.join(root,'dist','assets');
          const texts=fs.readdirSync(assets).filter(n=>n.endsWith('.js')).map(n=>fs.readFileSync(p.join(assets,n),'utf8'));
          const main=fs.readFileSync(p.join(root,'dist-electron','index.cjs'),'utf8');
          console.log(JSON.stringify({terminalNativeLoaded:true,playwrightVersion,arch:process.arch,electron:process.versions.electron,version:pkg.version,rendererVersion:texts.some(t=>t.includes(JSON.stringify(pkg.version))),nativeOpenCodeDirect:main.includes('desktopNativeOpenCodeDirect = true;'),nativeOpenCodeSeal:main.match(/desktopNativeOpenCodeManifestSHA = "([a-f0-9]{64})"/)?.[1]}));`;
        const runtime = await command(executable, ["-e", runtimeScript], {
          env: {
            ...env,
            ELECTRON_RUN_AS_NODE: "1",
            GOGA_VERIFY_ASAR: asar,
            GOGA_VERIFY_PLAYWRIGHT: path.join(contents, "Resources", "assistant-runtimes", "playwright-core"),
          },
          cwd: root,
        });
        const metadata = {
          ...JSON.parse(runtime.stdout.trim()),
          shortVersion: (
            await plist("CFBundleShortVersionString")
          ).stdout.trim(),
          bundleVersion: (await plist("CFBundleVersion")).stdout.trim(),
          macho: macho.stdout,
          signature: signature.stderr + signature.stdout,
        };
        validateMetadata(metadata, tag, arch);
        await assertDistributable(path.join(contents, "Resources", "navigation-runtimes"), "standard");
        if (nativeSDK) {
          assert.equal(arch, "arm64");
          const runtimes = path.join(contents,"Resources/assistant-runtimes");
          await assert.rejects(lstat(path.join(runtimes,"opencode-guest")), { code:"ENOENT" });
          const sdk = path.join(runtimes,"opencode-sdk-arm64");
          await verifyInstalledOpenCodeSkills(sdk,metadata.nativeOpenCodeSeal);
          const inputs = [path.join(sdk,"worker.mjs"),path.join(sdk,"node_modules")];
          for (const smoke of ["denial","add","search","question"]) {
            const script = fileURLToPath(new URL("./assistant-smoke/opencode-sdk-" + smoke + "-smoke.mjs",import.meta.url));
            await command(process.execPath,[script,...inputs,...(smoke === "search" ? [path.join(sdk,"bin/rg")] : [])],{
              cwd: root, env, timeout: 45_000,
            });
          }
        }
        if (directOpenCode) {
          assert.equal(metadata.nativeOpenCodeDirect, true, "Packaged Main did not select the direct OpenCode route");
          await verifyMountedOpenCodeProviders(app, root, env, command);
        }
        if (ui) {
          await runPackagedUI(executable, root, version, arch, asar, command);
          processes = await verifyMountedProcesses(app, root, command);
          navigation = await verifyPackagedNavigation(app, arch, root, command);
        }
        budget.check();
        const result = {
          version,
          arch,
          adhoc: true,
          nativeRuntime: true,
          playwrightCore: metadata.playwrightVersion,
          ...(nativeSDK && { nativeOpenCodeSDK: true }),
          ...(directOpenCode && { directOpenCodeChatGPT: true }),
          packagedUI: ui,
          navigation,
          processes,
          uiRuntime: ui
            ? "real packaged executable; production main/preload/renderer, Git, PTY and normal shutdown"
            : "not tested",
        };
        return result;
      },
      command,
      cleanupCommand,
    );
    verified = true;
    console.log(JSON.stringify(result));
    return result;
  } finally {
    try {
      if (reportDirectory) {
        await mkdir(path.join(root, "report"), { recursive: true });
        await writeFile(
          path.join(root, "report/dmg-verification.json"),
          JSON.stringify({
            version,
            arch,
            outcome: verified ? "passed" : "failed",
            elapsedMs: Math.ceil(performance.now() - started),
            packagedUI: ui,
            expectedDirectOpenCode: directOpenCode,
            navigation,
            processes,
          }) + "\n",
          { mode: 0o600, flag: "wx" },
        );
        await collectSmokeDiagnostics(root, reportDirectory);
      }
    } finally {
      // Do not recursively remove a potentially still-mounted volume after detach failure.
      try {
        await rmdir(mountpoint);
        await rm(root, { recursive: true, force: true });
      } catch (error) {
        console.error(
          `Verification temporary directory retained for manual cleanup: ${root} (${error.code})`,
        );
      }
    }
  }
}
if (
  process.argv[1] &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)
) {
  const [dmg, arch, flag, ...extra] = process.argv.slice(2);
  if (!dmg || !arch || (flag && flag !== "--ui") || extra.length) {
    console.error(
      "Usage: RELEASE_TAG=vX.Y.Z node scripts/verify-dmg.mjs FILE arm64|x64 [--ui]",
    );
    process.exitCode = 1;
  } else
    verifyDmg(dmg, arch, process.env.RELEASE_TAG, {
      ui: flag === "--ui",
    }).catch((error) => {
      console.error(error.message);
      process.exitCode = 1;
    });
}
