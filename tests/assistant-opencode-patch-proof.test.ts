import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { expect, it } from "vitest";
import { openCodePatchPreview } from "../src/host/assistant/opencode-patch-proof";

const sessionId = "ses_test";
const relative = ".goga/pipelines/development.yml";
const rooted = "/lab/project/" + relative;
const before = "name: dev\n";
const after = "name: development\n";
const rawInput = { patchText: "*** Begin Patch\n*** Update File: " + relative + "\n@@\n-name: dev\n+name: development\n*** End Patch" };
const exact: RequestPermissionRequest = {
  sessionId, options: [],
  toolCall: {
    kind: "edit", title: relative, toolCallId: "call_fixture", rawInput,
    locations: [{ path: rooted }],
    content: [{ type: "diff", path: rooted, oldText: before, newText: after }],
  },
};
const preview = (request: RequestPermissionRequest, actual = before) =>
  openCodePatchPreview(request, { sessionId, relative, current: actual });

it("uses the pinned stock permission diff, with exact earlier projection bytes", () => {
  expect(preview(exact)).toEqual({ id: 'call_fixture', relative, oldText: before, newText: after });
  expect(preview({ ...exact, sessionId: 'ses_other' })).toBeUndefined();
  expect(preview(exact, 'somebody edited after selection')).toBeUndefined();
});
it("denies multi-target, alias, missing old bytes, new file and alternate operation payloads", () => {
  const request = (tool: Partial<typeof exact.toolCall>) => ({ ...exact, toolCall: { ...exact.toolCall, ...tool } });
  const approved = { type: 'diff' as const, path: rooted, oldText: before, newText: after };
  for (const attempt of [
    request({ locations: [{ path: rooted }, { path: '/lab/project/other' }] }),
    request({ content: [approved, { ...approved, path: '/lab/project/other' }] }),
    request({ content: [{ ...approved, path: '/lab/project/x/../' + relative }] }),
    request({ content: [{ ...approved, oldText: undefined }] }),
    request({ rawInput: { ...rawInput, alternate: true } }),
    request({ rawInput: { patchText: rawInput.patchText.replace('Update File', 'Add File') } }),
    request({ rawInput: { patchText: rawInput.patchText.replace('*** End Patch', '*** Delete File: other\n*** End Patch') } }),
    request({ rawInput: { patchText: rawInput.patchText.replace('@@\n', '*** Move to: other\n@@\n') } }),
    request({ kind: 'execute' }),
  ]) expect(preview(attempt)).toBeUndefined();
});
