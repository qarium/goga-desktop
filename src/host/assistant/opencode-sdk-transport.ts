import { assistantTraceEnabled, traceAssistantEvent } from "./assistant-debug-trace";
import { opencodeWorkerReasons, opencodeWorkerStages, opencodeWorkerTools } from "./assistant-debug-opencode-vocabulary";
import { nativeImageRequestLimit } from "./native-read-image-format";
import type { OpenCodeBundledSkill } from "./opencode-bundled-skills.mjs";
import type { ContentBlock, PromptResponse, RequestPermissionRequest, SessionNotification } from "@agentclientprotocol/sdk";
import { zPromptResponse, zRequestPermissionRequest, zSessionNotification } from "@agentclientprotocol/sdk/dist/schema/zod.gen.js";
import type { Readable, Writable } from "node:stream";
import { z } from "zod";
import { isAssistantSkillId, isAssistantWorkspaceToolArgument, type AssistantQuestionSpec } from "../../shared/assistant";
import type { NativeBackgroundTask } from "./native-background-tasks";
import type { OpenCodeReviewDecision } from "./opencode-native-replies";
import { OpenCodeTurnError } from "./opencode-issue";
import type { OpenCodeProjectShell } from "./opencode-runtime";
import { parseAssistantQuestion } from "./question-input";

const maxBody = 2 * 1024 * 1024;
const maxFrame = 6 * 1024 * 1024; // JSON escaping is bounded before parse, body again after.
const maxResponse = 12 * 1024 * 1024;
const responsesModelURL = "https://model.goga.invalid/v1/responses";
const chatModelURL = "https://model.goga.invalid/v1/chat/completions";
const isModelPost = (f: {method:string;url:string}) =>
  f.method === "POST" && (f.url === responsesModelURL || f.url === chatModelURL);
const maxRequests = 1024;
const maxActiveRequests = 6;
const maxActivityCalls = 100;
/** Keep these prompt limits aligned with the sealed worker. Stock mode alone
 * accepts 16 explicit context items, the attached error, and the user question.
 * The optional bounded public screen header does not consume an evidence slot. */
function validPromptParts(content: ContentBlock[], direct: boolean) {
  if (!Array.isArray(content) || !content.length) return false;
  const first = content[0];
  const screenBytes = content.length > 1 && first?.type === "text" && typeof first.text === "string" &&
    first.text.startsWith("Current Desktop screen (background only; not a task or permission): ") &&
    Buffer.byteLength(first.text) <= 512 ? Buffer.byteLength(first.text) + 2 : 0;
  if (content.length > (direct ? 18 : 2) + Number(!!screenBytes)) return false;
  let bytes = 2 * (content.length - 1); // The SDK joins text blocks with two line breaks.
  for (const block of content) {
    if (block?.type !== "text" || typeof block.text !== "string") return false;
    const size = Buffer.byteLength(block.text);
    if (size > 120_000) return false;
    bytes += size;
  }
  return bytes - screenBytes <= (direct ? 240_000 : 120_000);
}
const id = z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/);
const observation = z.strictObject({
  type:z.literal("traceObservation"), sessionId:id, stage:z.enum(opencodeWorkerStages), callId:id,
  messageId:id.optional(), jobId:id.optional(), tool:z.enum(opencodeWorkerTools).optional(),
  reason:z.enum(opencodeWorkerReasons).optional(), exitCode:z.number().int().min(0).max(255).optional(),
  timeoutMs:z.number().int().nonnegative().optional(),background:z.boolean().optional(),
});
const observationEvents = {
  requested:"opencode.tool.requested", native_result:"opencode.tool.native_result",
  history_reconcile:"opencode.history.reconcile", background_observed:"opencode.background.observed",
} as const;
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
const externalSkillInvocation=z.strictObject({stock:z.literal("inspect"),name:z.literal("skill"),
  args:z.strictObject({id:z.string().refine(isAssistantSkillId)})});
const fetchRequest = z.strictObject({
  type: z.literal("fetch"), id, url: z.string().max(4096), method: z.enum(["GET", "POST", "DELETE"]),
  contentType: z.string().regex(/^[\x20-\x7e]{1,128}$/).optional(),
  body: z.string().optional(),
}).refine(f => f.body === undefined || Buffer.byteLength(f.body) <= (isModelPost(f) ? nativeImageRequestLimit : maxBody));
const executionOutcome = z.enum(["succeeded","failed","interrupted"]);
const inbound = z.discriminatedUnion("type", [
  z.strictObject({ type: z.literal("ready"), sessionId: id }),
  z.strictObject({ type: z.literal("failed") }),
  z.strictObject({ type: z.literal("executionOutcome"), sessionId:id, outcome:executionOutcome }),
  z.strictObject({ type: z.literal("reconcileTools"), sessionId:id }),
  z.strictObject({ type:z.literal("steered"), sessionId:id, id, status:z.enum(["admitted","accepted","idle","unknown"]) }),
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
  z.strictObject({type:z.literal("backgroundStarted"),sessionId:id,id:id.regex(/^sh_[A-Za-z0-9]{8,128}$/),toolCallId:id}),
  z.strictObject({type:z.literal("backgroundResult"),sessionId:id,id,state:z.enum(["completed","failed","unknown","cancelled"]),exitCode:z.number().int().min(0).max(255).optional(),
    output:z.string().refine(value=>Buffer.byteLength(value)<=2048).optional(),truncated:z.literal(true).optional()}),
  z.strictObject({type:z.literal("backgroundStop"),sessionId:id,id,stopped:z.boolean()}),
  z.strictObject({ type: z.literal("checkpointed"), background:z.literal(true).optional() }),
  z.strictObject({ type: z.literal("fetchCancel"), id }),
  fetchRequest,
]);
const wireIssue = (kind: "acpTransport" | "acpProtocol" | "worker" | "checkpoint" | "relay") =>
  new OpenCodeTurnError({ kind });
export type OpenCodeSdkStart = {
  type: "start";
  model: string;
  modelProtocol?: "chat-completions";
  /** Already formatted in Main; used only in the outgoing system context, never the chat history. */
  connectionInstructions?: string;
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
  skills?: readonly (OpenCodeBundledSkill & {screenHelp?:true})[];
  externalSkills?: readonly {id:string;description:string}[];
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
export type OpenCodeSteer = (messageId:string,content:ContentBlock[],onAdmission?:()=>void)=>Promise<"accepted"|"idle">;
type Callbacks = {
  unsettledToolCalls?():string[];
  executionOutcome?(outcome:z.infer<typeof executionOutcome>):void;
  onSteerReady?(handler:OpenCodeSteer):void;
  backgroundTask?(job: NativeBackgroundTask):void;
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
  readonly allowedShellCalls:Set<string>;
  readonly workspaceCalls: Map<string, Pick<OpenCodeWorkspaceActivity, "name" | "state">>;
  readonly skillCalls: Map<string, Omit<OpenCodeSkillActivity, "callId">>;
  cancelled: boolean;
  userDeclined: boolean;
  reportedOutcome?: z.infer<typeof executionOutcome>;
  missingTools?: Set<string>;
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
    requestedSkill?(text:string): {id:string;notLoaded:string}|undefined;
    externalSkill?(id: string, signal: AbortSignal): Promise<string>;
  },
) {
  const { signal } = options;
  const traceEvents = assistantTraceEnabled();
  signal.throwIfAborted();
  const installedSkills = new Set(
    start.direct ? start.skills?.filter(skill=>!start.applicationDiagnostics || skill.screenHelp).map(skill => skill.id) : [],
  );
  const slash = (content:ContentBlock[]) => {
    const last=content.at(-1);
    if(!start.direct || last?.type!=="text")return {};
    const selected=options.requestedSkill?.(last.text);
    return selected ? {requestedSkill:selected} : {};
  };
  const externalIds=new Set(start.direct && !start.applicationDiagnostics ? start.externalSkills?.map(s=>s.id) : []);
  const startup = deferred<string>();
  const steers = new Map<string,{ ack:ReturnType<typeof deferred<"accepted"|"idle">>; body:string; onAdmission?:()=>void; admitted?:true; settled?:true }>();
  let sessionId: string | undefined;
  let current: Turn | undefined;
  let capturing: ReturnType<typeof deferred<void>> | undefined;
  let ended: Error | undefined;
  let promptUsed = false;
  let closeReady = false, jobSnapshot = false;
  const liveJobs = new Map<string,ReturnType<typeof deferred<Awaited<NativeBackgroundTask["result"]>>>>();
  const reportedJobs = new Set<string>();
  const stops = new Map<string,ReturnType<typeof deferred<boolean>>>();
  let controlFrames = 0, controlBytes = 0;
  let pendingBytes = 0;
  const activeRequests = new Map<string, AbortController>();
  const requestIds = new Set<string>();
  const startupTimer = setTimeout(() => fail(wireIssue("acpTransport")), 15_000).unref();
  const gone = () => fail(wireIssue("acpTransport"));

  function fail(error: Error) {
    if (ended) return;
    ended = error;
    if(traceEvents && (current || liveJobs.size || capturing)) traceAssistantEvent("opencode.transport.closed",{
      sessionId,reason:error instanceof OpenCodeTurnError ? error.issue.kind : "transport", count:liveJobs.size,
    });
    clearTimeout(startupTimer);
    signal.removeEventListener("abort", gone);
    current?.abort.abort();
    current?.output.reject(error);
    for (const item of steers.values()) item.ack.reject(error);
    startup.reject(error);
    capturing?.reject(error);
    for (const pending of liveJobs.values()) pending.resolve({state:"unknown"});
    for (const pending of stops.values()) pending.resolve(false);
    liveJobs.clear(); stops.clear();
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
  // closeSteers in the worker flushes every *admitted* item's receipt before
  // a terminal frame. A lost receipt cannot prove delivery or license replay.
  // A request still racing admission may legitimately receive idle afterwards.
  function settleMissingReceipts() {
    for (const receipt of steers.values()) {
      if (!receipt.admitted || receipt.settled) continue;
      receipt.settled=true;
      receipt.ack.reject(wireIssue("acpTransport"));
    }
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
    let unavailable = false, rejected = false, skillContent: string | undefined;
    try {
      const approval = await turn.callbacks.approve(item.request, turn.abort.signal);
      if (!usable(turn)) return;
      await options.revalidate?.(turn.abort.signal);
      if (!usable(turn)) return;
      if (approval) {
        approval.activate();
        const call=item.request.toolCall;
        const parsed=call.kind==="other" && call.title==="skill" && externalIds.size
          ? externalSkillInvocation.safeParse(call.rawInput) : undefined;
        if(parsed?.success && externalIds.has(parsed.data.args.id)) {
          if (!options.externalSkill) throw wireIssue("worker");
          skillContent=await options.externalSkill(parsed.data.args.id,turn.abort.signal);
          await options.revalidate?.(turn.abort.signal);
          if(!usable(turn))return;
        }
        allow = true;
      }
      else if (approval === false) {
        rejected = true;
        // Denying one write-protected probe does not reject the whole
        // investigation, or its eventual independent repair-plan question.
        if (!(start.direct && start.plan && start.planShell && start.shell &&
            item.request.toolCall.kind === "execute")) turn.userDeclined = true;
      }
      else unavailable = true;
    } catch { unavailable=true;skillContent=undefined; }
    if (allow && start.direct && item.request.toolCall.kind === "execute") turn.allowedShellCalls.add(tool);
    if(traceEvents) traceAssistantEvent("opencode.approval.decided",{sessionId,callId:tool,requestId:item.id,
      decision:allow?"authorized":rejected?"rejected":"unavailable"});
    // Control frames remain small even for a large SKILL.md. These are pieces of
    // one approved result, not new grants or independently callable filesystem reads.
    const chunked=allow && skillContent!==undefined && skillContent.length>32_768;
    if(chunked) {
      for(let i=0;i<skillContent!.length;i+=32_768){
        if(!usable(turn))return;
        await send({type:"skillPart",id:item.id,text:skillContent!.slice(i,i+32_768)});
      }
    }
    if (usable(turn)) await send({
      type:"decision", id:item.id, allow,
      ...(chunked ? {chunkedSkill:true} : allow && skillContent!==undefined ? {skillContent} : {}),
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
    let item: z.infer<typeof inbound>;
    try {
      const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal:true }).decode(bytes));
      if (parsed && typeof parsed==="object" && "type" in parsed && parsed.type==="traceObservation") {
        // Disabled routes retain the original strict protocol; only a
        // negotiated, small observation can use this separate metadata lane.
        if(!traceEvents || bytes.byteLength>2048) throw wireIssue("acpProtocol");
        const obs=observation.safeParse(parsed);
        if(obs.success && obs.data.sessionId===sessionId) {
          const {type:_type,stage,...fields}=obs.data;
          traceAssistantEvent(observationEvents[stage],fields);
        }
        return; // Observations never settle a tool, grant permission, or alter a receipt.
      }
      item = inbound.parse(parsed);
    } catch { throw wireIssue("acpProtocol"); }
    if ((bytes.byteLength > maxFrame || item.type === "fetch" && item.body && Buffer.byteLength(item.body) > maxBody) &&
        (!start.direct || item.type !== "fetch" || item.method !== "POST" ||
          item.url !== (start.modelProtocol === "chat-completions" ? chatModelURL : responsesModelURL)))
      throw wireIssue("acpProtocol");
    // Result notifications and model follow-ups have already passed this
    // frame's validation. Do not charge finished tool output (including the
    // same image carried forward in history) against a lifetime byte budget.
    const dataFrame=start.direct && (
      item.type==="fetch" && isModelPost(item) ||
      item.type==="workspaceActivity" || item.type==="skillActivity" || item.type==="backgroundResult" ||
      item.type==="update" && item.notice.update.sessionUpdate==="tool_call_update");
    if (!dataFrame && (++controlFrames > 32_768 || (controlBytes += bytes.byteLength) > 128*1024*1024))
      throw wireIssue("acpProtocol");
    switch (item.type) {
      case "reconcileTools": {
        const turn=current;
        if (!start.direct || !turn?.callbacks?.unsettledToolCalls || item.sessionId!==sessionId || turn.missingTools)
          throw wireIssue("acpProtocol");
        const callIds=usable(turn) ? turn.callbacks.unsettledToolCalls() : [];
        if (callIds.length>maxActivityCalls || !callIds.every(value=>id.safeParse(value).success) ||
            new Set(callIds).size!==callIds.length) throw wireIssue("acpProtocol");
        turn.missingTools=new Set(callIds);
        void send({type:"reconcileTools",sessionId,callIds}).catch(gone);
        break;
      }
      case "ready":
        if (sessionId || (start.resumeSessionId !== undefined && start.resumeSessionId !== item.sessionId))
          throw wireIssue("acpProtocol");
        sessionId = item.sessionId;
        clearTimeout(startupTimer);
        startup.resolve(sessionId);
        break;
      case "steered": {
        const itemAck = steers.get(item.id);
        if (!itemAck || item.sessionId !== sessionId || itemAck.settled) throw wireIssue("acpProtocol");
        if (item.status === "admitted") {
          if(itemAck.admitted) throw wireIssue("acpProtocol");
          itemAck.admitted=true;itemAck.onAdmission?.();
          break;
        }
        itemAck.settled=true;
        if (item.status === "unknown") itemAck.ack.reject(wireIssue("acpTransport"));
        else itemAck.ack.resolve(item.status);
        break;
      }
      case "executionOutcome": {
        const turn=current;
        if (!turn || !usable(turn) || item.sessionId !== sessionId) break;
        if (turn.reportedOutcome !== undefined && turn.reportedOutcome !== item.outcome)
          throw wireIssue("acpProtocol");
        if (turn.reportedOutcome === undefined) {
          turn.reportedOutcome=item.outcome;
          turn.callbacks?.executionOutcome?.(item.outcome);
        }
        break;
      }
      case "failed":
        // The SDK worker sends this frame without a cause. A refusal is a
        // separate, explicit "complete" outcome; don't invent one here.
        throw wireIssue(capturing ? "checkpoint" : "worker");
      case "parkedQuestion": {
        const turn = current;
        // The direct harness can continue after an explicit per-tool rejection.
        // A later question is not consent to that call (or to any new action).
        if (!turn || !sessionId || start.questions !== true || item.sessionId !== sessionId ||
            (turn.userDeclined && !start.direct))
          throw wireIssue("acpProtocol");
        let spec: AssistantQuestionSpec;
        try { spec = parseAssistantQuestion(item.question.spec); }
        catch { throw wireIssue("acpProtocol"); }
        current = undefined;
        settleMissingReceipts();
        turn.abort.abort();
        turn.output.resolve(turn.cancelled ? { stopReason:"cancelled" } :
          { stopReason:"end_turn", question:{ ...item.question, spec } });
        break;
      }
      case "complete": {
        const turn = current;
        if (!turn) throw wireIssue("acpProtocol");
        current = undefined;
        settleMissingReceipts();
        turn.abort.abort();
        if (!turn.cancelled && item.stopReason === "refusal" && turn.userDeclined)
          turn.output.reject(new OpenCodeTurnError({ kind:"approvalDeclined" }));
        else turn.output.resolve({ stopReason: turn.cancelled ? "cancelled" : item.stopReason });
        break;
      }
      case "update":
        if(traceEvents && item.notice.sessionId===sessionId && item.notice.update.sessionUpdate==="tool_call_update")
          traceAssistantEvent("opencode.tool.receipt",{sessionId,callId:item.notice.update.toolCallId,
            stage:"received",status:item.notice.update.status});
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
          if (known?.name !== name || (known.state !== "running" && !turn.missingTools?.has(callId))) break;
          turn.missingTools?.delete(callId);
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
          if (known?.skillId !== skillId || (known.state !== "running" && !turn.missingTools?.has(callId))) break;
          turn.missingTools?.delete(callId);
          known.state = state;
        }
        turn.callbacks?.skillActivity?.({ callId, skillId, state });
        break;
      }
      case "permission": void permission(item).catch(gone); break;
      case "fetch": void fetchOne(item).catch(gone); break;
      case "fetchCancel": activeRequests.get(item.id)?.abort(); break;
      case "backgroundStarted": {
        const turn=current;
        if (!start.direct || !turn || !usable(turn) || item.sessionId !== sessionId ||
            !turn.allowedShellCalls.delete(item.toolCallId) || reportedJobs.has(item.id) || reportedJobs.size >= 256)
          throw wireIssue("acpProtocol");
        if(traceEvents) traceAssistantEvent("opencode.background.started",{sessionId,callId:item.toolCallId,jobId:item.id});
        reportedJobs.add(item.id);
        const pending=deferred<Awaited<NativeBackgroundTask["result"]>>();
        liveJobs.set(item.id,pending);
        const task: NativeBackgroundTask = {id:item.id,toolCallId:item.toolCallId,result:pending.promise,
          async stop() {
            if (ended || !liveJobs.has(item.id)) return false;
            const prior=stops.get(item.id); if (prior) return prior.promise;
            const ack=deferred<boolean>(); stops.set(item.id,ack);
            try {await send({type:"stopBackground",sessionId,id:item.id}); return await ack.promise;}
            catch {return false;}
          }};
        if (turn.callbacks?.backgroundTask) turn.callbacks.backgroundTask(task);
        else void task.stop();
        break;
      }
      case "backgroundResult": {
        const job=liveJobs.get(item.id);
        if (!job || item.sessionId !== sessionId || item.state==="completed" && item.exitCode!==0 ||
            item.state==="failed" && item.exitCode===0 || ["cancelled","unknown"].includes(item.state) && item.exitCode!==undefined)
          throw wireIssue("acpProtocol");
        if(traceEvents) traceAssistantEvent("opencode.background.result",{sessionId,jobId:item.id,status:item.state,exitCode:item.exitCode});
        liveJobs.delete(item.id);
        job.resolve({state:item.state,...(item.exitCode!==undefined && {exitCode:item.exitCode}),...(item.output && {output:item.output}),...(item.truncated && {truncated:true})});
        break;
      }
      case "backgroundStop": {
        const ack = stops.get(item.id);
        if (!ack || item.sessionId!==sessionId) throw wireIssue("acpProtocol");
        ack.resolve(item.stopped); break;
      }
      case "checkpointed":
        if (!capturing || closeReady || current || Boolean(item.background) !== (reportedJobs.size>0)) throw wireIssue("acpProtocol");
        closeReady = true;
        jobSnapshot = item.background === true;
        capturing.resolve();
        break;
    }
  }
  io.stdin.on("error", gone);
  signal.addEventListener("abort", gone, { once:true });
  void (async () => {
    let parts: Buffer[] = [], size = 0, largeModel = false;
    // Read only enough of the sealed worker's canonical header to decide the
    // framing budget; parsed method, destination and body are checked again.
    const prefixSize = 256;
    const prefix = Buffer.alloc(prefixSize);
    const expectedRoute = start.modelProtocol === "chat-completions" ? chatModelURL : responsesModelURL;
    try {
      for await (const data of io.stdout) {
        if (ended) return;
        if (!Buffer.isBuffer(data)) throw wireIssue("acpProtocol");
        let from = 0;
        while (from < data.length) {
          const end = data.indexOf(10, from), to = end < 0 ? data.length : end;
          const prior = size;
          size += to - from;
          if (prior < prefixSize)
            data.copy(prefix, prior, from, from + Math.min(prefixSize - prior, to - from));
          if (size > maxFrame && !largeModel) {
            const header = prefix.toString("ascii");
            const id = /^\{"type":"fetch","id":"fetch_[0-9]+",/.exec(header);
            if (!start.direct || !id || !header.startsWith('"url":' + JSON.stringify(expectedRoute) + ',"method":"POST",', id[0].length))
              throw wireIssue("acpProtocol");
            largeModel = true;
          }
          if (size > nativeImageRequestLimit + maxFrame || parts.length >= 8192) throw wireIssue("acpProtocol");
          parts.push(data.subarray(from, to));
          from = to + 1;
          if (end >= 0) {
            frame(Buffer.concat(parts, size));
            parts = []; size = 0; largeModel = false;
          }
        }
      }
      if (!closeReady || liveJobs.size || [...stops.values()].length) fail(wireIssue(size ? "acpProtocol" : "acpTransport"));
    } catch (error) {
      fail(error instanceof OpenCodeTurnError ? error : wireIssue("acpTransport"));
    }
  })();
  try {
    await send({...start,executionOutcomes:true,...(traceEvents && {traceEvents:true})});
    const bound = await startup.promise;
    const steer:OpenCodeSteer = async (messageId, content, onAdmission) => {
        if (!id.safeParse(messageId).success || !validPromptParts(content,start.direct===true))
          throw wireIssue("acpProtocol");
        const body=JSON.stringify(content), previous=steers.get(messageId);
        if (previous) {
          if(previous.body!==body) throw wireIssue("acpProtocol");
          return previous.ack.promise;
        }
        if (!current || !usable(current)) return "idle";
        const ack=deferred<"accepted"|"idle">();
        steers.set(messageId,{ack,body,onAdmission});
        try { await send({type:"steer",sessionId:bound,id:messageId,content,...slash(content)}); }
        catch(error){ ack.reject(error); }
        return ack.promise;
      };

    return {
      sessionId: bound,
      async prompt(content: ContentBlock[], callbacks?: Callbacks) {
        if (ended || promptUsed || capturing || !validPromptParts(content, start.direct === true))
          throw ended ?? wireIssue("acpProtocol");
        promptUsed = true;
        const turn: Turn = {
          callbacks, output: deferred<OpenCodeSdkPromptResponse>(), abort: new AbortController(),
          approvalIds: new Set<string>(), permissions: new Set<string>(), allowedShellCalls:new Set(),
          workspaceCalls: new Map(), skillCalls: new Map(), cancelled:false, userDeclined:false,
        };
        current = turn;
        try {
          await send({ type:"prompt", content, ...slash(content), ...(start.direct && callbacks?.unsettledToolCalls && {toolHistoryRecovery:true}) });
          callbacks?.onSteerReady?.(steer);
          return await turn.output.promise;
        } finally { turn.abort.abort(); }
      },
      steer,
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
        try { await capturing.promise; return jobSnapshot; }
        finally { clearTimeout(timeout); }
      },
    };
  } catch (error) { gone(); throw error; }
}
