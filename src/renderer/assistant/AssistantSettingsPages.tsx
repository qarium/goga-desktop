import { Archive, BookOpen, Cable, UsersRound } from "lucide-react";
import { t } from "../../shared/i18n";
import { SettingsSubnav } from "../SettingsSubnav";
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
    <SettingsSubnav
      className="assistant-settings-nav"
      label={t("assistant.connections")}
      value={page}
      options={pages
        .filter(([key]) => (key !== "archive" || hasArchive) && (key !== "skills" || hasSkills))
        .map(([value, label, icon]) => ({ value, label: t(label), icon }))}
      onChange={onNavigate}
    />
  );
}
