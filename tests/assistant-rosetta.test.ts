import { beforeEach, expect, it, vi } from "vitest";
const fake = vi.hoisted(() => ({
  lstat: vi.fn(),
  realpath: vi.fn(),
  execFile: vi.fn(),
}));
vi.mock("node:fs/promises", () => ({
  lstat: fake.lstat,
  realpath: fake.realpath,
}));
vi.mock("node:child_process", () => ({ execFile: fake.execFile }));
import {
  rosettaLibrary,
  TranslationUnavailable,
  verifyRosettaRuntime,
} from "../src/host/assistant/rosetta";

const stat = {
  dev: 10n,
  ino: 12n,
  uid: 0n,
  mode: 0o100755n,
  ctimeNs: 123n,
  isFile: () => true,
};
beforeEach(() => {
  vi.resetAllMocks();
  fake.realpath.mockResolvedValue(rosettaLibrary);
  fake.lstat.mockResolvedValue(stat);
  fake.execFile.mockImplementation((_command, _args, _options, callback) =>
    callback(null, "", ""),
  );
});
it("checks only the canonical, root-owned file against an Apple signing requirement", async () => {
  await verifyRosettaRuntime();
  expect(fake.execFile).toHaveBeenCalledWith(
    "/usr/bin/codesign",
    ["--verify", "--strict", "-R", "=anchor apple", rosettaLibrary],
    expect.objectContaining({
      cwd: "/",
      env: { PATH: "/usr/bin:/bin", LANG: "C" },
    }),
    expect.any(Function),
  );
});
it.each(["symlink", "nonroot", "writable", "signature", "replaced"])(
  "refuses an unsafe translation dependency: %s",
  async (reason) => {
    if (reason === "symlink")
      fake.realpath.mockResolvedValue("/another/library");
    if (reason === "nonroot")
      fake.lstat.mockResolvedValue({ ...stat, uid: 501n });
    if (reason === "writable")
      fake.lstat.mockResolvedValue({ ...stat, mode: 0o100775n });
    if (reason === "signature")
      fake.execFile.mockImplementation((_command, _args, _options, cb) =>
        cb(Error("unsigned")),
      );
    if (reason === "replaced")
      fake.lstat
        .mockResolvedValueOnce(stat)
        .mockResolvedValueOnce({ ...stat, ino: 99n });
    await expect(verifyRosettaRuntime()).rejects.toBeInstanceOf(
      TranslationUnavailable,
    );
  },
);
