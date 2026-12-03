import { expect, it } from "vitest";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { gitIntegrationBudget } from "./helpers/git-integration";
import {
  nativeSequenceFixture,
  nativeSequenceScope as fixtureScope,
} from "./helpers/native-sequence-regression";

type Fixture = Awaited<ReturnType<typeof nativeSequenceFixture>>;
const contents = async (f: Fixture) =>
  Promise.all([
    readFile(path.join(f.root, ".git/index")),
    f.git(["show-ref"]),
    f.git(["rev-parse", "HEAD"]),
    f.read("file-1"),
    f.read("file-2"),
    f.read("ignored"),
    f.read("untracked"),
  ]);

it.each(["merge", "merge-rebase", "apply-rebase"] as const)(
  "%s conflict gate leaves a clean replay untouched and retains a real conflicting operation",
  fixtureScope.run(async (kind) => {
    // Only commit 2 conflicts; the rebase probe must replay past commit 1.
    const f = await nativeSequenceFixture(
      kind === "apply-rebase" ? kind : "merge-rebase",
      2,
      [2],
    );
    await f.git(["switch", "-c", "other-base", "topic~2"]);
    await f.write("untouched", "nonconflicting upstream edit\n");
    await f.git(["commit", "-am", "nonconflicting upstream"]);
    const cleanSource = (await f.git(["rev-parse", "HEAD"])).trim();
    await f.git(["switch", "topic"]);
    const original = await contents(f);
    const start = (source: string) =>
      kind === "merge"
        ? { operation: "merge" as const, source }
        : {
            operation: "rebase" as const,
            backend: kind === "apply-rebase" ? ("apply" as const) : ("merge" as const),
            source,
          };
    expect(await f.engine.leaveIfConflicting("regression", start(cleanSource))).toEqual({
      outcome: "clean",
    });
    expect(await contents(f)).toEqual(original);
    expect((await f.reader.snapshot()).operation).toBe("none");

    let sourceVerified = false;
    const result = await f.engine.leaveIfConflicting("regression", start(f.onto), async () => {
      expect((await f.git(["rev-parse", "HEAD"])).trim()).toBe(f.original);
      sourceVerified = true;
    });
    expect(sourceVerified).toBe(true);
    expect(result).toMatchObject({ outcome: "conflicts", conflicts: ["file-2"] });
    expect((await f.reader.snapshot()).operation).toBe(
      kind === "merge" ? "merge" : "rebase",
    );
    expect(await f.conflicts()).toEqual(["file-2"]);
    expect(await f.read("ignored")).toBe("preserve ignored\n");
    expect(await f.read("untracked")).toBe("preserve untracked\n");
    if (kind === "merge") {
      expect((await f.git(["rev-parse", "MERGE_HEAD"])).trim()).toBe(f.onto);
    }
    await f.resolve();
    const resolved = await contents(f);
    // The native operation is still pending after the last resolution has
    // been staged. Neither a new merge nor a new rebase can start on top of it.
    await expect(
      f.engine.leaveIfConflicting("regression", start(cleanSource)),
    ).rejects.toThrow();
    expect(await contents(f)).toEqual(resolved);
    expect((await f.reader.snapshot()).operation).toBe(
      kind === "merge" ? "merge" : "rebase",
    );
    if (kind !== "merge") {
      expect(
        await f.engine.execute((await f.prepare("continue")).token),
      ).toMatchObject({ outcome: "completed" });
    }
  }),
  gitIntegrationBudget(26000),
);

it(
  "does not start the native merge when the caller can no longer prove its source",
  fixtureScope.run(async () => {
    const f = await nativeSequenceFixture("merge-rebase", 2, [2]);
    const original = await contents(f);
    const result = await f.engine.leaveIfConflicting(
      "regression",
      { operation: "merge", source: f.onto },
      async () => { throw Error("incoming ref has changed"); },
    );
    expect(result).toMatchObject({ outcome: "blocked" });
    expect(await contents(f)).toEqual(original);
    expect((await f.reader.snapshot()).operation).toBe("none");
  }),
  gitIntegrationBudget(20000),
);

it(
  "a clean merge probe can inspect divergent commits without restricting unrelated edits",
  fixtureScope.run(async () => {
    const f = await nativeSequenceFixture("merge-rebase", 2, [2]);
    await f.git(["switch", "-c", "clean-base", "topic~2"]);
    await f.write("untouched", "upstream\n");
    await f.git(["commit", "-am", "incoming unrelated change"]);
    const source = (await f.git(["rev-parse", "HEAD"])).trim();
    await f.git(["switch", "topic"]);
    await f.write("file-1", "local unstaged edit\n");
    const original = await contents(f);
    expect(await f.engine.leaveIfConflicting("regression", {
      operation: "merge",
      source,
    })).toEqual({ outcome: "clean" });
    expect(await contents(f)).toEqual(original);
    expect((await f.reader.snapshot()).operation).toBe("none");
  }),
  gitIntegrationBudget(15000),
);
