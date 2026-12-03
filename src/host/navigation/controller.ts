import { realpath } from "node:fs/promises";
import type {
  NavDocument,
  NavPoint,
  NavResult,
} from "../../shared/overview-navigation";
import {
  interruptible,
  NavigationSession,
  type NavigationLaunch,
} from "./session";

interface Attachment {
  lease: string;
  resolve: () => Promise<NavigationLaunch>;
  lifetime: AbortController;
  query?: AbortController;
}
const stale = (): NavResult => ({ kind: "stale", reason: "stale" });

/** Changes of intent are synchronous; all physical process and buffer changes share one queue.
 * Object identity, not a lease string or filesystem path, fences an A → B → A transition. */
export class NavigationController {
  private intent?: Attachment;
  private running?: { owner: Attachment; session: NavigationSession };
  private tail: Promise<void> = Promise.resolve();
  private disposed = false;

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.tail.then(fn);
    this.tail = result.then(
      () => {},
      () => {},
    );
    return result;
  }
  private async retire() {
    const previous = this.running;
    if (previous) {
      await previous.session.stop();
      this.running = undefined;
    }
  }
  private async ready(owner: Attachment) {
    const signal = owner.lifetime.signal;
    signal.throwIfAborted();
    if (this.running?.owner === owner && this.running.session.healthy)
      return this.running.session;
    await this.retire();
    signal.throwIfAborted();
    const launch = await interruptible(
      owner.resolve(),
      AbortSignal.any([signal, AbortSignal.timeout(45_000)]),
    );
    signal.throwIfAborted();
    if (launch.language === "kotlin" && !launch.documentVisible)
      throw Error("kotlin-model-unavailable");
    const root = await realpath(launch.root);
    signal.throwIfAborted();
    const session: NavigationSession = new NavigationSession(
      { ...launch, root },
      () => {
        // An idle crash can leave a private helper alive; clean it up without waiting for another F12.
        void this.serial(async () => {
          if (this.running?.session === session) await this.retire();
        }).catch(() => {});
      },
    );
    this.running = { owner, session };
    try {
      await session.initialize(signal);
      signal.throwIfAborted();
      return session;
    } catch {
      await this.retire();
      throw Error("startup-failed");
    }
  }
  activate(lease: string, resolve: Attachment["resolve"]): Promise<void> {
    if (this.disposed) return Promise.reject(Error("disposed"));
    if (!this.intent || this.intent.lease !== lease) {
      this.intent?.lifetime.abort();
      this.intent = { lease, resolve, lifetime: new AbortController() };
    }
    const owner = this.intent;
    return this.serial(async () => {
      await this.ready(owner);
    });
  }
  release(lease: string): Promise<void> {
    const owner = this.intent;
    if (!owner || owner.lease !== lease) return Promise.resolve();
    owner.lifetime.abort();
    this.intent = undefined;
    return this.serial(async () => {
      if (this.running?.owner === owner) await this.retire();
    });
  }
  definition(
    lease: string,
    docs: NavDocument[],
    path: string,
    point: NavPoint,
  ): Promise<NavResult> {
    const owner = this.intent;
    if (!owner || owner.lease !== lease) return Promise.resolve(stale());
    owner.query?.abort();
    const query = (owner.query = new AbortController());
    const signal = AbortSignal.any([owner.lifetime.signal, query.signal]);
    return this.serial(async () => {
      try {
        signal.throwIfAborted();
        const session = await this.ready(owner);
        signal.throwIfAborted();
        const result = await session.definition(docs, path, point, signal);
        return signal.aborted ? stale() : result;
      } catch {
        return signal.aborted
          ? stale()
          : { kind: "unavailable", reason: "server-unavailable" };
      } finally {
        if (owner.query === query) delete owner.query;
      }
    });
  }
  dispose(): Promise<void> {
    this.disposed = true;
    this.intent?.lifetime.abort();
    this.intent = undefined;
    return this.serial(() => this.retire());
  }
}
