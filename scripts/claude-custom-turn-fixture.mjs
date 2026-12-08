// The only simulated boundary is the remote Anthropic provider. ACP, tools,
// permissions, Git working copy and the saved Desktop transcript are real.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { lstat, readFile } from "node:fs/promises";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

const marker = "DOCKERFILE_READ_FIXTURE";
export const initial = "FROM scratch\n# " + marker + "\n";
const insertion = "# approved through native Bash";
const output = "NATIVE_BASH_OUTPUT";
const finalText = "Native fixture complete.";
// Real diagram scripts cross the old 16 KiB preview limit. The write is at the
// very end: neither preview truncation nor an early execution may pass this check.
const note = " процесса: показать диаграмму\n";
const diagramNotes = "# 🧑‍💼:" + note + ("# Стадия" + note).repeat(279);
const command = diagramNotes + `"$GD_GOGA_BIN" pipeline postmortems:review --info || exit $?; printf '%s\\n' '${insertion}' >> Dockerfile; rc=$?; pwd; printf '${output} status=%s\\n' "$rc"; exit "$rc"`;
assert.ok(Buffer.byteLength(command) > 16 * 1024);
const git = (dir, ...args) => execFileSync("/usr/bin/git", ["-C", dir, ...args], { encoding: "utf8" });

function reply(packet, step) {
  const header = { type: "message", id: "msg_goga_" + (step?.id ?? "done"), role: "assistant",
    model: packet.model, usage: { input_tokens: 48, output_tokens: 0 }, stop_reason: null, stop_sequence: null };
  const block = step ? { type: "tool_use", ...step } : { type: "text", text: finalText };
  const reason = step ? "tool_use" : "end_turn";
  if (!packet.stream) return Response.json({ ...header, content: [block], stop_reason: reason });
  const event = (type, fields = {}) => "event: " + type + "\ndata: " + JSON.stringify({ type, ...fields }) + "\n\n";
  return new Response([
    event("message_start", { message: { ...header, content: [] } }),
    event("content_block_start", { index: 0, content_block: step ? { ...block, input: {} } : { type: "text", text: "" } }),
    event("content_block_delta", { index: 0, delta: step ? { type: "input_json_delta", partial_json: JSON.stringify(step.input) } : { type: "text_delta", text: finalText } }),
    event("content_block_stop", { index: 0 }), event("message_delta", { delta: { stop_reason: reason, stop_sequence: null }, usage: { output_tokens: 5 } }), event("message_stop"),
  ].join(""), { headers: { "content-type": "text/event-stream" } });
}

export function createCustomTurn({ cwd, project }) {
  const file = path.join(cwd, "Dockerfile");
  const skill = "goga-demonstration", deniedFile = "external-denied-diagram.html";
  const external = path.join(project, deniedFile), privateContent = "<html>private external fixture</html>";
  const steps = [
    ["read", "Read", { file_path: file }],
    ["grep", "Grep", { path: file, pattern: marker, output_mode: "content" }],
    ["reject", "Bash", { command, description: "Apply fixture change" }],
    ["approve", "Bash", { command, description: "Apply fixture change" }],
    ["skill", "Skill", { skill: "goga-desktop:" + skill }],
    ["external", "Write", { file_path: external, content: privateContent }],
  ].map(([id, name, input]) => ({ id: "toolu_native_" + id, name, input }));
  let finish = false, failure, bashGrants = 0;
  const seen = new Set(), grants = new Set();
  const report = { results: [], decisions: [], commandBytes: Buffer.byteLength(command) };
  const state = async (changed) => {
    await assert.rejects(lstat(external), { code: "ENOENT" }, "Unapproved external file was written");
    assert.equal(await readFile(file, "utf8"), initial + (changed ? insertion + "\n" : ""), "Unexpected Dockerfile contents");
    assert.equal(git(cwd, "status", "--porcelain", "--untracked-files=all"), changed ? " M Dockerfile\n" : "", "Unexpected working-copy changes");
    assert.equal(git(cwd, "diff", "--cached", "--name-only"), "", "Unexpected staged change");
    assert.equal(await readFile(path.join(project, "Dockerfile"), "utf8"), initial, "Original project changed");
  };
  return {
    report,
    async respond(packet, foreground) {
      if (!foreground) return reply(packet);
      try {
        assert.ok(steps.every(step => packet.tools?.some(t => t.name === step.name)), "Provider did not receive the native tool catalogue");
        const results = packet.messages.filter(m => m.role === "user").flatMap(m => Array.isArray(m.content) ? m.content : []).filter(b => b.type === "tool_result");
        assert.deepEqual(results.map(b => b.tool_use_id), steps.slice(0, results.length).map(s => s.id), "Missing, extra, or replayed native tool");
        for (let i = 0; i < results.length; i++) {
          const b = results[i];
          if (seen.has(b.tool_use_id)) continue;
          const text = typeof b.content === "string" ? b.content : JSON.stringify(b.content);
          if (i < 2) assert.ok(!b.is_error && text.includes(marker), "Native " + steps[i].name + " did not return the fixture");
          if (i === 2) assert.ok(b.is_error && bashGrants === 1 && !text.includes(output + " status=0"), "Bash Reject was not delivered");
          if (i === 3) assert.ok(text.includes("PROJECT_DOCKER_PATH_OK"), "Native Bash did not resolve the synthetic project Docker");
          if (i === 3) assert.ok(!b.is_error && text.includes(cwd) && text.includes(output + " status=0"), "Bash did not return its topic cwd and actual stdout");
          if (i === 4) assert.ok(!b.is_error, "Native Skill did not load the packaged skill");
          if (i === 5) assert.ok(b.is_error, "Native Write to an external path was not refused");
          await state(i >= 3);
          seen.add(b.tool_use_id);
          report.results.push(steps[i].name + (i === 2 ? ":rejected" : i === 5 ? ":outside-workspace" : ":ok"));
        }
        finish = results.length === steps.length;
        return reply(packet, steps[results.length]);
      } catch (err) {
        failure ??= err;
        return Response.json({ type: "error", error: { type: "invalid_request_error", message: "Fixture assertion failed" } }, { status: 400 });
      }
    },
    async exercise(assistant, chat, token, prompt) {
      await state(false);
      let settled = false;
      const task = assistant.send(chat.handle, chat.generation, prompt, token).finally(() => { settled = true; });
      task.catch(() => {});
      const until = Date.now() + 90_000;
      try {
        while (!settled) {
          if (failure) throw failure;
          assert.ok(Date.now() < until, "Timed out waiting for native tool/permission: " + JSON.stringify(report));
          for (const card of await assistant.permissions(chat.handle, chat.generation)) {
            if (grants.has(card.id)) continue;
            grants.add(card.id);
            assert.equal(card.label, "bash", "Unexpected user-facing permission card");
            assert.equal(card.bashPreview, "command");
            assert.equal(card.detail, "Working directory: " + JSON.stringify(cwd) + "\n\n" + command);
            assert.equal(card.automatic, undefined);
            assert.ok(++bashGrants <= 2, "Duplicate approval request");
            await state(false);
            report.decisions.push(bashGrants === 1 ? "Reject" : "Approve");
            await assistant.decide(chat.handle, chat.generation, card.id, bashGrants === 2);
          }
          await sleep(25);
        }
        if (failure) throw failure;
        const answer = await task;
        assert.ok(finish && seen.size === steps.length, "Native round trip did not finish: " + JSON.stringify(report));
        assert.equal(bashGrants, 2);
        await state(true);
        assert.ok(answer.messages.some(m => m.role === "assistant" && m.text.includes(finalText)), "Missing completed assistant reply");
        report.patch = git(cwd, "diff", "--unified=0", "--no-ext-diff", "--", "Dockerfile").split("\n").filter(l => /^[-+](?![-+])/.test(l));
        assert.deepEqual(report.patch, ["+" + insertion]);
      } finally {
        if (!settled) {
          await assistant.cancel(chat.handle, chat.generation, token).catch(() => {});
          await task.catch(() => {});
        }
      }
    },
    saved(chat) {
      const rows = chat.messages.filter(m => m.role === "assistant").at(-1)?.toolActivity ?? [];
      report.savedTools = rows.map(r => [r.name, r.state]);
      assert.deepEqual(rows.map(r => r.name), ["read", "grep", "bash", "bash", "skill", "file.edit"], "Persisted Tools did not contain the native calls in order: " + JSON.stringify(report.savedTools));
      assert.ok(rows.slice(0, 2).every(r => r.state === "completed"));
      assert.ok(rows[0].argument?.includes("Dockerfile"), "Native Read path missing from Tools");
      assert.ok(rows[1].argument?.includes(marker), "Native Grep query missing from Tools");
      const [loaded, denied] = rows.slice(-2);
      assert.equal(loaded.state, "completed");
      assert.equal(loaded.argument, skill);
      assert.equal(loaded.receipt, undefined, "Instructions must not be retained in Tools");
      assert.equal(denied.state, "failed");
      assert.equal(denied.argument, deniedFile);
      assert.deepEqual(JSON.parse(denied.receipt ?? "{}"), {operation:"file.edit",tool:"Write",path:deniedFile,reason:"outside-workspace"});
      assert.ok(!JSON.stringify([loaded,denied]).includes(privateContent) && !JSON.stringify(denied).includes(external));
      report.namedSkill = loaded.argument;
      report.externalWrite = "outside-workspace (before approval)";
      const shell = rows.filter(r => r.name === "bash");
      assert.equal(shell.length, 2);
      assert.notEqual(shell[0].state, "completed");
      assert.equal(shell[1].state, "completed");
      const receipt = JSON.parse(shell[1].receipt ?? "{}");
      assert.equal(receipt.operation, "bash");
      assert.equal(receipt.workingDirectory, cwd);
      assert.ok(receipt.output?.includes(output + " status=0"), "The command's actual stdout/exit status is missing from Tools");
      if (receipt.exitCode !== undefined) assert.equal(receipt.exitCode, 0);
      assert.ok(receipt.output?.includes("PROJECT_DOCKER_PATH_OK"), "Missing configured Docker output from the Bash receipt");
      report.projectDockerInPath = true;
      report.commandExitStatus = 0; // printed by the shell, not inferred from ACP's "completed" status
      report.structuredExitCode = receipt.exitCode ?? null;
    },
  };
}
