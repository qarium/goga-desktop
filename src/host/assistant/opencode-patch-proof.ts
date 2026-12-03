import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { isAssistantWorkspacePath } from "./workspace-reader";
import { assertLegacyOpenCodeProjectionText } from "./opencode-legacy-projection-admission";
import { nativePatchTextBytes as maxText } from "./opencode-patch-limits";

const guestCwd = "/lab/project/";
const maxPatch = 112 * 1024;

/** Admission for the stock permission envelope, not a patch interpreter.
 * Only one exact file can be offered. An add has no old bytes; an existing
 * empty file is still an update. The caller checks the projection before
 * granting and after the native tool actually returns. */
export function openCodePatchPreview(
  request: RequestPermissionRequest,
  expected: { sessionId: string; relative: string; current: string | undefined },
) {
  const { relative, current, sessionId } = expected;
  if (
    request.sessionId !== sessionId ||
    !isAssistantWorkspacePath(relative) ||
    (current !== undefined && Buffer.byteLength(current) > maxText)
  ) return;
  const target = guestCwd + relative;
  const card = request.toolCall;
  const { rawInput, toolCallId } = card;
  const diff = card.content?.[0];
  if (
    card.kind !== "edit" ||
    (card.title !== target && card.title !== relative) ||
    typeof toolCallId !== "string" || !/^[a-zA-Z0-9_.:-]{1,256}$/.test(toolCallId) ||
    card.locations?.length !== 1 || card.locations[0].path !== target ||
    card.content?.length !== 1 || diff?.type !== "diff" || diff.path !== target ||
    diff.oldText !== current || typeof diff.newText !== "string" ||
    Buffer.byteLength(diff.newText) > maxText || diff.newText === current ||
    !rawInput || typeof rawInput !== "object" || Array.isArray(rawInput) ||
    Object.keys(rawInput).length !== 1 || !Object.hasOwn(rawInput, "patchText")
  ) return;
  const raw = (rawInput as { patchText?: unknown }).patchText;
  if (typeof raw !== "string" || Buffer.byteLength(raw) > maxPatch || raw.includes("\0")) return;
  const lines = raw.trimEnd().split(/\r?\n/u);
  const adding = current === undefined;
  const prefix = adding ? "*** Add File: " : "*** Update File: ";
  const body = lines.slice(2, -1);
  if (
    lines.length < (adding ? 3 : 5) ||
    lines[0] !== "*** Begin Patch" ||
    ![relative, target].some((file) => lines[1] === prefix + file) ||
    lines.at(-1) !== "*** End Patch"
  ) return;
  if (adding) {
    if (body.some(line => !line.startsWith("+"))) return;
    // Add is a literal file body, not a diff. Independently check that the
    // reviewed bytes are exactly the bytes in the stock request.
    const text = body.map(line => line.slice(1)).join("\n");
    if ((text && !text.endsWith("\n") ? text + "\n" : text) !== diff.newText) return;
  } else if (body.some(line => line.startsWith("***") && line !== "*** End of File")) return;
  try {
    if (current !== undefined) assertLegacyOpenCodeProjectionText(relative, current);
    assertLegacyOpenCodeProjectionText(relative, diff.newText);
  } catch { return; }
  return Object.freeze({ id: toolCallId, relative, oldText: current, newText: diff.newText });
}
