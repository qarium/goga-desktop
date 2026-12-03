import { randomBytes } from "node:crypto";
import { isAssistantWorkspacePath } from "./workspace-reader";
import { openCodeGuestShell } from "./opencode-shell-carrier";

const project = "/lab/project";
const ca = "/lab/ca/exa.pem";
const inferenceEndpoint = "http://127.0.0.1:18945/v1";
const proxy = "http://127.0.0.1:19730";

const rule = (
  action: string,
  resource: string,
  effect: "deny" | "allow" | "ask",
) => ({ action, resource, effect });

/** A closed stock configuration, not mergeable project settings. A native
 * tool cannot get a grant unless its host executor has been qualified and
 * provided by the launcher. No edits are allowed by default. */
export function makeOpenCodeGuestConfig({
  model,
  nonce,
  search,
  shell = false,
  projectedPath,
  webFetch = false,
}: {
  model: string;
  nonce: string;
  search: boolean;
  shell?: boolean;
  projectedPath?: string;
  webFetch?: boolean;
}) {
  if (
    !/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/.test(model) ||
    !/^[a-f0-9]{64}$/.test(nonce) || (webFetch && !search) ||
    (projectedPath !== undefined && (!isAssistantWorkspacePath(projectedPath) || /[*?\[\]{},]/u.test(projectedPath)))
  )
    throw Error("Invalid OpenCode guest model capability");
  const exactPaths = projectedPath ? [projectedPath, project + "/" + projectedPath] : [];
  return {
    model: "goga/" + model,
    enabled_providers: ["goga"],
    providers: {
      goga: {
        name: "Goga Desktop",
        package: "@opencode/ai/providers/openai-compatible/responses",
        settings: {
          baseURL: inferenceEndpoint,
          apiKey: nonce,
          encoding: "none",
        },
        models: {
          [model]: {
            name: model,
            capabilities: { tools: true, input: ["text"], output: ["text"] },
            limit: { context: 32_768, output: 4_096 },
          },
        },
      },
    },
    websearch: search ? { provider: "exa" } : false,
    ...(shell && { shell: openCodeGuestShell.executable }),
    permissions: [
      rule("*", "*", "deny"),
      ...(search ? [rule("websearch", "*", "ask")] : []),
      ...(webFetch ? [rule("webfetch", "*", "ask")] : []),
      ...(shell ? [rule("shell", "*", "ask")] : []),
      ...exactPaths.map(file => rule("edit", file, "ask")),
      ...exactPaths.map(file => rule("read", file, "allow")),
    ],
    policies: [
      ...[
        "mcp.use",
        "skill.use",
        "plugin.use",
        "integration.connect",
        "tool.use",
        "provider.use",
        "websearch.use",
      ].map((action) => rule(action, "*", "deny")),
      rule("provider.use", "goga", "allow"),
      ...(shell ? [rule("tool.use", "shell:*", "allow")] : []),
      ...(webFetch ? [rule("tool.use", "webfetch:*", "allow")] : []),
      ...exactPaths.map(file => rule("tool.use", "edit:" + file, "allow")),
      ...exactPaths.map(file => rule("tool.use", "read:" + file, "allow")),
      ...(search
        ? [
            rule("tool.use", "websearch:*", "allow"),
            rule("websearch.use", "exa", "allow"),
          ]
        : []),
    ],
  };
}

/** Launcher uses env -i inside the guest; the inherited host and Docker
 * environments are never part of this configuration. */
export function makeOpenCodeGuestEnvironment(
  search: boolean,
  shellNonce?: string,
) {
  if (shellNonce !== undefined && !/^[a-f0-9]{64}$/.test(shellNonce))
    throw Error("Invalid OpenCode shell capability");
  return {
    HOME: "/lab/home",
    XDG_CONFIG_HOME: "/lab/config",
    XDG_DATA_HOME: "/lab/data",
    XDG_CACHE_HOME: "/lab/cache",
    XDG_STATE_HOME: "/lab/state",
    TMPDIR: "/lab/tmp",
    PATH: "/usr/local/bin:/usr/bin:/bin",
    LC_ALL: "C.UTF-8",
    PWD: project,
    NO_PROXY: "localhost,127.0.0.1,[::1]",
    no_proxy: "localhost,127.0.0.1,[::1]",
    OPENCODE_PURE: "1",
    OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_CLAUDE_CODE: "true",
    OPENCODE_DISABLE_EXTERNAL_SKILLS: "true",
    OPENCODE_CONFIG_PROJECT_DISABLE: "1",
    OPENCODE_DISABLE_MODELS_FETCH: "1",
    OPENCODE_SERVER_PASSWORD: randomBytes(24).toString("hex"),
    DO_NOT_TRACK: "1",
    ...(shellNonce !== undefined && {
      SHELL: openCodeGuestShell.executable,
      [openCodeGuestShell.nonceEnv]: shellNonce,
    }),
    ...(search
      ? {
          HTTPS_PROXY: proxy,
          HTTP_PROXY: proxy,
          https_proxy: proxy,
          http_proxy: proxy,
          NODE_EXTRA_CA_CERTS: ca,
          SSL_CERT_FILE: ca,
        }
      : {}),
  };
}
