import { flatAssistantToolName } from "./tool-names";
import { isAssistantEnvironmentName } from "../../shared/assistant-environment";
import { verifiedPrivateClaudeRuntime } from "./private-claude";
import { claudeNativeAccountEnvironment, type ClaudeNativeAccountContext } from "./claude-native-account";
import { prepareClaudeNativeWorkspace, type ClaudeNativeShellHost, type ClaudeNativeWorkspaceLaunch } from "./claude-native-workspace";
import type { createToolServer } from "./tool-server";
import { claudeNativeWebQualificationTools } from "./claude-native-web-qualification";
import { isAutomaticAssistantMutation } from "./execution-policy";
import { assistantQuestionTool } from "./question-input";
import {
  assistantModelRoundLimit,
  assistantQuestionMcpTimeoutMs,
} from "./work-budget";
import files from "../../../resources/assistant/distributions/artifacts.json";
import { createHash, randomBytes } from "node:crypto";
import { createReadStream } from "node:fs";
import { lstat, realpath, mkdir, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import path from "node:path";
import { userInfo } from "node:os";
import { t } from "../../shared/i18n";
import { isClaudeCustomModelId } from "../../shared/assistant-model-id";
import { isAssistantClaudeEffort, isClaudeCustomEffortValue } from "../../shared/assistant";
import {
  ASSISTANT_CODEX_REASONING_EFFORTS,
  type AssistantAgent,
  type AssistantCodexReasoningEffort,
} from "../../shared/assistant";

export interface SecondaryInputs {
  agent: AssistantAgent;
  root: string;
  home: string;
  tmp: string;
  cwd: string;
  workspaceCwd?: string;
  policy: string;
  executable: string;
  bundle: string;
  runtimeRoot: string;
  importedClaudeRoot?: string;
  port: number;
  model: string;
  claudeCustom?: true;
  claudeEffort?: string;
  reasoningEffort?: AssistantCodexReasoningEffort;
  env: Record<string, string>;
  toolPort?: number;
  toolBroker?: Awaited<ReturnType<typeof createToolServer>>["mcp"];
  manualMutationReview?: boolean;
  deferredInteractions?: boolean;
  claudeWorkspaceBroker?: true;
  claudeNativeWeb?: {port:number; publicCAPath:string};
  stockShellHost?: ClaudeNativeShellHost;
  claudeConfigDir?: string;
  guidance: string;
  tools: string[];
  signal?: AbortSignal;
  probe?: boolean;
  nativeQuestions?: boolean;
}
type Recipe = {
  reviewProtectedRoots?: readonly string[];
  executable: string;
  args: string[];
  profile: string;
  env: Record<string, string>;
  assertRuntimeCurrent?: () => Promise<void>;
  sessionOverrides?: { _meta?: Record<string, unknown> };
};

/** Account login and inference stay within the unmodified native Claude
 * binaries. No model relay or credential values enter the Goga process. The
 * disposable account catalog runs without tools. A qualified workspace launch
 * gives the adapter its own native tools with mandatory shell protections. */
export async function prepareNativeClaudeAccount(
  privateRoot: string,
  paths: { root: string; tmp: string; scratch: string; shellHost?: ClaudeNativeShellHost },
  account: ClaudeNativeAccountContext,
  guidance: string,
  signal: AbortSignal,
  catalog = false,
  liveTools = false,
  persistSession = true,
  stock?: ClaudeNativeWorkspaceLaunch,
): Promise<Omit<Recipe, "profile">> {
  if (process.platform !== "darwin" || process.arch !== "arm64" ||
      paths.tmp !== path.join(paths.root, "tmp") ||
      paths.scratch !== path.join(paths.root, "workspace"))
    throw unavailable();
  signal.throwIfAborted();
  const runtime = await verifiedPrivateClaudeRuntime(privateRoot, signal, { standaloneOnly: true });
  signal.throwIfAborted();
  if (runtime.kind !== "standalone" || (stock && (catalog || !paths.shellHost))) throw unavailable();
  const workspace = stock && await prepareClaudeNativeWorkspace(
    stock, account, paths.root, paths.shellHost!, path.dirname(privateRoot),
  );
  signal.throwIfAborted();
  return {
    ...(workspace && {reviewProtectedRoots: workspace.reviewProtectedRoots}),
    executable: runtime.entry,
    assertRuntimeCurrent: runtime.assertCurrent,
    args: [],
    env: {
      ...claudeNativeAccountEnvironment(account, paths.tmp),
      CLAUDE_AGENT_ACP_PROTOCOL: "v1",
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      DISABLE_AUTOUPDATER: "1",
      API_TIMEOUT_MS: String(adapterCompatibilityTimeoutMs),
      API_FORCE_IDLE_TIMEOUT: "0",
      ENABLE_TOOL_SEARCH: "false",
      ...(liveTools && { MCP_TOOL_TIMEOUT: String(adapterCompatibilityTimeoutMs) }),
      ...workspace?.env,
    },
    sessionOverrides: {
      _meta: {
        systemPrompt: guidance,
        claudeCode: {
          options: {
            tools: [],
            settingSources: [],
            strictMcpConfig: true,
            promptSuggestions: false,
            allowDangerouslySkipPermissions: false,
            // The disposable catalog lookup does not run user/local/project
            // settings, hooks, model prompts, tools, or MCP servers. Managed
            // administrator policy still belongs to the native runtime.
            ...(catalog && { settings: { disableAllHooks: true } }),
            ...workspace?.options,
            ...((catalog || !persistSession) && { persistSession: false }),
            maxTurns: assistantModelRoundLimit,
          },
        },
      },
    },
  };
}
const unavailable = () => Error(t("assistantHost.unsupported"));
// Required numeric limits in native clients differ from a local Desktop deadline.
// This positive sentinel fits both the Codex TOML and SDK's native timer range.
const adapterCompatibilityTimeoutMs = 2_147_483_647;

const checked = new Map<string, string>();
async function pinned(file: string, digest: string, signal?: AbortSignal) {
  if ((await realpath(file)) !== file) throw unavailable();
  const st = await lstat(file, { bigint: true });
  if (!st.isFile() || (st.mode & 0o022n) !== 0n) throw unavailable();
  const stamp = [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs, digest].join(
    "/",
  );
  if (checked.get(file) === stamp) return file;
  const hash = createHash("sha256");
  for await (const buffer of createReadStream(file, { signal }))
    hash.update(buffer);
  if (hash.digest("hex") !== digest) throw unavailable();
  checked.set(file, stamp);
  return file;
}
const atom = (p: string) => {
  if (!path.isAbsolute(p) || /[\x00-\x1f\x7f"\\]/.test(p)) throw unavailable();
  return JSON.stringify(p);
};
// Darwin's physical getcwd needs read-data on the directory vnode itself.
// This can expose its entry names, but grants no access to child file contents
// or any subtree. Workspace content is served through the scoped MCP bridge.
export function assistantCwdDirectoryRules(cwd?: string) {
  if (!cwd) return [];
  const directory = atom(cwd);
  return [
    `(allow file-read-metadata (path-ancestors ${directory}) (literal ${directory}))`,
    `(allow file-read-data (require-all (literal ${directory}) (vnode-type DIRECTORY)))`,
  ];
}
const port = (p: number) => {
  if (!Number.isInteger(p) || p < 1024 || p > 65535) throw unavailable();
  return p;
};
function policy(
  i: SecondaryInputs,
  modules: string,
  execs: string[],
  server?: number,
) {
  const allowed = [
    ...(i.probe ? [] : [i.port]),
    ...(i.toolPort ? [i.toolPort] : []),
    ...(i.agent === "claude" && i.claudeNativeWeb ? [i.claudeNativeWeb.port] : []),
    ...(server ? [server] : []),
  ].map(port);
  const lit = (p: string) => "(literal " + atom(p) + ")";
  return [
    "(version 1)",
    "(deny default)",
    '(import "dyld-support.sb")',
    "(allow sysctl-read)",
    "(allow process-fork)",
    "(allow process-info* (target self) (target children))",
    "(allow signal (target self) (target children))",
    "(allow process-exec " + execs.map(lit).join(" ") + ")",
    '(allow file-read* file-map-executable (subpath "/System/Library") (subpath "/usr/lib") (subpath "/usr/share") (subpath ' +
      atom(path.join(i.bundle, "Frameworks")) +
      ") (subpath " +
      atom(modules) +
      ") " +
      execs.map(lit).join(" ") +
      ")",
    "(allow file-read-metadata " +
      [i.root, modules, ...execs]
        .map((s) => "(path-ancestors " + atom(s) + ")")
        .join(" ") +
      ")",
    ...assistantCwdDirectoryRules(i.workspaceCwd),
    ...(i.claudeConfigDir ? [
      "(allow file-read-metadata (path-ancestors " + atom(i.claudeConfigDir) + "))",
      "(allow file-read* file-write* (subpath " + atom(i.claudeConfigDir) + "))",
    ] : []),
    "(allow file-read* (subpath " +
      atom(i.root) +
      ') (literal "/dev/null") (literal "/dev/random") (literal "/dev/urandom"))',
    "(allow file-write* (subpath " +
      atom(i.home) +
      ") (subpath " +
      atom(i.tmp) +
      "))",
    '(allow file-write-data (literal "/dev/null"))',
    ...(i.agent === "codex"
      ? [
          '(allow file-read* file-test-existence (subpath "/private/etc/codex") (subpath "/etc/codex"))',
          '(allow file-read-metadata (literal "/etc") (literal "/private/etc"))',
          '(allow user-preference-read (preference-domain "com.openai.codex"))',
          '(allow mach-lookup (global-name "com.apple.cfprefsd.daemon") (global-name "com.apple.cfprefsd.agent") (local-name "com.apple.cfprefsd.agent") (global-name "com.apple.system.notification_center"))',
          '(allow ipc-posix-shm-read* (ipc-posix-name-prefix "apple.cfprefs.") (ipc-posix-name "apple.shm.notification_center") (ipc-posix-name-regex #"^apple[.]shm[.]cfprefsd[.]"))',
        ]
      : []),
    ...(server
      ? [
          '(allow network-bind network-inbound (local ip "localhost:' +
            server +
            '"))',
        ]
      : []),
    ...(allowed.length
      ? [
          "(allow network-outbound " +
            allowed.map((p) => '(remote tcp "localhost:' + p + '")').join(" ") +
            ")",
        ]
      : []),
  ].join("\n");
}
async function availablePort() {
  const server = createServer();
  await new Promise<void>((res, rej) => {
    server.once("error", rej);
    server.listen(0, "127.0.0.1", res);
  });
  const p = (server.address() as AddressInfo).port;
  await new Promise<void>((r) => server.close(() => r()));
  return port(p);
}
/** Approved, verified runtime bytes only. No shell, PATH lookup, global
 * binary, installer or account file is ever used. An authorized cwd permits
 * identifying the directory, not reading its files. */
export function prepareSecondary(i: SecondaryInputs): Promise<Recipe>;
export function prepareSecondary(i: SecondaryInputs, stock: ClaudeNativeWorkspaceLaunch | undefined): Promise<Recipe | Omit<Recipe, "profile">>;
export async function prepareSecondary(i: SecondaryInputs, stock?: ClaudeNativeWorkspaceLaunch): Promise<Recipe | Omit<Recipe, "profile">> {
  if (
    process.platform !== "darwin" ||
    process.arch !== "arm64" ||
    !["claude", "opencode", "codex"].includes(i.agent) ||
    (i.claudeEffort !== undefined && (!i.claudeCustom ||
      !isClaudeCustomEffortValue(i.claudeEffort))) ||
    !(i.claudeCustom
      ? i.agent === "claude" && isClaudeCustomModelId(i.model)
      : /^[\w][\w.:/-]{0,127}$/.test(i.model))
  )
    throw unavailable();
  const agent = i.agent as keyof typeof files;
  if (
    i.signal?.aborted ||
    i.tools.some((n) => !/^[_a-z][_a-z0-9]{0,63}$/.test(n)) ||
    i.toolPort === i.port ||
    (i.claudeConfigDir && agent !== "claude")
  )
    throw unavailable();
  port(i.port);
  if (i.toolPort !== undefined) port(i.toolPort);
  const broker = i.toolBroker;
  const nativeWeb = i.claudeNativeWeb;
  if (stock && (agent !== "claude" || i.probe || !i.importedClaudeRoot || !i.claudeConfigDir ||
      i.workspaceCwd !== stock.workdir.path || i.tools.length || i.toolPort !== undefined ||
      broker || i.claudeWorkspaceBroker)) throw unavailable();
  if (nativeWeb && (agent !== "claude" || i.probe || !i.importedClaudeRoot ||
      (i.toolPort !== undefined) !== !!broker || (i.claudeWorkspaceBroker && !broker) ||
      nativeWeb.port === i.port || nativeWeb.port === i.toolPort)) throw unavailable();
  const questionBroker = broker && !i.deferredInteractions && i.tools.includes(assistantQuestionTool.name);
  const brokerURL =
    i.toolPort === undefined
      ? undefined
      : "http://127.0.0.1:" + i.toolPort + "/tools";
  if (
    broker &&
    (i.probe ||
      !brokerURL ||
      broker.type !== "http" ||
      broker.name !== "goga_desktop" ||
      broker.url !== brokerURL ||
      broker.headers.length !== 1 ||
      broker.headers[0]?.name !== "Authorization" ||
      !/^Bearer [a-f0-9]{64}$/.test(broker.headers[0].value) ||
      !i.tools.length)
  )
    throw unavailable();
  if (
    (await realpath(i.executable)) !== i.executable ||
    !i.executable.includes(".app/Contents/MacOS/") ||
    path.dirname(path.dirname(i.executable)) !== i.bundle ||
    i.home !== path.join(i.root, "home") ||
    i.cwd !== path.join(i.root, "workspace") ||
    i.tmp !== path.join(i.root, "tmp") ||
    i.policy !== path.join(i.root, "system.md")
  )
    throw unavailable();
  if (i.signal?.aborted) throw unavailable();
  const imported =
    agent === "claude" && i.importedClaudeRoot
      ? nativeWeb || stock
        ? await verifiedPrivateClaudeRuntime(i.importedClaudeRoot, i.signal, { standaloneOnly: true })
        : await verifiedPrivateClaudeRuntime(i.importedClaudeRoot, i.signal)
      : null;
  const standalone = imported?.kind === "standalone";
  const modules =
    imported?.directory ?? path.join(i.runtimeRoot, agent, "node_modules");
  if ((await realpath(modules).catch(() => null)) !== modules)
    throw unavailable();
  const executables = imported
    ? [imported.entry, imported.native]
    : await Promise.all(
        files[agent].map(([file, sha]) =>
          pinned(path.join(modules, file), sha, i.signal),
        ),
      );
  const base = "http://127.0.0.1:" + i.port,
    write = (f: string, data: string) =>
      writeFile(f, data, { mode: 0o600, flag: "wx" });
  const env: Record<string, string> = {
    HOME: i.home,
    TMPDIR: i.tmp,
    PATH: "/usr/bin:/bin",
    LANG: "en_US.UTF-8",
    NO_COLOR: "1",
    OPENSSL_CONF: "/dev/null",
    ...(!standalone && { ELECTRON_RUN_AS_NODE: "1" }),
    NO_PROXY: "127.0.0.1,localhost",
  };
  for (const [k, value] of Object.entries(i.env))
    if (!stock && isAssistantEnvironmentName(k) && !Object.hasOwn(env, k) &&
        (!standalone || !/^BUN(?:_|$)/i.test(k))) env[k] = value;
  if (agent === "claude") {
    const [entry, bin] = executables;
    const user = stock && userInfo();
    const workspace = stock && user && await prepareClaudeNativeWorkspace(stock, {
      home: user.homedir, username: user.username, configDirectory: i.claudeConfigDir!,
    }, i.root, stock.reviewedShell ? i.stockShellHost : undefined, path.dirname(i.importedClaudeRoot!), [i.port]);
    if (nativeWeb) {
      if (!standalone || nativeWeb.publicCAPath !== path.join(i.home,"native-web-ca.pem") ||
          await realpath(nativeWeb.publicCAPath) !== nativeWeb.publicCAPath)
        throw unavailable();
      const proxy = "http://127.0.0.1:" + port(nativeWeb.port);
      Object.assign(env, {
        HTTP_PROXY:proxy, HTTPS_PROXY:proxy, ALL_PROXY:proxy, NO_PROXY:"127.0.0.1,localhost",
        NODE_EXTRA_CA_CERTS:nativeWeb.publicCAPath, SSL_CERT_FILE:nativeWeb.publicCAPath,
        ANTHROPIC_SMALL_FAST_MODEL:i.model,
      });
    }
    Object.assign(env, {
      // The standalone adapter locates its verified sibling itself. An
      // explicit override would move the broker configuration to CLI argv.
      ...(imported && !standalone ? { CLAUDE_CODE_EXECUTABLE: bin } : {}),
      CLAUDE_CONFIG_DIR: i.claudeConfigDir ?? path.join(i.home, ".claude"),
      CLAUDE_CODE_TMPDIR: i.tmp,
      CLAUDE_TMPDIR: i.tmp,
      XDG_CONFIG_HOME: i.home,
      TMP: i.tmp,
      TEMP: i.tmp,
      CLAUDE_AGENT_ACP_PROTOCOL: "v1",
      ANTHROPIC_BASE_URL: base,
      ANTHROPIC_API_KEY: i.env.ANTHROPIC_API_KEY || "local",
      ANTHROPIC_MODEL: i.model,
      ANTHROPIC_DEFAULT_SONNET_MODEL: i.model,
      ANTHROPIC_DEFAULT_HAIKU_MODEL: i.model,
      ANTHROPIC_DEFAULT_OPUS_MODEL: i.model,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      DISABLE_TELEMETRY: "1",
      DISABLE_ERROR_REPORTING: "1",
      DISABLE_AUTOUPDATER: "1",
      CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
      ENABLE_TOOL_SEARCH: "false",
      // A custom Claude connection follows the installed CLI unless its model
      // has an explicitly selected effort. No token-budget override in either case.
      ...(!i.claudeCustom && { MAX_THINKING_TOKENS: "0" }),
      // Nonstandard server identifiers belong only in output_config.effort; the CLI accepts a closed enum.
      ...(isAssistantClaudeEffort(i.claudeEffort) && { CLAUDE_CODE_EFFORT_LEVEL: i.claudeEffort }),
      // The private Claude client has independent model response watchdogs.
      // The SDK requires a positive request duration; other guards can be off.
      API_TIMEOUT_MS: String(adapterCompatibilityTimeoutMs),
      API_FORCE_IDLE_TIMEOUT: "0",
      CLAUDE_ENABLE_STREAM_WATCHDOG: "0",
      CLAUDE_ENABLE_BYTE_WATCHDOG: "0",
      ...(i.claudeWorkspaceBroker ? {
        // The manual Desktop approval is cancellable but does not expire.
        MCP_TOOL_TIMEOUT: String(adapterCompatibilityTimeoutMs),
        // Desktop's HTTP broker starts at initialize, not server/discover.
        MCP_PROTOCOL_NEGOTIATION: "legacy",
      } : questionBroker && {
        MCP_TOOL_TIMEOUT: String(assistantQuestionMcpTimeoutMs),
        CLAUDE_CODE_MCP_TOOL_IDLE_TIMEOUT: String(
          assistantQuestionMcpTimeoutMs,
        ),
      }),
    });
    return {
      ...(workspace && {reviewProtectedRoots: workspace.reviewProtectedRoots}),
      executable: standalone ? entry : i.executable,
      ...(imported && {assertRuntimeCurrent: imported.assertCurrent}),
      args: standalone ? [] : [entry],
      // The vendor installs its own macOS sandbox on each native Bash call.
      // Applying the old MCP-worker seatbelt first prevents that sandbox from
      // starting at all. Keep every non-workspace route unchanged.
      ...(workspace ? {} : { profile: policy(i, modules, [standalone ? entry : i.executable, bin]) }),
      env: { ...env, ...(workspace && { CFFIXED_USER_HOME:i.home, ...workspace.env }) },
      sessionOverrides: {
        _meta: {
          systemPrompt: i.guidance,
          claudeCode: {
            options: {
              ...workspace?.options,
              tools: [...(workspace?.options.tools ?? []), ...(nativeWeb ? claudeNativeWebQualificationTools : [])],
              ...(nativeWeb && {
                settings:{ ...workspace?.options.settings, permissions:{
                  ...workspace?.options.settings.permissions,
                  defaultMode:stock?.plan ? "plan" : "default",
                  ask:[...(workspace?.options.settings.permissions.ask ?? []), ...claudeNativeWebQualificationTools],
                }},
              }),
              settingSources: [],
              strictMcpConfig: true,
              promptSuggestions: false,
              allowDangerouslySkipPermissions: false,
              ...(i.claudeWorkspaceBroker && !i.claudeConfigDir && { persistSession: false }),
              model: i.model,
              ...(!i.claudeCustom && { thinking: { type: "disabled" } }),
              maxTurns: assistantModelRoundLimit,
            },
          },
        },
      },
    };
  }
  if (agent === "codex") {
    // Do not conceal policies belonging to a managed installation.
    try {
      await lstat("/private/etc/codex");
      throw unavailable();
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "ENOENT") throw e;
    }
    const [entry, bin] = executables,
      home = path.join(i.home, ".codex");
    await mkdir(home, { mode: 0o700 });
    const settings = {
      name: "Desktop local model",
      base_url: base + "/v1",
      wire_api: "responses",
      requires_openai_auth: false,
      request_max_retries: 0,
      stream_max_retries: 0,
      // The pinned native Codex treats 0 as zero time, not infinity, and
      // omission restores its five-minute SSE watchdog. Keep that independent
      // adapter timer out of interactive response times; Desktop is cancellable
      // without imposing a wall-clock or stream-idle cutoff.
      stream_idle_timeout_ms: adapterCompatibilityTimeoutMs,
      ...(i.env.OPENAI_API_KEY ? { env_key: "OPENAI_API_KEY" } : {}),
    };
    const effort = i.reasoningEffort ?? "low";
    if (!ASSISTANT_CODEX_REASONING_EFFORTS.includes(effort))
      throw unavailable();
    const features = {
      shell_tool: false,
      multi_agent: false,
      // Desktop owns its workspace reads, task lifecycle and questions. Do
      // not advertise Codex's unrelated native image or goal actions.
      view_image: false,
      image_generation: false,
      goals: false,
      default_mode_request_user_input: i.nativeQuestions === true && !i.probe,
    };
    const cfg = {
      model_provider: "desktop",
      model: i.model,
      model_providers: { desktop: settings },
      web_search: "disabled",
      sandbox_mode: "read-only",
      approval_policy: "on-request",
      model_reasoning_effort: effort,
      model_instructions_file: i.policy,
      analytics: { enabled: false },
      feedback: { enabled: false },
      features,
    };
    // Keep the standard ACP registration. The pinned bridge reads the private
    // Codex config and preserves an already configured server of that name,
    // since the ACP HTTP descriptor itself has no tool timeout field.
    const manualApproval = i.manualMutationReview && i.tools.some(isAutomaticAssistantMutation);
    const configuredBroker = manualApproval || questionBroker ? broker : undefined;
    // A manual workspace approval can outlive the adapter's default five
    // minutes even in Autonomous mode, which disables ordinary questions.
    // The broker still enforces its own per-tool and user-question limits.
    const brokerConfig = configuredBroker
      ? "\n[mcp_servers.goga_desktop]\nurl=" +
        JSON.stringify(brokerURL) +
        '\nbearer_token_env_var="CODEX_DESKTOP_MCP_TOKEN"\ntool_timeout_sec=' +
        Math.floor((manualApproval ? adapterCompatibilityTimeoutMs : assistantQuestionMcpTimeoutMs) / 1000) +
        "\n"
      : "";
    await write(
      path.join(home, "config.toml"),
      'model_provider="desktop"\nmodel=' +
        JSON.stringify(i.model) +
        "\nmodel_instructions_file=" +
        JSON.stringify(i.policy) +
        "\nmodel_reasoning_effort=" +
        JSON.stringify(effort) +
        '\nweb_search="disabled"\nsandbox_mode="read-only"\n[model_providers.desktop]\n' +
        Object.entries(settings)
          .map(([k, v]) => k + "=" + JSON.stringify(v))
          .join("\n") +
        "\n[features]\n" +
        Object.entries(features)
          .map(([key, enabled]) => key + "=" + enabled)
          .join("\n") +
        "\n[analytics]\nenabled=false\n[feedback]\nenabled=false\n" +
        brokerConfig,
    );
    Object.assign(env, {
      CFFIXED_USER_HOME: i.home,
      CODEX_HOME: home,
      CODEX_PATH: bin,
      ...(configuredBroker && {
        CODEX_DESKTOP_MCP_TOKEN: configuredBroker.headers[0].value.slice(
          "Bearer ".length,
        ),
        DISABLE_MCP_CONFIG_FILTERING: "false",
      }),
      MODEL_PROVIDER: "desktop",
      CODEX_CONFIG: JSON.stringify(cfg),
      INITIAL_AGENT_MODE: "read-only",
      NO_BROWSER: "1",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_CONFIG_GLOBAL: "/dev/null",
    });
    if (i.env.OPENAI_API_KEY) env.OPENAI_API_KEY = i.env.OPENAI_API_KEY;
    return {
      executable: i.executable,
      args: [entry],
      profile: policy(i, modules, [i.executable, bin]),
      env,
    };
  }
  const [bin] = executables,
    dir = path.join(i.home, ".config"),
    open = path.join(dir, "opencode");
  await mkdir(open, { recursive: true, mode: 0o700 });
  const modelName = "desktop/" + i.model;
  const conf = {
    model: modelName,
    small_model: modelName,
    enabled_providers: ["desktop"],
    provider: {
      desktop: {
        npm: "@ai-sdk/openai-compatible",
        name: "Desktop local model",
        options: {
          baseURL: base + "/v1",
          apiKey: i.env.OPENAI_API_KEY || "local",
          timeout: false,
          headerTimeout: false,
          chunkTimeout: false,
        },
        models: { [i.model]: { name: i.model, tool_call: true } },
      },
    },
    permission: {
      "*": "deny",
      ...Object.fromEntries(i.tools.map((n) => [flatAssistantToolName("opencode", n), "allow"])),
    },
    share: "disabled",
    autoupdate: false,
    ...(questionBroker && {
      experimental: { mcp_timeout: assistantQuestionMcpTimeoutMs },
    }),
    instructions: [i.policy],
  };
  await write(path.join(open, "opencode.json"), JSON.stringify(conf));
  const listener = await availablePort();
  if ([i.port, i.toolPort].includes(listener)) throw unavailable();
  Object.assign(env, {
    XDG_CONFIG_HOME: dir,
    XDG_DATA_HOME: path.join(i.home, ".local/share"),
    XDG_CACHE_HOME: path.join(i.home, ".cache"),
    XDG_STATE_HOME: path.join(i.home, ".local/state"),
    OPENCODE_SERVER_PASSWORD: randomBytes(32).toString("hex"),
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "true",
    OPENCODE_DISABLE_LSP_DOWNLOAD: "true",
    OPENCODE_DISABLE_CLAUDE_CODE: "true",
    DO_NOT_TRACK: "1",
  });
  return {
    executable: bin,
    args: ["acp", "--hostname", "127.0.0.1", "--port", String(listener)],
    profile: policy(i, modules, [bin], listener),
    env,
  };
}
