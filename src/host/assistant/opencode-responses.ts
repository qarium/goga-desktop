import { desktopDiagnosticReadRequestSchema, desktopDiagnosticToolName } from "../../shared/desktop-diagnostics";

export const openCodeDiagnosticsTool = desktopDiagnosticToolName;
export const openCodeDiagnosticsReceipt = "Desktop diagnostics lookup completed.";
const diagnosticArgumentLimit = 1024;
function diagnosticArguments(value: unknown) {
  if (typeof value !== "string" || value.length > diagnosticArgumentLimit) return;
  try { return desktopDiagnosticReadRequestSchema.safeParse(JSON.parse(value)).success; }
  catch { return; }
}

/** Previous OpenCode checkpoints may have a paired marker with the former
 * permissive arguments. Neither adopt those calls nor break the saved chat. */
function legacyDiagnosticArguments(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 432) return false;
  try {
    const item: unknown = JSON.parse(value);
    return object(item) && only(item, new Set(["view", "operation", "cursor"])) &&
      (item.view === "focused" || item.view === "recent") &&
      (!Object.hasOwn(item,"operation") || (typeof item.operation === "string" && item.operation.length <= 64 &&
        item.operation.trim() === item.operation && /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/.test(item.operation))) &&
      (!Object.hasOwn(item,"cursor") || (item.view === "recent" && typeof item.cursor === "string" &&
        /^[A-Za-z0-9_-]{1,256}$/.test(item.cursor) && item.cursor.trim() === item.cursor));
  } catch { return false; }
}

function diagnosticReceipt(value: unknown) {
  return value === openCodeDiagnosticsReceipt || (Array.isArray(value) && value.length === 1 &&
    object(value[0]) && value[0].type === "input_text" && value[0].text === openCodeDiagnosticsReceipt);
}

// Stock OpenCode declares ordinary local callbacks. This adapts the declaration
// location to SIWC without changing a tool call's name, input, or result.
const nativeCallbacks = new Set([
  "shell",
  "read",
  "glob",
  "grep",
  "patch",
  "websearch",
  "webfetch",
]);
// Pinned runtime bookkeeping may be advertised even when the worker disallows
// it. Never forward these definitions, or accept calls/results for them.
const ignoredCallbacks = new Set(["skill", "opencode_worktree_remove"]);
// The pinned embedded runtime advertises these even when direct use is
// disabled. Strip definitions only; never accept their calls or results.
const ignoredDirectCallbacks = new Set(["execute", "subagent"]);
const question = "question";
/** Phase-specific capabilities set by Main, not by model payloads. The
 * presence of native also admits paired question history on mode changes. */
export type NativeOpenCodeResponses = Readonly<{
  native: true;
  direct?: true;
  questions?: true;
  plan?: true;
  /** Main derives this from the native write-protected launch lease. */
  planShell?: true;
  /** Current bundled IDs and exact installed file digests (never provider input). */
  skills?: ReadonlyMap<string, string>;
}>;
const declarationFields = new Set([
  "type",
  "name",
  "description",
  "parameters",
  "strict",
]);
const callFields = new Set([
  "type",
  "id",
  "call_id",
  "name",
  "arguments",
  "status",
  "namespace",
  "caller",
  "async",
]);
const directCallerFields = new Set(["type"]);
const resultFields = new Set(["type", "id", "call_id", "output", "status"]);
const textFields = new Set(["type", "text"]);
const object = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const only = (value: Record<string, unknown>, keys: ReadonlySet<string>) =>
  Object.keys(value).every((key) => keys.has(key));
const id = (value: unknown): value is string =>
  typeof value === "string" && /^[A-Za-z0-9_.:-]{1,256}$/.test(value);

/** Responses may explicitly serialize default routing metadata. Accept only
 * the forms that still denote a direct, synchronous, unnamespaced call. */
function localCall(item: Record<string, unknown>) {
  const caller = item.caller;
  return (
    only(item, callFields) &&
    (!Object.hasOwn(item, "namespace") || item.namespace === null) &&
    (!Object.hasOwn(item, "caller") ||
      caller === null ||
      (object(caller) &&
        only(caller, directCallerFields) &&
        caller.type === "direct")) &&
    (!Object.hasOwn(item, "async") ||
      item.async === null ||
      item.async === false)
  );
}

function stripLocalCallMetadata(item: Record<string, unknown>) {
  delete item.namespace;
  delete item.caller;
  delete item.async;
}

function jsonObject(value: unknown) {
  if (typeof value !== "string") return false;
  try {
    return object(JSON.parse(value));
  } catch {
    return false;
  }
}
function skillId(args: unknown): string | undefined {
  if (typeof args !== "string" || args.length > 256) return;
  try {
    const value: unknown = JSON.parse(args);
    if (object(value) && Object.keys(value).length === 1 && typeof value.id === "string" &&
        /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/.test(value.id) && value.id.length <= 64) return value.id;
  } catch {}
}

function currentSkillResult(output: unknown, skill: string, digest: string) {
  // Only the stock tool's result for this exact call has this trusted
  // revision stamp. No scanning or stripping of user/assistant messages.
  const first: unknown = typeof output === "string" ? output
    : Array.isArray(output) && object(output[0]) ? output[0].text : undefined;
  const prefix = `<skill_content name="${skill}">\n# Skill: ${skill}\n\nGoga Desktop skill revision: ${digest}\n\n`;
  return typeof first === "string" && first.startsWith(prefix);
}

function resultText(value: unknown) {
  return (
    typeof value === "string" ||
    (Array.isArray(value) &&
      value.every(
        (part) =>
          object(part) &&
          only(part, textFields) &&
          part.type === "input_text" &&
          typeof part.text === "string",
      ))
  );
}

/** Takes the ephemeral, text-only SIWC payload validated by the Main relay.
 * Replayed history may describe earlier completed stock calls; it cannot
 * give the model another declaration, a hosted call, or an unmatched result. */
export function projectOpenCodeResponses(
  payload: Record<string, unknown>,
  mode?: NativeOpenCodeResponses,
): ReadonlySet<string> | undefined {
  if (!Array.isArray(payload.input)) return;
  const direct = mode?.native === true && mode.direct === true;
  const skills = direct ? mode?.skills : undefined;
  const pending = new Map<string, { item: Record<string, unknown>; skill?: string; retiredDiagnostic?: boolean }>();
  const retired = new Set<Record<string, unknown>>();
  const known = new Set<string>();
  const calls: Record<string, unknown>[] = [];
  for (const item of payload.input) {
    if (!object(item)) return;
    if (item.type === "function_call") {
      const skill = item.name === "skill" ? skillId(item.arguments) : undefined;
      const retiredDiagnostic = direct && item.name === openCodeDiagnosticsTool &&
        Boolean(diagnosticArguments(item.arguments) || legacyDiagnosticArguments(item.arguments));
      if (
        !localCall(item) ||
        typeof item.name !== "string" ||
        !(nativeCallbacks.has(item.name) || (item.name === question && mode?.native === true) || skill || retiredDiagnostic) ||
        !id(item.call_id) ||
        known.has(item.call_id) ||
        (item.id !== undefined && !id(item.id)) ||
        (item.status !== undefined && item.status !== "completed") ||
        !jsonObject(item.arguments)
      )
        return;
      known.add(item.call_id);
      pending.set(item.call_id,{item,skill,retiredDiagnostic});
      calls.push(item);
    } else if (item.type === "function_call_output") {
      if (
        !only(item, resultFields) ||
        !id(item.call_id) ||
        !pending.has(item.call_id) ||
        (item.id !== undefined && !id(item.id)) ||
        (item.status !== undefined && item.status !== "completed") ||
        !resultText(item.output)
      )
        return;
      const matched = pending.get(item.call_id)!;
      pending.delete(item.call_id);
      if (matched.retiredDiagnostic) {
        if (!diagnosticReceipt(item.output)) return;
        if (!diagnosticReceipt(item.output)) return;
        retired.add(matched.item);
        retired.add(item);
      }
      if (matched.skill) {
        const digest = skills?.get(matched.skill);
        if (!digest || !currentSkillResult(item.output,matched.skill,digest)) {
          retired.add(matched.item);
          retired.add(item);
        }
      }
    } else if (
      item.type !== undefined &&
      item.type !== "message" &&
      item.type !== "reasoning"
    )
      return;
  }
  if (pending.size) return;
  const original = payload.input;
  const finish = (declared: ReadonlySet<string>, definitions: Record<string, unknown>[] = []) => {
    const history = retired.size ? original.filter(item => !retired.has(item)) : original;
    calls.forEach(stripLocalCallMetadata);
    delete payload.tools;
    payload.input = definitions.length
      ? [{ type: "additional_tools", role: "developer", tools: definitions }, ...history]
      : history;
    return declared;
  };

  const declared = new Set<string>();
  if (payload.tools === undefined) return finish(declared);
  if (
    !Array.isArray(payload.tools) ||
    payload.tools.length > nativeCallbacks.size + ignoredCallbacks.size +
      (mode?.native === true ? 1 : 0) + (direct ? ignoredDirectCallbacks.size : 0)
  )
    return;
  const definitions: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  for (const entry of payload.tools) {
    if (
      !object(entry) ||
      !only(entry, declarationFields) ||
      entry.type !== "function" ||
      typeof entry.name !== "string" ||
      seen.has(entry.name) ||
      typeof entry.description !== "string" ||
      !object(entry.parameters) ||
      (entry.strict !== undefined && typeof entry.strict !== "boolean")
    )
      return;
    seen.add(entry.name);
    if (entry.name === "skill") {
      if (!skills?.size) continue;
      const properties = entry.parameters.properties;
      if (!object(properties) || !object(properties.id) || properties.id.type !== "string") return;
      entry.parameters = { ...entry.parameters, properties: {
        ...properties, id: { ...properties.id, enum: [...skills.keys()] },
      } };
    } else if (ignoredCallbacks.has(entry.name) || (direct && ignoredDirectCallbacks.has(entry.name))) continue;
    else if (entry.name === question) {
      if (mode?.native !== true) return;
      if (mode.questions !== true) continue;
    } else if (!nativeCallbacks.has(entry.name)) return;
    // A historic Patch receipt is data, but Plan never gets a new declaration.
    if (mode?.native === true && mode.plan === true &&
        (entry.name === "patch" ||
          (direct && entry.name === "shell" && mode.planShell !== true))) continue;
    declared.add(entry.name);
    definitions.push(entry);
  }
  // SIWC developer additional_tools admits local callbacks, not hosted tools.
  return finish(declared, definitions);
}

/** Takes a parsed event after credential checks. Admits only registered
 * stock tools and forwards their canonical six-field wire shape. */
export function admitOpenCodeResponsesEvent(
  event: Record<string, unknown>,
  declared: ReadonlySet<string>,
  skills?: ReadonlyMap<string, string>,
) {
  const calls: Record<string, unknown>[] = [];
  const allowedOutput = (item: unknown, initial = false) => {
    if (!object(item)) return false;
    if (item.type === "message" || item.type === "reasoning") return true;
    if (
      item.type !== "function_call" ||
      !localCall(item) ||
      typeof item.name !== "string" ||
      item.name === openCodeDiagnosticsTool ||
      !declared.has(item.name) ||
      !id(item.call_id) ||
      typeof item.arguments !== "string"
    )
      return false;
    if (item.name === "skill" &&
        !(initial && item.arguments === "") && !skills?.has(skillId(item.arguments) ?? "")) return false;
    calls.push(item);
    return true;
  };
  if (
    (event.type === "response.output_item.added" ||
      event.type === "response.output_item.done") &&
    !allowedOutput(event.item,event.type === "response.output_item.added")
  )
    return false;
  if (
    object(event.response) &&
    Array.isArray(event.response.output) &&
    !event.response.output.every(item => allowedOutput(item))
  )
    return false;
  calls.forEach(stripLocalCallMetadata);
  return true;
}

/** The SDK can finish outstanding JSON arguments on the terminal event
 * even without an output_item.done. Verify those bytes before handing off. */
export function openCodeSkillStream(skills: ReadonlyMap<string, string>) {
  const pending = new Map<string, { callId: string; args: string; finished?: string }>();
  const known = (text: unknown) => skills.has(skillId(text) ?? "");
  function finish(state: { args: string; finished?: string }, text: unknown) {
    if (typeof text !== "string" || !known(text) ||
        (state.args && skillId(state.args) !== skillId(text)) ||
        (state.finished !== undefined && skillId(state.finished) !== skillId(text))) return false;
    state.finished = text;
    return true;
  }
  return {
    inspect(event: Record<string, unknown>): boolean {
      const item = event.item;
      if (event.type === "response.output_item.added" && object(item) && item.name === "skill") {
        if (!id(item.id) || !id(item.call_id) || pending.has(item.id) || pending.size >= 100) return false;
        pending.set(item.id,{callId:item.call_id,args:typeof item.arguments === "string" ? item.arguments : ""});
      }
      if (typeof event.item_id === "string" && (event.type === "response.function_call_arguments.delta" ||
          event.type === "response.function_call_arguments.done")) {
        const state = pending.get(event.item_id);
        if (!state) return true;
        if (event.type === "response.function_call_arguments.done") return finish(state,event.arguments);
        if (state.finished !== undefined || typeof event.delta !== "string" || state.args.length + event.delta.length > 256) return false;
        state.args += event.delta;
      }
      if (event.type === "response.output_item.done" && object(item) && typeof item.id === "string") {
        const state = pending.get(item.id);
        if (state && (item.name !== "skill" || item.call_id !== state.callId || !finish(state,item.arguments))) return false;
      }
      if (event.type === "response.completed") {
        if (object(event.response) && Array.isArray(event.response.output)) {
          for (const row of event.response.output) {
            if (!object(row) || typeof row.id !== "string") continue;
            const state = pending.get(row.id);
            if (state && (row.name !== "skill" || row.call_id !== state.callId || !finish(state,row.arguments))) return false;
          }
        }
        return [...pending.values()].every(state => known(state.finished ?? state.args));
      }
      return true;
    },
  };
}

/** A provider can split an echoed credential across valid SSE deltas. Retain
 * a possible prefix before emitting those frames, without buffering the rest
 * of the response. The caller bounds any frames held during ambiguity. */
export function openCodeCredentialStream(secrets: readonly string[]) {
  const tails = new Map<string, string>();
  const channel = (kind: string, event: Record<string, unknown>) =>
    JSON.stringify([
      kind,
      event.item_id ?? null,
      event.output_index ?? null,
      event.content_index ?? null,
      event.summary_index ?? null,
    ]);
  return {
    get pending() {
      return tails.size !== 0;
    },
    inspect(event: Record<string, unknown>, type: string) {
      if (
        type === "response.completed" ||
        type === "response.output_item.done"
      ) {
        // Completion envelopes contain cumulative fields, checked independently
        // by the relay before this method. End only the corresponding streams.
        if (type === "response.completed") tails.clear();
        else {
          const item = object(event.item) ? event.item.id : undefined;
          if (item)
            for (const key of tails.keys())
              if (JSON.parse(key)[1] === item) tails.delete(key);
        }
        return;
      }
      if (type.endsWith(".done")) {
        tails.delete(channel(type.slice(0, -5) + ".delta", event));
        return;
      }
      if (!type.endsWith(".delta") || typeof event.delta !== "string") return;

      const key = channel(type, event);
      const text = (tails.get(key) ?? "") + event.delta;
      let length = 0;
      for (const secret of secrets) {
        if (!secret) continue;
        if (text.includes(secret)) throw Error();
        for (
          let n = Math.min(secret.length - 1, text.length);
          n > length;
          --n
        ) {
          if (secret.startsWith(text.slice(-n))) {
            length = n;
            break;
          }
        }
      }
      if (length) tails.set(key, text.slice(-length));
      else tails.delete(key);
    },
  };
}
