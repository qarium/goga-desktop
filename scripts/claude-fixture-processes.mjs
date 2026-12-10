// Observe only ACP process groups that this disposable contract itself starts.
// Never SIGTERM/SIGKILL, enumerate host processes, read env, retry rm or sleep
// for a guessed teardown duration. Native Claude may finish a journal after
// acknowledging Stop; disposal of a temporary test profile must wait for exit.
import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export function fixtureProcesses(root) {
  assert.equal(process.env.ELECTRON_RUN_AS_NODE, "1");
  assert.equal(process.env.HOME, path.join(root, "app-home"));
  assert.match(
    path.basename(root),
    /^goga-claude-packaged-contract-[a-zA-Z0-9]{6}$/,
  );
  const original = childProcess.spawn,
    groups = new Set();
  let starts = 0;
  function observe(file, args, options) {
    const process = original.apply(this, arguments);
    const target = file === "/usr/bin/sandbox-exec" ? args[2] : file;
    if (
      typeof target === "string" &&
      target.startsWith(root + path.sep) &&
      path.basename(target) === "claude-agent-acp"
    ) {
      assert.ok(options.detached === true && Number.isSafeInteger(process.pid));
      groups.add(process.pid);
      starts++;
    }
    return process;
  }
  childProcess.spawn = observe;
  syncBuiltinESMExports();
  return {
    async drain() {
      const until = performance.now() + 8_000;
      for (;;) {
        for (const id of groups) {
          // macOS can reject kill(-pgid, 0) even for an exiting owned group.
          // This query is confined to our own spawned ACP group and sends no
          // process signal. 1 means no match; never swallow other errors.
          const observed = childProcess.spawnSync(
            "/usr/bin/pgrep",
            ["-g", String(id), "."],
            {
              encoding: "utf8",
              stdio: ["ignore", "pipe", "pipe"],
              timeout: 2000,
            },
          );
          if (observed.error) throw observed.error;
          if (observed.status === 1 && !observed.stderr?.trim())
            groups.delete(id);
          else if (
            observed.status !== 0 ||
            !/^\d+(?:\s+\d+)*$/u.test(observed.stdout.trim())
          )
            throw Error(
              "Could not determine whether the fixture ACP group exited",
            );
        }
        if (!groups.size) return starts;
        if (performance.now() >= until)
          throw Error(
            "A native ACP process group outlived the test's shutdown",
          );
        await delay(30);
      }
    },
    close() {
      assert.equal(childProcess.spawn, observe);
      childProcess.spawn = original;
      syncBuiltinESMExports();
    },
  };
}
