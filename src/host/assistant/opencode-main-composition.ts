import { setTimeout as delay } from "node:timers/promises";
import type { AssistantAPI, AssistantAttachment } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { scopeRefSchema, type ScopeRef } from "../../shared/context";
import { topicContextRefSchema, type TopicContextRef } from "../../shared/worktrees";
import type { TerminalPresetCrypto } from "../terminal-preset-store";
import type { OpenCodeRuntimeFactory, OpenCodeRuntimeInput } from "./opencode-runtime";
import { hasKnownAssistantCredential } from "./redaction";
import { createNativeOpenCodeReplies, desktopErrorBlockPrefix, type NativeOpenCodeContext } from "./opencode-native-replies";
import { createAssistantReplyRouter, openCodeChatGPTPrincipal, savedOpenCodeChatGPT, type SavedChatGPT } from "./opencode-reply-routing";
import { createOpenCodeVault, openCodeStorageKey } from "./opencode-vault";
import type { AssistantDemoAccess } from "./demo-access";

type TopicOwner = { owner: string; checkOwner(): Promise<void> };
const catalogueWaitMs = 1_500;
const catalogueFreshMs = 5 * 60_000;
const catalogueFailureMs = 30_000;
// Leave room under the independent 2 MiB request envelope and checkpoint
// limits. Passing capacity hints never increases those boundary limits.
const maximumSDKContextWindow = 128_000;
type ModelWindows = ReadonlyMap<string, number>;
type ModelCatalogue = { expires: number; load: Promise<ModelWindows> };
type DirectOwner = TopicOwner & { workdir: NonNullable<OpenCodeRuntimeInput["directWorkspace"]> };
type WorkspaceBinding =
  | { kind: "projected"; scope: TopicContextRef }
  | { kind: "direct"; scope: ScopeRef|null; workdir: DirectOwner["workdir"] };
type RuntimeToolOptions = Pick<OpenCodeRuntimeInput,
  "directWorkspace" | "projectShell" | "workspace" | "projectedFile" | "shellForProjection" | "pipelineInfo">;

interface OpenCodeComposition {
  home: string;
  crypto: TerminalPresetCrypto;
  owner(scope: TopicContextRef): Promise<TopicOwner>;
  accessToken(account: string, signal: AbortSignal): Promise<string>;
  accountLinked?(account: string): Promise<boolean>;
  demoAccess?(scope: ScopeRef): Promise<AssistantDemoAccess | undefined>;
  /** Only an explicitly qualified, bundled build may provide admission. */
  select(scope: TopicContextRef, profile: Readonly<SavedChatGPT>): boolean | Promise<boolean>;
  topicTools?(scope: TopicContextRef, signal: AbortSignal): Promise<Pick<OpenCodeRuntimeInput, "pipelineInfo">>;
  workspace?(scope: TopicContextRef, signal: AbortSignal): Promise<NonNullable<OpenCodeRuntimeInput["workspace"]>>;
  project?(scope: TopicContextRef, selectedFile: string, signal: AbortSignal): Promise<
    Pick<OpenCodeRuntimeInput, "projectedFile" | "shellForProjection">
  >;
  /** Runtime selection belongs to the production or test bootstrap, with no implicit fallback. */
  start: OpenCodeRuntimeFactory;
  /** Enabled only by the qualified bundled SDK bootstrap; not Docker. */
  nativeModes?: boolean;
  /** The direct SDK is a separate selection, never a fallback on failure.
   * The production bootstrap opts in only after integrated qualification. */
  direct?: {
    bind(scope: ScopeRef): Promise<DirectOwner>;
    bindApplication?(): Promise<DirectOwner>;
    projectShell?(scope: ScopeRef, owner: string, workdir: DirectOwner["workdir"], signal: AbortSignal):
      Promise<NonNullable<OpenCodeRuntimeInput["projectShell"]>>;
    loadDiagnostic?(scope: ScopeRef|null, owner: string, ref: string, signal: AbortSignal):
      Promise<Readonly<{ text: string; isCurrent(): boolean }> | undefined>;
    /** Admission, not a health check. Once admitted, a runner failure is an
     * error on that route; it must never make this return false. */
    select(scope: ScopeRef, profile: Readonly<SavedChatGPT>): boolean | Promise<boolean>;
    start: OpenCodeRuntimeFactory;
  };
}

/** Main composition root; neither preload, context attachments nor a model can
 * select a worker, supply an account credential, or identify a different owner. */
export function composeOpenCodeAssistant(legacy: AssistantAPI, input: OpenCodeComposition) {
  const direct = input.direct;
  if (direct && input.nativeModes !== true) throw Error("Direct OpenCode requires the native SDK");
  const store = createOpenCodeVault(input.home, input.crypto);
  const bindings = new WeakMap<NativeOpenCodeContext, {
    account: string;
    model: string;
    key: string;
    workspace: WorkspaceBinding;
  }>();
  const changed = () => Error(t("assistantHost.changed"));
  const retiring = new Set<string>();
  const workers = new Map<string, Set<AbortController>>();
  const catalogues = new Map<string, ModelCatalogue>();
  async function contextWindow(account: string, model: string, signal: AbortSignal) {
    if (!input.nativeModes || !legacy.listChatGPTModels) return;
    const list = legacy.listChatGPTModels.bind(legacy);
    const now = Date.now();
    for (const [id, catalogue] of catalogues) {
      if (catalogue.expires <= now) catalogues.delete(id);
    }
    let catalogue = catalogues.get(account);
    if (!catalogue) {
      const load = Promise.resolve().then(async () => {
        const windows = new Map<string, number>();
        try {
          for (const { id, contextWindowTokens } of await list(account)) {
            if (typeof contextWindowTokens === "number" &&
                Number.isSafeInteger(contextWindowTokens) && contextWindowTokens >= 8_192)
              windows.set(id, Math.min(maximumSDKContextWindow, contextWindowTokens));
          }
          entry.expires = Date.now() + catalogueFreshMs;
          return windows;
        } catch {
          // A list failure isn't an inference failure. Keep the conservative
          // SDK fallback and don't re-query the account on every turn.
          entry.expires = Date.now() + catalogueFailureMs;
          return new Map<string, number>();
        }
      });
      const entry: ModelCatalogue = { expires: Infinity, load };
      catalogues.set(account, entry);
      catalogue = entry;
    }
    const windows = await Promise.race([catalogue.load, delay(catalogueWaitMs, undefined, { signal, ref: false })]);
    signal.throwIfAborted();
    return windows?.get(model);
  }
  function retire(account: string) {
    catalogues.delete(account);
    for (const worker of workers.get(account) ?? []) worker.abort();
  }
  async function checkAccount(account: string) {
    if (retiring.has(account) || (input.accountLinked && !await input.accountLinked(account)) || retiring.has(account))
      throw changed();
  }
  async function profile(id: string) {
    const connection = (await legacy.listConnections()).find((row) => row.id === id);
    if (!savedOpenCodeChatGPT(connection)) throw changed();
    return connection;
  }
  function binding(context: NativeOpenCodeContext) {
    const value = bindings.get(context);
    if (!value) throw changed();
    return value;
  }
  const freezeScope = (scope: ScopeRef): ScopeRef =>
    typeof scope === "string" ? scope : Object.freeze(scope);
  const native = createNativeOpenCodeReplies({
    store,
    nativeModes: input.nativeModes === true,
    stockExecution: !!direct,
    async loadDiagnostic(context, ref, signal): Promise<AssistantAttachment | undefined> {
      const workspace = binding(context).workspace;
      if (workspace.kind !== "direct" || !direct?.loadDiagnostic) return;
      await context.revalidate();
      signal.throwIfAborted();
      const report = await direct.loadDiagnostic(workspace.scope, context.owner, ref, signal);
      await context.revalidate();
      signal.throwIfAborted();
      if (!report?.isCurrent() || typeof report.text !== "string" || !report.text ||
          Buffer.byteLength(report.text) > 12 * 1024 || hasKnownAssistantCredential(report.text)) return;
      return { kind:"desktop-error", title:t("assistantErrors.diagnosisAttachment"), text:report.text };
    },
    async authorize(raw, id) {
      const connection = await profile(id);
      const principal = openCodeChatGPTPrincipal(connection);
      let scopeOwner: TopicOwner;
      let workspace: WorkspaceBinding;
      if (direct) {
        const scope = raw === null ? null : freezeScope(scopeRefSchema.parse(raw));
        const bound = scope === null ? await direct.bindApplication?.() : await direct.bind(scope);
        if (!bound) throw changed();
        scopeOwner = bound;
        workspace = { kind: "direct", scope, workdir: Object.freeze({ ...bound.workdir }) };
      } else {
        const scope = Object.freeze(topicContextRefSchema.parse(raw));
        scopeOwner = await input.owner(scope);
        workspace = { kind: "projected", scope };
      }
      const context = Object.freeze({
        owner: scopeOwner.owner,
        principal,
        ...(workspace.kind === "direct" && direct?.loadDiagnostic && { nativeDiagnostics: true as const }),
        ...(workspace.kind === "direct" && workspace.scope === null && { applicationDiagnostics:true as const }),
        async revalidate() {
          if (openCodeChatGPTPrincipal(await profile(id)) !== principal)
            throw changed();
          await checkAccount(connection.chatGPTAccountId);
          await scopeOwner.checkOwner();
        },
      });
      await context.revalidate();
      bindings.set(context, Object.freeze({
        account: connection.chatGPTAccountId,
        model: connection.model,
        workspace,
        key: openCodeStorageKey(context.owner, principal, id),
      }));
      return context;
    },
    async start(context, sessionId, parent, selectedFile, turnOptions) {
      const chosen = binding(context);
      const local = new AbortController();
      const signal = AbortSignal.any([parent, local.signal]);
      const owned = workers.get(chosen.account) ?? new Set<AbortController>();
      owned.add(local);
      workers.set(chosen.account, owned);
      const release = () => {
        owned.delete(local);
        if (!owned.size && workers.get(chosen.account) === owned) workers.delete(chosen.account);
      };
      const owner = async () => {
        signal.throwIfAborted();
        await context.revalidate();
        signal.throwIfAborted();
      };
      let nativeState: OpenCodeRuntimeInput["nativeState"];
      try {
        await owner();
        nativeState = sessionId === undefined ? undefined : {
          sessionId, bytes: await store.loadNativeProfile(chosen.key, sessionId),
        };
        await owner();
        let tools: RuntimeToolOptions;
        let start: OpenCodeRuntimeFactory;
        if (chosen.workspace.kind === "direct") {
          if (!direct) throw changed();
          start = direct.start;
          tools = { directWorkspace: chosen.workspace.workdir };
        } else {
          const { scope } = chosen.workspace;
          start = input.start;
          const workspace = await input.workspace?.(scope, signal);
          const project = workspace || selectedFile === undefined ? undefined : await input.project?.(scope, selectedFile, signal);
          if (!workspace && selectedFile !== undefined && project?.projectedFile?.relative !== selectedFile) throw changed();
          tools = { ...project, ...(await input.topicTools?.(scope, signal)), ...(workspace && {workspace}) };
        }
        await owner();
        const token = await input.accessToken(chosen.account, signal);
        await owner();
        const contextWindowTokens = await contextWindow(chosen.account, chosen.model, signal);
        await owner();
        const appDiagnostics = chosen.workspace.kind === "direct" && chosen.workspace.scope === null;
        if (chosen.workspace.kind === "direct" && chosen.workspace.scope !== null && direct?.projectShell) {
          const { scope, workdir } = chosen.workspace;
          tools.projectShell = await direct.projectShell(scope, context.owner, workdir, signal);
          await owner();
        }
        // The binding, not the selected Desktop pane, determines the show.
        // This worker is renewed even when it resumes an existing session ID.
        let demoAccess: AssistantDemoAccess | undefined;
        if (input.demoAccess && chosen.workspace.kind === "direct" && chosen.workspace.scope !== null && !turnOptions?.plan) {
          demoAccess = await input.demoAccess(chosen.workspace.scope);
          await owner();
        }
        const worker = await start({
          ...tools,
          ...(demoAccess && { demoAccess }),
          owner,
          model: chosen.model,
          ...(contextWindowTokens !== undefined && { contextWindowTokens }),
          token,
          ...(!appDiagnostics && turnOptions?.questions && { questions: true as const }),
          ...((appDiagnostics || turnOptions?.plan) && { plan: true as const }),
          ...(appDiagnostics && { applicationDiagnostics: true as const }),
          ...(!appDiagnostics && chosen.workspace.kind === "direct" && turnOptions?.auto && { auto: true as const }),
          ...(nativeState && { nativeState }),
        }, signal);
        return {
          ...worker,
          session: {
            ...worker.session,
            async prompt(blocks, callbacks) {
              // The command recorder masks its environment before storage.
              // Recheck the ordinary prompt egress using the same local
              // credentials this runtime already resolved, never a second lookup.
              const error = blocks.find(block => block.type === "text" && block.text.startsWith(desktopErrorBlockPrefix));
              if (error?.type === "text") {
                const secrets = [token, ...(tools.projectShell?.secrets ?? [])].filter(Boolean);
                if (secrets.some(secret => {
                  const forms = [secret, JSON.stringify(secret).slice(1, -1)];
                  try { forms.push(encodeURIComponent(secret)); } catch { /* literal forms still checked */ }
                  return forms.some(value => error.text.includes(value));
                })) throw Error(t("assistantErrors.diagnoseMissing"));
              }
              return worker.session.prompt(blocks, callbacks);
            },
          },
          async close() {
            try { await worker.close(); } finally { release(); }
          },
          async checkpoint(key, phaseSignal) {
            if (key !== chosen.key) throw changed();
            phaseSignal.throwIfAborted();
            await owner();
            const id = worker.session.sessionId;
            const phase = await store.nativeCheckpoint(key, id);
            const bytes = await worker.captureNativeState(phaseSignal);
            try {
              await owner();
              phaseSignal.throwIfAborted();
              await store.stageNativeProfile(key, id, phase, bytes);
            } finally {
              bytes.fill(0);
            }
          },
        };
      } catch (error) {
        release();
        throw error;
      } finally {
        nativeState?.bytes.fill(0);
      }
    },
    async forget(context, sessionId) {
      await context.revalidate();
      return store.forgetNativeProfile(binding(context).key, sessionId);
    },
  });
  const assistant = createAssistantReplyRouter(legacy, {
    backend: native,
    projectedEdits: !direct && (typeof input.workspace === "function" || typeof input.project === "function"),
    stockExecution: !!direct,
    workspaceTools: !!direct || typeof input.workspace === "function",
    nativeModes: input.nativeModes,
    select(raw, profile) {
      if (direct) {
        if (raw === null) return !!direct.bindApplication;
        const scope = scopeRefSchema.safeParse(raw);
        return scope.success && direct.select(freezeScope(scope.data), profile);
      }
      const scope = topicContextRefSchema.safeParse(raw);
      return scope.success && input.select(Object.freeze(scope.data), profile);
    },
  });
  const signOut = assistant.signOutChatGPTAccount;
  if (signOut) assistant.signOutChatGPTAccount = async (id) => {
    if (retiring.has(id)) throw changed();
    retiring.add(id);
    retire(id);
    try { return await signOut(id); } finally { retiring.delete(id); }
  };
  return {
    assistant,
    async dispose() {
      // Retire waiting approvals before aborting their worker signal.
      const closing = native.dispose();
      for (const account of workers.keys()) retire(account);
      catalogues.clear();
      await closing;
    },
  };
}
