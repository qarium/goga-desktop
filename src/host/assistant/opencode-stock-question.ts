import { z } from "zod";
import type { AssistantMessage, AssistantQuestionAnswer, AssistantQuestionSpec } from "../../shared/assistant";
import { parseAssistantQuestion, parseAssistantQuestionAnswer } from "./question-input";
import { isOpenCodeActionFingerprint } from "./opencode-interaction-record";
import legacyRepairLabels from "./opencode-legacy-repair-labels.json";

const formId = z.string().regex(/^frm_[A-Za-z0-9_-]{1,128}$/);
const spec = z.unknown().transform((raw, context) => {
  try { return parseAssistantQuestion(raw); }
  catch { context.addIssue({ code:"custom", message:"Invalid stock question" }); return z.NEVER; }
});
const answer = z.discriminatedUnion("action", [
  z.strictObject({action:z.literal("decline")}),
  z.strictObject({action:z.literal("accept"),optionIds:z.array(z.string().max(64)).max(5).optional(),
    text:z.string().max(600).optional()}),
]);

export const stockQuestionSchema = z.strictObject({
  formId, toolCallId:z.string().regex(/^[A-Za-z0-9_.:-]{1,256}$/), spec,
});

function matchesLegacyRepairPlan(spec: AssistantQuestionSpec) {
  const [approve, reject] = spec.options;
  return spec.mode === "single" && spec.options.length === 2 &&
    approve?.id === "o1" && reject?.id === "o2" &&
    Object.values(legacyRepairLabels).some((labels) =>
      approve.label === labels.approve && reject.label === labels.reject);
}

/** Only the question and non-authoritative replay evidence survive restart,
 * never approval tokens, credentials, worker state or the current Auto mode. */
export const openCodeWaitingQuestionSchema = stockQuestionSchema.extend({
  id:z.string().uuid(),
  messageIndex:z.number().int().nonnegative().max(1999),
  effects:z.array(z.string().refine(isOpenCodeActionFingerprint)).max(500)
    .refine(items=>new Set(items).size===items.length),
  plan:z.literal(true).optional(),
  diagnosticRef:z.string().regex(/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/).optional(),
  // Read old parked cards without admitting the retired form in new turns.
  repairPlan:z.literal(true).optional(),
  answer:answer.optional(),
  claimed:z.literal(true).optional(),
}).superRefine((row,ctx)=>{
  try {
    if (row.answer) parseAssistantQuestionAnswer(row.spec,row.answer);
    else if (row.claimed) throw Error();
    if (row.repairPlan && (!row.diagnosticRef || !matchesLegacyRepairPlan(row.spec))) throw Error();
  } catch { ctx.addIssue({code:"custom",message:"Invalid stock question decision"}); }
});

export type OpenCodeWaitingQuestion = z.infer<typeof openCodeWaitingQuestionSchema>;

export function stockAnswerLabel(spec: AssistantQuestionSpec, answer: AssistantQuestionAnswer) {
  if (answer.action === "decline") return;
  const options = spec.mode === "binary"
    ? (answer.optionIds ?? []).map(id=> id==="yes" ? "Yes" : "No")
    : spec.options.filter(option=>answer.optionIds?.includes(option.id)).map(option=>option.label);
  return [...options,...(answer.text ? [answer.text] : [])].join(" · ");
}

/** New input in the same verified SDK session, not original prompt replay
 * and not a forged tool result. The old form is no longer alive in the SDK. */
export function stockAnswerInput(form: OpenCodeWaitingQuestion) {
  if (!form.answer || !form.claimed) throw Error("OpenCode question unavailable");
  const value = stockAnswerLabel(form.spec,form.answer);
  return "Answer to the previous OpenCode question " + form.formId +
    " (continue the existing request; do not repeat its prior tool calls): " +
    (value ?? "The user skipped this question. No action was approved.");
}

export function savedQuestionAnswerInput(form: OpenCodeWaitingQuestion) {
  const answer = stockAnswerInput(form);
  if (!form.repairPlan) return answer;
  // A legacy question's answer is a conversation fact, not tool authority.
  // Never infer acceptance from a custom answer, even if it reads "yes".
  const accepted = form.answer?.action === "accept" && !form.answer.text &&
    form.answer.optionIds?.length === 1 && form.answer.optionIds[0] === "o1";
  if (accepted)
    return answer + "\nThe user approved this exact repair plan. Its scope is below; do not repeat the original operation. " +
      "Use the Desktop review rules for each command or change. Verify the agreed outcome before reporting success.\n" +
      JSON.stringify({ plan:form.spec.context, confirmation:form.spec.prompt });
  const declined = form.answer?.action === "decline" ||
    (form.answer?.action === "accept" && form.answer.optionIds?.includes("o2"));
  return answer + "\nNo repair plan was approved. Do not apply the proposed changes. " +
    (declined
      ? "The user declined repair. Briefly report the finding and that nothing changed."
      : "Investigate further as needed; show an updated plan and request explicit consent before making changes.");
}

export function recordStockAnswer(messages: AssistantMessage[], q: OpenCodeWaitingQuestion, answer: AssistantQuestionAnswer) {
  const message = messages[q.messageIndex];
  if (!message || message.role!=="assistant") throw Error("OpenCode question unavailable");
  const label = stockAnswerLabel(q.spec,answer);
  return messages.map((row,i)=>i===q.messageIndex ? {...row,questionExchanges:[
    ...row.questionExchanges ?? [],
    {context:"",prompt:q.spec.prompt,...(label!==undefined && {answer:label})},
  ]} : row);
}
