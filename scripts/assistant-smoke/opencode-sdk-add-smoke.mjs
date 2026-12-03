// Opt-in worker smoke: node opencode-sdk-add-smoke.mjs <worker.mjs> <SDK node_modules> [Bun executable]
// Use trusted local build inputs. The parent supplies synthetic model responses;
// there is no Desktop, account, network request, or host checkout in the fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { access, copyFile, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";

const [workerArg, modulesArg, bunArg, ...extraArgs] = process.argv.slice(2);
if (!workerArg || !modulesArg || extraArgs.length) {
  console.error("Usage: node opencode-sdk-add-smoke.mjs <worker.mjs> <SDK node_modules> [Bun executable]");
  process.exit(2);
}
const [worker, modules] = await Promise.all([realpath(workerArg), realpath(modulesArg)]);
const bun = await realpath(bunArg ?? join(modules, "@oven/bun-darwin-aarch64/bin/bun"));
const { version: sdkVersion } = JSON.parse(await readFile(join(modules, "@opencode/sdk/package.json"), "utf8"));
const model = "gpt-6.1-sol";
const marker = "Synthetic OpenCode add smoke";
const answer = "Synthetic add fixture settled.";
const newFile = ".goga/pipelines/reviewed.yml";
const callId = { read: "smoke_read", patch: "smoke_patch" };
const tool = (name, input) => ({
  type: "function_call", id: "fc_" + callId[name], call_id: callId[name],
  name, arguments: JSON.stringify(input), status: "completed",
});

let responseCount = 0;
function modelResponse(output, inputTokens = 25) {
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
    usage: { input_tokens: inputTokens, output_tokens: 5, total_tokens: inputTokens + 5 } } });
  return Buffer.from(events.map(e => "event: " + e.type + "\ndata: " + JSON.stringify(e) + "\n\n").join(""));
}

async function run(testCase) {
  const { action, targetExists, absolute, pipelineInfo = false, contextWindowTokens } = testCase;
  const root = await mkdtemp("/private/tmp/goga-oc-sdk-turn-");
  let child, exited, deadline;
  try {
    const owned = join(root, "owned"), home = join(owned, "home"), workspace = join(owned, "workspace");
    const database = join(owned, "state", "opencode.db");
    const entry = join(root, "worker.mjs");
    for (const dir of [owned, home, workspace, dirname(database)]) await mkdir(dir, { mode: 0o700 });
    await mkdir(join(workspace, ".goga/pipelines"), { recursive: true, mode: 0o700 });
    const file = join(workspace, newFile);
    const text = "name: fixture\n---\n- name: test\n  title: reviewed\n  prompt: |\n    Synthetic data only.\n";
    const presented = absolute ? file : newFile;
    const patchText = ["*** Begin Patch", "*** Add File: " + presented, ...text.trimEnd().split("\n").map(l => "+" + l), "*** End Patch"].join("\n");
    if (targetExists) await writeFile(file, "", { mode: 0o600 });
    const sibling = join(root, "sibling.yml");
    await writeFile(sibling, "neighbor remains unchanged\n", { mode: 0o600 });
    await copyFile(worker, entry);
    await symlink(modules, join(root, "node_modules"));
    child = spawn(bun, [entry], { cwd: workspace, env: {
      HOME: home, CFFIXED_USER_HOME: home, PATH: "/usr/bin:/bin",
      XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
      GOGA_OPEN_CODE_WORKSPACE: workspace, GOGA_OPEN_CODE_DATABASE: database,
      ...(pipelineInfo && { GOGA_OPEN_CODE_SHELL: "/bin/bash" }),
    }, stdio: ["pipe", "pipe", "pipe"] });
    exited = once(child, "close");
    child.stderr.resume();
    child.stdin.on("error", () => {});
    deadline = setTimeout(() => child.kill("SIGKILL"), 22_000);
    const send = frame => child.stdin.write(JSON.stringify(frame) + "\n");
    let session, rounds = 0, reads = 0, asks = 0, streamed = "", patchResult, stopReason, checkpoint = false;
    send({ type: "start", model, shell: pipelineInfo, exa: false, web: false, workspaceTools: true,
      ...(pipelineInfo && { pipelineInfo: true }), ...(contextWindowTokens && { contextWindowTokens }) });
    for await (const line of createInterface({ input: child.stdout })) {
      const frame = JSON.parse(line);
      if (frame.type === "ready") {
        session = frame.sessionId;
        send({ type: "prompt", content: [{ type: "text", text: marker }] });
      } else if (frame.type === "fetch") {
        assert.equal(frame.url, "https://model.goga.invalid/v1/responses");
        assert.equal(frame.method, "POST");
        const request = JSON.parse(frame.body);
        if (contextWindowTokens) assert.doesNotMatch(frame.body, /You MUST summarize the conversation/,
          "A reported 48K model request fits the qualified 128K context without early compaction");
        let reply = "Synthetic title";
        if (frame.body.includes(marker) && request.tools?.length) {
          const rules = request.input.filter(p => p.type === "message" && p.role === "developer")
            .map(p => JSON.stringify(p.content)).join("\n");
          assert.match(rules, /After a requested change succeeds/i, "The post-write model turn needs a convergence policy");
          assert.match(rules, /most direct available check/i);
          assert.match(rules, /do not repeat equivalent reads or searches/i);
          assert.match(rules, /separate what changed from what remains unverified/i);
          if (pipelineInfo) {
            assert.ok(request.tools.flatMap(item => item.tools ?? [item]).some(item => item.name === "shell"));
            assert.match(rules, /native `shell` tool.*goga pipeline <name> --info/i);
            assert.match(rules, /does not execute stages/i);
          } else assert.doesNotMatch(rules, /goga pipeline <name> --info/, "Do not advertise a check when shell is unavailable");
          switch (++rounds) {
            case 1:
              assert.ok(request.tools.flatMap(item => item.tools ?? [item]).some(item => item.name === "patch"));
              reply = tool("patch", { patchText });
              break;
            case 2: {
              const results = request.input.filter(i => i.type === "function_call_output" && i.call_id === callId.patch);
              assert.equal(results.length, 1, "exactly one terminal tool result should be fed to the model");
              const result = results[0].output;
              assert.match(JSON.stringify(result), action === "approve" ? /Success.*A.*reviewed.yml/ : /Desktop did not run this tool/);
              reply = pipelineInfo ? tool("read", { path: newFile }) : answer;
              break;
            }
            case 3: {
              assert.equal(pipelineInfo, true);
              const result = request.input.find(i => i.type === "function_call_output" && i.call_id === callId.read)?.output;
              assert.match(JSON.stringify(result), /Synthetic data only/);
              reply = answer;
              break;
            }
            default: assert.fail("Unexpected additional model request");
          }
        }
        const body = modelResponse(reply, contextWindowTokens && reply?.call_id === callId.patch ? 48_000 : 25);
        send({ type: "fetchHead", id: frame.id, status: 200, contentType: "text/event-stream" });
        send({ type: "fetchChunk", id: frame.id, base64: body.toString("base64") });
        send({ type: "fetchEnd", id: frame.id });
      } else if (frame.type === "permission") {
        assert.equal(++asks, 1);
        assert.ok(!targetExists, "a blank existing file must not present an Add approval");
        assert.equal(frame.request.sessionId, session);
        const call = frame.request.toolCall;
        const logical = "/lab/project/" + newFile;
        assert.equal(call.toolCallId, callId.patch);
        assert.equal(call.kind, "edit");
        assert.equal(call.title, logical);
        assert.deepEqual(call.locations, [{ path: logical }]);
        assert.deepEqual(call.content, [{ type: "diff", path: logical, newText: text }]);
        assert.deepEqual(call.rawInput, { patchText: patchText.replace("*** Add File: " + presented, "*** Add File: " + (absolute ? logical : newFile)) });
        assert.deepEqual(frame.request.options.map(o => o.optionId), ["once", "reject"]);
        await assert.rejects(access(file), { code: "ENOENT" });
        send({ type: "decision", id: frame.id, allow: action === "approve", ...(action === "deny" && { reason: "unavailable" }) });
      } else if (frame.type === "update") {
        const update = frame.notice.update;
        if (update.sessionUpdate === "agent_message_chunk") streamed += update.content.text;
        if (update.sessionUpdate === "tool_call_update" && update.toolCallId === callId.patch) patchResult = update;
      } else if (frame.type === "workspaceRead") {
        assert.equal(patchResult?.status, "completed", "This read happens after the approved write");
        assert.deepEqual(frame, { type: "workspaceRead", sessionId: session }, "Progress never includes file contents or paths");
        reads++;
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
    assert.equal(rounds, pipelineInfo ? 3 : 2);
    assert.equal(reads, pipelineInfo ? 1 : 0);
    assert.equal(asks, Number(!targetExists));
    assert.equal(streamed, answer);
    assert.equal(stopReason, "end_turn");
    assert.equal(checkpoint, true);
    if (action === "approve") {
      assert.equal(patchResult?.status, "completed");
      assert.equal(await readFile(file, "utf8"), text);
    } else if (targetExists) {
      assert.equal(await readFile(file, "utf8"), "");
    } else await assert.rejects(access(file), { code: "ENOENT" });
    assert.equal(await readFile(sibling, "utf8"), "neighbor remains unchanged\n");
    return { action, targetExists, absolute, pipelineInfo, contextWindowTokens, asks, reads, rounds, checkpoint };
  } finally {
    clearTimeout(deadline);
    child?.kill();
    await exited?.catch(() => {});
    await rm(root, { recursive: true, force: true });
  }
}
const cases = [
  { action: "approve", targetExists: false, absolute: false },
  { action: "approve", targetExists: false, absolute: true },
  { action: "approve", targetExists: false, absolute: false, pipelineInfo: true, contextWindowTokens: 128_000 },
  { action: "deny", targetExists: false, absolute: false },
  { action: "deny", targetExists: true, absolute: false },
];
for (const testCase of cases) console.log(JSON.stringify({ sdkVersion, ...await run(testCase) }));
