import type { Stream, AnyMessage } from "@agentclientprotocol/sdk";
import {
  zSessionNotification,
  zRequestPermissionRequest,
} from "@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import type { Writable, Readable } from "node:stream";
import { StringDecoder } from "node:string_decoder";
import type { AcpElicitationResult } from "./codex-elicitation";
import { hasAssistantSecret, maskAssistantSecrets } from "./env-secret-values";

export const claudeAcpMessageIdKey = "gogaDesktopClaudeMessageId";
const claudeAcpMessageId = /^[a-zA-Z0-9_.:-]{1,160}$/u;
const toolFrameKeys = new Set(["sessionUpdate", "toolCallId", "status", "kind"]);
export const claudeAcpToolNameKey = "gogaDesktopClaudeNativeToolName";
const claudeStockToolNames = new Set([
  "Read", "Glob", "Grep", "Bash", "Write", "Edit", "AskUserQuestion", "Skill", "WebSearch", "WebFetch",
]);
function normalizeClaudeToolName(wire: Record<string, unknown>): Record<string, unknown> {
  const meta = wire._meta && typeof wire._meta === "object" && !Array.isArray(wire._meta)
    ? { ...wire._meta } as Record<string, unknown> : undefined;
  const attested = typeof wire.name === "string" && claudeStockToolNames.has(wire.name) &&
    meta?.is_mcp_tool_call !== true && !(
      meta?.claudeCode && typeof meta.claudeCode === "object" && "mcpServer" in meta.claudeCode
    );
  if (!attested && (!meta || !Object.hasOwn(meta,claudeAcpToolNameKey))) return wire;
  const normalized = meta ?? {};
  delete normalized[claudeAcpToolNameKey];
  if (attested) normalized[claudeAcpToolNameKey] = wire.name;
  return { ...wire, _meta:normalized };
}


/** Walk parsed JSON, not a serialized frame: escaped values and keys can
 * otherwise evade literal matching. An unreadable permission is not consent.
 * Protocol IDs are never rewritten as if they were presentation text. */
function protectedToolData(value: unknown, secrets: readonly string[], redact: boolean, depth = 0): unknown {
  if (depth > 64) throw Error("Invalid ACP tool data");
  if (typeof value === "string")
    return redact ? maskAssistantSecrets(value, secrets) : hasAssistantSecret(value, secrets);
  if (Array.isArray(value))
    return redact
      ? value.map(item => protectedToolData(item, secrets, true, depth + 1))
      : value.some(item => protectedToolData(item, secrets, false, depth + 1));
  if (value === null || typeof value !== "object") return redact ? value : false;
  const entries = Object.entries(value);
  return redact
    ? Object.fromEntries(entries.filter(([name]) => !hasAssistantSecret(name, secrets))
        .map(([name, item]) => [name, protectedToolData(item, secrets, true, depth + 1)]))
    : entries.some(([name, item]) => hasAssistantSecret(name, secrets) ||
        protectedToolData(item, secrets, false, depth + 1));
}

/** The upstream SDK prints unknown extensions/invalid frames (with the entire
 * conversation) to stderr. Filter before dispatch instead of patching global
 * console or persisting diagnostics. Blocking native capabilities is explicit. */
export function privateAcpStream(
  input: Readable,
  output: Writable,
  abort: () => void,
  elicit?: (
    params: unknown,
    signal: AbortSignal,
  ) => Promise<AcpElicitationResult>,
  preserveClaudeMessageIds = false,
  protectedToolValues: readonly string[] = [],
): Stream {
  const pending = new Set<number>();
  const elicitations = new Set<number | string>();
  const activeForms = new Map<number | string, AbortController>();
  const requestId = (value: unknown): value is string | number =>
    (typeof value === "number" && Number.isSafeInteger(value)) ||
    (typeof value === "string" && value.length <= 100);
  const write = (f: unknown) =>
    new Promise<void>((resolve, reject) =>
      output.write(JSON.stringify(f) + "\n", (err) =>
        err ? reject(Error("ACP closed")) : resolve(),
      ),
    );
  const readable = new ReadableStream<AnyMessage>({
    start(controller) {
      const decoder = new StringDecoder("utf8");
      let partial = "",
        closed = false;
      const close = () => {
        if (!closed) {
          closed = true;
          for (const form of activeForms.values()) form.abort();
          activeForms.clear();
          controller.close();
        }
      };
      const bad = () => {
        close();
        abort();
      };
      const route = (line: string) => {
        if (!line.trim()) return;
        let f;
        try {
          f = JSON.parse(line);
        } catch {
          bad();
          return;
        }
        if (
          !f ||
          typeof f !== "object" ||
          Array.isArray(f) ||
          f.jsonrpc !== "2.0"
        ) {
          bad();
          return;
        }
        if (typeof f.method === "string") {
          if (f.id === undefined) {
            if (
              f.method === "$/cancel_request" &&
              requestId(f.params?.requestId)
            ) {
              activeForms.get(f.params.requestId)?.abort();
              return;
            }
            if (f.method === "session/update") {
              const checked = zSessionNotification.safeParse(f.params);
              if (checked.success) {
                const update = checked.data.update;
                if (protectedToolValues.length &&
                    (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
                  const raw: Record<string, unknown> = f.params.update;
                  try {
                    if (hasAssistantSecret(checked.data.sessionId, protectedToolValues) ||
                        [...toolFrameKeys].some(key => typeof raw[key] === "string" &&
                          hasAssistantSecret(raw[key], protectedToolValues))) return;
                    const projected = protectedToolData(raw, protectedToolValues, true) as Record<string, unknown>;
                    if (projected.toolCallId !== update.toolCallId || projected.sessionUpdate !== update.sessionUpdate ||
                        !zSessionNotification.safeParse({sessionId:checked.data.sessionId,update:projected}).success) return;
                    controller.enqueue({
                      jsonrpc: "2.0", method:"session/update",
                      params:{sessionId:checked.data.sessionId,update:preserveClaudeMessageIds
                        ? normalizeClaudeToolName(projected) : projected},
                    } as AnyMessage);
                  } catch { /* Never dispatch a partly sanitized tool frame. */ }
                  return;
                }
                if (preserveClaudeMessageIds && update.sessionUpdate === "agent_message_chunk") {
                  // The pinned adapter emits a stable messageId on every
                  // chunk; this installed SDK strips the new wire field.
                  // Carry a bounded local copy through its validated _meta.
                  const id: unknown = f.params.update.messageId;
                  const meta = { ...update._meta };
                  delete meta[claudeAcpMessageIdKey];
                  if (typeof id === "string" && claudeAcpMessageId.test(id))
                    meta[claudeAcpMessageIdKey] = id;
                  controller.enqueue({
                    ...f, params: { ...checked.data, update: { ...update, _meta: meta } },
                  });
                } else if (preserveClaudeMessageIds &&
                    (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
                  controller.enqueue({
                    ...f, params:{...f.params,update:normalizeClaudeToolName(f.params.update)},
                  });
                } else controller.enqueue(f);
              }
            }
            return; // Unknown optional session metadata never reaches SDK logging.
          }
          if (!requestId(f.id)) {
            bad();
            return;
          }
          if (elicitations.has(f.id)) return;
          if (
            f.method === "session/request_permission" &&
            zRequestPermissionRequest.safeParse(f.params).success
          ) {
            if (protectedToolValues.length) {
              let unsafe = true;
              try { unsafe = protectedToolData(f.params, protectedToolValues, false) === true; }
              catch { /* Fail closed when no exact preview can be shown. */ }
              if (unsafe) {
                void write({
                  jsonrpc: "2.0", id:f.id, result:{outcome:{outcome:"cancelled"}},
                }).catch(bad);
                return;
              }
            }
            controller.enqueue(preserveClaudeMessageIds ? {
              ...f, params:{...f.params,toolCall:normalizeClaudeToolName(f.params.toolCall)},
            } : f);
            return;
          }
          // The pinned SDK cannot dispatch this optional extension without
          // logging the raw frame. Keep it isolated from SDK requests.
          if (elicit && f.method === "elicitation/create") {
            const id: number | string = f.id;
            if (elicitations.size < 64) {
              elicitations.add(id);
              const form = new AbortController();
              activeForms.set(id, form);
              const params: unknown = f.params;
              void Promise.resolve()
                .then(() => {
                  if (!closed && !form.signal.aborted)
                    return elicit(params, form.signal);
                })
                .then(
                  (result) => {
                    if (!closed && result)
                      return write({ jsonrpc: "2.0", id, result });
                  },
                  () => {
                    if (!closed)
                      return write({
                        jsonrpc: "2.0",
                        id,
                        error: {
                          code: -32602,
                          message: "Question form unsupported",
                        },
                      });
                  },
                )
                .finally(() => {
                  activeForms.delete(id);
                })
                .catch(bad);
              return;
            }
          }
          void write({
            jsonrpc: "2.0",
            id: f.id,
            error: { code: -32601, message: "Capability unavailable" },
          }).catch(bad);
          return;
        }
        if (typeof f.id !== "number" || !pending.delete(f.id)) return;
        if ("error" in f) {
          controller.enqueue({
            jsonrpc: "2.0",
            id: f.id,
            error: { code: -32000, message: "Agent request failed" },
          });
          return;
        }
        if (!("result" in f)) {
          bad();
          return;
        }
        controller.enqueue(f);
      };
      input.on("data", (chunk: Buffer) => {
        if (closed) return;
        const lines = (partial + decoder.write(chunk)).split("\n");
        partial = lines.pop() ?? "";
        for (const l of lines) {
          if (closed) break;
          route(l);
        }
      });
      input.once("error", bad);
      input.once("end", () => {
        if (!closed && (partial + decoder.end()).trim()) bad();
        else close();
      });
    },
  });
  return {
    readable,
    writable: new WritableStream<AnyMessage>({
      async write(message) {
        if (
          "method" in message &&
          "id" in message &&
          typeof message.id === "number"
        )
          pending.add(message.id);
        await write(message);
      },
    }),
  };
}
