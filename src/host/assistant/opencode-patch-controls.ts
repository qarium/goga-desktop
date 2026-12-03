import { createHash } from "node:crypto";
import type { RequestPermissionRequest, SessionNotification } from "@agentclientprotocol/sdk";
import { openCodePatchPreview } from "./opencode-patch-proof";
import { createOpenCodePatchPublication } from "./opencode-patch-publication";
import { nativePatchReviewBytes } from "./opencode-patch-limits";

type Preview = NonNullable<ReturnType<typeof openCodePatchPreview>>;
export interface OpenCodeProjectedFile {
  /** Host-selected exact path. The worker cannot choose another source. */
  relative: string;
  baseText: string;
  prepare(preview: Preview, signal: AbortSignal): Promise<{
    /** The complete review that must be approved; never use truncated output. */
    detail: string;
    publish(signal: AbortSignal): Promise<void>;
  } | undefined>;
}

export function createOpenCodePatchControls(input: {
  relative: string;
  read(signal: AbortSignal): Promise<string | undefined>;
  check(): Promise<void>;
  approve: OpenCodeProjectedFile["prepare"];
}, lifetime: AbortSignal) {
  const { relative } = input;
  const gate = createOpenCodePatchPublication(input, lifetime);
  return {
    async qualify(request: RequestPermissionRequest, sessionId: string) {
      if (request.sessionId !== sessionId || request.toolCall.kind !== "edit") return;
      await gate.beforeFollowUp(lifetime);
      await input.check();
      const current = await input.read(lifetime);
      const preview = openCodePatchPreview(request, { relative, current, sessionId });
      if (!preview) return;
      const review = await input.approve(preview, lifetime);
      if (
        !review || typeof review.detail !== "string" || !review.detail.trim() ||
        Buffer.byteLength(review.detail) > nativePatchReviewBytes || /[\x00-\x08\x0b-\x1f\x7f]/.test(review.detail)
      ) return;
      return Object.freeze({
        label: "patch" as const, detail: review.detail, path: relative,
        // Compare the exact edit across a paused request, not the localized
        // review text, provider's call ID, or a path-only duplicate check.
        identity:createHash("sha256").update(JSON.stringify([preview.oldText ?? null,preview.newText])).digest("hex"),
        mutates: true as const,
        prepare: (turn: AbortSignal) => gate.prepare(preview, review.publish, turn),
      });
    },
    update(event: SessionNotification, sessionId: string) {
      if (event.sessionId !== sessionId || event.update.sessionUpdate !== "tool_call_update") return;
      const { status, toolCallId } = event.update;
      return (status === "completed" || status === "failed") && gate.notify(toolCallId, status);
    },
    beforeFollowUp: gate.beforeFollowUp,
  };
}
