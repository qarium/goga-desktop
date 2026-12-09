import path from "node:path";
import os from "node:os";
import {
  mkdir,
  chmod,
  mkdtemp,
  symlink,
  rm,
  writeFile,
  readFile,
  readdir,
  realpath,
  truncate,
} from "node:fs/promises";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import pinned from "../resources/assistant/distributions/private-claude.json";
import standalone from "../resources/assistant/distributions/private-claude-standalone.json";
import {
  hasStandalonePrivateClaude,
  importPrivateClaude,
  verifiedPrivateClaudeRuntime,
} from "../src/host/assistant/private-claude";
let tmp = "",
  source = "",
  dest = "";
beforeEach(async () => {
  tmp = await mkdtemp(
    path.join(await realpath(os.tmpdir()), "desk-private-import-"),
  );
  source = path.join(tmp, "selected");
  dest = path.join(tmp, "private");
  await mkdir(source);
  await mkdir(dest, { mode: 0o700 });
});
afterEach(async () => {
  vi.restoreAllMocks();
  await rm(tmp, { recursive: true, force: true });
});
it("rejects unknown scripts before making or updating a runtime slot", async () => {
  await Promise.all(
    ["adapter.mjs", "claude", "postinstall.js"].map((n) =>
      writeFile(path.join(source, n), "do not execute"),
    ),
  );
  await expect(importPrivateClaude(source, dest)).rejects.toThrow();
  expect(await readdir(dest)).toEqual([]);
});
it("rejects symlinks, including an alias for the chosen directory", async () => {
  const outside = path.join(tmp, "untouched");
  await writeFile(outside, "unchanged");
  await symlink(outside, path.join(source, "adapter.mjs"));
  await writeFile(path.join(source, "claude"), "never opened");
  await expect(importPrivateClaude(source, dest)).rejects.toThrow();
  const alias = path.join(tmp, "alias");
  await symlink(source, alias);
  await expect(importPrivateClaude(alias, dest)).rejects.toThrow();
  expect(await readdir(dest)).toEqual([]);
  expect(await readFile(outside, "utf8")).toBe("unchanged");
});
it("rejects same-size tampering without replacing an older installation", async () => {
  const old = path.join(dest, pinned.id);
  await mkdir(old);
  await writeFile(path.join(old, "previous"), "existing");
  await writeFile(path.join(source, "claude"), "unused");
  const adapter = path.join(source, "adapter.mjs");
  await writeFile(adapter, "fake");
  await truncate(adapter, pinned.files[0].bytes);
  await expect(importPrivateClaude(source, dest)).rejects.toThrow();
  expect(await readdir(dest)).toEqual([pinned.id]);
  expect(await readFile(path.join(old, "previous"), "utf8")).toBe("existing");
  await expect(verifiedPrivateClaudeRuntime(dest)).rejects.toThrow();
});


it.skipIf(process.platform !== "darwin" || process.arch !== "arm64")(
  "detects the private standalone slot by metadata, not binary contents or the legacy slot",
  async () => {
    await mkdir(path.join(dest, pinned.id), {mode:0o700});
    await expect(hasStandalonePrivateClaude(dest)).resolves.toBe(false);
    const slot = path.join(dest, standalone.id);
    await mkdir(slot, {mode:0o700});
    for (const {name, bytes} of standalone.files) {
      const file = path.join(slot, name);
      await writeFile(file, "not a valid Claude binary", {mode:0o600});
      await truncate(file, bytes);
      await chmod(file, 0o500);
    }
    await expect(hasStandalonePrivateClaude(dest)).resolves.toBe(true);
    await chmod(slot, 0o755);
    await expect(hasStandalonePrivateClaude(dest)).resolves.toBe(false);
    await chmod(slot, 0o700);
    const alias = path.join(tmp, "aliased-private-root");
    await symlink(dest, alias);
    await expect(hasStandalonePrivateClaude(alias)).resolves.toBe(false);
    const entry = path.join(slot, standalone.files[0].name);
    await rm(entry);
    await symlink(path.join(slot, "claude"), entry);
    await expect(hasStandalonePrivateClaude(dest)).resolves.toBe(false);
  },
);
