import { z } from "zod";
import { isOverviewPath } from "./project-overview";
import type { OperationScope } from "./operation-scopes";
import { topicContextRefSchema } from "./worktrees";

export const openCodeEditorTicketSchema = z.strictObject({
  id: z.string().uuid(),
  scope: topicContextRefSchema,
  path: z
    .string()
    .max(512)
    .refine((path) => isOverviewPath(path)),
});
export type OpenCodeEditorTicket = z.infer<typeof openCodeEditorTicketSchema>;

export const openCodePublicationInvoke = "goga:opencode-editor-publication";
export const openCodePublicationChallenge =
  "goga:opencode-editor-publication-challenge";
export const openCodePublicationOffer =
  "goga:opencode-editor-publication-offer";
export const openCodePublicationArgument = "--goga-opencode-editor-publication";
const subscription = z.number().int().positive().max(0xffff_ffff);
export const openCodePublicationOfferSchema = z.strictObject({
  challenge: z.string().uuid(),
  subscription,
  ticket: openCodeEditorTicketSchema,
});
export const openCodePublicationRequestSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("enroll"), challenge: z.string().uuid() }),
  z.strictObject({
    kind: z.literal("listen"),
    challenge: z.string().uuid(),
    subscription,
  }),
  z.strictObject({
    kind: z.literal("unlisten"),
    challenge: z.string().uuid(),
    subscription,
  }),
  z.strictObject({
    kind: z.literal("decline"),
    ...openCodePublicationOfferSchema.shape,
  }),
  z.strictObject({
    kind: z.literal("submit"),
    challenge: z.string().uuid(),
    ticket: openCodeEditorTicketSchema,
  }),
]);
export const OPEN_CODE_PUBLICATION_SCOPES = {
  enroll: "context-lifecycle",
  listen: "context-lifecycle",
  unlisten: "context-lifecycle",
  decline: "owner-ticket",
  submit: "owner-ticket",
} as const satisfies Record<
  z.infer<typeof openCodePublicationRequestSchema>["kind"],
  OperationScope
>;

export interface OpenCodeEditorPublicationAPI {
  enroll(): Promise<true>;
  onApprovedTicket(
    callback: (ticket: OpenCodeEditorTicket) => Promise<unknown>,
  ): () => void;
  submit(ticket: OpenCodeEditorTicket): Promise<unknown>;
}
