import { it, expect, vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { NavigationBindings } from "../src/host/navigation/bindings";
import type { NavigationLaunch } from "../src/host/navigation/session";

it("does not index the whole Kotlin root on activation; rebinds by the current Gradle visibility key, not the file name", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "kotlin-binding-"));
  const trace: string[] = [];
  const controller = {
    activate: vi.fn(
      async (id: string, resolve: () => Promise<NavigationLaunch>) => {
        // The real controller owns process retirement and serializes this new id.
        await resolve();
        trace.push("activate:" + id);
      },
    ),
    release: vi.fn(async (id: string) => {
      trace.push("release:" + id);
    }),
    dispose: vi.fn(async () => {}),
    definition: vi.fn(async (id: string) => {
      trace.push("query:" + id);
      return { kind: "missing" as const, reason: "no-definition" };
    }),
  };
  const binding = new NavigationBindings(controller),
    map = new Map<string, string>([
      ["app/X.kt", "application"],
      ["app/Y.kt", "application"],
      ["lib/X.kt", "library"],
    ]);
  const launch = vi.fn(async () => {
    throw Error("unscoped launch prohibited");
  });
  const modelLaunch = vi.fn(async () => ({
    root,
    language: "kotlin" as const,
    command: "/test/server",
    args: [],
    env: {},
    documentVisible: () => true,
  }));
  const scope = (file: string) =>
    Promise.resolve({ key: map.get(file)!, launch: modelLaunch });
  const resolveKotlinFile = vi.fn(scope);
  const releaseKotlin = vi.fn(async () => {});
  const probe = async () => ({
    root,
    read: async () => "kotlin",
    settingsVersion: "1",
    launch,
    resolveKotlinFile,
    releaseKotlin,
  });
  const query = (file: string) =>
    binding.definition("owner", "lease", probe, [], file, {
      line: 0,
      character: 1,
    });
  try {
    expect(await binding.start("owner", "lease", probe)).toMatchObject({
      kind: "ready",
      language: "kotlin",
    });
    expect(controller.activate).not.toHaveBeenCalled();
    expect(launch).not.toHaveBeenCalled();
    await query("app/X.kt");
    await query("app/Y.kt");
    await query("lib/X.kt");
    map.set("lib/X.kt", "library-after-dependency-edit");
    await query("lib/X.kt");
    expect(trace.filter((s) => s.startsWith("activate:"))).toHaveLength(3);
    const ids = controller.definition.mock.calls.map(([id]) => id);
    expect(ids[0]).toBe(ids[1]);
    expect(new Set(ids)).toHaveLength(3);
    let resolveLate!: (m: Awaited<ReturnType<typeof scope>>) => void;
    resolveKotlinFile.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveLate = r;
        }),
    );
    const old = query("app/Y.kt");
    await vi.waitFor(() => expect(resolveLate).toBeTypeOf("function"));
    const fresh = query("lib/X.kt");
    expect(await fresh).toMatchObject({ kind: "missing" });
    expect(await old).toMatchObject({ kind: "stale" });
    resolveLate(await scope("app/Y.kt"));
    expect(controller.activate).toHaveBeenCalledTimes(3);
    expect(releaseKotlin).not.toHaveBeenCalled();
    let resolveDetached!: (m: Awaited<ReturnType<typeof scope>>) => void;
    resolveKotlinFile.mockImplementationOnce(
      () =>
        new Promise((r) => {
          resolveDetached = r;
        }),
    );
    const abandoned = query("app/Y.kt");
    await vi.waitFor(() => expect(resolveDetached).toBeTypeOf("function"));
    const retiring = binding.stop("lease");
    expect(await abandoned).toMatchObject({ kind: "stale" });
    expect(releaseKotlin).not.toHaveBeenCalled();
    resolveDetached(await scope("app/Y.kt"));
    await retiring;
    expect(releaseKotlin).toHaveBeenCalledTimes(1);
  } finally {
    await binding.dispose();
    await rm(root, { recursive: true, force: true });
  }
});
