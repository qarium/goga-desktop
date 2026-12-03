import { createServer } from "node:http";
import { randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import { assistantToolCallLimit } from "./work-budget";
import { AssistantPipelineCreateError, pipelineCreateErrorResult } from "./pipeline-create-error";
import { createProjectPipelineToolName } from "./workspace-create-pipeline";
import { invalidWorkspaceRead, workspaceReadErrorResult } from "./workspace-reader";

const toolLimitNotice =
  "Desktop's tool-call limit for this reply has been reached. Stop calling tools and finish the reply using the information already available. State any limitations; do not claim work that was not verified.";
export interface ToolInvocation {
  /** Main-process policy hint, not exposed in the MCP catalog or set by the model. */
  checkedPipelineReview?: true;
  pipelineRepairViaBash?: true;
  pipelineRecheckCommand?: string;
  localRepairRecheck?: { path: string; check: "shell-syntax" };
  deferredInteractions?: true;
  claudeWorkspaceBash?: true;
  claudeLiveActions?: true;
  list: { name: string; description: string; inputSchema: object }[];
  call(
    name: string,
    args: unknown,
    requestSignal?: AbortSignal,
    onReceipt?: (receipt: string) => void,
    whenResponseSettles?: (listener: () => void) => void,
  ): Promise<unknown>;
}
export async function createToolServer(
  tools: ToolInvocation,
  signal: AbortSignal,
) {
  let ready!: () => void;
  const catalog = new Promise<void>((r) => (ready = r));
  const token = randomBytes(32).toString("hex");
  let port = 0,
    count = 0,
    initialized = false;
  const requests = new Map<string | number, AbortController>();
  const requestId = (value: unknown): value is string | number =>
    (typeof value === "string" && value.length <= 100) ||
    (typeof value === "number" && Number.isSafeInteger(value));
  const server = createServer(async (req, res) => {
    const send = (status: number, p?: unknown) => {
      if (res.destroyed) return;
      res.writeHead(status, {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
      });
      res.end(p === undefined ? undefined : JSON.stringify(p));
    };
    if (
      signal.aborted ||
      req.headers.origin !== undefined ||
      req.headers.host !== "127.0.0.1:" + port ||
      req.headers.authorization !== "Bearer " + token ||
      req.url !== "/tools"
    )
      return send(403);
    if (req.method !== "POST") return send(405);
    try {
      const chunks: Buffer[] = [];
      let n = 0;
      for await (const chunk of req) {
        n += chunk.length;
        if (n > 96000) return send(413);
        chunks.push(chunk);
      }
      const f = JSON.parse(Buffer.concat(chunks).toString("utf8"));
      if (!f || f.jsonrpc !== "2.0" || typeof f.method !== "string")
        return send(400);
      if (f.id === undefined) {
        // Some MCP clients send cancellation on a new HTTP request without
        // disconnecting the original tool call.
        if (
          initialized &&
          f.method === "notifications/cancelled" &&
          requestId(f.params?.requestId)
        )
          requests.get(f.params.requestId)?.abort();
        return send(202);
      }
      if (!requestId(f.id)) return send(400);
      let result: unknown;
      if (f.method === "initialize") {
        initialized = true;
        result = {
          protocolVersion: ["2025-03-26", "2025-06-18", "2025-11-25"].includes(
            f.params?.protocolVersion,
          )
            ? f.params.protocolVersion
            : "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "goga-desktop", version: "1" },
        };
      } else if (!initialized) return send(400);
      else if (f.method === "tools/list") {
        result = { tools: tools.list };
        // A server-side catalogue is not evidence that the adapter received
        // the HTTP response. Unblock dispatch only after that response ends.
        res.once("finish", ready);
      } else if (f.method === "ping") result = {};
      else if (
        f.method === "tools/call" &&
        tools.list.some((t) => t.name === f.params?.name)
      ) {
        const args = f.params.arguments;
        const pipeline = f.params.name === createProjectPipelineToolName;
        const workspaceRead = f.params.name === "workspace_read";
        if (
          args !== undefined &&
          (!args || typeof args !== "object" || Array.isArray(args))
        )
          return send(200, {
            jsonrpc: "2.0",
            id: f.id,
            ...(pipeline
              ? { result: pipelineCreateErrorResult(new AssistantPipelineCreateError("invalid_input")) }
              : workspaceRead ? { result: workspaceReadErrorResult(invalidWorkspaceRead()) }
              : { error: { code: -32602, message: "Invalid tool arguments" } }),
          });
        if (requests.has(f.id)) return send(409);
        if (signal.aborted) return send(403);
        if (res.destroyed) return;
        if (count >= assistantToolCallLimit)
          return send(200, {
            jsonrpc: "2.0",
            id: f.id,
            result: {
              isError: true,
              content: [{ type: "text", text: toolLimitNotice }],
            },
          });
        count++;
        const request = new AbortController();
        requests.set(f.id, request);
        const disconnect = () => request.abort();
        let responseSettled = false;
        const responseListeners: (() => void)[] = [];
        const settleResponse = () => {
          if (responseSettled) return;
          responseSettled = true;
          for (const listener of responseListeners.splice(0)) listener();
        };
        res.once("finish", settleResponse);
        res.once("close", settleResponse);
        res.once("close", disconnect);
        if (res.destroyed) disconnect();
        try {
          const output = await tools.call(f.params.name, args === undefined ? {} : args, request.signal, undefined, (listener) => {
            if (responseSettled || res.destroyed) listener();
            else responseListeners.push(listener);
          });
          const webFailure = (f.params.name === "web_search" || f.params.name === "web_fetch") &&
            output !== null && typeof output === "object" && "error" in output;
          result = {
            ...(webFailure && { isError: true }),
            content: [{ type: "text", text: JSON.stringify(output) }],
          };
        } catch (error) {
          result = pipeline
            ? pipelineCreateErrorResult(
                error instanceof AssistantPipelineCreateError
                  ? error
                  : new AssistantPipelineCreateError("unavailable"),
              )
            : f.params.name === "propose_action" && error instanceof AssistantPipelineCreateError
              ? pipelineCreateErrorResult(error)
            : workspaceRead ? workspaceReadErrorResult(error)
            : {
                isError: true,
                content: [
                  {
                    type: "text",
                    text: "Operation not authorized, changed, cancelled, or unavailable. Do not claim success.",
                  },
                ],
              };
        } finally {
          requests.delete(f.id);
          res.removeListener("close", disconnect);
        }
      } else
        return send(200, {
          jsonrpc: "2.0",
          id: f.id,
          error: { code: -32601, message: "Unsupported operation" },
        });
      return send(200, { jsonrpc: "2.0", id: f.id, result });
    } catch {
      return send(400);
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  port = (server.address() as AddressInfo).port;
  const close = async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return {
    port,
    waitForCatalog: async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          catalog,
          new Promise<void>((_, j) => {
            timer = setTimeout(
              () => j(new Error("Tool catalog unavailable")),
              12000,
            );
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    },
    mcp: {
      type: "http" as const,
      name: "goga_desktop",
      url: "http://127.0.0.1:" + port + "/tools",
      headers: [{ name: "Authorization", value: "Bearer " + token }],
    },
    close,
  };
}
