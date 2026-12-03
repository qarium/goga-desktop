import { z } from "zod";
import { isAssistantCatalogDocumentName } from "../../shared/assistant";
import { t } from "../../shared/i18n";
import { hasKnownAssistantCredential, scrub } from "./redaction";
import { projectPipelineCreateRequest } from "./workspace-create-pipeline";
import { assertAssistantUnredactedText, isAssistantWorkspacePath } from "./workspace-reader";

export const fileCreateOperation = "file.create" as const;
const maxBytes = 64 * 1024;
const invisible = /[\p{Cf}\u2028\u2029]/u;
const deny = () => Error(t("assistantHost.invalid"));

export type WorkspaceCreationTarget =
  | { kind: "pipeline" | "workflow"; name: string }
  | { kind: "source"; path: string };

/** Choose format rules from the destination, never the current screen. Do not
 * let a different spelling select the ordinary-source path for a catalog file. */
function targetForPath(path: string): WorkspaceCreationTarget {
  if (!isAssistantWorkspacePath(path) || invisible.test(path) || hasKnownAssistantCredential(path))
    throw deny();
  const [goga, dir, filename, ...tail] = path.split("/");
  const kind = dir?.toLowerCase() === "pipelines" ? "pipeline" : dir?.toLowerCase() === "workflows" ? "workflow" : undefined;
  if (goga.toLowerCase() !== ".goga" || !kind) return { kind: "source", path };
  const name = filename?.endsWith(".yml") ? filename.slice(0, -4) : undefined;
  if (goga !== ".goga" || dir !== kind + "s" || tail.length || !isAssistantCatalogDocumentName(name)) throw deny();
  return { kind, name };
}
export function isCreatedWorkspacePath(path: string): boolean {
  try { targetForPath(path); return true; } catch { return false; }
}
const input = z.object({ path: z.string().max(512), text: z.string().max(maxBytes) }).strict();

export function workspaceCreateRequest(value: unknown) {
  const parsed = input.safeParse(value);
  if (!parsed.success) throw deny();
  const { path, text } = parsed.data;
  const target = targetForPath(path);
  if (target.kind === "pipeline") {
    projectPipelineCreateRequest({ name: target.name, text });
  } else {
    if (Buffer.byteLength(text) > maxBytes || Buffer.from(text).toString("utf8") !== text ||
        invisible.test(text) || scrub(text) !== text || hasKnownAssistantCredential(text) ||
        text.includes("[redacted]") || (target.kind === "workflow" && !text.trim()))
      throw deny();
    assertAssistantUnredactedText(path, text);
    // Workflows can be unrendered Jinja. Their raw source, like ordinary
    // source files, must not be parsed as a standalone YAML document.
  }
  return { path, text, target };
}
export const fileCreateSchema = {
  properties: {
    path: { type: "string", maxLength: 512, description: "Exact workspace-relative path to a new eligible text file. Never an existing file." },
    text: { type: "string", maxLength: maxBytes, description: "Complete new file contents without Markdown fences; at most 64 KiB of UTF-8." },
  },
  required: ["path", "text"],
};
