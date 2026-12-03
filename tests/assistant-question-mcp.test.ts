import { expect, it } from "vitest";
import { realpath } from "node:fs/promises";
import path from "node:path";
import { setTimeout } from "node:timers/promises";
import type { AssistantTurnInteraction } from "../src/host/assistant/domain";
import {
  assistantQuestionTool,
  parseAssistantQuestion,
} from "../src/host/assistant/question-input";
import { ManagedACP } from "../src/host/assistant/transport";
import { withAssistantModel } from "./helpers/assistant-model-fixture";

const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
const resolveFixture = (relative: string) => realpath(path.resolve(relative));
const agents = app
  ? (["qwen", "opencode"] as const)
  : (["claude", "qwen", "opencode"] as const);

it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1").each(agents)(
  "%s exposes only the Desktop question tool in Home and consumes its result in the current turn",
  async (agent) => {
    const runtime = app
      ? new ManagedACP(
          path.join(app, "Contents/Resources/assistant-runtimes/qwen"),
          path.join(app, "Contents/MacOS/Goga Desktop"),
        )
      : new ManagedACP(
          await resolveFixture("node_modules/@qwen-code/qwen-code"),
          await resolveFixture(
            "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron",
          ),
        );
    const requests: string[] = [];
    const appeared: string[] = [];
    const text = "SYNTHETIC_MCP_ANSWER_9045";
    const mcpQuestion = {
      mode: "multiple",
      prompt: "Which examples?",
      options: [
        { id: "alpha", label: "Alpha" },
        { id: "beta", label: "Beta" },
      ],
      allowCustom: true,
    };
    const interaction: AssistantTurnInteraction = {
      ask: async (spec) => {
        appeared.push(spec.prompt);
        await setTimeout(30);
        return { action: "accept", optionIds: ["alpha", "beta"], text };
      },
    };
    await withAssistantModel(
      [{ name: assistantQuestionTool.name, args: () => mcpQuestion }],
      async (port) => {
        const answer = await runtime.ask(
          {
            id: "synthetic",
            name: "Synthetic",
            agent,
            model: "fixture",
            endpoint: "http://127.0.0.1:" + port + "/v1",
            env: {},
            envKeys: [],
          },
          {
            question: "Ask which examples to exercise",
            intent: "screen.help",
            attachments: [],
          },
          [],
          AbortSignal.timeout(18000),
          {
            list: [assistantQuestionTool],
            call: (name, args) => {
              expect(name).toBe(assistantQuestionTool.name);
              return interaction.ask(parseAssistantQuestion(args));
            },
          },
          undefined,
          interaction,
        );
        expect(answer).toContain("synthetic desktop reply");
        expect(appeared).toEqual([mcpQuestion.prompt]);
        const consumed = requests.find((request) => request.includes(text));
        expect(consumed).toBeDefined();
        expect(consumed).toMatch(/alpha[^a-z]+beta/);
        const listed = requests
          .flatMap((request) => JSON.parse(request).tools ?? [])
          .map((tool) => tool.name ?? tool.function?.name)
          .filter(
            (name) => typeof name === "string" && name.includes("goga_desktop"),
          );
        expect([...new Set(listed)]).toEqual([
          expect.stringMatching(/ask_desktop_user$/),
        ]);
      },
      (request) => {
        requests.push(request);
      },
    );
  },
  22000,
);
