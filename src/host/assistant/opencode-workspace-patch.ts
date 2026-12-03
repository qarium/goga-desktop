import type { RequestPermissionRequest, SessionNotification } from "@agentclientprotocol/sdk";
import { createOpenCodePatchControls, type OpenCodeProjectedFile } from "./opencode-patch-controls";
import { isAssistantWorkspacePath } from "./workspace-reader";

const logicalRoot = "/lab/project/";
const identifier = /^[a-zA-Z0-9_.:-]{1,256}$/;
const unavailable = () => Error("OpenCode workspace patch unavailable");
type Controls = ReturnType<typeof createOpenCodePatchControls>;

function targetOf(request: RequestPermissionRequest, sessionId: string) {
  const { kind, toolCallId, title, locations, content } = request.toolCall;
  const location = locations?.[0]?.path;
  if (request.sessionId !== sessionId || kind !== "edit" ||
      typeof toolCallId !== "string" || !identifier.test(toolCallId) || locations?.length !== 1 ||
      typeof location !== "string" || !location.startsWith(logicalRoot)) return;
  const relative = location.slice(logicalRoot.length);
  const diff = content?.[0];
  if (!isAssistantWorkspacePath(relative) || (title !== relative && title !== location) ||
      content?.length !== 1 || diff?.type !== "diff" || diff.path !== location) return;
  return relative;
}

/** The live project never becomes the worker's CWD. A requested target must
 * be in a projected directory, then pass its exact-file proof and the same
 * publication fence as an edit of an open file. Only one action at a time can
 * advance from an approved preview to a live write. */
export function createOpenCodeWorkspacePatchControls(input: {
  read(relative: string, signal: AbortSignal): Promise<string | undefined>;
  project(relative: string, signal: AbortSignal): Promise<OpenCodeProjectedFile | undefined>;
  create?(relative: string, text: string, signal: AbortSignal): ReturnType<OpenCodeProjectedFile["prepare"]>;
  owner(): Promise<void>;
}, lifetime: AbortSignal) {
  const seen = new Set<string>();
  let version = 0;
  let active: { id: string; sessionId: string; control: Controls } | undefined;

  async function check() {
    lifetime.throwIfAborted();
    await input.owner();
    lifetime.throwIfAborted();
  }

  async function beforeFollowUp(turn: AbortSignal) {
    lifetime.throwIfAborted();
    turn.throwIfAborted();
    while (active) {
      const pending = active;
      await pending.control.beforeFollowUp(turn);
      if (active === pending) active = undefined;
    }
    lifetime.throwIfAborted();
    turn.throwIfAborted();
  }

  return {
    async qualify(request: RequestPermissionRequest, sessionId: string) {
      const relative = targetOf(request, sessionId);
      const id = request.toolCall.toolCallId;
      if (relative === undefined || seen.has(id) || seen.size >= 100) return;
      seen.add(id);
      await beforeFollowUp(lifetime);
      const control = createOpenCodePatchControls({
        relative,
        check,
        async read(signal) {
          const text = await input.read(relative, signal);
          signal.throwIfAborted();
          return text;
        },
        async approve(preview, signal) {
          if (preview.oldText === undefined) return input.create?.(relative, preview.newText, signal);
          // Lazily pin the live file: do not perform a Git diff or create a
          // permission card for all the other files visible in the projection.
          const target = await input.project(relative, signal);
          if (!target || target.relative !== relative || target.baseText !== preview.oldText) return;
          signal.throwIfAborted();
          return target.prepare(preview, signal);
        },
      }, lifetime);
      const offer = await control.qualify(request, sessionId);
      if (!offer) return;
      let used = false;
      return Object.freeze({
        ...offer,
        async prepare(signal: AbortSignal) {
          await beforeFollowUp(signal);
          const at = version;
          const grant = await offer.prepare(signal);
          return Object.freeze({
            activate() {
              if (used || active || at !== version || lifetime.aborted || signal.aborted)
                throw unavailable();
              grant.activate();
              used = true;
              version++;
              active = { id, sessionId, control };
            },
          });
        },
      });
    },
    update(event: SessionNotification, sessionId: string) {
      return !!active && active.sessionId === sessionId && event.sessionId === sessionId &&
        event.update.sessionUpdate === "tool_call_update" && event.update.toolCallId === active.id &&
        active.control.update(event, sessionId);
    },
    beforeFollowUp,
  };
}
