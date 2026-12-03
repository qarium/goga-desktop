import { expect, it } from "vitest";
import { canUseClaudeNativeWeb } from "../src/host/assistant/claude-native-web-qualification";

const custom = {agent:"claude",auth:"claude-custom",endpoint:"https://api.z.ai/api/anthropic"};

it("makes stock web available in normal Custom project and topic turns, but never in account or other harnesses", () => {
  for (const cwd of ["/Users/example/project", "/Users/example/topics/example"]) {
    expect(canUseClaudeNativeWeb(custom, cwd, true, true)).toBe(true);
    expect(canUseClaudeNativeWeb({...custom,endpoint:"https://another.example/anthropic"}, cwd, true, true)).toBe(true);
    expect(canUseClaudeNativeWeb(custom, cwd, false, true)).toBe(false);
    expect(canUseClaudeNativeWeb(custom, cwd, true, false)).toBe(false);
    expect(canUseClaudeNativeWeb({...custom,auth:"claude-account"}, cwd, true, true)).toBe(false);
    expect(canUseClaudeNativeWeb({...custom,agent:"codex"}, cwd, true, true)).toBe(false);
  }
  expect(canUseClaudeNativeWeb(custom, undefined, true, true)).toBe(false);
});
