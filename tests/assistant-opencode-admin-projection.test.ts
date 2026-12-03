import {
  lstat,
  mkdtemp,
  mkdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import type { RequestPermissionRequest } from "@agentclientprotocol/sdk";
import { expect, it, vi } from "vitest";
import { bindOpenCodeAdminProjection } from "../src/host/assistant/opencode-admin-projection";
import { bindOpenCodeTopic } from "../src/host/assistant/opencode-topic";
import { createOpenCodePatchControls } from "../src/host/assistant/opencode-patch-controls";
import { createOpenCodePublicationBroker } from "../src/main/opencode-publication-broker";
import { createOpenCodeEditorLeaseGate } from "../src/renderer/assistant/opencode-editor-leases";
import { publishOpenCodeEditorTicket } from "../src/renderer/assistant/opencode-publication-client";
import { replaceAssistantWorkspace } from "../src/host/assistant/workspace-write";
import { saveSourceFile } from "../src/host/project-documents";
import type { HostService } from "../src/host/service";

const scope = {
  projectId: "p",
  year: "2026",
  topic: "t",
  branch: "t",
  contextId: "ctx-" + "1".repeat(64),
  revision: "92e3dc5c-a7d9-40c1-8971-f03db8a74884",
};
const file = "fixture.yml",
  from = "enabled: false\n",
  to = "enabled: true\n";
const guestPath = "/lab/project/" + file;
const request: RequestPermissionRequest = {
  sessionId: "session-1",
  options: [],
  toolCall: {
    toolCallId: "call-patch",
    kind: "edit",
    title: guestPath,
    locations: [{ path: guestPath }],
    content: [{ type: "diff", path: guestPath, oldText: from, newText: to }],
    rawInput: {
      patchText: [
        "*** Begin Patch",
        "*** Update File: " + file,
        "@@",
        "-enabled: false",
        "+enabled: true",
        "*** End Patch",
      ].join("\n"),
    },
  },
};

const unchanged = "  description: Retained context for the document\n".repeat(580);
const longBefore = unchanged + from;
const longAfter = unchanged + to;
const completeRewrite = "  description: Replacement content for this revision\n".repeat(480);

it.each([
  { scenario: "clean draft", clean: true, original: from, changed: to, fragment: to.trim() },
  { scenario: "unsaved draft", clean: false, original: from, changed: to, fragment: to.trim() },
  { scenario: "small patch in a substantial file", clean: true, original: longBefore, changed: longAfter, fragment: to.trim() },
  { scenario: "large rewrite", clean: true, original: longBefore, changed: completeRewrite, fragment: completeRewrite.trimEnd().split("\n").at(-1)! },
  { scenario: "previously empty file", clean: true, original: "", changed: to, fragment: to.trim() },
])(
  "publishes an exact reviewed native edit: $scenario",
  async ({ clean, original, changed, fragment, scenario }) => {
    const base = await mkdtemp("/private/tmp/goc-native-handoff-");
    try {
      const topic = path.join(base, "topic"),
        sibling = path.join(base, "sibling");
      await Promise.all([mkdir(topic), mkdir(sibling)]);
      await Promise.all([
        writeFile(path.join(topic, file), original),
        writeFile(path.join(sibling, file), from),
      ]);
      const { dev, ino } = await lstat(topic, { bigint: true });
      const host = {
        assistantOwner: vi.fn(async () => "one-owner"),
        assistantWorkingDirectory: vi.fn(async () => ({
          path: topic,
          dev,
          ino,
        })),
        assistantVerifyEditableGitPath: vi.fn<HostService["assistantVerifyEditableGitPath"]>(async () => {}),
        assistantReplaceWorkspace: vi.fn<
          HostService["assistantReplaceWorkspace"]
        >(async (_scope, delta, cwd, consent, signal, verify, version, fence) =>
          replaceAssistantWorkspace(
            cwd,
            delta,
            consent,
            verify,
            (p, text, v) =>
              saveSourceFile(cwd.path, p, text, v, verify, {
                expectedRoot: cwd,
                beforePublish() {
                  signal.throwIfAborted();
                  fence?.();
                },
              }),
            version,
          ),
        ),
      };
      const binding = await bindOpenCodeTopic(host, scope);
      const broker = createOpenCodePublicationBroker(),
        document = broker.enroll();
      const editor = createOpenCodeEditorLeaseGate();
      const turn = new AbortController();
      let nativeBytes = original;
      const dispatch = vi.fn<Parameters<typeof bindOpenCodeAdminProjection>[3]>(
        async (owner, p, run) => {
          const ticket = broker.issue(document, owner, p, run);
          return publishOpenCodeEditorTicket(
            editor,
            ticket,
            () => clean,
            (confirmed) => broker.submit(document, confirmed),
          );
        },
      );
      const projection = await bindOpenCodeAdminProjection(
        host,
        binding,
        file,
        dispatch,
        turn.signal,
      );
      const gate = createOpenCodePatchControls(
        {
          relative: file,
          read: async () => nativeBytes,
          check: binding.checkOwner,
          approve: projection.prepare,
        },
        turn.signal,
      );
      const modified = {
        ...request,
        toolCall: {
          ...request.toolCall,
          content: [{ type: "diff" as const, path: guestPath, oldText: original, newText: changed }],
        },
      };
      const reviewed = await gate.qualify(modified, "session-1");
      expect(reviewed?.detail).toContain(fragment);
      if (scenario === "small patch in a substantial file")
        expect(reviewed?.detail).not.toContain("Retained context for the document");
      if (scenario === "large rewrite") expect(Buffer.byteLength(reviewed!.detail)).toBeGreaterThan(16_384);
      expect(dispatch).not.toHaveBeenCalled();
      (await reviewed!.prepare(turn.signal)).activate();
      expect(dispatch).not.toHaveBeenCalled();
      nativeBytes = changed;
      const report = gate.beforeFollowUp(turn.signal);
      // Only this stock completion and exact project bytes can dispatch a real source write.
      expect(
        gate.update(
          {
            sessionId: "session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call-patch",
              status: "completed",
            },
          },
          "session-1",
        ),
      ).toBe(true);
      if (clean) await report;
      else await expect(report).rejects.toThrow();
      expect(dispatch).toHaveBeenCalledTimes(1);
      expect(host.assistantReplaceWorkspace).toHaveBeenCalledTimes(
        clean ? 1 : 0,
      );
      expect(
        gate.update(
          {
            sessionId: "session-1",
            update: {
              sessionUpdate: "tool_call_update",
              toolCallId: "call-patch",
              status: "completed",
            },
          },
          "session-1",
        ),
      ).toBe(false);
      expect(await readFile(path.join(topic, file), "utf8")).toBe(
        clean ? changed : original,
      );
      expect(await readFile(path.join(sibling, file), "utf8")).toBe(from);
    } finally {
      await rm(base, { recursive: true, force: true });
    }
  },
);
