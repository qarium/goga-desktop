import { expect, it, vi } from "vitest";
import { registerIPC } from "../src/main/ipc";
import { PipelineLaunchDiagnosticError } from "../src/host/service";
it("all build IPC endpoints require trusted shell and reject hostile strict requests", async () => {
  const handlers = new Map<string, Function>();
  const service = {
    buildContext: vi.fn(),
    listBuildFiles: vi.fn(),
    readBuildPlan: vi.fn(),
    launchBuild: vi.fn(),
    repeatBuild: vi.fn(),
  };
  registerIPC(
    { handle: (k: string, v: Function) => handlers.set(k, v) } as any,
    {
      service,
      window: { webContents: { id: 1 } },
      shellURL: "file:///app/index.html",
    } as any,
  );
  const event = {
    sender: { id: 1 },
    senderFrame: { url: "file:///app/index.html", parent: null },
  };
  for (const channel of [
    "build-context",
    "list-build-files",
    "read-build-plan",
    "launch-build",
    "repeat-build",
  ]) {
    expect(handlers.has("goga:" + channel)).toBe(true);
    for (const hostile of [
      { ...event, sender: { id: 2 } },
      { ...event, senderFrame: { ...event.senderFrame, parent: {} } },
      { ...event, senderFrame: { url: "http://localhost:1234", parent: null } },
    ])
      expect(() => handlers.get("goga:" + channel)!(hostile)).toThrow(/IPC/);
  }
  const request = {
    projectId: "p",
    expectedBranch: "main",
    contextRevision: "a".repeat(64),
    planPath: "plan.md",
    planVersion: "b".repeat(64),
    options: {},
    confirmClean: false,
  };
  await handlers.get("goga:launch-build")!(event, request);
  expect(service.launchBuild).toHaveBeenCalledWith(request);
  const ref = "5dcc041f-9c1a-4aad-83ce-26051d12fc1d";
  service.launchBuild.mockRejectedValueOnce(new PipelineLaunchDiagnosticError(
    "Build could not start",
    {
      owner: { kind: "project", projectIdentity: "a".repeat(64), workspaceIdentity: "b".repeat(64) },
      errorRef: ref,
      attemptId: "477c5f53-74b9-431e-ae49-3961645ecad1",
      operationKey: "run.build.launch", promptPresetId: "run.build.launch", phase: "spawn",
    },
    "p",
  ));
  await expect(handlers.get("goga:launch-build")!(event, request)).resolves.toEqual({
    diagnosticFailure: { message: "Build could not start", ref },
  });
  for (const bad of [
    { ...request, dryRun: true },
    { ...request, options: { dryRun: true } },
    {
      ...request,
      options: { env: [{ key: "A", value: "secret", unexpected: true }] },
    },
    { ...request, confirmClean: "yes" },
    { ...request, planVersion: "oops" },
  ])
    expect(() => handlers.get("goga:launch-build")!(event, bad)).toThrow();
  expect(() =>
    handlers.get("goga:repeat-build")!(event, "r", "true"),
  ).toThrow();
  await handlers.get("goga:build-context")!(event, "p", {
    workflow: "build",
    profile: "",
  });
  expect(service.buildContext).toHaveBeenCalledWith("p", {
    workflow: "build",
    profile: "",
  });
  expect(() =>
    handlers.get("goga:build-context")!(event, "p", { env: [], unknown: true }),
  ).toThrow();
  for (const channel of ["list-build-files", "read-build-plan"])
    expect(() =>
      handlers.get("goga:" + channel)!(event, "p", "bad\0path"),
    ).toThrow();
  const error = (() => {
    try {
      handlers.get("goga:launch-build")!(event, {
        ...request,
        options: { proxy: "SECRET-not-url" },
      });
    } catch (e) {
      return String(e);
    }
  })();
  expect(error).not.toContain("SECRET");
});
