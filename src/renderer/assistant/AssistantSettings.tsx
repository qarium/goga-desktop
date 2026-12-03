import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import { isAssistantApiCredentialName, isAssistantConnectionVariable } from "../../shared/assistant-environment";
import {
  LEGACY_CLAUDE_ACCOUNT_ID,
  type AssistantAgent,
  type AssistantChatGPTAccount,
  type AssistantConnection,
  type AssistantConnectionInput,
} from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { cleanEvidence } from "./compose";
import { AssistantArchives } from "./Archives";

import {
  names,
  apiEndpoint,
  apiKeyName,
  isCustomServerMode,
  isCustomServerUrl,
  agentModes,
  existingMode,
  modeLabel,
  chatGPTSelectedModel,
  claudeNativeAccountDisplayName,
  claudeNativeModelAvailable,
  modelReasoningEfforts,
  type ChatGPTCatalog,
  type ClaudeNativeModelCatalog,
  type Form,
  type Mode,
  type Variable,
} from "./connection-form-model";
import { ConnectionFields } from "./AssistantConnectionFields";
import { ChatGPTAccounts } from "./ChatGPTAccounts";
import {
  ClaudeNativeAccountCard,
  claudeNativeStatusText,
  useClaudeNativeAccount,
} from "./ClaudeNativeAccount";
type Status = { kind: "ready" | "attention"; message: string };
const cleanMessage = (e: unknown) =>
  cleanEvidence(
    (e instanceof Error ? e.message : String(e))
      .replace(/^Error invoking remote method '[^']+':\s*(?:Error:\s*)?/, "")
      .replace(/^ChatGPTSignInError:\s*/, ""),
  ).slice(0, 700);

export function AssistantSettings() {
  const api = window.goga.assistant;
  const claudeAccount = useClaudeNativeAccount(api);
  const nativeClaude =
    claudeAccount.available && claudeAccount.status?.state !== "unsupported";
  const browser = Boolean(
    api?.listChatGPTAccounts &&
    api.signInChatGPTAccount &&
    api.listChatGPTModels,
  );
  const [rows, setRows] = useState<AssistantConnection[]>([]);
  const [savedLocked, setSavedLocked] = useState<boolean | undefined>(() =>
    api?.savedConnectionsLocked && api.unlockSavedConnections
      ? undefined
      : false,
  );
  const [unlockError, setUnlockError] = useState("");
  const lockNoticeId = useId();
  const [statuses, setStatuses] = useState<Record<string, Status>>({});
  const [accounts, setAccounts] = useState<AssistantChatGPTAccount[]>([]);
  const [accountsLoading, setAccountsLoading] = useState(browser);
  const [accountLookupError, setAccountLookupError] = useState("");
  const [accountActionError, setAccountActionError] = useState("");
  const [accountsAttempt, setAccountsAttempt] = useState(0);
  const [accountInfo, setAccountInfo] = useState("");
  const [confirmSignOut, setConfirmSignOut] = useState<string>();
  const [signingIn, setSigningIn] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [catalogResult, setCatalogResult] = useState<{
    accountId: string;
    attempt: number;
    catalog: ChatGPTCatalog;
  }>();
  const [catalogAttempt, setCatalogAttempt] = useState(0);
  const [claudeModelCatalogResult, setClaudeModelCatalogResult] = useState<{
    accountId: string;
    attempt: number;
    catalog: ClaudeNativeModelCatalog;
  }>();
  const [claudeModelCatalogAttempt, setClaudeModelCatalogAttempt] = useState(0);
  const [form, setForm] = useState<Form>();
  const [source, setSource] = useState<AssistantConnection>();
  const [vars, setVars] = useState<Variable[]>([]);
  const [del, setDel] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState("");
  const [formError, setFormError] = useState("");
  const live = useRef(true),
    lock = useRef(false),
    pendingLink = useRef(false),
    nextRow = useRef(0);
  const id = source?.id;
  const originalClaudeAccountId =
    source?.auth === "claude-account"
      ? (source.claudeNativeAccountId ?? LEGACY_CLAUDE_ACCOUNT_ID)
      : undefined;
  const linkedClaudeAccounts = claudeAccount.accounts.filter(
    ({ state }) => state === "connected",
  );
  const claudeAccountsReady =
    !claudeAccount.loading && !claudeAccount.listError && !claudeAccount.action;
  const selectedClaudeAccountId =
    form?.claudeNativeAccountId ||
    (!originalClaudeAccountId &&
    claudeAccountsReady &&
    linkedClaudeAccounts.length === 1
      ? linkedClaudeAccounts[0].id
      : "");
  const claudeModelAccountId =
    form?.mode === "claude-account" &&
    api?.listClaudeNativeModels &&
    claudeAccountsReady &&
    linkedClaudeAccounts.some(({ id }) => id === selectedClaudeAccountId)
      ? selectedClaudeAccountId
      : "";
  const claudeModelCatalog: ClaudeNativeModelCatalog | undefined =
    !claudeModelAccountId
      ? undefined
      : claudeModelCatalogResult?.accountId === claudeModelAccountId &&
          claudeModelCatalogResult.attempt === claudeModelCatalogAttempt
        ? claudeModelCatalogResult.catalog
        : { state: "loading" };
  const claudeOptionsReady =
    nativeClaude &&
    (!form?.model ||
      claudeNativeModelAvailable(claudeModelCatalog, form.model)) &&
    (!claudeAccount.multiple ||
      (!!selectedClaudeAccountId &&
        (selectedClaudeAccountId === originalClaudeAccountId ||
          (claudeAccountsReady &&
            linkedClaudeAccounts.some(
              ({ id }) => id === selectedClaudeAccountId,
            )))));
  const linkedAccounts = accounts.filter((account) => account.linked);
  const onlyLinkedAccountId =
    !accountsLoading && linkedAccounts.length === 1 ? linkedAccounts[0].id : "";
  const modelAccountId =
    form?.mode === "chatgpt" &&
    accounts.some(
      (account) => account.linked && account.id === form.chatGPTAccountId,
    )
      ? form.chatGPTAccountId
      : "";
  const catalog =
    catalogResult?.accountId === modelAccountId &&
    catalogResult.attempt === catalogAttempt
      ? catalogResult.catalog
      : undefined;
  const selectedModel = chatGPTSelectedModel(catalog, form?.model);
  const chatGPTOptionsReady =
    !!modelAccountId &&
    !!selectedModel &&
    (!form?.reasoningEffort ||
      modelReasoningEfforts(selectedModel).includes(form.reasoningEffort));
  const row = (name = "", stored = false, secret = stored): Variable => ({
    id: ++nextRow.current,
    name,
    value: "",
    stored,
    visible: false,
    secret,
  });
  const updateVar = (id: number, update: Partial<Variable>) =>
    setVars((xs) => xs.map((x) => (x.id === id ? { ...x, ...update } : x)));

  useEffect(() => {
    live.current = true;
    void api?.listConnections().then(
      (x) => {
        if (live.current) setRows(x);
      },
      (e) => {
        if (live.current) setInfo(cleanMessage(e));
      },
    );
    if (api?.savedConnectionsLocked && api.unlockSavedConnections)
      void api.savedConnectionsLocked().then(
        (locked) => {
          if (live.current) setSavedLocked(locked);
        },
        (e) => {
          if (live.current) {
            setSavedLocked(true);
            setUnlockError(cleanMessage(e));
          }
        },
      );
    return () => {
      live.current = false;
      if (pendingLink.current)
        void api?.cancelChatGPTAccountSignIn?.().catch(() => {});
    };
  }, [api]);
  useEffect(() => {
    if (!browser || savedLocked !== false || !api?.listChatGPTAccounts) return;
    let current = true;
    setAccountsLoading(true);
    setAccountLookupError("");
    void api
      .listChatGPTAccounts()
      .then(
        (value) => {
          if (current) setAccounts(value);
        },
        (error) => {
          if (current) setAccountLookupError(cleanMessage(error));
        },
      )
      .finally(() => {
        if (current) setAccountsLoading(false);
      });
    return () => {
      current = false;
    };
  }, [api, browser, savedLocked, accountsAttempt]);

  useEffect(() => {
    if (
      id ||
      !onlyLinkedAccountId ||
      form?.mode !== "chatgpt" ||
      form.chatGPTAccountId
    )
      return;
    // Prime only a new, unbound connection. Multiple accounts and saved
    // bindings always retain the user's choice.
    setForm((current) =>
      current?.mode === "chatgpt" && !current.chatGPTAccountId
        ? { ...current, chatGPTAccountId: onlyLinkedAccountId }
        : current,
    );
  }, [id, onlyLinkedAccountId, form?.mode, form?.chatGPTAccountId]);

  useEffect(() => {
    if (!modelAccountId || !api?.listChatGPTModels) {
      setCatalogResult(undefined);
      return;
    }
    let current = true;
    const update = (catalog: ChatGPTCatalog) => {
      if (current)
        setCatalogResult({
          accountId: modelAccountId,
          attempt: catalogAttempt,
          catalog,
        });
    };
    update({ state: "loading" });
    void api.listChatGPTModels(modelAccountId).then(
      (models) => update({ state: "ready", models }),
      (error) => update({ state: "error", message: cleanMessage(error) }),
    );
    return () => {
      current = false;
    };
  }, [api, modelAccountId, catalogAttempt]);
  useEffect(() => {
    if (!claudeModelAccountId || !api?.listClaudeNativeModels) {
      setClaudeModelCatalogResult(undefined);
      return;
    }
    let current = true;
    const update = (catalog: ClaudeNativeModelCatalog) => {
      if (current)
        setClaudeModelCatalogResult({
          accountId: claudeModelAccountId,
          attempt: claudeModelCatalogAttempt,
          catalog,
        });
    };
    update({ state: "loading" });
    void api.listClaudeNativeModels(claudeModelAccountId).then(
      (models) => update({ state: "ready", models }),
      () => update({ state: "error" }),
    );
    return () => {
      current = false;
    };
  }, [api, claudeModelAccountId, claudeModelCatalogAttempt]);
  if (!api) return null;
  function chooseMode(next: AssistantAgent, mode: Mode) {
    if (!form) return;
    const base =
      source?.agent === next && existingMode(source) === mode
        ? source
        : undefined;
    setForm({
      ...form,
      agent: next,
      mode,
      endpoint:
        mode === "api"
          ? apiEndpoint(next)
          : mode === "local" || isCustomServerMode(mode)
            ? (base?.endpoint ??
              (form.agent === next && form.mode === mode ? form.endpoint : ""))
            : "",
      chatGPTAccountId:
        mode === "chatgpt" ? (base?.chatGPTAccountId ?? "") : "",
      claudeNativeAccountId:
        mode === "claude-account" && base
          ? (base.claudeNativeAccountId ?? LEGACY_CLAUDE_ACCOUNT_ID)
          : "",
      reasoningEffort: mode === "chatgpt" ? base?.reasoningEffort : undefined,
      claudeCustomAuth:
        mode === "claude-custom" ? base?.claudeCustomAuth : undefined,
      model:
        mode === "claude-account" || mode === "chatgpt"
          ? (base?.model ?? "")
          : (base?.model ??
            (form.agent === next &&
            form.mode !== "chatgpt" &&
            form.mode !== "claude-account" &&
            !isCustomServerMode(form.mode) &&
            !isCustomServerMode(mode)
              ? form.model
              : "")),
    });
    setVars((xs) =>
      xs
        .filter(
          (x) => x.name !== "OPENAI_API_KEY" && x.name !== "ANTHROPIC_API_KEY",
        )
        .concat(
          (base?.envKeys ?? [])
            .filter((x) => x === "OPENAI_API_KEY" || x === "ANTHROPIC_API_KEY")
            .map((x) => row(x, true)),
        ),
    );
    setFormError("");
  }
  function changeEndpoint(endpoint: string) {
    if (!form) return;
    if (
      isCustomServerMode(form.mode) &&
      form.endpoint.trim() !== endpoint.trim()
    ) {
      // A key entered or saved for a previous address does not follow the URL.
      setVars((xs) => xs.filter((x) => x.name !== apiKeyName(form.agent)));
      setFormError("");
    }
    setForm({ ...form, endpoint });
  }
  function begin(c?: AssistantConnection) {
    const agent = c?.agent ?? "codex";
    const mode = c
      ? existingMode(c)
      : (agentModes(agent, browser, nativeClaude)[0] ?? "api");
    setSource(c);
    setVars((c?.envKeys ?? []).map((key) => row(key, true, c?.secretEnvKeys?.includes(key) ?? true)));
    setForm({
      name: c?.name ?? "",
      agent,
      mode,
      endpoint: c?.endpoint ?? (mode === "api" ? apiEndpoint(agent) : ""),
      chatGPTAccountId: c?.chatGPTAccountId ?? "",
      claudeNativeAccountId:
        mode === "claude-account" && c
          ? (c.claudeNativeAccountId ?? LEGACY_CLAUDE_ACCOUNT_ID)
          : "",
      reasoningEffort: mode === "chatgpt" ? c?.reasoningEffort : undefined,
      claudeCustomAuth:
        mode === "claude-custom" ? c?.claudeCustomAuth : undefined,
      model: c?.model ?? "",
    });
    setDel(undefined);
    setInfo("");
    setFormError("");
  }
  async function perform(
    action: () => Promise<void>,
    onError: (text: string) => void,
  ) {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setInfo("");
    try {
      await action();
    } catch (e) {
      if (live.current) onError(cleanMessage(e));
    } finally {
      lock.current = false;
      if (live.current) setBusy(false);
    }
  }
  function clearForm() {
    setForm(undefined);
    setSource(undefined);
    setFormError("");
    setVars([]);
  }
  function changed(saved?: AssistantConnection, removed?: string) {
    if (live.current)
      setRows((old) =>
        removed
          ? old.filter((c) => c.id !== removed)
          : saved
            ? old.some((c) => c.id === saved.id)
              ? old.map((c) => (c.id === saved.id ? saved : c))
              : [...old, saved]
            : old,
      );
    window.dispatchEvent(new Event("goga-assistant-connections"));
  }
  function unlockSaved() {
    if (!api?.unlockSavedConnections) return;
    setUnlockError("");
    void perform(async () => {
      const unlocked = await api.unlockSavedConnections!();
      if (!live.current) return;
      setRows(unlocked);
      setSavedLocked(false);
      changed();
    }, setUnlockError);
  }
  function updateAccount(account: AssistantChatGPTAccount) {
    setAccounts((old) =>
      old.some((item) => item.id === account.id)
        ? old.map((item) => (item.id === account.id ? account : item))
        : [...old, account],
    );
    const affected = new Set(
      rows
        .filter((row) => row.chatGPTAccountId === account.id)
        .map((row) => row.id),
    );
    setStatuses((old) =>
      Object.fromEntries(
        Object.entries(old).filter(([key]) => !affected.has(key)),
      ),
    );
    setRows((old) =>
      old.map((row) =>
        row.chatGPTAccountId === account.id
          ? { ...row, chatGPTLinked: account.linked }
          : row,
      ),
    );
    window.dispatchEvent(new Event("goga-assistant-connections"));
  }

  function signInAccount(accountId?: string) {
    if (!api?.signInChatGPTAccount || savedLocked !== false || accountsLoading)
      return;
    setAccountActionError("");
    setAccountInfo("");
    setConfirmSignOut(undefined);
    void perform(async () => {
      pendingLink.current = true;
      setSigningIn(true);
      try {
        const account = accountId
          ? await api.signInChatGPTAccount!(accountId)
          : await api.signInChatGPTAccount!();
        if (!live.current) return;
        updateAccount(account);
        if (!account.linked)
          setAccountActionError(t("assistant.chatGPTNotLinked"));
        else if (modelAccountId === account.id) setCatalogAttempt((n) => n + 1);
      } finally {
        pendingLink.current = false;
        if (live.current) {
          setSigningIn(false);
          setCancelling(false);
        }
      }
    }, setAccountActionError);
  }

  function cancelAccountSignIn() {
    if (!pendingLink.current || cancelling || !api?.cancelChatGPTAccountSignIn)
      return;
    setCancelling(true);
    void api.cancelChatGPTAccountSignIn().catch((error) => {
      if (!live.current) return;
      setAccountActionError(cleanMessage(error));
      setCancelling(false);
    });
  }

  function signOutAccount(accountId: string) {
    if (!api?.signOutChatGPTAccount || confirmSignOut !== accountId) return;
    const account = accounts.find(
      (item) => item.id === accountId && item.linked,
    );
    if (!account) return;
    setAccountActionError("");
    setAccountInfo("");
    void perform(async () => {
      const result = await api.signOutChatGPTAccount!(accountId);
      if (!live.current) return;
      updateAccount({ ...account, linked: false });
      setConfirmSignOut(undefined);
      setAccountInfo(
        t(
          result.remoteRevoked
            ? "assistant.chatGPTSignOutDone"
            : "assistant.chatGPTSignOutLocal",
        ),
      );
    }, setAccountActionError);
  }

  function input(f: Form): AssistantConnectionInput {
    if (f.mode === "claude-account") {
      return {
        ...(id ? { id } : {}),
        agent: "claude",
        auth: "claude-account",
        name: f.name.trim(),
        endpoint: "",
        model: f.model,
        ...(claudeAccount.multiple
          ? { claudeNativeAccountId: selectedClaudeAccountId }
          : {}),
      };
    }
    if (isCustomServerMode(f.mode) && !isCustomServerUrl(f.endpoint.trim()))
      throw Error(t("assistant.customServerUrlError"));
    const patch: Record<string, string | null> = Object.create(null);
    const seen = new Set<string>();
    const marked: string[] = [];
    for (const item of vars) {
      if (!item.name && !item.value) continue;
      if (!isAssistantConnectionVariable(item.name) || seen.has(item.name))
        throw Error(t("assistant.envInvalid"));
      seen.add(item.name);
      if (item.value || !item.stored) patch[item.name] = item.value;
      if (item.secret && !isAssistantApiCredentialName(item.name)) marked.push(item.name);
    }
    for (const old of source?.envKeys ?? [])
      if (!seen.has(old)) patch[old] = null;
    const previous = (source?.secretEnvKeys ?? source?.envKeys ?? [])
      .filter((key) => !isAssistantApiCredentialName(key)).sort();
    marked.sort();
    const changeMarks = JSON.stringify(previous) !== JSON.stringify(marked) ||
      Object.keys(patch).some((key) => !isAssistantApiCredentialName(key));
    return {
      ...(id ? { id } : {}),
      agent: f.agent,
      name: f.name.trim() || (f.mode === "chatgpt" ? names[f.agent] : ""),
      endpoint: f.mode === "chatgpt" ? "" : f.endpoint.trim(),
      model: f.model.trim(),
      ...(f.mode === "chatgpt"
        ? {
            auth: "chatgpt" as const,
            chatGPTAccountId: f.chatGPTAccountId,
            ...(f.reasoningEffort
              ? { reasoningEffort: f.reasoningEffort }
              : {}),
          }
        : isCustomServerMode(f.mode)
          ? {
              auth: f.mode,
              ...(f.mode === "claude-custom" && f.claudeCustomAuth
                ? { claudeCustomAuth: f.claudeCustomAuth }
                : {}),
            }
          : {}),
      ...(Object.keys(patch).length ? { envPatch: patch } : {}),
      ...(changeMarks ? { secretEnvKeys: marked } : {}),
    };
  }
  function submit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (
      !api ||
      !form ||
      form.agent === "cursor" ||
      (form.mode === "claude-account" && !claudeOptionsReady) ||
      (form.mode === "chatgpt" && (!browser || !chatGPTOptionsReady))
    )
      return;
    setFormError("");
    void perform(async () => {
      const request = input(form);
      const saved = await api.saveConnection(request);
      if (
        id &&
        source &&
        (request.agent !== source.agent ||
          request.auth !== source.auth ||
          request.claudeCustomAuth !== source.claudeCustomAuth ||
          request.claudeNativeAccountId !== source.claudeNativeAccountId ||
          request.endpoint !== source.endpoint ||
          request.chatGPTAccountId !== source.chatGPTAccountId ||
          request.model !== source.model ||
          request.reasoningEffort !== source.reasoningEffort ||
          request.envPatch)
      ) {
        setStatuses((old) => {
          if (!old[id]) return old;
          const next = { ...old };
          delete next[id];
          return next;
        });
      }
      if (live.current) {
        // Production always returns the updated row. Refresh for older preload test doubles.
        if (saved) changed(saved);
        else {
          setRows(await api.listConnections());
          changed();
        }
      }
      if (live.current) clearForm();
    }, setFormError);
  }

  return (
    <section className="assistant-settings">
      <header>
        <div>
          <h3>{t("assistant.connections")}</h3>
        </div>
        {!form && (
          <button type="button" onClick={() => begin()} disabled={busy}>
            {t("assistant.add")}
          </button>
        )}
      </header>
      {savedLocked && (
        <section className="assistant-connection-callout">
          <p id={lockNoticeId}>{t("assistant.savedConnectionsLockedNotice")}</p>
          <button type="button" disabled={busy} onClick={unlockSaved}>
            {t("assistant.unlockSavedConnections")}
          </button>
          {unlockError && <p role="alert">{unlockError}</p>}
        </section>
      )}
      {browser && (
        <ChatGPTAccounts
          accounts={accounts}
          locked={savedLocked !== false}
          lockNotice={savedLocked ? lockNoticeId : undefined}
          loading={
            savedLocked === undefined || (!savedLocked && accountsLoading)
          }
          busy={busy}
          signingIn={signingIn}
          cancelling={cancelling}
          confirmSignOut={confirmSignOut}
          error={accountActionError || accountLookupError}
          retryable={!!accountLookupError}
          info={accountInfo}
          canCancel={!!api.cancelChatGPTAccountSignIn}
          canSignOut={!!api.signOutChatGPTAccount}
          onSignIn={signInAccount}
          onCancelSignIn={cancelAccountSignIn}
          onConfirmSignOut={setConfirmSignOut}
          onSignOut={signOutAccount}
          onRetry={() => {
            setAccountActionError("");
            setAccountsAttempt((n) => n + 1);
          }}
        />
      )}
      {claudeAccount.available &&
        claudeAccount.status?.state !== "unsupported" && (
          <ClaudeNativeAccountCard
            account={claudeAccount}
            api={api}
            busy={busy}
            showInstaller={
              form?.agent !== "claude" || form.mode === "claude-account"
            }
          />
        )}
      <div className="assistant-connection-list">
        {rows.map((r) => {
          const mode = existingMode(r);
          const status = statuses[r.id];
          const linked = accounts.find(
            (account) => account.id === r.chatGPTAccountId,
          );
          const linkedClaudeIndex =
            mode === "claude-account" && claudeAccount.multiple
              ? claudeAccount.accounts.findIndex(
                  ({ id }) =>
                    id ===
                    (r.claudeNativeAccountId ?? LEGACY_CLAUDE_ACCOUNT_ID),
                )
              : -1;
          const linkedClaude = claudeAccount.accounts[linkedClaudeIndex];
          const claudeStatus = !claudeAccount.multiple
            ? claudeNativeStatusText(
                claudeAccount.status ??
                  (claudeAccount.available
                    ? undefined
                    : { state: "unsupported" }),
              )
            : claudeAccount.status?.state === "unsupported" ||
                claudeAccount.status?.state === "runtime-required"
              ? claudeNativeStatusText(claudeAccount.status)
              : claudeAccount.listError
                ? t("assistant.claudeNativeAccountsFailed")
                : linkedClaude
                  ? t("assistant.claudeNativeBoundStatus", {
                      name: claudeNativeAccountDisplayName(
                        linkedClaude,
                        linkedClaudeIndex,
                      ),
                      status: claudeNativeStatusText(linkedClaude),
                    })
                  : claudeAccount.loading
                    ? claudeNativeStatusText(undefined)
                    : t("assistant.claudeNativeAccountUnavailable");
          return (
            <article
              className="assistant-connection-card"
              key={r.id}
              aria-label={r.name}
            >
              <div className="assistant-settings-row">
                <div className="assistant-connection-label">
                  <strong>{r.name}</strong>
                  <small>
                    {names[r.agent]} · {modeLabel(r.agent, mode)}
                    {r.model ? " · " + r.model : ""}
                  </small>
                </div>
                <div className="assistant-connection-actions">
                  {r.agent !== "cursor" && mode !== "claude-account" && (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void perform(
                          async () => {
                            const v = await api.checkConnection(r.id);
                            if (live.current)
                              setStatuses((old) => ({
                                ...old,
                                [r.id]: {
                                  kind: v.available ? "ready" : "attention",
                                  message: v.message,
                                },
                              }));
                          },
                          (message) =>
                            setStatuses((old) => ({
                              ...old,
                              [r.id]: { kind: "attention", message },
                            })),
                        )
                      }
                    >
                      {t("assistant.checkAdapter")}
                    </button>
                  )}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => begin(r)}
                  >
                    {t("assistant.edit")}
                  </button>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setDel(r.id)}
                  >
                    {t("assistant.removeConnection")}
                  </button>
                </div>
              </div>
              <p
                className="assistant-connection-status"
                data-kind={status?.kind}
                role={status ? "status" : undefined}
              >
                {mode === "claude-account"
                  ? claudeStatus
                  : (status?.message ??
                    (r.agent === "cursor"
                      ? t("assistant.cursorUnavailable")
                      : mode === "chatgpt"
                        ? (linked?.linked ?? r.chatGPTLinked)
                          ? linked?.label
                            ? t("assistant.chatGPTLinked", {
                                account: cleanEvidence(linked.label),
                              })
                            : t("assistant.chatGPTAccountReady")
                          : r.chatGPTLinked === false ||
                              linked?.linked === false
                            ? t("assistant.chatGPTNotLinked")
                            : t("assistant.chatGPTNeedsCheck")
                        : t("assistant.adapterUnchecked")))}
              </p>
              {del === r.id && (
                <div className="assistant-connection-delete">
                  <p>{t("assistant.removeConfirm")}</p>
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() => setDel(undefined)}
                  >
                    {t("assistant.cancel")}
                  </button>{" "}
                  <button
                    type="button"
                    disabled={busy}
                    onClick={() =>
                      void perform(
                        async () => {
                          await api.removeConnection(r.id);
                          changed(undefined, r.id);
                          if (live.current) {
                            setDel(undefined);
                            if (id === r.id) clearForm();
                          }
                        },
                        (message) =>
                          setStatuses((old) => ({
                            ...old,
                            [r.id]: { kind: "attention", message },
                          })),
                      )
                    }
                  >
                    {t("assistant.removeConnection")}
                  </button>
                </div>
              )}
            </article>
          );
        })}
      </div>
      {form && (
        <form className="assistant-connection-form" onSubmit={submit}>
          <h4>{id ? t("assistant.editConnection") : t("assistant.add")}</h4>
          <ConnectionFields
            form={form}
            vars={vars}
            busy={busy}
            browser={browser}
            nativeClaude={nativeClaude}
            refreshClaudeAccount={() => claudeAccount.refresh()}
            claudeAccounts={
              claudeAccount.multiple ? claudeAccount.accounts : undefined
            }
            claudeAccountsReady={claudeAccountsReady}
            selectedClaudeAccountId={selectedClaudeAccountId}
            originalClaudeAccountId={originalClaudeAccountId}
            claudeModelCatalog={claudeModelCatalog}
            retryClaudeModels={() => setClaudeModelCatalogAttempt((n) => n + 1)}
            accounts={accounts}
            accountLinked={!!modelAccountId}
            catalog={catalog}
            retryCatalog={() => setCatalogAttempt((n) => n + 1)}
            reauthorize={() => modelAccountId && signInAccount(modelAccountId)}
            setForm={setForm}
            chooseMode={chooseMode}
            changeEndpoint={changeEndpoint}
            updateVar={updateVar}
            addVariable={(name, value = "") => {
              const added = { ...row(name), value };
              setVars((xs) => [...xs, added]);
            }}
            removeVariable={(id) =>
              setVars((xs) => xs.filter((x) => x.id !== id))
            }
          />
          {formError && (
            <p className="error" role="alert">
              {formError}
            </p>
          )}
          <div className="assistant-connection-actions">
            <button type="button" disabled={busy} onClick={clearForm}>
              {t("assistant.cancel")}
            </button>
            {form.agent !== "cursor" && (
              <button
                className="primary"
                disabled={
                  busy ||
                  (form.mode === "claude-account" && !claudeOptionsReady) ||
                  (form.mode === "chatgpt" &&
                    (!browser || !chatGPTOptionsReady))
                }
              >
                {t("assistant.save")}
              </button>
            )}
          </div>
        </form>
      )}
      {savedLocked === false && <AssistantArchives api={api} />}
      {info && <p role="status">{info}</p>}
    </section>
  );
}
