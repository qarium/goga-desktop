import { useId, type ReactNode } from "react";
import { Asterisk, Terminal } from "lucide-react";
import { t } from "../../shared/i18n";

export function AssistantAccountSection({
  title,
  provider,
  actions,
  children,
}: {
  title: string;
  provider: "chatgpt" | "claude";
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const heading = useId();
  const Icon = provider === "chatgpt" ? Terminal : Asterisk;
  return (
    <section className="assistant-accounts" aria-labelledby={heading}>
      <header>
        <h3 id={heading}>
          <Icon size={16} aria-hidden="true" />
          {title}
        </h3>
      </header>
      {actions && <div className="assistant-connection-actions">{actions}</div>}
      {children}
    </section>
  );
}

export function AssistantAccountRow({
  label,
  connections,
  connected,
  status,
  actions,
  children,
}: {
  label: string;
  connections: string[];
  connected: boolean;
  status: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="assistant-connection-card">
      <div className="assistant-settings-row">
        <div className="assistant-connection-label">
          <strong>{label}</strong>
          <small>
            {connections.length
              ? t("assistant.accountUsedBy", { names: connections.join(", ") })
              : t("assistant.accountNotUsed")}
          </small>
        </div>
        <span className="assistant-account-state" data-connected={connected}>
          <i aria-hidden="true" />
          {status}
        </span>
        {actions}
      </div>
      {children}
    </li>
  );
}
