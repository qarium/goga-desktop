import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { isAssistantWorkspacePath } from "./workspace-reader";
import { assertLegacyOpenCodeProjectionText } from "./opencode-legacy-projection-admission";

export const openCodeProjectionGuest = Object.freeze({
  resource: "opencode-projection.py",
  path: "/lab/control/projection.py",
  maxBytes: 48 * 1024,
});
type Guest = { id: string; assertReady(): Promise<void> };
type Engine = { execProcess(args: readonly string[]): Promise<ChildProcessWithoutNullStreams> };
const declined = () => Error("OpenCode selected file projection unavailable");

/** Exports at most one explicitly selected file into a mountless guest. No
 * path other than the host-selected relative path can be read back. */
export function openCodeProjectProjection(engine: Engine, guest: Guest, relative: string) {
  if (!/^[0-9a-f]{64}$/.test(guest.id) || !isAssistantWorkspacePath(relative))
    throw declined();
  const max = openCodeProjectionGuest.maxBytes;
  let state: "empty" | "seeding" | "ready" = "empty";
  async function transfer(mode: "seed" | "read", input: Buffer | undefined, signal: AbortSignal) {
    signal.throwIfAborted();
    await guest.assertReady();
    signal.throwIfAborted();
    const child = await engine.execProcess([
      "exec", "-i", guest.id, "/usr/local/bin/python3", "-I",
      openCodeProjectionGuest.path, mode, relative,
    ]);
    const output = await new Promise<Buffer>((resolve, reject) => {
      let done = false;
      let size = 0;
      const chunks: Buffer[] = [];
      const timer = setTimeout(() => stop(false), 12_000).unref();
      const cancel = () => stop(false);
      function stop(success: boolean) {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        if (success) resolve(Buffer.concat(chunks, size));
        else {
          child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
          child.kill("SIGTERM");
          reject(declined());
        }
      }
      child.on("error", cancel);
      child.stdin.on("error", cancel);
      child.stderr.on("error", cancel);
      child.stdout.on("error", cancel);
      child.stderr.resume();
      child.stdout.on("data", (chunk) => {
        if (done) return;
        if (!Buffer.isBuffer(chunk) || size + chunk.length > (mode === "read" ? max : 0)) {
          stop(false);
          return;
        }
        size += chunk.length;
        chunks.push(chunk);
      });
      child.once("close", (status) => stop(status === 0));
      signal.addEventListener("abort", cancel, { once: true });
      if (signal.aborted) cancel(); else child.stdin.end(input);
    });
    await guest.assertReady();
    signal.throwIfAborted();
    return output;
  }
  return {
    async seed(text: string, signal: AbortSignal) {
      if (state !== "empty" || typeof text !== "string" || Buffer.byteLength(text) > max || text.includes("\0"))
        throw declined();
      assertLegacyOpenCodeProjectionText(relative, text);
      state = "seeding"; // If abandoned, only closing the entire guest is safe.
      await transfer("seed", Buffer.from(text), signal);
      state = "ready";
    },
    async read(signal: AbortSignal) {
      if (state !== "ready") throw declined();
      const bytes = await transfer("read", undefined, signal);
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if (text.includes("\0")) throw declined();
      assertLegacyOpenCodeProjectionText(relative, text);
      return text;
    },
  };
}
