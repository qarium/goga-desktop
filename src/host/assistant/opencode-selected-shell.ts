import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import type { OpenCodeScopedShell } from "./opencode-runtime";
import { isAssistantWorkspacePath } from "./workspace-reader";
import { assertLegacyOpenCodeProjectionText } from "./opencode-legacy-projection-admission";

/** Both workers see the same explicitly selected saved file. Bash does not
 * receive a writable clone or any live access to the real topic. */
export function createSelectedOpenCodeShell(relative: string, bytes: {
  saved(signal: AbortSignal): Promise<string>;
  guest(signal: AbortSignal): Promise<string>;
}): OpenCodeScopedShell {
  if (!isAssistantWorkspacePath(relative)) throw Error("OpenCode selected shell source unavailable");
  function digest(text: string) {
    if (typeof text !== "string" || Buffer.byteLength(text) > 48 * 1024) throw Error("OpenCode file too large");
    assertLegacyOpenCodeProjectionText(relative, text);
    return createHash("sha256").update(relative).update("\0").update(text).digest("hex");
  }
  return {
    relative,
    async revisionParity(_, signal) {
      signal.throwIfAborted();
      const [saved, guest] = await Promise.all([bytes.saved(signal), bytes.guest(signal)]);
      signal.throwIfAborted();
      return { hostRevision: digest(saved), guestRevision: digest(guest) };
    },
    async pinHostRevision(revision, signal) {
      signal.throwIfAborted();
      const saved = await bytes.saved(signal);
      if (digest(saved) !== revision) return;
      const root = await mkdtemp("/private/tmp/goga-oc-pinned-input-");
      const release = () => rm(root, { recursive: true, force: true });
      try {
        const selected = path.join(root, relative);
        await mkdir(path.dirname(selected), { recursive: true, mode: 0o700 });
        await writeFile(selected, saved, { flag: "wx", mode: 0o400 });
        const stat = await lstat(root, { bigint: true });
        signal.throwIfAborted();
        return Object.freeze({ revision, workspace: Object.freeze({ path: root, ino: stat.ino, dev: stat.dev }), release });
      } catch (error) {
        await release();
        throw error;
      }
    },
  };
}
