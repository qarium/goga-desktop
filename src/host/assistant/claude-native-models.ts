import type { AnyMessage, ClientSideConnection, Stream } from "@agentclientprotocol/sdk";
import { ASSISTANT_CLAUDE_EFFORTS, isAssistantClaudeEffort, isClaudeNativeModelId, type AssistantClaudeEffort, type AssistantClaudeNativeModel } from "../../shared/assistant";
import { hasKnownAssistantCredential, scrub } from "./redaction";

const optionsMethod = "session/options";
const changeMethod = "session/set_config_option";
export const claudeCloseSessionMethod = "session/close";
export const claudeSessionStatusMethod = "session/status";
const nativeMethods = [optionsMethod, changeMethod, claudeCloseSessionMethod, claudeSessionStatusMethod];
const modelOptionId = "model";
const optionsLimit = 128;
type Client = Pick<ClientSideConnection, "extMethod">;
const malformed = () => Error("Invalid native Claude model configuration");

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === "object" && !Array.isArray(value);
}
function displayName(value: unknown, id: string) {
  return typeof value === "string" && value.trim() === value && value.length > 0 && value.length <= 120 &&
    !/[@\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value) && !hasKnownAssistantCredential(value) && scrub(value) === value
    ? value : id;
}

/** The pinned Desktop SDK's extMethod prefixes a method with '_'. Translate
 * only these pinned ACP v1 methods on the native subscription's own stream. */
export function nativeClaudeModelStream(stream: Stream): Stream {
  const writer = stream.writable.getWriter();
  return {
    readable: stream.readable,
    writable: new WritableStream<AnyMessage>({
      write(message) {
        if ("method" in message && "id" in message) {
          const method = nativeMethods.find(value => message.method === "_" + value);
          if (method) return writer.write({ ...message, method } as AnyMessage);
        }
        return writer.write(message);
      },
      close: () => writer.close(),
      abort: reason => writer.abort(reason),
    }),
  };
}

function modelState(reply: unknown) {
  if (!object(reply) || !Array.isArray(reply.configOptions) || reply.configOptions.length > optionsLimit)
    throw malformed();
  const options = reply.configOptions.filter(option => object(option) && option.id === modelOptionId);
  if (!options.length) return { models: [], current: undefined };
  const [option] = options;
  if (options.length !== 1 || option.type !== "select" || !Array.isArray(option.options) ||
      option.options.length > optionsLimit ||
      (option.currentValue !== "default" && !isClaudeNativeModelId(option.currentValue)))
    throw malformed();

  const models: AssistantClaudeNativeModel[] = [];
  const seen = new Set<string>();
  let parsed = 0;
  const visit = (row: unknown) => {
    if (++parsed > optionsLimit) throw malformed();
    if (!object(row) || !isClaudeNativeModelId(row.value) || hasKnownAssistantCredential(row.value) || seen.has(row.value))
      return;
    seen.add(row.value);
    models.push({ id: row.value, name: displayName(row.name, row.value) });
  };
  for (const row of option.options) {
    if (object(row) && typeof row.group === "string" && Array.isArray(row.options)) {
      for (const child of row.options) visit(child);
    } else visit(row);
  }
  return { models, current: option.currentValue };
}

// Like the model selector, this selector is for the *current* model only.
// Do not return adapter-provided labels, arbitrary values, or another model's capabilities.
function effortState(reply: unknown): { levels: AssistantClaudeEffort[]; current?: string } | undefined {
  if (!object(reply) || !Array.isArray(reply.configOptions) || reply.configOptions.length > optionsLimit) return;
  const options = reply.configOptions.filter(row => object(row) && row.id === "effort");
  if (!options.length) return { levels: [] };
  const [option] = options;
  if (options.length !== 1 || option.category !== "thought_level" || option.type !== "select" ||
      !Array.isArray(option.options) || option.options.length > optionsLimit ||
      typeof option.currentValue !== "string" ||
      !option.options.every((row: unknown) => object(row) && typeof row.value === "string")) return;
  const offered = new Set(option.options.map((row: { value: string }) => row.value));
  if (!offered.has(option.currentValue)) return;
  return { levels: ASSISTANT_CLAUDE_EFFORTS.filter(level => offered.has(level)), current: option.currentValue };
}

export async function readClaudeNativeModelOptions(client: Client & Pick<ClientSideConnection, "newSession">,
  params: { cwd: string; _meta?: Record<string, unknown> }, model?: string) {
  if (model === undefined) return modelState(await client.extMethod(optionsMethod, params)).models;
  if (!isClaudeNativeModelId(model) || hasKnownAssistantCredential(model)) throw malformed();
  // session/options cannot select a model on this adapter. Open a disposable
  // session with no model prompt; keep the catalog's hooks/tools restrictions.
  const meta = params._meta ?? {};
  const code = object(meta.claudeCode) ? meta.claudeCode : {};
  const opts = object(code.options) ? code.options : {};
  const setup = { ...params, mcpServers: [], _meta: { ...meta, claudeCode: { ...code,
    options: { ...opts, persistSession: false } } }, configOptions: [{ configId: modelOptionId, value: model }] };
  const reply = await client.newSession(setup);
  if (typeof reply.sessionId !== "string" || !/^[\w-]{1,128}$/.test(reply.sessionId)) throw malformed();
  try {
    const { models, current } = modelState(reply);
    const effort = current === model ? effortState(reply) : undefined;
    return models.map(row => row.id === model && effort ? { ...row, efforts: effort.levels } : row);
  } finally {
    await client.extMethod(claudeCloseSessionMethod, { sessionId: reply.sessionId });
  }
}

/** Do not advise the CLI to use an unlisted value and do not send the user's
 * prompt if the ACP acknowledgement resolves to a different model. */
export async function selectClaudeNativeModel(client: Client, sessionId: string, session: unknown, model: string) {
  if (!isClaudeNativeModelId(model) || !/^[\w-]{1,128}$/.test(sessionId))
    throw malformed();
  const before = modelState(session);
  if (!before.models.some(({ id }) => id === model)) throw malformed();
  const reply = await client.extMethod(changeMethod, { sessionId, configId: modelOptionId, value: model });
  if (modelState(reply).current !== model) throw malformed();
  return reply;
}

/** Explicit effort must be acknowledged for the selected account model
 * before sending any prompt. The native default requires no request here. */
export async function selectClaudeNativeEffort(client: Client, sessionId: string, session: unknown, model: string, effort: AssistantClaudeEffort) {
  const matches = (state: unknown) => {
    const { models, current } = modelState(state);
    return current === model && models.some(row => row.id === model);
  };
  if (!isAssistantClaudeEffort(effort) || !isClaudeNativeModelId(model) || !/^[\w-]{1,128}$/.test(sessionId) ||
      !matches(session) || !effortState(session)?.levels.includes(effort)) throw malformed();
  const reply = await client.extMethod(changeMethod, { sessionId, configId: "effort", value: effort });
  if (!matches(reply) || effortState(reply)?.current !== effort) throw malformed();
}
