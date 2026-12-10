import { expect, it, vi } from "vitest";
import { AssistantToolLedger, verifiedReceipt, workspaceActivityArgument } from "../src/host/assistant/turn-tool-activity";
import { assistantExecutor } from "../src/host/assistant/tools";

const row = (operation: string, details: object) =>
  JSON.stringify({ operation, ...details });

function deferred() {
  let resolve!: (result: unknown) => void;
  const promise = new Promise<unknown>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

it("starts duplicate calls immediately, preserves call order, and correlates out-of-order receipts", () => {
  const updated = vi.fn();
  const tools = new AssistantToolLedger(updated);
  const first = tools.start("git_diff")!;
  const second = tools.start("git_diff")!;
  expect(updated).toHaveBeenCalledTimes(2);
  expect(tools.snapshot()).toEqual([
    { id: 1, name: "git_diff", state: "running" },
    { id: 2, name: "git_diff", state: "running" },
  ]);
  const later = row("git_diff", { path: "second.txt", read: true });
  second.record(later);
  second.complete({ path: "second.txt", staged: "never shown raw" });
  const earlier = row("git_diff", { path: "first.txt", read: true });
  first.record(earlier);
  first.complete({});
  const snapshot = tools.snapshot();
  expect(snapshot).toEqual([
    { id: 1, name: "git_diff", state: "completed", receipt: earlier },
    { id: 2, name: "git_diff", state: "completed", receipt: later },
  ]);
  snapshot[0].state = "failed";
  expect(tools.snapshot()[0].state).toBe("completed");
});

it("accepts a partial native Bash receipt only when there is evidence to display", () => {
  const base = { workingDirectory: "/workspace", output: "" };
  for (const fields of [{output:"Missing required command"}, {exitCode:17}])
    expect(verifiedReceipt(row("bash", {...base, ...fields}), "bash")).toBe(true);
  for (const fields of [{}, {exitCode:-1}, {output:"", other:"unverified"},
    {output:"x".repeat(8193)}, {command:"", output:"error"}])
    expect(verifiedReceipt(row("bash", {...base, ...fields}), "bash")).toBe(false);
});

it("reports only genuine success for Bash, Git conflict resolution and a file replacement", () => {
  const tools = new AssistantToolLedger(() => {});
  for (const exitCode of [0, 2, null])
    tools.start("bash_check")!.complete({ exitCode });
  for (const status of ["saved", "not-saved", "partial", "uncertain"])
    tools.start("resolve_git_conflict")!.complete({
      status,
      worktreePublished: true,
      indexPublished: status === "saved",
    });
  tools.start("resolve_git_conflict")!.complete({
    status: "saved",
    worktreePublished: true,
    indexPublished: false,
  });
  tools
    .start("workspace_replace")!
    .complete({ replaced: true, output: "must not persist" });
  tools.start("workspace_replace")!.complete({ replaced: false });
  expect(tools.snapshot().map(({ state }) => state)).toEqual([
    "completed",
    "failed",
    "failed",
    "completed",
    "failed",
    "failed",
    "failed",
    "failed",
    "completed",
    "failed",
  ]);
  expect(tools.snapshot().some((entry) => entry.receipt)).toBe(false);
});

it("keeps only one bounded verified receipt per call and freezes it after finish", () => {
  const changed = vi.fn();
  const tools = new AssistantToolLedger(changed);
  const running = tools.start("workspace_read")!;
  for (const candidate of [
    "raw tool response",
    row("git_status", { read: true }),
    row("workspace_read", { path: ".env", read: true }),
    row("workspace_read", { path: "../others", read: true }),
    row("workspace_read", { path: "/Users/test/credentials", read: true }),
    row("workspace_read", { path: "a".repeat(14000), read: true }),
    row("workspace_read", {
      path: "safe.txt",
      read: true,
      text: "tool contents",
    }),
  ])
    running.record(candidate);
  expect(tools.snapshot()).toEqual([
    { id: 1, name: "workspace_read", state: "running" },
  ]);
  const verified = row("workspace_read", { path: "safe.txt", read: true });
  running.record(verified);
  running.record(row("workspace_read", { path: "different.txt", read: true }));
  tools.settleRunning("cancelled");
  running.finish("failed");
  running.complete({});
  running.record(row("workspace_read", { path: "stamp.txt", read: true }));
  tools.settleRunning("cancelled");
  expect(changed).toHaveBeenCalledTimes(3);
  expect(tools.snapshot()).toEqual([
    { id: 1, name: "workspace_read", state: "cancelled", receipt: verified },
  ]);
});

it("declines user-question and unadmitted operation names, bounds a turn, and rejects new calls after cancellation", () => {
  const tools = new AssistantToolLedger(() => {});
  expect(tools.start("ask_desktop_user")).toBeUndefined();
  expect(tools.start("some_shell_command")).toBeUndefined();
  for (let index = 0; index < 101; index++) tools.start("git_status");
  expect(tools.snapshot()).toHaveLength(100);
  expect(tools.snapshot().at(-1)?.id).toBe(100);
  tools.settleRunning("cancelled");
  expect(tools.snapshot().every(({ state }) => state === "cancelled")).toBe(
    true,
  );
  const unused = new AssistantToolLedger(() => {});
  unused.settleRunning("cancelled");
  expect(unused.start("git_status")).toBeUndefined();
});

it("delivers only the exact host-owned receipt for each overlapping executor call", async () => {
  const first = deferred();
  const second = deferred();
  const service = {
    assistantGitDiff: vi.fn((_scope, path: string) =>
      path === "first.txt" ? first.promise : second.promise,
    ),
  } as unknown as Parameters<typeof assistantExecutor>[0];
  const durable = vi.fn();
  const a = vi.fn();
  const b = vi.fn(() => {
    throw Error("observer only");
  });
  const invoke = assistantExecutor(service)(
    "project",
    async () => false,
    new AbortController().signal,
    async () => {},
    durable,
  );
  const one = invoke.call("git_diff", { path: "first.txt" }, undefined, a);
  const two = invoke.call("git_diff", { path: "second.txt" }, undefined, b);
  const result = {
    content: "workspace contents must not appear in the journal",
  };
  second.resolve(result);
  await expect(two).resolves.toBe(result);
  expect(a).not.toHaveBeenCalled();
  first.resolve(result);
  await expect(one).resolves.toBe(result);

  const earlier = row("git_diff", { path: "first.txt", read: true });
  const later = row("git_diff", { path: "second.txt", read: true });
  expect(b).toHaveBeenCalledExactlyOnceWith(later);
  expect(a).toHaveBeenCalledExactlyOnceWith(earlier);
  expect(durable.mock.calls).toEqual([[later], [earlier]]);
});

it("retains a verified effect produced at interruption without incrementing the count", () => {
  const tools = new AssistantToolLedger(() => {});
  const call = tools.start("workspace_replace")!;
  const verified = row("workspace_replace", {
    path: "example.md",
    written: true,
  });
  call.finish("cancelled");
  call.record(verified);
  call.complete({ replaced: true });
  tools.settleRunning("cancelled");
  expect(tools.snapshot()).toEqual([
    { id: 1, name: "workspace_replace", state: "cancelled", receipt: verified },
  ]);
});

it("recognizes only the host-owned receipt for a newly created project pipeline", () => {
  const operation = "create_project_pipeline";
  const tools = new AssistantToolLedger(() => {});
  const active = tools.start(operation);
  expect(active).toBeDefined();
  for (const path of ["../debug.yml", ".goga/workflows/debug.yml", ".goga/pipelines/folder/debug.yml", ".goga/pipelines/debug.yaml"])
    active?.record(row(operation, { path, created: true }));
  active?.record(row(operation, { path: ".goga/pipelines/debug.yml", created: true, text: "never stored here" }));
  expect(tools.snapshot()[0]?.receipt).toBeUndefined();
  const path = ".goga/pipelines/debug.yml";
  const receipt = row(operation, { path, created: true });
  active?.record(receipt);
  active?.complete({ path, created: true });
  tools.start(operation)?.complete({ path, created: false });
  expect(tools.snapshot()).toEqual([
    { id: 1, name: operation, state: "completed", receipt },
    { id: 2, name: operation, state: "failed" },
  ]);
});

it("projects only a bounded, authoritative pipeline creation failure on its own tool row", () => {
  const operation = "create_project_pipeline";
  const tools = new AssistantToolLedger(() => {});
  const rejected = tools.start(operation)!;
  rejected.finish("failed", "invalid_yaml");
  rejected.finish("failed", "unavailable"); // A terminal state cannot be rewritten.
  tools.start("workspace_read")!.finish("failed", "invalid_yaml");
  tools.start(operation)!.finish("failed", "private file path and per-request token");
  const completed = tools.start(operation)!;
  const receipt = row(operation, {
    path: ".goga/pipelines/debug.yml",
    created: true,
  });
  completed.record(receipt);
  completed.finish("cancelled", "cancelled");
  expect(tools.snapshot()).toEqual([
    {
      id: 1,
      name: operation,
      state: "failed",
      pipelineCreateFailure: "invalid_yaml",
    },
    { id: 2, name: "workspace_read", state: "failed" },
    { id: 3, name: operation, state: "failed" },
    { id: 4, name: operation, state: "cancelled", receipt },
  ]);
});

it("accepts only full pipeline stage receipts and never treats a malformed zero-exit result as success", () => {
  const base = { check: "pipeline-info", path: ".goga/pipelines/review.yml", exitCode: 0 };
  const success = { ...base, stageCount: 2, stageIds: ["review", "report"] };
  expect(verifiedReceipt(row("bash_check", success), "bash_check")).toBe(true);
  for (const detail of [
    { ...success, stageIds: ["review"] }, { ...success, stageIds: ["review", "review"] },
    { ...success, path: "other.yml" }, { ...success, stdout: "not history" },
    { ...base, stageCount: 2 },
  ]) expect(verifiedReceipt(row("bash_check", detail), "bash_check")).toBe(false);
  const failure = { ...base, reason: "invalid_card" };
  const ledger = new AssistantToolLedger(() => {});
  const call = ledger.start("bash_check")!;
  call.record(row("bash_check", failure));
  call.complete(failure);
  expect(ledger.snapshot()[0]).toMatchObject({state: "failed", receipt: row("bash_check", failure)});
});

it("keeps the validated web argument and bounded result under the actual call name", () => {
  const tools = new AssistantToolLedger(() => {});
  const task = tools.start("web_search", "ACP Terminals")!;
  const receipt = row("web_search", { query: "ACP Terminals",
    sources: [{ title: "Terminals", url: "https://agentclientprotocol.com/protocol/v1/terminals" }] });
  expect(tools.snapshot()).toEqual([{ id: 1, name: "web_search", state: "running", argument: "ACP Terminals" }]);
  expect(verifiedReceipt(row("web_search", { query: "ACP", output: "raw" }), "web_search")).toBe(false);
  expect(verifiedReceipt(row("web_fetch", { url: "https://name:secret@example.org/a", title: "page" }), "web_fetch")).toBe(false);
  task.record(receipt);
  task.complete({});
  expect(tools.snapshot()[0]).toMatchObject({ state: "completed", receipt });
});

it("only authorizes an explicit public search based on the current user message", async () => {
  const { assistantWebInputProtected, assistantWebTurn } = await import("../src/host/assistant/assistant-web-scope");
  expect(assistantWebTurn("Read README and summarize")).toBeUndefined();
  expect(assistantWebTurn("Find docs in this repository for ACP")).toBeUndefined();
  expect(assistantWebTurn("Найди документацию по ACP в этом проекте")).toBeUndefined();
  expect(assistantWebTurn("Don't search the web for ACP")).toBeUndefined();
  expect(assistantWebTurn("Find documentation for an internal plan")).toBeUndefined();
  expect(assistantWebTurn("Read the local file README.md; it mentions https://example.org/docs")).toBeUndefined();
  expect(assistantWebInputProtected("web_fetch", "https://example.org/Ab%43", (s) => s.includes("AbC") ? undefined : s)).toBe(false);
  const scoped = assistantWebTurn("Local confidential task; search the web for ACP Terminals and inspect SecretProject.")!;
  expect(scoped.allows("web_search", "ACP Terminals")).toBe(true);
  expect(scoped.allows("web_search", "ACP TERMINALS")).toBe(false);
  expect(scoped.allows("web_search", "Local confidential task")).toBe(false);
  expect(scoped.allows("web_search", "SecretProject")).toBe(false);
  const web = assistantWebTurn("Найди в интернете ACP Terminals и прочитай ссылку.")!;
  expect(web.allows("web_search", "ACP Terminals")).toBe(true);
  expect(web.allows("web_search", "ACP privateWorkspace")).toBe(false);
  const found = "https://agentclientprotocol.com/protocol/v1/terminals";
  expect(web.allows("web_fetch", found)).toBe(false);
  web.acceptSources([found]);
  expect(web.allows("web_fetch", found)).toBe(true);
  expect(web.allows("web_fetch", found + "?token=abc")).toBe(false);
  const direct = assistantWebTurn("Read the page " + found + ".")!;
  expect(direct.allows("web_fetch", found)).toBe(true);
  expect(direct.allows("web_search", "the page")).toBe(false);
});

it("validates standalone bash evidence without allowing a mismatched receipt", () => {
  const receipt = row("bash", { path: ".goga/pipelines/test.yml", check: "pipeline-info",
    exitCode: 0, stageCount: 2, stageIds: ["collect", "report"] });
  expect(verifiedReceipt(receipt, "bash")).toBe(true);
  expect(verifiedReceipt(receipt, "bash_check")).toBe(false);
  expect(verifiedReceipt(receipt.replace('"report"', '"../../secret"'), "bash")).toBe(false);
});

it("records a bounded call argument and only a fixed reason for a failed read", () => {
  const tools = new AssistantToolLedger(() => {});
  const secret = "fixture-value-from-connection";
  for (const path of ["/tmp/private.md", "../private.md", ".env", "folder/" + secret + ".md"]) {
    expect(workspaceActivityArgument("workspace_read", { path }, [secret])).toBeUndefined();
  }
  expect(workspaceActivityArgument("workspace_search", { query: "find " + secret }, [secret])).toBeUndefined();
  expect(workspaceActivityArgument("workspace_find", { pattern: "**/*.md" }, [])).toBe("**/*.md");
  expect(workspaceActivityArgument("workspace_list", {}, [])).toBe(".");
  const name = "workspace_read";
  const entry = tools.start(name, workspaceActivityArgument(name, { path: "safe.md" }, [secret]))!;
  entry.failRead(Object.assign(new Error("raw private path and token: " + secret), { code: "ENOENT" }));
  expect(tools.snapshot()).toEqual([
    { id: entry.id, name, state: "failed", argument: "safe.md", readFailure: "not_found" },
  ]);
});
