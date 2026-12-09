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
    expect(await read()).toEqual(settings);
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
    expect(await read()).toEqual({ ...settings, questions: true, plan: true });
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
