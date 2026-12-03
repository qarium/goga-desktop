// Opt-in worker and Desktop transport smoke: node opencode-sdk-denial-smoke.mjs <worker.mjs> <SDK node_modules> [Bun executable]
// Use trusted local build inputs. The parent supplies synthetic model responses;
// there is no Desktop, account, network request, or host checkout in the fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const [workerArg, modulesArg, bunArg, ...extraArgs] = process.argv.slice(2);
if (!workerArg || !modulesArg || extraArgs.length) {
  console.error("Usage: node opencode-sdk-denial-smoke.mjs <worker.mjs> <SDK node_modules> [Bun executable]");
  process.exit(2);
}
const [worker, modules] = await Promise.all([realpath(workerArg), realpath(modulesArg)]);
const bun = await realpath(bunArg ?? join(modules, "@oven/bun-darwin-aarch64/bin/bun"));
const { version: sdkVersion } = JSON.parse(await readFile(join(modules, "@opencode/sdk/package.json"), "utf8"));
const model = "gpt-6.1-sol";
const marker = "Synthetic OpenCode denial smoke";
const answer = "The tool was blocked; the turn continued.";
const command = "ls .goga/pipelines";
const shellOutput = "SYNTHETIC_NONZERO_BASH_RECEIPT";
const newFile = ".goga/pipelines/must-not-exist.yml";
const otherFile = ".goga/pipelines/must-not-exist-either.yml";
const callId = { shell: "smoke_shell", patch: "smoke_patch", malformed: "smoke_malformed_patch" };
const tool = (name, input, id = callId[name]) => ({
  type: "function_call", id: "fc_" + id, call_id: id,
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

const root = await mkdtemp(join(await realpath(tmpdir()), "goga-sdk-denial-smoke-"));
let child, exited, deadline;
try {
  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const database = join(root, "state", "opencode.db");
  const entry = join(root, "worker.mjs");
  const shell = join(root, "bash");
  const invocation = join(workspace, "shell-invocation");
  await mkdir(home, { mode: 0o700 });
  await mkdir(dirname(database), { mode: 0o700 });
  await mkdir(join(workspace, ".goga", "pipelines"), { recursive: true, mode: 0o700 });
  await copyFile(worker, entry);
  await symlink(modules, join(root, "node_modules"));
  // Never evaluate the model's command. Accept only this fixture and record its invocation.
  await writeFile(shell, [
    "#!/bin/sh",
    `[ "$#" -eq 2 ] && [ "$1" = "-c" ] && [ "$2" = '${command}' ] || exit 96`,
    'printf "%s\\n" "$2" >> "$GOGA_OPEN_CODE_WORKSPACE/shell-invocation"',
    `echo '${shellOutput}'`,
    "exit 17", "",
  ].join("\n"), { mode: 0o700 });
  // Run the actual validator and dispatch path used by Desktop, not a lax reader
  // of worker stdout. Compile TypeScript into the disposable fixture.
  const bundle = join(root, "transport.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../../src/host/assistant/opencode-sdk-transport.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "esm",
    outfile: bundle,
  });
  const { connectOpenCodeSdkWorker } = await import(pathToFileURL(bundle).href);
  child = spawn(bun, [entry], { cwd: workspace, env: {
    HOME: home, CFFIXED_USER_HOME: home, PATH: "/usr/bin:/bin",
    XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
    XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
    GOGA_OPEN_CODE_WORKSPACE: workspace, GOGA_OPEN_CODE_DATABASE: database, GOGA_OPEN_CODE_SHELL: shell,
  }, stdio: ["pipe", "pipe", "pipe"] });
  exited = once(child, "close");
  child.stderr.resume();
  child.stdin.on("error", () => {}); // A failed worker can close the pipe before its frame is read.
  deadline = setTimeout(() => child.kill("SIGKILL"), 30_000);
  const result = (request, toolName) => (request.input ?? [])
    .find(i => i.type === "function_call_output" && i.call_id === callId[toolName])?.output;
  let rounds = 0, asks = 0, text = "";
  const activity = [];
  const session = await connectOpenCodeSdkWorker(child, {
    type: "start", model, shell: true, exa: false, web: false, workspaceTools: true,
  }, {
    signal: new AbortController().signal,
    async fetch(frame) {
      assert.equal(frame.url, "https://model.goga.invalid/v1/responses");
      assert.equal(frame.method, "POST");
      const request = JSON.parse(frame.body);
      let reply = "Synthetic title";
      if (frame.body.includes(marker) && request.tools?.length) {
        switch (++rounds) {
          case 1:
            reply = tool("shell", { command });
            break;
          case 2:
            assert.match(JSON.stringify(result(request, "shell") ?? ""), new RegExp(shellOutput));
            reply = tool("patch", { patchText: `*** Begin Patch\n*** Add File: ${newFile}\n+name: blocked\n*** Add File: ${otherFile}\n+name: also-blocked\n*** End Patch` });
            break;
          case 3:
            assert.match(JSON.stringify(result(request, "patch") ?? ""), /Desktop did not run this tool/);
            reply = tool("patch", { patchText: `*** Begin Patch\n*** Update File: ${newFile}\n@@\n-broken\n` }, callId.malformed);
            break;
          case 4:
            assert.match(JSON.stringify(result(request, "malformed") ?? ""), /patch verification failed/);
            reply = answer;
            break;
          default: assert.fail("Unexpected additional model request");
        }
      }
      return new Response(modelResponse(reply), { headers: { "content-type": "text/event-stream" } });
    },
  });
  const { stopReason } = await session.prompt([{ type: "text", text: marker }], {
    update({ update }) {
      if (update.sessionUpdate === "agent_message_chunk") text += update.content.text;
      if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") activity.push(update);
    },
    async approve(request) {
      assert.equal(++asks, 1, "Ineligible and malformed patches must not be offered for approval");
      assert.equal(request.sessionId, session.sessionId);
      assert.equal(request.toolCall.toolCallId, callId.shell);
      assert.equal(request.toolCall.kind, "execute");
      assert.deepEqual(request.toolCall.rawInput, { command, workdir: "/lab/project" });
      assert.deepEqual(request.options.map(o => o.optionId), ["once", "reject"]);
      await assert.rejects(access(invocation), { code: "ENOENT" });
      return { activate() {} };
    },
  });
  assert.equal(stopReason, "end_turn");
  await session.checkpoint();
  child.stdin.end();
  assert.deepEqual(await exited, [0, null]);
  assert.equal(rounds, 4);
  assert.equal(asks, 1);
  assert.equal(text, answer);
  assert.deepEqual(activity.map(({ sessionUpdate, toolCallId, status }) => [sessionUpdate, toolCallId, status]), [
    ["tool_call", callId.shell, "pending"],
    ["tool_call_update", callId.shell, "failed"],
    ["tool_call", callId.patch, "failed"],
    ["tool_call", callId.malformed, "failed"],
  ]);
  assert.deepEqual(activity[1].rawOutput, { metadata: { exit: 17 } });
  assert.deepEqual(activity[2], { sessionUpdate: "tool_call", toolCallId: callId.patch,
    kind: "edit", title: "patch", status: "failed" });
  assert.deepEqual(activity[3], { sessionUpdate: "tool_call", toolCallId: callId.malformed,
    kind: "edit", title: "patch", status: "failed" });
  assert.equal(await readFile(invocation, "utf8"), command + "\n", "Bash must not be replayed");
  await assert.rejects(access(join(workspace, newFile)), { code: "ENOENT" });
  await assert.rejects(access(join(workspace, otherFile)), { code: "ENOENT" });
  console.log(`OpenCode SDK ${sdkVersion}: Desktop received the nonzero Bash receipt; denied tool returned to the model; checkpoint saved.`);
} finally {
  clearTimeout(deadline);
  child?.kill();
  await exited?.catch(() => {});
  await rm(root, { recursive: true, force: true });
}
