// Explicitly opt-in, synthetic Electron acceptance. Never loaded by product main.
import { app, BrowserWindow } from "electron";
import { mkdirSync, writeFileSync, readFileSync, existsSync } from "node:fs";
import path from "node:path";
import http from "node:http";
import assert from "node:assert/strict";
const root = path.resolve(process.env.GOGA_OVERVIEW_QA!);
if (!root || !root.includes("/work/overview-acceptance/"))
  throw Error("Explicit disposable QA directory required");
for (const [key, sub] of [
  ["userData", "profile"],
  ["sessionData", "session"],
  ["crashDumps", "crashes"],
] as const) {
  mkdirSync(path.join(root, sub), { recursive: true });
  app.setPath(key, path.join(root, sub));
}
app.setAppLogsPath(path.join(root, "logs"));
app.setName("Goga disposable overview review");
app.on("window-all-closed", () => {});
const evidence: any = {
  temporaryHome: process.env.HOME,
  syntheticBridge: true,
  realGoga: 0,
  realGit: 0,
  states: [],
  errors: [],
};
let win: BrowserWindow | undefined;
const wait = async (fn: () => Promise<any>, why: string) => {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (await fn()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  throw Error("Timed out: " + why);
};
let server: http.Server | undefined;
void app.whenReady().then(async () => {
  try {
    for (const width of [1280, 1440]) {
      win = new BrowserWindow({
        width,
        height: width === 1280 ? 800 : 900,
        useContentSize: true,
        show: false,
        webPreferences: {
          preload: path.join(root, "../preload.cjs"),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
        },
      });
      const wc = win.webContents;
      wc.setWindowOpenHandler(() => ({ action: "deny" }));
      wc.session.setPermissionRequestHandler((_a, _b, cb) => cb(false));
      wc.on("console-message", (_e: any, ...args: any[]) => {
        const detail =
          typeof args[0] === "object"
            ? args[0]
            : { level: args[0], message: args[1] };
        if (detail.level === "error" || detail.level === 3)
          evidence.errors.push(String(detail.message));
      });
      const js = (s: string) => wc.executeJavaScript(s, true);
      const button = (name: string) =>
        `[...(document.querySelector('[role=dialog]')||document).querySelectorAll('button')].find(e=>(e.getAttribute('aria-label')===${JSON.stringify(name)}||e.textContent.trim()===${JSON.stringify(name)})&&e.getClientRects().length)`;
      const click = async (s: string) => {
        await wait(() => js(`!!(${s})&&!(${s}).disabled`), s);
        await js(`(${s}).click()`);
      };
      const paint = () =>
        js(
          "new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))",
        );
      await win.loadFile(path.resolve("dist/index.html"));
      const overviewStarted = Date.now();
      await click("[...document.querySelectorAll('.project-page .tabs > button')].find(b=>b.getClientRects().length && b.textContent.trim() === 'Проект')");
      await wait(
        () => js('document.querySelectorAll(".react-flow__node").length>1'),
        "schema nodes",
      );
      const coldOverviewMs = Date.now() - overviewStarted;
      await click(button("Показать контракт goga/schema"));
      await wait(
        () => js('!!document.querySelector(".ov-contract-scroll pre")'),
        "literal contract",
      );
      const fileStarted = Date.now();
      await click(
        `document.querySelector('.ov-tree-row[title="goga/schema/schema.py"]')`,
      );
      await wait(
        () =>
          js(
            '!!document.querySelector(".yaml-code-editor")?.shadowRoot?.querySelector(".cm-content")',
          ),
        "editor",
      );
      await paint();
      const fileOpenMs = Date.now() - fileStarted;
      const geometry = await js(
        `(()=>{const r=s=>{const e=document.querySelector(s),r=e?.getBoundingClientRect();return r?{width:r.width,height:r.height,x:r.x,y:r.y}:null};return {width:innerWidth,height:innerHeight,overflow:document.documentElement.scrollWidth>innerWidth,tree:r('.ov-files'),graph:r('.ov-canvas'),editor:r('.yaml-code-editor'),contract:r('.ov-contract'),description:document.querySelector('.ov-description')?.textContent,descriptionClipped:document.querySelector('.ov-description')?.scrollHeight>document.querySelector('.ov-description')?.clientHeight,graphDescription:document.querySelectorAll('.ov-card .node-description,.ov-scope p').length,editorText:document.querySelector('.yaml-code-editor')?.shadowRoot?.querySelector('.cm-content')?.textContent,contractPairs:[...document.querySelectorAll('.ov-pair pre')].map(e=>e.textContent)}})()`,
      );
      writeFileSync(
        path.join(root, `geometry-${width}.json`),
        JSON.stringify(geometry, null, 2),
      );
      writeFileSync(
        path.join(root, `debug-${width}.png`),
        (await wc.capturePage()).toPNG(),
      );
      assert(!geometry.overflow);
      assert(geometry.editor.height > 70);
      assert(!geometry.descriptionClipped);
      assert.equal(geometry.graphDescription, 0);
      assert(geometry.contractPairs.length >= 2);
      assert(geometry.description.includes("При переходе внутрь папки"));
      writeFileSync(
        path.join(root, `application-${width}.png`),
        (await wc.capturePage()).toPNG(),
      );
      if (width === 1280) {
        await click(button("Закрыть контракт"));
        await wait(
          () => js('!document.querySelector(".ov-contract")'),
          "compact close",
        );
        await click(button("Показать контракт текущей папки"));
        await wait(
          () => js('!!document.querySelector(".ov-contract")'),
          "reopen contract",
        );
      }
      const counts = await js(
        "(window as any).overviewFixture.counts()".replace(
          "(window as any)",
          "window",
        ),
      );
      const refreshStarted = Date.now();
      await click(button("Обновить обзор"));
      await wait(
        () =>
          js(
            `window.overviewFixture.counts().file>${counts.file}&&window.overviewFixture.counts().schema>${counts.schema}&&window.overviewFixture.counts().tree>${counts.tree}&&window.overviewFixture.counts().contract>${counts.contract}`,
          ),
        "all refresh",
      );
      const refreshMs = Date.now() - refreshStarted;
      await js(
        'window.overviewFixture.mutate("goga/schema/schema.py","// disk version\\n")',
      );
      const before = await js("window.overviewFixture.counts()");
      await click(button("Обновить файл с диска"));
      await wait(
        () =>
          js(
            'document.querySelector(".yaml-code-editor").shadowRoot.querySelector(".cm-content").textContent.includes("disk version")',
          ),
        "single file refresh",
      );
      const after = await js("window.overviewFixture.counts()");
      assert.equal(after.schema, before.schema);
      assert.equal(after.contract, before.contract);
      await js(
        'document.querySelector(".yaml-code-editor").shadowRoot.querySelector(".cm-content").focus()',
      );
      wc.sendInputEvent({ type: "char", keyCode: "x" });
      await wait(
        () =>
          js(
            'document.querySelector(".ov-document .ov-status").textContent.includes("Не сохранено")',
          ),
        "dirty editor",
      );
      await click(button("Обновить файл с диска"));
      await wait(
        () => js('!!document.querySelector("[role=dialog]")'),
        "reload confirmation",
      );
      await click(button("Отмена"));
      await wait(
        () => js('!document.querySelector("[role=dialog]")'),
        "cancel reload",
      );
      assert(
        await js(
          'document.querySelector(".ov-document .ov-status").textContent.includes("Не сохранено")',
        ),
      );
      await click(button("Закрыть все открытые файлы"));
      await wait(
        () => js('!!document.querySelector("[role=dialog]")'),
        "close confirmation",
      );
      await click(button("Закрыть без сохранения"));
      await wait(
        () => js('!document.querySelector(".ov-document")'),
        "close files",
      );
      assert(await js('!!document.querySelector(".ov-contract")'));
      evidence.states.push({
        width,
        timingsSyntheticBridgeMs: { coldOverviewMs, fileOpenMs, refreshMs },
        geometry,
        refreshAll: true,
        refreshFileWithoutGoga: true,
        cancelRetainsDraft: true,
        closeAllPreservesContract: true,
      });
      win.destroy();
      win = undefined;
    }
    const reference = path.resolve(process.env.GOGA_OVERVIEW_REFERENCE!);
    server = http.createServer((req, res) => {
      const rel =
        decodeURIComponent(
          new URL(req.url!, "http://localhost").pathname,
        ).slice(1) || "index.html";
      const file = path.resolve(reference, rel);
      if (!file.startsWith(reference + path.sep) || !existsSync(file)) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.setHeader(
        "Content-Type",
        file.endsWith(".js")
          ? "text/javascript"
          : file.endsWith(".css")
            ? "text/css"
            : "text/html",
      );
      res.end(readFileSync(file));
    });
    await new Promise<void>((r) => server!.listen(0, "127.0.0.1", r));
    const port = (server.address() as any).port;
    for (const width of [1280, 1440]) {
      win = new BrowserWindow({
        width,
        height: width === 1280 ? 800 : 900,
        useContentSize: true,
        show: false,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
        },
      });
      await win.loadURL(
        `http://127.0.0.1:${port}/?contract=goga%2Fschema&file=goga%2Fschema%2Fschema.py`,
      );
      await wait(
        () =>
          win!.webContents.executeJavaScript(
            '!!document.querySelector(".contract-literal-field pre")',
          ),
        "reference",
      );
      writeFileSync(
        path.join(root, `reference-${width}.png`),
        (await win.webContents.capturePage()).toPNG(),
      );
      win.destroy();
      win = undefined;
    }
    assert.deepEqual(evidence.errors, []);
    evidence.passed = true;
    writeFileSync(
      path.join(root, "RESULT.json"),
      JSON.stringify(evidence, null, 2),
    );
    console.log(
      JSON.stringify({ passed: true, states: evidence.states.length, root }),
    );
  } catch (e) {
    writeFileSync(
      path.join(root, "ERROR.txt"),
      String((e as Error).stack ?? e),
    );
    console.error(e);
    process.exitCode = 1;
  } finally {
    win?.destroy();
    server?.close();
    app.quit();
  }
});
