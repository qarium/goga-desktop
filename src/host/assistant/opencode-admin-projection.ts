import type { TopicContextRef } from "../../shared/worktrees";
import { captureOpenCodeFileApply, captureOpenCodeFileCreate } from "./opencode-file-apply";
import type { OpenCodeProjectedFile } from "./opencode-patch-controls";

type Captured = Awaited<ReturnType<typeof captureOpenCodeFileApply>>;
type Prepared = Awaited<ReturnType<Captured["prepare"]>>;
type Acquire = Parameters<Prepared["commit"]>[0];
type NativePatchPreview = Parameters<OpenCodeProjectedFile["prepare"]>[0];
type Grant = { acquire: Acquire; signal: AbortSignal; beforePublish(): void };
export type OpenCodeApprovedPatchDispatch = (
  scope: TopicContextRef,
  path: string,
  run: (grant: Grant) => Promise<unknown>,
  signal: AbortSignal,
) => Promise<unknown>;

/** A Main-only projection, never a renderer API. OpenCodePatchControls calls
 * the publisher only after the exact earlier approval, native completion and
 * projected byte match. The separate editor handoff is not another approval. */
export async function bindOpenCodeAdminProjection(
  host: Parameters<typeof captureOpenCodeFileApply>[0],
  binding: Parameters<typeof captureOpenCodeFileApply>[1],
  path: string,
  dispatch: OpenCodeApprovedPatchDispatch,
  lifetime: AbortSignal,
): Promise<OpenCodeProjectedFile> {
  const initial = await captureOpenCodeFileApply(host, binding, path, lifetime);
  return Object.freeze({
    relative: path,
    baseText: initial.baseText,
    async prepare(preview: NativePatchPreview, signal: AbortSignal) {
      if (preview.relative !== path) return;
      const parent = AbortSignal.any([lifetime, signal]);
      // Re-capture before each review so a later native edit can use the
      // actually published earlier base, never an obsolete copy.
      const expected = await captureOpenCodeFileApply(
        host,
        binding,
        path,
        parent,
      );
      if (expected.baseText !== preview.oldText) return;
      const proposed = await expected.prepare(preview.newText);
      let consumed = false;
      return {
        detail: proposed.preview.detail,
        async publish(turn: AbortSignal) {
          const active = AbortSignal.any([parent, turn]);
          if (consumed)
            throw Error("OpenCode native patch publication unavailable");
          consumed = true;
          active.throwIfAborted();
          await binding.checkOwner();
          active.throwIfAborted();
          await dispatch(
            binding.scope,
            path,
            ({ acquire, beforePublish, signal: renderer }) =>
              proposed.commit(acquire, { signal: renderer, beforePublish }),
            active,
          );
        },
      };
    },
  });
}

export async function prepareOpenCodeAdminCreation(
  host: Parameters<typeof captureOpenCodeFileCreate>[0],
  binding: Parameters<typeof captureOpenCodeFileCreate>[1],
  path: string,
  text: string,
  dispatch: OpenCodeApprovedPatchDispatch,
  lifetime: AbortSignal,
): ReturnType<OpenCodeProjectedFile["prepare"]> {
  const prepared = await captureOpenCodeFileCreate(host, binding, path, text, lifetime).catch(async () => {
    // Invalid content or a now-present file is not a user's rejection.
    lifetime.throwIfAborted();
    await binding.checkOwner();
    lifetime.throwIfAborted();
    return undefined;
  });
  if (!prepared) return;
  let consumed = false;
  return {
    detail: prepared.detail,
    async publish(turn) {
      const active = AbortSignal.any([lifetime, turn]);
      if (consumed) throw Error("OpenCode native file creation unavailable");
      consumed = true;
      active.throwIfAborted();
      await binding.checkOwner();
      active.throwIfAborted();
      await dispatch(binding.scope, path, ({ acquire, beforePublish, signal }) =>
        prepared.commit(acquire, { signal, beforePublish }), active);
    },
  };
}
