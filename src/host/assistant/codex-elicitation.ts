import { z } from "zod";
import type { AssistantQuestionSpec } from "../../shared/assistant";
import type { AssistantTurnInteraction } from "./domain";
import {
  parseAssistantQuestion,
  parseAssistantQuestionAnswer,
} from "./question-input";

export type AcpElicitationResult =
  | { action: "accept"; content: Record<string, string | string[]> }
  | { action: "decline" | "cancel" };

const key = z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/);
const link =
  /(?:\b(?:[a-z][a-z0-9+.-]*:\/\/|www\.|mailto:|data:)|\]\s*\([^)]*\))/iu;
const text = (limit: number) =>
  z
    .string()
    .min(1)
    .max(limit)
    .refine((value) => !link.test(value.normalize("NFKC")));
const choiceValue = text(120);
const questionMessage = text(600);
const description = text(240);
const codexField = {
  title: questionMessage,
  description: description.optional(),
  _meta: z.strictObject({
    codex: z.strictObject({
      isSecret: z.literal(false),
      isOther: z.boolean().optional(),
    }),
  }),
};
const oneOf = z.strictObject({
  const: choiceValue,
  title: choiceValue,
  description: description.optional(),
});
const fieldSchema = z.discriminatedUnion("type", [
  z.strictObject({
    ...codexField,
    type: z.literal("string"),
    oneOf: z.array(oneOf).min(1).max(6).optional(),
    enum: z.array(choiceValue).min(1).max(5).optional(),
  }),
  z.strictObject({
    ...codexField,
    type: z.literal("array"),
    uniqueItems: z.literal(true).optional(),
    items: z.strictObject({
      type: z.literal("string"),
      enum: z.array(choiceValue).min(2).max(5),
    }),
  }),
]);
const noteSchema = z.strictObject({
  type: z.literal("string"),
  title: z.literal("Additional answer or note"),
  _meta: z.strictObject({
    codex: z.strictObject({
      questionId: key,
      role: z.literal("user_note"),
      isSecret: z.literal(false),
    }),
  }),
});
const formSchema = z.strictObject({
  sessionId: z.string().min(1).max(256),
  toolCallId: z.string().min(1).max(256),
  mode: z.literal("form"),
  message: z.literal("Codex needs your input to continue."),
  _meta: z.strictObject({
    codex: z.strictObject({ autoResolutionMs: z.null() }),
  }),
  requestedSchema: z.strictObject({
    type: z.literal("object"),
    properties: z.record(key, z.unknown()),
    required: z.array(key).min(1).max(3),
  }),
});
const unsupported = () => Error("Question form unsupported");
const other = "None of the above";

type FormField = {
  key: string;
  note?: string;
  spec: AssistantQuestionSpec;
  values: Map<string, string>;
};

function parseFields(
  schema: z.infer<typeof formSchema>["requestedSchema"],
): FormField[] {
  const { properties, required } = schema;
  if (new Set(required).size !== required.length) throw unsupported();
  const keys = new Set(Object.keys(properties));
  if (keys.size > required.length * 2) throw unsupported();
  const result = required.map((id) => {
    if (!keys.delete(id)) throw unsupported();
    const parsed = fieldSchema.safeParse(properties[id]);
    if (!parsed.success) throw unsupported();
    const field = parsed.data;
    const isOther = field._meta.codex.isOther === true;
    let mode: AssistantQuestionSpec["mode"], note: string | undefined;
    let choices: z.infer<typeof oneOf>[];
    const fromEnum = (values: string[]) =>
      values.map((value) => ({ const: value, title: value }));
    if (field.type === "array") {
      if (isOther) throw unsupported();
      mode = "multiple";
      choices = fromEnum(field.items.enum);
    } else if (field.oneOf || field.enum) {
      if (field.oneOf && field.enum) throw unsupported();
      mode = "single";
      choices = field.oneOf ?? fromEnum(field.enum!);
      if (isOther) {
        const sentinel = choices.at(-1);
        note = id + "_note";
        const rawNote = noteSchema.safeParse(properties[note]);
        if (
          sentinel?.const !== other ||
          sentinel.title !== other ||
          sentinel.description !==
            "Provide a different answer in the note field." ||
          !keys.delete(note) ||
          !rawNote.success ||
          rawNote.data._meta.codex.questionId !== id
        )
          throw unsupported();
        choices = choices.slice(0, -1);
        if (choices.some((c) => c.const === other)) throw unsupported();
      }
    } else {
      if (isOther) throw unsupported();
      mode = "text";
      choices = [];
    }
    // The pinned request_user_input bridge sets both to the option label.
    // Reject invisible values that the user did not select.
    if (choices.some((choice) => choice.const !== choice.title))
      throw unsupported();
    const values = new Map(
      choices.map(({ const: value }, i) => ["option-" + (i + 1), value]),
    );
    if (new Set(values.values()).size !== choices.length) throw unsupported();
    const spec = parseAssistantQuestion({
      prompt: field.title,
      mode,
      allowCustom: isOther || mode === "text",
      options: choices.map((choice, i) => ({
        id: "option-" + (i + 1),
        label: choice.title,
        ...(choice.description && { description: choice.description }),
      })),
    });
    return { key: id, note, spec, values };
  });
  if (keys.size) throw unsupported();
  return result;
}

/** Decode only the pinned Codex form extension, not URLs or permission prompts. */
export function codexElicitation(
  ask: AssistantTurnInteraction["ask"],
  activeSession: () => string | undefined,
) {
  const handled = new Set<string>();
  let busy = false;
  return async (
    raw: unknown,
    signal?: AbortSignal,
  ): Promise<AcpElicitationResult> => {
    const form = formSchema.safeParse(raw);
    if (
      !form.success ||
      form.data.sessionId !== activeSession() ||
      busy ||
      handled.has(form.data.toolCallId) ||
      handled.size >= 64
    )
      throw unsupported();
    const { sessionId, toolCallId, requestedSchema } = form.data;
    const fields = parseFields(requestedSchema); // Validate the entire form before asking.
    handled.add(toolCallId);
    busy = true;
    try {
      const answer = new Map<string, string | string[]>();
      for (const field of fields) {
        if (activeSession() !== sessionId || signal?.aborted)
          return { action: "cancel" };
        const received = await (signal
          ? ask(field.spec, signal)
          : ask(field.spec));
        if (
          activeSession() !== sessionId ||
          signal?.aborted ||
          received.action === "cancel"
        )
          return { action: "cancel" };
        const result = parseAssistantQuestionAnswer(field.spec, received);
        if (result.action === "decline") return { action: "decline" };
        if (result.text !== undefined && field.note) {
          answer.set(field.key, other);
          answer.set(field.note, result.text);
        } else if (result.text !== undefined) {
          answer.set(field.key, result.text);
        } else {
          const values = (result.optionIds ?? []).map((id) =>
            field.values.get(id)!,
          );
          answer.set(
            field.key,
            field.spec.mode === "multiple" ? values : values[0],
          );
        }
      }
      return { action: "accept", content: Object.fromEntries(answer) };
    } finally {
      busy = false;
    }
  };
}
