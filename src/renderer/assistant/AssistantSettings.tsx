import { useAssistantScreenView } from "./active-screen-view";
import { useEffect, useId, useRef, useState, type FormEvent } from "react";
import {
  claudeAuthTokenName,
  isAssistantApiCredentialName,
  isAssistantConnectionVariable,
} from "../../shared/assistant-environment";
import {
  LEGACY_CLAUDE_ACCOUNT_ID,
  isClaudeCustomEffortValue, isCustomReasoningEffortValue, isAssistantCodexReasoningEffort,
  isAssistantClaudeEffort,
  type AssistantAgent,
  type AssistantChatGPTAccount,
  type AssistantClaudeNativeModel,
  type AssistantConnection,
  type AssistantConnectionInput,
} from "../../shared/assistant";
import { claudeModelEfforts } from "../../shared/assistant-claude-effort";
import { ArrowLeft, Plus } from "lucide-react";
import { LoadingState } from "../LoadingBoundary";
import { TopicModal } from "../TopicsCommon";
import { ConnectionListRow } from "./ConnectionListRow";
import { AssistantAccountsSection } from "./AssistantAccountsSection";
import {
  AssistantSettingsNav,
  type SettingsPage,
} from "./AssistantSettingsPages";
import { RuntimeImport } from "./RuntimeImport";
import { t } from "../../shared/i18n";
import { cleanEvidence } from "./compose";
import { ConnectionSkills, SkillLibrary } from "./AssistantSkills";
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
  connectionModelError,
  unchangedAccountModel,
  claudeNativeAccountDisplayName,
  claudeNativeModelAvailable,
  modelReasoningEfforts,
  type ChatGPTCatalog,
  type ClaudeNativeModelCatalog,
  type Form,
  type Mode,
  type Variable,
} from "./connection-form-model";
import { useClaudeCustomEfforts } from "./use-claude-custom-efforts";
import { ConnectionFields } from "./AssistantConnectionFields";
import { ChatGPTAccounts } from "./ChatGPTAccounts";
import {
  ClaudeNativeAccountCard,
  claudeAccountConnectAction,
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
  const [rowsLoaded, setRowsLoaded] = useState(false);
  const [rowsError, setRowsError] = useState("");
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
  const [page, setPage] = useState<SettingsPage>("connections");
  const [leaveFor, setLeaveFor] = useState<SettingsPage>();
  const [dirty, setDirty] = useState(false);
  const draftGeneration = useRef(0);
  const [claudeBinding, setClaudeBinding] = useState<{
    owner: number;
    before: Set<string>;
    id?: string;
  }>();
  const [source, setSource] = useState<AssistantConnection>();
  const [vars, setVars] = useState<Variable[]>([]);
  const [del, setDel] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [info, setInfo] = useState("");
  const [formError, setFormError] = useState("");
  const [showModelError, setShowModelError] = useState(false);
  const modelError = form && connectionModelError(form);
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
  // Query session options only for a specifically selected Account model.
  // A failed capability probe must not discard the usable model catalogue.
  const catalogRows =
    claudeModelCatalog?.state === "ready" ? claudeModelCatalog.models : undefined;
  const selectedRow = catalogRows?.find((row) => row.id === form?.model);
  const probeModel = selectedRow && !selectedRow.efforts ? selectedRow.id : "";
  const [effortProbe, setEffortProbe] = useState<{
    account: string;
    model: string;
    catalog: readonly AssistantClaudeNativeModel[];
    rows?: readonly AssistantClaudeNativeModel[];
  }>();
  useEffect(() => {
    if (!api?.listClaudeNativeModels || !claudeModelAccountId || !catalogRows || !probeModel)
      return;
    let current = true;
    const update = (rows?: readonly AssistantClaudeNativeModel[]) => {
      if (current)
        setEffortProbe({ account: claudeModelAccountId, model: probeModel, catalog: catalogRows, rows });
    };
    void api.listClaudeNativeModels(claudeModelAccountId, probeModel).then(update, () => update());
    return () => { current = false; };
  }, [api, claudeModelAccountId, probeModel, catalogRows]);
  const effortRows = selectedRow?.efforts
    ? catalogRows
    : effortProbe?.account === claudeModelAccountId &&
        effortProbe.model === probeModel &&
        effortProbe.catalog === catalogRows
      ? effortProbe.rows
      : undefined;
  const customEffort = useClaudeCustomEfforts(
    api?.getClaudeCustomEffortCapabilities, form, source, vars, draftGeneration.current,
  );
  const claudeEfforts = form?.mode === "claude-account" ? claudeModelEfforts(form.mode, form.model.trim(), effortRows) : [];
  const manualEffort = form?.mode === "claude-custom" ? form.claudeEffort
    : form?.mode === "codex-custom" ? form.reasoningEffort : undefined;
  const customEffortInvalid = !!manualEffort && !isCustomReasoningEffortValue(manualEffort);
  const sameModel = unchangedAccountModel(form, source, selectedClaudeAccountId);
  const keepClaudeModel = !!claudeModelAccountId && sameModel && !catalogRows?.length;
  const claudeOptionsReady =
    nativeClaude &&
    (!form?.model || keepClaudeModel ||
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
  const keepChatGPTModel = !!modelAccountId && sameModel &&
    (catalog?.state !== "ready" || !catalog.models.length);
  const chatGPTOptionsReady =
    keepChatGPTModel ||
    (!!modelAccountId && !!selectedModel &&
      (!form?.reasoningEffort ||
        modelReasoningEfforts(selectedModel).some(level => level === form.reasoningEffort)));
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
        if (live.current) {
          setRows(x);
          setRowsLoaded(true);
          setRowsError("");
        }
      },
      (e) => {
        if (live.current) {
          setRowsError(cleanMessage(e));
          setRowsLoaded(true);
        }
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
  useEffect(() => {
    if (!claudeBinding || !claudeAccountsReady) return;
    if (claudeBinding.owner === draftGeneration.current) {
      const matches = claudeAccount.accounts.filter(
        (a) =>
          a.state === "connected" &&
          (claudeBinding.id
            ? a.id === claudeBinding.id
            : !claudeBinding.before.has(a.id)),
      );
      // Older bridges return only a status. Never infer identity by row order or email.
      if (matches.length === 1) {
        const accountId = matches[0].id;
        setForm((current) =>
          current?.mode === "claude-account" &&
          current.claudeNativeAccountId !== accountId
            ? { ...current, claudeNativeAccountId: accountId, model: "", claudeEffort: undefined }
            : current,
        );
        setDirty(true);
      }
    }
    setClaudeBinding(undefined);
  }, [claudeBinding, claudeAccountsReady, claudeAccount.accounts]);

  const publicPage = page !== "archive" && (page !== "skills" || api?.assistantSkillFolders) ? page : undefined;
  useAssistantScreenView("settings", api ? publicPage : undefined);
  if (!api) return null;
  function chooseMode(next: AssistantAgent, mode: Mode) {
    if (!form) return;
    setShowModelError(false);
    ++draftGeneration.current;
    setClaudeBinding(undefined);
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
      reasoningEffort: mode === "chatgpt" || mode === "codex-custom" ? base?.reasoningEffort : undefined,
      claudeEffort: mode === "claude-account" || mode === "claude-custom" ? base?.claudeEffort : undefined,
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
          (x) => !isAssistantApiCredentialName(x.name) && x.name !== claudeAuthTokenName,
        )
        .concat(
          (base?.envKeys ?? [])
            .filter(isAssistantApiCredentialName)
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
      setVars((xs) => xs.filter((x) =>
        x.name !== apiKeyName(form.agent) && x.name !== claudeAuthTokenName));
      setFormError("");
    }
    setForm({ ...form, endpoint });
  }
  function begin(c?: AssistantConnection) {
    setShowModelError(false);
    ++draftGeneration.current;
    setDirty(false);
    setPage("connections");
    const agent = c?.agent ?? "codex";
    const mode = c
      ? existingMode(c)
      : (agentModes(agent, browser, nativeClaude)[0] ?? "api");
    setSource(c);
    setVars(
      (c?.envKeys ?? []).map((key) =>
        row(key, true, c?.secretEnvKeys?.includes(key) ?? true),
      ),
    );
    setForm({
      name: c?.name ?? "",
      systemPrompt: c?.systemPrompt ?? "",
      skillExclusions: c?.skillExclusions,
      agent,
      mode,
      endpoint: c?.endpoint ?? (mode === "api" ? apiEndpoint(agent) : ""),
      chatGPTAccountId: c?.chatGPTAccountId ?? "",
      claudeNativeAccountId:
        mode === "claude-account" && c
          ? (c.claudeNativeAccountId ?? LEGACY_CLAUDE_ACCOUNT_ID)
          : "",
      reasoningEffort: mode === "chatgpt" || mode === "codex-custom" ? c?.reasoningEffort : undefined,
      claudeEffort: mode === "claude-account" || mode === "claude-custom" ? c?.claudeEffort : undefined,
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
    ++draftGeneration.current;
    setClaudeBinding(undefined);
    setLeaveFor(undefined);
    setDirty(false);
    setForm(undefined);
    setSource(undefined);
    setFormError("");
    setVars([]);
  }
  function jump(destination: SettingsPage) {
    clearForm();
    setConfirmSignOut(undefined);
    setDel(undefined);
    setInfo("");
    setPage(destination);
  }
  function navigate(destination: SettingsPage) {
    if (form && dirty) setLeaveFor(destination);
    else jump(destination);
  }
  function changed(saved?: AssistantConnection, removed?: string, refreshOpenChat = true) {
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
    if (refreshOpenChat) window.dispatchEvent(new Event("goga-assistant-connections"));
  }
  function unlockSaved() {
    if (!api?.unlockSavedConnections) return;
    setUnlockError("");
    void perform(async () => {
      const unlocked = await api.unlockSavedConnections!();
      if (!live.current) return;
      setRows(unlocked);
      setRowsError("");
      setRowsLoaded(true);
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

  function signInAccount(accountId?: string, bindDraft = false) {
    const owner = draftGeneration.current;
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
        if (bindDraft && account.linked && draftGeneration.current === owner) {
          setForm((current) =>
            current?.mode === "chatgpt" &&
            current.chatGPTAccountId !== account.id
              ? {
                  ...current,
                  chatGPTAccountId: account.id,
                  model: "",
                  reasoningEffort: undefined,
                }
              : current,
          );
          setDirty(true);
        }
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
    // When the Account capability probe is unavailable, preserve an untouched
    // existing selection rather than silently writing a default during rename.
    const unverifiedOriginal =
      f.mode === "claude-account" &&
      !effortRows?.find((row) => row.id === f.model)?.efforts &&
      unchangedAccountModel(f, source, selectedClaudeAccountId);
    const common = {
      ...(f.mode === "claude-custom" && isClaudeCustomEffortValue(f.claudeEffort)
        || f.mode === "claude-account" && isAssistantClaudeEffort(f.claudeEffort) &&
          (claudeEfforts.includes(f.claudeEffort) || unverifiedOriginal)
        ? { claudeEffort: f.claudeEffort } : {}),
      ...(id ? { id } : {}),
      ...(JSON.stringify(f.skillExclusions ?? {}) !== JSON.stringify(source?.skillExclusions ?? {}) ? { skillExclusions: f.skillExclusions ?? {} } : {}),
      ...(f.systemPrompt !== (source?.systemPrompt ?? "") ? { systemPrompt: f.systemPrompt } : {}),
    };
    if (f.mode === "claude-account") {
      return {
        ...common,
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
    const advancedToken = f.mode === "claude-custom" && vars.some(v => v.name === claudeAuthTokenName);
    const bearer = f.mode === "claude-custom" && (advancedToken || f.claudeCustomAuth === "bearer");
    for (const item of vars) {
      if (!item.name && !item.value) continue;
      const token = advancedToken && item.name === claudeAuthTokenName;
      if ((!token && !isAssistantConnectionVariable(item.name)) || seen.has(item.name))
        throw Error(t("assistant.envInvalid"));
      seen.add(item.name);
      if (advancedToken && item.name === "ANTHROPIC_API_KEY" && item.value)
        throw Error(t("assistant.claudeCredentialConflict"));
      if (item.value || !item.stored) {
        if (bearer && (token || item.name === "ANTHROPIC_API_KEY")) {
          if (!/^[!-~]{1,4096}$/.test(item.value)) throw Error(t("assistant.claudeTokenInvalid"));
          patch[claudeAuthTokenName] = item.value;
        } else patch[item.name] = item.value;
      }
      if (item.secret && !token && !isAssistantApiCredentialName(item.name))
        marked.push(item.name);
    }
    for (const old of source?.envKeys ?? [])
      if (!seen.has(old)) patch[old] = null;
    const previous = (source?.secretEnvKeys ?? source?.envKeys ?? [])
      .filter((key) => !isAssistantApiCredentialName(key))
      .sort();
    marked.sort();
    const changeMarks =
      JSON.stringify(previous) !== JSON.stringify(marked) ||
      Object.keys(patch).some((key) => key !== claudeAuthTokenName && !isAssistantApiCredentialName(key));
    return {
      ...common,
      agent: f.agent,
      name: f.name.trim() || (f.mode === "chatgpt" ? names[f.agent] : ""),
      endpoint: f.mode === "chatgpt" ? "" : f.endpoint.trim(),
      model: f.model.trim(),
      ...(f.mode === "chatgpt"
        ? {
            auth: "chatgpt" as const,
            chatGPTAccountId: f.chatGPTAccountId,
            ...(isAssistantCodexReasoningEffort(f.reasoningEffort)
              ? { reasoningEffort: f.reasoningEffort }
              : {}),
          }
        : isCustomServerMode(f.mode)
          ? {
              auth: f.mode,
              ...(f.mode === "codex-custom" && isCustomReasoningEffortValue(f.reasoningEffort)
                ? { reasoningEffort: f.reasoningEffort } : {}),
              ...(bearer ? { claudeCustomAuth: "bearer" as const } : {}),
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
      customEffortInvalid ||
      (form.mode === "claude-account" && !claudeOptionsReady) ||
      (form.mode === "chatgpt" && (!browser || !chatGPTOptionsReady))
    )
      return;
    setFormError("");
    if (modelError) {
      setShowModelError(true);
      const field = e.currentTarget.elements.namedItem("model");
      if (field instanceof HTMLInputElement) field.focus();
      return;
    }
    void perform(async () => {
      const request = input(form);
      const saved = await api.saveConnection(request);
      const providerChanged = source && (
          request.agent !== source.agent ||
          request.auth !== source.auth ||
          request.claudeCustomAuth !== source.claudeCustomAuth ||
          request.claudeNativeAccountId !== source.claudeNativeAccountId ||
          request.endpoint !== source.endpoint ||
          request.chatGPTAccountId !== source.chatGPTAccountId ||
          request.model !== source.model ||
          request.reasoningEffort !== source.reasoningEffort ||
          request.claudeEffort !== source.claudeEffort ||
          !!request.envPatch);
      if (id && providerChanged) {
        setStatuses((old) => {
          if (!old[id]) return old;
          const next = { ...old };
          delete next[id];
          return next;
        });
      }
      if (live.current) {
        // Editing only the instructions does not invalidate an in-flight reply,
        // question or approval. The host reads the saved preference next turn.
        const preferenceOnly = source && (request.systemPrompt !== undefined || request.skillExclusions !== undefined) &&
          !providerChanged && !request.secretEnvKeys && request.name === source.name;
        if (saved) changed(saved, undefined, !preferenceOnly);
        else {
          // Production returns the updated row; refresh for older preload test doubles.
          setRows(await api.listConnections());
          changed(undefined, undefined, !preferenceOnly);
        }
      }
      if (live.current) clearForm();
    }, setFormError);
  }

  const chatGPTConnect = browser
    ? {
        disabled: busy || signingIn || savedLocked !== false || accountsLoading,
        describedBy: savedLocked ? lockNoticeId : undefined,
        onConnect: () => signInAccount(),
      }
    : undefined;
  const claudeConnect = claudeAccountConnectAction(claudeAccount, api, busy);
  const connectClaudeFromDraft = () => {
    const owner = draftGeneration.current;
    const before = new Set(linkedClaudeAccounts.map(({ id }) => id));
    claudeAccountConnectAction(claudeAccount, api, busy, (result) => {
      if (
        live.current &&
        owner === draftGeneration.current &&
        claudeAccount.multiple
      ) {
        setClaudeBinding({
          owner,
          before,
          id:
            "id" in result && typeof result.id === "string"
              ? result.id
              : undefined,
        });
      }
    })?.onConnect();
  };
  const editorConnect =
    form?.mode === "chatgpt" ? chatGPTConnect : claudeConnect;
  const editorHasAccount =
    form?.mode === "chatgpt"
      ? !!modelAccountId
      : linkedClaudeAccounts.some((a) => a.id === selectedClaudeAccountId);
  const retryAccounts = () => {
    setAccountActionError("");
    setAccountsAttempt((n) => n + 1);
  };

  return (
    <section className="assistant-settings">
      <AssistantSettingsNav
        page={page}
        hasArchive={!!api.listSavedArchives}
        hasSkills={!!api.assistantSkillFolders}
        onNavigate={navigate}
      />
      {page === "connections" && !form && (
        <header className="assistant-page-header">
          <div>
            <h3>{t("assistant.settingsConnections")}</h3>
            <p>{t("assistant.settingsConnectionsHint")}</p>
          </div>
          <button
            type="button"
            className="primary"
            onClick={() => begin()}
            disabled={busy}
          >
            <Plus size={16} aria-hidden="true" />
            {t("assistant.add")}
          </button>
        </header>
      )}
      {savedLocked && (
        <section className="assistant-connection-callout">
          <p id={lockNoticeId}>{t("assistant.savedConnectionsLockedNotice")}</p>
          <button type="button" disabled={busy} onClick={unlockSaved}>
            {t("assistant.unlockSavedConnections")}
          </button>
          {unlockError && <p role="alert">{unlockError}</p>}
        </section>
      )}
      {page === "accounts" && (
        <AssistantAccountsSection
          chatGPT={chatGPTConnect}
          claude={claudeConnect}
        >
          {browser && (
            <ChatGPTAccounts
              connections={rows}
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
              onRetry={retryAccounts}
            />
          )}
          {claudeAccount.available &&
            claudeAccount.status?.state !== "unsupported" && (
              <ClaudeNativeAccountCard
                account={claudeAccount}
                api={api}
                busy={busy}
                connections={rows}
                showInstaller
              />
            )}
        </AssistantAccountsSection>
      )}
      {page === "connections" && !form && (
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
            const sourceStatus =
              mode === "claude-account"
                ? claudeStatus
                : r.agent === "cursor"
                  ? t("assistant.cursorUnavailable")
                  : mode !== "chatgpt"
                    ? status
                      ? ""
                      : t("assistant.adapterUnchecked")
                    : (linked?.linked ?? r.chatGPTLinked)
                      ? linked?.label
                        ? t("assistant.chatGPTLinked", {
                            account: cleanEvidence(linked.label),
                          })
                        : t("assistant.accountConnected")
                      : r.chatGPTLinked === false || linked?.linked === false
                        ? t("assistant.chatGPTNotLinked")
                        : t("assistant.chatGPTNeedsCheck");
            return (
              <ConnectionListRow
                key={r.id}
                row={r}
                mode={mode}
                modeName={modeLabel(r.agent, mode)}
                sourceStatus={sourceStatus}
                result={status}
                busy={busy}
                confirming={del === r.id}
                onEdit={() => begin(r)}
                onCheck={
                  r.agent !== "cursor" && mode !== "claude-account"
                    ? () =>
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
                    : undefined
                }
                onRequestRemove={() => setDel(r.id)}
                onCancelRemove={() => setDel(undefined)}
                onRemove={(reportError) =>
                  void perform(
                    async () => {
                      await api.removeConnection(r.id);
                      changed(undefined, r.id);
                      if (live.current) {
                        setDel(undefined);
                        if (id === r.id) clearForm();
                      }
                    },
                    (message) => {
                      reportError(message);
                      setStatuses((old) => ({
                        ...old,
                        [r.id]: { kind: "attention", message },
                      }));
                    },
                  )
                }
              />
            );
          })}
          {!rowsLoaded && (
            <LoadingState label={t("assistant.settingsConnections")} />
          )}
          {rowsError && (
            <p className="error" role="alert">
              {rowsError}
            </p>
          )}
          {rowsLoaded &&
            !rowsError &&
            !rows.length &&
            savedLocked === false && (
              <p className="hint">{t("assistant.emptyConnections")}</p>
            )}
        </div>
      )}
      {page === "connections" && form && (
        <form
          className="assistant-connection-form"
          onChange={() => setDirty(true)}
          onSubmit={submit}
        >
          <button
            type="button"
            className="assistant-editor-back"
            disabled={busy}
            onClick={() => navigate("connections")}
          >
            <ArrowLeft size={16} aria-hidden="true" />
            {t("assistant.backToConnections")}
          </button>
          <h3>{id ? t("assistant.editConnection") : t("assistant.add")}</h3>
          <ConnectionFields
            form={form}
            modelError={showModelError ? modelError : undefined}
            onModelInvalid={() => { setFormError(""); setShowModelError(true); }}
            vars={vars}
            busy={busy}
            browser={browser}
            nativeClaude={nativeClaude}
            accountAction={
              editorConnect && (
                <button
                  type="button"
                  className="assistant-editor-account-link"
                  disabled={editorConnect.disabled}
                  aria-describedby={editorConnect.describedBy}
                  onClick={() =>
                    form.mode === "chatgpt"
                      ? signInAccount(undefined, true)
                      : connectClaudeFromDraft()
                  }
                >
                  {t(
                    editorHasAccount
                      ? "assistant.connectAnotherAccount"
                      : "assistant.connectAccount",
                  )}
                </button>
              )
            }
            refreshClaudeAccount={() => claudeAccount.refresh()}
            claudeAccounts={
              claudeAccount.multiple ? claudeAccount.accounts : undefined
            }
            claudeAccountsReady={claudeAccountsReady}
            selectedClaudeAccountId={selectedClaudeAccountId}
            originalClaudeAccountId={originalClaudeAccountId}
            claudeModelCatalog={claudeModelCatalog}
            keepingSavedModel={keepChatGPTModel || keepClaudeModel}
            claudeEfforts={keepClaudeModel && isAssistantClaudeEffort(form.claudeEffort)
              ? [form.claudeEffort] : claudeEfforts}
            customEffortCheck={customEffort}
            customEffortInvalid={customEffortInvalid}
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
              setDirty(true);
              const added = { ...row(name), value };
              setVars((xs) => [...xs, added]);
            }}
            removeVariable={(id) => {
              setDirty(true);
              setVars((xs) => xs.filter((x) => x.id !== id));
            }}
          />
          {form.mode === "chatgpt" && (
            <div className="assistant-editor-notice">
              {signingIn && (
                <span role="status">{t("assistant.chatGPTWaiting")}</span>
              )}
              {signingIn && api.cancelChatGPTAccountSignIn && (
                <button
                  type="button"
                  disabled={cancelling}
                  onClick={cancelAccountSignIn}
                >
                  {t("assistant.chatGPTCancel")}
                </button>
              )}
              {(accountActionError || accountLookupError) && (
                <p className="error" role="alert">
                  {accountActionError || accountLookupError}
                </p>
              )}
              {accountLookupError && !signingIn && savedLocked === false && (
                <button
                  type="button"
                  disabled={busy || accountsLoading}
                  onClick={retryAccounts}
                >
                  {t("assistant.chatGPTRefreshAccounts")}
                </button>
              )}
            </div>
          )}
          {form.mode === "claude-account" && (
            <div className="assistant-editor-notice">
              {claudeAccount.status?.state === "runtime-required" && (
                <RuntimeImport
                  onInstalled={() => claudeAccount.refresh()}
                  offerReinstall
                />
              )}
              {claudeAccount.signingIn && (
                <span role="status">{t("assistant.claudeNativeWaiting")}</span>
              )}
              {claudeAccount.signingIn &&
                api.cancelClaudeNativeAccountSignIn && (
                  <button
                    type="button"
                    disabled={claudeAccount.action === "cancel"}
                    onClick={() => claudeAccount.run("cancel")}
                  >
                    {t("assistant.claudeNativeCancel")}
                  </button>
                )}
              {(claudeAccount.error ||
                claudeAccount.status?.state === "failed") && (
                <p role="alert">{t("assistant.claudeNativeFailed")}</p>
              )}
              {claudeAccount.listError && (
                <>
                  <p role="alert">
                    {t("assistant.claudeNativeAccountsFailed")}
                  </p>
                  <button
                    type="button"
                    disabled={claudeAccount.loading}
                    onClick={() => claudeAccount.refresh()}
                  >
                    {t("assistant.chatGPTRefreshAccounts")}
                  </button>
                </>
              )}
            </div>
          )}
          {api.assistantSkillFolders && form.agent !== "cursor" && <ConnectionSkills api={api}
            value={form.skillExclusions ?? {}} busy={busy}
            set={skillExclusions=>{setDirty(true);setForm({...form,skillExclusions});}}/>}
          {formError && (
            <p className="error" role="alert">
              {formError}
            </p>
          )}
          <div className="assistant-connection-actions assistant-editor-foot">
            <button type="button" disabled={busy} onClick={clearForm}>
              {t("assistant.cancel")}
            </button>
            {form.agent !== "cursor" && (
              <button
                className="primary"
                disabled={
                  busy || customEffortInvalid ||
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
      {page === "skills" && api.assistantSkillFolders && (
        <SkillLibrary api={api} onConnections={()=>navigate("connections")} onDetached={folderId=>{
          if (!live.current) return;
          setRows(items=>items.map(row=>{
            if (!row.skillExclusions || !Object.hasOwn(row.skillExclusions,folderId)) return row;
            const skillExclusions={...row.skillExclusions};delete skillExclusions[folderId];return {...row,skillExclusions};
          }));
        }}/>
      )}
      {page === "archive" && (
        <>
          <header className="assistant-page-header">
            <div>
              <h3>{t("assistant.settingsArchive")}</h3>
              <p>{t("assistant.savedArchives")}</p>
            </div>
          </header>
          {savedLocked === false && <AssistantArchives api={api} standalone />}
        </>
      )}
      {leaveFor && (
        <TopicModal
          className="assistant-discard-dialog"
          title={t("assistant.discardConnectionTitle")}
          closeLabel={t("general.closeConfirmation")}
          onClose={() => setLeaveFor(undefined)}
        >
          <p>{t("assistant.discardConnectionHint")}</p>
          <footer className="form-actions">
            <button type="button" onClick={() => setLeaveFor(undefined)}>
              {t("assistant.cancel")}
            </button>
            <button
              type="button"
              className="danger"
              onClick={() => jump(leaveFor)}
            >
              {t("assistant.discardConnection")}
            </button>
          </footer>
        </TopicModal>
      )}
      {info && <p role="status">{info}</p>}
    </section>
  );
}
