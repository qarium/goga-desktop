import { type ReactNode, useId } from "react";
import { SettingsSelect } from "../SettingsSelect";
import { claudeAuthTokenName, isAssistantApiCredentialName } from "../../shared/assistant-environment";
import { Eye, EyeOff, X } from "lucide-react";
import {
  ASSISTANT_AGENTS, isAssistantCodexReasoningEffort,
  type AssistantAgent,
  type AssistantChatGPTAccount,
  type AssistantClaudeNativeAccount,
  type AssistantClaudeEffort,
  type AssistantClaudeCustomEffortCapabilities,
} from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { claudeNativeStatusText } from "./ClaudeNativeAccount";
import { RuntimeImport } from "./RuntimeImport";
import {
  names,
  apiKeyName,
  isCustomServerMode,
  localProtocol,
  agentModes,
  modeLabel,
  chatGPTAccountLabel,
  claudeNativeAccountDisplayName,
  claudeNativeModelAvailable,
  chatGPTSelectedModel,
  modelReasoningEfforts,
  type ChatGPTCatalog,
  type ClaudeNativeModelCatalog,
  type Form,
  type Mode,
  type Variable,
} from "./connection-form-model";

// Presentation only: never place the mask in the draft or its save payload.
const savedKeyMask = "••••••••";

type CustomEffortCheck = AssistantClaudeCustomEffortCapabilities | { status: "loading" };

function customEffortHint(check: CustomEffortCheck): string | undefined {
  switch (check.status) {
    case "loading": return t("assistant.claudeCustomEffortChecking");
    case "not-reported": return t("assistant.claudeCustomEffortNotReported");
    case "known": return check.levels.length
      ? t("assistant.claudeCustomEffortReported", { levels: check.levels.join(", ") })
      : t("assistant.claudeCustomEffortUnsupported");
    case "failed": {
      let reason: string;
      if (check.reason === "http") {
        switch (check.httpStatus) {
          case 401: reason = t("assistant.claudeEffortHttp401"); break;
          case 403: reason = t("assistant.claudeEffortHttp403"); break;
          case 404: reason = t("assistant.claudeEffortHttp404"); break;
          case 405: reason = t("assistant.claudeEffortHttp405"); break;
          case 429: reason = t("assistant.claudeEffortHttp429"); break;
          default: reason = t("assistant.claudeEffortHttpError", { status: check.httpStatus });
        }
      } else if (check.reason === "server-error") {
        reason = check.providerCode === undefined ? t("assistant.claudeEffortServerError")
          : t("assistant.claudeEffortServerCode", { code: check.providerCode });
      } else {
        reason = t(`assistant.claudeEffortFailure.${check.reason}`);
      }
      return t("assistant.claudeCustomEffortFailed", { reason });
    }
  }
}

export function ConnectionFields({
  form,
  modelError,
  onModelInvalid,
  vars,
  busy,
  browser,
  nativeClaude,
  accountAction,
  refreshClaudeAccount,
  claudeAccounts,
  claudeAccountsReady,
  selectedClaudeAccountId,
  originalClaudeAccountId,
  claudeModelCatalog,
  keepingSavedModel,
  claudeEfforts,
  customEffortCheck,
  customEffortInvalid,
  retryClaudeModels,
  accounts,
  accountLinked,
  catalog,
  retryCatalog,
  reauthorize,
  setForm,
  chooseMode,
  changeEndpoint,
  updateVar,
  addVariable,
  removeVariable,
}: {
  form: Form;
  modelError?: string;
  onModelInvalid: () => void;
  vars: readonly Variable[];
  busy: boolean;
  browser: boolean;
  nativeClaude: boolean;
  accountAction?: ReactNode;
  refreshClaudeAccount: () => void;
  claudeAccounts?: readonly AssistantClaudeNativeAccount[];
  claudeAccountsReady: boolean;
  selectedClaudeAccountId: string;
  originalClaudeAccountId?: string;
  claudeModelCatalog?: ClaudeNativeModelCatalog;
  keepingSavedModel: boolean;
  claudeEfforts: readonly AssistantClaudeEffort[];
  customEffortCheck?: CustomEffortCheck;
  customEffortInvalid: boolean;
  retryClaudeModels: () => void;
  accounts: readonly AssistantChatGPTAccount[];
  accountLinked: boolean;
  catalog?: ChatGPTCatalog;
  retryCatalog: () => void;
  reauthorize: () => void;
  setForm: (form: Form) => void;
  chooseMode: (agent: AssistantAgent, mode: Mode) => void;
  changeEndpoint: (endpoint: string) => void;
  updateVar: (id: number, update: Partial<Variable>) => void;
  addVariable: (name?: string, value?: string) => void;
  removeVariable: (id: number) => void;
}) {
  const promptHint = useId();
  const endpointHint = useId();
  const modelHint = useId();
  const reasoningHint = useId();
  const effortErrorId = useId();
  const savedKeyHint = useId();
  const effortHint = customEffortCheck && customEffortHint(customEffortCheck);
  const selectedModel = chatGPTSelectedModel(catalog, form.model);
  const reasoningEfforts = modelReasoningEfforts(selectedModel);
  const unsupportedEffort =
    form.mode === "chatgpt" && isAssistantCodexReasoningEffort(form.reasoningEffort) && !reasoningEfforts.includes(form.reasoningEffort)
      ? form.reasoningEffort
      : undefined;
  const reasoningMessage = !form.model
    ? t("assistant.chatGPTReasoningChooseModel")
    : !selectedModel ? undefined
    : unsupportedEffort
      ? t("assistant.chatGPTReasoningUnavailable", {
          effort: t(`assistant.chatGPTReasoning.${unsupportedEffort}`),
        })
      : !reasoningEfforts.length
        ? t("assistant.chatGPTReasoningNoChoices")
        : undefined;
  const custom = isCustomServerMode(form.mode);
  const codexCustom = form.mode === "codex-custom";
  const nativeAccount = form.mode === "claude-account";
  const hasClaudeModels = claudeModelCatalog?.state === "ready" && claudeModelCatalog.models.length > 0;
  const currentCatalog = nativeAccount ? claudeModelCatalog : catalog;
  const savedModelNotice = keepingSavedModel && currentCatalog && currentCatalog.state !== "loading"
    ? <small>{t("assistant.accountModelKept")}</small>
    : null;
  const hasDedicatedKey = custom || form.mode === "api";
  const key = apiKeyName(form.agent);
  const credential = vars.find((x) => x.name === key);
  // Keep an explicitly named token in its Advanced row while it is being
  // edited. After saving, the same secret uses the regular masked field.
  const advancedToken = form.mode === "claude-custom" && vars.some(v => v.name === claudeAuthTokenName);
  const bearer = form.mode === "claude-custom" && form.claudeCustomAuth === "bearer";
  const tokenHint = useId();
  return (
    <fieldset disabled={busy} className="assistant-connection-fields">
      {form.agent !== "cursor" && (
        <label>
          {t("assistant.profileName")}
          <input
            required={form.mode !== "chatgpt"}
            placeholder={
              form.mode === "chatgpt" ? names[form.agent] : undefined
            }
            maxLength={96}
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
          />
        </label>
      )}
      <div className="assistant-editor-choice">
        <label>
          {t("assistant.agent")}
          <SettingsSelect
            value={form.agent}
            onChange={(e) => {
              const agent = e.target.value as AssistantAgent;
              chooseMode(
                agent,
                agentModes(agent, browser, nativeClaude)[0] ?? "api",
              );
            }}
          >
            {ASSISTANT_AGENTS.map((agent) => (
              <option key={agent} value={agent}>
                {names[agent]}
              </option>
            ))}
          </SettingsSelect>
        </label>
        {form.agent !== "cursor" && (
          <label>
            {t("assistant.providerMode")}
            <SettingsSelect
              value={form.mode}
              onChange={(e) => chooseMode(form.agent, e.target.value as Mode)}
            >
              {form.mode === "chatgpt" && !browser && (
                <option value="chatgpt" disabled>
                  {modeLabel(form.agent, "chatgpt")}
                </option>
              )}
              {nativeAccount && !nativeClaude && (
                <option value="claude-account" disabled>
                  {modeLabel(form.agent, "claude-account")}
                </option>
              )}
              {agentModes(form.agent, browser, nativeClaude).map((mode) => (
                <option key={mode} value={mode}>
                  {modeLabel(form.agent, mode)}
                </option>
              ))}
            </SettingsSelect>
          </label>
        )}
      </div>
      {form.agent === "cursor" ? (
        <section className="assistant-connection-callout">
          <strong>{t("assistant.cursorUnavailable")}</strong>
          <p>{t("assistant.cursorUnavailableDescription")}</p>
        </section>
      ) : (
        <>
          <h4 className="assistant-editor-section-title">
            {t("assistant.connectionModelAccess")}
          </h4>
          {form.agent === "claude" && !nativeAccount && (
            <section className="assistant-connection-callout">
              <strong>{t("assistant.claudeComponent")}</strong>
              <RuntimeImport onInstalled={refreshClaudeAccount} />
            </section>
          )}
          {(form.mode === "local" || custom) && (
            <label>
              {t("assistant.endpoint")}
              <input
                required
                aria-label={t("assistant.endpoint")}
                aria-describedby={endpointHint}
                type="url"
                placeholder={
                  custom
                    ? "https://models.example.com/v1"
                    : "http://127.0.0.1:11434/v1"
                }
                value={form.endpoint}
                onChange={(e) => changeEndpoint(e.target.value)}
              />
              <small id={endpointHint}>
                {custom
                  ? t(
                      form.mode === "claude-custom"
                        ? "assistant.claudeCustomProtocol"
                        : "assistant.codexCustomProtocol",
                    )
                  : t("assistant.localProtocol", {
                      protocol: localProtocol(form.agent),
                    })}
              </small>
            </label>
          )}
          {form.mode === "chatgpt" ? (
            <>
              <label>
                {t("assistant.modeChatGPT")}
                <SettingsSelect
                  required
                  disabled={!browser}
                  value={form.chatGPTAccountId}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      chatGPTAccountId: e.target.value,
                      model: "",
                      reasoningEffort: undefined,
                    })
                  }
                >
                  <option value="">
                    {t("assistant.chatGPTChooseAccount")}
                  </option>
                  {form.chatGPTAccountId &&
                    !accounts.some((a) => a.id === form.chatGPTAccountId) && (
                      <option value={form.chatGPTAccountId} disabled>
                        {t("assistant.chatGPTAccountUnavailable")}
                      </option>
                    )}
                  {accounts.map((account, index) => (
                    <option
                      value={account.id}
                      key={account.id}
                      disabled={!account.linked}
                    >
                      {chatGPTAccountLabel(account, index)}
                      {!account.linked &&
                        " · " + t("assistant.chatGPTSignedOut")}
                    </option>
                  ))}
                </SettingsSelect>
              </label>
              {accountAction}
              <label>
                {t("assistant.model")}
                <SettingsSelect
                  required
                  disabled={
                    !accountLinked ||
                    catalog?.state !== "ready" ||
                    !catalog.models.length
                  }
                  value={form.model}
                  aria-describedby={modelHint}
                  onChange={(e) => {
                    const model = e.target.value;
                    const efforts = modelReasoningEfforts(
                      chatGPTSelectedModel(catalog, model),
                    );
                    setForm({
                      ...form,
                      model,
                      reasoningEffort:
                        form.reasoningEffort &&
                        efforts.some(level => level === form.reasoningEffort)
                          ? form.reasoningEffort
                          : undefined,
                    });
                  }}
                >
                  <option value="">{t("assistant.chatGPTChooseModel")}</option>
                  {form.model && !selectedModel && (
                    <option value={form.model} disabled>
                      {form.model}
                    </option>
                  )}
                  {catalog?.state === "ready" &&
                    catalog.models.map((model) => (
                      <option key={model.id} value={model.id}>
                        {model.name}
                      </option>
                    ))}
                </SettingsSelect>
              </label>
              <div id={modelHint} aria-live="polite">
                {!browser ? (
                  <small>{t("assistant.chatGPTNotAvailable")}</small>
                ) : !accountLinked ? (
                  <small>{t("assistant.chatGPTChooseLinkedAccount")}</small>
                ) : catalog?.state === "error" ? (
                  <div className="assistant-model-error">
                    <small className="error" role="alert">
                      {catalog.message}
                    </small>
                    <button
                      className="quiet"
                      type="button"
                      onClick={retryCatalog}
                    >
                      {t("assistant.chatGPTRetryModels")}
                    </button>
                    <button
                      className="quiet"
                      type="button"
                      onClick={reauthorize}
                    >
                      {t("assistant.chatGPTReauthorize")}
                    </button>
                  </div>
                ) : catalog?.state !== "ready" ? (
                  <small role="status">
                    {t("assistant.chatGPTModelsLoading")}
                  </small>
                ) : !catalog.models.length ? (
                  <div className="assistant-model-error">
                    <small>{t("assistant.chatGPTNoModels")}</small>
                    <button className="quiet" type="button" onClick={retryCatalog}>
                      {t("assistant.chatGPTRetryModels")}
                    </button>
                  </div>
                ) : form.model && !selectedModel ? (
                  <small className="error">
                    {t("assistant.chatGPTModelUnavailable", {
                      model: form.model,
                    })}
                  </small>
                ) : null}
                {savedModelNotice}
              </div>
              <label>
                {t("assistant.chatGPTReasoningEffort")}
                <SettingsSelect
                  aria-describedby={
                    reasoningMessage ? reasoningHint : undefined
                  }
                  disabled={
                    !selectedModel ||
                    (!reasoningEfforts.length && !unsupportedEffort)
                  }
                  value={form.reasoningEffort ?? ""}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      reasoningEffort: reasoningEfforts.find(
                        (level) => level === e.target.value,
                      ),
                    })
                  }
                >
                  <option value="">
                    {t("assistant.chatGPTReasoningDefault")}
                  </option>
                  {unsupportedEffort && (
                    <option value={unsupportedEffort} disabled>
                      {t(`assistant.chatGPTReasoning.${unsupportedEffort}`)}
                    </option>
                  )}
                  {reasoningEfforts.map((level) => (
                    <option key={level} value={level}>
                      {t(`assistant.chatGPTReasoning.${level}`)}
                    </option>
                  ))}
                </SettingsSelect>
              </label>
              {reasoningMessage && (
                <small id={reasoningHint} aria-live="polite">
                  {reasoningMessage}
                </small>
              )}
            </>
          ) : nativeAccount ? (
            <>
              {claudeAccounts && (
                <label>
                  {t("assistant.modeClaudeAccount")}
                  <SettingsSelect
                    required
                    disabled={!nativeClaude || !claudeAccountsReady}
                    value={selectedClaudeAccountId}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        claudeNativeAccountId: e.target.value,
                        model: "",
                        claudeEffort: undefined,
                      })
                    }
                  >
                    <option value="">
                      {t("assistant.claudeNativeChooseAccount")}
                    </option>
                    {selectedClaudeAccountId &&
                      !claudeAccounts.some(
                        ({ id }) => id === selectedClaudeAccountId,
                      ) && (
                        <option value={selectedClaudeAccountId} disabled>
                          {t("assistant.claudeNativeAccountUnavailable")}
                        </option>
                      )}
                    {claudeAccounts.map((account, index) => (
                      <option
                        key={account.id}
                        value={account.id}
                        disabled={
                          account.state !== "connected" &&
                          account.id !== originalClaudeAccountId
                        }
                      >
                        {claudeNativeAccountDisplayName(account, index)}
                        {account.state !== "connected" &&
                          " · " + claudeNativeStatusText(account)}
                      </option>
                    ))}
                  </SettingsSelect>
                </label>
              )}
              {accountAction}
              <label>
                {t("assistant.model")}
                <SettingsSelect
                  value={form.model}
                  disabled={
                    !nativeClaude ||
                    (!!claudeAccounts && !selectedClaudeAccountId)
                  }
                  aria-describedby={claudeModelCatalog && !hasClaudeModels ? modelHint : undefined}
                  onChange={(e) =>
                    setForm({
                      ...form,
                      claudeNativeAccountId: selectedClaudeAccountId,
                      model: e.target.value,
                      claudeEffort: undefined,
                    })
                  }
                >
                  <option value="">
                    {t("assistant.claudeNativeModelDefault")}
                  </option>
                  {form.model &&
                    !claudeNativeModelAvailable(
                      claudeModelCatalog,
                      form.model,
                    ) && (
                      <option value={form.model} disabled>
                        {!hasClaudeModels
                          ? form.model
                          : t("assistant.claudeNativeModelUnavailable", {
                              model: form.model,
                            })}
                      </option>
                    )}
                  {claudeModelCatalog?.state === "ready" &&
                    claudeModelCatalog.models.map(({ id, name }) => (
                      <option key={id} value={id}>
                        {name}
                      </option>
                    ))}
                </SettingsSelect>
              </label>
              {claudeModelCatalog?.state === "loading" ? (
                <small id={modelHint} role="status">
                  {t("assistant.claudeNativeModelsLoading")}
                </small>
              ) : claudeModelCatalog && !hasClaudeModels ? (
                <div className="assistant-model-error" id={modelHint}>
                  {claudeModelCatalog.state === "error" ? (
                    <small className="error" role="alert">
                      {t("assistant.claudeNativeModelsFailed")}
                    </small>
                  ) : <small>{t("assistant.chatGPTNoModels")}</small>}
                  <button
                    className="quiet"
                    type="button"
                    onClick={retryClaudeModels}
                  >
                    {t("assistant.chatGPTRetryModels")}
                  </button>
                </div>
              ) : null}
              {savedModelNotice}
              <small>
                {t(
                  claudeAccounts
                    ? "assistant.claudeNativeChooseAccountHint"
                    : "assistant.claudeNativeConnectionHint",
                )}
              </small>
            </>
          ) : (
            <label>
              {t("assistant.model")}
              <input
                name="model"
                aria-label={t("assistant.model")}
                required
                onInvalid={(event) => {
                  const field = event.currentTarget;
                  event.preventDefault();
                  onModelInvalid();
                  const firstInvalid = Array.from(field.form?.elements ?? []).find(control =>
                    (control instanceof HTMLInputElement || control instanceof HTMLSelectElement ||
                      control instanceof HTMLTextAreaElement) && control.willValidate && !control.validity.valid);
                  if (firstInvalid === field) field.focus();
                }}
                aria-invalid={modelError ? true : undefined}
                aria-describedby={modelError ? modelHint : undefined}
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
              />
              {modelError && (
                <small id={modelHint} role="alert" className="assistant-model-field-error">
                  {modelError}
                </small>
              )}
            </label>
          )}
          {claudeEfforts.length > 0 && (
            <label>
              {t("assistant.claudeEffortLabel")}
              <SettingsSelect
                value={form.claudeEffort ?? ""}
                disabled={keepingSavedModel}
                onChange={e => setForm({ ...form, claudeEffort: claudeEfforts.find(level => level === e.target.value) })}
              >
                <option value="">{t("assistant.claudeEffortDefault")}</option>
                {claudeEfforts.map(level => (
                  <option key={level} value={level}>{t(`assistant.chatGPTReasoning.${level}`)}</option>
                ))}
              </SettingsSelect>
            </label>
          )}
          {custom && (
            <>
              <label>
                {t("assistant.chatGPTReasoningEffort")}
                <input type="text" name={codexCustom ? "codexCustomEffort" : "claudeCustomEffort"} spellCheck={false} autoCapitalize="none"
                  autoComplete="off" placeholder={t(codexCustom ? "assistant.chatGPTReasoningDefault" : "assistant.claudeEffortDefault")}
                  aria-invalid={customEffortInvalid || undefined}
                  aria-describedby={[effortHint && reasoningHint, customEffortInvalid && effortErrorId].filter(Boolean).join(" ") || undefined}
                  value={(codexCustom ? form.reasoningEffort : form.claudeEffort) ?? ""}
                  onChange={e => setForm({ ...form, [codexCustom ? "reasoningEffort" : "claudeEffort"]: e.target.value || undefined })}
                />
              </label>
              {customEffortInvalid && <small id={effortErrorId} role="alert" className="assistant-model-field-error">
                {t("assistant.customReasoningEffortInvalid")}
              </small>}
              {effortHint && <small id={reasoningHint} role="status">{effortHint}</small>}
            </>
          )}
          {hasDedicatedKey && (
            <>
              {form.mode === "claude-custom" && (
                <label>
                  {t("assistant.claudeCustomAuth")}
                  <SettingsSelect
                    value={advancedToken || bearer ? "bearer" : "api-key"}
                    disabled={advancedToken}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        claudeCustomAuth:
                          e.target.value === "bearer" ? "bearer" : undefined,
                      })
                    }
                  >
                    <option value="api-key">
                      {t("assistant.claudeCustomAuthApiKey")} · {key}
                    </option>
                    <option value="bearer">
                      {t("assistant.claudeCustomAuthBearer")} · {claudeAuthTokenName}
                    </option>
                  </SettingsSelect>
                </label>
              )}
              {advancedToken && <small>{t("assistant.claudeTokenAdvanced")}</small>}
              {(!advancedToken || credential?.value) && (
                <label>
                  {bearer ? t("assistant.claudeToken") : custom
                    ? t("assistant.customServerKey")
                    : modeLabel(form.agent, "api")}
                  <input
                    type="password"
                    name={form.mode === "claude-custom" ? (bearer ? claudeAuthTokenName : key) : undefined}
                    autoComplete="new-password"
                    spellCheck={false}
                    value={credential?.value ?? ""}
                    placeholder={credential?.stored ? savedKeyMask : undefined}
                    aria-describedby={[
                      credential?.stored && !credential.value && savedKeyHint, bearer && !advancedToken && tokenHint,
                    ].filter(Boolean).join(" ") || undefined}
                    onChange={(e) => {
                      const value = e.target.value;
                      if (credential) {
                        if (custom && !value && !credential.stored)
                          removeVariable(credential.id);
                        else updateVar(credential.id, { value });
                      } else if (!custom || value) addVariable(key, value);
                    }}
                  />
                </label>
              )}
              {bearer && !advancedToken && <small id={tokenHint}>{t("assistant.claudeTokenHint")}</small>}
              {!advancedToken && credential?.stored && !credential.value && (
                <small id={savedKeyHint}>{t("assistant.envStored")}</small>
              )}
              {!custom && <small>{t("assistant.apiCredentialNote")}</small>}
              {!advancedToken && credential?.stored && (
                <button
                  type="button"
                  className="assistant-clear-credential"
                  onClick={() => removeVariable(credential.id)}
                >
                  {t(bearer ? "assistant.clearClaudeToken" : "assistant.clearApiCredential")}
                </button>
              )}
            </>
          )}
          <label>
            {t("assistant.connectionInstructions")}
            <textarea
              aria-label={t("assistant.connectionInstructions")}
              aria-describedby={promptHint}
              rows={3}
              value={form.systemPrompt}
              onChange={(e) => setForm({ ...form, systemPrompt: e.target.value })}
            />
            <small id={promptHint}>{t("assistant.connectionInstructionsHint")}</small>
          </label>
          {!nativeAccount && (
            <details
              className="assistant-connection-advanced"
              key={form.agent + form.mode}
            >
              <summary>{t("assistant.advancedConnection")}</summary>
              <fieldset className="assistant-environment">
                <legend>{t("assistant.variables")}</legend>
                {vars
                  .filter((x) => !hasDedicatedKey || x.name !== key)
                  .map((v) => {
                    const credentialField = isAssistantApiCredentialName(v.name) || v.name === claudeAuthTokenName;
                    const secret = credentialField || v.secret;
                    return (
                      <div className="assistant-env-row" key={v.id}>
                        <label>
                          {t("assistant.envName")}
                          <input
                            autoComplete="off"
                            spellCheck={false}
                            readOnly={v.stored}
                            value={v.name}
                            onChange={(e) => {
                              const name = e.target.value;
                              if (name === claudeAuthTokenName) {
                                updateVar(v.id, { name, secret: true, visible: false });
                              } else if (v.name === claudeAuthTokenName) {
                                // Renaming must not turn a token into an ordinary environment value.
                                updateVar(v.id, { name, value: "", visible: false });
                              } else updateVar(v.id, { name });
                            }}
                          />
                        </label>
                        <label>
                          {t("assistant.envValue", { name: v.name || "—" })}
                          <input
                            type={secret && !v.visible ? "password" : "text"}
                            autoComplete={secret ? "new-password" : "off"}
                            spellCheck={false}
                            placeholder={
                              v.stored ? (secret ? savedKeyMask : t("assistant.envStored")) : undefined
                            }
                            aria-description={v.stored && secret && !v.value ? t("assistant.envStored") : undefined}
                            value={v.value}
                            onChange={(e) =>
                              updateVar(v.id, { value: e.target.value })
                            }
                          />
                        </label>
                        <div className="assistant-env-actions">
                          <label className="assistant-env-secret">
                            <input
                              type="checkbox"
                              checked={secret}
                              disabled={credentialField}
                              aria-label={t("assistant.envSecretFor", {
                                name: v.name || "—",
                              })}
                              onChange={(e) =>
                                updateVar(v.id, {
                                  secret: e.target.checked,
                                  visible: false,
                                })
                              }
                            />
                            {t("assistant.envSecret")}
                          </label>
                          {secret && (
                            <button
                              type="button"
                              aria-pressed={v.visible}
                              aria-label={t(
                                v.visible
                                  ? "assistant.envHide"
                                  : "assistant.envShow",
                              )}
                              onClick={() =>
                                updateVar(v.id, { visible: !v.visible })
                              }
                            >
                              {v.visible ? (
                                <EyeOff size={14} />
                              ) : (
                                <Eye size={14} />
                              )}
                            </button>
                          )}
                          <button
                            type="button"
                            aria-label={t("assistant.envRemove", {
                              name: v.name || "—",
                            })}
                            onClick={() => removeVariable(v.id)}
                          >
                            <X size={14} />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                <button
                  type="button"
                  disabled={vars.length >= 32}
                  onClick={() => addVariable()}
                >
                  {t("assistant.envAdd")}
                </button>
                <small>{t("assistant.envReserved")}</small>
              </fieldset>
            </details>
          )}
        </>
      )}
    </fieldset>
  );
}
