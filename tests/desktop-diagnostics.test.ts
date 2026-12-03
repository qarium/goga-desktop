import { randomUUID } from "node:crypto";
import {
  chmod,
  link,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rm,
  stat,
  symlink,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it, vi } from "vitest";

import {
  createDesktopDiagnosticsFilePersistence,
  createDesktopDiagnosticReports,
  createFocusedDesktopDiagnosticReader,
  desktopDiagnosticOwner,
  DesktopDiagnosticsJournal,
  type DesktopDiagnosticsPersistence,
} from "../src/host/desktop-diagnostics";
import type { DesktopDiagnosticOwner } from "../src/shared/desktop-diagnostics";
import { observeDesktopFailure, observedDesktopCommand, preserveDesktopFailure } from "../src/host/desktop-operation-evidence";
import { CommandExitError, type Runner } from "../src/host/process";
import { readOverviewSchema } from "../src/host/project-overview-architecture";

it("retains bounded redacted schema stderr only for the exact focused attempt, even after restart", async () => {
  const disk = memoryDisk();
  const journal = new DesktopDiagnosticsJournal({ persistence: disk.persistence });
  await journal.ready();
  const scope = "project-a";
  const owner = JSON.stringify(["local", scope, "legacy", "1", "2", "primary"]);
  const other = JSON.stringify(["local", scope, "legacy", "3", "4", "primary"]);
  const workspace = desktopDiagnosticOwner(scope,owner)!;
  const projectSecret = "arbitrary-synthetic-project-value";
  const actualException = "ModuleNotFoundError: No module named 'goga.commands.build'";
  const newerException = "ModuleNotFoundError: No module named 'fixture-other'";
  const recordSchemaFailure = async (rawStderr: string) => {
    const runner = {
      command: vi.fn(async () => { throw new CommandExitError("label", 1, "private stdout", rawStderr); }),
    } as unknown as Runner;
    const thrown = await readOverviewSchema(runner, "/tmp/example/bin/goga", "/tmp/example/topic",
      { CUSTOM_ENVIRONMENT_VALUE: projectSecret }).catch((error: unknown) => error);
    expect(runner.command).toHaveBeenCalledOnce();
    const rendererError = preserveDesktopFailure(thrown, Error("safe public failure"));
    expect(rendererError.message).toBe("safe public failure");
    expect(rendererError).not.toHaveProperty("stderr");
    const ref = journal.finish(journal.begin({owner:workspace, operationKey:"desktop.request", origin:"background"}), {
      phase:"execute",outcome:"failed",errorCode:"operation-failed",
      invocation:{kind:"request",method:"readOverviewSchema",command:observedDesktopCommand(rendererError)},
      observedFailure:observeDesktopFailure(rendererError),
    });
    expect(ref).toBeDefined();
    return ref!;
  };
  const selected = await recordSchemaFailure("текст префикса".repeat(230) + "\n\u001b[31m" +
    "trace context " + projectSecret + "\nXOX token xoxb-long-Test-Credential12345\n" +
    actualException + "\u001b[0m\n");
  const newer = await recordSchemaFailure(newerException);
  await journal.flush();
  expect(JSON.stringify(disk.saves)).not.toContain(projectSecret);
  expect(JSON.stringify(disk.saves)).not.toContain("long-Test-Credential12345");
  expect(JSON.stringify(disk.saves)).not.toContain("private stdout");
  const reopened = new DesktopDiagnosticsJournal({ persistence: disk.persistence });
  await reopened.ready();
  expect(JSON.stringify(reopened.read(workspace,{view:"recent"}))).not.toContain(actualException);
  expect(JSON.stringify(reopened.read(workspace,{view:"focused"},selected.errorRef))).not.toContain(actualException);
  const read = createFocusedDesktopDiagnosticReader(reopened);
  const signal = new AbortController().signal;
  expect(await read(scope,other,selected.errorRef,signal)).toBeUndefined();
  const result = await read(scope,owner,selected.errorRef,signal);
  expect(JSON.parse(result!.text)).toMatchObject({
    attemptId:selected.attemptId,
    invocation:{kind:"request",method:"readOverviewSchema",command:{kind:"command",program:"goga",args:["schema"]}},
    observedFailure:{ code:"command-exit",exitCode:1,stderr:{text:expect.stringContaining(actualException),truncated:true}},
  });
  const { text } = JSON.parse(result!.text).observedFailure.stderr;
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(2048);
  expect(text).toContain("[redacted]");
  expect(text).not.toContain(projectSecret);
  expect(text).not.toContain("\u001b");
  expect(result!.text).not.toContain(newerException);
  expect((await read(scope,owner,newer.errorRef,signal))!.text).toContain(newerException);
});

it("resolves one private error attachment, independent of the journal's internal links", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const scope = "fixture";
  const identity = JSON.stringify(["local", scope, "legacy", "1", "2", "primary"]);
  const workspace = desktopDiagnosticOwner(scope, identity)!;
  const otherOwner = JSON.stringify(["local", scope, "legacy", "1", "3", "primary"]);
  const invocation = { kind:"request", method:"readOverviewSchema", command:{kind:"command",program:"goga",args:["schema"]} } as const;
  const begin = (id = randomUUID()) => journal.begin({owner:workspace, operationKey:"desktop.request", origin:"user", attemptId:id});
  const fail = (stderr: string) => journal.finish(begin(), { phase:"execute", outcome:"failed",
    errorCode:"operation-failed", invocation:{...invocation, command:{...invocation.command,args:["schema"]}},
    observedFailure:{code:"command-exit", exitCode:1, stderr:{text:stderr}}, })!;
  const selected = fail("selected stderr");
  const unrelated = fail("unrelated stderr");
  const resolver = randomUUID();
  journal.finish(begin(resolver), { phase:"execute", outcome:"succeeded", resolves:selected.errorRef });
  const read = createFocusedDesktopDiagnosticReader(journal);
  const signal = new AbortController().signal;
  const attachment = await read(scope, identity, selected.errorRef, signal);
  expect(JSON.parse(attachment!.text)).toMatchObject({attemptId:selected.attemptId,
    observedFailure:{stderr:{text:"selected stderr"}}});
  expect(attachment?.text).not.toContain(unrelated.attemptId);
  expect(await read(scope, otherOwner, selected.errorRef, signal)).toBeUndefined();
  expect(await read(scope, identity, undefined, signal)).toBeUndefined();
  const related = journal.read(workspace, {view:"related"}, selected.errorRef);
  expect(related).toMatchObject({status:"ok", entries:[
    {attemptId:selected.attemptId, relation:"same-attempt"},
    {attemptId:resolver, relation:"resolved-by"},
  ]});
  expect(JSON.stringify(related)).not.toContain(unrelated.attemptId);
  expect(JSON.stringify(related)).not.toContain("stderr");
  expect(journal.read(desktopDiagnosticOwner(scope,otherOwner), {view:"related"}, selected.errorRef))
    .toEqual({status:"focus-unavailable"});
  // Reusing a caller-supplied attempt id after its action left the queue
  // must not turn an unrelated successful invocation into the resolution.
  for (let i = 0; i < 50; i++) begin();
  journal.finish(begin(resolver), {phase:"execute",outcome:"succeeded"});
  expect(journal.read(workspace,{view:"related"},selected.errorRef)).toEqual({status:"ok",entries:[]});
});

it("projects only the selected failure for a Claude turn and checks eviction and owner at delivery", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const scope = "project-a";
  const owner = JSON.stringify(["local", scope, "legacy", "1", "2", "primary"]);
  const other = JSON.stringify(["local", scope, "legacy", "3", "4", "primary"]);
  const workspace = desktopDiagnosticOwner(scope,owner)!;
  const failure = (target: string) => journal.finish(
    journal.begin({owner:workspace,operationKey:"desktop.request",origin:"user"}),
    {phase:"execute",outcome:"failed",errorCode:"operation-failed",
      invocation:{kind:"request",method:"readOverviewFile",target},
      observedFailure:{code:"permission-denied"}},
  )!;
  const selected = failure("src/selected.js");
  failure("src/unrelated.js");
  const read = createFocusedDesktopDiagnosticReader(journal);
  const signal = new AbortController().signal;
  expect(await read(scope, other, selected.errorRef, signal)).toBeUndefined();
  expect(await read(null, '["local","general"]', selected.errorRef, signal)).toBeUndefined();
  const packet = await read(scope,owner,selected.errorRef,signal);
  expect(JSON.parse(packet!.text)).toMatchObject({
    attemptId: selected.attemptId,
    invocation:{kind:"request",method:"readOverviewFile",target:"src/selected.js"},
    observedFailure:{code:"permission-denied"},
  });
  expect(packet!.text).not.toContain("unrelated");
  expect(packet!.text).not.toContain(selected.errorRef);
  expect(packet!.isCurrent()).toBe(true);
  failure("src/newer.js");
  expect(packet!.isCurrent()).toBe(true);
  for (let i = 0; i < 25; i++) failure("src/evict-" + i + ".js");
  expect(packet!.isCurrent()).toBe(false);
  expect(await read(scope,owner,selected.errorRef,signal)).toBeUndefined();
});

it("admits a focused diagnosis only with observed evidence tied to the exact owner and attempt", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const {project} = fixture("a");
  const {project:other} = fixture("b");
  const generic = journal.begin({owner:project,operationKey:"overview.read",origin:"user"});
  const empty = journal.finish(generic,{phase:"execute",outcome:"failed",errorCode:"operation-failed"});
  const denied = journal.begin({owner:project,operationKey:"desktop.request",origin:"background"});
  const verified = journal.finish(denied,{phase:"execute",outcome:"failed",errorCode:"operation-failed",
    invocation:{kind:"request",method:"readOverviewFile",target:"src/main.js"},
    observedFailure:{code:"permission-denied"}});
  expect(journal.canDiagnose(project,empty!.errorRef)).toBe(false);
  expect(journal.canDiagnose(other,verified!.errorRef)).toBe(false);
  expect(journal.canDiagnose(project,verified!.errorRef)).toBe(true);
  expect(journal.read(project,{view:"focused"},verified!.errorRef)).toMatchObject({status:"ok",entries:[{
    invocation:{kind:"request",method:"readOverviewFile",target:"src/main.js"},
    observedFailure:{code:"permission-denied"},
  }]});
  await journal.clear();
  expect(journal.canDiagnose(project,verified!.errorRef)).toBe(false);
});

it("keeps the observed invocation on its exact failed attempt after restart and never borrows a newer call", async () => {
  const disk = memoryDisk();
  const journal = new DesktopDiagnosticsJournal({persistence:disk.persistence});
  await journal.ready();
  const current = fixture("a"), neighbor = fixture("b");
  const args = ["pipeline", "review", "--profile", "goga", "--info"];
  const attempt = journal.begin({owner:current.project,operationKey:"run.pipeline.prepare",origin:"background"});
  const ref = journal.finish(attempt,{
    phase:"prepare",outcome:"failed",errorCode:"command-failed",
    invocation:{kind:"command",program:"goga",args},
    pipelinePreparation:{check:"composition",result:"exited",exitCode:1,reportedReason:"invalid_yaml"},
  });
  const other = journal.begin({owner:current.project,operationKey:"run.pipeline.prepare",origin:"background"});
  journal.finish(other,{phase:"prepare",outcome:"failed",errorCode:"command-failed",
    invocation:{kind:"command",program:"goga",args:["pipeline","development","--info"]}});
  await journal.flush();
  const reopened = new DesktopDiagnosticsJournal({persistence:disk.persistence});
  await reopened.ready();
  expect(ref).toBeDefined();
  expect(reopened.read(current.project,{view:"focused"},ref!.errorRef)).toMatchObject({status:"ok",
    entries:[{attemptId:ref!.attemptId,kind:"error",invocation:{kind:"command",program:"goga",args},
      pipelinePreparation:{exitCode:1,reportedReason:"invalid_yaml"}}]});
  expect(reopened.read(neighbor.project,{view:"focused"},ref!.errorRef)).toEqual({status:"focus-unavailable"});
  expect(reopened.read(current.project,{view:"recent"})).toMatchObject({status:"ok",entries:[
    {invocation:{args:["pipeline","development","--info"]}},
    {invocation:{args}},
  ]});
});

it("records an observed non-command operation and refuses invocation with unqualified credentials or paths", () => {
  const journal = new DesktopDiagnosticsJournal();
  const {project} = fixture("a");
  const attach = journal.begin({owner:project,operationKey:"run.dashboard.attach",origin:"user"});
  journal.finish(attach,{phase:"dashboard",outcome:"succeeded",
    invocation:{kind:"operation",operation:"run.dashboard.attach"}});
  const preview = journal.begin({owner:project,operationKey:"run.pipeline.prepare",origin:"background"});
  for (const args of [["pipeline", "https://account:secret@example.invalid/"], ["pipeline","/private/secret"],
                      ["pipeline", "TOKEN=secret"]]) {
    expect(journal.finish(preview,{phase:"prepare",outcome:"failed",errorCode:"command-failed",
      invocation:{kind:"command",program:"goga",args}})).toBeUndefined();
  }
  expect(journal.read(project,{view:"recent"})).toMatchObject({status:"ok",entries:[
    {kind:"action",outcome:"succeeded",invocation:{kind:"operation",operation:"run.dashboard.attach"}},
  ]});
});

it("issues one scoped reference for a reported popup and never admits message text, forged scope or global misuse", async () => {
  const journal = new DesktopDiagnosticsJournal();
  const scope = "p";
  const actualOwner = JSON.stringify(["local", scope, "legacy", "1", "2", "primary"]);
  const reports = createDesktopDiagnosticReports(journal, async size => size === null
    ? '["local","general"]' : size === scope ? actualOwner : "unknown");
  const occurrence = randomUUID();
  const input = {scope, occurrence, operation:"file.rename"} as const;
  const [left, right] = await Promise.all([reports.report(input),reports.report(input)]);
  expect(left).toMatch(/^[a-f0-9-]{36}$/);
  expect(right).toBe(left);
  expect(await reports.report({...input, text:"secret"})).toBeUndefined();
  expect(await reports.report({...input, scope:"other"})).toBeUndefined();
  expect(await reports.report({...input, scope:null})).toBeUndefined();
  const global = await reports.report({scope:null, occurrence, operation:"app.shutdown"});
  expect(global).toMatch(/^[a-f0-9-]{36}$/);
  expect(journal.read({kind:"app"},{view:"focused"},left)).toEqual({status:"focus-unavailable"});
  expect(journal.read({kind:"app"},{view:"focused"},global)).toMatchObject({
    status:"ok", entries:[{operationKey:"app.shutdown",scope:"app"}],
  });
  await journal.clear();
  expect(await reports.report(input)).not.toBe(left);
});

it("carries a startup notice to the next Desktop without deleting its diagnostic after acknowledgement", async () => {
  const disk = memoryDisk();
  const first = new DesktopDiagnosticsJournal({persistence:disk.persistence});
  await first.ready();
  const reports = createDesktopDiagnosticReports(first,async()=> '["local","general"]');
  const ref = await reports.report({scope:null,occurrence:randomUUID(),operation:"app.startup"});
  await first.flush();
  const next = new DesktopDiagnosticsJournal({persistence:disk.persistence});
  await next.ready();
  expect(next.pendingStartupNotice()).toBe(ref);
  next.acknowledgeStartupNotice(randomUUID());
  expect(next.pendingStartupNotice()).toBe(ref);
  next.acknowledgeStartupNotice(ref!);
  expect(next.pendingStartupNotice()).toBeUndefined();
  await next.flush();
  const after = new DesktopDiagnosticsJournal({persistence:disk.persistence});
  await after.ready();
  expect(after.pendingStartupNotice()).toBeUndefined();
  expect(after.read({kind:"app"},{view:"focused"},ref)).toMatchObject({status:"ok",
    entries:[{operationKey:"app.startup",phase:"startup",origin:"background"}]});
});
import type { TopicContextRef } from "../src/shared/worktrees";

function fixture(prefix: "a" | "b") {
  const projectId = prefix.repeat(24);
  const registration = randomUUID();
  const identity = ["local", projectId, registration, "101", "1001"];
  const project = desktopDiagnosticOwner(
    projectId,
    JSON.stringify([...identity, "primary"]),
  )!;
  const ref: TopicContextRef = {
    projectId,
    year: "2026",
    topic: "private-topic-name",
    branch: "private-branch",
    contextId: "ctx-" + prefix.repeat(64),
    revision: randomUUID(),
  };
  const cloneIdentity = JSON.stringify([
    ...identity,
    "topic",
    ref.contextId,
    randomUUID(),
  ]);
  const topic = desktopDiagnosticOwner(ref, cloneIdentity)!;
  return { project, topic, projectId, identity, ref, cloneIdentity };
}

function memoryDisk() {
  let value: unknown;
  const saves: unknown[] = [];
  const persistence: DesktopDiagnosticsPersistence = {
    async load() {
      return value;
    },
    async save(snapshot) {
      value = structuredClone(snapshot);
      saves.push(value);
    },
    async clear() {
      value = undefined;
    },
  };
  return {
    persistence,
    saves,
    replace(next: unknown) {
      value = next;
    },
  };
}

const input = (owner: DesktopDiagnosticOwner) => ({
  owner,
  operationKey: "repo.sync" as const,
  origin: "user" as const,
});
const failed = {
  phase: "update-local",
  outcome: "failed",
  errorCode: "command-failed",
} as const;
const succeeded = { phase: "verify", outcome: "succeeded" } as const;

function recent(
  journal: DesktopDiagnosticsJournal,
  owner: DesktopDiagnosticOwner,
) {
  const entries = [];
  let cursor: string | undefined;
  do {
    const result = journal.read(owner, {
      view: "recent",
      ...(cursor ? { cursor } : {}),
    });
    if (result.status !== "ok")
      throw Error("Unexpected diagnostic response: " + result.status);
    entries.push(...result.entries);
    cursor = result.cursor;
  } while (cursor);
  return entries;
}

it("retains the global latest 50 actions and 25 errors independently across projects and topics after reopening", async () => {
  const a = fixture("a");
  const b = fixture("b");
  const owners = [a.project, a.topic, b.project, b.topic];
  const disk = memoryDisk();
  const first = new DesktopDiagnosticsJournal({
    persistence: disk.persistence,
  });
  const attempts = Array.from({ length: 51 }, (_, index) =>
    first.begin(input(owners[index % owners.length]))!,
  );
  // Deliberately keep the first action's late error, not the oldest error.
  const errorRefs = [...attempts.slice(1, 26), attempts[0]].map((attempt) =>
    first.finish(attempt, failed)!,
  );
  await first.flush();
  expect(disk.saves).toHaveLength(1);

  const reopened = new DesktopDiagnosticsJournal({
    persistence: disk.persistence,
  });
  await reopened.ready();
  const entries = owners.flatMap((owner) => recent(reopened, owner));
  expect(entries.filter((entry) => entry.kind === "action")).toHaveLength(50);
  expect(entries.filter((entry) => entry.kind === "error")).toHaveLength(25);
  expect(
    entries
      .filter((entry) => entry.kind === "action")
      .map((entry) => entry.attemptId),
  ).not.toContain(errorRefs.at(-1)!.attemptId);
  expect(
    reopened.read(owners[1], { view: "focused" }, errorRefs[0].errorRef),
  ).toEqual({ status: "focus-unavailable" });
  expect(
    reopened.read(owners[0], { view: "focused" }, errorRefs.at(-1)!.errorRef),
  ).toMatchObject({
    status: "ok",
    entries: [
      {
        kind: "error",
        attemptId: errorRefs.at(-1)!.attemptId,
        ...failed,
        stages: [],
      },
    ],
  });
});

it("scopes exact focus, preserves chronological stages only for the explicitly linked attempt, and distinguishes absent focus", () => {
  const a = fixture("a");
  const b = fixture("b");
  const sibling = desktopDiagnosticOwner(
    a.ref,
    JSON.stringify([...a.identity, "topic", a.ref.contextId, randomUUID()]),
  )!;
  const journal = new DesktopDiagnosticsJournal();
  const attempt = journal.begin({ ...input(a.topic), relatedOwner: a.project });
  journal.stage(attempt, { phase: "fetch", outcome: "succeeded" });
  journal.stage(attempt, {
    owner: b.project,
    phase: "restore",
    outcome: "succeeded",
  });
  journal.stage(attempt, {
    owner: sibling,
    phase: "publish",
    outcome: "succeeded",
  });
  journal.stage(attempt, {
    owner: a.project,
    phase: "update-local",
    outcome: "failed",
  });
  const ref = journal.finish(attempt, failed)!;
  expect(journal.finish(attempt, succeeded)).toEqual(ref);
  expect(recent(journal, a.project)).toEqual([]);
  expect(journal.read(a.topic, { view: "focused" })).toEqual({
    status: "focus-missing",
  });
  expect(journal.read(a.project, { view: "focused" }, ref.errorRef)).toEqual({
    status: "focus-unavailable",
  });
  expect(journal.read(sibling, { view: "focused" }, ref.errorRef)).toEqual({
    status: "focus-unavailable",
  });
  expect(
    journal.read(a.topic, { view: "focused" }, ref.errorRef),
  ).toMatchObject({
    status: "ok",
    entries: [
      {
        kind: "error",
        scope: "topic",
        ...failed,
        stages: [
          { scope: "topic", phase: "fetch", outcome: "succeeded" },
          { scope: "project", phase: "update-local", outcome: "failed" },
        ],
      },
    ],
  });
  expect(
    recent(journal, a.topic)
      .map(({ kind }) => kind)
      .sort(),
  ).toEqual(["action", "error"]);
});

it("rejects stale handles and invalidates scoped cursors atomically on clear", async () => {
  const a = fixture("a");
  const b = fixture("b");
  const disk = memoryDisk();
  const journal = new DesktopDiagnosticsJournal({
    persistence: disk.persistence,
  });
  const active = journal.begin(input(a.project));
  const ref = journal.finish(journal.begin(input(a.project)), failed)!;
  for (let i = 0; i < 10; i++)
    journal.finish(journal.begin(input(a.project)), succeeded);
  const page = journal.read(a.project, { view: "recent" });
  expect(page).toMatchObject({
    status: "ok",
    entries: Array(8).fill(expect.anything()),
    cursor: expect.any(String),
  });
  if (page.status !== "ok" || !page.cursor) throw Error("Expected next page");
  expect(
    journal.read(b.project, { view: "recent", cursor: page.cursor }),
  ).toEqual({ status: "cursor-unavailable" });
  const clear = journal.clear();
  journal.stage(active, { phase: "fetch", outcome: "succeeded" });
  expect(journal.finish(active, failed)).toBeUndefined();
  expect(journal.read(a.project, { view: "focused" }, ref.errorRef)).toEqual({
    status: "focus-unavailable",
  });
  expect(
    journal.read(a.project, { view: "recent", cursor: page.cursor }),
  ).toEqual({ status: "cursor-unavailable" });
  await clear;
  const reopened = new DesktopDiagnosticsJournal({
    persistence: disk.persistence,
  });
  await reopened.ready();
  expect(recent(reopened, a.project)).toEqual([]);
});

it("does not confuse app, removed registrations, replaced clones, or normal revision changes", () => {
  const a = fixture("a");
  const app = desktopDiagnosticOwner(
    null,
    JSON.stringify(["local", "general"]),
  );
  expect(app).toEqual({ kind: "app" });
  expect(
    desktopDiagnosticOwner(a.ref, JSON.stringify([...a.identity, "primary"])),
  ).toBeUndefined();
  expect(
    desktopDiagnosticOwner(a.projectId, '["includes arbitrary raw text"]'),
  ).toBeUndefined();
  expect(
    desktopDiagnosticOwner(
      { ...a.ref, revision: randomUUID() },
      a.cloneIdentity,
    ),
  ).toEqual(a.topic);
  expect(
    desktopDiagnosticOwner(
      a.projectId,
      JSON.stringify([
        "local",
        a.projectId,
        randomUUID(),
        "101",
        "1001",
        "primary",
      ]),
    ),
  ).not.toEqual(a.project);
  expect(
    desktopDiagnosticOwner(
      a.ref,
      JSON.stringify([...a.identity, "topic", a.ref.contextId, randomUUID()]),
    ),
  ).not.toEqual(a.topic);
});

it("admits only typed facts and never writes free text or untrusted IDs", async () => {
  const a = fixture("a");
  const disk = memoryDisk();
  const journal = new DesktopDiagnosticsJournal({
    persistence: disk.persistence,
  });
  const raw = "raw stderr or renderer command";
  const attempt = journal.begin({
    ...input(a.topic),
    attemptId: raw,
    stdout: raw,
  } as never);
  journal.stage(attempt, { phase: raw, outcome: "succeeded" } as never);
  const ref = journal.finish(attempt, { ...failed, errorCode: raw } as never);
  expect(ref).toBeUndefined();
  const hostAttemptId = randomUUID();
  const valid = journal.begin({ ...input(a.topic), attemptId: hostAttemptId });
  const validRef = journal.finish(valid, failed);
  expect(validRef).toMatchObject({
    attemptId: hostAttemptId,
    promptPresetId: "repo.sync",
  });
  await journal.flush();
  expect(JSON.stringify(disk.saves)).not.toContain(raw);
  expect(JSON.stringify(disk.saves)).not.toContain(a.ref.branch);
  expect(JSON.stringify(recent(journal, a.topic))).not.toContain(
    "workspaceIdentity",
  );
  expect(
    journal.read(a.topic, { view: "recent", owner: a.project } as never),
  ).toEqual({ status: "invalid-request" });
});

it("encrypts the saved snapshot with no plaintext fallback on unavailable native protection", async () => {
  const a = fixture("a");
  const home = await mkdtemp(
    path.join(await realpath(tmpdir()), "desktop-diagnostics-test-"),
  );
  try {
    const file = path.join(home, "diagnostics.json");
    let available = false;
    const crypto = {
      seal(plain: string) {
        if (!available) throw Error("native protection unavailable");
        return Buffer.from("test-cipher:" + plain).toString("base64");
      },
      open(sealed: string) {
        if (!available) throw Error("native protection unavailable");
        return Buffer.from(sealed, "base64")
          .toString()
          .slice("test-cipher:".length);
      },
    };
    const persistence = createDesktopDiagnosticsFilePersistence(file, crypto);
    const ephemeral = new DesktopDiagnosticsJournal({ persistence });
    const ref = ephemeral.finish(ephemeral.begin(input(a.project)), failed)!;
    await ephemeral.flush();
    expect(ephemeral.storageStatus).toBe("session-only");
    expect(await readdir(home)).toEqual([]);
    expect(
      ephemeral.read(a.project, { view: "focused" }, ref.errorRef),
    ).toMatchObject({ status: "ok" });

    available = true;
    const durable = new DesktopDiagnosticsJournal({ persistence });
    durable.finish(durable.begin(input(a.project)), failed);
    await durable.flush();
    expect(durable.storageStatus).toBe("persistent");
    const saved = await readFile(file, "utf8");
    expect(saved).toMatch(/^\{"version":1,"sealed":"[^"]+"\}$/);
    expect(saved).not.toContain("repo.sync");
    expect(saved).not.toContain("workspaceIdentity");
    expect((await stat(file)).mode & 0o777).toBe(0o600);
    expect(await readdir(home)).toEqual(["diagnostics.json"]);

    const reopened = new DesktopDiagnosticsJournal({ persistence });
    await reopened.ready();
    expect(recent(reopened, a.project)).toHaveLength(2);
    available = false;
    const locked = new DesktopDiagnosticsJournal({ persistence });
    await locked.ready();
    expect(locked.storageStatus).toBe("session-only");
    expect(recent(locked, a.project)).toEqual([]);
    await locked.clear();
    expect(await readdir(home)).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("returns recent entries in admission order even within one clock tick", async () => {
  const a = fixture("a");
  const disk = memoryDisk();
  const clock = vi.spyOn(Date, "now").mockReturnValue(42);
  try {
    const journal = new DesktopDiagnosticsJournal({
      persistence: disk.persistence,
    });
    const failedId = journal.finish(
      journal.begin(input(a.project)),
      failed,
    )!.attemptId;
    const laterId = randomUUID();
    journal.finish(
      journal.begin({ ...input(a.project), attemptId: laterId }),
      succeeded,
    );
    await journal.flush();
    const reopened = new DesktopDiagnosticsJournal({
      persistence: disk.persistence,
    });
    await reopened.ready();
    expect(
      recent(reopened, a.project).map(({ kind, attemptId }) => [
        kind,
        attemptId,
      ]),
    ).toEqual([
      ["action", laterId],
      ["error", failedId],
      ["action", failedId],
    ]);
  } finally {
    clock.mockRestore();
  }
});

it("never writes a plaintext result from the crypto port", async () => {
  const home = await mkdtemp(
    path.join(await realpath(tmpdir()), "desktop-diagnostics-test-"),
  );
  try {
    const pathToJournal = path.join(home, "diagnostics.json");
    const journal = new DesktopDiagnosticsJournal({
      persistence: createDesktopDiagnosticsFilePersistence(pathToJournal, {
        seal: (value) => value,
        open: (value) => value,
      }),
    });
    journal.finish(journal.begin(input(fixture("a").project)), failed);
    await journal.flush();
    expect(journal.storageStatus).toBe("session-only");
    expect(await readdir(home)).toEqual([]);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

it("clears a snapshot that was already being written and then saves only newer attempts", async () => {
  const disk = memoryDisk();
  let start!: () => void;
  let done!: () => void;
  const started = new Promise<void>((resolve) => {
    start = resolve;
  });
  const resume = new Promise<void>((resolve) => {
    done = resolve;
  });
  const persistence = {
    ...disk.persistence,
    async save(snapshot: Parameters<DesktopDiagnosticsPersistence["save"]>[0]) {
      start();
      await resume;
      await disk.persistence.save(snapshot);
    },
  };
  const a = fixture("a");
  const journal = new DesktopDiagnosticsJournal({ persistence });
  const first = journal.finish(journal.begin(input(a.project)), failed)!;
  await started;
  const cleared = journal.clear();
  const second = journal.finish(journal.begin(input(a.project)), failed)!;
  done();
  await cleared;
  const reopened = new DesktopDiagnosticsJournal({ persistence });
  await reopened.ready();
  expect(reopened.read(a.project, { view: "focused" }, first.errorRef)).toEqual(
    { status: "focus-unavailable" },
  );
  expect(
    reopened.read(a.project, { view: "focused" }, second.errorRef),
  ).toMatchObject({ status: "ok" });
  expect(recent(reopened, a.project)).toHaveLength(2);
});

it("discards individual malformed snapshot entries and does not mistake provisional results for failures", async () => {
  const a = fixture("a");
  const disk = memoryDisk();
  const journal = new DesktopDiagnosticsJournal({
    persistence: disk.persistence,
  });
  const good = journal.finish(journal.begin(input(a.project)), failed)!;
  journal.finish(journal.begin(input(a.project)), {
    phase: "startup",
    outcome: "unconfirmed",
  });
  journal.finish(
    journal.begin({ ...input(a.project), origin: "background" }),
    succeeded,
  );
  await journal.flush();
  const saved = disk.saves[0] as Parameters<
    DesktopDiagnosticsPersistence["save"]
  >[0];
  disk.replace({
    ...saved,
    actions: [
      ...saved.actions,
      { ...saved.actions[0], stages: ["command secret"] },
    ],
    errors: [
      ...saved.errors,
      { ...saved.errors[0], errorCode: "raw exception" },
    ],
  });
  const reopened = new DesktopDiagnosticsJournal({
    persistence: disk.persistence,
  });
  await reopened.ready();
  expect(reopened.storageStatus).toBe("persistent");
  expect(
    reopened.read(a.project, { view: "focused" }, good.errorRef),
  ).toMatchObject({ status: "ok" });
  const entries = recent(reopened, a.project);
  expect(entries.filter((e) => e.kind === "error")).toHaveLength(1);
  expect(entries.filter((e) => e.kind === "action")).toHaveLength(2);
});

it("confirms a prior failure only via an explicit successful retry from the same owner and operation", () => {
  const a = fixture("a");
  const journal = new DesktopDiagnosticsJournal();
  const error = journal.finish(journal.begin(input(a.topic)), failed)!;
  journal.finish(journal.begin(input(a.project)), {
    ...succeeded,
    resolves: error.errorRef,
  });
  expect(
    journal.read(a.topic, { view: "focused" }, error.errorRef),
  ).not.toMatchObject({
    entries: [{ resolvedByAttemptId: expect.any(String) }],
  });
  const attemptId = randomUUID();
  journal.finish(journal.begin({ ...input(a.topic), attemptId }), {
    ...succeeded,
    resolves: error.errorRef,
  });
  expect(
    journal.read(a.topic, { view: "focused" }, error.errorRef),
  ).toMatchObject({ entries: [{ resolvedByAttemptId: attemptId }] });
});

it("does not begin a delayed admission accepted before the generation was cleared", async () => {
  const a = fixture("a");
  const journal = new DesktopDiagnosticsJournal();
  const admission = journal.generation;
  await journal.clear();
  expect(journal.begin(input(a.project), admission)).toBeUndefined();
  expect(recent(journal, a.project)).toEqual([]);
  expect(journal.begin(input(a.project), journal.generation)).toBeDefined();
});

it("exposes a read revision that invalidates on every visible mutation without consuming the admission generation", async () => {
  const a = fixture("a");
  const journal = new DesktopDiagnosticsJournal();
  const generation = journal.generation;
  const beforeBegin = journal.revision;
  expect(typeof beforeBegin).toBe("symbol");
  recent(journal, a.project);
  expect(journal.revision).toBe(beforeBegin);
  const attempt = journal.begin(input(a.project));
  const beforeStage = journal.revision;
  expect(beforeStage).not.toBe(beforeBegin);
  journal.stage(attempt, { phase: "fetch", outcome: "succeeded" });
  const beforeFinish = journal.revision;
  expect(beforeFinish).not.toBe(beforeStage);
  journal.finish(attempt, failed);
  const beforeClear = journal.revision;
  expect(beforeClear).not.toBe(beforeFinish);
  expect(journal.generation).toBe(generation);
  await journal.clear();
  expect(journal.revision).not.toBe(beforeClear);
  expect(journal.generation).not.toBe(generation);
});

it.each(["public mode", "hardlink", "symlink parent"] as const)(
  "does not load the protected journal with unsafe %s",
  async (unsafe) => {
    const root = await realpath(tmpdir());
    const home = await mkdtemp(path.join(root, "desktop-diagnostics-test-"));
    const file = path.join(home, "diagnostics.json");
    const alias = home + "-symlink";
    const a = fixture("a");
    const crypto = {
      seal: (plain: string) =>
        Buffer.from("test-cipher:" + plain).toString("base64"),
      open: (sealed: string) =>
        Buffer.from(sealed, "base64").toString().slice("test-cipher:".length),
    };
    try {
      const original = new DesktopDiagnosticsJournal({
        persistence: createDesktopDiagnosticsFilePersistence(file, crypto),
      });
      original.finish(original.begin(input(a.project)), failed);
      await original.flush();
      expect(original.storageStatus).toBe("persistent");

      let candidate = file;
      if (unsafe === "public mode") await chmod(file, 0o644);
      if (unsafe === "hardlink")
        await link(file, path.join(home, "alias.json"));
      if (unsafe === "symlink parent") {
        await symlink(home, alias);
        candidate = path.join(alias, "diagnostics.json");
      }

      const reopened = new DesktopDiagnosticsJournal({
        persistence: createDesktopDiagnosticsFilePersistence(candidate, crypto),
      });
      await reopened.ready();
      expect(reopened.storageStatus).toBe("session-only");
      expect(recent(reopened, a.project)).toEqual([]);
      await reopened.clear();
      expect(await readdir(home)).toContain("diagnostics.json");
    } finally {
      await rm(alias, { force: true });
      await rm(home, { recursive: true, force: true });
    }
  },
);


it("retains closed preparation evidence after reopening without crossing its workspace owner", async () => {
  const { project, topic } = fixture("a");
  const disk = memoryDisk();
  const first = new DesktopDiagnosticsJournal({ persistence: disk.persistence });
  await first.ready();
  const saved = { check:"composition", result:"exited", exitCode:17, reportedReason:"invalid_yaml" } as const;
  const start = { owner:topic, operationKey:"run.pipeline.prepare", origin:"background" } as const;
  const fact = { phase:"prepare", outcome:"failed", errorCode:"command-failed" } as const;
  const ref = first.finish(first.begin(start), { ...fact, pipelinePreparation:saved });
  expect(ref?.errorRef).toBeTruthy();
  await first.flush();
  const next = new DesktopDiagnosticsJournal({ persistence: disk.persistence });
  await next.ready();
  expect(next.read(project,{view:"focused"},ref?.errorRef)).toEqual({ status:"focus-unavailable" });
  expect(next.read(topic,{view:"focused"},ref?.errorRef)).toMatchObject({
    status:"ok",entries:[{kind:"error",operationKey:"run.pipeline.prepare",pipelinePreparation:saved}],
  });
});

it("rejects arbitrary, inconsistent and misattributed preparation detail", () => {
  const { project } = fixture("a");
  const journal = new DesktopDiagnosticsJournal();
  const start = { owner:project, operationKey:"run.pipeline.prepare", origin:"background" } as const;
  const fact = { phase:"prepare", outcome:"failed", errorCode:"command-failed" } as const;
  const evidence = { check:"catalog", result:"exited", exitCode:1 } as const;
  for (const invalid of [
    { ...evidence, stderr:"SECRET" },
    { ...evidence, exitCode:256 },
    { ...evidence, reportedReason:"SECRET" },
    { ...evidence, result:"spawn-failed" },
  ]) expect(journal.finish(journal.begin(start), { ...fact, pipelinePreparation:invalid } as any)).toBeUndefined();
  expect(journal.finish(journal.begin({...start,operationKey:"git.commit"}),
    { ...fact, pipelinePreparation:evidence })).toBeUndefined();
  expect(journal.finish(journal.begin(start),{ ...fact, phase:"execute", pipelinePreparation:evidence }))
    .toBeUndefined();
  expect(recent(journal,project)).toEqual([]);
});
