// @vitest-environment jsdom
import React from "react";
import { afterEach, expect, it, vi } from "vitest";
import {
  act,
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
} from "@testing-library/react";
import { GitWorkspace } from "../src/renderer/GitWorkspace";
import { CommitHelp, ConflictHelp } from "../src/renderer/assistant/GitHelp";
import { AssistantContextBadge } from "../src/renderer/assistant/AssistantContextBadge";
import type {
  AssistantSource,
  CaptureOptions,
} from "../src/renderer/assistant/compose";
import { readRequest } from "../src/renderer/read-request";
import { parseAssistantGitAttachment } from "../src/host/assistant/git-context-evidence";
let options: CaptureOptions;
vi.mock("../src/renderer/assistant/AssistantContext", () => ({
  AssistantIcon: (props: CaptureOptions) => {
    options = props;
    return <button disabled={props.disabled}>capture</button>;
  },
}));
vi.mock("../src/renderer/read-request", async (importActual) => ({
  ...(await importActual<typeof import("../src/renderer/read-request")>()),
  readRequest: vi.fn(),
}));
afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});
const capture = async () => {
  expect(options.disabled).toBeFalsy();
  const v = await options.prepare({ hasFragments: false });
  if (!v) throw Error("missing source");
  return v;
};
const snapshot = (operation = "none", files = ["one", "two"]) =>
  ({
    scope: "project",
    revision: "r",
    operation,
    files: files.map((path) => ({
      path,
      kind: operation === "none" ? "tracked" : "conflict",
    })),
  }) as any;
it("captures only checked files as one sanitized batch; no second Prepare, no unselected hunk", async () => {
  const props = {
    owner: "project",
    snapshot: snapshot(),
    commit: { paths: ["two"], message: "", setMessage: vi.fn() } as any,
    blocked: false,
  };
  vi.mocked(readRequest).mockImplementation(async (method, ...rest: any[]) => {
    if (method === "readGitDiffBatch")
      return [
        {
          scope: "project",
          revision: "r",
          path: "two",
          changes: { kind: "patch", text: "+second\nTOKEN=topsecret" },
        },
      ] as any;
    if (method === "readGitWorkspace") return props.snapshot;
    throw Error("unexpected read " + method);
  });
  const v = render(<CommitHelp {...props} />);
  expect(readRequest).not.toHaveBeenCalled();
  const src = await capture();
  expect(readRequest).toHaveBeenCalledExactlyOnceWith("readGitDiffBatch", {
    scope: "project",
    revision: "r",
    paths: ["two"],
  });
  expect(src.lookup).toBeUndefined();
  expect(src.gitContext).toMatchObject({
    kind: "git-commit",
    files: [{ path: "two", change: "patch" }],
  });
  expect(JSON.stringify(src.gitContext)).not.toContain("topsecret");
  expect(src.applyDraft!("summary")).toBe(true);
  await src.validateGitContext!();
  expect(readRequest).toHaveBeenCalledTimes(2);
  v.rerender(
    <CommitHelp {...props} commit={{ ...props.commit, paths: ["one"] }} />,
  );
  await expect(src.validateGitContext!()).rejects.toThrow();
  expect(src.applyDraft!("old")).toBe(false);
  v.unmount();
  await expect(src.validateGitContext!()).resolves.toBeUndefined();
  expect(readRequest).toHaveBeenLastCalledWith("readGitWorkspace", "project");
  vi.mocked(readRequest).mockResolvedValue({
    ...props.snapshot,
    revision: "new",
  });
  await expect(src.validateGitContext!()).rejects.toThrow();
});
it("produces shareable commit badges for diff lines with standalone home paths", async () => {
  const props = {
    owner: "project",
    snapshot: snapshot("none", ["Dockerfile"]),
    commit: { paths: ["Dockerfile"], message: "", setMessage: vi.fn() } as any,
    blocked: false,
  };
  const patch = "@@ -1,2 +1,2 @@\n WORKDIR /home/example\n-RUN printf old /home/example && true\n+RUN printf new /Users/fixture";
  vi.mocked(readRequest).mockResolvedValue([
    { scope: "project", revision: "r", path: "Dockerfile", changes: { kind: "patch", text: patch } },
  ] as any);
  render(<CommitHelp {...props} />);
  const { gitContext } = await capture();
  const safe = "@@ -1,2 +1,2 @@\n WORKDIR ~\n-RUN printf old ~ && true\n+RUN printf new ~";
  expect(gitContext).toEqual({
    kind: "git-commit", files: [{ path: "Dockerfile", change: "patch", text: safe }],
  });
  expect(parseAssistantGitAttachment("git-commit", JSON.stringify(gitContext))).toEqual(gitContext);
});

it("does not capture a mismatched batch, or offer an empty selection", async () => {
  const initial = {
    owner: "project",
    snapshot: snapshot(),
    commit: { paths: ["two"] } as any,
    blocked: false,
  };
  vi.mocked(readRequest).mockResolvedValue([
    {
      path: "one",
      scope: "project",
      revision: "r",
      changes: { kind: "text", text: "secret" },
    },
  ] as any);
  const v = render(<CommitHelp {...initial} />);
  await expect(capture()).rejects.toThrow();
  v.rerender(<CommitHelp {...initial} commit={{ paths: [] } as any} />);
  expect(options.disabled).toBe(true);
  expect(options.label).toBe("Отметьте файлы, чтобы передать их изменения ассистенту");
});
const conflictProps = () => {
  const doc = {
    scope: "project",
    path: "one",
    revision: "r",
    fingerprint: "v",
    base: { kind: "absent" },
    current: { kind: "text" },
    incoming: { kind: "text" },
    working: { kind: "text" },
  };
  const b = (id: string, from: number, to: number, text: string) => ({
    id,
    from,
    to,
    mapped: true,
    source: {
      base: { text: "" },
      current: { text },
      incoming: { text: "right" },
    },
  });
  const draft = {
    text: "abc  def",
    blocks: [b("a", 0, 3, "selected"), b("b", 5, 8, "other-hunk")],
  };
  const editor = {
    state: {
      selection: { main: { from: 4, to: 4 } },
      doc: { toString: () => draft.text },
    },
    dispatch: vi.fn(),
  };
  return {
    doc,
    draft,
    editor,
    props: {
      owner: "project",
      snapshot: snapshot("rebase"),
      file: "one",
      blocked: false,
      conflicts: { entry: { document: doc, draft } } as any,
      view: () => editor as any,
    },
  };
};
it("opens a summary without picking a block; when pointed, includes only that block and edits only the draft", async () => {
  const { props, editor, draft } = conflictProps();
  const v = render(<ConflictHelp {...props} />);
  const general = await capture();
  expect(general.gitContext).toEqual({
    kind: "git-conflict",
    operation: "rebase",
    paths: ["one", "two"],
    focus: { path: "one" },
  });
  expect(general.choices).toBeUndefined();
  expect(general.applyDraft).toBeUndefined();
  expect(readRequest).not.toHaveBeenCalled();
  editor.state.selection.main = { from: 1, to: 1 };
  const focused = await capture();
  expect(focused.gitContext).toMatchObject({
    focus: {
      path: "one",
      block: {
        base: null,
        current: "selected",
        incoming: "right",
        result: "abc",
      },
    },
  });
  expect(JSON.stringify(focused.gitContext)).not.toContain("other-hunk");
  expect(focused.applyDraft!("fixed")).toBe(true);
  expect(editor.dispatch).toHaveBeenCalledWith({
    changes: { from: 0, to: 3, insert: "fixed" },
  });
  v.rerender(
    <ConflictHelp
      {...props}
      conflicts={{
        ...props.conflicts,
        entry: {
          ...props.conflicts.entry,
          draft: { ...draft, text: "new text" },
        },
      }}
    />,
  );
  expect(focused.applyDraft!("old")).toBe(false);
  await expect(focused.validateGitContext!()).rejects.toThrow();
});
it.each(["merge", "rebase", "cherry-pick", "revert", "none"])(
  "supports %s with a closed file, and no block or unrelated content",
  async (operation) => {
    const { props } = conflictProps();
    render(
      <ConflictHelp
        {...props}
        snapshot={{ ...snapshot("merge"), operation }}
        conflicts={{} as any}
        file=""
      />,
    );
    const src = await capture();
    expect(src.gitContext).toEqual({
      kind: "git-conflict",
      operation,
      paths: ["one", "two"],
    });
    expect(src.applyDraft).toBeUndefined();
    expect(readRequest).not.toHaveBeenCalled();
  },
);
it("shows only submitted files in the badge preview; Escape closes and returns focus; remove is separate", async () => {
  const remove = vi.fn();
  const ctx = {
    kind: "git-commit",
    files: [
      { path: "a.ts", change: "patch", text: "+alpha" },
      { path: "b.bin", change: "binary" },
    ],
  } as const;
  render(<AssistantContextBadge item={ctx as any} onRemove={remove} />);
  const [open, del] = screen.getAllByRole("button");
  expect(open.getAttribute("aria-expanded")).toBe("false");
  fireEvent.click(open);
  expect(screen.getByText("+alpha")).toBeTruthy();
  expect(screen.getByText("b.bin")).toBeTruthy();
  fireEvent.keyDown(open, { key: "Escape" });
  expect(document.activeElement).toBe(open);
  fireEvent.click(del);
  expect(remove).toHaveBeenCalledOnce();
});

it("never reads protected, renamed-from-protected or omitted paths; clips UTF-8 by byte budget", async () => {
  const paths = [
    ".env",
    "looks-innocent",
    ...Array.from({ length: 80 }, (_, i) => `docs/path-${i}.txt`),
  ];
  const snap = snapshot("none", paths);
  snap.files[1].originalPath = ".goga/profiles/auth.yml";
  const commits = { paths, message: "", setMessage: vi.fn() } as any;
  vi.mocked(readRequest).mockImplementation(async (...[_method, r]: any[]) =>
    r.paths.map((path: string) => ({
      path,
      scope: "project",
      revision: "r",
      changes: { kind: "patch", text: '字😀"\n'.repeat(1500) },
    })),
  );
  render(
    <CommitHelp
      owner="project"
      snapshot={snap}
      commit={commits}
      blocked={false}
    />,
  );
  const item = (await capture()).gitContext!;
  if (item.kind !== "git-commit") throw Error("expected commit context");
  expect(item.files).toHaveLength(64);
  expect(item.omitted).toBe(paths.length - 64);
  const sent = vi.mocked(readRequest).mock.calls[0][1] as { paths: string[] };
  expect(sent.paths).not.toContain(".env");
  expect(sent.paths).not.toContain("looks-innocent");
  expect(
    new TextEncoder().encode(JSON.stringify(item)).length,
  ).toBeLessThanOrEqual(16000);
  for (const f of item.files) {
    expect(f.truncated).toBe(true);
    expect(new TextEncoder().encode(f.text).length).toBeLessThanOrEqual(4000);
    expect(f.text).not.toMatch(/[\p{Cs}\uFFFD]/u);
  }
});
it("never reads conflict sides when there is no focus, excludes protected paths, and supports a completed resolution before Continue", async () => {
  const { props, doc } = conflictProps();
  const v = render(
    <ConflictHelp
      {...props}
      file=".env"
      snapshot={snapshot("rebase", ["ok", ".env"])}
      conflicts={{ entry: { document: { ...doc, path: ".env" } } } as any}
    />,
  );
  expect((await capture()).gitContext).toEqual({
    kind: "git-conflict",
    operation: "rebase",
    paths: ["ok"],
    omitted: 1,
  });
  v.rerender(
    <ConflictHelp
      {...props}
      file=""
      snapshot={snapshot("rebase", [])}
      conflicts={{} as any}
    />,
  );
  expect((await capture()).gitContext).toEqual({
    kind: "git-conflict",
    operation: "rebase",
    paths: [],
  });
  expect(readRequest).not.toHaveBeenCalled();
});
it("keeps the commit assistant available for the checked paths while inspecting an unchecked file and after closing its diff", async () => {
  const previous = window.goga;
  const state = { ...snapshot("none", ["selected.txt", "inspected.txt"]), root: "/fixture", branch: "main" };
  const host = {
    readGitWorkspace: vi.fn(async () => state),
    readGitDiff: vi.fn(async (request) => ({
      ...request, changes: { kind: "patch", text: "+only in inspected preview" },
    })),
    prepareGitCommit: vi.fn(),
    executeGitCommit: vi.fn(),
  };
  vi.mocked(readRequest).mockResolvedValue([
    { scope: "project", revision: "r", path: "selected.txt", changes: { kind: "patch", text: "+selected" } },
  ] as any);
  const container = document.createElement("div");
  document.body.append(container);
  const onClose = vi.fn();
  window.goga = host as any;
  try {
    render(<GitWorkspace scope="project" open bodyContainer={container} onOpen={vi.fn()} onClose={onClose} revision={0} />);
    const inspected = await screen.findByRole("button", { name: "inspected.txt" });
    const checked = screen.getByRole<HTMLInputElement>("checkbox", { name: /inspected\.txt/ });
    expect(checked.checked).toBe(true);
    fireEvent.click(checked);
    fireEvent.click(inspected);
    await waitFor(() => expect(container.textContent).toContain("+only in inspected preview"));
    const source = { kind: "git-commit", files: [{ path: "selected.txt", change: "patch", text: "+selected" }] };
    expect(options.intent).toBe("changes.commit-message");
    expect((await capture()).gitContext).toEqual(source);
    fireEvent.click(screen.getByRole("button", { name: /Закрыть файл: inspected\.txt/ }));
    expect(onClose).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(inspected);
    expect(inspected.getAttribute("aria-pressed")).toBe("false");
    expect(checked.checked).toBe(false);
    expect((await capture()).gitContext).toEqual(source);
    for (const call of vi.mocked(readRequest).mock.calls)
      expect(call).toEqual(["readGitDiffBatch", { scope: "project", revision: "r", paths: ["selected.txt"] }]);
    expect(host.prepareGitCommit).not.toHaveBeenCalled();
    expect(host.executeGitCommit).not.toHaveBeenCalled();
  } finally {
    cleanup();
    container.remove();
    window.goga = previous;
  }
});
it.each(["pending", "failed"])("commit assistance can read the open diff's checked files while discard recovery inspection is %s, without a write", async (inspection) => {
  const previous = window.goga;
  const container = document.createElement("div");
  document.body.append(container);
  const state = { ...snapshot("none", ["one.txt"]), root: "/fixture", branch: "main" };
  const diff = { scope: "project", revision: "r", path: "one.txt", changes: { kind: "patch", text: "+checked change" } };
  const inspect = vi.fn(() => inspection === "failed" ? Promise.reject(Error("recovery inspection failed")) : new Promise(() => {}));
  const write = vi.fn();
  window.goga = {
    readGitWorkspace: async () => state, readGitDiff: async () => diff,
    inspectGitDiscardRecovery: inspect,
    prepareGitCommit: write, executeGitCommit: write, prepareGitDiscard: write, executeGitDiscard: write,
  } as any;
  vi.mocked(readRequest).mockResolvedValue([diff] as any);
  try {
    render(<GitWorkspace scope="project" open bodyContainer={container} onOpen={vi.fn()} onClose={vi.fn()} revision={0} />);
    fireEvent.click(await screen.findByRole("button", { name: "one.txt" }));
    await waitFor(() => expect(container.textContent).toContain("+checked change"));
    expect(inspect).toHaveBeenCalledExactlyOnceWith("project");
    if (inspection === "failed") await screen.findByText("recovery inspection failed");
    expect(screen.getByRole<HTMLInputElement>("checkbox", { name: /one\.txt/ }).checked).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>("button", { name: "Отменить изменения…" }).disabled).toBe(true);
    expect((await capture()).gitContext).toEqual({ kind: "git-commit", files: [{ path: "one.txt", change: "patch", text: "+checked change" }] });
    expect(readRequest).toHaveBeenCalledExactlyOnceWith("readGitDiffBatch", { scope: "project", revision: "r", paths: ["one.txt"] });
    expect(write).not.toHaveBeenCalled();
  } finally {
    cleanup();
    container.remove();
    window.goga = previous;
  }
});
it("Changes header offers conflicts, not a disabled commit helper, even with no open file or a normal open file", async () => {
  const previous = window.goga;
  const host = {
    readGitWorkspace: vi.fn(async () => ({
      ...snapshot("merge", ["bad"]),
      root: "/fixture",
      branch: "main",
      ahead: 0,
      behind: 0,
      files: [
        {
          path: "bad",
          kind: "conflict",
          submodule: false,
          indexStatus: "U",
          worktreeStatus: "U",
        },
        {
          path: "normal.txt",
          kind: "tracked",
          indexStatus: ".",
          worktreeStatus: "M",
          submodule: false,
        },
      ],
    })),
    readGitDiff: vi.fn(async () => ({
      scope: "project",
      revision: "r",
      path: "normal.txt",
      changes: { kind: "text", text: "unrelated" },
    })),
  };
  window.goga = host as any;
  const container = document.createElement("div");
  document.body.append(container);
  try {
    render(
      <GitWorkspace
        scope="project"
        open
        bodyContainer={container}
        onOpen={vi.fn()}
        onClose={vi.fn()}
        revision={0}
      />,
    );
    await waitFor(() => {
      expect(options.intent).toBe("changes.conflict");
      expect(options.disabled).toBe(false);
    });
    const unresolved = {
      kind: "git-conflict",
      operation: "merge",
      paths: ["bad"],
    };
    expect((await capture()).gitContext).toEqual(unresolved);
    fireEvent.click(await screen.findByRole("button", { name: /normal.txt/ }));
    await waitFor(() => expect(container.textContent).toContain("unrelated"));
    expect((await capture()).gitContext).toEqual(unresolved);
  } finally {
    cleanup();
    container.remove();
    window.goga = previous;
  }
});

it.each(["current", "result"])(
  "a secret in the %s side is redacted and cannot be replaced with a masked draft",
  async (side) => {
    const { props, editor, draft } = conflictProps();
    const raw = "API_TOKEN=test-secret";
    if (side === "current") draft.blocks[0].source.current.text = raw;
    else {
      draft.text = raw;
      draft.blocks[0].to = raw.length;
      draft.blocks.length = 1;
    }
    editor.state.selection.main = { from: 1, to: 1 };
    render(<ConflictHelp {...props} />);
    const src = await capture();
    expect(JSON.stringify(src.gitContext)).not.toContain("test-secret");
    expect(JSON.stringify(src.gitContext)).toContain("[redacted]");
    expect(src.applyDraft).toBeUndefined();
    expect(editor.dispatch).not.toHaveBeenCalled();
  },
);
