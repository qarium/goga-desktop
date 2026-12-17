import { z } from "zod";

const identifier = z
  .string()
  .min(1)
  .max(256)
  .regex(/^[^\x00-\x1f\x7f]+$/);
export const environmentGroupsSchema = z
  .array(
    z.strictObject({
      id: identifier,
      projectIds: z.array(identifier).max(10000),
    }),
  )
  .max(10000);

export type EnvironmentGroup = z.infer<typeof environmentGroupsSchema>[number];
export const sharedRuntimeSchema = z
  .array(z.uuid())
  .max(256)
  .refine((ids) => new Set(ids).size === ids.length);

export const sharedEnvironmentDraftsSchema = z
  .array(
    z.strictObject({
      id: z.uuid().optional(),
      key: z.string().max(128),
      // Omitted only to keep an existing secret. Never send a display mask.
      value: z.string().max(65536).optional(),
      secret: z.boolean(),
      groupIds: z.array(identifier).max(10000).optional(),
    }),
  )
  .max(256);
export type SharedEnvironmentDraft = z.infer<
  typeof sharedEnvironmentDraftsSchema
>[number];
export interface SharedEnvironmentVariable extends SharedEnvironmentDraft {
  id: string;
}
export interface SharedEnvironmentDocument {
  variables: SharedEnvironmentVariable[];
  version: string;
}
export interface InheritedEnvironmentVariable extends Omit<
  SharedEnvironmentVariable,
  "groupIds"
> {
  shadowed?: boolean;
}
