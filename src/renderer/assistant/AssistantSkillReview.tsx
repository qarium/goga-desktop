import { AssistantToolReview } from "./AssistantToolReview";
import { BookOpen } from "lucide-react";
import { t } from "../../shared/i18n";
import type { MessageKey } from "../../shared/locale-packs.generated";

// Display copy for bundled skills only. A third-party skill with the same
// suffix is not the Goga skill. New/unrecognised IDs remain visible verbatim.
const bundledCopy = new Map<string, readonly [MessageKey, MessageKey]>([
  ["goga-workflow-yaml", ["assistant.skillWorkflowName", "assistant.skillWorkflowPurpose"]],
  ["goga-profile-yaml", ["assistant.skillProfileName", "assistant.skillProfilePurpose"]],
  ["goga-demonstration", ["assistant.skillDemoName", "assistant.skillDemoPurpose"]],
  ["goga-pipeline-yaml", ["assistant.skillYamlName", "assistant.skillYamlPurpose"]],
  ["goga-pipeline-create", ["assistant.skillCreateName", "assistant.skillCreatePurpose"]],
  ["goga-git-conflict-resolution", ["assistant.skillConflictName", "assistant.skillConflictPurpose"]],
]);

export function parseSkillReview(detail: string) {
  // These are display envelopes produced by the hosts, not instructions for
  // invoking a skill. Keep the full original arguments, including unknown keys.
  const openCode = detail.startsWith("skill\n");
  const raw = openCode ? detail.slice("skill\n".length) : detail;
  try {
    const args: unknown = JSON.parse(raw);
    const field = openCode ? "id" : "skill";
    if (!args || typeof args !== "object" || Array.isArray(args) || !Object.hasOwn(args, field)) return;
    const id: unknown = (args as Record<string, unknown>)[field];
    if (typeof id !== "string" || !id.trim() || id !== id.trim() || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(id)) return;
    const bundledId = !openCode && id.startsWith("goga-desktop:") ? id.slice("goga-desktop:".length) : id;
    return { id, raw, copy: bundledCopy.get(bundledId) };
  } catch { /* Unsupported preview: the caller shows the original detail. */ }
}

export function AssistantSkillReview({ id, raw, copy }: NonNullable<ReturnType<typeof parseSkillReview>>) {
  return <AssistantToolReview kind="skill" icon={<BookOpen size={18} />} title={copy ? t(copy[0]) : id} raw={raw}>
    {copy && <p>{t(copy[1])}</p>}
  </AssistantToolReview>;
}
