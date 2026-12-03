import assert from "node:assert/strict";
import test from "node:test";
import {
  runtimeKind,
  distribution,
  verifyTarget,
} from "../overview-navigation-benchmark.mjs";
test("reports nearest-rank percentiles without claiming a sample of zero", () => {
  assert.deepEqual(distribution([]), null);
  assert.deepEqual(distribution([19, 2, 10, 3]), { n: 4, p50: 3, p95: 19 });
});
test("credits only the intended path and identifier position, including the owner's line shift", () => {
  const target = {
    kind: "found",
    targets: [
      {
        path: "module.py",
        start: { line: 3, character: 4 },
        end: { line: 3, character: 11 },
      },
    ],
  };
  assert.equal(verifyTarget(target, "module.py", 3, 4), true);
  assert.equal(verifyTarget(target, "module.py", 2, 4), false);
  assert.equal(
    verifyTarget(
      { ...target, targets: [...target.targets, ...target.targets] },
      "module.py",
      3,
      4,
    ),
    false,
  );
});

test("counts a sandboxed JVM launcher as one primary but keeps the offline Gradle model subprocess separate", () => {
  const a = "/fixture/assets";
  assert.equal(
    runtimeKind(a, [
      "/usr/bin/sandbox-exec",
      "-p",
      "rule",
      a + "/kotlin/server/bin/kotlin-language-server",
    ]),
    "primary",
  );
  assert.equal(
    runtimeKind(a, [
      "/usr/bin/sandbox-exec",
      "-p",
      "rule",
      "/fixture/gradle/bin/gradle",
      "--offline",
      "-I",
      a + "/kotlin/model.gradle",
    ]),
    "model",
  );
  assert.equal(
    runtimeKind(a, ["/usr/bin/other", a + "/kotlin/private/file"]),
    null,
  );
});

test("hidden target edits start from unopened disk, alternate offsets then discard without changing disk", async () => {
  const { editSteps } = await import("../overview-navigation-benchmark.mjs");
  const steps = editSteps(4);
  assert.deepEqual(
    steps.map((s) => s.offset),
    [0, 2, 3, 2, 3, 0],
  );
  assert.deepEqual(
    steps.map((s) => s.version),
    [0, 2, 3, 4, 5, 0],
  );
});
