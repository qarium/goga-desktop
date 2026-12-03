import { z } from "zod";
import { overviewPathSchema, overviewTextSchema } from "./project-overview";

export const navLanguages = [
  "golang",
  "kotlin",
  "javascript",
  "python",
  "swift",
] as const;
export type NavLanguage = (typeof navLanguages)[number];
export const navLeaseSchema = z.string().uuid();
export const navPointSchema = z
  .object({
    line: z.number().int().nonnegative(),
    character: z.number().int().nonnegative(),
  })
  .strict();
export type NavPoint = z.infer<typeof navPointSchema>;
export const navDocumentSchema = z
  .object({
    path: overviewPathSchema,
    text: overviewTextSchema,
    version: z.number().int().nonnegative(),
    languageId: z.string().min(1).max(32),
  })
  .strict();
export type NavDocument = z.infer<typeof navDocumentSchema>;
export type NavLocation = { path: string; start: NavPoint; end: NavPoint };
export type NavResult =
  | { kind: "found"; targets: NavLocation[] }
  | { kind: "unavailable" | "missing" | "stale"; reason: string };
export type NavActivation =
  | { kind: "ready"; language: NavLanguage }
  | { kind: "unavailable" | "stale"; reason: string };
