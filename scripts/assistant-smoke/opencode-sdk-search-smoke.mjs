// Opt-in worker smoke: node opencode-sdk-search-smoke.mjs <worker.mjs> <SDK node_modules> <ripgrep | --without-rg> [Bun executable]
// Use trusted local build inputs. The parent supplies synthetic model responses;
// there is no Desktop, account, network request, or host checkout in the fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, chmod, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const [workerArg, modulesArg, ripgrepArg, bunArg, ...extraArgs] = process.argv.slice(2);
if (!workerArg || !modulesArg || !ripgrepArg || extraArgs.length) {
  console.error("Usage: node opencode-sdk-search-smoke.mjs <worker.mjs> <SDK node_modules> <ripgrep | --without-rg> [Bun executable]");
  process.exit(2);
}
const [worker, modules] = await Promise.all([realpath(workerArg), realpath(modulesArg)]);
const sourceRipgrep = ripgrepArg === "--without-rg" ? undefined : await realpath(ripgrepArg);
const bun = await realpath(bunArg ?? join(modules, "@oven/bun-darwin-aarch64/bin/bun"));
const { version: sdkVersion } = JSON.parse(await readFile(join(modules, "@opencode/sdk/package.json"), "utf8"));
const model = "gpt-6.1-sol";
const marker = "Synthetic OpenCode search smoke";
const answer = "Scoped stock search completed.";
const fixture = "SYNTHETIC_SCOPED_MATCH";
const privateData = "SYNTHETIC_OUTSIDE_PROJECTION_DATA";
const callId = { glob: "smoke_glob", grep: "smoke_grep", outside: "smoke_outside" };
const tool = (step, name, input) => ({
  type: "function_call", id: "fc_" + callId[step], call_id: callId[step],
  name, arguments: JSON.stringify(input), status: "completed",
});

let responseCount = 0;
function modelResponse(output) {
  const response = { id: "resp_smoke_" + (++responseCount), object: "response", model, status: "in_progress", output: [] };
  const events = [];
  const event = (type, data) => events.push({ type, sequence_number: events.length, ...data });
  event("response.created", { response });
  if (typeof output === "string") {
    const index = { output_index: 0, item_id: "msg_smoke_" + responseCount };
    const partIndex = { ...index, content_index: 0 };
    const part = { type: "output_text", text: output, annotations: [] };
    output = { type: "message", id: index.item_id, role: "assistant", status: "completed", content: [part] };
    event("response.output_item.added", { ...index, item: { ...output, status: "in_progress", content: [] } });
    event("response.content_part.added", { ...partIndex, part: { ...part, text: "" } });
    event("response.output_text.delta", { ...partIndex, delta: part.text });
    event("response.output_text.done", { ...partIndex, text: part.text });
    event("response.content_part.done", { ...partIndex, part });
  } else {
    const index = { output_index: 0, item_id: output.id };
    event("response.output_item.added", { ...index, item: { ...output, status: "in_progress", arguments: "" } });
    event("response.function_call_arguments.delta", { ...index, delta: output.arguments });
    event("response.function_call_arguments.done", { ...index, arguments: output.arguments });
  }
  event("response.output_item.done", { output_index: 0, item_id: output.id, item: output });
  event("response.completed", { response: { ...response, status: "completed", output: [output],
    usage: { input_tokens: 25, output_tokens: 5, total_tokens: 30 } } });
  return Buffer.from(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""));
}

const root = await mkdtemp(join(await realpath(tmpdir()), "goga-sdk-search-smoke-"));
let child, exited, deadline;
try {
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const database = join(root, "state", "opencode.db");
  const entry = join(root, "worker.mjs");
  const bin = join(root, "bin");
  const ripgrep = join(bin, "rg");
  const trap = join(root, "host-path");
  const trapMarker = join(workspace, "trap-rg-was-run");
  const outside = join(root, "outside");
  for (const dir of [home, dirname(database), bin, trap, outside]) await mkdir(dir, { mode: 0o700 });
  await mkdir(join(workspace, ".goga", "pipelines"), { recursive: true, mode: 0o700 });
  await copyFile(worker, entry);
  if (sourceRipgrep) {
    await copyFile(sourceRipgrep, ripgrep);
    await chmod(ripgrep, 0o500);
  }
  await symlink(modules, join(root, "node_modules"));
  await writeFile(join(workspace, ".goga/pipelines/example.yml"), "name: example\n# " + fixture + "\n");
  await writeFile(join(outside, "out-of-scope.yml"), "# " + privateData + "\n");
  await writeFile(join(trap, "rg"), '#!/bin/sh\nprintf x >> "$GOGA_OPEN_CODE_WORKSPACE/trap-rg-was-run"\nexit 95\n', { mode: 0o500 });
  child = spawn(bun, [entry], { cwd: workspace, env: {
    // Mirror the launcher: only the sealed bin is searched when available.
    HOME: home, CFFIXED_USER_HOME: home, PATH: sourceRipgrep ? bin : trap + ":/usr/bin:/bin",
    XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
    GOGA_OPEN_CODE_WORKSPACE: workspace, GOGA_OPEN_CODE_DATABASE: database,
    ...(sourceRipgrep && { GOGA_OPEN_CODE_RIPGREP: ripgrep }),
  }, stdio: ["pipe", "pipe", "pipe"] });
  exited = once(child, "close");
  child.stderr.resume();
  child.stdin.on("error", () => {}); // A failed worker can close the pipe before its frame is read.
  deadline = setTimeout(() => child.kill("SIGKILL"), 30_000);
  const send = frame => child.stdin.write(JSON.stringify(frame) + "\n");
  const result = (request, toolName) => (request.input ?? [])
    .find(i => i.type === "function_call_output" && i.call_id === callId[toolName])?.output;
  let rounds = 0, workspaceReads = 0, text = "", stopReason, checkpoint = false, sessionId;
  send({ type: "start", model, shell: false, exa: false, web: false, workspaceTools: true });
  for await (const line of createInterface({ input: child.stdout })) {
    const frame = JSON.parse(line);
    if (frame.type === "ready") {
      sessionId = frame.sessionId;
      send({ type: "prompt", content: [{ type: "text", text: marker }] });
    } else if (frame.type === "fetch") {
      assert.equal(frame.url, "https://model.goga.invalid/v1/responses");
      assert.equal(frame.method, "POST");
      assert.ok(!frame.body.includes(privateData), "Out-of-scope text must not be forwarded");
      const request = JSON.parse(frame.body);
      let reply = "Synthetic title";
      if (frame.body.includes(marker) && request.tools?.length) {
        switch (++rounds) {
          case 1: {
            const declared = request.tools.flatMap(t => t.tools ?? [t]).map(t => t.name);
            if (!sourceRipgrep) {
              assert.ok(!declared.includes("glob") && !declared.includes("grep"),
                "Stock search must not be offered without the sealed executable");
              reply = answer;
              break;
            }
            assert.ok(declared.includes("glob") && declared.includes("grep"), "Stock search declarations missing");
            reply = tool("glob", "glob", { pattern: "*.yml", path: ".goga/pipelines", hidden: true });
            break;
          }
          case 2:
            assert.match(JSON.stringify(result(request, "glob") ?? ""), /example\.yml/);
            reply = tool("grep", "grep", { pattern: fixture, path: ".goga/pipelines" });
            break;
          case 3:
            assert.match(JSON.stringify(result(request, "grep") ?? ""), /SYNTHETIC_SCOPED_MATCH/);
            reply = tool("outside", "grep", { pattern: "SYNTHETIC", path: outside });
            break;
          case 4:
            assert.ok(result(request, "outside") !== undefined);
            assert.doesNotMatch(JSON.stringify(result(request, "outside")), /SYNTHETIC_OUTSIDE_PROJECTION_DATA/);
            reply = answer;
            break;
          default: assert.fail("Unexpected additional model request");
        }
      }
      const body = modelResponse(reply);
      send({ type: "fetchHead", id: frame.id, status: 200, contentType: "text/event-stream" });
      send({ type: "fetchChunk", id: frame.id, base64: body.toString("base64") });
      send({ type: "fetchEnd", id: frame.id });
    } else if (frame.type === "update") {
      const update = frame.notice.update;
      if (update.sessionUpdate === "agent_message_chunk") text += update.content.text;
    } else if (frame.type === "workspaceRead") {
      assert.deepEqual(frame, { type: "workspaceRead", sessionId });
      workspaceReads++;
    } else if (frame.type === "complete") {
      stopReason = frame.stopReason;
      assert.equal(stopReason, "end_turn");
      send({ type: "checkpoint" });
    } else if (frame.type === "checkpointed") {
      checkpoint = true;
      child.stdin.end();
    } else if (frame.type !== "fetchCancel") {
      assert.fail("Unexpected worker frame: " + frame.type);
    }
  }
  assert.deepEqual(await exited, [0, null]);
  assert.equal(rounds, sourceRipgrep ? 4 : 1);
  assert.equal(workspaceReads, sourceRipgrep ? 3 : 0);
  assert.equal(text, answer);
  assert.equal(stopReason, "end_turn");
  assert.equal(checkpoint, true);
  await assert.rejects(access(trapMarker), { code: "ENOENT" });
  console.log("OpenCode SDK " + sdkVersion + ":", sourceRipgrep
    ? "stock glob and grep used bundled rg; outside search denied; checkpoint saved."
    : "stock glob and grep disabled; no host fallback; checkpoint saved.");
} finally {
  clearTimeout(deadline);
  child?.kill();
  await exited?.catch(() => {});
  await rm(root, { recursive: true, force: true });
}
