import { expect, it, vi } from "vitest";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { PassThrough } from "node:stream";
import { codexElicitation } from "../src/host/assistant/codex-elicitation";
import { modelFacingAssistantInstructions } from "../src/host/assistant/system-prompt";
import { privateAcpStream } from "../src/host/assistant/private-stream";
import { createProjectPipelineTool } from "../src/host/assistant/workspace-create-pipeline";
import { actionToolForWorkspace, deferredActionTool, pipelineCheckActionTool } from "../src/host/assistant/deferred-actions";
import { assistantQuestionTool } from "../src/host/assistant/question-input";
import {
  ManagedACP,
  assistantTransportTurnPolicy,
} from "../src/host/assistant/transport";
import type { AssistantQuestionResolution } from "../src/shared/assistant";
import { withAssistantModel } from "./helpers/assistant-model-fixture";

const userPrompt = {
  question: "Handle a synthetic example.",
  intent: "screen.help",
  attachments: [],
};

it("retrieves exact original text and clarifications from one compacted chat in bounded pages, never attachments, proposals or authority", async () => {
  const { conversationReader } = await import("../src/host/assistant/conversation-reader");
  const text = '💡задача\n"\\'.repeat(2500);
  const reader = conversationReader([
    { source: 2, role: "assistant", text, proposal: { text: "NOT-A-HISTORY-ATTACHMENT" } },
    { source: 5, role: "user", text: "Let's decide." },
    { source: 5, role: "user", kind: "clarification", question: "How many stages?", text: "Two." },
  ]);
  const input = { source: 2 };
  let offset = 0, assembled = "";
  do {
    const result = reader.read({ ...input, offset });
    if (result.status !== "ok") throw Error("Missing original");
    expect(result).toMatchObject({ role: "assistant", source: 2, offset, nextSource: 5 });
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThan(8192);
    expect(JSON.stringify(result)).not.toContain("NOT-A-HISTORY-ATTACHMENT");
    expect(result.text).not.toMatch(/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/u);
    assembled += result.text;
    offset = result.nextOffset ?? 0;
  } while (offset);
  expect(assembled).toBe(text);
  expect(reader.read({ source: 1 })).toEqual({ status: "unavailable", nextSource: 2 });
  expect(reader.read({ source: 5, part: 1 })).toMatchObject({ role: "assistant", text: "How many stages?", nextPart: 2 });
  expect(reader.read({ source: 5, part: 2 })).toMatchObject({ role: "user", text: "Two." });
  expect(reader.read({ source: 6 })).toEqual({ status: "unavailable" });
  for (const args of [{ source: 2, offset: 1 }, { source: -2 }, { source: 2, chat: "other" }, { source: 2, part: 0.5 }])
    expect(() => reader.read(args)).toThrow();
  for (const operationMode of ["auto", "plan", undefined] as const) {
    const offered = { list: [reader.tool], call: vi.fn() };
    const p = assistantTransportTurnPolicy({ ...userPrompt, operationMode }, offered, false);
    expect(p.tools?.list).toEqual(offered.list);
    expect(p.system).toContain("read_conversation_message");
    expect(p.system).not.toContain("Use the workspace and local Git tools");
    expect(assistantTransportTurnPolicy({ ...userPrompt, intent: "continuation.action-result" }, offered, false).tools).toBeUndefined();
  }
});
it("retrieves a contextual decision in chronological order from compacted chat", async () => {
  const { conversationReader } = await import("../src/host/assistant/conversation-reader");
  const question = {
    source: 7, role: "user" as const, kind: "clarification" as const,
    context: "## Proposed list\n\n- Keep completed runs",
    question: "Use this list?",
    text: "No",
  };
  const reader = conversationReader([
    { source: 7, role: "user", text: "Prepare a proposal." },
    question,
  ]);
  expect(reader.read({ source: 7 })).toMatchObject({ role: "user", nextPart: 1 });
  expect(reader.read({ source: 7, part: 1 })).toMatchObject({ role: "assistant", text: question.context, nextPart: 2 });
  expect(reader.read({ source: 7, part: 2 })).toMatchObject({ role: "assistant", text: question.question, nextPart: 3 });
  expect(reader.read({ source: 7, part: 3 })).toMatchObject({ role: "user", text: question.text });
});

const readTool = {
  name: "workspace_read",
  description: "Read a synthetic workspace file",
  inputSchema: {},
};
const fixtureTools = () => ({
  list: [assistantQuestionTool, readTool],
  call: vi.fn(async () => ({ status: "ok" })),
});

it.each([true, false])("puts storage decisions and the authored prompt contract in the pipeline context even before any tool lookup (lookup: %s)", lookup => {
  const guide = { name: "read_pipeline_authoring_guide", description: "Read a guide page", inputSchema: {} };
  const tools = { ...fixtureTools(), list: [...fixtureTools().list, ...(lookup ? [guide] : [])] };
  for (const autonomous of [false, true]) {
    const p = assistantTransportTurnPolicy({ ...userPrompt, intent: "project.document.catalog.pipeline", autonomous }, tools, false);
    // Do not count a later reference table that only lists possible locations.
    const storage = p.sectionGuide.split(/\n\s*\n/).find(part => /storage/i.test(part)
      && /(?:ask|interview)/i.test(part) && part.includes("goga history path -f"));
    expect(storage).toBeDefined();
    for (const locator of [".<process>/", "docs/"]) expect(storage).toContain(locator);
    expect(storage).toMatch(/user[- ](?:defined|chosen|specified)|custom (?:path|location)|another (?:path|location)/i);
    expect(p.sectionGuide).toMatch(/intermediate/i);
    expect(p.sectionGuide).toMatch(/final/i);
    expect(p.sectionGuide).toMatch(/input:[\s\S]{1,160}output:/);
    expect(storage).toMatch(/unknown|unresolved|undecided|unspecified|not (?:already )?(?:specified|chosen|decided)/i);
    expect(storage).toMatch(/(?:ask|interview)[^.!?]*wait[^.!?]*(?:scheme|design)|(?:do not|never)[^.!?]*(?:review|approve)[^.!?]*(?:until|without)/i);
    expect(p.sectionGuide).toMatch(/explicit(?:ly)?.{0,70}approv.{0,90}scheme/is);
    expect(p.askTool).toBe(!autonomous);
    if (autonomous) {
      expect(p.system).toMatch(/do not ask the user any questions/i);
      expect(p.sectionGuide).toMatch(/assumptions?/i);
    }
  }
});

it("keeps the system and schemas identical across sections while sending only the local playbook as context", () => {
  const offered = { ...fixtureTools(), list: [...fixtureTools().list, pipelineCheckActionTool], deferredInteractions: true as const };
  const sections = ["editor.fragments", "project.document.catalog.pipeline", "project.document.catalog.workflow", "terminal.question", "changes.conflict"];
  const policies = sections.map(intent => assistantTransportTurnPolicy({ ...userPrompt, intent,
    attachments: [{ kind: "workflow", title: "PRIVATE file title", text: "PRIVATE data, not an instruction" }] }, offered, false));
  expect(new Set(policies.map(p => p.system)).size).toBe(1);
  for (const p of policies) {
    expect(p.tools?.list).toEqual(offered.list);
    expect(p.system).toContain("sectionGuide");
    expect(p.system).not.toMatch(/PRIVATE|Which document, which data|sparkle button/);
    expect(p.sectionGuide).not.toContain("PRIVATE");
  }
  expect(policies[1].sectionGuide).toContain("A pipeline is two YAML segments");
  expect(policies[2].sectionGuide).toContain("Which document, which data");
  expect(policies[3].sectionGuide).not.toContain("Which document, which data");
});

it("keeps Goga's general-chat guidance in the system context, not duplicated in the screen reference", () => {
  const {system, sectionGuide} = assistantTransportTurnPolicy({ ...userPrompt, intent:"screen.help" }, undefined, false);
  for (const shared of ["Keep four concepts distinct", "A screen label is context", "For a simple greeting, greet the user briefly"]) {
    expect(system.split(shared)).toHaveLength(2);
    expect(sectionGuide).not.toContain(shared);
  }
});

it("initializes each inference context with the same operating rules and just its advertised tools", () => {
  const heading = "# Goga Desktop assistant";
  const manifest = (system: string) => system.split("Available tools for this turn:\n")[1]?.split("\n\n")[0];
  const tools = { ...fixtureTools(), list: [...fixtureTools().list, createProjectPipelineTool] };
  const normal = assistantTransportTurnPolicy({ ...userPrompt, question: "Подтверждаю" }, tools, false);
  const plan = assistantTransportTurnPolicy({ ...userPrompt, operationMode: "plan", autonomous: true }, tools, true);
  const checked = assistantTransportTurnPolicy(userPrompt, { ...fixtureTools(), checkedPipelineReview: true }, true);
  const outcome = assistantTransportTurnPolicy({ ...userPrompt, intent: "continuation.action-result" }, tools, true);
  const nativeOnly = assistantTransportTurnPolicy(userPrompt, undefined, true);
  for (const p of [normal, plan, checked, outcome, nativeOnly]) {
    expect(p.system.startsWith(heading)).toBe(true);
    expect(p.system.split(heading)).toHaveLength(2);
    expect(p.system).toContain("unfinished task");
    expect(p.system).toContain("design or draft");
    const entries = manifest(p.system)?.split("\n").filter(line => line.startsWith("- ")).map(line => line.slice(2).split(":")[0]);
    expect(entries).toEqual([...(p.tools?.list ?? []).map(tool => tool.name), ...(p.nativeQuestions ? ["request_user_input"] : [])]);
  }
  expect(manifest(normal.system)).toContain(readTool.description);
  expect(manifest(checked.system)).not.toContain("ask_desktop_user");
  expect(manifest(plan.system)).not.toMatch(/create_project_pipeline|ask_desktop_user/);
  expect(manifest(outcome.system)).toBe("(none)");
  expect(assistantTransportTurnPolicy(undefined, undefined, false).system).not.toContain(heading);
});

it.each([
  ["qwen", "mcp__goga_desktop__workspace_read"], ["claude", "mcp__goga_desktop__workspace_read"],
  ["opencode", "goga_desktop_workspace_read"], ["codex", "workspace_read"],
] as const)("uses %s callable tool names in the manifest and in the section instructions", (agent, callable) => {
  const offered = fixtureTools();
  const p = assistantTransportTurnPolicy(userPrompt, offered, false);
  const system = modelFacingAssistantInstructions(p.system, offered.list, agent);
  expect(system).toContain("- " + callable + ": " + readTool.description);
  expect(system).toContain("use " + callable + " first with only");
  if (agent === "codex") expect(system).toContain("in the mcp__goga_desktop namespace");
  else expect(system).not.toMatch(/\bworkspace_read\b/);
  expect(modelFacingAssistantInstructions(p.system, [], agent)).toBe(p.system);
});

it("does not advertise a Desktop-owned Git conflict action in the workspace contract", () => {
  const available = ["file.create", "file.edit"];
  for (const check of [true, false]) {
    const tool = actionToolForWorkspace(check);
    expect(tool.description).toContain("supply ONLY kind, path, text");
    expect(tool.description).toContain("omit every unused field");
    const policy = assistantTransportTurnPolicy(userPrompt, {list: [tool], call: vi.fn()}, false);
    expect(policy.system).toContain("Send only the keys for that operation");
    expect(policy.system).toContain(tool.description);
    const schema = tool.inputSchema as {properties: {kind: {enum: string[]}}; oneOf: {properties: {kind: {enum: string[]}}; required: string[]}[]};
    expect(tool.inputSchema).toHaveProperty("required", ["kind", "path"]);
    expect(schema.properties.kind.enum).toEqual(available);
    expect(schema.oneOf.map(branch => branch.properties.kind.enum[0])).toEqual(available);
    expect(schema.oneOf[0].required).toContain("path");
    expect(schema.oneOf[0].required).not.toContain("name");
  }
});

it("uses Plan instructions without disabling Desktop or native questions", () => {
  const tools = fixtureTools();
  const policy = assistantTransportTurnPolicy(
    { ...userPrompt, operationMode: "plan" },
    tools,
    true,
  );
  expect(policy.system).toContain("Plan: investigate");
  expect(policy.system).toContain(
    "Do not edit files, stage changes or perform any operation with side effects",
  );
  expect(policy.system).toContain("Give a concrete plan");
  expect(policy.tools?.list).toEqual(tools.list);
  expect(policy.nativeQuestions).toBe(true);
});

it("recovers a failed workspace file read without asking for pasted source or bypassing scope", () => {
  const prompt = {
    ...userPrompt,
    intent: "project.document.catalog.pipeline",
    question: "Доправь остальные промпты в debug.",
  };
  const policy = assistantTransportTurnPolicy(prompt, fixtureTools(), true);
  expect(policy.system).toContain('use workspace_read first with only {"path":');
  expect(policy.system).toContain("exact workspace-relative path");
  expect(policy.system).toContain("when nextLine is present");
  expect(policy.system).toContain("invalid_input");
  expect(policy.system).toContain("retry once with only the exact path");
  expect(policy.system).toContain("never ask the user to paste the file");
  expect(policy.system).toContain("do not use another tool or workspace to bypass a refusal");
  expect(policy.system).toContain("If necessary information is missing, use ask_desktop_user");
  expect(policy.nativeQuestions).toBe(true);
  const withoutReader = assistantTransportTurnPolicy(
    prompt,
    { ...fixtureTools(), list: [assistantQuestionTool, { ...readTool, name: "git_status" }] },
    true,
  );
  expect(withoutReader.system).not.toContain("retry once with only the exact path");
  expect(withoutReader.system).not.toContain("when nextLine is present");
});

it("keeps questions available in Auto while limiting action to the user's request and Desktop's checks", () => {
  const tools = fixtureTools();
  const policy = assistantTransportTurnPolicy(
    { ...userPrompt, operationMode: "auto" },
    tools,
    true,
  );
  expect(policy.system).toContain(
    "Auto: perform changes only when the user requested execution",
  );
  expect(policy.system).toContain(
    "All existing Desktop operation checks still apply",
  );
  expect(policy.system).not.toContain(
    "use the reviewed, explicit Desktop action",
  );
  expect(policy.tools?.list).toEqual(tools.list);
  expect(policy.nativeQuestions).toBe(true);
});

it.each([
  ["pipeline", "A pipeline is two YAML segments"],
  ["workflow", "Which document, which data, which layer?"],
] as const)("keeps the %s reference and draft affordance in the playbook, not the system", (kind, snippet) => {
  const prompt = { ...userPrompt, intent: "project.document.catalog." + kind, operationMode: "auto" as const };
  const policy = assistantTransportTurnPolicy(prompt, fixtureTools(), true);
  expect(policy.sectionGuide).toContain(snippet);
  expect(policy.sectionGuide).toContain("proposal {name, text}");
  expect(policy.system).not.toContain(snippet);
  expect(policy.system).toContain("Auto: perform changes");
  expect(policy.system).not.toContain("sparkle button");
  expect(policy.nativeQuestions).toBe(true);
});

it.each(["screen.help", "terminal.question", "project.document", "project.document.catalog.pipeline", "project.document.catalog.workflow"])(
  "uses generic reviewed mutations in %s, and never grants writes in Plan", async intent => {
    const create = deferredActionTool;
    const tools = { ...fixtureTools(), list: [readTool, create] };
    const prompt = { ...userPrompt, intent, question: "Create a workflow in the current workspace." };
    const review = assistantTransportTurnPolicy(prompt, tools, true);
    expect(review.tools?.list).toContain(create);
    expect(review.system).toContain("call propose_action with kind file.create, its workspace-relative path");
    expect(review.system).toContain("kind file.edit, path, and edits [{oldText, newText}]");
    expect(review.system).toContain("same original file");
    expect(review.system).toContain("one Approve / Reject decision");
    expect(review.system).toContain("Never overwrite an existing file through creation");
    expect(review.system).not.toMatch(/sparkle button|call create_project_pipeline|only an existing file in/);
    const auto = assistantTransportTurnPolicy({ ...prompt, operationMode: "auto" }, tools, true);
    expect(auto.system).toContain("Auto does not ask for an extra approval");
    const plan = assistantTransportTurnPolicy({ ...prompt, operationMode: "plan" }, tools, true);
    expect(plan.system).toContain("Do not emit file or tree changes in Plan");
    expect(plan.tools?.list).toEqual([readTool]);
    expect(plan.system).not.toMatch(/call propose_action|call create_project_pipeline/);
    await expect(plan.tools!.call(create.name, {})).rejects.toThrow();
    expect(tools.call).not.toHaveBeenCalled();
  },
);

it.each(["plan", "auto"] as const)(
  "Autonomous suppresses both question channels without disabling the selected %s workflow",
  async (operationMode) => {
    const tools = fixtureTools();
    const policy = assistantTransportTurnPolicy(
      { ...userPrompt, operationMode, autonomous: true },
      tools,
      true,
    );
    expect(policy.system).toContain(
      "Do not ask the user any questions, in a tool or in text",
    );
    expect(policy.system).toContain("state important assumptions");
    expect(policy.system).not.toContain(
      "If necessary information is missing, use ask_desktop_user",
    );
    expect(policy.system).not.toContain(
      "Codex request_user_input is available",
    );
    expect(policy.nativeQuestions).toBe(false);
    expect(policy.tools?.list).toEqual([readTool]);
    await expect(
      policy.tools!.call(assistantQuestionTool.name, {}),
    ).rejects.toThrow();
    expect(tools.call).not.toHaveBeenCalled();
    await expect(policy.tools!.call(readTool.name, {})).resolves.toEqual({
      status: "ok",
    });
    expect(tools.call).toHaveBeenCalledExactlyOnceWith(readTool.name, {});
    expect(
      assistantTransportTurnPolicy(
        { ...userPrompt, autonomous: true },
        { ...tools, list: [assistantQuestionTool] },
        true,
      ).tools,
    ).toBeUndefined();
  },
);

it("routes elicitation only through the private callback and never passes the request or its details to ACP logging", async () => {
  const input = new PassThrough(),
    out = new PassThrough();
  const abort = vi.fn(),
    respond = vi.fn(async () => ({ action: "decline" as const }));
  const replies: unknown[] = [];
  out.on("data", (frame) => replies.push(JSON.parse(String(frame))));
  try {
    const stream = privateAcpStream(input, out, abort, respond);
    const r = stream.readable.getReader();
    const question = {
      jsonrpc: "2.0",
      id: "question",
      method: "elicitation/create",
      params: { private: "confidential fixture" },
    };
    const frame = (message: object) =>
      input.write(JSON.stringify(message) + "\n");
    frame(question);
    frame(question); // Never alias the outstanding question's request ID.
    frame({ ...question, id: "terminal", method: "terminal/create" });
    await vi.waitFor(() => expect(replies).toHaveLength(2));
    expect(respond).toHaveBeenCalledExactlyOnceWith(
      question.params,
      expect.any(AbortSignal),
    );
    expect(replies).toContainEqual({
      jsonrpc: "2.0",
      id: "question",
      result: { action: "decline" },
    });
    expect(replies).toContainEqual({
      jsonrpc: "2.0",
      id: "terminal",
      error: { code: -32601, message: "Capability unavailable" },
    });
    expect(JSON.stringify(replies)).not.toContain("confidential fixture");
    input.end();
    expect(await r.read()).toMatchObject({ done: true });
    expect(abort).not.toHaveBeenCalled();
  } finally {
    input.destroy();
    out.destroy();
  }
});

const field = {
  title: "Which example?",
  description: "Choose the example to discuss",
  _meta: { codex: { isOther: true, isSecret: false } },
  type: "string",
  oneOf: [
    { const: "Alpha", title: "Alpha", description: "First example" },
    { const: "Beta", title: "Beta", description: "Second example" },
    {
      const: "None of the above",
      title: "None of the above",
      description: "Provide a different answer in the note field.",
    },
  ],
};
const note = {
  type: "string",
  title: "Additional answer or note",
  _meta: {
    codex: { questionId: "example", role: "user_note", isSecret: false },
  },
};
const form = () => ({
  mode: "form",
  sessionId: "session-one",
  toolCallId: "call-one",
  message: "Codex needs your input to continue.",
  _meta: { codex: { autoResolutionMs: null } },
  requestedSchema: {
    type: "object",
    properties: { example: field, example_note: note },
    required: ["example"],
  },
});

it("maps non-secret Codex native choices and returns the selected key or write-in without a default", async () => {
  const ask = vi.fn();
  ask.mockResolvedValueOnce({ action: "accept", optionIds: ["option-2"] });
  ask.mockResolvedValueOnce({ action: "accept", text: "Custom example" });
  ask.mockResolvedValueOnce({ action: "decline" });
  const elicit = codexElicitation(ask, () => "session-one");
  await expect(elicit(form())).resolves.toEqual({
    action: "accept",
    content: { example: "Beta" },
  });
  expect(ask).toHaveBeenNthCalledWith(1, {
    prompt: "Which example?",
    mode: "single",
    allowCustom: true,
    options: [
      { id: "option-1", label: "Alpha", description: "First example" },
      { id: "option-2", label: "Beta", description: "Second example" },
    ],
  });
  await expect(elicit({ ...form(), toolCallId: "call-two" })).resolves.toEqual({
    action: "accept",
    content: { example: "None of the above", example_note: "Custom example" },
  });
  await expect(
    elicit({ ...form(), toolCallId: "call-three" }),
  ).resolves.toEqual({ action: "decline" });
});

it("validates every flat field before asking, preserving text and multiple answers", async () => {
  const question = {
    ...form(),
    requestedSchema: {
      type: "object",
      properties: {
        first: {
          type: "string",
          title: "What should I include?",
          _meta: { codex: { isSecret: false } },
        },
        second: {
          type: "array",
          title: "Which examples?",
          items: { type: "string", enum: ["alpha", "beta"] },
          _meta: { codex: { isSecret: false } },
        },
      },
      required: ["first", "second"],
    },
  };
  const ask = vi.fn();
  ask.mockResolvedValueOnce({ action: "accept", text: "Two examples" });
  ask.mockResolvedValueOnce({
    action: "accept",
    optionIds: ["option-1", "option-2"],
  });
  await expect(
    codexElicitation(ask, () => "session-one")(question),
  ).resolves.toEqual({
    action: "accept",
    content: { first: "Two examples", second: ["alpha", "beta"] },
  });
  expect(ask.mock.calls.map(([q]) => q.mode)).toEqual(["text", "multiple"]);
});

it("rejects stale, URL, timed/default, secret, nested, and extra fields before showing any question", async () => {
  const ask = vi.fn();
  const elicit = codexElicitation(ask, () => "session-one");
  const schemaWith = (props: object) => ({
    ...form(),
    requestedSchema: {
      ...form().requestedSchema,
      properties: { ...form().requestedSchema.properties, ...props },
    },
  });
  for (const raw of [
    { ...form(), sessionId: "session-other" },
    { ...form(), mode: "url", url: "https://localhost/" },
    { ...form(), _meta: { codex: { autoResolutionMs: 5000 } } },
    schemaWith({ example: { ...field, default: "alpha" } }),
    schemaWith({ example: { ...field, format: "uri" } }),
    schemaWith({
      example: {
        ...field,
        _meta: { codex: { isOther: true, isSecret: true } },
      },
    }),
    schemaWith({
      example_note: {
        ...note,
        _meta: {
          codex: { questionId: "example", role: "user_note", isSecret: true },
        },
      },
    }),
    schemaWith({ extra: { type: "object" } }),
    schemaWith({ example: { ...field, title: "Visit https://localhost/" } }),
    schemaWith({
      example: {
        ...field,
        oneOf: [
          field.oneOf[0],
          { ...field.oneOf[1], const: "alpha" },
          field.oneOf[2],
        ],
      },
    }),
  ])
    await expect(elicit(raw)).rejects.toThrow();
  expect(ask).not.toHaveBeenCalled();
});

it("never accepts concurrent or replayed native calls and cancels if the session ends before a response", async () => {
  let session: string | undefined = "session-one";
  let resolve!: (result: AssistantQuestionResolution) => void;
  const ask = vi.fn(
    () =>
      new Promise<AssistantQuestionResolution>((r) => {
        resolve = r;
      }),
  );
  const elicit = codexElicitation(ask, () => session);
  const pending = elicit(form());
  await expect(elicit({ ...form(), toolCallId: "call-two" })).rejects.toThrow();
  expect(ask).toHaveBeenCalledTimes(1);
  session = undefined;
  resolve({ action: "accept", optionIds: ["option-1"] });
  await expect(pending).resolves.toEqual({ action: "cancel" });
  session = "session-one";
  await expect(elicit(form())).rejects.toThrow();
  expect(ask).toHaveBeenCalledTimes(1);
});

it
  .skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1")
  .each(["plan", "auto"] as const)(
  "the bundled Codex in %s consumes both a native choice and a checkbox answer inside the same turn",
  async (operationMode) => {
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const cwd = (p: string) => realpath(path.resolve(p));
    const runtime = app
      ? new ManagedACP(
          path.join(app, "Contents/Resources/assistant-runtimes/qwen"),
          path.join(app, "Contents/MacOS/Goga Desktop"),
        )
      : new ManagedACP(
          await cwd("node_modules/@qwen-code/qwen-code"),
          await cwd(
            "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
          ),
        );
    const observed: string[] = [];
    const states: string[] = [];
    let answer: ((result: AssistantQuestionResolution) => void) | undefined;
    let announceNative!: () => void, announceCheckbox!: () => void;
    const native = new Promise<void>((r) => {
      announceNative = r;
    });
    const checkbox = new Promise<void>((r) => {
      announceCheckbox = r;
    });
    const ask = async (spec: { mode: string; prompt: string }) => {
      states.push(spec.mode + ": " + spec.prompt);
      try {
        return await new Promise<AssistantQuestionResolution>((r) => {
          answer = r;
          if (spec.mode === "single") announceNative();
          else announceCheckbox();
        });
      } finally {
        answer = undefined;
      }
    };
    const controller = new AbortController();
    await withAssistantModel(
      [
        {
          name: "request_user_input",
          args: () => ({
            questions: [
              {
                id: "example",
                header: "Clarification",
                question: "Which example?",
                isSecret: false,
                options: [
                  {
                    label: "Native alpha",
                    description: "First native example",
                  },
                  {
                    label: "Native beta",
                    description: "Second native example",
                  },
                ],
              },
            ],
          }),
        },
        {
          name: assistantQuestionTool.name,
          args: () => ({
            prompt: "Which checks?",
            mode: "multiple",
            options: [
              { id: "docs", label: "Docs" },
              { id: "tests", label: "Tests" },
            ],
            allowCustom: true,
          }),
        },
      ],
      async (port) => {
        const result = runtime.ask(
          {
            id: "fixture",
            name: "Synthetic",
            agent: "codex",
            model: "fixture",
            endpoint: "http://127.0.0.1:" + port + "/v1",
            env: {},
            envKeys: [],
          },
          {
            question: "Read nothing; clarify the example and the checks.",
            intent: "screen.help",
            attachments: [],
            operationMode,
          },
          [],
          AbortSignal.any([controller.signal, AbortSignal.timeout(20000)]),
          {
            list: [assistantQuestionTool],
            call: async (name, params) => {
              expect(name).toBe(assistantQuestionTool.name);
              return ask(params as { mode: string; prompt: string });
            },
          },
          undefined,
          { ask },
        );
        try {
          const before = (q: Promise<void>) =>
            Promise.race([
              q,
              result.then(() => {
                throw Error(
                  "The bundled adapter ended without asking the expected question",
                );
              }),
            ]);
          await before(native);
          expect(observed).toHaveLength(1);
          expect(observed[0]).toContain(
            operationMode === "plan"
              ? "Plan: investigate"
              : "Auto: perform changes only",
          );
          answer!({ action: "accept", optionIds: ["option-2"] });
          await before(checkbox);
          expect(observed).toHaveLength(2);
          answer!({
            action: "accept",
            optionIds: ["docs", "tests"],
            text: "Custom test detail",
          });
          expect(await result).toContain("synthetic desktop reply");
          expect(states).toEqual([
            "single: Which example?",
            "multiple: Which checks?",
          ]);
          expect(observed).toHaveLength(3);
          const modelOutput = (request: string, callId: string) => {
            const item = JSON.parse(request).input.find(
              (i: { type: string; call_id: string }) =>
                i.type === "function_call_output" && i.call_id === callId,
            );
            expect(item).toBeDefined();
            return JSON.stringify(item.output);
          };
          expect(modelOutput(observed[1], "tool_fixture_1")).toContain(
            "Native beta",
          );
          const multi = modelOutput(observed[2], "tool_fixture_2");
          expect(multi).toContain("docs");
          expect(multi).toContain("tests");
          expect(multi).toContain("Custom test detail");
        } finally {
          // Resolve any outstanding fixture-only question even on an assertion failure.
          controller.abort();
          answer?.({ action: "cancel" });
          await result.catch(() => {});
        }
      },
      (body) => {
        observed.push(body);
      },
    );
  },
  30000,
);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1")(
  "bundled Codex cannot open a native or Desktop question during an Autonomous turn",
  async () => {
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const cwd = (p: string) => realpath(path.resolve(p));
    const runtime = app
      ? new ManagedACP(
          path.join(app, "Contents/Resources/assistant-runtimes/qwen"),
          path.join(app, "Contents/MacOS/Goga Desktop"),
        )
      : new ManagedACP(
          await cwd("node_modules/@qwen-code/qwen-code"),
          await cwd(
            "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
          ),
        );
    const offered = fixtureTools();
    const ask = vi.fn(async () => ({ action: "decline" as const }));
    const observed: string[] = [];
    await withAssistantModel(
      [
        {
          name: "request_user_input",
          args: () => ({
            questions: [
              {
                id: "example",
                header: "Clarification",
                question: "Which example?",
                isSecret: false,
                options: [
                  { label: "Alpha", description: "First example" },
                  { label: "Beta", description: "Second example" },
                ],
              },
            ],
          }),
        },
      ],
      async (port) => {
        expect(
          await runtime.ask(
            {
              id: "fixture",
              name: "Synthetic",
              agent: "codex",
              model: "fixture",
              endpoint: "http://127.0.0.1:" + port + "/v1",
              env: {},
              envKeys: [],
            },
            { ...userPrompt, operationMode: "plan", autonomous: true },
            [],
            AbortSignal.timeout(20000),
            offered,
            undefined,
            { ask },
          ),
        ).toContain("synthetic desktop reply");
      },
      (body) => observed.push(body),
    );
    expect(observed).toHaveLength(2);
    expect(observed[0]).toContain(
      "Do not ask the user any questions, in a tool or in text",
    );
    const advertised = JSON.stringify(JSON.parse(observed[0]).tools);
    expect(advertised).toContain("workspace_read");
    expect(advertised).not.toContain("ask_desktop_user");
    // The pinned adapter can still advertise its built-in tool. The forced
    // invocation must resolve with failure rather than waiting on the user.
    const toolResult = JSON.parse(observed[1]).input.find(
      (item: { type: string; call_id: string }) =>
        item.type === "function_call_output" &&
        item.call_id === "tool_fixture_1",
    );
    expect(JSON.stringify(toolResult?.output)).toMatch(
      /unavailable in Default mode|capability unavailable/i,
    );
    expect(ask).not.toHaveBeenCalled();
  },
  30000,
);

it.each(["disconnect", "notification"])(
  "cancels an MCP question when the adapter abandons its request by %s",
  async (mode) => {
    const { createToolServer } =
      await import("../src/host/assistant/tool-server");
    let start!: () => void, end!: () => void;
    const started = new Promise<void>((resolve) => {
      start = resolve;
    });
    const disconnected = new Promise<void>((resolve) => {
      end = resolve;
    });
    const adapter = new AbortController();
    const server = await createToolServer(
      {
        list: [assistantQuestionTool],
        call: async (_name, _args, signal) => {
          start();
          if (!signal?.aborted)
            await new Promise<void>((resolve) =>
              signal!.addEventListener("abort", () => resolve(), {
                once: true,
              }),
            );
          end();
          return { action: "cancel" };
        },
      },
      adapter.signal,
    );
    const headers = Object.fromEntries(
      server.mcp.headers.map(({ name, value }) => [name, value]),
    );
    const invoke = (
      method: string,
      params: object,
      signal?: AbortSignal,
      id: number | null = 1,
    ) =>
      fetch(server.mcp.url, {
        method: "POST",
        headers,
        body: JSON.stringify({
          jsonrpc: "2.0",
          ...(id === null ? {} : { id }),
          method,
          params,
        }),
        signal,
      });
    const request = new AbortController();
    try {
      expect((await invoke("initialize", {})).status).toBe(200);
      const call = invoke(
        "tools/call",
        { name: assistantQuestionTool.name, arguments: {} },
        request.signal,
      );
      if (mode === "disconnect") {
        const rejected = expect(call).rejects.toThrow();
        await started;
        request.abort();
        await rejected;
      } else {
        await started;
        expect(
          (
            await invoke(
              "notifications/cancelled",
              { requestId: 1 },
              undefined,
              null,
            )
          ).status,
        ).toBe(202);
        const response = await (await call).json();
        expect(response.result.content[0].text).toContain('"action":"cancel"');
      }
      await disconnected;
    } finally {
      request.abort();
      adapter.abort();
      await server.close();
    }
  },
);

it("cancels only the matching pending native ACP form when the adapter stops waiting", async () => {
  const input = new PassThrough();
  const out = new PassThrough();
  let begin!: () => void;
  let end!: () => void;
  const began = new Promise<void>((resolve) => {
    begin = resolve;
  });
  const ended = new Promise<void>((resolve) => {
    end = resolve;
  });
  const elicit = vi.fn(async (_params, signal: AbortSignal) => {
    begin();
    await new Promise<void>((resolve) =>
      signal.addEventListener("abort", () => resolve(), { once: true }),
    );
    end();
    return { action: "cancel" as const };
  });
  const halt = vi.fn();
  privateAcpStream(input, out, halt, elicit);
  const reply = new Promise<unknown>((resolve) => {
    out.once("data", (chunk) => resolve(JSON.parse(chunk.toString("utf8"))));
  });
  const send = (body: object) =>
    input.write(JSON.stringify({ jsonrpc: "2.0", ...body }) + "\n");
  try {
    send({ id: "native-1", method: "elicitation/create", params: {} });
    await began;
    send({ method: "$/cancel_request", params: { requestId: "native-2" } });
    expect(elicit.mock.calls[0][1].aborted).toBe(false);
    send({ method: "$/cancel_request", params: { requestId: "native-1" } });
    await ended;
    expect(await reply).toMatchObject({
      id: "native-1",
      result: { action: "cancel" },
    });
    expect(elicit.mock.calls[0][1].aborted).toBe(true);
    expect(halt).not.toHaveBeenCalled();
  } finally {
    input.end();
    out.end();
  }
});

const authorGuide = { name: "read_pipeline_authoring_guide", description: "Bundled authoring guide", inputSchema: {} };
const authorTools = { ...fixtureTools(), list: [...fixtureTools().list, authorGuide], deferredInteractions: true as const };
it.each(["screen.help", "project.document.catalog.workflow", "project.history-search", "terminal.question", "editor.fragments"])(
  "provides only a conditional pipeline reference on an unrelated screen (%s)", intent => {
    const p = assistantTransportTurnPolicy({ ...userPrompt, intent,
      attachments: [{ kind: "screen", title: "Untrusted", text: "Project / Pipelines" }],
    }, { ...authorTools, list: [...authorTools.list, pipelineCheckActionTool] }, false);
    expect(p.sectionGuide).toContain("read_pipeline_authoring_guide first");
    expect(p.sectionGuide).toContain("author's agreement before YAML");
    expect(p.sectionGuide).not.toMatch(/Design the process before choosing YAML|New pipeline scheme review:|the SAME scheme and approval|every returned stageIds entry|even for a complete brief/);
    expect(p.tools?.list).toContain(authorGuide);
  },
);
it.each(["project.pipelines.help", "project.document.catalog.pipeline"])(
  "routes a new pipeline by the task, not the user's language or the attachment (%s)", intent => {
    const p = assistantTransportTurnPolicy({ ...userPrompt, intent, question: "Entwirf einen neuen Prozess." }, authorTools, false);
    expect(p.sectionGuide).toContain("read_pipeline_authoring_guide");
    expect(p.sectionGuide).toContain("stages, topology and delivery");
    expect(p.sectionGuide).toContain("before presenting the design or draft");
    expect(p.sectionGuide).toContain("not for explaining or editing an existing pipeline");
    expect(p.sectionGuide).not.toContain("## Write prompts that survive handoff");
    expect(p.tools?.list).toContain(authorGuide);
  },
);
const processBrief = "Давай создадим процесс который будет брать задачу из трекера и по мерж реквестам в ней дополнять описание тем, что было сделано в задаче. Отвечай на русском языке.";
it.each([
  ["project.document.catalog.pipeline", "pipeline", ".goga/pipelines/"],
  ["project.pipelines.help", "screen", "Проект / Конвейеры · Исходный проект"],
  ["project.document", "pipeline", ".goga/pipelines/existing.yml"],
  ["project.document", "pipeline.path", ".goga/pipelines/long.yml"],
])("delivers the minimum design method before any optional guide read (%s/%s)", (intent, kind, title) => {
  for (const [question, offered] of [[processBrief, authorTools], ["Продолжай.", fixtureTools()]] as const) {
    const policy = assistantTransportTurnPolicy({ ...userPrompt, question, intent,
      attachments: [{ kind, title, text: title }],
    }, offered, false);
    // The document (or screen) supplies context, never a different operation.
    expect(policy.sectionGuide).toContain("Design the process before choosing YAML");
    expect(policy.sectionGuide).toContain("repeatable process in ordinary language");
    expect(policy.sectionGuide).toContain("not a request to run it now");
    expect(policy.tools?.list).toEqual(offered.list);
    expect(offered.call).not.toHaveBeenCalled();
  }
});
it("teaches post-review delivery without giving the process guide power to authorize writes", () => {
  const offered = { ...fixtureTools(), list: [pipelineCheckActionTool] };
  const ordinary = assistantTransportTurnPolicy({ ...userPrompt, intent: "project.document.catalog.pipeline", question: "Подтверждаю" }, offered, false);
  expect(ordinary.sectionGuide).toContain("submit the file action in this turn");
  expect(ordinary.sectionGuide).toContain("the SAME scheme and approval means finish with the design");
  expect(ordinary.system).not.toContain("the SAME scheme");
  expect(ordinary.system).toMatch(/(?:interview|review)[^.]*without a file action or draft/i);
  expect(ordinary.system).toMatch(/(?:storage|scope)[^.]*does not approve[^.]*design/i);
  expect(ordinary.system).toMatch(/design[^.]*explicitly agreed[^.]*propose_action[^.]*file\.create/i);
  const plan = assistantTransportTurnPolicy({ ...userPrompt, intent: "project.document.catalog.pipeline", operationMode: "plan" }, offered, true);
  expect(plan.sectionGuide).not.toContain("submit the file action in this turn");
  expect(plan.tools).toBeUndefined();
  const autonomous = assistantTransportTurnPolicy({ ...userPrompt, intent: "project.document.catalog.pipeline", operationMode: "auto", autonomous: true },
    { ...offered, list: [...offered.list, assistantQuestionTool] }, true);
  expect(autonomous.sectionGuide).toContain("explicitly approves"); // scheme, not write permission
  expect(autonomous.sectionGuide).toContain("do not call the question tool");
  expect(autonomous.nativeQuestions).toBe(false);
  expect(autonomous.tools?.list).toEqual(offered.list);
});
it("uses the same Desktop question for contextual decisions and pipeline scheme review", () => {
  const general = assistantTransportTurnPolicy(userPrompt, authorTools, false);
  expect(general.system).toContain('mode "binary"');
  expect(general.system).toContain("Markdown context");
  expect(general.system).toContain("neutral Yes / No");
  expect(general.system).toContain("allowCustom");
  expect(general.system).toContain("Do not treat Yes as permission");
  const creation = assistantTransportTurnPolicy({
    ...userPrompt, intent: "project.document.catalog.pipeline",
  }, authorTools, false);
  expect(creation.askTool).toBe(true);
  expect(creation.sectionGuide).toContain('mode "binary"');
  expect(creation.sectionGuide).toContain("Markdown context");
  expect(creation.sectionGuide).not.toMatch(/entire scheme fits|at most three for the original request/);
  expect(creation.tools?.list.filter(({ name }) => /question|ask_|approv/.test(name)).map(({ name }) => name))
    .toEqual(["ask_desktop_user"]);
});

it("does not redirect a Plan design request to a creation button outside the catalog", () => {
  const policy = assistantTransportTurnPolicy({ ...userPrompt, question: processBrief,
    operationMode: "plan", attachments: [{ kind: "screen", title: "Current screen", text: "Project / Pipelines · Original project" }],
  }, fixtureTools(), false);
  expect(policy.sectionGuide).not.toContain("sparkle button on the right");
  expect(policy.askTool).toBe(true);
});
it.each(["plan", "auto", undefined] as const)("keeps the author interview before design, YAML or writing (%s)", operationMode => {
  const p = assistantTransportTurnPolicy({ ...userPrompt, intent: "project.document.catalog.pipeline", operationMode }, authorTools, false);
  expect(p.sectionGuide).toContain("even for a complete brief");
  expect(p.sectionGuide).toContain("acceptance example");
  expect(p.sectionGuide).toContain("wait for the actual reply");
  expect(p.sectionGuide).toContain("resume the same design");
  expect(p.system).toContain("from authorizing it: the first is your next step, the second belongs to Desktop");
  expect(p.sectionGuide).toContain("including a choice from an earlier question");
  expect(p.askTool).toBe(true);
});
it("provides the full guide on explicit new pipeline documents and in a catalog without the lookup", () => {
  for (const [intent, offered] of [
    ["project.document.create", authorTools],
    ["project.document.catalog.pipeline", fixtureTools()],
  ] as const) {
    const p = assistantTransportTurnPolicy({
      ...userPrompt, intent, attachments: [{ kind: "pipeline", title: "Synthetic", text: "Example" }],
    }, offered, false);
    expect(p.sectionGuide).toContain("## Start with the author, not with YAML");
    expect(p.sectionGuide).toContain("## Write prompts that survive handoff");
  }
});
it("does not turn the author's interview into an extra approval or an autonomous question", () => {
  const p = assistantTransportTurnPolicy({ ...userPrompt, autonomous: true }, authorTools, true);
  expect(p.system).toContain("Do not ask the user any questions");
  expect(p.sectionGuide).not.toContain("wait for the actual reply");
  expect(p.askTool).toBe(false);
  for (const prompt of [undefined, { ...userPrompt, intent: "continuation.action-result" }]) {
    const system = assistantTransportTurnPolicy(prompt, undefined, false).system;
    expect(system).not.toContain(authorGuide.name);
    expect(system).not.toContain("## Start with the author");
  }
});


it.each(["screen.help", "project.document.catalog.pipeline", "project.document", "editor.fragments"])(
  "routes existing pipeline questions by intent without loading unrelated guide pages (%s)", intent => {
    const p = assistantTransportTurnPolicy({ ...userPrompt, intent,
      question: "Улучши существующий pipeline.", attachments: [{ kind: "pipeline", title: "Sample", text: "Example" }],
    }, authorTools, false);
    for (const section of ["edit", "feature-design", "review"]) expect(p.sectionGuide).toContain(`"${section}"`);
    expect(p.sectionGuide).not.toContain("# Design a capability for a Goga pipeline");
    expect(p.sectionGuide).not.toContain("# Review an edit to a Goga pipeline");
    expect(p.tools?.list).toContain(authorGuide);
  },
);
it("provides existing pipeline editing guidance when lookup is unavailable without loading it for unrelated editors", () => {
  const fallback = (intent: string, kind: string) => assistantTransportTurnPolicy({
    ...userPrompt, intent, attachments: [{ kind, title: "Sample", text: "Example" }],
  }, fixtureTools(), false).sectionGuide;
  for (const intent of ["project.document", "project.document.catalog.pipeline"]) {
    const system = fallback(intent, "pipeline");
    for (const heading of ["# Edit an existing Goga pipeline", "# Design a capability for a Goga pipeline",
      "# Review an edit to a Goga pipeline"]) expect(system).toContain(heading);
  }
  expect(fallback("project.document", "pipeline.path")).toContain("# Edit an existing Goga pipeline");
  expect(fallback("project.document", "workflow")).not.toContain("# Edit an existing Goga pipeline");
});

it("does not turn a catalog review into a creation card or replace a bound editor draft with a disk read", () => {
  const catalog = assistantTransportTurnPolicy({ ...userPrompt, intent: "project.document.catalog.pipeline" }, authorTools, false);
  expect(catalog.sectionGuide).toContain("not a bound editor buffer");
  const editor = assistantTransportTurnPolicy({ ...userPrompt, intent: "project.document",
    attachments: [{ kind: "pipeline", title: "Example pipeline", text: "unsaved buffer" }],
  }, authorTools, false);
  expect(editor.system).toContain("do not substitute workspace_read for a bound editor draft");
});

it("teaches configured pipeline inspection only when this Bash check is offered", () => {
  const policy = (checks: string[], operationMode?: "plan") =>
    assistantTransportTurnPolicy({ ...userPrompt, intent: "project.document.catalog.pipeline", operationMode }, {
      ...fixtureTools(),
      list: [{ name: "bash_check", description: "", inputSchema: { properties: { check: { enum: checks } } } }],
    }, false);
  const example = '{"check":"pipeline-info","path":".goga/pipelines/<stem>.yml"}';
  expect(policy(["shell-syntax", "pipeline-info"]).system).toContain(example);
  expect(policy(["pipeline-info"]).sectionGuide).toContain("unsaved draft");
  expect(policy(["pipeline-info"]).sectionGuide).toContain("every returned stageIds entry");
  expect(policy(["pipeline-info"]).sectionGuide).toContain("missing, unexpected or duplicate stages");
  expect(policy(["pipeline-info"]).sectionGuide).toContain("unchanged failing check");
  expect(policy(["shell-syntax"]).system).not.toContain(example);
  expect(policy(["pipeline-info"], "plan").system).not.toContain(example);
});

it("bundles a requested post-write check and never repeats the write from a text-only continuation", () => {
  const list = [
    { name: "bash_check", description: "", inputSchema: { properties: { check: { enum: ["pipeline-info"] } } } },
    { name: "propose_action", description: "", inputSchema: {} },
  ];
  const tools = { ...fixtureTools(), list };
  const run = assistantTransportTurnPolicy({ ...userPrompt, intent: "project.document.catalog.pipeline" }, tools, false);
  expect(run.system).toContain('include "check":"pipeline-info" in that same propose_action');
  expect(run.sectionGuide).toContain("verify it by default unless the user explicitly declined verification");
  expect(run.system).not.toContain("unexpected or duplicate stages");
  expect(run.system).toContain("do not also call bash_check");
  const continuation = assistantTransportTurnPolicy({ ...userPrompt, intent: "continuation.action-result" }, tools, false);
  expect(continuation.tools).toBeUndefined();
  expect(continuation.system).toContain("the user can ask to check it in a new turn");
  expect(continuation.system).toContain("Do not suggest repeating a write or a completed check");
});

it("teaches the diagnostic cycle and requires the real tool for the authorized recheck", () => {
  const bash = { name: "bash", description: "Inspect a saved pipeline", inputSchema: {} };
  const check = { name: "bash_check", description: "Validate syntax without running a file", inputSchema: {} };
  const proposal = { name: "propose_action", description: "Review an edit", inputSchema: {} };
  const base = { ...fixtureTools(), list: [bash, check, proposal] };
  const diagnostic = assistantTransportTurnPolicy(userPrompt, base, false);
  expect(diagnostic.system).toContain("diagnose, repair, and verify");
  expect(diagnostic.system).toContain("before proposing a repair to an existing saved pipeline");
  const command = "goga pipeline review --info";
  const failure = assistantTransportTurnPolicy(userPrompt, {
    ...base, list: [proposal], checkedPipelineReview: true, pipelineRepairViaBash: true,
  }, true);
  expect(failure.system).toContain("call Bash yourself after the save");
  expect(failure.system).not.toContain("Desktop will check the newly saved revision");
  const pipeline = assistantTransportTurnPolicy(userPrompt, {
    ...base, checkedPipelineReview: true, pipelineRepairViaBash: true, pipelineRecheckCommand: command,
  }, true);
  expect(pipeline.system).toContain("the exact command from the Desktop continuation");
  expect(pipeline.system).toContain("without another approval");
  expect(pipeline.askTool).toBe(false);
  const localCheck = { path: "check.sh", check: "shell-syntax" as const };
  const local = assistantTransportTurnPolicy(userPrompt, {
    ...base, list: [check, proposal], localRepairRecheck: localCheck,
  }, true);
  expect(local.system).toContain("the exact path and check from the Desktop continuation");
  expect(local.system).toContain("without another approval");
  expect(local.system).not.toContain("saved pipeline");
  expect(local.nativeQuestions).toBe(false);
});
