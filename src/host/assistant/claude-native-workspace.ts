import path from "node:path";
import { constants } from "node:fs";
import { userInfo } from "node:os";
import { lstat, mkdir, open, readdir, realpath, writeFile } from "node:fs/promises";
import type { AssistantWorkingDirectory } from "./domain";
import type { ClaudeNativeAccountContext } from "./claude-native-account";
import { assistantDemoEnvironment, type AssistantDemoAccess, type AssistantDemoUnavailable } from "./demo-access";
import { isAssistantEnvironmentName } from "../../shared/assistant-environment";
import installedSkills from "../../../resources/assistant/bundled-skills.generated.json";
import { compileClaudeNativeOutputMask } from "./claude-native-output";
import { claudeStockShellEnvironment, type ClaudeStockShellConfiguration } from "./claude-native-stock-shell";

export type ClaudeNativeWorkspaceLaunch = Readonly<{
  workdir: AssistantWorkingDirectory;
  env: Readonly<Record<string, string>>;
  secrets: readonly string[];
  demo?: AssistantDemoAccess;
  demoUnavailable?: AssistantDemoUnavailable;
  plan: boolean;
  autonomous: boolean;
}>;

export type ClaudeNativeShellHost = Readonly<{ executable: string; runner: string }>;

const unavailable = () => Error("Claude Code could not start its protected native shell");
const shellQuote = (value: string) => "'" + value.replaceAll("'", "'\"'\"'") + "'";
const safePath = (value: string) => path.isAbsolute(value) && value !== "/" &&
  path.normalize(value) === value && !/[\x00-\x1f\x7f]/.test(value) && Buffer.byteLength(value) <= 4096;
const contains = (root: string, filename: string) => root === filename || filename.startsWith(root + "/");
const authEnv = [
  "CLAUDE_CONFIG_DIR", "XDG_CONFIG_HOME", "CLAUDE_CODE_OAUTH_TOKEN",
  "ANTHROPIC_API_KEY", "ANTHROPIC_AUTH_TOKEN", "OPENAI_API_KEY",
] as const;

/** A successful launcher/Approve fixture is not authorization to open a
 * real conversation: native Read/Grep results can reach provider and session
 * storage before the Desktop projection. Keep qualification on disposable
 * data until the runtime can enforce redaction at both boundaries. */
export async function claudeWorkspaceQualificationProfile(
  home: string, profile: string, enabled: boolean,
): Promise<string | undefined> {
  if (!enabled || process.platform !== "darwin") return;
  const root = path.dirname(profile);
  if (!/^\/private\/tmp\/goga-claude-qualification-[A-Za-z0-9_-]+$/.test(root) ||
      home !== path.join(root, "home") || profile !== path.join(root, "profile")) return;
  const uid = userInfo().uid;
  try {
    for (const dir of [root, home, profile]) {
      const actual = await realpath(dir);
      const info = await lstat(dir);
      if (actual !== dir || !info.isDirectory() || info.uid !== uid || (info.mode & 0o077) !== 0)
        return;
    }
    return profile;
  } catch { return; }
}

async function protectedRoots(account: ClaudeNativeAccountContext, desktopData?: string) {
  const goga = path.join(account.home,".goga","desktop");
  const settings = ["assistant-chatgpt.json","assistant-connections.json",
    "terminal-presets.json", "terminals.json"];
  const chats = (await readdir(goga).catch(() => [] as string[])).filter(file =>
    /^(?:assistant-chat|assistant-opencode-vault)-[a-f0-9]{64}\.json$/.test(file));
  const credentialFiles = [...settings,...chats].map(name => path.join(goga,name));
  const accountStores = ["assistant-claude-account", "assistant-claude-accounts",
    "assistant-private-runtimes", "claude-session-workspaces", "claude-custom-session-workspaces"];
  const dataPath = async (root: string) => {
    const physical = await realpath(root).catch(() => root);
    // Some development profiles share ~/.goga/desktop with `clones`;
    // retain the actual topic while denying service-owned credentials.
    return root === goga || physical === goga
      ? accountStores.map(name => path.join(root,name))
      : [root];
  };
  const homePaths = [".claude", ".claude.json", ".codex/auth.json", "Library/Keychains",
    "Library/Application Support/Claude", "Library/Application Support/Goga Desktop"];
  const override = process.env.GOGA_DESKTOP_DATA_DIR;
  const candidates = [
    account.configDirectory, ...homePaths.map(part => path.join(account.home, part)),
    ...credentialFiles,
    ...(desktopData ? await dataPath(desktopData) : []),
    ...(override && safePath(override) ? await dataPath(override) : []),
  ];
  // Protect both the configured name and its real target; deny the directory
  // itself as well as its children, rather than relying on an ** expansion.
  return [...new Set([...candidates, ...await Promise.all(candidates.map(name => realpath(name).catch(() => name)))])];
}

const missing = (error: unknown) => (error as NodeJS.ErrnoException)?.code === "ENOENT";
async function readGitPointer(file: string) {
  const fd = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = await fd.stat();
    if (st.uid !== userInfo().uid || !st.isFile() || st.size > 4096) throw unavailable();
    const bytes = Buffer.alloc(4097);
    const result = await fd.read(bytes,0,bytes.length,0);
    if (result.bytesRead > 4096) throw unavailable();
    return new TextDecoder("utf-8",{fatal:true}).decode(bytes.subarray(0,result.bytesRead)).trimEnd();
  } finally { await fd.close(); }
}

async function ownedGitDirectory(name: string) {
  const actual = await realpath(name);
  const st = await lstat(actual);
  if (!safePath(actual) || !st.isDirectory() || st.uid !== userInfo().uid) throw unavailable();
  return actual;
}

/** The vendor sandbox normally grants writes to a linked worktree's shared
 * Git directory. Explicitly deny that exception in Plan, preserving reads.
 * Use only Git's on-disk pointers, without starting a command or a hook. */
async function planGitWriteDenials(cwd: string): Promise<string[]> {
  for (let ancestor = cwd; ancestor !== path.dirname(ancestor); ancestor = path.dirname(ancestor)) {
    const marker = await realpath(path.join(ancestor,".git")).catch(error => {
      if (!missing(error)) throw error;
    });
    if (!marker) continue;
    const info = await lstat(marker);
    if (info.isDirectory()) return [await ownedGitDirectory(marker)];
    const gitdirPointer = /^gitdir: ([^\x00-\x1f\x7f]+)$/.exec(await readGitPointer(marker));
    if (!gitdirPointer) throw unavailable();
    const gitdir = await ownedGitDirectory(path.resolve(ancestor,gitdirPointer[1]));
    const commonPointer = await readGitPointer(path.join(gitdir,"commondir")).catch(error => {
      if (!missing(error)) throw error;
    });
    if (commonPointer === undefined) return [gitdir];
    if (!commonPointer || /[\x00-\x1f\x7f]/.test(commonPointer)) throw unavailable();
    const common = await ownedGitDirectory(path.resolve(gitdir,commonPointer));
    return [...new Set([gitdir,common])];
  }
  return [];
}

/** Only the build-verified Markdown assets are materialized. This is a
 * standard Claude local plugin with no hooks, executables, or MCP servers. */
async function stageClaudeSkills(root:string) {
  const name = "goga-desktop";
  const plugin = path.join(root, name + "-skills");
  const metadata = path.join(plugin,".claude-plugin");
  const skills = path.join(plugin,"skills");
  const writePrivate = (file:string, content:string) =>
    writeFile(file,content,{mode:0o400,flag:"wx"});
  await mkdir(plugin,{mode:0o700});
  await Promise.all([mkdir(metadata,{mode:0o700}),mkdir(skills,{mode:0o700})]);
  await writePrivate(path.join(metadata,"plugin.json"),JSON.stringify({name,version:"1.0.0"}));
  await Promise.all(installedSkills.map(async ({id,content}) => {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id)) throw unavailable();
    const folder = path.join(skills,id);
    await mkdir(folder,{mode:0o700});
    await writePrivate(path.join(folder,"SKILL.md"),content);
  }));
  return {
    plugin,
    options: {
      plugins:[{type:"local" as const,path:plugin}],
      skills:installedSkills.map(({id}) => `${name}:${id}`),
    },
  };
}

export function claudeNativeWorkspaceToolNames(launch: Pick<ClaudeNativeWorkspaceLaunch, "plan" | "autonomous">) {
  return ["Read", "Glob", "Grep", "Bash", ...(launch.plan ? [] : ["Edit", "Write"]),
    ...(launch.autonomous ? [] : ["AskUserQuestion"]), "Skill"];
}

export async function prepareClaudeNativeWorkspace(
  launch: ClaudeNativeWorkspaceLaunch,
  account: ClaudeNativeAccountContext,
  root: string,
  host: ClaudeNativeShellHost | undefined,
  desktopData?: string,
) {
  const { workdir, plan, autonomous } = launch;
  if (![workdir.path, root, ...(host ? [host.executable, host.runner] : []), account.home, account.configDirectory, ...(desktopData ? [desktopData] : [])].every(safePath))
    throw unavailable();
  const info = await lstat(workdir.path, { bigint: true });
  if (!info.isDirectory() || info.dev !== workdir.dev || info.ino !== workdir.ino ||
      await realpath(workdir.path) !== workdir.path) throw unavailable();
  const protectedPaths = await protectedRoots(account, desktopData);
  if (protectedPaths.some(dir => contains(dir, workdir.path) || contains(workdir.path, dir)))
    throw unavailable();

  // These are shell-only values. Never overlay them on provider env/settings.
  // Prevent a project variable from changing the prefix, provider identity, or
  // internal GD namespace. HostService is the only producer of GD_GOGA_BIN.
  const shellEnv = Object.fromEntries(Object.entries(launch.env).filter(([name, value]) =>
    typeof value === "string" && !value.includes("\0") &&
    (["PATH", "GD_GOGA_BIN"].includes(name) ||
      (!/^GD_|^GOGA_(?:CLAUDE|DESKTOP)_/i.test(name) && isAssistantEnvironmentName(name)))));
  shellEnv.HOME = account.home;
  shellEnv.PATH ??= "/usr/bin:/bin";
  const demo = plan ? undefined : launch.demo;
  const demoEnv: Record<string, string> = {};
  const demoCredentials: string[] = [];
  if (demo) {
    if (!Number.isInteger(demo.port) || demo.port < 1024 || demo.port > 65535 ||
        ![demo.playwright,demo.node].every(safePath)) throw unavailable();
    const endpoint = new RegExp("^ws://127\\.0\\.0\\.1:" + demo.port +
      "/devtools/browser/([0-9a-f]{48})$").exec(demo.endpoint);
    if (!endpoint) throw unavailable();
    Object.assign(demoEnv, assistantDemoEnvironment(demo), {
      // Release bundles ship this client next to the host entry point.
      // Custom uses stock Bash and does not have an Account shell prefix.
      GD_PLAYWRIGHT_CONNECT:path.join(host ? path.dirname(host.runner) : __dirname,"claude-stock-demo.cjs"),
    });
    Object.assign(shellEnv, demoEnv);
    demoCredentials.push(demo.endpoint,endpoint[1]);
  }
  const values = [...new Set([...launch.secrets, ...demoCredentials])];
  compileClaudeNativeOutputMask(values);
  const configuration: ClaudeStockShellConfiguration = {
    workdir: {path:workdir.path, dev:String(workdir.dev), ino:String(workdir.ino)},
    env:shellEnv, values,
  };
  const config = JSON.stringify(configuration);
  if (Buffer.byteLength(config) > 192 * 1024) throw unavailable();
  const prefix = path.join(root, "claude-stock-shell");
  if (host) await writeFile(prefix, [
    "#!/bin/sh",
    // Do not change PATH or rely on a globally installed Node. The app's
    // packaged worker is the trusted launcher for a stock Claude tool call.
    "export ELECTRON_RUN_AS_NODE=1",
    `exec ${shellQuote(host.executable)} ${shellQuote(host.runner)} "$@"`,
    "",
  ].join("\n"), { mode: 0o500, flag: "wx" });

  // CLAUDE_ENV_FILE is sourced by stock Bash, not by the ACP/model process.
  // Leave the provider's own PATH fixed. Never serialize the project's other
  // variables here: unlike the Account shell prefix, this file is not a secret store.
  const bashEnvironment = !host && shellEnv.PATH !== "/usr/bin:/bin" &&
    !launch.secrets.some(secret => secret.length > 0 && shellEnv.PATH.includes(secret))
    ? path.join(root, "claude-bash-env.sh") : undefined;
  if (bashEnvironment)
    await writeFile(bashEnvironment, `export PATH=${shellQuote(shellEnv.PATH)}\n`, { mode:0o400, flag:"wx" });
  const nativeSkills = await stageClaudeSkills(root);
  const gitDenials = plan ? await planGitWriteDenials(workdir.path) : [];
  const protectedRules = protectedPaths.flatMap(dir =>
    ["Read", "Edit", "Write"].flatMap(tool => [`${tool}(/${dir})`, `${tool}(/${dir}/**)`]));
  const env: Record<string, string> = {
      CLAUDE_CODE_SHELL: "/bin/zsh",
      CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: "1",
      ...(host ? { CLAUDE_CODE_SHELL_PREFIX: prefix, [claudeStockShellEnvironment]: config } : {
        // Custom runs the vendor shell directly. Do not inject project
        // variables (in particular secrets or a project-controlled PATH)
        // into the ACP/model process. Supply Desktop's executable locator
        // and the explicitly scoped demonstration capability only.
        ...(shellEnv.GD_GOGA_BIN && { GD_GOGA_BIN: shellEnv.GD_GOGA_BIN }),
        ...(bashEnvironment && { CLAUDE_ENV_FILE: bashEnvironment }),
        ...demoEnv,
      }),
  };
  return {
    env,
    options: {
      ...nativeSkills.options,
      tools: claudeNativeWorkspaceToolNames({plan, autonomous}),
      settings: {
        disableAllHooks: true,
        permissions: {
          defaultMode: plan ? "plan" : "default",
          ask: ["Bash", ...(plan ? [] : ["Edit", "Write"])],
          deny: [...protectedRules, ...(plan ? ["Edit", "Write"] : [])],
        },
        sandbox: {
          enabled: true,
          failIfUnavailable: true,
          allowUnsandboxedCommands: false,
          autoAllowBashIfSandboxed: false,
          network: {
            allowedDomains: demo ? [`127.0.0.1:${demo.port}`] : [],
            strictAllowlist:true, allowLocalBinding:false,
          },
          filesystem:{denyWrite:[prefix, nativeSkills.plugin, ...(bashEnvironment ? [bashEnvironment] : []), ...(plan ? [workdir.path, ...gitDenials] : [])]},
          credentials: {
            files: protectedPaths.map(path => ({ path, mode: "deny" as const })),
            envVars: [...authEnv, ...(host ? [] : ["ANTHROPIC_BASE_URL", "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY"])]
              .map(name => ({ name, mode: "deny" as const })),
          },
        },
      },
    },
  };
}
