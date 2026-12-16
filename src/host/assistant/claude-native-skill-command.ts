import installed from "../../../resources/assistant/bundled-skills.generated.json";
import { isAssistantScreenSkillId } from "../../shared/assistant-screen-skill-ids";
import { resolveSkillSlash } from "../../shared/assistant-skill-command";
import { maskAssistantSecrets } from "./env-secret-values";

const builtins = installed.map(skill => skill.id);
type Slot = {name: string; skill: string; folder: string; file_path: string};

/** Describe only a host-resolved native invocation. Not part of the persistent
 * Claude system prompt: its file locator belongs to this exact turn. */
export function claudeExplicitSkillRequest(question: string, slots: readonly Slot[], secrets: readonly string[]) {
  if (!question.trimStart().startsWith("/")) return;
  const result = resolveSkillSlash(question, builtins, slots.map(({name,skill,folder}) =>
    ({name,skillName:skill,folderName:folder})));
  if (!result) return;
  if (result.kind === "ambiguous") return {
    status: "ambiguous" as const, commands: result.commands.map(command => maskAssistantSecrets(command,secrets)),
    instruction: "This slash name matches several skills. Ask the user to choose one of the exact commands listed here. Do not guess or load a skill.",
  };
  const args = maskAssistantSecrets(result.args, secrets);
  const slot = result.source === "external" ? slots.find(item => item.name === result.id) : undefined;
  if (result.source === "external" && !slot) return;
  const operand=slot?.file_path ?? "goga-desktop:" + result.id;
  if (maskAssistantSecrets(operand,secrets) !== operand) return {
    status:"unavailable" as const,
    instruction:"The selected skill cannot be addressed safely in this request. Tell the user it was not loaded. Do not try another tool or guess a path.",
  };
  return {
    status: "selected" as const, id: maskAssistantSecrets(result.id,secrets), args,
    call: slot ? {name: "Read", input: {file_path: slot.file_path}} :
      {name: "Skill", input: {skill: "goga-desktop:" + result.id, ...(args && !isAssistantScreenSkillId(result.id) && {args})}},
    instruction: "The user explicitly invoked this skill for the current request. First issue this exact native tool call, then use the returned instructions for the user's task. Do not claim it ran without the tool result. If denied or unavailable, say so; do not retry or substitute another tool.",
  };
}

type ExplicitSkill = ReturnType<typeof claudeExplicitSkillRequest>;
type Expected = {key: string; command: string; delivered: boolean; loaded: boolean};
function invocationKey(name: unknown, raw: unknown) {
  if (!raw || typeof raw !== "object") return;
  const input = raw as Record<string,unknown>;
  if (name === "Skill" && typeof input.skill === "string" &&
    (input.args === undefined || typeof input.args === "string"))
    return JSON.stringify([name,input.skill,input.args ?? ""]);
  if (name === "Read" && typeof input.file_path === "string" &&
    input.offset == null && input.limit == null && input.pages == null)
    return JSON.stringify([name,input.file_path]);
}

/** Match the actual, completed tool in this native turn. Merely choosing a
 * name, voting Approve, a pending call, or an older turn's result is not proof.
 * This only annotates the answer; it does not block tools or retry anything. */
export class ClaudeExplicitSkillReceipts {
  private expected: Expected[] = [];
  private calls = new Map<string,Expected | undefined>();
  begin(question: string, request: ExplicitSkill) {
    if (!request || request.status === "ambiguous") return () => {};
    const key = request.status === "selected" ? invocationKey(request.call.name,request.call.input) : "unavailable";
    if (!key) return () => {};
    const expected = {key,command:question.trimStart().split(/\s+/u,1)[0],delivered:false,loaded:false};
    this.expected.push(expected);
    return () => { expected.delivered=true; };
  }
  observe(id: string, name: unknown, input: unknown) {
    if (this.calls.has(id)) return;
    const key = invocationKey(name,input);
    if (!key) return;
    const expected = [...this.expected].reverse().find(row => row.key === key && !row.loaded);
    this.calls.set(id,expected);
  }
  finish(id: string, state: string) {
    const row = this.calls.get(id);
    if (row && state === "completed") row.loaded = true;
  }
  missing() {
    return [...new Set(this.expected.filter(row => row.delivered && !row.loaded).map(row => row.command))];
  }
}
