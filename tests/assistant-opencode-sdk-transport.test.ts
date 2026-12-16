import * as debugTrace from "../src/host/assistant/assistant-debug-trace";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { expect, it, vi } from "vitest";
import { connectOpenCodeSdkWorker } from "../src/host/assistant/opencode-sdk-transport";
import { openCodeWaitingQuestionSchema } from "../src/host/assistant/opencode-stock-question";

const sessionId = "ses_native_fixture";
const settings = { type: "start" as const, model: "fixture", shell: false, exa: false, web: false };
const request = {
  sessionId,
  toolCall: { toolCallId: "tool-1", kind: "execute", title: "Bash", rawInput: { command: "goga pipeline demo --info", workdir: "/lab/project" } },
  options: [{ optionId: "once", name: "Once", kind: "allow_once" }],
};

function wire() {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const reader = createInterface({ input: stdin })[Symbol.asyncIterator]();
  const read = async () => JSON.parse((await reader.next()).value!);
  const write = (data: unknown) => stdout.write(JSON.stringify(data) + "\n");
  const signal = new AbortController();
  const relay = vi.fn(async (_request: object, _signal: AbortSignal) =>
    new Response("test stream", { headers: { "content-type": "text/event-stream", "private-upstream": "never relay" } }));
  const open = (extra = {}, callbacks: Partial<Parameters<typeof connectOpenCodeSdkWorker>[2]> = {}) =>
    connectOpenCodeSdkWorker({ stdin, stdout }, { ...settings, ...extra }, { signal: signal.signal, fetch: relay, ...callbacks });
  const stop = () => { signal.abort(); stdin.destroy(); stdout.destroy(); };
  return { open, read, write, stop, relay, stdout };
}

it("returns exactly the journal's missing IDs and admits one matching repaired workspace result",async () => {
  const {open,read,write,stop}=wire();
  try {
    const opening=open({direct:true}); await read(); write({type:"ready",sessionId});
    const native=await opening, seen=vi.fn(), unsettledToolCalls=vi.fn(()=>["lost"]);
    const content=[{type:"text" as const,text:"inspect"}];
    const call=native.prompt(content,{workspaceActivity:seen,unsettledToolCalls});
    void call.catch(()=>{});
    expect(await read()).toEqual({type:"prompt",content,toolHistoryRecovery:true});
    const row={type:"workspaceActivity",sessionId,callId:"lost",name:"read"};
    write({...row,state:"running"}); write({...row,state:"completed"});
    write({type:"reconcileTools",sessionId});
    expect(await read()).toEqual({type:"reconcileTools",sessionId,callIds:["lost"]});
    write({...row,name:"glob",state:"failed"});
    write({...row,state:"failed"}); write({...row,state:"failed"});
    write({type:"complete",stopReason:"end_turn"}); await call;
    expect(seen.mock.calls.map(([r])=>r.state)).toEqual(["running","completed","failed"]);
    expect(unsettledToolCalls).toHaveBeenCalledTimes(1);
  } finally { stop(); }
});

it("does not report an unspecified SDK failure as a rejected request or replay completed work", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ direct: true });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const workspaceActivity = vi.fn();
    const content = [{ type: "text" as const, text: "Inspect the fixture" }];
    const prompt = native.prompt(content, { workspaceActivity });
    expect(await read()).toEqual({ type: "prompt", content });
    write({ type: "workspaceActivity", sessionId, callId: "read-1", name: "read", state: "running" });
    write({ type: "workspaceActivity", sessionId, callId: "read-1", name: "read", state: "completed" });
    write({ type: "failed" }); // The stock worker did not report a refusal.
    await expect(prompt).rejects.toMatchObject({ issue: { kind: "worker" } });
    await expect(native.prompt(content)).rejects.toMatchObject({ issue: { kind: "worker" } });
    expect(workspaceActivity.mock.calls.map(([row]) => row.state)).toEqual(["running", "completed"]);
  } finally { stop(); }
});

it("forwards only the live SDK outcome, without completing the turn or replaying an action", async () => {
  const {open, read, write, stop} = wire();
  try {
    const opening = open();
    expect(await read()).toMatchObject({executionOutcomes:true});
    write({type:"ready",sessionId});
    const native = await opening;
    const executionOutcome=vi.fn();
    const answer=native.prompt([{type:"text",text:"Inspect the fixture"}],{executionOutcome});
    await read();
    write({type:"executionOutcome",sessionId:"ses_other",outcome:"failed"});
    write({type:"executionOutcome",sessionId,outcome:"succeeded"});
    write({type:"failed"});
    await expect(answer).rejects.toMatchObject({issue:{kind:"worker"}});
    expect(executionOutcome.mock.calls).toEqual([["succeeded"]]);
  } finally { stop(); }
});

it("accepts a final text correction only in the current live session", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open();
    await read(); write({ type:"ready", sessionId });
    const native = await opening;
    const textSnapshot = vi.fn();
    const answer = native.prompt([{ type:"text", text:"Question" }], { textSnapshot });
    await read();
    write({ type:"textSnapshot", sessionId:"another", text:"Wrong topic" });
    write({ type:"textSnapshot", sessionId, text:"Final answer" });
    write({ type:"complete", stopReason:"end_turn" });
    write({ type:"textSnapshot", sessionId, text:"Too late" });
    expect(await answer).toEqual({ stopReason:"end_turn" });
    expect(textSnapshot.mock.calls).toEqual([[sessionId, "Final answer"]]);
  } finally { stop(); }
});

it("rejects an oversized final text correction in bytes, not characters", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open();
    await read(); write({type:"ready", sessionId});
    const native = await opening;
    const textSnapshot = vi.fn();
    const answer = native.prompt([{type:"text", text:"Question"}], {textSnapshot});
    await read(); write({type:"textSnapshot", sessionId, text:"Я".repeat(60_001)});
    await expect(answer).rejects.toMatchObject({issue:{kind:"acpProtocol"}});
    expect(textSnapshot).not.toHaveBeenCalled();
  } finally { stop(); }
});

it("reports a worker failure while saving the session as a checkpoint failure", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open();
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const prompt = native.prompt([{ type: "text", text: "Fixture" }]);
    await read();
    write({ type: "complete", stopReason: "end_turn" });
    await prompt;
    const checkpoint = native.checkpoint();
    expect(await read()).toEqual({ type: "checkpoint" });
    write({ type: "failed" });
    await expect(checkpoint).rejects.toMatchObject({ issue: { kind: "checkpoint" } });
  } finally { stop(); }
});

it.each([false, true])("keeps all 16 selected badges, an error and a question in one stock prompt (stock: %s)", async (direct) => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open(direct ? { direct:true } : {});
    await read();
    write({ type:"ready", sessionId });
    const native = await opening;
    const content = [
      ...Array.from({ length:16 }, (_, i) => ({ type:"text" as const, text:`part ${i}` })),
      { type:"text" as const, text:"Attached Desktop error: an exact failed attempt" },
      { type:"text" as const, text:"Investigate without repeating the original command." },
    ];
    await expect(native.prompt([...content, content[0]!])).rejects.toMatchObject({ issue:{ kind:"acpProtocol" } });
    await expect(native.prompt(content.map(part => ({ ...part, text:"x".repeat(60_001) }))))
      .rejects.toMatchObject({ issue:{ kind:"acpProtocol" } });
    if (!direct) {
      await expect(native.prompt(content)).rejects.toMatchObject({ issue:{ kind:"acpProtocol" } });
      return;
    }
    const call = native.prompt(content);
    void call.catch(() => {});
    expect(await Promise.race([read(), call])).toEqual({ type:"prompt", content });
    write({ type:"complete", stopReason:"end_turn" });
    await expect(call).resolves.toEqual({ stopReason:"end_turn" });
  } finally { stop(); }
});

it("keeps model output streaming, never accepts injected headers and does not expose upstream headers", async () => {
  const { open, read, write, stop, relay } = wire();
  try {
    const opening = open();
    expect(await read()).toEqual({...settings,executionOutcomes:true});
    write({ type: "ready", sessionId });
    const native = await opening;
    const call = native.prompt([{ type: "text", text: "One current question" }]);
    expect(await read()).toMatchObject({ type: "prompt", content: [{ text: "One current question" }] });
    write({ type: "fetch", id: "model-1", url: "https://model.goga.invalid/v1/responses", method: "POST",
      contentType: "application/json", body: "{}" });
    expect(await read()).toEqual({ type: "fetchHead", id: "model-1", status: 200, contentType: "text/event-stream" });
    const chunk = await read();
    expect(chunk).toMatchObject({ type: "fetchChunk", id: "model-1" });
    expect(Buffer.from(chunk.base64, "base64").toString()).toBe("test stream");
    expect(await read()).toEqual({ type: "fetchEnd", id: "model-1" });
    expect(relay).toHaveBeenCalledTimes(1);
    write({ type: "complete", stopReason: "end_turn" });
    await expect(call).resolves.toEqual({ stopReason: "end_turn" });
    const checkpoint = native.checkpoint();
    expect(await read()).toEqual({ type: "checkpoint" });
    write({ type: "checkpointed" });
    await checkpoint;
  } finally { stop(); }
});

it("relays only scoped read-only activity for the active native turn", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open();
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const workspaceRead = vi.fn();
    const prompt = native.prompt([{ type: "text", text: "Inspect workspace" }], { workspaceRead });
    await read();
    write({ type: "workspaceRead", sessionId: "ses_other" });
    write({ type: "workspaceRead", sessionId });
    write({ type: "workspaceRead", sessionId });
    write({ type: "complete", stopReason: "end_turn" });
    await prompt;
    expect(workspaceRead).toHaveBeenCalledTimes(2);
    expect(workspaceRead.mock.calls).toEqual([[], []]);
  } finally { stop(); }
});

const workspaceStarted = {
  type: "workspaceActivity", sessionId, callId: "workspace-call-1",
  name: "read", state: "running", argument: "src/index.ts",
};
const workspaceFinished = { type: "workspaceActivity", sessionId, callId: workspaceStarted.callId,
  name: "read", state: "completed" };

it("relays one start and its matching terminal state for real workspace activity", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ direct: true });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const workspaceActivity = vi.fn();
    const prompt = native.prompt([{ type: "text", text: "Inspect workspace" }], { workspaceActivity });
    await read();
    write({ ...workspaceStarted, sessionId: "ses_other" });
    write(workspaceFinished); // there is no accepted start yet
    write(workspaceStarted);
    write(workspaceStarted);
    write({ ...workspaceFinished, name: "glob" });
    write({ ...workspaceStarted, name: "glob", callId: "workspace-call-2", argument: "**/*.ts" });
    write({ ...workspaceStarted, name: "grep", callId: "workspace-call-3", argument: "main|export" });
    write({ ...workspaceFinished, name: "grep", callId: "workspace-call-3", state: "failed" });
    write(workspaceFinished);
    write({ ...workspaceFinished, state: "failed" });
    write({ ...workspaceFinished, name: "glob", callId: "workspace-call-2" });
    write({ type: "complete", stopReason: "end_turn" });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    expect(workspaceActivity.mock.calls.flat()).toEqual([
      { callId: "workspace-call-1", name: "read", state: "running", argument: "src/index.ts" },
      { callId: "workspace-call-2", name: "glob", state: "running", argument: "**/*.ts" },
      { callId: "workspace-call-3", name: "grep", state: "running", argument: "main|export" },
      { callId: "workspace-call-3", name: "grep", state: "failed" },
      { callId: "workspace-call-1", name: "read", state: "completed" },
      { callId: "workspace-call-2", name: "glob", state: "completed" },
    ]);
  } finally { stop(); }
});

it.each([{}, { direct: true, applicationDiagnostics: true }])("drops workspace detail outside stock project mode: %j", async (flags) => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open(flags);
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const workspaceActivity = vi.fn();
    const prompt = native.prompt([{ type: "text", text: "Inspect workspace" }], { workspaceActivity });
    await read();
    write(workspaceStarted);
    write(workspaceFinished);
    write({ type: "complete", stopReason: "end_turn" });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    expect(workspaceActivity).not.toHaveBeenCalled();
  } finally { stop(); }
});

it.each([
  { ...workspaceStarted, output: "raw file contents" },
  { ...workspaceStarted, argument: "a".repeat(513) },
  { ...workspaceFinished, argument: "result must not replace the argument" },
])("rejects workspace telemetry containing extra or invalid input", async (frame) => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ direct: true });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const workspaceActivity = vi.fn();
    const prompt = native.prompt([{ type: "text", text: "Inspect workspace" }], { workspaceActivity });
    await read();
    write(frame);
    await expect(prompt).rejects.toMatchObject({ issue: {kind: "acpProtocol"} });
    expect(workspaceActivity).not.toHaveBeenCalled();
  } finally { stop(); }
});

it("drops non-displayable workspace arguments without interrupting the turn", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ direct: true });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const workspaceActivity = vi.fn();
    const prompt = native.prompt([{ type: "text", text: "Inspect workspace" }], { workspaceActivity });
    await read();
    write({ ...workspaceStarted, argument: "../outside.ts" });
    write({ ...workspaceStarted, name: "grep", callId: "workspace-call-2", argument: "a\u202Eb" });
    write(workspaceFinished);
    write({ type: "complete", stopReason: "end_turn" });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    expect(workspaceActivity.mock.calls.flat()).toEqual([
      { callId: "workspace-call-1", name: "read", state: "running" },
      { callId: "workspace-call-2", name: "grep", state: "running" },
      { callId: "workspace-call-1", name: "read", state: "completed" },
    ]);
  } finally { stop(); }
});

it("ignores workspace telemetry above the turn cap and after Stop", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ direct: true });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const seen = vi.fn();
    const atLimit = new Promise<void>(resolve => seen.mockImplementation(() => {
      if (seen.mock.calls.length === 100) resolve();
    }));
    const prompt = native.prompt([{ type: "text", text: "Inspect workspace" }], { workspaceActivity: seen });
    await read();
    for (let i = 0; i <= 100; i++) write({ ...workspaceStarted, callId: "workspace-call-" + i });
    await Promise.race([atLimit, prompt]);
    await native.cancel();
    expect(await read()).toEqual({ type: "cancel" });
    write(workspaceFinished);
    write({ type: "complete", stopReason: "cancelled" });
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
    expect(seen).toHaveBeenCalledTimes(100);
  } finally { stop(); }
});

const installedSkills = ["goga-pipeline-yaml", "goga-pipeline-create"].map(id => ({
  id, description: "Fixture skill", when: "Only during tests", dependencies: [],
  content: "PRIVATE_SKILL_BODY", sha256: "a".repeat(64),
}));
const skillStarted = {
  type: "skillActivity", sessionId, callId: "skill-call-1",
  skillId: installedSkills[0]!.id, state: "running",
};

it("relays only live installed skill names and their matching terminal states", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ direct: true, skills: installedSkills });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const skillActivity = vi.fn();
    const prompt = native.prompt([{ type: "text", text: "Work with skills" }], { skillActivity });
    await read();
    write({ ...skillStarted, sessionId: "ses_other" });
    write({ ...skillStarted, skillId: "not-installed" });
    write({ ...skillStarted, state: "completed" }); // missing start
    write(skillStarted);
    write(skillStarted);
    write({ ...skillStarted, skillId: installedSkills[1]!.id, state: "failed" });
    write({ ...skillStarted, state: "completed" });
    write({ ...skillStarted, state: "failed" }); // terminal is one-time
    write({ ...skillStarted, callId: "skill-call-2", skillId: installedSkills[1]!.id });
    write({ ...skillStarted, callId: "skill-call-2", skillId: installedSkills[1]!.id, state: "failed" });
    write({ type: "complete", stopReason: "end_turn" });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn" });
    expect(skillActivity.mock.calls.flat()).toEqual([
      { callId: "skill-call-1", skillId: "goga-pipeline-yaml", state: "running" },
      { callId: "skill-call-1", skillId: "goga-pipeline-yaml", state: "completed" },
      { callId: "skill-call-2", skillId: "goga-pipeline-create", state: "running" },
      { callId: "skill-call-2", skillId: "goga-pipeline-create", state: "failed" },
    ]);
  } finally { stop(); }
});

it("does not accept raw skill instructions in a telemetry frame", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ direct: true, skills: installedSkills });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const skillActivity = vi.fn();
    const prompt = native.prompt([{ type: "text", text: "Work with skills" }], { skillActivity });
    await read();
    write({ ...skillStarted, content: "PRIVATE_SKILL_BODY" });
    await expect(prompt).rejects.toMatchObject({ issue: {kind: "acpProtocol"} });
    expect(skillActivity).not.toHaveBeenCalled();
  } finally { stop(); }
});

it("bounds distinct skill rows and ignores late updates after Stop", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ direct: true, skills: installedSkills });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const seen = vi.fn();
    const firstHundred = new Promise<void>(done => {
      seen.mockImplementation(() => {
        if (seen.mock.calls.length === 100) done();
      });
    });
    const prompt = native.prompt([{ type: "text", text: "Work with skills" }], { skillActivity: seen });
    await read();
    for (let i = 0; i <= 100; i++) write({ ...skillStarted, callId: "skill-call-" + i });
    await Promise.race([firstHundred, prompt]);
    await native.cancel();
    expect(await read()).toEqual({ type: "cancel" });
    write({ ...skillStarted, state: "completed" });
    write({ type: "complete", stopReason: "cancelled" });
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
    expect(seen).toHaveBeenCalledTimes(100);
  } finally { stop(); }
});

const nativeQuestion = {
  formId: "frm_native_plan", toolCallId: "tool-question",
  spec: { prompt: "Which shape should we use?", context: "### Proposal\nCollect, check and summarize.",
    mode: "single", allowCustom: true,
    options: [{ id: "o1", label: "Sequential" }, { id: "o2", label: "Parallel" }] },
};

it("returns only a typed parked stock question, then allows the clean checkpoint", async () => {
  const { open, read, write, stop, relay } = wire();
  try {
    const opening = open({ questions: true, plan: true });
    expect(await read()).toEqual({ ...settings, questions: true, plan: true, executionOutcomes:true });
    write({ type: "ready", sessionId });
    const native = await opening;
    const prompt = native.prompt([{ type: "text", text: "Review the plan" }]);
    expect(await read()).toMatchObject({ type: "prompt" });
    write({ type: "parkedQuestion", sessionId, question: nativeQuestion });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn", question: nativeQuestion });
    expect(relay).not.toHaveBeenCalled();
    const checkpoint = native.checkpoint();
    expect(await read()).toEqual({ type: "checkpoint" });
    write({ type: "checkpointed" });
    await checkpoint;
  } finally { stop(); }
});

it.each([
  [false, sessionId, nativeQuestion],
  [true, "ses_wrong", nativeQuestion],
  [true, sessionId, { ...nativeQuestion, formId: "not-a-form" }],
  [true, sessionId, { ...nativeQuestion, spec: { ...nativeQuestion.spec, prompt: "Please enter your password" } }],
  [true, sessionId, { ...nativeQuestion, spec: { ...nativeQuestion.spec, hidden: true } }],
] as const)("rejects unowned, non-opted-in, or invalid parked questions", async (enabled, owner, question) => {
  const { open, read, write, stop, relay } = wire();
  try {
    const opening = open(enabled ? { questions: true } : {});
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const prompt = native.prompt([{ type: "text", text: "Review the plan" }]);
    await read();
    write({ type: "parkedQuestion", sessionId: owner, question });
    await expect(prompt).rejects.toMatchObject({ issue: { kind: "acpProtocol" } });
    expect(relay).not.toHaveBeenCalled();
  } finally { stop(); }
});

const normalPlanQuestionStart = { direct: true, plan: true, questions: true };
const repairQuestion = {
  ...nativeQuestion, repairPlan: true as const,
  spec: {
    ...nativeQuestion.spec,
    prompt: "Apply the proposed repair?",
    context: "Cause: The target file contains an invalid setting.\nChanges: Repair that setting only.\nVerification: Read the edited setting.",
    options: [{ id: "o1", label: "Approve repair" }, { id: "o2", label: "Do not repair" }],
  },
};

it.each([
  ["Approve repair", "Do not repair", true],
  ["Одобрить исправление", "Не исправлять", true],
  ["Approve repair", "Не исправлять", false],
  ["Одобрить исправление", "Do not repair", false],
])("restores only the exact legacy repair label pair (%s / %s)", (approve, reject, valid) => {
  const stored = {
    ...repairQuestion,
    id: "d5f8c184-3141-4f1e-adeb-e87ea9c3c77d",
    diagnosticRef: "84270671-f149-4b55-9ee1-052f66860b88",
    messageIndex: 1,
    effects: [],
    spec: {
      ...repairQuestion.spec,
      options: [{ id: "o1", label: approve }, { id: "o2", label: reject }],
    },
  };
  expect(openCodeWaitingQuestionSchema.safeParse(stored).success).toBe(valid);
});

it.each([
  {direct:true,questions:true,shell:true},
  {direct:true,questions:true,shell:true,auto:true},
  {...normalPlanQuestionStart,shell:true,planShell:true},
])("returns the same stock question in every normal mode", async (flags) => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open(flags);
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const prompt = native.prompt([{ type: "text", text: "Analyze this failure" }]);
    await read();
    write({ type: "parkedQuestion", sessionId, question: nativeQuestion });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn", question: nativeQuestion });
  } finally { stop(); }
});

it("can still park a repair plan after a declined write-protected diagnostic probe", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ ...normalPlanQuestionStart, shell:true, planShell:true });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const prompt = native.prompt([{ type: "text", text: "Investigate independently" }], {
      approve: vi.fn(async () => false as const),
    });
    void prompt.catch(() => {});
    await read();
    write({ type: "permission", id: "diagnostic-command", request });
    expect(await read()).toEqual({ type: "decision", id: "diagnostic-command", allow: false });
    write({ type: "parkedQuestion", sessionId, question: nativeQuestion });
    await expect(prompt).resolves.toEqual({ stopReason: "end_turn", question: nativeQuestion });
  } finally { stop(); }
});

it("rejects a retired special repair frame in a standard session", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open(normalPlanQuestionStart);
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const prompt = native.prompt([{ type: "text", text: "Analyze this failure" }]);
    await read();
    write({ type: "parkedQuestion", sessionId, question: repairQuestion });
    await expect(prompt).rejects.toMatchObject({ issue: { kind: "acpProtocol" } });
  } finally { stop(); }
});

it("does not surface a question which raced an explicit Stop", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ questions: true });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const prompt = native.prompt([{ type: "text", text: "Review" }]);
    await read();
    await native.cancel();
    expect(await read()).toEqual({ type: "cancel" });
    write({ type: "parkedQuestion", sessionId, question: nativeQuestion });
    await expect(prompt).resolves.toEqual({ stopReason: "cancelled" });
  } finally { stop(); }
});

it("authorizes one exact permission, rejects cross-session authority and drops late results", async () => {
  const { open, read, write, stop, relay } = wire();
  try {
    const opening = open();
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const activate = vi.fn();
    const approve = vi.fn(async () => ({ activate }));
    const prompt = native.prompt([{ type: "text", text: "Bash" }], { approve });
    await read();
    write({ type: "permission", id: "request1", request: { ...request, sessionId: "ses_other" } });
    expect(await read()).toEqual({ type: "decision", id: "request1", allow: false });
    write({ type: "permission", id: "request2", request });
    expect(await read()).toEqual({ type: "decision", id: "request2", allow: true });
    write({ type: "permission", id: "request3", request });
    expect(await read()).toEqual({ type: "decision", id: "request3", allow: false });
    expect(approve).toHaveBeenCalledTimes(1);
    expect(activate).toHaveBeenCalledTimes(1);
    write({ type: "fetch", id: "model-1", url: "https://model.goga.invalid/v1/responses", method: "POST",
      authorization: "injected", body: "{}" });
    await expect(prompt).rejects.toMatchObject({ issue: { kind: "acpProtocol" } });
    expect(relay).not.toHaveBeenCalled();
  } finally { stop(); }
});

it("tells the SDK to correct an unavailable tool without treating it as a user's rejection", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open();
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const approve = vi.fn().mockResolvedValueOnce(undefined).mockResolvedValueOnce(false);
    const prompt = native.prompt([{ type: "text", text: "Draft a pipeline" }], { approve });
    await read();
    write({ type: "permission", id: "unsupported-shell", request });
    expect(await read()).toEqual({
      type: "decision", id: "unsupported-shell", allow: false, reason: "unavailable",
    });
    write({ type: "permission", id: "manual-decline", request: {
      ...request, toolCall: { ...request.toolCall, toolCallId: "tool-2" },
    } });
    expect(await read()).toEqual({ type: "decision", id: "manual-decline", allow: false });
    write({ type: "complete", stopReason: "refusal" });
    await expect(prompt).rejects.toMatchObject({ issue: { kind: "approvalDeclined" } });
  } finally { stop(); }
});

it("rejects an obsolete private diagnostics frame in any live session", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({ direct: true });
    await read();
    write({ type: "ready", sessionId });
    const native = await opening;
    const prompt = native.prompt([{ type: "text", text: "Read the attached error" }]);
    await read();
    write({ type: "diagnosticsRead", sessionId, callId: "diag-1", request: { view: "focused" } });
    await expect(prompt).rejects.toMatchObject({ issue: { kind: "acpProtocol" } });
  } finally { stop(); }
});

it("observes the bound native job beyond one reply, without model access or reusable approval", async () => {
  const {open,read,write,stop,relay}=wire();
  const id="sh_11111111abcdef";
  try {
    const opening=open({direct:true,shell:true}); await read(); write({type:"ready",sessionId});
    const native=await opening;
    const backgroundTask=vi.fn<(task:import("../src/host/assistant/native-background-tasks").NativeBackgroundTask)=>void>();
    const activate=vi.fn();
    const answer=native.prompt([{type:"text",text:"task"}],{approve:async()=>({activate}),backgroundTask});
    await read();write({type:"permission",id:"approval",request});
    expect(await read()).toEqual({type:"decision",id:"approval",allow:true});
    write({type:"backgroundStarted",id,toolCallId:"tool-1",sessionId});
    write({type:"complete",stopReason:"end_turn"});
    await answer;
    expect(activate).toHaveBeenCalledTimes(1); expect(backgroundTask).toHaveBeenCalledTimes(1);
    const task=backgroundTask.mock.calls[0]![0];
    const checkpoint=native.checkpoint();await read();write({type:"checkpointed",background:true});
    await expect(checkpoint).resolves.toBe(true);
    write({type:"fetch",id:"after-reply",method:"POST",url:"https://model.goga.invalid/v1/responses",body:"{}"});
    expect(await read()).toEqual({type:"fetchError",id:"after-reply"});expect(relay).not.toHaveBeenCalled();
    const one=task.stop(), two=task.stop();
    expect(await read()).toEqual({type:"stopBackground",id,sessionId});
    write({type:"backgroundStop",id,sessionId,stopped:true});
    await expect(Promise.all([one,two])).resolves.toEqual([true,true]);
    write({type:"backgroundResult",id,sessionId,state:"cancelled"});
    await expect(task.result).resolves.toEqual({state:"cancelled"});await expect(task.stop()).resolves.toBe(false);
  } finally {stop();}
});
it.each(["declined","different call","wrong owner"])("cannot attach a job to a %s shell approval",async reason=>{
  const {open,read,write,stop}=wire();
  try {
    const opening=open({direct:true,shell:true});await read();write({type:"ready",sessionId});const native=await opening;
    const backgroundTask=vi.fn();
    const answer=native.prompt([{type:"text",text:"task"}],{approve:async()=>reason==="declined"?false:{activate(){}},backgroundTask});
    await read();write({type:"permission",id:"approval",request});
    expect(await read()).toMatchObject({type:"decision",allow:reason!=="declined"});
    write({type:"backgroundStarted",id:"sh_11111111abcdef",toolCallId:reason==="different call"?"tool-X":"tool-1",sessionId:reason==="wrong owner"?"ses_other":sessionId});
    await expect(answer).rejects.toMatchObject({issue:{kind:"acpProtocol"}}); expect(backgroundTask).not.toHaveBeenCalled();
  } finally {stop();}
});

it("marks genuinely lost native output unknown without replay or invented exit code",async()=>{
  const {open,read,write,stop,stdout}=wire();
  try {
    const opening=open({direct:true,shell:true});await read();write({type:"ready",sessionId});const native=await opening;
    const backgroundTask=vi.fn<(task:import("../src/host/assistant/native-background-tasks").NativeBackgroundTask)=>void>();
    const activate=vi.fn();
    const answer=native.prompt([{type:"text",text:"task"}],{approve:async()=>({activate}),backgroundTask});
    await read();write({type:"permission",id:"approval",request});await read();
    write({type:"backgroundStarted",id:"sh_11111111abcdef",toolCallId:"tool-1",sessionId});
    write({type:"complete",stopReason:"end_turn"});await answer;
    const task=backgroundTask.mock.calls[0]![0];const captured=native.checkpoint();await read();
    write({type:"checkpointed",background:true});await captured;stdout.end();
    await expect(task.result).resolves.toEqual({state:"unknown"});
    await expect(task.stop()).resolves.toBe(false);expect(activate).toHaveBeenCalledTimes(1);
  } finally {stop();}
});

it("steers the same SDK session while the original prompt is open and does not execute an extra turn", async () => {
  const { open, read, write, stop } = wire();
  try {
    const opening = open({direct:true}); await read(); write({type:"ready",sessionId});
    const native = await opening;
    const content = [{type:"text" as const,text:"please adjust"}];
    const call = native.prompt([{type:"text",text:"initial"}]); await read();
    const admitted=vi.fn();
    const steering = native.steer("second",content,admitted);
    expect(await read()).toEqual({type:"steer",sessionId,id:"second",content});
    const duplicate = native.steer("second",content);
    write({type:"steered",sessionId,id:"second",status:"admitted"});
    await vi.waitFor(()=>expect(admitted).toHaveBeenCalledOnce());
    expect(await Promise.race([steering,Promise.resolve("waiting")])).toBe("waiting");
    write({type:"steered",sessionId,id:"second",status:"accepted"});
    await expect(steering).resolves.toBe("accepted");
    await expect(duplicate).resolves.toBe("accepted");
    write({type:"complete",stopReason:"end_turn"});
    await expect(call).resolves.toEqual({stopReason:"end_turn"});
    await expect(native.steer("third",content)).resolves.toBe("idle");
    const saved = native.checkpoint(); expect(await read()).toEqual({type:"checkpoint"});
    write({type:"checkpointed"}); await saved;
  } finally {stop();}
});

it("does not strand an admitted correction when the worker ends the turn without its delivery receipt",async()=>{
  const {open,read,write,stop}=wire();
  try {
    const opening=open({direct:true});await read();write({type:"ready",sessionId});const native=await opening;
    const input=[{type:"text" as const,text:"Change style"}];
    const original=native.prompt(input);await read();
    const admitted=vi.fn(), followUp=native.steer("correction",input,admitted);await read();
    write({type:"steered",id:"correction",sessionId,status:"admitted"});
    await vi.waitFor(()=>expect(admitted).toHaveBeenCalledOnce());
    const interrupted=expect(followUp).rejects.toMatchObject({issue:{kind:"acpTransport"}});
    write({type:"complete",stopReason:"end_turn"});
    await expect(original).resolves.toEqual({stopReason:"end_turn"});await interrupted;
  } finally {stop();}
});

it("does not relaunch an unconsumed or uncertain user input at the SDK turn boundary",async()=>{
  const { open, read, write, stop }=wire();
  try{
    const opening=open({direct:true});await read();write({type:"ready",sessionId});const native=await opening;
    const content=[{type:"text" as const,text:"adjust the plan"}];
    const original=native.prompt(content);await read();
    const late=native.steer("late",content);await read();
    write({type:"steered",id:"late",sessionId,status:"idle"});
    await expect(late).resolves.toBe("idle");
    const uncertain=native.steer("unknown",content);await read();
    write({type:"steered",id:"unknown",sessionId,status:"unknown"});
    await expect(uncertain).rejects.toMatchObject({issue:{kind:"acpTransport"}});
    await expect(native.steer("unknown",content)).rejects.toMatchObject({issue:{kind:"acpTransport"}});
    write({type:"complete",stopReason:"end_turn"});await original;
    const snapshot=native.checkpoint();expect(await read()).toEqual({type:"checkpoint"});write({type:"checkpointed"});await snapshot;
  } finally {stop();}
});

it.each(["responses","chat/completions"] as const)("delivers a large native Read image to the matching model gate (%s), not a generic tool frame", async route => {
  const {open,read,write,stop,relay}=wire();
  try {
    const opening=open({direct:true,...(route==="chat/completions" && {modelProtocol:"chat-completions"})});
    await read();write({type:"ready",sessionId});const native=await opening;
    const prompt=native.prompt([{type:"text",text:"Read the attached fixture"}]);void prompt.catch(()=>{});
    await read();
    const url="data:image/png;base64,"+"YWJj".repeat(1_600_000);
    const body=JSON.stringify(route==="responses" ? {input:[
      {type:"function_call",name:"read",call_id:"r1",arguments:'{"path":"test.png"}'},
      {type:"function_call_output",call_id:"r1",output:[{type:"input_text",text:"Image read successfully"},{type:"input_image",image_url:url}]}]} : {messages:[
      {role:"assistant",tool_calls:[{id:"r1",type:"function",function:{name:"read",arguments:'{"path":"test.png"}'}}]},
      {role:"tool",tool_call_id:"r1",content:"Image read successfully"},{role:"user",content:[{type:"image_url",image_url:{url}}]}]});
    write({type:"fetch",id:"fetch_1",url:"https://model.goga.invalid/v1/"+route,method:"POST",contentType:"application/json",body});
    expect(await Promise.race([read(),prompt])).toMatchObject({type:"fetchHead",status:200});
    expect(relay).toHaveBeenCalledTimes(1);
    expect((relay.mock.calls[0][0] as {body:string}).body===body).toBe(true);
    stop();
  } finally {stop();}
});

it("does not raise the size limit for Exa or arbitrary workspace frames", async () => {
  for (const frame of [
    {type:"fetch",id:"fetch_1",url:"https://mcp.exa.ai/mcp",method:"POST",body:"s".repeat(2_100_000)},
    {type:"workspaceActivity",sessionId,callId:"r",name:"read",state:"running",argument:"s".repeat(6_500_000)}
  ]) {
    const {open,read,write,stop,relay}=wire();
    try {
      const opening=open({direct:true});await read();write({type:"ready",sessionId});const native=await opening;
      const prompt=native.prompt([{type:"text",text:"Show the page"}]);await read();write(frame);
      await expect(prompt).rejects.toMatchObject({issue:{kind:"acpProtocol"}});
      expect(relay).not.toHaveBeenCalled();
    } finally {stop();}
  }
});

it("does not exhaust the session by counting already delivered native model requests with tool results", async () => {
  const {open,read,write,stop}=wire();
  try {
    let calls=0;
    const opening=open({direct:true},{fetch:async()=>{calls++;return new Response(null,{status:204});}});
    await read();write({type:"ready",sessionId});const native=await opening;
    const turn=native.prompt([{type:"text",text:"Inspect the evidence"}]);
    await read();
    // A short series of individually valid requests exceeds the old lifetime
    // budget because each follow-up carries the native conversation history.
    const modelBody=JSON.stringify({input:[{type:"function_call_output",call_id:"r1",
      output:[{type:"input_text",text:"Image read successfully"},
        {type:"input_image",image_url:"data:image/png;base64,"+"AAAA".repeat(2*1024*1024)}]}]});
    for(let i=0;i<17;i++){
      const id="fetch_"+i;
      write({type:"fetch",id,url:"https://model.goga.invalid/v1/responses",method:"POST",body:modelBody});
      expect(await Promise.race([turn,read()])).toMatchObject({type:"fetchHead",id,status:204});
      expect(await Promise.race([turn,read()])).toMatchObject({type:"fetchEnd",id});
    }
    write({type:"complete",stopReason:"end_turn"});expect(await turn).toEqual({stopReason:"end_turn"});
    expect(calls).toBe(17);
  } finally{stop();}
});

it("negotiates only observation metadata; invalid or stale observations cannot grant or settle a tool",async()=>{
  const enabled=vi.spyOn(debugTrace,"assistantTraceEnabled").mockReturnValue(true);
  const seen=vi.spyOn(debugTrace,"traceAssistantEvent").mockImplementation(()=>{});
  const {open,read,write,stop}=wire();
  try {
    const opening=open({direct:true});expect(await read()).toMatchObject({traceEvents:true});
    write({type:"ready",sessionId});const native=await opening;
    const update=vi.fn(), approve=vi.fn();
    const prompt=native.prompt([{type:"text",text:"fixture"}],{update,approve});await read();
    const trace={type:"traceObservation",stage:"native_result",reason:"native_success",sessionId,callId:"call-a",messageId:"msg-a",exitCode:0};
    write({...trace,command:"secret-command"});write({...trace,reason:"secret-string"});
    write({...trace,sessionId:"sibling"});write(trace);
    write({type:"complete",stopReason:"end_turn"});expect(await prompt).toEqual({stopReason:"end_turn"});
    expect(seen.mock.calls.filter(([key])=>key==="opencode.tool.native_result")).toEqual([
      ["opencode.tool.native_result",{sessionId,callId:"call-a",messageId:"msg-a",exitCode:0,reason:"native_success"}],
    ]);
    expect(update).not.toHaveBeenCalled();expect(approve).not.toHaveBeenCalled();
  } finally {stop();seen.mockRestore();enabled.mockRestore();}
});

it("reads only an admitted external skill and resolves its current contents after the exact decision",async()=>{
  const { open,read,write,stop }=wire();
  const entry="user-review-fixture"; let source="old instruction";
  const load=vi.fn(async()=>source), grant=vi.fn(); let approve=true;
  try{
    const opening=open({direct:true,externalSkills:[{id:entry,description:"Fixture"}]}, { externalSkill:async(id)=>{expect(id).toBe(entry);return load();} });
    expect(JSON.stringify(await read())).not.toContain(source);write({type:"ready",sessionId});
    const session=await opening;
    const answer=session.prompt([{type:"text",text:"review"}],{approve:async()=>approve?{activate:grant}:false});
    await read();
    let n=0;const requestSkill=async(id:string)=>{
      const tag="req"+(++n);
      write({type:"permission",id:tag,request:{...request,toolCall:{toolCallId:"call"+n,kind:"other",title:"skill",rawInput:{stock:"inspect",name:"skill",args:{id}}}}});
      return read();
    };
    approve=false;
    expect((await requestSkill(entry)).allow).toBe(false);expect(load).not.toHaveBeenCalled();
    approve=true;
    source="post-pull instruction";
    expect(await requestSkill(entry)).toMatchObject({allow:true,skillContent:source});
    source="next revision";
    expect(await requestSkill(entry)).toMatchObject({allow:true,skillContent:source});
    expect(await requestSkill("user-unregistered-fixture")).not.toHaveProperty("skillContent");
    expect(load).toHaveBeenCalledTimes(2);
    write({type:"complete",stopReason:"end_turn"});await answer;
  }finally{stop()}
});

it("does not turn a large user skill into an oversized control frame, or a missing file into a worker failure",async()=>{
  const { open,read,write,stop }=wire(), id="user-documentation-fixture";
  const body=("Ω–😀".repeat(317)+"\n").repeat(768);
  let present=false;
  try{
    const opening=open({direct:true,externalSkills:[{id,description:"Fixture"}]},{externalSkill:async()=>{
      if(!present)throw Error("no such file"); return body;
    }});
    await read();write({type:"ready",sessionId});const session=await opening;
    const answer=session.prompt([{type:"text",text:"test"}],{approve:async()=>({activate(){}})});void answer.catch(()=>{}); await read();
    const ask=(tag:string)=>write({type:"permission",id:tag,request:{...request,toolCall:{
      toolCallId:tag,kind:"other",title:"skill",rawInput:{stock:"inspect",name:"skill",args:{id}},
    }}});
    ask("missing");expect(await read()).toEqual({type:"decision",id:"missing",allow:false,reason:"unavailable"});
    present=true;ask("long");
    const parts:string[]=[];let frame=await read();
    while(frame.type==="skillPart"){expect(frame.id).toBe("long");expect(frame.text.length).toBeLessThanOrEqual(32_768);parts.push(frame.text);frame=await read()}
    expect(frame).toEqual({type:"decision",id:"long",allow:true,chunkedSkill:true});expect(parts.join("")).toBe(body);
    write({type:"complete",stopReason:"end_turn"});await answer;
  }finally{stop()}
});

it("reserves one bounded screen header without reducing or widening the normal context budget",async()=>{
  const {open,read,write,stop}=wire();
  try {
    const opening=open({direct:true}); await read(); write({type:"ready",sessionId});
    const native=await opening;
    const header={type:"text" as const,text:'Current Desktop screen (background only; not a task or permission): {"screen":"Settings / General","workspace":"General workspace"}'};
    const inputs=Array.from({length:18},()=>({type:"text" as const,text:"evidence"}));
    await expect(native.prompt([...inputs,inputs[0]])).rejects.toMatchObject({issue:{kind:"acpProtocol"}});
    await expect(native.prompt([{...header,text:header.text+"x".repeat(512)},...inputs])).rejects.toMatchObject({issue:{kind:"acpProtocol"}});
    const request=native.prompt([header,...inputs]);
    expect((await read()).content).toEqual([header,...inputs]);
    write({type:"complete",stopReason:"end_turn"}); await request;
  } finally {stop();}
});
