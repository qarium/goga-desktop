import {
  ClientSideConnection,
  RequestError,
  type ContentBlock,
  type PromptResponse,
  type RequestPermissionRequest,
  type RequestPermissionResponse,
  type SessionNotification,
  type Stream,
} from "@agentclientprotocol/sdk";
import { zPromptResponse } from "@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import { posix } from "node:path";
import { prefilterOpenCodeAcpStream } from "./opencode-acp-prefilter";
import type { OpenCodeAcpStdioStream } from "./opencode-acp-stdio";
import { OpenCodeTurnError } from "./opencode-issue";

type Binding = {
  // This directory and any saved session ID come from the trusted runtime
  // boundary, not from a renderer, model, executable or MCP server.
  cwd: string;
  checkOwner(): Promise<void>;
  resumeSessionId?: string;
};
export type OpenCodeApprovalActivation = { activate(): void };
type ApprovalDecision = boolean | OpenCodeApprovalActivation;
type TurnCallbacks = {
  update?(notice: SessionNotification): void;
  approve?(
    request: RequestPermissionRequest,
    signal: AbortSignal,
  ): Promise<ApprovalDecision>;
};
type ActiveTurn = TurnCallbacks & {
  cancellation: AbortController;
  dispatched: boolean;
  stoppedByUser: boolean;
};

const cancelled = (): RequestPermissionResponse => ({
  outcome: { outcome: "cancelled" },
});
const validId = (id: string): boolean =>
  typeof id === "string" &&
  id.length > 0 &&
  id.length <= 256 &&
  !/[\x00-\x1f\x7f]/.test(id);

/**
 * ACP for one already-isolated native runtime and one host-owned workspace.
 * Does not launch a process or confer filesystem/network access. The owning
 * service must dispose the worker/grant when disconnecting or clearing a chat.
 */
export async function connectOpenCodeSession(
  stream: Stream & Partial<Pick<OpenCodeAcpStdioStream, "transportFailure">>,
  binding: Binding,
) {
  const { cwd, checkOwner, resumeSessionId } = binding;
  if (
    !posix.isAbsolute(cwd) ||
    posix.normalize(cwd) !== cwd ||
    cwd === "/" ||
    /[\x00-\x1f\x7f]/.test(cwd) ||
    (resumeSessionId !== undefined && !validId(resumeSessionId))
  ) {
    throw Error("Invalid OpenCode session binding");
  }

  let active: ActiveTurn | undefined;
  let sessionId = "";
  let unavailable = false;
  // ACP call IDs must not be accepted twice on the same connection, across
  // turns as well as while one permission card is visible.
  const permissions = new Set<string>();
  const channel = new ClientSideConnection(
    () => ({
      async sessionUpdate(notice) {
        if (
          notice.sessionId === sessionId &&
          !unavailable &&
          active?.dispatched &&
          !active.cancellation.signal.aborted
        )
          try {
            active.update?.(notice);
          } catch {
            /* never log a native payload */
          }
      },
      async requestPermission(request) {
        const turn = active;
        const callId = request.toolCall.toolCallId;
        if (
          !turn?.approve ||
          !turn.dispatched ||
          unavailable ||
          request.sessionId !== sessionId ||
          turn.cancellation.signal.aborted ||
          !validId(callId) ||
          permissions.has(callId) ||
          permissions.size >= 4096 ||
          request.options.length > 16
        )
          return cancelled();

        const once = request.options.filter(
          (option) => option.kind === "allow_once",
        );
        if (
          once.length !== 1 ||
          !validId(once[0].optionId) ||
          request.options.filter(
            (option) => option.optionId === once[0].optionId,
          ).length !== 1
        )
          return cancelled();
        permissions.add(callId);

        const signal = turn.cancellation.signal;
        let onAbort!: () => void;
        const abort = new Promise<boolean>((resolve) => {
          onAbort = () => resolve(false);
          signal.addEventListener("abort", onAbort, { once: true });
        });
        try {
          const approval = turn.approve;
          const approved = await Promise.race([
            (async () => {
              const decision = await approval(request, signal);
              if (!decision || signal.aborted) return false;
              await checkOwner();
              return decision;
            })(),
            abort,
          ]);
          if (approved && active === turn && !signal.aborted && !unavailable) {
            if (typeof approved === "object") approved.activate();
            return {
              outcome: { outcome: "selected", optionId: once[0].optionId },
            };
          }
        } catch {
          // A failed lookup or missing owner cannot grant a native action.
        } finally {
          signal.removeEventListener("abort", onAbort);
        }
        return cancelled();
      },
      async readTextFile() {
        throw RequestError.methodNotFound("fs/read_text_file");
      },
      async writeTextFile() {
        throw RequestError.methodNotFound("fs/write_text_file");
      },
      async createTerminal() {
        throw RequestError.methodNotFound("terminal/create");
      },
    }),
    prefilterOpenCodeAcpStream(stream),
  );
  const retire = () => {
    unavailable = true;
    active?.cancellation.abort();
  };
  channel.signal.addEventListener("abort", retire, { once: true });
  const pipeFailure = stream.transportFailure;
  // SDK 0.11 logs and consumes write failures. Closing only the outbound
  // pipe cannot settle its pending request if the child's stdout is still open.
  pipeFailure?.addEventListener("abort", retire, { once: true, signal: channel.signal });
  if (pipeFailure?.aborted) retire();
  const pipeLost = () => channel.signal.aborted || pipeFailure?.aborted === true;
  const transportError = () => new OpenCodeTurnError({
    kind: pipeFailure?.reason === "acpProtocol" ? "acpProtocol" : "acpTransport",
  });

  await checkOwner();
  const info = await channel.initialize({
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: "goga-desktop", version: "1" },
  });
  if (info.protocolVersion !== 1)
    throw Error("Unsupported OpenCode ACP version");
  await checkOwner();
  if (unavailable) throw Error("OpenCode session not available");
  if (resumeSessionId !== undefined) {
    if (info.agentCapabilities?.loadSession !== true)
      throw Error("OpenCode cannot restore the native session");
    await channel.loadSession({
      sessionId: resumeSessionId,
      cwd,
      mcpServers: [],
    });
    sessionId = resumeSessionId;
  } else {
    const created = await channel.newSession({ cwd, mcpServers: [] });
    if (!validId(created.sessionId)) throw Error("Invalid OpenCode session");
    sessionId = created.sessionId;
  }
  await checkOwner();
  if (unavailable) throw Error("OpenCode session not available");

  return {
    sessionId,
    async prompt(prompt: ContentBlock[], callbacks: TurnCallbacks = {}) {
      if (pipeLost()) throw transportError();
      if (unavailable || active)
        throw Error("OpenCode session not available");
      const turn: ActiveTurn = {
        ...callbacks,
        cancellation: new AbortController(),
        dispatched: false,
        stoppedByUser: false,
      };
      active = turn;
      const signal = turn.cancellation.signal;
      let onAbort!: () => void;
      const aborted = new Promise<PromptResponse>((resolve, reject) => {
        onAbort = () => {
          if (turn.stoppedByUser) resolve({ stopReason: "cancelled" });
          else reject(transportError());
        };
        signal.addEventListener("abort", onAbort, { once: true });
      });
      try {
        const result = await Promise.race([
          (async () => {
            await checkOwner();
            if (unavailable) throw Error("OpenCode session not available");
            turn.dispatched = true;
            try {
              return await channel.prompt({ sessionId, prompt });
            } catch {
              if (pipeLost()) throw transportError();
              // The prefilter strips arbitrary RPC messages and data. Keep
              // only the fixed category, not even the agent's numeric code.
              throw new OpenCodeTurnError({ kind: "acpRequest" });
            }
          })(),
          aborted,
        ]);
        if (!zPromptResponse.safeParse(result).success)
          throw new OpenCodeTurnError({ kind: "acpProtocol" });
        if (result.stopReason !== "end_turn") retire();
        return result;
      } catch (error) {
        if (turn.dispatched) retire();
        throw error;
      } finally {
        signal.removeEventListener("abort", onAbort);
        turn.cancellation.abort();
        if (active === turn) active = undefined;
      }
    },
    async cancel() {
      if (!active || unavailable) return;
      const turn = active;
      turn.stoppedByUser = true;
      retire();
      if (turn.dispatched) void channel.cancel({ sessionId }).catch(() => {});
    },
  };
}
