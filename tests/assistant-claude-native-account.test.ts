import { lstat, mkdtemp, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createClaudeNativeAccount, invokeClaudeAuth } from "../src/host/assistant/claude-native-account";
import { createClaudeNativeAccounts } from "../src/host/assistant/claude-native-accounts";
import { LEGACY_CLAUDE_ACCOUNT_ID } from "../src/shared/assistant";
import { createClaudeWorkspaceBashRunner, isClaudeWorkspaceBashCommand, runClaudeWorkspaceBash } from "../src/host/assistant/claude-workspace-bash";
import standalone from "../resources/assistant/distributions/private-claude-standalone.json";

let root: string;
beforeEach(async () => {
  root = await mkdtemp(path.join(await realpath(tmpdir()), "goga-native-account-test-"));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

async function fixture() {
  const privateRoot = path.join(root, "runtimes");
  const installed = path.join(privateRoot, standalone.id);
  const profile = path.join(root, "claude-account");
  await mkdir(privateRoot, { mode: 0o700 });
  await mkdir(installed, { mode: 0o700 });
  await writeFile(path.join(installed, "claude"), "fixture native", { mode: 0o500 });
  await writeFile(path.join(installed, "claude-agent-acp"), "fixture adapter", { mode: 0o500 });
  const verifyRuntime = vi.fn(async (source: string) => {
    const directory = path.join(source, standalone.id);
    const native = path.join(directory, "claude"), entry = path.join(directory, "claude-agent-acp");
    const check = async () => {
      if ((await readFile(native, "utf8")) !== "fixture native" ||
          (await readFile(entry, "utf8")) !== "fixture adapter") throw Error("invalid fixture");
    };
    await check();
    return { directory, native, entry, kind: "standalone" as const, assertCurrent:check };
  });
  return { privateRoot, profile, verifyRuntime };
}

it("reads only native status, retains its separate profile across instances, and signs out only there", async () => {
  const { privateRoot, profile, verifyRuntime } = await fixture();
  const accountState = {
    loggedIn: false,
    authMethod: "none",
    configDirectory: profile,
    email: "private-account@example.invalid",
  };
  const invoke = vi.fn<typeof import("../src/host/assistant/claude-native-account").invokeClaudeAuth>(
    async ({ args, env, cwd, executable }) => {
      expect(executable).toBe(path.join(privateRoot, standalone.id, "claude"));
      expect(env).toMatchObject({
        HOME: userInfo().homedir,
        USER: userInfo().username,
        CLAUDE_CONFIG_DIR: profile,
      });
      expect(env).not.toHaveProperty("ANTHROPIC_API_KEY");
      expect(env).not.toHaveProperty("ANTHROPIC_AUTH_TOKEN");
      expect(env).not.toHaveProperty("ANTHROPIC_BASE_URL");
      expect(cwd).not.toBe(profile);
      expect(cwd).not.toBe(userInfo().homedir);
      if (args[1] === "login") {
        expect(args).toEqual(["auth", "login", "--claudeai"]);
        accountState.loggedIn = true;
        accountState.authMethod = "claude.ai";
      } else if (args[1] === "logout") {
        expect(args).toEqual(["auth", "logout"]);
        accountState.loggedIn = false;
        accountState.authMethod = "none";
      } else {
        expect(args).toEqual(["auth", "status", "--json"]);
        return { code: accountState.loggedIn ? 0 : 1, status: JSON.stringify(accountState) };
      }
      return { code: 0 };
    },
  );
  const options = { platformSupported: true, verifyRuntime, invoke };
  const first = createClaudeNativeAccount(privateRoot, profile, options);
  try {
    expect(await first.status()).toEqual({ state: "signed-out" });
    expect(await first.signIn()).toEqual({ state: "connected", email: accountState.email });
    expect(await first.signIn()).toEqual({ state: "connected", email: accountState.email });
    expect(verifyRuntime).toHaveBeenCalledTimes(1);
  } finally { await first.close(); }
  const next = createClaudeNativeAccount(privateRoot, profile, options);
  try {
    expect(await next.status()).toEqual({ state: "connected", email: accountState.email });
    expect(await next.assertConnected()).toEqual({
      configDirectory: profile, home: userInfo().homedir, username: userInfo().username,
    });
    expect(await next.signOut()).toEqual({ state: "signed-out" });
    expect(await next.status()).toEqual({ state: "signed-out" });
    expect(invoke.mock.calls.filter(([row]) => row.args[1] === "login")).toHaveLength(1);
    expect(invoke.mock.calls.filter(([row]) => row.args[1] === "logout")).toHaveLength(1);
  } finally { await next.close(); }
});

it("does not accept a different profile or another auth method as a connected account", async () => {
  const { privateRoot, profile, verifyRuntime } = await fixture();
  let accountState = { loggedIn: true, authMethod: "claude.ai",
    configDirectory: path.join(root, "other-profile"), email: "not-this-account@example.invalid" };
  const invoke = vi.fn<typeof import("../src/host/assistant/claude-native-account").invokeClaudeAuth>(
    async () => ({ code: 0, status: JSON.stringify(accountState) }),
  );
  const account = createClaudeNativeAccount(privateRoot, profile, { platformSupported: true, verifyRuntime, invoke });
  try {
    expect(await account.status()).toEqual({ state: "failed" });
    expect(await account.signOut()).toEqual({ state: "failed" });
    await expect(account.assertConnected()).rejects.toThrow();
    accountState = { loggedIn: true, authMethod: "api_key", configDirectory: profile, email: "not-this-account@example.invalid" };
    expect(await account.signIn()).toEqual({ state: "failed" });
    expect(invoke.mock.calls.map(([row]) => row.args[1])).not.toContain("login");
    expect(invoke.mock.calls.map(([row]) => row.args[1])).not.toContain("logout");
  } finally { await account.close(); }
});

it.each([
  undefined,
  null,
  { email: "nested@example.invalid" },
  "not an address",
  "not-a-domain@example",
  "host@example.invalid\n",
  "display\u202E@example.invalid",
  "<script>@example.invalid",
  "a".repeat(255) + "@example.invalid",
])("keeps a verified account connected when its display email is unusable (%j)", async email => {
  const { privateRoot, profile, verifyRuntime } = await fixture();
  const invoke = vi.fn<typeof invokeClaudeAuth>(async () => ({
    code: 0, status: JSON.stringify({ loggedIn: true, authMethod: "claude.ai", configDirectory: profile, email }),
  }));
  const account = createClaudeNativeAccount(privateRoot, profile, { platformSupported: true, verifyRuntime, invoke });
  try {
    expect(await account.status()).toEqual({ state: "connected" });
    await expect(account.assertConnected()).resolves.toEqual({
      configDirectory: profile, home: userInfo().homedir, username: userInfo().username,
    });
    expect(invoke.mock.calls.every(([row]) => row.args[1] === "status")).toBe(true);
  } finally { await account.close(); }
});

it("runs only one browser flow, supports explicit cancellation, and never asks the renderer for a code", async () => {
  const { privateRoot, profile, verifyRuntime } = await fixture();
  let notify!: () => void;
  const entered = new Promise<void>(resolve => { notify = resolve; });
  const invoke = vi.fn<typeof import("../src/host/assistant/claude-native-account").invokeClaudeAuth>(
    async ({ args, signal }) => {
      if (args[1] === "status") return {
        code: 1, status: JSON.stringify({ loggedIn: false, authMethod: "none", configDirectory: profile }),
      };
      signal.throwIfAborted();
      notify();
      await new Promise<never>((_, reject) => signal.addEventListener("abort",
        () => reject(signal.reason), { once: true }));
      throw Error("cancelled");
    },
  );
  const account = createClaudeNativeAccount(privateRoot, profile, { platformSupported: true, verifyRuntime, invoke });
  try {
    const first = account.signIn();
    const second = account.signIn();
    await entered;
    expect(await account.status()).toEqual({ state: "signing-in" });
    await expect(account.assertConnected()).rejects.toThrow();
    expect(await account.cancel()).toEqual({ state: "signed-out" });
    expect(await Promise.all([first, second])).toEqual([{ state: "signed-out" }, { state: "signed-out" }]);
    expect(invoke.mock.calls.filter(([row]) => row.args[1] === "login")).toHaveLength(1);
  } finally { await account.close(); }
});

it("will not follow a linked credential profile or run an absent/unverified binary", async () => {
  const { privateRoot, profile, verifyRuntime } = await fixture();
  const invoke = vi.fn();
  const unsafe = createClaudeNativeAccount(privateRoot, profile, { platformSupported: true, verifyRuntime, invoke });
  const target = path.join(root, "outside");
  await mkdir(target, { mode: 0o700 });
  await symlink(target, profile);
  try {
    expect(await unsafe.status()).toEqual({ state: "failed" });
    expect(await unsafe.signIn()).toEqual({ state: "failed" });
    expect(invoke).not.toHaveBeenCalled();
  } finally { await unsafe.close(); }
  const missing = createClaudeNativeAccount(path.join(root, "missing"), path.join(root, "new"), {
    platformSupported: true, verifyRuntime, invoke,
  });
  try {
    expect(await missing.status()).toEqual({ state: "runtime-required" });
    expect(await missing.signIn()).toEqual({ state: "runtime-required" });
    expect(invoke).not.toHaveBeenCalled();
  } finally { await missing.close(); }
});

it("keeps the native login stdin open without a terminal and never captures its output", async () => {
  const stub = path.join(root, "native-fixture");
  await writeFile(stub, [
    "#!/usr/bin/env node",
    "if (process.stdin.isTTY) process.exit(32);",
    "process.stdin.resume();",
    "process.stdin.once('end', () => process.exit(33));",
    "setTimeout(() => {",
    "  process.stdout.write('synthetic auth URL must be discarded');",
    "  process.stderr.write('synthetic auth detail must be discarded');",
    "  process.exit(0);",
    "}, 80);",
  ].join("\n"), { mode: 0o500 });
  await expect(invokeClaudeAuth({
    executable: stub, args: ["auth", "login", "--claudeai"], cwd: root,
    env: { PATH: path.dirname(process.execPath) + ":/usr/bin:/bin" },
    signal: AbortSignal.timeout(5_000),
  })).resolves.toEqual({ code: 0 });
});

it("keeps two native account profiles isolated across a restart and only retires the account signing out", async () => {
  const { privateRoot, profile, verifyRuntime } = await fixture();
  // Only the substitute native CLI touches this stand-in for Keychain. It
  // survives a new controller and a new substitute CLI, not just a reused Set.
  const fakeKeychain = (configDirectory: string) => path.join(configDirectory, "test-native-state");
  await mkdir(profile, { mode: 0o700 });
  const legacyEmail = "legacy@example.invalid";
  const workEmail = "Work+docs@example.invalid";
  const personalEmail = "personal@example.invalid";
  const queuedEmails = [workEmail, personalEmail];
  const metadataPath = path.join(root, "assistant-claude-accounts", "accounts.json");
  await writeFile(fakeKeychain(profile), legacyEmail, { mode: 0o600 });
  const stubNative = () => vi.fn<typeof invokeClaudeAuth>(async ({ args, env }) => {
    const configDirectory = env.CLAUDE_CONFIG_DIR!;
    if (args[1] === "login") await writeFile(fakeKeychain(configDirectory), queuedEmails.shift()!, { mode: 0o600 });
    else if (args[1] === "logout") await rm(fakeKeychain(configDirectory), { force: true });
    else {
      const email = await readFile(fakeKeychain(configDirectory), "utf8").catch(() => undefined);
      const loggedIn = email !== undefined;
      return { code: loggedIn ? 0 : 1, status: JSON.stringify({
        configDirectory, loggedIn, authMethod: loggedIn ? "claude.ai" : "none", email,
        providerMetadata: "PRIVATE_PROVIDER_VALUE",
      }) };
    }
    return { code: 0 };
  });
  const call = stubNative();
  const retire = vi.fn(async (_accountId: string) => {});
  const options = { platformSupported: true, verifyRuntime, invoke: call, retire };
  const first = createClaudeNativeAccounts(privateRoot, profile, options);
  let work: string;
  let personal: string;
  try {
    expect(await first.has(LEGACY_CLAUDE_ACCOUNT_ID)).toBe(true);
    expect(await first.status()).toEqual({ state: "connected", email: legacyEmail });
    expect((await first.assertConnected(LEGACY_CLAUDE_ACCOUNT_ID)).configDirectory).toBe(profile);
    const a = await first.signIn({ add: true });
    const b = await first.signIn({ add: true });
    expect(a).toEqual({ id: a.id, email: workEmail, state: "connected" });
    expect(b).toEqual({ id: b.id, email: personalEmail, state: "connected" });
    work = a.id;
    personal = b.id;
    expect(work).not.toBe(personal);
    expect(retire).not.toHaveBeenCalled();
    expect(await first.has(work)).toBe(true);
    // Authentication credentials were never read and one verified executable is
    // sufficient for all three profile-scoped invocations.
    expect(verifyRuntime).toHaveBeenCalledTimes(1);
    expect(call.mock.calls.filter(([c]) => c.args[1] === "login").map(([c]) => c.env.CLAUDE_CONFIG_DIR))
      .toEqual([path.join(root, "assistant-claude-accounts", work), path.join(root, "assistant-claude-accounts", personal)]);
    expect(JSON.parse(await readFile(metadataPath, "utf8"))).toEqual({
      version: 1, accounts: [{ id: work }, { id: personal }],
    });
    expect(JSON.stringify(await first.list())).not.toMatch(/PRIVATE_PROVIDER_VALUE|CLAUDE_CONFIG_DIR|configDirectory/);
  } finally { await first.close(); }
  // Existing releases stored labels on ID rows. Upgrade must ignore these
  // values without losing sessions, restarting login or moving folders.
  await writeFile(metadataPath, JSON.stringify({ version: 1, accounts: [
    { id: work!, label: "Previous Work label" }, { id: personal!, label: "Previous Personal label" },
  ] }));
  const restartedCall = stubNative();
  const second = createClaudeNativeAccounts(privateRoot, profile, { ...options, invoke: restartedCall });
  try {
    expect(await second.list()).toEqual([
      { id: LEGACY_CLAUDE_ACCOUNT_ID, state: "connected", email: legacyEmail },
      { id: work!, state: "connected", email: workEmail },
      { id: personal!, state: "connected", email: personalEmail },
    ]);
    const workContext = await second.assertConnected(work!);
    const workPath = workContext.configDirectory;
    expect(workContext).toEqual({ configDirectory: workPath, home: userInfo().homedir, username: userInfo().username });
    const personalPath = (await second.assertConnected(personal!)).configDirectory;
    expect([workPath, personalPath]).not.toContain(profile);
    expect(workPath).not.toBe(personalPath);
    expect(await second.signOut(work!)).toEqual({ id: work!, state: "signed-out" });
    expect(retire).toHaveBeenCalledExactlyOnceWith(work!);
    expect(await second.has(work!)).toBe(true);
    expect((await second.assertConnected(personal!)).configDirectory).toBe(personalPath);
    expect((await second.assertConnected(LEGACY_CLAUDE_ACCOUNT_ID)).configDirectory).toBe(profile);
    expect(restartedCall.mock.calls.filter(([c]) => c.args[1] === "logout").map(([c]) => c.env.CLAUDE_CONFIG_DIR))
      .toEqual([workPath]);
    expect(restartedCall.mock.calls.some(([c]) => c.args[1] === "login")).toBe(false);
  } finally { await second.close(); }
});

it("serializes browser login, only cancels its selected slot, and rejects unregistered profile paths", async () => {
  const { privateRoot, profile, verifyRuntime } = await fixture();
  const entered = deferred();
  const call = vi.fn<typeof invokeClaudeAuth>(async ({ args, env, signal }) => {
    if (args[1] !== "login") return {
      code: 1, status: JSON.stringify({ configDirectory:env.CLAUDE_CONFIG_DIR, loggedIn:false, authMethod:"none" }),
    };
    entered.resolve();
    await new Promise<never>((_, reject) => signal.addEventListener("abort",
      () => reject(signal.reason), { once: true }));
    throw Error("cancelled");
  });
  const account = createClaudeNativeAccounts(privateRoot, profile, { platformSupported:true, verifyRuntime, invoke:call });
  try {
    const first = account.signIn({ add: true });
    await entered.promise;
    const signing = (await account.list()).find(row => row.id !== LEGACY_CLAUDE_ACCOUNT_ID);
    expect(signing?.state).toBe("signing-in");
    expect(await account.has("/../../elsewhere")).toBe(false);
    await expect(account.signOut("/../../elsewhere")).rejects.toThrow();
    await expect(account.assertConnected("38928f00-7668-41b7-acd9-81e8db68bfbb")).rejects.toThrow();
    expect((await account.cancel(LEGACY_CLAUDE_ACCOUNT_ID)).id).toBe(LEGACY_CLAUDE_ACCOUNT_ID);
    expect(call.mock.calls.filter(([row])=>row.args[1]==="login")).toHaveLength(1);
    expect((await account.signIn({ accountId: LEGACY_CLAUDE_ACCOUNT_ID })).state).toBe("failed");
    expect((await account.cancel()).id).toBe(signing?.id);
    expect((await first).state).toBe("signed-out");
    expect((await account.list()).some(row => row.id !== LEGACY_CLAUDE_ACCOUNT_ID)).toBe(false);
    expect(call.mock.calls.filter(([row])=>row.args[1]==="login")).toHaveLength(1);
  } finally { await account.close(); }
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>(value => { resolve = value; });
  return { resolve, promise };
}

it("gates only one account's transport before retiring that account, including in-flight status", async () => {
  const { privateRoot, profile, verifyRuntime } = await fixture();
  const connected = new Set<string>([profile]);
  const entered = deferred(), release = deferred();
  const staleEntered = deferred(), staleRelease = deferred();
  let blockOneLegacyRead = false;
  const call = vi.fn<typeof invokeClaudeAuth>(async ({ args, env }) => {
    const configDirectory = env.CLAUDE_CONFIG_DIR!;
    if (args[1] === "login") { connected.add(configDirectory); return { code: 0 }; }
    if (args[1] === "logout") { connected.delete(configDirectory); return { code: 0 }; }
    const loggedIn = connected.has(configDirectory);
    if (configDirectory === profile && blockOneLegacyRead) {
      blockOneLegacyRead = false;
      staleEntered.resolve();
      await staleRelease.promise;
    }
    return { code: loggedIn ? 0 : 1, status: JSON.stringify({ configDirectory, loggedIn,
      authMethod: loggedIn ? "claude.ai" : "none" }) };
  });
  const retire = vi.fn(async () => { entered.resolve(); await release.promise; });
  const accounts = createClaudeNativeAccounts(privateRoot, profile, { platformSupported:true, verifyRuntime, invoke:call, retire });
  try {
    const { id } = await accounts.signIn({ add: true });
    blockOneLegacyRead = true;
    // The in-flight command can report the previous credentials even after
    // logout is finished; the captured account epoch still invalidates it.
    const stale = expect(accounts.assertConnected(LEGACY_CLAUDE_ACCOUNT_ID)).rejects.toThrow();
    await staleEntered.promise;
    const result = accounts.signOut(LEGACY_CLAUDE_ACCOUNT_ID);
    await entered.promise;
    await expect(accounts.assertConnected(LEGACY_CLAUDE_ACCOUNT_ID)).rejects.toThrow();
    await expect(accounts.assertConnected(id)).resolves.toMatchObject({ configDirectory:expect.any(String) });
    expect(call.mock.calls.filter(([row])=>row.args[1]==="logout")).toHaveLength(0);
    release.resolve();
    expect((await result).state).toBe("signed-out");
    staleRelease.resolve();
    await stale;
    expect(retire).toHaveBeenCalledExactlyOnceWith(LEGACY_CLAUDE_ACCOUNT_ID);
  } finally { release.resolve(); staleRelease.resolve(); await accounts.close(); }
});

it("exposes a new login during preflight so reopened settings can cancel it without launching a browser", async () => {
  const { privateRoot, profile, verifyRuntime } = await fixture();
  const preflight = deferred();
  const call = vi.fn<typeof invokeClaudeAuth>(async ({ args, env, signal }) => {
    const configDirectory = env.CLAUDE_CONFIG_DIR!;
    if (configDirectory !== profile) {
      expect(args[1]).toBe("status");
      preflight.resolve();
      await new Promise<never>((_, reject) => signal.addEventListener("abort",
        () => reject(signal.reason), { once: true }));
    }
    return { code: 1, status: JSON.stringify({ configDirectory, loggedIn: false, authMethod: "none" }) };
  });
  const accounts = createClaudeNativeAccounts(privateRoot, profile, { platformSupported: true, verifyRuntime, invoke: call });
  try {
    const signingIn = accounts.signIn({ add: true });
    await preflight.promise;
    const pending = (await accounts.list()).find(row => row.id !== LEGACY_CLAUDE_ACCOUNT_ID);
    expect(pending).toMatchObject({ state: "signing-in" });
    expect(await accounts.has(pending!.id)).toBe(false);
    expect(await accounts.cancel(pending!.id)).toMatchObject({ id: pending!.id });
    await signingIn;
    expect((await accounts.list()).map(row => row.id)).toEqual([LEGACY_CLAUDE_ACCOUNT_ID]);
    expect(call.mock.calls.every(([row]) => row.args[1] !== "login")).toBe(true);
  } finally { await accounts.close(); }
});

it("refuses a replaced catalogue without losing or invoking another native profile", async () => {
  const { privateRoot, profile, verifyRuntime } = await fixture();
  const connected = new Set<string>([profile]);
  const call = vi.fn<typeof invokeClaudeAuth>(async ({ args, env }) => {
    const configDirectory = env.CLAUDE_CONFIG_DIR!;
    if (args[1] === "login") { connected.add(configDirectory); return { code: 0 }; }
    const loggedIn = connected.has(configDirectory);
    return { code: loggedIn ? 0 : 1, status: JSON.stringify({ configDirectory, loggedIn,
      authMethod: loggedIn ? "claude.ai" : "none" }) };
  });
  const accounts = createClaudeNativeAccounts(privateRoot, profile, { platformSupported: true, verifyRuntime, invoke: call });
  try {
    const { id } = await accounts.signIn({ add: true });
    const file = path.join(root, "assistant-claude-accounts", "accounts.json");
    const external = path.join(root, "not-a-registry");
    await writeFile(external, await readFile(file), { mode: 0o600 });
    await rm(file);
    await symlink(external, file);
    call.mockClear();
    expect(await accounts.has(id)).toBe(false);
    await expect(accounts.assertConnected(id)).rejects.toThrow();
    await expect(accounts.signOut(id)).rejects.toThrow();
    expect(call).not.toHaveBeenCalled();
    expect(await accounts.assertConnected(LEGACY_CLAUDE_ACCOUNT_ID)).toMatchObject({ configDirectory: profile });
    expect(call.mock.calls.map(([row]) => row.env.CLAUDE_CONFIG_DIR)).toEqual([profile]);
  } finally { await accounts.close(); }
});


it("validates arbitrary multiline Bash without inferring approval from the command name", async () => {
  expect(isClaudeWorkspaceBashCommand("git status --short\nprintf '%s' ok | grep o")).toBe(true);
  expect(isClaudeWorkspaceBashCommand("")).toBe(false);
  expect(isClaudeWorkspaceBashCommand("echo \u202Einvisible-control")).toBe(false);
  expect(isClaudeWorkspaceBashCommand("echo \0")).toBe(false);
  expect(isClaudeWorkspaceBashCommand("a".repeat(16385))).toBe(false);
  const directory = await lstat(root, { bigint: true });
  const workdir = { path: root, dev: directory.dev, ino: directory.ino };
  await expect(runClaudeWorkspaceBash({ ...workdir, ino: workdir.ino + 1n },
    { env: {}, secrets: [] }, "true", AbortSignal.timeout(1000))).rejects.toThrow();
  await expect(runClaudeWorkspaceBash(workdir, { env: {}, secrets: [] }, "true", AbortSignal.abort())).rejects.toThrow();
});

async function bashFixture() {
  const workspace = path.join(root, "workspace");
  const neighbour = path.join(root, "neighbour");
  await mkdir(workspace, { mode: 0o700 });
  await mkdir(neighbour, { mode: 0o700 });
  const { dev, ino } = await lstat(workspace, { bigint: true });
  return { workdir: { path: workspace, dev, ino }, workspace, neighbour };
}
const realWorkspaceBash = it.skipIf(process.platform !== "darwin" || process.env.GOGA_CLAUDE_WORKSPACE_BASH_FIXTURE !== "1");

realWorkspaceBash("runs Git, a project executable and shell syntax with the real cwd but no provider environment", async () => {
  const { workdir, workspace } = await bashFixture();
  const bin = path.join(workspace, "bin");
  const goga = path.join(bin, "goga");
  const poison = path.join(workspace, "profile");
  const privateValue = "opaque-fixture-vault-word";
  await mkdir(bin, { mode: 0o700 });
  await writeFile(goga, "#!/bin/bash\nprintf '%s\\n' \"$*\"\n", { mode: 0o700 });
  await writeFile(poison, "echo injected-profile\n", { mode: 0o600 });
  await writeFile(path.join(workspace, "result"), privateValue, { mode: 0o600 });
  await promisify(execFile)("/usr/bin/git", ["init", "-q", "--initial-branch=fixture"], {
    cwd: workspace, env: { PATH: "/usr/bin:/bin", HOME: root, LC_ALL: "C", GIT_CONFIG_NOSYSTEM: "1" },
  });
  const result = await runClaudeWorkspaceBash(workdir, {
    env: {
      PATH: bin + ":/usr/bin:/bin", GD_GOGA_BIN: goga, HOME: root,
      PROJECT_NAME: "fixture", PUBLIC_TOKEN: "ordinary-config", BASH_ENV: poison, CLAUDE_CONFIG_DIR: root,
      ANTHROPIC_AUTH_TOKEN: "fake-key", SAMPLE_SECRET: privateValue,
    },
    secrets: [privateValue],
  }, [
    'printf "%s|%s|%s|%s\\n" "$PWD" "$PROJECT_NAME" "${CLAUDE_CONFIG_DIR-not-present}" "${SAMPLE_SECRET-not-present}"',
    'test "$SAMPLE_SECRET" = "$(cat result)" || exit 28',
    'test "$PUBLIC_TOKEN" = ordinary-config || exit 29',
    'test -z "${ANTHROPIC_AUTH_TOKEN+x}" || exit 30',
    'test "$HOME" != ' + JSON.stringify(root) + ' || exit 22',
    'command -v goga || exit 23',
    'git status --short || exit 24',
    '"$GD_GOGA_BIN" pipeline demo --info',
    'printf "%s\\n" "NOPASSWD: /usr/bin/true"',
    'printf "%s\\n" "$SAMPLE_SECRET" >&2',
    'cat result; printf "%s\\n" "$PROJECT_NAME" >&2',
    'printf expected > scoped-output',
    'exit 7',
  ].join("\n"), AbortSignal.timeout(5000));
  expect(result.exitCode, result.stderr).toBe(7);
  expect(result.stdout).toContain("fixture|not-present|[redacted]");
  expect(result.stdout).toContain("NOPASSWD: /usr/bin/true");
  expect(result.stdout).toContain("pipeline demo --info");
  expect(result.stdout).toContain("[redacted]");
  expect(result.stdout).not.toContain(privateValue);
  expect(result.stdout).not.toContain("injected-profile");
  expect(result.stderr).toBe("[redacted]\nfixture\n");
  expect(await readFile(path.join(workspace, "scoped-output"), "utf8")).toBe("expected");
});

realWorkspaceBash("denies sibling reads and network, and Plan prevents writes in the real checkout", async () => {
  const { workdir, workspace, neighbour } = await bashFixture();
  const external = path.join(neighbour, "authority");
  await writeFile(external, "unreviewed-neighbour", { mode: 0o600 });
  await symlink(external, path.join(workspace, "linked"));
  const result = await runClaudeWorkspaceBash(workdir, { env: {}, secrets: [] }, [
    'if cat linked; then exit 51; fi',
    'if cat ' + JSON.stringify(external) + '; then exit 52; fi',
    'if ( : > /dev/tcp/127.0.0.1/1 ); then exit 53; fi',
    'if ( printf forbidden > forbidden ); then exit 54; fi',
    'printf allowed > "$TMPDIR/plan-result" || exit 55',
    'cat "$TMPDIR/plan-result"',
  ].join("\n"), AbortSignal.timeout(5000), true);
  expect(result.exitCode).toBe(0);
  expect(result.stdout).toBe("allowed");
  expect(result.stderr).toContain("Operation not permitted");
  expect(JSON.stringify(result)).not.toContain("unreviewed-neighbour");
  await expect(lstat(path.join(workspace, "forbidden"))).rejects.toMatchObject({ code: "ENOENT" });
});

realWorkspaceBash("stops subprocesses in the command group before reporting cancellation", async () => {
  const { workdir, workspace } = await bashFixture();
  const cancel = new AbortController();
  const running = runClaudeWorkspaceBash(workdir, { env: {}, secrets: [] },
    '(sleep 1; printf late > escaped) & printf ready > ready; wait',
    AbortSignal.any([cancel.signal, AbortSignal.timeout(5000)])).then(() => false, () => true);
  for (let step = 0; step < 100; step++) {
    if (await lstat(path.join(workspace, "ready")).then(() => true, () => false)) break;
    await delay(10);
  }
  expect(await readFile(path.join(workspace, "ready"), "utf8")).toBe("ready");
  cancel.abort();
  expect(await running).toBe(true);
  await delay(1050);
  await expect(lstat(path.join(workspace, "escaped"))).rejects.toMatchObject({ code: "ENOENT" });
});

realWorkspaceBash("admits configured pipx toolchain aliases without exposing adjacent authorization data", async () => {
  const { workdir } = await bashFixture();
  const home = path.join(root, "test-host-home");
  const aliases = path.join(home, ".local", "bin");
  const pipx = path.join(home, ".local", "pipx", "venvs", "fixture", "bin");
  const protectedDir = path.join(home, ".claude");
  await Promise.all([aliases, pipx, protectedDir].map(dir => mkdir(dir, { recursive: true, mode: 0o700 })));
  const exe = path.join(pipx, "goga");
  const privateExe = path.join(protectedDir, "private-data");
  await writeFile(exe, "#!/bin/bash\nprintf 'pipx tool\\n'\n", { mode: 0o700 });
  await writeFile(privateExe, "#!/bin/bash\nprintf 'forbidden data\\n'\n", { mode: 0o700 });
  await symlink(exe, path.join(aliases, "goga"));
  await symlink(privateExe, path.join(aliases, "unsafe-alias"));
  const run = createClaudeWorkspaceBashRunner(() => home);
  const result = await run(workdir, { env: { PATH: aliases, GD_GOGA_BIN: exe }, secrets: [] }, [
    'command -v goga || exit 41', 'goga || exit 42', '"$GD_GOGA_BIN" || exit 43',
    'if unsafe-alias; then exit 44; fi',
    'if cat "$(dirname "$(command -v goga)")/unsafe-alias"; then exit 45; fi',
  ].join("\n"), AbortSignal.timeout(5000));
  expect(result.exitCode, result.stderr).toBe(0);
  expect(result.stdout).toContain("pipx tool\npipx tool");
  expect(JSON.stringify(result)).not.toContain("forbidden data");
});

realWorkspaceBash("caps both streams and removes literal secrets and terminal control sequences before returning output", async () => {
  const { workdir, workspace } = await bashFixture();
  const secret = "literal-fixture-secret";
  await writeFile(path.join(workspace, "sample"), secret, { mode: 0o600 });
  const result = await runClaudeWorkspaceBash(workdir, { env: {}, secrets: [secret] }, [
    String.raw`printf '\033[31m'; cat sample; printf '\033[0m\n'`,
    String.raw`printf '%040000d' 7; printf '%040000d' 9 >&2`,
  ].join("\n"), AbortSignal.timeout(4000));
  expect(result).toMatchObject({ exitCode: 0, truncated: true });
  expect(Buffer.byteLength(result.stdout)).toBeLessThanOrEqual(8192);
  expect(Buffer.byteLength(result.stderr)).toBeLessThanOrEqual(8192);
  expect(result.stdout).toMatch(/^\[redacted\]\n/);
  expect(result.stdout).not.toContain("\x1b");
});

realWorkspaceBash("rejects a selected checkout that resolves inside an explicit private application profile", async () => {
  const { workdir, workspace } = await bashFixture();
  const alias = path.join(root, "linked-app-data");
  await symlink(workspace, alias);
  vi.stubEnv("GOGA_DESKTOP_DATA_DIR", alias);
  try {
    await expect(runClaudeWorkspaceBash(workdir, { env: {}, secrets: [] },
      "echo should-not-run", AbortSignal.timeout(4000))).rejects.toThrow();
  } finally { vi.unstubAllEnvs(); }
});
