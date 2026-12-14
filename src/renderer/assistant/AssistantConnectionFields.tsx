import { type ReactNode, useId } from "react";
import { isAssistantApiCredentialName } from "../../shared/assistant-environment";
import { Eye, EyeOff, X } from "lucide-react";
import {
  ASSISTANT_AGENTS,
  type AssistantAgent,
  type AssistantChatGPTAccount,
  type AssistantClaudeNativeAccount,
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

export function ConnectionFields({
  form,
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
  const selectedModel = chatGPTSelectedModel(catalog, form.model);
  const reasoningEfforts = modelReasoningEfforts(selectedModel);
  const unsupportedEffort =
    form.reasoningEffort && !reasoningEfforts.includes(form.reasoningEffort)
      ? form.reasoningEffort
      : undefined;
  const reasoningMessage = !selectedModel
    ? t("assistant.chatGPTReasoningChooseModel")
    : unsupportedEffort
      ? t("assistant.chatGPTReasoningUnavailable", {
          effort: t(`assistant.chatGPTReasoning.${unsupportedEffort}`),
        })
      : !reasoningEfforts.length
        ? t("assistant.chatGPTReasoningNoChoices")
        : undefined;
  const custom = isCustomServerMode(form.mode);
  const nativeAccount = form.mode === "claude-account";
  const hasDedicatedKey = custom || form.mode === "api";
  const key = apiKeyName(form.agent);
  const credential = vars.find((x) => x.name === key);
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
          <select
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
          </select>
        </label>
        {form.agent !== "cursor" && (
          <label>
            {t("assistant.providerMode")}
            <select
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
            </select>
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
                <select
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
                </select>
              </label>
              {accountAction}
              <label>
                {t("assistant.model")}
                <select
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
                        efforts.includes(form.reasoningEffort)
                          ? form.reasoningEffort
                          : undefined,
                    });
                  }}
                >
                  <option value="">{t("assistant.chatGPTChooseModel")}</option>
                  {form.model &&
                    catalog?.state === "ready" &&
                    !catalog.models.some(
                      (model) => model.id === form.model,
                    ) && (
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
                </select>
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
                ) : form.model &&
                  !catalog.models.some((model) => model.id === form.model) ? (
                  <small className="error">
                    {t("assistant.chatGPTModelUnavailable", {
                      model: form.model,
                    })}
                  </small>
                ) : !catalog.models.length ? (
                  <small>{t("assistant.chatGPTNoModels")}</small>
                ) : null}
              </div>
              <label>
                {t("assistant.chatGPTReasoningEffort")}
                <select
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
                </select>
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
                  <select
                    required
                    disabled={!nativeClaude || !claudeAccountsReady}
                    value={selectedClaudeAccountId}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        claudeNativeAccountId: e.target.value,
                        model: "",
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
                  </select>
                </label>
              )}
              {accountAction}
              <label>
                {t("assistant.model")}
                <select
                  value={form.model}
                  disabled={
                    !nativeClaude ||
                    (!!claudeAccounts && !selectedClaudeAccountId)
                  }
                  aria-describedby={
                    claudeModelCatalog?.state === "loading" ||
                    claudeModelCatalog?.state === "error"
                      ? modelHint
                      : undefined
                  }
                  onChange={(e) =>
                    setForm({
                      ...form,
                      claudeNativeAccountId: selectedClaudeAccountId,
                      model: e.target.value,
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
                        {claudeModelCatalog?.state === "loading"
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
                </select>
              </label>
              {claudeModelCatalog?.state === "loading" ? (
                <small id={modelHint} role="status">
                  {t("assistant.claudeNativeModelsLoading")}
                </small>
              ) : claudeModelCatalog?.state === "error" ? (
                <div className="assistant-model-error" id={modelHint}>
                  <small className="error" role="alert">
                    {t("assistant.claudeNativeModelsFailed")}
                  </small>
                  <button
                    className="quiet"
                    type="button"
                    onClick={retryClaudeModels}
                  >
                    {t("assistant.chatGPTRetryModels")}
                  </button>
                </div>
              ) : null}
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
                required
                value={form.model}
                onChange={(e) => setForm({ ...form, model: e.target.value })}
              />
            </label>
          )}
          {hasDedicatedKey && (
            <>
              {form.mode === "claude-custom" && (
                <label>
                  {t("assistant.claudeCustomAuth")}
                  <select
                    value={form.claudeCustomAuth ?? "api-key"}
                    onChange={(e) =>
                      setForm({
                        ...form,
                        claudeCustomAuth:
                          e.target.value === "bearer" ? "bearer" : undefined,
                      })
                    }
                  >
                    <option value="api-key">
                      {t("assistant.claudeCustomAuthApiKey")}
                    </option>
                    <option value="bearer">
                      {t("assistant.claudeCustomAuthBearer")}
                    </option>
                  </select>
                </label>
              )}
              <label>
                {custom
                  ? t("assistant.customServerKey")
                  : modeLabel(form.agent, "api")}
                <input
                  type="password"
                  autoComplete="new-password"
                  spellCheck={false}
                  value={credential?.value ?? ""}
                  placeholder={
                    credential?.stored ? t("assistant.envStored") : undefined
                  }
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
              {!custom && <small>{t("assistant.apiCredentialNote")}</small>}
              {credential?.stored && (
                <button
                  type="button"
                  className="assistant-clear-credential"
                  onClick={() => removeVariable(credential.id)}
                >
                  {t("assistant.clearApiCredential")}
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
                    const credentialField = isAssistantApiCredentialName(
                      v.name,
                    );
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
                            onChange={(e) =>
                              updateVar(v.id, { name: e.target.value })
                            }
                          />
                        </label>
                        <label>
                          {t("assistant.envValue", { name: v.name || "—" })}
                          <input
                            type={secret && !v.visible ? "password" : "text"}
                            autoComplete={secret ? "new-password" : "off"}
                            spellCheck={false}
                            placeholder={
                              v.stored ? t("assistant.envStored") : undefined
                            }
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
