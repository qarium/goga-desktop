import { ASSISTANT_CLAUDE_EFFORTS, type AssistantClaudeCustomEffortCapabilities, type AssistantClaudeCustomEffortQuery } from "../../shared/assistant";
import { claudeCustomWireModel } from "../../shared/assistant-model-id";
import { ClaudeModelMetadataRedirect, anthropicMessagesVersion, customClaudeEndpoint, requestCustomClaudeModel } from "./custom-codex-network";

const notReported = { status: "not-reported" } as const;
const invalidResponse = {status: "failed", reason: "invalid-response"} as const;
const metadataBytes = 64 * 1024;
const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;

// Never return provider-controlled strings, including error messages or arbitrary codes.
function providerCode(raw: unknown): number | undefined {
  const n = typeof raw === "string" && /^\d{1,8}$/.test(raw) ? Number(raw) : raw;
  return typeof n === "number" && Number.isInteger(n) && n >= 0 && n <= 99_999_999 ? n : undefined;
}

export function abortedClaudeEffortProbe(signal: AbortSignal): AssistantClaudeCustomEffortCapabilities {
  return {status:"failed", reason:signal.reason?.name === "TimeoutError" ? "timeout" : "cancelled"};
}

// Anthropic Models API: capabilities.effort.<level>.supported. Receiving an
// HTTP 200 error envelope is not a successful model document without levels.
function capabilities(payload: unknown): AssistantClaudeCustomEffortCapabilities {
  const body = record(payload);
  if (!body) return invalidResponse;
  if (body.success === false || body.type === "error" || (body.error != null && body.error !== false)) {
    const code = providerCode(record(body.error)?.code) ?? providerCode(body.code);
    return {status:"failed", reason:"server-error", ...(code !== undefined && {providerCode:code})};
  }
  const model = body.success === true && "data" in body ? record(body.data) : body;
  if (!model) return invalidResponse;
  if (model.capabilities == null) return notReported;
  const caps = record(model.capabilities);
  if (!caps) return invalidResponse;
  if (caps.effort == null) return notReported;
  const effort = record(caps.effort);
  if (!effort || (effort.supported !== undefined && typeof effort.supported !== "boolean")) return invalidResponse;
  if (effort.supported === false) return { status: "known", levels: [] };
  for (const level of ASSISTANT_CLAUDE_EFFORTS) {
    if (effort[level] !== undefined && typeof record(effort[level])?.supported !== "boolean") return invalidResponse;
  }
  const levels = ASSISTANT_CLAUDE_EFFORTS.filter(level => record(effort[level])?.supported === true);
  return levels.length || ASSISTANT_CLAUDE_EFFORTS.every(level => record(effort[level])?.supported === false)
    ? { status: "known", levels } : notReported;
}

export async function discoverClaudeCustomEffort(
  query: Omit<AssistantClaudeCustomEffortQuery, "connectionId">, signal: AbortSignal,
  request: typeof fetch = requestCustomClaudeModel,
): Promise<AssistantClaudeCustomEffortCapabilities> {
  const model = claudeCustomWireModel(query.model);
  if (model.split("/").some(s => !s || s === "." || s === "..")) return {status:"failed",reason:"invalid-request"};
  let url: string;
  try { url = customClaudeEndpoint(query.endpoint) + "/models/" + encodeURIComponent(model); }
  catch { return {status:"failed",reason:"invalid-request"}; }
  let response: Response | undefined;
  try {
    const headers = new Headers({ accept: "application/json", "anthropic-version": anthropicMessagesVersion });
    if (query.apiKey) {
      if (query.claudeCustomAuth === "bearer") headers.set("authorization", "Bearer " + query.apiKey);
      else headers.set("x-api-key", query.apiKey);
    }
    signal.throwIfAborted();
    response = await request(url, {method:"GET", redirect:"error", credentials:"omit", headers, signal});
    if (!response.ok) return response.status >= 100 && response.status <= 599
      ? {status:"failed", reason:"http", httpStatus:response.status} : {status:"failed", reason:"network"};
    if (!response.body) return invalidResponse;
    const reader = response.body.getReader();
    const stop = () => { void reader.cancel().catch(() => {}); };
    signal.addEventListener("abort", stop, {once:true});
    try {
      const chunks: Uint8Array[] = [];
      let bytes = 0;
      for (;;) {
        signal.throwIfAborted();
        const {done, value} = await reader.read();
        if (done) break;
        bytes += value.byteLength;
        if (bytes > metadataBytes) return {status:"failed",reason:"too-large"};
        chunks.push(value);
      }
      signal.throwIfAborted();
      try { return capabilities(JSON.parse(Buffer.concat(chunks).toString("utf8"))); }
      catch { return invalidResponse; }
    } finally {
      signal.removeEventListener("abort", stop);
      reader.releaseLock();
    }
  } catch (error) {
    // No remote text, headers, URL or credentials cross the renderer boundary.
    if (signal.aborted) return abortedClaudeEffortProbe(signal);
    if (error instanceof ClaudeModelMetadataRedirect) return {status:"failed",reason:"http",httpStatus:error.status};
    return {status:"failed",reason:"network"};
  } finally {
    void response?.body?.cancel().catch(() => {});
  }
}
