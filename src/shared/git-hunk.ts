import { z } from "zod";
import { scopeRefSchema } from "./context";
import { gitFilePathSchema } from "./git-workspace";
import { gitCommitRequestSchema } from "./git-commit";

const source = z
  .string()
  .max(1024 * 1024)
  .refine(
    (value) =>
      !value.includes("\0") &&
      !/[\uD800-\uDFFF]/u.test(value) &&
      new TextEncoder().encode(value).length <= 1024 * 1024,
  );

// The editor supplies its observation, never a patch, blob id or index to publish.
export const gitHunkSchema = z
  .object({
    scope: scopeRefSchema,
    path: gitFilePathSchema,
    head: z
      .string()
      .regex(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/)
      .nullable(),
    base: source,
    current: source,
    index: z.number().int().min(0).max(100_000),
    message: gitCommitRequestSchema.shape.message,
  })
  .strict();
export const gitHunkRollbackSchema = gitHunkSchema.extend({ message: z.literal("") });
export type GitHunkRequest = z.infer<typeof gitHunkSchema>;
