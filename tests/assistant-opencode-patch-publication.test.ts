import { expect, it, vi } from "vitest";
import { createOpenCodePatchPublication } from "../src/host/assistant/opencode-patch-publication";
const proof = { id: "call_patch", relative: "fixture.yml", oldText: "old\n", newText: "new\n" };
const session = new AbortController();

it("defers follow-up requests until the exact stock patch was verified and published once", async () => {
  let bytes = proof.oldText;
  let finish!: () => void;
  const write = new Promise<void>((resolve) => { finish=resolve; });
  const publish = vi.fn(async () => write);
  const check = vi.fn(async () => {});
  const gate = createOpenCodePatchPublication({ read: async () => bytes, check }, session.signal);
  const approval = await gate.prepare(proof, publish, session.signal);
  let follow = false;
  const before = gate.beforeFollowUp(session.signal).then(() => { follow=true; });
  await before;
  expect(publish).not.toHaveBeenCalled();
  approval.activate();
  follow=false;
  const later = gate.beforeFollowUp(session.signal).then(() => { follow=true; });
  gate.notify("foreign", "completed");
  expect(publish).not.toHaveBeenCalled();
  bytes=proof.newText;
  gate.notify(proof.id,"completed");
  gate.notify(proof.id,"completed");
  await vi.waitFor(() => expect(publish).toHaveBeenCalledOnce());
  expect(follow).toBe(false);
  finish();
  await later;
  expect(follow).toBe(true);
});

it("cannot publish mismatched bytes or silently continue after an uncertain patch", async () => {
  let bytes = proof.oldText;
  const publish = vi.fn(async () => {});
  const gate = createOpenCodePatchPublication({read:async()=>bytes,check:async()=>{}}, session.signal);
  const approval=await gate.prepare(proof,publish,session.signal);
  approval.activate();
  const later=expect(gate.beforeFollowUp(session.signal)).rejects.toThrow();
  bytes="not what was reviewed\n";
  gate.notify(proof.id,"completed");
  await later;
  await expect(gate.beforeFollowUp(session.signal)).rejects.toThrow();
  await expect(gate.prepare(proof,publish,session.signal)).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
});

it("revokes unpublished write on stop and rejects duplicate activation", async () => {
  const connection=new AbortController();
  const publish=vi.fn(async()=>{});
  const gate=createOpenCodePatchPublication({read:async()=>proof.oldText,check:async()=>{}},connection.signal);
  const allowed=await gate.prepare(proof,publish,connection.signal);
  allowed.activate();
  expect(()=>allowed.activate()).toThrow();
  const waiting=expect(gate.beforeFollowUp(connection.signal)).rejects.toThrow();
  connection.abort();
  gate.notify(proof.id,"completed");
  await waiting;
  expect(publish).not.toHaveBeenCalled();
});
