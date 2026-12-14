import {
  createContext,
  useContext,
  useId,
  useState,
  type ReactNode,
} from "react";
import { Asterisk, ChevronRight, Plus, Terminal } from "lucide-react";
import { t } from "../../shared/i18n";
import { TopicModal } from "../TopicsCommon";
import "./AccountSettingsScreen.css";

export type AccountConnectAction = {
  onConnect: () => void;
  disabled: boolean;
  label?: string;
  describedBy?: string;
};
const InAccountsScreen = createContext(false);
export const useAccountPicker = () => useContext(InAccountsScreen);

export function AssistantAccountsSection({
  chatGPT,
  claude,
  children,
}: {
  chatGPT?: AccountConnectAction;
  claude?: AccountConnectAction;
  children: ReactNode;
}) {
  const title = useId();
  const [choosing, setChoosing] = useState(false);
  const choices = [
    {
      id: "chatgpt",
      icon: Terminal,
      label: t("assistant.chatGPTConnect"),
      action: chatGPT,
    },
    {
      id: "claude",
      icon: Asterisk,
      label: t("assistant.claudeNativeAddAccount"),
      action: claude,
    },
  ] as const;
  return (
    <InAccountsScreen.Provider value>
      <section className="assistant-accounts-screen" aria-labelledby={title}>
        <header className="assistant-account-page-header">
          <div>
            <h3 id={title}>{t("assistant.settingsAccounts")}</h3>
            <p className="hint">{t("assistant.accountConnectionsHint")}</p>
          </div>
          {(chatGPT || claude) && (
            <button
              className="primary"
              type="button"
              disabled={!choices.some((x) => x.action && !x.action.disabled)}
              onClick={() => setChoosing(true)}
            >
              <Plus size={16} aria-hidden="true" />
              {t("assistant.connectAccount")}
            </button>
          )}
        </header>
        <div className="assistant-account-groups">{children}</div>
        <div className="assistant-accounts-empty">
          {chatGPT || claude ? (
            <>
              <strong>{t("assistant.accountsEmptyTitle")}</strong>
              <span className="hint">{t("assistant.accountsEmptyHint")}</span>
            </>
          ) : (
            <span className="hint">
              {t("assistant.accountSignInUnavailable")}
            </span>
          )}
        </div>
        {choosing && (
          <TopicModal
            title={t("assistant.connectAccount")}
            closeLabel={t("assistant.cancel")}
            onClose={() => setChoosing(false)}
            className="assistant-account-dialog"
          >
            <p>{t("assistant.chooseAccountProvider")}</p>
            <div className="assistant-provider-choices">
              {choices.map(
                ({ id, icon: Icon, label, action }) =>
                  action && (
                    <button
                      key={id}
                      type="button"
                      disabled={action.disabled}
                      aria-describedby={action.describedBy}
                      onClick={() => {
                        setChoosing(false);
                        action.onConnect();
                      }}
                    >
                      <Icon size={17} aria-hidden="true" />
                      <span>{action.label ?? label}</span>
                      <ChevronRight size={16} aria-hidden="true" />
                    </button>
                  ),
              )}
            </div>
          </TopicModal>
        )}
      </section>
    </InAccountsScreen.Provider>
  );
}

export function AccountSignOutDialog({
  label,
  scope,
  links,
  confirm,
  busy,
  onClose,
  onConfirm,
}: {
  label: string;
  scope: string;
  links: string[];
  confirm: string;
  busy: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <TopicModal
      title={t("assistant.accountSignOutTitle")}
      className="assistant-account-dialog"
      busy={busy}
      onClose={onClose}
    >
      <strong>{label}</strong>
      <p>{scope}</p>
      {links.length > 0 && (
        <p className="hint">
          {t("assistant.accountUsedBy", { names: links.join(", ") })}
        </p>
      )}
      <footer>
        <button type="button" disabled={busy} onClick={onClose}>
          {t("assistant.cancel")}
        </button>
        <button
          type="button"
          className="danger"
          disabled={busy}
          onClick={onConfirm}
        >
          {confirm}
        </button>
      </footer>
    </TopicModal>
  );
}
