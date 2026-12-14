import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { access, link, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import {
  copyAssistantModules,
  copyPackagedOpenCodeSDK,
  preserveVendorCode,
} from "../assistant-package.mjs";
import { openCodeSearchFiles, sealOpenCodeSDKAssets, stageOpenCodeSDKAssets } from "../stage-opencode-sdk-assets.mjs";
import { parseOpenCodeSkillAssets } from "../../src/host/assistant/opencode-bundled-skills.mjs";

test("published adapter executable integrity is verified before signing", async () => {
  const temp = await mkdtemp(
    path.join(await realpath(os.tmpdir()), "desktop-adapter-build-"),
  );
  try {
    const dir = path.join(
      temp,
      "dist-electron/assistant-runtimes/codex/node_modules/@agentclientprotocol/codex-acp/dist",
    );
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, "index.js"), "not the pinned adapter");
    const app = path.join(temp, "Test.app");
    await assert.rejects(
      copyAssistantModules(app, temp, "arm64"),
      /integrity check failed/,
    );
    const resources = path.join(app, "Contents/Resources/assistant-runtimes");
    assert.equal(
      preserveVendorCode(
        app,
        path.join(resources, "opencode/node_modules/vendor"),
      ),
      true,
    );
    assert.equal(
      preserveVendorCode(
        app,
        path.join(resources, "claude/node_modules/private"),
      ),
      false,
    );
    assert.equal(
      preserveVendorCode(
        app,
        path.join(resources, "codex/node_modules-other/untrusted"),
      ),
      false,
    );
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("pins non-Mach-O guest resources for only the outer bundle seal", () => {
  const app = path.resolve("Synthetic.app");
  const root = path.join(app, "Contents", "Resources", "assistant-runtimes");
  assert.equal(preserveVendorCode(app, path.join(root, "opencode-guest", "opencode-linux-arm64.tar.gz")), true);
  assert.equal(preserveVendorCode(app, path.join(root, "opencode-guest", "opencode-guest-bootstrap.py")), true);
  assert.equal(preserveVendorCode(app, path.join(root, "opencode-guest", "unexpected.bin")), false);
  assert.equal(preserveVendorCode(app, path.join(root, "opencode-guest-other", "opencode-linux-arm64.tar.gz")), false);
});


test("packages a pre-sealed SDK only when its exact digest is embedded in Main", async () => {
  const temp = await mkdtemp(path.join(await realpath(os.tmpdir()),"desktop-sdk-bundle-"));
  const staged = path.join(temp,"dist-electron","assistant-runtimes","opencode-sdk-arm64");
  const app = path.join(temp,"Test.app");
  const compiledMain = path.join(temp,"dist-electron","index.cjs");
  const stagedFiles = ["worker.mjs","opencode-shell-client","node_modules/@oven/bun-darwin-aarch64/bin/bun",
    "bin/rg","bin/COPYING","bin/LICENSE-MIT","bin/UNLICENSE","bin/PCRE2-LICENSE"];
  const digest = text => createHash("sha256").update(text).digest("hex");
  const manifest = JSON.stringify({sdk:"2.4.1",bun:"1.3.14",arch:"arm64",
    files:stagedFiles.map(path => ({path,sha256:digest(path)}))});
  const hash = createHash("sha256").update(manifest).digest("hex");
  try {
    await mkdir(staged,{recursive:true});
    await writeFile(path.join(staged,"integrity.json"),manifest);
    assert.equal(await copyPackagedOpenCodeSDK(app,temp),false);
    for (const name of stagedFiles) {
      await mkdir(path.dirname(path.join(staged,name)),{recursive:true});
      await writeFile(path.join(staged,name),name);
    }
    await writeFile(compiledMain,'var desktopNativeOpenCodeManifestSHA = "' + "b".repeat(64) + '";\n');
    await assert.rejects(copyPackagedOpenCodeSDK(app,temp),/integrity check failed/);
    await writeFile(compiledMain,'var unrelated, desktopNativeOpenCodeManifestSHA;\n    desktopNativeOpenCodeManifestSHA = "' + hash + '";\n');
    await writeFile(path.join(staged,"worker.mjs"),"tampered");
    await assert.rejects(copyPackagedOpenCodeSDK(app,temp),/integrity check failed/);
    await writeFile(path.join(staged,"worker.mjs"),"worker.mjs");
    const parent = path.join(app,"Contents","Resources","assistant-runtimes");
    const outside = path.join(temp,"unrelated");
    await mkdir(path.dirname(parent),{recursive:true});
    await mkdir(outside);
    await symlink(outside,parent);
    await assert.rejects(copyPackagedOpenCodeSDK(app,temp),/Invalid packaged SDK resource parent/);
    await rm(parent);
    await mkdir(parent);
    await writeFile(path.join(staged,"bin/rg"),"tampered");
    await assert.rejects(copyPackagedOpenCodeSDK(app,temp),/integrity check failed/);
    await writeFile(path.join(staged,"bin/rg"),"bin/rg");
    assert.equal(await copyPackagedOpenCodeSDK(app,temp),true);
    const target = path.join(parent,"opencode-sdk-arm64");
    assert.equal(await readFile(path.join(target,"integrity.json"),"utf8"),manifest);
    assert.equal(preserveVendorCode(app,path.join(target,"opencode-shell-client")),true);
    assert.equal(preserveVendorCode(app,path.join(target + "-other","opencode-shell-client")),false);
  } finally { await rm(temp,{recursive:true,force:true}); }
});

const skillId = "fixture-skill";
const skillPath = skillId + "/SKILL.md";
const skillBody = "---\nname: fixture-skill\ndescription: Only for synthetic test tasks.\n---\n# Instructions\n";
const skill = {id:skillId,when:"Test the verified SKU.",dependencies:[]};
const registry = skills => JSON.stringify({version:1,skills});
async function skillFixture(run) {
  const temp = await mkdtemp(path.join(await realpath(os.tmpdir()),"desktop-sdk-skills-"));
  const resources = path.join(temp,"dist-electron"), modules = path.join(temp,"node_modules");
  const staged = path.join(resources,"assistant-runtimes","opencode-sdk-arm64");
  const worker = path.join(temp,"worker.mjs"), shell = path.join(temp,"shell"), ripgrep = path.join(temp,"ripgrep");
  const skills = path.join(temp,"skills");
  const app = path.join(temp,"Test.app"), parent = path.join(app,"Contents/Resources/assistant-runtimes");
  try {
    const files = {
      "node_modules/@opencode/sdk/package.json": '{"name":"@opencode/sdk","version":"2.4.1"}',
      "node_modules/@oven/bun-darwin-aarch64/package.json": '{"name":"@oven/bun-darwin-aarch64","version":"1.3.14"}',
      "node_modules/@oven/bun-darwin-aarch64/bin/bun": "fake Bun",
      "worker.mjs": "export {}",
      "shell": "fake shell",
      "skills/registry.json": registry([skill]),
      ["skills/" + skillPath]: skillBody,
      ...Object.fromEntries(openCodeSearchFiles.map(file => ["ripgrep/" + file,file])),
    };
    for (const [relative,body] of Object.entries(files)) {
      const file = path.join(temp,relative);
      await mkdir(path.dirname(file),{recursive:true});
      await writeFile(file,body);
    }
    await mkdir(resources);
    await mkdir(parent,{recursive:true});
    await run({temp,staged,app,parent,skills,resources,
      stage:() => stageOpenCodeSDKAssets({modules,worker,resources,shell,ripgrep,skills})});
  } finally { await rm(temp,{recursive:true,force:true}); }
}

test("seals and packages the registry and exact registered skill files only in native builds", () =>
  skillFixture(async ({stage,staged,resources,app,parent,temp}) => {
    const {manifestSha256} = await stage();
    const raw = JSON.parse(await readFile(path.join(staged,"integrity.json"),"utf8"));
    const rows = raw.files.filter(row => row.path.startsWith("skills/"));
    assert.deepEqual(rows.map(row => row.path),["skills/" + skillPath,"skills/registry.json"]);
    assert.equal(rows[0].sha256,createHash("sha256").update(skillBody).digest("hex"));
    const target = path.join(parent,"opencode-sdk-arm64");
    assert.equal(await copyPackagedOpenCodeSDK(app,temp),false);
    await assert.rejects(access(target),{code:"ENOENT"});
    await writeFile(path.join(resources,"index.cjs"),'var desktopNativeOpenCodeManifestSHA = "' + manifestSha256 + '";\n');
    assert.equal(await copyPackagedOpenCodeSDK(app,temp),true);
    assert.equal(await readFile(path.join(target,"skills",skillPath),"utf8"),skillBody);
    assert.equal(await readFile(path.join(target,"skills/registry.json"),"utf8"),registry([skill]));
  }));

test("staging permits an explicitly empty registry", () =>
  skillFixture(async ({stage,staged,skills}) => {
    await writeFile(path.join(skills,"registry.json"),registry([]));
    await rm(path.join(skills,skillId),{recursive:true});
    await stage();
    assert.equal(await readFile(path.join(staged,"skills/registry.json"),"utf8"),registry([]));
  }));

test("seals screen associations and binds them as immutable registry metadata", () =>
  skillFixture(async ({stage,staged,skills}) => {
    const file = path.join(skills,"registry.json");
    const sources = ["pipeline-catalog","pipeline-file","workflow-catalog","profile-catalog","git-conflict"];
    const data = registry([{...skill,relatedSources:sources}]);
    await writeFile(file,data);
    await stage();
    const sealed = await readFile(path.join(staged,"skills/registry.json"));
    const installed = new Map([
      ["skills/registry.json",sealed],
      ["skills/" + skillPath,Buffer.from(skillBody)],
    ]);
    assert.equal(sealed.toString("utf8"),data);
    const [parsed] = parseOpenCodeSkillAssets(installed);
    assert.deepEqual(parsed.relatedSources,sources);
    assert.ok(Object.isFrozen(parsed.relatedSources));
    installed.set("skills/registry.json",Buffer.from(registry([skill])));
    assert.equal(Object.hasOwn(parseOpenCodeSkillAssets(installed)[0],"relatedSources"),false);
  }));

test("rejects unknown, duplicated or malformed screen associations", () =>
  skillFixture(async ({stage,skills}) => {
    for (const relatedSources of [
      ["pipeline-catalog","pipeline-catalog"], ["project-other"], [42], "pipeline-file", null,
    ]) {
      await writeFile(path.join(skills,"registry.json"),registry([{...skill,relatedSources}]));
      await assert.rejects(stage(),/invalid related screen sources/);
    }
  }));

for (const [name,damage] of [
  ["an unknown dependency", folder => writeFile(path.join(folder,"registry.json"),registry([
    {...skill,dependencies:[{id:"missing",when:"When required."}]},
  ]))],
  ["a duplicate ID", folder => writeFile(path.join(folder,"registry.json"),registry([skill,skill]))],
  ["a leading number in the ID", async folder => {
    await rename(path.join(folder,skillId),path.join(folder,"1-example"));
    await writeFile(path.join(folder,"1-example/SKILL.md"),skillBody.replaceAll(skillId,"1-example"));
    await writeFile(path.join(folder,"registry.json"),registry([{...skill,id:"1-example"}]));
  }],
  ["a formatting control in routing metadata", folder => writeFile(path.join(folder,"registry.json"),
    registry([{...skill,when:"Explain \u202e example."}]))],
  ["a formatting control in the skill description", folder => writeFile(path.join(folder,skillPath),
    skillBody.replace("synthetic","synth\u200detic"))],
  ["a routing condition over its UTF-8 byte limit", folder => writeFile(path.join(folder,"registry.json"),
    registry([{...skill,when:"я".repeat(121)}]))],
  ["a non-UTF-8 skill", folder => writeFile(path.join(folder,skillPath),Buffer.concat([
    Buffer.from(skillBody),Buffer.from([0xff]),
  ]))],
  ["a skill over its byte limit", folder => writeFile(path.join(folder,skillPath),skillBody + "x".repeat(64*1024))],
  ["path traversal in the ID", folder => writeFile(path.join(folder,"registry.json"),registry([{...skill,id:"../skill"}]))],
  ["a missing registry", folder => rm(path.join(folder,"registry.json"))],
  ["a missing skill", folder => rm(path.join(folder,skillPath))],
  ["an undeclared file", folder => writeFile(path.join(folder,skillId,"extra.md"),"spurious")],
  ["an undeclared directory", folder => mkdir(path.join(folder,"extra"))],
  ["a mismatched front matter name", folder => writeFile(path.join(folder,skillPath),skillBody.replace("name: fixture-skill","name: other"))],
  ["a symlinked file", async folder => {
    const file = path.join(folder,skillPath);
    const external = path.join(path.dirname(folder),"elsewhere");
    await writeFile(external,skillBody);
    await rm(file);
    await symlink(external,file);
  }],
  ["a hardlinked file", folder => link(path.join(folder,skillPath),path.join(path.dirname(folder),"alias"))],
  ["a symlinked skill directory", async folder => {
    const external = path.join(path.dirname(folder),"elsewhere");
    await mkdir(external);
    await writeFile(path.join(external,"SKILL.md"),skillBody);
    await rm(path.join(folder,skillId),{recursive:true});
    await symlink(external,path.join(folder,skillId));
  }],
]) {
  test("rejects " + name + " in the staged skill source", () =>
    skillFixture(async ({stage,staged,skills}) => {
      await damage(skills);
      await assert.rejects(stage(),/bundled OpenCode skill/i);
      await assert.rejects(access(staged),{code:"ENOENT"});
    }));
}

test("rejects post-seal skill substitution or extras before copying the SDK into an app", () =>
  skillFixture(async ({stage,staged,resources,app,parent,temp}) => {
    const {manifestSha256} = await stage();
    await writeFile(path.join(resources,"index.cjs"),'var desktopNativeOpenCodeManifestSHA = "' + manifestSha256 + '";\n');
    const file = path.join(staged,"skills",skillPath);
    const original = await readFile(file);
    await rm(file);
    await writeFile(file,skillBody.replace("# Instructions","# Unauthorized"));
    await assert.rejects(copyPackagedOpenCodeSDK(app,temp),/bundled OpenCode skill/i);
    await rm(file);
    await writeFile(file,original);
    const extra = path.join(staged,"skills/stray.md");
    await writeFile(extra,"unregistered");
    await assert.rejects(sealOpenCodeSDKAssets(staged),/bundled OpenCode skill/i);
    await assert.rejects(copyPackagedOpenCodeSDK(app,temp),/bundled OpenCode skill/i);
    await assert.rejects(access(path.join(parent,"opencode-sdk-arm64")),{code:"ENOENT"});
  }));

test("packaging does not accept a case variant of the sealed skills directory", () =>
  skillFixture(async ({stage,staged,resources,app,temp}) => {
    const {manifestSha256} = await stage();
    await writeFile(path.join(resources,"index.cjs"),'var desktopNativeOpenCodeManifestSHA = "' + manifestSha256 + '";\n');
    const original = path.join(staged,"skills"), second = path.join(staged,"substitute");
    await rename(original,second);
    await rename(second,path.join(staged,"Skills"));
    await assert.rejects(copyPackagedOpenCodeSDK(app,temp),/bundled OpenCode skill/i);
  }));
