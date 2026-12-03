import { randomUUID } from "node:crypto";
import {
  openCodeEditorTicketSchema,
  type OpenCodeEditorTicket,
} from "../shared/opencode-editor-publication";
import type { TopicContextRef } from "../shared/worktrees";

type Document = { readonly epoch: symbol };
type CleanEditorLease = {
  assertActive(): void;
  release(): void;
};
type AuthorizePublication = {
  signal: AbortSignal;
  acquire(
    scope: TopicContextRef,
    path: string,
  ): Promise<CleanEditorLease | null>;
  /** Call synchronously immediately before issuing the one atomic file write. */
  beforePublish(): void;
};
type Offer = {
  ticket: Readonly<OpenCodeEditorTicket>;
  run(grant: AuthorizePublication): Promise<unknown>;
};
const changed = () => Error("OpenCode editor publication unavailable");
const equal = (a: OpenCodeEditorTicket, b: OpenCodeEditorTicket) =>
  a.id === b.id &&
  a.path === b.path &&
  a.scope.projectId === b.scope.projectId &&
  a.scope.contextId === b.scope.contextId &&
  a.scope.revision === b.scope.revision &&
  a.scope.year === b.scope.year &&
  a.scope.topic === b.scope.topic &&
  a.scope.branch === b.scope.branch;

/** No IPC registration. The eventual owner must enroll only the validated
 * top-level shell document, and invalidate synchronously on its navigation,
 * process loss, or destruction. Neither document proof nor callbacks go to
 * the renderer. An async file check is not a pre-publication fence. */
export function createOpenCodePublicationBroker() {
  let current: Document | undefined;
  let active:
    | { document: Document; abort: AbortController; done: Promise<void> }
    | undefined;
  const offers = new Map<string, Offer>();
  const requireDocument = (document: Document) => {
    if (!current || current !== document) throw changed();
  };

  return {
    whenDrained() {
      return active?.done ?? Promise.resolve();
    },
    /** A new shell starts noneditable until it has successfully enrolled. A
     * lost document's already-issued kernel write must settle first. */
    enroll(): Document {
      if (current || active) throw changed();
      current = Object.freeze({ epoch: Symbol() });
      return current;
    },
    invalidate(document: Document) {
      if (current !== document) return;
      current = undefined;
      offers.clear();
      active?.abort.abort();
    },
    issue(
      document: Document,
      scope: TopicContextRef,
      path: string,
      run: Offer["run"],
    ) {
      requireDocument(document);
      if (offers.size >= 32) throw changed();
      const ticket = openCodeEditorTicketSchema.parse({
        id: randomUUID(),
        scope,
        path,
      });
      Object.freeze(ticket.scope);
      Object.freeze(ticket);
      offers.set(ticket.id, { ticket, run });
      return ticket;
    },
    dismiss(document: Document, id: string) {
      requireDocument(document);
      offers.delete(id);
    },
    /** Call only from the exact enrolled shell IPC request; keep the renderer
     * edit lock until this invocation settles. The ticket proves the path,
     * not arbitrary renderer attestations about the buffers. */
    async submit(document: Document, raw: unknown) {
      requireDocument(document);
      const candidate = openCodeEditorTicketSchema.parse(raw);
      const offer = offers.get(candidate.id);
      if (active || !offer || !equal(offer.ticket, candidate)) throw changed();
      offers.delete(candidate.id);
      let settle!: () => void;
      const done = new Promise<void>((resolve) => {
        settle = resolve;
      });
      const operation = { document, abort: new AbortController(), done };
      active = operation;
      let acquired = false;
      let released = false;
      let linearized = false;
      const assertActive = () => {
        if (
          active !== operation ||
          released ||
          !acquired ||
          operation.abort.signal.aborted
        )
          throw changed();
        requireDocument(document);
      };
      try {
        const result = await offer.run({
          signal: operation.abort.signal,
          async acquire(scope, path) {
            if (
              acquired ||
              active !== operation ||
              current !== document ||
              operation.abort.signal.aborted
            )
              return null;
            const wanted = openCodeEditorTicketSchema.safeParse({
              id: candidate.id,
              scope,
              path,
            });
            if (!wanted.success || !equal(offer.ticket, wanted.data))
              return null;
            acquired = true;
            return {
              assertActive,
              release() {
                released = true;
              },
            };
          },
          beforePublish() {
            assertActive();
            if (linearized) throw changed();
            linearized = true;
          },
        });
        if (!linearized) throw changed();
        // If the document died after the syscall was issued, finishing the
        // old request still drains it. Never retry the publication.
        return result;
      } finally {
        released = true;
        if (active === operation) active = undefined;
        settle();
      }
    },
  };
}
