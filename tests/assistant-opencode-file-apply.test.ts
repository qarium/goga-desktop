import { writeFileSync } from "node:fs";
import { lstat, mkdtemp, mkdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, test, vi } from "vitest";
import { captureOpenCodeFileApply, captureOpenCodeFileCreate } from "../src/host/assistant/opencode-file-apply";
import { bindOpenCodeTopic } from "../src/host/assistant/opencode-topic";
import { workspaceCreateRequest } from "../src/host/assistant/workspace-create";
import { replaceAssistantWorkspace } from "../src/host/assistant/workspace-write";
import { createAssistantWorkspaceDocument, saveSourceFile } from "../src/host/project-documents";
import type { HostService } from "../src/host/service";

const scope = {
  projectId: "project", year: "2026", topic: "topic", branch: "topic",
  contextId: "ctx-" + "a".repeat(64), revision: "92e3dc5c-a7d9-40c1-8971-f03db8a74884",
};
const file = "fixture.txt";
const signal = () => new AbortController().signal;
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map(root => rm(root, { recursive: true, force: true })));
});

async function fixture() {
  const root = await mkdtemp(join(await realpath(tmpdir()), "goga-native-apply-"));
  roots.push(root);
  const topic = join(root, "topic");
  await mkdir(topic);
  await writeFile(join(topic, file), "baseline\n");
  const outside = join(root, "sibling.txt");
  await writeFile(outside, "neighbor\n");
  const { dev, ino } = await lstat(topic, { bigint: true });
  const host = {
    assistantOwner: vi.fn(async () => "test-owner"),
    assistantWorkingDirectory: vi.fn(async () => ({ path: topic, dev, ino })),
    assistantVerifyEditableGitPath: vi.fn<HostService["assistantVerifyEditableGitPath"]>(async () => {}),
    assistantCreateWorkspaceFile: vi.fn<HostService["assistantCreateWorkspaceFile"]>(
      async (_scope, relative, text, workdir, signal, verify, assertPublication) => {
        const { target } = workspaceCreateRequest({ path: relative, text });
        const result = await createAssistantWorkspaceDocument(
          workdir.path, target, text, verify, {
            expectedRoot: workdir, allowParentCreation: false,
            beforePublish() { signal.throwIfAborted(); assertPublication?.(); },
          });
        return { path: result.relativePath, created: true };
      }),
    assistantReplaceWorkspace: vi.fn<HostService["assistantReplaceWorkspace"]>(
      async (_scope, request, workdir, approve, signal, verify, expectedVersion, assertPublication) =>
        replaceAssistantWorkspace(workdir, request, approve, verify,
          (relative, text, version) => saveSourceFile(workdir.path, relative, text, version, verify,
            { expectedRoot: workdir, beforePublish: () => {
              signal.throwIfAborted();
              assertPublication?.();
            } }),
          expectedVersion)),
  };
  const binding = await bindOpenCodeTopic(host, scope);
  const lease = {
    assertActive: vi.fn(),
    release: vi.fn(),
  };
  const acquire = vi.fn(async () => lease);
  return { topic, outside, host, binding, lease, acquire };
}

test("reviews one native change from a saved snapshot, applies only to its topic once, and releases the draft lease", async () => {
  const { topic, outside, host, binding, lease, acquire } = await fixture();
  const captured = await captureOpenCodeFileApply(host, binding, file, signal());
  expect(captured.baseText).toBe("baseline\n");
  const change = await captured.prepare("reviewed\n");
  expect(change.preview).toMatchObject({ path: file, mutates: true });
  expect(change.preview.detail).toContain("reviewed");
  expect(await readFile(join(topic, file), "utf8")).toBe("baseline\n");
  await expect(change.commit(acquire)).resolves.toMatchObject({ path: file, replaced: true });
  await expect(change.commit(acquire)).rejects.toThrow();
  expect(acquire).toHaveBeenCalledExactlyOnceWith(scope, file);
  expect(host.assistantReplaceWorkspace).toHaveBeenCalledTimes(1);
  expect(lease.assertActive).toHaveBeenCalled();
  expect(lease.release).toHaveBeenCalledTimes(1);
  expect(await readFile(join(topic, file), "utf8")).toBe("reviewed\n");
  expect(await readFile(outside, "utf8")).toBe("neighbor\n");
});

test("the native review distinguishes a bare CR from CRLF and saves the reviewed bytes", async () => {
  const { topic, binding, host, acquire } = await fixture();
  await writeFile(join(topic, file), "line\r");
  const captured = await captureOpenCodeFileApply(host, binding, file, signal());
  const changed = await captured.prepare("line\r\n");
  expect(changed.preview.detail.split("\n").slice(-2)).toEqual(["-line\\r", "+line\\r\\n"]);
  await changed.commit(acquire);
  expect(await readFile(join(topic, file), "utf8")).toBe("line\r\n");
});

test("stale base and unsaved draft fail closed; neither replacement is published", async () => {
  const { topic, binding, host, lease, acquire } = await fixture();
  const captured = await captureOpenCodeFileApply(host, binding, file, signal());
  const change = await captured.prepare("reviewed\n");
  const duplicate = await captured.prepare("reviewed\n");
  await expect(change.commit(async () => null)).rejects.toThrow();
  expect(host.assistantReplaceWorkspace).not.toHaveBeenCalled();
  await writeFile(join(topic, file), "external edit\n");
  await expect(duplicate.commit(acquire)).rejects.toThrow();
  expect(lease.release).toHaveBeenCalledTimes(1);
  expect(await readFile(join(topic, file), "utf8")).toBe("external edit\n");
});

test("stops unmerged/unproved Git paths, secrets, symlinks and traversal before any publish", async () => {
  const { topic, outside, binding, host } = await fixture();
  await symlink(outside, join(topic, "linked.txt"));
  await writeFile(join(topic, ".env"), "token=synthetic-do-not-read\n");
  for (const path of ["../sibling.txt", ".env", "linked.txt"]) {
    await expect(captureOpenCodeFileApply(host, binding, path, signal())).rejects.toThrow();
  }
  host.assistantVerifyEditableGitPath.mockRejectedValueOnce(Error("unmerged path"));
  await expect(captureOpenCodeFileApply(host, binding, file, signal())).rejects.toThrow();
  const captured = await captureOpenCodeFileApply(host, binding, file, signal());
  await expect(captured.prepare("OPENAI_API_KEY=synthetic-secret-for-fixture\n")).rejects.toThrow();
  await expect(captured.prepare("<<<<<<< ours\nconflict\n=======\nother\n>>>>>>> theirs\n")).rejects.toThrow();
  expect(host.assistantReplaceWorkspace).not.toHaveBeenCalled();
  expect(await readFile(outside, "utf8")).toBe("neighbor\n");
});

test("losing the editor lease or cancellation never approves the proposed write", async () => {
  const { topic, binding, host, acquire, lease } = await fixture();
  const controller = new AbortController();
  const captured = await captureOpenCodeFileApply(host, binding, file, controller.signal);
  const change = await captured.prepare("reviewed\n");
  lease.assertActive.mockImplementation(() => { throw Error("draft lease lost"); });
  await expect(change.commit(acquire)).rejects.toThrow();
  expect(lease.release).toHaveBeenCalledTimes(1);
  const again = await captured.prepare("later\n");
  controller.abort();
  await expect(again.commit(acquire)).rejects.toThrow();
  expect(host.assistantReplaceWorkspace).not.toHaveBeenCalled();
  expect(await readFile(join(topic, file), "utf8")).toBe("baseline\n");
});

test("the trusted document must still hold the lease at the atomic source write fence", async () => {
  const { topic, outside, binding, host, acquire, lease } = await fixture();
  const captured = await captureOpenCodeFileApply(host, binding, file, signal());
  const change = await captured.prepare("reviewed\n");
  const beforePublish = vi.fn(() => { throw Error("renderer epoch invalidated"); });
  await expect(change.commit(acquire, { beforePublish })).rejects.toThrow("renderer epoch invalidated");
  expect(beforePublish).toHaveBeenCalledTimes(1);
  expect(lease.release).toHaveBeenCalledTimes(1);
  expect(await readFile(join(topic, file), "utf8")).toBe("baseline\n");
  expect(await readFile(outside, "utf8")).toBe("neighbor\n");
});

test("creates an exact catalog file once with the editor lease at the atomic link", async () => {
  const { topic, outside, host, binding, acquire, lease } = await fixture();
  const file = ".goga/pipelines/test.yml", content = "name: test\n";
  await mkdir(join(topic, ".goga/pipelines"), { recursive: true });
  const create = await captureOpenCodeFileCreate(host, binding, file, content, signal());
  expect(create.detail).toBe(file + "\n\n" + content);
  expect(host.assistantCreateWorkspaceFile).not.toHaveBeenCalled();
  await expect(lstat(join(topic, file))).rejects.toMatchObject({ code: "ENOENT" });
  const beforePublish = vi.fn();
  await expect(create.commit(acquire, { beforePublish })).resolves.toEqual({ path: file, created: true });
  await expect(create.commit(acquire)).rejects.toThrow();
  expect(beforePublish).toHaveBeenCalledExactlyOnceWith();
  expect(acquire).toHaveBeenCalledExactlyOnceWith(scope, file);
  expect(lease.release).toHaveBeenCalledExactlyOnceWith();
  expect(await readFile(join(topic, file), "utf8")).toBe(content);
  expect(await readFile(outside, "utf8")).toBe("neighbor\n");
});

test("existing blank file, missing parent, dirty draft and late competing write are never clobbered", async () => {
  const { topic, host, binding, acquire, lease } = await fixture();
  await writeFile(join(topic, "empty.txt"), "");
  await expect(captureOpenCodeFileCreate(host, binding, "empty.txt", "replacement\n", signal())).rejects.toThrow();
  await expect(captureOpenCodeFileCreate(host, binding, ".goga/pipelines/test.yml", "name: test\n", signal())).rejects.toThrow();
  await expect(lstat(join(topic, ".goga"))).rejects.toMatchObject({ code: "ENOENT" });

  const dirty = await captureOpenCodeFileCreate(host, binding, "new.txt", "approved\n", signal());
  await expect(dirty.commit(async () => null)).rejects.toThrow();
  expect(host.assistantCreateWorkspaceFile).not.toHaveBeenCalled();

  // Write synchronously at the exact publication fence: atomic no-clobber
  // must be stronger than even the last absence check.
  const create = await captureOpenCodeFileCreate(host, binding, "new.txt", "approved\n", signal());
  await expect(create.commit(acquire, {
    beforePublish() { writeFileSync(join(topic, "new.txt"), "someone wrote first\n", { flag: "wx" }); },
  })).rejects.toThrow();
  expect(await readFile(join(topic, "new.txt"), "utf8")).toBe("someone wrote first\n");
  expect(await readFile(join(topic, "empty.txt"), "utf8")).toBe("");
  expect(lease.release).toHaveBeenCalledExactlyOnceWith();
});

test("an invalidated approval cannot publish and cannot be replayed with a new lease", async () => {
  const { topic, host, binding, acquire, lease } = await fixture();
  const create = await captureOpenCodeFileCreate(host, binding, "discard.txt", "never\n", signal());
  const beforePublish = vi.fn(() => { throw Error("renderer epoch invalidated"); });
  await expect(create.commit(acquire, { beforePublish })).rejects.toThrow("renderer epoch invalidated");
  await expect(create.commit(acquire)).rejects.toThrow();
  expect(beforePublish).toHaveBeenCalledExactlyOnceWith();
  expect(lease.release).toHaveBeenCalledExactlyOnceWith();
  await expect(lstat(join(topic, "discard.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});

test("refuses creation in a replaced parent even if the path is again absent", async () => {
  const { topic, host, binding, acquire } = await fixture();
  await mkdir(join(topic, "docs"));
  const create = await captureOpenCodeFileCreate(host, binding, "docs/exact.txt", "never\n", signal());
  await rename(join(topic, "docs"), join(topic, "retired"));
  await mkdir(join(topic, "docs"));
  await expect(create.commit(acquire)).rejects.toThrow();
  await expect(lstat(join(topic, "docs/exact.txt"))).rejects.toMatchObject({ code: "ENOENT" });
  await expect(lstat(join(topic, "retired/exact.txt"))).rejects.toMatchObject({ code: "ENOENT" });
});
