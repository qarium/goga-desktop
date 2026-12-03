import { expect, it, vi } from "vitest";
const io = vi.hoisted(() => ({
  access: vi.fn(async () => {}),
  mkdtemp: vi.fn(async (s: string) => s + io.mkdtemp.mock.calls.length),
  rm: vi.fn(async () => {}),
}));
vi.mock("node:fs/promises", async (importOriginal) => ({
  ...(await importOriginal<typeof import("node:fs/promises")>()),
  ...io,
}));
import { KotlinVisits } from "../src/host/navigation/kotlin-visits";
function gate<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}
// Only mocked, already-resolved promises lie between the public API and the
// model. Advancing to the next event loop turn deterministically drains them.
const turn = () => new Promise<void>((r) => setImmediate(r));
const answer = {
  key: "main",
  javaHome: "/jdk",
  sandboxProfile: "deny",
  environment: {},
  documentVisible: () => true,
};
it("does not launch a second cold Gradle before the aborted JVM tree has actually exited", async () => {
  const entered = gate(),
    stopped = gate();
  let active = 0,
    peak = 0;
  const files: string[] = [];
  const visits = new KotlinVisits(
    "/assets",
    async ({ relativeSource, signal }) => {
      ++active;
      peak = Math.max(peak, active);
      files.push(relativeSource);
      try {
        if (relativeSource === "A.kt") {
          entered.resolve();
          await stopped.promise;
          signal?.throwIfAborted();
        }
        return answer;
      } finally {
        --active;
      }
    },
  );
  const ctrl = new AbortController();
  const first = visits
    .resolve("owner", "/repo", "A.kt", {}, ctrl.signal)
    .catch((e) => e);
  await entered.promise;
  ctrl.abort();
  const skip = new AbortController();
  const obsolete = visits
    .resolve("owner", "/repo", "B.kt", {}, skip.signal)
    .catch((e) => e);
  const last = visits.resolve("owner", "/repo", "C.kt", {});
  await turn();
  skip.abort();
  stopped.resolve();
  await Promise.all([first, obsolete, last]);
  await visits.release("owner");
  expect(peak).toBe(1);
  expect(files).toEqual(["A.kt", "C.kt"]);
});
it("only removes a retired owner's directory after its resolver exits, and fences a new owner too", async () => {
  io.rm.mockClear();
  const entered = gate(),
    stopped = gate();
  let current = 0;
  const observed: string[] = [];
  const visits = new KotlinVisits(
    "/assets",
    async ({ relativeSource, cache, signal }) => {
      if (relativeSource === "A.kt") {
        current++;
        entered.resolve();
        await stopped.promise;
        current--;
        signal?.throwIfAborted();
      } else if (current) observed.push("overlap");
      else observed.push(cache);
      return answer;
    },
  );
  const first = visits.resolve("old", "/repo-a", "A.kt", {}).catch((e) => e);
  await entered.promise;
  const releasing = visits.release("old");
  const second = visits.resolve("new", "/repo-b", "C.kt", {});
  await turn();
  const removedWhileRunning = io.rm.mock.calls.length;
  stopped.resolve();
  await Promise.all([releasing, first, second]);
  expect(removedWhileRunning).toBe(0);
  expect(observed).not.toContain("overlap");
  expect(io.rm).toHaveBeenCalledTimes(1);
  expect(await first).toMatchObject({ name: "AbortError" });
  await visits.release("new");
  expect(io.rm).toHaveBeenCalledTimes(2);
});
