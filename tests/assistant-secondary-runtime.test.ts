import { describe, expect, it, vi } from "vitest";
import path from "node:path";
import { withAssistantModel } from "./helpers/assistant-model-fixture";
import { withAssistantConflict } from "./helpers/assistant-topic-conflict";
import { constants } from "node:fs";
import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, mkdtemp, readFile, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { importPrivateClaude } from "../src/host/assistant/private-claude";
import * as privateClaude from "../src/host/assistant/private-claude";
import { prepareSecondary } from "../src/host/assistant/secondary-runtimes";
import { assistantSystemPrompt, modelFacingAssistantInstructions } from "../src/host/assistant/system-prompt";
import { ManagedACP, assistantTransportTurnPolicy } from "../src/host/assistant/transport";
import { AssistantDomain } from "../src/host/assistant/domain";
import { createFocusedDesktopDiagnosticReader, desktopDiagnosticOwner, DesktopDiagnosticsJournal } from "../src/host/desktop-diagnostics";
import { LEGACY_CLAUDE_ACCOUNT_ID, type AssistantAgent } from "../src/shared/assistant";
import { t } from "../src/shared/i18n";
import { claudeCheckpointReplay, claudeSessionAddress, openClaudeSessionCandidate } from "../src/host/assistant/claude-session-checkpoint";

it("proves the new Claude turn from exact replay, not from a copied or truncated transcript", () => {
  const packet = '{"question":"Same words","desktopTurnId":"unique"}';
  const answer = '{"answer":"the new answer"}';
  const replay = claudeCheckpointReplay("candidate", packet, answer);
  replay.update("candidate", "user", '{"question":"Same words","desktopTurnId":"older"}');
  replay.update("candidate", "assistant", answer);
  replay.update("wrong-session", "user", packet);
  replay.update("wrong-session", "assistant", answer);
  expect(replay.verified()).toBe(false);
  replay.update("candidate", "user", packet.slice(0, 12));
  replay.update("candidate", "user", packet.slice(12));
  replay.update("candidate", "assistant", answer.slice(0, 10));
  expect(replay.verified()).toBe(false);
  replay.update("candidate", "assistant", answer.slice(10));
  expect(replay.verified()).toBe(true);
  replay.update("candidate", "user", "unexpected later turn");
  expect(replay.verified()).toBe(false);
});
import { ClientSideConnection, type AnyMessage } from "@agentclientprotocol/sdk";
import standaloneClaude from "../resources/assistant/distributions/private-claude-standalone.json";
const source = (p: string) => path.resolve(p);
async function stagedStandaloneClaude(root: string, from: string) {
  const slot = path.join(root, standaloneClaude.id);
  await mkdir(root, {mode:0o700});
  await mkdir(slot, {mode:0o700});
  for (const {name} of standaloneClaude.files) {
    const target = path.join(slot,name);
    await copyFile(path.join(from,name),target,constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
    await chmod(target,0o500);
  }
}
const info = (name: AssistantAgent, port = 17501) => ({
  id: "fixture",
  name: "synthetic",
  endpoint: "http://127.0.0.1:" + port + "/v1",
  agent: name,
  model: "fixture",
  envKeys: [],
  env: {},
});

describe("native Claude session checkpoints", () => {
  const root = "/private/synthetic/clean-claude-cwds";
  const owner = {
    accountId: "b43a2fc5-14b5-4dcc-bb10-9099fbcfada7",
    connectionId: "connection-one",
    conversationId: "opaque-persisted-chat-key",
    generation: 7,
    workspaceIdentity: "test-project/test-topic:revision-3",
    model: "",
  };
  const oldId = "9f9a699b-99e0-457c-b952-a44e021c9da2";
  const nextId = "d819ae03-49d0-43bd-b92b-72e5a72bc735";
  const fixture = () => {
    const address = claudeSessionAddress(root, owner);
    const previous = { ownerKey: address.ownerKey, sessionId: oldId };
    const channel = {
      forkSession: vi.fn(async () => ({ sessionId: nextId })),
      newSession: vi.fn(async () => ({ sessionId: oldId })),
      loadSession: vi.fn(),
      resumeSession: vi.fn(),
    };
    const setup = {
      mcpServers: [{ type: "http" as const, name: "desktop", url: "http://127.0.0.1:17501/mcp", headers: [] }],
      _meta: { claudeCode: { options: { tools: [], settingSources: [] } } },
    };
    const controller = new AbortController();
    const assertCurrent = vi.fn(async () => {});
    const verifyStored = vi.fn(async () => true);
    return { previous, channel, setup, controller, verifyStored, args: {
      address, channel, setup, signal: controller.signal, assertCurrent,
    } };
  };

  it("uses a stable private cwd for a logical chat and separates other owners and resets", () => {
    const address = claudeSessionAddress(root, owner);
    expect(claudeSessionAddress(root, { ...owner })).toEqual(address);
    expect(address.ownerKey).toMatch(/^[0-9a-f]{64}$/);
    expect(address.cwd).toBe(path.join(root, address.ownerKey));
    expect(claudeSessionAddress(path.join(root, "other-root"), owner).ownerKey).not.toBe(address.ownerKey);
    for (const changed of [
      { accountId: "8b20c870-a308-4636-a074-98074e11fc34" }, { connectionId: "connection-two" },
      { conversationId: "different-opaque-key" }, { generation: 8 },
      { workspaceIdentity: "test-project/other-topic:revision-3" }, { workspaceIdentity: null },
      { model: "test-model" }, { claudeEffort: "low" as const },
    ]) expect(claudeSessionAddress(root, { ...owner, ...changed }).cwd).not.toBe(address.cwd);
    expect(() => claudeSessionAddress("relative", owner)).toThrow();
    expect(() => claudeSessionAddress(root, { ...owner, generation: -1 })).toThrow();
  });

  it("starts a fresh session and returns its ID for atomic save only after end_turn and storage proof", async () => {
    const { channel, setup, verifyStored, args } = fixture();
    const candidate = await openClaudeSessionCandidate(args);
    expect(channel.newSession).toHaveBeenCalledExactlyOnceWith({ cwd: args.address.cwd, ...setup });
    expect(channel.forkSession).not.toHaveBeenCalled();
    expect(verifyStored).not.toHaveBeenCalled();
    expect(candidate.sessionId).toBe(oldId);
    expect(await candidate.commit({ stopReason: "end_turn", verifyStored })).toEqual({
      ownerKey: args.address.ownerKey, sessionId: oldId,
    });
    expect(verifyStored).toHaveBeenCalledExactlyOnceWith(oldId);
    expect(await candidate.commit({ stopReason: "end_turn", verifyStored })).toBeUndefined();
  });

  it("forks a previous checkpoint into a different candidate without replay or changing the committed checkpoint", async () => {
    const { previous, channel, setup, verifyStored, args } = fixture();
    const currentSetup = { ...setup, _meta: { ...setup._meta, systemPrompt: "Updated connection instructions" } };
    const candidate = await openClaudeSessionCandidate({ ...args, setup: currentSetup, previous });
    expect(channel.forkSession).toHaveBeenCalledExactlyOnceWith({
      ...currentSetup, sessionId: oldId, cwd: args.address.cwd,
    });
    expect(candidate.sessionId).toBe(nextId);
    expect(await candidate.commit({ stopReason: "cancelled", verifyStored })).toBeUndefined();
    expect(await candidate.commit({ stopReason: "end_turn", verifyStored })).toBeUndefined();
    expect(verifyStored).not.toHaveBeenCalled();
    const retry = await openClaudeSessionCandidate({ ...args, previous });
    expect(retry.sessionId).toBe(nextId);
    expect(channel.forkSession).toHaveBeenCalledTimes(2);
    expect(channel.forkSession).toHaveBeenLastCalledWith({
      ...setup, sessionId: oldId, cwd: args.address.cwd,
    });
    expect(channel.newSession).not.toHaveBeenCalled();
    expect(channel.resumeSession).not.toHaveBeenCalled();
    expect(channel.loadSession).not.toHaveBeenCalled();
  });

  it("does not open another owner's checkpoint or fall back from a failed or unsafe fork", async () => {
    const { previous, channel, args } = fixture();
    const other = claudeSessionAddress(root, { ...owner, generation: owner.generation + 1 });
    await expect(openClaudeSessionCandidate({ ...args, address: other, previous })).rejects.toThrow();
    await expect(openClaudeSessionCandidate({ ...args, previous: { ...previous, sessionId: "../bad" } })).rejects.toThrow();
    expect(channel.forkSession).not.toHaveBeenCalled();
    await expect(openClaudeSessionCandidate({ ...args, previous, channel: { newSession: channel.newSession } }))
      .rejects.toThrow();
    channel.forkSession.mockRejectedValueOnce(Error("private adapter output"));
    await expect(openClaudeSessionCandidate({ ...args, previous })).rejects.toThrow("Native Claude checkpoint unavailable");
    channel.forkSession.mockResolvedValueOnce({ sessionId: oldId.toUpperCase() });
    await expect(openClaudeSessionCandidate({ ...args, previous })).rejects.toThrow();
    expect(channel.newSession).not.toHaveBeenCalled();
    expect(channel.resumeSession).not.toHaveBeenCalled();
    expect(channel.loadSession).not.toHaveBeenCalled();
  });

  it("does not promote an unverified candidate or a candidate whose owner changed while verifying", async () => {
    const { previous, verifyStored, args } = fixture();
    const unverified = await openClaudeSessionCandidate({ ...args, previous });
    verifyStored.mockResolvedValueOnce(false);
    expect(await unverified.commit({ stopReason: "end_turn", verifyStored })).toBeUndefined();
    const obsolete = await openClaudeSessionCandidate({ ...args, previous });
    verifyStored.mockImplementationOnce(async () => {
      args.assertCurrent.mockRejectedValueOnce(Error("reset"));
      return true;
    });
    await expect(obsolete.commit({ stopReason: "end_turn", verifyStored })).rejects.toThrow();
  });

  it("checks a signal and owner again after ACP returns the candidate", async () => {
    const { previous, channel, controller, args } = fixture();
    channel.forkSession.mockImplementationOnce(async () => {
      controller.abort();
      return { sessionId: nextId };
    });
    await expect(openClaudeSessionCandidate({ ...args, previous })).rejects.toThrow();
    expect(channel.newSession).not.toHaveBeenCalled();
  });

  it("uses the pinned Desktop ACP fork method and does not let a replay update prove storage", async () => {
    const { previous, setup, args } = fixture();
    let inbound!: ReadableStreamDefaultController<AnyMessage>;
    const written: AnyMessage[] = [];
    const sessionUpdate = vi.fn(async () => {});
    const channel = new ClientSideConnection(() => ({
      sessionUpdate,
      requestPermission: async () => ({ outcome: { outcome: "cancelled" } }),
    }), {
      readable: new ReadableStream<AnyMessage>({ start: controller => { inbound = controller; } }),
      writable: new WritableStream<AnyMessage>({
        write(message) {
          written.push(message);
          if (!("id" in message) || !("method" in message) || message.id === null) return;
          inbound.enqueue({
            jsonrpc: "2.0", method: "session/update",
            params: { sessionId: oldId, update: { sessionUpdate: "agent_message_chunk",
              content: { type: "text", text: "synthetic old output" } } },
          });
          inbound.enqueue({ jsonrpc: "2.0", id: message.id, result: { sessionId: nextId } });
        },
      }),
    });
    try {
      const candidate = await openClaudeSessionCandidate({ ...args, channel, previous });
      expect(written).toEqual([expect.objectContaining({
        method: "session/fork", params: { cwd: args.address.cwd, sessionId: oldId, ...setup },
      })]);
      expect(sessionUpdate).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ sessionId: oldId }));
      expect(candidate.sessionId).toBe(nextId);
      expect(await candidate.commit({ stopReason: "end_turn", verifyStored: () => false })).toBeUndefined();
    } finally {
      inbound.close();
    }
  });
});
it.each(["claude", "opencode", "codex"])(
  "locks every artifact in the %s runtime to HTTPS registry integrity",
  async (agent) => {
    const l = JSON.parse(
      await readFile(
        source(
          "resources/assistant/distributions/" + agent + "/package-lock.json",
        ),
        "utf8",
      ),
    );
    expect(l.lockfileVersion).toBe(3);
    for (const [k, item] of Object.entries(l.packages) as [string, any][]) {
      if (!k) continue;
      expect(item.resolved).toMatch(/^https:\/\/registry\.npmjs\.org\//);
      expect(item.integrity).toMatch(/^sha512-/);
    }
  },
);
it("never silently includes the private Claude SDK in publicly distributed resources", async () => {
  const pkg = JSON.parse(await readFile(source("package.json"), "utf8"));
  expect(pkg.build.extraResources.map((r: any) => r.to)).not.toContain(
    "assistant-runtimes/claude",
  );
  expect(pkg.build.files).toContain("!dist-electron/assistant-runtimes/**");
  expect(pkg.build.files).toContain(
    "!dist-electron/assistant-private-import/**",
  );
});
it("fails closed for Cursor without invoking another adapter or a global binary", async () => {
  const runtime = new ManagedACP("/synthetic/missing", "/missing/Electron");
  expect(
    (await runtime.probe(info("cursor"), new AbortController().signal))
      .available,
  ).toBe(false);
});
it.skipIf(process.platform !== "darwin" || process.arch !== "arm64").each([
  { kind: "standalone", entryName: "claude-agent-acp" },
  { kind: "legacy", entryName: "adapter.mjs" },
] as const)(
  "launches the verified installed $kind Claude runtime without widening its isolation",
  async ({ kind, entryName }) => {
    const temporary = await realpath(tmpdir());
    const container = await mkdtemp(path.join(temporary, "goga-claude-recipe-"));
    const root = path.join(container,"turn");
    const workspaceCwd = await mkdtemp(path.join(temporary, "goga-claude-topic-"));
    const directory = path.join(container,"fixture-installed",kind);
    const entry = path.join(directory, entryName);
    const native = path.join(directory, "claude");
    const bundle = path.join(root, "Test.app", "Contents");
    const executable = path.join(bundle, "MacOS", "Test");
    const importedClaudeRoot = path.dirname(directory);
    const home = path.join(root, "home");
    const tmp = path.join(root, "tmp");
    const signal = new AbortController().signal;
    const snapshot = { directory, entry, native, kind, assertCurrent:async () => {} };
    const spy = vi.spyOn(privateClaude, "verifiedPrivateClaudeRuntime").mockResolvedValue(snapshot);
    try {
      await mkdir(path.dirname(executable), { recursive: true });
      await writeFile(executable, "");
      await mkdir(directory,{recursive:true});
      const recipe = await prepareSecondary({
        agent: "claude",
        root,
        home,
        tmp,
        cwd: path.join(root, "workspace"),
        workspaceCwd,
        policy: path.join(root, "system.md"),
        executable,
        bundle,
        runtimeRoot: path.join(root, "missing-shipped-runtime"),
        importedClaudeRoot,
        port: 17501,
        toolPort: 17502,
        model: "fixture",
        env: {
          WORKFLOW_TAG: "value",
          BUN_CONFIG_PATH: "/untrusted",
          bun_install: "/untrusted",
          CLAUDE_CODE_EXECUTABLE: "/untrusted",
          ELECTRON_RUN_AS_NODE: "override",
          CLAUDE_AGENT_ACP_PROTOCOL: "v2",
          ANTHROPIC_API_KEY: "synthetic-relay-token",
        },
        guidance: "Fixture only",
        tools: ["workspace_list"],
        toolBroker: {
          type: "http",
          name: "goga_desktop",
          url: "http://127.0.0.1:17502/tools",
          headers: [{ name: "Authorization", value: "Bearer " + "a".repeat(64) }],
        },
        signal,
      });
      expect(spy).toHaveBeenCalledWith(importedClaudeRoot, signal);
      expect(recipe.assertRuntimeCurrent).toBe(snapshot.assertCurrent);
      const [execLine] = recipe.profile.split("\n").filter((line) => line.startsWith("(allow process-exec "));
      const literal = (value: string) => "(literal " + JSON.stringify(value) + ")";
      if (kind === "standalone") {
        expect(recipe.executable).toBe(entry);
        expect(recipe.args).toEqual([]);
        expect(execLine).toBe(`(allow process-exec ${literal(entry)} ${literal(native)})`);
        expect(recipe.env).not.toHaveProperty("ELECTRON_RUN_AS_NODE");
        expect(recipe.env).not.toHaveProperty("CLAUDE_CODE_EXECUTABLE");
        expect(recipe.env).not.toHaveProperty("BUN_CONFIG_PATH");
        expect(recipe.env).not.toHaveProperty("bun_install");
      } else {
        expect(recipe.executable).toBe(executable);
        expect(recipe.args).toEqual([entry]);
        expect(execLine).toBe(`(allow process-exec ${literal(executable)} ${literal(native)})`);
        expect(recipe.env).toMatchObject({ ELECTRON_RUN_AS_NODE: "1", CLAUDE_CODE_EXECUTABLE: native });
      }
      expect(recipe.env).toMatchObject({
        HOME: home,
        TMPDIR: tmp,
        WORKFLOW_TAG: "value",
        PATH: "/usr/bin:/bin",
        CLAUDE_CONFIG_DIR: path.join(home, ".claude"),
        CLAUDE_AGENT_ACP_PROTOCOL: "v1",
        ANTHROPIC_BASE_URL: "http://127.0.0.1:17501",
        ANTHROPIC_API_KEY: "synthetic-relay-token",
        CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
        DISABLE_AUTOUPDATER: "1",
        DISABLE_TELEMETRY: "1",
      });
      expect(recipe.profile).toContain('(allow network-outbound (remote tcp "localhost:17501") (remote tcp "localhost:17502"))');
      expect(recipe.profile).toContain('(allow file-read-data (require-all (literal ' + JSON.stringify(workspaceCwd) + ') (vnode-type DIRECTORY)))');
      expect(recipe.profile).not.toContain("(subpath " + JSON.stringify(workspaceCwd) + ")");
      expect(recipe.sessionOverrides).toMatchObject({ _meta: { claudeCode: { options: {
        tools: [], settingSources: [], strictMcpConfig: true, allowDangerouslySkipPermissions: false,
      } } } });
      expect(JSON.stringify(recipe)).not.toContain("a".repeat(64));
    } finally {
      spy.mockRestore();
      await Promise.all([container, workspaceCwd].map(dir => rm(dir, { recursive: true, force: true })));
    }
  },
);
it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "adds stock Claude web to the validated workspace broker without disabling the native checkpoint",
  async () => {
    const root = await mkdtemp(path.join(await realpath(tmpdir()), "goga-claude-web-recipe-"));
    const directory = path.join(root,"verified-runtime");
    const entry = path.join(directory,"claude-agent-acp");
    const native = path.join(directory,"claude");
    const spy = vi.spyOn(privateClaude,"verifiedPrivateClaudeRuntime")
      .mockResolvedValue({directory,entry,native,kind:"standalone",assertCurrent:async()=>{}});
    try {
      const home = path.join(root,"home");
      const bundle = path.join(root,"Test.app","Contents");
      const executable = path.join(bundle,"MacOS","Test");
      const publicCAPath = path.join(home,"native-web-ca.pem");
      const claudeConfigDir = path.join(root,"saved-topic-checkpoint");
      await mkdir(path.dirname(executable),{recursive:true});
      await writeFile(executable,"");
      await mkdir(home);
      await mkdir(directory);
      await mkdir(claudeConfigDir);
      await writeFile(publicCAPath,"test trust");
      const input: Parameters<typeof prepareSecondary>[0] = {
        agent:"claude", root, home, tmp:path.join(root,"tmp"), cwd:path.join(root,"workspace"),
        policy:path.join(root,"system.md"), bundle, executable, runtimeRoot:path.join(root,"runtime"),
        importedClaudeRoot:path.join(root,"private-components"), port:17501, toolPort:17502,
        model:"fixture", env:{}, guidance:"Fixture only", tools:["workspace_list"],
        toolBroker:{ type:"http", name:"goga_desktop", url:"http://127.0.0.1:17502/tools",
          headers:[{name:"Authorization",value:"Bearer "+"c".repeat(64)}] },
        claudeWorkspaceBroker:true, claudeConfigDir,
        claudeNativeWeb:{port:17503,publicCAPath},
      };
      const recipe = await prepareSecondary(input);
      expect(spy).toHaveBeenCalledExactlyOnceWith(input.importedClaudeRoot,undefined,{standaloneOnly:true});
      expect(recipe.sessionOverrides?._meta).toMatchObject({claudeCode:{options:{
        tools:["WebSearch","WebFetch"], settings:{permissions:{defaultMode:"default",ask:["WebSearch","WebFetch"]}},
        settingSources:[], strictMcpConfig:true,
      }}});
      expect(recipe.sessionOverrides?._meta).not.toHaveProperty("claudeCode.options.persistSession");
      expect(recipe.env).toMatchObject({CLAUDE_CONFIG_DIR:claudeConfigDir,
        ANTHROPIC_BASE_URL:"http://127.0.0.1:17501",HTTPS_PROXY:"http://127.0.0.1:17503"});
      const network = recipe.profile.split("\n").find(line=>line.startsWith("(allow network-outbound "));
      expect(network).toBe('(allow network-outbound (remote tcp "localhost:17501") (remote tcp "localhost:17502") (remote tcp "localhost:17503"))');
      await expect(prepareSecondary({...input,claudeNativeWeb:{port:17502,publicCAPath}})).rejects.toThrow();
      await expect(prepareSecondary({...input,toolBroker:undefined})).rejects.toThrow();
      spy.mockResolvedValueOnce({directory,entry,native,kind:"legacy",assertCurrent:async()=>{}});
      await expect(prepareSecondary(input)).rejects.toThrow();
    } finally { spy.mockRestore(); await rm(root,{recursive:true,force:true}); }
  },
);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" ||
    process.arch !== "arm64",
).each(["codex", "opencode", "claude"] as const)("%s recipe avoids adapter response cutoffs", async (agent) => {
  const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
  if (app && agent === "claude") return; // Not packaged in the public app.
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "goga-agent-recipe-"));
  try {
    const home = path.join(root, "home");
    await mkdir(home);
    const executable = await realpath(
      app
        ? path.join(app, "Contents/MacOS/Goga Desktop")
        : source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
    );
    const recipe = await prepareSecondary({
      agent,
      root,
      home,
      tmp: path.join(root, "tmp"),
      cwd: path.join(root, "workspace"),
      policy: path.join(root, "system.md"),
      executable,
      bundle: path.dirname(path.dirname(executable)),
      runtimeRoot: app
        ? path.join(app, "Contents/Resources/assistant-runtimes")
        : source("dist-electron/assistant-runtimes"),
      port: 17501,
      model: "fixture",
      env: {},
      guidance: "Fixture only",
      tools: [],
    });
    if (agent === "codex") {
      const config = JSON.parse(recipe.env.CODEX_CONFIG);
      expect(config.model_providers.desktop).toMatchObject({
        request_max_retries: 0,
        stream_max_retries: 0,
        stream_idle_timeout_ms: 2_147_483_647,
      });
      const toml = await readFile(path.join(recipe.env.CODEX_HOME, "config.toml"), "utf8");
      expect(toml.split("\n")).toContain("stream_idle_timeout_ms=2147483647");
    } else if (agent === "opencode") {
      const config = JSON.parse(await readFile(
        path.join(recipe.env.XDG_CONFIG_HOME, "opencode", "opencode.json"),
        "utf8",
      ));
      expect(config.provider.desktop.options).toMatchObject({
        timeout: false,
        headerTimeout: false,
        chunkTimeout: false,
      });
    } else {
      expect(recipe.env).toMatchObject({
        API_TIMEOUT_MS: "2147483647",
        API_FORCE_IDLE_TIMEOUT: "0",
        CLAUDE_ENABLE_STREAM_WATCHDOG: "0",
        CLAUDE_ENABLE_BYTE_WATCHDOG: "0",
      });
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" ||
    process.arch !== "arm64",
).each([
  { mode: "Autonomous", tools: ["create_project_pipeline"], manualMutationReview: true, timeout: 2_147_483 },
  { mode: "manual review with questions", tools: ["workspace_replace", "ask_desktop_user"], manualMutationReview: true, timeout: 2_147_483 },
  { mode: "questions only", tools: ["ask_desktop_user"], manualMutationReview: false, timeout: 600 },
  { mode: "Auto without questions", tools: ["create_project_pipeline"], manualMutationReview: false, timeout: undefined },
])("configures the Codex broker timeout for $mode", async (
  { tools, manualMutationReview, timeout },
) => {
  const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "goga-codex-broker-recipe-"));
  try {
    const home = path.join(root, "home");
    await mkdir(home);
    const executable = await realpath(
      app
        ? path.join(app, "Contents/MacOS/Goga Desktop")
        : source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
    );
    const recipe = await prepareSecondary({
      agent: "codex",
      root,
      home,
      tmp: path.join(root, "tmp"),
      cwd: path.join(root, "workspace"),
      policy: path.join(root, "system.md"),
      executable,
      bundle: path.dirname(path.dirname(executable)),
      runtimeRoot: app
        ? path.join(app, "Contents/Resources/assistant-runtimes")
        : source("dist-electron/assistant-runtimes"),
      port: 17501,
      model: "fixture",
      env: {},
      guidance: "Fixture only",
      tools,
      toolPort: 17502,
      toolBroker: {
        type: "http",
        name: "goga_desktop",
        url: "http://127.0.0.1:17502/tools",
        headers: [{ name: "Authorization", value: "Bearer " + "a".repeat(64) }],
      },
      manualMutationReview,
    });
    const toml = await readFile(path.join(recipe.env.CODEX_HOME, "config.toml"), "utf8");
    expect(recipe.env.CODEX_CONFIG).not.toContain("a".repeat(64));
    expect(toml).not.toContain("a".repeat(64));
    if (timeout !== undefined) {
      expect(toml.split("\n")).toContain(`tool_timeout_sec=${timeout}`);
      expect(toml).toContain("[mcp_servers.goga_desktop]");
      expect(recipe.env.CODEX_DESKTOP_MCP_TOKEN).toBe("a".repeat(64));
    } else {
      expect(toml).not.toContain("tool_timeout_sec");
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    !process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE || process.platform !== "darwin" || process.arch !== "arm64")(
  "delivers a follow-up through the shipped CLAUDE steering extension before the original Desktop prompt finishes",
  async () => {
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const root = await mkdtemp(path.join(await realpath(tmpdir()), "goga-claude-live-steer-"));
    const runtimeRoot = path.join(root, "runtimes");
    const first = "Start synthetic active turn";
    const follow = "Synthetic follow-up during active turn";
    let steer: ((msg: {messageId:string;text:string}) => Promise<string>) | undefined;
    let finished = false, sent = 0, observed = false;
    try {
      await stagedStandaloneClaude(runtimeRoot, process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE!);
      await withAssistantModel([], async port => {
        const upstream: typeof fetch = async (url, init) => {
          if (String(url).endsWith("/count_tokens")) return Response.json({input_tokens:12});
          const content = JSON.stringify(JSON.parse(String(init?.body)).messages);
          if (content.includes(follow)) {
            expect(finished).toBe(false);
            observed = true;
          } else if (content.includes(first) && !sent) {
            // Hold the original model response. No parallel session/prompt, cancel
            // or other delivery mechanism is available to this test.
            sent++;
            expect(await steer?.({messageId:"synthetic-1",text:follow})).toBe("accepted");
          }
          return fetch("http://127.0.0.1:" + port + "/messages",init);
        };
        const runtime = new ManagedACP(
          app ? path.join(app,"Contents/Resources/assistant-runtimes/qwen") : source("node_modules/@qwen-code/qwen-code"),
          app ? path.join(app,"Contents/MacOS/Goga Desktop") : source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
          runtimeRoot, undefined, false, undefined, undefined, upstream,
        );
        const answer = await runtime.ask({...info("claude"),auth:"claude-custom",endpoint:"https://models.example.org/anthropic"},
          {question:first, intent:"screen.help", attachments:[], onSteerReady:handler=>{steer=handler;}},
          [],AbortSignal.timeout(30_000));
        finished = true;
        expect(answer).toContain("synthetic desktop reply");
        expect(sent).toBe(1);
        expect(observed).toBe(true);
        expect(await steer?.({messageId:"synthetic-2",text:"Not delivered after end"})).toBe("idle");
      });
    } finally { await rm(root,{recursive:true,force:true}); }
  }, 60_000,
);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    !process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE || process.platform !== "darwin" || process.arch !== "arm64")(
  "Claude Custom can read, resolve and stage a real Git conflict using only Bash, leaving the merge open",
  async () => {
    const { assistantExecutor } = await import("../src/host/assistant/tools");
    const { createDeferredActionExecutor } = await import("../src/host/assistant/deferred-actions");
    const endpoint = "https://models.example.org/anthropic";
    const credential = "synthetic-provider-only-token";
    const question = "Resolve the Dockerfile conflict. Leave the merge open.";
    const inspect = 'test -z "${ANTHROPIC_API_KEY:-}" && git ls-files -u -- Dockerfile && git show :2:Dockerfile && git show :3:Dockerfile';
    const apply = [
      "set -e",
      "printf '%s\\n' 'FROM scratch' '# both comments' '# shared footer' > Dockerfile",
      "git add -- Dockerfile",
      'test -z "$(git ls-files -u -- Dockerfile)"',
      "git diff --cached --check -- Dockerfile",
      "git rev-parse --verify MERGE_HEAD",
    ].join("\n");
    const packetTools: string[][] = [];
    const grants: string[] = [];
    const steps = [inspect, apply].map(command => ({ name: "bash", args: () => ({ command }) }));
    await withAssistantConflict(async ({ svc, home, ref, owner, unmerged, assertUntouched }) => {
      const privateRoot = path.join(home, "fixture-runtimes");
      await stagedStandaloneClaude(privateRoot, process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE!);
      const working = await svc.assistantWorkingDirectory(ref, owner);
      const target = path.join(working.path, "Dockerfile");
      const before = await readFile(target, "utf8");
      expect(before).toContain("<<<<<<<");
      await withAssistantModel(steps, async (port) => {
        const upstream: typeof fetch = async (url, init) => {
          expect(String(url)).toMatch(/^https:\/\/models\.example\.org\/anthropic\/v1\/messages(?:\/count_tokens)?$/);
          expect(new Headers(init?.headers).get("authorization")).toBe("Bearer " + credential);
          expect(String(init?.body)).not.toContain(credential);
          if (String(url).endsWith("/count_tokens")) return Response.json({ input_tokens: 15 });
          return fetch("http://127.0.0.1:" + port + "/messages", init);
        };
        const runtime = new ManagedACP(
          source("node_modules/@qwen-code/qwen-code"),
          source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
          privateRoot, undefined, false, undefined, undefined, upstream,
          undefined, undefined, path.join(home, "custom-sessions"),
        );
        const domain = new AssistantDomain(home, { seal: value => value, open: value => value },
          scope => svc.assistantOwner(scope), runtime, assistantExecutor(svc),
          undefined, undefined, undefined, (scope, expected) => svc.assistantWorkingDirectory(scope, expected),
          undefined, createDeferredActionExecutor(svc));
        try {
          const connection = await domain.saveConnection({
            name: "Synthetic Claude Custom", agent: "claude", auth: "claude-custom", claudeCustomAuth: "bearer",
            endpoint, model: "fixture", env: { ANTHROPIC_API_KEY: credential },
          });
          const chat = await domain.open(ref, connection.id);
          let completed = false;
          const turn = domain.send(chat.handle, chat.generation, { question, intent: "changes.conflict", locale: "en", attachments: [] });
          void turn.then(() => { completed = true; }, () => { completed = true; });
          const deadline = Date.now() + 60_000;
          while (!completed && Date.now() < deadline) {
            for (const grant of await domain.permissions(chat.handle, chat.generation)) {
              expect(grant).toMatchObject({ label: "bash", bashPreview: "command" });
              expect(grants).not.toContain(grant.id);
              expect(await readFile(target, "utf8")).toBe(before);
              expect(await unmerged()).not.toBe("");
              expect(grant.detail).toContain(grants.length === 0 ? inspect : apply);
              grants.push(grant.id);
              await domain.decide(chat.handle, chat.generation, grant.id, true);
            }
            await new Promise(resolve => setTimeout(resolve, 40));
          }
          expect(completed).toBe(true);
          const latest = (await turn).messages.at(-1);
          expect(grants).toHaveLength(2);
          expect(latest?.text).toContain("synthetic desktop reply");
          expect(latest?.toolActivity?.map(call => [call.name, call.state])).toEqual([
            ["bash", "completed"], ["bash", "completed"],
          ]);
          expect(latest?.receipts?.map(value => JSON.parse(value).exitCode)).toEqual([0, 0]);
          expect(await unmerged()).toBe("");
          expect(await readFile(target, "utf8")).toBe("FROM scratch\n# both comments\n# shared footer\n");
          expect((await svc.readGitWorkspace(ref)).operation).toBe("merge");
          await assertUntouched();
          expect(packetTools.length).toBeGreaterThan(0);
          for (const names of packetTools) {
            expect(names).toContain("mcp__goga_desktop__bash");
            expect(names.join(" ")).not.toMatch(/git_conflict|resolve_git_conflict|git_status|git_diff/);
          }
        } finally { domain.dispose(); }
      }, raw => {
        const packet = JSON.parse(raw);
        if (Array.isArray(packet.tools) && packet.tools.length && raw.includes(question)) {
          expect(JSON.stringify(packet.tools)).not.toContain("git.resolve_conflict");
          packetTools.push(packet.tools.map((tool: { name: string }) => tool.name));
        }
      });
    }, {
      file: "Dockerfile", base: "FROM scratch\n# base\n# base footer\n",
      current: "FROM scratch\n# our comment\n# shared footer\n",
      incoming: "FROM scratch\n# their comment\n# shared footer\n",
    });
  }, 120_000,
);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    !process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE || process.platform !== "darwin" || process.arch !== "arm64")(
  "native Claude account route handshakes with the verified standalone without a model gateway or API key",
  async () => {
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const root = await mkdtemp(path.join(await realpath(tmpdir()),"goga-claude-account-route-"));
    const privateRoot = path.join(root,"runtimes");
    const configDirectory = path.join(root,"account");
    try {
      await stagedStandaloneClaude(privateRoot, process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE!);
      await mkdir(configDirectory, {mode:0o700});
      const { homedir:home, username } = userInfo();
      // A test seam, no real account is opened or used; probing only initializes ACP.
      const account = {assertConnected:vi.fn(async(id:string)=>{
        expect(id).toBe(LEGACY_CLAUDE_ACCOUNT_ID);
        return {home,username,configDirectory};
      })};
      const upstream = vi.fn<typeof fetch>();
      const runtime = new ManagedACP(
        app ? path.join(app,"Contents/Resources/assistant-runtimes/qwen") : source("node_modules/@qwen-code/qwen-code"),
        app ? path.join(app,"Contents/MacOS/Goga Desktop") : source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
        privateRoot,upstream,false,undefined,undefined,upstream,account,
      );
      await expect(runtime.probe({...info("claude"),auth:"claude-account",model:"",endpoint:"",
        claudeNativeAccountId:LEGACY_CLAUDE_ACCOUNT_ID},AbortSignal.timeout(25000)))
        .resolves.toMatchObject({available:true});
      expect(account.assertConnected).toHaveBeenCalledOnce();
      expect(upstream).not.toHaveBeenCalled();
    } finally {await rm(root,{recursive:true,force:true});}
  }, 45000,
);

it.skipIf(!process.env.GOGA_CLAUDE_MODEL_QUALIFICATION || process.platform !== "darwin" || process.arch !== "arm64")(
  "discovers and confirms a model on the pinned Claude ACP before the prompt boundary",
  async () => {
    const fixture = process.env.GOGA_CLAUDE_MODEL_QUALIFICATION!;
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const root = await mkdtemp(path.join(await realpath(tmpdir()), "goga-claude-model-control-"));
    const privateRoot = path.join(root, "runtimes");
    const configDirectory = path.join(root, "account");
    const home = path.join(root, "home");
    try {
      await stagedStandaloneClaude(privateRoot, fixture);
      await mkdir(home, { mode: 0o700 });
      await mkdir(configDirectory, { mode: 0o700 });
      // Synthetic admission only: config and HOME are fresh and entirely
      // disposable. No user Keychain authorisation or model request is used.
      const account = { assertConnected: vi.fn(async (id: string) => {
        expect(id).toBe(LEGACY_CLAUDE_ACCOUNT_ID);
        return { home, username: userInfo().username, configDirectory };
      }) };
      const transportNetwork = vi.fn<typeof fetch>();
      const runtime = new ManagedACP(
        app ? path.join(app, "Contents/Resources/assistant-runtimes/qwen") : source("node_modules/@qwen-code/qwen-code"),
        app ? path.join(app, "Contents/MacOS/Goga Desktop") : source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
        privateRoot, transportNetwork, false, undefined, undefined, transportNetwork, account,
      );
      const models = await runtime.listClaudeNativeModels(LEGACY_CLAUDE_ACCOUNT_ID, AbortSignal.timeout(30_000));
      expect(models.length).toBeGreaterThan(0);
      const candidate = models.find(model => model.id === "sonnet") ?? models[0];
      const profile = {
        ...info("claude"), auth: "claude-account" as const, endpoint: "", model: candidate.id,
        claudeNativeAccountId: LEGACY_CLAUDE_ACCOUNT_ID,
      };
      const rows = await runtime.listClaudeNativeModels(LEGACY_CLAUDE_ACCOUNT_ID, AbortSignal.timeout(30_000), candidate.id);
      expect(rows.find(row => row.id === candidate.id)?.efforts).toContain("low");
      for (const requested of [undefined, "low", "invalid"] as const) {
        const cancelBeforePrompt = new AbortController();
        const boundary = vi.fn(() => {
          // Reached only after native model and requested effort are acknowledged.
          cancelBeforePrompt.abort();
          return { recent:[], summary:[], matches:[], compacted:false };
        });
        const result = runtime.ask({...profile, claudeEffort: requested as "low" | undefined}, {
          question: "Must not leave Desktop", intent: "screen.help", attachments: [],
        }, [], AbortSignal.any([cancelBeforePrompt.signal, AbortSignal.timeout(30_000)]),
        undefined, undefined, undefined, undefined, undefined, boundary);
        if (requested === "invalid") {
          await expect(result).rejects.toThrow(t("assistantHost.claudeEffortUnavailable"));
          expect(boundary).not.toHaveBeenCalled();
        } else {
          await expect(result).rejects.toThrow();
          expect(boundary).toHaveBeenCalledOnce();
        }
      }
      expect(transportNetwork).not.toHaveBeenCalled();
    } finally { await rm(root, { recursive: true, force: true }); }
  }, 75_000,
);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    !process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE || process.platform !== "darwin" || process.arch !== "arm64")(
  "real Claude attaches only the selected failure in the ordinary application chat, without offering workspace tools",
  async () => {
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const root = await mkdtemp(path.join(await realpath(tmpdir()),"goga-claude-focused-evidence-"));
    const privateRoot = path.join(root,"runtimes");
    const endpoint = "https://models.example.org/anthropic";
    try {
      await stagedStandaloneClaude(privateRoot, process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE!);
      await withAssistantModel([], async (port) => {
        const scope = "fixture-project";
        const owner = (value: unknown) => JSON.stringify(value === null
          ? ["local","general"] : ["local",value,"legacy","1","2","primary"]);
        const journal = new DesktopDiagnosticsJournal();
        const fail = (where: string|null, method: string) => journal.finish(
          journal.begin({owner:desktopDiagnosticOwner(where,owner(where))!,
            operationKey:"desktop.request",origin:"user"}),
          {phase:"execute",outcome:"failed",errorCode:"operation-failed",
            invocation:{kind:"request",method},
            observedFailure:{code:"permission-denied"}},
        )!;
        const selected = fail(null,"showAppWindow");
        fail(null,"differentAttempt");
        const foreign = fail(scope,"foreignAttempt");
        const forwarded: string[] = [];
        const upstream = vi.fn<typeof fetch>(async (url,init) => {
          if (url === endpoint + "/v1/messages/count_tokens") {
            expect(String(init?.body)).not.toMatch(/differentAttempt|foreignAttempt/);
            return Response.json({input_tokens:15});
          }
          forwarded.push(String(init?.body));
          return fetch("http://127.0.0.1:" + port + "/messages",init);
        });
        const runtime = new ManagedACP(
          app ? path.join(app,"Contents/Resources/assistant-runtimes/qwen") : source("node_modules/@qwen-code/qwen-code"),
          app ? path.join(app,"Contents/MacOS/Goga Desktop") : source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
          privateRoot,undefined,false,undefined,undefined,upstream,
        );
        const createTools = vi.fn(() => { throw Error("replay tool must not be offered"); });
        const resolveWorkdir = vi.fn(async () => { throw Error("the ordinary application chat must not resolve a workspace"); });
        const domain = new AssistantDomain(root,{seal:text=>text,open:text=>text},
          async value => owner(value),runtime,createTools,undefined,undefined,undefined,
          resolveWorkdir,undefined,undefined,createFocusedDesktopDiagnosticReader(journal));
        try {
          const saved = await domain.saveConnection({
            name:"Fixture",agent:"claude",auth:"claude-custom",endpoint,model:"fixture",
          });
          const chat = await domain.open(null,saved.id);
          expect((await domain.open(null,saved.id,"app-diagnostics")).handle).toBe(chat.handle);
          expect(chat.desktopDiagnostics).toBe(true);
          const prompt = {question:"Diagnose this selected error",intent:"screen.help",attachments:[]};
          await expect(domain.send(chat.handle,chat.generation,{...prompt,diagnosticRef:foreign.errorRef})).rejects.toThrow();
          expect(upstream).not.toHaveBeenCalled();
          const result = await domain.send(chat.handle,chat.generation,{...prompt,diagnosticRef:selected.errorRef});
          expect(result.messages.at(-1)?.text).toBe("synthetic desktop reply");
          const foreground = forwarded.filter(wire=>wire.includes(prompt.question));
          expect(foreground.length).toBeGreaterThan(0);
          const selectedRequest = foreground.find(wire=>wire.includes("desktop-error"));
          expect(selectedRequest).toBeDefined();
          expect(selectedRequest).toContain("showAppWindow");
          expect(selectedRequest).toContain(selected.attemptId);
          expect(selectedRequest).toContain("permission-denied");
          for (const wire of foreground) {
            const toolNames = (JSON.parse(wire).tools ?? []).map((tool: {name:string})=>tool.name);
            expect(toolNames.filter((name:string)=>name!=="mcp__goga_desktop__ask_desktop_user")).toEqual([]);
            expect(wire).not.toContain('"tool_result"');
          }
          expect(forwarded.join("\n")).not.toMatch(/differentAttempt|foreignAttempt/);
          expect(forwarded.join("\n")).not.toContain(selected.errorRef);
          expect(result.messages.at(-2)?.attachments).toEqual([
            expect.objectContaining({kind:"desktop-error",text:expect.stringContaining(selected.attemptId)}),
          ]);
          expect(createTools).not.toHaveBeenCalled();
          expect(resolveWorkdir).not.toHaveBeenCalled();
        } finally {
          domain.dispose();
        }
      });
    } finally { await rm(root,{recursive:true,force:true}); }
  }, 90000,
);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    !process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE || process.platform !== "darwin" || process.arch !== "arm64")(
  "real Claude uses a Messages custom server with and without its dedicated key",
  async () => {
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const from = process.env.GOGA_ASSISTANT_STANDALONE_CLAUDE_FIXTURE!;
    const root = await mkdtemp(path.join(await realpath(tmpdir()),"goga-claude-custom-end-to-end-"));
    const privateRoot = path.join(root,"runtimes");
    const endpoint = "https://models.example.org/anthropic";
    let expectedKey: string | undefined;
    let auth: "bearer" | undefined;
    let rejectKey = false;
    let model = "claude-sonnet-4-6";
    let rejectEffort = false;
    let requestedEffort: string | undefined;
    const observations: { effort: unknown; thinking: unknown }[] = [];
    try {
      await stagedStandaloneClaude(privateRoot,from);
      await withAssistantModel([],async (port,visited) => {
        const calls: (string|null)[] = [];
        const upstream: typeof fetch = async (url,init) => {
          expect(url === endpoint + "/v1/messages" || url === endpoint + "/v1/messages/count_tokens").toBe(true);
          expect(init).toMatchObject({method:"POST",redirect:"error"});
          const headers = new Headers(init?.headers);
          expect(headers.get("x-api-key")).toBe((auth !== "bearer" && expectedKey) || null);
          expect(headers.get("authorization")).toBe(auth === "bearer" && expectedKey ? "Bearer " + expectedKey : null);
          const body = JSON.parse(String(init?.body));
          expect(body.model).toBe(model.replace(/\[1m\]$/, ""));
          if (url === endpoint + "/v1/messages/count_tokens")
            return Response.json({input_tokens:15});
          calls.push(headers.get("x-api-key") ?? headers.get("authorization"));
          if (JSON.stringify(body.messages).includes("Reply to the Claude Messages fixture.") &&
              JSON.stringify(body.system).includes("The packet's language field identifies")) {
            observations.push({effort:body.output_config?.effort, thinking:body.thinking?.type});
            if (rejectEffort) return Response.json({type:"error", error:{
              type:"invalid_request_error", message:"This model does not support the effort parameter.",
            }},{status:400});
          }
          if (rejectKey) return new Response("PRIVATE PROVIDER ERROR",{status:401});
          return fetch("http://127.0.0.1:" + port + "/messages",init);
        };
        const runtime = new ManagedACP(
          app ? path.join(app,"Contents/Resources/assistant-runtimes/qwen") : source("node_modules/@qwen-code/qwen-code"),
          app ? path.join(app,"Contents/MacOS/Goga Desktop") : source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
          privateRoot,undefined,false,undefined,undefined,upstream,
        );
        const profile = {...info("claude"),auth:"claude-custom" as const,endpoint,model:"claude-sonnet-4-6"};
        const ask = () => {
          const env: Record<string, string> = expectedKey ? {ANTHROPIC_API_KEY:expectedKey} : {};
          return runtime.ask(
            {...profile,model,claudeCustomAuth:auth,claudeEffort:requestedEffort,envKeys:Object.keys(env),env},
            {question:"Reply to the Claude Messages fixture.",intent:"screen.help",locale:"en",attachments:[]},
            [],
            AbortSignal.timeout(30000),
          );
        };
        expect(await runtime.probe(profile,AbortSignal.timeout(25000))).toMatchObject({available:true});
        expect(calls).toEqual([]);
        await expect(ask()).resolves.toContain("synthetic desktop reply");
        expect(calls).toContain(null);
        expect(observations.at(-1)?.thinking).toBe("adaptive");
        const nativeDefault = observations.at(-1)?.effort;
        requestedEffort = "low";
        expectedKey = "synthetic-anthropic-server-key";
        await expect(ask()).resolves.toContain("synthetic desktop reply");
        expect(calls).toContain(expectedKey);
        expect(observations.at(-1)).toEqual({effort:"low",thinking:"adaptive"});
        requestedEffort = undefined;
        auth = "bearer";
        await expect(ask()).resolves.toContain("synthetic desktop reply");
        expect(calls).toContain("Bearer " + expectedKey);
        expect(observations.at(-1)).toEqual({effort:nativeDefault,thinking:"adaptive"});
        model = "vendor/arbitrary-v3[1m]";
        requestedEffort = "Deep-v2.1";
        await expect(ask()).resolves.toContain("synthetic desktop reply");
        expect(observations.at(-1)?.effort).toBe("Deep-v2.1");
        rejectEffort = true;
        const beforeRejection = observations.length;
        await expect(ask()).rejects.toThrow(t("assistantHost.claudeCustomEffortRejected", {effort:"Deep-v2.1",status:400}));
        expect(observations.slice(beforeRejection).map(packet=>packet.effort)).toEqual(["Deep-v2.1"]);
        rejectEffort = false;
        expect(visited.every(row=>row==="POST /messages")).toBe(true);
        rejectKey = true;
        const failedBefore = calls.length;
        const error = await ask().then(() => undefined, (failure: unknown) => failure);
        expect(calls.length).toBeGreaterThan(failedBefore);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toBe(t("assistantHost.customHttp",{status:401}));
        expect(error).toMatchObject({issue:{kind:"authorization",status:401}});
      });
    } finally { await rm(root,{recursive:true,force:true}); }
  },
  120000,
);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1")(
  "real Codex receives a custom server answer with and without a server key",
  async () => {
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    await withAssistantModel([], async (port, visited) => {
      const endpoint = "https://models.example.org/gateway/v1";
      const requests: { model: string; auth: string | null }[] = [];
      let rejectKey = false;
      const upstream: typeof fetch = async (url, init) => {
        expect(url).toBe(endpoint + "/responses");
        expect(init?.method).toBe("POST");
        expect(init?.redirect).toBe("error");
        const body = JSON.parse(String(init?.body));
        expect(body.store).toBe(false);
        expect(JSON.stringify(body.input)).toContain(
          "custom-responses-fixture",
        );
        requests.push({
          model: body.model,
          auth: new Headers(init?.headers).get("authorization"),
        });
        if (rejectKey)
          return new Response("backend error body must not surface", {
            status: 401,
          });
        return fetch("http://127.0.0.1:" + port + "/responses", init);
      };
      const runtime = new ManagedACP(
        app
          ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
          : source("node_modules/@qwen-code/qwen-code"),
        app
          ? path.join(app, "Contents/MacOS/Goga Desktop")
          : source(
              "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
            ),
        undefined,
        undefined,
        false,
        undefined,
        undefined,
        upstream,
      );
      const profile = {
        ...info("codex"),
        auth: "codex-custom" as const,
        endpoint,
      };
      expect(
        await runtime.probe(profile, AbortSignal.timeout(25000)),
      ).toMatchObject({
        available: true,
      });
      expect(visited).toEqual([]);
      const ask = (key?: string) =>
        runtime.ask(
          {
            ...profile,
            envKeys: key ? ["OPENAI_API_KEY"] : [],
            env: key ? { OPENAI_API_KEY: key } : {},
          },
          {
            question: "Answer custom-responses-fixture.",
            intent: "screen.help",
            attachments: [],
            locale: "en",
          },
          [],
          AbortSignal.timeout(32000),
        );
      for (const key of [undefined, "synthetic-server-key"]) {
        expect(JSON.parse(await ask(key))).toEqual({
          answer: "synthetic desktop reply",
        });
      }
      expect(requests).toEqual([
        { model: "fixture", auth: null },
        { model: "fixture", auth: "Bearer synthetic-server-key" },
      ]);
      expect(visited).toEqual(["POST /responses", "POST /responses"]);
      rejectKey = true;
      await expect(ask("synthetic-server-key")).rejects.toThrow(
        t("assistantHost.customHttp", { status: 401 }),
      );
    });
  },
  95000,
);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1").each([258400, undefined])(
  "the bundled Codex sends the selected reasoning effort and uses the selected model's window (effective tokens: %s)",
  async window => {
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    await withAssistantModel([], async (port, visited) => {
      const efforts: unknown[] = [];
      let catalogReads = 0;
      let observedPacket = "";
      let windowCalls = 0;
      const upstream: typeof fetch = async (url, init) => {
        expect(url).toBe("https://api.openai.com/v1/responses");
        const body = JSON.parse(String(init?.body));
        efforts.push(body.reasoning?.effort);
        observedPacket = JSON.stringify(body.input);
        return fetch("http://127.0.0.1:" + port + "/responses", init);
      };
      const rt = new ManagedACP(
        app
          ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
          : source("node_modules/@qwen-code/qwen-code"),
        app
          ? path.join(app, "Contents/MacOS/Goga Desktop")
          : source(
              "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
            ),
        undefined,
        upstream,
        false,
        {
          models: async () => { catalogReads++; return [
            { id: "another-model", name: "Other", contextWindowTokens: 999999 },
            {
              id: "gpt-6.2-sol",
              name: "Fixture model",
              reasoningEfforts: ["high"],
              ...(window && { contextWindowTokens: window }),
            },
          ]; },
          accessToken: async () => "synthetic-access",
        },
      );
      const p = {
        ...info("codex"),
        auth: "chatgpt" as const,
        endpoint: "",
        model: "gpt-6.2-sol",
        chatGPTRegistration: "synthetic-account",
        reasoningEffort: "high" as const,
      };
      const answer = await rt.ask(
        p,
        {
          question: "Synthetic fixture",
          intent: "screen.help",
          attachments: [],
        },
        [],
        AbortSignal.timeout(30000),
        { list: [{ name: "scope_probe", description: "Measure this schema", inputSchema: { type: "object" } }], call: async () => ({}) },
        undefined, undefined, undefined, undefined,
        (available, overheadText) => {
          windowCalls++;
          expect(available).toBe(window);
          const overhead = JSON.parse(overheadText);
          expect(overhead.system).toContain("Never repeat a tool call solely because it appears in history");
          expect(overhead.toolSchemas).toContainEqual(expect.objectContaining({ name: "scope_probe" }));
          expect(overheadText).not.toContain("Synthetic fixture");
          return { recent: [{ source: 1, role: "user", text: "Measured-window-history-proof" }], summary: [], matches: [], compacted: false };
        },
      );
      expect(JSON.parse(answer)).toEqual({ answer: "synthetic desktop reply" });
      expect(visited).toEqual(["POST /responses"]);
      expect(efforts).toEqual(["high"]);
      expect(catalogReads).toBe(1);
      expect(windowCalls).toBe(1);
      expect(observedPacket).toContain("Measured-window-history-proof");
    });
  },
  40000,
);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1")(
  "bundled Codex reads the current topic through scoped tools without touching any worktree",
  async () => {
    const { assistantExecutor } = await import("../src/host/assistant/tools");
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    await withAssistantConflict(async (fixture) => {
      const controller = new AbortController();
      const approve = async () => {
        throw Error(
          "The read-only grant must not bring up an individual permission",
        );
      };
      const workdir = await fixture.svc.assistantWorkingDirectory(fixture.ref, fixture.owner);
      const tools = assistantExecutor(fixture.svc)(
        fixture.ref,
        approve,
        controller.signal,
        async () => {
          expect(await fixture.svc.assistantOwner(fixture.ref)).toBe(
            fixture.owner,
          );
        },
        () => {},
        workdir,
      );
      const before = await fixture.svc.readOverviewFile(
        fixture.ref,
        "policy.txt",
      );
      const primary = fixture.ref.projectId;
      const original = await fixture.svc.assistantWorkingDirectory(
        primary,
        await fixture.svc.assistantOwner(primary),
      );
      expect(workdir.path).not.toBe(original.path);
      await expect(
        fixture.svc.assistantWorkingDirectory(fixture.ref, await fixture.svc.assistantOwner(primary)),
      ).rejects.toThrow();
      let seenCurrentContents = false;
      let seenAutonomous = false;
      const called: string[] = [];
      const runtime = new ManagedACP(
        app
          ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
          : source("node_modules/@qwen-code/qwen-code"),
        app
          ? path.join(app, "Contents/MacOS/Goga Desktop")
          : source(
              "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
            ),
      );
      try {
        await withAssistantModel(
          [
            { name: "workspace_read", args: () => ({ path: "policy.txt" }) },
            {
              name: "workspace_list",
              args: (request) => {
                seenCurrentContents =
                  request.includes("<<<<<<< HEAD") && request.includes(">>>>>>> incoming");
                seenAutonomous = request.includes("Do not ask the user any questions, in a tool or in text.");
                return {};
              },
            },
          ],
          async (port) => {
            const answer = await runtime.ask(
              info("codex", port),
              {
                question: "Read policy.txt and list this workspace.",
                intent: "screen.help",
                attachments: [],
                autonomous: true,
              },
              [],
              AbortSignal.any([controller.signal, AbortSignal.timeout(30000)]),
              {
                list: tools.list,
                call: async (name, args) => {
                  called.push(name);
                  return tools.call(name, args);
                },
              },
              workdir,
            );
            expect(answer).toContain("synthetic desktop reply");
          },
        );
        expect(called).toEqual(["workspace_read", "workspace_list"]);
        expect(seenCurrentContents).toBe(true);
        expect(seenAutonomous).toBe(true);
        expect(
          await fixture.svc.readOverviewFile(fixture.ref, "policy.txt"),
        ).toEqual(before);
        expect(await fixture.unmerged()).not.toBe("");
        await fixture.assertUntouched();
      } finally {
        controller.abort();
      }
    });
  },
  50000,
);

it
  .skipIf(
    process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
      process.platform !== "darwin" ||
      process.arch !== "arm64",
  )
  .each(["custom", "chatgpt", "chatgpt-headerless"] as const)(
  "projects ACP Codex text before completion when the synthetic %s Responses stream is safely forwarded",
  async (route) => {
    const { realpath } = await import("node:fs/promises");
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const headerless = route === "chatgpt-headerless";
    const model = route === "custom" ? "fixture" : "gpt-6.2-sol";
    const endpoint = "https://models.example.org/gateway/v1";
    const before = '{"answer":"Codex interim answer ';
    const after = 'finishes here.","proposal":{"text":"PRIVATE PROPOSAL"}}';
    let finish: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let previewBeforeFinish = false;
    let requestCount = 0;
    const previews: string[] = [];
    const fetchFixture: typeof fetch = async (url, init) => {
      expect(url).toBe(
        route === "custom"
          ? endpoint + "/responses"
          : "https://api.openai.com/v1/responses",
      );
      expect(init?.method).toBe("POST");
      expect(JSON.parse(String(init?.body)).model).toBe(model);
      requestCount++;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          let seq = 0;
          const encoder = new TextEncoder();
          const event = (type: string, payload: object) =>
            controller.enqueue(
              encoder.encode(
                "event: " +
                  type +
                  "\ndata: " +
                  JSON.stringify({ type, sequence_number: seq++, ...payload }) +
                  "\n\n",
              ),
            );
          const head = {
            id: "resp_live_fixture",
            object: "response",
            created_at: 1,
            model,
            output: [],
            status: "in_progress",
          };
          const id = "msg_live_fixture";
          const position = { item_id: id, output_index: 0, content_index: 0 };
          const item = {
            id,
            type: "message",
            role: "assistant",
            status: "completed",
            content: [
              { type: "output_text", text: before + after, annotations: [] },
            ],
          };
          event("response.created", {
            response: headerless ? { id: head.id } : head,
          });
          if (headerless)
            event("response.metadata", {
              response_id: head.id,
              metadata: {
                openai_chatgpt_moderation_metadata: { presentation: "inline" },
              },
            });
          event("response.output_item.added", {
            output_index: 0,
            item: { ...item, status: "in_progress", content: [] },
          });
          event("response.content_part.added", {
            ...position,
            part: { type: "output_text", text: "", annotations: [] },
          });
          event("response.output_text.delta", { ...position, delta: before });
          finish = () => {
            if (!finish) return;
            finish = undefined;
            clearTimeout(timer);
            event("response.output_text.delta", { ...position, delta: after });
            event("response.output_text.done", {
              ...position,
              text: before + after,
            });
            event("response.content_part.done", {
              ...position,
              part: item.content[0],
            });
            event("response.output_item.done", { output_index: 0, item });
            event("response.completed", {
              response: headerless
                ? { id: head.id }
                : {
                    ...head,
                    status: "completed",
                    output: [item],
                    usage: { input_tokens: 15, output_tokens: 5, total_tokens: 20 },
                  },
            });
            controller.close();
          };
          timer = setTimeout(finish, 4000);
        },
        cancel() {
          clearTimeout(timer);
          finish = undefined;
        },
      });
      return new Response(body, {
        headers: headerless ? {} : { "Content-Type": "text/event-stream" },
      });
    };
    const runtime = new ManagedACP(
      app
        ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
        : await realpath(source("node_modules/@qwen-code/qwen-code")),
      app
        ? path.join(app, "Contents/MacOS/Goga Desktop")
        : await realpath(
            source(
              "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
            ),
          ),
      undefined,
      fetchFixture,
      false,
      {
        models: async () => [
          { id: model, name: "Synthetic model", reasoningEfforts: ["high"] },
        ],
        accessToken: async () => "synthetic-access",
      },
      undefined,
      fetchFixture,
    );
    try {
      const answer = await runtime.ask(
        {
          ...info("codex"),
          model,
          ...(route === "custom"
            ? { auth: "codex-custom" as const, endpoint }
            : {
                auth: "chatgpt" as const,
                endpoint: "",
                chatGPTRegistration: "synthetic-account",
                reasoningEffort: "high" as const,
              }),
        },
        {
          question: "Give the synthetic Codex stream.",
          intent: "screen.help",
          attachments: [],
        },
        [],
        AbortSignal.timeout(30000),
        undefined,
        undefined,
        undefined,
        (chunk) => {
          previews.push(chunk);
          if (chunk === "Codex interim answer" && finish) {
            previewBeforeFinish = true;
            finish();
          }
        },
      );
      expect(requestCount).toBe(1);
      expect(previewBeforeFinish).toBe(true);
      expect(previews[0]).toBe("Codex interim answer");
      expect(previews.join("\n")).not.toContain("PRIVATE PROPOSAL");
      expect(JSON.parse(answer)).toEqual({
        answer: "Codex interim answer finishes here.",
        proposal: { text: "PRIVATE PROPOSAL" },
      });
    } finally {
      clearTimeout(timer);
      finish?.();
    }
  },
  35000,
);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    !!process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE ||
    process.platform !== "darwin" ||
    process.arch !== "arm64",
).each(["claude", "opencode"] as const)(
  "projects early ACP text from the real %s adapter when its synthetic backend is still paused",
  async (name) => {
    const { realpath } = await import("node:fs/promises");
    const runtime = new ManagedACP(
      await realpath(source("node_modules/@qwen-code/qwen-code")),
      await realpath(source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")),
    );
    let finish: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let gotPreview = false;
    const pause = () => new Promise<void>((resolve) => {
      finish = () => {
        finish = undefined;
        clearTimeout(timer);
        resolve();
      };
      timer = setTimeout(finish, 5000);
    });
    try {
      await withAssistantModel([], async (port) => {
        const full = await runtime.ask(
          info(name, port),
          { question: "Give the synthetic stream.", intent: "screen.help", attachments: [] },
          [],
          AbortSignal.timeout(30000),
          undefined,
          undefined,
          undefined,
          (text) => {
            if (text === "synthetic desktop" && finish) {
              gotPreview = true;
              finish();
            }
          },
        );
        expect(gotPreview).toBe(true);
        expect(JSON.parse(full).answer).toBe("synthetic desktop reply");
      }, undefined, pause);
    } finally {
      finish?.();
      clearTimeout(timer);
    }
  },
  35000,
);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" ||
    process.arch !== "arm64",
)(
  "continues a real Codex ChatGPT turn after a local tool when the headerless follow-up includes metadata",
  async () => {
    const { realpath } = await import("node:fs/promises");
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const model = "gpt-6.2-sol";
    const toolName = "fixture_read";
    const toolResult = "synthetic local tool result";
    const firstText = '{"answer":"Codex checked the fixture ';
    const rest = 'and finished."}';
    const encoder = new TextEncoder();
    let requests = 0;
    let toolCalls = 0;
    let earlyText = false;
    let finish: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const fetchFixture: typeof fetch = async (url, init) => {
      expect(url).toBe("https://api.openai.com/v1/responses");
      const payload = JSON.parse(String(init?.body)) as {
        input: unknown[];
        tools?: Array<{ name?: string; tools?: Array<{ name: string }> }>;
      };
      const callTool = ++requests === 1;
      const namespace = callTool
        ? payload.tools?.find((tool) =>
            tool.tools?.some(({ name }) => name === toolName),
          )?.name
        : undefined;
      const callable = namespace
        ? toolName
        : payload.tools?.find(({ name }) => name?.endsWith(toolName))?.name;
      if (callTool) expect(callable).toBeTruthy();
      else expect(JSON.stringify(payload.input)).toContain(toolResult);
      const responseId = "resp_tool_round_" + requests;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            let sequence = 0;
            const event = (type: string, body: object) =>
              controller.enqueue(
                encoder.encode(
                  "event: " +
                    type +
                    "\ndata: " +
                    JSON.stringify({
                      type,
                      sequence_number: sequence++,
                      ...body,
                    }) +
                    "\n\n",
                ),
              );
            const head = {
              id: responseId,
              object: "response",
              status: "in_progress",
              output: [],
            };
            event("response.created", { response: head });
            if (callTool) {
              const tool = {
                id: "fc_fixture",
                type: "function_call",
                name: callable,
                call_id: "call_fixture",
                arguments: "{}",
                status: "completed",
                ...(namespace ? { namespace } : {}),
              };
              const position = { item_id: tool.id, output_index: 0 };
              event("response.output_item.added", {
                output_index: 0,
                item: { ...tool, arguments: "", status: "in_progress" },
              });
              event("response.function_call_arguments.delta", {
                ...position,
                delta: "{}",
              });
              event("response.function_call_arguments.done", {
                ...position,
                arguments: "{}",
              });
              event("response.output_item.done", {
                output_index: 0,
                item: tool,
              });
              event("response.completed", {
                response: { ...head, status: "completed", output: [tool] },
              });
              controller.close();
              return;
            }

            event("response.metadata", {
              response_id: responseId,
              metadata: {
                openai_chatgpt_moderation_metadata: { presentation: "inline" },
              },
            });
            const position = {
              item_id: "msg_fixture",
              output_index: 0,
              content_index: 0,
            };
            const partial = {
              id: position.item_id,
              type: "message",
              role: "assistant",
              status: "in_progress",
            };
            event("response.output_item.added", {
              output_index: 0,
              item: { ...partial, content: [] },
            });
            event("response.output_text.delta", {
              ...position,
              delta: firstText,
            });
            finish = () => {
              finish = undefined;
              clearTimeout(timer);
              event("response.output_text.delta", { ...position, delta: rest });
              event("response.output_item.done", {
                output_index: 0,
                item: {
                  ...partial,
                  status: "completed",
                  content: [{ type: "output_text", text: firstText + rest }],
                },
              });
              event("response.completed", { response: { id: responseId } });
              controller.close();
            };
            timer = setTimeout(finish, 4000);
          },
          cancel() {
            clearTimeout(timer);
            finish = undefined;
          },
        }),
      );
    };
    const runtime = new ManagedACP(
      app
        ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
        : await realpath(source("node_modules/@qwen-code/qwen-code")),
      app
        ? path.join(app, "Contents/MacOS/Goga Desktop")
        : await realpath(
            source(
              "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
            ),
          ),
      undefined,
      fetchFixture,
      false,
      {
        models: async () => [
          { id: model, name: "Synthetic model", reasoningEfforts: ["high"] },
        ],
        accessToken: async () => "synthetic-access",
      },
    );
    try {
      const answer = await runtime.ask(
        {
          ...info("codex"),
          model,
          endpoint: "",
          auth: "chatgpt",
          chatGPTRegistration: "synthetic-account",
          reasoningEffort: "high",
        },
        {
          question: "Call the fixture tool, then respond.",
          intent: "screen.help",
          attachments: [],
        },
        [],
        AbortSignal.timeout(30000),
        {
          list: [
            {
              name: toolName,
              description:
                "Return a harmless synthetic result without accessing files.",
              inputSchema: {
                type: "object",
                additionalProperties: false,
                properties: {},
              },
            },
          ],
          call: async (name, args) => {
            expect(name).toBe(toolName);
            expect(args).toEqual({});
            toolCalls++;
            return { result: toolResult };
          },
        },
        undefined,
        undefined,
        (text) => {
          if (text === "Codex checked the fixture" && finish) {
            earlyText = true;
            finish();
          }
        },
      );
      expect(requests).toBe(2);
      expect(earlyText).toBe(true);
      expect(JSON.parse(answer).answer).toBe(
        "Codex checked the fixture and finished.",
      );
    } finally {
      clearTimeout(timer);
      finish?.();
      expect(toolCalls).toBe(1);
    }
  },
  35000,
);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" ||
    process.arch !== "arm64",
)(
  "lets real ChatGPT Codex finish after 100 local operations without running operation 101",
  async () => {
    const { realpath } = await import("node:fs/promises");
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const model = "gpt-6.2-sol";
    const toolName = "fixture_read";
    const requests: {
      input: { type?: string; call_id?: string; output?: unknown }[];
    }[] = [];
    let executed = 0;
    await withAssistantModel(
      Array.from({ length: 101 }, () => ({ name: toolName, args: () => ({}) })),
      async (port) => {
        const upstream: typeof fetch = async (url, init) => {
          expect(url).toBe("https://api.openai.com/v1/responses");
          return fetch("http://127.0.0.1:" + port + "/v1/responses", {
            method: init?.method,
            body: init?.body,
            signal: init?.signal,
            headers: { "content-type": "application/json" },
          });
        };
        const runtime = new ManagedACP(
          app
            ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
            : await realpath(source("node_modules/@qwen-code/qwen-code")),
          app
            ? path.join(app, "Contents/MacOS/Goga Desktop")
            : await realpath(
                source(
                  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
                ),
              ),
          undefined,
          upstream,
          false,
          {
            models: async () => [
              { id: model, name: "Synthetic model", reasoningEfforts: ["high"] },
            ],
            accessToken: async () => "synthetic-access",
          },
        );
        const answer = await runtime.ask(
          {
            ...info("codex"),
            model,
            endpoint: "",
            auth: "chatgpt",
            chatGPTRegistration: "synthetic-account",
            reasoningEffort: "high",
          },
          {
            question: "Run the harmless fixture operations and sum up the result.",
            intent: "screen.help",
            attachments: [],
          },
          [],
          AbortSignal.timeout(30000),
          {
            list: [
              {
                name: toolName,
                description: "Returns a synthetic turn number without accessing files.",
                inputSchema: {
                  type: "object",
                  additionalProperties: false,
                  properties: {},
                },
              },
            ],
            call: async (name, args) => {
              expect(name).toBe(toolName);
              expect(args).toEqual({});
              return { completed: ++executed };
            },
          },
        );
        expect(executed).toBe(100);
        expect(requests).toHaveLength(102);
        const last = requests.at(-1)?.input;
        const findResult = (round: number) => last?.find(
          (item) => item.type === "function_call_output" &&
            item.call_id === "tool_fixture_" + round,
        )?.output;
        expect(JSON.stringify(findResult(100))).toContain("100");
        expect(JSON.stringify(findResult(101))).toMatch(/tool-call limit/i);
        expect(JSON.stringify(findResult(101))).toMatch(/stop calling tools/i);
        expect(JSON.stringify(findResult(101))).not.toContain("Unsupported operation");
        expect(JSON.parse(answer).answer).toBe("synthetic desktop reply");
      },
      (body) => requests.push(JSON.parse(body)),
    );
  },
  35000,
);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" ||
    process.arch !== "arm64",
)(
  "lets real ChatGPT Codex finish a typed stream whose connection outlives its terminal event",
  async () => {
    const { realpath } = await import("node:fs/promises");
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const model = "gpt-6.2-sol";
    const toolName = "fixture_read";
    const toolResult = "synthetic result from the one local tool";
    const wire = '{"answer":"Synthetic typed stream finished."}';
    let requests = 0;
    let toolCalls = 0;
    let upstreamCancelled = false;
    await withAssistantModel(
      [{ name: toolName, args: () => ({}) }],
      async (port) => {
        const upstream: typeof fetch = async (url, init) => {
          expect(url).toBe("https://api.openai.com/v1/responses");
          if (++requests === 1)
            return fetch("http://127.0.0.1:" + port + "/v1/responses", {
              method: init?.method,
              body: init?.body,
              signal: init?.signal,
              headers: { "content-type": "application/json" },
            });
          expect(String(init?.body)).toContain(toolResult);
          const encoder = new TextEncoder();
          const responseId = "resp_typed_fixture";
          const msgId = "msg_typed_fixture";
          const pos = { item_id: msgId, output_index: 0, content_index: 0 };
          const item = {
            id: msgId,
            type: "message",
            role: "assistant",
            status: "completed",
            content: [{ type: "output_text", text: wire }],
          };
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                let sequence = 0;
                const send = (type: string, fields: object) =>
                  controller.enqueue(
                    encoder.encode(
                      "event: " +
                        type +
                        "\ndata: " +
                        JSON.stringify({
                          type,
                          sequence_number: sequence++,
                          ...fields,
                        }) +
                        "\n\n",
                    ),
                  );
                const aborted = () => {
                  upstreamCancelled = true;
                  try {
                    controller.error(
                      new Error(
                        "The loopback reader closed the synthetic body.",
                      ),
                    );
                  } catch {}
                };
                init?.signal?.addEventListener("abort", aborted, {
                  once: true,
                });
                send("response.created", { response: { id: responseId } });
                send("response.output_item.added", {
                  output_index: 0,
                  item: { ...item, status: "in_progress", content: [] },
                });
                send("response.output_text.delta", { ...pos, delta: wire });
                send("response.output_item.done", { output_index: 0, item });
                send("response.completed", { response: { id: responseId } });
                // No EOF: the valid, fully framed terminal event is decisive.
              },
              cancel() {
                upstreamCancelled = true;
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        };
        const runtime = new ManagedACP(
          app
            ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
            : await realpath(source("node_modules/@qwen-code/qwen-code")),
          app
            ? path.join(app, "Contents/MacOS/Goga Desktop")
            : await realpath(
                source(
                  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
                ),
              ),
          undefined,
          upstream,
          false,
          {
            models: async () => [
              {
                id: model,
                name: "Synthetic model",
                reasoningEfforts: ["high"],
              },
            ],
            accessToken: async () => "synthetic-access",
          },
        );
        const answer = await runtime.ask(
          {
            ...info("codex"),
            model,
            endpoint: "",
            auth: "chatgpt",
            chatGPTRegistration: "synthetic-account",
            reasoningEffort: "high",
          },
          {
            question: "Call the harmless test tool, then reply.",
            intent: "screen.help",
            attachments: [],
          },
          [],
          AbortSignal.timeout(10000),
          {
            list: [
              {
                name: toolName,
                description:
                  "Returns a synthetic result without accessing files.",
                inputSchema: {
                  type: "object",
                  additionalProperties: false,
                  properties: {},
                },
              },
            ],
            call: async (name, args) => {
              expect(name).toBe(toolName);
              expect(args).toEqual({});
              toolCalls++;
              return { result: toolResult };
            },
          },
        );
        expect(requests).toBe(2);
        expect(toolCalls).toBe(1);
        expect(upstreamCancelled).toBe(true);
        expect(JSON.parse(answer)).toEqual(JSON.parse(wire));
      },
    );
  },
  15000,
);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" ||
    process.arch !== "arm64",
)(
  "retries the second ChatGPT model request in real Codex without repeating the local tool",
  async () => {
    const { realpath } = await import("node:fs/promises");
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const model = "gpt-6.2-sol";
    const toolName = "fixture_read";
    const toolResult = "synthetic evidence from a single tool invocation";
    const requests: string[] = [];
    let toolCalls = 0;
    await withAssistantModel(
      [{ name: toolName, args: () => ({}) }],
      async (port) => {
        const upstream: typeof fetch = async (url, init) => {
          expect(url).toBe("https://api.openai.com/v1/responses");
          requests.push(String(init?.body));
          if (requests.length === 2) {
            // Deliver successful HTTP headers, then reject the first read
            // before Codex is exposed to any part of this inference result.
            const cause = Object.assign(new Error("Synthetic socket closed"), {
              code: "UND_ERR_SOCKET",
            });
            return new Response(new ReadableStream({
              start(controller) {
                controller.error(new TypeError("terminated", { cause }));
              },
            }), { headers: { "content-type": "text/event-stream" } });
          }
          return fetch("http://127.0.0.1:" + port + "/v1/responses", {
            method: init?.method,
            body: init?.body,
            signal: init?.signal,
            headers: { "content-type": "application/json" },
          });
        };
        const runtime = new ManagedACP(
          app
            ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
            : await realpath(source("node_modules/@qwen-code/qwen-code")),
          app
            ? path.join(app, "Contents/MacOS/Goga Desktop")
            : await realpath(
                source(
                  "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
                ),
              ),
          undefined,
          upstream,
          false,
          {
            models: async () => [
              { id: model, name: "Synthetic model", reasoningEfforts: ["high"] },
            ],
            accessToken: async () => "synthetic-access",
          },
        );
        const answer = await runtime.ask(
          {
            ...info("codex"),
            model,
            endpoint: "",
            auth: "chatgpt",
            chatGPTRegistration: "synthetic-account",
            reasoningEffort: "high",
          },
          {
            question: "Call the harmless fixture tool and then explain the result.",
            intent: "screen.help",
            attachments: [],
          },
          [],
          AbortSignal.timeout(10000),
          {
            list: [
              {
                name: toolName,
                description: "Returns synthetic evidence without accessing files.",
                inputSchema: {
                  type: "object",
                  additionalProperties: false,
                  properties: {},
                },
              },
            ],
            call: async (name, args) => {
              expect(name).toBe(toolName);
              expect(args).toEqual({});
              toolCalls++;
              return { result: toolResult };
            },
          },
        );
        expect(requests).toHaveLength(3);
        expect(requests[0]).not.toContain(toolResult);
        expect(requests[1]).toContain(toolResult);
        expect(requests[2]).toBe(requests[1]);
        expect(toolCalls).toBe(1);
        expect(JSON.parse(answer).answer).toBe("synthetic desktop reply");
      },
    );
  },
  15000,
);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
  process.platform !== "darwin" || process.arch !== "arm64",
).each([
  { name: "eleventh inference after forty tools", batches: Array<number>(10).fill(4),
    failure: "server_error", retry: true, headerless: false },
  { name: "fifth inference with temporarily unavailable ChatGPT usage after fifteen tools",
    batches: [4, 4, 4, 3], failure: "subscription_sharing_usage_unavailable", retry: true, headerless: false },
  { name: "fifth inference with temporarily unavailable ChatGPT usage after fifteen tools on a headerless stream",
    batches: [4, 4, 4, 3], failure: "subscription_sharing_usage_unavailable", retry: true, headerless: true },
  { name: "fifth inference with ChatGPT usage limit after fifteen tools",
    batches: [4, 4, 4, 3], failure: "subscription_sharing_usage_limit_exceeded", retry: false, headerless: true },
])("handles the $name in real Codex without replaying tool calls", async ({ batches, failure, retry, headerless }) => {
  const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
  const model = "gpt-6.2-sol", toolName = "fixture_read";
  const calls: number[] = [], attempts: string[] = [];
  const totalTools = batches.reduce((total, size) => total + size, 0);
  const failedRound = batches.length + 1;
  const privateMessage = "Synthetic provider text that must stay private.";
  const privateParameter = "private_parameter_from_provider";
  await withAssistantModel([], async (port) => {
    const upstream: typeof fetch = async (url, init) => {
      expect(url).toBe("https://api.openai.com/v1/responses");
      const body = String(init?.body);
      attempts.push(body);
      const round = attempts.length;
      const payload = JSON.parse(body) as {
        tools: { name?: string; tools?: { name: string }[] }[];
        input: { type?: string; call_id?: string; output?: unknown }[];
      };
      const frames: string[] = [];
      const event = (type: string, fields: object) => {
        frames.push("data: " + JSON.stringify({ type, sequence_number: frames.length, ...fields }) + "\n\n");
      };
      const head = { id: "resp_batch_" + round, object: "response", status: "in_progress", output: [] };
      event("response.created", { response: head });
      if (round < failedRound) {
        const namespace = payload.tools.find(t => t.tools?.some(child => child.name === toolName))?.name;
        const name = namespace ? toolName : payload.tools.find(t => t.name?.endsWith(toolName))?.name;
        expect(name).toBeTruthy();
        const offset = batches.slice(0, round - 1).reduce((total, size) => total + size, 0);
        const output = Array.from({ length: batches[round - 1] }, (_, index) => {
          const n = offset + index;
          const item = { id: "fc_batch_" + n, call_id: "batch_" + n, type: "function_call",
            status: "completed", name, ...(namespace && { namespace }), arguments: JSON.stringify({ n }) };
          const pos = { item_id: item.id, output_index: index };
          event("response.output_item.added", { ...pos, item: { ...item, status: "in_progress", arguments: "" } });
          event("response.function_call_arguments.delta", { ...pos, delta: item.arguments });
          event("response.function_call_arguments.done", { ...pos, arguments: item.arguments });
          event("response.output_item.done", { ...pos, item });
          return item;
        });
        event("response.completed", { response: { ...head, status: "completed", output } });
      } else {
        const finished = payload.input.filter(i => i.type === "function_call_output");
        expect(finished).toHaveLength(totalTools);
        for (let n = 0; n < totalTools; n++) {
          expect(JSON.stringify(finished.find(i => i.call_id === "batch_" + n)?.output)).toContain("proof:" + n + ";");
        }
        if (round === failedRound) {
          event("response.failed", { response: { ...head, status: "failed",
            error: { code: failure, message: privateMessage, param: privateParameter } } });
        } else {
          expect(retry).toBe(true);
          expect(round).toBe(failedRound + 1);
          expect(body).toBe(attempts[failedRound - 1]);
          return fetch("http://127.0.0.1:" + port + "/v1/responses", {
            method: "POST", body, headers: { "content-type": "application/json" }, signal: init?.signal,
          });
        }
      }
      // Byte bodies avoid an implicit text/plain content type for the documented headerless route.
      return new Response(new TextEncoder().encode(frames.join("")), {
        headers: headerless ? {} : { "content-type": "text/event-stream" },
      });
    };
    const runtime = new ManagedACP(
      app ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
        : await realpath(source("node_modules/@qwen-code/qwen-code")),
      app ? path.join(app, "Contents/MacOS/Goga Desktop")
        : await realpath(source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")),
      undefined, upstream, false, {
        models: async () => [{ id: model, name: "Fixture", reasoningEfforts: ["high"] }],
        accessToken: async () => "synthetic-account-token",
      },
    );
    const answer = runtime.ask(
      { ...info("codex"), model, endpoint: "", auth: "chatgpt",
        chatGPTRegistration: "synthetic-account", reasoningEffort: "high" },
      { question: "Read the synthetic evidence and summarize.", intent: "screen.help", attachments: [] },
      [], AbortSignal.timeout(30000), {
        list: [{ name: toolName, description: "Read a synthetic item.", inputSchema: {
          type: "object", properties: { n: { type: "integer" } }, required: ["n"], additionalProperties: false,
        } }],
        call: async (name, args) => {
          const n = (args as { n: number }).n;
          calls.push(n);
          expect(name).toBe(toolName);
          return "proof:" + n + ";";
        },
      },
    );
    if (retry) await expect(answer.then(raw => JSON.parse(raw).answer)).resolves.toBe("synthetic desktop reply");
    else {
      await expect(answer).rejects.toThrow(t("assistantHost.plan.reason.planUsageLimit"));
      await expect(answer).rejects.not.toThrow(privateMessage);
      await expect(answer).rejects.not.toThrow(privateParameter);
    }
    expect([...calls].sort((a, b) => a - b)).toEqual(Array.from({ length: totalTools }, (_, n) => n));
    expect(attempts).toHaveLength(failedRound + Number(retry));
  });
}, 35000);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" || process.arch !== "arm64",
)("finishes a failed real Codex turn from its verified write without executing the tool a second time", async () => {
  const { AssistantDomain } = await import("../src/host/assistant/domain");
  const { appendFile } = await import("node:fs/promises");
  const { randomUUID } = await import("node:crypto");
  const { vi } = await import("vitest");
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "desktop-codex-evidence-"));
  const file = "accepted.txt", owned = "fixture-project", operation = "workspace_replace";
  const proof = "accepted-change-" + randomUUID(), model = "gpt-6.2-sol";
  const account = { id: randomUUID(), connected: true, planPermission: true };
  const models = async () => [{ id: model, name: "Synthetic" }];
  const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
  let executions = 0, inferences = 0, syntheses = 0;
  const verified = JSON.stringify({ operation, path: file, written: true });
  try {
    await withAssistantModel([{ name: operation, args: () => ({}) }], async port => {
      const upstream: typeof fetch = async (url, init) => {
        expect(url).toBe("https://api.openai.com/v1/responses");
        const body = String(init?.body);
        const p = JSON.parse(body);
        const frame = (type: string, response: object) => new Response(
          "data: " + JSON.stringify({ type, response }) + "\n\n",
          { headers: { "content-type": "text/event-stream" } },
        );
        if (p.tool_choice === "none") {
          syntheses++;
          expect(inferences).toBe(2);
          expect(p.tools).toEqual([]);
          const packet = JSON.parse(p.input[0].content[0].text);
          const checkpoint = JSON.parse(packet.evidence);
          expect(checkpoint.results.map((r: { receipt: string }) => r.receipt)).toEqual([verified]);
          expect(checkpoint.results[0].excerpt).toContain(proof);
          return frame("response.completed", {
            id: "resp_recovered", status: "completed",
            output: [{ id: "msg_recovered", type: "message", role: "assistant",
              content: [{ type: "output_text", text: "Verified one change." }] }],
          });
        }
        if (++inferences === 1) return fetch("http://127.0.0.1:" + port + "/v1/responses", {
          method: "POST", body, headers: { "content-type": "application/json" }, signal: init?.signal,
        });
        expect(inferences).toBe(2);
        expect(body).toContain(proof);
        return frame("response.failed", { id: "resp_refused", status: "failed", output: [],
          error: { code: "context_length_exceeded", message: "Non-retryable fixture error." } });
      };
      const transport = new ManagedACP(
        app ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
          : await realpath(source("node_modules/@qwen-code/qwen-code")),
        app ? path.join(app, "Contents/MacOS/Goga Desktop")
          : await realpath(source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")),
        undefined, upstream, false, { models, accessToken: async () => "synthetic-account-token" },
      );
      const domain = new AssistantDomain(
        root, {
          seal: (text: string) => Buffer.from(text).toString("base64"),
          open: (text: string) => Buffer.from(text, "base64").toString(),
        }, async s => "scope:" + JSON.stringify(s), transport,
        (scope, approve, _signal, verify, durable) => ({
          list: [{ name: operation, description: "Append one harmless marker to the disposable file.",
            inputSchema: { type: "object", properties: {}, additionalProperties: false } }],
          call: async (name, _args, requestSignal, record) => {
            executions++;
            expect(name).toBe(operation);
            expect(scope).toBe(owned);
            expect(await approve({ label: operation, detail: "Append synthetic evidence.", path: file, mutates: true }, requestSignal)).toBe(true);
            await verify();
            await appendFile(path.join(root, file), proof + "\n");
            await durable(verified);
            record?.(verified);
            return { replaced: true, evidence: proof };
          },
        }), undefined,
        { models, list: async () => [account], signIn: async () => account,
          signOut: async () => ({ remoteRevoked: false }) },
      );
      try {
        const profile = await domain.saveConnection({ name: "Fixture", agent: "codex", model,
          auth: "chatgpt", endpoint: "", chatGPTAccountId: account.id });
        const chat = await domain.open(owned, profile.id);
        const failed = expect(domain.send(chat.handle, 0, {
          question: "Make the reviewed test change and summarize.", intent: "screen.help", attachments: [],
        }, randomUUID())).rejects.toThrow(t("assistantHost.plan.reason.context"));
        const permission = await vi.waitFor(async () => {
          const rows = await domain.permissions(chat.handle, 0);
          expect(rows).toHaveLength(1);
          return rows[0];
        }, { timeout: 12000 });
        await domain.decide(chat.handle, 0, permission.id, true);
        await failed;
        const after = await domain.open(owned, profile.id);
        expect(after.recovery).toMatchObject({ messageIndex: 1 });
        const ticket = after.recovery!.id;
        const other = await domain.open("neighbour-project", profile.id);
        expect(other.recovery).toBeUndefined();
        await expect(domain.finishFromEvidence(other.handle, 0, ticket)).rejects.toThrow();
        expect(syntheses).toBe(0);
        const done = await domain.finishFromEvidence(chat.handle, 0, ticket);
        expect(done.messages).toHaveLength(2);
        expect(done.messages[0]).toEqual(after.messages[0]);
        expect(done.messages[1]).toMatchObject({ text: "Verified one change.", receipts: [verified] });
        expect(done.messages[1].toolActivity).toHaveLength(1);
        expect(done.recovery).toBeUndefined();
        expect(executions).toBe(1);
        expect(inferences).toBe(2);
        expect(syntheses).toBe(1);
        expect(await readFile(path.join(root, file), "utf8")).toBe(proof + "\n");
      } finally {
        domain.dispose();
      }
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 35000);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" || process.arch !== "arm64",
)("sends the original middle decision through bundled ACP after reopening a long conversation without replaying a tool", async () => {
  const { AssistantDomain } = await import("../src/host/assistant/domain");
  const { randomUUID } = await import("node:crypto");
  const root = await mkdtemp(path.join(await realpath(tmpdir()), "desktop-codex-history-"));
  const model = "fixture", owner = "history-project";
  const first = "Always report in Russian and give the reason for each choice.";
  const middle = "We choose the quartz-canary launch policy: only Tuesday at 14:50.";
  const correction = "Update the quartz-canary launch policy: use Wednesday at 16:35 instead.";
  const fresh = "The latest note is preserved verbatim.\n\n  Indentation matters here.";
  const finalQuestion = "What did we finally decide about the quartz-canary launch policy?";
  const reviewed = "Quartz-canary launch policy: the scheduler consumes a signed ledger and the review assistant checks it.";
  const rawMarker = "PRIVATE_FILE_RESULT_" + randomUUID();
  const account = { id: randomUUID(), connected: true, planPermission: true };
  const models = async () => [{ id: model, name: "Synthetic", contextWindowTokens: 32_768 }];
  const accounts = { list: async () => [account], models,
    signIn: async () => account, signOut: async () => ({ remoteRevoked: false }) };
  const crypt = { seal: (s: string) => Buffer.from(s).toString("base64"),
    open: (s: string) => Buffer.from(s, "base64").toString() };
  let toolCalls = 0;
  const makeDomain = (transport: ConstructorParameters<typeof AssistantDomain>[3]) =>
    new AssistantDomain(root, crypt, async (scope) => JSON.stringify(scope), transport,
      () => ({
        list: [{ name: "workspace_read", description: "Read a disposable fixture.", inputSchema: {} }],
        async call(_name, _args, _signal, record) {
          toolCalls++;
          record?.("workspace_read: synthetic-fixture.yml");
          return { content: rawMarker };
        },
      }), undefined, accounts);
  try {
    const original = makeDomain({
      probe: async () => ({ available: true, message: "fixture" }),
      async ask(_connection, prompt, _context, _signal, tools) {
        if (prompt.question === correction) {
          await tools!.call("workspace_read", {});
          return JSON.stringify({ answer: reviewed });
        }
        return JSON.stringify({ answer: "Synthetic acknowledgement." });
      },
    });
    let id: string;
    try {
      const profile = await original.saveConnection({ name: "Synthetic context test", agent: "codex",
        model, auth: "chatgpt", endpoint: "", chatGPTAccountId: account.id });
      id = profile.id;
      const chat = await original.open(owner, id);
      for (const question of [
        first,
        ...Array.from({ length: 12 }, (_, n) => `Investigate work item ${n}. ` + "unrelated details ".repeat(450)),
        middle, correction,
        ...Array.from({ length: 15 }, (_, n) => `Review unrelated background ${n}. ` + "synthetic material ".repeat(450)),
        fresh,
      ]) {
        await original.send(chat.handle, chat.generation, {
          question, intent: "screen.help", attachments: [], locale: "en",
        }, randomUUID());
      }
    } finally {
      original.dispose();
    }
    expect(toolCalls).toBe(1);
    const requests: string[] = [];
    await withAssistantModel([], async (port, visits) => {
      const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
      const runtime = new ManagedACP(
        app ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
          : await realpath(source("node_modules/@qwen-code/qwen-code")),
        app ? path.join(app, "Contents/MacOS/Goga Desktop")
          : await realpath(source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")),
        undefined,
        (_url, init) =>
          fetch("http://127.0.0.1:" + port + "/v1/responses", {
            method: "POST", headers: { "content-type": "application/json" },
            body: init?.body, signal: init?.signal,
          }),
        false, { models, accessToken: async () => "synthetic-context-token" },
      );
      const reopened = makeDomain(runtime);
      try {
        const chat = await reopened.open(owner, id!);
        const done = await reopened.send(chat.handle, chat.generation, {
          question: finalQuestion, intent: "project.history-search", locale: "en",
          attachments: [{ kind: "screen", title: "Screen", text: "Project / History" }],
        }, randomUUID());
        expect(done.messages.at(-1)?.text).toBe("synthetic desktop reply");
        expect(visits).toEqual(["POST /v1/responses"]);
      } finally {
        reopened.dispose();
      }
    }, (body) => requests.push(body));
    expect(requests).toHaveLength(1);
    const wire = JSON.parse(requests[0]);
    const outgoing = wire.input.flatMap((item: { role?: string; content?: { text?: string }[] }) =>
      item.role === "user" ? (item.content ?? []).map((part) => part.text ?? "") : [],
    ).map((raw: string) => {
      try { return JSON.parse(raw); } catch { return null; }
    }).find((input: { question?: string } | null) => input?.question === finalQuestion);
    expect(outgoing).toBeDefined();
    const history = outgoing.conversation;
    expect(history).toMatchObject({ compacted: true });
    expect(history.recent).toEqual(expect.arrayContaining([expect.objectContaining({ role: "user", text: fresh })]));
    expect(JSON.stringify(history.recent)).not.toContain(middle);
    expect(JSON.stringify(history.summary)).toContain(first);
    expect(history.matches).toEqual(expect.arrayContaining([
      expect.objectContaining({ role: "user", text: middle }),
      expect.objectContaining({ role: "user", text: correction }),
      expect.objectContaining({ role: "assistant", text: reviewed }),
    ]));
    const decision = history.matches.find((row: { text: string }) => row.text === middle);
    const latest = history.matches.find((row: { text: string }) => row.text === correction);
    expect(latest.source).toBeGreaterThan(decision.source);
    expect(history.matches.indexOf(latest)).toBeGreaterThan(history.matches.indexOf(decision));
    expect(requests[0]).not.toContain(rawMarker);
    expect(wire.input.some((item: { type?: string }) => item.type === "function_call_output")).toBe(false);
    expect(toolCalls).toBe(1);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}, 35000);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" || process.arch !== "arm64",
).each(["review", "autonomous-review", "auto", "plan", "deny", "malformed", "invalid-yaml"] as const)(
  "creates a new pipeline from the general chat through bundled ACP in %s mode",
  async (mode) => {
    const { AssistantDomain } = await import("../src/host/assistant/domain");
    const { assistantExecutor } = await import("../src/host/assistant/tools");
    const { HostService } = await import("../src/host/service");
    const { DesktopStateStore } = await import("../src/host/desktop-state");
    const { randomUUID } = await import("node:crypto");
    const { vi } = await import("vitest");
    const dir = await mkdtemp(path.join(await realpath(tmpdir()), "goga-codex-create-pipeline-"));
    const root = path.join(dir, "project"), home = path.join(dir, "home"), data = path.join(dir, "data");
    const projectId = "pipeline-test", name = "debug-local", model = "fixture";
    const operation = "create_project_pipeline";
    const yaml = "name: Debug\ndescription: Synthetic local pipeline\n---\n- name: inspect\n  title: Inspect\n  prompt: Describe the disposable fixture\n";
    const relative = `.goga/pipelines/${name}.yml`;
    const plainReply = "I returned a draft, but no file was created.";
    // A provider can return invalid JSON instead of calling an advertised tool.
    const brokenReply = '{"answer":"' + plainReply +
      '","proposal":{"name":"debug-local","text":"description: "unescaped YAML""},"sources":[1,3]}';
    const expectsToolCall = mode !== "plan" && mode !== "malformed";
    const expectsPermission = expectsToolCall && mode !== "invalid-yaml";
    const account = { id: randomUUID(), connected: true, planPermission: true };
    const models = async () => [{ id: model, name: "Synthetic" }];
    const accountManager = {
      models, list: async () => [account], signIn: async () => account,
      signOut: async () => ({ remoteRevoked: false }),
    };
    const crypt = {
      seal: (text: string) => Buffer.from(text).toString("base64"),
      open: (text: string) => Buffer.from(text, "base64").toString(),
    };
    const service = new HostService({ home, dataDir: data, goga: "/nonexistent/no-goga-in-this-fixture" });
    try {
      await mkdir(root);
      await mkdir(home);
      const state = new DesktopStateStore(home, data);
      await state.addProject({ id: projectId, name: "Pipeline fixture", path: root });
      const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
      const requestBodies: string[] = [];
      await withAssistantModel(mode === "malformed" ? [] : [
        { name: operation, args: () => ({
          name, text: mode === "invalid-yaml" ? "name: Debug\n---\n- title: [unclosed\n" : yaml,
        }) },
      ], async (port, visits) => {
        const transport = new ManagedACP(
          app ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
            : await realpath(source("node_modules/@qwen-code/qwen-code")),
          app ? path.join(app, "Contents/MacOS/Goga Desktop")
            : await realpath(source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")),
          undefined,
          async (_url, init) => fetch("http://127.0.0.1:" + port + "/v1/responses", {
            method: "POST", headers: { "content-type": "application/json" },
            body: init?.body, signal: init?.signal,
          }),
          false, { models, accessToken: async () => "disposable-authorization-fixture" },
        );
        const executor = assistantExecutor(service);
        const calls = vi.fn();
        const domain = new AssistantDomain(home, crypt,
          (scope) => service.assistantOwner(scope), transport,
          (...args) => {
            const tools = executor(...args);
            return { list: tools.list, call: (...call) => { calls(call[0]); return tools.call(...call); } };
          },
          undefined, accountManager, undefined,
          (scope, owner) => service.assistantWorkingDirectory(scope, owner),
        );
        try {
          const profile = await domain.saveConnection({ name: "Fixture", agent: "codex",
            model, endpoint: "", auth: "chatgpt", chatGPTAccountId: account.id });
          const chat = await domain.open(projectId, profile.id);
          const sent = domain.send(chat.handle, chat.generation, {
            intent: "screen.help", question: "Create the debug-local Goga pipeline on disk.",
            attachments: [], ...(mode === "auto" || mode === "plan" ? { operationMode: mode } : {}),
            ...(mode === "autonomous-review" && { autonomous: true }),
          }, randomUUID());
          // Capture rejection immediately so a failed fixture cannot create an unhandled promise.
          void sent.catch(() => {});
          if (expectsPermission) {
            const permission = await vi.waitFor(async () => {
              const grants = await domain.permissions(chat.handle, chat.generation);
              expect(grants).toHaveLength(1);
              return grants[0];
            }, { timeout: 10_000 });
            expect(permission).toMatchObject({ label: operation, path: relative, mutates: true });
            expect(permission.automatic === true).toBe(mode === "auto");
            await expect(readFile(path.join(root, relative))).rejects.toHaveProperty("code", "ENOENT");
            // In Auto this is the existing quiet renderer veto check, not a user click.
            await domain.decide(chat.handle, chat.generation, permission.id, mode !== "deny");
          }
          const reply = (await sent).messages.at(-1);
          expect(reply?.text).toBe(mode === "malformed" ? plainReply : "synthetic desktop reply");
          if (mode === "malformed") {
            expect(reply?.proposal).toBeUndefined();
            expect(await domain.permissions(chat.handle, chat.generation)).toEqual([]);
          }
          if (mode === "invalid-yaml") {
            expect(reply?.toolActivity).toEqual([expect.objectContaining({
              name: operation, state: "failed", pipelineCreateFailure: "invalid_yaml",
            })]);
            expect(JSON.stringify(JSON.parse(requestBodies[1]).input)).toContain("invalid_yaml");
            expect(await domain.permissions(chat.handle, chat.generation)).toEqual([]);
          }
          if (mode === "review" || mode === "autonomous-review" || mode === "auto") {
            expect(await readFile(path.join(root, relative), "utf8")).toBe(yaml);
            expect(reply?.receipts).toContain(JSON.stringify({ operation, path: relative, created: true }));
            expect(await service.listProjectPipelines(projectId)).toEqual(expect.arrayContaining([
              expect.objectContaining({ name, path: relative }),
            ]));
          } else {
            await expect(readFile(path.join(root, relative))).rejects.toHaveProperty("code", "ENOENT");
            expect(reply?.receipts ?? []).not.toContain(JSON.stringify({ operation, path: relative, created: true }));
          }
          expect(calls.mock.calls).toEqual(expectsToolCall ? [[operation]] : []);
          expect(visits).toHaveLength(expectsToolCall ? 2 : 1);
        } finally {
          domain.dispose();
        }
      }, (body) => requestBodies.push(body), undefined, mode === "malformed" ? brokenReply : undefined);
      expect(requestBodies[0].includes(operation)).toBe(mode !== "plan");
      if (mode === "autonomous-review")
        expect(JSON.stringify(JSON.parse(requestBodies[0]).tools)).not.toContain("ask_desktop_user");
    } finally {
      await service.dispose();
      await rm(dir, { recursive: true, force: true });
    }
  },
  35000,
);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1").each([
  ["qwen", "mcp__goga_desktop__workspace_find"],
  ["claude", "mcp__goga_desktop__workspace_find"],
  ["opencode", "goga_desktop_workspace_find"],
  ["codex", "mcp__goga_desktop.workspace_find"],
  ["qwen", ""],
] as const)("%s exposes the advertised model-facing Desktop tool (%s)", async (agent, expected) => {
  const runtime = new ManagedACP(
    source("node_modules/@qwen-code/qwen-code"),
    source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
  );
  const catalogs: string[][] = [];
  const instructions: {listed: boolean; native: boolean; leaked: boolean}[] = [];
  await withAssistantModel([], async port => {
    await runtime.ask(info(agent, port),
      { question: "Synthetic fixture, no changes requested.", intent: "general", attachments: [] },
      [], AbortSignal.timeout(35_000), expected ? {
        list: [{ name: "workspace_find", description: "Find a synthetic file.", inputSchema: { type: "object", properties: {} } }],
        call: async () => { throw Error("No tool calls expected"); },
      } : undefined);
  }, raw => {
    const p = JSON.parse(raw);
    const names = (p.tools ?? []).flatMap((t: { name?: string; function?: {name: string}; tools?: {name: string}[] }) => {
      const outer = t.name ?? t.function?.name;
      return t.tools ? t.tools.map(child => outer + "." + child.name) : [outer];
    });
    if (expected && !names.includes(expected)) return; // adapter title generation, not a chat turn
    catalogs.push(names);
    const text = (value: unknown): string => typeof value === "string" ? value : Array.isArray(value)
      ? value.map(part => typeof part === "string" ? part : part?.text ?? "").join("\n") : "";
    const records: {role?: string; content?: unknown}[] = p.messages ?? p.input ?? [];
    const withRole = (role: string) => records.filter(m => m.role === role).map(m => text(m.content)).join("\n");
    const sys = [text(p.instructions), text(p.system), withRole("system"), withRole("developer")].join("\n");
    const callable = agent === "codex" ? "workspace_find" : expected;
    const entry = expected ? "- " + callable + ": Find a synthetic file." : "Available tools for this turn:\n(none)";
    instructions.push({
      listed: sys.split(entry).length === 2,
      native: agent !== "codex" || sys.includes("mcp__goga_desktop namespace"),
      leaked: withRole("user").includes(entry),
    });
  });
  expect(catalogs.length).toBeGreaterThan(0);
  // Qwen's server-level computer-use surface is not governed by the ordinary
  // builtin deny list. Assert the whole wire catalog, even for a text-only turn.
  for (const names of catalogs) expect(names).toEqual(expected ? [expected] : []);
  for (const delivery of instructions) expect(delivery).toEqual({listed: true, native: true, leaked: false});
}, 45_000);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1").each(["qwen", "codex", "claude", "opencode"] as const)(
  "%s sends one system and one tool schema across screens at the real model boundary", async agent => {
    const runtime = new ManagedACP(source("node_modules/@qwen-code/qwen-code"),
      source("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"));
    const tool = { name: "workspace_read", description: "Read the requested test file.", inputSchema: { type: "object", properties: {} } };
    const offered = {list: [tool], call: async () => { throw Error("No calls expected"); }};
    const question = "Explain this synthetic context.";
    const make = (intent: string) => ({ question, intent, attachments: [] });
    const intents = ["terminal.question", "project.document.catalog.workflow"];
    const marker = "Use workspace_read as a literal glossary entry.";
    const requests: { user: string; system: string; tools: unknown }[] = [];
    const appSystem = modelFacingAssistantInstructions(assistantTransportTurnPolicy(make(intents[0]), offered, false).system, offered.list, agent);
    await withAssistantModel([], async port => {
      for (const intent of intents) {
        const profile = { ...info(agent, port), id: "fixture-" + intent, systemPrompt: intent === intents[0] ? marker : "" };
        await runtime.ask(profile, make(intent), [], AbortSignal.timeout(45_000), offered);
      }
    }, raw => {
      const p = JSON.parse(raw);
      const text = (v: unknown) => typeof v === "string" ? v : Array.isArray(v) ? v.map(x => typeof x === "string" ? x : x?.text ?? "").join("\n") : "";
      const messages: {role?: string; content?: unknown}[] = p.messages ?? p.input ?? [];
      const channel = (role: string) => messages.filter(m => m.role === role).map(m => text(m.content)).join("\n");
      const user = channel("user");
      if (!JSON.stringify(p.tools ?? []).includes("workspace_read") || !user.includes(question)) return;
      const system = [text(p.system), text(p.instructions), channel("system"), channel("developer")].join("\n");
      requests.push({ user, system, tools: p.tools });
    });
    const seen = new Set<string>();
    for (const { user, system, tools } of requests) {
      expect(tools).toEqual(requests[0].tools);
      expect(system).toContain(appSystem);
      expect(system).not.toMatch(/Which document, which data|For questions about this terminal/);
      expect(user).not.toContain("# Goga Desktop assistant");
      expect(user).not.toContain(marker);
      const current = intents.find(intent => user.includes('"intent":"' + intent + '"'));
      expect(current).toBeDefined();
      seen.add(current!);
      expect(user).toContain('"sectionGuide":');
      if (current === "terminal.question") {
        expect(system.split(marker)).toHaveLength(2); // Do not translate tool-name words in user instructions.
        expect(system.indexOf(marker)).toBeGreaterThan(system.indexOf(appSystem));
        expect(user).toContain("For questions about this terminal");
        expect(user).not.toContain("Which document, which data");
      } else {
        expect(system).not.toContain(marker);
        expect(user).toContain("Which document, which data");
      }
    }
    expect([...seen]).toEqual(intents);
  }, 120_000,
);

// Use the actual host preparation and verifier with tiny, synthetic pinned files.
// No network requests, vendor processes, user credentials, or Goga profile.
it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "uses the same installed Claude in both ACP routes and auth, independent of every turn directory",
  async () => {
    const module = "../resources/assistant/distributions/private-claude-standalone.json";
    const contents = {"claude-agent-acp":"adapter fixture","claude":"cli fixture"};
    const manifest = { ...standaloneClaude, files:Object.entries(contents).map(([name,data])=>({
      name,bytes:Buffer.byteLength(data),sha256:createHash("sha256").update(data).digest("hex"),executable:true,
    }))};
    const base = await mkdtemp(path.join(await realpath(tmpdir()),"goga-native-routes-"));
    const install = path.join(base,"profile","assistant-private-runtimes");
    const slot = path.join(install,manifest.id), native=path.join(slot,"claude"), entry=path.join(slot,"claude-agent-acp");
    const configDirectory=path.join(base,"fixture-account");
    const bundle=path.join(base,"Test.app","Contents"),executable=path.join(bundle,"MacOS","Test");
    const signal=new AbortController().signal;
    vi.resetModules();
    vi.doMock(module,()=>({default:manifest}));
    try {
      const { prepareNativeClaudeAccount,prepareSecondary } = await import("../src/host/assistant/secondary-runtimes");
      const { createClaudeNativeAccount }=await import("../src/host/assistant/claude-native-account");
      await mkdir(slot,{recursive:true,mode:0o700});await mkdir(path.dirname(executable),{recursive:true});await writeFile(executable,"");
      for(const [file,data] of Object.entries(contents)) await writeFile(path.join(slot,file),data,{mode:0o500});
      const before=await Promise.all([native,entry].map(f=>lstat(f,{bigint:true})));
      const invoked:string[]=[];
      const account=createClaudeNativeAccount(install,configDirectory,{platformSupported:true,invoke:async c=>{
        invoked.push(c.executable);expect(c.args).toEqual(["auth","status","--json"]);
        return {code:0,status:JSON.stringify({loggedIn:true,authMethod:"claude.ai",configDirectory})};
      }});
      try {
        const ctx=await account.assertConnected();
        let last: (()=>Promise<void>) | undefined;
        for (let n=0;n<3;n++) {
          const root=await mkdtemp(path.join(base,"turn-")),tmp=path.join(root,"tmp"),scratch=path.join(root,"workspace");
          const guidance = "Desktop instructions\n\n" + (n ? "Updated connection guidance" : "Initial connection guidance");
          const actual=await prepareNativeClaudeAccount(install,{root,tmp,scratch},ctx,guidance,signal);
          const custom=await prepareSecondary({agent:"claude",root,home:path.join(root,"home"),tmp,cwd:scratch,
            policy:path.join(root,"system.md"),bundle,executable,runtimeRoot:path.join(base,"no-bundled-fallback"),
            importedClaudeRoot:install,port:17501,model:"claude-sonnet-4-6",claudeCustom:true,
            ...(n && {claudeEffort:n === 1 ? "low" : "Deep-v2.1"}),env:{},guidance,tools:[]});
          expect(custom.env.CLAUDE_CODE_EFFORT_LEVEL).toBe(n === 1 ? "low" : undefined);
          expect(JSON.stringify([custom.args,custom.env])).not.toContain("Deep-v2.1");
          expect(actual.env.CLAUDE_CODE_EFFORT_LEVEL).toBeUndefined();
          for (const recipe of [actual, custom]) {
            expect(recipe.sessionOverrides?._meta?.systemPrompt).toBe(guidance);
            expect(recipe.sessionOverrides?._meta?.claudeCode).not.toHaveProperty("options.thinking");
            expect(recipe.env.MAX_THINKING_TOKENS).toBeUndefined();
            expect(JSON.stringify([recipe.args,recipe.env])).not.toContain(guidance);
          }
          expect([actual.executable,custom.executable]).toEqual([entry,entry]);
          expect(actual.assertRuntimeCurrent).toBeTypeOf("function");await actual.assertRuntimeCurrent!();
          expect(custom.assertRuntimeCurrent).toBeTypeOf("function");await custom.assertRuntimeCurrent!();
          last=custom.assertRuntimeCurrent;
          expect(custom.profile).toContain(`(allow process-exec (literal ${JSON.stringify(entry)}) (literal ${JSON.stringify(native)}))`);
          expect(custom.profile).not.toContain(`(subpath ${JSON.stringify(install)})`);
          expect((await readdir(root)).some(n=>n.startsWith("private-claude-"))).toBe(false);
          await rm(root,{recursive:true});
        }
        await account.assertConnected();
        expect(invoked).toEqual([native,native]);
        expect((await Promise.all([native,entry].map(f=>lstat(f,{bigint:true})))).map(s=>[s.dev,s.ino])).toEqual(before.map(s=>[s.dev,s.ino]));
        // A pending recipe may not execute a replacement, even with the same bytes.
        await writeFile(path.join(base,"replacement"),contents.claude,{mode:0o500});
        await rename(path.join(base,"replacement"),native);
        await expect(last!()).rejects.toThrow();
      } finally {await account.close();}
      expect(await readFile(native,"utf8")).toBe(contents.claude);
    } finally {vi.doUnmock(module);vi.resetModules();await rm(base,{recursive:true,force:true});}
  },
);
