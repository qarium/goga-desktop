import { afterEach, describe, expect, it } from "vitest";
import {
  describeClaudeResponseIssue,
  type ClaudeResponseIssue,
} from "../src/host/assistant/claude-response-issue";
import { getLocale, setLocale } from "../src/shared/i18n";

const originalLocale = getLocale();
afterEach(() => setLocale(originalLocale));

describe("Claude custom server response diagnostics", () => {
  it("distinguishes an HTML page from a non-streaming JSON response", () => {
    setLocale("en");
    const reply = { route: "messages", status: 200 } as const;
    expect(describeClaudeResponseIssue({ ...reply, kind: "html" })).toBe(
      "POST /v1/messages · HTTP 200. The server returned an HTML page. Check the base URL in the provider’s Anthropic API instructions.",
    );
    expect(describeClaudeResponseIssue({ ...reply, kind: "nonStreamingJson" })).toBe(
      "POST /v1/messages · HTTP 200. The server returned JSON instead of a streaming response. Check whether the endpoint supports streaming Anthropic Messages.",
    );
  });

  it("names the specific route and localizes the reason at display time", () => {
    setLocale("ru");
    expect(describeClaudeResponseIssue({
      kind: "jsonShape", route: "countTokens", status: 200,
    })).toBe(
      "POST /v1/messages/count_tokens · HTTP 200. Структура ответа JSON не соответствует Anthropic Messages API.",
    );
  });

  it("does not interpolate raw response, address, or malformed metadata", () => {
    setLocale("en");
    const extra = {
      kind: "credential", route: "messages", status: 200,
      address: "private.example.org/token", response: "synthetic-key",
    } as const;
    expect(describeClaudeResponseIssue(extra)).toBe(
      "POST /v1/messages · HTTP 200. Goga blocked a response that contained a credential.",
    );
    for (const issue of [
      { ...extra, status: "synthetic-key" },
      { ...extra, route: "private.example.org/token" },
      { ...extra, kind: "synthetic-key" },
    ])
      expect(describeClaudeResponseIssue(issue as unknown as ClaudeResponseIssue)).toBe(
        "The custom server did not return a compatible Anthropic Messages API reply.",
      );
  });
});
