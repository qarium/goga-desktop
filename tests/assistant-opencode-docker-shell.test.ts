import { PassThrough } from "node:stream";
import { expect, test, vi } from "vitest";
import { createOpenCodeDockerShell } from "../src/host/assistant/opencode-docker-shell";
const fake = vi.hoisted(() => ({
  cleanup: vi.fn(async () => {}),
  allow: vi.fn(),
  spawn: vi.fn(),
  open: vi.fn(),
  carrier: vi.fn(),
  close: vi.fn(),
  activate: vi.fn(),
  mkdtemp: vi.fn(async () => "/private/tmp/synthetic-shell"),
  mkdir: vi.fn(async () => {}),
  rm: vi.fn(async () => {}),
}));
vi.mock("node:fs/promises", () => ({
  mkdtemp: fake.mkdtemp,
  mkdir: fake.mkdir,
  rm: fake.rm,
}));
vi.mock("../src/host/assistant/opencode-shell-carrier", () => ({
  startOpenCodeGuestShellCarrier: fake.carrier,
}));
vi.mock("../src/host/assistant/opencode-shell", () => ({
  openCodeShellRelay: fake.open,
  spawnReadOnlyOpenCodeShell: fake.spawn,
}));

const revision = "a".repeat(64),
  different = "b".repeat(64),
  command = "source ./verify.sh";
const request = (rawInput: unknown = { command, workdir: "/lab/project" }) => ({
  sessionId: "ses_fixtureSession",
  toolCall: {
    kind: "execute" as const,
    toolCallId: "tool-a",
    title: "this is not executable",
    rawInput,
  },
  options: [],
});
function fixture(initial = true) {
  vi.clearAllMocks();
  fake.open.mockResolvedValue({
    path: "/private/tmp/synthetic-shell/socket",
    allow: fake.allow,
    close: fake.cleanup,
  });
  fake.carrier.mockReturnValue({
    ready: Promise.resolve(),
    done: new Promise(() => {}),
    activate: fake.activate,
    close: fake.close,
  });
  const owner = vi.fn(async () => {});
  const guest = { id: "c".repeat(64), assertReady: vi.fn(async () => {}) };
  const gate = {
    pinHostRevision: vi.fn(async () => ({
      revision,
      workspace: { path: "/private/tmp/fixture", dev: 1n, ino: 2n },
      release: vi.fn(),
    })),
    revisionParity: vi.fn(async () => ({
      hostRevision: revision,
      guestRevision: initial ? revision : different,
    })),
  };
  const process = {
    stdout: new PassThrough(),
    stdin: new PassThrough(),
    kill: vi.fn(() => true),
  };
  const worker = { startShell: vi.fn(async () => process) };
  const parent = new AbortController();
  const create = () =>
    createOpenCodeDockerShell(gate, guest, worker, owner, parent.signal);
  return { create, owner, guest, gate, process, worker, parent };
}

test("no qualification on revision mismatch or injected native arguments", async () => {
  const bad = fixture(false);
  expect(await bad.create()).toBeUndefined();
  expect(bad.worker.startShell).not.toHaveBeenCalled();
  const f = fixture();
  const shell = (await f.create())!;
  expect(shell.nonce).toMatch(/^[a-f0-9]{64}$/);
  for (const input of [
    { command },
    { command, workdir: "/elsewhere" },
    { command, workdir: "/lab/project", background: true },
    { command: "bad\0", workdir: "/lab/project" },
    [],
  ])
    expect(await shell.qualify(request(input))).toBeUndefined();
  expect(fake.open).not.toHaveBeenCalled();
});
test("arms the exact approved request only once and revokes on cancellation", async () => {
  const f = fixture();
  const shell = (await f.create())!;
  const qualified = await shell.qualify(request());
  expect(qualified).toMatchObject({ label: "shell", detail: command, bashPreview: "command" });
  const approval = new AbortController();
  const action = await qualified?.prepare(approval.signal);
  expect(fake.activate).not.toHaveBeenCalled();
  expect(action).toBeTruthy();
  if (action) action.activate();
  expect(fake.activate).toHaveBeenCalledOnce();
  approval.abort();
  await vi.waitFor(() => expect(fake.cleanup).toHaveBeenCalledOnce());
  expect(fake.close).toHaveBeenCalledOnce();
  expect(
    (await f.gate.pinHostRevision.mock.results[0].value).release,
  ).toHaveBeenCalledOnce();
  await shell.close();
  expect(fake.rm).toHaveBeenCalledOnce();
});
test("rechecks snapshot parity at preparation and immediately at host execution", async () => {
  const f = fixture();
  const shell = (await f.create())!;
  const qualified = await shell.qualify(request());
  f.gate.revisionParity.mockResolvedValueOnce({
    hostRevision: revision,
    guestRevision: different,
  });
  expect(await qualified?.prepare(new AbortController().signal)).toBe(false);
  expect(fake.open).not.toHaveBeenCalled();

  const current = await shell.qualify(request());
  const action = await current?.prepare(new AbortController().signal);
  expect(action).toBeTruthy();
  if (action) action.activate();
  const options = fake.open.mock.calls[0][0];
  f.gate.revisionParity.mockResolvedValueOnce({
    hostRevision: different,
    guestRevision: different,
  });
  await expect(
    options.launch(command, new AbortController().signal),
  ).rejects.toThrow();
  expect(() =>
    options.launch("not approved", new AbortController().signal),
  ).toThrow();
  expect(fake.spawn).not.toHaveBeenCalled();
  await shell.close();
});

test("stock Bash inspection works without a selected file and has one trusted native-ID receipt", async () => {
  const f = fixture();
  const expected = ".goga/pipelines/demo.yml";
  const receipt = JSON.stringify({
    operation: "pipeline_info",
    path: expected,
    exitCode: 0,
    stageCount: 1,
    stageIds: ["verify"],
  });
  const run = vi.fn(async () => ({
    receipt,
    shell: {
      kind: "completed" as const,
      stdout: Buffer.from(receipt),
      stderr: Buffer.alloc(0),
      exitCode: 0,
    },
  }));
  const info = {
    qualify: vi.fn(async () => ({ run, identity: "fixture", assertCurrent: vi.fn(async () => {}) })),
  };
  const shell = (await createOpenCodeDockerShell(
    undefined,
    f.guest,
    f.worker,
    f.owner,
    f.parent.signal,
    info,
  ))!;
  expect(await shell.qualify(request())).toBeUndefined();
  const exact = "goga pipeline demo --info";
  const ask = await shell.qualify(
    request({ command: exact, workdir: "/lab/project" }),
  );
  expect(info.qualify).toHaveBeenCalledWith(expected, f.parent.signal);
  expect(ask?.detail).toContain(exact);
  expect(ask?.detail).toContain("Docker");
  expect(ask?.bashPreview).toBe("pipeline-info");
  expect(f.worker.startShell).not.toHaveBeenCalled();
  const action = await ask!.prepare(new AbortController().signal);
  if (!action) throw Error("Expected approved pipeline tool");
  const { launch } = fake.open.mock.calls[0][0];
  expect(() => launch(exact, new AbortController().signal)).toThrow();
  expect(run).not.toHaveBeenCalled();
  action.activate();
  await expect(
    launch(exact, new AbortController().signal),
  ).resolves.toMatchObject({ exitCode: 0 });
  expect(() => launch(exact, new AbortController().signal)).toThrow();
  expect(fake.spawn).not.toHaveBeenCalled();
  expect(shell.takePipelineInfoReceipt("other-tool-id")).toBeUndefined();
  expect(shell.takePipelineInfoReceipt("tool-a")).toBe(receipt);
  expect(shell.takePipelineInfoReceipt("tool-a")).toBeUndefined();
  expect(run).toHaveBeenCalledOnce();
  await shell.close();
});

test("matching selected pipeline needs parity; another saved pipeline stays in broker-only path", async () => {
  const f = fixture(false);
  const run = vi.fn();
  const info = {
    qualify: vi.fn(async () => ({ run, identity: "fixture", assertCurrent: vi.fn(async () => {}) })),
  };
  const shell = (await createOpenCodeDockerShell(
    {
      ...f.gate,
      relative: ".goga/pipelines/demo.yml",
    },
    f.guest,
    f.worker,
    f.owner,
    f.parent.signal,
    info,
  ))!;
  expect(
    await shell.qualify(
      request({
        command: "goga pipeline demo --info",
        workdir: "/lab/project",
      }),
    ),
  ).toBeUndefined();
  expect(info.qualify).not.toHaveBeenCalled();
  expect(
    await shell.qualify(
      request({
        command: "goga pipeline other --info",
        workdir: "/lab/project",
      }),
    ),
  ).toBeDefined();
  expect(info.qualify).toHaveBeenCalledWith(
    ".goga/pipelines/other.yml",
    f.parent.signal,
  );
  await shell.close();
});

test("a dropped native carrier aborts its inspection and records no result", async () => {
  const f = fixture();
  const carrier = new AbortController();
  const run = vi.fn(
    (active: AbortSignal) =>
      new Promise<never>((_, reject) => {
        active.addEventListener("abort", () => reject(active.reason), {
          once: true,
        });
      }),
  );
  const info = {
    qualify: vi.fn(async () => ({ run, identity: "fixture", assertCurrent: vi.fn(async () => {}) })),
  };
  const shell = (await createOpenCodeDockerShell(
    undefined,
    f.guest,
    f.worker,
    f.owner,
    f.parent.signal,
    info,
  ))!;
  const exact = "goga pipeline demo --info";
  const ask = await shell.qualify(
    request({ command: exact, workdir: "/lab/project" }),
  );
  const action = await ask!.prepare(new AbortController().signal);
  if (!action) throw Error("Expected approved pipeline tool");
  action.activate();
  const { launch } = fake.open.mock.calls[0][0];
  const running = launch(exact, carrier.signal);
  const failed = expect(running).rejects.toThrow();
  await vi.waitFor(() => expect(run).toHaveBeenCalledOnce());
  carrier.abort();
  await failed;
  expect(shell.takePipelineInfoReceipt("tool-a")).toBeUndefined();
  await shell.close();
});
