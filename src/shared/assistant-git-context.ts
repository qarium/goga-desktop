import { z } from "zod";
import { isAssistantWorkspaceLocatorPath } from "./assistant-workspace-path";

export const GIT_CONFLICT_SKILL_ID = "goga-git-conflict-resolution";
export const ASSISTANT_GIT_CONTEXT_BYTES = 16_000;
const utf8 = new TextEncoder();
const relativePath = z.string().refine((path) =>
  isAssistantWorkspaceLocatorPath(path) && !/[\x00-\x1f\x7f\u2028\u2029]/u.test(path));
const evidenceText = (max: number) => z.string().max(max).refine((text) =>
  utf8.encode(text).length <= max && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069\p{Cs}\uFFFD]/u.test(text));
const omitted = z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional();
const uniquePaths = (paths: readonly string[]) => new Set(paths.map(path => path.normalize("NFC"))).size === paths.length;
const commitFile = z.strictObject({
  path: relativePath,
  change: z.enum(["patch", "text", "binary", "unavailable", "empty"]),
  text: evidenceText(4000).optional(),
  truncated: z.literal(true).optional(),
}).refine(({ change, text, truncated }) => change === "patch" || change === "text"
  ? text !== undefined : text === undefined && truncated === undefined);
const commit = z.strictObject({
  kind: z.literal("git-commit"),
  files: z.array(commitFile).max(64),
  omitted,
}).refine(item => (item.files.length !== 0 || item.omitted !== undefined) && uniquePaths(item.files.map(file => file.path)));
const conflict = z.strictObject({
  kind: z.literal("git-conflict"),
  operation: z.enum(["merge", "rebase", "cherry-pick", "revert", "none"]),
  paths: z.array(relativePath).max(64),
  omitted,
  focus: z.strictObject({
    path: relativePath,
    block: z.strictObject({
      base: evidenceText(ASSISTANT_GIT_CONTEXT_BYTES).nullable(),
      current: evidenceText(ASSISTANT_GIT_CONTEXT_BYTES).nullable(),
      incoming: evidenceText(ASSISTANT_GIT_CONTEXT_BYTES).nullable(),
      result: evidenceText(ASSISTANT_GIT_CONTEXT_BYTES),
    }).optional(),
  }).optional(),
}).refine(item => uniquePaths(item.paths) &&
  (item.operation !== "none" || item.paths.length > 0 || item.omitted !== undefined) &&
  (!item.focus || item.paths.includes(item.focus.path)));

export const assistantGitContextSchema = z.discriminatedUnion("kind", [commit, conflict]).refine(
  item => utf8.encode(JSON.stringify(item)).length <= ASSISTANT_GIT_CONTEXT_BYTES,
);
export type AssistantGitContextItem = z.infer<typeof assistantGitContextSchema>;
export function isAssistantGitContext(item: {kind:string}): item is AssistantGitContextItem {
  return item.kind === "git-commit" || item.kind === "git-conflict";
}
