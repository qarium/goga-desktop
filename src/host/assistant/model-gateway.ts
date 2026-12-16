// The adapter never receives a cloud credential or a non-loopback network grant.
import { createServer } from "node:http";
import { randomBytes, randomUUID, timingSafeEqual } from "node:crypto";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";
import { Agent } from "undici";
import { isCustomReasoningEffortValue, isAssistantClaudeEffort, isClaudeCustomEffortValue, type AssistantConnection, type NativeAssistantIssue } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { isClaudeCustomModelId, claudeCustomWireModel } from "../../shared/assistant-model-id";
import { modelHttpIssueKind } from "./inference-error";
import { claudeEffortWasRejected, codexEffortWasRejected, inspectCodexEffort, inspectClaudeEffort, readBoundedErrorJson } from "./claude-effort-error";
import type { ClaudeResponseIssue } from "./claude-response-issue";
import type { ClaudeNativeWebSearchLease } from "./claude-native-web-search";
import type { ClaudeNativeWebFetchMessagesLease } from "./claude-native-web-fetch-messages";
import { codexToolNamespace } from "./tool-names";
import { assistantModelRoundLimit } from "./work-budget";
import {nativeImageRequestLimit} from "./native-read-image-format";
import type {claudeReadImageTurn} from "./claude-read-images";
import {
  openCodeCredentialStream,
  admitOpenCodeResponsesEvent,
  openCodeSkillStream,
  projectOpenCodeResponses,
  projectOpenCodeChat,
  openCodeReadImageParts,
  type NativeOpenCodeResponses,
} from "./opencode-responses";
import {
  anthropicMessagesVersion,
  customClaudeBetas,
  customClaudeEndpoint,
  customCodexEndpoint,
  requestCustomClaude,
  requestCustomCodex,
} from "./custom-codex-network";
export interface CodexTurnTools {
  readonly names: readonly string[];
  readonly nativeQuestion: boolean;
}
type ClaudeDiagnosticCatalogue = Readonly<{ systemTag: string; tools: readonly string[] }>;
const emptyCodexTools: CodexTurnTools = { names: [], nativeQuestion: false };

/** The pinned Codex runtime includes housekeeping tools even with its builtin
 * features disabled. Model inference must see exactly the same surface as the
 * Desktop system instructions, across every route. Do not rewrite schema
 * arguments, untrusted model output, or ACP/MCP registration. */
function codexInferenceTools(declarations: readonly unknown[], access: CodexTurnTools) {
  const result: Record<string, unknown>[] = [];
  for (const decl of declarations) {
    if (!isObject(decl)) continue;
    if (decl.type === "function" && decl.name === "request_user_input" && access.nativeQuestion) {
      result.push(decl);
    } else if (decl.type === "namespace" && decl.name === codexToolNamespace && Array.isArray(decl.tools)) {
      const tools = decl.tools.filter(t => isObject(t) && t.type === "function" &&
        typeof t.name === "string" && access.names.includes(t.name));
      if (tools.length) result.push({ ...decl, tools });
    }
  }
  return result;
}

type Provider = "openai" | "anthropic";
type Model = Pick<AssistantConnection, "agent" | "model" | "claudeCustomAuth" | "claudeEffort" | "reasoningEffort"> & { claudeContext1m?: true };
let inferenceDispatcher: Agent | undefined;
const modelInferenceFetch: typeof fetch = (url, init) => {
  // Only inference is allowed to wait without a response deadline. Undici's
  // independent connection timeout still bounds TCP/TLS setup.
  const options = {
    ...init,
    dispatcher: inferenceDispatcher ??= new Agent({
      headersTimeout: 0,
      bodyTimeout: 0,
    }),
  };
  return fetch(url, options);
};
const isObject = (o: unknown): o is Record<string, unknown> =>
  !!o && typeof o === "object" && !Array.isArray(o);
export function cloudProvider(
  p: Pick<AssistantConnection, "endpoint" | "agent">,
): Provider | undefined {
  const canonical = p.endpoint.replace(/\/$/, "");
  if (
    canonical === "https://api.openai.com/v1" &&
    ["codex", "opencode", "qwen"].includes(p.agent)
  )
    return "openai";
  if (canonical === "https://api.anthropic.com/v1" && p.agent === "claude")
    return "anthropic";
}
function routes(provider: Provider, agent: AssistantConnection["agent"]) {
  return provider === "anthropic"
    ? new Set(["/v1/messages", "/v1/messages/count_tokens"])
    : new Set([agent === "codex" ? "/v1/responses" : "/v1/chat/completions"]);
}
/** Hosted tools execute at the provider, outside Desktop's per-action approval.
 * Codex's namespace is only a wrapper for local function declarations. */
function allowedTools(
  tools: unknown,
  provider: Provider,
  agent: AssistantConnection["agent"],
): boolean {
  if (tools === undefined) return true;
  if (!Array.isArray(tools) || tools.length > 192) return false;
  return tools.every((t) => {
    if (!isObject(t)) return false;
    if (provider === "anthropic")
      return (
        (t.type === undefined || t.type === "custom") &&
        typeof t.name === "string" &&
        isObject(t.input_schema)
      );
    if (t.type === "namespace" && agent === "codex")
      return (
        typeof t.name === "string" &&
        Array.isArray(t.tools) &&
        t.tools.length <= 128 &&
        t.tools.every(
          (nested) =>
            isObject(nested) &&
            nested.type === "function" &&
            typeof nested.name === "string",
        )
      );
    // Responses custom tools are local callbacks (for example apply_patch),
    // not hosted code execution. Desktop's broker/sandbox still controls use.
    if (t.type === "custom" && agent === "codex")
      return typeof t.name === "string";
    return t.type === "function";
  });
}
function allowedClaudeToolChoice(choice: unknown, tools: unknown): boolean {
  if (choice === undefined) return true;
  if (!isObject(choice) || typeof choice.type !== "string" || !["auto", "any", "none", "tool"].includes(choice.type) ||
      (choice.disable_parallel_tool_use !== undefined &&
        typeof choice.disable_parallel_tool_use !== "boolean")) return false;
  if (choice.type !== "tool") return choice.name === undefined;
  return typeof choice.name === "string" && Array.isArray(tools) &&
    tools.some((tool) => isObject(tool) && tool.name === choice.name);
}
// Sign in with ChatGPT uses a separate Responses contract; the API-key route
// deliberately keeps its existing behavior. See the official preview limits.
const planFields = new Set([
  "model",
  "input",
  "instructions",
  "stream",
  "store",
  "tools",
  "tool_choice",
  "parallel_tool_calls",
  "reasoning",
  "include",
  "text",
  "prompt_cache_key",
]);
const omittedPlanFields = new Set([
  "background",
  "max_output_tokens",
  "max_tool_calls",
  "metadata",
  "client_metadata",
  "moderation",
  "multi_agent",
  "prompt_cache_retention",
  "safety_identifier",
  "temperature",
  "top_logprobs",
  "top_p",
  "truncation",
  "user",
  "service_tier",
]);
const planInputTypes = new Set([
  "reasoning",
  "function_call",
  "function_call_output",
  "custom_tool_call",
  "custom_tool_call_output",
]);
function planPayload(
  body: Record<string, unknown>,
): Record<string, unknown> | undefined {
  if (
    !Object.keys(body).every(
      (k) => planFields.has(k) || omittedPlanFields.has(k),
    ) ||
    !Array.isArray(body.input) ||
    body.input.length === 0 ||
    !body.input.every(
      (item) =>
        isObject(item) &&
        (item.type === undefined || item.type === "message"
          ? ["user", "developer", "assistant"].includes(String(item.role))
          : typeof item.type === "string" && planInputTypes.has(item.type)),
    ) ||
    (body.instructions !== undefined &&
      typeof body.instructions !== "string") ||
    (body.include !== undefined &&
      (!Array.isArray(body.include) ||
        body.include.some((k) => k !== "reasoning.encrypted_content"))) ||
    (body.tool_choice !== undefined &&
      !["none", "auto", "required"].includes(String(body.tool_choice)))
  )
    return;
  // HTTP plan requests are always ephemeral and streamed. Dropped fields can
  // tune API requests, but are not supported by this account-backed route.
  return {
    ...Object.fromEntries(
      Object.entries(body).filter(([k]) => planFields.has(k)),
    ),
    stream: true,
    store: false,
  };
}
/** OAuth bearer is Main-only; Codex only receives the nonce of this turn. */
export async function chatgptModelGateway(
  p: Model,
  accessToken: string,
  signal: AbortSignal,
  upstream: typeof fetch = modelInferenceFetch,
  access: CodexTurnTools = emptyCodexTools,
) {
  if (
    p.agent !== "codex" ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.:/-]{0,180}$/.test(p.model)
  )
    throw Error(t("assistantHost.agentFailed"));
  return await bindRelay(
    { agent: p.agent, model: p.model },
    "openai",
    accessToken,
    signal,
    upstream,
    "chatgpt",
    access,
  );
}

// Docker ACP has no SDK context hook. Its extra block belongs only to this
// ephemeral model request; keep it out of the guest and its saved transcript.
type OpenCodeRequestPolicy = NativeOpenCodeResponses | Readonly<{guestConnectionInstructions:string}>;

/** OpenCode only receives a revocable loopback capability; SIWC stays in Main. */
export async function openCodeChatGPTModelGateway(
  model: string,
  accessToken: string,
  signal: AbortSignal,
  upstream: typeof fetch = modelInferenceFetch,
  beforeOpenCodeInference?: (signal: AbortSignal) => Promise<void>,
  onOpenCodeInferenceFailure?: (issue: NativeAssistantIssue) => void,
  openCodePolicy?: OpenCodeRequestPolicy,
) {
  if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.:/-]{0,180}$/.test(model))
    throw Error(t("assistantHost.agentFailed"));
  return bindRelay(
    { agent: "opencode", model },
    "openai",
    accessToken,
    signal,
    upstream,
    "chatgpt",
    emptyCodexTools,
    undefined,
    beforeOpenCodeInference,
    onOpenCodeInferenceFailure,
    openCodePolicy,
  );
}

const qwenLocalEndpoint = /^http:\/\/(?:localhost|127\.0\.0\.1):([0-9]{1,5})\/v1\/?$/;
function qwenOrigin(endpoint: string) {
  if (endpoint.replace(/\/$/, "") === "https://api.openai.com/v1") return "api";
  const match = qwenLocalEndpoint.exec(endpoint);
  if (match && Number(match[1]) >= 1024 && Number(match[1]) <= 65535)
    return "http://127.0.0.1:" + Number(match[1]) + "/v1";
}

/** The settings check and the actual inference bind agree without contacting
 * the server or importing a credential from a different account. */
export function validOpenCodeQwenConnection(model: string, endpoint: string, secret: string): boolean {
  return validOpenCodeEndpointConnection(model,{kind:"qwen",endpoint},secret);
}

type OpenCodeEndpoint = {kind:"qwen"|"opencode"|"codex";endpoint:string;custom?:boolean;reasoningEffort?:string};
export function validOpenCodeEndpointConnection(model:string, target:OpenCodeEndpoint, secret:string):boolean {
  if (target.reasoningEffort !== undefined && (!target.custom || !isCustomReasoningEffortValue(target.reasoningEffort))) return false;
  if (target.custom) {
    if (target.kind !== "codex" || !/^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,127}$/.test(model) ||
        (secret && !/^[!-~]{1,4096}$/.test(secret))) return false;
    try { customCodexEndpoint(target.endpoint); return true; } catch { return false; }
  }
  const origin=qwenOrigin(target.endpoint);
  return origin !== undefined && (origin !== "api" || secret.length > 0) &&
    /^[A-Za-z0-9_][A-Za-z0-9_.:/-]{0,180}$/.test(model) &&
    (!secret || /^[!-~]{1,8192}$/.test(secret));
}
/** Standard Responses and Chat Completions keep their existing endpoint and
 * credential ownership. Neither is permitted to fall back to ChatGPT OAuth. */
export function openCodeEndpointGateway(
  model:string, target:OpenCodeEndpoint, secret:string, signal:AbortSignal,
  upstream:typeof fetch|undefined, before:(signal:AbortSignal)=>Promise<void>,
  failure:(issue:NativeAssistantIssue)=>void, tools:NativeOpenCodeResponses,
) {
  if (!tools.direct || !validOpenCodeEndpointConnection(model,target,secret))
    throw Error(t("assistantHost.agentFailed"));
  const origin = target.custom ? customCodexEndpoint(target.endpoint) : qwenOrigin(target.endpoint)!;
  const mode = target.custom ? "custom" : origin === "api" ? "api" : "local";
  // "opencode" denotes the common Responses harness; "qwen" denotes its
  // Chat Completions wire dialect, independently of the selected model name.
  return bindRelay({agent:target.kind === "codex" ? "opencode" : "qwen",model,reasoningEffort:target.reasoningEffort},"openai",secret,signal,
    upstream ?? (target.custom ? requestCustomCodex : modelInferenceFetch),mode,emptyCodexTools,
    origin === "api" ? undefined : origin,before,failure,tools);
}

/** Qwen is a model configuration of the direct OpenCode harness. Keep the
 * selected credential in Main, pinned to the previously supported Qwen origins. */
export function openCodeQwenModelGateway(
  model: string, endpoint: string, secret: string, signal: AbortSignal,
  upstream: typeof fetch | undefined,
  before: (signal: AbortSignal) => Promise<void>,
  failure: (issue: NativeAssistantIssue) => void,
  tools: NativeOpenCodeResponses,
) {
  return openCodeEndpointGateway(model,{kind:"qwen",endpoint},secret,signal,upstream,before,failure,tools);
}

export async function modelGateway(
  p: AssistantConnection,
  provider: Provider,
  env: Record<string, string>,
  signal: AbortSignal,
  upstream: typeof fetch = modelInferenceFetch,
  access: CodexTurnTools = emptyCodexTools,
) {
  const secret =
    provider === "openai" ? env.OPENAI_API_KEY : env.ANTHROPIC_API_KEY;
  if (cloudProvider(p) !== provider) throw Error(t("assistantHost.gatewayKey"));
  return await bindRelay(
    { agent: p.agent, model: p.model },
    provider,
    secret,
    signal,
    upstream,
    "api",
    access,
  );
}

/** The selected custom key, if any, never leaves Main except to the pinned backend. */
export async function customCodexModelGateway(
  p: AssistantConnection,
  env: Record<string, string>,
  signal: AbortSignal,
  upstream: typeof fetch = requestCustomCodex,
  access: CodexTurnTools = emptyCodexTools,
) {
  if (
    p.agent !== "codex" ||
    p.auth !== "codex-custom" ||
    (p.reasoningEffort !== undefined && !isCustomReasoningEffortValue(p.reasoningEffort)) ||
    !/^[a-zA-Z0-9_][a-zA-Z0-9_.:/-]{0,180}$/.test(p.model)
  )
    throw Error(t("assistantHost.agentFailed"));
  const base = customCodexEndpoint(p.endpoint);
  const keyed = p.envKeys.includes("OPENAI_API_KEY");
  if (keyed && !env.OPENAI_API_KEY) throw Error(t("assistantHost.gatewayKey"));
  return await bindRelay(
    { agent: p.agent, model: p.model, reasoningEffort:p.reasoningEffort },
    "openai",
    keyed ? env.OPENAI_API_KEY : "",
    signal,
    upstream,
    "custom",
    access,
    base,
  );
}

// Present in Desktop's turn instructions, not in the CLI's title/utility prompts.
export const claudeDesktopTurnSystemLine =
  "The packet's language field identifies the Desktop interface language, not a requested reply language.";
function hasClaudeSystemLine(system: unknown, line: string): boolean {
  const blocks = typeof system === "string" ? [system] : Array.isArray(system)
    ? system.flatMap(block => isObject(block) && block.type === "text" && typeof block.text === "string" ? [block.text] : []) : [];
  return blocks.some(text => text.split("\n").includes(line));
}

/** A separate Anthropic Messages base with only the key selected for this profile. */
export async function customClaudeModelGateway(
  p: AssistantConnection,
  env: Record<string, string>,
  signal: AbortSignal,
  upstream: typeof fetch = requestCustomClaude,
  diagnosticCatalogue?: ClaudeDiagnosticCatalogue,
  nativeWebSearch?: Pick<ClaudeNativeWebSearchLease, "consume">,
  nativeWebFetch?: Pick<ClaudeNativeWebFetchMessagesLease, "consume">,
  readImages?:ReturnType<typeof claudeReadImageTurn>["parts"],
) {
  if (
    p.agent !== "claude" ||
    p.auth !== "claude-custom" ||
    (nativeWebFetch !== undefined && !diagnosticCatalogue) ||
    (p.claudeEffort !== undefined && !isClaudeCustomEffortValue(p.claudeEffort)) ||
    !isClaudeCustomModelId(p.model)
  ) throw Error(t("assistantHost.agentFailed"));
  const base = customClaudeEndpoint(p.endpoint);
  const keyed = p.envKeys.includes("ANTHROPIC_API_KEY");
  const secret = keyed ? env.ANTHROPIC_API_KEY : "";
  if (keyed && !/^[!-~]{1,4096}$/.test(secret ?? "")) throw Error(t("assistantHost.gatewayKey"));
  // Claude Code retains [1m] for its context window but sends the base ID to
  // the provider. Bind the request to that exact wire model, not an alias.
  const wireModel = claudeCustomWireModel(p.model);
  return bindRelay(
    { agent: p.agent, model: wireModel, claudeCustomAuth: p.claudeCustomAuth, claudeEffort: p.claudeEffort,
      ...(wireModel !== p.model && { claudeContext1m: true as const }) }, "anthropic", secret, signal,
    upstream, "custom", emptyCodexTools, base, undefined, undefined, undefined, diagnosticCatalogue, nativeWebSearch, nativeWebFetch,readImages,
  );
}

/** Preserve the selected Anthropic Messages transport while all three Claude
 * endpoint forms use the same pinned native workspace tool catalog. */
export async function claudeEndpointModelGateway(
  p: AssistantConnection, env:Record<string,string>, signal:AbortSignal, upstream?:typeof fetch,
  catalogue?:ClaudeDiagnosticCatalogue,
  search?:Pick<ClaudeNativeWebSearchLease,"consume">, page?:Pick<ClaudeNativeWebFetchMessagesLease,"consume">,
  readImages?:ReturnType<typeof claudeReadImageTurn>["parts"],
) {
  if (p.auth === "claude-custom") return customClaudeModelGateway(p,env,signal,upstream,catalogue,search,page,readImages);
  const cloud = cloudProvider(p) === "anthropic";
  const base = cloud ? "https://api.anthropic.com/v1" : qwenOrigin(p.endpoint);
  if (p.agent!=="claude" || p.auth !== undefined || !base || base === "api" ||
      !/^[a-zA-Z0-9_][a-zA-Z0-9_.:/-]{0,180}$/.test(p.model))
    throw Error(t("assistantHost.agentFailed"));
  const key=env.ANTHROPIC_API_KEY ?? "";
  if ((cloud || p.envKeys.includes("ANTHROPIC_API_KEY")) && !key) throw Error(t("assistantHost.gatewayKey"));
  return bindRelay({agent:"claude",model:p.model},"anthropic",key,signal,upstream ?? modelInferenceFetch,
    "custom",emptyCodexTools,base,undefined,undefined,undefined,catalogue,search,page,readImages);
}

/** Unlike a remote custom backend, the local endpoint has a fixed scheme,
 * IP, path and validated nonprivileged port. No redirect or host lookup. */
export async function localCodexModelGateway(
  p: Model, port: number, key: string | undefined, signal: AbortSignal,
  access: CodexTurnTools, upstream: typeof fetch = modelInferenceFetch,
) {
  if (p.agent !== "codex" || !Number.isInteger(port) || port < 1024 || port > 65535)
    throw Error(t("assistantHost.agentFailed"));
  return bindRelay(p, "openai", key ?? "", signal, upstream, "local", access,
    "http://127.0.0.1:" + port + "/v1");
}

export type ChatGPTFailureReason =
  | "temporary" | "rateLimit" | "quota" | "context" | "outputLimit"
  | "policy" | "auth" | "invalidRequest" | "unfinished" | "dataResidency"
  | "planUsageLimit" | "planUsageUnavailable" | "planUserUnavailable"
  | "planEligibility" | "planCapability" | "planRoute" | "planIdentity" | "planGrant";
type PlanFailure =
  | { kind: "localImage" }
  | { kind: "http"; status: number; reason?: ChatGPTFailureReason; rejectedEffort?: string; rejectedCodexEffort?: string }
  | { kind: "provider"; reason?: ChatGPTFailureReason }
  | { kind: "media"; claudeIssue?: ClaudeResponseIssue }
  | { kind: "toolCatalog" }
  | {
      kind:
        | "network"
        | "incomplete"
        | "connectionLost"
        | "responseLimit"
        | "adapterClosed";
    };
type FailureEvent = "response.failed" | "response.incomplete" | "error";
type ProviderDiagnostic = {
  event?: FailureEvent;
  code?: string;
  codeState: "known" | "unknown" | "missing";
  param?: string;
  bodyShape: "response" | "error" | "detail" | "other";
};
type FailureDetails = Partial<ProviderDiagnostic> & {
  round: number;
  elapsedMs: number;
  status?: number;
  requestId?: string;
  clientRequestId?: string;
};
// Keep the classification on the regular failure channel and diagnostic
// metadata separate. Neither path should retain an upstream response.
type ObservedFailure = PlanFailure & { diagnostic?: ProviderDiagnostic };
/** The safe classification must travel with this physical request. A title
 * request can race it, so the last-failure getters are not sufficient here. */
function openCodeIssueKind(failure: ObservedFailure): NativeAssistantIssue["kind"] {
  if (failure.kind === "network") return "network";
  if (failure.kind === "http" || failure.kind === "provider") {
    if (failure.kind === "http" && failure.rejectedCodexEffort) return "unsupported";
    const reason = failure.reason;
    if (reason === "quota" || reason === "planUsageLimit") return "quota";
    if (reason === "auth" || reason === "planIdentity") return "authorization";
    if (reason === "planEligibility" || reason === "planGrant" || reason === "policy" ||
        reason === "dataResidency") return "permission";
    if (reason === "planCapability" || reason === "planRoute" || reason === "invalidRequest" ||
        reason === "context" || reason === "outputLimit") return "unsupported";
    if (reason === "rateLimit" || temporaryReason(reason)) return "busy";
    return failure.kind === "http" ? modelHttpIssueKind(failure.status) : "provider";
  }
  switch (failure.kind) {
    case "incomplete": return "streamIncomplete";
    case "connectionLost": return "streamConnectionLost";
    case "media": return "streamInvalid";
    case "responseLimit": return "streamLimit";
    default: return "stream";
  }
}

class RelayReadError extends Error {}
class RelayResponseLimitError extends Error {}
const eventFrameLimit = 2 * 1024 * 1024;
const retryPreludeLimit = 32 * 1024;
const inferenceRetryBudget = 2;

// Only these vetted protocol identifiers can affect retry or reach a user.
// Never classify free-form messages, which can echo project data or secrets.
const overloadCodes = new Set(["server_overloaded", "server_is_overloaded", "overloaded", "engine_overloaded"]);
const reasons = new Map<string, ChatGPTFailureReason>([
  ["server_error", "temporary"], ["internal_server_error", "temporary"],
  ...Array.from(overloadCodes, (code) => [code, "temporary"] as const),
  ["service_unavailable", "temporary"],
  ["rate_limit_exceeded", "rateLimit"], ["rate_limit_error", "rateLimit"],
  ["insufficient_quota", "quota"], ["usage_limit_reached", "quota"],
  ["billing_hard_limit_reached", "quota"],
  ["context_length_exceeded", "context"], ["context_window_exceeded", "context"],
  ["max_output_tokens", "outputLimit"],
  ["content_filter", "policy"], ["content_policy_violation", "policy"],
  ["invalid_api_key", "auth"], ["authentication_error", "auth"],
  ["invalid_request_error", "invalidRequest"], ["invalid_prompt", "invalidRequest"],
  ["misalignment_policy_violation", "policy"], ["bio_policy", "policy"],
  ["image_content_policy_violation", "policy"], ["data_residency_mismatch", "dataResidency"],
  ["subscription_sharing_usage_limit_exceeded", "planUsageLimit"],
  ["subscription_sharing_usage_unavailable", "planUsageUnavailable"],
  ["subscription_sharing_user_unavailable", "planUserUnavailable"],
  ["subscription_sharing_user_not_eligible", "planEligibility"],
  ["subscription_sharing_unsupported_capability", "planCapability"],
  ["subscription_sharing_route_not_supported", "planRoute"],
  ["subscription_sharing_invalid_user", "planIdentity"],
  ["chatpass_v2_scope_not_authorized", "planGrant"],
  ["chatpass_v2_invalid_authorization_context", "planGrant"],
]);
const diagnosticParams = new Set([
  "model", "input", "instructions", "tools", "tool_choice", "parallel_tool_calls",
  "service_tier", "reasoning", "background", "previous_response_id", "conversation",
  "store", "stream", "include",
]);
function providerDiagnostic(
  bodyShape: ProviderDiagnostic["bodyShape"],
  code: unknown,
  param: unknown,
): ProviderDiagnostic {
  const hasCode = typeof code === "string" && code.length > 0;
  const known = hasCode && reasons.has(code);
  return {
    bodyShape,
    codeState: known ? "known" : hasCode ? "unknown" : "missing",
    ...(known && { code }),
    ...(typeof param === "string" && diagnosticParams.has(param) && { param }),
  };
}
const planAvailability = (reason: ChatGPTFailureReason | undefined) =>
  reason === "planUsageUnavailable" || reason === "planUserUnavailable";
const temporaryReason = (reason: ChatGPTFailureReason | undefined) =>
  reason === "temporary" || planAvailability(reason);
function codeOf(error: unknown): string | undefined {
  if (!isObject(error)) return;
  if (typeof error.code === "string" && error.code) return error.code;
  if (typeof error.type === "string" && error.type !== "error") return error.type;
}
function eventFailure(event: Record<string, unknown>): ObservedFailure {
  const response = isObject(event.response) ? event.response : undefined;
  const error = response?.error ?? event.error ?? event;
  const code = event.type === "response.incomplete"
    ? (isObject(response?.incomplete_details) ? response.incomplete_details.reason : undefined)
    : codeOf(error);
  const reason = typeof code === "string" ? reasons.get(code) : undefined;
  const diagnostic = providerDiagnostic(
    response ? "response" : "error",
    code,
    isObject(error) ? error.param : undefined,
  );
  diagnostic.event = event.type === "response.failed" || event.type === "response.incomplete"
    ? event.type
    : "error";
  return { kind: "provider", ...(reason
    ? { reason }
    : event.type === "response.incomplete" ? { reason: "unfinished" } : {}), diagnostic };
}
function emptyFailedOutput(value: Record<string, unknown>) {
  const response = value.response;
  return response == null || (isObject(response) &&
    (response.output === undefined || (Array.isArray(response.output) && !response.output.length)));
}
function retryableConnectionError(error: unknown) {
  const cause = isObject(error) && isObject(error.cause) ? error.cause : error;
  return isObject(cause) && ["ECONNRESET", "ETIMEDOUT", "EAI_AGAIN", "EPIPE", "UND_ERR_SOCKET",
    "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_HEADERS_TIMEOUT"].includes(String(cause.code));
}
async function httpErrorDiagnostic(r: Response): Promise<ProviderDiagnostic | undefined> {
  const data = await readBoundedErrorJson(r);
  if (data === undefined) return;
  if (!isObject(data)) return providerDiagnostic("other", undefined, undefined);
  const error = data.error;
  return providerDiagnostic(
    isObject(error) ? "error" : "detail" in data ? "detail" : "other",
    codeOf(error),
    isObject(error) ? error.param : undefined,
  );
}

function retryWait(value: string | null, fallback: number): number | undefined {
  if (!value) return fallback;
  const ms = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  // Respect a long or unrecognizable Retry-After rather than retry early.
  return Number.isFinite(ms) && ms <= 5000 ? Math.max(150, ms) : undefined;
}

function isRetryPrelude(value: Record<string, unknown>) {
  const type = value.type;
  if (typeof type !== "string") return false;
  if (codexPrelude.has(type)) return true;
  if (!["response.created", "response.in_progress", "response.queued"].includes(type))
    return false;
  const response = value.response;
  return isObject(response) &&
    (response.output === undefined ||
      (Array.isArray(response.output) && response.output.length === 0));
}

function observePlanStream() {
  const decoder = new TextDecoder();
  let pending = "",
    fields: string[] = [],
    dataBytes = 0;
  let terminal: "complete" | "failure" | undefined;
  let failure: ObservedFailure | undefined;
  let preludeOnly = true;
  function event() {
    if (terminal || !fields.length) return;
    const text = fields.join("\n");
    fields = [];
    dataBytes = 0;
    try {
      const value: unknown = JSON.parse(text);
      if (!isObject(value) || typeof value.type !== "string") {
        preludeOnly = false;
        return;
      }
      const failed = ["response.failed", "response.incomplete", "error"].includes(value.type);
      if (!(failed ? emptyFailedOutput(value) : isRetryPrelude(value))) preludeOnly = false;
      if (
        value.type === "response.completed" &&
        isObject(value.response) &&
        (!value.response.status || value.response.status === "completed")
      )
        terminal = "complete";
      else if (failed) {
        terminal = "failure";
        failure = eventFailure(value);
      }
    } catch {
      preludeOnly = false;
      // On a typed stream the adapter owns the wire format. Observe only the
      // authoritative completion for a normalized error if no answer arrives.
    }
  }
  const line = (value: string) => {
    if (!value || value === "\r") {
      event();
      return;
    }
    if (value.startsWith(":") || /^(?:event|id|retry):/.test(value)) return;
    if (value.startsWith("data:")) {
      dataBytes += value.length;
      if (dataBytes > eventFrameLimit) throw new RelayResponseLimitError();
      fields.push(value.slice(5).replace(/^ /, "").replace(/\r$/, ""));
    }
  };
  return {
    get preludeOnly() {
      return preludeOnly;
    },
    get atTerminal() {
      return terminal !== undefined;
    },
    add(chunk: Uint8Array) {
      pending += decoder.decode(chunk, { stream: true });
      // The typed body still belongs to Codex. If this observer cannot
      // unambiguously frame it (e.g. CR-only lines), stream it without retry.
      if (preludeOnly && /\r[^\n]/.test(pending)) preludeOnly = false;
      let end: number;
      while ((end = pending.indexOf("\n")) >= 0) {
        line(pending.slice(0, end));
        pending = pending.slice(end + 1);
      }
      if (pending.length > eventFrameLimit) throw new RelayResponseLimitError();
    },
    finish(): ObservedFailure | undefined {
      const tail = pending + decoder.decode();
      if (tail) line(tail);
      event();
      return terminal === "complete"
        ? undefined
        : failure ?? { kind: "incomplete" };
    },
  };
}
const framePrefixes = ["data:", "event:", "id:", "retry:", ":"];
const responseDeltas =
  /^response\.(?:output_text|refusal|function_call_arguments|custom_tool_call_input|reasoning_summary_text|reasoning_text)\.(?:delta|done)$/;
const responseLifecycle = new Set([
  "response.created",
  "response.in_progress",
  "response.queued",
  "response.completed",
  "response.failed",
  "response.incomplete",
]);
const providerFailure = new Set(["response.failed", "response.incomplete"]);

function echoesCredential(value: unknown, secret: string): boolean {
  if (!secret) return false; // Keyless endpoints have no upstream credential to match.
  const matches = (value: string) =>
    value === secret || (secret.length >= 12 && value.includes(secret));
  const pending = [value];
  while (pending.length) {
    const item = pending.pop();
    if (typeof item === "string") {
      if (matches(item)) return true;
    } else if (item && typeof item === "object") {
      for (const [key, field] of Object.entries(item)) {
        if (matches(key)) return true;
        pending.push(field);
      }
    }
  }
  return false;
}

const claudeEvents = new Set([
  "message_start", "message_delta", "message_stop", "content_block_start",
  "content_block_delta", "content_block_stop", "ping", "error",
]);
const claudeTextDeltas = new Map([
  ["text_delta", "text"], ["input_json_delta", "partial_json"],
  ["thinking_delta", "thinking"], ["signature_delta", "signature"],
]);

/** Forward only Anthropic's Messages SSE envelopes, without upstream errors
 * or credential echoes. Keep partial deltas only while they may echo a key. */
function verifyClaudeStream(secrets: readonly string[]) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const credential = openCodeCredentialStream(secrets);
  const containsSecret = (value: unknown) => secrets.some((key) => key && echoesCredential(value, key));
  let pending = "", fields: string[] = [], declared: string | undefined;
  let frameSize = 0, heldSize = 0;
  let started = false, stopped = false;
  let failure: ObservedFailure | undefined;
  let held: string[] = [];
  function finishFrame(output: string[]) {
    const data = fields.join("\n");
    const event = declared;
    fields = [];
    declared = undefined;
    frameSize = 0;
    if (!data && event === undefined) return;
    const value: unknown = JSON.parse(data);
    if (!isObject(value) || typeof value.type !== "string" || !/^[a-z][a-z0-9_]{0,79}$/.test(value.type) ||
        (event !== undefined && event !== value.type)) throw Error();
    // Anthropic can add event types to this version. Drop unfamiliar
    // extensions rather than letting them break an otherwise valid stream.
    if (!claudeEvents.has(value.type)) return;
    if (containsSecret(value)) throw Error();
    const { type } = value;
    if (type === "error") {
      failure = { kind: "provider" };
      return;
    }
    if (type === "message_start") {
      if (started || !isObject(value.message) || value.message.type !== "message" ||
          !Array.isArray(value.message.content)) throw Error();
      started = true;
    } else if (!started && type !== "ping") throw Error();
    if (type === "content_block_delta" || type === "content_block_stop") {
      if (typeof value.index !== "number" || !Number.isSafeInteger(value.index) || value.index < 0)
        throw Error();
      const item_id = String(value.index);
      if (type === "content_block_delta") {
        const delta = value.delta;
        if (!isObject(delta) || typeof delta.type !== "string") throw Error();
        const field = claudeTextDeltas.get(delta.type);
        if (field) {
          if (typeof delta[field] !== "string") throw Error();
          credential.inspect({ item_id, delta: delta[field] }, delta.type + ".delta");
        }
      } else {
        for (const kind of claudeTextDeltas.keys()) credential.inspect({ item_id }, kind + ".done");
      }
    } else if (type === "message_stop") {
      stopped = true;
      credential.inspect({}, "response.completed");
    }
    const frame = "event: " + type + "\ndata: " + JSON.stringify(value) + "\n\n";
    if (credential.pending) {
      heldSize += Buffer.byteLength(frame);
      if (heldSize > eventFrameLimit) throw new RelayResponseLimitError();
      held.push(frame);
    } else {
      output.push(...held, frame);
      held = [];
      heldSize = 0;
    }
  }
  return {
    get failure() { return failure; },
    get atTerminal() { return stopped; },
    add(chunk: Uint8Array) {
      const output: string[] = [];
      try {
        pending += decoder.decode(chunk, { stream: true });
        let end: number;
        while (!stopped && !failure && (end = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, end).replace(/\r$/, "");
          pending = pending.slice(end + 1);
          if (!line) { finishFrame(output); continue; }
          frameSize += line.length;
          if (frameSize > eventFrameLimit) throw new RelayResponseLimitError();
          if (line.startsWith("data:")) fields.push(line.slice(5).replace(/^ /, ""));
          else if (line.startsWith("event:") && declared === undefined) declared = line.slice(6).trim();
          else if (!line.startsWith(":") && !line.startsWith("id:") && !line.startsWith("retry:"))
            throw Error();
        }
        if (!stopped && frameSize + pending.length > eventFrameLimit) throw new RelayResponseLimitError();
      } catch (error) {
        if (error instanceof RelayResponseLimitError) throw error;
        failure = { kind: "media" };
      }
      return output;
    },
    finish(): ObservedFailure | undefined {
      return failure ?? (stopped ? undefined : { kind: "incomplete" });
    },
  };
}

/** Chat Completions may split a secret across tool arguments as well as text.
 * Forward inspected data envelopes, never the upstream event metadata. */
function verifyChatCompletionsStream(secrets: readonly string[]) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const credential = openCodeCredentialStream(secrets);
  let pending = "", data: string[] = [], size = 0, heldSize = 0, held: string[] = [];
  let terminal = false, finishedChoice = false;
  let failure: ObservedFailure | undefined;
  function finishFrame(ready: string[]) {
    const json = data.join("\n");
    data = [];
    size = 0;
    if (!json) return;
    let frame: string;
    if (json === "[DONE]") {
      if (!finishedChoice) throw Error();
      credential.inspect({}, "response.completed");
      terminal = true;
      frame = "data: [DONE]\n\n";
    } else {
      const value: unknown = JSON.parse(json);
      if (!isObject(value) || value.error !== undefined || !Array.isArray(value.choices) ||
          secrets.some(key => key && echoesCredential(value, key))) throw Error();
      for (const choice of value.choices) {
        if (!isObject(choice) || !isObject(choice.delta) || !Number.isSafeInteger(choice.index)) throw Error();
        const delta = choice.delta;
        const inspect = (field: string, value: unknown, tool?: unknown) => {
          if (typeof value === "string") credential.inspect({
            delta: value, output_index: choice.index, content_index: tool,
          }, field + ".delta");
        };
        for (const field of ["content", "reasoning_content", "reasoning", "refusal"])
          inspect(field, delta[field]);
        if (Array.isArray(delta.tool_calls)) for (const call of delta.tool_calls) {
          if (!isObject(call) || !Number.isSafeInteger(call.index)) throw Error();
          inspect("tool_id", call.id, call.index);
          if (isObject(call.function)) {
            inspect("tool_name", call.function.name, call.index);
            inspect("tool_arguments", call.function.arguments, call.index);
          }
        }
        if (typeof choice.finish_reason === "string") finishedChoice = true;
      }
      frame = "data: " + JSON.stringify(value) + "\n\n";
    }
    if (credential.pending) {
      heldSize += Buffer.byteLength(frame);
      if (heldSize > eventFrameLimit) throw new RelayResponseLimitError();
      held.push(frame);
    } else {
      for (const part of held) ready.push(part);
      ready.push(frame);
      held = []; heldSize = 0;
    }
  }
  return {
    get failure() { return failure; },
    get atTerminal() { return terminal; },
    add(chunk: Uint8Array) {
      const ready: string[] = [];
      try {
        pending += decoder.decode(chunk, { stream: true });
        let end: number;
        while (!terminal && (end = pending.indexOf("\n")) >= 0) {
          const line = pending.slice(0, end).replace(/\r$/, "");
          pending = pending.slice(end + 1);
          if (!line) { finishFrame(ready); continue; }
          if ((size += line.length) > eventFrameLimit) throw new RelayResponseLimitError();
          if (line.startsWith("data:")) data.push(line.slice(5).replace(/^ /, ""));
        }
        if (!terminal && size + pending.length > eventFrameLimit) throw new RelayResponseLimitError();
      } catch (error) {
        if (error instanceof RelayResponseLimitError) throw error;
        failure = { kind: "media" };
      }
      return ready;
    },
    finish(): ObservedFailure | undefined {
      return failure ?? (terminal || (finishedChoice && !credential.pending && !pending.trim() && !data.length)
        ? undefined : { kind: "incomplete" });
    },
  };
}

const codexPrelude = new Set([
  "response.metadata",
  "codex.response.metadata",
  "responsesapi.websocket_timing",
]);
const responsesEventType = /^(?:codex\.)?response\.[a-z][a-z0-9_.]{0,127}$/;
const eventType = /^[a-z][a-z0-9_.-]{0,159}$/;
const protocolId = (id: unknown): id is string =>
  typeof id === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(id);

function isCodexOutputItem(item: Record<string, unknown>) {
  switch (item.type) {
    case "message":
      return protocolId(item.id) && item.role === "assistant" && Array.isArray(item.content);
    case "function_call":
    case "custom_tool_call":
      return protocolId(item.call_id) && typeof item.name === "string" && !!item.name;
    case "reasoning":
      return protocolId(item.id) && Array.isArray(item.summary);
    default:
      return false;
  }
}

/** An admitted event isn't necessarily output yet: Responses opens an empty
 * assistant message and text part before emitting its first word. Hold these
 * envelopes with the existing bounded prelude, never a tool or visible text.
 * Unknown shapes still pass straight through, committing the attempt. */
function isNativeRetryPrelude(value: Record<string, unknown>) {
  if ("response" in value) return false;
  const only = (obj: Record<string, unknown>, keys: readonly string[]) =>
    Object.keys(obj).every(key => keys.includes(key));
  const emptyList = (v: unknown) => Array.isArray(v) && v.length === 0;
  const emptyOrMissing = (v: unknown) => v === undefined || emptyList(v);
  const validIndex = (v: unknown) => typeof v === "number" && Number.isSafeInteger(v) && v >= 0;
  const located = () => validIndex(value.output_index) &&
    (value.sequence_number === undefined || validIndex(value.sequence_number));
  switch (value.type) {
    case "response.output_item.added":
      if (isObject(value.item) && value.item.type === "message") {
        const item = value.item;
        return located() && only(value, ["type","sequence_number","output_index","item_id","item"]) &&
          only(item, ["type","id","role","status","content","phase"]) &&
          protocolId(item.id) && (value.item_id === undefined || value.item_id === item.id) &&
          item.role === "assistant" && emptyList(item.content) &&
          (item.status === undefined || item.status === "in_progress") &&
          (item.phase == null || item.phase === "commentary" || item.phase === "final_answer");
      }
      return isObject(value.item) && value.item.type === "reasoning" && isCodexOutputItem(value.item);
    case "response.output_item.done":
      return isObject(value.item) && value.item.type === "reasoning" && isCodexOutputItem(value.item);
    case "response.content_part.added":
      return located() && validIndex(value.content_index) &&
        only(value, ["type","sequence_number","output_index","item_id","content_index","part"]) &&
        protocolId(value.item_id) && isObject(value.part) &&
        only(value.part, ["type","text","annotations","logprobs"]) && value.part.type === "output_text" &&
        value.part.text === "" && emptyOrMissing(value.part.annotations) && emptyOrMissing(value.part.logprobs);
    case "response.output_text.delta":
      return value.delta === "" && located() && validIndex(value.content_index) &&
        protocolId(value.item_id) && emptyOrMissing(value.logprobs) &&
        only(value, ["type","sequence_number","output_index","item_id","content_index","delta","logprobs"]);
    case "response.reasoning_summary_part.added":
    case "response.reasoning_summary_part.done":
      return protocolId(value.item_id) &&
        isObject(value.part) && value.part.type === "summary_text" && typeof value.part.text === "string";
    case "response.reasoning_summary_text.delta":
    case "response.reasoning_text.delta":
      return protocolId(value.item_id) && typeof value.delta === "string";
    case "response.reasoning_summary_text.done":
    case "response.reasoning_text.done":
      return protocolId(value.item_id) && typeof value.text === "string";
    default:
      return false;
  }
}

/** Verify the format of an untyped HTTPS body, not every Responses event.
 * Codex owns event semantics, including metadata/safety events. Text is
 * relayed after a bounded proof, and success needs a terminal frame. */
function verifyHeaderlessResponses(
  secret: string,
  openCode?: { capability: string; declared: ReadonlySet<string>; retryReasoning: boolean; skills?: ReadonlyMap<string, string> },
) {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  const credentials = openCode && openCodeCredentialStream([secret, openCode.capability]);
  const skillStream = openCode?.declared.has("skill") && openCode.skills ? openCodeSkillStream(openCode.skills) : undefined;
  let heldFrames: string[] = [];
  let heldSize = 0;
  let pending = "",
    fields: string[] = [],
    eventName: string | undefined,
    frameSize = 0,
    preambleSize = 0,
    prelude: string[] = [],
    preludeOnly = true,
    nativeRetryPreludeOnly = true,
    established = false,
    responseId: string | undefined,
    completed: string | undefined,
    failure: ObservedFailure | undefined;
  const terminalBoundary = (tail: string) =>
    completed !== undefined && !fields.length &&
    (!tail || tail === "\r" || /^(?::|(?:event|id|retry):)/.test(tail));
  function frame(): string | undefined {
    const data = fields.join("\n");
    const tag = eventName;
    fields = [];
    eventName = undefined;
    frameSize = 0;
    // SSE control/comment-only frames dispatch no data.
    if (!data) return;
    if (data === "[DONE]" && completed && (tag === undefined || tag === "message")) return;
    const value: unknown = JSON.parse(data);
    if (
      !isObject(value) ||
      typeof value.type !== "string" ||
      !eventType.test(value.type) ||
      (tag !== undefined && tag !== "message" && tag !== value.type) ||
      echoesCredential(value, secret) ||
      (openCode !== undefined && (
        echoesCredential(value, openCode.capability) ||
        !admitOpenCodeResponsesEvent(value, openCode.declared, openCode.skills) ||
        (skillStream !== undefined && !skillStream.inspect(value))
      ))
    )
      throw Error();
    const type = value.type;
    credentials?.inspect(value, type);
    const failedFrame = type === "error" || providerFailure.has(type);
    if (!(failedFrame ? emptyFailedOutput(value) : isRetryPrelude(value))) {
      preludeOnly = false;
      if (openCode?.retryReasoning && nativeRetryPreludeOnly && !isNativeRetryPrelude(value)) nativeRetryPreludeOnly = false;
    }
    // Never pass unvalidated storage from the wire, including overwritten
    // JSON members that are absent from the checked semantic event.
    const wire = (tag === undefined ? "" : "event: " + tag + "\n") +
      "data: " + JSON.stringify(value) + "\n\n";
    if (completed) {
      // Codex stops at completion. Trailing protocol metadata is harmless;
      // other data already in this read must not look like a success.
      if (codexPrelude.has(type)) return;
      throw Error();
    }
    if (type === "error") {
      failure = eventFailure(value);
      return;
    }
    if (responseLifecycle.has(type)) {
      const response = value.response;
      const final = type === "response.completed";
      const failed = providerFailure.has(type);
      if (failed && response == null) {
        failure = eventFailure(value);
        return;
      }
      const expectedStatus = type.slice("response.".length);
      if (
        !isObject(response) ||
        (response.object !== undefined && response.object !== "response") ||
        (response.output !== undefined && !Array.isArray(response.output)) ||
        (response.status != null &&
          (type === "response.created"
            ? response.status !== "in_progress" && response.status !== "queued"
            : response.status !== expectedStatus)) ||
        (response.id !== undefined && !protocolId(response.id)) ||
        (final && !protocolId(response.id)) ||
        (responseId !== undefined && response.id !== undefined && responseId !== response.id)
      )
        throw Error();
      if (failed) {
        failure = eventFailure(value);
        return;
      }
      // SIWC lifecycle envelopes can be sparse: in the pinned Codex, only
      // completion requires id, and an id is enough to recognize Responses.
      if (protocolId(response.id)) {
        responseId ??= response.id;
        established = true;
      } else if (response.object === "response" && Array.isArray(response.output)) {
        established = true;
      }
      if (final) {
        completed = wire;
        return;
      }
      return wire;
    }
    if (codexPrelude.has(type)) return wire;
    if (/^response\.output_item\.(?:added|done)$/.test(type)) {
      if (!isObject(value.item) || typeof value.item.type !== "string") throw Error();
      // The service may omit response.created. A native output item is proof
      // too; a lone delta or metadata event is not.
      if (isCodexOutputItem(value.item)) established = true;
      return wire;
    }
    if (responseDeltas.test(type)) {
      if (
        type.endsWith(".delta")
          ? typeof value.delta !== "string"
          : ![value.text, value.refusal, value.arguments, value.input].some(
              (field) => typeof field === "string",
            )
      )
        throw Error();
      return wire;
    }
    if (!established) throw Error();
    // New Responses events are compatible after the stream is established.
    // In particular Codex may read moderation state from control events.
    if (responsesEventType.test(type)) return wire;
  }
  return {
    get preludeOnly() {
      return preludeOnly;
    },
    get recoveryPreludeOnly() {
      return openCode?.retryReasoning ? nativeRetryPreludeOnly : preludeOnly;
    },
    get receivedTerminalFrame() {
      return completed !== undefined;
    },
    get failure() {
      return failure;
    },
    get atTerminal() {
      return terminalBoundary(pending);
    },
    add(chunk: Uint8Array): string[] {
      const ready: string[] = [];
      try {
        pending += decoder.decode(chunk, { stream: true });
        let start = 0;
        for (let end: number; (end = pending.indexOf("\n", start)) >= 0;) {
          const raw = pending.slice(start, end);
          const line = raw.replace(/\r$/, "");
          start = end + 1;
          frameSize += raw.length + 1;
          if (!established) preambleSize += raw.length + 1;
          if (frameSize > eventFrameLimit || preambleSize > eventFrameLimit)
            throw new RelayResponseLimitError();
          if (!line) {
            const valid = frame();
            if (failure) return [];
            if (established) {
              if (prelude.length) {
                for (const event of prelude) ready.push(event);
                prelude = [];
              }
              if (credentials?.pending) {
                if (valid) {
                  heldSize += valid.length;
                  if (heldSize > eventFrameLimit)
                    throw new RelayResponseLimitError();
                  heldFrames.push(valid);
                }
              } else {
                for (const event of heldFrames) ready.push(event);
                heldFrames = [];
                heldSize = 0;
                if (valid) ready.push(valid);
              }
            } else if (valid) prelude.push(valid);
          } else if (line.startsWith("data:")) {
            fields.push(line.slice(5).replace(/^ /, ""));
          } else if (line.startsWith("event:")) {
            if (eventName !== undefined) throw Error();
            eventName = line.slice(6).replace(/^ /, "");
          } else if (!line.startsWith(":") && !/^(?:id|retry):/.test(line)) {
            throw Error();
          }
        }
        pending = pending.slice(start);
        if (
          frameSize + pending.length > eventFrameLimit ||
          (!established && preambleSize + pending.length > eventFrameLimit)
        )
          throw new RelayResponseLimitError();
        if (
          pending !== "\r" &&
          !framePrefixes.some(
            (prefix) => pending.startsWith(prefix) || prefix.startsWith(pending),
          )
        )
          throw Error();
      } catch (error) {
        failure = {
          kind: error instanceof RelayResponseLimitError ? "responseLimit" : "media",
        };
        return [];
      }
      return ready;
    },
    finish() {
      if (failure) return { failure };
      try {
        const tail = pending + decoder.decode();
        if (!established && prelude.length)
          return { failure: { kind: "media" } as const };
        if (!terminalBoundary(tail))
          return { failure: { kind: "incomplete" } as const };
      } catch {
        return { failure: { kind: "media" } as const };
      }
      return { completed };
    },
  };
}
/** Clean up the producer without letting its cancel acknowledgement hold
 * the already-verified terminal event. No pending read exists at yield. */
async function* readVerifiedBody(body: ReadableStream<Uint8Array>) {
  const reader = body.getReader();
  try {
    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try {
        next = await reader.read();
      } catch {
        throw new RelayReadError();
      }
      if (next.done) return;
      yield next.value;
    }
  } finally {
    reader.releaseLock();
    void body.cancel().catch(() => {});
  }
}
async function bindRelay(
  p: Model,
  provider: Provider,
  secret: string,
  signal: AbortSignal,
  upstream: typeof fetch,
  mode: "api" | "chatgpt" | "custom" | "local",
  access: CodexTurnTools,
  customBase?: string,
  beforeOpenCodeInference?: (signal: AbortSignal) => Promise<void>,
  onOpenCodeInferenceFailure?: (issue: NativeAssistantIssue) => void,
  openCodePolicy?: OpenCodeRequestPolicy,
  diagnosticCatalogue?: ClaudeDiagnosticCatalogue,
  nativeWebSearch?: Pick<ClaudeNativeWebSearchLease, "consume">,
  nativeWebFetch?: Pick<ClaudeNativeWebFetchMessagesLease, "consume">,
  readImages?:ReturnType<typeof claudeReadImageTurn>["parts"],
) {
  const openCodeResponses = openCodePolicy && "native" in openCodePolicy ? openCodePolicy : undefined;
  const guestInstructions = openCodePolicy && "guestConnectionInstructions" in openCodePolicy
    ? openCodePolicy.guestConnectionInstructions : undefined;
  if (
    ((mode === "chatgpt" || mode === "api") && !secret) ||
    /[\x00-\x1f\x7f]/.test(secret) ||
    (mode !== "api" && secret && !/^[!-~]{1,8192}$/.test(secret)) ||
    signal.aborted
  )
    throw Error(
      t(
        mode === "api"
          ? "assistantHost.gatewayKey"
          : "assistantHost.agentFailed",
      ),
    );
  const token = randomBytes(32).toString("hex"),
    live = new Set<AbortController>(),
    limit = 2 * 1024 * 1024;
  let remaining = assistantModelRoundLimit,
    retries = inferenceRetryBudget,
    port = 0,
    inferenceSequence = 0;
  let planFailure: PlanFailure | undefined;
  let failureDetails: FailureDetails | undefined;
  const reportFailure = mode === "custom" || mode === "chatgpt";
  const claudeCustom = mode === "custom" && provider === "anthropic";
  const claudeOutcomes = new Map<ClaudeResponseIssue["route"], {
    sequence: number;
    failure: PlanFailure | undefined;
  }>();
  // A fixed endpoint and credential cannot recover from a 401/403 in this
  // turn. Stop the adapter rather than entering its sign-in/retry flow.
  const claudeAuthorization = claudeCustom ? new AbortController() : undefined;
  const configuredCodexEffort = mode === "custom" && provider === "openai" ? p.reasoningEffort : undefined;
  const customEffortStop = (claudeCustom && p.claudeEffort) || configuredCodexEffort ? new AbortController() : undefined;
  let rejectedEffort: Extract<PlanFailure, {kind:"http"}> | undefined;
  const openCode = p.agent === "opencode" && (mode === "chatgpt" || openCodeResponses?.direct === true);
  const nativeChat=p.agent==="qwen" && openCodeResponses?.direct === true;
  let openCodeInferenceFailed = false;
  // Keep only the last foreground boundary, never the message, tool data,
  // provider body or stock background title requests.
  let openCodeTrace: Pick<NativeAssistantIssue, "modelPhase" | "round" | "status" | "requestId"> = { modelPhase: "notSeen" };
  const server = createServer(
    { requestTimeout: 30000, headersTimeout: 6000, maxHeaderSize: 8192 },
    async (req, res) => {
      const no = (n: number) => {
        if (!res.headersSent)
          res.writeHead(n, { "content-type": "text/plain" });
        res.end("Model request unavailable");
      };
      const credential =
        req.headers["x-api-key"] ??
        req.headers.authorization?.replace(/^Bearer /i, "");
      if (
        signal.aborted ||
        typeof credential !== "string" ||
        Buffer.byteLength(credential) !== token.length ||
        !timingSafeEqual(Buffer.from(credential), Buffer.from(token)) ||
        req.headers.host !== "127.0.0.1:" + port ||
        req.headers.origin !== undefined
      )
        return no(403);
      const raw = req.url ?? "";
      const route =
        provider === "anthropic" && raw.endsWith("?beta=true")
          ? raw.slice(0, -10)
          : raw;
      const claudeRoute = route === "/v1/messages/count_tokens" ? "countTokens" : "messages";
      if (
        req.method !== "POST" ||
        !(openCode ? route === "/v1/responses" : routes(provider, p.agent).has(route)) ||
        !req.headers["content-type"]?.startsWith("application/json") ||
        remaining <= 0 ||
        live.size >= 3
      )
        return no(403);
      const ac = new AbortController();
      live.add(ac);
      remaining--;
      const sequence = ++inferenceSequence;
      const startedAt = performance.now();
      let responseSettled = false;
      let modelAttempts = 0;
      let streamForwarded = false;
      let openCodeForeground = false;
      let attemptDetails: Pick<FailureDetails, "status" | "requestId" | "clientRequestId"> | undefined;
      const markOpenCode = (modelPhase: NativeAssistantIssue["modelPhase"]) => {
        if (!openCodeForeground || (openCodeTrace.round ?? 0) > sequence) return;
        // Only provider-confirmed headers from this attempt; never the
        // locally generated ID or metadata from a prior attempt or round.
        const { status, requestId } = attemptDetails ?? {};
        openCodeTrace = { modelPhase, round: sequence,
          ...(status !== undefined && { status }), ...(requestId && { requestId }) };
      };
      let ownFailure: ObservedFailure | undefined;
      let claudeForwarding = false;
      const stopOpenCode = (kind: NativeAssistantIssue["kind"]) => {
        if (!openCodeForeground || !onOpenCodeInferenceFailure || openCodeInferenceFailed ||
            responseSettled || signal.aborted || ac.signal.aborted || res.destroyed) return;
        openCodeInferenceFailed = true;
        const { requestId } = attemptDetails ?? {};
        const status = attemptDetails?.status ?? (ownFailure?.kind === "http" ? ownFailure.status : undefined);
        try {
          onOpenCodeInferenceFailure({
            kind, round: sequence,
            ...(ownFailure?.kind === "http" && ownFailure.rejectedCodexEffort && {rejectedCodexEffort:ownFailure.rejectedCodexEffort}),
            ...(kind === "streamConnectionLost" && modelAttempts > 0 && { attempts: modelAttempts, streamForwarded }),
            ...(status !== undefined && { status }),
            ...(requestId && { requestId }),
          });
        } catch { /* Keep this worker latched. */ }
      };
      const rejectOpenCode = (kind: "requestRejected" | "workspace" = "requestRejected") => {
        // Preserve the HTTP rejection if the diagnostic consumer does not
        // synchronously close this worker. No rejected request reaches upstream.
        no(403);
        stopOpenCode(kind);
      };
      const report = (failure: ObservedFailure | undefined) => {
        if (failure && failure === ownFailure) return;
        ownFailure = failure;
        if (claudeCustom) {
          const previous = claudeOutcomes.get(claudeRoute);
          if (claudeForwarding && (!previous || sequence >= previous.sequence))
            claudeOutcomes.set(claudeRoute, { sequence, failure });
        } else if (reportFailure && sequence === inferenceSequence) {
          if (failure) {
            const { diagnostic: _diagnostic, ...classification } = failure;
            planFailure = classification;
          } else planFailure = undefined;
          failureDetails = failure
            ? {
                round: sequence,
                elapsedMs: Math.max(0, Math.round(performance.now() - startedAt)),
                ...(mode === "chatgpt" && { ...attemptDetails, ...failure.diagnostic }),
              }
            : undefined;
        }
        // The native SDK can start a fresh POST after an incomplete SSE.
        // It must never bypass this worker's bounded upstream retry policy.
        if (failure && failure.kind !== "adapterClosed")
          stopOpenCode(openCodeIssueKind(failure));
      };
      if (!claudeCustom) report(undefined);
      const cancel = () => {
        if (
          mode === "chatgpt" &&
          !responseSettled &&
          !ownFailure &&
          !signal.aborted &&
          !res.writableFinished
        )
          report({ kind: "adapterClosed" });
        ac.abort();
      };
      res.once("close", cancel);
      try {
        const chunks: Buffer[] = [];
        const acceptsReadImage=!!readImages || (!!openCodeResponses?.direct && (openCode || nativeChat));
        let total = 0;
        for await (const chunk of req) {
          total += chunk.length;
          if (total > (acceptsReadImage ? nativeImageRequestLimit : limit)) return no(413);
          chunks.push(Buffer.from(chunk));
        }
        const requestBody = JSON.parse(Buffer.concat(chunks).toString("utf8"));
        // One native helper is eligible only after the exact ACP approval.
        // None of the generic hosted declarations or unrelated Messages
        // capabilities are made available by this branch.
        const allowAuxiliary = claudeCustom && claudeRoute === "messages" &&
          (nativeWebSearch || nativeWebFetch) && isObject(requestBody) &&
          !(requestBody.background || requestBody.previous_response_id ||
            requestBody.conversation || requestBody.prompt || requestBody.mcp_servers ||
            requestBody.container || requestBody.service_tier === "priority" ||
            requestBody.input !== undefined || requestBody.instructions !== undefined ||
            (secret && echoesCredential(requestBody, secret)) || echoesCredential(requestBody, token));
        const hosted = allowAuxiliary ? nativeWebSearch?.consume(requestBody) : undefined;
        const fetched = allowAuxiliary && !hosted ? nativeWebFetch?.consume(requestBody) : undefined;
        const auxiliary = hosted ? "WebSearch" : fetched ? "WebFetch" : undefined;
        const body = hosted ?? fetched ?? requestBody;
        // Only the qualified foreground request declares local tools. Do not
        // retire a chat because the optional stock title request was rejected.
        openCodeForeground = (openCode || nativeChat) && isObject(body) &&
          Array.isArray(body.tools) && body.tools.length > 0;
        if (
          !isObject(body) ||
          body.model !== p.model ||
          body.background ||
          body.previous_response_id ||
          body.conversation ||
          body.prompt ||
          body.mcp_servers ||
          body.container ||
          body.service_tier === "priority" ||
          (!hosted && !allowedTools(body.tools, provider, p.agent))
        )
          return rejectOpenCode();
        if (claudeCustom && (
          !Array.isArray(body.messages) || body.input !== undefined || body.instructions !== undefined ||
          (route === "/v1/messages/count_tokens" && body.stream === true) ||
          (secret && echoesCredential(body, secret)) || echoesCredential(body, token)
        )) return no(403);
        if (claudeCustom && !auxiliary && diagnosticCatalogue &&
            (claudeRoute === "messages" || nativeWebFetch !== undefined)) {
          // The pinned adapter can submit a utility request before the
          // actual turn, reusing the diagnostic payload without its system
          // instructions. Never forward that second copy to the provider.
          if (!hasClaudeSystemLine(body.system, diagnosticCatalogue.systemTag)) return no(403);
          const names = Array.isArray(body.tools) ? body.tools.map(tool => tool.name) : [];
          if (names.length !== diagnosticCatalogue.tools.length || new Set(names).size !== names.length ||
              names.some(name => !diagnosticCatalogue.tools.includes(name)) ||
              (isObject(body.tool_choice) && body.tool_choice.type === "none")) {
            claudeForwarding = true; // Record only the safe classification, with zero upstream requests.
            report({ kind: "toolCatalog" });
            return no(403);
          }
        }
        // This is an inference-only route; do not give cloud providers URL-fetch,
        // file-id, computer, hosted tool, or previous conversation capabilities.
        const images = !auxiliary && readImages && claudeCustom ? readImages(body.messages) :
          openCodeResponses?.direct && (openCode || nativeChat) ? openCodeReadImageParts(body,openCode ? "responses" : "chat") : new Set<object>();
        if(total>limit){
          let mediaBytes=0;
          for(const image of images) {
            if(!isObject(image)) continue;
            const data=isObject(image.source) ? image.source.data : undefined;
            const uri=isObject(image.image_url) ? image.image_url.url : image.image_url;
            mediaBytes+=typeof data==="string" ? data.length : typeof uri==="string" ? uri.length-uri.indexOf(",")-1 : 0;
          }
          if(total-mediaBytes>limit)return no(413);
        }
        function blockedPart(value:unknown):"image"|"other"|undefined {
          if (!value || typeof value !== "object" || images.has(value)) return;
          for (const [key,field] of Object.entries(value)) {
            if (key === "image_url" || (key === "type" && ["image","input_image","image_url"].includes(String(field))))
              return "image";
            if (["file_id","file_url","audio_url","previous_response_id","mcp_servers"].includes(key) ||
                (key === "type" && ["url","input_file","computer_screenshot","item_reference"].includes(String(field))))
              return "other";
            const nested=blockedPart(field);
            if (nested) return nested;
          }
        }
        // Check both wire dialects and separate system-prompt content. Tools
        // contain JSON schemas; field names in those describe data, not calls.
        const blocked=blockedPart([body.messages,body.input,body.system,body.instructions]);
        if (blocked) {
          if (blocked === "image" && claudeCustom && !auxiliary) {
            claudeForwarding=true;
            report({kind:"localImage"});
            return no(400);
          }
          return rejectOpenCode();
        }
        const choice = body.tool_choice;
        if (claudeCustom) {
          if (!allowedClaudeToolChoice(choice, body.tools)) return no(403);
        } else if (
          mode === "custom" &&
          choice !== undefined &&
          !(
            (typeof choice === "string" &&
              ["none", "auto", "required"].includes(choice)) ||
            (isObject(choice) &&
              (choice.type === "function" || choice.type === "custom") &&
              typeof choice.name === "string")
          )
        )
          return no(403);
        const payload = mode === "chatgpt" ? planPayload(body) : body;
        if (!payload) return rejectOpenCode();
        // Desktop owns the explicit Custom preference. Claude Code can omit
        // or clamp it based on a model alias, including in its own retries.
        // A legitimate Desktop turn can be tool-free; utility calls do not
        // carry its system instructions. Leave them and Count Tokens native.
        const selectedEffort = claudeCustom && !auxiliary && claudeRoute === "messages" &&
          hasClaudeSystemLine(payload.system, claudeDesktopTurnSystemLine) ? p.claudeEffort : undefined;
        if (selectedEffort) payload.output_config = {
          ...(isObject(payload.output_config) ? payload.output_config : {}), effort: selectedEffort,
        };
        let openCodeDeclared: ReadonlySet<string> | undefined;
        if (openCode) {
          if (guestInstructions) {
            // planPayload has admitted this Responses input. Its stock system
            // context may be top-level instructions, leading developer messages, or both.
            if (!Array.isArray(payload.input) || (secret && echoesCredential(guestInstructions,secret)) ||
                echoesCredential(guestInstructions,token)) return rejectOpenCode();
            const firstOther = payload.input.findIndex(item => !isObject(item) || item.role !== "developer");
            const index = firstOther < 0 ? payload.input.length : firstOther;
            payload.input = [...payload.input.slice(0,index), {type:"message",role:"developer",content:guestInstructions},
              ...payload.input.slice(index)];
          }
          if ((secret && echoesCredential(body, secret)) || echoesCredential(body, token)) return rejectOpenCode();
          openCodeDeclared = projectOpenCodeResponses(payload, openCodeResponses, mode === "chatgpt" ? "siwc" : "standard",images);
          if (!openCodeDeclared) return rejectOpenCode();
          // The qualified stock foreground configuration declares native
          // tools; optional title/prelude requests do not. Leave those alone.
          openCodeForeground = openCodeDeclared.size > 0;
          markOpenCode("gateway");
          if (openCodeForeground && openCodeInferenceFailed) return no(403);
        }
        // Pin the Responses field after projection, before serialization. SDK utility
        // requests (e.g. titles) do not use this connection's foreground override.
        const codexEffort = (!openCode || openCodeForeground) ? configuredCodexEffort : undefined;
        if (codexEffort) payload.reasoning = {...(isObject(payload.reasoning) ? payload.reasoning : {}), effort:codexEffort};
        if (nativeChat && (!Array.isArray(payload.messages) || payload.input !== undefined || payload.instructions !== undefined ||
            (secret && echoesCredential(body,secret)) || echoesCredential(body,token) ||
            !projectOpenCodeChat(payload,openCodeResponses!))) return rejectOpenCode();
        if (p.agent === "codex" && Array.isArray(payload.tools)) {
          payload.tools = codexInferenceTools(payload.tools, access);
          if (isObject(choice)) {
            // A forced choice must refer to an actually retained declaration.
            const selected = choice.type === "function" && (payload.tools as Record<string, unknown>[]).some(tool =>
              tool.type === "function" ? choice.namespace === undefined && tool.name === choice.name
                : choice.namespace === tool.name && Array.isArray(tool.tools) &&
                  tool.tools.some(nested => isObject(nested) && nested.name === choice.name));
            if (!selected) return no(403);
          }
        } else if (p.agent === "codex" && isObject(choice)) return no(403);
        if (provider === "openai") payload.store = false;
        const headers: Record<string, string> = {
          "content-type": "application/json",
          ...(mode === "chatgpt"
            ? {
                accept: "text/event-stream",
                // Matches the stable app identifier advertised during registration.
                "user-agent": "goga-desktop",
              }
            : {}),
        };
        if (provider === "openai") {
          if (secret) headers.authorization = "Bearer " + secret;
        } else {
          if (secret) {
            if (claudeCustom && p.claudeCustomAuth === "bearer") headers.authorization = "Bearer " + secret;
            else headers["x-api-key"] = secret;
          }
          headers["anthropic-version"] = anthropicMessagesVersion;
          // Approve only the client flags applicable to this particular payload.
          // Other native features do not become available on the custom route.
          if (claudeCustom && typeof req.headers["anthropic-beta"] === "string") {
            const flags = customClaudeBetas(req.headers["anthropic-beta"], {
              context: !!p.claudeContext1m,
              thinking: isObject(payload.thinking) && (payload.thinking.type === "adaptive" || payload.thinking.type === "enabled"),
              effort: !!selectedEffort || (isObject(payload.output_config) && isAssistantClaudeEffort(payload.output_config.effort)),
            });
            if (flags) headers["anthropic-beta"] = flags;
          }
        }
        const dest = customBase
          ? customBase + (claudeCustom || nativeChat ? route.slice("/v1".length) : "/responses")
          : (provider === "openai"
              ? "https://api.openai.com"
              : "https://api.anthropic.com") + route;
        const effortOnly = !!selectedEffort && isObject(payload.output_config) && Object.keys(payload.output_config).length === 1;
        const outgoingBody = JSON.stringify(payload);
        if (guestInstructions && Buffer.byteLength(outgoingBody) > limit) return no(413);
        // Standard Responses transports have different auth/HTTP retry contracts.
        // Share only the verified, undelivered foreground stream recovery with SIWC.
        const directResponsesRecovery = openCode && openCodeForeground &&
          openCodeResponses?.native === true && openCodeResponses.direct === true &&
          onOpenCodeInferenceFailure !== undefined;
        // Only the inference is eligible: no ACP restart, no new tool
        // dispatch, no reserialization, no replay of a visible prefix.
        const retryInference = async (attempt: number, wait: number | undefined, limit = 1,
          scope: "provider" | "unpublishedStream" = "provider") => {
          if ((mode !== "chatgpt" && !(scope === "unpublishedStream" && directResponsesRecovery)) ||
              attempt >= limit || wait === undefined || retries <= 0 ||
              res.headersSent || res.destroyed || responseSettled || ownFailure ||
              ac.signal.aborted || signal.aborted) return false;
          retries--;
          await delay(wait, undefined, { signal: ac.signal, ref: false });
          return !ac.signal.aborted && !signal.aborted && !res.destroyed;
        };
        const retryProvider = (attempt: number, response: Response, reason: ChatGPTFailureReason | undefined,
          diagnostic?: ProviderDiagnostic) => {
          // A provider explicitly reporting overload can use the remaining turn budget
          // for this request. Other transient failures retain their single retry.
          const overloaded = diagnostic?.code !== undefined && overloadCodes.has(diagnostic.code);
          const fallback = overloaded ? 1000 * (attempt + 1)
            : reason === "rateLimit" || planAvailability(reason) ? 1000 : 150;
          return retryInference(attempt, retryWait(response.headers.get("retry-after"), fallback),
            overloaded ? inferenceRetryBudget : 1);
        };
        // An auxiliary web request is a tool result, not the foreground model
        // response. Its failure must not invalidate a working account or turn.
        claudeForwarding = claudeCustom && !auxiliary;
        for (let attempt = 0; ; attempt++) {
          if (openCode || nativeChat) {
            if (signal.aborted || ac.signal.aborted || res.destroyed) return no(403);
            try {
              const active = AbortSignal.any([signal, ac.signal]);
              await beforeOpenCodeInference?.(active);
            } catch {
              // A changed owner or unsettled write never orders another model
              // attempt and is never treated as a transient provider failure.
              return rejectOpenCode("workspace");
            }
            if (signal.aborted || ac.signal.aborted || res.destroyed ||
                (openCodeForeground && openCodeInferenceFailed)) return no(403);
          }
          // An SDK retry is a new POST; do not send it after the provider's
          // definitive rejection, even if the adapter has removed its effort.
          if (rejectedEffort) return no(rejectedEffort.status);
          let r: Response;
          const clientRequestId = mode === "chatgpt" ? randomUUID() : undefined;
          attemptDetails = clientRequestId ? { clientRequestId } : undefined;
          try {
            markOpenCode("forwarded");
            modelAttempts++;
            r = await upstream(dest, {
              ...(selectedEffort && { [inspectClaudeEffort]: effortOnly }),
              ...(codexEffort && { [inspectCodexEffort]: isObject(payload.reasoning) && Object.keys(payload.reasoning).length === 1 }),
              method: "POST",
              headers: clientRequestId ? { ...headers, "x-client-request-id": clientRequestId } : headers,
              body: outgoingBody,
              signal: ac.signal,
              redirect: "error",
            });
          } catch (error) {
            if (retryableConnectionError(error) && await retryInference(attempt, 150)) continue;
            report(ownFailure ?? { kind: "network" });
            return no(502);
          }
          if (ac.signal.aborted) {
            void r.body?.cancel().catch(() => {});
            return no(502);
          }
          if (attemptDetails) {
            if (Number.isInteger(r.status) && r.status >= 100 && r.status <= 599)
              attemptDetails.status = r.status;
            const requestId = r.headers.get("x-request-id");
            if (requestId && /^req_[a-f0-9]{16,64}$/i.test(requestId) &&
                !echoesCredential(requestId, secret) && !echoesCredential(requestId, token))
              attemptDetails.requestId = requestId;
            // Receipt of HTTP headers is not a completed Responses stream.
            markOpenCode("forwarded");
          }
          const rawMedia = r.headers
            .get("content-type")
            ?.split(";", 1)[0]
            ?.toLowerCase()
            .trim();
          const claudeMedia = (kind: ClaudeResponseIssue["kind"]): PlanFailure => ({
            kind: "media",
            claudeIssue: { kind, route: claudeRoute, status: r.status },
          });
          const stream = reportFailure
            ? rawMedia === "text/event-stream"
            : r.headers
                .get("content-type")
                ?.toLowerCase()
                .includes("text/event-stream");
          // SIWC can return SSE without Content-Type (OpenAI DevKit responses.ts).
          // Prove an untyped stream is Responses output before relaying any data.
          const headerless = mode === "chatgpt" && !r.headers.has("content-type");
          if (mode === "chatgpt" && !r.ok && r.status >= 400 && r.status < 600) {
            const diagnostic = await httpErrorDiagnostic(r);
            const reason = diagnostic?.code ? reasons.get(diagnostic.code) : undefined;
            // In particular a generic 429 can mean exhausted quota. Do not
            // assume it is a temporary rate limit without a provider code.
            const rateLimited = reason === "rateLimit";
            const temporary = [408, 500, 502, 503, 504].includes(r.status) &&
              (diagnostic?.codeState === "missing" || !diagnostic || temporaryReason(reason));
            void r.body?.cancel().catch(() => {});
            if ((temporary || (r.status === 429 && rateLimited)) &&
                await retryProvider(attempt, r, reason, diagnostic)) continue;
            report(ownFailure ?? { kind: "http", status: r.status, ...(reason && { reason }), diagnostic });
            return no(r.status);
          }
          if (
            !r.ok ||
            !r.body ||
            (mode === "chatgpt" && !stream && !headerless) ||
            ((mode === "custom" || nativeChat) &&
              !stream &&
              (payload.stream === true || rawMedia !== "application/json")) ||
            (claudeCustom && stream && route !== "/v1/messages")
          ) {
            if (selectedEffort && (r.status === 400 || r.status === 422) &&
                await claudeEffortWasRejected(r, effortOnly)) {
              rejectedEffort = {kind:"http", status:r.status, rejectedEffort:selectedEffort};
            }
            if (codexEffort && (r.status === 400 || r.status === 422) && await codexEffortWasRejected(r, isObject(payload.reasoning) && Object.keys(payload.reasoning).length === 1)) {
              rejectedEffort = {kind:"http",status:r.status,rejectedCodexEffort:codexEffort};
            }
            report(
              !r.ok && r.status >= 400 && r.status < 600
                ? rejectedEffort ?? { kind: "http", status: r.status }
                : claudeCustom
                  ? claudeMedia(
                      r.headers.get("content-encoding") === "unsupported" ? "encoding"
                        : !r.body ? "empty"
                        : rawMedia === "text/html" || rawMedia === "application/xhtml+xml" ? "html"
                        : stream ? "wrongStream"
                        : rawMedia === "application/json" && payload.stream === true ? "nonStreamingJson"
                        : "contentType",
                    )
                  : { kind: "media" },
            );
            await r.body?.cancel().catch(() => {});
            if (claudeCustom && !r.ok && r.status >= 400 && r.status < 600) {
              // Claude's client expects a Messages API error envelope. Do not
              // forward the provider's message, which can echo secrets.
              const types: Record<number, string> = {
                400: "invalid_request_error", 401: "authentication_error",
                403: "permission_error", 404: "not_found_error",
                413: "request_too_large", 429: "rate_limit_error",
                529: "overloaded_error",
              };
              res.writeHead(r.status, {
                "content-type": "application/json", "cache-control": "no-store",
              });
              res.end(JSON.stringify({
                type: "error",
                error: {
                  type: types[r.status] ?? "api_error",
                  message: auxiliary
                    ? "The selected server could not complete the Anthropic " + auxiliary + " request."
                    : "Model request unavailable",
                },
              }));
              if (!auxiliary && (r.status === 401 || r.status === 403))
                claudeAuthorization?.abort(r.status);
              if (rejectedEffort) customEffortStop?.abort();
              return;
            }
            no(r.status >= 400 && r.status < 600 ? r.status : 502);
            if (rejectedEffort?.rejectedCodexEffort) customEffortStop?.abort();
            return;
          }
          const begin = () =>
            res.writeHead(200, {
              "content-type":
                stream || headerless ? "text/event-stream" : "application/json",
              "cache-control": "no-store",
            });
          if ((claudeCustom || nativeChat) && !stream) {
            const parts: Buffer[] = [];
            let size = 0;
            for await (const bytes of readVerifiedBody(r.body)) {
              size += bytes.byteLength;
              if (size > 12 * 1024 * 1024) throw new RelayResponseLimitError();
              parts.push(Buffer.from(bytes));
            }
            const bytes = Buffer.concat(parts);
            let message: unknown;
            try { message = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)); }
            catch { /* Invalid provider response, do not forward the raw body. */ }
            const valid = isObject(message) &&
              (nativeChat ? Array.isArray(message.choices) && message.error === undefined
                : route === "/v1/messages/count_tokens"
                ? typeof message.input_tokens === "number" && Number.isSafeInteger(message.input_tokens) &&
                  message.input_tokens >= 0
                : message.type === "message" && Array.isArray(message.content));
            if (!valid) {
              report(claudeCustom ? claudeMedia(bytes.length ? "jsonShape" : "empty") : {kind:"media"});
              return no(502);
            }
            if ((secret && echoesCredential(message, secret)) || echoesCredential(message, token)) {
              report(claudeCustom ? claudeMedia("credential") : {kind:"media"});
              return no(502);
            }
            if (ac.signal.aborted) return no(502);
            responseSettled = true;
            report(undefined);
            begin();
            // Send the inspected values, not their original encoding: a
            // duplicate JSON key could hide a secret from JSON.parse.
            res.end(JSON.stringify(message));
            return;
          }
          const retryReasoning = openCodeResponses?.native === true &&
            openCodeForeground && onOpenCodeInferenceFailure !== undefined;
          const verified = headerless || openCodeDeclared !== undefined
            ? verifyHeaderlessResponses(secret, openCodeDeclared === undefined
                ? undefined
                : { capability: token, declared: openCodeDeclared, retryReasoning, skills: openCodeResponses?.skills })
            : undefined;
          const providerStream = !stream ? undefined : claudeCustom ? verifyClaudeStream([secret, token])
            : nativeChat ? verifyChatCompletionsStream([secret, token]) : undefined;
          const observed =
            reportFailure && stream && !verified && !providerStream ? observePlanStream() : undefined;
          const write = async (part: Uint8Array | string) => {
            const ready = res.write(part);
            if (part.length) streamForwarded = true;
            if (!ready) await once(res, "drain", { signal: ac.signal });
          };
          let count = 0;
          let streamFailure: ObservedFailure | undefined;
          const prelude: (Uint8Array | string)[] = [];
          const send = async (parts: readonly (Uint8Array | string)[], preludeOnly = false) => {
            if (!parts.length) return;
            if (
              (mode === "chatgpt" || directResponsesRecovery) && !res.headersSent && preludeOnly &&
              count <= retryPreludeLimit
            ) {
              for (const part of parts) prelude.push(part);
              return;
            }
            if (!res.headersSent) begin();
            for (const part of prelude) await write(part);
            prelude.length = 0;
            for (const part of parts) await write(part);
          };
          if (mode !== "chatgpt" && !verified && !providerStream) begin();
          const typedChatGPT = mode === "chatgpt" && observed;
          const replyChunks = verified || typedChatGPT || providerStream
            ? readVerifiedBody(r.body)
            : r.body as unknown as AsyncIterable<Uint8Array>;
          try {
            for await (const chunk of replyChunks) {
              if (ac.signal.aborted) break;
              if (!chunk.byteLength) continue;
              count += chunk.byteLength;
              if (count > 12 * 1024 * 1024) throw new RelayResponseLimitError();
              if (providerStream) {
                const frames = providerStream.add(chunk);
                if (providerStream.failure) {
                  streamFailure = claudeCustom && providerStream.failure.kind === "media"
                    ? claudeMedia("sseFraming") : providerStream.failure;
                  break;
                }
                await send(frames);
                if (providerStream.atTerminal) break;
              } else if (verified) {
                const frames = verified.add(chunk);
                if (verified.failure) {
                  streamFailure = verified.failure;
                  break;
                }
                await send(frames, verified.recoveryPreludeOnly);
                // All bytes in this read were validated; a terminal event
                // ends the response without waiting for the connection to close.
                if (verified.atTerminal) break;
              } else {
                observed?.add(chunk);
                if (typedChatGPT && observed?.atTerminal) {
                  // Codex may close the downstream connection on completion.
                  streamFailure = observed.finish();
                  if (streamFailure) break;
                  responseSettled = true;
                  report(undefined);
                  await send([chunk]);
                  break;
                }
                await send([chunk], observed?.preludeOnly);
              }
            }
          } catch (error) {
            if (error instanceof RelayReadError && count <= retryPreludeLimit &&
                !verified?.receivedTerminalFrame &&
                (!retryReasoning || verified?.recoveryPreludeOnly) &&
                await retryInference(attempt, 150, 1, "unpublishedStream")) continue;
            throw error;
          }
          const observedEnd = !streamFailure && !responseSettled ? observed?.finish() : undefined;
          streamFailure ??= providerStream?.finish();
          if (mode === "chatgpt" && observedEnd?.kind === "provider") streamFailure = observedEnd;
          if (streamFailure) {
            const reason = streamFailure.kind === "provider" ? streamFailure.reason : undefined;
            if ((temporaryReason(reason) || reason === "rateLimit") && count <= retryPreludeLimit &&
                (verified?.preludeOnly ?? observed?.preludeOnly) &&
                await retryProvider(attempt, r, reason, streamFailure.diagnostic)) continue;
            report(ownFailure ?? streamFailure);
            if (res.headersSent) return res.destroy();
            return no(502);
          }
          if (verified) {
            const end = verified.finish();
            if (
              openCodeForeground && onOpenCodeInferenceFailure &&
              end.failure?.kind === "incomplete" && verified.recoveryPreludeOnly &&
              !verified.receivedTerminalFrame && count <= retryPreludeLimit &&
              await retryInference(attempt, 150, 1, "unpublishedStream")
            ) continue;
            report(
              ownFailure ?? end.failure ??
                (ac.signal.aborted ? { kind: "incomplete" } : undefined),
            );
            if (ownFailure || !end.completed || ac.signal.aborted) {
              if (res.headersSent) return res.destroy();
              return no(502);
            }
            responseSettled = true;
            // This describes the verified upstream result, even if the
            // local OpenCode channel closes while receiving its final frame.
            markOpenCode("completed");
            await send([end.completed]);
          } else if (providerStream && !ac.signal.aborted) {
            if (nativeChat) markOpenCode("completed");
            responseSettled = true;
            report(undefined);
          } else if (observed && !responseSettled) {
            report(ownFailure ?? observedEnd);
          }
          if (!res.headersSent) {
            if (ac.signal.aborted) return no(502);
            begin();
            for (const part of prelude) await write(part);
          }
          res.end();
          return;
        }
      } catch (error) {
        if (!responseSettled)
          report(ownFailure ?? {
            kind: error instanceof RelayResponseLimitError
              ? "responseLimit"
              : error instanceof RelayReadError
                ? "connectionLost"
                : "incomplete",
          });
        if (!res.destroyed) {
          if (res.headersSent && (mode === "chatgpt" || claudeCustom || nativeChat)) res.destroy();
          else no(502);
        }
      } finally {
        ac.abort();
        live.delete(ac);
        res.off("close", cancel);
      }
    },
  );
  server.maxConnections = 5;
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const addr = server.address();
  if (!addr || typeof addr === "string") {
    server.close();
    throw Error(t("assistantHost.agentFailed"));
  }
  port = addr.port;
  const close = () => {
    signal.removeEventListener("abort", close);
    for (const c of live) c.abort();
    server.close();
    server.closeAllConnections();
  };
  signal.addEventListener("abort", close, { once: true });
  if (signal.aborted) {
    close();
    throw Error(t("assistantHost.agentFailed"));
  }
  return {
    endpoint: "http://127.0.0.1:" + port + "/v1",
    token,
    close,
    // Count Tokens may run alongside inference; it must not hide the outcome
    // of the message that actually produced the chat reply.
    failure: () => claudeCustom
      ? rejectedEffort ?? (claudeOutcomes.get("messages") ?? claudeOutcomes.get("countTokens"))?.failure
      : rejectedEffort ?? planFailure,
    failureDetails: () => failureDetails,
    openCodeTrace: () => ({ ...openCodeTrace }),
    authorizationDenied: claudeAuthorization?.signal,
    effortRejected: customEffortStop?.signal,
  };
}
