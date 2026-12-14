import type {
  AssistantChatGPTAccount,
  AssistantConnection,
} from "../../shared/assistant";
import { t } from "../../shared/i18n";
import {
  AssistantAccountRow,
  AssistantAccountSection,
} from "./AssistantAccountSection";
import {
  AccountSignOutDialog,
  useAccountPicker,
} from "./AssistantAccountsSection";
import { chatGPTAccountLabel } from "./connection-form-model";

export function ChatGPTAccounts({
  accounts,
  connections = [],
  locked,
  lockNotice,
  loading,
  busy,
  signingIn,
  cancelling,
  confirmSignOut,
  error,
  retryable,
  info,
  canCancel,
  canSignOut,
  onSignIn,
  onCancelSignIn,
  onConfirmSignOut,
  onSignOut,
  onRetry,
}: {
  accounts: readonly AssistantChatGPTAccount[];
  connections?: readonly AssistantConnection[];
  locked: boolean;
  lockNotice?: string;
  loading: boolean;
  busy: boolean;
  signingIn: boolean;
  cancelling: boolean;
  confirmSignOut?: string;
  error: string;
  retryable: boolean;
  info: string;
  canCancel: boolean;
  canSignOut: boolean;
  onSignIn(id?: string): void;
  onCancelSignIn(): void;
  onConfirmSignOut(id?: string): void;
  onSignOut(id: string): void;
  onRetry(): void;
}) {
  const managed = useAccountPicker();
  if (
    managed &&
    !locked &&
    !loading &&
    !signingIn &&
    !error &&
    !info &&
    !retryable &&
    !accounts.length
  )
    return null;
  return (
    <AssistantAccountSection
      provider="chatgpt"
      title={t("assistant.chatGPTAccounts")}
      actions={
        signingIn ? (
          <>
            <span role="status">{t("assistant.chatGPTWaiting")}</span>
            {canCancel && (
              <button
                type="button"
                disabled={cancelling}
                onClick={onCancelSignIn}
              >
                {t("assistant.chatGPTCancel")}
              </button>
            )}
          </>
        ) : (
          !managed && (
            <button
              type="button"
              disabled={busy || locked || loading}
              aria-describedby={lockNotice}
              onClick={() => onSignIn()}
            >
              {t("assistant.chatGPTConnect")}
            </button>
          )
        )
      }
    >
      {loading && <p role="status">{t("assistant.chatGPTAccountsLoading")}</p>}
      {error && (
        <p className="error" role="alert">
          {error}
        </p>
      )}
      {info && <p role="status">{info}</p>}
      {retryable && !locked && !signingIn && (
        <button
          className="quiet"
          type="button"
          disabled={busy || loading}
          onClick={onRetry}
        >
          {t("assistant.chatGPTRefreshAccounts")}
        </button>
      )}
      {accounts.length > 0 && !locked && (
        <ul className="assistant-account-list">
          {accounts.map((account, index) => {
            const links = connections
              .filter(
                (c) =>
                  c.auth === "chatgpt" && c.chatGPTAccountId === account.id,
              )
              .map((c) => c.name);
            const label = chatGPTAccountLabel(account, index);
            return (
              <AssistantAccountRow
                key={account.id}
                label={label}
                connected={account.linked}
                connections={links}
                status={t(
                  account.linked
                    ? "assistant.accountConnected"
                    : "assistant.chatGPTSignedOut",
                )}
                actions={
                  account.linked ? (
                    canSignOut && (
                      <button
                        type="button"
                        className="quiet"
                        disabled={busy}
                        onClick={() => onConfirmSignOut(account.id)}
                      >
                        {t("assistant.chatGPTSignOutOpen")}
                      </button>
                    )
                  ) : (
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onSignIn(account.id)}
                    >
                      {t("assistant.chatGPTReauthorize")}
                    </button>
                  )
                }
              >
                {confirmSignOut === account.id && (
                  <AccountSignOutDialog
                    label={label}
                    scope={t("assistant.chatGPTSignOutConfirm")}
                    links={links}
                    confirm={t("assistant.chatGPTSignOut")}
                    busy={busy}
                    onClose={() => onConfirmSignOut()}
                    onConfirm={() => onSignOut(account.id)}
                  />
                )}
              </AssistantAccountRow>
            );
          })}
        </ul>
      )}
    </AssistantAccountSection>
  );
}
