import { expect, it, vi } from "vitest";

const deps = vi.hoisted(() => ({
  compose: vi.fn(() => ({ assistant: {}, dispose: async () => {} })),
  publication: vi.fn(() => ({ dispatchApprovedPatch: vi.fn(), dispose: vi.fn() })),
}));
vi.mock("../src/host/assistant/opencode-main-composition", () => ({ composeOpenCodeAssistant: deps.compose }));
vi.mock("../src/main/opencode-publication-ipc", () => ({ registerOpenCodePublicationIPC: deps.publication }));

import { mountOpenCodeChatGPT } from "../src/main/opencode-chatgpt";

it("mounts the direct variant without a writable projection or fake Bash tool", async () => {
  const app = mountOpenCodeChatGPT({
    runtime: { type: "sdk", direct: true, manifestSha256: "fixture", resources: "/fixture" },
  } as Parameters<typeof mountOpenCodeChatGPT>[0]);
  try {
    expect(deps.publication).not.toHaveBeenCalled();
    expect(deps.compose).toHaveBeenCalledWith(undefined, expect.objectContaining({
      nativeModes: true, direct: expect.objectContaining({
        bind: expect.any(Function), projectShell: expect.any(Function), select: expect.any(Function), start: expect.any(Function),
      }),
    }));
    const composition = (deps.compose.mock.lastCall as unknown as [unknown, Record<string, unknown>])[1];
    expect(composition.project).toBeUndefined();
    expect(composition.workspace).toBeUndefined();
    expect(composition.topicTools).toBeUndefined();
  } finally {
    await app.dispose();
  }
});
