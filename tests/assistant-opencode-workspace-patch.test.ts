import type { RequestPermissionRequest, SessionNotification } from "@agentclientprotocol/sdk";
import { expect, it, vi } from "vitest";
import { createOpenCodeWorkspacePatchControls } from "../src/host/assistant/opencode-workspace-patch";

const session = "sess_native";
const first = ".goga/pipelines/review.yml";
const second = "README.md";
const before = "name: old\n";
const after = "name: new\n";
const permission = (path: string, id: string, sessionId = session): RequestPermissionRequest => ({
  sessionId, options: [], toolCall: {
    toolCallId: id, kind: "edit", title: path,
    rawInput: { patchText: "*** Begin Patch\n*** Update File: " + path + "\n@@\n-name: old\n+name: new\n*** End Patch" },
    content: [{ type: "diff", path: "/lab/project/" + path, oldText: before, newText: after }],
    locations: [{ path: "/lab/project/" + path }],
  },
});
const finished = (id: string, sessionId = session): SessionNotification => ({
  sessionId, update: { sessionUpdate: "tool_call_update", toolCallId: id, status: "completed" },
});

function fixture() {
  const files = new Map([[first, before], [second, before]]);
  const read = vi.fn(async (path: string) => files.get(path));
  const publish = vi.fn(async (_path: string) => {});
  const project = vi.fn(async (path: string) => ({
    relative: path, baseText: before,
    prepare: async () => ({ detail: "Review " + path, publish: async () => publish(path) }),
  }));
  const owner = vi.fn(async () => {});
  const signal = new AbortController().signal;
  return {
    files, read, project, publish, owner, signal,
    tools: createOpenCodeWorkspacePatchControls({ read, project, owner }, signal),
  };
}

it("reviews the exact safe workspace path without a selected file and ignores mismatched completions", async () => {
  const { files, tools, project, signal, publish } = fixture();
  const offer = await tools.qualify(permission(first, "call_catalog"), session);
  expect(offer).toMatchObject({ label: "patch", path: first, mutates: true });
  expect(project).toHaveBeenCalledExactlyOnceWith(first, expect.any(AbortSignal));
  const activation = await offer!.prepare(signal);
  expect(publish).not.toHaveBeenCalled();
  activation.activate();

  files.set(first, after);
  expect(tools.update(finished("call_other"), session)).toBe(false);
  expect(tools.update(finished("call_catalog", "sibling"), session)).toBe(false);
  expect(publish).not.toHaveBeenCalled();
  expect(tools.update(finished("call_catalog"), session)).toBe(true);
  await tools.beforeFollowUp(signal);
  expect(publish).toHaveBeenCalledExactlyOnceWith(first);
  expect(tools.update(finished("call_catalog"), session)).toBe(false);
});

it("does not change or grant an undisclosed, unsafe, mismatched or stale file", async () => {
  const { project, read, publish, tools } = fixture();
  await expect(tools.qualify(permission("../private.txt", "call_escape"), session)).resolves.toBeUndefined();
  await expect(tools.qualify(permission(".env", "call_cred"), session)).resolves.toBeUndefined();
  await expect(tools.qualify(permission(first, "call_sib", "sibling"), session)).resolves.toBeUndefined();
  expect(read).not.toHaveBeenCalled();

  await expect(tools.qualify(permission("another.txt", "call_unseen"), session)).resolves.toBeUndefined();
  const mismatch = permission(first, "call_mismatch");
  mismatch.toolCall.content = [{ type: "diff", path: "/lab/project/" + second, oldText: before, newText: after }];
  await expect(tools.qualify(mismatch, session)).resolves.toBeUndefined();
  expect(project).not.toHaveBeenCalled();

  project.mockImplementationOnce(async () => ({
    relative: first, baseText: "name: externally-changed\n",
    prepare: async () => ({ detail: "must not be reached", publish: async () => publish(first) }),
  }));
  await expect(tools.qualify(permission(first, "call_stale"), session)).resolves.toBeUndefined();
  expect(publish).not.toHaveBeenCalled();
});

it("does not grant parallel file publications or cross-route an approved completion", async () => {
  const { tools, files, signal, publish } = fixture();
  const a = await tools.qualify(permission(first, "call_a"), session);
  const b = await tools.qualify(permission(second, "call_b"), session);
  const [approveA, approveB] = await Promise.all([a!.prepare(signal), b!.prepare(signal)]);
  approveA.activate();
  expect(() => approveB.activate()).toThrow();
  files.set(second, after);
  expect(tools.update(finished("call_b"), session)).toBe(false);
  expect(publish).not.toHaveBeenCalled();

  files.set(first, after);
  expect(tools.update(finished("call_a"), session)).toBe(true);
  await tools.beforeFollowUp(signal);
  expect(publish).toHaveBeenCalledExactlyOnceWith(first);
  expect(() => approveB.activate()).toThrow();
});

function addition(path: string, id: string): RequestPermissionRequest {
  const request = permission(path, id);
  request.toolCall.rawInput = { patchText: "*** Begin Patch\n*** Add File: " + path + "\n+name: new\n*** End Patch" };
  request.toolCall.content = [{ type: "diff", path: "/lab/project/" + path, newText: after }];
  return request;
}

it("approves one new path without a selected file and publishes only its confirmed native result", async () => {
  const { files, read, project, owner, signal, publish } = fixture();
  const path = ".goga/pipelines/new.yml";
  const create = vi.fn(async (relative: string, text: string) => ({
    detail: relative + "\n\n" + text,
    publish: async () => publish(relative),
  }));
  const tools = createOpenCodeWorkspacePatchControls({ read, project, owner, create }, signal);
  const request = addition(path, "call_add");
  const offer = await tools.qualify(request, session);
  expect(offer).toMatchObject({ path, mutates: true, detail: path + "\n\n" + after });
  expect(create).toHaveBeenCalledExactlyOnceWith(path, after, expect.any(AbortSignal));
  expect(project).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  const activation = await offer!.prepare(signal);
  activation.activate();
  expect(() => activation.activate()).toThrow();
  files.set(path, after);
  expect(tools.update(finished("call_add", "another-session"), session)).toBe(false);
  expect(tools.update(finished("call_add"), session)).toBe(true);
  expect(tools.update(finished("call_add"), session)).toBe(false);
  await tools.beforeFollowUp(signal);
  expect(publish).toHaveBeenCalledExactlyOnceWith(path);
  await expect(tools.qualify(request, session)).resolves.toBeUndefined();
});

it("does not mistake an empty existing file for absence, approve multiple targets, or trust different bytes", async () => {
  const { files, read, project, owner, signal, publish } = fixture();
  const path = "new.txt";
  const create = vi.fn(async () => ({ detail: "Review", publish: async () => publish(path) }));
  const tools = createOpenCodeWorkspacePatchControls({ read, project, owner, create }, signal);
  files.set(path, "");
  await expect(tools.qualify(addition(path, "call_empty"), session)).resolves.toBeUndefined();
  files.delete(path);
  const malformed = addition(path, "call_two");
  malformed.toolCall.rawInput = { patchText: "*** Begin Patch\n*** Add File: " + path + "\n+first\n*** Add File: another.txt\n+second\n*** End Patch" };
  await expect(tools.qualify(malformed, session)).resolves.toBeUndefined();
  expect(create).not.toHaveBeenCalled();
  const offer = await tools.qualify(addition(path, "call_new"), session);
  const activation = await offer!.prepare(signal);
  activation.activate();
  files.set(path, "not the reviewed bytes\n");
  expect(tools.update(finished("call_new"), session)).toBe(true);
  await expect(tools.beforeFollowUp(signal)).rejects.toThrow();
  expect(publish).not.toHaveBeenCalled();
});
