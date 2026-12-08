// Required release-candidate check. This uses production composition loaded from
// the ASAR in a disposable environment. No app flags, account login, or private
// profile data are used. Account is stopped before inference; Custom executes
// stock tools inside a managed topic against a deterministic Anthropic provider.
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { copyFile, chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { tmpdir, userInfo } from "node:os";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import { isolatedEnvironment, assertDisposableRoot } from "./packaged-app-smoke.mjs";
import { runSmokeCommand } from "./smoke-command.mjs";

import { createCustomTurn, initial } from "./claude-custom-turn-fixture.mjs";

const desktopBroker = "goga_desktop";
const ownDiagnostics = "read_desktop_diagnostics";
const providerDiagnostics = "mcp__" + desktopBroker + "__" + ownDiagnostics;
const nativeWorkspace = ["AskUserQuestion", "Bash", "Edit", "Glob", "Grep", "Read", "Skill", "Write"];
const question = "Ordinary Claude contract fixture: read and find the marker in the root Dockerfile, then use Bash to edit it after approval.";
const customBase = "https://models.example.org/anthropic";
const fixtureAccount = "06f4c9ee-6572-4f95-8022-06c203507f93";
const safeName = (value) => typeof value === "string" && /^[A-Za-z0-9_.-]{1,100}$/.test(value);

function inspect(auth, record, requests, workspace, lastPhase) {
  const failures = [];
  if (!record) return { auth, failures: ["No acknowledged ACP session for this ordinary workspace route (" + lastPhase + ")"] };
  const native = record.nativeTools ?? [];
  const desktop = record.desktopTools;
  const mcpServers = record.mcpServers;
  const missing = nativeWorkspace.filter((name) => !native.includes(name));
  if (missing.length) failures.push("Native tools missing: " + missing.join(", "));
  if (record.cwd !== workspace) failures.push("ACP cwd is not the selected project repository");
  const legacy = desktop.filter((name) => name !== ownDiagnostics);
  if (legacy.length) failures.push("Desktop broker advertises: " + legacy.join(", "));
  if (mcpServers.length > 1 || mcpServers.some(name => name !== desktopBroker))
    failures.push("Unexpected ACP MCP registrations: " + mcpServers.join(", "));
  if (mcpServers.length && (desktop.length !== 1 || desktop[0] !== ownDiagnostics))
    failures.push("An ACP MCP server is registered without the diagnostics-only catalogue");
  if (!mcpServers.length && desktop.length)
    failures.push("Desktop tools declared without a registered ACP MCP server");
  if (auth === "claude-custom") {
    if (!requests.length) failures.push("No foreground Anthropic Messages tool declaration observed");
    for (const names of requests) {
      const missingAtProvider = [...nativeWorkspace, "WebSearch", "WebFetch"].filter((name) => !names.includes(name));
      if (missingAtProvider.length)
        failures.push("Model input lacks native tools: " + missingAtProvider.join(", "));
      const foreign = names.filter(name => name.startsWith("mcp__") && name !== providerDiagnostics);
      if (foreign.length) failures.push("Model input contains disallowed MCP tools: " + foreign.join(", "));
      if (names.includes(providerDiagnostics) && !mcpServers.includes(desktopBroker))
        failures.push("Model input declares Desktop diagnostics without the registered Desktop broker");
    }
  }
  return { auth, native, desktop, mcpServers, ...(auth === "claude-custom" && { provider: [...new Set(requests.flat())].sort() }),
    workspaceCwd: record.cwd === workspace, failures: [...new Set(failures)] };
}

function bundlePaths(bundle) {
  const contents = path.join(bundle, "Contents");
  const resourcesPath = path.join(contents, "Resources");
  return {
    resourcesPath, appPath: path.join(resourcesPath, "app.asar"),
    executable: path.join(contents, "MacOS", "Goga Desktop"),
  };
}

export async function runClaudeToolContract({ host, paths, root, runtimeFixture, customOnly = false }) {
  const owned = await lstat(root);
  assert.equal(await realpath(root), root);
  assert.match(path.basename(root), /^goga-claude-packaged-contract-[A-Za-z0-9]{6}$/);
  assert.ok(owned.isDirectory() && (owned.mode & 0o077) === 0 && owned.uid === process.getuid(),
    "Expected an owned private qualification root");
  const { HostService, DesktopStateStore, createDesktopAssistant, createPrivateClaudeInstaller } = host;
  for (const api of [HostService, DesktopStateStore, createDesktopAssistant, createPrivateClaudeInstaller])
    assert.equal(typeof api, "function", "Missing production acceptance export");
  const home = path.join(root, "app-home"), data = path.join(root, "app-data");
  const project = path.join(root, "project");
  const accountConfig = path.join(root, "account");
  for (const dir of [project, accountConfig]) await mkdir(dir, { mode: 0o700 });
  execFileSync("/usr/bin/git", ["init", "-q", "-b", "main", project], { stdio: "ignore" });
  await writeFile(path.join(project, "public.txt"), "Synthetic project only.\n", { flag: "wx" });
  await writeFile(path.join(project, "Dockerfile"), initial, { flag: "wx" });
  const git = (...args) => execFileSync("/usr/bin/git", ["-C", project, ...args], { stdio: "ignore" });
  git("add", "--", "public.txt", "Dockerfile");
  git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "-c", "core.hooksPath=/dev/null",
    "commit", "--no-gpg-sign", "-qm", "Synthetic input");
  const scope = "claude-production-contract";
  await new DesktopStateStore(home, data).addProject({ id: scope, name: "Claude production contract", path: project });

  const privateRoot = path.join(data, "assistant-private-runtimes");
  const installer = createPrivateClaudeInstaller(privateRoot);
  try {
    if (runtimeFixture) {
      // Optional local optimization: copy ONLY the public pinned binaries.
      // The production installer verifies both immutable file pins after copy.
      const pin = JSON.parse(await readFile(new URL("../resources/assistant/distributions/private-claude-standalone.json", import.meta.url), "utf8"));
      const slot = path.join(privateRoot, pin.id);
      await mkdir(privateRoot, { mode: 0o700 });
      await mkdir(slot, { mode: 0o700 });
      for (const { name } of pin.files) {
        const target = path.join(slot, name);
        await copyFile(path.join(runtimeFixture, name), target);
        await chmod(target, 0o500);
      }
      assert.equal((await installer.status()).state, "installed", "Incorrect standalone fixture digest");
    } else {
      assert.equal(await installer.install(), "installed", "Could not install the pinned standalone Claude");
    }
  } finally {
    await installer.close();
  }
  const service = new HostService({ home, dataDir: data });
  const record = await service.createTopicContext({ projectId: scope, year: "2026", branch: "normal-claude-topic", baseRef: "HEAD" });
  const { projectId, year, topic, branch, contextId, revision } = record;
  const topicRef = { projectId, year, topic, branch, contextId, revision };
  const { path: cwd } = await service.assistantWorkingDirectory(topicRef, await service.assistantOwner(topicRef));
  assert.notEqual(cwd, project, "Fixture must use the actual topic");
  // Never execute Docker/Goga from the host. The fake CLI checks which Docker
  // would run and fails closed if the project's synthetic bin is not first.
  const fixtureBin = path.join(root, "project's bin");
  await mkdir(fixtureBin, { mode: 0o700 });
  const docker = path.join(fixtureBin, "docker"), goga = path.join(fixtureBin, "fixture-goga");
  await writeFile(docker, '#!/bin/sh\n[ "$*" = "pipeline postmortems:review --info" ] || exit 92\nprintf "PROJECT_DOCKER_PATH_OK\\n"\n', { mode: 0o500 });
  await writeFile(goga, `#!/bin/sh\n[ "$(command -v docker)" = "${docker}" ] || { echo "project Docker not found in PATH" >&2; exit 91; }\nexec docker "$@"\n`, { mode: 0o500 });
  const store = new DesktopStateStore(home, data), settings = await store.read(scope);
  await store.save(scope, { ...settings.value, executable: goga, env: [
    { key: "PATH", value: fixtureBin + ":/usr/bin:/bin", runtime: false, secret: false },
  ] }, settings.version);
  const turn = createCustomTurn({ cwd, project });
  const routes = customOnly ? ["claude-custom"] : ["claude-account", "claude-custom"];
  let turnFailure;
  const responses = [];
  const sessions = new Map();
  const phases = new Map();
  let current;
  const assistant = await createDesktopAssistant({
    ...paths, home, userData: data, packaged: true, privateRuntimeRoot: privateRoot, service,
    crypto: { seal: value => Buffer.from(value).toString("base64"), open: value => Buffer.from(value, "base64").toString() },
    // Admit one empty disposable config directory at the ordinary authorization
    // boundary, then stop before Account can ask Anthropic a model question.
    nativeClaude: {
      has: async id => id === fixtureAccount,
      assertConnected: async id => {
        assert.equal(id, fixtureAccount);
        return { home, configDirectory: accountConfig, username: userInfo().username };
      },
    },
    observeClaudeSession: record => {
      assert.equal(record.auth, current.auth);
      assert.ok(record.nativeTools?.every(safeName) ?? true);
      assert.ok(record.desktopTools.every(safeName));
      assert.ok(record.mcpServers.every(safeName));
      sessions.set(record.auth, record);
      phases.set(record.auth, "acknowledged session");
      if (record.auth === "claude-account") {
        // The ordinary cancel method aborts at ingress, synchronously before
        // transport can cross from acknowledged session setup into inference.
        void assistant.cancel(current.handle, current.generation, current.token).catch(() => {});
      }
    },
    customUpstream: async (url, options) => {
      const endpoint = customBase + "/v1/messages";
      assert.ok(String(url) === endpoint || String(url) === endpoint + "/count_tokens");
      const raw = String(options?.body);
      if (String(url) === endpoint + "/count_tokens") return Response.json({ input_tokens: 42 });
      const packet = JSON.parse(raw);
      const foreground = Array.isArray(packet.messages) &&
        packet.messages.some(message => message.role === "user" && JSON.stringify(message.content).includes(question));
      if (foreground) {
        const names = (packet.tools ?? []).map(({ name }) => name);
        assert.ok(names.every(safeName));
        responses.push(names);
      }
      return turn.respond(packet, foreground);
    },
  });
  try {
    for (const auth of routes) {
      try {
        phases.set(auth, "save connection");
        const connection = await assistant.saveConnection(auth === "claude-account"
          ? { name: "Account fixture", agent: "claude", auth, claudeNativeAccountId: fixtureAccount, endpoint: "", model: "" }
          : { name: "Custom fixture", agent: "claude", auth, endpoint: customBase, model: "glm-5.4" });
        phases.set(auth, "open project chat");
        const selected = auth === "claude-custom" ? topicRef : scope;
        const chat = await assistant.open(selected, connection.id);
        const token = randomUUID();
        current = { auth, handle: chat.handle, generation: chat.generation, token };
        phases.set(auth, "start project turn");
        const prompt = { question, intent: "screen.help", attachments: [] };
        if (auth === "claude-custom") {
          await turn.exercise(assistant, chat, token, prompt);
          turn.saved(await assistant.open(selected, connection.id));
        } else {
          await assistant.send(chat.handle, chat.generation, prompt, token);
        }
      } catch (err) {
        // Account is intentionally cancelled. Dropped Custom turns always fail.
        if (auth === "claude-custom") turnFailure = String(err?.message ?? err).slice(0, 600);
      }
    }
  } finally {
    assistant.dispose();
    await service.dispose();
  }
  return routes.map(auth => {
    const report = inspect(auth, sessions.get(auth), responses, auth === "claude-custom" ? cwd : project, phases.get(auth));
    if (auth === "claude-custom") {
      report.turn = turn.report;
      if (turnFailure) report.failures.push(turnFailure);
    }
    return report;
  });
}

async function main() {
  assert.equal(process.platform, "darwin", "Native macOS required");
  assert.equal(process.arch, "arm64", "Apple Silicon required");
  const args = process.argv.slice(2);
  const customOnly = args.at(-1) === "--custom-only";
  if (customOnly) args.pop();
  const [bundleArg, fixtureArg, ...unexpected] = args;
  if (bundleArg === "--inside") {
    const [root, bundle, runtimeFixture] = unexpected;
    assert.ok(root && bundle && unexpected.length <= 3);
    assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
    const paths = bundlePaths(bundle);
    assert.equal(await realpath(process.execPath), paths.executable, "Packaged app executable required");
    assert.equal(process.env.HOME, path.join(root, "app-home"));
    assert.equal(process.env.TMPDIR, path.join(root, "app-tmp"));
    assert.equal(process.env.GOGA_DESKTOP_DATA_DIR, path.join(root, "app-data"));
    const require = createRequire(import.meta.url);
    const reports = await runClaudeToolContract({
      host: require(path.join(paths.appPath, "dist-electron", "claude-contract-host.cjs")), paths, root, runtimeFixture, customOnly,
    });
    console.log(JSON.stringify(reports));
    return;
  }
  if (!bundleArg || unexpected.length) throw Error("Usage: node scripts/smoke-claude-contract.mjs '/path/Goga Desktop.app' [pinned public runtime fixture] [--custom-only]");
  const bundle = await realpath(bundleArg);
  assert.ok(bundle.endsWith(".app"));
  const { executable, appPath } = bundlePaths(bundle);
  assert.ok((await lstat(executable)).isFile() && (await lstat(appPath)).isFile(), "Real Goga bundle required");
  const runtimeFixture = fixtureArg ? await realpath(fixtureArg) : undefined;
  const tmp = await realpath(tmpdir());
  if (runtimeFixture)
    assert.ok(runtimeFixture.startsWith(tmp + path.sep) || runtimeFixture.startsWith("/private/tmp/"),
      "A public runtime fixture must be in a temporary directory");
  const root = await mkdtemp(path.join(tmp, "goga-claude-packaged-contract-"));
  try {
    await assertDisposableRoot(root);
    for (const dir of ["app-home", "app-data", "app-tmp"]) await mkdir(path.join(root, dir), { mode: 0o700 });
    const result = await runSmokeCommand(executable,
      [fileURLToPath(import.meta.url), "--inside", "--", root, bundle, ...(runtimeFixture ? [runtimeFixture] : []), ...(customOnly ? ["--custom-only"] : [])], {
        cwd: root, env: { ...isolatedEnvironment(root), ELECTRON_RUN_AS_NODE: "1" },
        timeout: runtimeFixture ? 160_000 : 480_000, maxBuffer: 64_000,
      });
    const reports = JSON.parse(result.stdout);
    assert.deepEqual(reports.map(report => report.auth), customOnly ? ["claude-custom"] : ["claude-account", "claude-custom"],
      "Both ordinary routes must have observed results");
    process.stdout.write(JSON.stringify(reports, null, 2) + "\n");
    if (reports.some(({ failures }) => failures.length)) process.exitCode = 1;
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url))
  await main().catch(error => { console.error(error.message); process.exitCode = 1; });
