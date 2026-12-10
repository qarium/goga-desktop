import type { Stream, AnyMessage } from "@agentclientprotocol/sdk";
import {
  zSessionNotification,
  zRequestPermissionRequest,
} from "@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import type { Writable, Readable } from "node:stream";
import { AcpFrameBuffer, acpControlFrameBytes } from "./acp-frames";
import { AcpResultProjection } from "./acp-result-projection";
import type { AcpElicitationResult } from "./codex-elicitation";
import { nativePatchReviewBytes } from "./opencode-patch-limits";
import { assistantToolCallLimit } from "./work-budget";
import { claudeBackgroundEvent } from "./claude-background-tasks";
import { hasAssistantSecret, maskAssistantSecrets } from "./env-secret-values";

// Distinguish the ACP prompt's auth-required code from our generic privacy mask.
export const claudeAcpAuthMarker = "Claude authentication required";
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
  background?: (event:NonNullable<ReturnType<typeof claudeBackgroundEvent>>)=>void,
  privateJobRoot?:string,
  onSizeLimit = abort,
): Stream {
  // The pinned Claude ACP sends delta-only permission frames in its async-task
  // protocol: identity belongs to the earlier opening frame, the input to THIS
  // permission request. Never infer a tool from its label, command or contents.
  const openCalls=new Map<string,{name:string;kind:string;content?:unknown}>();
  const keyOf=(session:unknown,id:unknown)=>typeof session==="string" && claudeAcpMessageId.test(session) &&
    typeof id==="string" && claudeAcpMessageId.test(id) ? JSON.stringify([session,id]) : undefined;
  function remember(session:string,raw:Record<string,unknown>) {
    const key=keyOf(session,raw.toolCallId);
    if (!key) return;
    if (raw.status==="completed" || raw.status==="failed") {openCalls.delete(key);return;}
    if (raw.sessionUpdate==="tool_call") {
      openCalls.delete(key);
      const stamped=normalizeClaudeToolName(raw)._meta as Record<string,unknown>|undefined;
      const name=stamped?.[claudeAcpToolNameKey];
      if (typeof name!=="string" || typeof raw.kind!=="string" || raw.status!=="pending" ||
          openCalls.size>=assistantToolCallLimit) return;
      openCalls.set(key,{name,kind:raw.kind});
    }
    const call=openCalls.get(key);
    if (call && (call.name==="Edit" || call.name==="Write") && Array.isArray(raw.content) &&
        raw.content.length===1 && raw.content[0]?.type==="diff" && Buffer.byteLength(JSON.stringify(raw.content))<=nativePatchReviewBytes)
      call.content=raw.content;
  }
  function fillPermission(session:unknown,raw:Record<string,unknown>) {
    const key=keyOf(session,raw.toolCallId), saved=key && openCalls.get(key);
    if (!saved || raw.name!==undefined || (raw.kind!==undefined && raw.kind!==saved.kind) ||
        (raw.status!==undefined && raw.status!=="pending")) return raw;
    const content=raw.content===undefined?saved.content:raw.content;
    const diff=Array.isArray(content) && content.length===1 && content[0]?.type==="diff" ? content[0] : undefined;
    let input=raw.rawInput;
    // AIR sends file text only once, in the same tool call's input diff; its
    // permission delta intentionally omits these text keys. Restore only those
    // fields, never a different path, conflicting input or an arbitrary frame.
    if (diff && typeof input==="object" && input!==null && !Array.isArray(input)) {
      const args=input as Record<string,unknown>;
      if ((args.file_path??args.path)===diff.path && typeof diff.newText==="string") {
        if (saved.name==="Edit" && args.old_string===undefined && args.new_string===undefined &&
            (diff.oldText===null || typeof diff.oldText==="string"))
          input={...args,old_string:diff.oldText??"",new_string:diff.newText};
        if (saved.name==="Write" && ["content","file_text","file_content"].every(key=>!Object.hasOwn(args,key)))
          input={...args,content:diff.newText};
      }
    }
    return {...raw,name:saved.name,kind:saved.kind,status:"pending",rawInput:input,...(content!==undefined && {content})};
  }
  const pending = new Map<number, string>();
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
  let pullFrames: (() => void) | undefined;
  const readable = new ReadableStream<AnyMessage>({
    pull() {pullFrames?.();},
    start(controller) {
      const partial=new AcpFrameBuffer(acpControlFrameBytes);
      let projection:AcpResultProjection|undefined;
      let closed=false, remainder:Buffer|undefined, ended=false, handoff=false;
      const close = () => {
        if (!closed) {
          closed = true;
          partial.clear();
          projection=undefined;
          remainder=undefined;
          pullFrames=undefined;
          input.pause();
          for (const form of activeForms.values()) form.abort();
          activeForms.clear();
          controller.close();
        }
      };
      const bad = () => {
        if(closed) return;
        close();
        abort();
      };
      const tooLarge = () => {close();onSizeLimit();};
      const enqueue = (message:AnyMessage) => {
        controller.enqueue(message);
        // Let the SDK observe this receipt before handling a later failure
        // from the very same read(2). Closing the turn first loses the receipt.
        handoff=true;
        input.pause();
        queueMicrotask(()=>{handoff=false;pullFrames?.();});
      };
      const route = (bytes:Buffer, large=false) => {
        const line=bytes.toString("utf8");
        if (!line.trim()) {if(large) tooLarge(); return;}
        let f;
        try {
          f = JSON.parse(line);
        } catch {
          if(large) tooLarge(); else bad();
          return;
        }
        // Native Read has already delivered its original result to the
        // harness. Its ACP notification is a second, UI-only copy. Keep the
        // exact call, status, path, and input; never queue file bytes in Tools.
        // Only result/data notifications can use the larger wire envelope.
        // Requests and especially permissions are never projected or truncated.
        let isToolResult=false;
        if (preserveClaudeMessageIds && f?.jsonrpc==="2.0" && f.id===undefined &&
            f.method==="session/update" && f.params?.update) {
          const update=f.params.update;
          if ((update.sessionUpdate==="agent_message_chunk" || update.sessionUpdate==="user_message_chunk") &&
              update.content?.type==="image") return; // Desktop only consumes text from these notifications.
          const key=keyOf(f.params.sessionId,update.toolCallId);
          isToolResult=!!key && (update.sessionUpdate==="tool_call_update" || update.sessionUpdate==="tool_call") &&
            (update.status==="completed" || update.status==="failed" || (update.sessionUpdate==="tool_call_update" && update.status!=="pending" &&
            (Object.hasOwn(update,"rawOutput") || !!update._meta?.terminal_output || Array.isArray(update.content))));
          if (isToolResult && update.status==="completed" && key &&
              (openCalls.get(key)?.name==="Read" || (normalizeClaudeToolName(update)._meta as Record<string,unknown>|undefined)?.[claudeAcpToolNameKey]==="Read") &&
              (Object.hasOwn(update,"content") || Object.hasOwn(update,"rawOutput"))) {
            delete update.rawOutput;
            delete update.content;

          }
        }
        // Projection changes view-only data. Never use it for pending actions,
        // permissions, responses or any other control frame, regardless of key order.
        if (large && !isToolResult) {
          // Some providers include command output with a background receipt.
          // Consume the same exact validated lifecycle metadata, not that copy.
          const kind=f.params?.update?.sessionUpdate;
          if(background && (kind==="async_task_state_update" || kind==="async_task_progress")){
            const event=claudeBackgroundEvent(f.params,protectedToolValues,privateJobRoot);
            if(event)background(event);
            return;
          }
          tooLarge();return;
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
              if (background && typeof f.params?.update?.sessionUpdate === "string" &&
                  f.params.update.sessionUpdate.startsWith("async_task_")) {
                const event=claudeBackgroundEvent(f.params,protectedToolValues,privateJobRoot);
                if (event) background(event);
                return;
              }
              const checked = zSessionNotification.safeParse(f.params);
              if (checked.success) {
                const update = checked.data.update;
                if (preserveClaudeMessageIds && (update.sessionUpdate==="tool_call" || update.sessionUpdate==="tool_call_update"))
                  remember(checked.data.sessionId,f.params.update);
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
                    enqueue({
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
                  enqueue({
                    ...f, params: { ...checked.data, update: { ...update, _meta: meta } },
                  });
                } else if (preserveClaudeMessageIds &&
                    (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")) {
                  enqueue({
                    ...f, params:{...f.params,update:normalizeClaudeToolName(f.params.update)},
                  });
                } else enqueue(f);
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
            if (preserveClaudeMessageIds) f.params={...f.params,toolCall:fillPermission(f.params.sessionId,f.params.toolCall)};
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
            enqueue(preserveClaudeMessageIds ? {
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
        if (typeof f.id !== "number") return;
        const method = pending.get(f.id);
        if (!pending.delete(f.id)) return;
        if ("error" in f) {
          enqueue({
            jsonrpc: "2.0",
            id: f.id,
            error: { code: -32000, message: preserveClaudeMessageIds && method === "session/prompt" &&
              f.error?.code === -32000 ? claudeAcpAuthMarker : "Agent request failed" },
          });
          return;
        }
        if (!("result" in f)) {
          bad();
          return;
        }
        enqueue(f);
      };
      const finish = () => {
        if (ended && !remainder && !handoff && !closed) {
          if (projection) bad();
          else if (partial.bytes && partial.take().toString("utf8").trim()) bad();
          else close();
        }
      };
      const pump = (chunk?:Buffer) => {
        if (closed || handoff) return;
        let offset=0;
        while(chunk && offset<chunk.length && !closed && !handoff && (controller.desiredSize??0)>0) {
          const lf=chunk.indexOf(10,offset), end=lf<0?chunk.length:lf;
          const fragment=chunk.subarray(offset,end);
          try {
            if (!projection && lf>=0 && partial.bytes===0 && fragment.length<=acpControlFrameBytes) route(fragment);
            else {
              if (!projection && fragment.length>acpControlFrameBytes-partial.bytes) {
                if(!preserveClaudeMessageIds){tooLarge();return;}
                projection=new AcpResultProjection(protectedToolValues);
                projection.append(partial.take());
              }
              if(projection){
                projection.append(fragment);
                if(lf>=0){const summary=projection.finish();projection=undefined;route(summary,true);}
              }else{
                partial.append(fragment);
                if(lf>=0)route(partial.take());
              }
            }
          }catch{tooLarge();return;}
          offset=lf<0?end:end+1;
        }
        if(closed) return;
        remainder=chunk && offset<chunk.length ? chunk.subarray(offset):undefined;
        // Do not move an unbounded queue of parsed messages from the pipe
        // into the SDK when its consumer is slow. Keep at most one pipe chunk.
        if (handoff || (controller.desiredSize??0)<=0) input.pause();
        else if (!ended && input.isPaused()) input.resume();
        finish();
      };
      pullFrames=()=>pump(remainder);
      input.on("data",pump);
      input.once("error",bad);
      input.once("end",()=>{ended=true;finish();});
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
          pending.set(message.id, message.method);
        await write(message);
      },
    }),
  };
}
