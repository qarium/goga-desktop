import { afterEach, describe, expect, it, vi } from "vitest";
import { once } from "node:events";
import { createServer, ServerResponse } from "node:http";
import type { AddressInfo, Socket } from "node:net";
import { Agent, getGlobalDispatcher } from "undici";
import {
  chatgptModelGateway,
  cloudProvider,
  customCodexModelGateway,
  localCodexModelGateway,
  modelGateway,
  openCodeChatGPTModelGateway,
} from "../src/host/assistant/model-gateway";
import { connectionFields } from "../src/host/assistant/domain";
import {
  admitOpenCodeResponsesEvent,
  openCodeSkillStream,
  projectOpenCodeChat,
  projectOpenCodeResponses,
} from "../src/host/assistant/opencode-responses";
const profile = {
  id: "a",
  name: "Test",
  agent: "codex" as const,
  model: "fixture",
  endpoint: "https://api.openai.com/v1",
  envKeys: ["OPENAI_API_KEY"],
};
const closes: Array<() => void> = [];
afterEach(() => {
  closes.splice(0).forEach((stop) => stop());
});
it("only provider-compatible canonical destinations can receive a connection key", () => {
  expect(cloudProvider(profile)).toBe("openai");
  expect(cloudProvider({ ...profile, agent: "claude" })).toBeUndefined();
  for (const endpoint of [
    "https://api.openai.com.evil.invalid/v1",
    "https://api.openai.com/v1?alt=x",
    "https://a@api.openai.com/v1",
    "https://other.invalid/v1",
    "http://127.0.0.1:101/v1",
  ])
    expect(() =>
      connectionFields({ ...profile, id: undefined, endpoint }),
    ).toThrow();
});
it("an inference relay is per turn: no cross-account use, arbitrary URLs, redirects, agent-provided headers or hosted tools", async () => {
  const responses = vi.fn(
    async () =>
      new Response("data: ok\n\n", {
        headers: { "content-type": "text/event-stream" },
      }),
  );
  const stop = new AbortController(),
    r = await modelGateway(
      profile,
      "openai",
      { OPENAI_API_KEY: "only-in-parent" },
      stop.signal,
      responses,
    );
  closes.push(r.close);
  const call = (route: string, body: unknown, key = r.token) =>
    fetch(r.endpoint + route, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + key,
        "x-api-key": key,
        "x-secret-other": "must-not-travel",
      },
      body: JSON.stringify(body),
    });
  const model = { model: "fixture", input: "synthetic question", stream: true };
  expect((await call("/responses", model, "foreign")).status).toBe(403);
  expect((await call("/files", model)).status).toBe(403);
  expect((await call("/responses", { ...model, model: "other" })).status).toBe(
    403,
  );
  expect(
    (await call("/responses", { ...model, tools: [{ type: "web_search" }] }))
      .status,
  ).toBe(403);
  expect(
    (
      await call("/responses", {
        ...model,
        input: [{ type: "input_image", image_url: "https://example.invalid" }],
      })
    ).status,
  ).toBe(403);
  for (const entry of [
    { type: "namespace", name: "mix", tools: [{ type: "web_search" }] },
    {
      type: "namespace",
      name: "mix",
      tools: [{ type: "namespace", tools: [] }],
    },
    { type: "computer_use" },
  ])
    expect(
      (await call("/responses", { ...model, tools: [entry] })).status,
    ).toBe(403);
  expect(responses).not.toHaveBeenCalled();
  expect(await (await call("/responses", model)).text()).toBe("data: ok\n\n");
  const calls = responses.mock.calls as unknown as [string, RequestInit][];
  expect(calls).toHaveLength(1);
  expect(calls[0][0]).toBe("https://api.openai.com/v1/responses");
  expect(calls[0][1].headers).toEqual({
    "content-type": "application/json",
    authorization: "Bearer only-in-parent",
  });
  expect(calls[0][1].redirect).toBe("error");
  expect(JSON.parse(String(calls[0][1].body)).store).toBe(false);
  const fn = {
    type: "namespace",
    name: "mcp__goga_desktop",
    tools: [
      { type: "function", name: "git_diff", parameters: { type: "object" } },
    ],
  };
  expect((await call("/responses", { ...model, tools: [fn] })).status).toBe(
    200,
  );
  stop.abort();
  await expect(call("/responses", model)).rejects.toThrow();
});

it("uses a per-turn loopback capability for ChatGPT plan Responses without disclosing OAuth credentials to Codex", async () => {
  const upstream = vi.fn<typeof fetch>(
    async () =>
      new Response("data: plan result\n\n", {
        headers: { "content-type": "text/event-stream; charset=utf-8" },
      }),
  );
  const r = await chatgptModelGateway(
    profile,
    "only-in-main-oauth",
    new AbortController().signal,
    upstream,
    { names: ["git_diff"], nativeQuestion: false },
  );
  closes.push(r.close);
  expect(r.token).not.toContain("only-in-main-oauth");
  const post = (route: string, body: unknown, credential = r.token) =>
    fetch(r.endpoint + route, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + credential,
        "user-agent": "untrusted",
        "openai-organization": "must-not-forward",
      },
      body: JSON.stringify(body),
    });
  const input = [
    {
      type: "message",
      role: "user",
      content: [{ type: "input_text", text: "fixture" }],
    },
  ];
  const body = {
    model: "fixture",
    input,
    instructions: "Answer briefly",
    stream: true,
    store: true,
  };
  for (const [route, payload] of [
    ["/chat/completions", body],
    ["/models", body],
    ["/responses?different", body],
    ["/responses", { ...body, model: "another" }],
    ["/responses", { ...body, input: "not an array" }],
    [
      "/responses",
      {
        ...body,
        input: [
          ...input,
          { type: "message", role: "system", content: "not allowed" },
        ],
      },
    ],
    [
      "/responses",
      { ...body, input: [...input, { type: "item_reference", id: "remote" }] },
    ],
    [
      "/responses",
      {
        ...body,
        input: [
          ...input,
          { type: "additional_tools", tools: [{ type: "web_search" }] },
        ],
      },
    ],
    ["/responses", { ...body, additional_tools: [{ type: "web_search" }] }],
    ["/responses", { ...body, previous_response_id: "prev_1" }],
    ["/responses", { ...body, conversation: "previous" }],
    ["/responses", { ...body, background: true }],
    [
      "/responses",
      {
        ...body,
        tools: [
          { type: "namespace", name: "fake", tools: [{ type: "web_search" }] },
        ],
      },
    ],
    ["/responses", { ...body, tool_choice: { type: "web_search" } }],
  ] as const)
    expect((await post(route, payload)).status).toBe(403);

  expect(
    (await post("/responses", body, "not-the-loopback-token")).status,
  ).toBe(403);
  expect(upstream).not.toHaveBeenCalled();
  const tool = {
    type: "namespace",
    name: "mcp__goga_desktop",
    tools: [
      { type: "function", name: "git_diff", parameters: { type: "object" } },
    ],
  };
  const result = await post("/responses", {
    ...body,
    stream: false,
    tools: [tool],
    temperature: 0.2,
    prompt_cache_retention: "24h",
    prompt_cache_key: "agent-local",
    max_output_tokens: 100,
    client_metadata: { "x-codex-session-id": "adapter-local" },
  });
  expect(result.status).toBe(200);
  expect(await result.text()).toBe("data: plan result\n\n");
  expect(upstream).toHaveBeenCalledTimes(1);
  const [url, init] = upstream.mock.calls[0];
  expect(url).toBe("https://api.openai.com/v1/responses");
  expect(init?.redirect).toBe("error");
  const headers = new Headers(init?.headers);
  expect(headers.get("authorization")).toBe("Bearer only-in-main-oauth");
  expect(headers.get("openai-organization")).toBeNull();
  expect(headers.get("user-agent")).toContain("goga-desktop");
  expect(JSON.parse(String(init?.body))).toEqual({
    model: "fixture",
    input,
    instructions: "Answer briefly",
    store: false,
    stream: true,
    tools: [tool],
    prompt_cache_key: "agent-local",
  });
});

it("does not deliver an OAuth credential to an API-mode route or another adapter", async () => {
  const signal = new AbortController().signal;
  for (const p of [
    { ...profile, agent: "qwen" as const },
    { ...profile, model: "" },
  ])
    await expect(chatgptModelGateway(p, "oauth", signal)).rejects.toThrow();
  await expect(
    chatgptModelGateway(profile, "header\nspoof", signal),
  ).rejects.toThrow();
});

it
  .skipIf(process.env.GOGA_ASSISTANT_CLOUD_FIXTURE !== "1")
  .each(["codex", "claude", "opencode", "qwen"] as const)(
  "%s preserves its real tool-call wire shape through the cloud relay (upstream is a loopback fixture)",
  async (agent) => {
    const { ManagedACP } = await import("../src/host/assistant/transport");
    const { withAssistantModel } =
      await import("./helpers/assistant-model-fixture");
    const path = await import("node:path");
    const name = "fixture_read";
    let called = false;
    await withAssistantModel([{ name, args: () => ({}) }], async (port) => {
      const runtime = new ManagedACP(
        path.resolve("node_modules/@qwen-code/qwen-code"),
        path.resolve(
          "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
        ),
        undefined,
        async (target, init) => {
          const dest = new URL(String(target));
          expect(dest.host).toBe(
            agent === "claude" ? "api.anthropic.com" : "api.openai.com",
          );
          const headers = new Headers(init?.headers);
          expect(
            headers.get(agent === "claude" ? "x-api-key" : "authorization"),
          ).toContain("only-fixture-credential");
          // Never grant external network access to this test, even for malformed destinations.
          return fetch("http://127.0.0.1:" + port + dest.pathname, init);
        },
      );
      const result = await runtime.ask(
        {
          ...profile,
          agent,
          endpoint:
            agent === "claude"
              ? "https://api.anthropic.com/v1"
              : "https://api.openai.com/v1",
          env: {
            [agent === "claude" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"]:
              "only-fixture-credential",
          },
        },
        {
          intent: "screen.help",
          question: "Ask the test tool",
          attachments: [],
        },
        [],
        AbortSignal.timeout(45000),
        {
          list: [
            {
              name,
              description: "Read the explicitly chosen synthetic value.",
              inputSchema: {
                type: "object",
                properties: {},
                additionalProperties: false,
              },
            },
          ],
          call: async (n) => {
            expect(n).toBe(name);
            called = true;
            return { answer: "synthetic" };
          },
        },
      );
      expect(result).toContain("synthetic desktop reply");
      expect(called).toBe(true);
    });
  },
  60000,
);

it
  .skipIf(process.env.GOGA_ASSISTANT_CLOUD_FIXTURE !== "1")
  .each(["relay", "linked connection", "temporary connection"] as const)(
  "the bundled Codex sends a plan-compatible answer and approved tool call via %s (synthetic upstream)",
  async (mode) => {
    const { ManagedACP } = await import("../src/host/assistant/transport");
    const { withAssistantModel } =
      await import("./helpers/assistant-model-fixture");
    const path = await import("node:path");
    const name = "fixture_read";
    const signal = AbortSignal.timeout(45000);
    await withAssistantModel(
      [{ name, args: () => ({}) }],
      async (port, routes) => {
        const upstream = vi.fn<typeof fetch>(async (dest, init) => {
          expect(dest).toBe("https://api.openai.com/v1/responses");
          const headers = new Headers(init?.headers);
          expect(headers.get("authorization")).toBe("Bearer mock-oauth-bearer");
          const body = JSON.parse(String(init?.body));
          expect(body).toMatchObject({
            store: false,
            stream: true,
            model: profile.model,
          });
          expect(body.input).toBeInstanceOf(Array);
          expect(JSON.stringify(body)).not.toContain("mock-oauth-bearer");
          expect(JSON.stringify(body)).not.toContain(
            "must-not-use-old-api-key",
          );
          const response = await fetch(
            "http://127.0.0.1:" + port + "/v1/responses",
            init,
          );
          // The live account returned HTTP 200 with genuine SSE bytes but no MIME header.
          return mode === "temporary connection"
            ? new Response(response.body, { status: response.status })
            : response;
        });
        const relay =
          mode === "relay"
            ? await chatgptModelGateway(
                profile,
                "mock-oauth-bearer",
                signal,
                upstream,
              )
            : undefined;
        const accountFixture = () => ({
          accessToken: vi.fn(async () => "mock-oauth-bearer"),
          models: vi.fn(async () => [
            { id: profile.model, name: "Test model" },
          ]),
        });
        const account = accountFixture();
        const temporary = accountFixture();
        const usesTemporary = mode === "temporary connection";
        const registration = usesTemporary
          ? "temporary-fixture"
          : "saved-fixture";
        try {
          const runtime = new ManagedACP(
            path.resolve("node_modules/@qwen-code/qwen-code"),
            path.resolve(
              "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
            ),
            undefined,
            upstream,
            false,
            account,
            temporary,
          );
          const call = vi.fn(async () => ({ answer: "synthetic" }));
          const result = await runtime.ask(
            relay
              ? {
                  ...profile,
                  endpoint: relay.endpoint,
                  env: { OPENAI_API_KEY: relay.token },
                }
              : {
                  ...profile,
                  auth: "chatgpt",
                  chatGPTRegistration: registration,
                  ...(usesTemporary ? { lifetime: "session" as const } : {}),
                  model: "",
                  endpoint: "",
                  env: { OPENAI_API_KEY: "must-not-use-old-api-key" },
                },
            {
              intent: "screen.help",
              question: "Ask the synthetic tool",
              attachments: [],
            },
            [],
            signal,
            {
              list: [
                {
                  name,
                  description: "Read the explicitly chosen fixture.",
                  inputSchema: { type: "object", properties: {} },
                },
              ],
              call,
            },
          );
          expect(result).toContain("synthetic desktop reply");
          expect(call).toHaveBeenCalledTimes(1);
          expect(routes).toEqual(["POST /v1/responses", "POST /v1/responses"]);
          expect(upstream).toHaveBeenCalledTimes(2);
          const used = usesTemporary ? temporary : account;
          const unused = usesTemporary ? account : temporary;
          expect(unused.models).not.toHaveBeenCalled();
          expect(unused.accessToken).not.toHaveBeenCalled();
          if (relay) {
            expect(used.models).not.toHaveBeenCalled();
            expect(used.accessToken).not.toHaveBeenCalled();
          } else {
            expect(used.models).toHaveBeenCalledExactlyOnceWith(
              registration,
              signal,
            );
            expect(used.accessToken).toHaveBeenCalledExactlyOnceWith(
              registration,
              signal,
            );
          }
        } finally {
          relay?.close();
        }
      },
    );
  },
  60000,
);

it("preserves the reason a ChatGPT turn could not deliver a completed answer", async () => {
  const cases = [
    {
      up: async () => new Response("private provider details", { status: 502 }),
      reason: { kind: "http", status: 502 },
    },
    {
      up: async () => new Response('{"answer":"not SSE"}'),
      reason: { kind: "media" },
    },
    {
      up: async () => {
        throw new TypeError("private fetch data");
      },
      reason: { kind: "network" },
    },
    {
      up: async () =>
        new Response(
          'data: {"type":"response.output_text.delta","delta":"partial"}\n\n',
          { headers: { "content-type": "text/event-stream" } },
        ),
      reason: { kind: "incomplete" },
    },
  ];
  for (const { up, reason } of cases) {
    const relay = await chatgptModelGateway(
      { ...profile, model: "fixture" },
      "synthetic-oauth",
      new AbortController().signal,
      up as typeof fetch,
    );
    try {
      const response = await fetch(relay.endpoint + "/responses", {
        method: "POST",
        headers: {
          authorization: "Bearer " + relay.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "fixture",
          input: [{ role: "user", content: "test" }],
        }),
      });
      await response.text();
      expect(relay.failure()).toEqual(reason);
    } finally {
      relay.close();
    }
  }
});

const testPlanSecret = "fixture-oauth-not-for-codex";
const planResponse = {
  id: "resp_fixture",
  object: "response",
  status: "in_progress",
  output: [],
};
const encoder = new TextEncoder();
const planEvent = (type: string, fields: object = {}) =>
  `event: ${type}\ndata: ${JSON.stringify({ type, ...fields })}\n\n`;
const planCreated = planEvent("response.created", { response: planResponse });
const planComplete = planEvent("response.completed", {
  response: { ...planResponse, status: "completed" },
});
const planDelta = (delta: string, itemId = "msg_fixture") =>
  planEvent("response.output_text.delta", {
    item_id: itemId,
    output_index: 0,
    content_index: 0,
    delta,
  });
async function planRelay(
  supply: (signal: AbortSignal, request?: RequestInit) => Response | Promise<Response>,
  mode: "chatgpt" | "codex-custom" = "chatgpt",
) {
  const signal = new AbortController().signal;
  const mockFetch: typeof fetch = async (_url, init) =>
    supply(init?.signal as AbortSignal, init);
  const relay =
    mode === "chatgpt"
      ? await chatgptModelGateway(profile, testPlanSecret, signal, mockFetch)
      : await customCodexModelGateway(
          {
            ...profile,
            auth: mode,
            endpoint: "https://models.example.com/v1",
            envKeys: [],
          },
          {},
          signal,
          mockFetch,
        );
  closes.push(relay.close);
  return {
    ...relay,
    turn: (signal?: AbortSignal, input: unknown[] = [{ role: "user", content: "test" }]) =>
      fetch(relay.endpoint + "/responses", {
        method: "POST",
        headers: {
          authorization: "Bearer " + relay.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          model: "fixture",
          input,
        }),
        signal,
      }),
  };
}
function planSource(cancel?: () => Promise<void>) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  return {
    stream: new ReadableStream<Uint8Array>({
      start(value) {
        controller = value;
      },
      cancel,
    }),
    push: (...parts: Array<string | Uint8Array>) =>
      parts.forEach((part) =>
        controller.enqueue(
          typeof part === "string" ? encoder.encode(part) : part,
        ),
      ),
    end: () => controller.close(),
    fail: (error: Error) => controller.error(error),
  };
}
async function readThrough(
  reader: ReadableStreamDefaultReader<Uint8Array>,
  marker: string,
) {
  const decode = new TextDecoder();
  let text = "";
  while (!text.includes(marker)) {
    const next = await reader.read();
    if (next.done) throw Error("Fixture received EOF before expected event");
    text += decode.decode(next.value, { stream: true });
  }
  return text;
}

it("streams verified headerless ChatGPT Responses before upstream completion, preserving split UTF-8", async () => {
  const source = planSource();
  const relay = await planRelay(() => new Response(source.stream));
  const signal = AbortSignal.timeout(2_000);
  try {
    const request = relay.turn(signal);
    const opening = encoder.encode(planCreated + planDelta("Первый ответ"));
    // Split mid-field and inside the Cyrillic character, not at a frame boundary.
    const split = opening.indexOf(encoder.encode("П")[0]) + 1;
    expect(split).toBeGreaterThan(planCreated.length);
    source.push(
      opening.slice(0, 52),
      opening.slice(52, split),
      opening.slice(split),
    );
    const response = await request;
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/event-stream");
    const reader = response.body!.getReader();
    const first = await readThrough(reader, "Первый ответ");
    expect(first).toContain(planCreated);
    expect(first).not.toContain("response.completed");
    const secondReply = planDelta(" and more");
    source.push(secondReply);
    const second = await readThrough(reader, "and more");
    expect(second).toContain(secondReply);
    source.push(planComplete);
    source.end();
    expect(await readThrough(reader, "response.completed")).toContain(
      planComplete,
    );
    expect((await reader.read()).done).toBe(true);
    expect(relay.failure()).toBeUndefined();
  } finally {
    relay.close();
  }
});

it("rejects invalid or private headerless preambles before starting a successful response", async () => {
  let supplied = new Response(
    encoder.encode(planCreated + planDelta("answer") + planComplete),
  );
  const relay = await planRelay(() => supplied);
  try {
    const success = await relay.turn();
    expect(success.status).toBe(200);
    expect(await success.text()).toBe(
      planCreated + planDelta("answer") + planComplete,
    );
    for (const value of [
      "<html>not a response</html>",
      '{"answer":"not streamed"}',
      planDelta("orphan delta"),
      planEvent("response.created") + planComplete,
      planEvent("response.unexpected") + planComplete,
      planCreated.replace(
        /^event: response.created/,
        "event: response.unexpected",
      ) + planComplete,
      planCreated.replace("resp_fixture", testPlanSecret) + planComplete,
      planEvent("response.created", {
        response: { ...planResponse, [testPlanSecret]: "private" },
      }) + planComplete,
      planCreated +
        planEvent("response.output_text.delta", { delta: testPlanSecret }) +
        planComplete,
    ]) {
      supplied = new Response(encoder.encode(value));
      const failure = await relay.turn();
      expect(failure.status).toBe(502);
      expect(await failure.text()).toBe("Model request unavailable");
      expect(relay.failure()).toEqual({ kind: "media" });
    }
    supplied = new Response(planCreated + planComplete, {
      headers: { "Content-Type": "text/plain" },
    });
    expect((await relay.turn()).status).toBe(502);
  } finally {
    relay.close();
  }
});

it("preserves a genuine completed-only fallback without fabricating partial events", async () => {
  const relay = await planRelay(
    () => new Response(encoder.encode(planComplete)),
  );
  const response = await relay.turn();
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(planComplete);
  expect(relay.failure()).toBeUndefined();
});

it.each([
  [
    "malformed trailing bytes",
    planComplete + "<html>proxy data</html>\n\n",
    "media",
  ],
  [
    "truncated data frame",
    'event: response.completed\ndata: {"type":',
    "incomplete",
  ],
  [
    "provider failure",
    planEvent("response.failed", {
      response: { ...planResponse, status: "failed" },
    }),
    "provider",
  ],
] as const)(
  "does not deliver a final event for %s after live headerless progress",
  async (_name, tail, reason) => {
    const source = planSource();
    const relay = await planRelay(() => new Response(source.stream));
    try {
      const request = relay.turn(AbortSignal.timeout(2_000));
      source.push(planCreated, planDelta("safe live prefix"));
      const response = await request;
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      expect(await readThrough(reader, "safe live prefix")).not.toContain(
        "response.completed",
      );
      source.push(tail);
      source.end();
      await expect(reader.read()).rejects.toThrow();
      expect(relay.failure()).toEqual({ kind: reason });
    } finally {
      relay.close();
    }
  },
);

it("Codex custom validates a base URL before opening a relay", async () => {
  const network = await import("../src/host/assistant/custom-codex-network");
  expect(
    network.customCodexEndpoint(
      "https://Models.Example.com:8443/api/openai/v1/",
    ),
  ).toBe("https://models.example.com:8443/api/openai/v1");
  for (const url of [
    "http://models.example.com/v1",
    "https://user:secret@models.example.com/v1",
    "https://@models.example.com/v1",
    "https://models.example.com/v1?key=secret",
    "https://models.example.com/v1#secret",
    "https://models.example.com/v1/../unexpected",
    "https://models.example.com/v1/%2e%2e",
    "https://models.example.com\\unexpected/v1",
    "https://models.example.com/v1/responses",
    "https://models.local/v1",
    "https://metadata.google.internal/v1",
    "https://localhost/v1",
    "https://localhost./v1",
    "https://service/v1",
    "https://0x7f000001/v1",
    "https://[::ffff:127.0.0.1]/v1",
  ])
    expect(() => network.customCodexEndpoint(url)).toThrow();
});

it("Claude custom validates a public HTTPS base and rejects full Anthropic method URLs", async () => {
  const { customClaudeEndpoint } = await import("../src/host/assistant/custom-codex-network");
  expect(customClaudeEndpoint("https://Models.Example.com:8443/vendor/v1/"))
    .toBe("https://models.example.com:8443/vendor/v1");
  expect(customClaudeEndpoint("https://models.example.com/vendor/"))
    .toBe("https://models.example.com/vendor/v1");
  expect(customClaudeEndpoint("https://models.example.com"))
    .toBe("https://models.example.com/v1");
  for (const url of [
    "http://models.example.com/v1",
    "https://user:secret@models.example.com/v1",
    "https://models.example.com/v1?key=secret",
    "https://models.example.com/v1#secret",
    "https://models.example.com/v1/%2e%2e",
    "https://models.example.com/v1/messages",
    "https://models.example.com/v1/MESSAGES/count_tokens/",
    "https://127.0.0.1/v1",
    "https://models.internal/v1",
  ])
    expect(() => customClaudeEndpoint(url)).toThrow();
});

const customClaudeProfile = {
  ...profile,
  agent: "claude" as const,
  auth: "claude-custom" as const,
  endpoint: "https://models.example.com/vendor/v1",
  envKeys: [],
};
const claudeMessages = { model: "fixture", messages: [{ role: "user", content: "ask" }] };
const claudeStream = [
  'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_fixture","type":"message","role":"assistant","content":[]}}\n\n',
  'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
  'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"answer"}}\n\n',
  'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
  'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
  'event: message_stop\ndata: {"type":"message_stop"}\n\n',
].join("");

it("keeps a focused diagnostic in the exact Claude Messages tool catalogue", async () => {
  const { customClaudeModelGateway } = await import("../src/host/assistant/model-gateway");
  const tools = ["mcp__goga_desktop__ask_desktop_user", "mcp__goga_desktop__bash"];
  const systemTag = "Production-generated diagnostic system marker.";
  const upstream = vi.fn<typeof fetch>().mockImplementation(async () =>
    new Response(claudeStream, { headers: { "content-type": "text/event-stream" } }));
  const relay = await customClaudeModelGateway(customClaudeProfile, {},
    new AbortController().signal, upstream, { systemTag, tools });
  closes.push(relay.close);
  const post = (system: string, names: string[]) => fetch(relay.endpoint + "/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": relay.token },
    body: JSON.stringify({ model: customClaudeProfile.model, messages: [{ role: "user", content: "example" }],
      system: [{ type: "text", text: system }], stream: true,
      tools: names.map(name => ({ name, input_schema: { type: "object" } })) }),
  });
  const auxiliary = await post("An auxiliary task without the desktop diagnostic instructions.", []);
  expect(auxiliary.status).not.toBe(200);
  expect(relay.failure()).toBeUndefined();
  const missing = await post(systemTag, tools.slice(1));
  expect(missing.status).not.toBe(200);
  expect(relay.failure()).toEqual({ kind: "toolCatalog" });
  expect(upstream).not.toHaveBeenCalled();
  const correct = await post(systemTag, [...tools].reverse());
  expect(correct.status).toBe(200);
  expect(await correct.text()).toContain("message_stop");
  expect(upstream).toHaveBeenCalledOnce();
  expect(relay.failure()).toBeUndefined();
});

it("distinguishes a local refusal to send an external image from a provider authorization failure", async () => {
  const {customClaudeModelGateway}=await import("../src/host/assistant/model-gateway");
  const upstream=vi.fn<typeof fetch>();
  const relay=await customClaudeModelGateway(customClaudeProfile,{},new AbortController().signal,upstream);
  closes.push(relay.close);
  const res=await fetch(relay.endpoint+"/messages",{
    method:"POST",headers:{"content-type":"application/json","x-api-key":relay.token},
    body:JSON.stringify({model:customClaudeProfile.model,stream:true,messages:[{role:"user",content:[
      {type:"image",source:{type:"url",url:"https://example.invalid/private"}},
    ]}]}),
  });
  expect(res.status).toBe(400);
  expect(relay.failure()).toEqual({kind:"localImage"});
  expect(relay.authorizationDenied?.aborted).not.toBe(true);
  expect(upstream).not.toHaveBeenCalled();
});

it("grants extra body budget only to the bytes of an approved native Read",async()=>{
  const {customClaudeModelGateway}=await import("../src/host/assistant/model-gateway");
  const {claudeReadImageTurn}=await import("../src/host/assistant/claude-read-images");
  const up=vi.fn<typeof fetch>().mockImplementation(async()=>new Response(claudeStream,{headers:{"content-type":"text/event-stream"}}));
  const turn=claudeReadImageTurn(), relay=await customClaudeModelGateway(customClaudeProfile,{},new AbortController().signal,up,undefined,undefined,undefined,turn.parts);
  closes.push(relay.close);
  const id="toolu_read",data=Buffer.alloc(2*1024*1024,57).toString("base64");
  const post=(extra="")=>fetch(relay.endpoint+"/messages",{method:"POST",headers:{"content-type":"application/json","x-api-key":relay.token},
    body:JSON.stringify({model:customClaudeProfile.model,stream:true,messages:[
      {role:"assistant",content:[{type:"tool_use",id,name:"Read",input:{file_path:"/fixture.png"}}]},
      {role:"user",content:[{type:"tool_result",tool_use_id:id,content:[{type:"image",source:{type:"base64",media_type:"image/png",data}}]},{type:"text",text:extra}]},
    ]})});
  expect((await post()).status).toBe(413);expect(up).not.toHaveBeenCalled();
  turn.approve(id);
  const accepted=await post();expect(accepted.status).toBe(200);expect(await accepted.text()).toContain("message_stop");
  expect(JSON.parse(String(up.mock.calls[0][1]?.body)).messages[1].content[0].content[0].source.data).toBe(data);
  expect((await post("x".repeat(2*1024*1024))).status).toBe(413);
  expect(up).toHaveBeenCalledOnce();
});

it("Claude custom only forwards Messages requests to its own base with the selected optional Anthropic key", async () => {
  const { customClaudeModelGateway } = await import("../src/host/assistant/model-gateway");
  const eventStream = claudeStream.replace(
    "event: message_delta\n",
    'event: extension_event\ndata: {"type":"extension_event"}\n\nevent: message_delta\n',
  ).replaceAll("\n", "\r\n");
  const encoder = new TextEncoder();
  const sse = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(eventStream.slice(0, 21)));
      controller.enqueue(encoder.encode(eventStream.slice(21, 119)));
      controller.enqueue(encoder.encode(eventStream.slice(119)));
      // A provider can keep the HTTP connection open after message_stop.
    },
  });
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({ input_tokens: 23 }))
    .mockResolvedValueOnce(new Response(sse, {
      headers: { "content-type": "text/event-stream" },
    }));
  type Relay = Awaited<ReturnType<typeof customClaudeModelGateway>>;
  const signal = new AbortController().signal;
  const noKey = await customClaudeModelGateway(customClaudeProfile, {
    ANTHROPIC_API_KEY: "ambient-ignored",
  }, signal, upstream);
  closes.push(noKey.close);
  const post = (relay: Relay, route: string, body: unknown) => fetch(relay.endpoint + route, {
    method: "POST",
    headers: {
      "content-type": "application/json", "x-api-key": relay.token,
      authorization: "Bearer untrusted", cookie: "must-not-travel",
      "anthropic-version": "UNTRUSTED", "anthropic-beta": "must-not-travel",
    },
    body: JSON.stringify(body),
  });
  const counted = await post(noKey, "/messages/count_tokens?beta=true", claudeMessages);
  expect(counted.status).toBe(200);
  expect(await counted.json()).toEqual({ input_tokens: 23 });
  expect(upstream.mock.calls[0][0]).toBe(customClaudeProfile.endpoint + "/messages/count_tokens");
  const firstHeaders = new Headers(upstream.mock.calls[0][1]?.headers);
  expect(firstHeaders.get("anthropic-version")).toBe("2023-06-01");
  for (const header of ["x-api-key", "authorization", "cookie", "anthropic-beta"])
    expect(firstHeaders.has(header)).toBe(false);

  const key = "private-fixture-claude-custom-key";
  const keyed = await customClaudeModelGateway({
    ...customClaudeProfile, envKeys: ["ANTHROPIC_API_KEY"],
  }, { ANTHROPIC_API_KEY: key, OPENAI_API_KEY: "unrelated" }, signal, upstream);
  closes.push(keyed.close);
  expect(keyed.token).not.toContain(key);
  for (const route of ["/models", "/responses", "/chat/completions", "/messages?path=other"])
    expect((await post(keyed, route, claudeMessages)).status).toBe(403);
  for (const body of [
    { model: "fixture", input: "OpenAI dialect" },
    { ...claudeMessages, model: "other" },
    { ...claudeMessages, tools: [{ type: "web_search_20250305", name: "web_search" }] },
    { ...claudeMessages, tool_choice: { type: "function", name: "local" } },
    { ...claudeMessages, tool_choice: { type: "tool", name: "undeclared" } },
    { ...claudeMessages, messages: [{ role: "user", content: key }] },
    { ...claudeMessages, messages: [{ role: "user", content: keyed.token }] },
  ])
    expect((await post(keyed, "/messages", body)).status).toBe(403);
  expect(upstream).toHaveBeenCalledTimes(1);
  const response = await post(keyed, "/messages", {
    ...claudeMessages, max_tokens: 64, stream: true,
    tools: [{ name: "local", input_schema: { type: "object" } }],
    tool_choice: { type: "tool", name: "local" },
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(claudeStream);
  expect(keyed.failure()).toBeUndefined();
  expect(upstream).toHaveBeenCalledTimes(2);
  const [destination, forwarded] = upstream.mock.calls[1];
  expect(destination).toBe(customClaudeProfile.endpoint + "/messages");
  expect(forwarded?.redirect).toBe("error");
  expect(new Headers(forwarded?.headers).get("x-api-key")).toBe(key);
  expect(new Headers(forwarded?.headers).has("authorization")).toBe(false);
  expect(String(forwarded?.body)).not.toContain(keyed.token);
  expect(String(forwarded?.body)).not.toContain(key);
});

it("uses the same Messages routes for a Claude Code provider prefix as for an explicit /v1 base", async () => {
  const { customClaudeModelGateway } = await import("../src/host/assistant/model-gateway");
  const prefix = "https://models.example.com/vendor/anthropic";
  const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(
    new Response(claudeStream, { headers: {"content-type": "text/event-stream"} }),
  ).mockResolvedValueOnce(Response.json({input_tokens: 2}));
  const relay = await customClaudeModelGateway(
    {...customClaudeProfile, endpoint: prefix}, {}, new AbortController().signal, upstream,
  );
  closes.push(relay.close);
  const post = (suffix: string, stream: boolean) => fetch(relay.endpoint + suffix, {
    method: "POST", headers: {"content-type": "application/json", "x-api-key": relay.token},
    body: JSON.stringify({...claudeMessages, ...(stream && {stream: true, max_tokens: 64})}),
  });
  expect(await (await post("/messages", true)).text()).toBe(claudeStream);
  expect(await (await post("/messages/count_tokens", false)).json()).toEqual({input_tokens: 2});
  expect(upstream.mock.calls.map(([url]) => url)).toEqual([
    prefix + "/v1/messages", prefix + "/v1/messages/count_tokens",
  ]);
});

it("admits only the [1m] connection's wire model and qualified context beta on the pinned Claude Custom routes", async () => {
  const { customClaudeModelGateway } = await import("../src/host/assistant/model-gateway");
  const { createCustomClaudeRequest } = await import("../src/host/assistant/custom-codex-network");
  const { PassThrough } = await import("node:stream");
  const { EventEmitter } = await import("node:events");
  const beta = "context-1m-2025-08-07";
  const packets: { path: string; model: string; body: Record<string,unknown>; headers: import("node:http").OutgoingHttpHeaders }[] = [];
  const send = (options: import("node:https").RequestOptions, respond: (res: import("node:http").IncomingMessage) => void) =>
    Object.assign(new EventEmitter(), { end: (data: string) => {
      const path = String(options.path);
      const headers = options.headers as import("node:http").OutgoingHttpHeaders;
      const body = JSON.parse(data);
      packets.push({path, model: body.model, body, headers});
      const count = path.endsWith("/count_tokens");
      const reply = Object.assign(new PassThrough(), {
        statusCode: 200, headers: {"content-type": count ? "application/json" : "text/event-stream"},
      });
      respond(reply as unknown as import("node:http").IncomingMessage);
      reply.end(count ? '{"input_tokens":7}' : claudeStream);
    }}) as unknown as import("node:http").ClientRequest;
  const network = createCustomClaudeRequest(async () => [{address:"8.8.8.8",family:4}], send);
  for (const tagged of [true, false]) {
    const model = "glm-5.3" + (tagged ? "[1m]" : "");
    const relay = await customClaudeModelGateway({...customClaudeProfile, model}, {}, new AbortController().signal, network);
    closes.push(relay.close);
    const post = (model: string, count = false, betas = "untrusted," + beta, extra = {}) => fetch(
      relay.endpoint + (count ? "/messages/count_tokens" : "/messages"), {
        method:"POST", headers:{"content-type":"application/json", "x-api-key":relay.token, "anthropic-beta":betas},
        body: JSON.stringify({...claudeMessages, model, ...(!count && {stream:true, max_tokens:64}), ...extra}),
      });
    const before = packets.length;
    for (const wrong of ["other-model", "glm-5.3[1m]"]) expect((await post(wrong)).ok).toBe(false);
    expect(packets).toHaveLength(before);
    for (const count of [false, true]) {
      const response = await post("glm-5.3", count);
      expect(response.status).toBe(200);
      expect(await response.text()).toContain(count ? "input_tokens" : "message_stop");
      const packet = packets.at(-1)!;
      expect(packet.path).toBe("/vendor/v1/messages" + (count ? "/count_tokens" : ""));
      expect(packet.model).toBe("glm-5.3");
      expect(packet.headers["anthropic-beta"]).toBe(tagged ? beta : undefined);
    }
    const effort = "effort-2025-11-24", interleaved = "interleaved-thinking-2025-05-14";
    const flags = [beta, effort, interleaved, "unrelated-beta"].join(",");
    const native = {thinking:{type:"adaptive",display:"omitted"},output_config:{effort:"low"}};
    await (await post("glm-5.3", false, flags, native)).text();
    expect(packets.at(-1)!.body).toMatchObject(native);
    expect(String(packets.at(-1)!.headers["anthropic-beta"]).split(",").map(s=>s.trim()).sort())
      .toEqual([...(tagged ? [beta] : []), effort, interleaved].sort());
    await (await post("glm-5.3", false, flags)).text();
    expect(packets.at(-1)!.headers["anthropic-beta"]).toBe(tagged ? beta : undefined);
    await (await post("glm-5.3", true, "untrusted-only")).text();
    expect(packets.at(-1)!.headers["anthropic-beta"]).toBeUndefined();
  }
});

// The CLI may omit an effort for an unfamiliar model, or send its own default.
it.each(["xhigh", "Deep-v2.1"])("pins only the real Desktop Messages effort %s and leaves native utility requests and Count Tokens untouched", async (effort) => {
  const { customClaudeModelGateway, claudeDesktopTurnSystemLine } = await import("../src/host/assistant/model-gateway");
  const upstream = vi.fn<typeof fetch>(async (url) => String(url).endsWith("/count_tokens")
    ? Response.json({ input_tokens: 5 }) : Response.json({ type: "message", content: [] }));
  const relay = await customClaudeModelGateway({...customClaudeProfile, model:"vendor/future[1m]", claudeEffort:effort}, {},
    new AbortController().signal, upstream);
  closes.push(relay.close);
  const post = (system: string, output_config?: object, count = false) => fetch(relay.endpoint + (count ? "/messages/count_tokens" : "/messages"), {
    method:"POST", headers:{"content-type":"application/json", "x-api-key":relay.token},
    body:JSON.stringify({...claudeMessages, model:"vendor/future", system:[{type:"text",text:system}], output_config}),
  });
  for (const [system, output, count, expected] of [
    [claudeDesktopTurnSystemLine, undefined, false, {effort}],
    [claudeDesktopTurnSystemLine, {format:{type:"text"}, effort:"low"}, false, {format:{type:"text"},effort}],
    ["Generate a title.", undefined, false, undefined],
    [claudeDesktopTurnSystemLine, undefined, true, undefined],
  ] as const) {
    expect((await post(system,output,count)).ok).toBe(true);
    expect(JSON.parse(String(upstream.mock.calls.at(-1)![1]?.body)).output_config).toEqual(expected);
  }
});

it.each([
  [{type:"invalid_request_error",param:"output_config.effort",message:"private"}, true],
  [{type:"invalid_request_error",message:"This model does not support the effort parameter."}, true],
  [{type:"invalid_request_error",message:"output_config.effort: value xhigh is not supported by this model"}, true],
  [{type:"invalid_request_error",message:"Unsupported effort level: max"}, true],
  [{type:"invalid_request_error",message:"Unknown field: effort-suffix"}, false],
  [{type:"invalid_request_error",message:"Invalid parameter: output_config.format"}, false],
  [{type:"invalid_request_error",param:"model",message:"Unknown model"}, false],
  [{type:"invalid_request_error",message:"Unknown fields in effort-test credential"}, false],
])("blocks a fresh CLI POST after a proven effort rejection, not unrelated validation errors (%j)", async (error, rejected) => {
  const { customClaudeModelGateway, claudeDesktopTurnSystemLine } = await import("../src/host/assistant/model-gateway");
  const upstream = vi.fn<typeof fetch>(() => Promise.resolve(Response.json({type:"error", error}, {status:400})));
  const relay = await customClaudeModelGateway({...customClaudeProfile, claudeEffort:"max"}, {}, new AbortController().signal, upstream);
  closes.push(relay.close);
  const post = () => fetch(relay.endpoint+"/messages", {
    method:"POST",headers:{"content-type":"application/json","x-api-key":relay.token},
    body:JSON.stringify({...claudeMessages,system:claudeDesktopTurnSystemLine}),
  });
  const first = await post();
  expect(first.status).toBe(400);
  expect(await first.text()).not.toContain(error.message);
  expect(relay.failure()).toEqual({kind:"http",status:400,...(rejected && {rejectedEffort:"max"})});
  expect((await post()).ok).toBe(false);
  expect(upstream).toHaveBeenCalledTimes(rejected ? 1 : 2);
  for (const [,options] of upstream.mock.calls)
    expect(JSON.parse(String(options?.body)).output_config?.effort).toBe("max");
});

it.each([
  ["effort", true], ["other-field", false], ["oversize", false],
] as const)("recognizes only confirmed manual effort errors through the pinned HTTPS transport (%s)", async (kind, rejected) => {
  const error = {type:"invalid_request_error",param:kind === "other-field" ? "model" : "output_config.effort",
    message:"PRIVATE-REPLY" + (kind === "oversize" ? "x".repeat(16385) : "")};
  const { customClaudeModelGateway, claudeDesktopTurnSystemLine } = await import("../src/host/assistant/model-gateway");
  const { createCustomClaudeRequest } = await import("../src/host/assistant/custom-codex-network");
  const { PassThrough } = await import("node:stream");
  const { EventEmitter } = await import("node:events");
  const effort = "Deep-v2.1";
  const send = vi.fn((options: import("node:https").RequestOptions,
    respond: (res: import("node:http").IncomingMessage) => void) => Object.assign(new EventEmitter(), {
    end: (body: string) => {
      expect(options.path).toBe("/vendor/v1/messages");
      expect(JSON.parse(body).output_config.effort).toBe(effort);
      const reply = Object.assign(new PassThrough(), {statusCode:422,headers:{"content-type":"application/json"}});
      respond(reply as unknown as import("node:http").IncomingMessage);
      reply.end(JSON.stringify({type:"error",error}));
    },
  }) as unknown as import("node:http").ClientRequest);
  const pinned = createCustomClaudeRequest(async () => [{address:"8.8.8.8",family:4}], send);
  const relay = await customClaudeModelGateway({...customClaudeProfile,claudeEffort:effort}, {}, new AbortController().signal, pinned);
  closes.push(relay.close);
  const post = () => fetch(relay.endpoint+"/messages", {method:"POST",
    headers:{"content-type":"application/json","x-api-key":relay.token},
    body:JSON.stringify({...claudeMessages,system:claudeDesktopTurnSystemLine}),
  });
  const response = await post();
  expect(response.status).toBe(422);
  expect(await response.text()).not.toContain("PRIVATE-REPLY");
  expect(relay.failure()).toEqual({kind:"http",status:422,...(rejected && {rejectedEffort:effort})});
  await post();
  expect(send).toHaveBeenCalledTimes(rejected ? 1 : 2);
});

it("keeps Claude's selected Bearer token on its pinned Messages server", async () => {
  const { customClaudeModelGateway } = await import("../src/host/assistant/model-gateway");
  const { createCustomClaudeRequest } = await import("../src/host/assistant/custom-codex-network");
  const { PassThrough } = await import("node:stream");
  const { EventEmitter } = await import("node:events");
  const key = "synthetic-custom-bearer-token";
  const send = vi.fn((options: import("node:https").RequestOptions,
    respond: (res: import("node:http").IncomingMessage) => void) => {
    return Object.assign(new EventEmitter(), {
      end: () => {
        const reply = Object.assign(new PassThrough(), {
          statusCode: 200, headers: {"content-type": "text/event-stream"},
        });
        respond(reply as unknown as import("node:http").IncomingMessage);
        reply.end(claudeStream);
      },
    }) as unknown as import("node:http").ClientRequest;
  });
  const transport = createCustomClaudeRequest(async () => [{address: "8.8.8.8", family: 4}], send);
  const relay = await customClaudeModelGateway({
    ...customClaudeProfile, endpoint: "https://models.example.com/provider", envKeys: ["ANTHROPIC_API_KEY"],
    ...{claudeCustomAuth: "bearer" as const},
  }, {ANTHROPIC_API_KEY: key}, new AbortController().signal, transport);
  closes.push(relay.close);
  expect(relay.token).not.toContain(key);
  const response = await fetch(relay.endpoint + "/messages", {
    method: "POST",
    headers: {
      "content-type":"application/json", "x-api-key":relay.token,
      authorization:"Bearer untrusted",
    },
    body: JSON.stringify({...claudeMessages, stream: true, max_tokens: 64}),
  });
  expect(await response.text()).toBe(claudeStream);
  expect(send).toHaveBeenCalledTimes(1);
  const [request] = send.mock.calls[0];
  expect(request).toMatchObject({
    hostname: "8.8.8.8", servername: "models.example.com", path: "/provider/v1/messages",
    headers: {authorization: "Bearer " + key, "anthropic-version": "2023-06-01"},
  });
  expect(request.headers).not.toHaveProperty("x-api-key");
});

it("identifies a non-streaming HTTP 200 Claude reply and does not replace it with a count-token result", async () => {
  const { customClaudeModelGateway } = await import("../src/host/assistant/model-gateway");
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(Response.json({generic: "private upstream body"}))
    .mockResolvedValueOnce(Response.json({input_tokens: 4}));
  const relay = await customClaudeModelGateway(customClaudeProfile, {},
    new AbortController().signal, upstream);
  closes.push(relay.close);
  const post = (suffix: string, body: object) => fetch(relay.endpoint + suffix, {
    method:"POST", headers:{"content-type":"application/json", "x-api-key":relay.token},
    body:JSON.stringify(body),
  });
  const response = await post("/messages", {...claudeMessages, stream: true, max_tokens: 64});
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("private upstream body");
  expect((await post("/messages/count_tokens", claudeMessages)).status).toBe(200);
  expect(relay.failure()).toEqual({
    kind:"media", claudeIssue:{kind:"nonStreamingJson", route:"messages", status:200},
  });
});

it("Claude custom network rejects other methods and uses the pinned TLS host with an Anthropic header allowlist", async () => {
  const { PassThrough } = await import("node:stream");
  const { EventEmitter } = await import("node:events");
  const { createCustomClaudeRequest } = await import("../src/host/assistant/custom-codex-network");
  const resolve = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]);
  const send = vi.fn((opts: import("node:https").RequestOptions,
    respond: (res: import("node:http").IncomingMessage) => void) => {
    const reply = Object.assign(new PassThrough(), {
      statusCode: 307,
      headers: { location: "https://other.example.com/v1/messages" },
    });
    return Object.assign(new EventEmitter(), {
      end: () => respond(reply as unknown as import("node:http").IncomingMessage),
    }) as unknown as import("node:http").ClientRequest;
  });
  const request = createCustomClaudeRequest(resolve, send);
  const init = {
    method: "POST", body: "{}", redirect: "error" as const,
    headers: {
      "x-api-key": "fixture-key", "anthropic-version": "2023-06-01",
      authorization: "Bearer never", cookie: "never", "anthropic-beta": "never",
    },
  };
  for (const route of ["/responses", "/messages/other", "/messages?beta=true"])
    await expect(request("https://models.example.com/v1" + route, init)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  await expect(request("https://models.example.com:8443/v1/messages/count_tokens", init)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled(); // Ambiguous credentials are not sent.
  const headers = new Headers(init.headers);
  headers.delete("authorization");
  const apiKeyRequest = { ...init, headers };
  await expect(request("https://models.example.com:8443/v1/messages/count_tokens", apiKeyRequest)).rejects.toThrow();
  expect(resolve).toHaveBeenCalledExactlyOnceWith("models.example.com.");
  expect(send).toHaveBeenCalledOnce();
  const [options] = send.mock.calls[0];
  expect(options).toMatchObject({
    agent: false, hostname: "8.8.8.8", port: 8443,
    servername: "models.example.com", rejectUnauthorized: true,
    path: "/v1/messages/count_tokens", headers: {
      host: "models.example.com:8443", "x-api-key": "fixture-key",
      "anthropic-version": "2023-06-01",
    },
  });
  for (const header of ["authorization", "cookie", "anthropic-beta"])
    expect(options.headers).not.toHaveProperty(header);
  send.mockClear();
  resolve.mockResolvedValue([{ address: "8.8.8.8", family: 4 }, { address: "127.0.0.1", family: 4 }]);
  await expect(request("https://models.example.com/v1/messages", apiKeyRequest)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
});

it("Claude custom keeps upstream errors and key echoes out of Anthropic responses", async () => {
  const { customClaudeModelGateway } = await import("../src/host/assistant/model-gateway");
  const key = "echoed-custom-claude-key";
  const start = claudeStream.slice(0, claudeStream.indexOf("event: content_block"));
  const delta = (text: string) => 'event: content_block_delta\ndata: ' + JSON.stringify({
    type: "content_block_delta", index: 0, delta: { type: "text_delta", text },
  }) + "\n\n";
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("private upstream diagnostic", { status: 401 }))
    .mockResolvedValueOnce(Response.json({ input_tokens: 3, echo: key }))
    .mockResolvedValueOnce(new Response(
      JSON.stringify({ input_tokens: 3, echo: key }).slice(0, -1) + ',"echo":"ok"}',
      { headers: { "content-type": "application/json" } },
    ))
    .mockResolvedValueOnce(new Response('event: response.completed\ndata: {"type":"response.completed"}\n\n', {
      headers: { "content-type": "text/event-stream" },
    }))
    .mockResolvedValueOnce(new Response(start + delta(key.slice(0, 9)) + delta(key.slice(9)), {
      headers: { "content-type": "text/event-stream" },
    }));
  for (const [path, status, issue] of [
    ["/messages", 401, { kind: "http", status: 401 }],
    ["/messages/count_tokens", 502, { kind: "media", claudeIssue: {kind:"credential", route:"countTokens", status:200} }],
    ["/messages/count_tokens", 200, undefined],
    ["/messages", 502, { kind: "media", claudeIssue: {kind:"sseFraming", route:"messages", status:200} }],
    ["/messages", 502, { kind: "media", claudeIssue: {kind:"sseFraming", route:"messages", status:200} }],
  ] as const) {
    const relay = await customClaudeModelGateway({ ...customClaudeProfile, envKeys: ["ANTHROPIC_API_KEY"] },
      { ANTHROPIC_API_KEY: key }, new AbortController().signal, upstream);
    closes.push(relay.close);
    const response = await fetch(relay.endpoint + path, {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": relay.token },
      body: JSON.stringify(claudeMessages),
    });
    expect(response.status).toBe(status);
    if (status === 401) {
      expect(await response.json()).toEqual({
        type: "error", error: {type: "authentication_error", message: "Model request unavailable"},
      });
      // The adapter may follow up with a different model. No inference was made.
      const rejected = await fetch(relay.endpoint + "/messages", {
        method: "POST",
        headers: {"content-type":"application/json", "x-api-key":relay.token},
        body: JSON.stringify({...claudeMessages, model:"unknown"}),
      });
      expect(rejected.status).toBe(403);
      expect(relay.failure()).toEqual(issue);
      continue;
    }
    expect(await response.text()).toBe(status === 200
      ? '{"input_tokens":3,"echo":"ok"}' : "Model request unavailable");
    expect(relay.failure()).toEqual(issue);
  }
});

it("routes only bounded Codex Responses to the selected custom base, with its optional key", async () => {
  const { customCodexModelGateway } =
    await import("../src/host/assistant/model-gateway");
  const upstream = vi.fn<typeof fetch>(
    async () =>
      new Response("{}", {
        headers: { "content-type": "application/json" },
      }),
  );
  const connection = {
    ...profile,
    auth: "codex-custom" as const,
    endpoint: "https://models.example.com/gateway/v1",
    envKeys: [],
  };
  const body = { model: "fixture", input: "ask", store: true };
  const signal = new AbortController().signal;
  const call = (
    r: Awaited<ReturnType<typeof customCodexModelGateway>>,
    route: string,
    payload: unknown,
  ) =>
    fetch(r.endpoint + route, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer " + r.token,
        cookie: "must-not-travel",
      },
      body: JSON.stringify(payload),
    });
  const noKey = await customCodexModelGateway(
    connection,
    {
      OPENAI_API_KEY: "inherited-and-not-configured",
      ANTHROPIC_API_KEY: "ambient-ignored",
    },
    signal,
    upstream,
  );
  closes.push(noKey.close);
  expect((await call(noKey, "/responses", body)).status).toBe(200);
  expect(upstream.mock.calls[0][0]).toBe(connection.endpoint + "/responses");
  expect(
    new Headers(upstream.mock.calls[0][1]?.headers).has("authorization"),
  ).toBe(false);
  expect(new Headers(upstream.mock.calls[0][1]?.headers).has("cookie")).toBe(
    false,
  );
  expect(JSON.parse(String(upstream.mock.calls[0][1]?.body))).toEqual({
    ...body,
    store: false,
  });
  expect(upstream.mock.calls[0][1]?.redirect).toBe("error");

  const keyed = await customCodexModelGateway(
    { ...connection, envKeys: ["OPENAI_API_KEY"] },
    { OPENAI_API_KEY: "custom-key" },
    signal,
    upstream,
  );
  closes.push(keyed.close);
  expect(keyed.token).not.toContain("custom-key");
  expect((await call(keyed, "/models", body)).status).toBe(403);
  expect(
    (await call(keyed, "/responses", { ...body, model: "other" })).status,
  ).toBe(403);
  expect(
    (
      await call(keyed, "/responses", {
        ...body,
        tools: [{ type: "web_search" }],
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await call(keyed, "/responses", {
        ...body,
        tool_choice: { type: "web_search" },
      })
    ).status,
  ).toBe(403);
  expect(
    (
      await call(keyed, "/responses", {
        ...body,
        input: [{ type: "input_file", file_url: "https://other.example.com" }],
      })
    ).status,
  ).toBe(403);
  expect(upstream).toHaveBeenCalledTimes(1);
  expect(
    (
      await call(keyed, "/responses", {
        ...body,
        tools: [{ type: "function", name: "local" }],
      })
    ).status,
  ).toBe(200);
  expect(
    new Headers(upstream.mock.calls[1][1]?.headers).get("authorization"),
  ).toBe("Bearer custom-key");
  await expect(
    customCodexModelGateway(
      { ...connection, agent: "qwen" },
      {},
      signal,
      upstream,
    ),
  ).rejects.toThrow();
  await expect(
    customCodexModelGateway(
      { ...connection, auth: "chatgpt" as never },
      {},
      signal,
      upstream,
    ),
  ).rejects.toThrow();
});

it("Codex custom rejects mixed or non-public DNS answers without opening HTTPS", async () => {
  const { createCustomCodexRequest } =
    await import("../src/host/assistant/custom-codex-network");
  const send = vi.fn();
  const endpoint = "https://models.example.com/v1/responses";
  for (const address of [
    "127.0.0.1",
    "10.4.2.1",
    "100.100.100.200",
    "169.254.169.254",
    "192.168.1.1",
    "172.20.0.1",
    "168.63.129.16",
    "198.18.0.1",
    "224.0.0.1",
    "::1",
    "fd00:ec2::254",
    "fe80::1",
    "::ffff:8.8.8.8",
    "64:ff9b::a00:1",
    "2002:7f00:1::1",
    "2001:db8::1",
    "3fff::1",
  ]) {
    const resolve = vi.fn(async () => [
      { address: "8.8.8.8", family: 4 },
      { address, family: address.includes(":") ? 6 : 4 },
    ]);
    await expect(
      createCustomCodexRequest(resolve, send)(endpoint, {
        method: "POST",
        body: "{}",
        redirect: "error",
      }),
    ).rejects.toThrow();
    expect(resolve).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
  }
});

it("Codex custom dials only the verified IP, authenticates the original hostname and does not follow redirects", async () => {
  const { PassThrough } = await import("node:stream");
  const { EventEmitter } = await import("node:events");
  const { createCustomCodexRequest } =
    await import("../src/host/assistant/custom-codex-network");
  const resolve = vi.fn(async () => [{ address: "8.8.8.8", family: 4 }]);
  const send = vi.fn(
    (
      options: import("node:https").RequestOptions,
      respond: (r: import("node:http").IncomingMessage) => void,
    ) => {
      const response = Object.assign(new PassThrough(), {
        statusCode: 307,
        headers: { location: "https://other.example.com/v1/responses" },
      });
      const request = Object.assign(new EventEmitter(), {
        end: () =>
          respond(response as unknown as import("node:http").IncomingMessage),
      });
      return request as unknown as import("node:http").ClientRequest;
    },
  );
  const post = createCustomCodexRequest(resolve, send);
  await expect(
    post("https://models.example.com:8443/gateway/v1/responses", {
      method: "POST",
      headers: { authorization: "Bearer configured-key" },
      body: "{}",
      redirect: "error",
    }),
  ).rejects.toThrow();
  expect(resolve).toHaveBeenCalledExactlyOnceWith("models.example.com.");
  expect(send).toHaveBeenCalledOnce();
  expect(send.mock.calls[0][0]).toMatchObject({
    hostname: "8.8.8.8",
    family: 4,
    agent: false,
    servername: "models.example.com",
    rejectUnauthorized: true,
    port: 8443,
    path: "/gateway/v1/responses",
    method: "POST",
    headers: {
      host: "models.example.com:8443",
      authorization: "Bearer configured-key",
    },
  });
  const check = send.mock.calls[0][0].checkServerIdentity!;
  expect(
    check("8.8.8.8", {
      subjectaltname: "DNS:models.example.com",
    } as import("node:tls").DetailedPeerCertificate),
  ).toBeUndefined();
  expect(
    check("8.8.8.8", {
      subjectaltname: "IP Address:8.8.8.8",
    } as import("node:tls").DetailedPeerCertificate),
  ).toBeInstanceOf(Error);
});

it("Codex custom stops before dialing if cancellation wins while DNS is unresolved", async () => {
  const { createCustomCodexRequest } =
    await import("../src/host/assistant/custom-codex-network");
  const aborter = new AbortController();
  const send = vi.fn();
  type Addresses = { address: string; family: number }[];
  let completeDNS!: (addresses: Addresses) => void;
  const dns = new Promise<Addresses>((resolve) => {
    completeDNS = resolve;
  });
  const post = createCustomCodexRequest(() => dns, send);
  const pending = post("https://models.example.com/v1/responses", {
    method: "POST",
    redirect: "error",
    body: "{}",
    signal: aborter.signal,
  });
  aborter.abort();
  await expect(pending).rejects.toThrow();
  completeDNS([{ address: "8.8.8.8", family: 4 }]);
  expect(send).not.toHaveBeenCalled();
});

it("Codex custom limits only DNS/HTTPS establishment, not inference on an established connection", async () => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  const { createCustomCodexRequest } =
    await import("../src/host/assistant/custom-codex-network");
  const target = "https://models.example.com/v1/responses";
  const requestOptions = { method: "POST", redirect: "error", body: "{}" } as const;
  const noDial = vi.fn();
  vi.useFakeTimers();
  try {
    const blockedDNS = createCustomCodexRequest(() => new Promise(() => {}), noDial);
    const unresolved = blockedDNS(target, requestOptions);
    const unresolvedResult = unresolved.catch(() => "connection failed");
    await vi.advanceTimersByTimeAsync(10_000);
    expect(await Promise.race([unresolvedResult, Promise.resolve("still waiting")])).toBe("connection failed");
    expect(noDial).not.toHaveBeenCalled();

    const socket = new EventEmitter();
    const request = new EventEmitter();
    let respond!: (res: import("node:http").IncomingMessage) => void;
    let active!: AbortSignal;
    let dialed!: () => void;
    const connected = new Promise<void>((done) => { dialed = done; });
    const post = createCustomCodexRequest(
      async () => [{ address: "8.8.8.8", family: 4 }],
      (options, callback) => {
        active = options.signal as AbortSignal;
        respond = callback;
        active.addEventListener("abort", () => request.emit("error", Error("abort")), { once: true });
        return Object.assign(request, {
          end() {
            request.emit("socket", socket);
            socket.emit("secureConnect");
            dialed();
          },
        }) as unknown as import("node:http").ClientRequest;
      },
    );
    const response = post(target, requestOptions);
    await connected;
    await vi.advanceTimersByTimeAsync(12 * 60 * 1000);
    expect(active.aborted).toBe(false);
    const body = Object.assign(new PassThrough(), {
      statusCode: 200,
      headers: { "content-type": "text/event-stream" },
    });
    respond(body as unknown as import("node:http").IncomingMessage);
    body.end("data: fixture\n\n");
    expect(await (await response).text()).toBe("data: fixture\n\n");
  } finally {
    vi.useRealTimers();
  }
});

it("Codex custom streams the bounded HTTPS reply without importing response headers or using request cookies", async () => {
  const { PassThrough } = await import("node:stream");
  const { EventEmitter } = await import("node:events");
  const { createCustomCodexRequest } =
    await import("../src/host/assistant/custom-codex-network");
  const send = vi.fn(
    (
      options: import("node:https").RequestOptions,
      respond: (r: import("node:http").IncomingMessage) => void,
    ) => {
      const response = Object.assign(new PassThrough(), {
        statusCode: 200,
        headers: {
          "content-type": "text/event-stream",
          "set-cookie": "ignored",
        },
      });
      const request = Object.assign(new EventEmitter(), {
        end: (body: string) => {
          expect(body).toBe("{}");
          respond(response as unknown as import("node:http").IncomingMessage);
          queueMicrotask(() => response.end("data: fixture\n\n"));
        },
      });
      return request as unknown as import("node:http").ClientRequest;
    },
  );
  const reply = await createCustomCodexRequest(
    async () => [{ address: "2001:4860:4860::8888", family: 6 }],
    send,
  )("https://models.example.com/v1/responses", {
    method: "POST",
    redirect: "error",
    headers: { cookie: "ignore" },
    body: "{}",
  });
  expect(reply.headers.get("content-type")).toBe("text/event-stream");
  expect(reply.headers.has("set-cookie")).toBe(false);
  expect(await reply.text()).toBe("data: fixture\n\n");
  expect(send.mock.calls[0][0]).toMatchObject({
    hostname: "2001:4860:4860::8888",
    family: 6,
    port: 443,
    headers: { "content-length": "2", "accept-encoding": "identity" },
  });
  expect(send.mock.calls[0][0].headers).not.toHaveProperty("authorization");
  expect(send.mock.calls[0][0].headers).not.toHaveProperty("cookie");
});

it("Codex custom reports sanitized HTTP, network, media and interrupted SSE outcomes", async () => {
  const { customCodexModelGateway } =
    await import("../src/host/assistant/model-gateway");
  const connection = {
    ...profile,
    auth: "codex-custom" as const,
    endpoint: "https://models.example.com/v1",
    envKeys: [],
  };
  const upstream = vi
    .fn<typeof fetch>()
    .mockRejectedValueOnce(new Error("private DNS exception"))
    .mockResolvedValueOnce(
      new Response("private service details", { status: 401 }),
    )
    .mockResolvedValueOnce(
      new Response("<html>private proxy error</html>", {
        headers: { "content-type": "text/html" },
      }),
    )
    .mockResolvedValueOnce(Response.json({ unexpected: "not a stream" }))
    .mockResolvedValueOnce(
      new Response('data: {"type":"response.created"}\n\n', {
        headers: { "content-type": "text/event-stream" },
      }),
    )
    .mockResolvedValueOnce(
      new Response('data: {"type":"response.failed"}\n\n', {
        headers: { "content-type": "text/event-stream" },
      }),
    )
    .mockResolvedValueOnce(
      new Response(
        'data: {"type":"response.completed","response":{"status":"completed"}}\n\n',
        { headers: { "content-type": "text/event-stream" } },
      ),
    );
  const r = await customCodexModelGateway(
    connection,
    {},
    new AbortController().signal,
    upstream,
  );
  closes.push(r.close);
  const post = async () => {
    const result = await fetch(r.endpoint + "/responses", {
      method: "POST",
      headers: {
        authorization: "Bearer " + r.token,
        "content-type": "application/json",
      },
      body: JSON.stringify({ model: "fixture", input: "ask", stream: true }),
    });
    return [result.status, await result.text()];
  };
  expect(await post()).toEqual([502, "Model request unavailable"]);
  expect(r.failure()).toEqual({ kind: "network" });
  expect(await post()).toEqual([401, "Model request unavailable"]);
  expect(r.failure()).toEqual({ kind: "http", status: 401 });
  expect(await post()).toEqual([502, "Model request unavailable"]);
  expect(r.failure()).toEqual({ kind: "media" });
  expect(await post()).toEqual([502, "Model request unavailable"]);
  expect(r.failure()).toEqual({ kind: "media" });
  expect((await post())[0]).toBe(200);
  expect(r.failure()).toEqual({ kind: "incomplete" });
  expect((await post())[0]).toBe(200);
  expect(r.failure()).toEqual({ kind: "provider" });
  expect((await post())[0]).toBe(200);
  expect(r.failure()).toBeUndefined();
});

it("keeps Codex ChatGPT metadata in order across tool and continuation requests with minimal lifecycle events", async () => {
  const item = {
    id: "fc_fixture",
    type: "function_call",
    call_id: "call_fixture",
    name: "fixture_read",
    arguments: "{}",
  };
  const metadata = planEvent("response.metadata", {
    metadata: { openai_chatgpt_moderation_metadata: { fixture: true } },
  });
  const codexMetadata = planEvent("codex.response.metadata", { headers: {} });
  const created = (id: string) => planEvent("response.created", { response: { id } });
  const completed = (id: string) => planEvent("response.completed", { response: { id } });
  const first = codexMetadata + created("resp_tool") +
    planEvent("response.output_item.done", { item }) + metadata + completed("resp_tool");
  const second = created("resp_answer") +
    planEvent("response.reasoning_summary_part.added", { summary_index: 0 }) +
    "event: ping\n\n" +
    planEvent("response.web_search_call.completed", { item_id: "fixture", output_index: 1 }) +
    planDelta("Answer after tool") + completed("resp_answer");
  let count = 0;
  const relay = await planRelay(() => new Response(encoder.encode(count++ ? second : first)));
  const tool = await relay.turn();
  expect(tool.status).toBe(200);
  expect(await tool.text()).toBe(first);
  expect(relay.failure()).toBeUndefined();
  const answer = await relay.turn();
  expect(answer.status).toBe(200);
  expect(await answer.text()).toBe(second.replace("event: ping\n\n", ""));
  expect(relay.failure()).toBeUndefined();
  expect(count).toBe(2);
});

const retryFixtureTool = {
  id: "fc_fixture_retry",
  type: "function_call",
  call_id: "call_fixture_retry",
  name: "fixture_read",
  arguments: "{}",
  status: "completed",
};
const retryFixtureToolItem = planEvent("response.output_item.done", {
  output_index: 0,
  item: retryFixtureTool,
});
const interruptedPrelude = [
  planEvent("response.created", {
    response: { ...planResponse, id: "resp_interrupted" },
  }),
  planEvent("response.in_progress", {
    response: { ...planResponse, id: "resp_interrupted" },
  }),
].join("");

function resetAfterChatGPTPrelude() {
  let starting = true;
  return new Response(new ReadableStream<Uint8Array>({
    pull(controller) {
      if (starting) {
        starting = false;
        controller.enqueue(encoder.encode(interruptedPrelude));
      } else controller.error(new TypeError("Synthetic interrupted upstream body"));
    },
  }, { highWaterMark: 0 }));
}

it.each(["typed", "headerless"] as const)(
  "recovers the %s ChatGPT continuation on a real socket reset before output, without replaying the tool",
  async (format) => {
    const requests: { body: string; authorization?: string }[] = [];
    const finishedTool = planCreated + retryFixtureToolItem +
      planEvent("response.completed", {
        response: { ...planResponse, status: "completed", output: [retryFixtureTool] },
      });
    const finishedAnswer = planCreated + planDelta("continued answer") + planComplete;
    let reset: Socket | undefined;
    const provider = createServer(async (req, res) => {
      const body: Buffer[] = [];
      for await (const item of req) body.push(Buffer.from(item));
      requests.push({
        body: Buffer.concat(body).toString("utf8"),
        authorization: req.headers.authorization,
      });
      res.writeHead(
        200,
        format === "typed" ? { "Content-Type": "text/event-stream" } : {},
      );
      if (requests.length === 2) {
        reset = res.socket!;
        res.write(interruptedPrelude);
        return;
      }
      res.end(requests.length === 1 ? finishedTool : finishedAnswer);
    });
    provider.listen(0, "127.0.0.1");
    await once(provider, "listening");
    const loopback = "http://127.0.0.1:" + (provider.address() as AddressInfo).port;
    let dispatched = 0;
    const runTool = vi.fn((_callId: string) => "tool already executed");
    const receive = (wire: string) => wire.split("\n").flatMap((line) => {
      if (!line.startsWith("data: ")) return [];
      const event = JSON.parse(line.slice(6));
      if (event.type !== "response.output_item.done" || event.item.type !== "function_call")
        return [];
      return [{
        type: "function_call_output",
        call_id: event.item.call_id,
        output: runTool(event.item.call_id),
      }];
    });
    const realUpstream: typeof fetch = async (url, init) => {
      expect(url).toBe("https://api.openai.com/v1/responses");
      const attempt = ++dispatched;
      const response = await fetch(loopback, init);
      if (attempt !== 2) return response;
      const reader = response.body!.getReader();
      let bytesRead = 0;
      // Cut the actual HTTP stream only after delivery of the complete
      // prelude; do not turn this into a raced fetch-before-headers failure.
      const body = new ReadableStream<Uint8Array>({
        async pull(controller) {
          try {
            const item = await reader.read();
            if (item.done) return controller.close();
            controller.enqueue(item.value);
            bytesRead += item.value.byteLength;
            if (bytesRead === Buffer.byteLength(interruptedPrelude))
              reset!.resetAndDestroy();
          } catch (error) {
            controller.error(error);
          }
        },
        async cancel() {
          await reader.cancel();
        },
      }, { highWaterMark: 0 });
      return new Response(body, { status: response.status, headers: response.headers });
    };
    let relay: Awaited<ReturnType<typeof chatgptModelGateway>> | undefined;
    try {
      relay = await chatgptModelGateway(
        profile,
        testPlanSecret,
        new AbortController().signal,
        realUpstream,
      );
      const active = relay;
      const ask = (input: unknown) => fetch(active.endpoint + "/responses", {
        method: "POST",
        headers: {
          authorization: "Bearer " + active.token,
          "content-type": "application/json",
        },
        body: JSON.stringify({ model: "fixture", input }),
        signal: AbortSignal.timeout(2500),
      });
      const firstInput = [{ role: "user", content: "Use the synthetic tool once" }];
      const tool = await ask(firstInput);
      const firstWire = await tool.text();
      expect(firstWire).toContain(retryFixtureToolItem);
      // Simulate the adapter invoking the delivered call exactly once, then
      // sending its output in a separate Responses request.
      const outputs = receive(firstWire);
      const continuation = await ask([
        ...firstInput,
        retryFixtureTool,
        ...outputs,
      ]);
      expect(continuation.status).toBe(200);
      const finalWire = await continuation.text();
      expect(finalWire).toBe(finishedAnswer);
      expect(receive(finalWire)).toEqual([]);
      expect(runTool).toHaveBeenCalledExactlyOnceWith(retryFixtureTool.call_id);
      expect(requests).toHaveLength(3);
      expect(requests[0].body).not.toContain("tool already executed");
      expect(requests[1].body).toContain("tool already executed");
      expect(requests[2]).toEqual(requests[1]);
      expect(active.failure()).toBeUndefined();
    } finally {
      relay?.close();
      provider.closeAllConnections();
      await new Promise<void>((resolve) => provider.close(() => resolve()));
    }
  },
);

it("does not retry a ChatGPT stream after a tool event crossed the relay", async () => {
  const source = planSource();
  let attempts = 0;
  const relay = await planRelay(() => {
    attempts++;
    return new Response(source.stream, { headers: { "Content-Type": "text/event-stream" } });
  });
  try {
    const request = relay.turn(AbortSignal.timeout(2500));
    source.push(planCreated, retryFixtureToolItem);
    const reader = (await request).body!.getReader();
    await readThrough(reader, retryFixtureTool.call_id);
    source.fail(new TypeError("Synthetic interrupted upstream body"));
    await expect(reader.read()).rejects.toThrow();
    expect(attempts).toBe(1);
    expect(relay.failure()).toEqual({ kind: "connectionLost" });
  } finally {
    relay.close();
  }
});

it("stops retrying ChatGPT after one unsuccessful pre-output recovery", async () => {
  let attempts = 0;
  const relay = await planRelay(() => {
    attempts++;
    return resetAfterChatGPTPrelude();
  });
  try {
    const response = await relay.turn(AbortSignal.timeout(2500));
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("Model request unavailable");
    expect(attempts).toBe(2);
    expect(relay.failure()).toEqual({ kind: "connectionLost" });
    expect(relay.failureDetails()?.round).toBe(1);
  } finally {
    relay.close();
  }
});

it("bounds automatic ChatGPT recovery to two retry requests across one turn", async () => {
  let attempts = 0;
  const answer = planCreated + planDelta("recovered") + planComplete;
  const relay = await planRelay(() => ++attempts % 2
    ? resetAfterChatGPTPrelude()
    : new Response(encoder.encode(answer)),
  );
  try {
    for (let round = 1; round <= 2; round++) {
      const response = await relay.turn(AbortSignal.timeout(2500));
      expect(await response.text()).toBe(answer);
      expect(attempts).toBe(round * 2);
      expect(relay.failure()).toBeUndefined();
    }
    const response = await relay.turn(AbortSignal.timeout(2500));
    expect(response.status).toBe(502);
    expect(await response.text()).toBe("Model request unavailable");
    expect(attempts).toBe(5);
    expect(relay.failure()).toEqual({ kind: "connectionLost" });
    expect(relay.failureDetails()?.round).toBe(3);
  } finally {
    relay.close();
  }
});

it("does not retry an explicitly cancelled ChatGPT stream before output", async () => {
  const caller = new AbortController();
  let attempts = 0;
  let reachedBody!: () => void;
  let cancelled!: () => void;
  const ready = new Promise<void>((done) => { reachedBody = done; });
  const stopped = new Promise<void>((done) => { cancelled = done; });
  const relay = await planRelay((signal) => {
    attempts++;
    let starting = true;
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        signal.addEventListener("abort", () => {
          controller.error(new TypeError("Synthetic local interruption"));
          cancelled();
        }, { once: true });
      },
      pull(controller) {
        if (starting) {
          starting = false;
          controller.enqueue(encoder.encode(interruptedPrelude));
        } else reachedBody();
      },
    }, { highWaterMark: 0 }));
  });
  try {
    const request = relay.turn(caller.signal);
    const rejected = expect(request).rejects.toMatchObject({ name: "AbortError" });
    await ready;
    caller.abort();
    await rejected;
    await stopped;
    expect(attempts).toBe(1);
    expect(relay.failure()).toEqual({ kind: "adapterClosed" });
  } finally {
    relay.close();
  }
});

it.each(["", "event: pi", "\r"] as const)(
  "does not wait for the upstream socket to close after ChatGPT completes (tail %j)",
  async (tail) => {
    // Sending the verified terminal frame must not depend on cancelling the
    // upstream body. A stalled cleanup promise cannot delay the reply.
    const source = planSource(() => new Promise<void>(() => {}));
    const relay = await planRelay(() => new Response(source.stream));
    try {
      const request = relay.turn(AbortSignal.timeout(1500));
      source.push(planCreated, planDelta("before completion"));
      const response = await request;
      const reader = response.body!.getReader();
      await readThrough(reader, "before completion");
      source.push(planComplete + tail);
      expect(await readThrough(reader, "response.completed")).toContain(planComplete);
      expect((await reader.read()).done).toBe(true);
      expect(relay.failure()).toBeUndefined();
    } finally {
      relay.close();
    }
  },
);

it("recognizes a well formed output item even if the upstream omits response.created", async () => {
  const source = planSource();
  const relay = await planRelay(() => new Response(source.stream));
  const event = planEvent("response.output_item.added", {
    item: { id: "msg_fixture", role: "assistant", type: "message", content: [] },
  });
  try {
    const request = relay.turn(AbortSignal.timeout(1500));
    source.push(event, planDelta("the first answer"));
    const response = await request;
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect(await readThrough(reader, "the first answer")).toContain(event);
    source.push(planEvent("response.completed", { response: { id: "resp_fixture" } }));
    expect(await readThrough(reader, "response.completed")).toContain("resp_fixture");
    expect((await reader.read()).done).toBe(true);
    expect(relay.failure()).toBeUndefined();
  } finally {
    relay.close();
  }
});

it("relays only the validated JSON model, not overwritten fields in an SSE event", async () => {
  const escaped =
    "\\u" + testPlanSecret.charCodeAt(0).toString(16).padStart(4, "0") + testPlanSecret.slice(1);
  const upstreamMetadata = "event: response.metadata\ndata: " +
    '{"type":"response.metadata","metadata":{"value":"' + escaped + '","value":"clean"}}\n\n';
  const relay = await planRelay(() =>
    new Response(encoder.encode(planCreated + upstreamMetadata + planComplete)),
  );
  const response = await relay.turn();
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(
    planCreated + planEvent("response.metadata", { metadata: { value: "clean" } }) + planComplete,
  );
  expect(relay.failure()).toBeUndefined();
});

it("completes a typed ChatGPT stream without waiting for HTTP EOF or upstream cancellation", async () => {
  const source = planSource(() => new Promise<void>(() => {}));
  const relay = await planRelay(() =>
    new Response(source.stream, { headers: { "Content-Type": "text/event-stream" } }),
  );
  try {
    const request = relay.turn(AbortSignal.timeout(1500));
    source.push(planCreated, planDelta("typed reply before terminal"));
    const response = await request;
    const reader = response.body!.getReader();
    expect(await readThrough(reader, "typed reply before terminal")).not.toContain("response.completed");
    source.push(planComplete);
    expect(await readThrough(reader, "response.completed")).toContain(planComplete);
    expect((await reader.read()).done).toBe(true);
    expect(relay.failure()).toBeUndefined();
  } finally {
    relay.close();
  }
});

it("does not let a late failure from an older inference overwrite a newer completed answer", async () => {
  const older = planSource();
  let requests = 0;
  const relay = await planRelay(() =>
    new Response(requests++ ? encoder.encode(planCreated + planComplete) : older.stream),
  );
  try {
    const first = relay.turn(AbortSignal.timeout(1500));
    older.push(planCreated, planDelta("partial from earlier request"));
    const oldReader = (await first).body!.getReader();
    await readThrough(oldReader, "partial from earlier request");
    const answer = await relay.turn(AbortSignal.timeout(1500));
    expect(await answer.text()).toContain("response.completed");
    expect(relay.failure()).toBeUndefined();

    older.end();
    await expect(oldReader.read()).rejects.toThrow();
    expect(relay.failure()).toBeUndefined();
  } finally {
    relay.close();
  }
});

/** Jump past former relay cutoffs while localhost sockets still use real time. */
function relayClock() {
  const realSetTimeout = globalThis.setTimeout;
  let now = 0;
  let expiresAt = Number.POSITIVE_INFINITY;
  let fire: (() => void) | undefined;
  const clocked = vi.spyOn(globalThis, "setTimeout").mockImplementation(
    ((...args: Parameters<typeof setTimeout>) => {
      const milliseconds = args[1];
      if (milliseconds !== 100_000 && milliseconds !== 600_000)
        return realSetTimeout(...args);
      const callback = args[0];
      fire = () => callback();
      const timer = realSetTimeout(() => {}, milliseconds);
      timer.refresh = () => {
        expiresAt = now + milliseconds;
        return timer;
      };
      return timer.refresh();
    }) as typeof setTimeout,
  );
  return {
    advance(ms: number) {
      now += ms;
      if (now >= expiresAt) {
        expiresAt = Number.POSITIVE_INFINITY;
        fire?.();
      }
    },
    restore: () => clocked.mockRestore(),
  };
}

it.each(["chatgpt", "codex-custom"] as const)(
  "%s streams after more than ten minutes of silence between frames",
  async (mode) => {
    const clock = relayClock();
    const source = planSource();
    const relay = await planRelay((signal) => {
      signal.addEventListener(
        "abort",
        () => source.fail(Error("Synthetic abort")),
        { once: true },
      );
      return new Response(source.stream, {
        headers: { "Content-Type": "text/event-stream" },
      });
    }, mode);
    try {
      const request = relay.turn(AbortSignal.timeout(2500));
      source.push(planCreated, planDelta("first"));
      const response = await request;
      const reader = response.body!.getReader();
      await readThrough(reader, '"delta":"first"');
      clock.advance(12 * 60 * 1000);
      expect(relay.failure()).toBeUndefined();
      source.push(planDelta("second after silence"));
      await readThrough(reader, "second after silence");
      source.push(planComplete);
      source.end();
      await readThrough(reader, "response.completed");
      expect((await reader.read()).done).toBe(true);
      expect(relay.failure()).toBeUndefined();
    } finally {
      relay.close();
      clock.restore();
    }
  },
);

it.each(["chatgpt", "codex-custom"] as const)(
  "%s waits for model response headers beyond the former deadline",
  async (mode) => {
    const clock = relayClock();
    let attempts = 0;
    let aborted = false;
    let started!: () => void;
    const waiting = new Promise<void>((done) => { started = done; });
    let respond!: (r: Response) => void;
    const relay = await planRelay(
      (signal) =>
        new Promise((resolve, reject) => {
          attempts++;
          respond = resolve;
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(Error("Synthetic abort"));
          }, { once: true });
          started();
        }),
      mode,
    );
    try {
      const response = relay.turn(AbortSignal.timeout(2500));
      void response.catch(() => {});
      await waiting;
      clock.advance(12 * 60 * 1000);
      expect(aborted).toBe(false);
      expect(relay.failure()).toBeUndefined();
      respond(new Response(planCreated + planComplete, {
        headers: { "Content-Type": "text/event-stream" },
      }));
      const result = await response;
      expect(result.status).toBe(200);
      expect(await result.text()).toBe(planCreated + planComplete);
      expect(attempts).toBe(1);
      expect(relay.failure()).toBeUndefined();
    } finally {
      relay.close();
      clock.restore();
    }
  },
);

it.each([
  { agent: "qwen", provider: "openai", route: "chat/completions", endpoint: "https://api.openai.com/v1" },
  { agent: "claude", provider: "anthropic", route: "messages", endpoint: "https://api.anthropic.com/v1" },
] as const)("$agent relay waits past the former 100-second cutoff", async ({ agent, provider, route, endpoint }) => {
  const clock = relayClock();
  let started!: () => void;
  const waiting = new Promise<void>((done) => { started = done; });
  let respond!: (result: Response) => void;
  let upstream!: AbortSignal;
  const relay = await modelGateway(
    { ...profile, agent, endpoint },
    provider,
    { OPENAI_API_KEY: "synthetic", ANTHROPIC_API_KEY: "synthetic" },
    new AbortController().signal,
    (_url, init) => new Promise((resolve) => {
      upstream = init!.signal!;
      respond = resolve;
      started();
    }),
  );
  try {
    const response = fetch(relay.endpoint + "/" + route, {
      method: "POST",
      headers: { authorization: "Bearer " + relay.token, "content-type": "application/json" },
      body: JSON.stringify({ model: "fixture", messages: [{ role: "user", content: "test" }] }),
      signal: AbortSignal.timeout(2500),
    });
    void response.catch(() => {});
    await waiting;
    clock.advance(12 * 60 * 1000);
    expect(upstream.aborted).toBe(false);
    respond(new Response('{"answer":"fixture"}', { headers: { "Content-Type": "application/json" } }));
    const result = await response;
    expect(result.status).toBe(200);
    expect(await result.json()).toEqual({ answer: "fixture" });
  } finally {
    relay.close();
    clock.restore();
  }
});

it("scopes the default ChatGPT model fetch dispatcher without changing global network settings", async () => {
  const loopbackFetch = globalThis.fetch;
  const defaultDispatcher = getGlobalDispatcher();
  const upstream = vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(planCreated + planComplete, {
      headers: { "Content-Type": "text/event-stream" },
    }),
  );
  try {
    const relay = await chatgptModelGateway(
      profile,
      testPlanSecret,
      new AbortController().signal,
    );
    closes.push(relay.close);
    const response = await loopbackFetch(relay.endpoint + "/responses", {
      method: "POST",
      headers: {
        authorization: "Bearer " + relay.token,
        "content-type": "application/json",
      },
      body: JSON.stringify({
        model: "fixture",
        input: [{ role: "user", content: "test" }],
      }),
      signal: AbortSignal.timeout(2500),
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toBe(planCreated + planComplete);
    expect(upstream).toHaveBeenCalledOnce();
    const [url, options] = upstream.mock.calls[0];
    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(options).toMatchObject({
      method: "POST",
      redirect: "error",
      dispatcher: expect.any(Agent),
    });
    const dispatcher = (options as (RequestInit & { dispatcher?: Agent }) | undefined)
      ?.dispatcher;
    expect(dispatcher).not.toBe(defaultDispatcher);
    expect(getGlobalDispatcher()).toBe(defaultDispatcher);
  } finally {
    upstream.mockRestore();
  }
});

it("distinguishes a body read error from a clean ChatGPT EOF without a terminal event", async () => {
  for (const broken of [false, true]) {
    const source = planSource();
    const relay = await planRelay(() =>
      new Response(source.stream, { headers: { "Content-Type": "text/event-stream" } }),
    );
    try {
      const request = relay.turn(AbortSignal.timeout(2500));
      source.push(planCreated, planDelta("partial answer"));
      const reader = (await request).body!.getReader();
      await readThrough(reader, "partial answer");
      if (broken) {
        source.fail(Error("Synthetic wire reset; do not surface body or exception"));
        await expect(reader.read()).rejects.toThrow();
      } else {
        source.end();
        expect((await reader.read()).done).toBe(true);
      }
      expect(relay.failure()).toEqual({ kind: broken ? "connectionLost" : "incomplete" });
    } finally {
      relay.close();
    }
  }
});

it("reports the local response byte limit instead of calling it an incomplete ChatGPT stream", async () => {
  const source = planSource();
  const relay = await planRelay(() =>
    new Response(source.stream, {
      headers: { "Content-Type": "text/event-stream" },
    }),
  );
  try {
    const request = relay.turn(AbortSignal.timeout(2500));
    source.push(planCreated, planDelta("prefix"));
    const reader = (await request).body!.getReader();
    await readThrough(reader, "prefix");
    source.push(new Uint8Array(12 * 1024 * 1024 + 1));
    await expect(reader.read()).rejects.toThrow();
    expect(relay.failure()).toEqual({ kind: "responseLimit" });
  } finally {
    relay.close();
  }
});

it("distinguishes a local Codex disconnect from a ChatGPT network failure", async () => {
  const source = planSource();
  let disconnected!: () => void;
  const awaitingDisconnect = new Promise<void>((done) => { disconnected = done; });
  const relay = await planRelay((signal) => {
    signal.addEventListener("abort", () => {
      source.fail(Error("Synthetic abort"));
      disconnected();
    }, { once: true });
    return new Response(source.stream, { headers: { "Content-Type": "text/event-stream" } });
  });
  try {
    const request = relay.turn(AbortSignal.timeout(2500));
    source.push(planCreated, planDelta("partial answer"));
    const reader = (await request).body!.getReader();
    await readThrough(reader, "partial answer");
    await reader.cancel();
    await awaitingDisconnect;
    expect(relay.failure()).toEqual({ kind: "adapterClosed" });
  } finally {
    relay.close();
  }
});

it("does not delay typed response data that the prelude observer cannot frame", async () => {
  const source = planSource();
  const relay = await planRelay(() =>
    new Response(source.stream, { headers: { "Content-Type": "text/event-stream" } }),
  );
  try {
    const request = relay.turn(AbortSignal.timeout(1500));
    source.push((planCreated + planDelta("CR-only output")).replace(/\n/g, "\r"));
    const reader = (await request).body!.getReader();
    await readThrough(reader, "CR-only output");
    source.end();
    expect((await reader.read()).done).toBe(true);
  } finally {
    relay.close();
  }
});

it("does not retry a headerless response when the socket breaks after a completed frame and a torn tail", async () => {
  let attempts = 0;
  const relay = await planRelay(() => {
    attempts++;
    let sent = false;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent) controller.error(Error("Fixture reset"));
        else {
          sent = true;
          controller.enqueue(encoder.encode(planComplete + "data: {"));
        }
      },
    }, { highWaterMark: 0 });
    return new Response(body);
  });
  try {
    const response = await relay.turn(AbortSignal.timeout(1500));
    expect(response.status).toBe(502);
    await response.text();
    expect(attempts).toBe(1);
    expect(relay.failure()).toEqual({ kind: "connectionLost" });
  } finally {
    relay.close();
  }
});

const classifiedEvent = (type: string, code: string) => planEvent(type,
  type === "error"
    ? { code, message: "private fixture detail" }
    : { response: {
        ...planResponse, status: type === "response.failed" ? "failed" : "incomplete",
        ...(type === "response.failed"
          ? { error: { code, message: "private fixture detail" } }
          : { incomplete_details: { reason: code } }),
      } },
);

it("recovers a clarification continuation after two server_is_overloaded events without replaying its tool", async () => {
  const wire = (body: string) => new Response(encoder.encode(body), {
    headers: { "content-type": "text/event-stream", "retry-after": "0" },
  });
  const overloaded = () => wire(planCreated + classifiedEvent("error", "server_is_overloaded"));
  const answer = planCreated + planDelta("Continued with the saved decision") + planComplete;
  const attempts = vi.fn<(signal: AbortSignal, request?: RequestInit) => Response>()
    .mockImplementationOnce(() => wire(planCreated + retryFixtureToolItem + planEvent("response.completed", {
      response: { ...planResponse, status: "completed", output: [retryFixtureTool] },
    })))
    .mockImplementationOnce(overloaded)
    .mockImplementationOnce(overloaded)
    .mockImplementationOnce(() => wire(answer))
    .mockImplementation(overloaded);
  const relay = await planRelay(attempts);
  const handleTool = vi.fn((call: string) => ({
    type: "function_call_output", call_id: call, output: "saved fixture result",
  }));
  const deliver = (body: string) => body.split("\n").filter(line => line.startsWith("data: "))
    .map(line => JSON.parse(line.slice(6))).flatMap(event => event.type === "response.output_item.done"
      && event.item.type === "function_call" ? [handleTool(event.item.call_id)] : []);
  const first = await relay.turn();
  const outputs = deliver(await first.text());
  expect(handleTool).toHaveBeenCalledExactlyOnceWith(retryFixtureTool.call_id);
  const input = [retryFixtureTool, ...outputs, { role: "user", content: "Use the second option" }];
  const continued = await relay.turn(undefined, input);
  expect(continued.status).toBe(200);
  const body = await continued.text();
  expect(body).toBe(answer);
  expect(deliver(body)).toEqual([]);
  expect(handleTool).toHaveBeenCalledOnce();
  expect(relay.failure()).toBeUndefined();
  const requests = attempts.mock.calls.map(([, request]) => request?.body);
  expect(requests).toHaveLength(4);
  expect(JSON.parse(String(requests[1])).input).toEqual(input);
  expect(requests.slice(2)).toEqual([requests[1], requests[1]]);
  // Both retries belonged to this same inference; another round must not
  // obtain a fresh recovery budget.
  expect((await relay.turn()).status).toBe(502);
  expect(attempts).toHaveBeenCalledTimes(5);
});

it.each(["typed", "headerless"] as const)(
  "recovers only the current %s transient provider inference before output",
  async (format) => {
    for (const type of ["response.failed", "error"]) {
      const wire = (body: string) => new Response(encoder.encode(body),
        format === "typed" ? { headers: { "content-type": "text/event-stream" } } : {});
      const attempts = vi.fn()
        .mockImplementationOnce(() => wire(planCreated + classifiedEvent(type, "server_error")))
        .mockImplementationOnce(() => wire(planCreated + planDelta("final result") + planComplete));
      const relay = await planRelay(attempts);
      const resp = await relay.turn();
      expect(await resp.text()).toContain("final result");
      expect(attempts).toHaveBeenCalledTimes(2);
      expect(relay.failure()).toBeUndefined();
    }
  },
);

it.each(["typed", "headerless"] as const)(
  "distinguishes permanent %s causes without retrying or propagating a private diagnostic",
  async format => {
    for (const [type, code, reason] of [
      ["response.failed", "context_length_exceeded", "context"],
      ["response.failed", "insufficient_quota", "quota"],
      ["response.incomplete", "max_output_tokens", "outputLimit"],
      ["response.incomplete", "content_filter", "policy"],
      ["response.incomplete", "unknown_private_reason", "unfinished"],
      ["error", "invalid_api_key", "auth"],
      ["error", "invalid_request_error", "invalidRequest"],
      ["error", "raw-private-unknown", undefined],
    ]) {
      const attempts = vi.fn(() => new Response(encoder.encode(classifiedEvent(type!, code!)),
        format === "typed" ? { headers: { "content-type": "text/event-stream" } } : {}));
      const relay = await planRelay(attempts);
      const resp = await relay.turn();
      expect(await resp.text()).not.toMatch(/private fixture detail|unknown_private_reason|raw-private-unknown/);
      expect(attempts).toHaveBeenCalledTimes(1);
      expect(relay.failure()).toEqual({ kind: "provider", ...(reason && { reason }) });
    }
  },
);

it.each(["typed", "headerless"] as const)(
  "never retries a %s transient provider failure sharing a chunk with a tool",
  async format => {
    const attempts = vi.fn(() => new Response(encoder.encode(
      planCreated + retryFixtureToolItem + classifiedEvent("response.failed", "server_error")),
      format === "typed" ? { headers: { "content-type": "text/event-stream" } } : {}));
    const relay = await planRelay(attempts);
    await (await relay.turn()).text().catch(() => {});
    expect(attempts).toHaveBeenCalledTimes(1);
    expect(relay.failure()).toEqual({ kind: "provider", reason: "temporary" });
  },
);

it("recovers transient HTTP and pre-header network failures but respects quota and long Retry-After", async () => {
  const success = () => new Response(encoder.encode(planComplete));
  for (const fail of [
    () => new Response("fixture", { status: 503 }),
    () => { throw new TypeError("fetch failed", { cause: Object.assign(new Error(), { code: "ECONNRESET" }) }); },
    () => Response.json({ error: { code: "rate_limit_exceeded" } }, { status: 429, headers: { "retry-after": "0" } }),
  ]) {
    const attempts = vi.fn().mockImplementationOnce(fail).mockImplementationOnce(success);
    const relay = await planRelay(attempts);
    expect(await (await relay.turn()).text()).toContain("response.completed");
    expect(attempts).toHaveBeenCalledTimes(2);
    expect(relay.failure()).toBeUndefined();
  }
  for (const [code, reason] of [["insufficient_quota", "quota"], ["rate_limit_exceeded", "rateLimit"]]) {
    const attempts = vi.fn(() => Response.json({ error: { code, message: "private" } },
      { status: 429, headers: { "retry-after": "86400" } }));
    const relay = await planRelay(attempts);
    expect(await (await relay.turn()).text()).not.toContain("private");
    expect(relay.failure()).toEqual({ kind: "http", status: 429, reason });
    expect(attempts).toHaveBeenCalledTimes(1);
  }
});

it("handles a typed failure delivered at clean EOF the same as a delimited terminal frame", async () => {
  const attempts = vi.fn()
    .mockImplementationOnce(() => new Response(
      classifiedEvent("error", "server_error").trimEnd(), { headers: { "content-type": "text/event-stream" } }))
    .mockImplementationOnce(() => new Response(encoder.encode(planComplete)));
  const relay = await planRelay(attempts);
  expect(await (await relay.turn()).text()).toContain("response.completed");
  expect(attempts).toHaveBeenCalledTimes(2);
  expect(relay.failure()).toBeUndefined();
});

const siwcUnavailable = [
  ["subscription_sharing_usage_unavailable", "planUsageUnavailable"],
  ["subscription_sharing_user_unavailable", "planUserUnavailable"],
] as const;
const siwcPermanent = [
  ["subscription_sharing_usage_limit_exceeded", "planUsageLimit", 429],
  ["subscription_sharing_user_not_eligible", "planEligibility", 403],
  ["subscription_sharing_unsupported_capability", "planCapability", 400],
  ["subscription_sharing_route_not_supported", "planRoute", 403],
  ["subscription_sharing_invalid_user", "planIdentity", 401],
  ["chatpass_v2_scope_not_authorized", "planGrant", 403],
  ["chatpass_v2_invalid_authorization_context", "planGrant", 403],
  ["misalignment_policy_violation", "policy", 400],
  ["bio_policy", "policy", 400],
  ["image_content_policy_violation", "policy", 400],
  ["data_residency_mismatch", "dataResidency", 400],
] as const;

it.each(siwcPermanent)(
  "classifies permanent ChatGPT error %s both in the stream and at admission without retrying",
  async (code, reason, status) => {
    const requestId = "req_98f95441f1a34c109bdc56c622fd63ba";
    for (const transport of ["typed", "headerless", "http"]) {
      const attempt = vi.fn(() => transport === "http"
        ? Response.json({ error: { code, message: "private HTTP detail", param: "tools" } },
            { status, headers: { "x-request-id": requestId } })
        : new Response(encoder.encode(planCreated + classifiedEvent("response.failed", code)), {
            headers: { "x-request-id": requestId, ...(transport === "typed" && { "content-type": "text/event-stream" }) },
          }));
      const relay = await planRelay(attempt);
      const response = await relay.turn();
      const wire = await response.text();
      expect(wire).not.toContain("private");
      expect(wire).not.toContain(requestId);
      expect(attempt).toHaveBeenCalledOnce();
      expect(relay.failure()).toEqual(transport === "http"
        ? { kind: "http", status, reason }
        : { kind: "provider", reason });
      expect(relay.failureDetails()).toMatchObject({ code, codeState: "known", requestId,
        status: transport === "http" ? status : 200,
        ...(transport === "http" ? { param: "tools", bodyShape: "error" }
          : { event: "response.failed", bodyShape: "response" }),
      });
    }
  },
);

it.each([...siwcUnavailable, ["server_is_overloaded", "temporary"]] as const)(
  "retries the same inference for %s before output but never after a tool item escapes",
  async (code, reason) => {
    for (const transport of ["typed", "headerless", "http"]) {
      const wire = (body: string) => new Response(encoder.encode(body), {
        headers: transport === "typed" ? { "content-type": "text/event-stream" } : {},
      });
      const attempts = vi.fn<(signal: AbortSignal, request?: RequestInit) => Response | Promise<Response>>()
        .mockImplementationOnce(() => transport === "http"
          ? Response.json({ error: { code } }, { status: 503 })
          : wire(planCreated + classifiedEvent("response.failed", code)))
        .mockImplementationOnce(() => wire(planCreated + planDelta("Final answer") + planComplete));
      const relay = await planRelay(attempts);
      expect(await (await relay.turn()).text()).toContain("Final answer");
      expect(attempts).toHaveBeenCalledTimes(2);
      expect(attempts.mock.calls[0][1]?.body).toBe(attempts.mock.calls[1][1]?.body);
      expect(relay.failureDetails()).toBeUndefined();
      if (transport === "http") continue;
      const source = planSource();
      const late = vi.fn(() => new Response(source.stream, { headers:
        transport === "typed" ? { "content-type": "text/event-stream" } : {},
      }));
      const streaming = await planRelay(late);
      const waiting = streaming.turn();
      source.push(planCreated, retryFixtureToolItem);
      const reader = (await waiting).body!.getReader();
      await readThrough(reader, retryFixtureTool.call_id);
      source.push(classifiedEvent("response.failed", code));
      source.end();
      await expect(reader.read()).rejects.toThrow();
      expect(late).toHaveBeenCalledOnce();
      expect(streaming.failure()).toEqual({ kind: "provider", reason });
    }
  },
);

it("keeps sanitized request diagnostics for only the failed physical ChatGPT request", async () => {
  const earlier = "req_23ee81c6abcc41a89b0716887d955a96";
  const later = "req_7b9c4376cc6744bebefe7cdd16928d27";
  const attempts = vi.fn<(signal: AbortSignal, request?: RequestInit) => Response | Promise<Response>>()
    .mockResolvedValueOnce(Response.json({ error: { code: "subscription_sharing_usage_unavailable" } },
      { status: 503, headers: { "x-request-id": earlier } }))
    .mockResolvedValueOnce(new Response(encoder.encode(planCreated + planEvent("error", {
      code: "private_code_that_may_be_a_secret", param: "private_param_that_may_be_a_secret", message: "private message",
    })), { headers: { "x-request-id": later } }));
  const relay = await planRelay(attempts);
  await (await relay.turn()).text();
  expect(attempts).toHaveBeenCalledTimes(2);
  const ids = attempts.mock.calls.map(([, init]) => new Headers(init?.headers).get("x-client-request-id"));
  expect(ids).toEqual([expect.stringMatching(/^[0-9a-f-]{36}$/), expect.stringMatching(/^[0-9a-f-]{36}$/)]);
  expect(ids[0]).not.toBe(ids[1]);
  const details = relay.failureDetails();
  expect(details).toMatchObject({ round: 1, status: 200, event: "error",
    bodyShape: "error", codeState: "unknown", requestId: later, clientRequestId: ids[1] });
  expect(JSON.stringify(details)).not.toMatch(/private_|private message|23ee81c6/);
});

it("distinguishes HTTP admission detail from a coded provider error without retaining it", async () => {
  const attempts = vi.fn(() => Response.json({ detail: "private admission detail" }, { status: 403,
    headers: { "x-request-id": "req_private_customer_identifier" },
  }));
  const relay = await planRelay(attempts);
  await (await relay.turn()).text();
  expect(relay.failureDetails()).toMatchObject({ status: 403, bodyShape: "detail", codeState: "missing" });
  expect(JSON.stringify(relay.failureDetails())).not.toMatch(/private|requestId/);
  expect(attempts).toHaveBeenCalledOnce();
});

it.each(["local", "custom", "subscription", "api"] as const)(
  "%s Codex inference exposes only this turn's exact Desktop namespace and its enabled native question",
  async route => {
    const upstream = vi.fn<typeof fetch>(async () => new Response("data: result\n\n", {
      headers: { "content-type": "text/event-stream" },
    }));
    const signal = new AbortController().signal;
    const fn = (name: string) => ({ type: "function", name, parameters: { type: "object" } });
    const ns = (name: string, ...tools: ReturnType<typeof fn>[]) => ({ type: "namespace", name, tools });
    for (const nativeQuestion of [false, true]) {
      const access = { names: nativeQuestion ? ["workspace_find"] : [], nativeQuestion };
      const relay = route === "subscription" ? await chatgptModelGateway(profile, "fixture-token", signal, upstream, access)
        : route === "local" ? await localCodexModelGateway(profile, 42893, undefined, signal, access, upstream)
        : route === "api" ? await modelGateway(profile, "openai", { OPENAI_API_KEY: "fixture-key" }, signal, upstream, access)
        : await customCodexModelGateway({
          ...profile, envKeys: [], auth: "codex-custom", endpoint: "https://models.example.org/gateway/v1",
        }, {}, signal, upstream, access);
      closes.push(relay.close);
      const request = (extra: Record<string, unknown> = {}) => fetch(relay.endpoint + "/responses", {
        method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + relay.token },
        body: JSON.stringify({
          model: profile.model, input: [{ role: "user", content: "Synthetic test" }], stream: true,
          tools: [fn("request_user_input"), fn("list_mcp_resources"), fn("view_image"), fn("get_goal"),
            ns("unrelated", fn("workspace_find")), ns("mcp__goga_desktop", fn("workspace_find"), fn("workspace_replace"))],
          ...extra,
        }),
      });
      const calls = upstream.mock.calls.length;
      const denied = await request({ tool_choice: { type: "function", name: "workspace_find", namespace: "unrelated" } });
      expect(denied.status).toBe(403);
      await denied.text();
      expect(upstream).toHaveBeenCalledTimes(calls);
      const r = await request();
      expect(r.status).toBe(200);
      await r.text();
      const [dest, opts] = upstream.mock.calls.at(-1)!;
      expect(opts?.redirect).toBe("error");
      expect(JSON.parse(String(opts?.body)).tools).toEqual(nativeQuestion
        ? [fn("request_user_input"), ns("mcp__goga_desktop", fn("workspace_find"))] : []);
      if (route === "local") {
        expect(dest).toBe("http://127.0.0.1:42893/v1/responses");
        expect(new Headers(opts?.headers).has("authorization")).toBe(false);
      }
    }
  },
);

it("isolates two local Codex connections without inventing tools or rewriting a selected function schema", async () => {
  const received: Array<{ auth?: string; privateHeader?: string | string[]; route?: string; body: Record<string, unknown> }> = [];
  const backend = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    received.push({ auth: req.headers.authorization, privateHeader: req.headers["x-profile-secret"], route: req.url,
      body: JSON.parse(Buffer.concat(chunks).toString("utf8")) });
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.end("data: local synthetic answer\n\n");
  });
  await once(backend.listen(0, "127.0.0.1"), "listening");
  const port = (backend.address() as AddressInfo).port;
  const signal = new AbortController().signal;
  const a = await localCodexModelGateway(profile, port, "fixture-profile-a", signal, { names: [], nativeQuestion: false });
  const b = await localCodexModelGateway(profile, port, "fixture-profile-b", signal, { names: ["workspace_find"], nativeQuestion: false });
  closes.push(a.close, b.close);
  const call = (endpoint: string, token: string, extra: Record<string, unknown> = {}) => fetch(endpoint + "/responses", {
    method: "POST", headers: { "content-type": "application/json", authorization: "Bearer " + token, "x-profile-secret": "do-not-forward" },
    body: JSON.stringify({ model: profile.model, input: [{ role: "user", content: "workspace_find is also user text" }], stream: true, ...extra }),
  });
  try {
    const forbidden = await call(b.endpoint, a.token);
    expect(forbidden.status).toBe(403);
    await forbidden.text();
    expect(received).toEqual([]);
    expect(await (await call(a.endpoint, a.token)).text()).toContain("local synthetic answer");
    expect(received[0]).toMatchObject({ auth: "Bearer fixture-profile-a", route: "/v1/responses" });
    expect(received[0].body).not.toHaveProperty("tools");
    expect(received[0].body).not.toHaveProperty("tool_choice");
    const tool = { type: "function", name: "workspace_find", parameters: { type: "object",
      properties: { workspace_find: { type: "string", description: "workspace_replace is literal data" } } } };
    const namespace = { type: "namespace", name: "mcp__goga_desktop", tools: [tool] };
    const choice = { type: "function", namespace: namespace.name, name: tool.name };
    expect(await (await call(b.endpoint, b.token, { tools: [namespace], tool_choice: choice })).text()).toContain("local synthetic answer");
    expect(received).toHaveLength(2);
    expect(received[1]).toMatchObject({ auth: "Bearer fixture-profile-b", route: "/v1/responses",
      body: { tools: [namespace], tool_choice: choice, input: [{ role: "user", content: "workspace_find is also user text" }] } });
    expect(received.every(item => item.privateHeader === undefined)).toBe(true);
    expect([a.token, b.token].every(token => !JSON.stringify(received).includes(token))).toBe(true);
  } finally {
    backend.closeAllConnections();
    await new Promise<void>(resolve => backend.close(() => resolve()));
  }
});

const openCodeModel = "gpt-6.1-sol";
const openCodeQuestion = { type: "message", role: "user", content: [{ type: "input_text", text: "Synthetic repair" }] };
const openCodeTool = (name: string) => ({
  type: "function", name, description: "OpenCode " + name,
  parameters: { type: "object", properties: {} }, strict: false,
});
const openCodeCall = (name: string, id: number, args: object = {}) => ({
  type: "function_call", id: "fc_fixture_" + id, call_id: "call_fixture_" + id,
  name, arguments: JSON.stringify(args),
});
const openCodeResult = (id: number, output: string | { type: string; text: string }[]) => ({
  type: "function_call_output", call_id: "call_fixture_" + id, output,
});
const openCodeBody = { model: openCodeModel, input: [openCodeQuestion] };
type OpenCodeRelay = Awaited<ReturnType<typeof openCodeChatGPTModelGateway>>;

function openCodePost(relay: OpenCodeRelay, body: unknown = openCodeBody, token = relay.token, path = "/responses", headers = {}) {
  return fetch(relay.endpoint + path, {
    method: "POST",
    headers: { authorization: "Bearer " + token, "content-type": "application/json", ...headers },
    body: JSON.stringify(body),
  });
}
async function openCodeFixture(upstream: typeof fetch, secret = testPlanSecret, controller = new AbortController()) {
  const relay = await openCodeChatGPTModelGateway(openCodeModel, secret, controller.signal, upstream);
  closes.push(relay.close);
  return { relay, controller };
}

it("adds guest connection instructions after stock system context, not to history or tool declarations", async () => {
  const extra = "Additional instructions for this connection:\nKeep examples short.";
  const stock = {type:"message",role:"developer",content:"stock workspace rules"};
  const upstream = vi.fn(async (_url:RequestInfo|URL,_init?:RequestInit) => new Response(planCreated + planComplete, {headers:{"content-type":"text/event-stream"}}));
  const relay = await openCodeChatGPTModelGateway(openCodeModel,testPlanSecret,new AbortController().signal,
    upstream,undefined,undefined,{guestConnectionInstructions:extra});
  closes.push(relay.close);
  for (const prelude of [[stock], []]) {
    const body = { ...openCodeBody, instructions:"stock provider guidance", input:[...prelude,openCodeQuestion], tools:[openCodeTool("read")] };
    const response=await openCodePost(relay,body);
    expect(response.status).toBe(200);
    await response.text();
    const packet = JSON.parse(String(upstream.mock.calls.at(-1)?.[1]?.body));
    expect(packet.instructions).toBe(body.instructions);
    expect(packet.input).toEqual([expect.objectContaining({type:"additional_tools"}),...prelude,
      {type:"message",role:"developer",content:extra},openCodeQuestion]);
  }
});

it("qualifies the OpenCode ChatGPT Responses route with the stock repair, Exa and page-read wire shape", async () => {
  const names = ["shell", "read", "patch", "websearch", "webfetch"];
  const nativeTools = names.map(openCodeTool);
  const url = "https://www.istqb.org/certifications/certified-tester-foundation-level-ctfl-v4-0/";
  const history = [
    openCodeQuestion,
    openCodeCall("shell", 1, { command: "bash ./verify.sh" }), openCodeResult(1, "check failed"),
    openCodeCall("read", 2, { path: ".goga/pipelines/development.yml" }), openCodeResult(2, "enabled: false"),
    openCodeCall("patch", 3, { patchText: "expected fixture delta" }), openCodeResult(3, "Updated 1 file"),
    openCodeCall("shell", 4, { command: "bash ./verify.sh" }), openCodeResult(4, "check passed"),
    openCodeCall("websearch", 5, { query: "site:istqb.org CTFL" }),
    openCodeResult(5, [{ type: "input_text", text: url }]),
  ];
  const call = openCodeCall("webfetch", 6, { url, format: "markdown" });
  const wire = planCreated + planEvent("response.output_item.done", { item: call, output_index: 0 }) +
    planEvent("response.completed", { response: { ...planResponse, status: "completed", output: [call] } });
  const upstream = vi.fn(async (_url: RequestInfo | URL, _init?: RequestInit) => new Response(wire, {
    headers: { "content-type": "text/event-stream", "x-fixture-private": testPlanSecret },
  }));
  const { relay } = await openCodeFixture(upstream);
  expect(relay.token).toMatch(/^[a-f0-9]{64}$/);
  expect(relay.token).not.toBe(testPlanSecret);
  const response = await openCodePost(relay, {
    ...openCodeBody, input: history, stream: false, store: true, max_output_tokens: 100,
    tools: [...nativeTools, openCodeTool("skill"), openCodeTool("opencode_worktree_remove")],
  }, relay.token, "/responses", { "x-openai-organization": "wrong", cookie: "private" });
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("x-fixture-private")).toBeNull();
  expect(await response.text()).toBe(wire);
  expect(upstream).toHaveBeenCalledTimes(1);
  const [destination, request] = upstream.mock.calls[0];
  expect(destination).toBe("https://api.openai.com/v1/responses");
  expect(request?.redirect).toBe("error");
  const headers = new Headers(request?.headers);
  expect(headers.get("authorization")).toBe("Bearer " + testPlanSecret);
  expect(headers.get("user-agent")).toBe("goga-desktop");
  expect(headers.get("x-openai-organization")).toBeNull();
  expect(headers.get("cookie")).toBeNull();
  expect(JSON.parse(String(request?.body))).toEqual({
    model: openCodeModel, input: [{ type: "additional_tools", role: "developer", tools: nativeTools }, ...history],
    stream: true, store: false,
  });
});

const inertOpenCodeCallMetadata = [
  { namespace: null, caller: { type: "direct" }, async: false },
  { namespace: null, caller: null, async: null },
];
const rejectedOpenCodeCallMetadata = [
  { namespace: "another_scope" },
  { namespace: "" },
  { caller: { type: "program" } },
  { caller: { type: "direct", authorization: testPlanSecret } },
  { caller: { type: "other" } },
  { caller: "direct" },
  { async: true },
  { async: "false" },
  { unknown_field: null },
];

const openCodeCallEvent = (type: string, item: ReturnType<typeof openCodeCall>) => ({
  type,
  ...(type === "response.completed"
    ? { response: { ...planResponse, status: "completed", output: [item] } }
    : { item, output_index: 0 }),
});

it.each(["glob", "grep"])("admits stock OpenCode %s declarations, calls and restored results only", name => {
  const definition = openCodeTool(name);
  const call = openCodeCall(name, 1, { pattern: "fixture", path: "." });
  const output = openCodeResult(1, "synthetic match");
  const payload = { input: [openCodeQuestion, call, output], tools: [definition] };
  const declared = projectOpenCodeResponses(payload);
  expect(declared).toEqual(new Set([name]));
  expect(payload.input).toEqual([
    { type: "additional_tools", role: "developer", tools: [definition] }, openCodeQuestion, call, output,
  ]);
  expect(admitOpenCodeResponsesEvent(openCodeCallEvent("response.completed", call), declared!)).toBe(true);
  expect(admitOpenCodeResponsesEvent(openCodeCallEvent("response.completed", call), new Set())).toBe(false);
});

it("canonicalizes only inert local tool-call metadata on all OpenCode output item envelopes", () => {
  const native = openCodeCall("read", 1, { path: "fixture.yml" });
  for (const type of ["response.output_item.added", "response.output_item.done", "response.completed"]) {
    for (const metadata of inertOpenCodeCallMetadata) {
      const event = openCodeCallEvent(type, { ...native, ...metadata });
      expect(admitOpenCodeResponsesEvent(event, new Set(["read"])), type).toBe(true);
      expect(event).toEqual(openCodeCallEvent(type, native));
    }
    for (const metadata of rejectedOpenCodeCallMetadata) {
      expect(admitOpenCodeResponsesEvent(openCodeCallEvent(type, { ...native, ...metadata }), new Set(["read"])),
        `${type} ${JSON.stringify(Object.keys(metadata))}`).toBe(false);
    }
    expect(admitOpenCodeResponsesEvent(openCodeCallEvent(type, { ...native, ...inertOpenCodeCallMetadata[0] }), new Set(["patch"]))).toBe(false);
  }
});

it("canonicalizes finished OpenCode history pairs without widening the replay callback allowlist", () => {
  const native = openCodeCall("read", 1, { path: "fixture.yml" });
  const result = openCodeResult(1, "fixture result");
  for (const metadata of inertOpenCodeCallMetadata) {
    const request = { ...openCodeBody, input: [openCodeQuestion, { ...native, ...metadata }, result] };
    expect(projectOpenCodeResponses(request)).toEqual(new Set());
    expect(request.input).toEqual([openCodeQuestion, native, result]);
  }
  for (const metadata of rejectedOpenCodeCallMetadata) {
    expect(projectOpenCodeResponses({ ...openCodeBody, input: [openCodeQuestion, { ...native, ...metadata }, result] })).toBeUndefined();
  }
  expect(projectOpenCodeResponses({ ...openCodeBody, input: [openCodeQuestion, { ...native, ...inertOpenCodeCallMetadata[0] }] })).toBeUndefined();
});

it.each(["typed", "headerless"] as const)("normalizes inert local tool-call events on %s SSE before forwarding", async (media) => {
  const call = openCodeCall("read", 1, { path: "fixture.yml" });
  const events = ["response.output_item.added", "response.output_item.done", "response.completed"];
  const wire = (metadata: object) => planCreated + events.map((type) =>
    planEvent(type, openCodeCallEvent(type, { ...call, ...metadata }))).join("");
  const upstream = vi.fn<typeof fetch>(async () => new Response(encoder.encode(wire(inertOpenCodeCallMetadata[0]!)), {
    headers: media === "typed" ? { "content-type": "text/event-stream" } : {},
  }));
  const { relay } = await openCodeFixture(upstream);
  const response = await openCodePost(relay, { ...openCodeBody, tools: [openCodeTool("read")] });
  expect(response.status).toBe(200);
  expect(await response.text()).toBe(wire({}));
  expect(upstream).toHaveBeenCalledOnce();
});

it("rejects unauthorized OpenCode routes, hosted tools, bad history, and capability reflection before inference", async () => {
  const upstream = vi.fn(async () => new Response(planComplete));
  const { relay } = await openCodeFixture(upstream);
  const valid = openCodeCall("read", 1);
  const pairs: [unknown, string?, string?, object?][] = [
    [openCodeBody, "wrong"],
    [openCodeBody, testPlanSecret],
    [openCodeBody, relay.token, "/chat/completions"],
    [openCodeBody, relay.token, "/responses?other=1"],
    [openCodeBody, relay.token, "/responses", { origin: "http://127.0.0.1:8045" }],
    [{ ...openCodeBody, model: "unselected" }],
    [{ ...openCodeBody, previous_response_id: "resp_other" }],
    [{ ...openCodeBody, instructions: testPlanSecret }],
    [{ ...openCodeBody, instructions: relay.token }],
    [{ ...openCodeBody, tools: [{ type: "web_search" }] }],
    [{ ...openCodeBody, tools: [{ type: "mcp", server_label: "other" }] }],
    [{ ...openCodeBody, tools: [openCodeTool("mcp__other__read")] }],
    [{ ...openCodeBody, tools: [openCodeTool("shell"), openCodeTool("shell")] }],
    [{ ...openCodeBody, tools: [{ ...openCodeTool("shell"), execution: "hosted" }] }],
    [{ ...openCodeBody, input: [openCodeQuestion, { type: "additional_tools", role: "developer", tools: [openCodeTool("shell")] }] }],
    [{ ...openCodeBody, input: [openCodeQuestion, valid] }],
    [{ ...openCodeBody, input: [openCodeQuestion, openCodeResult(1, "unpaired")] }],
    [{ ...openCodeBody, input: [openCodeQuestion, openCodeResult(1, "out of order"), valid] }],
    [{ ...openCodeBody, input: [openCodeQuestion, valid, openCodeResult(1, "ok"), openCodeResult(1, "duplicate")] }],
    [{ ...openCodeBody, input: [openCodeQuestion, { ...valid, namespace: "other" }, openCodeResult(1, "ok")] }],
    [{ ...openCodeBody, input: [openCodeQuestion, openCodeCall("skill", 1), openCodeResult(1, "not allowed")] }],
    [{ ...openCodeBody, input: [openCodeQuestion, { ...valid, call_id: "bad id" }, openCodeResult(1, "invalid ID")] }],
    [{ ...openCodeBody, input: [openCodeQuestion, { ...valid, arguments: "{broken" }, openCodeResult(1, "invalid args")] }],
  ];
  for (const [index, [body, token, path, headers]] of pairs.entries()) {
    const response = await openCodePost(relay, body, token, path, headers);
    expect(response.status, `refusal ${index}`).toBe(403);
    expect(await response.text()).not.toContain(testPlanSecret);
  }
  expect(upstream).not.toHaveBeenCalled();
});

it.each(["typed", "headerless"] as const)("OpenCode checks %s response frames before they can leak credentials or enable unregistered calls", async (media) => {
  let echo = testPlanSecret;
  let unregistered = false;
  const { relay } = await openCodeFixture(async () => {
    const wire = unregistered
      ? planEvent("response.completed", {
        response: { ...planResponse, status: "completed", output: [openCodeCall("patch", 1)] },
      })
      : planCreated + planDelta(echo) + planComplete;
    return new Response(encoder.encode(wire), {
      headers: media === "typed" ? { "content-type": "text/event-stream" } : {},
    });
  });
  for (const secret of [testPlanSecret, relay.token]) {
    echo = secret;
    const response = await openCodePost(relay);
    expect(response.status).toBe(502);
    expect(await response.text()).not.toContain(secret);
  }
  unregistered = true;
  const response = await openCodePost(relay, { ...openCodeBody, tools: [openCodeTool("read")] });
  expect(response.status).toBe(502);
  expect(await response.text()).not.toContain("patch");
});

it("revokes only the stopped OpenCode capability and cancels its live inference", async () => {
  let started!: (signal: AbortSignal) => void;
  const inferencing = new Promise<AbortSignal>((resolve) => { started = resolve; });
  const { relay, controller } = await openCodeFixture(async (_url, init) =>
    new Promise((_resolve, reject) => {
      const signal = init?.signal as AbortSignal;
      signal.addEventListener("abort", () => reject(new DOMException("Stopped", "AbortError")), { once: true });
      started(signal);
    }),
  );
  const other = await openCodeFixture(async () => new Response(planComplete, { headers: { "content-type": "text/event-stream" } }), "other-fixture-token");
  expect(other.relay.token).not.toBe(relay.token);
  const pending = openCodePost(relay).catch(() => undefined);
  const inference = await inferencing;
  const stale = await openCodePost(other.relay, openCodeBody, relay.token);
  expect(stale.status).toBe(403);
  await stale.text();
  controller.abort();
  expect(inference.aborted).toBe(true);
  expect((await pending)?.status).not.toBe(200);
  await expect(openCodePost(relay)).rejects.toThrow();
  const active = await openCodePost(other.relay);
  expect(active.status).toBe(200);
  expect(await active.text()).toBe(planComplete);
});

it("holds credential prefixes split over multiple OpenCode SSE frames", async () => {
  let marker = testPlanSecret;
  const { relay } = await openCodeFixture(async () => {
    const cut = Math.floor(marker.length / 2);
    return new Response(
      new ReadableStream({
        start(ctrl) {
          ctrl.enqueue(encoder.encode(planCreated + planDelta(marker.slice(0, cut))));
          setTimeout(() => {
            ctrl.enqueue(encoder.encode(planDelta(marker.slice(cut)) + planComplete));
            ctrl.close();
          }, 20);
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    );
  });
  for (const value of [testPlanSecret, relay.token]) {
    marker = value;
    const response = await openCodePost(relay);
    let wire = "";
    const reader = response.body?.getReader();
    if (reader) {
      try {
        for (;;) {
          const chunk = await reader.read();
          if (chunk.done) break;
          wire += new TextDecoder().decode(chunk.value);
        }
      } catch {
        // The rejected response may already have emitted its safe prelude.
      }
    }
    const cut = Math.floor(value.length / 2);
    expect(wire).not.toContain(value.slice(0, cut));
    expect(wire).not.toContain(value.slice(cut));
    expect(wire).not.toContain('"type":"response.completed"');
  }
});

it("holds OpenCode follow-up inference until the approved native write is settled", async () => {
  let release!: () => void;
  const waiting = new Promise<void>((resolve) => { release = resolve; });
  const fence = vi.fn(async () => waiting);
  const upstream = vi.fn<typeof fetch>(async () => new Response(null,{status:503}));
  const relay = await openCodeChatGPTModelGateway(openCodeModel, testPlanSecret, new AbortController().signal, upstream, fence);
  closes.push(relay.close);
  const pending = openCodePost(relay).catch(() => undefined);
  try {
    await vi.waitFor(() => expect(fence).toHaveBeenCalledOnce());
    expect(upstream).not.toHaveBeenCalled();
  } finally { release(); }
  await pending;
  expect(upstream).toHaveBeenCalled();
});

it("latches an unfinished foreground OpenCode stream after visible output and bars its agent retry without repeating a tool", async () => {
  const finished = openCodeCall("websearch", 1, { query: "synthetic query" });
  const output = openCodeResult(1, "already executed one time");
  const body = { ...openCodeBody, input: [openCodeQuestion, finished, output], tools: [openCodeTool("websearch")] };
  let finish!: () => void;
  const failed = vi.fn();
  const upstream = vi.fn<typeof fetch>(async (_url, init) => {
    const wire = JSON.parse(String(init?.body));
    if (!wire.input.some((row: { type: string }) => row.type === "additional_tools"))
      return new Response(planComplete, { headers: { "content-type": "text/event-stream" } });
    return new Response(new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(encoder.encode(planCreated + planDelta("partial verified text")));
        finish = () => controller.close(); // Stop with no response.completed.
      },
    }), { headers: { "content-type": "text/event-stream" } });
  });
  const relay = await openCodeChatGPTModelGateway(
    openCodeModel, testPlanSecret, new AbortController().signal, upstream, undefined, failed,
  );
  closes.push(relay.close);
  const response = await openCodePost(relay, body);
  expect(response.status).toBe(200);
  expect(response.body).not.toBeNull();
  const reader = response.body!.getReader();
  try {
    await readThrough(reader, "partial verified text");
    finish();
    await expect(reader.read()).rejects.toThrow();
    await vi.waitFor(() => expect(failed).toHaveBeenCalledOnce());

    const retried = await openCodePost(relay, body);
    expect(retried.status).toBe(403);
    await retried.text();
    expect(upstream).toHaveBeenCalledOnce();
    const request = JSON.parse(String(upstream.mock.calls[0][1]?.body));
    expect(request.input.slice(1)).toEqual([openCodeQuestion, finished, output]);
    expect(failed).toHaveBeenCalledOnce();

    // The optional zero-declaration title request is independent.
    const title = await openCodePost(relay);
    expect(await title.text()).toBe(planComplete);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(failed).toHaveBeenCalledOnce();
  } finally { await reader.cancel().catch(() => {}); }
});

const openCodeReasoning = (delta: string) =>
  planEvent("response.output_item.added", {
    item: { type: "reasoning", id: "rs_fixture", summary: [] }, output_index: 0,
  }) + planEvent("response.reasoning_summary_part.added", {
    item_id: "rs_fixture", output_index: 0, summary_index: 0,
    part: { type: "summary_text", text: "" },
  }) + planEvent("response.reasoning_summary_text.delta", {
    item_id: "rs_fixture", output_index: 0, summary_index: 0, delta,
  });

const assistantMessageStart = (id: string, extra: Record<string, unknown> = {}) =>
  planEvent("response.output_item.added", {
    sequence_number: 1, output_index: 0, item_id: id,
    item: { type: "message", id, role: "assistant", status: "in_progress", content: [], ...extra },
  });
const assistantTextStart = (id: string, extra: Record<string, unknown> = {}) =>
  planEvent("response.content_part.added", {
    sequence_number: 2, item_id: id, output_index: 0, content_index: 0,
    part: { type: "output_text", text: "", annotations: [], logprobs: [], ...extra },
  });

it.each(["eof", "reset"] as const)("recovers a first Codex response cut by %s after empty message frames but before its first word", async cut => {
  const first = planCreated + assistantMessageStart("msg_discarded") + assistantTextStart("msg_discarded") + planDelta("", "msg_discarded");
  const completed = planCreated + assistantMessageStart("msg_fixture") + assistantTextStart("msg_fixture") + planDelta("ready") + planComplete;
  let sent = false;
  const interrupted = new ReadableStream<Uint8Array>({pull(controller) {
    if (!sent) { sent = true; controller.enqueue(encoder.encode(first)); }
    else if (cut === "eof") controller.close();
    else controller.error(new Error("Synthetic disconnect"));
  }}, {highWaterMark: 0});
  const reply = (body: BodyInit) => new Response(body,{headers:{"content-type":"text/event-stream"}});
  const upstream = vi.fn<typeof fetch>().mockResolvedValueOnce(reply(interrupted)).mockResolvedValueOnce(reply(completed));
  const failed = vi.fn();
  const relay = await openCodeChatGPTModelGateway(openCodeModel,testPlanSecret,new AbortController().signal,
    upstream,undefined,failed,{native:true,direct:true});
  closes.push(relay.close);
  const result = await openCodePost(relay,{...openCodeBody,tools:[openCodeTool("shell")]});
  expect(await result.text()).toBe(completed);
  expect(result.status).toBe(200);
  expect(failed).not.toHaveBeenCalled();
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(upstream.mock.calls[1][1]?.body).toBe(upstream.mock.calls[0][1]?.body);
});

it.each(["eof", "reset"] as const)("retries only native inference after a reasoning-only %s with prior tool receipts", async (cut) => {
  const completed = [
    openCodeCall("shell", 1, { command: "fixture-one" }), openCodeResult(1, "exit 127"),
    openCodeCall("shell", 2, { command: "fixture-two" }), openCodeResult(2, "exit 1"),
  ];
  const input = [openCodeQuestion, ...completed];
  const attempted = planCreated + openCodeReasoning("discarded attempt");
  const finished = planCreated + openCodeReasoning("accepted attempt") + planDelta("verified answer") + planComplete;
  const response = (body: BodyInit) => new Response(body, { headers: { "content-type": "text/event-stream" } });
  let pushed = false;
  const first = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!pushed) {
        pushed = true;
        controller.enqueue(encoder.encode(attempted));
      } else if (cut === "eof") controller.close();
      else controller.error(Error("Synthetic body read failure"));
    },
  }, { highWaterMark: 0 });
  const failure = vi.fn();
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(response(first))
    .mockResolvedValueOnce(response(finished));
  const relay = await openCodeChatGPTModelGateway(
    openCodeModel, testPlanSecret, new AbortController().signal, upstream, undefined, failure, { native: true },
  );
  closes.push(relay.close);
  const result = await openCodePost(relay, { ...openCodeBody, input, tools: [openCodeTool("shell")] });
  expect(result.status).toBe(200);
  await expect(result.text()).resolves.toBe(finished);
  expect(failure).not.toHaveBeenCalled();
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(upstream.mock.calls[1][1]?.body).toBe(upstream.mock.calls[0][1]?.body);
  expect(JSON.parse(String(upstream.mock.calls[0][1]?.body)).input.slice(1)).toEqual(input);
});

it.each([
  ["published answer text", planDelta("published answer"), "published answer"],
  ["a populated message", assistantMessageStart("msg_fixture",{content:[{type:"output_text",text:"existing answer"}]}), "existing answer"],
  ["a populated part", assistantTextStart("msg_fixture",{text:"existing part"}), "existing part"],
  ["an annotated part", assistantTextStart("msg_fixture",{annotations:[{type:"url_citation",url:"https://example.org/"}]}), "url_citation"],
  ["unrecognized message fields", assistantMessageStart("msg_fixture",{future_content:"opaque"}), "future_content"],
  ["an unknown event", planEvent("response.future_fixture"), "response.future_fixture"],
  ["the existing prelude cap", openCodeReasoning("x".repeat(32 * 1024)), "response.reasoning_summary_text.delta"],
] as const)("does not retry a native reasoning prefix after %s", async (_case, boundary, marker) => {
  const source = planSource();
  const failed = vi.fn();
  const upstream = vi.fn<typeof fetch>(async () => new Response(source.stream, {
    headers: { "content-type": "text/event-stream" },
  }));
  const relay = await openCodeChatGPTModelGateway(
    openCodeModel, testPlanSecret, new AbortController().signal, upstream, undefined, failed, { native: true },
  );
  closes.push(relay.close);
  const pending = openCodePost(relay, { ...openCodeBody, tools: [openCodeTool("shell")] });
  source.push(planCreated, openCodeReasoning("bufferable reasoning"), boundary);
  const reply = await pending;
  expect(reply.status).toBe(200);
  const reader = reply.body!.getReader();
  try {
    await readThrough(reader, marker);
    source.fail(Error("Synthetic reset"));
    await expect((async () => {
      // A read can still return bytes already buffered before the reset.
      while (!(await reader.read()).done) { /* Drain to the transport failure. */ }
    })()).rejects.toThrow();
    await vi.waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith({
      kind: "streamConnectionLost", status: 200, round: 1, attempts: 1, streamForwarded: true,
    }));
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally { await reader.cancel().catch(() => {}); }
});

it.each([
  ["streamIncomplete", "eof"],
  ["streamConnectionLost", "reset"],
  ["streamInvalid", "malformed"],
  ["streamLimit", "oversized"],
] as const)("reports a native %s with safe request metadata, without retrying published output", async (kind, end) => {
  const source = planSource();
  const failed = vi.fn();
  const requestId = "req_" + "b".repeat(24);
  const upstream = vi.fn<typeof fetch>(async () => new Response(source.stream, {
    headers: { "content-type": "text/event-stream", "x-request-id": requestId },
  }));
  const relay = await openCodeChatGPTModelGateway(
    openCodeModel, testPlanSecret, new AbortController().signal, upstream, undefined, failed, { native: true },
  );
  closes.push(relay.close);
  const pending = openCodePost(relay, { ...openCodeBody, tools: [openCodeTool("shell")] });
  const tool = openCodeCall("shell", 1, { command: "fixture-only" });
  source.push(planCreated, openCodeReasoning("fixture reasoning"), planEvent("response.output_item.done", {
    item: tool, output_index: 1,
  }));
  const reply = await pending;
  expect(reply.status).toBe(200);
  const reader = reply.body!.getReader();
  try {
    await readThrough(reader, tool.call_id);
    if (end === "eof") source.end();
    else if (end === "reset") source.fail(Error("Synthetic private provider exception"));
    else if (end === "malformed") source.push("data: invalid synthetic fixture\n\n");
    else source.push(new Uint8Array(12 * 1024 * 1024 + 1));
    await expect(reader.read()).rejects.toThrow();
    await vi.waitFor(() => expect(failed).toHaveBeenCalledExactlyOnceWith({ kind, status: 200, round: 1, requestId,
      ...(kind === "streamConnectionLost" && { attempts: 1, streamForwarded: true }) }));
    expect(upstream).toHaveBeenCalledTimes(1);
  } finally { await reader.cancel().catch(() => {}); }
});

it("reports actual upstream attempts separately from the model round after repeated read failures before forwarding", async () => {
  const failed = vi.fn();
  const upstream = vi.fn<typeof fetch>(async () => new Response(new ReadableStream<Uint8Array>({
    start(c) { c.error(Error("private upstream failure")); },
  }), {headers: {"content-type": "text/event-stream"}}));
  const relay = await openCodeChatGPTModelGateway(openCodeModel, testPlanSecret,
    new AbortController().signal, upstream, undefined, failed, {native: true});
  closes.push(relay.close);
  const result = await openCodePost(relay, {...openCodeBody, tools:[openCodeTool("shell")]});
  expect(result.status).toBe(502);
  expect(upstream).toHaveBeenCalledTimes(2);
  expect(failed).toHaveBeenCalledExactlyOnceWith({
    kind: "streamConnectionLost", status: 200, round: 1, attempts: 2, streamForwarded: false,
  });
});

it("retries one clean EOF only for safe foreground prelude; optional stock prelude failure never retires a turn", async () => {
  const failed = vi.fn();
  const upstream = vi.fn<typeof fetch>(async () =>
    new Response(planCreated, { headers: { "content-type": "text/event-stream" } }),
  );
  const relay = await openCodeChatGPTModelGateway(
    openCodeModel, testPlanSecret, new AbortController().signal, upstream, undefined, failed,
  );
  closes.push(relay.close);
  const background = await openCodePost(relay);
  expect(background.status).toBe(502);
  await background.text();
  expect(upstream).toHaveBeenCalledOnce();
  expect(failed).not.toHaveBeenCalled();

  const body = { ...openCodeBody, tools: [openCodeTool("websearch")] };
  const response = await openCodePost(relay, body);
  expect(response.status).toBe(502);
  await response.text();
  expect(upstream).toHaveBeenCalledTimes(3);
  expect(upstream.mock.calls[1][1]?.body).toBe(upstream.mock.calls[2][1]?.body);
  expect(failed).toHaveBeenCalledOnce();

  // A failed/OpenCode-specific policy must not carry over to the legacy route.
  const legacy = await chatgptModelGateway(profile, testPlanSecret, new AbortController().signal, upstream);
  closes.push(legacy.close);
  const old = await fetch(legacy.endpoint + "/responses", {
    method: "POST",
    headers: { authorization: "Bearer " + legacy.token, "content-type": "application/json" },
    body: JSON.stringify({ model: profile.model, input: [{ role: "user", content: "legacy still runs" }], stream: true }),
  });
  await old.text();
  expect(upstream).toHaveBeenCalledTimes(4);
  expect(failed).toHaveBeenCalledOnce();
});

it.each([
  [403, "chatpass_v2_scope_not_authorized", "permission"],
  [401, "subscription_sharing_invalid_user", "authorization"],
  [400, "subscription_sharing_unsupported_capability", "unsupported"],
  [429, "subscription_sharing_usage_limit_exceeded", "quota"],
] as const)("passes a structured %s ChatGPT failure to the active OpenCode turn", async (status, code, kind) => {
  const report = vi.fn();
  const requestId = "req_" + "a".repeat(24);
  const upstream = vi.fn<typeof fetch>(async () => new Response(
    JSON.stringify({error: {code, message: "Sensitive upstream text that must never be included."}}),
    {status, headers: {"content-type": "application/json", "x-request-id": requestId}},
  ));
  const relay = await openCodeChatGPTModelGateway(
    openCodeModel, testPlanSecret, new AbortController().signal, upstream, undefined, report,
  );
  closes.push(relay.close);
  const response = await openCodePost(relay, {...openCodeBody, tools:[openCodeTool("read")]});
  expect(response.status).toBe(status);
  expect(await response.text()).not.toContain("Sensitive upstream text");
  expect(report).toHaveBeenCalledExactlyOnceWith({kind,status,round:1,requestId});
  expect(upstream).toHaveBeenCalledOnce();
});

it("distinguishes an OpenCode request blocked locally without echoing its content or accessing ChatGPT", async () => {
  const report = vi.fn();
  const upstream = vi.fn<typeof fetch>();
  const relay = await openCodeChatGPTModelGateway(
    openCodeModel, testPlanSecret, new AbortController().signal, upstream, undefined, report,
  );
  closes.push(relay.close);
  // A title/prelude connection can neither invoke a tool nor poison the active turn.
  const titleRequest = await openCodePost(relay, {...openCodeBody, model:"wrong-model", tools:[]});
  expect(titleRequest.status).toBe(403);
  expect(report).not.toHaveBeenCalled();
  const local = await openCodePost(relay,
    {...openCodeBody, input:[openCodeQuestion,openCodeCall("read", 1, {path:"fixture.yml"})],
      tools:[openCodeTool("read")]},
  );
  expect(local.status).toBe(403);
  expect(report).toHaveBeenCalledExactlyOnceWith({kind:"requestRejected",round:2});
  expect(upstream).not.toHaveBeenCalled();
});

it("records only the last foreground OpenCode inference boundary without recording content", async () => {
  let finish!: (value: Response) => void;
  const pending = new Promise<Response>(resolve => { finish = resolve; });
  const source = planSource();
  const requestId = "req_" + "a".repeat(24);
  const headers = { "content-type": "text/event-stream", "x-request-id": requestId,
    "x-private-header": testPlanSecret };
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(planComplete, { status: 201, headers }))
    .mockReturnValueOnce(pending)
    .mockResolvedValueOnce(new Response(planComplete, { status: 201, headers }))
    .mockResolvedValueOnce(new Response(planComplete, { status: 202, headers: {
      ...headers, "x-request-id": "private provider detail",
    } }));
  const { relay } = await openCodeFixture(upstream);
  expect(relay.openCodeTrace()).toEqual({ modelPhase: "notSeen" });
  // Stock title generation must not be mistaken for the user's answer.
  const title = await openCodePost(relay);
  await title.text();
  expect(relay.openCodeTrace()).toEqual({ modelPhase: "notSeen" });

  const body = { ...openCodeBody, tools: [openCodeTool("websearch")] };
  const request = openCodePost(relay, body);
  try {
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(2));
    expect(relay.openCodeTrace()).toEqual({ modelPhase: "forwarded", round: 2 });
  } finally {
    finish(new Response(source.stream, { headers }));
  }
  source.push(planCreated, planDelta("private answer fragment"));
  const reader = (await request).body!.getReader();
  try {
    await readThrough(reader, "private answer fragment");
    expect(relay.openCodeTrace()).toEqual({ modelPhase: "forwarded", round: 2, status: 200, requestId });
    await (await openCodePost(relay)).text(); // Stock background title.
    expect(relay.openCodeTrace()).toEqual({ modelPhase: "forwarded", round: 2, status: 200, requestId });
    // The newer response has no usable reference, and stays current even
    // when an older stream subsequently completes.
    await (await openCodePost(relay, body)).text();
    expect(relay.openCodeTrace()).toEqual({ modelPhase: "completed", round: 4, status: 202 });
    source.push(planComplete);
    await readThrough(reader, "response.completed");
    expect(relay.openCodeTrace()).toEqual({ modelPhase: "completed", round: 4, status: 202 });
  } finally { await reader.cancel().catch(() => {}); }
});

it("keeps verified OpenCode completion when the local channel closes during the final write", async () => {
  const source = planSource();
  const { relay } = await openCodeFixture(async () => new Response(source.stream, {
    headers: { "content-type": "text/event-stream" },
  }));
  const request = openCodePost(relay, { ...openCodeBody, tools: [openCodeTool("websearch")] });
  source.push(planCreated, planDelta("synthetic partial text."));
  const reader = (await request).body!.getReader();
  const write = ServerResponse.prototype.write;
  const local = vi.spyOn(ServerResponse.prototype, "write").mockImplementation(function (this: ServerResponse, ...args) {
    if (args[0] !== planComplete) return Reflect.apply(write, this, args);
    this.destroy();
    return false; // Wait for a drain that the disconnected OpenCode cannot provide.
  });
  try {
    await readThrough(reader, "synthetic partial text.");
    expect(relay.openCodeTrace()).toEqual({ modelPhase: "forwarded", round: 1, status: 200 });
    source.push(planComplete);
    await expect(reader.read()).rejects.toThrow();
    expect(local).toHaveBeenCalledWith(planComplete);
    expect(relay.openCodeTrace()).toEqual({ modelPhase: "completed", round: 1, status: 200 });
  } finally {
    local.mockRestore();
    await reader.cancel().catch(() => {});
  }
});

it("clears OpenCode trace headers on a recovery attempt and rejects a credential-shaped reference", async () => {
  const secret = "a".repeat(24);
  let finish!: (r: Response) => void;
  const second = new Promise<Response>(resolve => { finish = resolve; });
  const firstId = "req_" + "b".repeat(24);
  const upstream = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response("{}", { status: 503, headers: {
      "content-type": "application/json", "x-request-id": firstId, "retry-after": "0",
    } }))
    .mockReturnValueOnce(second);
  const { relay } = await openCodeFixture(upstream, secret);
  const request = openCodePost(relay, { ...openCodeBody, tools: [openCodeTool("websearch")] });
  try {
    await vi.waitFor(() => expect(upstream).toHaveBeenCalledTimes(2));
    expect(relay.openCodeTrace()).toEqual({ modelPhase: "forwarded", round: 1 });
  } finally {
    finish(new Response(planComplete, { headers: {
      "content-type": "text/event-stream", "x-request-id": "req_" + secret,
    } }));
    await (await request).text();
  }
  expect(relay.openCodeTrace()).toEqual({ modelPhase: "completed", round: 1, status: 200 });
});

const stockQuestionArgs = { questions: [{ question: "Continue?", header: "Choice", options: [
  { label:"Continue", description:"Proceed" }, { label:"Stop", description:"Decline" },
] }] };

it("limits new stock questions to enabled native sessions, but restores paired question history", () => {
  const question = openCodeCall("question", 1, stockQuestionArgs);
  const result = openCodeResult(1,"Native question was suspended; the next user message may answer it");
  const q = openCodeTool("question"), read = openCodeTool("read");
  const history = [openCodeQuestion, question, result];
  expect(projectOpenCodeResponses({input:history,tools:[read]})).toBeUndefined();
  expect(projectOpenCodeResponses({input:[openCodeQuestion],tools:[q]})).toBeUndefined();

  const enabled = {input:history,tools:[q,read]};
  const names = projectOpenCodeResponses(enabled,{native:true,questions:true});
  expect(names).toEqual(new Set(["question","read"]));
  expect(admitOpenCodeResponsesEvent(openCodeCallEvent("response.completed",question),names!)).toBe(true);

  const inactive = {input:history,tools:[q,read]};
  const permitted = projectOpenCodeResponses(inactive,{native:true});
  expect(permitted).toEqual(new Set(["read"]));
  expect(inactive.input).toEqual([{type:"additional_tools",role:"developer",tools:[read]},...history]);
  expect(admitOpenCodeResponsesEvent(openCodeCallEvent("response.completed",question),permitted!)).toBe(false);
  expect(projectOpenCodeResponses({input:[openCodeQuestion,question]},{native:true})).toBeUndefined();
  expect(projectOpenCodeResponses({input:[openCodeQuestion,{...question,namespace:"remote"},result]},{native:true})).toBeUndefined();
});

it("Plan removes the current Patch declaration without losing its completed tool record", () => {
  const patch = openCodeCall("patch", 1, { patchText:"fixture only" });
  const history = [openCodeQuestion, patch, openCodeResult(1, "Updated the file")];
  const shell = openCodeTool("shell");
  const payload = {input:history,tools:[openCodeTool("patch"),shell]};
  expect(projectOpenCodeResponses(payload,{native:true,plan:true})).toEqual(new Set(["shell"]));
  expect(payload.input).toEqual([{type:"additional_tools",role:"developer",tools:[shell]},...history]);
});

it("threads native question permission through the gateway without giving Docker that fresh declaration", async () => {
  const request = openCodeCall("question", 31, stockQuestionArgs);
  const wire = planCreated + planEvent("response.output_item.done", {item:request,output_index:0}) +
    planEvent("response.completed", {response:{ ...planResponse,status:"completed",output:[request] }});
  const upstream = vi.fn<typeof fetch>(async () => new Response(wire,{ headers:{"content-type":"text/event-stream"} }));
  const signal = new AbortController().signal;
  const native = await openCodeChatGPTModelGateway(openCodeModel,testPlanSecret,signal,upstream,undefined,undefined,
    {native:true,questions:true});
  const legacy = await openCodeChatGPTModelGateway(openCodeModel,testPlanSecret,signal,upstream);
  closes.push(native.close,legacy.close);
  const body = {...openCodeBody,tools:[openCodeTool("question")]};
  const blocked = await openCodePost(legacy,body);
  expect(blocked.status).toBe(403);
  await blocked.text();
  const allowed = await openCodePost(native,body);
  expect(allowed.status).toBe(200);
  expect(await allowed.text()).toBe(wire);
  expect(upstream).toHaveBeenCalledOnce();
});

it("projects only executable direct OpenCode declarations and never admits its inactive tooling", () => {
  const fn = (name: string) => ({ type: "function", name, description: "fixture", parameters: {} });
  const direct = { native: true, direct: true } as const;
  const payload = {
    input: [], tools: ["shell", "patch", "read", "skill", "execute", "subagent"].map(fn),
  };
  expect(projectOpenCodeResponses(structuredClone(payload))).toBeUndefined();
  expect(projectOpenCodeResponses(structuredClone(payload), direct)).toEqual(new Set(["shell", "patch", "read"]));
  expect(projectOpenCodeResponses(structuredClone(payload), { ...direct, plan: true })).toEqual(new Set(["read"]));
  expect(projectOpenCodeResponses(structuredClone(payload), { ...direct, plan: true, planShell: true }))
    .toEqual(new Set(["shell", "read"]));
  expect(projectOpenCodeResponses({
    ...payload, tools: undefined, input: [
      { type: "function_call", name: "execute", call_id: "call_1", arguments: "{}" },
      { type: "function_call_output", call_id: "call_1", output: "fake" },
    ],
  }, direct)).toBeUndefined();
});

it("only offers sealed native skills and retires obsolete skill results without losing the chat", () => {
  const yaml = "goga-pipeline-yaml";
  const removed = "goga-retired-guide";
  const seal = "a".repeat(64);
  const skill = {...openCodeTool("skill"),parameters:{type:"object",properties:{id:{type:"string"}}}};
  const current = {native:true,direct:true,plan:true,skills:new Map([[yaml,seal]])} as const;
  const record = (id: string, call_id: string, digest: string) => [
    {type:"function_call",name:"skill",call_id,arguments:JSON.stringify({id})},
    {type:"function_call_output",call_id,output:[
      {type:"input_text",text:`<skill_content name="${id}">\n# Skill: ${id}\n\nGoga Desktop skill revision: ${digest}\n\nfixture\n</skill_content>`},
    ]},
  ];
  const original = {
    input:[{role:"user",content:"Keep history"},
      ...record(yaml,"call_current",seal),...record(yaml,"call_old","b".repeat(64)),
      ...record(removed,"call_removed",seal)],
    tools:[skill,openCodeTool("read"),openCodeTool("patch")],
  };
  const payload = structuredClone(original);
  expect(projectOpenCodeResponses(payload,current)).toEqual(new Set(["skill","read"]));
  const recent = JSON.stringify(payload);
  expect(recent).toContain("call_current");
  expect(recent).toContain("Keep history");
  expect(recent).not.toContain("call_old");
  expect(recent).not.toContain("call_removed");
  const legacy = structuredClone(original);
  expect(projectOpenCodeResponses(legacy)).toEqual(new Set(["read","patch"]));
  expect(JSON.stringify(legacy)).not.toContain("call_current");
  expect(JSON.stringify(legacy)).toContain("Keep history");
  expect(JSON.stringify(original)).toContain("call_removed");
});

it.each(["siwc","standard","chat"] as const)("retains only the stock denial of a registered skill in %s; never treats it as skill content",dialect=>{
  const skill = "goga-pipeline-yaml";
  const args = JSON.stringify({id:skill});
  const denied = "The user rejected this action. Do not repeat it or work around the rejection.";
  const error = {type:"permission.rejected",message:denied};
  const receipt = JSON.stringify({error,content:[]});
  const badText = "never-forward-old-instructions";
  const outputs = [
    ["denied",receipt,args],
    ["stale", `<skill_content name="${skill}">\n# Skill: ${skill}\n\nGoga Desktop skill revision: old\n\n${badText}`, args],
    ["unregistered",receipt,JSON.stringify({id:"removed-skill"})],
    ["embedded",JSON.stringify({error,content:[{type:"text",text:badText}]}),args],
    ["extra",JSON.stringify({error:{...error,detail:badText},content:[]}),args],
    ["not_a_denial",JSON.stringify({error:{...error,message:badText},content:[]}),args],
  ] as const;
  const mode = {native:true,direct:true,skills:new Map([[skill,"a".repeat(64)]])} as const;
  const wire: Record<string,unknown> = dialect === "chat" ? {messages:outputs.flatMap(([id,content,args])=>[
    {role:"assistant",tool_calls:[{id,type:"function",function:{name:"skill",arguments:args}}]},
    {role:"tool",tool_call_id:id,content},
  ])} : {input:outputs.flatMap(([id,text,args])=>[
    {type:"function_call",name:"skill",call_id:id,arguments:args},
    {type:"function_call_output",call_id:id,output:dialect==="siwc"?[{type:"input_text",text}]:text},
  ])};
  if (dialect === "chat") expect(projectOpenCodeChat(wire,mode)).toBe(true);
  else expect(projectOpenCodeResponses(wire,mode,dialect)).toEqual(new Set());
  const rows=(wire.input ?? wire.messages) as object[];
  expect(rows).toHaveLength(2);
  expect(JSON.stringify(rows)).toContain(denied);
  expect(JSON.stringify(rows)).not.toContain(badText);
});

it("does not forward a completed provider request for an unknown or guessed skill", () => {
  const yaml = "goga-pipeline-yaml";
  const admitted = new Map([[yaml,"a".repeat(64)]]);
  const declared = new Set(["skill"]);
  const item = (argumentsText: string) => ({
    type:"function_call",name:"skill",id:"fc_1",call_id:"call_1",arguments:argumentsText,
  });
  expect(admitOpenCodeResponsesEvent({type:"response.output_item.added",item:item("")},declared,admitted)).toBe(true);
  expect(admitOpenCodeResponsesEvent({type:"response.output_item.done",item:item(JSON.stringify({id:yaml}))},declared,admitted)).toBe(true);
  expect(admitOpenCodeResponsesEvent({type:"response.output_item.done",item:item(JSON.stringify({id:"external"}))},declared,admitted)).toBe(false);
  expect(admitOpenCodeResponsesEvent({type:"response.output_item.done",item:item(JSON.stringify({name:yaml}))},declared,admitted)).toBe(false);
});

it("validates skill argument streams before the native SDK can finish a pending call", () => {
  const guide = "goga-pipeline-yaml";
  const listed = new Map([[guide,"a".repeat(64)]]);
  const item = {type:"function_call",name:"skill",id:"item-skill",call_id:"call-skill",arguments:""};
  const start = {type:"response.output_item.added",item};
  const end = {type:"response.completed",response:{output:[]}};
  const delta = (value: string) => ({type:"response.function_call_arguments.delta",item_id:item.id,delta:value});
  const done = (value: string) => ({type:"response.function_call_arguments.done",item_id:item.id,arguments:value});
  const unknown = openCodeSkillStream(listed);
  expect(unknown.inspect(start)).toBe(true);
  expect(unknown.inspect(delta('{"id":"unlisted"}'))).toBe(true);
  expect(unknown.inspect(end)).toBe(false);
  expect(unknown.inspect(done('{"id":"unlisted"}'))).toBe(false);
  const known = openCodeSkillStream(listed);
  expect(known.inspect(start)).toBe(true);
  expect(known.inspect(delta('{"id":"goga-'))).toBe(true);
  expect(known.inspect(delta('pipeline-yaml"}'))).toBe(true);
  expect(known.inspect(end)).toBe(true);
});

it("pins the Qwen model profile and its auth, while preserving OpenCode's actual tool schema",async()=>{
  const {openCodeQwenModelGateway}=await import("../src/host/assistant/model-gateway");
  const model="org/qwen:latest", key="qwen-only-fixture", authority="http://localhost:51607/v1";
  const captured:{url:string,headers:Headers,body:Record<string,unknown>}[]=[];
  const forward:typeof fetch=async(url,init)=>{
    captured.push({url:String(url),headers:new Headers(init?.headers),body:JSON.parse(String(init?.body))});
    return new Response('data: {"choices":[{"index":0,"delta":{"content":"test"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n',{headers:{"content-type":"text/event-stream"}});
  };
  const signal=new AbortController().signal, owner=vi.fn(async()=>{}), failure=vi.fn();
  for(const invalid of ["https://api.openai.com/v1/else","https://chatgpt.com/backend-api/codex","http://127.0.0.1:80/v1","http://localhost:6000/v1?key=x"]) {
    await expect(async()=>await openCodeQwenModelGateway(model,invalid,key,signal,forward,owner,failure,{native:true,direct:true})).rejects.toThrow();
  }
  for(const endpoint of [authority,"https://api.openai.com/v1"]) {
    const b=await openCodeQwenModelGateway(model,endpoint,key,signal,forward,owner,failure,{native:true,direct:true});
    const post=(path:string,payload:object)=>fetch(b.endpoint+path,{method:"POST",redirect:"error",headers:{"content-type":"application/json",authorization:"Bearer "+b.token},body:JSON.stringify(payload)});
    const input={model,stream:true,messages:[{role:"user",content:"hello"}],tools:[{type:"function",function:{name:"shell",description:"native",parameters:{type:"object"}}}]};
    try {
      expect((await post("/responses",input)).status).toBe(403);
      const r=await post("/chat/completions",input);expect(r.status).toBe(200);expect(await r.text()).toContain("[DONE]");
      expect(captured.at(-1)?.url).toBe(endpoint.replace("localhost","127.0.0.1")+"/chat/completions");
      expect(captured.at(-1)?.body.tools).toEqual(input.tools);
      expect(captured.at(-1)?.headers.get("authorization")).toBe("Bearer "+key);
      expect(JSON.stringify(captured.at(-1)?.body)).not.toContain(key);
      expect((await post("/chat/completions",{...input,model:"other"})).status).toBe(403);
    } finally {b.close();}
  }
  expect(captured).toHaveLength(2);expect(owner).toHaveBeenCalledTimes(2);
});

it("does not release a Qwen API credential echoed by the endpoint across streamed tool argument chunks", async()=>{
  const {openCodeQwenModelGateway}=await import("../src/host/assistant/model-gateway");
  const key="qwen-key-one-time-secret";
  const frames=["qwen-key-one-","time-secret"].map((s,i)=>"data: "+JSON.stringify({choices:[{index:0,delta:{tool_calls:[{index:0,function:{arguments:s}}]},finish_reason:i?"tool_calls":null}]})+"\n\n");
  const upstream=vi.fn(async()=>new Response(frames.join("")+"data: [DONE]\n\n",{headers:{"content-type":"text/event-stream"}}));
  const b=await openCodeQwenModelGateway("qwen","https://api.openai.com/v1",key,new AbortController().signal,upstream,async()=>{},()=>{},{native:true,direct:true});
  try{
    const r=await fetch(b.endpoint+"/chat/completions",{method:"POST",headers:{authorization:"Bearer "+b.token,"content-type":"application/json"},body:JSON.stringify({model:"qwen",stream:true,messages:[{role:"user",content:"fixture"}]})});
    expect(r.status).toBe(502); expect(await r.text()).not.toContain("qwen-key-one-");
  }finally{b.close();}
});

it("checks a Qwen connection offline with the same model, endpoint and credential rules as inference", async () => {
  const { validOpenCodeQwenConnection: valid } = await import("../src/host/assistant/model-gateway");
  const remote = "https://api.openai.com/v1";
  expect(valid("org/model:latest", remote, "selected-key")).toBe(true);
  expect(valid("model", "http://127.0.0.1:11434/v1", "")).toBe(true);
  for (const [model,endpoint,key] of [
    ["qwen", remote, ""], ["qwen", remote, "x\r\ny"], ["", remote, "key"], ["has spaces", remote, "key"],
    ["qwen","http://localhost:80/v1",""], ["qwen","https://different.example/v1","key"],
  ]) expect(valid(model,endpoint,key)).toBe(false);
});

it.each([
  ["http://localhost:51607/v1","",false,"http://127.0.0.1:51607/v1/responses"],
  ["https://api.openai.com/v1","only-local-fixture",false,"https://api.openai.com/v1/responses"],
  ["https://models.example.org/team/v1","only-local-fixture",true,"https://models.example.org/team/v1/responses"],
] as const)("forwards stock OpenCode tools in the standard Responses dialect to the bound endpoint %s",async(endpoint,key,custom,expected)=>{
  const {openCodeEndpointGateway}=await import("../src/host/assistant/model-gateway");
  const model="org/local-model", controller=new AbortController(), observed: any[]=[];
  const upstream: typeof fetch=async(url,init)=>{
    observed.push({url:String(url),key:new Headers(init?.headers).get("authorization"),payload:JSON.parse(String(init?.body))});
    return new Response(planCreated + planComplete,{headers:{"content-type":"text/event-stream"}});
  };
  const relay=await openCodeEndpointGateway(model,{kind:"codex",custom,endpoint},key,controller.signal,upstream,async()=>{},()=>{},{native:true,direct:true});
  try {
    const shellTool={type:"function",name:"shell",description:"Shell",parameters:{type:"object",properties:{}}};
    const input=[{role:"user",content:"test"}];
    const reply=await fetch(relay.endpoint+"/responses",{method:"POST",headers:{authorization:"Bearer "+relay.token,"content-type":"application/json"},body:JSON.stringify({model,stream:true,tools:[shellTool],input})});
    await reply.text();
    expect(reply.status).toBe(200);
    expect(observed).toEqual([{url:expected,key:key?"Bearer "+key:null,payload:expect.objectContaining({input,tools:[shellTool],store:false})}]);
  } finally { relay.close();controller.abort(); }
});

it.each([
  ["http://localhost:51608/v1","", "http://127.0.0.1:51608/v1/messages"],
  ["https://api.anthropic.com/v1","fixture-key", "https://api.anthropic.com/v1/messages"],
] as const)("routes Claude API and local tools through native Messages while retaining the original authentication %s",async(endpoint,key,expected)=>{
  const {claudeEndpointModelGateway}=await import("../src/host/assistant/model-gateway");
  const controller=new AbortController(), captured:any[]=[];
  const upstream:typeof fetch=async(url,init)=>{captured.push({url:String(url),headers:new Headers(init?.headers),body:JSON.parse(String(init?.body))});return new Response(null,{status:503});};
  const testProfile:import("../src/shared/assistant").AssistantConnection={id:"test",agent:"claude",name:"test",model:"model",endpoint,envKeys:key?["ANTHROPIC_API_KEY"]:[]};
  const relay=await claudeEndpointModelGateway(testProfile,{ANTHROPIC_API_KEY:key},controller.signal,upstream);
  try{
    const tools=[{name:"Bash",description:"Run shell",input_schema:{type:"object",properties:{}}}];
    const reply=await fetch(relay.endpoint+"/messages",{method:"POST",headers:{"x-api-key":relay.token,"content-type":"application/json"},body:JSON.stringify({model:"model",messages:[{role:"user",content:"test"}],stream:true,tools})});
    await reply.text(); expect(captured).toHaveLength(1); expect(captured[0].url).toBe(expected);
    expect(captured[0].headers.get("x-api-key")).toBe(key || null);expect(captured[0].body.tools).toEqual(tools);
  } finally{relay.close();controller.abort();}
});

const directCodexFixtures = [
  {name:"Custom", endpoint:"https://models.example.org/team/v1", custom:true, key:"fixture-custom-key"},
  {name:"keyless Custom", endpoint:"https://models.example.org/team/v1", custom:true, key:""},
  {name:"API", endpoint:"https://api.openai.com/v1", custom:false, key:"fixture-api-key"},
  {name:"Local", endpoint:"http://127.0.0.1:51203/v1", custom:false, key:""},
] as const;

it.each(directCodexFixtures.flatMap(target => (["reset","eof"] as const).map(cut=>({...target,cut}))))(
  "recovers an unpublished direct Codex $name stream after $cut at the same endpoint", async ({endpoint,custom,key,cut}) => {
    const {openCodeEndpointGateway}=await import("../src/host/assistant/model-gateway");
    const prefix=planCreated+openCodeReasoning("undelivered attempt")+
      assistantMessageStart("msg_unpublished")+assistantTextStart("msg_unpublished");
    let sent=false;
    const first=new ReadableStream<Uint8Array>({pull(c) {
      if(!sent){sent=true;c.enqueue(encoder.encode(prefix));}
      else if(cut==="reset")c.error(Error("Synthetic body reset"));
      else c.close();
    }},{highWaterMark:0});
    const sse=(body:BodyInit)=>new Response(body,{headers:{"content-type":"text/event-stream"}});
    const success=planCreated+planDelta("Only the recovered answer")+planComplete;
    const upstream=vi.fn<typeof fetch>().mockResolvedValueOnce(sse(first)).mockResolvedValueOnce(sse(success));
    const before=vi.fn(async()=>{}),failure=vi.fn();
    const relay=await openCodeEndpointGateway(openCodeModel,{kind:"codex",endpoint,custom},key,
      new AbortController().signal,upstream,before,failure,{native:true,direct:true});
    closes.push(relay.close);
    const input=[openCodeQuestion,openCodeCall("shell",1,{command:"fixture-only"}),openCodeResult(1,"one receipt")];
    const response=await openCodePost(relay,{...openCodeBody,input,tools:[openCodeTool("shell")],stream:true});
    expect(response.status).toBe(200);
    await expect(response.text()).resolves.toBe(success);
    expect(upstream).toHaveBeenCalledTimes(2);
    expect(before).toHaveBeenCalledTimes(2);
    for(const [url,init] of upstream.mock.calls){
      expect(url).toBe(endpoint+"/responses");
      expect(new Headers(init?.headers).get("authorization")).toBe(key?"Bearer "+key:null);
      expect(init?.body).toBe(upstream.mock.calls[0][1]?.body);
      expect(JSON.parse(String(init?.body))).toMatchObject({input,store:false});
    }
    expect(failure).not.toHaveBeenCalled();
  });

it.each(["visible text","tool call","unknown frame","HTTP failure","early fetch failure","title"] as const)(
  "does not broaden direct Codex recovery for %s",async boundary=>{
    const {openCodeEndpointGateway}=await import("../src/host/assistant/model-gateway");
    const {endpoint,custom,key}=directCodexFixtures[0];
    const frame=boundary==="visible text"?planDelta("visible answer"):boundary==="tool call"
      ?planEvent("response.output_item.added",{item:openCodeCall("shell",1),output_index:0})
      :boundary==="unknown frame"?planEvent("response.future_fixture"):"";
    const upstream=vi.fn<typeof fetch>(async()=>{
      if(boundary==="HTTP failure")return new Response(null,{status:503});
      if(boundary==="early fetch failure")throw Object.assign(Error("synthetic"),{code:"ECONNRESET"});
      return new Response(planCreated+frame,{headers:{"content-type":"text/event-stream"}});
    });
    const relay=await openCodeEndpointGateway(openCodeModel,{kind:"codex",endpoint,custom},key,
      new AbortController().signal,upstream,async()=>{},()=>{},{native:true,direct:true});
    closes.push(relay.close);
    // A partially delivered response may close either before or after the client's headers arrive.
    await openCodePost(relay,{...openCodeBody,stream:true,tools:boundary==="title"?[]:[openCodeTool("shell")]})
      .then(response=>response.text()).catch(()=>{});
    expect(upstream).toHaveBeenCalledTimes(1);
  });

it.each(["cancelled","owner changed","double EOF"] as const)(
  "bounds unpublished direct Codex recovery when %s", async stop=>{
    const {openCodeEndpointGateway}=await import("../src/host/assistant/model-gateway");
    const {endpoint,custom,key}=directCodexFixtures[0];
    const controller=new AbortController();
    const before=vi.fn(async()=>{});
    if(stop==="owner changed")before.mockResolvedValueOnce(undefined).mockRejectedValueOnce(Error("Changed owner"));
    const upstream=vi.fn<typeof fetch>(async()=>new Response(new ReadableStream<Uint8Array>({
      start(c){c.enqueue(encoder.encode(planCreated));},
      pull(c){if(stop==="cancelled")controller.abort(); c.close();},
    },{highWaterMark:0}),{headers:{"content-type":"text/event-stream"}}));
    const relay=await openCodeEndpointGateway(openCodeModel,{kind:"codex",endpoint,custom},key,
      controller.signal,upstream,before,()=>{},{native:true,direct:true});
    closes.push(relay.close);
    await openCodePost(relay,{...openCodeBody,tools:[openCodeTool("shell")],stream:true})
      .then(response=>response.text()).catch(()=>{});
    expect(upstream).toHaveBeenCalledTimes(stop==="double EOF"?2:1);
    expect(before).toHaveBeenCalledTimes(stop==="cancelled"?1:2);
  });

it("pins Claude Custom metadata GET to the exact encoded model and rejects redirects or non-public DNS", async () => {
  const { createCustomClaudeModelRequest } = await import("../src/host/assistant/custom-codex-network");
  const { PassThrough } = await import("node:stream");
  const { EventEmitter } = await import("node:events");
  let status = 200;
  const resolver = vi.fn(async () => [{address:"8.8.8.8",family:4}]);
  const send = vi.fn((options: import("node:https").RequestOptions, respond: (r:import("node:http").IncomingMessage)=>void) =>
    Object.assign(new EventEmitter(), {end: (body: unknown) => {
      expect(body).toBeUndefined();
      const reply = Object.assign(new PassThrough(), {statusCode:status,headers:{
        "content-type":"application/json",location:"https://elsewhere.example.org/v1/models/glm"}});
      respond(reply as unknown as import("node:http").IncomingMessage); reply.end("{}");
    }}) as unknown as import("node:http").ClientRequest);
  const read = createCustomClaudeModelRequest(resolver,send);
  const init = {method:"GET",redirect:"error" as const,headers:{
    "x-api-key":"fixture",cookie:"not-forwarded","anthropic-beta":"effort-2025-11-24"}};
  const base = "https://models.example.com:8443/vendor/v1";
  const url = base + "/models/acme%2Fglm-5.3";
  for (const candidate of [base+"/messages",base+"/models/",base+"/models/a/b",url+"?q=1",url+"#other",
    base+"/models/acme%3Fother",base+"/models/%252F",base+"/models/..","http://models.example.org/v1/models/glm"])
    await expect(read(candidate,init)).rejects.toThrow();
  await expect(read(url,{...init,redirect:"follow"})).rejects.toThrow();
  await expect(read(url,{...init,method:"POST",body:"{}"})).rejects.toThrow();
  expect(resolver).not.toHaveBeenCalled();
  resolver.mockResolvedValueOnce([{address:"8.8.8.8",family:4},{address:"127.0.0.1",family:4}]);
  await expect(read(url,init)).rejects.toThrow();
  expect(send).not.toHaveBeenCalled();
  expect(await (await read(url,init)).text()).toBe("{}");
  expect(send.mock.calls[0][0]).toMatchObject({hostname:"8.8.8.8",servername:"models.example.com",port:8443,agent:false,
    rejectUnauthorized:true,method:"GET",path:"/vendor/v1/models/acme%2Fglm-5.3"});
  expect(send.mock.calls[0][0].headers).toEqual({
    host:"models.example.com:8443","anthropic-version":"2023-06-01",accept:"application/json","accept-encoding":"identity","x-api-key":"fixture"});
  status=307;
  await expect(read(url,init)).rejects.toMatchObject({status:307});
  const { discoverClaudeCustomEffort } = await import("../src/host/assistant/claude-custom-effort-capabilities");
  status=304;
  expect(await discoverClaudeCustomEffort({endpoint:base,model:"acme/glm-5.3"},new AbortController().signal,read))
    .toEqual({status:"failed",reason:"http",httpStatus:304});
  expect(send).toHaveBeenCalledTimes(3);
});

describe("manual Codex Custom Responses effort", () => {
  const model = "org/reasoner", endpoint = "https://models.example.org/vendor/v1";
  const effort = "Deep.v2_Custom-1";
  const payload = {model,stream:true,input:[{role:"user",content:"ping"}],tools:[openCodeTool("shell")]};
  it.each(["sdk","fallback"] as const)("sends the exact saved string, preserves sibling reasoning keys and leaves empty native defaults alone (%s)",async route=>{
    const {openCodeEndpointGateway} = await import("../src/host/assistant/model-gateway");
    for (const setting of [undefined,effort]) {
      const forward=vi.fn<typeof fetch>(async()=>new Response(planCreated+planComplete,{headers:{"content-type":"text/event-stream"}}));
      const target = {kind:"codex" as const,custom:true,endpoint,...(setting && {reasoningEffort:setting})};
      const relay = route === "sdk"
        ? await openCodeEndpointGateway(model,target,"",new AbortController().signal,forward,async()=>{},()=>{},{native:true,direct:true})
        : await customCodexModelGateway({...profile,model,auth:"codex-custom",endpoint,envKeys:[],reasoningEffort:setting},{},new AbortController().signal,forward);
      closes.push(relay.close);
      for(const original of [undefined,{summary:"auto",effort:"low"}]) {
        const response=await openCodePost(relay,{...payload,...(original && {reasoning:original})});
        await response.text(); expect(response.status).toBe(200);
        expect(JSON.parse(String(forward.mock.lastCall?.[1]?.body)).reasoning).toEqual(setting ? {...original,effort:setting}:original);
      }
      if (route === "sdk") {
        await (await openCodePost(relay,{...payload,tools:[]})).text();
        expect(JSON.parse(String(forward.mock.lastCall?.[1]?.body))).not.toHaveProperty("reasoning");
      }
    }
  });

  it.each(["reasoning.effort","unrelated"] as const)("recognizes only explicit effort rejections on pinned HTTPS, never exposes provider text or replays (%s)",async param=>{
    const {openCodeEndpointGateway} = await import("../src/host/assistant/model-gateway");
    const {createCustomCodexRequest} = await import("../src/host/assistant/custom-codex-network");
    const {PassThrough} = await import("node:stream"), {EventEmitter}=await import("node:events");
    const failure=vi.fn(), send=vi.fn((_opts:import("node:https").RequestOptions,cb:(res:import("node:http").IncomingMessage)=>void)=>
      Object.assign(new EventEmitter(),{end:()=>{
        const r=Object.assign(new PassThrough(),{statusCode:422,headers:{"content-type":"application/json"}});
        cb(r as unknown as import("node:http").IncomingMessage); r.end(JSON.stringify({error:{param,code:"unsupported_value",message:"PRIVATE REPLY"}}));
      }}) as unknown as import("node:http").ClientRequest);
    const pinned=createCustomCodexRequest(async()=>[{address:"8.8.8.8",family:4}],send);
    const relay=await openCodeEndpointGateway(model,{kind:"codex",custom:true,endpoint,reasoningEffort:effort},"",new AbortController().signal,pinned,async()=>{},failure,{native:true,direct:true});
    closes.push(relay.close);
    const r=await openCodePost(relay,payload);
    expect(r.status).toBe(422); expect(await r.text()).not.toContain("PRIVATE");
    const issue=failure.mock.calls[0]?.[0]; expect(issue?.status).toBe(422);
    if(param==="reasoning.effort") expect(issue).toMatchObject({kind:"unsupported",rejectedCodexEffort:effort});
    else expect(issue).not.toHaveProperty("rejectedCodexEffort");
    expect(JSON.stringify(issue)).not.toContain("PRIVATE");
    await (await openCodePost(relay,payload)).text(); expect(send).toHaveBeenCalledTimes(1);
  });
});
