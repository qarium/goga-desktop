// Only Electron's trusted main process reports translation; no renderer-supplied paths.
import { execFile } from "node:child_process";
import { lstat, realpath } from "node:fs/promises";
import { promisify } from "node:util";
import { t } from "../../shared/i18n";

const exec = promisify(execFile);
export const rosettaLibrary =
  "/Library/Apple/usr/libexec/oah/libRosettaRuntime";
export class TranslationUnavailable extends Error {
  constructor(reason: "runtime" | "adapter") {
    super(
      t(
        reason === "runtime"
          ? "assistantHost.rosettaUnavailable"
          : "assistantHost.nativeBuildRequired",
      ),
    );
  }
}

/** A translated child may map this one root-owned Apple binary, never its parent tree. */
export async function verifyRosettaRuntime() {
  try {
    if ((await realpath(rosettaLibrary)) !== rosettaLibrary) throw new Error();
    const before = await lstat(rosettaLibrary, { bigint: true });
    if (!before.isFile() || before.uid !== 0n || (before.mode & 0o022n) !== 0n)
      throw new Error();
    await exec(
      "/usr/bin/codesign",
      ["--verify", "--strict", "-R", "=anchor apple", rosettaLibrary],
      {
        cwd: "/",
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
        timeout: 3000,
        maxBuffer: 16384,
      },
    );
    const after = await lstat(rosettaLibrary, { bigint: true });
    if (
      before.dev !== after.dev ||
      before.ino !== after.ino ||
      before.ctimeNs !== after.ctimeNs
    )
      throw new Error();
  } catch {
    throw new TranslationUnavailable("runtime");
  }
}
