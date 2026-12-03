import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, readdir, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { ClaudeAcpResponse } from "../src/host/assistant/claude-acp-response";
import { AssistantDomain, type AgentTransport } from "../src/host/assistant/domain";
import { createDeferredActionExecutor } from "../src/host/assistant/deferred-actions";
import { AssistantRequestNotSentError } from "../src/host/assistant/inference-error";
import { assistantExecutor } from "../src/host/assistant/tools";
import { assistantTransportTurnPolicy, encodeAssistantACPPrompt } from "../src/host/assistant/transport";
import {
  createFocusedDesktopDiagnosticReader, DesktopDiagnosticsJournal, desktopDiagnosticOwner,
} from "../src/host/desktop-diagnostics";
import { DesktopStateStore } from "../src/host/desktop-state";
import { CommandExitError, type Runner } from "../src/host/process";
import { HostService } from "../src/host/service";
import { LEGACY_CLAUDE_ACCOUNT_ID, type AssistantQuestionAnswer } from "../src/shared/assistant";

const crypto = {
  seal: (plain: string) => Buffer.from(plain).toString("base64"),
  open: (sealed: string) => Buffer.from(sealed, "base64").toString(),
};
const check = "test -f goga/commands/build/__init__.py";
const cause = "ModuleNotFoundError: No module named 'goga.commands.build'";
const plan = {
  mode: "binary",
  prompt: "Согласовать план исправления?",
  context: "## План\n\nПроверить происхождение пакета, восстановить отсутствующий модуль и проверить импорт.",
  options: [],
  allowCustom: true,
} as const;

const cases: { label: string; mode?: "auto" | "plan"; answer: AssistantQuestionAnswer; planAccepted: boolean;
  clarify?: true; custom?: true; autonomous?: true }[] = [
  { label: "review, Yes", answer: { action: "accept", optionIds: ["yes"] }, planAccepted: true },
  { label: "Auto, No", mode: "auto", answer: { action: "accept", optionIds: ["no"] }, planAccepted: false },
  { label: "review, custom", answer: { action: "accept", text: "Проверь ещё Git." }, planAccepted: false },
  { label: "review, Yes to a clarification", answer: { action: "accept", optionIds: ["yes"] }, planAccepted: false, clarify: true },
  { label: "Custom GLM, Yes", answer: { action: "accept", optionIds: ["yes"] }, planAccepted: true, custom: true },
  { label: "Custom GLM in Plan, Yes", mode: "plan", answer: { action: "accept", optionIds: ["yes"] }, planAccepted: true, custom: true },
  { label: "Custom GLM in Auto + Autonomous", mode: "auto", answer: { action: "decline" },
    planAccepted: false, custom: true, autonomous: true },
];
it.each(cases)(
  "uses the normal mode and tool catalog for the exact goga schema failure ($label)",
  async ({ mode, answer, planAccepted, clarify, custom, autonomous }) => {
    const root = await mkdtemp(join(await realpath(tmpdir()), "goga-claude-schema-acceptance-"));
    const home = join(root, "home"), workspace = join(root, "project"), dataDir = join(root, "data");
    const scope = "schema-diagnosis-fixture";
    const src = join(workspace, "CODEMANIFEST");
    const original = "description: schema diagnosis fixture\n";
    const command = vi.fn<Runner["command"]>(async (_exe, args, cwd) => {
      expect(args).toEqual(["schema"]);
      expect(cwd).toBe(workspace);
      throw new CommandExitError("goga schema exited", 1, "untrusted stdout", cause + "\n");
    });
    const journal = new DesktopDiagnosticsJournal();
    const host = new HostService({
      home, dataDir, diagnostics: journal,
      runner: { command, start: vi.fn(), kill: vi.fn() },
    });
    const patch = vi.spyOn(host, "assistantReplaceWorkspace");
    const create = vi.spyOn(host, "assistantCreateWorkspaceFile");
    const bash = vi.fn<NonNullable<Parameters<typeof createDeferredActionExecutor>[1]>>(
      async (wd, _shell, requested, signal, readOnly) => {
        signal.throwIfAborted();
        expect(wd.path).toBe(workspace);
        expect(requested).toBe(check);
        expect(!!readOnly).toBe(mode === "plan");
        const exists = await stat(join(workspace, "goga", "commands", "build", "__init__.py"))
          .then(info => info.isFile(), error => {
            if (error.code === "ENOENT") return false;
            throw error;
          });
        return { stdout: "", stderr: "", exitCode: exists ? 0 : 1 };
      },
    );
    let selectedRef = "";
    const decision = clarify ? { ...plan, prompt: "Это рабочая копия?" } : plan;
    const visibleReply = planAccepted ? "План согласован. Файлы не изменены." : "План не согласован. Файлы не изменены.";
    const question = "Найди причину этого сбоя, не повторяя Refresh. Согласуй план до правок.";
    const existingBadge = { kind: "fragment", title: "Existing badge", text: "An independent file fragment" };
    let normalCatalog: unknown;
    let normalSystem: string;
    let firstBinding: unknown;
    let normal = true;
    const previousChat = "Unrelated earlier chat marker";
    const diagnosis = "read_desktop_diagnostics";
    const read = vi.fn(createFocusedDesktopDiagnosticReader(journal));
    const ask = vi.fn<AgentTransport["ask"]>(async (_profile, prompt, _memory, signal, offered) => {
      const policy = assistantTransportTurnPolicy(prompt, offered, false);
      expect(prompt.operationMode).toBe(mode);
      expect(prompt.autonomous).toBe(autonomous);
      if (normal) {
        normalCatalog = policy.tools?.list;
        expect(normalCatalog).toBeDefined();
        normalSystem = policy.system;
        firstBinding = prompt.claudeSession?.binding;
        if (!custom) {
          expect(firstBinding).toBeDefined();
          prompt.claudeSession!.stage({ ownerKey: "a".repeat(64), sessionId: randomUUID() });
        }
        return JSON.stringify({ answer: previousChat });
      }
      expect(normalCatalog).toEqual(policy.tools?.list);
      expect(policy.system).toBe(normalSystem);
      expect(policy.system).not.toContain(diagnosis);
      expect(policy.system).toContain('"$GD_GOGA_BIN" lint');
      expect(policy.system).toContain("does not prove schema generation succeeds");
      expect(prompt.claudeSession?.binding).toEqual(firstBinding);
      if (!custom) expect(prompt.claudeSession?.previous).toMatchObject({ ownerKey: "a".repeat(64) });
      const continuing = ask.mock.calls.length === 3;
      if (continuing) {
        expect(ask).toHaveBeenCalledTimes(3);
        expect(prompt.question).toContain("Desktop continuation data:");
        expect(prompt.question).not.toContain('"repairPlanAccepted"');
      }
      expect(read).toHaveBeenCalledTimes(continuing ? 0 : 1);
      const diagnosticPacket = await encodeAssistantACPPrompt(prompt, _memory, signal, "ordinary screen guide",
        undefined, [], !!prompt.claudeSession?.previous);
      const encoded = JSON.parse(diagnosticPacket);
      expect(encoded).toMatchObject({
        sectionGuide: "ordinary screen guide",
        attachments: [existingBadge, expect.objectContaining({ kind: "desktop-error" })],
      });
      expect(encoded).not.toHaveProperty("diagnosticView");
      expect(JSON.parse(encoded.attachments[1].text)).toMatchObject({
        invocation: { kind: "request", method: "readOverviewSchema", command: { kind: "command", program: "goga", args: ["schema"] } },
        observedFailure: { code: "command-exit", exitCode: 1, stderr: { text: expect.stringContaining(cause) } },
      });
      expect(diagnosticPacket).not.toContain("sibling-attempt");
      expect(diagnosticPacket).not.toContain("untrusted stdout");
      if (continuing) {
        const response = new ClaudeAcpResponse();
        response.push("fixture-progress", "Сверяю результат.");
        response.push("fixture-final", JSON.stringify({ answer: visibleReply }));
        return response.finish();
      }
      expect(diagnosticPacket).not.toContain(selectedRef);
      const catalog = policy.tools?.list.map(tool => tool.name) ?? [];
      expect(catalog).toContain("bash");
      expect(catalog.includes("ask_desktop_user")).toBe(!autonomous);
      expect(catalog).toEqual(expect.arrayContaining(["workspace_read", "workspace_list"]));
      expect(catalog.includes("propose_action")).toBe(mode !== "plan");
      expect(await policy.tools!.call("bash", { command: check })).toMatchObject({
        operation: "bash", command: check, exitCode: 1,
      });
      if (autonomous) return "Проверка выполнена; файлы не изменены.";
      expect(await policy.tools!.call("ask_desktop_user", decision)).toMatchObject({
        id: expect.any(String), state: "waiting",
      });
      return JSON.stringify({ answer: "Жду согласования." });
    });
    const transport = {
      ask, supportsClaudeNativeSessions: true, supportsUserQuestions: true, supportsDesktopDiagnosticTools: true,
      supportsClaudeCustomDiagnostics: true,
      probe: async () => ({ available: true, message: "fixture" }),
    };
    const domain = new AssistantDomain(home, crypto, (scopeRef) => host.assistantOwner(scopeRef), transport,
    assistantExecutor(host), undefined, undefined, undefined,
    (scopeRef, owner) => host.assistantWorkingDirectory(scopeRef, owner), undefined,
    createDeferredActionExecutor(host, bash), read,
    async id => id === LEGACY_CLAUDE_ACCOUNT_ID);

    try {
      await mkdir(home);
      await mkdir(workspace);
      await writeFile(src, original);
      const state = new DesktopStateStore(home, dataDir);
      await state.addProject({ id: scope, name: "Schema diagnosis fixture", path: workspace });
      // One synthetic invocation produces the initial failure. From here on,
      // opening / answering the investigation must never call it again.
      try {
        await host.readOverviewSchema(scope);
        throw new Error("Expected the synthetic goga schema failure");
      } catch (error) {
        // HostService presents a translated, redacted error; its attached
        // diagnostic must still come from the original CommandExitError.
        expect(error).toBeInstanceOf(Error);
        selectedRef = (await host.recordDesktopFailure(scope, "readOverviewSchema", error))!;
      }
      expect(selectedRef).toBeTruthy();
      const owner = desktopDiagnosticOwner(scope, await host.assistantOwner(scope))!;
      journal.finish(journal.begin({ owner, operationKey: "desktop.request", origin: "background" }), {
        phase: "execute", outcome: "failed", errorCode: "operation-failed",
        invocation: { kind: "request", method: "readOverviewFile", target: "sibling-attempt.md" },
        observedFailure: { code: "not-found" },
      });

      const profile = await domain.saveConnection(custom ? {
        name: "GLM-5.4", agent: "claude", auth: "claude-custom", claudeCustomAuth: "bearer",
        endpoint: "https://model.provider.example/anthropic", model: "glm-5.4",
      } : {
        name: "Claude acceptance fixture", agent: "claude", auth: "claude-account",
        endpoint: "", model: "", claudeNativeAccountId: LEGACY_CLAUDE_ACCOUNT_ID,
      });
      const chat = await domain.open(scope, profile.id);
      const context = {
        question, intent: "screen.help" as const, locale: "ru" as const, attachments: [],
        ...(mode && { operationMode: mode }),
        ...(autonomous && { autonomous }),
      };
      await domain.send(chat.handle, chat.generation, context, randomUUID());
      normal = false;
      read.mockClear();
      const token = randomUUID();
      const send = domain.send(chat.handle, chat.generation, {
        ...context, attachments: [existingBadge], diagnosticRef: selectedRef,
      }, token);
      void send.catch(() => {});
      const firstEvent = await Promise.race([
        send.then(() => "unexpected-completion" as const),
        vi.waitFor(async () => (await domain.permissions(chat.handle, chat.generation)).find(p => p.label === "bash")
          ?? Promise.reject(new Error("No Bash approval card")), { timeout: 2500 }),
      ]);
      expect(firstEvent).toMatchObject({
        label: "bash", mutates: mode !== "plan", bashPreview: "command",
        detail: expect.stringContaining(check),
      });
      if (firstEvent === "unexpected-completion") throw new Error("Diagnostic completed without Bash review");
      const progress = await domain.progress(chat.handle, chat.generation, token);
      expect(JSON.parse(progress?.errorDetails ?? "null")).toMatchObject({
        invocation: { command: { program: "goga", args: ["schema"] } },
        observedFailure: { stderr: { text: expect.stringContaining(cause) } },
      });
      expect(await domain.progress(chat.handle, chat.generation, randomUUID())).toBeNull();
      expect(await domain.progress(chat.handle, chat.generation, token, progress!.revision)).toBeNull();
      expect(firstEvent.automatic).toBe(mode === "auto" ? true : undefined);
      expect(bash).not.toHaveBeenCalled();
      expect(await readFile(src, "utf8")).toBe(original);
      await domain.decide(chat.handle, chat.generation, firstEvent.id, true);
      const parked = await send;
      if (autonomous) {
        expect(parked.interaction).toBeUndefined();
        expect(parked.messages.at(-1)?.text).toContain("Проверка выполнена");
        expect(bash).toHaveBeenCalledOnce();
        expect(command).toHaveBeenCalledOnce();
        expect(await readFile(src, "utf8")).toBe(original);
        return;
      }
      expect(parked.interaction).toMatchObject({
        kind: "question", status: "waiting",
        question: { mode: "binary", prompt: decision.prompt, context: decision.context },
      });
      expect(parked.interaction).not.toHaveProperty("focusedDiagnostic");
      expect(parked.messages.at(-1)?.toolActivity).toEqual(expect.arrayContaining([
        expect.objectContaining({ name: "bash", state: "failed" }),
      ]));
      expect(parked.messages.at(-2)?.attachments).toEqual([existingBadge,
        expect.objectContaining({ kind: "desktop-error", text: expect.stringContaining(cause) })]);
      expect(patch).not.toHaveBeenCalled();
      expect(create).not.toHaveBeenCalled();
      expect(await readdir(workspace)).toEqual(["CODEMANIFEST"]);

      await domain.resolveInteraction(chat.handle, chat.generation, parked.interaction!.id, {
        kind: "question", answer,
      });
      read.mockClear();
      const final = await domain.continueInteraction(chat.handle, chat.generation, parked.interaction!.id);
      expect(final.messages.at(-1)?.text).toBe(visibleReply);
      expect(final.messages.at(-1)?.toolActivity?.filter(tool => tool.name === "bash")).toHaveLength(1);
      expect(JSON.stringify(final)).not.toContain(selectedRef);
      expect(bash).toHaveBeenCalledOnce();
      expect(command).toHaveBeenCalledOnce();
      expect(await readFile(src, "utf8")).toBe(original);
      expect(await readdir(workspace)).toEqual(["CODEMANIFEST"]);
    } finally {
      domain.dispose();
      await host.dispose();
      await rm(root, { recursive: true, force: true });
    }
  },
  15_000,
);

it("retries a Claude request that never left Desktop with the vetted error and other attachments intact", async () => {
  const root = await mkdtemp(join(await realpath(tmpdir()), "goga-claude-diagnosis-retry-"));
  const owner = JSON.stringify(["local","general"]);
  const journal = new DesktopDiagnosticsJournal();
  const selected = journal.finish(journal.begin({ owner:desktopDiagnosticOwner(null,owner)!,
    operationKey:"desktop.request", origin:"user" }), {
    phase:"execute", outcome:"failed", errorCode:"operation-failed",
    invocation:{kind:"request",method:"showAppWindow"}, observedFailure:{code:"permission-denied"},
  })!;
  const read = vi.fn(createFocusedDesktopDiagnosticReader(journal));
  const ask = vi.fn<AgentTransport["ask"]>()
    .mockRejectedValueOnce(new AssistantRequestNotSentError("Fixture offline before dispatch"))
    .mockResolvedValueOnce("Read the recorded failure.");
  const createTools = vi.fn(() => { throw Error("the ordinary application chat must not expose workspace tools"); });
  const domain = new AssistantDomain(root,crypto,async () => owner,{
    ask, supportsDesktopDiagnosticTools:true,
    probe:async () => ({available:true,message:"fixture"}),
  },createTools,undefined,undefined,undefined,undefined,undefined,undefined,read);
  try {
    const connection = await domain.saveConnection({name:"Claude fixture",agent:"claude",auth:"claude-custom",
      endpoint:"https://models.example.org/anthropic", model:"fixture"});
    const chat = await domain.open(null,connection.id);
    const badge = {kind:"fragment",title:"Keep this badge",text:"Context from the user"};
    const pending = await domain.send(chat.handle,chat.generation,{
      question:"Investigate this error without repeating it", intent:"screen.help",
      attachments:[badge],diagnosticRef:selected.errorRef,
    });
    expect(pending.retry).toBeDefined();
    expect(ask).toHaveBeenCalledOnce();
    const result = await domain.retry(chat.handle,chat.generation,pending.retry!.id);
    expect(result.messages.at(-1)?.text).toBe("Read the recorded failure.");
    expect(result.messages.filter(row=>row.role==="user")).toHaveLength(1);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(read).toHaveBeenCalledOnce();
    const first = ask.mock.calls[0][1];
    const second = ask.mock.calls[1][1];
    expect(second.attachments).toEqual([badge,expect.objectContaining({kind:"desktop-error",
      text:expect.stringContaining(selected.attemptId)})]);
    expect(second.attachments).toEqual(first.attachments);
    expect(second).not.toHaveProperty("diagnosticRef");
    expect(createTools).not.toHaveBeenCalled();
  } finally {
    domain.dispose();
    await rm(root,{recursive:true,force:true});
  }
});
