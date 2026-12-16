/** End-to-end with the shipped pure native compiler; entirely synthetic fixtures. */
import assert from "node:assert/strict";
import { build } from "esbuild";
import {
  mkdtemp,
  readFile,
  writeFile,
  rm,
  mkdir,
  readdir,
  realpath,
  cp,
} from "node:fs/promises";
import os from "node:os";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { createRequire } from "node:module";
const scratch = await mkdtemp(
  path.join(await realpath(os.tmpdir()), "processes-qualify-"),
);
try {
  const outfile = path.join(scratch, "adapter.cjs");
  await build({
    entryPoints: [fileURLToPath(new URL("../../src/host/processes-preview.ts", import.meta.url))],
    bundle: true,
    platform: "node",
    format: "cjs",
    outfile,
    logLevel: "silent",
  });
  const { executeProcessPreview, runProcessPreview, listProcessSources } =
    createRequire(import.meta.url)(outfile);
  const runtime =
    process.argv[2] || path.resolve("dist-electron/processes-runtime");
  if (process.argv[2])
    Object.defineProperty(process, "resourcesPath", {
      value: path.dirname(path.resolve(runtime)),
      configurable: true,
    });
  const pipelineText =
    "name: Readable title\ndescription: Synthetic fixture\n---\n- name: collect\n  title: Collect\n  prompt: Base\n";
  const workflowText = `profile: checks
prompt: Header
stages:
  collect:
    prompt: "Collect for {{ team }}"
{% macro check(name) %}
  check_{{ name | lower }}:
    title: Check {{ name }}
    prompt: Do check {{ name }}.
    after: [collect]
{% endmacro %}
{% if enabled and checks %}
extend:
{% for name in checks %}
{{ check(name) }}
{% endfor %}
{% endif %}
`;
  const req = {
    pipelineText,
    workflowText,
    workflowName: "sample",
    profileDocName: "checks",
    profileOrigin: "project",
    profileText: "team: Demo\nenabled: true\nchecks: [API, UI]\n",
  };
  // A Goga workflow may reference an assistant delivered by pipeline.amend_workflow.
  // Static preview cannot claim whether that provider exists, nor may it execute it.
  const attachments = (binding, wfSuffix = "", overrides = {}) => executeProcessPreview(runtime, {
    ...req,
    workflowText: "profile: checks\nstages:\n  collect:\n    prompt: Collect for {{ team }}\n" +
      binding.split("\n").filter(Boolean).map(line => "    " + line + "\n").join("") + wfSuffix,
    ...overrides,
  });
  const useSymbol = "assistants:\n  wb-band:\n    when: message";
  const deferred = await attachments(useSymbol);
  assert.equal(deferred.status, "ready", JSON.stringify(deferred));
  assert.deepEqual(deferred.deferredAssistants, [{stage:"collect", name:"wb-band"}]);
  assert.deepEqual(deferred.stages.map(s => s.id), ["collect"]);
  assert.equal(deferred.profileName, "checks");
  assert.match(deferred.stages[0].fields.description, /Collect for Demo/);
  assert.ok(!("assistants" in deferred.stages[0].fields));
  const looped = await attachments("loop: 2\n" + useSymbol, "", {
    pipelineText: pipelineText + "- name: finish\n  title: End\n  prompt: End.\n",
  });
  assert.equal(looped.status, "ready", JSON.stringify(looped));
  assert.deepEqual(looped.deferredAssistants, [{
    stage: "collect", name: "wb-band", stageIds: ["collect-1", "collect-2"],
  }]);
  assert.deepEqual(looped.stages.at(-1).dependsOn, ["collect-2"]);
  assert.ok(!JSON.stringify(looped.stages).includes("wb-band"));
  const skipped = await attachments("skip: true\n" + useSymbol, "", {
    pipelineText: pipelineText + "- name: finish\n  title: End\n  prompt: End.\n",
  });
  assert.equal(skipped.status, "ready", JSON.stringify(skipped));
  assert.equal(skipped.deferredAssistants, undefined);
  assert.deepEqual(skipped.stages.map(s => s.id), ["finish"]);
  // Native catalog, inline + local pipeline declarations are not external:
  // no lossy shortcut for known assistants even when another ref is deferred.
  const catalog = "\nassistants:\n  declared-helper:\n    prompt: Real catalog instruction.\n";
  const mixed = await attachments(useSymbol + "\n  declared-helper:\n    when: start", catalog);
  assert.equal(mixed.status, "ready", JSON.stringify(mixed));
  assert.deepEqual(mixed.deferredAssistants, [{stage:"collect", name:"wb-band"}]);
  assert.match(JSON.stringify(mixed.stages[0].fields.assistants), /Real catalog instruction/);
  assert.doesNotMatch(JSON.stringify(mixed.stages), /wb-band/);
  const inline = await attachments(useSymbol + "\n  inline-helper:\n    when: start\n    prompt: Real inline instruction.");
  assert.match(JSON.stringify(inline.stages[0].fields.assistants), /Real inline instruction/);
  assert.deepEqual(inline.deferredAssistants, [{stage:"collect", name:"wb-band"}]);
  const local = await attachments(useSymbol, "", {
    pipelineText: pipelineText + "  assistants:\n    wb-band:\n      when: message\n      prompt: Local instruction.\n",
  });
  assert.equal(local.status, "ready", JSON.stringify(local));
  assert.equal(local.deferredAssistants, undefined);
  assert.match(JSON.stringify(local.stages[0].fields.assistants), /Local instruction/);
  for (const [test, result, diagnostic] of [
    ["wrong when", await attachments(useSymbol.replace("message", "never")), /when must/],
    ["absent when", await attachments(useSymbol.replace("when: message", "gate: false")), /when is required/],
    ["invalid skip", await attachments(useSymbol.replace("when: message", "skip: true")), /skip targets/],
    ["script body", await attachments(useSymbol, "", {pipelineText:pipelineText.replace("prompt: Base", "script: echo hello")}), /assistant is forbidden on a script/],
    ["planning body", await attachments(useSymbol, "", {pipelineText:pipelineText + "  roles: [planner]\n"}), /assistant is forbidden on a planning-only/],
    ["broken graph edge", await attachments(useSymbol, "\nextend:\n  another:\n    title: Other\n    prompt: More.\n    after: [absent]\n"), /unknown stage name.*after: absent/],
    ["invalid bound catalog", await attachments(useSymbol, "\nassistants:\n  declared-helper:\n    agent: custom\n"), /neither prompt nor skills/],
  ]) {
    assert.equal(result.status, "error", test + ": " + JSON.stringify(result));
    assert.match(result.diagnostic.message, diagnostic, test);
    assert.equal(result.deferredAssistants, undefined, "no fabricated binding receipt on error: " + test);
  }
  console.log("Verified stock compiler validation and structural projection for unbound stage attachments, including expanded and skipped stages.");
  let r = await executeProcessPreview(runtime, req);
  assert.equal(r.status, "ready", JSON.stringify(r));
  assert.deepEqual(
    r.stages.map((s) => s.id),
    ["collect", "check_api", "check_ui"],
  );
  assert.deepEqual(r.baseStageIds, ["collect"]);
  // Only unconditionally emitted template text is an authoring address;
  // the stage prompt includes a scalar expression, the macro emits other stages.
  assert.deepEqual(r.workflowLiteralLines, [[0, 5]]);
  const mixedEndings = await executeProcessPreview(runtime, {
    ...req,
    workflowText: "prompt: |\n     hello\r     hello\r     hello\r\nstages: {collect: {prompt: Look}}\n{% if false %}\nstages: {collect: {prompt: Look}}\n{% endif %}\n",
  });
  assert.equal(mixedEndings.status, "ready");
  assert.deepEqual(mixedEndings.workflowLiteralLines, []);
  assert.match(r.stages[0].fields.description, /Collect for Demo/);
  assert.match(r.stages[0].fields.prompt, /Base/);
  assert.deepEqual(r.stages[1].dependsOn, ["collect"]);
  for (const [enabled, checks, expected] of [
    [true, "[UI]", ["collect", "check_ui"]],
    [false, "[UI]", ["collect"]],
  ]) {
    r = await executeProcessPreview(runtime, {
      ...req,
      profileText: `team: Other\nenabled: ${enabled}\nchecks: ${checks}\n`,
    });
    assert.equal(r.status, "ready", JSON.stringify(r));
    assert.deepEqual(
      r.stages.map((s) => s.id),
      expected,
    );
  }
  r = await executeProcessPreview(runtime, {
    ...req,
    workflowText: "{% if x %}\n",
  });
  assert.equal(r.diagnostic.space, "workflow");
  assert.equal(r.status, "error");
  r = await executeProcessPreview(runtime, {
    ...req,
    workflowText: "prompt: [\n",
  });
  assert.equal(r.diagnostic.space, "rendered-workflow");
  assert.equal(r.status, "error");
  const project = path.join(scratch, "project");
  const home = path.join(scratch, "home");
  for (const d of [project, home])
    for (const k of ["workflows", "profiles", "pipelines"])
      await mkdir(path.join(d, ".goga", k), { recursive: true });
  const f = (root, k, name) => path.join(root, ".goga", k, name + ".yml");
  await writeFile(f(home, "pipelines", "sample"), pipelineText);
  await writeFile(f(project, "workflows", "sample"), workflowText);
  await writeFile(f(project, "profiles", "checks"), req.profileText);
  await writeFile(f(home, "profiles", "checks"), "broken: true\n");
  // Installation metadata is inspected; the selected binary itself is never invoked.
  const bin = path.join(scratch, "installation/bin/goga");
  const meta = path.join(
    scratch,
    "installation/lib/python3.13/site-packages/goga-2.1.6.dist-info",
  );
  await mkdir(path.dirname(bin), { recursive: true });
  await mkdir(meta, { recursive: true });
  await writeFile(
    bin,
    `#!${path.join(scratch, "installation/bin/python")}\nfrom goga.cli import app\n`,
  );
  await writeFile(path.join(meta, "METADATA"), "Name: goga\nVersion: 2.1.6\n");
  const ctx = { root: project, home, gogaBin: bin };
  assert.equal((await listProcessSources(ctx)).pipelines[0].origin, "home");
  r = await runProcessPreview(ctx, {
    pipeline: "sample",
    workflow: null,
    profile: null,
  });
  assert.equal(r.status, "ready", JSON.stringify(r));
  assert.equal(r.profileSource, "project");
  assert.equal(r.profileActivation, "workflow");
  assert.equal(r.appliedWorkflow, "sample");
  // The verified dev revision must render the entire same graph, including
  // the profile-fed workflow macro/loop, through the regular host entry point.
  const versionedRequest = {pipeline: "sample", workflow: null, profile: null};
  assert.deepEqual(r.stages.map(stage => stage.id), ["collect", "check_api", "check_ui"]);
  await rm(meta, { recursive: true });
  const devVersion = "2.1.5.dev24+gc2dd9814e";
  const devMeta = path.join(path.dirname(meta), "goga-" + devVersion + ".dist-info");
  await mkdir(devMeta);
  await writeFile(path.join(devMeta, "METADATA"), "Name: goga\nVersion: " + devVersion + "\n");
  assert.deepEqual(await runProcessPreview(ctx, versionedRequest), r);
  // Keep testing this actual selection for the other host scenarios below.
  // Selecting a differently named workflow compiles exactly that overlay (not
  // the namesake and not the bare pipeline); clearing it selects neither.
  const selectedText = "extend:\n  manual_review: {title: Review, prompt: Review manually., after: [collect]}\n";
  await writeFile(f(project, "workflows", "release-review"), selectedText);
  const selection = { pipeline: "sample", workflow: "release-review", profile: null };
  const selected = await runProcessPreview(ctx, selection);
  assert.equal(selected.status, "ready", JSON.stringify(selected));
  assert.equal(selected.appliedWorkflow, "release-review");
  assert.deepEqual(selected.stages.map(s => s.id), ["collect", "manual_review"]);
  for (const [invalid, expectedPhase] of [
    ["{% if mode %}\n", "render"],
    ["prompt: [\n", "workflow-yaml"],
    [selectedText.replace("after: [collect]", "after: [absent]"), "compile"],
  ]) {
    const rejected = await runProcessPreview(ctx, {
      ...selection, draftWorkflowName: selection.workflow, drafts: {workflow: invalid},
    });
    assert.equal(rejected.status, "error", JSON.stringify(rejected));
    assert.equal(rejected.diagnostic.phase, expectedPhase);
    assert.deepEqual(rejected.stages, [], "an incompatible selection must not return the bare graph");
  }
  const bare = await runProcessPreview(ctx, {...selection, workflow: ""});
  assert.equal(bare.status, "ready");
  assert.equal(bare.appliedWorkflow, null);
  assert.deepEqual(bare.stages.map(s => s.id), ["collect"]);
  await writeFile(
    f(home, "profiles", "nightly"),
    "team: Nightly\nenabled: true\nchecks: [UI]\n",
  );
  const ctxWithEnv = { ...ctx, envProfile: "nightly" };
  const envResult = await runProcessPreview(ctxWithEnv, {
    pipeline: "sample",
    workflow: null,
    profile: null,
  });
  assert.equal(envResult.profileActivation, "environment");
  assert.equal(envResult.profileSource, "home");
  assert.deepEqual(
    envResult.stages.map((x) => x.id),
    ["collect", "check_ui"],
  );
  const explicitResult = await runProcessPreview(ctxWithEnv, {
    pipeline: "sample",
    workflow: null,
    profile: "checks",
  });
  assert.equal(explicitResult.profileActivation, "explicit");
  assert.equal(explicitResult.profileSource, "project");
  assert.equal(explicitResult.stages.length, 3);

  r = await runProcessPreview(ctx, {
    pipeline: "sample",
    workflow: null,
    profile: null,
    draftProfileName: "checks",
    drafts: { profile: "team: Draft\nenabled: false\nchecks: []" },
  });
  assert.deepEqual(
    r.stages.map((s) => s.id),
    ["collect"],
  );
  assert.match(r.stages[0].fields.description, /Draft/);
  assert.equal(
    await readFile(f(project, "workflows", "sample"), "utf8"),
    workflowText,
  );
  assert.equal(
    await readFile(f(project, "profiles", "checks"), "utf8"),
    req.profileText,
  );
  assert.deepEqual(await readdir(project), [".goga"]);
  // A harmless boundary probe uses the exact same OS profile and binary, with
  // a synthetic worker. No secrets, external network or third-party targets.
  const probe = path.join(scratch, "isolated-worker");
  await cp(runtime, probe, { recursive: true });
  await writeFile(
    path.join(probe, "preview.py"),
    `import errno,json,os,socket,subprocess,sys
p=json.load(sys.stdin)
checks={}
def denied(key, op):
    try: op();checks[key]=False
    except PermissionError: checks[key]=True
denied("read-private",lambda:open(p["sentinel"]).read())
denied("write-project",lambda:open(p["target"],"w"))
denied("network",lambda:socket.create_connection(("127.0.0.1",1),0.25))
denied("process",lambda:subprocess.run(["/usr/bin/true"],check=True))
checks["clean_env"]=not os.environ.get("PROCESS_FIXTURE_PRIVATE")
print(json.dumps({"status":"ready","stages":[],"checks":checks}))
`,
  );
  const previous = process.env.PROCESS_FIXTURE_PRIVATE;
  try {
    process.env.PROCESS_FIXTURE_PRIVATE = "synthetic";
    const boundary = await executeProcessPreview(probe, {
      sentinel: f(project, "profiles", "checks"),
      target: path.join(project, "unexpected"),
    });
    assert.deepEqual(boundary.checks, {
      "read-private": true,
      "write-project": true,
      network: true,
      process: true,
      clean_env: true,
    });
  } finally {
    if (previous === undefined) delete process.env.PROCESS_FIXTURE_PRIVATE;
    else process.env.PROCESS_FIXTURE_PRIVATE = previous;
  }
  // Script stage contents are data even when the command would visibly modify a workspace.
  const script = await executeProcessPreview(runtime, {
    ...req,
    workflowText: null,
    pipelineText: pipelineText.replace(
      "prompt: Base",
      "script: touch " + path.join(project, "unexpected"),
    ),
  });
  assert.equal(script.stages[0].type, "script");
  assert.deepEqual(await readdir(project), [".goga"]);
  console.log(
    "Verified isolation (no workspace read/write, no network/child process, private env removed) and inert script stages.",
  );
  console.log(
    "Verified: native macro / loop / conditions, two profile origins, generated graph, source drafts, failures, no project writes.",
  );
} finally {
  await rm(scratch, { recursive: true, force: true });
}
