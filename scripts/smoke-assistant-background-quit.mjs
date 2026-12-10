// Additional real-window check: runs the packaged main/preload/renderer, drives
// only the disposable GUI and exits through the normal Browser::Quit event.
// The app's only model is a loopback fixture. The public shell tool executes
// the heartbeat normally in its temporary Git repository.
import assert from "node:assert/strict";
import {
  copyFile,
  chmod,
  lstat,
  mkdtemp,
  mkdir,
  realpath,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { reply } from "./claude-custom-turn-fixture.mjs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import { activePort, findTarget, connectTarget } from "./smoke-cdp.mjs";
import { appLaunchOptions, observeChild } from "./packaged-app-smoke.mjs";
import { createFixture, completeShutdown } from "./release-smoke-scenario.mjs";
import { signedCandidateIdentity } from "./native-tool-contract-routes.mjs";
if (process.argv[2] === "--help") {
  console.log(
    "Usage: node scripts/smoke-assistant-background-quit.mjs /absolute/path/Goga.app [--claude-local [pinned public runtime fixture]]",
  );
  process.exit(0);
}
const claude = process.argv[3] === "--claude-local",
  fixture = process.argv[4];
assert.ok(
  (process.argv.length === 3 || (claude && process.argv.length <= 5)) &&
    path.isAbsolute(process.argv[2]) &&
    process.argv[2].endsWith(".app"),
);
const app = await realpath(process.argv[2]);
const signedCandidate = signedCandidateIdentity(app);
const root = await realpath(
  await mkdtemp(path.join(tmpdir(), "goga-quit-integration-")),
);
for (const dir of ["app-data", "app-tmp", "app-home"])
  await mkdir(path.join(root, dir), { mode: 0o700 });
const { repo, projectId } = await createFixture(root);
const file = path.join(repo, "heartbeat"),
  stop = path.join(repo, "stop-probe");
const command =
  "set -eu; printf 'start\\n' >> heartbeat; i=0; while test ! -e stop-probe && test \"$i\" -lt 900; do printf '.\\n' >> heartbeat; sleep 0.1; i=$((i+1)); done; echo expired >> heartbeat";
const hist = () =>
  readFile(file, "utf8").catch((e) =>
    e.code === "ENOENT" ? "" : Promise.reject(e),
  );
let cli,
  http,
  child,
  owned,
  error,
  requests = 0;
const until = async (fn, label) => {
  const end = Date.now() + 40000;
  while (Date.now() < end) {
    await owned?.assertAlive();
    if (error) throw error;
    const v = await fn();
    if (v) return v;
    await delay(75);
  }
  throw Error(label);
};
try {
  if (claude && fixture) {
    const dir = await realpath(fixture),
      tmp = await realpath(tmpdir());
    assert.ok(
      dir.startsWith(tmp + path.sep) || dir.startsWith("/private/tmp/"),
      "Expected temporary public package",
    );
    const pin = JSON.parse(
      await readFile(
        new URL(
          "../resources/assistant/distributions/private-claude-standalone.json",
          import.meta.url,
        ),
        "utf8",
      ),
    );
    const slot = path.join(
      root,
      "app-data",
      "assistant-private-runtimes",
      pin.id,
    );
    await mkdir(slot, { recursive: true, mode: 0o700 });
    for (const { name, bytes } of pin.files) {
      const src = path.join(dir, name),
        dst = path.join(slot, name),
        stat = await lstat(src);
      assert.ok(stat.isFile() && stat.size === bytes);
      await copyFile(src, dst);
      await chmod(dst, 0o500);
    }
    // The normal installed-component check below verifies the immutable digests.
  }
  http = createServer(async (req, res) => {
    try {
      assert.equal(req.method, "POST");
      if (!claude) assert.equal(req.url, "/v1/chat/completions");
      let b = "";
      for await (const c of req) {
        b += c;
        assert.ok(b.length < 1e6);
      }
      const p = JSON.parse(b);
      if (claude) {
        if (req.url?.includes("/count_tokens")) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ input_tokens: 42 }));
          return;
        }
        assert.ok(
          new URL(req.url, "http://127.0.0.1").pathname.endsWith(
            "/v1/messages",
          ),
        );
        requests++;
        const go =
          p.tools?.some((t) => t.name === "Bash") &&
          !p.messages.some(
            (m) =>
              Array.isArray(m.content) &&
              m.content.some((b) => b.type === "tool_result"),
          );
        const response = reply(
          p,
          go
            ? {
                id: "toolu_background",
                name: "Bash",
                input: {
                  command,
                  description: "Run fixture job",
                  run_in_background: true,
                },
              }
            : undefined,
          "Async accepted.",
        );
        res.writeHead(response.status, Object.fromEntries(response.headers));
        res.end(Buffer.from(await response.arrayBuffer()));
        return;
      }
      assert.equal(p.model, "fixture");
      const emit =
        p.tools?.some((t) => t.function?.name === "shell") &&
        !p.messages.some((m) => m.role === "tool");
      const tc = {
        index: 0,
        id: "call_native_background_one",
        type: "function",
        function: {
          name: "shell",
          arguments: JSON.stringify({ command, background: true }),
        },
      };
      const id = "chatcmpl-" + ++requests;
      const frames = [
        {
          delta: {
            role: "assistant",
            ...(emit ? { tool_calls: [tc] } : { content: "Async accepted." }),
          },
          finish_reason: null,
        },
        { delta: {}, finish_reason: emit ? "tool_calls" : "stop" },
      ];
      const packet =
        frames
          .map(
            (c) =>
              "data: " +
              JSON.stringify({
                id,
                object: "chat.completion.chunk",
                created: 1000,
                model: p.model,
                choices: [{ index: 0, ...c }],
              }) +
              "\n\n",
          )
          .join("") + "data: [DONE]\n\n";
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(packet);
    } catch (e) {
      error = e;
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise((r) => http.listen(0, "127.0.0.1", r));
  child = spawn(
    path.join(app, "Contents/MacOS/Goga Desktop"),
    [
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--disable-background-networking",
      "--use-mock-keychain",
      "--user-data-dir=" + path.join(root, "app-data"),
    ],
    appLaunchOptions(root),
  );
  child.stdout.resume();
  child.stderr.resume();
  owned = observeChild(child);
  const { port } = await activePort(
    path.join(root, "app-data"),
    owned.assertAlive,
    40000,
  );
  const target = await findTarget(
    port,
    pathToFileURL(path.join(app, "Contents/Resources/app.asar/dist/index.html"))
      .href,
    owned.assertAlive,
    40000,
  );
  cli = await connectTarget(target, port);
  const js = (expr, timeout = 20000) => cli.evaluate(expr, timeout);
  await until(
    () =>
      js(
        '!!window.goga?.assistant && !!document.querySelector(".app-version")',
      ),
    "No test UI",
  );
  const call = async (key, ...args) => {
    const val = await js(
      "(async()=>{try{return {ok:true,value:await window.goga.assistant[" +
        JSON.stringify(key) +
        "](..." +
        JSON.stringify(args) +
        ")}}catch(e){return {ok:false,error:e.message.slice(0,250)}}})()",
      key === "installPrivateClaude" ? 8 * 60_000 : 20_000,
    );
    assert.ok(val.ok, key + ": " + val.error);
    return val.value;
  };
  if (claude) {
    if (!fixture) assert.equal(await call("installPrivateClaude"), "installed");
    assert.equal((await call("privateClaudeRuntimeStatus")).state, "installed");
  }
  const profile = await call("saveConnection", {
    name: "Quit fixture",
    agent: claude ? "claude" : "opencode",
    model: "fixture",
    endpoint: "http://127.0.0.1:" + http.address().port + "/v1",
    env: claude ? { ANTHROPIC_API_KEY: "fixture-" + randomUUID() } : {},
  });
  const chat = await call("open", projectId, profile.id);
  if (!claude) assert.equal(chat.backend, "opencode-native-exa");
  const p = {
    question: "Run one native background command after review.",
    intent: "screen.help",
    attachments: [],
  };
  await js(
    "window.__result=null;void window.goga.assistant.send(..." +
      JSON.stringify([chat.handle, chat.generation, p, randomUUID()]) +
      ").then(r=>{window.__result=r.messages.at(-1)},e=>{window.__result={error:e.message}});true",
  );
  const card = await until(async () => {
    const cs = await call("permissions", chat.handle, chat.generation);
    assert.ok(cs.length <= 1);
    return cs[0];
  }, "No real approval card");
  assert.ok(
    (card.nativeBashBackground === true ||
      card.detail.includes("background")) &&
      card.detail.includes(command),
  );
  assert.equal(await hist(), "");
  await call("decide", chat.handle, chat.generation, card.id, true);
  const answer = await until(() => js("window.__result"), "No final UI answer");
  assert.equal(answer.text, "Async accepted.");
  assert.equal(
    (await call("backgroundTasks", chat.handle, chat.generation)).filter(
      (r) => r.state === "running",
    ).length,
    1,
  );
  const first = await hist();
  await delay(350);
  assert.ok((await hist()).length > first.length);
  const requestsAtQuit = requests;
  cli.beginShutdown();
  cli.requestQuit();
  await completeShutdown(owned, [cli], 20000);
  await delay(250);
  const after = await hist();
  await delay(550);
  const again = await hist();
  assert.ok(
    after === again,
    "Post-quit heartbeat bytes " + after.length + " -> " + again.length,
  );
  assert.equal((after.match(/^start$/gm) ?? []).length, 1);
  assert.ok(!after.includes("expired"));
  assert.ok(requestsAtQuit >= 2);
  assert.equal(requests, requestsAtQuit, "A new model request was received during or after Quit");
  console.log(
    JSON.stringify({
      signedCandidate,
      provider: claude ? "claude-local" : "opencode-local",
      normalExit: owned.exit,
      oneNativeBackground: true,
      lateModelRequests: requests - requestsAtQuit,
      stoppedOnRealQuit: true,
      privateTemporaryProfile: true,
    }),
  );
} finally {
  await writeFile(stop, "stop").catch(() => {});
  if (child && owned && !owned.exit) {
    try {
      cli?.requestQuit();
      await owned.waitForNormalExit(4000);
    } catch {
      child.kill("SIGTERM");
    }
  }
  cli?.close();
  if (http) {
    http.closeAllConnections();
    await new Promise((r) => http.close(r));
  }
  if (!owned || owned.exit) {
    // If the assertion detected an orphan, let its fixture-only stop sentinel
    // do its job before deleting it; cleanup must not hide the original result.
    await delay(500);
    let previous = await hist();
    for (let i = 0; i < 8; i++) {
      await delay(250);
      const v = await hist();
      if (v === previous) break;
      previous = v;
    }
    await rm(root, {
      recursive: true,
      force: true,
      maxRetries: 4,
      retryDelay: 150,
    });
  }
}
