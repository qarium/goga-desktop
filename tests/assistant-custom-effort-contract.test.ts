import { describe, expect, it } from "vitest";
import { ASSISTANT_CLAUDE_EFFORTS, isClaudeCustomEffortValue, type AssistantClaudeCustomEffortCapabilities } from "../src/shared/assistant";
import { claudeModelEfforts } from "../src/shared/assistant-claude-effort";

describe("Claude Custom effort is a server capability rather than a model-name rule", () => {
  const model = "team/any-model-v2[1m]";
  const levels = (capabilities?: AssistantClaudeCustomEffortCapabilities, id = model) =>
    claudeModelEfforts("claude-custom", id, undefined, capabilities);
  it("accepts a bounded, verbatim server token, not whitespace, flags, or another data type", () => {
    for (const value of ["low", "Deep-v2", "custom.High_2", "3", "a".repeat(64)])
      expect(isClaudeCustomEffortValue(value)).toBe(true);
    for (const value of ["", "a".repeat(65), "  low", "auto ", "high\n", "bad\u0000", "задача", "-x", ".override",
      "_option", "step/2", "x y", "x:y", null, undefined, 123, ["low"]])
      expect(isClaudeCustomEffortValue(value)).toBe(false);
  });
  it("offers manual levels without metadata, including when a server gives a known Claude name to a different model", () => {
    expect(levels()).toEqual(ASSISTANT_CLAUDE_EFFORTS);
    expect(levels({status:"not-reported"}, "claude-opus-4-5")).toEqual(ASSISTANT_CLAUDE_EFFORTS);
  });
  it("keeps manual choices on failed lookup regardless of cause", () => {
    expect(levels({status:"failed", reason:"http", httpStatus:401})).toEqual(ASSISTANT_CLAUDE_EFFORTS);
    expect(levels({status:"failed", reason:"network"})).toEqual(ASSISTANT_CLAUDE_EFFORTS);
  });
  it("uses only the advertised levels, including an explicit lack of support", () => {
    expect(levels({status:"known",levels:["max","low"]})).toEqual(["low","max"]);
    expect(levels({status:"known",levels:[]}, "claude-opus-4-6")).toEqual([]);
  });
  it("doesn't enable effort for invalid IDs, account defaults, or another connection type", () => {
    expect(levels(undefined, "")).toEqual([]);
    expect(levels(undefined, "model[2m]")).toEqual([]);
    expect(claudeModelEfforts("claude-account","sonnet",undefined,{status:"known",levels:["low"]})).toEqual([]);
    expect(claudeModelEfforts("codex-custom",model)).toEqual([]);
  });
});
