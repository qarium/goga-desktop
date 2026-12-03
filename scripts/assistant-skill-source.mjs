// Compile the canonical SKILL.md prose to the existing legacy prompt/tool ABI.
// To update the generated JSON, edit the skills and run this script without --check.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { readOpenCodeSkillTree } from "../src/host/assistant/opencode-bundled-skills.mjs";

const resources = new URL("../resources/assistant/", import.meta.url);
const skill = (id) => new URL(`skills/${id}/SKILL.md`, resources);
const markers = /^<!-- compatibility:([\w.-]+) -->\n([\s\S]*?)\n<!-- \/compatibility -->$/gm;

function fragments(id, into) {
  for (const [, name, value] of readFileSync(skill(id), "utf8").matchAll(markers)) {
    if (into.has(name)) throw new Error(`Duplicate compatibility block: ${name}`);
    into.set(name, value);
  }
}

const sections = ["interview", "stages", "topology", "delivery"];
const contracts = ["storage", "assistantRouting", "handoff"];
const newPipelineGuidance = ["scope", "schemeReview", "interview", "approvedDelivery", "resume", "autonomous", "design"];

// Compatibility with the old channel's private tool input schemas. These
// clauses deliberately name only legacy tools/fields on the legacy route.
const adaptations = {
  pipelineReference: [[
    "interchangeable file formats.",
    "interchangeable file formats. See [worked pipeline/workflow pair](pipeline-workflow.md).",
  ]],
  "section.interview": [
    ["Use `question`", "Use ask_desktop_user"],
    ["apply the artifact placement rule", "apply the storage rule above"],
  ],
  "section.delivery": [[
    "Show both parts of the scheme in visible chat, then call `question` once.\nAsk one decision about both named parts. Approval confirms only what was",
    "In ask_desktop_user put the scheme in context, not in the short prompt.\nUse binary with options [] and allowCustom true. Yes confirms only what was",
  ]],
  "contract.storage": [
    ["Allow a custom answer for", "Set allowCustom: true for"],
    ["Use native options with a `label` and `description` for all three named choices below. Keep each locator verbatim when translating the labels:",
      "Copy ALL THREE option IDs and locators below; keep the locators verbatim even when translating the labels:"],
  ],
  "authoring.newPipeline.scope": [[
    "A request to design a new Goga pipeline in ordinary language can apply from any screen. The screen alone never makes an unrelated request a pipeline task. Distinguish the deliverable: a request to create a new pipeline asks for a pipeline definition, not just a discussion; it need not use the word ‘file’.",
    "In a Goga Pipelines context, a request to design a repeatable process in ordinary language means author a NEW Goga pipeline even when the user never says ‘pipeline’. Distinguish the deliverable: a request to create that process in the Pipelines catalog asks for a pipeline definition, not just a discussion; it need not use the word ‘file’.",
  ]],
  "authoring.newPipeline.schemeReview": [[
    "When questions are enabled, show both parts of the scheme in visible chat, then call `question` once. Emit the scheme as text in that same assistant message so it accompanies the card. The single decision must explicitly name Process and Supporting assistants; offer approval of both or request for changes.",
    'When ask_desktop_user is available, put the scheme in its separate Markdown context, ask a short question explicitly naming both parts, and use mode "binary" with options [] and allowCustom true.',
  ]],
  "authoring.newPipeline.interview": [["Use the native `question` tool", "Use the Desktop question tool"]],
  "authoring.newPipeline.approvedDelivery": [[
    "Produce the agreed YAML and, only if the operation policy allows it, submit the native `patch` for a new `.goga/pipelines/<id>.yml` file. Let Desktop handle the separate Approve / Reject; approval of the scheme does not authorize writing. If the operation cannot be offered, explain the blocker without another tool or path.",
    "Produce the agreed YAML now and submit the file action in this turn, rather than saying the scheme is approved or offering to create a file later.",
  ]],
};

function compile() {
  const byName = new Map();
  fragments("goga-pipeline-yaml", byName);
  fragments("goga-pipeline-create", byName);
  const take = (name) => {
    let value = byName.get(name);
    if (!value?.trim()) throw new Error(`Missing compatibility block: ${name}`);
    byName.delete(name);
    for (const [native, legacy] of adaptations[name] ?? []) {
      const index = value.indexOf(native);
      if (index === -1 || index !== value.lastIndexOf(native))
        throw new Error(`Expected one channel-specific clause in compatibility block: ${name}`);
      value = value.replace(native, legacy);
    }
    return value;
  };
  const pairs = (keys, read) => Object.fromEntries(keys.map((key) => [key, read(key)]));
  const guide = {
    sections: pairs(sections, (section) => {
      let text = take("section." + section);
      if (section === "topology") {
        const artifacts = "### 4. Specify the artifacts";
        if (!text.includes(artifacts)) throw new Error("Missing artifact section");
        text = text.replace(artifacts, take("authoring.anchorReuse") + "\n\n" + artifacts);
      }
      return text.split("\n");
    }),
    contract: pairs(contracts, (rule) => take("contract." + rule)),
  };
  const guidance = pairs(
    ["pipeline", "pipelineReference", ...newPipelineGuidance.map((key) => "authoring.newPipeline." + key),
      "authoring.checkPipeline"],
    take,
  );
  if (byName.size) throw new Error(`Unknown compatibility block(s): ${[...byName.keys()].join(", ")}`);
  return {
    "pipeline-authoring.generated.json": guide,
    "pipeline-guidance.generated.json": guidance,
  };
}

const args = process.argv.slice(2);
const check = args.length === 1 && args[0] === "--check";
if (args.length && !check) throw new Error("Usage: node scripts/assistant-skill-source.mjs [--check]");
const tree = await readOpenCodeSkillTree(fileURLToPath(new URL("skills", resources)));
if (!tree) throw new Error("Missing bundled assistant skills");
const generated = { ...compile(), "bundled-skills.generated.json": tree.skills };
for (const [file, value] of Object.entries(generated)) {
  const expected = JSON.stringify(value, null, 2) + "\n";
  const destination = new URL(file, resources);
  if (existsSync(destination) && readFileSync(destination, "utf8") === expected) continue;
  if (check) {
    console.error(`Outdated ${file}; run node scripts/assistant-skill-source.mjs`);
    process.exitCode = 1;
  } else writeFileSync(destination, expected);
}
