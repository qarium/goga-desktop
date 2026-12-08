import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { parseAllDocuments } from "yaml";

const project = new URL("../../", import.meta.url);
const read = (path) => readFileSync(new URL(path, project), "utf8");
const json = (path) => JSON.parse(read(path));
const resource = (path) => read("resources/assistant/" + path);
const skill = (id) => resource("skills/" + id + "/SKILL.md");
const examples = (body) =>
  [...body.matchAll(/^```yaml\n([\s\S]*?)^```$/gm)].map(([, source]) =>
    parseAllDocuments(source).map((doc) => {
      assert.deepEqual(doc.errors, []);
      return doc.toJS();
    })
  );

test("the canonical entries advertise the YAML dependency and only the native tools", () => {
  const registry = json("resources/assistant/skills/registry.json");
  assert.deepEqual(registry.skills.map(({ id }) => id), ["goga-pipeline-yaml", "goga-pipeline-create", "goga-git-conflict-resolution", "goga-demonstration"]);
  assert.deepEqual(registry.skills[0].dependencies, []);
  assert.equal(registry.skills[1].dependencies[0].id, "goga-pipeline-yaml");
  for (const { id } of registry.skills) {
    assert.match(skill(id), new RegExp("^---\\nname: " + id + "\\ndescription: [^\\n]+\\n---\\n"));
    assert.doesNotMatch(skill(id), /ask_desktop_user|read_pipeline_authoring_guide|propose_assistant_action|create_project_pipeline|allowCustom/);
  }
});

test("the canonical skill catalog associates screens without changing task triggers", () => {
  const { skills } = json("resources/assistant/skills/registry.json");
  assert.deepEqual(skills.map(({ id, relatedSources }) => [id, relatedSources]), [
    ["goga-pipeline-yaml", ["pipeline-catalog", "pipeline-file"]],
    ["goga-pipeline-create", ["pipeline-catalog"]],
    ["goga-git-conflict-resolution", ["git-conflict"]],
    ["goga-demonstration", undefined],
  ]);
});

test("the demonstration skill uses only the scoped address and the bundled Playwright client", () => {
  const body = skill("goga-demonstration");
  assert.match(body, /use the already available Shell or Bash/i);
  assert.ok(body.includes('ELECTRON_RUN_AS_NODE=1 "$GD_PLAYWRIGHT_NODE"'));
  assert.ok(body.includes("require(process.env.GD_PLAYWRIGHT_CORE).chromium"));
  assert.match(body, /connectOverCDP\(process\.env\.GD_DEMO_CDP/);
  assert.ok(body.includes("require(process.env.GD_PLAYWRIGHT_CONNECT).connectClaudeDemo()"));
  assert.match(body, /If any is missing[\s\S]{0,180}do not guess a port/i);
  assert.match(body, /Never print[\s\S]{0,90}\$GD_DEMO_CDP/);
  assert.doesNotMatch(body, /https?:\/\/|wss?:\/\/|\b(?:npx|npm install)\b|\.launch\(/);
});

test("the conflict skill uses the actual Git operation and verifies the draft and index separately", () => {
  const body = skill("goga-git-conflict-resolution");
  assert.match(body, /rebase/i);
  assert.match(body, /unavailable[\s\S]*?empty/i);
  assert.match(body, /working tree[\s\S]*?index/i);
  assert.match(body, /Plan[\s\S]*?read-only/i);
  assert.match(body, /Continue[\s\S]*?Abort[\s\S]*?publish/i);
  assert.match(body, /attached[\s\S]{0,80}optional/i);
  assert.match(body, /Bash[\s\S]*?git status --short/);
  assert.match(body, /git ls-files -u -- <path>/);
  for (const stage of [1, 2, 3]) assert.ok(body.includes('git show ":' + stage + ':<path>"'));
  assert.match(body, /stage[\s\S]{0,240}separate[\s\S]{0,180}git add -- <path>/i);
  assert.match(body, /Leave[\s\S]{0,150}Continue[\s\S]{0,220}user/i);
  assert.doesNotMatch(body, /\b(?:git_conflict|resolve_git_conflict|git\.resolve_conflict)\b/);
});

test("conflict screen guidance works without a badge or bespoke tools", () => {
  const guidance = json("resources/assistant/guidance.json");
  assert.match(guidance["changes.conflict"], /badge[\s\S]{0,100}optional/i);
  assert.match(guidance.conflict, /Bash[\s\S]*?git status --short/);
  assert.match(guidance.conflict, /git ls-files -u -- <path>/);
  assert.match(guidance.conflict, /git add -- <path>[\s\S]{0,170}separate/i);
  assert.match(guidance.conflict, /[Cc]ontinue[\s\S]{0,60}[Aa]bort[\s\S]{0,160}user/);
  for (const card of ["git", "conflict", "changes.conflict"]) {
    assert.doesNotMatch(guidance[card], /\b(?:git_conflict|resolve_git_conflict|git\.resolve_conflict)\b/);
  }
});

test("the authoring skill gates YAML and tools on the displayed two-part scheme", () => {
  const create = skill("goga-pipeline-create");
  assert.match(create, /show both parts[\s\S]*then call `question` once/i);
  assert.match(create, /no YAML[\s\S]*explicitly approves the latest displayed scheme/i);
  assert.match(create, /Autonomous[\s\S]*do not call the question tool/);
  assert.match(create, /Establish the goal and acceptance criteria before discussing stages/);
  assert.match(create, /use native options with a `label` and `description`/i);
  assert.doesNotMatch(create, /option IDs/);
  assert.match(create, /design only → stop at the scheme; draft → return YAML without writing; create →/);
  assert.match(create, /`patch`/);
  assert.match(create, /goga-pipeline-yaml/);
  const [pipelineOwned, portable, overlay] = examples(create);
  assert.equal(pipelineOwned.length, 2);
  assert.equal(portable.length, 2);
  assert.equal(overlay.length, 1);
  const { prompt, assistants } = pipelineOwned[1][0];
  assert.match(prompt, /^input: [^\n]+\noutput: [^\n]+\n\n/);
  const [helper] = Object.keys(assistants);
  assert.ok(prompt.includes("@" + helper));
  assert.match(assistants[helper].prompt, /^Return [^\n]+\n$/);
  assert.doesNotMatch(assistants[helper].prompt, /input:|output:/);
  assert.equal(portable[1][0].assistants, undefined);
  assert.equal(overlay[0].stages[portable[1][0].name].assistants["project-reader"].when, "message");
});

test("the YAML skill covers both body shapes, reuse, and layer boundaries", () => {
  const yaml = skill("goga-pipeline-yaml");
  for (const text of [ "two YAML segments", "List body (phases)", "Mapping body (stages)",
    "depends_on", "anchors", "Merge is shallow", "Header `roles`", "before_script",
    "Known output spellings", "Wrong layer", "AFM consumes", '"$GD_GOGA_BIN" pipeline \'<name>\' --info',
    "Do not use `eval`" ]) {
    assert.ok(yaml.includes(text), `missing ${text}`);
  }
  assert.doesNotMatch(yaml, /# Author a new Goga pipeline|## Project history|## Git/);
});

test("legacy JSON snapshots are generated deterministically from the Markdown sources", () => {
  assert.doesNotThrow(() => execFileSync(process.execPath,
    [new URL("scripts/assistant-skill-source.mjs", project).pathname, "--check"],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  const guidance = json("resources/assistant/guidance.json");
  assert.equal(guidance.pipeline, undefined);
  assert.equal(guidance.pipelineReference, undefined);
  assert.equal(guidance["authoring.newPipeline.schemeReview"], undefined);
  const legacy = json("resources/assistant/pipeline-guidance.generated.json");
  assert.match(legacy.pipeline, /No leading document marker/);
  assert.match(legacy["authoring.newPipeline.schemeReview"], /ask_desktop_user.*mode "binary"/);
  const guide = json("resources/assistant/pipeline-authoring.generated.json");
  assert.deepEqual(Object.keys(guide.sections), ["interview", "stages", "topology", "delivery"]);
  assert.ok(guide.sections.interview.some((line) => line.includes("ask_desktop_user")));
  assert.match(guide.contract.storage, /single-choice.*allowCustom: true/);
});
