import { it, expect, vi } from "vitest";
import { isScalar, isSeq, parseAllDocuments } from "yaml";
import { link, lstat, mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withAssistantConflict } from "./helpers/assistant-topic-conflict";
import { assistantGuidance } from "../src/shared/assistant-guidance";
import { deferredActionTool } from "../src/host/assistant/deferred-actions";
import { assistantSystemPrompt } from "../src/host/assistant/system-prompt";
import { createProjectPipelineTool } from "../src/host/assistant/workspace-create-pipeline";
import { scopedMcpPermissions } from "../src/host/assistant/permission";
import { assistantExecutor } from "../src/host/assistant/tools";
import { pipelineAuthoringPolicy, pipelineAuthoringReference, readPipelineAuthoringSection } from "../src/host/assistant/pipeline-authoring";
import { mayUseAssistantTool } from "../src/host/assistant/execution-policy";
import { readAssistantWorkspace } from "../src/host/assistant/workspace-reader";

it("exposes artifact storage as a decision on the first interview page reached from Overview, before later lookups", () => {
  const entrance = pipelineAuthoringPolicy({ intent: "overview.file-tree", question: "Design a pipeline",
    attachments: [] }, true);
  expect(entrance).toMatch(/read_pipeline_authoring_guide.*interview/is);
  const page = readPipelineAuthoringSection();
  expect(page.section).toBe("interview");
  for (const text of ["goga history path -f", ".<process>/", "docs/"]) expect(page.guide).toContain(text);
  expect(page.guide).toMatch(/user[- ](?:defined|chosen|specified)|custom (?:path|location)|another (?:path|location)/i);
  const storageQuestion = page.guide.split(/\n\s*\n/).find(part => part.includes("goga history path -f"));
  expect(storageQuestion).toMatch(/single[- ]choice/i);
  expect(storageQuestion).toMatch(/allowCustom["']?\s*[:=]\s*true/);
  expect(page.guide).toMatch(/intermediate/i);
  expect(page.guide).toMatch(/final/i);
  expect(page.guide).toMatch(/delegat/i);
  expect(page.guide).toMatch(/no (?:persist|file)|(?:no|not|without) (?:a )?(?:durable|stored|persisted) artifact|in[- ]memory|ephemeral/i);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
  // A routine edit in an existing pipeline should not inherit the creation interview.
  expect(readPipelineAuthoringSection("edit").guide).not.toMatch(/artifact storage is an author decision/i);
});

it("requires input/output labels in stage prompts only and keeps helper prompts reply-only", () => {
  const page = readPipelineAuthoringSection("delivery");
  expect(page.guide).toMatch(/(?:every|each)[^.\n]{0,40}stage prompt[^.\n]{0,100}input:[^.\n]{0,40}output:/i);
  expect(page.guide).toMatch(/assistant prompts?[^.\n]{0,100}only[^.\n]{0,35}reply format/i);
  expect(page.guide).toMatch(/lowercase|lower-case|lower case/i);
  expect(page.guide).toMatch(/(?:translat|language)/i);
  expect(page.guide).toMatch(/not (?:new |top-level |YAML )*(?:DSL|YAML|schema) (?:keys|fields)|not .*?DSL keys/i);
  expect(page.guide).toMatch(/script[- ]only/i);
  expect(page.guide).toMatch(/skills[- ]only/i);
  expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(8192);
});

function authoringYaml(guide: string, title: string) {
  const fence = "```";
  const marker = "### " + title + "\n\n" + fence + "yaml\n";
  const sample = guide.split(marker)[1]?.split("\n" + fence)[0];
  expect(sample, title).toBeDefined();
  const docs = parseAllDocuments(sample!);
  expect(docs.every(({ errors }) => !errors.length)).toBe(true);
  return docs;
}

function expectStagePrompt(body: ReturnType<typeof parseAllDocuments>[number], owner: (string | number)[]) {
  const prompt = body.getIn([...owner, "prompt"], true);
  expect(isScalar(prompt) && prompt.type).toBe("BLOCK_LITERAL");
  expect(isScalar(prompt) && prompt.value).toMatch(/^input: [^\n]+\noutput: [^\n]+\n\n\S/);
  expect(body.hasIn([...owner, "input"])).toBe(false);
  expect(body.hasIn([...owner, "output"])).toBe(false);
}

function expectReplyPrompt(body: ReturnType<typeof parseAllDocuments>[number], owner: (string | number)[]) {
  const prompt = body.getIn([...owner, "prompt"], true);
  expect(isScalar(prompt) && prompt.type).toBe("BLOCK_LITERAL");
  expect(isScalar(prompt) && prompt.value).toMatch(/^Return [^\n]+\n?$/);
  expect(isScalar(prompt) && prompt.value).not.toMatch(/\b(?:input|output):/i);
}

it("gives the resumed creation turn a pipeline-owned helper and teaches its caller how to use it", () => {
  const policy = pipelineAuthoringPolicy({ intent: "project.document.catalog.pipeline",
    question: "Yes, use the approved design.", attachments: [] }, true);
  const docs = authoringYaml(policy, "Pipeline-owned example");
  expect(docs).toHaveLength(2);
  const [header, sample] = docs;
  expect(header.toJS()).toMatchObject({ name: expect.any(String), description: expect.any(String) });
  expect(isSeq(sample.contents)).toBe(true);
  const stage = sample.toJS()[0];
  const [helper] = Object.keys(stage.assistants);
  expect(stage.assistants[helper].when).toBe("message");
  expect(stage.prompt).toContain("@" + helper);
  expect(stage.prompt).toMatch(/wait for (?:its|the) matching reply/i);
  expectStagePrompt(sample, [0]);
  expectReplyPrompt(sample, [0, "assistants", helper]);
});

it("illustrates a portable pipeline and a workflow supplying the actual helper and route", () => {
  const { guide } = readPipelineAuthoringSection("delivery");
  const docs = authoringYaml(guide, "Workflow-owned base pipeline");
  expect(docs).toHaveLength(2);
  const stage = docs[1].toJS()[0];
  expectStagePrompt(docs[1], [0]);
  expect(stage.assistants).toBeUndefined();
  expect(stage.prompt).not.toMatch(/@[\w-]+/);
  expect(stage.prompt).toMatch(/route supplied by the workflow/i);

  const overlays = authoringYaml(guide, "Workflow-owned configuration");
  expect(overlays).toHaveLength(1);
  const overlay = overlays[0].toJS();
  const [helper] = Object.keys(overlay.assistants);
  expect(overlay.stages[stage.name].assistants[helper]).toMatchObject({ when: "message" });
  expect(overlay.stages[stage.name].prompt).toContain("Requirements:");
  expect(overlay.stages[stage.name].prompt).toContain("@" + helper);
  expectReplyPrompt(overlays[0], ["assistants", helper]);
});

it.each([false, true])("carries the chosen assistant ownership into creation and editing instructions (lookup: %s)", lookup => {
  const policy = pipelineAuthoringPolicy({ intent: "project.document.catalog.pipeline",
    question: "The workflow will configure assistants.", attachments: [] }, lookup);
  const review = policy.split(/\n\n/).find(part => part.startsWith("New pipeline scheme review:"));
  expect(review).toMatch(/pipeline-owned[^.\n]+workflow-owned/i);
  expect(policy).toMatch(/no (?:embedded )?assistants:[^.\n]+@/i);
  expect(readPipelineAuthoringSection("interview").guide).toMatch(/do not re-ask ownership/i);
  expect(readPipelineAuthoringSection("edit").guide).toMatch(/preserve[^.\n]{0,80}ownership/i);
  expect(readPipelineAuthoringSection("edit").guide).toMatch(/assistant prompts?[^.\n]{0,100}only[^.\n]{0,35}reply format/i);
  expect(readPipelineAuthoringSection("review").guide).toMatch(/helper prompts?[^.\n]{0,100}only[^.\n]{0,35}reply format/i);
});

it("does not make a new imperative in the latest message a prerequisite of either creation API", () => {
  const catalog = assistantGuidance("project.document.catalog.pipeline", []);
  for (const instructions of [catalog, createProjectPipelineTool.description, deferredActionTool.description]) {
    expect(instructions).not.toMatch(/write in the current message|only for a current, explicit request|action requested in this turn/i);
  }
  expect(assistantSystemPrompt([deferredActionTool])).toContain("unfinished task");
  expect(createProjectPipelineTool.description).toMatch(/approved the latest scheme/);
  expect(createProjectPipelineTool.description).toContain("agreed ownership");
  expect(createProjectPipelineTool.description).toMatch(/not for a design or draft request/);
  // Review of a pipeline design belongs to its playbook, not the workspace file tool.
  expect(deferredActionTool.description).not.toContain("approved the latest scheme");
  expect(deferredActionTool.description).toContain("exact workspace-relative path");
});

it.each([true, false])("supplies the new-pipeline scheme review even without a guide lookup (lookup available: %s)", lookup => {
  for (const [intent, autonomous] of [
    ["screen.help", false], ["project.document.catalog.pipeline", true], ["project.document.create", false],
  ] as const) {
    const policy = pipelineAuthoringPolicy({ intent, question: "Continue.", autonomous,
      attachments: [{ kind: "pipeline", title: "Pipelines", text: ".goga/pipelines/" }] }, lookup);
    const gate = policy.split("\n\n").find(part => part.startsWith("New pipeline scheme review:"));
    expect(gate).toBeDefined();
    for (const subject of ["stages", "artifacts", "assistants", "owning stage"])
      expect(gate).toContain(subject);
    expect(gate).toMatch(/explicitly approves the latest displayed scheme/);
    expect(gate).toMatch(/no YAML[^.]*proposal[^.]*write/i);
    expect(gate).toMatch(/revised scheme[^.]*again/i);
    expect(gate).toMatch(/ordinary chat reply/i);
  }
});

it.each([false, true])("requires approval of both the stage design and its servicing assistants in the opening policy (lookup: %s)", lookup => {
  // This screen gets the core rules rather than the full catalog guide. A
  // positive result must not depend on the model already having read a skill.
  const policy = pipelineAuthoringPolicy({ intent: "project.pipelines.help",
    question: "Design a process from the collected evidence.", attachments: [] }, lookup);
  const paragraphs = policy.split(/\n\s*\n/);
  const review = paragraphs.find(block =>
    /\b(?:both|two)\b/i.test(block) && /approv|confirm|sign.off/i.test(block) &&
    /\b(?:stages?|process|execution)\b/i.test(block) && /\bassistants?\b/i.test(block));
  expect(review, "ask the author to review both the execution design and the service design").toBeDefined();
  // A combined decision is fine. The instructions must not treat a generic
  // yes to stages alone as agreement to helpers the author has never seen.
  const combinedDecision = (review ?? "").split(/(?<=[.!?])\s+/).find(sentence =>
    /\b(?:one|single|combined|joint|same)\b/i.test(sentence) &&
    /approv|confirm|answer|reply|decision|assent|yes/i.test(sentence) &&
    /\b(?:both|each|two)\b/i.test(sentence));
  expect(combinedDecision, "one confirmation covers the two designs only when presented to the author").toBeDefined();
  expect(review).toMatch(/show|shown|present|display|visib|explicitly nam|explicitly list/i);
});

it.each([false, true])("requires the new process to turn evidence into the requested outcome at its destination (lookup: %s)", lookup => {
  const policy = pipelineAuthoringPolicy({ intent: "project.pipelines.help",
    question: "Design a process from the collected evidence.", attachments: [] }, lookup);
  const contract = policy.split(/\n\s*\n/).find(block =>
    /collect|gather|raw (?:data|evidence|artifacts?)|evidence gathering/i.test(block) &&
    /synthesi[sz]|synthesis|analy[sz]|interpret|correlat|aggregat/i.test(block) &&
    /(?:requested|actual|final|user|business)[^.!?\n]{0,50}(?:outcome|result|deliverable|effect|update)/i.test(block));
  expect(contract, "connect evidence collection and interpretation to the actual result").toBeDefined();
  expect(contract, "name where or to whom the result is delivered").toMatch(/destination|recipient|consumer|target|where[^.!?\n]{0,40}(?:deliver|publish|written|goes)/i);
  expect(contract, "do not silently hand the unfinished analysis or delivery back to the operator").toMatch(/\b(?:not|never|unless|only if|insufficient|instead of|rather than)\b/i);
});

it("reads the bundled pipeline authoring guide in any mode without opening a project file or asking permission", async () => {
  const name = "read_pipeline_authoring_guide";
  const access = vi.fn(() => { throw Error("unexpected project access"); });
  const service = new Proxy({} as Parameters<typeof assistantExecutor>[0], { get: access });
  const approve = vi.fn(async () => false);
  const receipt = vi.fn();
  const controller = new AbortController();
  const tools = assistantExecutor(service)("project", approve, controller.signal, async () => {}, receipt);
  const createSections = ["interview", "stages", "topology", "delivery"];
  const sections = [...createSections, "edit", "feature-design", "review"];
  expect(tools.list).toContainEqual(expect.objectContaining({
    name, inputSchema: { type: "object", properties: { section: { type: "string", enum: sections } }, additionalProperties: false },
  }));
  for (const mode of [undefined, "plan", "auto"] as const)
    expect(mayUseAssistantTool(mode, name)).toBe(true);
  const headings = ["# Author a new Goga pipeline", "### 1. Find the process landmarks",
    "### 3. Decide execution order", "## Write prompts that survive handoff",
    "# Edit an existing Goga pipeline", "# Design a capability", "# Review an edit"];
  let complete = "";
  for (const [index, section] of sections.entries()) {
    const result = await tools.call(name, { section }) as { guide: string };
    expect(result).toMatchObject({ section, sections });
    expect(result.guide.startsWith(headings[index])).toBe(true);
    // Include the manifest, syntax card and JSON escaping in the transport budget.
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(8 * 1024);
    if (createSections.includes(section)) complete += result.guide;
    else {
      expect(result.guide).not.toMatch(/debug\.yml|analyze-traces|verify-findings|fixtures\/|\]\([^)]*\.md\)|\/Users\//);
      if (section === "feature-design") {
        for (const text of ["recipient", "trigger", ".<process>/<file>", "docs/", "user-defined", "goga history path -f"])
          expect(result.guide).toContain(text);
      }
      if (section === "review") expect(result.guide).toContain("needs an author decision");
    }
    if (section === "interview") {
      expect(result).toMatchObject({ pipelineSyntax: expect.stringContaining("No leading document marker") });
      // The first page is the only reference guaranteed to be read before the question.
      expect(result.guide).toMatch(/runtime input[^.]*not[^.]*sample/i);
      expect(result.guide).toMatch(/do not contact[^.]*external/i);
      await expect(tools.call(name, {})).resolves.toEqual(result);
      await expect(tools.call(name, undefined)).resolves.toEqual(result);
    } else expect(result).not.toHaveProperty("pipelineSyntax");
    if (section === "stages") {
      expect(result.guide).toMatch(/runtime integration[^.]*read[^.]*write/is);
      expect(result.guide).toMatch(/mock[^.]*not[^.]*fallback/i);
      expect(result.guide).toMatch(/named assistants/i);
    }
    if (section === "stages" || section === "review") {
      expect(result.guide).toContain("@<assistant-id>");
      expect(result.guide).toContain("when: message");
      expect(result.guide).toMatch(/bare (?:ID|name)|without `@`/i);
    }
    if (section === "topology") expect(result.guide).toMatch(/producer → artifact → consumer/i);
    if (section === "delivery") {
      expect(result.guide).toMatch(/preserve[^.]*unrelated[^.]*content/i);
      expect(result.guide).toMatch(/receipt or read-back/i);
    }
  }
  expect(complete).toBe(pipelineAuthoringReference.guide);
  expect(complete).not.toMatch(/Candidate system prompt|\/Users\//);
  for (const input of [{ path: "custom.md" }, { section: "all" }, { section: "topology", path: ".env" }])
    await expect(tools.call(name, input)).rejects.toThrow();
  controller.abort();
  await expect(tools.call(name, {})).rejects.toThrow();
  expect(access).not.toHaveBeenCalled();
  expect(approve).not.toHaveBeenCalled();
  expect(receipt).not.toHaveBeenCalled();
});

it("a grant is a single current-session broker entry, not a native shell permission or a permanent grant", () => {
  const policy = scopedMcpPermissions(["git_diff"]);
  const mk = (name: string) => ({
    sessionId: "s",
    toolCall: { toolCallId: "c", _meta: { toolName: name } },
    options: [
      { kind: "allow_always", optionId: "always" },
      { kind: "allow_once", optionId: "once" },
    ],
  });
  expect(
    policy.decide("elsewhere", mk("mcp__goga_desktop__git_diff")).outcome
      .outcome,
  ).toBe("cancelled");
  for (const name of [
    "shell",
    "mcp__other__git_diff",
    "mcp__goga_desktop__unlisted",
  ])
    expect(policy.decide("s", mk(name)).outcome.outcome).toBe("cancelled");
  expect(policy.decide("s", mk("mcp__goga_desktop__git_diff")).outcome).toEqual(
    { outcome: "selected", optionId: "once" },
  );
});

it("offers scoped status and diffs without prompting, never journals their contents", async () => {
  const workdir = { path: "/synthetic/project", dev: 1n, ino: 2n };
  const service = {
    assistantGitStatus: vi.fn(async () => ({
      repository: "ready", branch: "fixture", files: [], truncated: false,
    })),
    assistantGitDiff: vi.fn(async () => ({
      path: "file.txt", staged: "staged snippet", unstaged: "unstaged snippet", truncated: false,
    })),
  } as unknown as Parameters<typeof assistantExecutor>[0];
  const approve = vi.fn(async () => false);
  const receipt = vi.fn();
  const signal = new AbortController().signal;
  const tools = assistantExecutor(service)(
    "project", approve, signal, async () => {}, receipt, workdir,
  );
  expect(tools.list.map((tool) => tool.name)).toEqual(
    expect.arrayContaining(["git_status", "git_diff", "workspace_read"]),
  );
  await expect(tools.call("git_status", {})).resolves.toMatchObject({ branch: "fixture" });
  await expect(tools.call("git_diff", { path: "file.txt" })).resolves.toMatchObject({
    staged: "staged snippet", unstaged: "unstaged snippet",
  });
  expect(service.assistantGitStatus).toHaveBeenCalledWith("project", signal, workdir);
  expect(service.assistantGitDiff).toHaveBeenCalledWith("project", "file.txt", signal, workdir);
  for (const path of [".env", ".goga/profiles/p.yml", "../neighbor", "/tmp/outside"])
    await expect(tools.call("git_diff", { path })).rejects.toThrow();
  expect(approve).not.toHaveBeenCalled();
  expect(JSON.stringify(receipt.mock.calls)).not.toContain("snippet");
});

it("does not request the same disk change again after refusal in the turn", async () => {
  const workdir = { path: "/synthetic/project", dev: 1n, ino: 2n };
  const writes = vi.fn();
  const service = {
    assistantReplaceWorkspace: vi.fn(async (_scope, request, _root, confirm) => {
      if (!(await confirm({
        label: "workspace_replace", path: request.path, detail: "old → new", mutates: true,
      }))) throw Error("refused");
      writes(request);
      return { path: request.path, replaced: true };
    }),
  } as unknown as Parameters<typeof assistantExecutor>[0];
  const approve = vi.fn(async () => false);
  const tools = assistantExecutor(service)(
    "project", approve, new AbortController().signal, async () => {}, () => {}, workdir,
  );
  const change = { path: "file.txt", oldText: "old", newText: "new" };
  await expect(tools.call("workspace_replace", change)).rejects.toThrow();
  await expect(tools.call("workspace_replace", change)).rejects.toThrow();
  expect(approve).toHaveBeenCalledOnce();
  expect(writes).not.toHaveBeenCalled();
});

it("does not expose or execute retired conflict tools in an owned topic with a real merge", async () => {
  await withAssistantConflict(async ({ svc, ref, askTools, unmerged, assertUntouched }) => {
    const path = "Dockerfile";
    const snapshot = await svc.readGitWorkspace(ref);
    const before = await readFile(join(snapshot.root, path), "utf8");
    const approve = vi.fn(async () => true);
    const tools = askTools(approve);
    expect(tools.list.map(tool => tool.name)).not.toContain("git_conflict");
    expect(tools.list.map(tool => tool.name)).not.toContain("resolve_git_conflict");
    await expect(tools.call("git_conflict", { path })).rejects.toThrow();
    await expect(tools.call("resolve_git_conflict", { path, blockId: "synthetic", replacement: "resolved" })).rejects.toThrow();
    expect(approve).not.toHaveBeenCalled();
    expect(await readFile(join(snapshot.root, path), "utf8")).toBe(before);
    expect(await unmerged()).not.toBe("");
    await assertUntouched();
  }, { file: "Dockerfile", base: "FROM scratch\n# base\n", current: "FROM scratch\n# ours\n", incoming: "FROM scratch\n# theirs\n" });
}, 90_000);

it("can replace an ordinary file through the broker only after approval, without staging it", async () => {
  await withAssistantConflict(async (fixture) => {
    const { root } = await fixture.svc.readGitWorkspace(fixture.ref);
    const file = join(root, "note.txt");
    await writeFile(file, "keep old value\n");
    const request = { path: "note.txt", oldText: "old", newText: "new" };
    const rejected = vi.fn(async () => false);
    await expect(fixture.askTools(rejected).call("workspace_replace", request)).rejects.toThrow();
    expect(await readFile(file, "utf8")).toBe("keep old value\n");

    const approved = vi.fn(async () => true);
    const receipt = vi.fn();
    await expect(fixture.askTools(approved, receipt).call("workspace_replace", request))
      .resolves.toEqual({ path: "note.txt", replaced: true });
    expect(approved).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      path: "note.txt", detail: expect.stringContaining('− "old"\n+ "new"'), mutates: true,
    }));
    expect(await readFile(file, "utf8")).toBe("keep new value\n");
    expect(await fixture.staged()).not.toContain("new value");
    expect(JSON.stringify(receipt.mock.calls)).not.toContain("new");
    await fixture.assertUntouched();
  });
}, 90000);

it("automatically reads only the live owned topic workspace, follows no links and excludes private paths", async () => {
  await withAssistantConflict(async ({ svc, ref, home, assertUntouched }) => {
    const { root } = await svc.readGitWorkspace(ref);
    await Promise.all([
      mkdir(join(root, "src")),
      mkdir(join(root, ".goga", "profiles"), { recursive: true }),
      mkdir(join(root, "node_modules")),
    ]);
    const target = join(root, "src", "feature.ts");
    await writeFile(
      target,
      "first\nAPI_TOKEN=fixture-credential\nMarker DELTA\n",
    );
    await writeFile(join(root, ".env"), "marker secret env");
    await writeFile(join(root, ".yarnrc.yml"), "marker private package token");
    await writeFile(join(root, ".gitconfig"), "marker private git config");
    await writeFile(
      join(root, ".goga", "config.yml"),
      "marker runtime credential",
    );
    await writeFile(
      join(root, "src", "settings.yml"),
      [
        "clientSecret: |-",
        "  marker private block",
        "privateToken:",
        "  marker private multiline scalar",
        "",
      ].join("\n"),
    );
    await writeFile(
      join(root, ".goga", "profiles", "private.yml"),
      "marker private profile",
    );
    await writeFile(
      join(root, "node_modules", "dependency.ts"),
      "marker private dependency",
    );
    const outside = join(home, "sibling-secret.txt");
    await writeFile(outside, "marker outside root");
    await symlink(outside, join(root, "outside-link.ts"));
    await symlink(home, join(root, "outside-folder"));
    await link(outside, join(root, "outside-hard-link.ts"));
    const approve = vi.fn(async () => false);
    const verify = vi.fn(async () => {});
    const receipt = vi.fn();
    const tools = assistantExecutor(svc)(
      ref,
      approve,
      new AbortController().signal,
      verify,
      receipt,
      undefined, undefined,
      ["fixture-credential", "marker private block", "marker private multiline scalar"],
    );
    expect(tools.list.map(({ name }) => name)).toEqual(expect.arrayContaining([
      "workspace_list",
      "workspace_find",
      "workspace_search",
      "workspace_read",
    ]));
    const listed = await tools.call("workspace_list", { path: "." });
    expect(listed).toMatchObject({
      path: "",
      entries: expect.arrayContaining([{ path: "src", kind: "directory" }]),
    });
    expect(JSON.stringify(listed)).not.toMatch(
      /outside-link|outside-folder|\.env|node_modules|\.yarnrc|\.gitconfig/,
    );
    expect(await tools.call("workspace_list", { path: ".goga" })).toMatchObject(
      {
        entries: [],
      },
    );
    expect(
      await tools.call("workspace_find", { pattern: "**/feature.*" }),
    ).toMatchObject({ paths: ["src/feature.ts"] });
    expect(
      await tools.call("workspace_search", { query: "marker" }),
    ).toMatchObject({
      matches: [{ path: "src/feature.ts", line: 3, text: "Marker DELTA" }],
    });
    expect(
      await tools.call("workspace_search", { query: "fixture-credential" }),
    ).toMatchObject({ matches: [] });
    const before = await tools.call("workspace_read", {
      path: "src/feature.ts",
      startLine: 2,
      lineCount: 2,
    });
    expect(before).toMatchObject({
      path: "src/feature.ts",
      startLine: 2,
      endLine: 3,
      text: "API_TOKEN=[redacted]\nMarker DELTA",
      redacted: true,
    });
    await writeFile(target, "current live version\n");
    const after = await tools.call("workspace_read", {
      path: "src/feature.ts",
    });
    expect(after).toMatchObject({
      text: "current live version",
      redacted: false,
    });
    await expect(tools.call("workspace_read", { path:"src/settings.yml" }))
      .resolves.toMatchObject({ text:"clientSecret: |-\n  [redacted]\nprivateToken:\n  [redacted]", redacted:true });
    expect(before).not.toHaveProperty("version");
    expect(after).not.toHaveProperty("version");
    for (const path of [
      "../sibling-secret.txt",
      outside,
      ".git/config",
      ".env",
      ".yarnrc.yml",
      ".gitconfig",
      ".goga/config.yml",
      ".goga/profiles/private.yml",
      "outside-link.ts",
      "outside-folder/sibling-secret.txt",
      "outside-hard-link.ts",
      "node_modules/dependency.ts",
    ]) {
      await expect(tools.call("workspace_read", { path })).rejects.toThrow();
    }
    await expect(
      tools.call("git_diff", { path: "policy.txt" }),
    ).rejects.toThrow();
    await expect(
      tools.call("workspace_list", { scope: "outside" }),
    ).rejects.toThrow();
    expect(approve).not.toHaveBeenCalled();
    expect(verify).toHaveBeenCalled();
    expect(JSON.stringify(receipt.mock.calls)).not.toMatch(
      /DELTA|credential|current live version|outside root/,
    );
    expect(receipt).toHaveBeenCalledWith(
      expect.stringContaining("workspace_read"),
    );
    await assertUntouched();
  });
}, 90000);

it("does not read a replacement directory under the same workspace path", async () => {
  const temp = await mkdtemp(join(await realpath(tmpdir()), "assistant-read-replaced-"));
  try {
    const path = join(temp, "topic");
    await mkdir(path);
    const { dev, ino } = await lstat(path, { bigint: true });
    const workspace = { path, dev, ino };
    const file = { name: "workspace_read", path: "file.txt", startLine: 1, lineCount: 5 } as const;
    const list = { name: "workspace_list", path: "", offset: 0 } as const;
    const signal = new AbortController().signal;
    await writeFile(join(path, "file.txt"), "original");
    await expect(readAssistantWorkspace(workspace, file, signal)).resolves.toMatchObject({ text: "original" });
    await rename(path, join(temp, "displaced"));
    await mkdir(path);
    await writeFile(join(path, "file.txt"), "unrelated");
    await expect(readAssistantWorkspace(workspace, list, signal)).rejects.toThrow();
    await expect(readAssistantWorkspace(workspace, file, signal)).rejects.toThrow();
  } finally {
    await rm(temp, { force: true, recursive: true });
  }
});

it("does not publish a workspace read when the current owner changes after the read", async () => {
  const calls: string[] = [];
  const service = {
    assistantReadWorkspace: vi.fn(async () => {
      calls.push("read");
      return { text: "discarded" };
    }),
  } as unknown as Parameters<typeof assistantExecutor>[0];
  const verify = vi.fn(async () => {
    calls.push("verify");
    if (calls.length === 3) throw Error("owner changed");
  });
  const approve = vi.fn(async () => true);
  const receipt = vi.fn();
  const tools = assistantExecutor(service)(
    "project",
    approve,
    new AbortController().signal,
    verify,
    receipt,
  );
  expect(tools.list.map((tool) => tool.name)).toContain("git_diff");
  await expect(
    tools.call("workspace_read", { path: "file.txt" }),
  ).rejects.toThrow("owner changed");
  expect(calls).toEqual(["verify", "read", "verify"]);
  expect(approve).not.toHaveBeenCalled();
  expect(receipt).not.toHaveBeenCalled();
});

it("creates one specific pipeline only after approval, never replays or journals source text", async () => {
  const operation = "create_project_pipeline";
  const file = ".goga/pipelines/debug.yml";
  const request = { name: "debug", text: "name: Debug\n---\nsteps: []\n" };
  const workdir = { path: "/synthetic/project", dev: 1n, ino: 2n };
  const create = vi.fn(async () => ({ created: true, path: file }));
  const service = { assistantCreatePipeline: create } as unknown as Parameters<typeof assistantExecutor>[0];
  const verify = vi.fn(async () => {});
  const signal = new AbortController().signal;
  const receipt = vi.fn();
  let accept!: (value: boolean) => void;
  const approve = vi.fn(() => new Promise<boolean>((resolve) => { accept = resolve; }));
  const setup = assistantExecutor(service);
  expect(setup("project", approve, signal, verify, receipt).list.map((t) => t.name))
    .not.toContain(operation);
  const tools = setup("project", approve, signal, verify, receipt, workdir);
  expect(tools.list.map((t) => t.name)).toContain(operation);
  for (const malicious of [
    { ...request, name: "../neighbor" }, { ...request, name: "debug.yml" },
    { ...request, path: "other" }, { ...request, text: "   " },
    { ...request, text: "secret: visible-value" }, { ...request, text: "x".repeat(70_000) },
  ]) await expect(tools.call(operation, malicious)).rejects.toThrow();
  expect(approve).not.toHaveBeenCalled();
  const creation = tools.call(operation, request);
  void creation.catch(() => {});
  await vi.waitFor(() => expect(approve).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
    label: operation, path: file, mutates: true, detail: expect.stringContaining(request.text),
  })));
  expect(create).not.toHaveBeenCalled();
  await expect(tools.call(operation, { ...request, name: "second-pipeline" })).rejects.toThrow();
  accept(true);
  await expect(creation).resolves.toEqual({ path: file, created: true });
  await expect(tools.call(operation, request)).rejects.toThrow();
  expect(create).toHaveBeenCalledExactlyOnceWith("project", request.name, request.text, workdir,
    signal, expect.any(Function));
  expect(receipt).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ operation, path: file, created: true }));
  expect(JSON.stringify(receipt.mock.calls)).not.toContain("steps");
});

it.each(["declined", "aborted"] as const)("does not create a pipeline after the grant was %s", async (kind) => {
  const create = vi.fn();
  const service = { assistantCreatePipeline: create } as unknown as Parameters<typeof assistantExecutor>[0];
  const cancel = new AbortController();
  const approve = vi.fn(async () => {
    if (kind === "aborted") cancel.abort();
    return kind === "aborted";
  });
  const receipt = vi.fn();
  const tools = assistantExecutor(service)("project", approve, cancel.signal, async () => {}, receipt,
    { path: "/synthetic/project", dev: 1n, ino: 2n });
  const request = { name: "debug", text: "name: Debug\n---\nsteps: []\n" };
  await expect(tools.call("create_project_pipeline", request)).rejects.toMatchObject({
    reason: kind === "declined" ? "denied" : "cancelled",
  });
  await expect(tools.call("create_project_pipeline", request)).rejects.toThrow();
  expect(approve).toHaveBeenCalledOnce();
  expect(create).not.toHaveBeenCalled();
  expect(receipt).not.toHaveBeenCalled();
});

it("rejects syntactically broken assistant pipeline YAML before asking for approval", async () => {
  const operation = "create_project_pipeline";
  const create = vi.fn();
  const allow = vi.fn(async () => true);
  const record = vi.fn();
  const tools = assistantExecutor({
    assistantCreatePipeline: create,
  } as unknown as Parameters<typeof assistantExecutor>[0])(
    "fixture", allow, new AbortController().signal, async () => {}, record,
    { path: "/synthetic/project", dev: 1n, ino: 2n },
  );
  await expect(tools.call(operation, {
    name: "reports",
    text: "name: Reports\n---\nreport:\n  prompt: |\n  Read the report without changing it.\n",
  })).rejects.toMatchObject({ reason: "invalid_yaml" });
  await expect(tools.call(operation, {
    name: "../reports",
    text: "name: Reports\n---\n- verify\n",
  })).rejects.toMatchObject({ reason: "invalid_input" });
  expect(allow).not.toHaveBeenCalled();
  expect(create).not.toHaveBeenCalled();
  expect(record).not.toHaveBeenCalled();
});

it.each([
  ["already_exists", Object.assign(new Error("filesystem secret"), { code: "EEXIST" })],
  ["already_exists", new Error("[desktop:document-save-conflict] private path")],
  ["unavailable", Object.assign(new Error("raw provider secret"), { code: "EIO" })],
] as const)("diagnoses a pipeline write failure as %s without surfacing the underlying exception", async (reason, error) => {
  const create = vi.fn(async () => { throw error; });
  const record = vi.fn();
  const tools = assistantExecutor({
    assistantCreatePipeline: create,
  } as unknown as Parameters<typeof assistantExecutor>[0])(
    "fixture", async () => true, new AbortController().signal, async () => {}, record,
    { path: "/synthetic/project", dev: 1n, ino: 2n },
  );
  const failed = await tools.call("create_project_pipeline", {
    name: "reports", text: "name: Reports\n---\n- verify\n",
  }).catch((cause: unknown) => cause);
  expect(failed).toMatchObject({ reason });
  expect((failed as Error).message).not.toContain(error.message);
  expect(record).not.toHaveBeenCalled();
});

it("returns only safe fixed diagnostics for pipeline creation over MCP", async () => {
  const { createToolServer } = await import("../src/host/assistant/tool-server");
  const operation = "create_project_pipeline";
  const create = vi.fn(async () => {
    throw Object.assign(new Error("provider secret /home/private/proj"), { code: "EEXIST" });
  });
  const controller = new AbortController();
  const tools = assistantExecutor({
    assistantCreatePipeline: create,
  } as unknown as Parameters<typeof assistantExecutor>[0])(
    "fixture", async () => true, controller.signal, async () => {}, vi.fn(),
    { path: "/synthetic/project", dev: 1n, ino: 2n },
  );
  const server = await createToolServer(tools, controller.signal);
  try {
    const headers = Object.fromEntries(server.mcp.headers.map(({ name, value }) => [name, value]));
    const invoke = (id: number, method: string, params: object) => fetch(server.mcp.url, {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    });
    expect((await invoke(1, "initialize", {})).status).toBe(200);
    const invalid = await invoke(2, "tools/call", { name: operation, arguments: [] });
    expect(invalid.status).toBe(200);
    const parsedInvalid = await invalid.json();
    expect(parsedInvalid.result.isError).toBe(true);
    expect(JSON.parse(parsedInvalid.result.content[0].text)).toMatchObject({ code: "invalid_input" });
    const failure = await invoke(3, "tools/call", {
      name: operation,
      arguments: { name: "reports", text: "name: Reports\n---\n- verify\n" },
    });
    expect(failure.status).toBe(200);
    const serialized = await failure.text();
    expect(serialized).not.toContain("provider secret");
    expect(serialized).not.toContain("/home/private/proj");
    const parsed = JSON.parse(serialized);
    expect(parsed.result.isError).toBe(true);
    expect(JSON.parse(parsed.result.content[0].text)).toMatchObject({ code: "already_exists" });
  } finally {
    controller.abort();
    await server.close();
  }
});

it("bounds file read pages without rejecting an oversized positive line count", async () => {
  const { workspaceRequest } = await import("../src/host/assistant/workspace-reader");
  const signal = new AbortController().signal;
  const root = await mkdtemp(join(await realpath(tmpdir()), "goga-read-pages-"));
  try {
    const path = ".goga/pipelines/debug.yml";
    await mkdir(join(root, ".goga", "pipelines"), { recursive: true });
    const lines = Array.from({ length: 220 }, (_, i) => "# fixture line " + (i + 1));
    await writeFile(join(root, path), lines.join("\n") + "\n");
    const { dev, ino } = await lstat(root, { bigint: true });
    const workspace = { path: root, dev, ino };
    for (const count of [500, undefined]) {
      const first = await readAssistantWorkspace(workspace,
        workspaceRequest("workspace_read", { path, ...(count === undefined ? {} : { lineCount: count }) }), signal);
      expect(first).toMatchObject({ text: lines.slice(0, 200).join("\n"), nextLine: 201, truncated: true });
    }
    const last = await readAssistantWorkspace(workspace,
      workspaceRequest("workspace_read", { path, startLine: 201 }), signal);
    expect(last).toMatchObject({ text: lines.slice(200).join("\n"), truncated: false });
    expect(last).not.toHaveProperty("nextLine");
    for (const invalid of [0, -1, 1.5, "200"])
      expect(() => workspaceRequest("workspace_read", { path, lineCount: invalid })).toThrow();
    expect(() => workspaceRequest("workspace_read", { path: "../debug.yml" })).toThrow();
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it("accepts omitted MCP arguments for tools whose arguments are optional", async () => {
  const { createToolServer } = await import("../src/host/assistant/tool-server");
  const controller = new AbortController();
  const read = vi.fn<Parameters<typeof assistantExecutor>[0]["assistantReadWorkspace"]>(async () => ({ path: "", entries: [], truncated: false }));
  const status = vi.fn(async () => ({ repository: "ready", files: [] }));
  const tools = assistantExecutor({
    assistantReadWorkspace: read,
    assistantGitStatus: status,
  } as unknown as Parameters<typeof assistantExecutor>[0])(
    "fixture", async () => true, controller.signal, async () => {}, vi.fn(),
  );
  const server = await createToolServer(tools, controller.signal);
  try {
    const headers = Object.fromEntries(server.mcp.headers.map(({ name, value }) => [name, value]));
    const invoke = (id: number, method: string, params: object) => fetch(server.mcp.url, {
      method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
    }).then(response => response.json());
    await invoke(1, "initialize", {});
    expect(JSON.parse((await invoke(2, "tools/call", { name: "workspace_list" })).result.content[0].text))
      .toMatchObject({ entries: [] });
    expect(read.mock.calls[0]?.[1]).toEqual({ name: "workspace_list", path: "", offset: 0 });
    expect(JSON.parse((await invoke(3, "tools/call", { name: "git_status" })).result.content[0].text))
      .toMatchObject({ repository: "ready" });
    expect(status).toHaveBeenCalledOnce();
    expect((await invoke(4, "tools/call", { name: "workspace_list", arguments: null })).error)
      .toMatchObject({ code: -32602 });
    expect((await invoke(5, "tools/call", { name: "workspace_read" })).result.isError).toBe(true);
  } finally {
    await server.close();
  }
});

it("returns fixed file read failure reasons over MCP without exposing source or paths", async () => {
  const { createToolServer } = await import("../src/host/assistant/tool-server");
  const controller = new AbortController();
  const root = await mkdtemp(join(await realpath(tmpdir()), "goga-read-mcp-"));
  const { dev, ino } = await lstat(root, { bigint: true });
  const workspace = { path: root, dev, ino };
  const path = "debug.yml";
  const blocked = "blocked.yml";
  const marker = "synthetic never disclose this credential";
  await writeFile(join(root, path), "name: Fixture\n---\n- check\n");
  await writeFile(join(root, blocked), "unreadable control byte: \x1b" + marker);
  const reader = vi.fn(async (_scope, input, signal) => {
    if (input.path === "changed.yml") throw Error("raw failure " + marker + " " + root);
    return readAssistantWorkspace(workspace, input, signal);
  });
  const tools = assistantExecutor({ assistantReadWorkspace: reader } as unknown as Parameters<typeof assistantExecutor>[0])(
    "fixture", async () => false, controller.signal, async () => {}, vi.fn(), workspace,
  );
  let server: Awaited<ReturnType<typeof createToolServer>> | undefined;
  try {
    const broker = server = await createToolServer(tools, controller.signal);
    const headers = Object.fromEntries(broker.mcp.headers.map(({ name, value }) => [name, value]));
    let id = 0;
    const invoke = async (method: string, params: object) => {
      const response = await fetch(broker.mcp.url, {
        method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).result;
    };
    const read = (args: unknown) => invoke("tools/call", { name: "workspace_read", arguments: args });
    await invoke("initialize", {});
    for (const [args, code] of [
      [{ path, startLine: 0 }, "invalid_input"],
      [[], "invalid_input"],
      [{ path: "../outside.yml" }, "invalid_input"],
      [{ path: "missing.yml" }, "not_found"],
      [{ path: blocked }, "unavailable"],
      [{ path: "changed.yml" }, "unavailable"],
    ] as const) {
      const result = await read(args);
      expect(result.isError).toBe(true);
      expect(JSON.parse(result.content[0].text)).toMatchObject({ code, message: expect.any(String) });
      expect(JSON.stringify(result)).not.toContain(marker);
      expect(JSON.stringify(result)).not.toContain(root);
    }
    const result = await read({ path });
    expect(JSON.parse(result.content[0].text)).toMatchObject({ text: "name: Fixture\n---\n- check" });
    expect(reader).toHaveBeenCalledTimes(4);
  } finally {
    controller.abort();
    await server?.close();
    await rm(root, { recursive: true, force: true });
  }
});

it("prepares a serializable exact file edit without writing and rejects a changed version", async () => {
  const { createDeferredActionExecutor, parsePreparedDeferredAction, DeferredActionStaleError } =
    await import("../src/host/assistant/deferred-actions");
  await withAssistantConflict(async ({ svc, ref, owner, assertUntouched }) => {
    const wd = await svc.assistantWorkingDirectory(ref, owner);
    const signal = new AbortController().signal;
    const check = async () => { await svc.assistantWorkingDirectory(ref, owner); };
    const actions = createDeferredActionExecutor(svc);
    const target = join(wd.path, "note.txt");
    const original = "keep old value\n";
    await writeFile(target, original);
    const proposed = { kind: "file.edit", path: "note.txt", oldText: "old", newText: "new" };
    const prepared = await actions.prepare(ref, wd, proposed, signal, check);
    const restored = parsePreparedDeferredAction(JSON.parse(JSON.stringify(prepared)));
    expect(restored.permission).toMatchObject({ label: "workspace_replace", path: "note.txt", mutates: true });
    expect(() => parsePreparedDeferredAction({
      ...restored, permission: { ...restored.permission, path: "other.txt" },
    })).toThrow();
    expect(await readFile(target, "utf8")).toBe(original);
    await writeFile(target, original + "new unrelated line\n");
    await expect(actions.execute(ref, wd, restored, signal, check)).rejects.toBeInstanceOf(DeferredActionStaleError);
    expect(await readFile(target, "utf8")).toBe(original + "new unrelated line\n");
    const refreshed = await actions.prepare(ref, wd, proposed, signal, check);
    await expect(actions.execute(ref, wd, refreshed, signal, check)).resolves.toMatchObject({
      value: { path: "note.txt", replaced: true },
      receipt: JSON.stringify({ operation: "workspace_replace", path: "note.txt", written: true }),
    });
    await assertUntouched();
  });
}, 90000);

it("publishes a durable batch of large file edits against one snapshot after review", async () => {
  const { createDeferredActionExecutor, parsePreparedDeferredAction, DeferredActionStaleError } =
    await import("../src/host/assistant/deferred-actions");
  await withAssistantConflict(async ({ svc, ref, owner, assertUntouched }) => {
    const wd = await svc.assistantWorkingDirectory(ref, owner);
    const signal = new AbortController().signal;
    const check = async () => { await svc.assistantWorkingDirectory(ref, owner); };
    const actions = createDeferredActionExecutor(svc);
    const path = ".goga/pipelines/debug.yml";
    await mkdir(join(wd.path, ".goga", "pipelines"), { recursive: true });
    const target = join(wd.path, path);
    const previous = "description: " + "я".repeat(630) + " original-tail";
    const replacement = "description: " + "ё".repeat(780) + " replacement-tail";
    expect(Buffer.byteLength(previous)).toBeGreaterThan(1024);
    expect(Buffer.byteLength(replacement)).toBeGreaterThan(1024);
    const original = ["first: original", previous, "untouched: yes", "last: anchor-last", ""].join("\n");
    const expected = ["first: now mentions anchor-last", replacement, "untouched: yes", "last: replaced", ""].join("\n");
    await writeFile(target, original);

    // Order is intentionally different from the source, and the first
    // replacement in source order introduces another old anchor.
    const proposal = {
      kind: "file.edit", path,
      edits: [
        { oldText: "anchor-last", newText: "replaced" },
        { oldText: "first: original", newText: "first: now mentions anchor-last" },
        { oldText: previous, newText: replacement },
      ],
    };
    const prepared = await actions.prepare(ref, wd, proposal, signal, check);
    const serialized = JSON.parse(JSON.stringify(prepared));
    const restored = parsePreparedDeferredAction(serialized);
    expect(restored.permission).toEqual(prepared.permission);
    expect(restored.permission).toMatchObject({ label: "workspace_replace", path, mutates: true });
    for (const { oldText, newText } of proposal.edits) {
      expect(restored.permission.detail).toContain(oldText);
      expect(restored.permission.detail).toContain(newText);
    }
    expect(() => parsePreparedDeferredAction({
      ...serialized,
      permission: { ...serialized.permission, detail: "Incomplete review" },
    })).toThrow();
    expect(await readFile(target, "utf8")).toBe(original);

    const unrelated = "# Added after review\n";
    await writeFile(target, original + unrelated);
    await expect(actions.execute(ref, wd, restored, signal, check)).rejects.toBeInstanceOf(DeferredActionStaleError);
    expect(await readFile(target, "utf8")).toBe(original + unrelated);

    const refreshed = await actions.prepare(ref, wd, proposal, signal, check);
    await expect(actions.execute(ref, wd, refreshed, signal, check)).resolves.toMatchObject({
      value: { path, replaced: true },
      receipt: JSON.stringify({ operation: "workspace_replace", path, written: true }),
    });
    expect(await readFile(target, "utf8")).toBe(expected + unrelated);
    await assertUntouched();
  });
}, 90000);

it("rejects an entire file edit batch when any anchor is missing, ambiguous, overlapping or dependent on another edit", async () => {
  const { createDeferredActionExecutor } = await import("../src/host/assistant/deferred-actions");
  await withAssistantConflict(async ({ svc, ref, owner, assertUntouched }) => {
    const wd = await svc.assistantWorkingDirectory(ref, owner);
    const signal = new AbortController().signal;
    const check = async () => { await svc.assistantWorkingDirectory(ref, owner); };
    const actions = createDeferredActionExecutor(svc);
    const path = "note.txt";
    const target = join(wd.path, path);
    const original = "unique initial\nfirst second third\nrepeated\nrepeated\n";
    await writeFile(target, original);
    const prior = await lstat(target);
    const known = { oldText: "unique initial", newText: "new anchor" };
    const invalidBatches = [
      [known, { oldText: "absent", newText: "never written" }],
      [known, { oldText: "repeated", newText: "never written" }],
      [known, { oldText: "first second", newText: "one" }, { oldText: "second third", newText: "two" }],
      [known, { oldText: "new anchor", newText: "never written" }],
      [known, known],
    ];
    for (const edits of invalidBatches) {
      await expect(actions.prepare(ref, wd, { kind: "file.edit", path, edits }, signal, check)).rejects.toThrow();
      expect(await readFile(target, "utf8")).toBe(original);
      expect((await lstat(target)).ino).toBe(prior.ino);
    }
    await assertUntouched();
  });
}, 90000);

it("matches the LF reader view and preserves a uniformly CRLF file when publishing a batch", async () => {
  const { createDeferredActionExecutor } = await import("../src/host/assistant/deferred-actions");
  await withAssistantConflict(async ({ svc, ref, owner, assertUntouched }) => {
    const wd = await svc.assistantWorkingDirectory(ref, owner);
    const signal = new AbortController().signal;
    const check = async () => { await svc.assistantWorkingDirectory(ref, owner); };
    const actions = createDeferredActionExecutor(svc);
    const path = "ending.txt";
    const target = join(wd.path, path);
    const original = "first old\r\nsecond keep\r\nunchanged\r\nlast old\r\n";
    await writeFile(target, original);
    const snippet = await readAssistantWorkspace(wd, {
      name: "workspace_read", path, startLine: 1, lineCount: 2,
    }, signal);
    expect(snippet).toMatchObject({ text: "first old\nsecond keep" });
    if (!("text" in snippet)) throw new Error("missing text");
    const action = await actions.prepare(ref, wd, {
      kind: "file.edit", path,
      edits: [
        { oldText: snippet.text, newText: "first new\ninserted\nsecond keep" },
        { oldText: "last old", newText: "last new" },
      ],
    }, signal, check);
    expect(await readFile(target, "utf8")).toBe(original);
    await actions.execute(ref, wd, action, signal, check);
    expect(await readFile(target, "utf8"))
      .toBe("first new\r\ninserted\r\nsecond keep\r\nunchanged\r\nlast new\r\n");
    await assertUntouched();
  });
}, 90000);

it("bounds the combined edit arguments by 48 KiB of encoded UTF-8 JSON", async () => {
  const { workspaceReplaceRequest } = await import("../src/host/assistant/workspace-write");
  const edits = [
    { oldText: "first", newText: "quoted: \"value\"\n" },
    { oldText: "second", newText: "" },
  ];
  const request = { path: "note.txt", edits };
  const max = 48 * 1024;
  const room = max - Buffer.byteLength(JSON.stringify(request));
  edits[1].newText = "я".repeat(Math.floor(room / 2)) + "x".repeat(room % 2);
  expect(Buffer.byteLength(JSON.stringify(request))).toBe(max);
  expect(workspaceReplaceRequest(request)).toEqual(request);
  edits[1].newText += "x";
  expect(JSON.stringify(request).length).toBeLessThan(max);
  expect(Buffer.byteLength(JSON.stringify(request))).toBe(max + 1);
  expect(() => workspaceReplaceRequest(request)).toThrow();
});

it("advertises batch edit arguments and prepares a long batch without writing over MCP", async () => {
  const { createToolServer } = await import("../src/host/assistant/tool-server");
  const { createDeferredActionExecutor, deferredActionTool } =
    await import("../src/host/assistant/deferred-actions");
  await withAssistantConflict(async ({ svc, ref, owner, assertUntouched }) => {
    const wd = await svc.assistantWorkingDirectory(ref, owner);
    const actions = createDeferredActionExecutor(svc);
    const path = "note.txt";
    const target = join(wd.path, path);
    const original = "first original\nkeep me\nlast original\n";
    await writeFile(target, original);
    const args = {
      kind: "file.edit", path,
      edits: [
        { oldText: "first original", newText: "long update: " + "я".repeat(1050) },
        { oldText: "last original", newText: "last updated" },
      ],
    };
    expect(Buffer.byteLength(JSON.stringify(args))).toBeGreaterThan(2048);
    const ctl = new AbortController();
    const prepare = vi.spyOn(actions, "prepare");
    const server = await createToolServer({
      list: [deferredActionTool],
      call: async (name, input, requestSignal) => {
        expect(name).toBe(deferredActionTool.name);
        const action = await actions.prepare(ref, wd, input, requestSignal ?? ctl.signal, async () => {});
        expect(action.permission).toMatchObject({ path, mutates: true });
        return { id: "synthetic-approval", state: "waiting" };
      },
    }, ctl.signal);
    try {
      const headers = Object.fromEntries(server.mcp.headers.map(({ name, value }) => [name, value]));
      const invoke = async (id: number, method: string, params: object = {}) => {
        const result = await fetch(server.mcp.url, {
          method: "POST", headers, body: JSON.stringify({ jsonrpc: "2.0", id, method, params }),
        });
        expect(result.status).toBe(200);
        return result.json();
      };
      await invoke(1, "initialize");
      const catalogue = await invoke(2, "tools/list");
      expect(catalogue.result.tools).toMatchObject([{
        name: "propose_action",
        inputSchema: { properties: { edits: {
          type: "array",
          items: { type: "object", required: ["oldText", "newText"] },
        } } },
      }]);
      const pending = await invoke(3, "tools/call", { name: deferredActionTool.name, arguments: args });
      expect(JSON.parse(pending.result.content[0].text))
        .toEqual({ id: "synthetic-approval", state: "waiting" });
      expect(prepare).toHaveBeenCalledExactlyOnceWith(ref, wd, args, expect.any(AbortSignal), expect.any(Function));
      expect(await readFile(target, "utf8")).toBe(original);
      await assertUntouched();
    } finally {
      ctl.abort();
      await server.close();
    }
  });
}, 90000);

it("rejects a new stem-based proposal but restores the exact approval saved by a previous version", async () => {
  const { createDeferredActionExecutor, parsePreparedDeferredAction, DeferredActionStaleError } =
    await import("../src/host/assistant/deferred-actions");
  await withAssistantConflict(async ({ svc, ref, owner, assertUntouched }) => {
    const wd = await svc.assistantWorkingDirectory(ref, owner);
    const signal = new AbortController().signal;
    const check = async () => { await svc.assistantWorkingDirectory(ref, owner); };
    const actions = createDeferredActionExecutor(svc);
    const target = ".goga/pipelines/example.yml";
    const text = "name: Example\n---\n- verify\n";
    const proposed = { kind: "file.create", name: "example", text };
    await expect(actions.prepare(ref, wd, { ...proposed, path: "../" }, signal, check)).rejects.toThrow();
    await expect(actions.prepare(ref, wd, proposed, signal, check)).rejects.toThrow();
    const prepared = {
      ...proposed,
      permission: { path: target, label: "create_project_pipeline", detail: target + "\n\n" + text, mutates: true },
    };
    await expect(lstat(join(wd.path, target))).rejects.toMatchObject({ code: "ENOENT" });
    const restored = parsePreparedDeferredAction(JSON.parse(JSON.stringify(prepared)));
    await expect(actions.execute(ref, wd, restored, signal, check)).resolves.toMatchObject({
      value: { path: target, created: true },
      receipt: JSON.stringify({ operation: "create_project_pipeline", path: target, created: true }),
    });
    await expect(actions.execute(ref, wd, restored, signal, check)).rejects.toBeInstanceOf(DeferredActionStaleError);
    expect(await readFile(join(wd.path, target), "utf8")).toBe(text);
    await assertUntouched();
  });
}, 90000);

it("can still read a saved conflict action but never executes it", async () => {
  const { createDeferredActionExecutor, parsePreparedDeferredAction, DeferredActionStaleError } =
    await import("../src/host/assistant/deferred-actions");
  await withAssistantConflict(async ({ svc, ref, owner, unmerged, assertUntouched }) => {
    const wd = await svc.assistantWorkingDirectory(ref, owner);
    const signal = new AbortController().signal;
    const verify = async () => { await svc.assistantWorkingDirectory(ref, owner); };
    const actions = createDeferredActionExecutor(svc);
    const path = "policy.txt";
    const replacement = "approved result\n";
    const proposed = { kind: "git.resolve_conflict", path, blockId: "previously-observed", replacement };
    const prior = parsePreparedDeferredAction({
      ...proposed, revision: "a".repeat(64), fingerprint: "b".repeat(64),
      permission: { label: "resolve_git_conflict", path, mutates: true,
        detail: "Git: replace the selected conflict block and stage this file.\n" + path + "\n\n" + replacement },
    });
    const before = await readFile(join(wd.path, path), "utf8");
    await expect(actions.prepare(ref, wd, proposed, signal, verify)).rejects.toThrow();
    await expect(actions.execute(ref, wd, prior, signal, verify)).rejects.toBeInstanceOf(DeferredActionStaleError);
    expect(await readFile(join(wd.path, path), "utf8")).toBe(before);
    expect(await unmerged()).not.toBe("");
    await assertUntouched();
  });
}, 90_000);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" ||
    process.arch !== "arm64",
).each(["qwen", "claude", "opencode", "codex"] as const)(
  "exposes the generic action proposal through the bundled %s MCP adapter",
  async (agent) => {
    const { withAssistantModel } = await import("./helpers/assistant-model-fixture");
    const { ManagedACP } = await import("../src/host/assistant/transport");
    const { deferredActionTool } = await import("../src/host/assistant/deferred-actions");
    const path = await import("node:path");
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    if (app && agent === "claude") return; // Not shipped in the public bundle.
    const runtime = new ManagedACP(
      app ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
        : await realpath(path.resolve("node_modules/@qwen-code/qwen-code")),
      app ? path.join(app, "Contents/MacOS/Goga Desktop")
        : await realpath(path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")),
    );
    const proposed = { kind: "file.create", path: ".goga/pipelines/example.yml", text: "name: Example\n---\n- verify\n" };
    const call = vi.fn(async (_name: string, _input: unknown) => ({
      actionId: "deferred-fixture", status: "waiting",
    }));
    await withAssistantModel([{ name: deferredActionTool.name, args: () => proposed }], async (port) => {
      const reply = await runtime.ask({
        id: "synthetic", name: "Synthetic", agent, model: "fixture",
        endpoint: "http://127.0.0.1:" + port + "/v1", env: {}, envKeys: [],
      }, { question: "Propose only the requested document.", intent: "screen.help", attachments: [] },
      [], AbortSignal.timeout(20000), { list: [deferredActionTool], call });
      expect(reply).toContain("synthetic desktop reply");
      expect(call).toHaveBeenCalledOnce();
      expect(call.mock.calls[0].slice(0, 2)).toEqual(["propose_action", proposed]);
    });
  },
  30000,
);

it.skipIf(
  process.env.GOGA_ASSISTANT_SECONDARY_FIXTURE !== "1" ||
    process.platform !== "darwin" ||
    process.arch !== "arm64",
).each(["qwen", "codex"] as const)(
  "reopens and executes a deferred proposal once through the bundled %s adapter",
  async (agent) => {
    const { withAssistantModel } = await import("./helpers/assistant-model-fixture");
    const { AssistantDomain } = await import("../src/host/assistant/domain");
    const { ManagedACP } = await import("../src/host/assistant/transport");
    const { createDeferredActionExecutor } = await import("../src/host/assistant/deferred-actions");
    const path = await import("node:path");
    const app = process.env.GOGA_ASSISTANT_PACKAGED_FIXTURE;
    const runtime = new ManagedACP(
      app ? path.join(app, "Contents/Resources/assistant-runtimes/qwen")
        : await realpath(path.resolve("node_modules/@qwen-code/qwen-code")),
      app ? path.join(app, "Contents/MacOS/Goga Desktop")
        : await realpath(path.resolve("node_modules/electron/dist/Electron.app/Contents/MacOS/Electron")),
    );
    const ask = vi.spyOn(runtime, "ask");
    const name = "deferred-native-example";
    const text = "{% if review %}\nverify:\n  agent: qwen\n{% endif %}\n";
    const relative = `.goga/workflows/${name}.yml`;
    const receipt = JSON.stringify({ operation: "file.create", path: relative, created: true });
    const outbound: string[] = [];
    let releaseAnswer!: () => void;
    const holdText = new Promise<void>((resolve) => { releaseAnswer = resolve; });
    await withAssistantModel([{ name: "propose_action", args: () => ({ kind: "file.create", path: relative, text }) }],
      async (port) => {
        await withAssistantConflict(async ({ svc, home, ref, owner, assertUntouched }) => {
          const workdir = await svc.assistantWorkingDirectory(ref, owner);
          const file = path.join(workdir.path, relative);
          const createFile = vi.spyOn(svc, "assistantCreateWorkspaceFile");
          const makeDomain = () => new AssistantDomain(
            home,
            {
              seal: (value) => Buffer.from(value).toString("base64"),
              open: (value) => Buffer.from(value, "base64").toString(),
            },
            (scope) => svc.assistantOwner(scope),
            runtime,
            assistantExecutor(svc),
            undefined, undefined, undefined,
            (scope, expected) => svc.assistantWorkingDirectory(scope, expected),
            undefined,
            createDeferredActionExecutor(svc),
          );
          let domain = makeDomain();
          try {
            const connection = await domain.saveConnection({
              name: "Bundled synthetic endpoint", agent,
              endpoint: "http://127.0.0.1:" + port + "/v1", model: "fixture",
            });
            const opened = await domain.open(ref, connection.id);
            const pending = domain.send(opened.handle, opened.generation, {
              question: "Propose creating the new example pipeline, then explain the result.",
              intent: "project.document.catalog.pipeline",
              attachments: [],
            });
            void pending.catch(() => {});
            let wait: ReturnType<typeof setTimeout> | undefined;
            try {
              const deferred = await Promise.race([
                pending,
                new Promise<never>((_, reject) => {
                  wait = setTimeout(() => reject(Error("The real adapter still waits for the review")), 12_000);
                }),
              ]);
              const interaction = deferred.interaction;
              expect(interaction).toMatchObject({
                status: "waiting", kind: "action", permission: { path: relative, mutates: true },
              });
              await expect(readFile(file)).rejects.toMatchObject({ code: "ENOENT" });
              expect(ask).toHaveBeenCalledOnce();
              expect(createFile).not.toHaveBeenCalled();

              domain.dispose();
              domain = makeDomain();
              const recovered = await domain.open(ref, connection.id);
              expect(recovered.interaction?.id).toBe(interaction!.id);
              const applied = await domain.resolveInteraction(recovered.handle, recovered.generation, interaction!.id, {
                kind: "action", allow: true,
              });
              expect(applied.interaction?.status).toBe("ready");
              expect(applied.messages.at(-1)?.receipts).toEqual([receipt]);
              const before = await lstat(file);
              await domain.resolveInteraction(recovered.handle, recovered.generation, interaction!.id, {
                kind: "action", allow: true,
              });
              expect(ask).toHaveBeenCalledOnce();

              releaseAnswer();
              const done = await domain.continueInteraction(recovered.handle, recovered.generation, interaction!.id);
              expect(done.interaction).toBeUndefined();
              expect(done.messages.at(-1)?.receipts).toEqual([receipt]);
              // Local Codex may prefix provider metadata advisories to the
              // plaintext answer; this is not a second tool result.
              expect(done.messages.at(-1)?.text).toContain("synthetic desktop reply");
              expect(ask).toHaveBeenCalledTimes(2);
              expect(ask.mock.calls[1][4]).toBeUndefined(); // no broker on result-only continuation
              const request = JSON.parse(outbound.at(-1)!);
              expect(JSON.stringify(request)).toContain(relative);
              expect(JSON.stringify(request.tools ?? [])).not.toMatch(/propose_action|create_project_pipeline|workspace_replace/);
              const after = await lstat(file);
              expect([after.ino, after.mtimeMs]).toEqual([before.ino, before.mtimeMs]);
              expect(await readFile(file, "utf8")).toBe(text);
              expect(createFile).toHaveBeenCalledOnce();
              await assertUntouched();
            } finally {
              clearTimeout(wait);
            }
          } finally {
            releaseAnswer();
            domain.dispose();
          }
        });
      },
      (body) => outbound.push(body),
      () => holdText,
      "synthetic desktop reply",
    );
  },
  90_000,
);

it("prepares a version-bound Bash pipeline check and never loses the write receipt if the subsequent CLI check fails", async () => {
  const { createHash } = await import("node:crypto");
  const { createDeferredActionExecutor, parsePreparedDeferredAction } = await import("../src/host/assistant/deferred-actions");
  const digest = (s: string) => createHash("sha256").update(s).digest("hex");
  const root = await realpath(await mkdtemp(join(tmpdir(), "assistant-checked-write-")));
  const { dev, ino } = await lstat(root, { bigint: true });
  const wd = { path: root, dev, ino };
  const path = ".goga/pipelines/sample.yml";
  const text = "name: Sample\ndescription: Check\n---\n- name: review\n  title: Review\n";
  const settings = digest("synthetic launch settings");
  const info = vi.fn(async () => ({ exitCode: 1, reason: "command_failed" }));
  const service = {
    assistantPipelineInfoBaseline: async () => ({
      version: await readFile(join(root, path), "utf8").then(digest, () => "missing"),
      settingsVersion: settings,
    }),
    assistantPipelineInfo: info,
    assistantCreateWorkspaceFile: async () => {
      await writeFile(join(root, path), text, { flag: "wx" });
      return { path, created: true };
    },
  };
  const actions = createDeferredActionExecutor(service as unknown as Parameters<typeof createDeferredActionExecutor>[0]);
  const signal = new AbortController().signal, verify = async () => {};
  try {
    await mkdir(join(root, ".goga", "pipelines"), { recursive: true });
    await expect(actions.prepare("A", wd, { kind: "pipeline.info", path }, signal, verify)).rejects.toThrow();
    const prepared = await actions.prepare("A", wd, { kind: "file.create", path, text, check: "pipeline-info" }, signal, verify);
    expect(prepared.permission.detail).toContain("[check] goga pipeline sample --info");
    expect(info).not.toHaveBeenCalled();
    const result = await actions.execute("A", wd, parsePreparedDeferredAction(JSON.parse(JSON.stringify(prepared))), signal, verify);
    expect(JSON.parse(result.receipt)).toEqual({ operation: "file.create", path, created: true });
    expect(JSON.parse(result.checkReceipt!)).toMatchObject({ operation: "bash_check", path, exitCode: 1, reason: "command_failed" });
    expect(info).toHaveBeenCalledExactlyOnceWith("A", path, wd, signal, digest(text), settings);
    const standalone = await actions.prepare("A", wd, { kind: "pipeline.info", path }, signal, verify);
    expect(standalone.permission.detail).toBe("goga pipeline sample --info");
    expect(() => parsePreparedDeferredAction({ ...standalone, permission: { ...standalone.permission, path: "other" } })).toThrow();
    expect(info).toHaveBeenCalledTimes(1);
  } finally { await rm(root, { recursive: true, force: true }); }
});

it("validates the exact edited pipeline including its preserved line endings and skips validation for a stale edit", async () => {
  const { createHash } = await import("node:crypto");
  const { createDeferredActionExecutor, DeferredActionStaleError } = await import("../src/host/assistant/deferred-actions");
  await withAssistantConflict(async ({svc, ref, owner, assertUntouched}) => {
    const wd = await svc.assistantWorkingDirectory(ref, owner);
    const signal = new AbortController().signal;
    const verify = async () => { await svc.assistantWorkingDirectory(ref, owner); };
    const rel = ".goga/pipelines/edit.yml", target = join(wd.path, rel);
    await mkdir(join(wd.path, ".goga", "pipelines"), {recursive:true});
    const original = "name: Example\r\ndescription: Example\r\n---\r\nreview:\r\n  title: Wrong\r\n";
    const changed = original.replace("Wrong", "Review");
    await writeFile(target, original);
    const run = vi.spyOn(svc, "assistantPipelineInfo").mockResolvedValue({exitCode: 0, stageCount: 1, stageIds: ["review"]});
    const actions = createDeferredActionExecutor(svc);
    const proposal = {kind: "file.edit", path: rel, edits: [{ oldText: "review:\n  title: Wrong", newText: "review:\n  title: Review" }], check: "pipeline-info"};
    const prepared = await actions.prepare(ref, wd, proposal, signal, verify);
    expect(prepared.permission.check).toBe("pipeline-info");
    expect(run).not.toHaveBeenCalled();
    const applied = await actions.execute(ref, wd, prepared, signal, verify);
    expect(await readFile(target, "utf8")).toBe(changed);
    expect(JSON.parse(applied.checkReceipt!)).toMatchObject({exitCode:0,stageIds:["review"]});
    expect(run.mock.calls[0]?.[4]).toBe(createHash("sha256").update(changed).digest("hex"));
    await expect(actions.execute(ref, wd, prepared, signal, verify)).rejects.toBeInstanceOf(DeferredActionStaleError);
    expect(run).toHaveBeenCalledOnce();
    await assertUntouched();
  });
}, 90_000);
