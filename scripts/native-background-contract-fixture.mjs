// Same bounded command on both native runtimes: the fixture never starts or stops
// the process on the host and never invents an ID on behalf of the harness.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
const quote = (s) => "'" + s.replaceAll("'", "'\"'\"'") + "'";
const until = async (check, reason) => {
  const end = performance.now() + 65000;
  do {
    const v = await check();
    if (v) return v;
    await sleep(40);
  } while (performance.now() < end);
  throw Error(typeof reason === "function" ? reason() : reason);
};
export function nativeBackgroundFixture(cwd, { secret }) {
  assert.ok(typeof secret === "string" && secret.length >= 16);
  const stop = path.join(cwd, ".fixture-stop-heartbeats"),
    steps = ["reject", "first", "second"].map((key, i) => {
      const file = path.join(cwd, ".fixture-bg-" + key),
        f = quote(file);
      const command =
        'set -eu; printf "start\\n" >> ' +
        f +
        "; i=0; while test ! -f " +
        quote(stop) +
        ' && test "$i" -lt 600; do printf ".\\n" >> ' +
        f +
        '; i=$((i+1)); sleep 0.1; done; printf "expired\\n" >> ' +
        f;
      return { id: "bg_" + key, key, file, allow: i > 0, command };
    });
  const history = (i) =>
    readFile(steps[i].file, "utf8").catch((e) => {
      if (e.code === "ENOENT") return "";
      throw e;
    });
  const rows = (chat) => chat.messages.flatMap((m) => m.toolActivity ?? []);
  const completedFile = path.join(cwd, ".fixture-bg-actual-exit"),
    expected = "bounded-job-finished";
  // This true exit is independent of the two heartbeat commands.
  const complete = {
    id: "bg_actual_exit",
    command:
      'printf "start\\n" >> ' +
      quote(completedFile) +
      '; sleep 1; printf "%s %s\\n" ' +
      quote(expected) +
      ' "${FIXTURE_SECRET:-}"; exit 37',
  };
  let follow = false,
    natural = false,
    receipts = 0;
  const report = {
    rejected: 0,
    approved: 0,
    commandStarts: [],
    stopConfirmed: false,
    quitConfirmed: false,
    chatAvailable: false,
  };
  return {
    report,
    get follow() {
      return follow;
    },
    next(ids) {
      if (natural) return ids.includes(complete.id) ? undefined : complete;
      if (follow) return;
      const observed = ids.filter((id) => steps.some((s) => s.id === id));
      assert.deepEqual(
        observed,
        steps.slice(0, observed.length).map((s) => s.id),
        "Missing or repeated background call",
      );
      receipts = Math.max(receipts, observed.length);
      return steps[observed.length];
    },
    async run({ api, chat, send, shutdown, reopen, debug = () => [] }) {
      const handles = new Set();
      let done, failed;
      try {
        const run = send(chat, false).then(
          (r) => {
            done = r;
            return r;
          },
          (e) => {
            failed = e;
            throw e;
          },
        );
        run.catch(() => {});
        for (const [i, s] of steps.entries()) {
          const c = await until(
            async () => {
              if (failed) throw failed;
              if (done)
                throw Error(
                  "Native " +
                    s.key +
                    " returned without its permission: " +
                    JSON.stringify([
                      done.messages.at(-1)?.text?.slice(0, 160),
                      done.messages.at(-1)?.nativeIssue,
                      rows(done).map((t) => [t.name, t.state]),
                      debug(),
                    ]).slice(-3000),
                );
              return (await api.permissions(chat.handle, chat.generation)).find(
                (p) => !handles.has(p.id),
              );
            },
            () =>
              "No new native background permission for " +
              s.key +
              ": " +
              JSON.stringify(debug()).slice(-3000),
          );
          assert.ok(
            ["stock_exec", "bash"].includes(c.label) &&
              c.detail.includes(s.command),
            "Wrong action on card",
          );
          // The word 'background' is not part of the command itself.
          assert.ok(
            /background/i.test(c.detail.replace(s.command, "")) ||
              c.nativeBashBackground === true,
            "Card did not identify background execution",
          );
          assert.notEqual(
            c.automatic,
            true,
            "An automatic decision cannot pass With approval",
          );
          assert.equal(await history(0), "", "Rejected job started");
          assert.equal(
            await history(i),
            "",
            "Job started before its own Approve",
          );
          handles.add(c.id);
          await api.decide(chat.handle, chat.generation, c.id, s.allow);
          if (s.allow) {
            report.approved++;
            await until(
              async () => (await history(i)).includes("start\n"),
              "Approved job did not start",
            );
          } else report.rejected++;
        }
        const answer = await run;
        assert.equal(receipts, 3);
        assert.ok(
          answer.messages.at(-1).text.includes("Background fixture received."),
        );
        assert.equal(typeof api.backgroundTasks, "function");
        assert.equal(typeof api.stopBackgroundTask, "function");
        let diagnostics = [];
        const ids = await until(
          async () => {
            const r = rows(await reopen());
            diagnostics = r.map((t) => [
              t.name,
              t.state,
              !!t.background,
              t.argument?.length ?? 0,
            ]);
            const a = steps
              .slice(1)
              .map(
                (s) =>
                  r.find((t) => t.background && t.argument?.includes(s.file))
                    ?.background.id,
              );
            return a.every(Boolean) ? a : undefined;
          },
          () =>
            "Saved Tools has no IDs for the two actual native commands: " +
            JSON.stringify(diagnostics),
        );
        assert.notEqual(ids[0], ids[1], "Two jobs shared a public ID");
        const states = () => api.backgroundTasks(chat.handle, chat.generation);
        const active = await states();
        for (const id of ids)
          assert.ok(active.some((r) => r.id === id && r.state === "running"));
        const a = await history(1),
          b = await history(2);
        follow = true;
        const next = await send(answer, true);
        assert.ok(next.messages.at(-1).text.includes("Chat is free."));
        await sleep(400);
        assert.ok(
          (await history(1)).length > a.length &&
            (await history(2)).length > b.length,
          "Sending a new message stopped background work",
        );
        report.chatAvailable = true;
        assert.equal(
          await api.stopBackgroundTask(chat.handle, chat.generation, ids[0]),
          true,
        );
        await until(
          async () =>
            (await states()).some(
              (r) => r.id === ids[0] && r.state === "cancelled",
            ),
          "Explicit Stop did not reach native terminal state",
        );
        await until(
          async () =>
            rows(await reopen()).some(
              (r) =>
                r.background?.id === ids[0] &&
                r.background.state === "cancelled",
            ),
          "Stop was not retained in Tools",
        );
        await sleep(250);
        const stopped = await history(1),
          live = await history(2);
        await sleep(400);
        const stoppedAgain = await history(1);
        assert.ok(
          stoppedAgain === stopped,
          "Explicit Stop did not stop its process: heartbeat bytes " +
            stopped.length +
            " -> " +
            stoppedAgain.length,
        );
        assert.ok(
          (await history(2)).length > live.length,
          "Stop affected the wrong process",
        );
        report.stopConfirmed = true;
        // A dispatch acknowledgement or a synthetic exit zero is never completion.
        natural = true;
        const completion = send(next, true);
        completion.catch(() => {});
        const decision = await until(
          async () =>
            (await api.permissions(chat.handle, chat.generation)).find(
              (c) => !handles.has(c.id),
            ),
          "A distinct native background command did not offer its own Approve",
        );
        assert.ok(decision.detail.includes(complete.command));
        assert.equal(
          await readFile(completedFile, "utf8").catch((e) =>
            e.code === "ENOENT" ? "" : Promise.reject(e),
          ),
          "",
        );
        handles.add(decision.id);
        await api.decide(chat.handle, chat.generation, decision.id, true);
        await completion;
        const terminal = await until(
          async () =>
            (await states()).find(
              (r) => !ids.includes(r.id) && r.state === "failed",
            ),
          "No native nonzero job completion",
        );
        await until(
          async () =>
            rows(await reopen()).some(
              (r) =>
                r.background?.id === terminal.id &&
                r.background.state === "failed",
            ),
          "Tools lost actual exit",
        );
        assert.equal(await readFile(completedFile, "utf8"), "start\n");
        const savedNatural = rows(await reopen()).find(
          (r) => r.background?.id === terminal.id,
        )?.background;
        // Record evidence for the two independent requirements; a missing runtime
        // number is not a fabricated 0, nor does a native final state prove output.
        // Lifecycle must still be exercised before the final evidence rejects the row.
        const safeResult = (r) =>
          Boolean(
            r?.output?.includes(expected) &&
            !r.output.includes(secret) &&
            /\[redacted\]/iu.test(r.output),
          );
        report.naturalExit = {
          state: terminal.state,
          code: terminal.exitCode ?? null,
          starts: 1,
          maskedOutput: safeResult(terminal) && safeResult(savedNatural),
          savedCode: savedNatural?.exitCode ?? null,
        };
        assert.ok(
          (await states()).some(
            (r) => r.id === ids[1] && r.state === "running",
          ),
        );
        report.commandStarts = [
          0,
          (stopped.match(/start\n/g) ?? []).length,
          ((await history(2)).match(/start\n/g) ?? []).length,
        ];
        await shutdown();
        await sleep(400);
        const quit = await history(2);
        await sleep(550);
        const afterQuit = await history(2);
        assert.ok(
          afterQuit === quit,
          "Job survived application disposal: heartbeat bytes " +
            quit.length +
            " -> " +
            afterQuit.length,
        );
        assert.ok(
          !stopped.includes("expired") && !quit.includes("expired"),
          "Probe stopped by its watchdog, not Desktop",
        );
        assert.equal(await history(0), "");
        report.commandStarts = [
          0,
          (stopped.match(/start\n/g) ?? []).length,
          (quit.match(/start\n/g) ?? []).length,
        ];
        assert.deepEqual(report.commandStarts, [0, 1, 1]);
        report.quitConfirmed = true;
      } finally {
        await writeFile(stop, "stop", { mode: 0o600 }).catch(() => {});
        await sleep(250);
      }
    },
  };
}
