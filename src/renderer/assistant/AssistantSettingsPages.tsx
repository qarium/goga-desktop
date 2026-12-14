import { Archive, BookOpen, Cable, UsersRound } from "lucide-react";
import { t } from "../../shared/i18n";
import "./AssistantSettingsPages.css";

const pages = [
  ["connections", "assistant.settingsConnections", Cable],
  ["accounts", "assistant.settingsAccounts", UsersRound],
  ["skills", "assistant.settingsSkills", BookOpen],
  ["archive", "assistant.settingsArchive", Archive],
] as const;
export type SettingsPage = (typeof pages)[number][0];

export function AssistantSettingsNav({
  page,
  onNavigate,
  hasArchive,
  hasSkills,
}: {
  page: SettingsPage;
  onNavigate(page: SettingsPage): void;
  hasArchive: boolean;
  hasSkills: boolean;
}) {
  return (
    <nav
      className="assistant-settings-nav"
      aria-label={t("assistant.connections")}
    >
      {pages.map(
        ([key, label, Icon]) =>
          (key !== "archive" || hasArchive) &&
          (key !== "skills" || hasSkills) && (
            <button
              type="button"
              key={key}
              data-page={key}
              aria-current={page === key ? "page" : undefined}
              onClick={() => onNavigate(key)}
            >
              <Icon size={16} aria-hidden="true" />
              {t(label)}
            </button>
          ),
      )}
    </nav>
  );
}
