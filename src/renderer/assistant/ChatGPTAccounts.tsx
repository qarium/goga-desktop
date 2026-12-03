import type { AssistantChatGPTAccount } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import {
  AssistantAccountRow,
  AssistantAccountSection,
} from "./AssistantAccountSection";
import { chatGPTAccountLabel } from "./connection-form-model";

export function ChatGPTAccounts({
  accounts,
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
  return (
    <AssistantAccountSection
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
          <button
            type="button"
            disabled={busy || locked || loading}
            aria-describedby={lockNotice}
            onClick={() => onSignIn()}
          >
            {t("assistant.chatGPTConnect")}
          </button>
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
          {accounts.map((account, index) => (
            <AssistantAccountRow
              key={account.id}
              label={chatGPTAccountLabel(account, index)}
              status={t(
                account.linked
                  ? "assistant.chatGPTAccountReady"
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
                <div className="assistant-connection-delete">
                  <p>{t("assistant.chatGPTSignOutConfirm")}</p>
                  <div className="assistant-connection-actions">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onConfirmSignOut()}
                    >
                      {t("assistant.cancel")}
                    </button>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => onSignOut(account.id)}
                    >
                      {t("assistant.chatGPTSignOut")}
                    </button>
                  </div>
                </div>
              )}
            </AssistantAccountRow>
          ))}
        </ul>
      )}
    </AssistantAccountSection>
  );
}
