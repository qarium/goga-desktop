// Opt-in project environment and output masking smoke: node opencode-sdk-project-shell-smoke.mjs <worker.mjs> <SDK node_modules> [Bun executable]
// Use trusted local build inputs. The parent supplies synthetic model responses;
// there is no Desktop, account, network request, or user checkout in the fixture.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setTimeout as wait } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

const [workerArg, modulesArg, bunArg, ...extraArgs] = process.argv.slice(2);
if (!workerArg || !modulesArg || extraArgs.length) {
  console.error("Usage: node opencode-sdk-project-shell-smoke.mjs <worker.mjs> <SDK node_modules> [Bun executable]");
  process.exit(2);
}
const [worker, modules] = await Promise.all([realpath(workerArg), realpath(modulesArg)]);
const bun = await realpath(bunArg ?? join(modules, "@oven/bun-darwin-aarch64/bin/bun"));
const { version: sdkVersion } = JSON.parse(await readFile(join(modules, "@opencode/sdk/package.json"), "utf8"));
const model = "gpt-6.1-sol";
const marker = "Synthetic OpenCode project shell smoke";
const answer = "I verified the synthetic stages.";
const command = '"$GD_GOGA_BIN" pipeline task-summary --info';
const deny = 'printf forbidden > never-ran';
const tool = (command, id) => ({
  type: "function_call", id: "fc_" + id, call_id: id,
  name: "shell", arguments: JSON.stringify({ command }), status: "completed",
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


// Native OpenCode uses the same inbox and tool loop for Qwen's Chat
// Completions transport as for Codex's Responses transport.
function qwenResponse(output) {
  const call=typeof output!=="string" && {index:0,id:output.call_id,type:"function",
    function:{name:output.name,arguments:output.arguments}};
  const frames=[{delta:{role:"assistant",...(call?{tool_calls:[call]}:{content:output})},finish_reason:null},
    {delta:{},finish_reason:call?"tool_calls":"stop"}];
  return frames.map(choice=>"data: "+JSON.stringify({id:"chatcmpl-"+(++responseCount),object:"chat.completion.chunk",
    created:1,model,choices:[{index:0,...choice}]})+"\n\n").join("")+"data: [DONE]\n\n";
}

const root = await mkdtemp(join(await realpath(tmpdir()), "goga-sdk-project-shell-smoke-"));
const entry = join(root, "worker.mjs");
try {
  await copyFile(worker, entry);
  await symlink(modules, join(root, "node_modules"));
  // Run Desktop's actual transport; only the model backend is simulated.
  const bundle = join(root, "transport.mjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../../src/host/assistant/opencode-sdk-transport.ts", import.meta.url))],
    bundle: true, platform: "node", format: "esm", outfile: bundle,
  });
  const { connectOpenCodeSdkWorker } = await import(pathToFileURL(bundle).href);
  for (const scenario of ["project", "topic", "qwen", "auto", "cancel"]) {
    const privateRoot = join(root, "worker-state-" + scenario);
    const home = join(privateRoot, "home");
    const workspace = join(root, "work", scenario);
    const database = join(privateRoot, "state", "opencode.db");
    const helpers = join(workspace, "configured helpers [lab]");
    const configuredGoga = join(helpers, "goga");
    const invocation = join(workspace, "actual-invocation");
    const secret = "GogaLab-" + scenario + "-секрет-value";
    const stderrSecret = "GogaLab-" + scenario + "-stderr-value";
    const secrets = [secret, stderrSecret, "AAAB", "AABX"];
    // Use exact literals only for the assertions; the command sees them as environment.
    function masked(data) {
      const raw = Buffer.isBuffer(data) ? data : Buffer.from(data);
      assert.ok(secrets.every(value => !raw.includes(value)) &&
        (scenario !== "cancel" || !raw.includes("GogaLab-cancel-")), "synthetic secret appeared at a worker boundary");
    }
    await mkdir(home, { recursive: true, mode: 0o700 });
    await mkdir(dirname(database), { mode: 0o700 });
    await mkdir(helpers, { recursive: true, mode: 0o700 });
    await writeFile(join(helpers, "goga-lab-helper"), "#!/bin/sh\nprintf 'stages: collect publish\\n'\n",
      { mode: 0o700 });
    await writeFile(configuredGoga, [
      "#!/bin/bash",
      '[ "$#" = 3 ] && [ "$1 $2 $3" = "pipeline task-summary --info" ] || exit 96',
      '[ "$PWD" = "$PROJECT_EXPECTED_CWD" ] && [ -z "$GOGA_OPEN_CODE_DATABASE" ] || exit 95',
      '[ -n "$PROJECT_SECRET" ] && [ -n "$OTHER_SECRET" ] || exit 94',
      'if [ "$PROJECT_SCOPE" = cancel ]; then',
      '  printf "%s" "${PROJECT_SECRET:0:15}"; printf started > actual-invocation',
      '  while :; do /bin/sleep 1; done',
      'fi',
      // Write one logical secret in two chunks on stdout, interleaved with
      // stderr, and similarly split the stderr secret. Both streams also carry
      // ordinary text after a secret, including a final non-newline fragment.
      'printf "%s" "${PROJECT_SECRET:0:9}"; /bin/sleep 0.07',
      'printf "diagnostic %s" "${OTHER_SECRET:0:12}" >&2; /bin/sleep 0.07',
      'printf "%s\n" "${PROJECT_SECRET:9}"; /bin/sleep 0.07',
      'printf "%s\n" "${OTHER_SECRET:12}" >&2; /bin/sleep 0.07',
      'goga-lab-helper || exit 93',
      'printf "\nOverlap: A"; /bin/sleep 0.07; printf "AABX!\n"',
      'printf "scope=%s; partial=AAA" "$PROJECT_SCOPE"',
      'printf "%s\n" "$1 $2 $3" > actual-invocation',
      'exit "$PROJECT_EXIT"', '',
    ].join("\n"), { mode: 0o700 });
    const child = spawn(bun, [entry], { cwd: workspace, env: {
      HOME: home, CFFIXED_USER_HOME: home, PATH: "/usr/bin:/bin",
      XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data"),
      XDG_CACHE_HOME: join(home, "cache"), XDG_STATE_HOME: join(home, "state"),
      GOGA_OPEN_CODE_WORKSPACE: workspace, GOGA_OPEN_CODE_DATABASE: database, GOGA_OPEN_CODE_SHELL: "/bin/bash",
    }, stdio: ["pipe", "pipe", "pipe"] });
    const exited = once(child, "close");
    const stderr = [];
    child.stderr.on("data", chunk => stderr.push(chunk));
    child.stdin.on("error", () => {});
    const deadline = setTimeout(() => child.kill("SIGKILL"), 30_000);
    try {
      const activity = [];
      let rounds = 0, asks = 0, text = "", followUp;
      const addition = "Consider this correction before your second model step.";
      const session = await connectOpenCodeSdkWorker(child, {
        type: "start", model, direct: true, shell: true, exa: false, web: false,
        ...(scenario==="qwen" && {modelProtocol:"chat-completions"}),
        ...(scenario==="auto" && {auto:true}),
        projectShell: { env: {
          GD_GOGA_BIN: configuredGoga, PATH: helpers + ":/usr/bin:/bin",
          PROJECT_EXPECTED_CWD: workspace, PROJECT_SCOPE: scenario,
          PROJECT_SECRET: secret, OTHER_SECRET: stderrSecret, PROJECT_EXIT: scenario === "topic" ? "17" : "0",
          OVERLAP_A: "AAAB", OVERLAP_B: "AABX",
        }, secrets },
      }, {
        signal: new AbortController().signal,
        async fetch(frame) {
          assert.equal(frame.url,"https://model.goga.invalid/v1/"+(scenario==="qwen"?"chat/completions":"responses"));
          assert.equal(frame.method, "POST");
          masked(frame.body);
          const request = JSON.parse(frame.body);
          let reply = "Synthetic title";
          if (frame.body.includes(marker) && request.tools?.length) {
            switch (++rounds) {
              case 1:
                assert.match(frame.body, /GD_GOGA_BIN/);
                assert.ok(!frame.body.includes(configuredGoga), "prompt must not contain the configured executable value");
                reply = tool(command, "project_shell");
                break;
              case 2: {
                if(scenario!=="cancel" && scenario!=="auto"){
                  const users=(request.input??request.messages).filter(item=>item.role==="user" && JSON.stringify(item.content).includes(addition));
                  assert.equal(users.length,1,"one actual user message delivered before the second model step");
                }
                const output = request.input?.find(i => i.type === "function_call_output" && i.call_id === "project_shell")?.output ?? request.messages?.find(i=>i.role==="tool" && i.tool_call_id==="project_shell")?.content;
                const body = JSON.stringify(output ?? "");
                assert.match(body, /stages: collect publish/);
                assert.match(body, /diagnostic/);
                assert.ok(body.includes(`scope=${scenario}`));
                assert.match(body, /Overlap: \[redacted\]!/);
                assert.match(body, /partial=\[redacted\]/);
                assert.equal(body.match(/\[redacted\]/g)?.length, 4);
                reply = scenario==="auto" ? answer : tool(deny, "deny_shell");
                break;
              }
              case 3:
                reply = answer;
                break;
              default: assert.fail("Unexpected additional model request");
            }
          }
          return new Response(scenario==="qwen"?qwenResponse(reply):modelResponse(reply), { headers: { "content-type": "text/event-stream" } });
        },
      });
      const turn = session.prompt([{ type: "text", text: marker }], {
        update({ update }) {
          masked(JSON.stringify(update));
          if (update.sessionUpdate === "agent_message_chunk") text += update.content.text;
          if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") activity.push(update);
        },
        async approve(request) {
          masked(JSON.stringify(request));
          const expected = ++asks === 1 ? command : deny;
          assert.equal(request.toolCall.rawInput.command, expected);
          assert.equal(request.toolCall.rawInput.workdir, workspace);
          if (asks === 1) await assert.rejects(access(invocation), { code: "ENOENT" });
          else { assert.equal(asks, 2); return false; }
          if (scenario !== "cancel" && scenario !== "auto") {
            // The approval is still open: input must not count as a decision,
            // must not fork the prompt, and must reach the very next model step.
            followUp = session.steer("second-user-message",[{type:"text",text:addition}]);
            void followUp.catch(()=>{});
            const observed=new DatabaseSync(database,{readOnly:true});
            try {
              const pending=observed.prepare("SELECT 1 FROM session_inbox WHERE delivery='steer' AND instr(payload,?)>0");
              const until=Date.now()+5000;
              while(!pending.get(addition) && Date.now()<until) await wait(10);
              assert.ok(pending.get(addition),"SDK must admit the clarification while the original vote is still pending");
              await assert.rejects(access(invocation),{code:"ENOENT"});
            } finally {observed.close();}
          }
          return { activate() {} };
        },
      });
      if (scenario === "cancel") {
        const started = (async () => {
          for (let attempt = 0; attempt < 100; attempt++) {
            if (await access(invocation).then(() => true, () => false)) return true;
            await wait(30);
          }
          return false;
        })();
        assert.equal(await Promise.race([turn.then(() => false), started]), true, "Bash did not start");
        await session.cancel();
      }
      const { stopReason } = await turn;
      if (scenario === "cancel") {
        assert.equal(stopReason, "cancelled");
        assert.equal(rounds, 1);
        assert.equal(asks, 1);
        await session.checkpoint();
        child.stdin.end();
        assert.deepEqual(await exited, [0, null]);
        const files = await readdir(privateRoot, { recursive: true, withFileTypes: true });
        for (const file of files) if (file.isFile()) masked(await readFile(join(file.parentPath, file.name)));
        masked(Buffer.concat(stderr));
        continue;
      }
      assert.equal(stopReason, "end_turn");
      if (scenario!=="auto") assert.equal(await followUp,"accepted");
      await session.checkpoint();
      child.stdin.end();
      assert.deepEqual(await exited, [0, null]);
      assert.equal(rounds, scenario==="auto"?2:3);
      // Native permission still reaches the host once. The signed-app gate
      // verifies that Desktop settles that decision in Auto without a click.
      assert.equal(asks, scenario==="auto"?1:2);
      assert.equal(text, answer);
      const shown=activity.find(entry=>entry.toolCallId==="project_shell" && entry.sessionUpdate==="tool_call_update")?.rawOutput;
      assert.deepEqual(shown?.metadata,{exit:scenario==="topic"?17:0});
      assert.match(shown?.output,/stages: collect publish/);
      assert.equal(await readFile(invocation, "utf8"), "pipeline task-summary --info\n");
      await assert.rejects(access(join(workspace, "never-ran")), { code: "ENOENT" });
      const files = await readdir(privateRoot, { recursive: true, withFileTypes: true });
      for (const file of files) if (file.isFile()) masked(await readFile(join(file.parentPath, file.name)));
      masked(Buffer.concat(stderr));
    } finally {
      clearTimeout(deadline);
      child.kill();
      await exited.catch(() => {});
    }
  }
  console.log(`OpenCode SDK ${sdkVersion}: project and topic Bash environment, output masking, native approvals, exit codes, Responses/Chat-Completions in-turn steering and cancellation passed.`);
} finally {
  await rm(root, { recursive: true, force: true });
}
