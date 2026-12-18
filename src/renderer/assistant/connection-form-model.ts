import {
  ASSISTANT_CODEX_REASONING_EFFORTS,
  LEGACY_CLAUDE_ACCOUNT_ID,
  type ClaudeNativeAccountStatus,
  type AssistantAgent,
  type AssistantChatGPTAccount,
  type AssistantChatGPTModel,
  type AssistantClaudeNativeModel,
  type AssistantConnection,
  type AssistantSkillExclusions,
} from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { isClaudeCustomModelId, isStandardAssistantModelId } from "../../shared/assistant-model-id";
import { cleanEvidence } from "./compose";
type CustomServerMode = "codex-custom" | "claude-custom";
export type Mode =
  "chatgpt" | "claude-account" | "api" | "local" | CustomServerMode;
export const isCustomServerMode = (mode: unknown): mode is CustomServerMode =>
  mode === "codex-custom" || mode === "claude-custom";
export type Form = {
  name: string;
  systemPrompt: string;
  skillExclusions?: AssistantSkillExclusions;
  agent: AssistantAgent;
  endpoint: string;
  model: string;
  mode: Mode;
  chatGPTAccountId: string;
  claudeNativeAccountId: string;
  reasoningEffort?: string;
  claudeEffort?: string;
  claudeCustomAuth?: "bearer";
};
export type ChatGPTCatalog =
  | { state: "loading" }
  | { state: "error"; message: string }
  | { state: "ready"; models: readonly AssistantChatGPTModel[] };
export type ClaudeNativeModelCatalog =
  | { state: "loading" | "error" }
  | { state: "ready"; models: readonly AssistantClaudeNativeModel[] };

/** The catalogue is needed for a new choice, not to keep a stored one.
 * Never borrow a selection from a different mode, account or connection. */
export function unchangedAccountModel(
  form: Form | undefined,
  source: AssistantConnection | undefined,
  selectedClaudeAccountId: string,
): boolean {
  if (!source || !form?.model || source.agent !== form.agent ||
      source.auth !== form.mode || source.model !== form.model) return false;
  if (form.mode === "chatgpt")
    return source.chatGPTAccountId === form.chatGPTAccountId &&
      source.reasoningEffort === form.reasoningEffort;
  return form.mode === "claude-account" &&
    (source.claudeNativeAccountId ?? LEGACY_CLAUDE_ACCOUNT_ID) === selectedClaudeAccountId &&
    source.claudeEffort === form.claudeEffort;
}

export const claudeNativeModelAvailable = (
  catalog: ClaudeNativeModelCatalog | undefined,
  model: string | undefined,
) =>
  catalog?.state === "ready" && catalog.models.some(({ id }) => id === model);

export const chatGPTSelectedModel = (
  catalog: ChatGPTCatalog | undefined,
  model: string | undefined,
) =>
  catalog?.state === "ready"
    ? catalog.models.find((choice) => choice.id === model)
    : undefined;

export const modelReasoningEfforts = (
  model: AssistantChatGPTModel | undefined,
) =>
  ASSISTANT_CODEX_REASONING_EFFORTS.filter((effort) =>
    model?.reasoningEfforts?.includes(effort),
  );

export const chatGPTAccountLabel = (
  account: AssistantChatGPTAccount,
  index: number,
) =>
  (account.label && cleanEvidence(account.label)) ||
  t("assistant.chatGPTAccountNumber", { number: index + 1 });
export const claudeNativeAccountDisplayName = (
  account: ClaudeNativeAccountStatus,
  index: number,
) =>
  (account.state === "connected" && account.email) ||
  t("assistant.claudeNativeAccountNumber", { number: index + 1 });

export type Variable = {
  id: number;
  name: string;
  value: string;
  stored: boolean;
  visible: boolean;
  secret: boolean;
};

export const names: Record<AssistantAgent, string> = {
  codex: "Codex",
  claude: "Claude Code",
  cursor: "Cursor Agent",
  opencode: "OpenCode",
  qwen: "Qwen Code",
};
export const apiKeyName = (a: AssistantAgent) =>
  a === "claude" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY";
export const apiEndpoint = (a: AssistantAgent) =>
  a === "claude" ? "https://api.anthropic.com/v1" : "https://api.openai.com/v1";
export const localProtocol = (a: AssistantAgent) =>
  a === "claude"
    ? "Anthropic Messages"
    : a === "codex"
      ? "OpenAI Responses"
      : "OpenAI Chat Completions";
export const agentModes = (
  a: AssistantAgent,
  browser: boolean,
  nativeClaude = false,
): Mode[] => {
  if (a === "cursor") return [];
  if (a === "codex")
    return browser
      ? ["chatgpt", "api", "local", "codex-custom"]
      : ["api", "local", "codex-custom"];
  if (a === "claude")
    return nativeClaude
      ? ["api", "claude-account", "local", "claude-custom"]
      : ["api", "local", "claude-custom"];
  return ["qwen", "opencode"].includes(a) ? ["local", "api"] : ["api", "local"];
};
export const existingMode = (c: AssistantConnection): Mode =>
  c.auth === "chatgpt"
    ? "chatgpt"
    : c.auth === "claude-account" || isCustomServerMode(c.auth)
      ? c.auth
      : c.endpoint.startsWith("http:")
        ? "local"
        : "api";
export const modeLabel = (a: AssistantAgent, mode: Mode) =>
  mode === "chatgpt"
    ? t("assistant.modeChatGPT")
    : mode === "claude-account"
      ? t("assistant.modeClaudeAccount")
      : isCustomServerMode(mode)
        ? t("assistant.modeCustomServer")
        : mode === "local"
          ? t("assistant.providerLocal")
          : t("assistant.providerApi", {
              provider: a === "claude" ? "Anthropic" : "OpenAI",
            });

/** Only free-text models have a syntax error here; account choices come from their catalog. */
export function connectionModelError({ agent, mode, model }: Form): string | undefined {
  if (agent === "cursor" || mode === "chatgpt" || mode === "claude-account") return;
  const id = model.trim(); // Same normalization as the request submitted by the editor.
  if (!id) return t("assistant.modelRequired");
  const limit = isCustomServerMode(mode) ? 128 : 181;
  if (id.length > limit) return t("assistant.modelTooLong", { limit });
  if (mode === "claude-custom") {
    if (!isClaudeCustomModelId(id)) return t("assistant.claudeCustomModelFormat");
  } else if (!isStandardAssistantModelId(id)) {
    return t("assistant.modelFormat");
  }
}

// Renderer checks syntax only. The host controls the network destination.
export function isCustomServerUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (
      /^https:\/\//i.test(value) &&
      !!url.hostname &&
      !url.username &&
      !url.password &&
      !url.href.includes("?") &&
      !url.href.includes("#")
    );
  } catch {
    return false;
  }
}
