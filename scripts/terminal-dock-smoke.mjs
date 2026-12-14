// Run against a normal packaged app. All projects, shell commands, settings and
// the localhost dashboard belong to a fresh temporary fixture, never to the user.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import http from "node:http";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { chromium } from "playwright-core";
import { createFixture } from "./release-smoke-scenario.mjs";
import { activePort, waitUntil } from "./smoke-cdp.mjs";
import { appLaunchOptions, observeChild } from "./packaged-app-smoke.mjs";

if (!process.argv[2] || !process.argv[3])
  throw Error(
    "Usage: node scripts/terminal-dock-smoke.mjs <Goga Desktop.app> <installed goga executable>",
  );
const app = await realpath(process.argv[2]),
  cli = await realpath(process.argv[3]);
const root = await realpath(
  await mkdtemp(path.join(os.tmpdir(), "goga-terminal-dock-")),
);
const home = path.join(root, "app-home"),
  data = path.join(root, "app-data");
let phase = "fixture",
  child,
  closed,
  browser,
  shell;
const owners = [];
const runName = "Dock test run",
  startedAt = new Date().toISOString();
let probes = 0,
  dashboardLoads = 0,
  viewport,
  viewportLoad = 0;
const dashboard = http.createServer((req, res) => {
  res.setHeader("cache-control", "no-store");
  if (req.method !== "GET") return res.writeHead(405).end();
  if (req.url === "/api/status") probes++;
  if (req.url === "/api/status")
    return res.writeHead(200, { "content-type": "application/json" }).end(
      JSON.stringify({
        flow_name: runName,
        run_id: "dock-run-1",
        run_status: "running",
        started_at: startedAt,
        stages: [],
      }),
    );
  if (req.url?.startsWith("/fixture-viewport?")) {
    const q = new URL(req.url, "http://localhost").searchParams;
    const [width, height, load, n] = ["w", "h", "load", "n"].map((k) =>
      Number(q.get(k)),
    );
    if (load === dashboardLoads && (load !== viewportLoad || n > viewport?.n)) {
      viewportLoad = load;
      viewport = { width, height, n };
    }
    return res.writeHead(204).end();
  }
  if (req.url === "/") {
    dashboardLoads++;
    return res
      .writeHead(200, { "content-type": "text/html;charset=utf-8" })
      .end(
        `<!doctype html><title>Terminal dock test dashboard</title><p>Dock fixture</p>
       <script>let n=0; const report=()=>fetch('/fixture-viewport?w='+innerWidth+
       '&h='+innerHeight+'&load=${dashboardLoads}&n='+ ++n).catch(()=>{});
       addEventListener('resize',report); report();</script>`,
      );
  }
  res.writeHead(404).end();
});
const file = async (name) =>
  readFile(path.join(root, name), "utf8").catch((e) => {
    if (e.code === "ENOENT") return "";
    throw e;
  });
const quote = (s) => "'" + s.replaceAll("'", "'\\''") + "'";
try {
  for (const dir of [
    home,
    data,
    path.join(root, "app-tmp"),
    path.join(root, "project-b"),
  ])
    await mkdir(dir, { mode: 0o700 });
  const a = await createFixture(root),
    b = await createFixture(path.join(root, "project-b"));
  await mkdir(path.join(home, ".local/bin"), { recursive: true });
  await symlink(cli, path.join(home, ".local/bin/goga"));
  const registry = path.join(home, ".goga/desktop/projects.json");
  const records = JSON.parse(await readFile(registry, "utf8"));
  records.projects[0].name = "Fixture Alpha";
  records.projects.push({
    id: b.projectId,
    name: "Fixture Beta",
    path: b.repo,
  });
  await writeFile(registry, JSON.stringify(records));
  dashboard.listen(0, "127.0.0.1");
  await once(dashboard, "listening");
  const origin = "http://127.0.0.1:" + dashboard.address().port;
  const opts = appLaunchOptions(root);
  opts.env.PATH = path.join(home, ".local/bin") + ":" + opts.env.PATH;
  child = spawn(
    path.join(app, "Contents/MacOS/Goga Desktop"),
    [
      "--use-mock-keychain", // Do not prompt for the real macOS keychain when recording a fixture diagnostic.
      "--disable-backgrounding-occluded-windows",
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--user-data-dir=" + data,
    ],
    opts,
  );
  closed = once(child, "close");
  child.stdout.resume();
  child.stderr.on("data", (chunk) => {
    const t = String(chunk);
    if (
      /TypeError|ReferenceError|Uncaught|uncaughtException|Unhandled|crash|not defined/.test(
        t,
      )
    )
      console.error("Application:", t.slice(0, 1400));
  });
  const alive = observeChild(child).assertAlive,
    port = await activePort(data, alive, 25000);
  const until = (fn, timeout = 15000) =>
    waitUntil(fn, { assertAlive: alive, timeout });
  browser = await chromium.connectOverCDP("http://127.0.0.1:" + port.port, {
    noDefaults: true,
  });
  const ctx = browser.contexts()[0];
  shell = await until(() =>
    ctx.pages().find((p) => p.url().includes("index.html")),
  );
  shell.on("pageerror", (e) =>
    console.error("Renderer:", e.stack || e.message),
  );
  await shell.waitForFunction(() => !!window.goga);
  shell.on("console", (msg) => {
    if (msg.type() === "error")
      console.error("Console:", msg.text().slice(0, 1800));
  });
  shell.setDefaultTimeout(10000);
  const button = (label) =>
    shell.getByRole("button", { name: label, exact: true });
  const section = (name) =>
    shell
      .getByRole("tablist", { name: "Project sections" })
      .getByRole("button", { name, exact: true });
  const pinned = shell.locator('.terminal-dock-frame[data-mode="pinned"]');
  const currentSurface = shell.locator(".terminal-surface:visible");
  const fullTerminal = async (isPinned) => {
    assert.equal(
      await section("Terminal").getAttribute("aria-pressed"),
      "true",
    );
    await currentSurface.waitFor();
    assert.equal(
      await pinned.count(),
      0,
      "the full section must not duplicate the dock",
    );
    assert.equal(await shell.locator(".terminal-workspace:visible").count(), 1);
    const tools = shell.locator(".terminal-tabtools:visible");
    const center = async (name) => {
      const box = await tools
        .getByRole("button", { name, exact: true })
        .boundingBox();
      assert.ok(box, name + " must be in the same action row");
      return { x: box.x + box.width / 2, y: box.y + box.height / 2 };
    };
    const label = isPinned ? "Unpin terminal" : "Pin terminal to bottom";
    const [assistant, pin, refresh] = await Promise.all(
      ["Ask about selected terminal output", label, "Restart session"].map(
        center,
      ),
    );
    assert.ok(assistant.x < pin.x && pin.x < refresh.x);
    assert.ok(
      Math.max(assistant.y, pin.y, refresh.y) -
        Math.min(assistant.y, pin.y, refresh.y) <=
        2,
    );
    assert.equal(
      await button(label).getAttribute("aria-pressed"),
      String(isPinned),
    );
  };
  const assertArrowRight = async (expanded) => {
    const label = expanded
      ? "Collapse terminal panel"
      : "Expand terminal panel";
    // Check the position of the icon itself: a collapsed panel may also allow
    // a click on its heading to restore it.
    const arrows = pinned.getByRole("button", { name: label, exact: true });
    const glyph = await arrows.last().locator("svg").last().boundingBox();
    const unpin = await pinned
      .getByRole("button", { name: "Unpin terminal", exact: true })
      .boundingBox();
    assert.ok(
      glyph && unpin && glyph.x > unpin.x + unpin.width - 1,
      label + " should be the rightmost action",
    );
  };
  const goProject = (id) =>
    shell
      .locator('[data-project-target="' + id + '"] button.project-button')
      .click();
  const selectTopic = async (name, expected) => {
    await button("Select another topic").click();
    // The topic picker is rendered in a dedicated native popup above native surfaces.
    const target = await until(async () => {
      for (const p of ctx.pages()) {
        const row = p.getByRole("row", { name }).first();
        if (await row.isVisible().catch(() => false)) return row;
      }
    });
    // A native menu destroys its own webContents during this click. Some
    // Chromium versions acknowledge the click only after that target is gone.
    try {
      await target.click();
    } catch (e) {
      if (
        !String(e).includes("Target page, context or browser has been closed")
      )
        throw e;
    }
    await until(
      async () =>
        (await shell.locator(".topic-context-name").innerText()).trim() ===
        expected,
    );
  };
  const catalog = (scope) =>
    shell.evaluate(
      (s) => window.goga.terminal.request({ kind: "read", scope: s }),
      scope,
    );
  const live = async (scope, expected) =>
    until(async () => {
      const c = await catalog(scope);
      const s = c.sessions.find(
        (s) => s.tabId === c.selectedId && s.state === "running",
      );
      return (
        s &&
        (!expected || expected === s.sessionId) && {
          id: s.sessionId,
          gen: s.generation,
          tabId: s.tabId,
        }
      );
    });
  const cmd = async (s, afterTabActivation = false) => {
    const selected = await until(() =>
      ctx.pages().find((p) => p.url().endsWith("/terminal/index.html")),
    );
    const edit = selected.locator(
      ".terminal-screen:visible .xterm-helper-textarea",
    );
    await edit.waitFor({ state: "attached" });
    if (afterTabActivation) {
      // Do not focus the native textarea from the controller: it must receive
      // focus because the user activated the project Terminal button.
      await until(() =>
        edit.evaluate(
          (e) => document.hasFocus() && document.activeElement === e,
        ),
      );
      assert.equal(s[0], "p");
      await selected.keyboard.press("p");
      await selected.keyboard.insertText(s.slice(1));
    } else {
      await edit.focus();
      await selected.keyboard.insertText(s);
    }
    await selected.keyboard.press("Enter");
  };
  // A running foreground command writes its cwd and shell PID, waits for a
  // controller-created marker, then records completion. Checking the result
  // *before* revealing the terminal distinguishes progress from replay/resume.
  const startCommand = async (name, cwd, afterTabActivation = false) => {
    const dest = quote(path.join(root, name)),
      release = quote(path.join(root, name + "-go"));
    await cmd(
      `pwd -P > ${dest}-cwd; printf 'dock-output-%s\\n' ${quote(name)}; echo $$ > ${dest}-pid; for n in {1..900}; do test -e ${release} && break; sleep .1; done; test -e ${release} && echo $$ >> ${dest}-done`,
      afterTabActivation,
    );
    await until(async () => !!(await file(name + "-pid")).trim());
    assert.equal((await file(name + "-cwd")).trim(), cwd);
    assert.equal(await file(name + "-done"), "");
  };
  const resume = async (name) => {
    await writeFile(path.join(root, name + "-go"), "", { flag: "wx" });
    await until(async () => !!(await file(name + "-done")).trim());
    assert.equal(
      await file(name + "-done"),
      await file(name + "-pid"),
      "same shell completed exactly once",
    );
  };
  phase = "managed topic";
  console.error("checking:", phase);
  const topic = await shell.evaluate(
    ({ projectId, year }) =>
      window.goga.createTopicContext({
        projectId,
        year,
        branch: "test-dock",
        baseRef: "main",
      }),
    { projectId: a.projectId, year: String(new Date().getFullYear()) },
  );
  owners.push(a.projectId, b.projectId);
  assert.equal(topic.state, "ready");
  assert.ok(topic.path.startsWith(home + "/.goga/desktop/clones/"));
  const topicRef = Object.fromEntries(
    ["projectId", "year", "topic", "branch", "contextId", "revision"].map(
      (k) => [k, topic[k]],
    ),
  );
  owners.push(topicRef);
  // A configured chat displays attachment previews. No prompt is sent and
  // the disposable connection points only at this fixture's loopback server.
  await shell.evaluate(endpoint => window.goga.assistant.saveConnection({
    name: "Terminal attachment fixture", agent: "claude", endpoint, model: "fixture", env: {},
  }), origin + "/v1");
  await shell.reload();
  await shell.waitForFunction(() => !!window.goga);
  phase = "initial terminal and pin";
  console.error("checking:", phase);
  await goProject(a.projectId);
  await section("Terminal").click();
  await currentSurface.waitFor();
  const common = await live(a.projectId);
  await startCommand("first", a.repo);
  await button("Add terminal").click();
  await until(
    async () => (await catalog(a.projectId)).selectedId !== common.tabId,
  );
  const second = await live(a.projectId);
  assert.notEqual(second.id, common.id);
  await startCommand("second", a.repo);
  const primary = await catalog(a.projectId);
  const tabs = primary.tabs.map((t) => t.id);
  assert.equal(tabs.length, 2);
  await fullTerminal(false);
  await button("Pin terminal to bottom").click();
  await fullTerminal(true);
  await button("Unpin terminal").click();
  await fullTerminal(false);
  await section("Project").click();
  assert.equal(await pinned.count(), 0);
  await section("Terminal").click();
  await fullTerminal(false);
  await button("Pin terminal to bottom").click();
  await fullTerminal(true);
  for (const name of ["Processes", "Topics", "Project settings", "Project"]) {
    await section(name).click();
    await pinned.waitFor();
    assert.deepEqual(await live(a.projectId, second.id), second);
  }
  phase = "collapse keeps running foreground";
  console.error("checking:", phase);
  await assertArrowRight(true);
  await button("Collapse terminal panel").click();
  await assertArrowRight(false);
  await currentSurface.waitFor({ state: "hidden" });
  phase = "attach selected output while the dock stays folded";
  console.error("checking:", phase);
  assert.equal((await pinned.getByRole("button", {name: "Unpin terminal"}).textContent()).trim(), "");
  await pinned.getByRole("button", { name: "Ask about selected terminal output" }).click();
  const assistant = shell.locator("aside.assistant-dock");
  const badge = assistant.locator(".assistant-context-badge-open").first();
  await badge.click();
  const preview = assistant.locator(".assistant-context-badge-preview");
  await preview.waitFor();
  assert.match(await preview.innerText(), /dock-output-second/);
  assert.doesNotMatch(await preview.innerText(), /dock-output-first/);
  assert.equal(await pinned.getAttribute("data-collapsed"), "true");
  assert.equal(await currentSurface.count(), 0);
  assert.deepEqual(await live(a.projectId, second.id), second);
  await assistant.getByRole("button", {name:"Close assistant"}).click();
  await resume("first");
  await section("Terminal").click();
  await fullTerminal(true);
  assert.deepEqual(await live(a.projectId, second.id), second);
  await section("Project").click();
  await assertArrowRight(false);
  await currentSurface.waitFor({ state: "hidden" });
  await button("Expand terminal panel").last().click();
  await currentSurface.waitFor();
  phase = "managed topic and different project";
  console.error("checking:", phase);
  await selectTopic(/^test-dock /, "test-dock");
  await shell.getByRole("heading", { name: "Fixture Alpha", exact: true }).waitFor();
  assert.equal(await pinned.getByText(/Fixture Alpha|test-dock/).count(), 0);
  assert.ok(!(await catalog(topicRef)).tabs.some((t) => t.id === second.tabId));
  await button("Add terminal").click();
  await until(async () => {
    const c = await catalog(topicRef);
    return c.tabs.find((t) => t.id === c.selectedId)?.scope.kind === "context";
  });
  const inTopic = await live(topicRef);
  await startCommand("topic", topic.path);
  await goProject(b.projectId);
  await pinned.waitFor();
  const inB = await live(b.projectId);
  assert.ok(
    !(await catalog(b.projectId)).tabs.some(
      (t) => tabs.includes(t.id) || t.id === inTopic.tabId,
    ),
  );
  phase = "first key after explicit Terminal activation";
  console.error("checking:", phase);
  await section("Processes").click();
  await section("Terminal").press("Enter");
  await fullTerminal(true);
  assert.deepEqual(await live(b.projectId, inB.id), inB);
  await startCommand("beta", b.repo, true);
  await resume("topic");
  phase = "global pages hide the dock without unpinning or interrupting commands";
  console.error("checking:", phase);
  await section("Processes").click();
  const betaTabs = (await catalog(b.projectId)).tabs.map((t) => t.id);
  const projectSections = shell.getByRole("tablist", { name: "Project sections" });
  for (const folded of [false, true]) {
    if (folded) await button("Collapse terminal panel").click();
    for (const name of ["Home", "Settings"]) {
      await button(name).click();
      await projectSections.waitFor({ state: "hidden" });
      await pinned.waitFor({ state: "hidden" });
      assert.equal(await shell.locator(".terminal-dock-bar:visible").count(), 0);
      assert.equal(await currentSurface.count(), 0);
      if (name === "Home" && !folded) await resume("beta");
      await goProject(b.projectId);
      await shell.getByRole("heading", { name: "Fixture Beta", exact: true }).waitFor();
      await pinned.waitFor();
      assert.equal(await pinned.getAttribute("data-collapsed"), String(folded));
      assert.equal(await pinned.getByText(/Fixture Beta|No topic/).count(), 0);
      await currentSurface.waitFor({ state: folded ? "hidden" : "visible" });
      assert.deepEqual((await catalog(b.projectId)).tabs.map((t) => t.id), betaTabs);
      assert.deepEqual(await live(b.projectId, inB.id), inB);
    }
  }
  await button("Expand terminal panel").last().click();
  await goProject(a.projectId);
  await shell.getByRole("heading", { name: "Fixture Alpha", exact: true }).waitFor();
  // A project can retain its last topic. The project header (not the dock)
  // identifies the selected working copy.
  if ((await shell.locator(".topic-context-name").innerText()).trim() === "test-dock")
    await selectTopic(/^No topic/i, "No topic");
  await currentSurface.waitFor();
  assert.deepEqual(
    (await catalog(a.projectId)).tabs.map((t) => t.id),
    tabs,
  );
  assert.deepEqual(await live(a.projectId, second.id), second);
  phase = "run dashboard and unpin";
  console.error("checking:", phase);
  await button("Runs").click();
  await button("Attach pipeline").click();
  const dialog = shell.getByRole("dialog", { name: "Attach pipeline" });
  await dialog.getByRole("textbox", { name: "Panel URL" }).fill(origin);
  await dialog.getByRole("button", { name: "Connect", exact: true }).click();
  await until(async () => {
    const error = await dialog
      .locator("[role=alert]")
      .textContent({ timeout: 75 })
      .catch(() => "");
    if (error) throw Error(error);
    return viewport?.height > 0;
  });
  const refreshDashboard = async () => {
    const previous = dashboardLoads;
    await shell.locator(".dashboard-refresh-button:visible").click();
    await until(() => viewportLoad > previous);
  };
  await pinned.waitFor();
  await currentSurface.waitFor();
  phase = "dashboard geometry";
  console.error("checking:", phase);
  const measure = async () => ({
    nativeHeight: viewport.height,
    nativeWidth: viewport.width,
    box: await shell.locator(".afm-placeholder:visible").boundingBox(),
    dock: await pinned.boundingBox(),
  });
  const checkBounds = (condition = () => true) =>
    until(async () => {
      const { nativeHeight, nativeWidth, box, dock } = await measure();
      return (
        box &&
        dock &&
        box.height > 0 &&
        nativeHeight > 0 &&
        box.y + box.height <= dock.y + 2 &&
        Math.abs(nativeHeight - box.height) <= 2 &&
        Math.abs(nativeWidth - box.width) <= 2 &&
        condition(nativeHeight)
      );
    });
  await checkBounds();
  const initialHeight = (await measure()).nativeHeight;
  await pinned.getByRole("separator").press("ArrowUp");
  await checkBounds((height) => height < initialHeight - 5);
  const keyboardHeight = (await measure()).nativeHeight;
  const splitter = await pinned.getByRole("separator").boundingBox();
  const x = splitter.x + splitter.width / 2,
    y = splitter.y + splitter.height / 2;
  await shell.mouse.move(x, y);
  await shell.mouse.down();
  try {
    await shell.mouse.move(x, y - 40, { steps: 8 });
  } finally {
    await shell.mouse.up();
  }
  await checkBounds((height) => height < keyboardHeight - 15);
  const resizedHeight = (await measure()).nativeHeight;
  await button("Collapse terminal panel").click();
  await currentSurface.waitFor({ state: "hidden" });
  await checkBounds((height) => height > resizedHeight + 20);
  await button("Expand terminal panel").last().click();
  await currentSurface.waitFor();
  await checkBounds((height) => Math.abs(height - resizedHeight) <= 2);
  await refreshDashboard();
  assert.deepEqual(await live(a.projectId, second.id), second);
  phase = "dashboard modal";
  console.error("checking:", phase);
  await button("Restart session").click();
  const restart = shell.getByRole("dialog", { name: "End terminal processes" });
  await restart.waitFor();
  await currentSurface.waitFor({ state: "hidden" });
  await restart.getByRole("button", { name: "Cancel", exact: true }).click();
  await currentSurface.waitFor();
  assert.deepEqual(await live(a.projectId, second.id), second);
  await refreshDashboard();
  await button("Unpin terminal").click();
  await pinned.waitFor({ state: "hidden" });
  await shell.locator(".afm-placeholder:visible").waitFor();
  await resume("second");
  phase = "restoring detached terminal";
  console.error("checking:", phase);
  await section("Terminal").click();
  await currentSurface.waitFor();
  const restored = await catalog(a.projectId);
  assert.deepEqual(
    restored.tabs.map((t) => t.id),
    tabs,
  );
  assert.deepEqual(await live(a.projectId, second.id), second);
  assert.ok(
    restored.sessions.some(
      (s) =>
        s.sessionId === common.id &&
        s.generation === common.gen &&
        s.state === "running",
    ),
  );
  await selectTopic(/^test-dock /, "test-dock");
  await currentSurface.waitFor();
  assert.deepEqual(await live(topicRef, inTopic.id), inTopic);
  console.log(
    JSON.stringify({
      ok: true,
      renderer: "packaged",
      realShellCommands: 4,
      owners: 3,
      keptBothPrimaryTabs: true,
      collapsedAndUnpinnedDuringCommands: true,
      capturedSelectedSessionFromFoldedDock: true,
      nativeDashboardAndDock: true,
      resizedDashboardAndDock: true,
      collapsedAndExpandedDashboard: true,
      cancelledRestartWhileOnDashboard: true,
      pinInTerminalToolbar: true,
      fullSectionHasNoSecondTerminal: true,
      collapseSurvivesFullSection: true,
      homeAndGlobalSettingsHideExpandedAndCollapsedDock: true,
      commandFinishedOnHome: true,
      disclosureIsRightmost: true,
      firstKeyAfterExplicitTabActivation: true,
      resizedWithPointerAndKeyboard: true,
    }),
  );
} catch (e) {
  console.error("Failed during", phase, String(e), {
    probes,
    dashboardLoads,
    viewport,
    viewportLoad,
    childExit: child?.exitCode,
    closed: shell?.isClosed(),
    url: shell?.url(),
  });
  const visible = await Promise.race([
    new Promise((r) => {
      const timeout = setTimeout(
        () => r("Temporary renderer did not respond"),
        1500,
      );
      timeout.unref();
    }),
    shell
      ?.evaluate(() =>
        [document.body?.innerText, document.body?.innerHTML.slice(0, 600)].join(
          "\n",
        ),
      )
      .catch(() => ""),
  ]);
  throw new Error(
    "Terminal dock fixture (" +
      phase +
      "): " +
      String(e) +
      "\n" +
      (visible ?? "").slice(-1400),
    { cause: e },
  );
} finally {
  // Quit may require confirmation while live terminals exist. Close only the
  // fixture's own tabs via its scoped production bridge, then quit this child.
  const force =
    child &&
    setTimeout(() => {
      if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
    }, 8000);
  await shell
    ?.evaluate(async (scopes) => {
      for (const scope of scopes) {
        const api = window.goga.terminal;
        const catalog = () => api.request({ kind: "read", scope });
        for (const tab of (await catalog()).tabs) {
          const c = await catalog();
          if (!c.tabs.some((t) => t.id === tab.id)) continue;
          const ticket = await api.request({
            kind: "prepare-close",
            scope,
            tabId: tab.id,
            revision: c.revision,
          });
          await api.request({
            kind: "confirm",
            token: ticket.token,
            confirmed: true,
          });
        }
      }
    }, owners)
    .catch(() => {});
  try {
    await browser?.close().catch(() => {});
    if (child && child.exitCode === null && !child.signalCode)
      child.kill("SIGTERM");
    if (closed) await closed;
  } finally {
    if (force) clearTimeout(force);
  }
  if (dashboard.listening) {
    dashboard.closeAllConnections();
    await new Promise((r) => dashboard.close(r));
  }
  await rm(root, {
    recursive: true,
    force: true,
    maxRetries: 8,
    retryDelay: 250,
  });
}
