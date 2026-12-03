import {
  openCodeEditorTicketSchema,
  type OpenCodeEditorTicket,
} from "../../shared/opencode-editor-publication";
import type { TopicContextRef } from "../../shared/worktrees";
import type { createOpenCodeEditorLeaseGate } from "./opencode-editor-leases";

type EditorGate = Pick<
  ReturnType<typeof createOpenCodeEditorLeaseGate>,
  "withPublication"
>;

/** Invoke only after explicit user approval, using the same gate instance
 * shared by every retained Project/Overview/conflict editor in this shell.
 * isClean must read synchronously from the retained stores, not React props. */
export function publishOpenCodeEditorTicket<T>(
  gate: EditorGate,
  raw: unknown,
  isClean: (scope: TopicContextRef, path: string) => boolean,
  submit: (ticket: OpenCodeEditorTicket) => Promise<T>,
): Promise<T> {
  const ticket = openCodeEditorTicketSchema.parse(raw);
  Object.freeze(ticket.scope);
  Object.freeze(ticket);
  return gate.withPublication(
    ticket.scope,
    ticket.path,
    () => isClean(ticket.scope, ticket.path),
    () => submit(ticket),
  );
}
