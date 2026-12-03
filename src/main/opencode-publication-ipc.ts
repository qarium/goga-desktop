import { randomUUID } from "node:crypto";
import type {
  BrowserWindow,
  IpcMain,
  IpcMainInvokeEvent,
  WebFrameMain,
} from "electron";
import {
  OPEN_CODE_PUBLICATION_SCOPES,
  openCodePublicationChallenge,
  openCodePublicationInvoke,
  openCodePublicationOffer,
  type OpenCodeEditorTicket,
  openCodePublicationRequestSchema,
} from "../shared/opencode-editor-publication";
import { createOpenCodePublicationBroker } from "./opencode-publication-broker";
import { validShellSender } from "./security";

const denied = () => Error("OpenCode editor publication unavailable");
type Broker = ReturnType<typeof createOpenCodePublicationBroker>;
type OfferArguments = Parameters<Broker["issue"]>;
type Epoch = {
  challenge: string;
  frameToken: string;
  processId: number;
  document?: ReturnType<Broker["enroll"]>;
  subscription?: number;
  lastSubscription: number;
};

type Dispatch = {
  epoch: Epoch;
  document: ReturnType<Broker["enroll"]>;
  subscription: number;
  ticket: OpenCodeEditorTicket;
  abort: AbortController;
  started: boolean;
  cancel(): void;
  finish(outcome: { value: unknown } | { error: unknown }): void;
};
const sameTicket = (a: OpenCodeEditorTicket, b: OpenCodeEditorTicket) =>
  a.id === b.id &&
  a.path === b.path &&
  a.scope.projectId === b.scope.projectId &&
  a.scope.contextId === b.scope.contextId &&
  a.scope.year === b.scope.year &&
  a.scope.topic === b.scope.topic &&
  a.scope.branch === b.scope.branch &&
  a.scope.revision === b.scope.revision;

function currentFrame(
  window: BrowserWindow,
  shellURL: string,
  frame: WebFrameMain | null,
): frame is WebFrameMain {
  const wc = window.webContents;
  return (
    !!frame &&
    !wc.isDestroyed() &&
    !frame.detached &&
    validShellSender(
      wc.id,
      wc.id,
      frame.url,
      shellURL,
      frame.parent === null,
    ) &&
    frame.frameToken === wc.mainFrame.frameToken &&
    frame.processId === wc.mainFrame.processId
  );
}

/** Opt-in admin channel. Install before loading the actual built shell, and
 * pair with the explicit preload enable argument. No new route calls offer()
 * by default, and a renderer cannot create a publication closure. */
export function registerOpenCodePublicationIPC(
  ipc: Pick<IpcMain, "handle" | "removeHandler">,
  { window, shellURL }: { window: BrowserWindow; shellURL: string },
) {
  const broker = createOpenCodePublicationBroker();
  const wc = window.webContents;
  let epoch: Epoch | undefined;
  let disposed = false;
  let dispatch: Dispatch | undefined;

  const invalidate = () => {
    const old = epoch;
    epoch = undefined;
    if (dispatch?.epoch === old) dispatch?.cancel();
    if (old?.document) broker.invalidate(old.document);
  };
  const navigation = (details: {
    isMainFrame: boolean;
    isSameDocument: boolean;
  }) => {
    if (details.isMainFrame && !details.isSameDocument) invalidate();
  };
  const loaded = (
    _event: unknown,
    main: boolean,
    processId: number,
    routingId: number,
  ) => {
    if (disposed || !main || wc.isDestroyed()) return;
    const frame = wc.mainFrame;
    if (
      !currentFrame(window, shellURL, frame) ||
      frame.processId !== processId ||
      frame.routingId !== routingId
    )
      return;
    // A repeated successful load notice cannot rotate the same document.
    if (epoch) return;
    const next = {
      challenge: randomUUID(),
      frameToken: frame.frameToken,
      processId: frame.processId,
      lastSubscription: 0,
    };
    epoch = next;
    try {
      frame.send(openCodePublicationChallenge, next.challenge);
    } catch {
      invalidate();
    }
  };
  const accept = (
    event: IpcMainInvokeEvent,
    challenge: string,
    expected?: Epoch,
  ) => {
    const frame = event.senderFrame;
    if (
      disposed ||
      event.sender !== wc ||
      !epoch ||
      (expected && epoch !== expected) ||
      epoch.challenge !== challenge ||
      !currentFrame(window, shellURL, frame) ||
      epoch.frameToken !== frame.frameToken ||
      epoch.processId !== frame.processId
    )
      throw denied();
    return epoch;
  };
  ipc.handle(openCodePublicationInvoke, async (event, raw: unknown) => {
    const request = openCodePublicationRequestSchema.parse(raw);
    const selected = accept(event, request.challenge);
    if (
      request.kind === "enroll" &&
      OPEN_CODE_PUBLICATION_SCOPES.enroll === "context-lifecycle"
    ) {
      await broker.whenDrained();
      const same = accept(event, request.challenge, selected);
      same.document ??= broker.enroll();
      return true;
    }
    if (!selected.document) throw denied();
    if (request.kind === "listen") {
      if (request.subscription <= selected.lastSubscription) throw denied();
      if (dispatch?.epoch === selected) dispatch.cancel();
      selected.lastSubscription = request.subscription;
      selected.subscription = request.subscription;
      return true;
    }
    if (request.kind === "unlisten") {
      if (selected.subscription !== request.subscription) return false;
      delete selected.subscription;
      if (
        dispatch?.epoch === selected &&
        dispatch.subscription === request.subscription
      )
        dispatch.cancel();
      return true;
    }
    if (request.kind === "decline") {
      if (
        dispatch?.epoch !== selected ||
        dispatch.subscription !== request.subscription ||
        !sameTicket(dispatch.ticket, request.ticket) ||
        dispatch.started
      )
        return false;
      dispatch.cancel();
      return true;
    }
    if (request.kind !== "submit") throw denied();
    const active =
      dispatch?.ticket.id === request.ticket.id ? dispatch : undefined;
    if (!active) return broker.submit(selected.document, request.ticket);
    if (
      active.epoch !== selected ||
      active.subscription !== selected.subscription ||
      active.started
    )
      throw denied();
    if (!sameTicket(active.ticket, request.ticket)) {
      active.cancel();
      throw denied();
    }
    active.started = true;
    try {
      const value = await broker.submit(selected.document, request.ticket);
      active.finish({ value });
      return value;
    } catch (error) {
      active.finish({ error });
      throw error;
    }
  });
  const dispose = () => {
    if (disposed) return;
    disposed = true;
    invalidate();
    ipc.removeHandler(openCodePublicationInvoke);
    wc.removeListener("did-start-navigation", navigation);
    wc.removeListener("did-frame-finish-load", loaded);
    wc.removeListener("render-process-gone", invalidate);
    wc.removeListener("destroyed", invalidate);
    window.removeListener("unresponsive", unresponsive);
    window.removeListener("closed", dispose);
  };
  const unresponsive = () => {
    if (epoch) delete epoch.subscription;
    dispatch?.cancel();
  };
  window.on("unresponsive", unresponsive);
  wc.on("did-start-navigation", navigation);
  wc.on("did-frame-finish-load", loaded);
  wc.on("render-process-gone", invalidate);
  wc.on("destroyed", invalidate);
  window.on("closed", dispose);
  return {
    offer(
      scope: OfferArguments[1],
      path: OfferArguments[2],
      run: OfferArguments[3],
    ) {
      if (disposed || !epoch?.document) throw denied();
      return broker.issue(epoch.document, scope, path, run);
    },
    /** Host-only continuation after native execution and exact byte proof.
     * Only an already listening App receives this one-use submission. */
    async dispatchApprovedPatch(
      scope: OfferArguments[1],
      path: OfferArguments[2],
      run: OfferArguments[3],
      parent: AbortSignal,
    ) {
      const selected = epoch;
      const frame = wc.isDestroyed() ? null : wc.mainFrame;
      if (
        disposed ||
        dispatch ||
        parent.aborted ||
        !selected?.document ||
        selected.subscription === undefined ||
        !currentFrame(window, shellURL, frame) ||
        frame.frameToken !== selected.frameToken ||
        frame.processId !== selected.processId
      )
        throw denied();
      const document = selected.document;
      const subscription = selected.subscription;
      const abort = new AbortController();
      const ticket = broker.issue(document, scope, path, async (grant) => {
        const signal = AbortSignal.any([grant.signal, abort.signal, parent]);
        signal.throwIfAborted();
        return run({
          signal,
          async acquire(wanted, relative) {
            signal.throwIfAborted();
            return grant.acquire(wanted, relative);
          },
          beforePublish() {
            signal.throwIfAborted();
            grant.beforePublish();
          },
        });
      });
      return new Promise<unknown>((resolve, reject) => {
        const cancelled = () => active.cancel();
        const active: Dispatch = {
          epoch: selected,
          document,
          subscription,
          ticket,
          abort,
          started: false,
          finish(outcome) {
            if (dispatch !== active) return;
            dispatch = undefined;
            parent.removeEventListener("abort", cancelled);
            if ("error" in outcome) reject(outcome.error);
            else resolve(outcome.value);
          },
          cancel() {
            if (dispatch !== active) return;
            abort.abort();
            if (active.started) return; // Real host settlement now owns the result.
            try {
              broker.dismiss(document, ticket.id);
            } catch {
              /* Document already lost. */
            }
            active.finish({ error: denied() });
          },
        };
        dispatch = active;
        parent.addEventListener("abort", cancelled, { once: true });
        if (parent.aborted) return active.cancel();
        try {
          frame.send(openCodePublicationOffer, {
            challenge: selected.challenge,
            subscription,
            ticket,
          });
        } catch {
          active.cancel();
        }
      });
    },
    dispose,
  };
}
