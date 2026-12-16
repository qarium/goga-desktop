import type { ScopeRef } from "../../shared/context";
import { t } from "../../shared/i18n";
import { useLocale } from "../useLocale";
import { AssistantIcon } from "./AssistantContext";

/** Open the ordinary scoped composer. Attaching these three locations never
 * opens a file, loads a skill, sends a question or changes the tool set. */
export function ProcessesHelp({owner, disabled}: {owner: ScopeRef; disabled?: boolean}) {
  useLocale();
  return <AssistantIcon owner={owner} disabled={disabled} intent="screen.help" pipelineHint="processes"
    label={t("assistant.processesAssistant")} className="quiet wv-toolbar-icon"
    prepare={() => ({title: t("shell.processes"), text: "", processCatalogs: true})} />;
}
