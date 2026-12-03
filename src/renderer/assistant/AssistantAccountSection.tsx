import { useId, type ReactNode } from "react";

export function AssistantAccountSection({
  title,
  actions,
  children,
}: {
  title: string;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  const heading = useId();
  return (
    <section className="assistant-accounts" aria-labelledby={heading}>
      <header>
        <h3 id={heading}>{title}</h3>
      </header>
      {actions && <div className="assistant-connection-actions">{actions}</div>}
      {children}
    </section>
  );
}

export function AssistantAccountRow({
  label,
  status,
  actions,
  children,
}: {
  label: string;
  status: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="assistant-connection-card">
      <div className="assistant-settings-row">
        <div className="assistant-connection-label">
          <strong>{label}</strong>
          <small>{status}</small>
        </div>
        {actions}
      </div>
      {children}
    </li>
  );
}
