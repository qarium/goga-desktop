// Drive the normal packaged window, preload and main process. Only private,
// synthetic files and a fresh application profile are used; no real stage runs.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  realpath,
  mkdir,
  writeFile,
  readFile,
  symlink,
  chmod,
} from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkFileSave, checkProcessesToolbar } from "../../tests/processes-toolbar-native.mjs";
import { createFixture } from "../release-smoke-scenario.mjs";
import { appLaunchOptions, assertDisposableRoot, observeChild } from "../packaged-app-smoke.mjs";
import { activePort, waitUntil } from "../smoke-cdp.mjs";
import { checkpoint, runPackagedProcesses } from "./packaged-supervisor.mjs";

async function checkSettingsLeave(page, projectId) {
  const sections = page.getByRole("tablist", { name: "Project sections" });
  const settings = sections.getByRole("button", { name: "Project settings", exact: true });
  const processes = sections.getByRole("button", { name: "Processes", exact: true });
  const activeProcesses = processes.and(page.locator('[aria-pressed="true"]'));
  const add = page.getByRole("button", { name: /Add variable/ });
  const rows = page.locator(".project-env-row:visible");
  const modal = page.getByRole("dialog", { name: "Unsaved project settings" });
  const read = () => page.evaluate(id => window.goga.readProjectSettings(id), projectId);

  await settings.click();
  await add.waitFor();
  checkpoint("settings-read-before");
  const before = await read();
  checkpoint("settings-add-blank");
  await add.click();
  checkpoint("settings-leave-blank");
  await rows.last().waitFor();
  await processes.click();
  await modal.or(activeProcesses).first().waitFor();
  assert.ok(!(await modal.isVisible()), "An untouched environment row must not prompt to save on leaving Settings");
  await activeProcesses.waitFor();
  checkpoint("settings-check-blank");
  assert.equal((await read()).version, before.version, "Leaving with just a blank row must not persist settings");

  checkpoint("settings-reopen");
  await settings.click();
  const settingsTabs = page.getByRole("navigation", { name: "Project settings sections" });
  await settingsTabs.waitFor();
  for (const name of ["Workflows", "Pipelines", "Profiles"]) {
    assert.equal(await settingsTabs.getByRole("button", { name, exact: true }).count(), 0,
      name + " belongs in Processes, not in project settings");
  }
  checkpoint("settings-fill");
  await add.click();
  const key = "PROCESS_SMOKE_TEST";
  await rows.last().getByLabel(/^Name \d+$/).fill(key);
  await rows.last().getByLabel(/^Value \d+$/).fill("keep me");
  await add.click();
  await processes.click();
  checkpoint("settings-save");
  await modal.getByRole("button", { name: "Save and continue", exact: true }).click();
  // The renderer returns validation errors to Settings instead of navigating.
  // Surface their text, not a timeout waiting for the destination. This fixture
  // contains only synthetic values; only the fact that our test key was saved is reported.
  checkpoint("settings-leave-saved");
  const issue = page.locator(".project-settings-panel:visible [role=alert]:visible");
  await activeProcesses.or(issue).first().waitFor();
  if (await issue.count()) {
    const current = await read();
    assert.fail(JSON.stringify({
      section: await sections.locator('[aria-pressed="true"]').innerText(),
      modal: await modal.isVisible(),
      error: await issue.first().innerText(),
      savedTestKey: current.value.env.some(row => row.key === key),
    }));
  }
  await activeProcesses.waitFor();
  assert.ok(!(await modal.isVisible()), "A blank row must not prevent saving and leaving Settings");
  checkpoint("settings-check-saved");
  const saved = await read();
  assert.deepEqual(saved.value.env.map(({ key, value }) => [key, value]), [
    ...before.value.env.map(({ key, value }) => [key, value]), [key, "keep me"],
  ], "Only the real environment variable should be saved");

  checkpoint("settings-global");
  await page.getByRole("button", { name: "Settings", exact: true }).click();
  const globalTabs = page.getByRole("navigation", { name: "Settings sections", exact: true });
  checkpoint("settings-global-profiles");
  await globalTabs.getByRole("button", { name: "Profiles", exact: true }).click();
  await page.getByRole("button", { name: /New profile/ }).waitFor();
  checkpoint("settings-global-back");
  await page.locator(".structured-settings").getByRole("button", { name: /Back$/ }).click();
  await processes.click();
  await activeProcesses.waitFor();
}
async function exercise(app, temp) {
  await assertDisposableRoot(temp);
  const { chromium } = await import("playwright-core");
  const exe = path.join(app, "Contents/MacOS/Goga Desktop");
  let child, browser, closed, checked = false;
  try {
  checkpoint("fixture");
  for (const d of ["app-data", "app-home", "app-tmp"])
    await mkdir(path.join(temp, d), { mode: 0o700 });
  const { repo, projectId } = await createFixture(temp),
    home = path.join(temp, "app-home");
  const put = async (dir, file, text) => {
    const dest = path.join(dir, file);
    await mkdir(path.dirname(dest), { recursive: true });
    await writeFile(dest, text);
    return dest;
  };
  // Reproduce a project CLI newer than the bundled compiler. Only the app’s
  // own compiler should run, regardless of this launcher’s metadata.
  const binDir = path.join(home, ".local", "bin"),
    installation = path.join(temp, "engine");
  const bin = await put(
    installation,
    "bin/goga",
    "#!" + installation + "/bin/python\nfrom goga.cli import app\n",
  );
  await chmod(bin, 0o755);
  await mkdir(binDir, { recursive: true });
  await symlink(bin, path.join(binDir, "goga"));
  await put(
    installation,
    "lib/python3.14/site-packages/goga-2.1.7.dist-info/METADATA",
    "Name: goga\nVersion: 2.1.7\n",
  );
  const p = await put(
    repo,
    ".goga/pipelines/qa:agenda.yml",
    "name: Human title\ndescription: Check visuals\n---\n- name: collect\n  title: Gather\n  prompt: Collect input\n",
  );
  const w = await put(
    repo,
    ".goga/workflows/qa:agenda.yml",
    `profile: default
prompt: Always keep sources.
stages:
  collect:
    assistants:
      incident-reader:
        when: message
{% macro step(n) %}
  check_{{ n | lower }}:
    title: Verify {{ n }}
    prompt: Verify {{ n }}.
    after: [collect]
{% endmacro %}
{% if checks %}
extend:
{% for n in checks %}
{{ step(n) }}
{% endfor %}
{% endif %}
`,
  );
  // This workflow has no matching pipeline file: a manual selection must still
  // have a real, observable effect on the currently selected pipeline.
  const overlayText = "extend:\n  check_selected_overlay:\n    title: Selected workflow only\n    prompt: Check the selection.\n    after: [collect]\n";
  const overlayFile = await put(repo, ".goga/workflows/qa:overlay.yml", overlayText);
  const f = await put(
    repo,
    ".goga/profiles/default.yml",
    "checks: [API, UI]\n",
  );
  const libraryText =
      "name: Library review\ndescription: &instruction Inspect changes\n---\n- name: inspect\n  title: Inspect\n  prompt: *instruction\n",
    libraryFile = await put(
      home,
      ".goga/pipelines/zz:library.yml",
      libraryText,
    ),
    workflowTail =
      "env:\n  LABEL: example\n{% if false %}\nprompt: Not active.\n{% endif %}\n",
    localTemplate =
      "profile: default\nstages:\n  inspect:\n    prompt: Static.\n" +
      workflowTail,
    overrideFile = await put(
      repo,
      ".goga/workflows/zz:library.yml",
      localTemplate,
    );
  const moveHeader = "name: Move\r\ndescription: Reorder stages\r\n---\r\n";
  const moveBlocks = ["alpha", "beta", "gamma"].map(
    (name) => `- name: ${name}\r\n  title: ${name}\r\n  prompt: Task ${name}`,
  );
  const moveText = moveHeader + moveBlocks.join("\r\n\r\n");
  const movable = await put(repo, ".goga/pipelines/zz:move.yml", moveText);
  const longSource = "name: Long chain\ndescription: Check expanded diagram\n---\n" +
    Array.from({ length: 16 }, (_, i) =>
      `- name: step_${i}\n  title: Stage ${i}\n` +
      (i === 0 ? "  prompt: |-\n    # Checklist\n    - **Check** the `result`\n"
        : i === 1 ? "  script: |-\n    if true; then echo 'done'; fi\n"
        : `  prompt: Inspect step ${i}\n`)
    ).join("");
  const longPipeline = await put(repo, ".goga/pipelines/zz:wrapped.yml", longSource);
  const readInputs = () =>
      Promise.all([p, w, f].map((x) => readFile(x, "utf8"))),
    before = await readInputs();
  checkpoint("app-launch");
  child = spawn(
    exe,
    [
      // A normal Electron window can be occluded by another app during a UI test.
      // Keep real frames available to Playwright's pointer actionability checks.
      "--disable-backgrounding-occluded-windows",
      // This disposable UI test never needs access to the macOS login keychain.
      "--use-mock-keychain",
      // Per-process macOS preference: cover non-overlay scrollbars on every runner.
      "-AppleShowScrollBars",
      "Always",
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--user-data-dir=" + path.join(temp, "app-data"),
    ],
    appLaunchOptions(temp),
  );
  closed = new Promise((r) => child.once("close", r));
  child.stdout.resume();
  child.stderr.resume();
  checkpoint("cdp-port");
  const port = await activePort(
    path.join(temp, "app-data"),
    observeChild(child).assertAlive,
    25000,
  );
  checkpoint("cdp-connect");
  browser = await chromium.connectOverCDP("http://127.0.0.1:" + port.port, {
    noDefaults: true, timeout: 18000,
  });
  checkpoint("first-page");
  const ctx = browser.contexts()[0],
    page = ctx.pages()[0] ?? (await ctx.waitForEvent("page", { timeout: 18000 }));
  checkpoint("preload");
  await page.bringToFront();
  page.setDefaultTimeout(18000);
  // waitForFunction tests truthiness synchronously; a Promise for false is
  // truthy. Poll completed IPC reads, not the Promise object from the first read.
  const waitForHost = (check, arg) =>
    waitUntil(() => page.evaluate(check, arg), { timeout: 18000 });
  await page.waitForFunction(() => !!window.goga);
  const actual = await page.evaluate(() => window.goga.listProjects());
  assert.equal(actual.length, 1, "Only the synthetic project may be visible");
  assert.equal(actual[0].id, projectId);
  const project = page.locator(
    '[data-project-target="' + projectId + '"] .project-button',
  );
  page.on("pageerror", () => console.error("Packaged renderer reported an exception"));
  // On a new profile the shell may restore the first project or start on Home.
  if (
    !(await page
      .getByRole("button", { name: "Processes", exact: true })
      .isVisible())
  )
    await project.first().click();
  checkpoint("settings");
  await checkSettingsLeave(page, projectId);
  checkpoint("diagram");
  const node = (id) =>
    page.locator("button.ps-select-node").filter({ hasText: id });
  try {
    await node("check_api").waitFor();
  } catch (e) {
    const receipt = await page.evaluate(
      (id) =>
        window.goga.previewProcess(id, {
          pipeline: "qa:agenda",
          workflow: null,
          profile: null,
        }),
      projectId,
    );
    throw Error(
      "Processed project did not show its generated stage: " +
        JSON.stringify(receipt.diagnostic ?? receipt.stages.map((s) => s.id)) +
        " / " +
        (
          await page
            .locator("main")
            .innerText()
            .catch(() => "")
        ).slice(-800),
      { cause: e },
    );
  }
  // No provider is installed in this fixture. A runtime name is source data, not
  // a requirement for browsing the workflow and its profile-generated stages.
  await node("collect").click();
  await page.getByText("incident-reader", { exact: true }).first().waitFor();
  assert.equal(
    await page.getByText("Preview unavailable.", { exact: true }).count(),
    0,
  );
  assert.deepEqual(await readInputs(), before);
  await page.getByRole("button", { name: "Expand Diagram", exact: true }).click();
  const drawing = page.locator(".pw-workspace:visible [data-kind='process-graph']");
  const fits = await drawing.evaluate(el => {
    const area = el.getBoundingClientRect(), workspace = el.closest(".pw-workspace").getBoundingClientRect();
    const items = [...el.querySelectorAll(".ps-stage-node, path[marker-end], .ps-drop-slot")];
    return items.length > 3 && area.bottom <= workspace.bottom + 1 &&
      area.bottom <= innerHeight + 1 && el.scrollWidth <= el.clientWidth + 1 &&
      el.scrollHeight <= el.clientHeight + 1 && items.every(item => {
        const r = item.getBoundingClientRect();
        return r.left >= area.left + 7 && r.right <= area.right - 7 &&
          r.top >= area.top + 7 && r.bottom <= area.bottom - 7;
      });
  });
  assert.ok(fits, "The whole expanded diagram fits within the real Processes workspace");
  await page.keyboard.press("Escape");
  const selectWorkflow = async (option) => {
    await page.getByRole("combobox", { name: "Workflow", exact: true }).click();
    await page.getByRole("listbox", { name: "Workflow", exact: true })
      .getByRole("option", { name: option }).click();
  };
  const selectedStage = node("check_selected_overlay");
  checkpoint("workflow");
  await selectWorkflow(/^qa:overlay(?:\s|$)/);
  assert.equal(await page.getByRole("checkbox", {name:"Apply this workflow to the preview"}).count(), 0,
    "Selecting a workflow must not require a second confirmation");
  await selectedStage.waitFor();
  assert.equal(await node("check_api").count(), 0);
  await page.getByRole("group", { name: "Process view", exact: true }).getByRole("button", { name: "YAML", exact: true }).click();
  await page.getByRole("region", { name: "Workflow", exact: true })
    .getByRole("button", { name: "Close file .goga/workflows/qa:overlay.yml", exact: true }).click();
  await page.getByRole("button", { name:"Schema", exact:true }).click();
  // Wait for the actual post-close compilation rather than merely catching
  // the transient state that occurs while switching between YAML and Schema.
  await node("collect").waitFor();
  await selectedStage.waitFor({state:"detached"});
  assert.equal(await page.locator("button.ps-select-node").count(), 1, "Closing Workflow must preview the base pipeline");
  await selectWorkflow(/^qa:overlay(?:\s|$)/);
  await selectedStage.waitFor();
  assert.deepEqual(await readInputs(), before);
  assert.equal(await readFile(overlayFile, "utf8"), overlayText);
  await selectWorkflow(/^Automatic$/);
  await node("check_api").waitFor();
  await selectedStage.waitFor({state:"detached"});
  checkpoint("toolbar");
  await checkProcessesToolbar(page);
  await node("check_ui").click();
  const toolbar = page.locator(".pw-workspace:visible .pw-toolbar");
  const profilePicker = toolbar.getByRole("combobox", { name: "Profile", exact: true });
  const newProfile = page.getByRole("option", { name: /^one\b/ });
  await profilePicker.click();
  assert.equal(await newProfile.count(), 0);
  await page.keyboard.press("Escape");
  const one = await put(repo, ".goga/profiles/one.yml", "checks: [UI]\n");
  await toolbar.getByRole("button", { name: "Refresh", exact: true }).click();
  await profilePicker.click();
  await newProfile.click();
  await node("check_api").waitFor({ state: "detached" });
  await node("check_ui").waitFor();
  assert.deepEqual(await readInputs(), before);
  await page.getByRole("button", { name: "YAML", exact: true }).first().click();
  await page.locator(".cm-content").first().waitFor();
  assert.equal(await page.locator(".cm-content:visible").count(), 3);
  checkpoint("yaml");
  const yamlWorkspace = page.getByRole("region", { name: "YAML workspace", exact: true });
  await yamlWorkspace.waitFor();
  assert.equal(await yamlWorkspace.getByRole("heading", { name: "YAML workspace" }).count(), 0);
  assert.equal(await yamlWorkspace.getByText("Edit the source files, not the rendered output.").count(), 0);
  // The disposable profile has no configured connection. Opening the real
  // panel must not need an account; never submit a prompt or start a model.
  await toolbar.getByRole("button", { name: "Processes assistant", exact: true }).click();
  const assistantPanel = page.getByRole("complementary", { name: "Assistant", exact: true });
  await assistantPanel.waitFor();
  await assistantPanel.getByRole("region", { name: "How can I help with processes?", exact: true }).waitFor({ timeout: 6000 });
  for (const name of ["Pipelines", "Workflows", "Profiles"])
    await assistantPanel.getByRole("button", { name: "Preview " + name, exact: true }).waitFor();
  await assistantPanel.getByRole("button", { name: "Remove Workflows", exact: true }).click();
  assert.equal(await assistantPanel.getByRole("button", { name: "Preview Workflows", exact: true }).count(), 0);
  await assistantPanel.getByRole("button", { name: "Close assistant", exact: true }).click();
  await assistantPanel.waitFor({ state: "hidden" });
  // The selector value and the open document must always agree. Exercise
  // this through the real controls, including closing the last open source.
  const picker = (kind) => toolbar.getByRole("combobox", { name: kind, exact: true });
  const pane = (kind) => page.getByRole("region", { name: kind, exact: true });
  const names = { Pipeline: "qa:agenda", Workflow: "qa:agenda", Profile: "one" };
  const option = (kind) => page.getByRole("listbox", { name: kind, exact: true })
    .getByRole("option", { name: new RegExp("^" + names[kind] + "(?:\\s|$)") });
  const closePrompt = page.getByRole("dialog", { name: "Save changes before closing?", exact: true });
  const closeFile = async (kind, decision) => {
    await pane(kind).getByRole("button", { name: /^Close file / }).click();
    if (decision) {
      await closePrompt.getByRole("button", { name: decision, exact: true }).click();
      await closePrompt.waitFor({ state: "detached" });
      if (decision === "Stay here") {
        assert.equal((await picker(kind).innerText()).trim(), names[kind]);
        assert.ok(await pane(kind).isVisible());
        return;
      }
    }
    await pane(kind).waitFor({ state: "detached" });
    assert.notEqual((await picker(kind).innerText()).trim(), names[kind],
      "Closing " + kind + " must clear its visible selector value");
    await picker(kind).click();
    assert.equal(await option(kind).getAttribute("aria-selected"), "false",
      "The closed file must stay available and deselected");
    await page.keyboard.press("Escape");
  };
  const chooseFile = async (kind) => {
    await picker(kind).click();
    await option(kind).click();
    await pane(kind).locator(".cm-content").waitFor();
    assert.equal((await picker(kind).innerText()).trim(), names[kind]);
  };
  const workflowPane = pane("Workflow");
  const profilePane = pane("Profile");
  await checkFileSave(page.getByRole("region", { name: "Pipeline", exact: true }), ".goga/pipelines/qa:agenda.yml");
  await checkFileSave(workflowPane, ".goga/workflows/qa:agenda.yml");
  const saveProfile = await checkFileSave(profilePane, ".goga/profiles/one.yml");
  await page.getByRole("button", { name: "Expand all", exact: true }).click();
  await workflowPane.getByRole("button", { name: "Expand document", exact: true }).click();
  assert.equal(await page.locator(".cm-content:visible").count(), 1);
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".cm-content:visible").count(), 3);
  assert.equal(await page.getByRole("button", { name: "Restore", exact: true }).getAttribute("aria-expanded"), "true");
  await page.keyboard.press("Escape");
  const saveAll = toolbar.getByRole("button", { name: "Save", exact: true });
  assert.ok(await saveAll.isDisabled());
  checkpoint("save");
  const workflowText = before[1] + "# saved together with the profile\n";
  const editWorkflow = async () => {
    await workflowPane.locator(".cm-content").click();
    await page.keyboard.press("Meta+a");
    await page.keyboard.insertText(workflowText);
  };
  const draftLine = workflowPane.getByText("# saved together with the profile", { exact: true });
  await editWorkflow();
  await closeFile("Workflow", "Stay here");
  await draftLine.waitFor();
  await closeFile("Workflow", "Discard changes");
  assert.equal(await page.locator(".cm-content:visible").count(), 2);
  assert.equal((await picker("Pipeline").innerText()).trim(), names.Pipeline);
  assert.equal((await picker("Profile").innerText()).trim(), names.Profile);
  await chooseFile("Workflow");
  assert.equal(await draftLine.count(), 0, "A discarded draft must not be restored on reselect");
  assert.ok(await saveAll.isDisabled());
  await editWorkflow();
  await draftLine.waitFor();
  assert.deepEqual(await readInputs(), before);
  const profile = profilePane.locator(".cm-content");
  await profilePane.getByRole("button", { name: "Expand document", exact: true }).click();
  await profile.click();
  await page.keyboard.press("Meta+a");
  const profileText = "checks: [UI, DOCS]\n";
  await page.keyboard.insertText(profileText);
  assert.deepEqual(await readInputs(), before);
  assert.equal(await readFile(one, "utf8"), "checks: [UI]\n");
  await saveProfile.click();
  await waitUntil(async () =>
    (await readFile(one, "utf8")) === profileText &&
    (await saveProfile.isDisabled()) &&
    (await saveAll.isEnabled()), { timeout: 18000 });
  assert.deepEqual(await readInputs(), before, "Saving the profile must not save the hidden workflow");
  // Leave two drafts for the common Save and verify the hidden one survives
  // the single-file save and is part of the subsequent transaction.
  const groupProfileText = profileText + "# saved together with the workflow\n";
  await profile.click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText(groupProfileText);
  await saveAll.click();
  await waitForHost(
    ([id, expected]) =>
      window.goga
        .readProjectDocument(id, { kind: "profile", name: "one" })
        .then((x) => x.text === expected),
    [projectId, groupProfileText],
  );
  assert.equal(await readFile(w, "utf8"), workflowText);
  before[1] = workflowText;
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".cm-content:visible").count(), 3);
  await closeFile("Workflow");
  assert.equal(await page.locator(".cm-content:visible").count(), 2);
  await chooseFile("Workflow");
  await draftLine.waitFor();
  assert.equal(await page.locator(".cm-content:visible").count(), 3);
  await closeFile("Pipeline");
  assert.equal((await picker("Workflow").innerText()).trim(), names.Workflow);
  assert.equal((await picker("Profile").innerText()).trim(), names.Profile);
  assert.equal(await page.locator(".cm-content:visible").count(), 2);
  await closeFile("Workflow");
  await profilePane.locator(".cm-content").waitFor();
  await closeFile("Profile");
  assert.equal(await page.locator(".cm-content:visible").count(), 0);
  // An empty YAML view is valid. Reopen without the old "Show …" buttons;
  // choosing one selector must not silently undo explicit closes of others.
  await chooseFile("Profile");
  assert.equal(await page.locator(".cm-content:visible").count(), 1);
  await chooseFile("Pipeline");
  assert.equal(await page.locator(".cm-content:visible").count(), 2);
  await chooseFile("Workflow");
  assert.equal(await page.locator(".cm-content:visible").count(), 3);
  await page
    .getByRole("button", { name: "Schema", exact: true })
    .first()
    .click();
  await node("check_docs").waitFor();
  assert.deepEqual(await readInputs(), before);
  checkpoint("library");
  // A read-only library pipeline does not own its project workflow. Edit a
  // literal stage of that template without replacing the generated suffix.
  await page.getByRole("combobox", { name: "Pipeline", exact: true }).click();
  await page.getByRole("option", { name: /^zz:library\b/ }).click();
  await toolbar.getByRole("button", { name: "YAML", exact: true }).click();
  const externalPane = page.getByRole("region", { name: "Pipeline", exact: true });
  await externalPane.getByRole("button", { name: "Make a copy", exact: true }).waitFor();
  await checkFileSave(externalPane, "~/.goga/pipelines/zz:library.yml");
  await toolbar.getByRole("button", { name: "Schema", exact: true }).click();
  await node("inspect").click();
  assert.equal(
    await page
      .getByRole("button", { name: "Add pipeline field", exact: true })
      .count(),
    0,
  );
  await page
    .getByRole("button", { name: "Add workflow field", exact: true })
    .click();
  const dialog = page.getByRole("dialog");
  await dialog
    .getByRole("combobox", { name: "Field", exact: true })
    .selectOption("env");
  await dialog
    .getByRole("textbox", { name: "Key", exact: true })
    .fill("FORMAT");
  await dialog.getByRole("button", { name: "Add", exact: true }).click();
  await dialog
    .getByRole("textbox", { name: "FORMAT", exact: true })
    .fill("markdown");
  await dialog.getByRole("button", { name: "Apply", exact: true }).click();
  await saveAll.click();
  await waitForHost(
    (id) =>
      window.goga
        .readProjectDocument(id, { kind: "workflow", name: "zz:library" })
        .then((doc) => doc.text.includes("FORMAT: markdown")),
    projectId,
  );
  assert.equal(await readFile(libraryFile, "utf8"), libraryText);
  assert.ok((await readFile(overrideFile, "utf8")).endsWith(workflowTail));
  assert.deepEqual(await readInputs(), before);
  await page.getByRole("combobox", { name: "Pipeline", exact: true }).click();
  checkpoint("reorder");
  await page.getByRole("option", { name: /^zz:move\b/ }).click();
  const card = (id) => page.locator(".ps-stage-node").filter({ has: node(id) });
  await card("alpha").waitFor();
  await card("alpha").dragTo(card("alpha"), {
    sourcePosition: { x: 70, y: 25 },
    targetPosition: { x: 15, y: 30 },
  });
  assert.equal(
    await page.locator(".pw-workspace [role=alert]:visible").count(),
    0,
  );
  assert.ok(await saveAll.isDisabled(), "no-op drag leaves all files clean");
  assert.equal(await readFile(movable, "utf8"), moveText);
  await card("gamma").dragTo(card("alpha"), {
    targetPosition: { x: 15, y: 30 },
  });
  await saveAll.click();
  const moved =
    moveHeader + [moveBlocks[2], moveBlocks[0], moveBlocks[1]].join("\r\n\r\n");
  await waitForHost(
    ([id, expected]) =>
      window.goga
        .readProjectDocument(id, { kind: "pipeline", name: "zz:move" })
        .then((doc) => doc.text === expected),
    [projectId, moved],
  );
  assert.equal(await readFile(movable, "utf8"), moved);
  checkpoint("long-diagram");
  // A real preview on a fresh profile: expanding a long editable pipeline
  // must reflow the cards, not write or reorder its source.
  await page.getByRole("combobox", { name: "Pipeline", exact: true }).click();
  await page.getByRole("option", { name: /^zz:wrapped\b/ }).click();
  await node("step_15").waitFor();
  const countRows = () => drawing.locator(".ps-stage-node").evaluateAll(nodes =>
    new Set(nodes.map(n => Math.round(n.getBoundingClientRect().top))).size
  );
  assert.equal(await countRows(), 1);
  await page.getByRole("button", { name: "Expand Diagram", exact: true }).click();
  await waitUntil(async () => await countRows() > 1, { timeout: 5000 });
  const wrappedRows = await countRows();
  assert.equal(await drawing.locator("path[marker-end]").count(), 15);
  await page.keyboard.press("Escape");
  assert.equal(await countRows(), 1);
  assert.equal(await readFile(longPipeline, "utf8"), longSource);
  await node("step_0").click();
  const promptValue = page.locator(".ps-field-cell .ps-prompt-value").first();
  const heading = promptValue.getByRole("heading", { name: "Checklist", exact: true });
  await heading.waitFor();
  assert.equal(await promptValue.locator("li strong").textContent(), "Check");
  assert.equal(await promptValue.locator("li code").textContent(), "result");
  assert.ok(await heading.evaluate(h =>
    getComputedStyle(h).fontSize === getComputedStyle(h.closest(".ps-value")).fontSize &&
    parseFloat(getComputedStyle(h).marginTop) === 0
  ), "Markdown headings must not enlarge the field");
  await page.getByRole("button", {name:"Edit prompt · Pipeline"}).click();
  const fieldDialog = page.getByRole("dialog");
  assert.equal(await fieldDialog.getByRole("textbox", {name:"prompt",exact:true}).inputValue(),
    "# Checklist\n- **Check** the `result`");
  await fieldDialog.getByRole("button", {name:"Cancel",exact:true}).click();
  // Exact stage name: the same diagram also contains step_10 through step_15.
  await page.getByRole("button", {name:/^step_1 Stage 1 Script$/}).click();
  const scriptValue = page.locator(".ps-field-cell .ps-script-preview");
  assert.equal(await scriptValue.locator(".overview-keyword").first().textContent(), "if");
  assert.ok(await scriptValue.locator(".overview-keyword").first().evaluate(el =>
    getComputedStyle(el).color !== getComputedStyle(el.parentElement).color
  ), "Script tokens have visible syntax colors");
  await page.getByRole("button", {name:"Edit script · Pipeline"}).click();
  await fieldDialog.locator(".cm-content .overview-keyword").first().waitFor();
  await fieldDialog.getByRole("button", {name:"Cancel",exact:true}).click();
  assert.equal(await readFile(longPipeline, "utf8"), longSource);
  console.log(
    JSON.stringify({
      ok: true,
      wrappedRowsFor16Stages: wrappedRows,
      compactMarkdownAndScriptHighlighting: true,
      bundle: path.basename(app),
      stagesBefore: ["collect", "check_api", "check_ui"],
      stagesAfter: ["collect", "check_ui", "check_docs"],
      sourcesRewrittenBySwitch: 0,
      differentNamedWorkflowAppliedOnSelectCloseAndReselect: true,
      visibleStageWithUndeclaredAssistant: "collect",
      externalPipelineUntouchedAfterWorkflowSave: true,
      noOpDropStayedClean: true,
      reorderedPipelineByteExact: true,
      yamlEditors: 3,
      settingsLeave: "blank row ignored, real edit saved, legacy tabs absent",
      closeAndReopenUsingSelectors: ["Pipeline", "Workflow", "Profile"],
      keptDraftOnStayAndReopenedSavedTextAfterDiscard: true,
      recoveredFromEmptyYaml: true,
      sameSectionAssistantAcrossViews: true,
      refreshDiscoveredNewProfile: true,
      processesHelpShownWithoutConnection: true,
      savedIndependently: "profile one",
      savedTogether: ["hidden workflow qa:agenda", "profile one"],
      expandedSingleAndRestored: true,
      transport: "packaged Electron renderer/preload/main",
    }),
  );
  checked = true;
} catch (error) {
  // Log only a category before teardown: an assertion/selector may contain file content.
  const category = error?.name === "TimeoutError" ? "action-timeout"
    : error?.code === "ERR_ASSERTION" ? "assertion" : "worker";
  process.stderr.write("processes-failure:" + category + "\n");
  throw error;
} finally {
  if (checked) checkpoint("shutdown");
  const running = () => child && child.exitCode === null && !child.signalCode;
  // If a real assertion has already failed, do not wait for another round-trip
  // to the same unresponsive renderer before reporting it. Only our own child.
  if (!checked && running()) child.kill("SIGKILL");
  if (checked && browser) await browser.close({ reason: "Processes smoke finished" }).catch(() => {});
  if (running()) child.kill("SIGTERM");
  if (closed) await closed;
}
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [app, mode, root, ...extra] = process.argv.slice(2);
  try {
    if (!app || extra.length) throw Error("Invalid Processes smoke arguments");
    if (!mode && !root) process.stdout.write(await runPackagedProcesses(await realpath(app)));
    else if (mode === "--owned" && root) await exercise(await realpath(app), root);
    else throw Error("Invalid Processes smoke arguments");
  } catch (error) {
    // Worker assertion/Playwright errors can contain rendered text. The owner
    // reports only the last fixed checkpoint and whether the deadline expired.
    console.error(mode ? "Processes worker failed" : error.message);
    process.exitCode = 1;
  }
}
