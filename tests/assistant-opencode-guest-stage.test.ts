import {
  lstat,
  mkdir,
  mkdtemp,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { expect, test, vi } from "vitest";
import { stageOpenCodeGuest } from "../src/host/assistant/opencode-guest-stage";
import { openCodeGuestPin, resolvePackagedOpenCodeGuestAssets } from "../src/host/assistant/opencode-bundle-assets";

test("rejects a mismatched or symlinked vendor asset before delivering any data to the worker", async () => {
  const root = await realpath(
    await mkdtemp(path.join("/private/tmp", "goga-stage-test-")),
  );
  const resources = path.join(root, "resources");
  const engine = { execProcess: vi.fn() };
  const guest = {
    id: "a".repeat(64),
    assertReady: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
  try {
    await mkdir(resources);
    const archive = path.join(resources, "opencode-linux-arm64.tar.gz");
    await writeFile(archive, "not the pinned archive");
    await expect(
      stageOpenCodeGuest(
        { engine, guest, resources },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    await rm(archive);
    await writeFile(path.join(root, "fixture-archive"), "wrong");
    await symlink(path.join(root, "fixture-archive"), archive);
    await expect(
      stageOpenCodeGuest(
        { engine, guest, resources },
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(engine.execProcess).not.toHaveBeenCalled();
    expect((await lstat(path.join(root, "fixture-archive"))).size).toBe(5);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("selects assets only from a complete packaged Electron resource tree", async () => {
  const root = await realpath(await mkdtemp(path.join("/private/tmp", "goga-assets-test-")));
  const resources = path.join(root, "Synthetic.app", "Contents", "Resources");
  const folder = path.join(resources, "assistant-runtimes", "opencode-guest");
  try {
    await mkdir(folder, { recursive: true });
    await expect(resolvePackagedOpenCodeGuestAssets(true, resources)).resolves.toBeUndefined();
    const archive = path.join(folder, openCodeGuestPin.archive.name);
    for (const name of ["LICENSE", ...Object.keys(openCodeGuestPin.helpers)])
      await writeFile(path.join(folder, name), "synthetic test-only resource");
    await writeFile(archive, "synthetic test-only archive");
    await expect(resolvePackagedOpenCodeGuestAssets(false, resources)).resolves.toBeUndefined();
    await expect(resolvePackagedOpenCodeGuestAssets(true, root)).resolves.toBeUndefined();
    await expect(resolvePackagedOpenCodeGuestAssets(true, resources)).resolves.toBe(folder);
    await rm(archive);
    await symlink(path.join(folder, "LICENSE"), archive);
    await expect(resolvePackagedOpenCodeGuestAssets(true, resources)).resolves.toBeUndefined();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
