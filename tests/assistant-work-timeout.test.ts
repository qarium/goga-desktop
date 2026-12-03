import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import type { StopReason } from "@agentclientprotocol/sdk";
import { request as requestEvidence } from "undici";
import { AssistantInferenceError } from "../src/host/assistant/inference-error";
import { ManagedACP } from "../src/host/assistant/transport";
import type { ToolInvocation } from "../src/host/assistant/tool-server";
import { t } from "../src/shared/i18n";

const fixture = vi.hoisted(() => ({
  failure: undefined as { kind: "incomplete" } | { kind: "provider"; reason: "context" | "policy" } | undefined,
  failureDetails: undefined as { round: number; elapsedMs: number } | undefined,
  rejectPrompt: false,
  holdInitialize: false,
  onInitialize: () => {},
  onPrompt: () => {},
  prompts: [] as { type: "text"; text: string }[][],
  guidance: "",
  update: undefined as
    ((sessionId: string, update: object) => void) | undefined,
  finish: undefined as ((stopReason?: StopReason) => void) | undefined,
  tools: undefined as ToolInvocation | undefined,
  closeRelay: vi.fn(),
  adapterStopped: (): boolean => false,
  spawnEnv: undefined as NodeJS.ProcessEnv | undefined,
}));

vi.mock("undici", async (load) => ({
  ...(await load<typeof import("undici")>()),
  request: vi.fn(),
}));

vi.mock("../src/host/assistant/tool-server", () => ({
  createToolServer: async (tools: ToolInvocation) => {
    fixture.tools = tools;
    return {
      port: 30101,
      mcp: {
        type: "http",
        name: "fixture",
        url: "http://127.0.0.1:30101/tools",
        headers: [],
      },
      close: async () => {},
    };
  },
}));

vi.mock("../src/host/assistant/model-gateway", async (load) => {
  const original =
    await load<typeof import("../src/host/assistant/model-gateway")>();
  const relay = async () => ({
    endpoint: "http://127.0.0.1:30100/v1",
    token: "fixture-nonce",
    close: fixture.closeRelay,
    failure: () => fixture.failure,
    failureDetails: () => fixture.failureDetails,
  });
  return {
    ...original,
    chatgptModelGateway: relay,
    customCodexModelGateway: relay,
  };
});

vi.mock("../src/host/assistant/secondary-runtimes", async (load) => ({
  ...(await load<typeof import("../src/host/assistant/secondary-runtimes")>()),
  prepareSecondary: async ({ guidance }: { guidance: string }) => {
    fixture.guidance = guidance;
    return {
      profile: "fixture",
      executable: "/not-a-real-runtime",
      args: [],
      env: {},
    };
  },
}));

vi.mock("node:child_process", async (load) => {
  const { EventEmitter } = await import("node:events");
  const { PassThrough } = await import("node:stream");
  return {
    ...(await load<typeof import("node:child_process")>()),
    spawn: (_executable: string, _args: string[], options: { env: NodeJS.ProcessEnv }) => {
      fixture.spawnEnv = options.env;
      // A disposable in-memory adapter. The real ACP client drives the handshake
      // and turn; no processes or sockets, and all messages are fixture data.
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const stderr = new PassThrough();
      fixture.adapterStopped = () => stdin.destroyed;
      let input = "";
      let completed = false;
      stdin.on("data", (chunk: Buffer) => {
        input += chunk.toString();
        for (
          let end = input.indexOf("\n");
          end >= 0;
          end = input.indexOf("\n")
        ) {
          const { id, method, params } = JSON.parse(input.slice(0, end));
          input = input.slice(end + 1);
          const reply = (body: object) =>
            stdout.write(
              JSON.stringify({ jsonrpc: "2.0", id, ...body }) + "\n",
            );
          if (method === "initialize") {
            fixture.onInitialize();
            if (!fixture.holdInitialize)
              reply({
                result: {
                  protocolVersion: 1,
                  agentCapabilities: { mcpCapabilities: { http: true } },
                },
              });
          }
          if (method === "session/new")
            reply({ result: { sessionId: "fixture" } });
          if (method === "session/prompt") {
            fixture.prompts.push(params.prompt);
            fixture.update = (sessionId, update) => {
              stdout.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  method: "session/update",
                  params: { sessionId, update },
                }) + "\n",
              );
            };
            fixture.finish = (stopReason = "end_turn") => {
              completed = true;
              reply({ result: { stopReason } });
            };
            if (fixture.rejectPrompt) {
              fixture.failure = { kind: "incomplete" };
              reply({
                error: { code: -32603, message: "fixture stream failure" },
              });
            }
            fixture.onPrompt();
          }
        }
      });
      stdin.once("close", () => {
        // Like the relay noticing a disconnected adapter while unwinding
        // an unfinished response: secondary evidence, not the first cause.
        if (!completed) fixture.failure = { kind: "incomplete" };
      });
      return Object.assign(new EventEmitter(), { stdin, stdout, stderr });
    },
  };
});

afterEach(() => {
  fixture.failure = undefined;
  fixture.failureDetails = undefined;
  fixture.rejectPrompt = false;
  fixture.holdInitialize = false;
  fixture.onInitialize = () => {};
  fixture.onPrompt = () => {};
  fixture.prompts.length = 0;
  fixture.guidance = "";
  fixture.update = undefined;
  fixture.finish = undefined;
  fixture.tools = undefined;
  fixture.closeRelay.mockClear();
  fixture.adapterStopped = () => false;
  fixture.spawnEnv = undefined;
  vi.mocked(requestEvidence).mockReset();
  vi.useRealTimers();
});

const fixtureProfile = {
  id: "fixture",
  name: "Fixture",
  agent: "codex",
  endpoint: "https://fixture.invalid/v1",
  model: "synthetic",
  envKeys: [],
  env: {},
  chatGPTRegistration: "fixture",
} as const;
async function withHost(
  verify: (host: ManagedACP) => Promise<void>,
  agent: "codex" | "qwen" = "codex",
) {
  const directory = await mkdtemp(path.join(tmpdir(), "goga-timeout-spec-"));
  try {
    const executable = path.join(
      directory,
      "Desktop.app/Contents/MacOS/Runtime",
    );
    await mkdir(path.dirname(executable), { recursive: true });
    await writeFile(executable, "");
    const runtime = await realpath(directory);
    if (agent === "qwen") {
      await writeFile(path.join(runtime, "package.json"), JSON.stringify({
        name: "@qwen-code/qwen-code",
        version: "0.21.1",
      }));
      await writeFile(path.join(runtime, "cli.js"), "");
    }
    const host = new ManagedACP(
      runtime,
      executable,
      undefined,
      fetch,
      false,
      {
        accessToken: async () => "fixture-access-token",
        models: async () => [{ id: "synthetic", name: "Synthetic" }],
      },
    );
    await verify(host);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
async function withConversation(
  auth: "chatgpt" | "codex-custom",
  verify: (ready: Promise<void>, turn: Promise<string>, controller: AbortController) => Promise<void>,
  options: {
    tools?: ToolInvocation;
  } = {},
) {
  await withHost(async (host) => {
    const ready = new Promise<void>((resolve) => {
      fixture.onPrompt = resolve;
    });
    const controller = new AbortController();
    const turn = host.ask(
      { ...fixtureProfile, auth, envKeys: [] },
      {
        question: "Produce a synthetic answer.",
        intent: "screen.help",
        attachments: [],
      },
      [],
      controller.signal,
      options.tools,
    );
    try {
      // If a precondition fails before initialize/prompt, surface it immediately.
      await verify(Promise.race([ready, turn.then(() => {})]), turn, controller);
    } finally {
      controller.abort();
      await turn.catch(() => {});
    }
  });
}

const supported = process.platform === "darwin" && process.arch === "arm64";
const fakeClock = () =>
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
const drainUpdates = () =>
  new Promise<void>((resolve) => setImmediate(resolve));
async function assistantChunk(
  text: string,
  sessionId = "fixture",
  sessionUpdate = "agent_message_chunk",
) {
  fixture.update!(sessionId, {
    sessionUpdate,
    content: { type: "text", text },
  });
  await drainUpdates();
}
function observeSettlement<T>(promise: Promise<T>) {
  let settled = false;
  const mark = () => {
    settled = true;
  };
  void promise.then(mark, mark);
  return () => settled;
}

it.skipIf(!supported)(
  "passes Desktop conversation context as history, without replaying past agent tools",
  async () => {
    await withHost(async (host) => {
      const call = vi.fn(async () => ({ result: "A tool result never stored as history." }));
      const tools: ToolInvocation = {
        list: [{ name: "read", description: "Fixture read", inputSchema: {} }],
        call,
      };
      const account = { ...fixtureProfile, auth: "chatgpt" as const, envKeys: [] };
      const current = {
        question: "Now apply the selected naming convention to the example.",
        intent: "screen.help",
        locale: "ru" as const,
        attachments: [{ kind: "screen", title: "Current screen", text: "Pipelines" }],
      };
      const context = {
        recent: [{ role: "user" as const, source: 63, text: "The example has two stages.\nKeep both." }],
        summary: [
          { role: "user" as const, source: 3, text: "Read the fixture once.", kind: "message" as const },
          { role: "user" as const, source: 12, text: "Именуем шаги существительными.", kind: "decision" as const },
        ],
        matches: [{ role: "user" as const, source: 12, text: "Именуем шаги существительными." }],
        compacted: true,
      };
      const firstReady = new Promise<void>((resolve) => { fixture.onPrompt = resolve; });
      const first = host.ask(
        account, { ...current, intent: "project.document.catalog.pipeline", question: "Read the fixture once." },
        [], new AbortController().signal, tools,
      );
      await Promise.race([firstReady, first.then(() => {})]);
      await fixture.tools!.call("read", {});
      await assistantChunk("Finished the read.");
      fixture.finish!();
      await expect(first).resolves.toBe("Finished the read.");
      expect(call).toHaveBeenCalledTimes(1);
      const firstSystem = fixture.guidance;
      expect(firstSystem).not.toContain("A pipeline is two YAML segments");
      expect(JSON.parse(fixture.prompts[0][0].text).sectionGuide).toContain("A pipeline is two YAML segments");
      const budget = vi.fn(() => context);
      const secondReady = new Promise<void>((resolve) => { fixture.onPrompt = resolve; });
      const secondController = new AbortController();
      const second = host.ask(
        account, current, context, secondController.signal, tools, undefined, undefined, undefined, undefined, budget,
      );
      try {
        await Promise.race([secondReady, second.then(() => {})]);
        expect(fixture.prompts).toHaveLength(2);
        const packet = fixture.prompts[1];
        expect(packet).toHaveLength(1);
        // A restored transcript ends in the previous assistant turn. The current user reply must come after it.
        expect(Object.keys(JSON.parse(packet[0].text)).at(-1)).toBe("question");
        expect(JSON.parse(packet[0].text)).toEqual({
          question: current.question,
          language: current.locale,
          intent: current.intent,
          attachments: current.attachments,
          conversation: context,
          sectionGuide: expect.any(String),
        });
        const guide = JSON.parse(packet[0].text).sectionGuide;
        expect(guide).not.toContain("A pipeline is two YAML segments");
        expect(fixture.guidance).toEqual(firstSystem);
        expect(budget).toHaveBeenCalledOnce();
        expect(JSON.parse((budget.mock.calls[0] as unknown as [unknown, string])[1])).toMatchObject({system: firstSystem, sectionGuide: guide});
        expect(fixture.guidance).toContain("Never repeat a tool call");
        expect(fixture.guidance).toContain("Newer instructions from the user");
        await assistantChunk("Used the naming convention.");
        fixture.finish!();
        await expect(second).resolves.toBe("Used the naming convention.");
        expect(call).toHaveBeenCalledTimes(1);
      } finally {
        secondController.abort();
        await second.catch(() => {});
      }
    });
  },
);

it.skipIf(!supported).each(["chatgpt", "codex-custom"] as const)(
  "waits for %s with no output beyond the former inactivity and total timeouts",
  async (auth) => {
    fakeClock();
    await withConversation(auth, async (ready, turn) => {
      const settled = observeSettlement(turn);
      await ready;
      vi.advanceTimersByTime(25 * 60_000);
      await drainUpdates();
      expect(settled()).toBe(false);
      await assistantChunk("A slow but successful answer.");
      fixture.finish!();
      await expect(turn).resolves.toBe("A slow but successful answer.");
      expect(fixture.closeRelay).toHaveBeenCalledOnce();
    });
  },
);

it.skipIf(!supported)(
  "disables the bundled Qwen deadlines in the private adapter environment",
  async () => {
    fakeClock();
    await withHost(async (host) => {
      const ready = new Promise<void>((resolve) => { fixture.onPrompt = resolve; });
      const controller = new AbortController();
      const turn = host.ask(
        {
          ...fixtureProfile, agent: "qwen", endpoint: "http://127.0.0.1:30106/v1", envKeys: [],
        },
        { question: "Answer a synthetic question.", intent: "screen.help", attachments: [] },
        [], controller.signal,
      );
      try {
        await Promise.race([ready, turn.then(() => {})]);
        expect(fixture.spawnEnv).toMatchObject({
          QWEN_CODE_API_TIMEOUT_MS: "0",
          QWEN_STREAM_IDLE_TIMEOUT_MS: "0",
        });
        vi.advanceTimersByTime(25 * 60_000);
        await assistantChunk("A slow Qwen answer.");
        fixture.finish!();
        await expect(turn).resolves.toBe("A slow Qwen answer.");
      } finally {
        controller.abort();
        await turn.catch(() => {});
      }
    }, "qwen");
  },
);

it.skipIf(!supported)(
  "reports a delayed catalog proposal from ACP without waiting for the source or exposing it as chat text",
  async () => {
    fakeClock();
    await withHost(async (host) => {
      const ready = new Promise<void>((resolve) => { fixture.onPrompt = resolve; });
      const controller = new AbortController();
      const publish = vi.fn();
      const turn = host.ask({ ...fixtureProfile, auth: "chatgpt", envKeys: [] },
        { question: "Show a draft.", intent: "project.document.catalog.pipeline", attachments: [] },
        [], controller.signal, undefined, undefined, undefined, publish);
      try {
        await Promise.race([ready, turn.then(() => {})]);
        await assistantChunk('{"answer":"Here is the design."');
        vi.advanceTimersByTime(90);
        expect(publish.mock.calls).toEqual([["Here is the design."]]);
        await assistantChunk(', "proposal":{"name":"example","text":"');
        vi.advanceTimersByTime(12_000);
        expect(publish.mock.calls).toEqual([
          ["Here is the design."], ["Here is the design.", "preparing-draft"],
        ]);
        await assistantChunk('not chat text"}}');
        vi.advanceTimersByTime(90);
        fixture.finish!();
        expect(JSON.parse(await turn).proposal.text).toBe("not chat text");
        expect(publish).toHaveBeenCalledTimes(2);
      } finally {
        controller.abort();
        await turn.catch(() => {});
      }
    });
  },
);

it.skipIf(!supported)(
  "continues streaming answer chunks beyond the former total timeout, without publishing thoughts",
  async () => {
    fakeClock();
    await withConversation("chatgpt", async (ready, turn) => {
      const settled = observeSettlement(turn);
      await ready;
      const parts = [];
      for (let count = 1; count <= 10; count++) {
        const part = "part " + count + " ";
        parts.push(part);
        vi.advanceTimersByTime(100_000);
        await assistantChunk("Internal fixture thought", "fixture", "agent_thought_chunk");
        await assistantChunk(part);
        expect(settled()).toBe(false);
      }
      await assistantChunk("done.");
      fixture.finish!();
      await expect(turn).resolves.toBe(parts.join("") + "done.");
    });
  },
);

it.skipIf(!supported)(
  "completes a 44-tool turn past the former total timeout without intermediate answer text or replay",
  async () => {
    fakeClock();
    const tools: ToolInvocation = {
      list: [{ name: "read", description: "Fixture read", inputSchema: {} }],
      call: vi.fn(async () => ({ result: "fixture data" })),
    };
    await withConversation(
      "chatgpt",
      async (ready, turn) => {
        const settled = observeSettlement(turn);
        await ready;
        for (let count = 0; count < 44; count++) {
          vi.advanceTimersByTime(count === 0 ? 245_000 : 20_000);
          await expect(fixture.tools!.call("read", {})).resolves.toEqual({
            result: "fixture data",
          });
          await drainUpdates();
          expect(settled()).toBe(false);
        }
        await assistantChunk("Finished after the workspace reads.");
        fixture.finish!();
        await expect(turn).resolves.toBe("Finished after the workspace reads.");
        expect(tools.call).toHaveBeenCalledTimes(44);
      },
      { tools },
    );
  },
);

it.skipIf(!supported)(
  "keeps another session's text out of a long-running reply",
  async () => {
    fakeClock();
    await withConversation("chatgpt", async (ready, turn) => {
      const settled = observeSettlement(turn);
      await ready;
      vi.advanceTimersByTime(16 * 60_000);
      await assistantChunk("A different session", "elsewhere");
      expect(settled()).toBe(false);
      await assistantChunk("The current session.");
      fixture.finish!();
      await expect(turn).resolves.toBe("The current session.");
    });
  },
);

it.skipIf(!supported)(
  "still stops a connection probe after 30 seconds without a handshake",
  async () => {
    fakeClock();
    fixture.holdInitialize = true;
    await withHost(async (host) => {
      const ready = new Promise<void>((resolve) => {
        fixture.onInitialize = resolve;
      });
      const probe = host.probe(
        { ...fixtureProfile, auth: "chatgpt", envKeys: [] },
        new AbortController().signal,
      );
      const settled = observeSettlement(probe);
      await Promise.race([ready, probe.then(() => {})]);
      vi.advanceTimersByTime(29_999);
      await drainUpdates();
      expect(settled()).toBe(false);
      vi.advanceTimersByTime(1);
      await expect(probe).resolves.toEqual({
        available: false,
        message: t("assistantHost.agentTimeout"),
      });
    });
  },
);

it("waits without an internal deadline when finishing from evidence and uses the caller's cancellation", async () => {
  fakeClock();
  await withHost(async (host) => {
    const controller = new AbortController();
    let notifyReady!: () => void;
    const ready = new Promise<void>((resolve) => { notifyReady = resolve; });
    vi.mocked(requestEvidence).mockImplementation(async (_url, options) => {
      notifyReady();
      const requestSignal = options?.signal as AbortSignal;
      return new Promise((_resolve, reject) => {
        requestSignal.addEventListener("abort", () => reject(requestSignal.reason), { once: true });
      });
    });
    const answer = host.finishFromEvidence(
      { ...fixtureProfile, auth: "chatgpt", envKeys: [] },
      { question: "Answer from the fixture.", intent: "screen.help", attachments: [], evidence: "synthetic result" },
      controller.signal,
    );
    const settled = observeSettlement(answer);
    try {
      await Promise.race([ready, answer.then(() => {})]);
      vi.advanceTimersByTime(25 * 60_000);
      await drainUpdates();
      expect(settled()).toBe(false);
      expect(requestEvidence).toHaveBeenCalledExactlyOnceWith(
        expect.stringMatching(/\/responses$/),
        expect.objectContaining({ headersTimeout: 0, bodyTimeout: 0 }),
      );
      expect(vi.mocked(requestEvidence).mock.calls[0]?.[1]?.signal).toBe(controller.signal);
      controller.abort();
      await expect(answer).rejects.toThrow();
      expect(fixture.closeRelay).toHaveBeenCalledOnce();
    } finally {
      controller.abort();
      await answer.catch(() => {});
    }
  });
});

it.skipIf(!supported)(
  "adds only the model request number and elapsed time to a ChatGPT stream diagnosis",
  async () => {
    fixture.rejectPrompt = true;
    fixture.failureDetails = { round: 12, elapsedMs: 4_542 };
    await withConversation("chatgpt", async (ready, turn) => {
      await ready;
      await expect(turn).rejects.toThrow(
        t("assistantHost.plan.incomplete") +
          " " +
          t("assistantHost.plan.details", { round: 12, seconds: 5 }),
      );
    });
  },
);

it.skipIf(!supported).each(["chatgpt", "codex-custom"] as const)(
  "keeps the relay's genuine incomplete-stream diagnosis for %s",
  async (auth) => {
    fixture.rejectPrompt = true;
    await withConversation(auth, async (ready, turn) => {
      await ready;
      await expect(turn).rejects.toThrow(
        t(
          auth === "chatgpt"
            ? "assistantHost.plan.incomplete"
            : "assistantHost.custom.incomplete",
        ),
      );
      expect(fixture.closeRelay).toHaveBeenCalledTimes(1);
    });
  },
);


it.skipIf(!supported).each([
  ["max_tokens", "assistantHost.plan.reason.outputLimit", true],
  ["max_turn_requests", "assistantHost.plan.stop.turnLimit", true],
  ["refusal", "assistantHost.plan.stop.refusal", false],
  ["cancelled", "assistantHost.plan.stop.cancelled", false],
] as const)("does not accept partial ChatGPT output as success after ACP %s", async (stop, key, allowFinish) => {
  await withConversation("chatgpt", async (ready, turn) => {
    await ready;
    await assistantChunk("This was only partial.");
    fixture.finish!(stop);
    await expect(turn).rejects.toBeInstanceOf(AssistantInferenceError);
    await expect(turn).rejects.toMatchObject({ message: t(key), model: "synthetic", allowFinish });
  });
});

it.skipIf(!supported).each([
  ["cancelled", "context", "assistantHost.plan.reason.context", true],
  ["refusal", "context", "assistantHost.plan.stop.refusal", false],
  ["max_tokens", "policy", "assistantHost.plan.reason.policy", false],
] as const)("combines ACP %s with a more precise relay %s without bypassing a refusal", async (stop, reason, key, allowFinish) => {
  await withConversation("chatgpt", async (ready, turn) => {
    await ready;
    await assistantChunk("Partial output.");
    fixture.failure = { kind: "provider", reason };
    fixture.finish!(stop);
    await expect(turn).rejects.toMatchObject({ message: t(key), model: "synthetic", allowFinish });
  });
});

it.skipIf(!supported)("stops even a long-running turn immediately on user cancellation without offering recovery", async () => {
  fakeClock();
  await withConversation("chatgpt", async (ready, turn, controller) => {
    const settled = observeSettlement(turn);
    await ready;
    vi.advanceTimersByTime(25 * 60_000);
    await drainUpdates();
    expect(settled()).toBe(false);
    expect(fixture.adapterStopped()).toBe(false);
    await assistantChunk("Partial output.");
    fixture.failure = { kind: "provider", reason: "context" };
    controller.abort();
    await expect(turn).rejects.toMatchObject({
      message: t("assistantHost.plan.stop.cancelled"), model: "synthetic", allowFinish: false,
    });
    expect(fixture.closeRelay).toHaveBeenCalledOnce();
  });
});
