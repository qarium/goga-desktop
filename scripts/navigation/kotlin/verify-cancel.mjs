// Native regression: Gradle's single-use daemon starts its own process group.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import os from "node:os";
import path from "node:path";
import { resolveKotlinSource } from "../../../src/host/navigation/kotlin/model.ts";
const p = await realpath(
  await mkdtemp(path.join(os.tmpdir(), "goga-kotlin-cancel-")),
);
const root = path.join(p, "workspace"),
  cache = path.join(p, "cache");
const killable = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};
function tree() {
  const ps = execFileSync("/bin/ps", ["-axo", "pid=,ppid=,pgid="], {
    encoding: "utf8",
  })
    .trim()
    .split("\n")
    .map((r) => r.trim().split(/\s+/).map(Number));
  const queue = [process.pid],
    members = [];
  while (queue.length) {
    const p = queue.shift();
    for (const [pid, parent, g] of ps)
      if (parent === p) {
        queue.push(pid);
        members.push({ pid, parent, g });
      }
  }
  return members.filter((m) => killable(m.pid));
}
try {
  await mkdir(path.join(root, "app/src/main/kotlin"), { recursive: true });
  await writeFile(
    path.join(root, "app/src/main/kotlin/Use.kt"),
    "fun use()=true\n",
  );
  await writeFile(
    path.join(root, "settings.gradle"),
    "rootProject.name='cancel'\nThread.sleep(45000)\n",
  );
  const controller = new AbortController(),
    started = Date.now();
  const pending = resolveKotlinSource({
    root,
    assets: process.env.NAVIGATION_KOTLIN_ASSETS,
    cache,
    env: process.env,
    relativeSource: "app/src/main/kotlin/Use.kt",
    signal: controller.signal,
  }).then(
    () => null,
    (e) => e,
  );
  let watched = [];
  while (Date.now() - started < 20000) {
    const live = tree();
    if (live.some((m) => m.parent !== process.pid && m.pid === m.g)) {
      watched = live;
      break;
    }
    await delay(100);
  }
  assert(
    watched.some((m) => m.parent !== process.pid && m.pid === m.g),
    "Did not observe separate Gradle daemon group",
  );
  controller.abort();
  assert(await pending);
  await delay(500);
  const remaining = watched.filter(({ pid }) => killable(pid)).length;
  console.log(
    JSON.stringify({
      arch: process.arch,
      observedSeparateGroup: true,
      observedProcesses: watched.length,
      stillRunningAfterAbort: remaining,
    }),
  );
  assert.equal(remaining, 0);
} finally {
  await rm(p, { recursive: true, force: true });
}
