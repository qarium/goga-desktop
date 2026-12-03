import { expect, test, vi } from "vitest";
import { topicContextRefSchema } from "../src/shared/worktrees";
import {
  classifyOpenCodePipelineInfoCommand,
  createOpenCodePipelineInfoBash,
} from "../src/host/assistant/opencode-pipeline-info-bash";

const path = ".goga/pipelines/check-pipeline.yml";
const scope = topicContextRefSchema.parse({
  projectId: "test",
  year: "2026",
  topic: "topic",
  branch: "topic",
  contextId: "ctx-" + "0".repeat(64),
  revision: "b5bf5aeb-7441-4599-b9d6-c2983936c414",
});
const workdir = { path: "/private/tmp/synthetic-topic", ino: 1n, dev: 2n };
const version = "a".repeat(64);
function fixture() {
  const binding = Object.freeze({
    scope,
    workdir,
    checkOwner: vi.fn(async () => {}),
  });
  const host = {
    assistantPipelineInfoBaseline: vi.fn(async () => ({
      version,
      settingsVersion: "settings",
    })),
    assistantPipelineInfo: vi.fn(async () => ({
      exitCode: 0 as const,
      stageCount: 2,
      stageIds: ["read", "review"],
    })),
  };
  return {
    binding,
    host,
    broker: createOpenCodePipelineInfoBash(host, binding),
    signal: new AbortController().signal,
  };
}

test("matches only the exact existing catalog syntax, never shell expansion", () => {
  expect(
    classifyOpenCodePipelineInfoCommand("goga pipeline check-pipeline --info"),
  ).toBe(path);
  for (const cmd of [
    "goga pipeline check --info\n",
    "goga pipeline  check --info",
    "goga pipeline check --info&&id",
    "goga pipeline $(id) --info",
    "goga pipeline ../check --info",
    "goga pipeline check.yml --info",
    "goga pipeline check --info --profile env",
    "/bin/goga pipeline check --info",
    "GOGA=goga goga pipeline check --info",
    "goga pipeline 'check' --info",
  ])
    expect(classifyOpenCodePipelineInfoCommand(cmd)).toBeUndefined();
});

test("captures an existing topic file and settings, issues a single fixed Host call", async () => {
  const f = fixture();
  const pending = await f.broker.qualify(path, f.signal);
  expect(pending).toBeDefined();
  expect(f.host.assistantPipelineInfo).not.toHaveBeenCalled();
  const output = await pending?.run(f.signal);
  expect(f.host.assistantPipelineInfo).toHaveBeenCalledExactlyOnceWith(
    scope,
    path,
    workdir,
    f.signal,
    version,
    "settings",
  );
  expect(output?.shell.exitCode).toBe(0);
  expect(JSON.parse(output!.receipt)).toEqual({
    operation: "pipeline_info",
    path,
    exitCode: 0,
    stageCount: 2,
    stageIds: ["read", "review"],
  });
  expect(output!.shell.stdout.toString()).toBe(output!.receipt + "\n");
  await expect(pending?.run(f.signal)).rejects.toThrow();
  expect(f.host.assistantPipelineInfo).toHaveBeenCalledOnce();
});

test("never widens the owner; file/settings changes since approval cannot run", async () => {
  const f = fixture();
  await expect(
    f.broker.qualify("../outside.yml", f.signal),
  ).resolves.toBeUndefined();
  expect(f.host.assistantPipelineInfoBaseline).not.toHaveBeenCalled();
  f.host.assistantPipelineInfoBaseline.mockResolvedValueOnce({
    version: "missing",
    settingsVersion: "settings",
  });
  await expect(f.broker.qualify(path, f.signal)).resolves.toBeUndefined();
  const pending = await f.broker.qualify(path, f.signal);
  f.host.assistantPipelineInfoBaseline.mockResolvedValueOnce({
    version,
    settingsVersion: "different",
  });
  await expect(pending?.run(f.signal)).rejects.toThrow();
  await expect(pending?.run(f.signal)).rejects.toThrow();
  expect(f.host.assistantPipelineInfo).not.toHaveBeenCalled();
  const unchanged = await f.broker.qualify(path, f.signal);
  f.binding.checkOwner.mockRejectedValueOnce(Error("different owner"));
  await expect(unchanged?.run(f.signal)).rejects.toThrow();
  expect(f.host.assistantPipelineInfo).not.toHaveBeenCalled();
});

test("renders known failures without command text, and refuses unvalidated zero", async () => {
  const f = fixture();
  const host = f.host.assistantPipelineInfo as ReturnType<typeof vi.fn>;
  host.mockResolvedValueOnce({ exitCode: 0, reason: "invalid_card" });
  const invalid = await (await f.broker.qualify(path, f.signal))?.run(f.signal);
  expect(invalid?.shell.exitCode).toBe(125);
  expect(JSON.parse(invalid!.shell.stderr.toString())).toMatchObject({
    exitCode: 0,
    reason: "invalid_card",
  });
  host.mockResolvedValueOnce({
    exitCode: 2,
    reason: "command_failed",
    diagnostic: { code: "invalid_yaml", line: 4 },
  });
  const failed = await (await f.broker.qualify(path, f.signal))?.run(f.signal);
  expect(failed?.shell.exitCode).toBe(2);
  expect(JSON.parse(failed!.shell.stderr.toString())).toMatchObject({
    exitCode: 2,
    diagnostic: { line: 4 },
  });
  host.mockResolvedValueOnce({
    exitCode: 0,
    stageCount: 1,
    stageIds: ["read"],
    rawOutput: "must not be exposed",
  });
  const unsafe = await f.broker.qualify(path, f.signal);
  await expect(unsafe?.run(f.signal)).rejects.toThrow();
});

test("pins an opaque locale-independent identity to file and launch settings revisions", async () => {
  const f = fixture();
  const original = await f.broker.qualify(path,f.signal);
  const repeated = await f.broker.qualify(path,f.signal);
  expect(typeof original?.identity).toBe("string");
  expect(original?.identity).toEqual(repeated?.identity);
  expect(original?.identity).not.toContain("settings");
  f.host.assistantPipelineInfoBaseline.mockResolvedValueOnce({version:"b".repeat(64),settingsVersion:"settings"});
  expect((await f.broker.qualify(path,f.signal))?.identity).not.toBe(original?.identity);
  f.host.assistantPipelineInfoBaseline.mockResolvedValueOnce({version,settingsVersion:"changed settings"});
  expect((await f.broker.qualify(path,f.signal))?.identity).not.toBe(original?.identity);
  expect(f.host.assistantPipelineInfo).not.toHaveBeenCalled();
});
