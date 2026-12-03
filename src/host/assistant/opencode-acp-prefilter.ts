import type { Stream } from "@agentclientprotocol/sdk";
// The installed SDK is pinned to 0.11.0. Reuse its exact nested validators
// before forwarding a parsed frame: the SDK logs the entire rejected message
// on validation failure. Approximating these schemas would reopen that path.
import {
  zRequestPermissionRequest,
  zSessionNotification,
} from "@agentclientprotocol/sdk/dist/schema/zod.gen.js";

type Frame = Stream["writable"] extends WritableStream<infer T> ? T : never;
type Id = string | number | null;

const rpc = { jsonrpc: "2.0" as const };
const validId = (value: unknown): value is Id =>
  value === null ||
  (typeof value === "number" && Number.isSafeInteger(value)) ||
  (typeof value === "string" && value.length > 0 && value.length <= 256 &&
    !/[\x00-\x1f\x7f]/.test(value));

const payload = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;

function failure(id: Id, code: number, message: string): Frame {
  return { ...rpc, id, error: { code, message } };
}

/** Filter the pinned stock runtime's agent-to-client requests and updates.
 * No Desktop filesystem, terminal, extension, or unsupported notification is
 * passed through to an SDK handler that can log its original payload. */
export function prefilterOpenCodeAcpStream(stream: Stream): Stream {
  const writer = stream.writable.getWriter();
  const readable = stream.readable.pipeThrough(new TransformStream<Frame, Frame>({
    async transform(raw, controller) {
      const frame = payload(raw);
      if (frame?.jsonrpc !== rpc.jsonrpc) return;
      if (Object.hasOwn(frame, "method")) {
        const hasId = Object.hasOwn(frame, "id");
        if (!hasId) {
          if (frame.method !== "session/update") return;
          // This includes native usage_update, which SDK 0.11 lacks.
          const notice = zSessionNotification.safeParse(frame.params);
          if (notice.success)
            controller.enqueue({ ...rpc, method: "session/update", params: notice.data });
          return;
        }
        if (!validId(frame.id)) return;
        if (frame.method !== "session/request_permission") {
          await writer.write(failure(frame.id, -32601, "OpenCode ACP method unavailable")).catch(() => {});
          return;
        }
        const request = zRequestPermissionRequest.safeParse(frame.params);
        if (!request.success) {
          await writer.write(failure(frame.id, -32602, "Invalid OpenCode ACP permission request")).catch(() => {});
          return;
        }
        controller.enqueue({ ...rpc, id: frame.id, method: frame.method, params: request.data });
        return;
      }
      if (!validId(frame.id)) return;
      if (Object.hasOwn(frame, "error")) {
        const code = payload(frame.error)?.code;
        controller.enqueue(failure(frame.id,
          typeof code === "number" && Number.isSafeInteger(code) ? code : -32603,
          "OpenCode ACP request failed"));
      } else if (Object.hasOwn(frame, "result")) {
        controller.enqueue({ ...rpc, id: frame.id, result: frame.result });
      }
    },
  }));
  return {
    readable,
    writable: new WritableStream<Frame>({
      write: frame => writer.write(frame),
      close: () => writer.close(),
      abort: reason => writer.abort(reason),
    }),
  };
}
