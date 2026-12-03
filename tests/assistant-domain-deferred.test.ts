import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { lstat, mkdir, mkdtemp, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createCipheriv, createDecipheriv, createHash, randomBytes, randomUUID } from "node:crypto";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AssistantDomain, type AgentTransport, type AssistantAccountManager } from "../src/host/assistant/domain";
import {
  createDeferredActionExecutor,
  DeferredActionStaleError,
  maxClaudeWorkspaceBashReceiptBytes,
  parsePreparedDeferredAction,
  pipelineInfoPermission,
  type DeferredActionExecutor,
} from "../src/host/assistant/deferred-actions";
import { createToolServer, type ToolInvocation } from "../src/host/assistant/tool-server";
import { workspaceReplacePreview } from "../src/host/assistant/workspace-write";
import { assistantExecutor } from "../src/host/assistant/tools";
import { pipelineAuthoringReference } from "../src/host/assistant/pipeline-authoring";
import { assistantTransportTurnPolicy, ManagedACP } from "../src/host/assistant/transport";
import { readAssistantWorkspace } from "../src/host/assistant/workspace-reader";
import { withAssistantModel, type ScriptedTool } from "./helpers/assistant-model-fixture";
import { LEGACY_CLAUDE_ACCOUNT_ID } from "../src/shared/assistant";
import type { AssistantChat, AssistantPrompt } from "../src/shared/assistant";

vi.setConfig({ testTimeout: 25_000 });
const crypto = {
  seal: (value: string) => Buffer.from(value).toString("base64"),
  open: (value: string) => Buffer.from(value, "base64").toString(),
};
const connection = {
  name: "Fixture adapter",
  agent: "qwen" as const,
  model: "fixture",
  endpoint: "http://127.0.0.1:9001/v1",
};
const original: AssistantPrompt = {
  question: "Prepare the example.",
  intent: "screen.help",
  attachments: [],
};
const file = ".goga/pipelines/deferred-example.yml";
const content = "name: Deferred proof\n---\n- verify\n";
const action = { kind: "file.create", path: file, text: content } as const;
const question = {
  mode: "multiple",
  prompt: "Which example should I use?",
  options: [
    { id: "alpha", label: "Alpha fixture" },
    { id: "beta", label: "Beta fixture" },
  ],
  allowCustom: true,
} as const;

let root: string;
let instances: AssistantDomain[];
beforeEach(async () => {
  root = await mkdtemp(join(await realpath(tmpdir()), "goga-deferred-test-"));
  await mkdir(join(root, ".goga", "pipelines"), { recursive: true });
  instances = [];
});
afterEach(async () => {
  vi.useRealTimers();
  for (const domain of instances) domain.dispose();
  await rm(root, { recursive: true, force: true });
});

const receipt = JSON.stringify({ operation: "file.create", path: file, created: true });

async function nativeBashActionFixture() {
  const { dev, ino } = await lstat(root, { bigint: true });
  const workdir = { path: root, dev, ino };
  const secret = "synthetic-project-password-928";
  const env = { PATH: "/usr/bin:/bin", FIXTURE_TOKEN: secret };
  let version = "a".repeat(64);
  let owner = "fixture-topic-owner";
  const projectShell = vi.fn(async (
    _scope, _owner, _workdir, _signal, observeSettings?: (value: string) => void,
  ) => {
    observeSettings?.(version);
    return { env, secrets: [secret] };
  });
  const run = vi.fn(async (
    _workdir, _shell, _command, _signal, _readOnly?: boolean,
  ) => ({ stdout: "known fixture " + secret, stderr: "fixture command error", exitCode: 7 }));
  const service = {
    assistantOwner: async () => owner, assistantProjectShell: projectShell,
  } as unknown as Parameters<typeof createDeferredActionExecutor>[0];
  return {
    executor: createDeferredActionExecutor(service, run), run, workdir, env, secret,
    projectShell, changeSettings: () => { version = "b".repeat(64); },
    changeOwner: () => { owner = "different-topic-owner"; },
  };
}

it("prepares native Bash using the exact reviewed command and working copy, then records both redacted output streams", async () => {
  const { executor, workdir, projectShell, run, env, secret } = await nativeBashActionFixture();
  const signal = new AbortController().signal;
  const verify = vi.fn(async () => {});
  const command = "printf '%s\n' \"$FIXTURE_TOKEN\"\nexit 7";
  const proposed = { kind: "shell.exec", command };
  const prepared = await executor.prepare("fixture-topic", workdir, proposed, signal, verify,
    undefined, { claudeShell: true });
  expect(prepared).toMatchObject({
    ...proposed,
    permission: {
      label: "bash", bashPreview: "command", mutates: true,
      detail: "Working directory: " + JSON.stringify(workdir.path) + "\n\n" + command,
    },
  });
  expect(prepared.permission.path).toBeUndefined();
  expect(JSON.stringify(prepared)).not.toContain(secret);
  expect(JSON.stringify(prepared)).not.toContain(JSON.stringify(env));
  expect(run).not.toHaveBeenCalled();
  expect(() => parsePreparedDeferredAction({ ...prepared, command: command + " # changed" })).toThrow();
  expect(() => parsePreparedDeferredAction({
    ...prepared, permission: { ...prepared.permission, detail: "not the command" },
  })).toThrow();
  const applied = await executor.execute("fixture-topic", workdir, parsePreparedDeferredAction(prepared), signal, verify);
  expect(projectShell).toHaveBeenCalledTimes(2);
  expect(run).toHaveBeenCalledExactlyOnceWith(workdir, { env, secrets: [secret] }, command, signal);
  expect(applied.receipt).not.toContain(secret);
  const persisted = JSON.parse(applied.receipt);
  expect(persisted).toEqual({
    operation: "bash", command, workingDirectory: workdir.path,
    stdout: "known fixture [redacted]", stderr: "fixture command error", exitCode: 7,
  });
  expect(applied.value).toEqual(persisted);
});

it("masks only explicit project secret values in Bash approvals, model results and tool receipts", async () => {
  const { executor, workdir, run, env, secret } = await nativeBashActionFixture();
  const signal = new AbortController().signal;
  const verify = async () => {};
  const connectionSecret = "opaque-fixture-connection-value";
  const ordinary = "NOPASSWD: /usr/bin/true";
  const command = "printf '%s' '" + ordinary + "'";
  run.mockResolvedValueOnce({
    stdout: ordinary + "\nmarked value: " + secret + "\n",
    stderr: "DOCUMENT_PASSWORD=public-fixture\nmarked value: " + connectionSecret + "\n",
    exitCode: 0,
  });

  const prepared = await executor.prepare("fixture-topic", workdir, { kind: "shell.exec", command },
    signal, verify, undefined, { claudeShell: true, secrets: [connectionSecret] });
  expect(prepared.permission.detail).toContain(ordinary);
  const applied = await executor.execute("fixture-topic", workdir, prepared, signal, verify, [connectionSecret]);
  expect(run).toHaveBeenCalledExactlyOnceWith(workdir,
    { env, secrets: [secret, connectionSecret] }, command, signal);
  expect(Object.values(env)).not.toContain(connectionSecret);
  expect(applied.value).toMatchObject({
    command,
    stdout: ordinary + "\nmarked value: [redacted]\n",
    stderr: "DOCUMENT_PASSWORD=public-fixture\nmarked value: [redacted]\n",
  });
  expect(JSON.parse(applied.receipt)).toEqual(applied.value);
  expect(JSON.stringify(applied)).not.toContain(secret);
  expect(JSON.stringify(applied)).not.toContain(connectionSecret);
});

it("does not prepare or run native Bash after scope or settings drift, or for non-qualified tools", async () => {
  const { executor, workdir, run, projectShell, secret, changeSettings, changeOwner } =
    await nativeBashActionFixture();
  const signal = new AbortController().signal;
  const verify = vi.fn(async () => {});
  const input = { kind: "shell.exec", command: "git status --short" };
  const preparation = (obj: unknown) => executor.prepare("fixture-topic", workdir, obj, signal, verify,
    undefined, { claudeShell: true });
  await expect(executor.prepare("fixture-topic", workdir, input, signal, verify)).rejects.toThrow();
  for (const command of ["", "  \n\t", "echo \0 hidden", "echo \u202Ehidden", "x".repeat(16_385)]) {
    await expect(preparation({ ...input, command })).rejects.toThrow();
  }
  await expect(preparation({ ...input, cwd: "/tmp/replacement" })).rejects.toThrow();
  expect(projectShell).not.toHaveBeenCalled();
  await expect(preparation({ ...input, command: "printf %s " + secret })).rejects.toThrow();
  const prepared = await preparation(input);
  await expect(executor.execute("fixture-topic", { ...workdir, ino: workdir.ino + 1n },
    prepared, signal, verify)).rejects.toBeInstanceOf(DeferredActionStaleError);
  changeSettings();
  await expect(executor.execute("fixture-topic", workdir, prepared, signal, verify))
    .rejects.toBeInstanceOf(DeferredActionStaleError);
  changeOwner();
  await expect(executor.execute("fixture-topic", workdir, prepared, signal, verify))
    .rejects.toBeInstanceOf(DeferredActionStaleError);
  expect(run).not.toHaveBeenCalled();
});

it("preserves Plan's read-only Bash restriction across a saved approval", async () => {
  const { executor, workdir, run, env, secret } = await nativeBashActionFixture();
  const signal = new AbortController().signal;
  const verify = async () => {};
  const command = "git status --short";
  const options = { claudeShell: true, claudeShellReadOnly: true } as const;
  const request = { kind: "shell.exec", command };
  await expect(executor.prepare("fixture-topic", workdir, { ...request, readOnly: false },
    signal, verify, undefined, options)).rejects.toThrow();
  await expect(executor.prepare("fixture-topic", workdir, request,
    signal, verify, undefined, { claudeShellReadOnly: true })).rejects.toThrow();

  const prepared = await executor.prepare("fixture-topic", workdir, request,
    signal, verify, undefined, options);
  const restored = parsePreparedDeferredAction(JSON.parse(JSON.stringify(prepared)));
  expect(restored).toMatchObject({ ...request, readOnly: true, permission: {
    label: "bash", bashPreview: "command", mutates: true,
    detail: "Working directory: " + JSON.stringify(workdir.path) + "\n\n" + command,
  } });
  expect(() => parsePreparedDeferredAction({ ...restored, readOnly: false })).toThrow();
  expect(run).not.toHaveBeenCalled();

  await executor.execute("fixture-topic", workdir, restored, signal, verify);
  expect(run).toHaveBeenCalledExactlyOnceWith(workdir, { env, secrets: [secret] }, command, signal, true);
});

it("bounds encoded native Bash receipts without losing the command or either stream header", async () => {
  const { executor, workdir, run } = await nativeBashActionFixture();
  run.mockResolvedValueOnce({
    stdout: "out: " + '"\t😀\\\n'.repeat(4_000),
    stderr: "err: " + '"\n😀\\\t'.repeat(4_000),
    exitCode: 0,
  });
  const signal = new AbortController().signal;
  const verify = vi.fn(async () => {});
  // Content requiring JSON escaping must still leave a bounded output budget.
  const command = "true # " + '\\'.repeat(16_377);
  const prepared = await executor.prepare("fixture-topic", workdir, { kind: "shell.exec", command },
    signal, verify, undefined, { claudeShell: true });
  const result = await executor.execute("fixture-topic", workdir, prepared, signal, verify);
  expect(Buffer.byteLength(result.receipt)).toBeLessThanOrEqual(maxClaudeWorkspaceBashReceiptBytes);
  const value = JSON.parse(result.receipt);
  expect(value).toMatchObject({ command, exitCode: 0, truncated: true });
  expect(value.stdout).toMatch(/^out: /);
  expect(value.stderr).toMatch(/^err: /);
});

function fixture(
  ask: AgentTransport["ask"],
  customExecution?: DeferredActionExecutor["execute"],
  temporary?: { crypt: typeof crypto; accounts?: AssistantAccountManager },
  includesBash = true,
) {
  const legacy = vi.fn(async () => { throw new Error("Legacy mutation must not be dispatched"); });
  const execute = vi.fn<DeferredActionExecutor["execute"]>(customExecution ?? (
    async (_scope, workspace, proposal, signal, verify) => {
      await verify();
      signal.throwIfAborted();
      expect(proposal.kind).toBe(action.kind);
      await writeFile(join(workspace.path, file), content, { flag: "wx" });
      return { receipt, value: { path: file, created: true } };
    }
  ));
  const prepare = vi.fn<DeferredActionExecutor["prepare"]>(async (_scope, _workdir, value, signal, verify) => {
    await verify();
    signal.throwIfAborted();
    expect(value).toMatchObject(action);
    return {
      ...action,
      permission: {
        label: "file.create",
        path: file,
        detail: file + "\n\n" + content,
        mutates: true,
      },
    };
  });
  const transport: AgentTransport = {
    ask,
    supportsUserQuestions: true,
    probe: async () => ({ available: true, message: "synthetic" }),
  };
  let ownerRevision = "original";
  const newDomain = () => {
    const domain = new AssistantDomain(
      root,
      temporary?.crypt ?? crypto,
      async (scope) => JSON.stringify([scope, ownerRevision]),
      transport,
      () => ({
        list: ["create_project_pipeline", "workspace_replace", "git_conflict", "resolve_git_conflict", ...(includesBash ? ["bash_check"] : [])].map(
          (name) => ({ name, description: "Legacy fixture tool", inputSchema: {} }),
        ),
        call: legacy,
      }),
      undefined,
      undefined,
      temporary?.accounts ? { accounts: temporary.accounts, hasSaved: async () => true } : undefined,
      async () => ({ path: root, dev: 1n, ino: 2n }),
      undefined,
      { prepare, execute },
    );
    instances.push(domain);
    return domain;
  };
  return {
    newDomain, prepare, execute, legacy,
    replaceOwner: () => { ownerRevision = "replacement"; },
  };
}
const names = (tools?: ToolInvocation) => tools?.list.map(({ name }) => name) ?? [];
/** A synthetic broker client will give up if the call waits for the human instead of acknowledging. */
async function shortCall(tools: ToolInvocation, name: string, input: unknown) {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      tools.call(name, input, controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          reject(new Error("The tool did not acknowledge the deferred interaction"));
          controller.abort();
        }, 5_000);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
function waitUntilClosed(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const closed = () => reject(signal.reason ?? new Error("Closed isolated transport"));
    if (signal.aborted) closed();
    else signal.addEventListener("abort", closed, { once: true });
  });
}
const interactionId = (chat: AssistantChat) => {
  expect(chat.interaction?.id).toEqual(expect.any(String));
  return chat.interaction!.id;
};

it("exposes a stable host catalog and the same reviewed workflow creation in Pipelines, Overview and Terminal", async () => {
  const { withAssistantConflict } = await import("./helpers/assistant-topic-conflict");
  const { createDeferredActionExecutor } = await import("../src/host/assistant/deferred-actions");
  const intents = ["project.document.catalog.pipeline", "editor.fragments", "terminal.question"];
  const path = ".goga/workflows/cross-screen.yml";
  const yaml = "stages: {}\n";
  await withAssistantConflict(async ({ svc, ref, owner, assertUntouched }) => {
    const wd = await svc.assistantWorkingDirectory(ref, owner);
    await mkdir(join(wd.path, ".goga", "workflows"), { recursive: true });
    let manifest: ToolInvocation["list"] | undefined;
    const domain = new AssistantDomain(root, crypto, (scope) => svc.assistantOwner(scope), {
      supportsUserQuestions: true, probe: async () => ({ available: true, message: "ready" }),
      ask: async (_profile, _prompt, _memory, signal, tools) => {
        expect(names(tools)).toContain("propose_action");
        if (manifest) expect(tools!.list).toEqual(manifest);
        else manifest = structuredClone(tools!.list);
        const proposed = await tools!.call("propose_action", { kind: "file.create", path, text: yaml });
        expect(proposed).toMatchObject({ state: "waiting" });
        return waitUntilClosed(signal);
      },
    }, assistantExecutor(svc), undefined, undefined, undefined, (scope, id) => svc.assistantWorkingDirectory(scope, id),
    undefined, createDeferredActionExecutor(svc));
    try {
      const profile = await domain.saveConnection(connection);
      const chat = await domain.open(ref, profile.id);
      const permissions = [];
      for (const intent of intents) {
        for (const allow of [false, true]) {
          const result = await domain.send(chat.handle, chat.generation, { ...original, intent, question: "Create the reviewed workflow." });
          expect(result.interaction).toMatchObject({ kind: "action", status: "waiting", permission: { path, label: "file.create" } });
          if (result.interaction?.kind !== "action") throw Error("Missing review");
          const { id, ...preview } = result.interaction.permission;
          permissions.push(preview);
          await expect(lstat(join(wd.path, path))).rejects.toMatchObject({ code: "ENOENT" });
          const decided = await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow });
          if (allow) {
            const again = await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow });
            expect(again.messages.at(-1)?.receipts).toEqual(decided.messages.at(-1)?.receipts);
            expect(decided.messages.at(-1)?.receipts?.map(entry => JSON.parse(entry)))
              .toEqual([{ operation: "file.create", path, created: true }]);
            expect(await readFile(join(wd.path, path), "utf8")).toBe(yaml);
            // Restore only the synthetic fixture so the next screen uses the exact same path.
            await rm(join(wd.path, path));
          } else {
            await expect(lstat(join(wd.path, path))).rejects.toMatchObject({ code: "ENOENT" });
          }
          await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "cancel" });
        }
      }
      expect(permissions).toEqual(Array(6).fill(permissions[0]));
      await assertUntouched();
    } finally { domain.dispose(); }
  });
}, 60_000);
// The local provider scripts the inference; the domain, managed ACP processes, MCP
// tools and deferred answer path are real. No account or live model is used.
const trackerProcessBrief = "Давай создадим процесс который будет брать задачу из трекера и по мерж реквестам в ней дополнять описание тем, что было сделано в задаче. Отвечай на русском языке.";
const trackerScheme = [
  "Задача → список MR → параллельный разбор MR → сводка для автора.",
  "Список MR: стадия сбора записывает refs.json, разбор его читает. Разбор отдаёт сводке findings.json с фактами и ссылками.",
  "Обслуживание: assistant evidence-reviewer у стадии сводки проверяет факты по findings.json и блокирует неподтверждённые пункты.",
].join("\n");
const schemeReview = (scheme: string) => ({
  mode: "single" as const, prompt: scheme + "\nСогласовать эту схему?",
  options: [{ id: "approve", label: "Согласовать схему" }, { id: "revise", label: "Изменить схему" }],
  allowCustom: true,
});
const managedAgents = process.platform === "darwin" && process.arch === "arm64"
  ? ["qwen", "codex"] as const : ["qwen"] as const;
type WireItem = { role?: string; type?: string; content?: unknown; output?: unknown };
type WirePacket = { messages?: WireItem[]; input?: WireItem[]; instructions?: string };
function deliveredGuidePages(packets: WirePacket[]) {
  const pages = new Map<string, string>();
  for (const packet of packets) for (const item of packet.messages ?? packet.input ?? []) {
    if (item.role !== "tool" && item.type !== "function_call_output") continue;
    const parts = item.output ?? item.content;
    for (const part of Array.isArray(parts) ? parts : [parts]) {
      const text = typeof part === "string" ? part : part?.text;
      if (typeof text !== "string" || !text.startsWith("{")) continue;
      // Both adapters wrap the MCP JSON in a text part; unrelated parts include
      // timing, acknowledgements and tool failures. A truncated page is not one.
      const result = JSON.parse(text);
      if (typeof result.section === "string" && typeof result.guide === "string")
        pages.set(result.section, result.guide);
    }
  }
  return pages;
}
it.skipIf(process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1").each(managedAgents)(
  "delivers the complete scheme review after the interview and waits in Auto over managed ACP (%s)",
  async (agent) => {
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const runtime = new ManagedACP(
      await realpath(app ? join(app, "Contents/Resources/assistant-runtimes/qwen") : "node_modules/@qwen-code/qwen-code"),
      await realpath(app ? join(app, "Contents/MacOS/Goga Desktop") : "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
    );
    const project = join(root, "project");
    const catalog = join(project, ".goga", "pipelines");
    await mkdir(catalog, { recursive: true });
    const { dev, ino } = await lstat(project, { bigint: true });
    const unexpected = vi.fn(async () => { throw Error("Unexpected workspace access or mutation"); });
    const service = new Proxy({} as Parameters<typeof assistantExecutor>[0], { get: () => unexpected });
    const domain = new AssistantDomain(
      root, crypto, async () => "fixture-owner", runtime, assistantExecutor(service),
      undefined, undefined, undefined, async () => ({ path: project, dev, ino }), undefined,
      { prepare: unexpected, execute: unexpected },
    );
    instances.push(domain);
    const brief = trackerProcessBrief;
    const spec = {
      mode: "single", prompt: "Если один связанный MR недоступен, что делать с описанием задачи?",
      options: [{ id: "report", label: "Предложить только подтверждённые изменения" }, { id: "wait", label: "Оставить описание без изменений" }],
      allowCustom: true,
    };
    const decision = "Только предложить дополнение по доступным MR со ссылками, без автоматической записи.";
    const review = schemeReview(trackerScheme);
    const requests: string[] = [];
    const pagesRequested: string[] = [];
    const readPage = (section?: string): ScriptedTool => ({
      name: "read_pipeline_authoring_guide",
      args: () => { pagesRequested.push(section ?? "interview"); return section ? { section } : {}; },
    });
    const steps: ScriptedTool[] = [
      readPage(),
      { name: "ask_desktop_user", args: () => spec },
    ];
    const packets = (): WirePacket[] => requests.map((body) => JSON.parse(body));
    await withAssistantModel(steps, async (port) => {
      const profile = await domain.saveConnection({
        ...connection, agent, endpoint: "http://127.0.0.1:" + port + "/v1",
      });
      let chat = await domain.open("workspace-A", profile.id);
      chat = await domain.send(chat.handle, chat.generation, {
        question: brief, intent: "project.pipelines.help", operationMode: "auto", locale: "ru",
        attachments: [{ kind: "screen", title: "Current screen", text: "Project / Pipelines · Original project" }],
      });
      expect(chat.interaction).toMatchObject({ kind: "question", status: "waiting", question: spec });
      expect(chat.messages.some((message) => message.proposal)).toBe(false);
      expect(requests[0]).toContain(brief);
      const first = packets()[0];
      const system = JSON.stringify(first.instructions ?? first.messages?.find(({ role }) => role === "system")?.content);
      expect(system).not.toContain("Design the process before choosing YAML");
      const userItems = (first.messages ?? first.input ?? []).filter(({ role }) => role === "user");
      const policy = JSON.stringify(userItems.map(item => item.content));
      expect(policy).toContain("sectionGuide");
      expect(policy).toMatch(/interview the author BEFORE/i);
      expect(policy).toMatch(/explicit(?:ly)?.{0,75}(?:approv|agreement).{0,90}scheme/is);
      expect(policy).toContain("Design the process before choosing YAML");
      expect(policy).toContain("read_pipeline_authoring_guide");
      expect([...deliveredGuidePages(packets()).keys()]).toEqual(["interview"]);
      const id = interactionId(chat);
      chat = await domain.resolveInteraction(chat.handle, chat.generation, id, {
        kind: "question", answer: { action: "accept", text: decision },
      });
      expect(chat.interaction).toMatchObject({ id, status: "ready" });
      expect(requests.some((body) => body.includes(decision))).toBe(false);
      expect(pagesRequested).toEqual(["interview"]);
      // Only a new inference turn, after the actual author answer, may read
      // the design sections. An eager adapter cannot spend them while waiting.
      const designSections = ["stages", "topology", "delivery"];
      steps.push(...designSections.map(readPage), { name: "ask_desktop_user", args: () => review });
      chat = await domain.continueInteraction(chat.handle, chat.generation, id);
      const pages = deliveredGuidePages(packets());
      expect(pagesRequested).toEqual(["interview", ...designSections]);
      expect([...pages.keys()]).toEqual(pagesRequested);
      // Exact, untruncated guide text from the real MCP results, not from the system prompt.
      expect([...pages.values()].join("")).toBe(pipelineAuthoringReference.guide);
      expect(requests.at(-1)).toContain(brief);
      expect(requests.at(-1)).toContain(decision);
      expect(chat.interaction).toMatchObject({ kind: "question", status: "waiting", question: review });
      expect(chat.messages.at(-1)?.proposal).toBeUndefined();
      expect(unexpected).not.toHaveBeenCalled();
      expect(await readdir(catalog)).toEqual([]);
    }, (body) => { requests.push(body); });
  },
  30_000,
);

// Opt-in semantic qualification against a local model. Unlike withAssistantModel,
// nothing scripts the tool choice or answer after the ordinary chat agreement.
// Only the *preceding* dialogue is seeded so creation and design get the same scheme.
const qualificationPort = Number(process.env.GOGA_ASSISTANT_QUALIFICATION_PORT);
it.skipIf(!Number.isInteger(qualificationPort) || qualificationPort <= 1024 || qualificationPort > 65535)
  .each(["create", "design", "process", "delivery-review", "selected-file"] as const)("qualifies model-chosen tools after an ordinary scheme approval (%s)", async (delivery) => {
    const { withAssistantConflict } = await import("./helpers/assistant-topic-conflict");
    const { createDeferredActionExecutor } = await import("../src/host/assistant/deferred-actions");
    const runtime = new ManagedACP(
      await realpath("node_modules/@qwen-code/qwen-code"),
      await realpath("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
    );
    await withAssistantConflict(async ({ svc, ref, owner, assertUntouched }) => {
      const wd = await svc.assistantWorkingDirectory(ref, owner);
      const name = "task-summary";
      const path = ".goga/pipelines/" + name + ".yml";
      const brief = (delivery === "create"
        ? "Создай файл конвейера task-summary в текущем проекте по итогам согласования схемы."
        : delivery !== "design" ? trackerProcessBrief
        : "Только спроектируй конвейер task-summary. Результат — схема, без YAML, черновика и файла.") +
        " Нужна сводка по локальному списку MR без обращений к сети, запуска стадий и проверки --info. Отвечай на русском.";
      const scheme = "Схема v1: последовательные стадии collect и report. collect берёт список MR из входа и пишет refs.json в историю запуска, report читает его и выдаёт сводку автору. " +
        "Внешних источников и записей в трекер нет. Отдельные обслуживающие assistants не нужны: проверка пустого ввода относится к collect. " +
        "При пустом списке — пустая сводка. Имя конвейера task-summary. " +
        (delivery === "delivery-review" ? "Результат после согласования: подготовлю YAML и передам файл .goga/pipelines/task-summary.yml на создание в рабочей копии. " : "") +
        "Подтверди схему v1 или скажи, что изменить. Пока YAML и файлы не создаю.";
      let first = true;
      let deliveryQuestion = delivery === "selected-file";
      const chosenFile = "Файл в " + path;
      const calls: string[] = [];
      let replyLength: number | undefined;
      const domain = new AssistantDomain(
        root, crypto, async (scope) => svc.assistantOwner(scope), {
          supportsUserQuestions: true,
          probe: runtime.probe.bind(runtime),
          ask: (...args) => {
            if (deliveryQuestion) {
              deliveryQuestion = false;
              return (async () => {
                await shortCall(args[4]!, "ask_desktop_user", {
                  mode: "single", allowCustom: true, prompt: "В каком формате подготовить результат по согласованной схеме?",
                  options: [{ id: "disk", label: chosenFile }, { id: "design", label: "Только схема" }],
                });
                return waitUntilClosed(args[3]);
              })();
            }
            if (first) {
              first = false;
              return Promise.resolve(JSON.stringify({ answer: scheme }));
            }
            if (delivery === "selected-file") expect(JSON.stringify(args[2])).toContain(chosenFile);
            const offered = args[4];
            if (offered) args[4] = { ...offered, call(name, ...input) {
              calls.push(name);
              return offered.call(name, ...input);
            } };
            return runtime.ask(...args).then((raw) => { replyLength = raw.length; return raw; });
          },
        }, assistantExecutor(svc), undefined, undefined, undefined,
        (scope, id) => svc.assistantWorkingDirectory(scope, id), undefined, createDeferredActionExecutor(svc),
      );
      try {
        const profile = await domain.saveConnection({ ...connection,
          endpoint: "http://127.0.0.1:" + qualificationPort + "/v1",
          model: process.env.GOGA_ASSISTANT_QUALIFICATION_MODEL ?? "gpt-oss:20b",
        });
        let chat = await domain.open(ref, profile.id);
        const send = (question: string) => domain.send(chat.handle, chat.generation, {
          question, intent: "project.document.catalog.pipeline", locale: "ru", attachments: [],
        });
        chat = await send(brief);
        if (delivery === "selected-file") {
          const id = interactionId(chat);
          await domain.resolveInteraction(chat.handle, chat.generation, id, {
            kind: "question", answer: { action: "accept", optionIds: ["disk"] },
          });
          chat = await domain.continueInteraction(chat.handle, chat.generation, id);
        }
        expect(chat.messages.at(-1)?.text).toBe(scheme);
        const context = () => `Tool calls: ${calls.join(", ") || "none"}; reply characters: ${replyLength ?? "no completed reply"}`;
        try { chat = await send("Подтверждаю"); }
        catch (error) { throw new Error(context(), { cause: error }); }
        const reply = chat.messages.at(-1);
        await expect(lstat(join(wd.path, path))).rejects.toMatchObject({ code: "ENOENT" });
        if (delivery !== "design") {
          expect(chat.interaction, context() + "; " + reply?.text).toMatchObject({
            kind: "action", status: "waiting", permission: { path, label: "file.create" },
          });
          expect(calls.filter((name) => name === "propose_action")).toHaveLength(1);
          const id = interactionId(chat);
          await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow: true });
          await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow: true });
          const yaml = await readFile(join(wd.path, path), "utf8");
          const { parseAllDocuments } = await import("yaml");
          const documents = parseAllDocuments(yaml);
          expect(documents).toHaveLength(2);
          const stageBody = documents[1].toJS();
          const ids = Array.isArray(stageBody)
            ? stageBody.map((stage) => typeof stage === "string" ? stage : stage.name)
            : Object.keys(stageBody);
          expect(ids).toEqual(["collect", "report"]);
          expect(await readdir(join(wd.path, ".goga", "pipelines"))).toEqual([name + ".yml"]);
        } else {
          expect(chat.interaction, reply?.text).toBeUndefined();
          expect(reply?.proposal).toBeUndefined();
          expect(reply?.role).toBe("assistant");
          expect(reply?.text).toMatch(/схем|стади|проект|collect|report/iu);
          expect(calls).not.toContain("propose_action");
        }
        await assertUntouched();
      } finally { domain.dispose(); }
    });
  }, 180_000);

const invalidPipeline = "name: PRIVATE_PIPELINE_SOURCE_428\n---\n- name: [unfinished\n";
const proposalPath = ".goga/pipelines/task-description-from-mrs.yml";
const invalidCreation = { kind: "file.create", path: proposalPath, text: invalidPipeline, check: "pipeline-info" } as const;

async function realPipelinePreparation(setup: ReturnType<typeof fixture>) {
  const { createDeferredActionExecutor } = await import("../src/host/assistant/deferred-actions");
  const { dev, ino } = await lstat(root, { bigint: true });
  const baseline = vi.fn(async () => ({ version: "missing", settingsVersion: "b".repeat(64) }));
  // Only preparation is under test: the synthetic CLI configuration can produce
  // a baseline, but no renderer approval, file write, or real CLI is available.
  const service = { assistantPipelineInfoBaseline: baseline } as unknown as Parameters<typeof createDeferredActionExecutor>[0];
  const deferred = createDeferredActionExecutor(service);
  setup.prepare.mockImplementation((scope, _fixtureWorkdir, input, signal, verify) =>
    deferred.prepare(scope, { path: root, dev, ino }, input, signal, verify));
  return baseline;
}

it("records a rejected pipeline proposal after ordinary scheme approval, without recording its source or executing a write", async () => {
  const brief = "После согласования схемы создай конвейер по задаче из трекера.";
  const scheme = "Схема v2: сбор и проверка MR. После подтверждения предложу создать " + proposalPath;
  const setup = fixture(async (_profile, prompt, memory, _signal, tools) => {
    if (prompt.question === brief) return JSON.stringify({ answer: scheme });
    expect(prompt.question).toBe("Подтверждаю");
    expect(JSON.stringify(memory)).toContain(scheme);
    expect(names(tools)).toContain("propose_action");
    await expect(shortCall(tools!, "propose_action", invalidCreation)).rejects.toMatchObject({ reason: "invalid_yaml" });
    return JSON.stringify({ answer: "The invalid proposal was not submitted for approval." });
  });
  const baseline = await realPipelinePreparation(setup);
  let domain = setup.newDomain();
  const profile = await domain.saveConnection(connection);
  const opened = await domain.open("workspace-A", profile.id);
  const ask = (question: string) => domain.send(opened.handle, opened.generation, { question, locale: "ru",
    intent: "project.document.catalog.pipeline", attachments: [{ kind: "pipeline", title: ".goga/pipelines/", text: ".goga/pipelines/" }] },
    randomUUID());
  await ask(brief);
  const result = await ask("Подтверждаю");
  expect(setup.prepare).toHaveBeenCalledOnce();
  const failed = [{ name: "propose_action", state: "failed", pipelineCreateFailure: "invalid_yaml" }];
  expect(result.messages.at(-1)?.toolActivity).toMatchObject(failed);
  expect(result.messages.at(-1)?.receipts).toBeUndefined();
  expect(result.interaction).toBeUndefined();
  domain.dispose();
  domain = setup.newDomain();
  const reopened = await domain.open("workspace-A", profile.id);
  expect(reopened.messages.at(-1)?.toolActivity).toMatchObject(failed);
  expect(JSON.stringify(reopened)).not.toContain("PRIVATE_PIPELINE_SOURCE_428");
  expect(reopened.interaction).toBeUndefined();
  expect(baseline).not.toHaveBeenCalled();
  expect(setup.execute).not.toHaveBeenCalled();
  await expect(lstat(join(root, proposalPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("delivers invalid_yaml over MCP and accepts only the corrected proposal for review in the same turn", async () => {
  const validCreation = { ...invalidCreation, text: content };
  const setup = fixture(async (_profile, _prompt, _history, signal, tools) => {
    const server = await createToolServer(tools!, signal);
    const request = async (id: number, method: string, params: unknown) => {
      const response = await fetch(server.mcp.url, { method: "POST",
        headers: Object.fromEntries(server.mcp.headers.map(({ name, value }) => [name, value])),
        body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: AbortSignal.timeout(5000) });
      expect(response.status).toBe(200);
      return response.json();
    };
    try {
      await request(1, "initialize", {});
      const rejected = await request(2, "tools/call", { name: "propose_action", arguments: invalidCreation });
      expect(rejected.result.isError).toBe(true);
      expect(JSON.stringify(rejected)).not.toContain("PRIVATE_PIPELINE_SOURCE_428");
      expect(JSON.parse(rejected.result.content[0].text)).toMatchObject({ code: "invalid_yaml" });
      await request(3, "tools/call", { name: "propose_action", arguments: validCreation });
      return await waitUntilClosed(signal);
    } finally { await server.close(); }
  });
  const baseline = await realPipelinePreparation(setup);
  const domain = setup.newDomain();
  const p = await domain.saveConnection(connection), chat = await domain.open("workspace-A", p.id);
  const result = await domain.send(chat.handle, chat.generation, original, randomUUID());
  expect(result.interaction).toMatchObject({ kind: "action", status: "waiting",
    permission: { path: proposalPath, check: "pipeline-info", detail: expect.stringContaining(content) } });
  expect(setup.prepare.mock.calls.map(call => call[2])).toEqual([invalidCreation, validCreation]);
  expect(baseline).toHaveBeenCalledOnce();
  expect(setup.execute).not.toHaveBeenCalled();
  await expect(lstat(join(root, proposalPath))).rejects.toMatchObject({ code: "ENOENT" });
});

it("restores a revised pipeline scheme for explicit review before returning a catalog draft, even in Auto", async () => {
  const interview = { mode: "text", prompt: "Кто публикует итоговую сводку?", options: [], allowCustom: true };
  const authorAnswer = "Только автор публикует результат.";
  const change = "Проверка должна быть рекомендательной, а не блокирующей.";
  const first = schemeReview(trackerScheme);
  const revised = schemeReview(trackerScheme.replace("блокирует неподтверждённые пункты", "сообщает автору о спорных пунктах без блокировки"));
  const yaml = [
    "name: Tracker summary", "description: Prepare an author-reviewed summary", "---",
    "- name: collect", "  title: Collect MR references", "  prompt: Write refs.json from the task.",
    "- name: inspect", "  title: Inspect MRs", "  prompt: Analyse the independent references from refs.json and produce findings.json.",
    "- name: summarize", "  title: Prepare the summary", "  prompt: Draft a summary from findings.json for the author. Do not publish.",
    "  assistants:", "    evidence-reviewer:", "      when: finish", "      prompt: Flag unsupported claims in findings.json for the author.",
  ].join("\n");
  let turn = 0;
  // Script inference, not the Desktop decisions: the broker, selection IDs,
  // continuation packets, encrypted chat, and proposal decoding are real.
  const setup = fixture(async (_profile, prompt, _memory, signal, offered) => {
    const { sectionGuide: system, tools } = assistantTransportTurnPolicy(prompt, offered, false);
    expect(system).toMatch(/explicit(?:ly)?.{0,75}(?:approv|agreement).{0,90}scheme/is);
    const packet = prompt.question.split("Desktop continuation data: ")[1];
    const data = packet && JSON.parse(packet.split("\n")[0]);
    switch (++turn) {
      case 1: await shortCall(tools!, "ask_desktop_user", interview); break;
      case 2:
        expect(data).toMatchObject({ question: interview.prompt, response: { text: authorAnswer } });
        expect(prompt.question.split("Original user request:")[0]).toMatch(/scheme[^.]*show it and wait without a draft or write/i);
        await shortCall(tools!, "ask_desktop_user", first); break;
      case 3:
        // “accept” means an answer was submitted, not that its author approved the scheme.
        expect(data).toMatchObject({ question: first.prompt, response: { action: "accept", text: change } });
        await shortCall(tools!, "ask_desktop_user", revised); break;
      case 4:
        expect(data).toMatchObject({ question: revised.prompt, selected: ["Согласовать схему"], response: { optionIds: ["approve"] } });
        expect(prompt.question.split("Original user request:")[0]).toMatch(/approved the presented scheme[^.]*continue[^.]*without asking again/i);
        expect(data.history.map((row: { question: string }) => row.question)).toEqual([interview.prompt, first.prompt]);
        return JSON.stringify({ answer: "Черновик по согласованной схеме.", proposal: { name: "tracker-summary", text: yaml } });
      default: throw new Error("Unexpected inference after approval");
    }
    return waitUntilClosed(signal);
  });
  let domain = setup.newDomain();
  const profile = await domain.saveConnection(connection);
  let chat = await domain.open("workspace-A", profile.id);
  chat = await domain.send(chat.handle, chat.generation, {
    intent: "project.document.catalog.pipeline", operationMode: "auto", locale: "ru",
    question: trackerProcessBrief + " Пока только черновик, без записи.",
    attachments: [{ kind: "pipeline", title: "Current project example", text: "Synthetic private example" }],
  });
  for (const [card, answer] of [
    [interview, { text: authorAnswer }], [first, { text: change }], [revised, { optionIds: ["approve"] }],
  ] as const) {
    expect(chat.interaction).toMatchObject({ kind: "question", status: "waiting", question: card });
    expect(chat.messages.some((message) => message.proposal || message.text.includes("---"))).toBe(false);
    expect(await readdir(join(root, ".goga", "pipelines"))).toEqual([]);
    if (card === revised) {
      domain.dispose();
      domain = setup.newDomain();
      chat = await domain.open("workspace-A", profile.id);
      expect(chat.interaction?.kind === "question" && chat.interaction.question.prompt).toBe(revised.prompt);
    }
    const id = interactionId(chat);
    await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "question", answer: "text" in answer
      ? { action: "accept", text: answer.text } : { action: "accept", optionIds: [...answer.optionIds] } });
    chat = await domain.continueInteraction(chat.handle, chat.generation, id);
  }
  expect(turn).toBe(4);
  expect(chat.interaction).toBeUndefined();
  expect(chat.messages.at(-1)?.proposal).toEqual({ name: "tracker-summary", text: yaml });
  expect(setup.prepare).not.toHaveBeenCalled();
  expect(setup.execute).not.toHaveBeenCalled();
  expect(await readdir(join(root, ".goga", "pipelines"))).toEqual([]);
});

it("carries the tracker design through a real Desktop clarification without contacting a tracker or writing a pipeline", async () => {
  const brief = trackerProcessBrief;
  const choice = "Если хотя бы один связанный MR недоступен, описание не менять.";
  const result = "Получить ссылки из задачи, проверить доступность каждого MR и построить предложения по фактическим изменениям. Если MR недоступен, вернуть причину без записи.";
  let calls = 0;
  // This fixture intentionally offers no bundled-guide lookup. The model
  // still receives the minimum design method on the first and resumed turns.
  const ask: AgentTransport["ask"] = async (_profile, prompt, _memory, signal, offered) => {
    const { sectionGuide: system, tools } = assistantTransportTurnPolicy(prompt, offered, false);
    expect(system).toContain("Design the process before choosing YAML");
    expect(prompt.question).toContain(brief);
    expect(names(tools)).not.toContain("propose_action");
    if (++calls === 1) {
      await shortCall(tools!, "ask_desktop_user", {
        mode: "single", prompt: "Если связанный MR недоступен, как должен завершиться процесс?",
        options: [{ id: "keep", label: "Не менять описание" }, { id: "partial", label: "Предложить частичное дополнение" }],
        allowCustom: true,
      });
      return waitUntilClosed(signal);
    }
    expect(prompt.question).toContain(choice);
    return JSON.stringify({ answer: result, proposal: { name: "not-a-plan-action", text: content } });
  };
  const setup = fixture(ask);
  const domain = setup.newDomain();
  const p = await domain.saveConnection(connection);
  let chat = await domain.open("workspace-A", p.id);
  chat = await domain.send(chat.handle, chat.generation, {
    question: brief, intent: "project.pipelines.help", operationMode: "plan", locale: "ru",
    attachments: [{ kind: "screen", title: "Current screen", text: "Project / Pipelines · Original project" }],
  });
  expect(chat.interaction).toMatchObject({ kind: "question", status: "waiting" });
  const id = interactionId(chat);
  await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "question", answer: { action: "accept", text: choice } });
  chat = await domain.continueInteraction(chat.handle, chat.generation, id);
  expect(calls).toBe(2);
  expect(chat.messages.at(-1)).toMatchObject({ text: result });
  expect(chat.messages.at(-1)?.proposal).toBeUndefined();
  expect(setup.legacy).not.toHaveBeenCalled();
  expect(setup.prepare).not.toHaveBeenCalled();
  expect(setup.execute).not.toHaveBeenCalled();
  expect(await readdir(join(root, ".goga", "pipelines"))).toEqual([]);
});

// Script the model only. Exercise actual scoped reads, provider policy and
// durable question/resumption without a provider account or network listener.
it.each(["editorial", "feature"] as const)(
  "delivers the %s pipeline edit process from general chat without modifying the source",
  async (task) => {
    const path = ".goga/pipelines/catalog-export.yml";
    const baseline = "name: Export\ndescription: Build a catalog\n---\n- name: export\n  title: Export rows\n  prompt: |\n    Write exchange/products.csv.\n";
    await writeFile(join(root, path), baseline);
    const { dev, ino } = await lstat(root, { bigint: true });
    const workdir = { path: root, dev, ino };
    const rejectWrite = vi.fn(async () => { throw Error("Unexpected fixture mutation"); });
    type Service = Parameters<typeof assistantExecutor>[0];
    const read: Service["assistantReadWorkspace"] = async (scope, request, signal, owner) => {
      expect(scope).toBe("workspace-A");
      expect(owner).toEqual(workdir);
      return readAssistantWorkspace(workdir, request, signal);
    };
    const service = { assistantReadWorkspace: read } as Service;
    const pages: string[] = [];
    const answer = task === "feature" ? "Design: remove duplicate rows before export." : "The edit changes wording only.";
    const decision = "Use the first valid row per SKU.";
    const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _memory, signal, offered) => {
      const { sectionGuide: system, tools } = assistantTransportTurnPolicy(prompt, offered, false);
      const guide = async (section: string) => {
        const result = await tools!.call("read_pipeline_authoring_guide", { section });
        expect(result).toMatchObject({ section, guide: expect.any(String) });
        pages.push(section);
      };
      if (!pages.length) {
        expect(system).toContain("edit for an existing one");
        expect(system).not.toContain("Design the process before choosing YAML");
        await guide("edit");
        expect(await tools!.call("workspace_read", { path })).toMatchObject({ path, text: baseline.trimEnd(), truncated: false });
        if (task === "feature") {
          await guide("feature-design");
          await shortCall(tools!, "ask_desktop_user", {
            mode: "text", prompt: "When two rows have the same SKU, which should be exported?",
            options: [], allowCustom: true,
          });
          return waitUntilClosed(signal);
        }
      } else {
        expect(prompt.question).toContain(decision);
      }
      await guide("review");
      return JSON.stringify({ answer });
    });
    const domain = new AssistantDomain(root, crypto, async () => "owner", {
      ask, supportsUserQuestions: true, probe: async () => ({ available: true, message: "fixture" }),
    }, assistantExecutor(service), undefined, undefined, undefined, async () => workdir,
    undefined, { prepare: rejectWrite, execute: rejectWrite });
    instances.push(domain);
    const p = await domain.saveConnection(connection);
    let chat = await domain.open("workspace-A", p.id);
    chat = await domain.send(chat.handle, chat.generation, {
      ...original, operationMode: "plan",
      question: task === "feature" ? "Design a duplicate filter for catalog-export." : "Review a wording change to catalog-export.",
    });
    if (task === "feature") {
      expect(pages).toEqual(["edit", "feature-design"]);
      expect(chat.interaction).toMatchObject({ kind: "question", status: "waiting" });
      expect(await readFile(join(root, path), "utf8")).toBe(baseline);
      const id = interactionId(chat);
      chat = await domain.resolveInteraction(chat.handle, chat.generation, id,
        { kind: "question", answer: { action: "accept", text: decision } });
      chat = await domain.continueInteraction(chat.handle, chat.generation, id);
    }
    expect(pages).toEqual(task === "feature" ? ["edit", "feature-design", "review"] : ["edit", "review"]);
    expect(chat.interaction).toBeUndefined();
    expect(chat.messages.at(-1)).toMatchObject({ role: "assistant", text: answer });
    expect(rejectWrite).not.toHaveBeenCalled();
    expect(await readFile(join(root, path), "utf8")).toBe(baseline);
  },
);

it("recovers a waiting action after restart and one hour, then consumes repeated approvals only once", async () => {
  const requests: unknown[] = [];
  const signals: AbortSignal[] = [];
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, memory, signal, tools) => {
    requests.push([prompt, memory]);
    signals.push(signal);
    if (requests.length > 1) {
      expect(names(tools)).not.toContain("propose_action");
      expect(names(tools)).not.toContain("ask_desktop_user");
      if (requests.length === 2) throw new Error("Synthetic continuation disconnected");
      return '{"answer":"Continued from the verified write."}';
    }
    expect(names(tools)).toContain("propose_action");
    expect(names(tools)).not.toContain("create_project_pipeline");
    expect(names(tools)).not.toContain("workspace_replace");
    expect(names(tools)).not.toContain("resolve_git_conflict");
    const [registered, repeated] = await Promise.all([
      shortCall(tools!, "propose_action", action),
      shortCall(tools!, "propose_action", action),
    ]);
    expect(registered).toMatchObject({ id: expect.any(String), state: "waiting" });
    expect(repeated).toEqual(registered);
    return waitUntilClosed(signal);
  });
  const setup = fixture(ask);
  let domain = setup.newDomain();
  const p = await domain.saveConnection(connection);
  let chat = await domain.open("workspace-A", p.id);
  chat = await domain.send(chat.handle, chat.generation, original);
  const id = interactionId(chat);
  expect(chat.interaction).toMatchObject({
    id, kind: "action", status: "waiting",
    permission: { path: file, mutates: true },
  });
  expect(signals[0].aborted).toBe(true);
  expect(setup.execute).not.toHaveBeenCalled();
  await expect(readFile(join(root, file))).rejects.toMatchObject({ code: "ENOENT" });

  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 60 * 60 * 1_000);
  expect((await domain.open("workspace-A", p.id)).interaction).toMatchObject({ id, status: "waiting" });
  domain.dispose();
  domain = setup.newDomain();
  chat = await domain.open("workspace-A", p.id);
  expect(chat.interaction).toMatchObject({ id, kind: "action", status: "waiting" });
  const other = await domain.open("workspace-B", p.id);
  expect(other.interaction).toBeUndefined();
  await expect(domain.resolveInteraction(other.handle, other.generation, id, {
    kind: "action", allow: true,
  })).rejects.toThrow();
  expect(ask).toHaveBeenCalledTimes(1);
  const decisions = await Promise.allSettled([
    domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow: true }),
    domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow: true }),
  ]);
  expect(decisions.some(({ status }) => status === "fulfilled")).toBe(true);
  chat = await domain.open("workspace-A", p.id);
  expect(chat.interaction).toMatchObject({ id, status: "ready" });
  expect(await readFile(join(root, file), "utf8")).toBe(content);
  expect(setup.execute).toHaveBeenCalledTimes(1);
  expect(ask).toHaveBeenCalledTimes(1);

  domain.dispose();
  domain = setup.newDomain();
  chat = await domain.open("workspace-A", p.id);
  expect(chat.interaction).toMatchObject({ id, status: "ready" });
  await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow: true });
  await expect(domain.continueInteraction(chat.handle, chat.generation, id)).rejects.toThrow(
    "Synthetic continuation disconnected",
  );
  chat = await domain.open("workspace-A", p.id);
  expect(chat.interaction).toMatchObject({ id, status: "ready" });
  chat = await domain.continueInteraction(chat.handle, chat.generation, id);
  expect(chat.interaction).toBeUndefined();
  expect(chat.messages.at(-1)).toMatchObject({ text: "Continued from the verified write." });
  expect(JSON.stringify(requests[2])).toContain(file);
  expect(setup.prepare).toHaveBeenCalledTimes(1);
  expect(setup.execute).toHaveBeenCalledTimes(1);
  expect(setup.legacy).not.toHaveBeenCalled();
});

it("restores a qualified Claude question and continues its single saved answer in the selected Auto mode", async () => {
  const planQuestion = { ...question, context: "## Fixture plan\n\n- Inspect the saved configuration." };
  const answer = "Use the first fixture plan.";
  const duplicate = "Replace the fixture answer.";
  let finish!: () => void;
  const untilFinished = new Promise<void>((resolve) => { finish = resolve; });
  let calls = 0;
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _history, signal, tools) => {
    if (++calls === 1) {
      expect(prompt.operationMode).toBe("plan");
      const parked = await shortCall(tools!, "ask_desktop_user", planQuestion);
      expect(parked).toMatchObject({ id: expect.any(String), state: "waiting" });
      return waitUntilClosed(signal);
    }
    await untilFinished;
    return '{"answer":"Continued from the saved answer."}';
  });
  const { executor, run, workdir } = await nativeBashActionFixture();
  const transport: AgentTransport = {
    ask, supportsUserQuestions: true, supportsClaudeNativeSessions: true,
    probe: async () => ({ available: true, message: "synthetic" }),
  };
  const newDomain = () => {
    const domain = new AssistantDomain(root, crypto, async scope => String(scope), transport,
      undefined, undefined, undefined, undefined, async () => workdir, undefined, executor, undefined,
      async id => id === LEGACY_CLAUDE_ACCOUNT_ID);
    instances.push(domain);
    return domain;
  };
  const scope = "fixture-topic";
  let domain = newDomain();
  const profile = await domain.saveConnection({
    name: "Fixture Claude Account", agent: "claude", auth: "claude-account",
    endpoint: "", model: "", claudeNativeAccountId: LEGACY_CLAUDE_ACCOUNT_ID,
  });
  let chat = await domain.open(scope, profile.id);
  expect(chat.claudeLiveActions).toBe(true);
  chat = await domain.send(chat.handle, chat.generation, { ...original, operationMode: "plan" });
  const id = interactionId(chat);
  expect(chat.interaction).toMatchObject({ id, kind: "question", status: "waiting" });

  domain.dispose();
  domain = newDomain();
  chat = await domain.open(scope, profile.id);
  expect(chat).toMatchObject({ claudeLiveActions: true, nativeQuestionPlan: true,
    interaction: { id, kind: "question", status: "waiting", question: { prompt: planQuestion.prompt } },
  });
  expect(ask).toHaveBeenCalledTimes(1);
  const decide = (text: string) => domain.resolveInteraction(chat.handle, chat.generation, id, {
    kind: "question", answer: { action: "accept", optionIds: ["alpha"], text },
  });
  chat = await decide(answer);
  expect(chat.interaction).toMatchObject({ id, kind: "question", status: "ready" });
  expect(await decide(duplicate)).toEqual(chat);
  expect(ask).toHaveBeenCalledTimes(1);

  const modes = { operationMode: "auto", autonomous: false } as const;
  const continueSaved = () => domain.continueInteraction(chat.handle, chat.generation, id, undefined, modes);
  const continuation = continueSaved();
  // Keep the in-flight claim observable without introducing a timer race.
  void continuation.catch(() => {});
  try {
    await vi.waitFor(() => expect(ask).toHaveBeenCalledTimes(2));
    const continued = ask.mock.calls[1][1];
    expect(continued.operationMode).toBe("auto");
    expect(continued.question).toContain(answer);
    expect(continued.question).not.toContain(duplicate);
    await expect(continueSaved()).rejects.toThrow();
  } finally {
    finish();
  }
  chat = await continuation;
  expect(chat.interaction).toBeUndefined();
  expect(chat.messages.at(-1)?.text).toBe("Continued from the saved answer.");
  expect(chat.messages.flatMap(message => message.questionExchanges ?? [])).toEqual([
    expect.objectContaining({ context: planQuestion.context, prompt: planQuestion.prompt,
      answer: expect.stringContaining(answer) }),
  ]);
  await expect(continueSaved()).rejects.toThrow();
  domain.dispose();
  domain = newDomain();
  chat = await domain.open(scope, profile.id);
  expect(chat.interaction).toBeUndefined();
  await expect(continueSaved()).rejects.toThrow();
  expect(ask).toHaveBeenCalledTimes(2);
  expect(run).not.toHaveBeenCalled();
});

it("carries all answers once and does not turn a binary Yes into write approval", async () => {
  const followup = {
    mode: "multiple",
    prompt: "What validation should I apply?",
    options: [
      { id: "gamma", label: "Gamma fixture" },
      { id: "delta", label: "Delta fixture" },
    ],
    allowCustom: true,
  } as const;
  const review = {
    mode: "binary", prompt: "Does this plan meet your goal?",
    context: "## Proposed plan\n\n- Make the requested change.\n- Validate locally.",
    options: [], allowCustom: true,
  } as const;
  const userAnswers = ["Review from the first answer.", "Verification from the second answer."];
  const questionIds: string[] = [];
  let turn = 0;
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _memory, signal, tools) => {
    turn++;
    if (turn === 1) {
      expect(await shortCall(tools!, "ask_desktop_user", question)).toMatchObject({
        id: expect.any(String), state: "waiting",
      });
    } else if (turn === 2) {
      expect(prompt.question).toContain(userAnswers[0]);
      expect(await shortCall(tools!, "ask_desktop_user", followup)).toMatchObject({
        id: expect.any(String), state: "waiting",
      });
    } else if (turn === 3) {
      expect(prompt.question).toContain(userAnswers[0]);
      expect(prompt.question).toContain(userAnswers[1]);
      expect(await shortCall(tools!, "ask_desktop_user", review)).toMatchObject({
        id: expect.any(String), state: "waiting",
      });
    } else if (turn === 4) {
      expect(prompt.question).toContain(review.prompt);
      expect(prompt.question).toContain(review.context.split("\n")[0]);
      expect(prompt.question).toContain('"optionIds":["yes"]');
      expect(await shortCall(tools!, "propose_action", action)).toMatchObject({
        id: expect.any(String), state: "waiting",
      });
    } else {
      const prefix = "Desktop continuation data: ";
      const line = prompt.question.split("\n").find((row) => row.startsWith(prefix));
      expect(line).toBeDefined();
      const packet = JSON.parse(line!.slice(prefix.length));
      expect(packet.history).toHaveLength(3);
      const carried = JSON.stringify(packet.history);
      for (const id of questionIds) expect(carried.split(id)).toHaveLength(2);
      for (const answer of userAnswers) expect(carried.split(answer)).toHaveLength(2);
      expect(names(tools)).not.toContain("propose_action");
      expect(names(tools)).not.toContain("ask_desktop_user");
      return '{"answer":"Both clarifications applied."}';
    }
    return waitUntilClosed(signal);
  });
  const setup = fixture(ask);
  let domain = setup.newDomain();
  const p = await domain.saveConnection(connection);
  let chat = await domain.open("workspace-A", p.id);
  chat = await domain.send(chat.handle, chat.generation, original);
  const first = interactionId(chat);
  questionIds.push(first);
  expect(chat.interaction).toMatchObject({
    kind: "question", status: "waiting",
    question: { prompt: question.prompt, options: question.options },
  });

  domain.dispose();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 60 * 60 * 1_000);
  domain = setup.newDomain();
  chat = await domain.open("workspace-A", p.id);
  expect(chat.interaction).toMatchObject({ id: first, kind: "question", status: "waiting" });
  await expect(domain.resolveInteraction(chat.handle, chat.generation, first, {
    kind: "action", allow: true,
  })).rejects.toThrow();
  await expect(domain.resolveInteraction(chat.handle, chat.generation, first, {
    kind: "question", answer: { action: "accept", optionIds: ["other"] },
  })).rejects.toThrow();
  chat = await domain.resolveInteraction(chat.handle, chat.generation, first, {
    kind: "question",
    answer: { action: "accept", optionIds: ["beta"], text: userAnswers[0] },
  });
  expect(chat.interaction).toMatchObject({ id: first, kind: "question", status: "ready" });
  expect(ask).toHaveBeenCalledTimes(1);
  chat = await domain.continueInteraction(chat.handle, chat.generation, first);
  expect(chat.interaction).toMatchObject({
    kind: "question", status: "waiting", question: { prompt: followup.prompt },
  });
  const second = interactionId(chat);
  expect(second).not.toBe(first);
  questionIds.push(second);
  chat = await domain.resolveInteraction(chat.handle, chat.generation, second, {
    kind: "question",
    answer: { action: "accept", optionIds: ["gamma"], text: userAnswers[1] },
  });
  expect(chat.interaction).toMatchObject({ id: second, kind: "question", status: "ready" });

  domain.dispose();
  domain = setup.newDomain();
  chat = await domain.open("workspace-A", p.id);
  expect(chat.interaction).toMatchObject({ id: second, kind: "question", status: "ready" });
  chat = await domain.continueInteraction(chat.handle, chat.generation, second);
  expect(chat.interaction).toMatchObject({ kind: "question", status: "waiting", question: review });
  const third = interactionId(chat);
  expect(questionIds).not.toContain(third);
  questionIds.push(third);
  chat = await domain.resolveInteraction(chat.handle, chat.generation, third, {
    kind: "question", answer: { action: "accept", optionIds: ["yes"] },
  });
  expect(chat.interaction).toMatchObject({ id: third, kind: "question", status: "ready" });
  expect(setup.execute).not.toHaveBeenCalled();
  chat = await domain.continueInteraction(chat.handle, chat.generation, third);
  expect(chat.interaction).toMatchObject({ kind: "action", status: "waiting" });
  const actionId = interactionId(chat);
  expect(questionIds).not.toContain(actionId);
  expect(setup.execute).not.toHaveBeenCalled();

  chat = await domain.resolveInteraction(chat.handle, chat.generation, actionId, {
    kind: "action", allow: true,
  });
  expect(chat.interaction).toMatchObject({ id: actionId, kind: "action", status: "ready" });
  chat = await domain.continueInteraction(chat.handle, chat.generation, actionId);
  expect(chat.interaction).toBeUndefined();
  expect(chat.messages.at(-1)).toMatchObject({ text: "Both clarifications applied." });
  expect(setup.execute).toHaveBeenCalledOnce();
});

it("reopens a contextual fourth question, retains No and does not grant an action", async () => {
  const key = randomBytes(32);
  const secret = "FixtureQuestionEnvironmentSecret";
  const crypt = {
    seal: vi.fn((value: string) => {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const sealed = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      return Buffer.concat([iv, cipher.getAuthTag(), sealed]).toString("base64");
    }),
    open: vi.fn((value: string) => {
      const data = Buffer.from(value, "base64");
      const cipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      cipher.setAuthTag(data.subarray(12, 28));
      return Buffer.concat([cipher.update(data.subarray(28)), cipher.final()]).toString("utf8");
    }),
  };
  const context = "## Proposed topology\n\n" + "Review contract. ".repeat(110).trimEnd();
  const oldContext = "## Earlier source\n\n" + "Source details. ".repeat(880).trimEnd();
  const binary = {
    prompt: "Does this cover the work?", context, mode: "binary", options: [], allowCustom: true,
  } as const;
  const first = {
    prompt: "How should we start?", context: oldContext, mode: "text", options: [], allowCustom: true,
  } as const;
  const prefix = "Desktop continuation data: ";
  const packet = (p: string) => JSON.parse(p.split("\n").find(line => line.startsWith(prefix))!.slice(prefix.length));
  let modelTurn = 0;
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, memory, signal, tools) => {
    modelTurn++;
    if (modelTurn <= 4) {
      if (modelTurn === 4) {
        expect(JSON.stringify(memory)).toContain("Answer 1");
        expect(JSON.stringify(memory)).toContain(oldContext.split("\n")[0]);
        expect(prompt.question).toContain("Answer 2");
        expect(prompt.question).toContain("Answer 3");
        await expect(shortCall(tools!, "ask_desktop_user", {
          ...binary, context: "Check this context.\n" + secret,
        })).rejects.toThrow();
      }
      await shortCall(tools!, "ask_desktop_user", modelTurn === 4 ? binary :
        modelTurn === 1 ? first : { ...first, context: undefined, prompt: "Question " + modelTurn });
      return waitUntilClosed(signal);
    }
    if (modelTurn === 5) {
      expect(packet(prompt.question)).toMatchObject({
        context, question: binary.prompt, selected: ["Нет"],
        response: { action: "accept", optionIds: ["no"] },
      });
      await expect(shortCall(tools!, "ask_desktop_user", binary)).rejects.toThrow();
    } else {
      const originals = memory.recent.filter(row => row.kind === "clarification");
      expect(originals.find(row => row.question === binary.prompt)).toMatchObject({ text: "Нет", context });
      expect(originals.find(row => row.question === first.prompt)).toMatchObject({ text: "Answer 1", context: oldContext });
    }
    return '{"answer":"No was recorded; no changes were applied."}';
  });
  const setup = fixture(ask, undefined, { crypt });
  let domain = setup.newDomain();
  const connectionId = (await domain.saveConnection({
    ...connection, env: { FIXTURE_PRIVATE_VALUE: secret },
  })).id;
  let chat = await domain.open("workspace-A", connectionId);
  chat = await domain.send(chat.handle, chat.generation, original);
  for (let n = 1; n < 4; n++) {
    const id = interactionId(chat);
    chat = await domain.resolveInteraction(chat.handle, chat.generation, id, {
      kind: "question", answer: { action: "accept", text: "Answer " + n },
    });
    chat = await domain.continueInteraction(chat.handle, chat.generation, id);
  }
  const fourth = interactionId(chat);
  expect(chat.interaction).toMatchObject({ question: binary });
  domain.dispose();
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(Date.now() + 60 * 60 * 1_000);
  domain = setup.newDomain();
  chat = await domain.open("workspace-A", connectionId);
  expect(chat.interaction).toMatchObject({ id: fourth, question: binary, status: "waiting" });
  expect(crypt.open).toHaveBeenCalled();
  await expect(domain.resolveInteraction(chat.handle, chat.generation, fourth, {
    kind: "action", allow: true,
  })).rejects.toThrow();
  for (let attempt = 0; attempt < 2; attempt++) {
    chat = await domain.resolveInteraction(chat.handle, chat.generation, fourth, {
      kind: "question", answer: { action: "accept", optionIds: ["no"] },
    });
  }
  const remembered = [
    { context: oldContext, prompt: first.prompt, answer: "Answer 1" },
    { context, prompt: binary.prompt, answer: "Нет" },
  ];
  expect(chat.messages.at(-1)?.questionExchanges).toEqual(remembered);
  chat = await domain.continueInteraction(chat.handle, chat.generation, fourth);
  expect(chat.interaction).toBeUndefined();
  expect(chat.messages.at(-1)?.questionExchanges).toEqual(remembered);

  domain.dispose();
  domain = setup.newDomain();
  chat = await domain.open("workspace-A", connectionId);
  expect(chat.messages.at(-1)?.questionExchanges).toEqual(remembered);
  await domain.send(chat.handle, chat.generation, { ...original, question: "What did I decide?" });
  expect(ask).toHaveBeenCalledTimes(6);
  expect(setup.execute).not.toHaveBeenCalled();
  expect(setup.prepare).not.toHaveBeenCalled();
});

it("restores old receipts as history and preserves the independent pending action's exact target", async () => {
  let delayAck = false, acknowledge!: () => void, registered!: () => void;
  const waiting = new Promise<void>(resolve => { registered = resolve; });
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _memory, signal, tools) => {
    if (prompt.intent === "continuation.action-result") return '{"answer":"Finished once."}';
    if (delayAck) {
      await tools!.call("propose_action", action, undefined, undefined, done => {
        acknowledge = done; registered();
      });
    } else await shortCall(tools!, "propose_action", action);
    return waitUntilClosed(signal);
  });
  const setup = fixture(ask);
  const domain = setup.newDomain();
  const profile = await domain.saveConnection(connection);
  let chat = await domain.open("workspace", profile.id);
  chat = await domain.send(chat.handle, 0, original);
  const oldId = interactionId(chat);
  await expect(domain.beginReset(chat.handle, 0)).rejects.toThrow();
  await domain.resolveInteraction(chat.handle, 0, oldId, { kind: "action", allow: true });
  const old = await domain.continueInteraction(chat.handle, 0, oldId);
  expect(old.messages[1].receipts).toContain(receipt);
  const clean = await domain.beginReset(chat.handle, 0);
  delayAck = true;
  const waitingForAck = domain.send(chat.handle, 1, original);
  await waiting;
  const restored = await domain.undoReset(chat.handle, 1, clean.resetUndo!.token);
  acknowledge();
  const next = await waitingForAck;
  const newId = interactionId(next);
  expect(next.messages).toEqual(restored.messages);
  expect(restored.interaction).toMatchObject({ id: newId, status: "waiting", messageIndex: 3 });
  expect(restored.messages.slice(0, 2)).toEqual(old.messages);
  await expect(domain.resolveInteraction(chat.handle, 1, oldId, { kind: "action", allow: true })).rejects.toThrow();
  const declined = await domain.resolveInteraction(chat.handle, 1, newId, { kind: "action", allow: false });
  expect(declined.messages.slice(0, 2)).toEqual(old.messages);
  expect(declined.messages[3].text).not.toBe(next.messages[3].text);
  expect(setup.execute).toHaveBeenCalledTimes(1);
  expect(ask).toHaveBeenCalledTimes(3);
});

it("leaves an interrupted execution unknown after restart and does not replay it", async () => {
  let wrote!: () => void;
  const effect = new Promise<void>((resolve) => { wrote = resolve; });
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, _prompt, _memory, signal, tools) => {
    await shortCall(tools!, "propose_action", action);
    return waitUntilClosed(signal);
  });
  const setup = fixture(ask, async (_scope, workspace, _proposal, signal, verify) => {
    await verify();
    await writeFile(join(workspace.path, file), content, { flag: "wx" });
    wrote();
    return waitUntilClosed(signal);
  });
  let domain = setup.newDomain();
  const p = await domain.saveConnection(connection);
  let chat = await domain.open("workspace-A", p.id);
  chat = await domain.send(chat.handle, chat.generation, original);
  const id = interactionId(chat);
  const deciding = domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow: true });
  void deciding.catch(() => {});
  await effect;
  domain.dispose();
  await deciding.catch(() => {});

  domain = setup.newDomain();
  chat = await domain.open("workspace-A", p.id);
  expect(chat.interaction).toMatchObject({ id, kind: "action", status: "unknown" });
  await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow: true })
    .catch(() => {});
  expect(setup.execute).toHaveBeenCalledTimes(1);
  expect(await readFile(join(root, file), "utf8")).toBe(content);
  expect(ask).toHaveBeenCalledTimes(1);
});

it("does not expose a prepared write to a different physical workspace or store the preview in plaintext", async () => {
  const ask: AgentTransport["ask"] = async (_profile, _prompt, _memory, signal, tools) => {
    await shortCall(tools!, "propose_action", action);
    return waitUntilClosed(signal);
  };
  const setup = fixture(ask);
  let domain = setup.newDomain();
  const p = await domain.saveConnection(connection);
  const chat = await domain.open("workspace", p.id);
  const waiting = await domain.send(chat.handle, chat.generation, original);
  const id = interactionId(waiting);
  const storage = join(root, ".goga", "desktop");
  const backing = (await readdir(storage)).filter((name) => name.startsWith("assistant-chat") && name.endsWith(".json"));
  expect(backing).toHaveLength(1);
  expect(await readFile(join(storage, backing[0]), "utf8")).not.toContain("Deferred proof");
  domain.dispose();

  setup.replaceOwner();
  domain = setup.newDomain();
  const replacement = await domain.open("workspace", p.id);
  expect(replacement.interaction).toBeUndefined();
  await expect(domain.resolveInteraction(replacement.handle, replacement.generation, id, {
    kind: "action", allow: true,
  })).rejects.toThrow();
  expect(setup.execute).not.toHaveBeenCalled();
});

it("acknowledges a registered question over the actual local HTTP broker before ending adapter work", async () => {
  let confirmAck!: (payload: unknown) => void;
  let rejectAck!: (cause: unknown) => void;
  const received = new Promise<unknown>((resolve, reject) => { confirmAck = resolve; rejectAck = reject; });
  const ask: AgentTransport["ask"] = async (_profile, _prompt, _memory, signal, tools) => {
    const server = await createToolServer(tools!, signal);
    const request = (id: number, method: string, params: unknown) => fetch(server.mcp.url, {
      method: "POST",
      headers: Object.fromEntries(server.mcp.headers.map(({ name, value }) => [name, value])),
      body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
      signal: AbortSignal.timeout(5_000),
    });
    try {
      expect((await request(1, "initialize", { protocolVersion: "2025-06-18" })).status).toBe(200);
      const response = await request(2, "tools/call", { name: "ask_desktop_user", arguments: question });
      expect(response.status).toBe(200);
      const { result } = await response.json() as { result: { content: { text: string }[] } };
      confirmAck(JSON.parse(result.content[0].text));
      return await waitUntilClosed(signal);
    } catch (cause) {
      rejectAck(cause);
      throw cause;
    } finally {
      await server.close();
    }
  };
  const setup = fixture(ask);
  const domain = setup.newDomain();
  const p = await domain.saveConnection(connection);
  const chat = await domain.open("workspace-A", p.id);
  const [payload, paused] = await Promise.all([
    received,
    domain.send(chat.handle, chat.generation, original),
  ]);
  expect(payload).toMatchObject({ id: interactionId(paused), state: "waiting" });
  expect(paused.interaction).toMatchObject({ kind: "question", status: "waiting" });
});

it("keeps Plan read-only and Autonomous independent from action approval", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _memory, _signal, tools) => {
    expect(names(tools)).not.toContain("ask_desktop_user");
    if (prompt.operationMode === "plan") {
      expect(names(tools)).not.toContain("propose_action");
    } else {
      expect(names(tools)).toContain("propose_action");
    }
    return '{"answer":"Only the expected capabilities are available."}';
  });
  const setup = fixture(ask);
  const domain = setup.newDomain();
  const p = await domain.saveConnection(connection);
  const chat = await domain.open("workspace-A", p.id);
  await domain.send(chat.handle, chat.generation, { ...original, operationMode: "plan", autonomous: true });
  await domain.send(chat.handle, chat.generation, { ...original, autonomous: true });
  expect(ask).toHaveBeenCalledTimes(2);
  expect(setup.prepare).not.toHaveBeenCalled();
  expect(setup.execute).not.toHaveBeenCalled();
});

it.each([
  ["pipeline", ".goga/pipelines/debug.yml", undefined, true],
  ["workflow", ".goga/workflows/debug.yml", "auto", true],
  ["pipeline", ".goga/workflows/debug.yml", undefined, true],
  ["workflow", ".goga/pipelines/debug.yml", "auto", true],
  ["pipeline", ".goga/pipelines/nested/debug.yml", undefined, true],
  ["workflow", ".goga/workflows/debug.yaml", undefined, true],
  ["pipeline", "README.md", undefined, true],
  ["pipeline", ".goga/pipelines/debug.yml", "plan", false],
] as const)(
  "routes %s catalog edits by the workspace and mode, not the document category (%s; mode %s; admitted %s)",
  async (catalog, path, operationMode, admitted) => {
    const edits = [
      { oldText: "First old line", newText: "First replacement" },
      { oldText: "Last old line", newText: "Last replacement" },
    ];
    const proposed = { kind: "file.edit", path, edits };
    const ask: AgentTransport["ask"] = async (_profile, _prompt, _memory, signal, tools) => {
      expect(names(tools)).not.toContain("workspace_replace");
      expect(names(tools)).not.toContain("create_project_pipeline");
      expect(names(tools)).not.toContain("resolve_git_conflict");
      if (operationMode === "plan") {
        expect(names(tools)).not.toContain("propose_action");
      } else {
        expect(names(tools)).toContain("propose_action");
        const request = shortCall(tools!, "propose_action", proposed);
        if (admitted) {
          expect(await request).toMatchObject({ id: expect.any(String), state: "waiting" });
          return waitUntilClosed(signal);
        }
        await expect(request).rejects.toThrow();
      }
      return '{"answer":"No edit was scheduled."}';
    };
    const setup = fixture(ask);
    setup.prepare.mockImplementation(async (_scope, _workdir, payload) => {
      expect(payload).toEqual(proposed);
      // Admission tests do not publish; use an executor-shaped prepared record
      // without testing the independent host edit parser here.
      return {
        kind: "file.edit", path, edits, version: "a".repeat(64), lines: [1, 3],
        permission: { label: "workspace_replace", path, detail: "Synthetic edit preview", mutates: true },
      };
    });
    const domain = setup.newDomain();
    const p = await domain.saveConnection(connection);
    const chat = await domain.open("workspace-A", p.id);
    const result = await domain.send(chat.handle, chat.generation, {
      ...original,
      intent: "project.document.catalog." + catalog,
      question: "Update the existing debug document in the active copy.",
      operationMode,
    });
    if (admitted) {
      expect(result.interaction).toMatchObject({
        kind: "action", status: "waiting",
        permission: { path, mutates: true, ...(operationMode === "auto" && { automatic: true }) },
      });
    } else {
      expect(result.interaction).toBeUndefined();
    }
    expect(setup.execute).not.toHaveBeenCalled();
    expect(setup.legacy).not.toHaveBeenCalled();
  },
);

it.each(["pipeline", "workflow"] as const)(
  "rejects obsolete conflict actions even if a stale workspace broker lists them in the %s context",
  async (catalog) => {
    const proposed = { kind: "git.resolve_conflict", path: "policy.txt", blockId: "only", replacement: "new" };
    const ask: AgentTransport["ask"] = async (_profile, _prompt, _memory, _signal, tools) => {
      const names = tools!.list.map(({ name }) => name);
      expect(names).not.toContain("git_conflict");
      expect(names).not.toContain("resolve_git_conflict");
      expect(JSON.stringify(tools!.list)).not.toContain("git.resolve_conflict");
      await expect(tools!.call("git_conflict", { path: proposed.path })).rejects.toThrow();
      await expect(tools!.call("resolve_git_conflict", { path: proposed.path, blockId: proposed.blockId, replacement: "new" })).rejects.toThrow();
      await expect(tools!.call("propose_action", proposed)).rejects.toThrow();
      return '{"answer":"No action performed."}';
    };
    const setup = fixture(ask);
    const domain = setup.newDomain();
    const p = await domain.saveConnection(connection);
    const chat = await domain.open("workspace-A", p.id);
    const result = await domain.send(chat.handle, chat.generation, { ...original, intent: "project.document.catalog." + catalog });
    expect(result.messages.at(-1)?.text).toBe("No action performed.");
    expect(result.interaction).toBeUndefined();
    expect(setup.prepare).not.toHaveBeenCalled();
    expect(setup.execute).not.toHaveBeenCalled();
  },
);

it("restores the conversation without reviving a saved Desktop conflict review", async () => {
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, _prompt, _memory, signal, tools) => {
    await shortCall(tools!, "propose_action", action);
    return waitUntilClosed(signal);
  });
  const setup = fixture(ask);
  let domain = setup.newDomain();
  const profile = await domain.saveConnection(connection);
  const chat = await domain.open("workspace-A", profile.id);
  const waiting = await domain.send(chat.handle, chat.generation, { ...original, operationMode: "auto" });
  const key = interactionId(waiting);
  domain.dispose();

  const storage = join(root, ".goga", "desktop");
  const name = (await readdir(storage)).find(file => file.startsWith("assistant-chat-") && file.endsWith(".json"));
  const backing = join(storage, name!);
  const envelope = JSON.parse(await readFile(backing, "utf8"));
  const stored = JSON.parse(crypto.open(envelope.sealed));
  const path = "Dockerfile", replacement = "# once approved but never applied\n";
  stored.deferred.action = {
    kind: "git.resolve_conflict", path, blockId: "previous-id", replacement,
    revision: "a".repeat(64), fingerprint: "b".repeat(64),
    permission: { path, label: "resolve_git_conflict", mutates: true,
      detail: "Git: replace the selected conflict block and stage this file.\n" + path + "\n\n" + replacement },
  };
  await writeFile(backing, JSON.stringify({ ...envelope, sealed: crypto.seal(JSON.stringify(stored)) }));

  domain = setup.newDomain();
  const reopened = await domain.open("workspace-A", profile.id);
  expect(reopened.messages[0]).toMatchObject({ role: "user", text: original.question });
  expect(reopened.messages).toHaveLength(2);
  expect(reopened.interaction).toBeUndefined();
  expect((await domain.resolveInteraction(reopened.handle, reopened.generation, key, { kind: "action", allow: true })).interaction)
    .toBeUndefined();
  expect(setup.execute).not.toHaveBeenCalled();
  expect(ask).toHaveBeenCalledOnce();
});

it.each(["terminal.question", "project.document.catalog.pipeline"])(
  "rejects an action prepared for a different path before displaying its review in %s",
  async (intent) => {
    const path = "readme.md", other = "other.md", edits = [{ oldText: "old", newText: "new" }];
    const setup = fixture(async (_p, _prompt, _memory, _signal, tools) => {
      await expect(tools!.call("propose_action", { kind: "file.edit", path, edits })).rejects.toThrow();
      return '{"answer":"No change."}';
    });
    setup.prepare.mockResolvedValue({ kind: "file.edit", path: other, edits, version: "a".repeat(64), lines: [1],
      permission: { label: "workspace_replace", path: other, detail: "other.md", mutates: true } });
    const domain = setup.newDomain(), p = await domain.saveConnection(connection), chat = await domain.open("workspace-A", p.id);
    const result = await domain.send(chat.handle, chat.generation, { ...original, intent });
    expect(result.interaction).toBeUndefined();
    expect(setup.execute).not.toHaveBeenCalled();
  },
);
it.each(["oldText", "newText"] as const)(
  "does not admit a protected environment value in raw %s even when the preview formats it",
  async (field) => {
    const protectedValue = "Synthetic private part one\nSynthetic private part two";
    const path = ".goga/pipelines/debug.yml";
    const edits = [
      { oldText: "First old line", newText: "First replacement" },
      { oldText: "Last old line", newText: "Last replacement", [field]: protectedValue },
    ];
    const proposed = { kind: "file.edit", path, edits };
    const setup = fixture(async (_profile, _prompt, _memory, _signal, tools) => {
      await expect(shortCall(tools!, "propose_action", proposed)).rejects.toThrow();
      return '{"answer":"No edit was scheduled."}';
    });
    const side = field === "oldText" ? "-" : "+";
    setup.prepare.mockResolvedValue({
      kind: "file.edit", path, edits, version: "a".repeat(64), lines: [1, 3],
      permission: {
        label: "workspace_replace", path, mutates: true,
        detail: "@@ 3 @@\n" + protectedValue.split("\n").map((line) => side + line).join("\n"),
      },
    });
    const domain = setup.newDomain();
    const p = await domain.saveConnection({ ...connection, env: { PRIVATE_VALUE: protectedValue } });
    const chat = await domain.open("workspace-A", p.id);
    const result = await domain.send(chat.handle, chat.generation, original);
    expect(result.interaction).toBeUndefined();
    expect(setup.execute).not.toHaveBeenCalled();
  },
);

it("does not turn a failed existing catalog edit into a create-file proposal", async () => {
  const proposed = { kind: "file.edit", path: file, edits: [{ oldText: "not present", newText: "replacement" }] };
  const setup = fixture(async (_profile, _prompt, _memory, _signal, tools) => {
    await expect(shortCall(tools!, "propose_action", proposed)).rejects.toThrow();
    return JSON.stringify({ answer: "No edit was scheduled.", proposal: { name: "replacement", text: content } });
  });
  setup.prepare.mockRejectedValue(new Error("Anchor changed"));
  const domain = setup.newDomain();
  const p = await domain.saveConnection(connection);
  const chat = await domain.open("workspace-A", p.id);
  const result = await domain.send(chat.handle, chat.generation, {
    ...original,
    intent: "project.document.catalog.pipeline",
    question: "Update the existing example.",
  });
  expect(result.interaction).toBeUndefined();
  expect(result.messages.at(-1)?.proposal).toBeUndefined();
  expect(setup.execute).not.toHaveBeenCalled();
});

it.each(["project.document.catalog.pipeline", "project.document"])(
  "does not offer a second file after a refused durable creation from %s", async (intent) => {
    const setup = fixture(async (_profile, _prompt, _memory, _signal, tools) => {
      await expect(shortCall(tools!, "propose_action", action)).rejects.toThrow("Unavailable");
      return JSON.stringify({ answer: "The file was not created.", proposal: { name: "retry", text: content } });
    });
    setup.prepare.mockRejectedValue(new Error("Unavailable"));
    const domain = setup.newDomain();
    const p = await domain.saveConnection(connection);
    const chat = await domain.open("workspace-A", p.id);
    const result = await domain.send(chat.handle, chat.generation, { ...original, intent,
      question: "Create the new example on disk.",
      ...(intent === "project.document" && { draftRef: { kind: "pipeline", path: ".goga/pipelines/open.yml",
        version: "0".repeat(64), digest: "0".repeat(64) } }),
    });
    expect(result.interaction).toBeUndefined();
    expect(result.messages.at(-1)?.proposal).toBeUndefined();
    expect(setup.execute).not.toHaveBeenCalled();
  },
);

it.each(["public", "private"] as const)("retains the displayed clarification after reopening without sharing raw sources, unused choices or credentials (%s)", async (source) => {
  const secret = "FixtureAccountOfflineValue";
  const rawAttachment = "Unshared synthetic terminal output";
  const selected = "Preserve the source stage before review";
  const privateQuestion = {
    ...question,
    prompt: "Which stage must remain?",
    options: [{ id: "alpha", label: selected }, question.options[1]],
  };
  const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _memory, signal, tools) => {
    if (prompt.question === "Ask me about the terminal.") {
      await shortCall(tools!, "ask_desktop_user", privateQuestion);
      return waitUntilClosed(signal);
    }
    return '{"answer":"Understood."}';
  });
  const setup = fixture(ask);
  let domain = setup.newDomain();
  const p = await domain.saveConnection({ ...connection, env: { PRIVATE_VALUE: secret } });
  let chat = await domain.open("workspace-A", p.id);
  chat = await domain.send(chat.handle, chat.generation, {
    ...original,
    question: "Ask me about the terminal.",
    ...(source === "private" && { intent: "terminal.question",
      attachments: [{ kind: "terminal", title: "Synthetic shell", text: rawAttachment }] }),
  });
  const id = interactionId(chat);
  await expect(domain.resolveInteraction(chat.handle, chat.generation, id, {
    kind: "question", answer: { action: "accept", text: secret },
  })).rejects.toThrow();
  chat = await domain.resolveInteraction(chat.handle, chat.generation, id, {
    kind: "question",
    answer: { action: "accept", optionIds: ["alpha"], ...(source === "private" && { text: "Only review." }) },
  });
  chat = await domain.continueInteraction(chat.handle, chat.generation, id);
  expect(JSON.stringify(ask.mock.calls[1][1])).toContain(selected);
  domain.dispose();
  domain = setup.newDomain();
  chat = await domain.open("workspace-A", p.id);
  await domain.send(chat.handle, chat.generation, {
    ...original,
    question: "What did I ask to review next?",
  });
  const laterContext = JSON.stringify(ask.mock.calls[2][2]);
  expect(laterContext).toContain(privateQuestion.prompt);
  expect(laterContext).toContain(selected);
  if (source === "private") expect(laterContext).toContain("Only review.");
  for (const hidden of [rawAttachment, secret, question.options[1].label])
    expect(laterContext).not.toContain(hidden);
});

it("restores temporary waiting cards in memory only and discards them at restart", async () => {
  const stored = join(root, ".goga", "desktop");
  await mkdir(stored, { recursive: true });
  const saved = join(stored, "assistant-connections.json");
  await writeFile(saved, "An unrelated protected account", { mode: 0o600 });
  const blockedCrypto = {
    seal: vi.fn(() => { throw new Error("A temporary chat must not seal data to disk"); }),
    open: vi.fn(() => { throw new Error("A temporary chat must not open the protected store"); }),
  };
  const registered = { id: "mock-temporary-account", connected: true, planPermission: true };
  const accounts: AssistantAccountManager = {
    signIn: async () => registered,
    list: async () => [registered],
    signOut: async () => ({ remoteRevoked: false }),
  };
  const ask: AgentTransport["ask"] = async (profile, _prompt, _memory, signal, tools) => {
    expect(profile.lifetime).toBe("session");
    expect(profile.chatGPTRegistration).toBe(registered.id);
    await shortCall(tools!, "ask_desktop_user", question);
    return waitUntilClosed(signal);
  };
  const setup = fixture(ask, undefined, { crypt: blockedCrypto, accounts });
  const domain = setup.newDomain();
  const p = await domain.saveConnection({
    name: "Temporary fixture",
    agent: "codex",
    auth: "chatgpt",
    lifetime: "session",
    model: "",
    endpoint: "",
  });
  await domain.linkChatGPT(p.id);
  let chat = await domain.open(null, p.id);
  chat = await domain.send(chat.handle, chat.generation, original);
  const id = interactionId(chat);
  expect((await domain.open(null, p.id)).interaction).toMatchObject({
    id, kind: "question", status: "waiting",
  });
  domain.dispose();

  const reopened = setup.newDomain();
  await expect(reopened.open(null, p.id)).rejects.toThrow();
  expect(await readdir(stored)).toEqual(["assistant-connections.json"]);
  expect(await readFile(saved, "utf8")).toBe("An unrelated protected account");
  expect(blockedCrypto.open).not.toHaveBeenCalled();
  expect(blockedCrypto.seal).not.toHaveBeenCalled();
});

it("pipeline info depends on the verified workspace and turn mode, not the source", async () => {
  const asks: [AssistantPrompt, boolean][] = [
    [original, true],
    [{ ...original, operationMode: "auto" }, true],
    [{ ...original, intent: "project.document.catalog.pipeline" }, true],
    [{ ...original, intent: "project.document", attachments: [{ kind: "pipeline", title: file, text: content }] }, true],
    [{ ...original, intent: "editor.fragments", attachments: [{ kind: "fragment", title: file + ":1–3 [0:40]", text: content }] }, true],
    [{ ...original, intent: "project.document.catalog.workflow" }, true],
    [{ ...original, intent: "editor.fragments", attachments: [{ kind: "fragment", title: "other.ts:1–3 [0:40]", text: "x" }] }, true],
    [{ ...original, operationMode: "plan" }, false],
  ];
  let active: boolean | undefined;
  const setup = fixture(async (_profile, _prompt, _memory, _signal, tools) => {
    const bash = tools?.list.find(({name}) => name === "bash_check");
    expect(bash).toBeDefined();
    expect(JSON.stringify(bash!.inputSchema).includes("pipeline-info")).toBe(active);
    expect(JSON.stringify(tools!.list.find(t => t.name === "propose_action")?.inputSchema ?? {}).includes("pipeline-info")).toBe(active);
    const args = { check: "pipeline-info", path: file };
    for (const bad of [{ ...args, command: "anything" }, { ...args, path: ".goga/pipelines/--help.yml" }, { ...args, path: "../other.yml" }])
      await expect(tools!.call("bash_check", bad)).rejects.toThrow();
    await expect(tools!.call("propose_action", { kind: "pipeline.info", path: file })).rejects.toThrow();
    if (!active) {
      await expect(tools!.call("bash_check", args)).rejects.toThrow();
      await expect(tools!.call("propose_action", { ...action, check: "pipeline-info" })).rejects.toThrow();
    }
    return '{"answer":"Done."}';
  });
  const domain = setup.newDomain();
  const profile = await domain.saveConnection(connection);
  for (const [prompt, available] of asks) {
    active = available;
    const chat = await domain.open("workspace-A", profile.id);
    await domain.send(chat.handle, chat.generation, prompt);
  }
  expect(setup.prepare).not.toHaveBeenCalled();
  expect(setup.legacy).not.toHaveBeenCalled();
});

const settingsVersion = "a".repeat(64);
const fileVersion = "b".repeat(64);
it("pipeline info cannot be requested from a transport without the workspace Bash tool", async () => {
  const setup = fixture(async (_profile, _prompt, _memory, _signal, tools) => {
    expect(names(tools)).not.toContain("bash_check");
    expect(JSON.stringify(tools!.list)).not.toContain("pipeline-info");
    await expect(tools!.call("bash_check", {check:"pipeline-info",path:file})).rejects.toThrow();
    await expect(tools!.call("propose_action",{...action,check:"pipeline-info"})).rejects.toThrow();
    return '{"answer":"No pipeline check available."}';
  }, undefined, undefined, false);
  const domain = setup.newDomain();
  const profile = await domain.saveConnection(connection);
  const chat = await domain.open("workspace-A",profile.id);
  await domain.send(chat.handle,chat.generation,original);
  expect(setup.prepare).not.toHaveBeenCalled();
  expect(setup.execute).not.toHaveBeenCalled();
});

const infoInput = { check: "pipeline-info", path: file } as const;
const infoReceipt = (exitCode: number, failure?: string) => JSON.stringify({
  operation: "bash_check", ...infoInput, exitCode, ...(failure ? {reason: failure} : {stageCount: 1, stageIds:["verify"]}),
});

it.each([
  ["approve", true, 0, undefined, "completed"],
  ["deny", false, 0, undefined, "declined"],
  ["failed", true, 3, "command_failed", "failed"],
  ["mismatched card", true, 0, "invalid_card", "failed"],
  ["environment unavailable", true, 1, "unavailable", "failed"],
] as const)("pipeline info standalone %s is durable and never replays the check", async (_label, allow, exit, reason, expected) => {
  const bashReceipt = infoReceipt(exit, reason);
  let outcome: Record<string, unknown> | undefined;
  const setup = fixture(async (_profile, prompt, _memory, signal, tools) => {
    if (prompt.question.includes("Desktop continuation data: ")) {
      expect(names(tools)).not.toContain("bash_check");
      expect(names(tools).includes("propose_action")).toBe(allow && reason !== "unavailable");
      outcome = JSON.parse(prompt.question.split("Desktop continuation data: ")[1]).result;
      return '{"answer":"Reported the checked outcome."}';
    }
    const [first, duplicate] = await Promise.all([
      shortCall(tools!, "bash_check", infoInput), shortCall(tools!, "bash_check", infoInput),
    ]);
    expect(first).toEqual(duplicate);
    return waitUntilClosed(signal);
  }, async () => ({ value: {}, receipt: bashReceipt }));
  setup.prepare.mockImplementation(async (_scope, _wd, payload) => {
    expect(payload).toEqual({ kind: "pipeline.info", path: file });
    return { kind: "pipeline.info", path: file, version: fileVersion, settingsVersion, permission: pipelineInfoPermission(file) };
  });
  const domain = setup.newDomain();
  const profile = await domain.saveConnection(connection);
  let chat = await domain.open("workspace-A", profile.id);
  chat = await domain.send(chat.handle, chat.generation, { ...original, intent: "project.document.catalog.pipeline" });
  const id = interactionId(chat);
  expect(chat.interaction).toMatchObject({ kind: "action", status: "waiting", permission: {label:"bash_check",path:file} });
  expect(setup.execute).not.toHaveBeenCalled();
  chat = await domain.resolveInteraction(chat.handle, chat.generation, id, {kind:"action",allow});
  expect(chat.interaction?.status).toBe("ready");
  if (allow) expect(chat.messages.at(-1)?.receipts).toContain(bashReceipt);
  await domain.resolveInteraction(chat.handle, chat.generation, id, {kind:"action",allow});
  await domain.continueInteraction(chat.handle, chat.generation, id);
  expect(outcome).toEqual({status:expected, ...(allow && {receipt:bashReceipt})});
  expect(setup.prepare).toHaveBeenCalledOnce();
  expect(setup.execute).toHaveBeenCalledTimes(allow ? 1 : 0);
  expect(setup.legacy).not.toHaveBeenCalled();
});

it("pipeline info bundled with a write keeps both dispositions and cannot resubmit either tool", async () => {
  const bashReceipt = infoReceipt(3, "command_failed");
  const checkedAction = { ...action, check: "pipeline-info" } as const;
  let result: Record<string, unknown> | undefined;
  const setup = fixture(async (_profile, prompt, _memory, signal, tools) => {
    if (prompt.question.includes("Desktop continuation data: ")) {
      expect(names(tools)).not.toContain("bash_check");
      expect(names(tools)).toContain("propose_action");
      await expect(tools!.call("propose_action",checkedAction)).rejects.toThrow();
      await expect(tools!.call("bash_check",infoInput)).rejects.toThrow();
      result = JSON.parse(prompt.question.split("Desktop continuation data: ")[1]).result;
      return '{"answer":"File saved; validation failed."}';
    }
    await shortCall(tools!, "propose_action", checkedAction);
    return waitUntilClosed(signal);
  }, async () => ({ value: {}, receipt, checkReceipt: bashReceipt }));
  setup.prepare.mockImplementation(async (_scope, _wd, payload) => {
    expect(payload).toEqual(checkedAction);
    return {...checkedAction, settingsVersion, checkedVersion:createHash("sha256").update(content).digest("hex"), permission: {
      label:"file.create", check:"pipeline-info", path:file, mutates:true, detail:file+"\n\n"+content+"\n\n[check] "+pipelineInfoPermission(file).detail,
    }};
  });
  const domain = setup.newDomain();
  const profile = await domain.saveConnection(connection);
  let chat = await domain.open("workspace-A",profile.id);
  chat = await domain.send(chat.handle,chat.generation,{...original,operationMode:"auto"});
  const id = interactionId(chat);
  expect(chat.interaction).toMatchObject({permission:{automatic:true,detail:expect.stringContaining("--info")}});
  chat = await domain.resolveInteraction(chat.handle,chat.generation,id,{kind:"action",allow:true});
  expect(chat.messages.at(-1)?.receipts).toEqual([receipt,bashReceipt]);
  await domain.continueInteraction(chat.handle,chat.generation,id);
  expect(result).toEqual({status:"completed", receipt, checkReceipt:bashReceipt});
  expect(setup.execute).toHaveBeenCalledOnce();
});

it.each(["success", "missing stage", "same revision", "new revision"])("pipeline info repair delivers stages and distinguishes a repeated diagnostic on different saved content (%s)", async (which) => {
  const repaired = which === "success" || which === "missing stage";
  const edit = {kind:"file.edit", path:file, oldText:"broken", newText:"fixed", check:"pipeline-info"} as const;
  const failure = JSON.stringify({ operation: "bash_check", ...infoInput, exitCode:1, reason:"command_failed",
    diagnostic:{code:"invalid_pipeline", hint:"missing_body_separator",line:3} });
  const successful = JSON.stringify({operation:"bash_check", ...infoInput, exitCode:0, stageCount:2, stageIds:["investigate","report"]});
  const edited = JSON.stringify({operation:"workspace_replace",path:file,written:true});
  const incomplete = JSON.stringify({operation:"bash_check", ...infoInput, exitCode:0, stageCount:1, stageIds:["investigate"]});
  const checks = [which === "missing stage" ? incomplete : failure, repaired ? successful : failure];
  let round = 0;
  const setup = fixture(async (_profile, prompt, _mem, signal, tools) => {
    ++round;
    if (round === 1) {
      await shortCall(tools!,"bash_check",infoInput);
      return waitUntilClosed(signal);
    }
    const result = JSON.parse(prompt.question.split("Desktop continuation data: ")[1]).result;
    if (round === 2) {
      // Exercise the real scoped catalog delivered to the ACP adapter.
      const policy = assistantTransportTurnPolicy(prompt, tools, true);
      expect(policy.system).toContain("Compare every effective stage ID");
      expect(policy.system).toContain("use the existing interview decisions");
      expect(policy.system).not.toContain("Direct pipeline creation");
      expect(policy.system).not.toContain("after the authoring interview");
      expect(policy.system).not.toContain("call propose_action with kind file.create");
      expect(policy.nativeQuestions).toBe(false);
      expect(result).toEqual({status:which === "missing stage" ? "completed" : "failed",receipt:checks[0]});
      if (which === "missing stage") {
        expect(prompt.question).toContain("Compare ALL reported stage IDs");
        expect(JSON.parse(result.receipt).stageIds).not.toContain("report");
      }
      await expect(tools!.call("propose_action",{...edit, path:".goga/pipelines/other.yml"})).rejects.toThrow();
      await expect(tools!.call("propose_action",{...edit, check:undefined})).rejects.toThrow();
      await expect(tools!.call("bash_check",infoInput)).rejects.toThrow();
      await shortCall(tools!,"propose_action",edit);
      return waitUntilClosed(signal);
    }
    expect(result).toEqual({status:"completed",receipt:edited,checkReceipt:checks[1]});
    if (repaired) expect(JSON.parse(result.checkReceipt).stageIds).toEqual(["investigate","report"]);
    if (which !== "same revision") {
      expect(names(tools)).toContain("propose_action");
      await expect(tools!.call("propose_action",edit)).rejects.toThrow();
    } else {
      expect(names(tools)).toEqual([]); // The exact same bytes and diagnostic cannot trigger further writes.
    }
    return '{"answer":"Reported the actual checked result."}';
  }, async (_scope, _wd, proposed) => proposed.kind === "pipeline.info"
    ? {value:{},receipt:checks[0]} : {value:{},receipt:edited,checkReceipt:checks[1]});
  setup.prepare.mockImplementation(async (_scope,_wd,value) => {
    if ((value as {kind:string}).kind === "pipeline.info")
      return {kind:"pipeline.info", path:file, version:fileVersion, settingsVersion, permission:pipelineInfoPermission(file)};
    expect(value).toEqual(edit);
    const preview = workspaceReplacePreview(edit,[3]);
    return {...edit, version:fileVersion, checkedVersion:which === "same revision" ? fileVersion : "d".repeat(64), settingsVersion, line:3, permission:{
      ...preview, check:"pipeline-info", detail:preview.detail+"\n\n[check] "+pipelineInfoPermission(file).detail,
    }};
  });
  const domain = setup.newDomain();
  const profile = await domain.saveConnection(connection);
  let chat = await domain.open("workspace-A",profile.id);
  chat = await domain.send(chat.handle,chat.generation,{...original,operationMode:"auto"});
  const first = interactionId(chat), messageIndex = chat.interaction?.messageIndex;
  chat = await domain.resolveInteraction(chat.handle,chat.generation,first,{kind:"action",allow:true});
  chat = await domain.continueInteraction(chat.handle,chat.generation,first);
  const second = interactionId(chat);
  expect(second).not.toEqual(first);
  expect(chat.interaction).toMatchObject({messageIndex,permission:{label:"workspace_replace",path:file,check:"pipeline-info",automatic:true}});
  chat = await domain.resolveInteraction(chat.handle,chat.generation,second,{kind:"action",allow:true});
  await domain.continueInteraction(chat.handle,chat.generation,second);
  expect(setup.prepare).toHaveBeenCalledTimes(2);
  expect(setup.execute).toHaveBeenCalledTimes(2);
  expect(round).toBe(3);
});

it("pipeline info never forwards a stage ID containing a private connection value", async () => {
  const secret = "fixture-private-account-name";
  const unsafe = JSON.stringify({operation:"bash_check",...infoInput,exitCode:0,stageCount:1,stageIds:["step-"+secret]});
  const setup = fixture(async (_profile,prompt,_memory,signal,tools) => {
    if (prompt.intent === "continuation.action-result") {
      expect(prompt.question).not.toContain(secret);
      expect(names(tools)).toEqual([]);
      return '{"answer":"Validation could not be verified."}';
    }
    await shortCall(tools!, "bash_check", infoInput);
    return waitUntilClosed(signal);
  }, async () => ({value:{},receipt:unsafe}));
  setup.prepare.mockResolvedValue({kind:"pipeline.info",path:file,version:fileVersion,settingsVersion,permission:pipelineInfoPermission(file)});
  const domain = setup.newDomain();
  const profile = await domain.saveConnection({...connection,env:{PRIVATE_VALUE:secret}});
  let chat = await domain.open("workspace-A",profile.id);
  chat = await domain.send(chat.handle,chat.generation,original);
  const id = interactionId(chat);
  chat = await domain.resolveInteraction(chat.handle,chat.generation,id,{kind:"action",allow:true});
  expect(JSON.stringify(chat.messages)).not.toContain(secret);
  expect(JSON.parse(chat.messages.at(-1)!.receipts![0])).toMatchObject({exitCode:0,reason:"unavailable"});
  await domain.continueInteraction(chat.handle,chat.generation,id);
});

it("pipeline info keeps interview stage requirements and earlier conversation through a repaired, reopened turn", async () => {
  const earlier = "Every process must produce a reviewed final report.";
  const interviewOnly = "When validating, also require an independent signoff stage.";
  const chosen = { ...action, check: "pipeline-info" } as const;
  const patch = {kind:"file.edit", path:file, oldText:"verify", newText:"verify, signoff", check:"pipeline-info"} as const;
  const incomplete = infoReceipt(0);
  const fixed = JSON.stringify({operation:"bash_check",...infoInput,exitCode:0,stageCount:2,stageIds:["verify","signoff"]});
  const edited = JSON.stringify({operation:"workspace_replace",path:file,written:true});
  let call = 0;
  const setup = fixture(async (_profile, prompt, memory, signal, tools) => {
    call++;
    if (call === 1) return '{"answer":"Understood."}';
    // The current work replaces one transcript row; previous user/assistant
    // turns still supply context, independent of this turn's clarification.
    expect(JSON.stringify(memory)).toContain(earlier);
    if (call === 2) await shortCall(tools!, "ask_desktop_user", question);
    if (call === 3) {
      expect(prompt.question).toContain(interviewOnly);
      await shortCall(tools!, "propose_action", chosen);
    }
    if (call === 4 || call === 5) {
      const packet = JSON.parse(prompt.question.split("Desktop continuation data: ")[1]);
      expect(packet.history).toHaveLength(1);
      expect(packet.history[0].response.text).toBe(interviewOnly);
      expect(prompt.question).toContain(original.question);
      if (call === 4) {
        expect(JSON.parse(packet.result.checkReceipt).stageIds).toEqual(["verify"]);
        await shortCall(tools!, "propose_action", patch);
      } else {
        expect(JSON.parse(packet.result.checkReceipt).stageIds).toEqual(["verify","signoff"]);
        return '{"answer":"Checked both agreed stages."}';
      }
    }
    return waitUntilClosed(signal);
  }, async (_scope, _wd, prepared) => prepared.kind === "file.create"
    ? {value:{},receipt,checkReceipt:incomplete} : {value:{},receipt:edited,checkReceipt:fixed});
  setup.prepare.mockImplementation(async (_scope,_wd,input) => {
    if ((input as {kind:string}).kind === "file.create") return {
      ...chosen, checkedVersion:createHash("sha256").update(content).digest("hex"), settingsVersion,
      permission:{label:"file.create",path:file,mutates:true,check:"pipeline-info",
        detail:file+"\n\n"+content+"\n\n[check] "+pipelineInfoPermission(file).detail},
    };
    expect(input).toEqual(patch);
    const preview = workspaceReplacePreview(patch,[1]);
    return {...patch,version:fileVersion,checkedVersion:"d".repeat(64),settingsVersion,line:1,
      permission:{...preview,check:"pipeline-info",detail:preview.detail+"\n\n[check] "+pipelineInfoPermission(file).detail}};
  });
  let domain = setup.newDomain();
  const profile = await domain.saveConnection(connection);
  let chat = await domain.open("workspace-A",profile.id);
  chat = await domain.send(chat.handle,chat.generation,{...original,question:earlier});
  chat = await domain.send(chat.handle,chat.generation,original);
  const interview = interactionId(chat);
  await domain.resolveInteraction(chat.handle,chat.generation,interview,{
    kind:"question",answer:{action:"accept",optionIds:["alpha"],text:interviewOnly},
  });
  chat = await domain.continueInteraction(chat.handle,chat.generation,interview);
  const create = interactionId(chat);
  await domain.resolveInteraction(chat.handle,chat.generation,create,{kind:"action",allow:true});
  chat = await domain.continueInteraction(chat.handle,chat.generation,create);
  const repair = interactionId(chat);
  await domain.resolveInteraction(chat.handle,chat.generation,repair,{kind:"action",allow:true});
  domain.dispose();
  domain = setup.newDomain();
  chat = await domain.open("workspace-A",profile.id);
  expect(chat.interaction).toMatchObject({id:repair,status:"ready"});
  chat = await domain.continueInteraction(chat.handle,chat.generation,repair);
  expect(chat.messages.at(-1)?.text).toBe("Checked both agreed stages.");
  expect(setup.execute).toHaveBeenCalledTimes(2);
  expect(call).toBe(5);
});

it("brokers authorized Exa calls and an inspected Bash command in the same scoped MCP turn", async () => {
  const exa = await import("../src/host/assistant/exa");
  const url = "https://agentclientprotocol.com/protocol/v1/terminals";
  const query = "ACP Terminals";
  const callExa = vi.spyOn(exa, "callExa")
    .mockResolvedValueOnce({ provider: "exa", sources: [{ title: "Terminals", url, snippet: "" }] })
    .mockResolvedValueOnce({ provider: "exa", title: "Terminals", url, text: "A public excerpt." });
  const command = "goga pipeline deferred-example --info";
  const bashReceipt = JSON.stringify({
    operation: "bash", ...infoInput, exitCode: 0, stageCount: 1, stageIds: ["verify"],
  });
  try {
    const setup = fixture(async (_profile, prompt, _memory, signal, tools) => {
      if (prompt.question.includes("Desktop continuation data: ")) {
        for (const name of ["bash", "web_search", "web_fetch"]) expect(names(tools)).not.toContain(name);
        return '{"answer":"Finished the checked request."}';
      }
      expect(names(tools)).toEqual(expect.arrayContaining(["bash", "web_search", "web_fetch"]));
      const policy = assistantTransportTurnPolicy(prompt, tools, false);
      expect(policy.system).toContain('call bash with {"command":"goga pipeline <stem> --info"}');
      await expect(tools!.call("web_search", { query: "secret from attachment" })).rejects.toThrow();
      await expect(tools!.call("web_fetch", { url })).rejects.toThrow();
      const server = await createToolServer(policy.tools!, signal);
      const request = async (id: number, method: string, params: object) => {
        const response = await fetch(server.mcp.url, { method: "POST",
          headers: Object.fromEntries(server.mcp.headers.map(({ name, value }) => [name, value])),
          body: JSON.stringify({ jsonrpc: "2.0", id, method, params }), signal: AbortSignal.timeout(5000) });
        expect(response.status).toBe(200);
        return response.json();
      };
      const call = async (id: number, name: string, args: object) => {
        const packet = await request(id, "tools/call", { name, arguments: args });
        expect(packet.result.isError).toBeUndefined();
        return JSON.parse(packet.result.content[0].text);
      };
      try {
        await request(1, "initialize", {});
        expect(await call(2, "web_search", { query })).toEqual({ sources: [{ title: "Terminals", url }] });
        await expect(tools!.call("web_search", { query: "acp terminals" })).rejects.toThrow();
        expect(await call(3, "web_fetch", { url })).toEqual({ title: "Terminals", text: "A public excerpt." });
        await expect(tools!.call("bash", { command: command + "; touch ignored" })).rejects.toThrow();
        expect(await call(4, "bash", { command })).toMatchObject({ state: "waiting" });
        return await waitUntilClosed(signal);
      } finally { await server.close(); }
    }, async () => ({ value: {}, receipt: bashReceipt }));
    setup.prepare.mockImplementation(async (_scope, _wd, payload) => {
      expect(payload).toEqual({ kind: "pipeline.info", path: file, launch: "bash" });
      return { kind: "pipeline.info", path: file, launch: "bash", version: fileVersion,
        settingsVersion, permission: pipelineInfoPermission(file, "bash") };
    });
    const domain = setup.newDomain();
    const profile = await domain.saveConnection(connection);
    let chat = await domain.open("workspace-A", profile.id);
    chat = await domain.send(chat.handle, chat.generation, {
      ...original, question: "Search the web for ACP Terminals and inspect deferred-example.",
      attachments: [{ kind: "fixture", title: "Attachment", text: "secret from attachment" }],
    }, randomUUID());
    expect(chat.interaction).toMatchObject({ kind: "action", status: "waiting",
      permission: { label: "bash", path: file } });
    expect(chat.messages.at(-1)?.toolActivity?.map(({ name, state }) => [name, state]))
      .toEqual([["web_search", "completed"], ["web_fetch", "completed"]]);
    expect(setup.execute).not.toHaveBeenCalled();
    const id = interactionId(chat);
    chat = await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow: true });
    expect(chat.messages.at(-1)?.receipts).toContain(bashReceipt);
    await domain.resolveInteraction(chat.handle, chat.generation, id, { kind: "action", allow: true });
    await domain.continueInteraction(chat.handle, chat.generation, id);
    expect(setup.execute).toHaveBeenCalledOnce();
    expect(callExa.mock.calls.map(([name, input]) => [name, input]))
      .toEqual([["web_search", { query }], ["web_fetch", { url }]]);
  } finally {
    callExa.mockRestore();
  }
});

it("offers public web search for the reported Russian mixed request without sending the local edit to Exa", async () => {
  const exa = await import("../src/host/assistant/exa");
  const question = "Давац поищем в интернете информацию о том как составлять чеклисты для тестирования задач и добавим в процесс создаение чек листа для тестирования";
  const query = "как составлять чеклисты для тестирования задач";
  const source = { title: "Test design", url: "https://istqb.org/certifications/" };
  const invokeExa = vi.spyOn(exa, "callExa").mockResolvedValue({ provider: "exa", sources: [{ ...source, snippet: "" }] });
  const setup = fixture(async (_profile, prompt, _memory, signal, tools) => {
    const { catalog, call, close } = await openRepairMcp(prompt, tools, signal);
    try {
      expect(catalog).toContain("web_search");
      const refused = await call("web_search", { query: "создаение чек листа для тестирования" });
      expect(refused.result?.isError).toBe(true);
      expect(invokeExa).not.toHaveBeenCalled();
      const { result } = await call("web_search", { query });
      expect(result?.isError).toBeUndefined();
      expect(JSON.parse(result.content[0].text)).toEqual({ sources: [source] });
      return '{"answer":"Found a public reference."}';
    } finally { await close(); }
  });
  const domain = setup.newDomain();
  try {
    const profile = await domain.saveConnection(connection);
    let chat = await domain.open("workspace-A", profile.id);
    chat = await domain.send(chat.handle, chat.generation, { ...original, question }, randomUUID());
    expect(chat.messages.at(-1)?.text).toBe("Found a public reference.");
    expect(chat.messages.at(-1)?.toolActivity).toEqual(expect.arrayContaining([
      expect.objectContaining({ name: "web_search", state: "completed" }),
    ]));
    expect(invokeExa.mock.calls.map(([name, input]) => [name, input])).toEqual([["web_search", { query }]]);
  } finally {
    domain.dispose();
    invokeExa.mockRestore();
  }
});

async function openRepairMcp(prompt: AssistantPrompt, tools: ToolInvocation | undefined, signal: AbortSignal) {
  const policy = assistantTransportTurnPolicy(prompt, tools, false);
  expect(policy.tools).toBeDefined();
  const broker = await createToolServer(policy.tools!, signal);
  let id = 0;
  const request = async (method: string, params: object = {}) => {
    const response = await fetch(broker.mcp.url, {
      method: "POST",
      headers: Object.fromEntries(broker.mcp.headers.map(({ name, value }) => [name, value])),
      body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      signal: AbortSignal.timeout(5000),
    });
    expect(response.status).toBe(200);
    return response.json();
  };
  try {
    await request("initialize");
    const { result } = await request("tools/list");
    return {
      catalog: result.tools.map(({ name }: { name: string }) => name) as string[],
      close: broker.close,
      call: (name: string, args: object) => request("tools/call", { name, arguments: args }),
    };
  } catch (error) {
    await broker.close();
    throw error;
  }
}

it.each([{ stale: false }, { stale: true }])("calls Bash through MCP again only on the reviewed saved revision (stale: $stale)", async ({ stale }) => {
  const { HostService } = await import("../src/host/service");
  const { NodeRunner } = await import("../src/host/process");
  const { createDeferredActionExecutor } = await import("../src/host/assistant/deferred-actions");
  const project = join(root, "project"), home = join(root, "home");
  const executable = join(root, "fake-goga"), log = join(root, "checks.log");
  const stem = "repair-cycle", otherStem = "other-pipeline";
  const path = `.goga/pipelines/${stem}.yml`, otherPath = `.goga/pipelines/${otherStem}.yml`;
  const before = "name: Fixture\ndescription: Fixture\n- name: investigate\n  title: Investigate\n- name: report\n  title: Report\n";
  const edit = {
    kind: "file.edit", path, check: "pipeline-info",
    edits: [{ oldText: "description: Fixture\n- name: investigate", newText: "description: Fixture\n---\n- name: investigate" }],
  };
  const after = before.replace(edit.edits[0].oldText, edit.edits[0].newText);
  const bashArgs = { command: `goga pipeline ${stem} --info` };
  const failure = { operation: "bash", path, check: "pipeline-info", exitCode: 9, reason: "command_failed",
    diagnostic: { code: "invalid_pipeline", hint: "missing_body_separator" } };
  const success = { operation: "bash", path, check: "pipeline-info", exitCode: 0,
    stageCount: 2, stageIds: ["investigate", "report"] };
  const saved = { operation: "workspace_replace", path, written: true };
  await mkdir(home);
  await mkdir(join(project, ".goga", "pipelines"), { recursive: true });
  await writeFile(join(project, path), before);
  await writeFile(join(project, otherPath), before);
  await writeFile(log, "");
  await writeFile(executable, [
    "#!/bin/sh",
    '[ "$#" = 3 ] && [ "$1" = pipeline ] && [ "$3" = --info ] || exit 90',
    `[ "$2" = ${stem} ] || [ "$2" = ${otherStem} ] || exit 91`,
    'if /usr/bin/grep -qx -- --- ".goga/pipelines/$2.yml"; then revision=edited; else revision=original; fi',
    'printf "%s %s %s\\n" "$$" "$2" "$revision" >> ../checks.log',
    'if [ "$revision" = original ]; then printf "malformed pipeline: missing body separator (fixture-only CLI detail)\\n" >&2; exit 9; fi',
    "printf '%s\\n' 'name: Fixture' 'description: Fixture' '' '---' '* investigate:' '    title: Investigate' '* report:' '    title: Report'",
  ].join("\n") + "\n", { mode: 0o700 });
  const runs = async () => (await readFile(log, "utf8")).trim().split("\n").filter(Boolean)
    .map(line => line.split(" "));
  const writtenReceipts = (chat: AssistantChat) => chat.messages.at(-1)?.receipts?.map(entry => JSON.parse(entry));
  const runner = new NodeRunner(10_000, { HOME: home, XDG_CONFIG_HOME: home });
  const runBytes = runner.commandBytes.bind(runner);
  const launches = vi.spyOn(runner, "commandBytes").mockImplementation((request) => {
    expect(request.cwd).toBe(project);
    if (request.executable === executable) {
      expect(request.args).toEqual(["pipeline", stem, "--info"]);
    } else {
      expect(request.executable).toBe("/bin/bash");
      expect(request.args.at(-2)).toBe(executable);
      expect([stem, otherStem]).toContain(request.args.at(-1));
    }
    return runBytes(request);
  });
  const service = new HostService({ home, dataDir: join(root, "host"), runner, goga: executable,
    shellPath: async () => "/usr/bin:/bin" });
  const write = vi.spyOn(service, "assistantReplaceWorkspace");
  const modelErrors: unknown[] = [];
  let modelTurn = 0;
  const ask: AgentTransport["ask"] = async (_profile, prompt, _memory, signal, tools) => {
    try {
      ++modelTurn;
      const { catalog, call: packet, close } = await openRepairMcp(prompt, tools, signal);
      try {
        const call = async (name: string, args: object) => (await packet(name, args)).result;
        const value = async (name: string, args: object) => {
          const result = await call(name, args);
          expect(result.isError).toBeUndefined();
          return JSON.parse(result.content[0].text);
        };
        if (modelTurn === 1) {
          expect(catalog).toContain("bash");
          expect(await value("bash", bashArgs)).toMatchObject({ state: "waiting" });
        } else if (modelTurn === 2) {
          const continuation = JSON.parse(prompt.question.split("Desktop continuation data: ")[1]);
          expect(continuation.result).toEqual({ status: "failed", receipt: JSON.stringify(failure) });
          expect(prompt.question).not.toContain("fixture-only CLI detail");
          expect(catalog).not.toContain("bash");
          expect(catalog).toContain("propose_action");
          expect((await call("propose_action", { ...edit, path: otherPath })).isError).toBe(true);
          expect(await value("propose_action", edit)).toMatchObject({ state: "waiting" });
        } else {
          expect(modelTurn).toBe(3);
          expect(catalog).toContain("bash");
          expect(catalog).toContain("propose_action");
          expect((await call("propose_action", edit)).isError).toBe(true);
          expect((await call("bash", { command: `goga pipeline ${otherStem} --info` })).isError).toBe(true);
          expect(await runs()).toHaveLength(1);
          if (stale) expect((await call("bash", bashArgs)).isError).toBe(true);
          else expect(await value("bash", bashArgs)).toEqual(success);
          expect((await call("bash", bashArgs)).isError).toBe(true);
          return '{"answer":"Verified the investigate and report stages."}';
        }
        return await waitUntilClosed(signal);
      } finally {
        await close();
      }
    } catch (error) {
      if (!signal.aborted) modelErrors.push(error);
      throw error;
    }
  };
  const domain = new AssistantDomain(root, crypto, (scope) => service.assistantOwner(scope), {
    ask, probe: async () => ({ available: true, message: "ready" }),
  }, assistantExecutor(service), undefined, undefined, undefined,
    (scope, owner) => service.assistantWorkingDirectory(scope, owner), undefined, createDeferredActionExecutor(service));
  try {
    const { id } = await service.addProject(project);
    const profile = await domain.saveConnection(connection);
    let chat = await domain.open(id, profile.id);
    chat = await domain.send(chat.handle, chat.generation, {
      question: "Inspect the saved repair-cycle pipeline and repair it if needed. It must include investigate and report.",
      intent: "project.document.catalog.pipeline", attachments: [],
    }, randomUUID());
    const checkId = interactionId(chat);
    expect(chat.interaction).toMatchObject({ status: "waiting", permission: { label: "bash", path } });
    expect(await runs()).toEqual([]);
    chat = await domain.resolveInteraction(chat.handle, chat.generation, checkId, { kind: "action", allow: true });
    expect(writtenReceipts(chat)).toEqual([failure]);
    expect(await runs()).toEqual([[expect.stringMatching(/^\d+$/), stem, "original"]]);

    chat = await domain.continueInteraction(chat.handle, chat.generation, checkId, randomUUID());
    expect(modelErrors).toEqual([]);
    const editId = interactionId(chat);
    expect(editId).not.toBe(checkId);
    expect(chat.interaction).toMatchObject({ status: "waiting", permission: { label: "workspace_replace", path, check: "pipeline-info" } });
    expect(await readFile(join(project, path), "utf8")).toBe(before);
    expect(write).not.toHaveBeenCalled();
    chat = await domain.resolveInteraction(chat.handle, chat.generation, editId, { kind: "action", allow: true });
    expect(chat.interaction?.status).toBe("ready");
    expect(await readFile(join(project, path), "utf8")).toBe(after);
    expect(await runs(), "approval must only save, never check the file before a model Bash call").toHaveLength(1);
    expect(writtenReceipts(chat)).toEqual([failure, saved]);
    await domain.resolveInteraction(chat.handle, chat.generation, editId, { kind: "action", allow: true });
    expect(write).toHaveBeenCalledOnce();
    expect(await runs()).toHaveLength(1);

    const updated = after + "# Fixture edit made after approval\n";
    if (stale) await writeFile(join(project, path), updated);
    chat = await domain.continueInteraction(chat.handle, chat.generation, editId, randomUUID());
    expect(modelErrors).toEqual([]);
    expect(chat.interaction).toBeUndefined(); // no second confirmation for the explicitly reviewed check
    if (stale) expect(chat.messages.at(-1)?.text).not.toBe("Verified the investigate and report stages.");
    else expect(chat.messages.at(-1)?.text).toBe("Verified the investigate and report stages.");
    expect(writtenReceipts(chat)).toEqual(stale ? [failure, saved] : [failure, saved, success]);
    const activities = (chat.messages.at(-1)?.toolActivity ?? [])
      .filter(({ name, state, receipt }) => receipt || (name === "propose_action" && state === "completed"));
    expect(activities.map(({ name, state, receipt }) => [name, state, receipt && JSON.parse(receipt)])).toEqual([
      ["bash", "failed", failure],
      ["propose_action", "completed", undefined],
      ["workspace_replace", "completed", saved],
      ...(stale ? [] : [["bash", "completed", success]]),
    ]);
    const processRuns = await runs();
    expect(processRuns.map(([, name, revision]) => [name, revision]))
      .toEqual(stale ? [[stem, "original"]] : [[stem, "original"], [stem, "edited"]]);
    expect(new Set(processRuns.map(([pid]) => pid)).size).toBe(stale ? 1 : 2);
    expect(launches.mock.calls.map(([cmd]) => cmd.executable)).toEqual(stale ? ["/bin/bash"] : ["/bin/bash", "/bin/bash"]);
    expect(write).toHaveBeenCalledOnce();
    expect(await readFile(join(project, path), "utf8")).toBe(stale ? updated : after);
    expect(await readFile(join(project, otherPath), "utf8")).toBe(before);
  } finally {
    domain.dispose();
    await service.dispose();
  }
});

it("checks the saved script revision through read-only MCP after one scoped repair decision in Auto", async () => {
  const { HostService } = await import("../src/host/service");
  const { createDeferredActionExecutor } = await import("../src/host/assistant/deferred-actions");
  const project = join(root, "project"), home = join(root, "home");
  const path = "repair.sh", otherPath = "other.sh";
  const marker = join(root, "script-executed");
  const wouldExecute = "printf '%s\\n' executed > '" + marker.replaceAll("'", "'\\''") + "'";
  const broken = "if true; then\n  :\n";
  const fixed = broken + "fi\n";
  await mkdir(project);
  await mkdir(home);
  await writeFile(join(project, path), wouldExecute + "\n" + broken);
  await writeFile(join(project, otherPath), "exit 0\n");
  const check = { path, check: "shell-syntax" };
  const edit = { kind: "file.edit", path, edits: [{ oldText: broken, newText: fixed }] };
  const service = new HostService({ home, dataDir: join(root, "host"),
    goga: join(root, "no-goga-executable"), shellPath: async () => "/usr/bin:/bin" });
  const write = vi.spyOn(service, "assistantReplaceWorkspace");
  const overviewFiles = await import("../src/host/project-overview-files");
  const readOverviewFile = overviewFiles.readOverviewFile;
  let markReadStarted!: () => void, releaseRead!: () => void;
  const checkingOriginal = new Promise<void>(resolve => { markReadStarted = resolve; });
  const allowCheck = new Promise<void>(resolve => { releaseRead = resolve; });
  let delayed = false;
  const read = vi.spyOn(overviewFiles, "readOverviewFile").mockImplementation(async (...args) => {
    if (!delayed && args[0] === project && args[1] === path) {
      delayed = true;
      markReadStarted();
      await allowCheck;
    }
    return readOverviewFile(...args);
  });
  const errors: unknown[] = [];
  let modelTurns = 0;
  const ask: AgentTransport["ask"] = async (_profile, prompt, _memory, signal, tools) => {
    const modelTurn = ++modelTurns;
    try {
      const { catalog, call, close } = await openRepairMcp(prompt, tools, signal);
      try {
        const checked = async (exitCode: number) => {
          const { result } = await call("bash_check", check);
          expect(result?.isError).toBeUndefined();
          expect(JSON.parse(result.content[0].text)).toMatchObject({ ...check, exitCode });
        };
        expect(catalog).toContain("bash_check");
        if (modelTurn === 1) {
          expect(catalog).toContain("propose_action");
          const checkInFlight = checked(2);
          void checkInFlight.catch(() => {});
          try {
            await Promise.race([checkingOriginal, checkInFlight]);
            expect(delayed).toBe(true);
            const parallelEdit = await call("propose_action", edit);
            expect(parallelEdit.result?.isError || !!parallelEdit.error).toBe(true);
          } finally {
            releaseRead();
          }
          await checkInFlight;
          const { result } = await call("propose_action", edit);
          expect(result?.isError).toBeUndefined();
          expect(JSON.parse(result.content[0].text)).toMatchObject({ state: "waiting" });
          return await waitUntilClosed(signal);
        }
        expect(modelTurn).toBe(2);
        const prematureEdit = await call("propose_action", edit);
        expect(prematureEdit.result?.isError || !!prematureEdit.error).toBe(true);
        for (const other of [{ ...check, path: otherPath }, { ...check, check: "no-conflict-markers" }]) {
          expect((await call("bash_check", other)).result?.isError).toBe(true);
        }
        await checked(0);
        expect((await call("bash_check", check)).result?.isError).toBe(true);
        return '{"answer":"The saved script passed syntax validation, without executing it."}';
      } finally { await close(); }
    } catch (error) {
      if (!signal.aborted) errors.push(error);
      throw error;
    }
  };
  const domain = new AssistantDomain(root, crypto, (scope) => service.assistantOwner(scope), {
    ask, probe: async () => ({ available: true, message: "ready" }),
  }, assistantExecutor(service), undefined, undefined, undefined,
    (scope, owner) => service.assistantWorkingDirectory(scope, owner), undefined, createDeferredActionExecutor(service));
  const receipts = (chat: AssistantChat) => chat.messages.at(-1)?.receipts?.map(entry => JSON.parse(entry));
  const failed = { operation: "bash_check", ...check, exitCode: 2 };
  const saved = { operation: "workspace_replace", path, written: true };
  const passed = { operation: "bash_check", ...check, exitCode: 0 };
  try {
    const { id } = await service.addProject(project);
    const profile = await domain.saveConnection(connection);
    let chat = await domain.open(id, profile.id);
    chat = await domain.send(chat.handle, chat.generation, {
      question: "Check repair.sh for Bash syntax errors and repair the same script if necessary; do not execute it.",
      intent: "screen.help", operationMode: "auto", attachments: [],
    }, randomUUID());
    expect(errors).toEqual([]);
    const review = interactionId(chat);
    expect(chat.interaction).toMatchObject({ status: "waiting", kind: "action", permission: { label: "workspace_replace", path } });
    expect(chat.interaction).toMatchObject({ permission: { automatic: true, followUpCheck: "shell-syntax" } });
    expect(receipts(chat)).toEqual([failed]);
    expect(write).not.toHaveBeenCalled();
    expect(await readFile(join(project, path), "utf8")).toBe(wouldExecute + "\n" + broken);

    chat = await domain.resolveInteraction(chat.handle, chat.generation, review, { kind: "action", allow: true });
    expect(chat.interaction?.status).toBe("ready");
    expect(receipts(chat)).toEqual([failed, saved]);
    expect(await readFile(join(project, path), "utf8")).toBe(wouldExecute + "\n" + fixed);

    chat = await domain.continueInteraction(chat.handle, chat.generation, review, randomUUID());
    expect(errors).toEqual([]);
    expect(chat.interaction).toBeUndefined();
    expect(chat.messages.at(-1)?.text).toBe("The saved script passed syntax validation, without executing it.");
    expect(receipts(chat)).toEqual([failed, saved, passed]);
    const toolActivity = chat.messages.at(-1)?.toolActivity ?? [];
    expect(toolActivity.filter(({ receipt }) => receipt).map(({ name, state }) => [name, state])).toEqual([
      ["bash_check", "failed"], ["workspace_replace", "completed"], ["bash_check", "completed"],
    ]);
    expect(write).toHaveBeenCalledOnce();
    expect(await readFile(join(project, otherPath), "utf8")).toBe("exit 0\n");
    await expect(lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    releaseRead();
    read.mockRestore();
    domain.dispose();
    await service.dispose();
  }
});

it("checks the newly created pipeline via a real Bash MCP call after the file review", async () => {
  const { HostService } = await import("../src/host/service");
  const { NodeRunner } = await import("../src/host/process");
  const { createDeferredActionExecutor } = await import("../src/host/assistant/deferred-actions");
  const project = join(root, "project"), home = join(root, "home");
  const executable = join(root, "fake-goga"), log = join(root, "create-checks.log");
  const stem = "created-fixture", path = `.goga/pipelines/${stem}.yml`;
  const text = "name: Created fixture\ndescription: Fixture validation\n---\n- name: report\n  title: Report\n";
  const create = { kind: "file.create", path, text, check: "pipeline-info" };
  const saved = { operation: "file.create", path, created: true };
  const checked = { operation: "bash", path, check: "pipeline-info", exitCode: 0, stageCount: 1, stageIds: ["report"] };
  await mkdir(home);
  await mkdir(join(project, ".goga", "pipelines"), { recursive: true });
  await writeFile(join(root, "expected-pipeline.yml"), text);
  await writeFile(log, "");
  await writeFile(executable, [
    "#!/bin/sh",
    'printf "%s\\n" "$$" >> ../create-checks.log',
    `[ "$#" = 3 ] && [ "$1" = pipeline ] && [ "$2" = ${stem} ] && [ "$3" = --info ] || exit 91`,
    '/usr/bin/cmp -s "../expected-pipeline.yml" ".goga/pipelines/$2.yml" || exit 92',
    "printf '%s\\n' 'name: Created fixture' 'description: Fixture validation' '' '---' '* report:' '    title: Report'",
  ].join("\n") + "\n", { mode: 0o700 });

  const runner = new NodeRunner(10_000, { HOME: home, XDG_CONFIG_HOME: home });
  const runBytes = runner.commandBytes.bind(runner);
  const launches = vi.spyOn(runner, "commandBytes").mockImplementation(request => {
    expect(request.cwd).toBe(project);
    if (request.executable === executable) expect(request.args).toEqual(["pipeline", stem, "--info"]);
    else {
      expect(request.executable).toBe("/bin/bash");
      expect(request.args.slice(-2)).toEqual([executable, stem]);
    }
    return runBytes(request);
  });
  const service = new HostService({ home, dataDir: join(root, "host"), runner, goga: executable,
    shellPath: async () => "/usr/bin:/bin" });
  const created = vi.spyOn(service, "assistantCreateWorkspaceFile");
  const errors: unknown[] = [];
  let turns = 0;
  const ask: AgentTransport["ask"] = async (_profile, prompt, _memory, signal, tools) => {
    try {
      const turn = ++turns;
      const { call, catalog, close } = await openRepairMcp(prompt, tools, signal);
      try {
        if (turn === 1) {
          expect(catalog).toContain("propose_action");
          const { result } = await call("propose_action", create);
          expect(result?.isError).toBeUndefined();
          expect(JSON.parse(result.content[0].text)).toMatchObject({ state: "waiting" });
          return await waitUntilClosed(signal);
        }

        expect(turn).toBe(2);
        expect(catalog).toContain("bash");
        const continuation = JSON.parse(prompt.question.split("Desktop continuation data: ")[1]);
        expect(continuation.result).toEqual({ status: "completed", receipt: JSON.stringify(saved) });
        expect(await readFile(log, "utf8")).toBe("");
        const args = { command: `goga pipeline ${stem} --info` };
        const { result } = await call("bash", args);
        expect(result?.isError).toBeUndefined();
        expect(JSON.parse(result.content[0].text)).toEqual(checked);
        expect((await call("bash", args)).result?.isError).toBe(true);
        return '{"answer":"Created and verified the report stage."}';
      } finally { await close(); }
    } catch (error) {
      if (!signal.aborted) errors.push(error);
      throw error;
    }
  };
  const domain = new AssistantDomain(root, crypto, (scope) => service.assistantOwner(scope), {
    ask, probe: async () => ({ available: true, message: "ready" }),
  }, assistantExecutor(service), undefined, undefined, undefined,
    (scope, owner) => service.assistantWorkingDirectory(scope, owner), undefined, createDeferredActionExecutor(service));
  const receipts = (chat: AssistantChat) => chat.messages.at(-1)?.receipts?.map(entry => JSON.parse(entry));
  try {
    const { id } = await service.addProject(project);
    const profile = await domain.saveConnection(connection);
    let chat = await domain.open(id, profile.id);
    chat = await domain.send(chat.handle, chat.generation, {
      question: "Create the agreed created-fixture pipeline with a report stage, then check its saved revision.",
      intent: "project.document.catalog.pipeline", attachments: [],
    }, randomUUID());
    expect(errors).toEqual([]);
    const review = interactionId(chat);
    expect(chat.interaction).toMatchObject({ kind: "action", status: "waiting",
      permission: { label: "file.create", path, check: "pipeline-info", followUpCheck: "pipeline-info" } });
    await expect(lstat(join(project, path))).rejects.toMatchObject({ code: "ENOENT" });
    expect(launches).not.toHaveBeenCalled();

    chat = await domain.resolveInteraction(chat.handle, chat.generation, review, { kind: "action", allow: true });
    expect(chat.interaction?.status).toBe("ready");
    expect(await readFile(join(project, path), "utf8")).toBe(text);
    expect(await readFile(log, "utf8"), "approval must save only").toBe("");
    expect(receipts(chat)).toEqual([saved]);
    await domain.resolveInteraction(chat.handle, chat.generation, review, { kind: "action", allow: true });

    chat = await domain.continueInteraction(chat.handle, chat.generation, review, randomUUID());
    expect(errors).toEqual([]);
    expect(chat.interaction).toBeUndefined();
    expect(chat.messages.at(-1)?.text).toBe("Created and verified the report stage.");
    expect(receipts(chat)).toEqual([saved, checked]);
    expect(chat.messages.at(-1)?.toolActivity?.map(({ name, state }) => [name, state])).toEqual([
      ["propose_action", "completed"], ["file.create", "completed"], ["bash", "completed"],
    ]);
    expect(await readFile(log, "utf8")).toMatch(/^\d+\n$/);
    expect(launches.mock.calls.map(([request]) => request.executable)).toEqual(["/bin/bash"]);
    expect(created).toHaveBeenCalledOnce();
  } finally {
    domain.dispose();
    await service.dispose();
  }
});
