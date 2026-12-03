import { expect, it, vi } from "vitest";
import {
  readAssistantClosedAnswer,
  readAssistantLiveAnswer,
  subscribeAssistantLiveAnswer,
} from "../src/host/assistant/live-answer";
import { ClaudeAcpResponse } from "../src/host/assistant/claude-acp-response";
import { parseReply } from "../src/host/assistant/domain";

it("separates Claude progress from the final Markdown without permitting extras on a mixed reply", () => {
  const response = new ClaudeAcpResponse();
  const progress = "I will inspect the import chain.";
  const second = "The files agree.";
  const final = JSON.stringify({
    answer: "## Finding\n\nThe configured import failed.",
    proposal: { text: "not an approved draft" },
    sources: ["workspace-private"],
  });
  response.push("msg-1", progress);
  response.push("msg-2", second);
  response.push("msg-3", final.slice(0, 24));
  response.push("msg-3", final.slice(24));
  expect(response.preview()).toEqual([progress, second, final]);
  expect(response.raw()).toBe(progress + second + final); // native checkpoint compares literal replay only
  const wire = response.finish();
  expect(JSON.parse(wire)).toEqual({ answer: "## Finding\n\nThe configured import failed." });
  const visible = parseReply(wire, { question: "Check the import.", intent: "project.document.edit", attachments: [] });
  expect(visible.text).toBe("## Finding\n\nThe configured import failed.");
  expect(visible).not.toHaveProperty("proposal");
});

it("keeps one complete structured Claude reply compatible and safely decodes an inline trailer when IDs are absent", () => {
  const full = JSON.stringify({ answer: "The answer.\n\nSecond paragraph.", proposal: { text: "one valid structure" } });
  const clean = new ClaudeAcpResponse();
  clean.push(undefined, full);
  expect(clean.finish()).toBe(full);
  const fence = String.fromCharCode(96).repeat(3);
  const fenced = new ClaudeAcpResponse();
  fenced.push("progress", "I finished reading.");
  fenced.push("final", fence + "\n" + full + "\n" + fence);
  expect(JSON.parse(fenced.finish())).toEqual({ answer: "The answer.\n\nSecond paragraph." });
  const legacy = new ClaudeAcpResponse();
  legacy.push(undefined, "The observed symptom did not explain the cause.");
  legacy.push(undefined, full);
  expect(JSON.parse(legacy.finish())).toEqual({ answer: "The answer.\n\nSecond paragraph." });

  const broken = new ClaudeAcpResponse();
  broken.push(undefined, 'Checked the source.{"answer":"Do not recover unclosed mixed payload.","proposal":');
  expect(broken.finish()).toBe("Checked the source.");
});

it("does not mistake Markdown code examples for a Claude reply envelope", () => {
  const fence = String.fromCharCode(96).repeat(3);
  for (const markdown of [
    `A Markdown example.\n\n${fence}json\n{"answer":"example, not chat text"}\n${fence}\n\nThe actual next paragraph.`,
    `A Markdown example.\n\n> ${fence}json\n> {"answer":"quoted example"}\n> ${fence}\n\nThe next paragraph.`,
    `${fence}json\n{"answer":"standalone code example"}\n${fence}\n\nContinue reading here.`,
    `Use ${String.fromCharCode(96)}{"answer":"inline example"}${String.fromCharCode(96)}.\n\nPlain explanation.`,
    '    {"answer":"indented code example"}\n\nKeep the indented code block and this explanation.',
  ]) {
    const response = new ClaudeAcpResponse();
    response.push("progress-message", "Inspecting the fixture.");
    response.push("final-message", markdown);
    expect(parseReply(response.finish(), { question: "Show an example.", intent: "screen.help", attachments: [] })
      .text).toBe("Inspecting the fixture.\n\n" + markdown);
  }
});

it("previews safe inline code in plain Claude messages without revealing fenced payloads", () => {
  vi.useFakeTimers();
  try {
    const response = new ClaudeAcpResponse();
    const publish = vi.fn();
    const preview = subscribeAssistantLiveAnswer(() => response.preview(), publish, [], { inlineCode: true });
    const tick = String.fromCharCode(96);
    response.push("first", "Two facts. **My " + tick + "fixture");
    preview.update();
    vi.advanceTimersByTime(80);
    expect(publish).toHaveBeenLastCalledWith("Two facts. **My");
    response.push("first", "-a" + tick + " inspection passed.**");
    response.push("second", "The whole " + tick + "fixture-b" + tick + " file was unavailable. ");
    preview.update();
    vi.advanceTimersByTime(80);
    expect(publish).toHaveBeenLastCalledWith("Two facts. **My " + tick + "fixture-a" + tick + " inspection passed.**\n\n" +
      "The whole " + tick + "fixture-b" + tick + " file was unavailable.");
    response.push("second", "\n\n" + tick.repeat(3) + "json\n{\"proposal\": {\"text\":\"PRIVATE\"}}");
    preview.update();
    vi.advanceTimersByTime(80);
    expect(JSON.stringify(publish.mock.calls)).not.toContain("PRIVATE");
    preview.close();
  } finally { vi.useRealTimers(); }
});

it("keeps complete Claude Markdown across several provider messages", () => {
  const response = new ClaudeAcpResponse();
  const tick = String.fromCharCode(96);
  const first = "Two facts. **My " + tick + "fixture-a" + tick + " inspection passed.**";
  const last = "The whole " + tick + "fixture-b" + tick + " file was unavailable.";
  response.push("read-round", first.slice(0, 12));
  response.push("read-round", first.slice(12));
  response.push("result-round", last);
  expect(response.raw()).toBe(first + last);
  const reply = parseReply(response.finish(), { question: "Inspect the project.", intent: "screen.help", attachments: [] });
  expect(reply.text).toBe(first + "\n\n" + last);
});

it("does not surface an earlier structured Claude payload when keeping multiple Markdown messages", () => {
  const response = new ClaudeAcpResponse();
  response.push("progress-round", "I checked the manifest.");
  response.push("opaque-round", '{"proposal":{"text":"PRIVATE DRAFT"}}');
  response.push("answer-round", "The manifest was valid.");
  const reply = parseReply(response.finish(), { question: "Inspect the project.", intent: "screen.help", attachments: [] });
  expect(reply.text).toBe("I checked the manifest.\n\nThe manifest was valid.");
});

it("keeps an indented Claude JSON example inert even when all earlier messages are hidden", () => {
  const response = new ClaudeAcpResponse(["ordinary configured secret"]);
  const example = '    {"answer":"literal example","proposal":{"text":"Not a proposal."}}';
  response.push("secret", "The value was ordinary configured secret.");
  response.push("diagnostic", "Tool result: a private trace from the adapter");
  response.push("raw", '{"proposal":{"text":"PRIVATE DRAFT"}}');
  response.push("example", example);
  const reply = parseReply(response.finish(), { question: "Check the manifest.", intent: "project.document.edit", attachments: [] });
  expect(reply.text).toBe(example);
  expect(reply).not.toHaveProperty("proposal");
});

it("does not preview half of an inline command in a Claude message", () => {
  const tick = String.fromCharCode(96);
  expect(readAssistantLiveAnswer("The command " + tick + "git status", [], { inlineCode: true })).toBe("The command");
  expect(readAssistantLiveAnswer("The command " + tick + "git status" + tick, [], { inlineCode: true }))
    .toBe("The command " + tick + "git status" + tick);
});

it("previews separate Claude messages with whitespace and never flashes structural fields", () => {
  vi.useFakeTimers();
  try {
    const response = new ClaudeAcpResponse();
    const publish = vi.fn();
    const preview = subscribeAssistantLiveAnswer(() => response.preview(), publish, [], { detectDraft: true });
    response.push("msg-1", "Checking the exact command.");
    preview.update();
    vi.advanceTimersByTime(100);
    expect(publish).toHaveBeenLastCalledWith("Checking the exact");
    response.push("msg-2", '{"answer":"## Finding\\n\\nNew evidence.","proposal":{"text":"do not expose"}');
    preview.update();
    vi.advanceTimersByTime(100);
    expect(publish).toHaveBeenLastCalledWith("Checking the exact command.\n\n## Finding\n\nNew evidence.");
    response.push("msg-2", "}");
    preview.update();
    vi.advanceTimersByTime(100);
    expect(JSON.stringify(publish.mock.calls)).not.toContain("do not expose");
    expect(JSON.stringify(publish.mock.calls)).not.toContain("preparing-draft");
    preview.close();
  } finally { vi.useRealTimers(); }
});

it("shows only the first top-level answer string, stopping before an incomplete word", () => {
  expect(readAssistantLiveAnswer('{"answer":"Start with the progre')).toBe(
    "Start with the",
  );
  expect(
    readAssistantLiveAnswer(
      '{"answer":"Start with the approved plan","proposal":{"text":"PRIVATE DRAFT',
    ),
  ).toBe("Start with the approved plan");
  for (const unsupported of [
    'Thoughts: {"answer":"Do not show this "',
    '{"proposal":{"answer":"Do not show this "',
    '[{"answer":"Do not show this "',
    '{"other":1,"answer":"Do not show this "',
    '{"answer":{"text":"Do not show this "',
    '{"answer":"Do not show this\\x',
    '{"answer":"Do not show this"!}',
    '{"answer":"Do not show this", invalid suffix',
    '{"answer":"a raw\nnewline"',
  ]) {
    expect(readAssistantLiveAnswer(unsupported)).toBeUndefined();
  }
  expect(readAssistantLiveAnswer('{"answer":"word')).toBeUndefined();
});

it("uses the shared answer decoder without treating a partial field as complete", () => {
  const fence = String.fromCharCode(96).repeat(3);
  expect(readAssistantClosedAnswer(
    fence + 'json\r\n{"answer":"Reviewed \\"debug\\".\\nNo file was written.","proposal":{"text":"description: "broken""}',
  )).toBe('Reviewed "debug".\nNo file was written.');
  expect(readAssistantClosedAnswer('{"answer":"A partially available answer ')).toBeUndefined();
  expect(readAssistantClosedAnswer('{"answer":"Bearer synthetic_private_value","proposal":')).toBeUndefined();
  expect(readAssistantClosedAnswer("Plain Markdown remains the caller's responsibility.")).toBeUndefined();
});

it("handles fenced JSON and split JSON escapes without a half-escaped or half-Unicode preview", () => {
  const tick = String.fromCharCode(96).repeat(3);
  expect(readAssistantLiveAnswer(tick + "js")).toBeUndefined();
  expect(
    readAssistantLiveAnswer(tick + 'json\r\n{"answer": "Coffee \\uD83'),
  ).toBe("Coffee");
  expect(
    readAssistantLiveAnswer(tick + 'json\r\n{"answer": "Coffee \\uD83D'),
  ).toBe("Coffee");
  expect(
    readAssistantLiveAnswer(
      tick + 'json\r\n{"answer": "Coffee \\uD83D\\uDE03\\nNext',
    ),
  ).toBe("Coffee 😃\n");
  expect(
    readAssistantLiveAnswer(
      '{"answer":"It says \\"ready\\".\\nRow \\u2713","sources":[]}',
    ),
  ).toBe('It says "ready".\nRow ✓');
  expect(
    readAssistantLiveAnswer('{"answer":"broken \\uD800x "}'),
  ).toBeUndefined();
});

it("withholds recognized credentials, partial key material and custom credential values", () => {
  for (const body of [
    "Bearer\nsynthetic_unlabelled_value",
    'PASSWORD\n= "synthetic two words"',
    "API\nkey\n=\nsynthetic two words",
    "-----BEGIN PRIVATE KEY-----\nsynthetic key material",
    "short sk-sample fragment",
    "JWT eyJgiven.eyJpart.more",
    "token AKIA3344552233445555",
    "https://example:fakeuserpass@provider.invalid/test",
  ]) {
    const reply = JSON.stringify({
      answer: "Earlier prose. " + body + " after",
    });
    const marker = reply.indexOf("Earlier prose. ") + "Earlier prose. ".length;
    for (let i = marker; i <= reply.length; i++) {
      const answer = readAssistantLiveAnswer(reply.slice(0, i));
      expect(answer ?? "").not.toMatch(
        /synthetic|sk-sample|eyJgiven|AKIA334455|fakeuserpass/,
      );
    }
    expect(readAssistantLiveAnswer(reply)).toBeUndefined();
  }
  const custom = ["fixtureopaqueone sentence value"];
  expect(
    readAssistantLiveAnswer('{"answer":"Keep fixtureopaqueone "', custom),
  ).toBeUndefined();
  expect(
    readAssistantLiveAnswer(
      '{"answer":"From /Users/fixture/file and https://example.invalid/file?q=onlyvalue after',
    ),
  ).toBe("From ~/file and https://example.invalid/file");
});

it("defers unusually long terms and oversized provider output", () => {
  expect(
    readAssistantLiveAnswer(JSON.stringify({ answer: "x-".repeat(8000) })),
  ).toBeUndefined();
  expect(
    readAssistantLiveAnswer(
      JSON.stringify({ answer: "Phrase. ".repeat(25000) }),
    ),
  ).toBeUndefined();
});

it("publishes coalesced, genuinely growing snapshots and drops any queued update on finish", () => {
  vi.useFakeTimers();
  try {
    let raw = '{"answer":"first ';
    const publish = vi.fn();
    const preview = subscribeAssistantLiveAnswer(() => raw, publish);
    preview.update();
    raw += "two ";
    preview.update();
    vi.advanceTimersByTime(79);
    expect(publish).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(publish.mock.calls).toEqual([["first two"]]);
    raw += "third";
    preview.update();
    vi.advanceTimersByTime(80);
    expect(publish).toHaveBeenCalledTimes(1);
    raw += " ";
    preview.update();
    vi.advanceTimersByTime(80);
    expect(publish.mock.calls).toEqual([["first two"], ["first two third"]]);
    raw += "last ";
    preview.update();
    preview.close();
    vi.runAllTimers();
    expect(publish).toHaveBeenCalledTimes(2);
  } finally {
    vi.useRealTimers();
  }
});

it("shows safe plain ACP text incrementally without needing a provider-specific envelope", () => {
  expect(readAssistantLiveAnswer("Проверил конфигурацию. Следую")).toBe("Проверил конфигурацию.");
  expect(readAssistantLiveAnswer("## Finding\n\nContinue")).toBe("## Finding\n\n");
  expect(readAssistantLiveAnswer("The repository is clean. {\n  \"proposal\": {\"text\": \"do not project this"))
    .toBe("The repository is clean.");
  expect(readAssistantLiveAnswer("A brief conclusion.\n\n" + String.fromCharCode(96).repeat(3) + "json\n{\"operations\":[]"))
    .toBe("A brief conclusion.\n\n");
});

it("keeps structured replies and private or unclassified text out of the plain preview", () => {
  for (const payload of [
    "Thoughts: internal reasoning ",
    "Tool result: internal result ",
    "proposal: new private draft ",
    "<internal>running ",
    "diff --git a/private b/private ",
    "{\"proposal\":{\"text\":\"new draft \"},\"answer\":\"Ready ",
    "Result: API_KEY=firstword tail ",
    "Result: opaque private words ",
  ]) {
    expect(readAssistantLiveAnswer(payload, ["opaque private words"])).toBeUndefined();
  }
});

it("preserves visible Markdown block separators in structured reply snapshots", () => {
  expect(readAssistantLiveAnswer('{"answer":"## Finding\\n\\nNext')).toBe("## Finding\n\n");
  expect(readAssistantLiveAnswer('{"answer":"## Finding\\n\\nNext item')).toBe("## Finding\n\nNext");
  expect(readAssistantLiveAnswer('{"answer":"A complete sentence.  ')).toBe("A complete sentence.");
});

it("does not freeze a growing preview after hard breaks, CRLF or an indented blank line", () => {
  for (const ending of ["  \n", "\r\n\r\n", "\n   \n"]) {
    for (const envelope of [false, true]) {
      vi.useFakeTimers();
      try {
        const prefix = "Finished paragraph." + ending;
        const wire = (text: string) => envelope ? JSON.stringify({ answer: text }).slice(0, -2) : text;
        let raw = wire(prefix);
        const publish = vi.fn();
        const preview = subscribeAssistantLiveAnswer(() => raw, publish);
        preview.update();
        vi.advanceTimersByTime(80);
        expect(publish).toHaveBeenLastCalledWith(prefix);
        raw = wire(prefix + "Words continue ");
        preview.update();
        vi.advanceTimersByTime(80);
        expect(publish).toHaveBeenLastCalledWith(prefix + "Words continue");
        preview.close();
      } finally {
        vi.useRealTimers();
      }
    }
  }
});

it("does not project plain diagnostic sections or invalid text even if received as message chunks", () => {
  for (const raw of [
    "Thinking: private reasoning ",
    "Summary.\n## Analysis\ninternal reasoning ",
    "Summary.\nTool output: raw Git data ",
    "Summary.\nProposed patch:\ntext: private YAML draft ",
    "Summary.\nsession cookie: synthetic-cookie-value ",
    "Hello \u0000 then keep going ",
    "Hello \ud800 then keep going ",
  ]) {
    const out = readAssistantLiveAnswer(raw);
    expect(out === undefined || out === "Summary.").toBe(true);
  }
});

it("requires an explicit answer envelope for an action-producing turn", () => {
  vi.useFakeTimers();
  try {
    let raw = "Private-looking plain data in an editor request ";
    const publish = vi.fn();
    const preview = subscribeAssistantLiveAnswer(() => raw, publish, [], { plain: false });
    preview.update();
    vi.advanceTimersByTime(80);
    expect(publish).not.toHaveBeenCalled();
    raw = '{"answer":"An explicitly identified answer ';
    preview.update();
    vi.advanceTimersByTime(80);
    expect(publish).toHaveBeenCalledExactlyOnceWith("An explicitly identified answer");
    preview.close();
  } finally {
    vi.useRealTimers();
  }
});

it("signals a streamed draft even when the answer text no longer changes, without exposing its payload", () => {
  vi.useFakeTimers();
  try {
    const publish = vi.fn();
    let raw = '{"answer":"A reviewable draft follows."';
    const preview = subscribeAssistantLiveAnswer(() => raw, publish, [], { detectDraft: true });
    const tick = (suffix = "") => {
      raw += suffix;
      preview.update();
      vi.advanceTimersByTime(80);
    };
    tick();
    tick(', "propo');
    tick('sal" : {"name": "private", "text": "');
    tick('never expose partial YAML or present a Create button here');
    expect(publish.mock.calls).toEqual([
      ["A reviewable draft follows."], ["A reviewable draft follows.", "preparing-draft"],
    ]);
    preview.close();
  } finally {
    vi.useRealTimers();
  }
});

it("does not infer a draft from prose, nested fields, non-object proposals or a text-only turn", () => {
  vi.useFakeTimers();
  try {
    for (const [enabled, payload] of [
      [true, JSON.stringify({ answer: 'Example: , "proposal": {', sources: [] })],
      [true, '{"answer":"Reading.", "other":{"proposal":{'],
      [true, '{"answer":"Reading.", "proposal":null'],
      [false, '{"answer":"Reading.", "proposal":{'],
    ] as const) {
      const publish = vi.fn();
      const preview = subscribeAssistantLiveAnswer(() => payload, publish, [], { detectDraft: enabled });
      preview.update();
      vi.advanceTimersByTime(80);
      expect(publish.mock.calls).toHaveLength(1);
      expect(publish.mock.calls[0]).toHaveLength(1);
      preview.close();
    }
  } finally {
    vi.useRealTimers();
  }
});
