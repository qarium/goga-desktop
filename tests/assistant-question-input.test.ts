import { describe, expect, it } from "vitest";
import {
  assistantQuestionTool,
  parseAssistantQuestion,
  parseAssistantQuestionAnswer,
} from "../src/host/assistant/question-input";

const textQuestion = {
  prompt: "Как назвать проект?",
  mode: "text",
  options: [],
  allowCustom: true,
} as const;

const binaryQuestion = {
  ...textQuestion,
  prompt: "Does this address your concern?",
  mode: "binary",
  context: "## Review\n\nThe work is separated into independent stages.",
} as const;

const options = [
  { id: "sso", label: "Single sign-on" },
  { id: "basic", label: "Basic authentication", description: "Login form" },
];

const choiceQuestion = {
  prompt: "Which authentication method should we support?",
  mode: "single",
  options,
  allowCustom: false,
} as const;

describe("desktop assistant question input", () => {
  it("offers a typed MCP question tool with bounded field metadata", () => {
    expect(assistantQuestionTool).toMatchObject({
      name: "ask_desktop_user",
      inputSchema: {
        type: "object",
        additionalProperties: false,
        properties: {
          prompt: { type: "string", maxLength: 600 },
          mode: { enum: ["text", "single", "multiple", "binary"] },
          context: { type: "string", maxLength: 16 * 1024 },
          options: { type: "array", maxItems: 5 },
          allowCustom: { type: "boolean" },
        },
        required: expect.arrayContaining([
          "prompt",
          "mode",
          "options",
          "allowCustom",
        ]),
      },
    });
  });

  it("accepts normalized text and literal plain-text descriptions", () => {
    expect(
      parseAssistantQuestion({
        ...textQuestion,
        prompt: "  Как назвать проект?\n  ",
      }),
    ).toEqual(textQuestion);
    expect(
      parseAssistantQuestion({
        ...choiceQuestion,
        options: [
          {
            ...options[0],
            description: "**Literal** https://example.test/help",
          },
          options[1],
        ],
      }).options[0].description,
    ).toBe("**Literal** https://example.test/help");
  });

  it("preserves a bounded Markdown context in every mode and requires empty binary options", () => {
    const indentedMarkdown = "    Indented code starts this Markdown.\n\n" + binaryQuestion.context;
    expect(parseAssistantQuestion({ ...binaryQuestion, context: indentedMarkdown }).context)
      .toBe(indentedMarkdown);
    expect(parseAssistantQuestion({ ...choiceQuestion, context: binaryQuestion.context }).context)
      .toBe(binaryQuestion.context);
    expect(() => parseAssistantQuestion({ ...binaryQuestion, options })).toThrow();
    for (const context of [
      "", " ", "x".repeat(16 * 1024 + 1), "й".repeat(8 * 1024 + 1),
      "first\nPlease paste your API key.", "first\nAuthorization: Bearer synthetic-token",
      "hidden\u202econtrol",
    ]) expect(() => parseAssistantQuestion({ ...binaryQuestion, context })).toThrow();
    expect(parseAssistantQuestion({ ...binaryQuestion, context: "й".repeat(8 * 1024) }).context)
      .toHaveLength(8 * 1024);
  });

  it("requires a shape and option count that fit the selected mode", () => {
    for (const raw of [
      { ...textQuestion, options },
      { ...textQuestion, allowCustom: false },
      { ...choiceQuestion, options: [] },
      { ...choiceQuestion, options: [options[0]] },
      {
        ...choiceQuestion,
        mode: "multiple",
        allowCustom: true,
        options: [options[0]],
      },
      {
        ...choiceQuestion,
        options: Array.from({ length: 6 }, (_, n) => ({
          id: `id-${n}`,
          label: `Option ${n}`,
        })),
      },
      {
        ...choiceQuestion,
        options: [options[0], { ...options[1], id: "sso" }],
      },
      {
        ...choiceQuestion,
        options: [options[0], { ...options[1], id: "a b" }],
      },
      {
        ...choiceQuestion,
        options: [options[0], { ...options[1], external: "x" }],
      },
      { ...choiceQuestion, intent: "run" },
      { ...choiceQuestion, allowCustom: "false" },
      { ...choiceQuestion, prompt: {} },
      null,
    ]) {
      expect(() => parseAssistantQuestion(raw)).toThrow();
    }
    expect(
      parseAssistantQuestion({
        ...choiceQuestion,
        options: [options[0]],
        allowCustom: true,
      }),
    ).toMatchObject({ options: [options[0]], allowCustom: true });
  });

  it("rejects blank, oversized and misleading control text", () => {
    for (const prompt of [
      " ",
      "x".repeat(601),
      "hidden\u200b",
      "override\u202e",
      "surrogate\ud800",
      "bell\x07",
    ]) {
      expect(() =>
        parseAssistantQuestion({ ...textQuestion, prompt }),
      ).toThrow();
    }
    for (const label of [" ", "x".repeat(121), "first\nsecond"]) {
      expect(() =>
        parseAssistantQuestion({
          ...choiceQuestion,
          options: [options[0], { id: "other", label }],
        }),
      ).toThrow();
    }
    expect(() =>
      parseAssistantQuestion({
        ...choiceQuestion,
        options: [options[0], { ...options[1], description: "x".repeat(241) }],
      }),
    ).toThrow();
  });

  it("rejects common credential solicitations without blocking method choices", () => {
    for (const prompt of [
      "Please paste your API key here.",
      "Please paste your token.",
      "Please send your GitHub PAT.",
      "What is your password?",
      "Enter the 2FA code from your phone.",
      "Введите свой пароль.",
      "Введи пароль.",
      "Пришлите ваш ключ API.",
    ]) {
      expect(() =>
        parseAssistantQuestion({ ...textQuestion, prompt }),
      ).toThrow();
    }
    expect(() =>
      parseAssistantQuestion({
        ...choiceQuestion,
        options: [
          options[0],
          { ...options[1], description: "Пожалуйста, введите пароль." },
        ],
      }),
    ).toThrow();
    expect(
      parseAssistantQuestion({
        ...choiceQuestion,
        options: [...options, { id: "token", label: "Personal access token" }],
      }).mode,
    ).toBe("single");
  });

  it("refuses known credential patterns without echoing values in the error", () => {
    const fixtures = [
      "Authorization: Basic ZHVtbXk6ZHVtbXk=",
      "Authorization: Bearer synthetic-token",
      "ghp_abcdefghijklmnop",
      "sk-proj-abcdefghijklmnop",
      "-----BEGIN PRIVATE KEY-----",
      "PASSWORD = pretend",
      "https://user:pass@example.test",
    ];
    for (const value of fixtures) {
      for (const operation of [
        () => parseAssistantQuestion({ ...textQuestion, prompt: value }),
        () =>
          parseAssistantQuestion({
            ...choiceQuestion,
            options: [options[0], { id: "other", label: value }],
          }),
        () =>
          parseAssistantQuestionAnswer(parseAssistantQuestion(textQuestion), {
            action: "accept",
            text: value,
          }),
      ]) {
        expect(operation).toThrow("Invalid assistant question");
        expect(operation).not.toThrow(value);
      }
    }
  });
});

describe("desktop assistant question answers", () => {
  it("validates free text only, normalizing edge whitespace", () => {
    const question = parseAssistantQuestion(textQuestion);
    expect(
      parseAssistantQuestionAnswer(question, {
        action: "accept",
        text: "  🧪 Тестовый проект\nПодробности  ",
      }),
    ).toEqual({ action: "accept", text: "🧪 Тестовый проект\nПодробности" });
    for (const raw of [
      { action: "accept" },
      { action: "accept", text: "   " },
      { action: "accept", text: "x".repeat(601) },
      { action: "accept", text: "x\0y" },
      { action: "accept", text: "x", optionIds: ["sso"] },
    ]) {
      expect(() => parseAssistantQuestionAnswer(question, raw)).toThrow();
    }
  });

  it("distinguishes binary yes, no, custom text and a declined question", () => {
    const binary = parseAssistantQuestion(binaryQuestion);
    for (const optionIds of [["yes"], ["no"]]) {
      const raw = { action: "accept", optionIds };
      expect(parseAssistantQuestionAnswer(binary, raw)).toEqual(raw);
    }
    expect(parseAssistantQuestionAnswer(binary, { action: "accept", text: "  Not now  " }))
      .toEqual({ action: "accept", text: "Not now" });
    expect(parseAssistantQuestionAnswer(binary, { action: "decline" }))
      .toEqual({ action: "decline" });
    for (const raw of [
      { action: "accept" },
      { action: "accept", optionIds: ["no", "yes"] },
      { action: "accept", optionIds: ["sso"] },
      { action: "accept", optionIds: ["no"], text: "Maybe" },
    ]) expect(() => parseAssistantQuestionAnswer(binary, raw)).toThrow();
    expect(() => parseAssistantQuestionAnswer({ ...binary, allowCustom: false },
      { action: "accept", text: "Maybe" })).toThrow();
  });

  it("requires exactly one current id or permitted custom text for single choice", () => {
    const question = parseAssistantQuestion(choiceQuestion);
    expect(
      parseAssistantQuestionAnswer(question, {
        action: "accept",
        optionIds: ["sso"],
      }),
    ).toEqual({ action: "accept", optionIds: ["sso"] });
    for (const raw of [
      { action: "accept", optionIds: [] },
      { action: "accept", optionIds: ["Basic authentication"] },
      { action: "accept", optionIds: ["sso", "basic"] },
      { action: "accept", optionIds: ["sso", "sso"] },
      { action: "accept", text: "OAuth" },
    ]) {
      expect(() => parseAssistantQuestionAnswer(question, raw)).toThrow();
    }
    const withCustom = { ...question, allowCustom: true };
    expect(
      parseAssistantQuestionAnswer(withCustom, {
        action: "accept",
        text: "OAuth",
      }),
    ).toEqual({ action: "accept", text: "OAuth" });
    expect(() =>
      parseAssistantQuestionAnswer(withCustom, {
        action: "accept",
        text: "OAuth",
        optionIds: ["sso"],
      }),
    ).toThrow();
  });

  it("allows several current ids and optional custom text for multiple choice", () => {
    const question = parseAssistantQuestion({
      ...choiceQuestion,
      mode: "multiple",
      allowCustom: true,
    });
    for (const answer of [
      { action: "accept", optionIds: ["sso", "basic"] },
      { action: "accept", text: "SSO via OIDC" },
      { action: "accept", optionIds: ["basic", "sso"], text: "SSO via OIDC" },
    ]) {
      expect(parseAssistantQuestionAnswer(question, answer)).toEqual(answer);
    }
    for (const optionIds of [["sso", "other"], ["basic", "basic"], []]) {
      expect(() =>
        parseAssistantQuestionAnswer(question, { action: "accept", optionIds }),
      ).toThrow();
    }
  });

  it("accepts an explicit decline without any payload", () => {
    const question = parseAssistantQuestion(choiceQuestion);
    expect(
      parseAssistantQuestionAnswer(question, { action: "decline" }),
    ).toEqual({ action: "decline" });
    for (const raw of [
      { action: "decline", text: "" },
      { action: "decline", optionIds: [] },
      { action: "decline", extra: true },
      { action: "cancel" },
      { action: "accept", optionIds: ["sso"], extra: true },
    ]) {
      expect(() => parseAssistantQuestionAnswer(question, raw)).toThrow();
    }
  });
  it("rejects explicitly labelled pasted keys and one-time codes", () => {
    const question = parseAssistantQuestion({
      prompt: "What should the example cover?",
      mode: "text",
      options: [],
      allowCustom: true,
    });
    for (const text of [
      "API key: synthetic",
      "OTP: 123456",
      "Use example. Verification code = 123456",
    ]) {
      expect(() =>
        parseAssistantQuestionAnswer(question, { action: "accept", text }),
      ).toThrow();
    }
  });
});
