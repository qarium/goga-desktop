import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { expect, it, vi } from "vitest";
import { createOpenCodePatchControls } from "../src/host/assistant/opencode-patch-controls";
const relative = ".goga/pipelines/sample.yml";
const absolute = "/lab/project/" + relative;
const oldText = "name: old\n";
const newText = "name: new\n";
const permission: RequestPermissionRequest = {
  sessionId: "ses_stock", options: [], toolCall: {
    toolCallId:"call_fixture", kind:"edit", title:relative,
    rawInput:{patchText:"*** Begin Patch\n*** Update File: "+relative+"\n@@\n-name: old\n+name: new\n*** End Patch"},
    content:[{type:"diff",path:absolute,oldText,newText}],locations:[{path:absolute}],
  },
};
const signal = new AbortController().signal;
it("offers only the host-prepared review for an exact stock patch and verifies native file bytes before publication", async () => {
  let bytes=oldText;
  const publish=vi.fn(async()=>{});
  const approve=vi.fn(async()=>({ detail:"review the actual diff", publish }));
  const controls=createOpenCodePatchControls({relative, read:async()=>bytes, check:async()=>{}, approve},signal);
  const card=await controls.qualify(permission, "ses_stock");
  expect(card).toMatchObject({label:"patch",detail:"review the actual diff",path:relative,mutates:true});
  expect(approve).toHaveBeenCalledExactlyOnceWith({id:"call_fixture",relative,oldText,newText},expect.any(AbortSignal));
  const activation=await card!.prepare(signal);
  expect(publish).not.toHaveBeenCalled();
  activation.activate();
  bytes=newText;
  controls.update({sessionId:"ses_other",update:{sessionUpdate:"tool_call_update",toolCallId:"call_fixture",status:"completed"}},"ses_stock");
  expect(publish).not.toHaveBeenCalled();
  controls.update({sessionId:"ses_stock",update:{sessionUpdate:"tool_call_update",toolCallId:"call_fixture",status:"completed"}},"ses_stock");
  await controls.beforeFollowUp(signal);
  expect(publish).toHaveBeenCalledOnce();
});
