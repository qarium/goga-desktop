import { z } from "zod";
import type {
  AssistantQuestionAnswer,
  AssistantQuestionSpec,
} from "../../shared/assistant";
import { hasKnownAssistantCredential } from "./redaction";
import credentialPatterns from "./question-credential-patterns.json";
import type { ToolInvocation } from "./tool-server";

const invalid = () => Error("Invalid assistant question or answer");
const maxOptions = 5;
const maxQuestionContext = 16 * 1024;
const binaryOptionIds = ["yes", "no"] as const;
const control = /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u;
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

const credentialKind = String.raw`(?:password|passphrase|api[ _-]?key|(?:(?:personal|private|github|gitlab)[ -])?(?:(?:access|refresh|auth(?:entication)?|session)[ -])?token|(?:github|gitlab)[ -]pat|secret[ -]key|(?:ssh[ -])?private[ -]key|(?:login|verification|(?:2fa|mfa)|one[- ]time|recovery|backup)[ -](?:code|password)|otp|(?:login[ -]|private[ -])?credentials?)`;
const englishCredentialRequest = new RegExp(
  String.raw`\b(?:enter|paste|type|provide|submit|share|send|supply|upload|insert|reveal|give\s+me|show\s+me|tell\s+me|what\s+is|what['’]s)\s+(?:(?:me|us|here|in|your|the|a|an|current|existing|actual|valid|full|complete|value|of)\s+){0,6}${credentialKind}\b`,
  "iu",
);
const russianCredentialRequest = new RegExp(credentialPatterns.ru, "iu");

function plainText(max: number, singleLine = false, question = true) {
  return z
    .string()
    .min(1)
    .max(max)
    .refine((value) => {
      if (
        value.length > max ||
        !value.trim() ||
        control.test(singleLine ? value : value.replaceAll("\n", ""))
      ) {
        return false;
      }
      const normalized = value.normalize("NFKC");
      if (hasKnownAssistantCredential(normalized)) return false;
      // Heuristic against direct solicitations, not a guarantee that arbitrary
      // prose is safe. The UI also warns not to share credentials.
      const prose = normalized.replace(/[`*"]/g, "");
      return (
        !question ||
        (!englishCredentialRequest.test(prose) &&
          !russianCredentialRequest.test(prose))
      );
    });
}

const optionId = z
  .string()
  .regex(idPattern)
  .refine((value) => value.length <= 64 && !hasKnownAssistantCredential(value));
const questionSchema = z.strictObject({
  prompt: plainText(600).describe(
    "The short plain-text question. No formatting or credentials.",
  ),
  context: plainText(maxQuestionContext)
    .refine((value) => Buffer.byteLength(value) <= maxQuestionContext)
    .describe("Optional Markdown the user needs to decide. At most 16 KiB UTF-8. No credentials.")
    .optional(),
  mode: z.enum(["text", "single", "multiple", "binary"]).describe(
    "Use binary for a yes/no decision with Desktop's neutral, localized controls.",
  ),
  options: z
    .array(
      z.strictObject({
        id: optionId.describe("A unique stable option identifier."),
        label: plainText(120, true),
        description: plainText(240).optional(),
      }),
    )
    .max(maxOptions)
    .describe(
      "Empty for text and binary. Otherwise 2–5 choices, or 1–5 for single with custom input.",
    ),
  allowCustom: z
    .boolean()
    .describe(
      "Must be true for text mode. Enables a visible custom answer field in other modes.",
    ),
});

const answerSchema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("decline") }),
  z.strictObject({
    action: z.literal("accept"),
    optionIds: z.array(optionId).min(1).max(maxOptions).optional(),
    text: plainText(600, false, false).optional(),
  }),
]);

export const assistantQuestionTool: ToolInvocation["list"][number] = {
  name: "ask_desktop_user",
  description:
    "Ask one necessary clarification in Desktop and wait for the user's answer or decline in the current turn. Use binary for yes/no, single or multiple for choices, and text for a written answer. Put any material to review in context. Never request credentials, secret values, or verification codes. This cannot authorize actions or run operations.",
  inputSchema: z.toJSONSchema(questionSchema, { target: "draft-07" }),
};

export function parseAssistantQuestion(raw: unknown): AssistantQuestionSpec {
  const parsed = questionSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  const { prompt, context, mode, options, allowCustom } = parsed.data;
  const ids = new Set(options.map(({ id }) => id));
  const minOptions = mode === "single" && allowCustom ? 1 : 2;
  if (
    mode === "text"
      ? options.length !== 0 || !allowCustom
      : mode === "binary"
        ? options.length !== 0
        : options.length < minOptions || ids.size !== options.length
  ) {
    throw invalid();
  }
  return {
    prompt: prompt.trim(),
    ...(context !== undefined && { context }),
    mode,
    allowCustom,
    options: options.map(({ id, label, description }) => ({
      id,
      label: label.trim(),
      ...(description !== undefined ? { description: description.trim() } : {}),
    })),
  };
}

export function parseAssistantQuestionAnswer(
  spec: AssistantQuestionSpec,
  raw: unknown,
): AssistantQuestionAnswer {
  const parsed = answerSchema.safeParse(raw);
  if (!parsed.success) throw invalid();
  const { data } = parsed;
  if (data.action === "decline") return { action: "decline" };
  const { optionIds, text } = data;
  const count = optionIds?.length ?? 0;
  if (
    (text !== undefined && !spec.allowCustom) ||
    (spec.mode === "text" && (count !== 0 || text === undefined)) ||
    ((spec.mode === "single" || spec.mode === "binary") && count + Number(text !== undefined) !== 1) ||
    (spec.mode === "multiple" && count === 0 && text === undefined)
  ) {
    throw invalid();
  }
  if (optionIds !== undefined) {
    const allowed = new Set<string>(spec.mode === "binary" ? binaryOptionIds : spec.options.map(({ id }) => id));
    if (
      new Set(optionIds).size !== count ||
      optionIds.some((id) => !allowed.has(id))
    ) {
      throw invalid();
    }
  }
  return {
    action: "accept",
    ...(optionIds !== undefined ? { optionIds } : {}),
    ...(text !== undefined ? { text: text.trim() } : {}),
  };
}
