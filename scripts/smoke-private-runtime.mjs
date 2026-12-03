// Developer-only qualification of an installed, unmodified build of Desktop.
// Open a fresh instance under a temporary HOME. Use its main inspector to
// deterministically answer the native chooser boundary, never a user's dialog.
// The final pass invokes the real native OS picker in the test instance.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { appLaunchOptions } from "./packaged-app-smoke.mjs";
const base = await fs.realpath(os.tmpdir()),
  app = await fs.realpath(process.argv[2] || "");
if (!app.startsWith(base + path.sep) && !app.startsWith("/private/tmp/"))
  throw Error("Use a disposable, separately packaged test application");
if (!app.endsWith("/Goga Desktop.app")) throw Error("Expected a packaged app");
const capsule = await fs.realpath(process.argv[3] || "");
const root = await fs.mkdtemp(path.join(base, "desktop-import-acceptance-"));
for (const n of ["app-home", "app-tmp", "app-data"])
  await fs.mkdir(path.join(root, n), { mode: 0o700 });
const options = appLaunchOptions(root),
  child = spawn(
    path.join(app, "Contents/MacOS/Goga Desktop"),
    [
      "--inspect=127.0.0.1:0",
      "--user-data-dir=" + path.join(root, "app-data"),
      "--no-first-run",
    ],
    options,
  );
let target = null,
  socket = null,
  exitCode = null,
  pid = child.pid,
  seq = 0;
const notes = new Map(),
  closed = new Promise((done) =>
    child.once("close", (s) => {
      exitCode = s;
      done();
    }),
  );
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
child.stdout.resume();
child.stderr.on("data", (s) => {
  const found = String(s).match(
    /Debugger listening on (ws:\/\/127\.0\.0\.1:[0-9]+\/[a-f0-9-]+)/,
  );
  if (found) target = found[1];
});
async function until(fn, ms = 12000) {
  const start = Date.now();
  let v;
  do {
    v = await fn();
    if (v) return v;
    await sleep(80);
  } while (Date.now() - start < ms);
  throw Error("Test timed out: " + String(fn).slice(0, 135));
}
try {
  await until(() => target);
  socket = new WebSocket(target);
  await new Promise((res, rej) => {
    socket.onopen = res;
    socket.onerror = rej;
  });
  socket.onmessage = (e) => {
    const msg = JSON.parse(e.data);
    notes.get(msg.id)?.(msg);
    notes.delete(msg.id);
  };
  const evalMain = async (expression) => {
    const id = ++seq;
    const reply = new Promise((r, j) => {
      notes.set(id, r);
      setTimeout(() => {
        if (notes.delete(id))
          j(Error("Inspector timeout: " + expression.slice(0, 115)));
      }, 14000).unref();
    });
    socket.send(
      JSON.stringify({
        id,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
    const m = await reply;
    if (m.error || m.result.exceptionDetails)
      throw Error(
        "Synthetic app evaluation error: " +
          JSON.stringify(
            m.error ||
              m.result.exceptionDetails.exception?.description ||
              m.result.exceptionDetails.text,
          ),
      );
    return m.result.result.value;
  };
  await until(async () => await evalMain("!!process.mainModule?.require"));
  await evalMain(
    "globalThis.fixtureElectron=process.mainModule.require('electron');true",
  );
  await until(
    async () =>
      await evalMain(
        "Boolean(fixtureElectron.BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes('app.asar')));",
      ),
  );
  await evalMain(
    'globalThis.win=fixtureElectron.BrowserWindow.getAllWindows().find(w=>w.webContents.getURL().includes("app.asar"));win.hide();true',
  );
  const ui = (js) =>
    evalMain("win.webContents.executeJavaScript(" + JSON.stringify(js) + ")");
  const click = async (selector, label) => {
    const result = await until(async () =>
      ui(
        "Array.from(document.querySelectorAll(" +
          JSON.stringify(selector) +
          ")).find(b=>(b.innerText.trim()===" +
          JSON.stringify(label) +
          ' || b.getAttribute("aria-label")===' +
          JSON.stringify(label) +
          ")&&!b.disabled)?.outerHTML||false",
      ),
    );
    await ui(
      "Array.from(document.querySelectorAll(" +
        JSON.stringify(selector) +
        ")).find(b=>(b.innerText.trim()===" +
        JSON.stringify(label) +
        '||b.getAttribute("aria-label")===' +
        JSON.stringify(label) +
        ")&&!b.disabled).click()",
    );
    return result;
  };
  console.log("Going to Settings");
  await click("button", "Settings");
  await click(".settings-panel button", "Assistant connections");
  await click("button", "Add connection");
  await ui(
    'const s=document.querySelector(".assistant-settings select");Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype,"value").set.call(s,"claude");s.dispatchEvent(new Event("change",{bubbles:true}));true',
  );
  await until(async () =>
    ui('!!document.querySelector(".assistant-runtime-import button")'),
  );
  console.log("Claude form opened");
  const ipc = await ui("typeof window.goga.assistant.importPrivateClaude");
  assert.equal(ipc, "function");
  await evalMain(
    "globalThis.fixturePickHistory=[];globalThis.fixtureMode='cancel';globalThis.actualConfirm=fixtureElectron.dialog.showMessageBox.bind(fixtureElectron.dialog);globalThis.actualPick=fixtureElectron.dialog.showOpenDialog.bind(fixtureElectron.dialog);fixtureElectron.dialog.showMessageBox=async(w,o)=>{fixturePickHistory.push(['notice',w===win,o.defaultId,o.cancelId,o.detail.includes('not bundled')]);return {response:fixtureMode==='cancel'?0:1}};fixtureElectron.dialog.showOpenDialog=async(w,o)=>{fixturePickHistory.push(['folder',w===win,o.properties.join()]);if(fixtureMode==='native')return actualPick(w,{...o,defaultPath:" +
      JSON.stringify(capsule) +
      "});return {canceled:fixtureMode!=='success',filePaths:fixtureMode==='success'?[" +
      JSON.stringify(capsule) +
      "]:[]}};true",
  );
  await click("button", "Import Claude runtime…");
  await until(async () => await evalMain("fixturePickHistory.length===1"));
  assert.deepEqual(await evalMain("fixturePickHistory"), [
    ["notice", true, 0, 0, true],
  ]);
  await evalMain("fixtureMode='declineFolder'");
  await click("button", "Import Claude runtime…");
  await until(async () => await evalMain("fixturePickHistory.length===3"));
  assert.deepEqual(await evalMain("fixturePickHistory.at(-1)"), [
    "folder",
    true,
    "openDirectory",
  ]);
  await evalMain("fixtureMode='success'");
  await click("button", "Import Claude runtime…");
  await until(
    async () =>
      ui(
        'document.querySelector(".assistant-runtime-import [role=status]")?.textContent.includes("runtime imported")',
      ),
    20000,
  );
  await fs.access(
    path.join(
      root,
      "app-data",
      "assistant-private-runtimes",
      "claude-0.109.1-sdk-0.3.330-v1",
      "claude",
    ),
  );
  assert.deepEqual(await evalMain("fixturePickHistory.map(v=>v[0])"), [
    "notice",
    "notice",
    "folder",
    "notice",
    "folder",
  ]);
  console.log("Import verified by UI");
  // Keep a disposable profile and test-only seal in this process. Never access the user's Keychain.
  await evalMain(
    "fixtureElectron.safeStorage.isEncryptionAvailable=()=>true;fixtureElectron.safeStorage.encryptString=s=>Buffer.from(s);fixtureElectron.safeStorage.decryptString=b=>b.toString();true",
  );
  await ui(
    'window.fixtureCheck=null;void window.goga.assistant.saveConnection({name:"Isolated fixture",agent:"claude",endpoint:"http://127.0.0.1:12321/v1",model:"fixture",env:{}}).then(async()=>{let [p]=await window.goga.assistant.listConnections();window.fixtureCheck=await window.goga.assistant.checkConnection(p.id)}).catch(()=>{window.fixtureCheck={available:false,message:"Test check failed"}});true',
  );
  const p = await until(() => ui("window.fixtureCheck"), 40000);
  assert.equal(p.available, true, p.message);
  console.log("Real protocol check passed");
  await evalMain(
    "globalThis.realSheet=false;win.once('sheet-begin',()=>realSheet=true);fixtureMode='native';true",
  );
  await click("button", "Import Claude runtime…");
  await until(async () => await evalMain("fixturePickHistory.length===7"));
  await until(async () => await evalMain("realSheet"), 5000);
  console.log(
    "Settings, informed cancel, native folder chooser boundary/cancel, successful private import, actual ACP handshake and a real macOS folder sheet verified.",
  );
} finally {
  // Only this test instance, never an existing app or any unrelated child.
  if (exitCode === null && pid) {
    child.kill("SIGTERM");
    await Promise.race([closed, sleep(1400)]);
    if (child.exitCode === null && !child.signalCode) child.kill("SIGKILL");
  }
  socket?.close();
  await closed;
  await fs.rm(root, { recursive: true, force: true });
}
