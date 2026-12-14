// Packaged, two-owner regression: a real managed topic created by Desktop and an
// original checkout. Only the CLI installation is shared; all data is temporary.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  mkdtemp,
  realpath,
  mkdir,
  writeFile,
  readFile,
  symlink,
  rm,
} from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { chromium } from "playwright-core";
import { createFixture } from "../release-smoke-scenario.mjs";
import { appLaunchOptions, observeChild } from "../packaged-app-smoke.mjs";
import { activePort, waitUntil } from "../smoke-cdp.mjs";

if (!process.argv[2] || !process.argv[3])
  throw Error(
    "Usage: node scripts/processes/topic-smoke.mjs <Goga Desktop.app> <installed goga executable>",
  );
const app = await realpath(process.argv[2]),
  goga = await realpath(process.argv[3]);
const temp = await realpath(
  await mkdtemp(path.join(os.tmpdir(), "goga-processes-topic-")),
);
const home = path.join(temp, "app-home"),
  appData = path.join(temp, "app-data");
let child,
  browser,
  closed,
  page,
  phase = "fixture";
const put = async (root, rel, body) => {
  const target = path.join(root, rel);
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, body);
  return target;
};
const pipe = (stage) =>
  `name: Scoped example\ndescription: Owner isolation exercise\n---\n- name: ${stage}\n  title: Scope-specific stage\n  prompt: Inspect this scope.\n`;
const rel = ".goga/pipelines/scoped.yml";
try {
  for (const dir of [home, appData, path.join(temp, "app-tmp")])
    await mkdir(dir, { mode: 0o700 });
  await mkdir(path.join(home, ".local/bin"), { recursive: true });
  await symlink(goga, path.join(home, ".local/bin/goga"));
  const { repo, projectId, git } = await createFixture(temp);
  const original = await put(repo, rel, pipe("only_project"));
  await git(["add", "--", rel]);
  await git(["commit", "-m", "Add synthetic process"]);
  const opts = appLaunchOptions(temp);
  opts.env.PATH = path.join(home, ".local/bin") + ":" + opts.env.PATH;
  child = spawn(
    path.join(app, "Contents/MacOS/Goga Desktop"),
    [
      // A normal Electron window can be occluded by another app during a UI test.
      // Keep real frames available to Playwright's pointer actionability checks.
      "--disable-backgrounding-occluded-windows",
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--user-data-dir=" + appData,
    ],
    opts,
  );
  closed = new Promise((r) => child.once("close", r));
  child.stdout.resume();
  child.stderr.resume();
  const port = await activePort(
    appData,
    observeChild(child).assertAlive,
    25000,
  );
  browser = await chromium.connectOverCDP("http://127.0.0.1:" + port.port, {
    noDefaults: true,
  });
  const ctx = browser.contexts()[0];
  page = ctx.pages()[0] ?? (await ctx.waitForEvent("page"));
  await page.bringToFront();
  page.setDefaultTimeout(15000);
  await page.waitForFunction(() => !!window.goga);
  const year = String(new Date().getFullYear()),
    branch = "managed-scope";
  phase = "create-managed-topic";
  const record = await page.evaluate(
    ({ projectId, year, branch }) =>
      window.goga.createTopicContext({
        projectId,
        year,
        branch,
        baseRef: "main",
      }),
    { year, projectId, branch },
  );
  assert.equal(record.state, "ready");
  assert.equal(record.ownership, "managed");
  assert.ok(record.path.startsWith(home + "/.goga/desktop/clones/"));
  const topicFile = await put(record.path, rel, pipe("only_topic"));
  const ownerKeys = [
      "projectId",
      "year",
      "topic",
      "branch",
      "contextId",
      "revision",
    ],
    ref = Object.fromEntries(ownerKeys.map((k) => [k, record[k]]));
  const reread = (owner) =>
    page.evaluate(
      (owner) =>
        window.goga
          .readProjectDocument(owner, { kind: "pipeline", name: "scoped" })
          .then((x) => x.text),
      owner,
    );
  assert.equal(await reread(projectId), pipe("only_project"));
  assert.equal(await reread(ref), pipe("only_topic"));
  await page.reload();
  await page.waitForFunction(() => !!window.goga);
  const button = (name) => page.getByRole("button", { name, exact: true });
  if (!(await button("Processes").isVisible()))
    await page
      .locator(`[data-project-target="${projectId}"] button.project-button`)
      .click();
  const graphNode = (id) =>
    page.locator("button.ps-select-node:visible").filter({ hasText: id });
  const openProcesses = async () => {
    await button("Processes").click();
    await page
      .getByRole("combobox", { name: "Pipeline", exact: true })
      .waitFor();
  };
  const picker = async (re) => {
    await button("Select another topic").click();
    await page.getByRole("row", { name: re }).click();
  };
  phase = "processes-primary";
  await openProcesses();
  await graphNode("only_project").waitFor();
  assert.equal(await graphNode("only_topic").count(), 0);
  phase = "select-topic";
  await picker(/^managed-scope /);
  phase = "processes-topic";
  await openProcesses();
  await graphNode("only_topic").waitFor();
  assert.equal(await graphNode("only_project").count(), 0);
  phase = "edit-and-save-topic";
  await button("YAML").first().click();
  const editor = page.locator(".cm-content:visible").first();
  await editor.click();
  await page.keyboard.press("Meta+a");
  await page.keyboard.insertText(pipe("saved_in_topic"));
  await page.getByRole("button", { name: "Save", exact: true }).click();
  await waitUntil(async () => (await reread(ref)) === pipe("saved_in_topic"), {
    timeout: 15000,
  });
  assert.equal(await readFile(topicFile, "utf8"), pipe("saved_in_topic"));
  assert.equal(await readFile(original, "utf8"), pipe("only_project"));
  phase = "restore-navigation-after-save";
  // Disk publication may finish before Desktop releases its short write interlock.
  const trigger = button("Select another topic");
  await waitUntil(() => trigger.isEnabled(), { timeout: 15000 });
  phase = "switch-back-primary";
  await picker(/^No topic/i);
  await openProcesses();
  await graphNode("only_project").waitFor();
  phase = "reopen-topic";
  await picker(/^managed-scope /);
  await openProcesses();
  // Inspect the saved source again after returning to the managed topic.
  await button("YAML").first().click();
  await page
    .locator(".cm-content:visible")
    .filter({ hasText: "saved_in_topic" })
    .waitFor();
  await button("Schema").first().click();
  await graphNode("saved_in_topic").waitFor();
  assert.deepEqual(await Promise.all([reread(projectId), reread(ref)]), [
    pipe("only_project"),
    pipe("saved_in_topic"),
  ]);
  console.log(
    JSON.stringify({
      ok: true,
      scope: "normal packaged Desktop",
      topicCreated: "createTopicContext",
      editorEntry: "Processes",
      switched: "project → topic → project → topic",
      savedOnlyInManagedClone: true,
      projectUnchanged: true,
    }),
  );
} catch (e) {
  const ui = await page
    ?.locator("body")
    .innerText({ timeout: 1000 })
    .catch(() => "");
  const trigger = await page?.evaluate(() => ({
    visibility: document.visibilityState,
    picker: document.querySelector(".topic-context-trigger")?.outerHTML,
    guardedButtons: document.querySelectorAll("[data-project-save-guard]").length,
    dialogs: document.querySelectorAll("dialog[open]").length,
  })).catch(() => null);
  throw Error(
    phase + ": " + String(e) + "\nFixture controls: " + JSON.stringify(trigger) + "\nVisible fixture: " + (ui ?? "").slice(-1550),
    { cause: e },
  );
} finally {
  await browser?.close().catch(() => {});
  if (child && child.exitCode === null && !child.signalCode)
    child.kill("SIGTERM");
  if (closed) await closed;
  await rm(temp, { recursive: true, force: true });
}
