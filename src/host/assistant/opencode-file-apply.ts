import { assertLegacyOpenCodeProjectionText } from "./opencode-legacy-projection-admission";
import { lstat } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { TopicContextRef } from "../../shared/worktrees";
import { t } from "../../shared/i18n";
import { readOptionalSourceFile, sourceDirectories, verifySourceDirectories } from "../project-documents";
import type { HostService } from "../service";
import type { bindOpenCodeTopic } from "./opencode-topic";
import { workspaceCreateRequest } from "./workspace-create";
import {
  assertNativeWorkspaceText,
  prepareNativeWorkspaceReplacement,
  type NativeWorkspaceReplacement,
} from "./workspace-write";
import { isAssistantWorkspacePath } from "./workspace-reader";

type ApplyHost = Pick<HostService, "assistantVerifyEditableGitPath" | "assistantReplaceWorkspace">;
type TopicBinding = Awaited<ReturnType<typeof bindOpenCodeTopic>>;

// This is a trusted lease, not a Boolean reported by an agent. The eventual
// caller must prevent new editor changes for this path until release.
type CleanEditorLease = { assertActive(): void; release(): void };
type AcquireCleanEditor = (
  scope: TopicContextRef,
  path: string,
) => Promise<CleanEditorLease | null>;

const changed = () => Error(t("assistantHost.changed"));

type Publication = { signal?: AbortSignal; beforePublish?: () => void };

function onceWithCleanEditor<T>(
  scope: TopicContextRef,
  path: string,
  lifetime: AbortSignal,
  verify: () => Promise<void>,
  publish: (signal: AbortSignal, guard: () => Promise<void>, beforePublish: () => void) => Promise<T>,
) {
  let consumed = false;
  return async (acquireCleanEditor: AcquireCleanEditor, publication?: Publication) => {
    if (consumed) throw changed();
    consumed = true;
    const signal = publication?.signal ? AbortSignal.any([lifetime, publication.signal]) : lifetime;
    signal.throwIfAborted();
    const lease = await acquireCleanEditor(scope, path);
    if (!lease) throw changed();
    try {
      const check = () => {
        signal.throwIfAborted();
        lease.assertActive();
      };
      check();
      return await publish(signal, async () => {
        check();
        await verify();
        check();
      }, () => {
        check();
        publication?.beforePublish?.();
      });
    } finally {
      lease.release();
    }
  };
}

/**
 * Host-only handoff for a single existing text file. The native runner works
 * on an explicit private scratch projection; it neither opens this source
 * path nor holds this publication function. The caller shows the returned
 * preview and calls commit only after the user accepted that exact change.
 * There is deliberately no automatic publication, IPC or runner wiring here.
 */
export async function captureOpenCodeFileApply(
  host: ApplyHost,
  binding: TopicBinding,
  path: string,
  signal: AbortSignal,
) {
  if (!isAssistantWorkspacePath(path)) throw changed();
  const { scope, workdir, checkOwner } = binding;

  async function verify() {
    signal.throwIfAborted();
    await checkOwner();
    // This exact-path Git read requires an ordinary stage-0 blob if the path
    // is in the index. It rejects unmerged/ambiguous paths even when someone
    // has already removed all conflict markers from the working file.
    await host.assistantVerifyEditableGitPath(scope, path, signal, workdir);
    signal.throwIfAborted();
  }

  await verify();
  const original = await readOptionalSourceFile(workdir.path, path, workdir);
  if (!original.exists) throw changed();
  assertNativeWorkspaceText(path, original.text);
  assertLegacyOpenCodeProjectionText(path, original.text);
  await checkOwner();
  signal.throwIfAborted();

  return Object.freeze({
    baseText: original.text,
    async prepare(replacement: string) {
      assertLegacyOpenCodeProjectionText(path, replacement);
      const request: NativeWorkspaceReplacement = Object.freeze({
        kind: "native-exact", path, oldText: original.text, newText: replacement,
      });
      const prepared = await prepareNativeWorkspaceReplacement(workdir, request, verify, original.version);
      const preview = Object.freeze(prepared.permission);
      return Object.freeze({
        preview,
        commit: onceWithCleanEditor(scope, path, signal, verify, (accepted, verifyLease, beforePublish) =>
          host.assistantReplaceWorkspace(
            scope,
            request,
            workdir,
            async (freshPreview) =>
              freshPreview.label === preview.label &&
              freshPreview.path === preview.path &&
              freshPreview.detail === preview.detail &&
              freshPreview.mutates === preview.mutates,
            accepted,
            verifyLease,
            original.version,
            beforePublish,
          )),
      });
    },
  });
}

/** An Add File is bound to observed absence, not an empty existing file.
 * Only the live publication fence creates it, using the same editor lease
 * as an edit. The registered working copy and existing directory are fixed. */
export async function captureOpenCodeFileCreate(
  host: Pick<HostService, "assistantCreateWorkspaceFile">,
  binding: TopicBinding,
  path: string,
  text: string,
  signal: AbortSignal,
) {
  workspaceCreateRequest({ path, text });
  assertLegacyOpenCodeProjectionText(path, text);
  const { scope, workdir, checkOwner } = binding;
  signal.throwIfAborted();
  await checkOwner();
  const parent = await sourceDirectories(workdir.path, dirname(path), false, workdir);

  async function verify() {
    signal.throwIfAborted();
    await checkOwner();
    await verifySourceDirectories(parent.identities);
    try {
      await lstat(join(workdir.path, path));
      throw changed();
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    await verifySourceDirectories(parent.identities);
    await checkOwner();
    signal.throwIfAborted();
  }

  await verify();
  return Object.freeze({
    detail: path + "\n\n" + text,
    commit: onceWithCleanEditor(scope, path, signal, verify, (accepted, verifyLease, beforePublish) =>
      host.assistantCreateWorkspaceFile(scope, path, text, workdir, accepted, verifyLease, beforePublish)),
  });
}
