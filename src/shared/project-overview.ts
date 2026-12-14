import { z } from "zod";
import type { ProjectDocument } from "./project-documents";
export const isOverviewPath = (v: unknown, root = false): v is string =>
  typeof v === "string" &&
  v.length <= 4096 &&
  ((root && v === "") ||
    (!!v &&
      !/[\\\x00-\x1f\x7f-\x9f]/.test(v) &&
      !v.startsWith("/") &&
      !/^[A-Za-z]:/.test(v) &&
      v
        .split("/")
        .every(
          (p) => !!p && p !== "." && p !== ".." && p.toLowerCase() !== ".git",
        )));
export const overviewPathSchema = z.string().refine((v) => isOverviewPath(v));
export const overviewDirectorySchema = z
  .string()
  .refine((v) => isOverviewPath(v, true));
// One bounded, cancelable read; the renderer continues with the discovered folders.
export const CONTRACT_DIRECTORY_BATCH_SIZE = 32;
export const overviewContractDirectoriesSchema = z.array(overviewDirectorySchema).min(1).max(CONTRACT_DIRECTORY_BATCH_SIZE);
export interface OverviewContractBatch {
  entries: OverviewEntry[];
  directories: string[];
  partial: boolean;
}
export const overviewTextSchema = z.string().max(1024 * 1024);
export const overviewVersionSchema = z
  .string()
  .regex(/^(?:[a-f0-9]{64}|missing)$/);
export const overviewKindSchema = z.enum(["file", "directory"]);
export interface OverviewEntry {
  path: string;
  name: string;
  kind: "file" | "directory" | "unsupported";
  reason?: string;
}
export interface OverviewDirectory {
  path: string;
  entries: OverviewEntry[];
  truncated: boolean;
  /** Tree-only result: a descendant disappeared; not an empty readable folder. */
  missing?: true;
}
/** Inclusive whole-preview budget. Editing is governed separately by the document service. */
export const OVERVIEW_WHOLE_BYTES = 20 * 1024 * 1024;
export const OVERVIEW_PAGE_BYTES = 64 * 1024;
export type OverviewFile = ProjectDocument & { readOnly?: true; paged?: { size: number } };
export type OverviewPageAnchor = "start" | "end";
export type OverviewSearchDirection = "forward" | "backward";
/** Exclusive end; both coordinates are file byte offsets, not JS string indices. */
export interface OverviewMatch { start: number; end: number }
/** A continuation is a cursor, never evidence that the query was absent. */
export type OverviewSearchResult = OverviewMatch | { resumeFrom: number } | null;
export interface OverviewPage extends OverviewMatch { size: number; text: string }
export const overviewPageVersionSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const overviewOffsetSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const overviewPageAnchorSchema = z.enum(["start", "end"]);
export const overviewSearchDirectionSchema = z.enum(["forward", "backward"]);
export const overviewSearchQuerySchema = z.string().min(1).max(1024).refine(
  (q) => !/[\uD800-\uDFFF]/u.test(q),
);

export const overviewFileActionRequestSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("trash"),
      fileOnly: z.literal(true).optional(),
      paths: z.array(overviewPathSchema).min(1).max(128),
    })
    .strict(),
  z
    .object({
      kind: z.literal("rename"),
      fileOnly: z.literal(true).optional(),
      path: overviewPathSchema,
      destination: overviewPathSchema,
    })
    .strict(),
]);
export const overviewFileActionTokenSchema = z.string().uuid();
export type OverviewFileActionRequest = z.infer<
  typeof overviewFileActionRequestSchema
>;
export interface OverviewFileActionPreview {
  token: string;
  kind: "trash" | "rename";
  paths: string[];
  destination?: string;
}
export interface OverviewFileActionResult {
  status: "done" | "partial" | "not-done" | "uncertain";
  completedPaths: string[];
  message: string;
  /** Exact Main-owned diagnostic for a verified execution failure, when recorded. */
  diagnosticRef?: string;
}

/** Main-process clipboard authority. Renderer callers never supply absolute sources. */
export interface FileClipboard {
  readFiles(): Promise<string[]>;
  writeFiles(paths: string[]): Promise<void>;
  /** Optional for injected legacy transports; native adapter always implements it. */
  writeText?(text: string): Promise<void>;
}
export const overviewCopyPathsSchema = z
  .array(overviewPathSchema)
  .min(1)
  .max(128);
export interface OverviewPasteResult {
  status: "done" | "partial" | "not-done" | "uncertain";
  /** Complete top-level entries, relative to the requested workspace. */
  completedPaths: string[];
  /** Reserved top-level entries, including an interrupted partial copy. */
  touchedPaths: string[];
  message: string;
}

export interface OverviewPasteConflict {
  path: string;
  replaceable: boolean;
}
export interface OverviewPastePreview {
  token: string;
  conflicts: OverviewPasteConflict[];
}
export const overviewPasteDecisionsSchema = z
  .array(
    z
      .object({
        path: overviewPathSchema,
        action: z.enum(["replace", "skip"]),
      })
      .strict(),
  )
  .max(10000);
export type OverviewPasteDecision = z.infer<
  typeof overviewPasteDecisionsSchema
>[number];
