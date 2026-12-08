// Drives the installed renderer (not a mock preload) in a fresh, isolated profile.
// The fixture Goga emits only the configured language; the language server is the real bundled one.
import assert from "node:assert/strict";
import { spawn, execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import {
  mkdtemp,
  mkdir,
  realpath,
  readFile,
  writeFile,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { activePort, connectTarget, findTarget } from "./smoke-cdp.mjs";
import { appLaunchOptions, observeChild } from "./packaged-app-smoke.mjs";
import { fixtures } from "./navigation/fixtures.mjs";
import { createFixture } from "./release-smoke-scenario.mjs";

const app = path.resolve(process.argv[2] ?? "");
if (!app.endsWith(".app") || process.platform !== "darwin")
  throw Error(
    "Usage: node scripts/overview-navigation-packaged.mjs <signed candidate.app>",
  );
execFileSync("/usr/bin/codesign", ["--verify", "--strict", "--deep", app]);
const root = await realpath(await mkdtemp(path.join(tmpdir(), "goga-nav-ui-")));
const language = process.argv[3] || "python";
const f = fixtures.find((f) => f.language === language);
if (!f) throw Error("Unsupported fixture language");
const sources = f.files,
  source = f.source,
  [lineNo, word, targetPath, , targetSymbol] = f.queries.at(-1);
let child, owned, shell;
let complete = false;
try {
  for (const sub of ["app-data", "app-tmp", "app-home"])
    await mkdir(path.join(root, sub), { mode: 0o700 });
  const fixture = await createFixture(root);
  for (const [name, text] of Object.entries(sources)) {
    const file = path.join(fixture.repo, name);
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, text);
  }
  const projectEnv = [];
  if (language === "kotlin") {
    // Supply only explicit project SDKs and a dependency cache (never global
    // Gradle settings, init scripts, or credentials from a developer profile).
    for (const key of ["JAVA_HOME", "GRADLE_HOME", "GRADLE_RO_DEP_CACHE"]) {
      const value = process.env[key];
      assert.ok(
        value && path.isAbsolute(value),
        key + " must locate a prepared offline test component",
      );
      projectEnv.push({ key, value, runtime: false, secret: false });
    }
  }
  if (language === "golang") {
    const go =
      process.env.NAVIGATION_GO_BINARY ||
      execFileSync("/usr/bin/which", ["go"], { encoding: "utf8" }).trim();
    assert.ok(path.isAbsolute(go));
    projectEnv.push({
      key: "PATH",
      value: path.dirname(go) + ":/usr/bin:/bin",
      runtime: false,
      secret: false,
    });
  }
  if (f.prepareSwift)
    execFileSync("/usr/bin/xcrun", ["swift", "build", "--enable-index-store"], {
      cwd: fixture.repo,
      env: {
        ...appLaunchOptions(root).env,
        ...(process.env.DEVELOPER_DIR
          ? { DEVELOPER_DIR: process.env.DEVELOPER_DIR }
          : {}),
      },
      stdio: "pipe",
      timeout: 120000,
    });
  const executable = path.join(root, "fixture-goga");
  await writeFile(
    executable,
    "#!/bin/sh\ncase \"$1 $2\" in\n'config language') echo '# language'; echo " +
      language +
      "; echo language >> " +
      JSON.stringify(path.join(root, "lookups")) +
      ";;\n'schema ') echo '[]';;\n*) echo '[]';;\nesac\n",
    { mode: 0o700 },
  );
  const settings = path.join(root, "app-home", ".goga", "desktop", "settings");
  await mkdir(settings, { mode: 0o700 });
  await writeFile(
    path.join(
      settings,
      createHash("sha256").update(fixture.projectId).digest("hex") + ".json",
    ),
    JSON.stringify({
      schemaVersion: 1,
      revision: randomUUID(),
      projectId: fixture.projectId,
      value: { executable, env: projectEnv, profile: "" },
    }),
    { mode: 0o600 },
  );
  const opts = appLaunchOptions(root);
  const bundleExecutable = path.join(app, "Contents/MacOS/Goga Desktop");
  // Electron's Chromium and SwiftPM apply native sandboxes of their own; nesting
  // sandbox-exec around the whole GUI breaks the renderer. Exercise this UI with
  // Chrome offline; qualify the bundled language processes separately with OS networking denied.
  child = spawn(
    bundleExecutable,
    [
      "--remote-debugging-port=0",
      "--remote-debugging-address=127.0.0.1",
      "--disable-background-networking",
      "--user-data-dir=" + path.join(root, "app-data"),
    ],
    opts,
  );
  child.stdout.resume();
  child.stderr.resume();
  owned = observeChild(child);
  const { port } = await activePort(
    path.join(root, "app-data"),
    owned.assertAlive,
    30000,
  );
  const target = await findTarget(
    port,
    pathToFileURL(path.join(app, "Contents/Resources/app.asar/dist/index.html"))
      .href,
    owned.assertAlive,
    30000,
  );
  shell = await connectTarget(target, port);
  await shell.send("Network.enable");
  await shell.send("Network.emulateNetworkConditions", {
    offline: true,
    latency: 0,
    downloadThroughput: 0,
    uploadThroughput: 0,
  });
  const until = async (fn, desc) => {
    const end = Date.now() + (language === "kotlin" ? 150000 : 45000);
    while (Date.now() < end) {
      await owned.assertAlive();
      if (await fn()) return;
      if (desc.startsWith("F12")) {
        const issue = await shell.evaluate(
          "document.querySelector('.ov-navigation-message')?.textContent || ''",
        );
        if (
          /only in this file|unavailable|not found|no definition|could not open/i.test(
            issue,
          )
        )
          throw Error(desc + ": " + issue);
      }
      await new Promise((r) => setTimeout(r, 100));
    }
    const status = await shell.evaluate(
      "Array.from(document.querySelectorAll('button')).filter(x=>x.getClientRects().length).map(x=>x.ariaLabel||x.innerText).filter(Boolean).slice(0,90)",
    );
    const result = await shell.evaluate(
      "document.querySelector('.ov-navigation-message')?.textContent || ''",
    );
    throw Error(desc + ": " + result + "; " + JSON.stringify(status));
  };
  const js = (expr) => shell.evaluate(expr, 10000);
  const click = async (sel) => {
    await until(() => js("!!(" + sel + ")"), sel);
    await js("(" + sel + ").click()");
  };
  const button = (name) =>
    "[...document.querySelectorAll('button')].find(b=>b.getClientRects().length && (b.textContent.trim()===" +
    JSON.stringify(name) +
    " || b.ariaLabel===" +
    JSON.stringify(name) +
    "))";
  const tree = (name) =>
    "document.querySelector('.ov-tree-row[title=" +
    JSON.stringify(name) +
    "]')";
  await until(
    () => js("!!window.goga && !!document.querySelector('.app-version')"),
    "Desktop startup",
  );
  const projectSection = "[...document.querySelectorAll('.project-page .tabs > button')].find(b=>b.getClientRects().length && b.textContent.trim() === 'Project')";
  if (!(await js("!!(" + projectSection + ")")))
    await click(
      "[...document.querySelectorAll('button,[role=button],.project-row')].find(b=>b.textContent.includes('Packaged smoke fixture') && b.getClientRects().length)",
    );
  await click(projectSection);
  const parts = source.split("/");
  for (let i = 1; i <= parts.length; i++)
    await click(tree(parts.slice(0, i).join("/")));
  const sc = "document.querySelector('.yaml-code-editor')?.shadowRoot";
  const line = sc + "?.querySelectorAll('.cm-line')[" + lineNo + "]";
  await until(() => js("!!(" + line + ")"), "source editor");
  // A real mouse click inside the call, followed by the real F12 keybinding.
  const go = async () => {
    const coord =
      await js(`(()=>{const line=${line},pos=line.textContent.indexOf(${JSON.stringify(word)})+1;
    const walker=document.createTreeWalker(line,NodeFilter.SHOW_TEXT);
    let off=0,node;while(node=walker.nextNode()){if(off+node.length>pos){
      const r=document.createRange();r.setStart(node,pos-off);r.setEnd(node,Math.min(pos-off+1,node.length));
      const b=r.getBoundingClientRect();return {x:b.x+b.width/2,y:b.y+b.height/2};
    }off+=node.length;}throw Error("Fixture token absent");})()`);
    for (const type of ["mousePressed", "mouseReleased"])
      await shell.send("Input.dispatchMouseEvent", {
        type,
        ...coord,
        button: "left",
        clickCount: 1,
      });
    for (const type of ["keyDown", "keyUp"])
      await shell.send("Input.dispatchKeyEvent", {
        type,
        key: "F12",
        code: "F12",
        windowsVirtualKeyCode: 123,
      });
  };
  await go();
  const hasFile = (name) =>
    js(
      "document.querySelector('.ov-file-path')?.textContent.includes(" +
        JSON.stringify(name) +
        ")",
    );
  await until(
    () => hasFile(path.basename(targetPath)),
    "F12 did not open unopened module",
  );
  const selected = await js(
    "(" + sc + "?.getSelection?.() ?? window.getSelection()).toString()",
  );
  assert.equal(
    selected,
    targetSymbol,
    "F12 should select the identifier, not its whole line",
  );
  await click(
    "[...document.querySelectorAll('.ov-file-actions button')].find(b=>/back|previous|назад/i.test(b.ariaLabel||''))",
  );
  await until(
    () => hasFile(path.basename(source)),
    "Back did not restore the source",
  );
  // Change the destination in-memory, hide it, then navigate again. A result
  // read from disk would now place the selection two lines too early.
  const tab = (p) =>
    "document.querySelector(" +
    JSON.stringify('.ov-tabs [role="tab"][title=' + JSON.stringify(p) + "]") +
    ")";
  const key = async (key, code, windowsVirtualKeyCode, modifiers = 0) => {
    for (const type of ["keyDown", "keyUp"])
      await shell.send("Input.dispatchKeyEvent", {
        type,
        key,
        code,
        windowsVirtualKeyCode,
        modifiers,
      });
  };
  await click(tab(targetPath));
  await until(() => hasFile(path.basename(targetPath)), "target tab");
  await js(sc + ".querySelector('.cm-content').focus()");
  await key("ArrowUp", "ArrowUp", 38, 4);
  await shell.send("Input.insertText", { text: "\n\n" });
  await until(
    () => js("!!(" + tab(targetPath) + ")?.querySelector('.ov-dirty')"),
    "make unsaved draft",
  );
  await click(tab(source));
  await until(() => hasFile(path.basename(source)), "source tab");
  await go();
  await until(
    () => hasFile(path.basename(targetPath)),
    "F12 with hidden draft",
  );
  const draftSelection =
    await js(`(()=>{const root=${sc},sel=root.getSelection?.()??window.getSelection();
    const lines=[...root.querySelectorAll('.cm-line')],target=sel.anchorNode?.parentElement?.closest('.cm-line');
    return {line:lines.indexOf(target),text:sel.toString()};})()`);
  assert.deepEqual(
    draftSelection,
    { line: f.queries.at(-1)[3] + 2, text: targetSymbol },
    "definition in hidden draft",
  );
  // Restore the clean state using the editor's own Undo; no write or quit prompt.
  await key("z", "KeyZ", 90, 4);
  await until(
    () => js("!(" + tab(targetPath) + ")?.querySelector('.ov-dirty')"),
    "undo fixture change",
  );
  assert.deepEqual(
    await Promise.all(
      Object.keys(sources).map((k) =>
        readFile(path.join(fixture.repo, k), "utf8"),
      ),
    ),
    Object.values(sources),
  );
  assert.equal(
    (await readFile(path.join(root, "lookups"), "utf8")).trim(),
    "language",
  );
  shell.requestQuit();
  await owned.waitForNormalExit(15000);
  complete = true;
  console.log(
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      packaged: true,
      signed: "ad-hoc verified",
      rendererNetwork: "offline (CDP)",
      profile: "disposable",
      language,
      realF12: source + " → " + targetPath,
      back: source,
      selected,
      hiddenDirtySelection: draftSelection,
      configReads: 1,
      sourceFilesUnchanged: true,
    }),
  );
} finally {
  if (!complete && owned && !owned.exit) {
    try {
      shell?.requestQuit();
      await owned.waitForNormalExit(4000);
    } catch {
      child?.kill("SIGTERM");
    }
  }
  shell?.close();
  if (!owned || owned.exit) await rm(root, { recursive: true, force: true });
}
