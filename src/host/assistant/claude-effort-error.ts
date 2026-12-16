// This optional marker stays inside the host. It is not a URL parameter, header or CLI setting.
// Only the configured foreground Messages call may inspect a bounded validation error.
export const inspectClaudeEffort = Symbol("inspect-claude-effort");
export const inspectCodexEffort = Symbol("inspect-codex-effort");
export type ClaudeEffortRequestInit = RequestInit & { [inspectClaudeEffort]?: boolean; [inspectCodexEffort]?: boolean };
const isObject = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === "object" && !Array.isArray(value);

// Error responses can omit the media header. Inspect only a bounded JSON body;
// do not retain text, echo error messages, or wait indefinitely for its tail.
export async function readBoundedErrorJson(r: Response): Promise<unknown> {
  const media = r.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  if (!r.body || (media && media !== "application/json" && !media.endsWith("+json")) ||
      Number(r.headers.get("content-length")) > 16_384) return;
  const reader = r.body.getReader();
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; void reader.cancel().catch(() => {}); }, 500);
  timer.unref();
  const chunks: Uint8Array[] = [];
  try {
    let bytes = 0;
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      bytes += next.value.length;
      if (bytes > 16_384) return;
      chunks.push(next.value);
    }
    if (timedOut) return;
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch { return; }
  finally {
    clearTimeout(timer);
    reader.releaseLock();
    void r.body.cancel().catch(() => {});
  }
}

// An invalid Messages request is not necessarily an invalid effort. Keep only
// the classification; provider text can contain credentials or user content.
function rejectsClaudeEffort(data: unknown, effortOnly: boolean): boolean {
  if (!isObject(data) || !isObject(data.error)) return false;
  const {code, param, message} = data.error;
  if (param === "output_config.effort" || param === "effort" || (effortOnly && param === "output_config") ||
      code === "unsupported_effort" || code === "invalid_effort") return true;
  if (typeof param === "string" || typeof message !== "string") return false;
  const description = message.trim().toLowerCase().replace(/['"`]/g, "");
  // Some Messages-compatible providers return only a validation message.
  // Recognize specific field paths or validation phrases, never a substring
  // such as "effort" in a prompt, a model name, or an unrelated field.
  return /^output_config\.effort:\s*\S/.test(description) ||
    /^(?:unsupported|invalid) effort(?: level)?(?:[:.]|$)/.test(description) ||
    /^(?:the )?(?:output_config\.)?effort(?: parameter| level)? (?:is (?:not supported|unsupported|invalid)|must be)\b/.test(description) ||
    /^(?:this|the selected) model does not support (?:the )?(?:output_config\.)?effort(?: parameter)?(?:[ .:]|$)/.test(description) ||
    /^(?:unsupported|unrecognized|unknown|invalid) (?:parameter|field|value)(?: for)?:? (?:output_config\.)?effort(?:[ :]|\.(?: |$)|$)/.test(description) ||
    (effortOnly && /^output_config:\s*extra inputs are not permitted\b/.test(description));
}

// Responses names a different parameter from Messages. A generic invalid
// request/unsupported_value must not be presented as a rejection of effort.
function rejectsCodexEffort(data:unknown, effortOnly:boolean):boolean {
  if (!isObject(data) || !isObject(data.error)) return false;
  const {param,code,message} = data.error;
  if (typeof param === "string") return param === "reasoning.effort" || (effortOnly && param === "reasoning");
  if (code === "invalid_reasoning_effort" || code === "unsupported_reasoning_effort") return true;
  if (typeof message !== "string") return false;
  return /^(?:reasoning\.effort:\s*\S|(?:invalid|unsupported|unrecognized|unknown) (?:parameter|field)(?: name)?:\s*['"`]?reasoning\.effort(?:['"`]|[.: ]|$))/.test(message.trim().toLowerCase());
}

const confirmed = new WeakSet<Response>();
// Never return provider-supplied error text, error headers, credentials, or even the raw error code.
export async function redactPinnedEffortError(input: Response, effortOnly: boolean, dialect:"messages"|"responses"="messages"): Promise<Response> {
  const output = new Response(null, {status: input.status});
  try {
    if ((dialect === "responses" ? rejectsCodexEffort : rejectsClaudeEffort)(await readBoundedErrorJson(input), effortOnly)) confirmed.add(output);
    return output;
  } finally { void input.body?.cancel().catch(() => {}); }
}

export async function claudeEffortWasRejected(response: Response, effortOnly: boolean): Promise<boolean> {
  return confirmed.has(response) || rejectsClaudeEffort(await readBoundedErrorJson(response), effortOnly);
}

export async function codexEffortWasRejected(response: Response, effortOnly: boolean): Promise<boolean> {
  return confirmed.has(response) || rejectsCodexEffort(await readBoundedErrorJson(response), effortOnly);
}
