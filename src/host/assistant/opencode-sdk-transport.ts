import type { OpenCodeBundledSkill } from "./opencode-bundled-skills.mjs";
import type { ContentBlock, PromptResponse, RequestPermissionRequest, SessionNotification } from "@agentclientprotocol/sdk";
import { zPromptResponse, zRequestPermissionRequest, zSessionNotification } from "@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { isAssistantSkillId, isAssistantWorkspaceToolArgument, type AssistantQuestionSpec } from "../../shared/assistant";
import type { OpenCodeReviewDecision } from "./opencode-native-replies";
import { OpenCodeTurnError } from "./opencode-issue";
import type { OpenCodeProjectShell } from "./opencode-runtime";
import { parseAssistantQuestion } from "./question-input";

const maxBody = 2 * 1024 * 1024;
const maxFrame = 6 * 1024 * 1024; // JSON escaping is bounded before parse, body again after.
const maxResponse = 12 * 1024 * 1024;
const maxRequests = 1024;
const maxActiveRequests = 6;
const maxActivityCalls = 100;
/** Keep these prompt limits aligned with the sealed worker. Stock mode alone
 * accepts 16 explicit context items, the attached error, and the user question. */
function validPromptParts(content: ContentBlock[], direct: boolean) {
  if (!Array.isArray(content) || !content.length || content.length > (direct ? 18 : 2)) return false;
  let bytes = 2 * (content.length - 1); // The SDK joins text blocks with two line breaks.
  for (const block of content) {
    if (block?.type !== "text" || typeof block.text !== "string") return false;
    const size = Buffer.byteLength(block.text);
    if (size > 120_000) return false;
    bytes += size;
  }
  return bytes <= (direct ? 240_000 : 120_000);
}
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/);
const skillActivity = z.strictObject({
  type: z.literal("skillActivity"), sessionId: id, callId: id,
  skillId: z.string().refine(isAssistantSkillId),
  state: z.enum(["running", "completed", "failed"]),
});
const workspaceActivity = z.strictObject({
  type: z.literal("workspaceActivity"), sessionId: id, callId: id,
  name: z.enum(["read", "glob", "grep"]),
  state: z.enum(["running", "completed", "failed"]),
  argument: z.string().max(512).optional(),
}).refine(({ state, argument }) => argument === undefined || state === "running");
const fetchRequest = z.strictObject({
  type: z.literal("fetch"), id, url: z.string().max(4096), method: z.enum(["GET", "POST", "DELETE"]),
  contentType: z.string().regex(/^[\x20-\x7e]{1,128}$/).optional(),
  body: z.string().refine(body => Buffer.byteLength(body) <= maxBody).optional(),
});
const inbound = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready"), sessionId: id }),
  z.strictObject({ type: z.literal("failed") }),
  z.strictObject({ type: z.literal("complete"), stopReason: zPromptResponse.shape.stopReason }),
  z.strictObject({ type: z.literal("parkedQuestion"), sessionId: id,
    question: z.strictObject({
      formId: z.string().regex(/^frm_[A-Za-z0-9_.:-]{1,252}$/), toolCallId: id, spec: z.unknown(),
    }),
  }),
  z.strictObject({ type: z.literal("update"), notice: zSessionNotification }),
  z.strictObject({ type: z.literal("textSnapshot"), sessionId: id,
    text: z.string().refine(text => Buffer.byteLength(text) <= 120_000) }),
  z.strictObject({ type: z.literal("workspaceRead"), sessionId: id }),
  workspaceActivity,
  skillActivity,
  z.strictObject({ type: z.literal("permission"), id, request: zRequestPermissionRequest }),
  z.strictObject({ type: z.literal("checkpointed") }),
  z.strictObject({ type: z.literal("fetchCancel"), id }),
  fetchRequest,
]);
const wireIssue = (kind: "acpTransport" | "acpProtocol" | "worker" | "checkpoint" | "relay") =>
  new OpenCodeTurnError({ kind });
export type OpenCodeSdkStart = {
  type: "start";
  model: string;
  resumeSessionId?: string;
  /** Native worker uses its launch cwd and executes the original stock tool. */
  direct?: true;
  /** Private start frame only; never passed to the worker process environment or model. */
  projectShell?: OpenCodeProjectShell;
  /** Main-owned private startup data; the environment is only for stock Shell. */
  demo?: Readonly<{ env: Readonly<Record<string, string>>; instructions: string }>;
  selectedFile?: string;
  workspaceTools?: true;
  questions?: true;
  applicationDiagnostics?: true;
  plan?: true;
  /** Trusted launcher keeps the stock shell but denies user-file writes. */
  planShell?: true;
  auto?: true;
  skills?: readonly OpenCodeBundledSkill[];
  pipelineInfo?: true;
  contextWindowTokens?: number;
  shell: boolean;
  exa: boolean;
  web: boolean;
};
export type OpenCodeSdkQuestion = { formId: string; toolCallId: string; spec: AssistantQuestionSpec };

export type OpenCodeSdkPromptResponse = PromptResponse & { question?: OpenCodeSdkQuestion };
export type OpenCodeSdkFetch = z.infer<typeof fetchRequest>;
export type OpenCodeSkillActivity = Pick<z.infer<typeof skillActivity>, "callId" | "skillId" | "state">;
export type OpenCodeWorkspaceActivity = Pick<z.infer<typeof workspaceActivity>, "callId" | "name" | "state" | "argument">;
type Callbacks = {
  update?(notice: SessionNotification): void;
  textSnapshot?(sessionId: string, text: string): void;
  workspaceRead?(): void;
  workspaceActivity?(activity: OpenCodeWorkspaceActivity): void;
  skillActivity?(activity: OpenCodeSkillActivity): void;
  approve?(request: RequestPermissionRequest, signal: AbortSignal): Promise<OpenCodeReviewDecision>;
};
const deferred = <T>() => {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((ok, fail) => { resolve = ok; reject = fail; });
  void promise.catch(() => {});
  return { promise, resolve, reject };
};
type Turn = {
  readonly callbacks?: Callbacks;
  readonly output: ReturnType<typeof deferred<OpenCodeSdkPromptResponse>>;
  readonly abort: AbortController;
  readonly approvalIds: Set<string>;
  readonly permissions: Set<string>;
  readonly workspaceCalls: Map<string, Pick<OpenCodeWorkspaceActivity, "name" | "state">>;
  readonly skillCalls: Map<string, Omit<OpenCodeSkillActivity, "callId">>;
  cancelled: boolean;
  userDeclined: boolean;
};

/** stdio is a private transport, not authorization. Strictly validate frames;
 * all inference/egress still passes through an independent Main-owned gate. */
export async function connectOpenCodeSdkWorker(
  io: { stdin: Writable; stdout: Readable },
  start: OpenCodeSdkStart,
  options: {
    signal: AbortSignal;
    fetch(request: OpenCodeSdkFetch, signal: AbortSignal): Promise<Response>;
    revalidate?(signal: AbortSignal): Promise<void>;
  },
) {
  const { signal } = options;
  signal.throwIfAborted();
  const installedSkills = new Set(
    start.direct && !start.applicationDiagnostics ? start.skills?.map(skill => skill.id) : [],
  );
  const startup = deferred<string>();
  let sessionId: string | undefined;
  let current: Turn | undefined;
  let capturing: ReturnType<typeof deferred<void>> | undefined;
  let ended: Error | undefined;
  let promptUsed = false;
  let closeReady = false;
  let totalFrames = 0, totalBytes = 0;
  let pendingBytes = 0;
  const activeRequests = new Map<string, AbortController>();
  const requestIds = new Set<string>();
  const startupTimer = setTimeout(() => fail(wireIssue("acpTransport")), 15_000).unref();
  const gone = () => fail(wireIssue("acpTransport"));

  function fail(error: Error) {
    if (ended) return;
    ended = error;
    clearTimeout(startupTimer);
    signal.removeEventListener("abort", gone);
    current?.abort.abort();
    current?.output.reject(error);
    startup.reject(error);
    capturing?.reject(error);
    for (const request of activeRequests.values()) request.abort();
  }
  async function send(frame: object) {
    if (ended) throw ended;
    let line: string;
    try { line = JSON.stringify(frame) + "\n"; }
    catch { throw wireIssue("acpProtocol"); }
    const bytes = Buffer.byteLength(line);
    if (bytes > maxFrame || pendingBytes + bytes > 2 * maxFrame) throw wireIssue("acpProtocol");
    pendingBytes += bytes;
    try {
      await new Promise<void>((resolve, reject) => {
        io.stdin.write(line, error => {
          if (error) { gone(); reject(wireIssue("acpTransport")); }
          else resolve();
        });
      });
    } finally { pendingBytes -= bytes; }
  }
  function usable(turn: Turn) {
    return !ended && current === turn && !turn.cancelled && !turn.abort.signal.aborted;
  }
  async function permission(
    item: Extract<z.infer<typeof inbound>, {type:"permission"}>,
  ) {
    const turn = current;
    const tool = item.request.toolCall.toolCallId;
    if (!turn || !usable(turn) || !turn.callbacks?.approve ||
        item.request.sessionId !== sessionId || turn.approvalIds.has(item.id) ||
        turn.permissions.has(tool) || turn.permissions.size >= 256) {
      await send({ type:"decision", id:item.id, allow:false });
      return;
    }
    turn.approvalIds.add(item.id);
    turn.permissions.add(tool);
    let allow = false;
    let unavailable = false;
    try {
      const approval = await turn.callbacks.approve(item.request, turn.abort.signal);
      if (!usable(turn)) return;
      await options.revalidate?.(turn.abort.signal);
      if (!usable(turn)) return;
      if (approval) { approval.activate(); allow = true; }
      else if (approval === false) {
        // Denying one write-protected probe does not reject the whole
        // investigation, or its eventual independent repair-plan question.
        if (!(start.direct && start.plan && start.planShell && start.shell &&
            item.request.toolCall.kind === "execute")) turn.userDeclined = true;
      }
      else unavailable = true;
    } catch { /* A failed owner check cannot grant a tool or continue via feedback. */ }
    if (usable(turn)) await send({
      type:"decision", id:item.id, allow,
      ...(unavailable && { reason:"unavailable" }),
    });
  }
  async function fetchOne(request: OpenCodeSdkFetch) {
    const { id } = request;
    if (!sessionId || !current || !usable(current) || activeRequests.size >= maxActiveRequests ||
        requestIds.size >= maxRequests || requestIds.has(id)) {
      await send({ type:"fetchError", id });
      return;
    }
    requestIds.add(id);
    const own = new AbortController();
    activeRequests.set(id, own);
    const active = AbortSignal.any([current.abort.signal, own.signal, signal]);
    try {
      const response = await options.fetch(request, active);
      active.throwIfAborted();
      const media = response.headers.get("content-type") ?? "";
      const contentType = /^[\x20-\x7e]{1,128}$/.test(media) ? media : undefined;
      await send({ type: "fetchHead", id, status: response.status, ...(contentType && { contentType }) });
      if (response.body) {
        const reader = response.body.getReader();
        const abort = () => { void reader.cancel().catch(() => {}); };
        active.addEventListener("abort", abort, { once:true });
        let seen = 0;
        try {
          for (;;) {
            active.throwIfAborted();
            const chunk = await reader.read();
            if (chunk.done) break;
            seen += chunk.value.byteLength;
            if (seen > maxResponse) throw wireIssue("relay");
            for (let offset = 0; offset < chunk.value.byteLength; offset += 64 * 1024) {
              active.throwIfAborted();
              await send({ type:"fetchChunk", id, base64:Buffer.from(chunk.value.subarray(offset, offset + 64 * 1024)).toString("base64") });
            }
          }
        } finally {
          active.removeEventListener("abort", abort);
          await reader.cancel().catch(() => {});
          reader.releaseLock();
        }
      }
      active.throwIfAborted();
      await send({ type:"fetchEnd", id });
    } catch {
      if (!active.aborted && !ended) await send({ type:"fetchError", id });
    } finally {
      activeRequests.delete(id);
    }
  }

  function frame(bytes: Uint8Array) {
    if (++totalFrames > 32_768 || (totalBytes += bytes.byteLength) > 128 * 1024 * 1024)
      throw wireIssue("acpProtocol");
    let item: z.infer<typeof inbound>;
    try {
      item = inbound.parse(JSON.parse(new TextDecoder("utf-8", { fatal:true }).decode(bytes)));
    } catch { throw wireIssue("acpProtocol"); }
    switch (item.type) {
      case "ready":
        if (sessionId || (start.resumeSessionId !== undefined && start.resumeSessionId !== item.sessionId))
          throw wireIssue("acpProtocol");
        sessionId = item.sessionId;
        clearTimeout(startupTimer);
        startup.resolve(sessionId);
        break;
      case "failed":
        // The SDK worker sends this frame without a cause. A refusal is a
        // separate, explicit "complete" outcome; don't invent one here.
        throw wireIssue(capturing ? "checkpoint" : "worker");
      case "parkedQuestion": {
        const turn = current;
        if (!turn || !sessionId || start.questions !== true || item.sessionId !== sessionId || turn.userDeclined)
          throw wireIssue("acpProtocol");
        let spec: AssistantQuestionSpec;
        try { spec = parseAssistantQuestion(item.question.spec); }
        catch { throw wireIssue("acpProtocol"); }
        current = undefined;
        turn.abort.abort();
        turn.output.resolve(turn.cancelled ? { stopReason:"cancelled" } :
          { stopReason:"end_turn", question:{ ...item.question, spec } });
        break;
      }
      case "complete": {
        const turn = current;
        if (!turn) throw wireIssue("acpProtocol");
        current = undefined;
        turn.abort.abort();
        if (!turn.cancelled && item.stopReason === "refusal" && turn.userDeclined)
          turn.output.reject(new OpenCodeTurnError({ kind:"approvalDeclined" }));
        else turn.output.resolve({ stopReason: turn.cancelled ? "cancelled" : item.stopReason });
        break;
      }
      case "update":
        if (current && usable(current) && item.notice.sessionId === sessionId)
          current.callbacks?.update?.(item.notice);
        break;
      case "textSnapshot":
        if (current && usable(current) && item.sessionId === sessionId)
          current.callbacks?.textSnapshot?.(item.sessionId, item.text);
        break;
      case "workspaceRead":
        if (current && usable(current) && item.sessionId === sessionId)
          current.callbacks?.workspaceRead?.();
        break;
      case "workspaceActivity": {
        const turn = current;
        const { callId, name, state, argument } = item;
        if (!turn || !usable(turn) || item.sessionId !== sessionId || !start.direct || start.applicationDiagnostics) break;
        const known = turn.workspaceCalls.get(callId);
        if (state === "running") {
          if (known || turn.workspaceCalls.size >= maxActivityCalls) break;
          turn.workspaceCalls.set(callId, { name, state });
        } else {
          if (known?.name !== name || known.state !== "running") break;
          known.state = state;
        }
        // Only the start may carry one bounded argument. Tool output is never a UI receipt.
        turn.callbacks?.workspaceActivity?.({ callId, name, state,
          ...(isAssistantWorkspaceToolArgument(name, argument) && { argument }) });
        break;
      }
      case "skillActivity": {
        const turn = current;
        const { callId, skillId, state } = item;
        // Display is not authorization. Do not let duplicate or stale
        // metadata create a history row or disrupt the underlying turn.
        if (!turn || !usable(turn) || item.sessionId !== sessionId || !installedSkills.has(skillId)) break;
        const known = turn.skillCalls.get(callId);
        if (state === "running") {
          if (known || turn.skillCalls.size >= maxActivityCalls) break;
          turn.skillCalls.set(callId, { skillId, state });
        } else {
          if (known?.skillId !== skillId || known.state !== "running") break;
          known.state = state;
        }
        turn.callbacks?.skillActivity?.({ callId, skillId, state });
        break;
      }
      case "permission": void permission(item).catch(gone); break;
      case "fetch": void fetchOne(item).catch(gone); break;
      case "fetchCancel": activeRequests.get(item.id)?.abort(); break;
      case "checkpointed":
        if (!capturing || closeReady || current) throw wireIssue("acpProtocol");
        closeReady = true;
        capturing.resolve();
        break;
    }
  }
  io.stdin.on("error", gone);
  signal.addEventListener("abort", gone, { once:true });
  void (async () => {
    let parts: Buffer[] = [], size = 0;
    try {
      for await (const data of io.stdout) {
        if (ended) return;
        if (!Buffer.isBuffer(data)) throw wireIssue("acpProtocol");
        let from = 0;
        while (from < data.length) {
          const end = data.indexOf(10, from), to = end < 0 ? data.length : end;
          size += to - from;
          if (size > maxFrame || parts.length >= 8192) throw wireIssue("acpProtocol");
          parts.push(data.subarray(from, to));
          from = to + 1;
          if (end >= 0) {
            frame(Buffer.concat(parts, size));
            parts = []; size = 0;
          }
        }
      }
      if (!closeReady) fail(wireIssue(size ? "acpProtocol" : "acpTransport"));
    } catch (error) {
      fail(error instanceof OpenCodeTurnError ? error : wireIssue("acpTransport"));
    }
  })();
  try {
    await send(start);
    const bound = await startup.promise;
    return {
      sessionId: bound,
      async prompt(content: ContentBlock[], callbacks?: Callbacks) {
        if (ended || promptUsed || capturing || !validPromptParts(content, start.direct === true))
          throw ended ?? wireIssue("acpProtocol");
        promptUsed = true;
        const turn: Turn = {
          callbacks, output: deferred<OpenCodeSdkPromptResponse>(), abort: new AbortController(),
          approvalIds: new Set<string>(), permissions: new Set<string>(),
          workspaceCalls: new Map(), skillCalls: new Map(), cancelled:false, userDeclined:false,
        };
        current = turn;
        try {
          await send({ type:"prompt", content });
          return await turn.output.promise;
        } finally { turn.abort.abort(); }
      },
      async cancel() {
        if (!current || current.cancelled || ended) return;
        current.cancelled = true;
        current.abort.abort();
        await send({ type:"cancel" });
      },
      async checkpoint() {
        if (current || capturing || !promptUsed || ended) throw wireIssue("checkpoint");
        capturing = deferred<void>();
        await send({ type:"checkpoint" });
        const timeout = setTimeout(() => fail(wireIssue("checkpoint")), 15_000).unref();
        try { await capturing.promise; }
        finally { clearTimeout(timeout); }
      },
    };
  } catch (error) { gone(); throw error; }
}
