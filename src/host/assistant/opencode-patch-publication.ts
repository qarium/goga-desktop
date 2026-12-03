import type { OpenCodeApprovalActivation } from "./opencode-acp-session";
import type { openCodePatchPreview } from "./opencode-patch-proof";

type Patch = NonNullable<ReturnType<typeof openCodePatchPreview>>;
type Publish = (signal: AbortSignal) => Promise<void>;
const unavailable = () => Error("OpenCode native patch publication unavailable");

type Write = {
  patch: Patch;
  result: Promise<boolean>;
  signal: AbortSignal;
  publish: Publish;
  finish(ok: boolean): void;
  completing: boolean;
};

/** A publication fence, not a tool or an agent loop. OpenCode applies the
 * reviewed diff to its private projection. The host must prove the resulting
 * bytes and complete exact publication before another model request or Bash
 * can consume a success from the worker. Unknown outcomes fail closed. */
export function createOpenCodePatchPublication(input: {
  read(signal: AbortSignal): Promise<string | undefined>;
  check(): Promise<void>;
}, lifetime: AbortSignal) {
  let active: Write | undefined;
  let failed = false;
  let revision = 0;
  const used = new Set<string>();
  const allowed = () => !lifetime.aborted && !failed;

  return {
    async prepare(patch: Patch, publish: Publish, turn: AbortSignal): Promise<OpenCodeApprovalActivation> {
      const at = revision;
      const signal = AbortSignal.any([lifetime, turn]);
      if (!allowed() || active || used.has(patch.id) || used.size >= 100)
        throw unavailable();
      await input.check();
      signal.throwIfAborted();
      if (await input.read(signal) !== patch.oldText) throw unavailable();
      await input.check();
      return Object.freeze({
        activate() {
          if (!allowed() || signal.aborted || active || at !== revision || used.has(patch.id))
            throw unavailable();
          used.add(patch.id);
          revision++;
          let resolve!: (ok: boolean) => void;
          const result = new Promise<boolean>((accept) => { resolve = accept; });
          const stopped = () => lease.finish(false);
          const lease: Write = {
            patch, result, signal, publish, completing: false,
            finish(ok) {
              if (active !== lease) return;
              signal.removeEventListener("abort", stopped);
              if (!ok) failed = true;
              active = undefined;
              resolve(ok);
            },
          };
          active = lease;
          signal.addEventListener("abort", stopped, { once: true });
          if (signal.aborted) stopped();
        },
      });
    },
    notify(id: string, status: "completed" | "failed") {
      const lease = active;
      if (!lease || lease.patch.id !== id || lease.completing) return false;
      lease.completing = true;
      if (status === "failed") { lease.finish(false); return true; }
      void (async () => {
        const { signal } = lease;
        try {
          signal.throwIfAborted();
          await input.check();
          if (await input.read(signal) !== lease.patch.newText) throw unavailable();
          await input.check();
          signal.throwIfAborted();
          await lease.publish(signal); // The editor/worktree fence is enforced here.
          signal.throwIfAborted();
          lease.finish(true);
        } catch { lease.finish(false); }
      })();
      return true;
    },
    async beforeFollowUp(turn: AbortSignal) {
      const signal = AbortSignal.any([turn, lifetime]);
      if (active) {
        const result = active.result;
        let listener!: () => void;
        try {
          const cancelled = new Promise<false>((resolve) => {
            listener = () => resolve(false);
            signal.addEventListener("abort", listener, { once: true });
            if (signal.aborted) listener();
          });
          if (!await Promise.race([result, cancelled])) throw unavailable();
        } finally { signal.removeEventListener("abort", listener); }
      }
      if (!allowed() || signal.aborted || active) throw unavailable();
    },
  };
}
