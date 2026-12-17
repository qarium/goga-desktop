import { t as gitMessage } from "./i18n";
import { z } from "zod";
import { scopeRefSchema, type ScopeRef } from "./context";

export class GitWorkspaceChangedError extends Error {
  constructor(message = gitMessage("gitHost.theGitSnapshotExpiredRefreshChanges")) {
    super(message);
  }
}

/** Bounded Changes reads only. This is not a Git data or mutation response. */
export const gitWorkspaceReadChanged = Object.freeze({ gitWorkspaceReadChanged: 1 as const });
export function isGitWorkspaceReadChanged(value: unknown): value is typeof gitWorkspaceReadChanged {
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === 1 && Object.hasOwn(value, "gitWorkspaceReadChanged") &&
    (value as Partial<typeof gitWorkspaceReadChanged>).gitWorkspaceReadChanged === 1;
}

/** Literal repository-relative UTF-8 paths, not Git pathspec expressions. */
export const gitFilePathSchema = z
  .string()
  .min(1)
  .max(4096)
  .refine(
    (value) =>
      !value.includes("\0") &&
      !value.startsWith("/") &&
      !value.startsWith("\\\\") &&
      !/^[A-Za-z]:/.test(value) &&
      !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\uFFFD/.test(
        value,
      ) &&
      value
        .split("/")
        .every(
          (part) =>
            part !== "" &&
            part !== "." &&
            part !== ".." &&
            part.toLowerCase() !== ".git",
        ),
    { error: () => gitMessage("gitHost.invalidFilePath") },
  );
/** Read freshness only; this is never authority for a mutation. */
export const gitRevisionSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const gitDiffRequestSchema = z
  .object({
    scope: scopeRefSchema,
    path: gitFilePathSchema,
    revision: gitRevisionSchema,
  })
  .strict();
export type GitDiffRequest = z.infer<typeof gitDiffRequestSchema>;
export const gitDiffBatchRequestSchema = z
  .object({
    scope: scopeRefSchema,
    revision: gitRevisionSchema,
    paths: z.array(gitFilePathSchema).min(1).max(64).refine(
      (paths) => new Set(paths).size === paths.length,
    ),
  })
  .strict();
export type GitDiffBatchRequest = z.infer<typeof gitDiffBatchRequestSchema>;
export interface GitWorkspaceFile {
  path: string;
  originalPath?: string;
  indexStatus: string;
  worktreeStatus: string;
  kind: "tracked" | "untracked" | "conflict";
  submodule: boolean;
}
/** Display only: never a revision or authority for a write. */
export interface GitWorkspaceSummary {
  /** Already present in porcelain status; invalidates the editor's line comparison on commit. */
  head?: string | null;
  /** Missing is not a clean Git status; legacy summaries omit this field. */
  repository?: "missing";
  scope: ScopeRef;
  branch: string | null;
  changedFiles: number;
  conflicts: number;
}
export interface GitWorkspaceSnapshot {
  scope: ScopeRef;
  root: string;
  revision: string;
  head: string | null;
  branch: string | null;
  upstream: string | null;
  ahead: number;
  behind: number;
  operation: "none" | "merge" | "rebase" | "cherry-pick" | "revert" | "unknown";
  files: GitWorkspaceFile[];
}
export interface GitDiffPart {
  kind: "patch" | "text" | "binary" | "unavailable" | "empty";
  text: string;
  /** A bounded batch read returned a UTF-8 prefix, not a full patch. */
  truncated?: true;
}
export interface GitWorkspaceDiff {
  scope: ScopeRef;
  path: string;
  revision: string;
  /** Final HEAD-to-working content; reading never modifies the Git index. */
  changes: GitDiffPart;
}
