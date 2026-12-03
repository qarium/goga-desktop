import { describe, expect, it, vi } from "vitest";
import { createExaClient, exaToolInput, exaTools, isExaTool } from "../src/host/assistant/exa";
import { assistantWebTurn } from "../src/host/assistant/assistant-web-scope";

const publicPage = "https://example.com/reference";
const endpoint = "https://mcp.exa.ai/mcp?tools=web_search_exa,web_fetch_exa";
const version = "2025-06-18";
const ok = (result: unknown, id = 2) => ({ jsonrpc: "2.0", id, result });
const json = (value: unknown, headers = {}) => ({
  status: 200,
  headers: { "content-type": "application/json", ...headers },
  text: JSON.stringify(value),
});
const fixture = (reply: { status: number; headers: Record<string, string>; text: string }, session?: string) => {
  const lookup = vi.fn(async () => [{ address: "93.184.215.14", family: 4 }]);
  const request = vi.fn()
    .mockResolvedValueOnce(json(ok({ protocolVersion: version }, 1),
      session ? { "mcp-session-id": session } : {}))
    .mockResolvedValueOnce({ status: 202, headers: {}, text: "" })
    .mockResolvedValueOnce(reply)
    .mockResolvedValueOnce({ status: 204, headers: {}, text: "" });
  return { call: createExaClient({ request, lookup }), lookup, request };
};

describe("the hosted Exa assistant client", () => {
  it("exposes only closed single-text inputs", () => {
    expect(exaTools.map(({ name }) => name)).toEqual(["web_search", "web_fetch"]);
    expect(isExaTool("web_fetch_exa")).toBe(false);
    expect(exaToolInput("web_search", { query: " public documentation " })).toEqual({ query: "public documentation" });
    expect(exaToolInput("web_fetch", { url: publicPage })).toEqual({ url: publicPage });
    expect(() => exaToolInput("web_search", { query: "public", maxResults: 20 })).toThrow();
    expect(() => exaToolInput("web_fetch", { urls: [publicPage] })).toThrow();
  });

  it("uses keyless MCP with the fixed search schema and a bounded safe result", async () => {
    const order = [
      "Title: Documentation\nURL: https://example.com/reference\nPublished: N/A\nAuthor: N/A\nHighlights:\nSearch excerpt",
      "Title: Wrong scheme\nURL: http://example.com/reference\nAuthor: N/A",
      "Title: Private URL\nURL: https://127.0.0.1/example\nAuthor: N/A",
      "Title: Credentials\nURL: https://example.com/reference?token=fixture\nAuthor: N/A",
      "Title: Duplicate\nURL: https://example.com/reference\nAuthor: N/A",
      "Title: Other\nURL: https://example.org/guide\nAuthor: N/A\nText: Other excerpt",
    ];
    const reply = {
      status: 200,
      headers: { "content-type": "text/event-stream; charset=utf-8" },
      text: `: keep-alive\r\n\r\ndata: {"jsonrpc":"2.0","method":"notifications/progress"}\r\n\r\ndata: ${JSON.stringify(ok({ content: [{ type: "text", text: "Note: synthetic fixture\n\n" + order.join("\n\n---\n\n") }] }))}\r\n\r\n`,
    };
    const { call, request, lookup } = fixture(reply, "opaque-session");
    await expect(call("web_search", { query: "public documentation" })).resolves.toEqual({
      provider: "exa", sources: [
        { title: "Documentation", url: publicPage, snippet: "Search excerpt" },
        { title: "Other", url: "https://example.org/guide", snippet: "Other excerpt" },
      ],
    });
    expect(lookup).not.toHaveBeenCalled();
    expect(request.mock.calls.map(([url]) => url)).toEqual([endpoint, endpoint, endpoint, endpoint]);
    expect(request.mock.calls.map(([, options]) => options.method)).toEqual(["POST", "POST", "POST", "DELETE"]);
    expect(request.mock.calls[2][1]).toMatchObject({
      headers: {
        accept: "application/json, text/event-stream", "content-type": "application/json",
        "mcp-session-id": "opaque-session", "mcp-protocol-version": version,
      },
      payload: { jsonrpc: "2.0", id: 2, method: "tools/call", params: {
        name: "web_search_exa", arguments: { query: "public documentation", numResults: 3 },
      } },
    });
    expect(Object.keys(request.mock.calls[2][1].headers).sort()).toEqual([
      "accept", "content-type", "mcp-protocol-version", "mcp-session-id",
    ]);
  });

  it("fetches one public page and handles the optional upstream metadata", async () => {
    const { call, request, lookup } = fixture(json(ok({ content: [{
      type: "text", text: `# Reference\nURL: ${publicPage}\nPublished: 2025-04-01\nAuthor: Fixture\n\n${"a".repeat(2500)}`,
    }] })));
    await expect(call("web_fetch", { url: publicPage })).resolves.toEqual({
      provider: "exa", title: "Reference", url: publicPage, text: "a".repeat(2400),
    });
    expect(lookup).toHaveBeenCalledExactlyOnceWith("example.com", { all: true });
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls[2][1]).toMatchObject({
      headers: { "mcp-protocol-version": version },
      payload: { params: { name: "web_fetch_exa", arguments: { urls: [publicPage], maxCharacters: 2400 } } },
    });
  });

  it.each([
    "https://localhost/", "https://test.local/", "https://[::1]/", "https://127.0.0.1/",
    "https://user:password@example.com/", "https://@example.com/", "https://example.com:444/",
    "https://example.com/reference?", "https://example.com/reference#", "https://example.com/%0afoo",
    "https://example.com/api%5fkey%3dfixture", "http://example.com/", "file:///public.txt",
  ])("rejects an unsafe URL before DNS or HTTPS: %s", async (url) => {
    const { call, request, lookup } = fixture(json(ok({})));
    await expect(call("web_fetch", { url })).rejects.toMatchObject({ code: "unsafe_url" });
    expect(lookup).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    "API_KEY=fixture", "Authorization: Bearer abcdefghi", "/Users/synthetic/example.txt",
    "read https://example.com/?token=fixture", "private\ntext", "a".repeat(241),
    "read %41PI%5fKEY%3dfixture",
  ])("rejects an unsafe query before any network traffic: %s", async (query) => {
    const { call, request, lookup } = fixture(json(ok({})));
    await expect(call("web_search", { query })).rejects.toMatchObject({ code: "invalid_input" });
    expect(lookup).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    { address: "10.0.1.1", family: 4 }, { address: "169.254.1.2", family: 4 },
    { address: "fe80::1", family: 6 }, { address: "::ffff:192.168.1.1", family: 6 },
  ])("does not send a hostname with any nonpublic address: $address", async ({ address, family }) => {
    const { call, request, lookup } = fixture(json(ok({})));
    lookup.mockResolvedValueOnce([{ address: "93.184.215.14", family: 4 }, { address, family }]);
    await expect(call("web_fetch", { url: publicPage })).rejects.toMatchObject({ code: "unsafe_url" });
    expect(request).not.toHaveBeenCalled();
  });

  it("honors cancellation before or during the DNS preflight", async () => {
    const { call, request, lookup } = fixture(json(ok({})));
    const controller = new AbortController();
    lookup.mockImplementationOnce(() => new Promise(() => {}));
    const pending = call("web_fetch", { url: publicPage }, controller.signal);
    controller.abort(new Error("not-for-model"));
    await expect(pending).rejects.toMatchObject({ code: "cancelled", message: "The Exa request was cancelled." });
    await expect(call("web_search", { query: "public docs" }, controller.signal)).rejects.toMatchObject({ code: "cancelled" });
    expect(request).not.toHaveBeenCalled();
  });

  it("bounds remote bodies and reports stable provider failures without reflecting remote text", async () => {
    const body = "synthetic remote error with API_KEY=fixture";
    for (const [reply, code] of [
      [json(ok({ content: [{ type: "text", text: body }], isError: true, _meta: { "ai.exa/rateLimited": true } })), "exa_rate_limit"],
      [{ status: 429, headers: {}, text: body }, "exa_rate_limit"],
      [{ status: 403, headers: {}, text: body }, "exa_access"],
      [{ status: 302, headers: { location: "https://example.com/redirect" }, text: body }, "exa_unavailable"],
      [{ status: 200, headers: { "content-type": "application/json" }, text: "a".repeat(129 * 1024) }, "exa_response"],
      [json(ok({ content: [{ type: "text", text: "bad" }] }, 99)), "exa_response"],
    ] as const) {
      const { call, request } = fixture(reply);
      const failure: { message: string; code: string } = await call("web_search", { query: "public docs" }).catch(error => error);
      expect(failure.code).toBe(code);
      expect(failure.message).not.toContain(body);
      expect(request).toHaveBeenCalledTimes(3);
    }
  });

  it("does not return an unrequested URL as a fetched page", async () => {
    for (const url of ["https://example.net/canonical", "https://localhost/private"]) {
      const { call, request } = fixture(json(ok({ content: [
        { type: "text", text: `# Unrequested page\nURL: ${url}\n\nnot authorized` },
      ] })));
      await expect(call("web_fetch", { url: publicPage })).rejects.toMatchObject({ code: "exa_response" });
      expect(request.mock.calls.map(([address]) => address)).toEqual([endpoint, endpoint, endpoint]);
    }
  });

  it("distinguishes an ordinary search without results from invalid provider data", async () => {
    const { call } = fixture(json(ok({ content: [{ type: "text", text: "No search results found. Please try a different query." }] })));
    await expect(call("web_search", { query: "public docs" })).resolves.toEqual({ provider: "exa", sources: [] });
  });
});

describe("Russian consent for public web research", () => {
  it("recognizes an unpunctuated mixed request with поищем and keeps the local change out of Exa", () => {
    const intent = assistantWebTurn("Давац поищем в интернете информацию о том как составлять чеклисты для тестирования задач и добавим в процесс создаение чек листа для тестирования");
    expect(intent?.allows("web_search", "как составлять чеклисты для тестирования задач")).toBe(true);
    expect(intent?.allows("web_search", "создаение чек листа для тестирования")).toBe(false);
    expect(intent?.allows("web_search", "тестирования задач и добавим в процесс")).toBe(false);
  });

  it("also stops before an imperative local edit and respects explicit refusals and local-only requests", () => {
    const intent = assistantWebTurn("Поищи в сети чеклисты для тестирования задач и добавь новый этап в процесс");
    expect(intent?.allows("web_search", "чеклисты для тестирования задач")).toBe(true);
    expect(intent?.allows("web_search", "новый этап в процесс")).toBe(false);
    expect(assistantWebTurn("Не поищем в интернете чеклисты для тестирования задач")).toBeUndefined();
    expect(assistantWebTurn("Давай поищем в проекте чеклисты для тестирования задач")).toBeUndefined();
  });
});
