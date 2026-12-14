// Browser geometry regression: production Project, CodeMirror and dock, in a disposable profile.
// No application IPC, terminal processes or project files are used.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const repo = fileURLToPath(new URL("..", import.meta.url));
const temp = await mkdtemp(path.join(tmpdir(), "goga-project-dock-layout-"));
let browser;
try {
  await build({
    absWorkingDir: repo,
    bundle: true,
    jsx: "automatic",
    outfile: path.join(temp, "app.js"),
    define: {
      "process.env.NODE_ENV": '"production"',
      "import.meta.url": "document.baseURI",
    },
    stdin: {
      loader: "tsx",
      resolveDir: repo,
      contents: `
      import React from 'react';
      import {createRoot} from 'react-dom/client';
      import {ProjectOverview} from './src/renderer/overview/ProjectOverview';
      import {TerminalDock} from './src/renderer/TerminalDock';
      import {TerminalWorkspace} from './src/renderer/TerminalWorkspace';
      import './src/renderer/style.css';
      const file = {kind:'file',name:'layout.txt',path:'layout.txt'};
      const api = {
        listOverviewDirectory: async () => ({path:'', entries:[file], truncated:false}),
        readOverviewFile: async () => ({relativePath:file.path,version:'a'.repeat(64),exists:true,
          text:Array.from({length:180},(_,i)=>'Row '+(i+1)).concat('END OF TEST FILE').join('\\n')}),
        readOverviewSchema: async () => [{cell:'.',description:'Demo',types:[],usages:[],dependencies:{},children:[]}]
      };
      const terminalApi = {onChanged:()=>()=>{}, request:async ({kind})=>{
        if(kind!=='read')throw Error('Unexpected terminal action: '+kind);
        return {context:{kind:'primary',projectId:'test'},revision:'v',initialized:true,selectedId:'t',
          tabs:[{id:'t',projectId:'test',name:'console',scope:{kind:'common'}}],sessions:[]};
      }};
      function Fixture(){
        const [section,setSection]=React.useState(false);
        return <main className="main-area" style={{height:'100vh'}}>
          <header className="project-bar"/><nav className="tabs"><button onClick={()=>setSection(false)}>Project</button><button onClick={()=>setSection(true)}>Terminal</button></nav><div style={{flex:'0 0 44px'}}/>
          <div className="scroll-area" style={{display:section?'none':undefined}}><div className="retained-view"><ProjectOverview scope="test" api={api}/></div></div>
          <TerminalDock mode={section?'section':'pinned'} pinned collapsed={false} onPin={()=>{}} onUnpin={()=>{}} onToggleCollapsed={()=>{}}>
            <TerminalWorkspace scope="test" api={terminalApi} suspendOpen/>
          </TerminalDock>
        </main>;
      }
      createRoot(document.getElementById('root')).render(<Fixture/>);
    `,
    },
  });
  await writeFile(
    path.join(temp, "index.html"),
    "<!doctype html><meta charset=utf-8><link rel=stylesheet href=app.css><div id=root></div><script src=app.js></script>",
  );
  browser = await chromium.launch();
  const page = await browser.newPage({
    viewport: { width: 1280, height: 900 },
  });
  page.on("pageerror", (e) => console.error(e));
  await page.goto(pathToFileURL(path.join(temp, "index.html")).href);
  await page.locator('.ov-tree-row[title="layout.txt"]').click();
  const editor = page.locator(".cm-scroller");
  await editor.waitFor();
  const splitter = page.locator(".terminal-dock-splitter");
  const raf = () =>
    page.evaluate(
      () =>
        new Promise((r) =>
          requestAnimationFrame(() => requestAnimationFrame(r)),
        ),
    );
  async function wheelAt(x, y, dy) {
    await page.mouse.move(x, y);
    await page.mouse.wheel(0, dy);
    await raf();
  }
  async function checkReachable(label) {
    const work = page.locator(".ov-work");
    const geom = await work.boundingBox();
    assert.ok(geom && geom.height > 30, label + " workspace not usable");
    // A real wheel gesture on visible chrome scrolls the split stack. Do not
    // use scrollIntoView: it can scroll even overflow:hidden programmatically.
    for (let i = 0; i < 10; i++) {
      const target = await work.evaluate((e) => {
        const clip = e.getBoundingClientRect();
        if (e.scrollHeight - e.scrollTop <= e.clientHeight + 1) return null;
        for (const bar of e.querySelectorAll(
          ".ov-heading,.ov-breadcrumb,.ov-tabs,.ov-file-actions,.ov-status",
        )) {
          const r = bar.getBoundingClientRect(),
            top = Math.max(r.top, clip.top),
            bottom = Math.min(r.bottom, clip.bottom);
          if (bottom - top > 5) return [r.left + 8, (top + bottom) / 2];
        }
        return [clip.right - 2, clip.bottom - 4];
      });
      if (!target) break;
      await wheelAt(...target, 400);
    }
    const footer = await page.locator(".ov-document .ov-status").boundingBox();
    const dock = await page.locator(".terminal-dock-frame").boundingBox();
    assert.ok(
      footer &&
        dock &&
        footer.y >= geom.y - 1 &&
        footer.y + footer.height <= dock.y + 1,
      label +
        ": Project status clipped: " +
        JSON.stringify({ footer, dockTop: dock?.y, workspace: geom }),
    );
    const bar = await page.locator(".terminal-workspace-toolbar").boundingBox();
    assert.ok(
      bar &&
        Math.abs(bar.x - dock.x) <= 1 &&
        Math.abs(bar.width - dock.width) <= 2,
      label + " toolbar not full width",
    );
    await page.locator('.terminal-workspace-toolbar [role="tab"]').waitFor();
    const rect = await editor.boundingBox();
    assert.ok(
      rect &&
        rect.height > 12 &&
        rect.y < dock.y &&
        rect.y + rect.height > geom.y,
      label + " editor inaccessible",
    );
    const y =
      (Math.max(rect.y, geom.y) + Math.min(rect.y + rect.height, dock.y)) / 2;
    const x = rect.x + rect.width / 2;
    await page.mouse.click(x, y);
    await page.keyboard.press(
      process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End",
    );
    // Test the visible line, not just the internal cursor or scroll offset.
    await page.waitForFunction(
      () => {
        const root = document.querySelector(".yaml-code-editor")?.shadowRoot;
        const last = Array.from(root?.querySelectorAll(".cm-line") || []).find(
          (e) => e.textContent === "END OF TEST FILE",
        );
        if (!last) return false;
        const r = last.getBoundingClientRect(),
          h = document
            .querySelector(".terminal-dock-frame")
            .getBoundingClientRect();
        return (
          r.bottom <= h.top + 1 &&
          r.top >=
            document.querySelector(".ov-work").getBoundingClientRect().top - 1
        );
      },
      null,
      { timeout: 3000 },
    );
  }
  const dockFrame = page.locator(".terminal-dock-frame");
  async function checkPresentation(pinned) {
    await dockFrame.locator('[role="tab"][aria-selected="true"]').waitFor();
    const state = await dockFrame.evaluate((e) => {
      const title = e.querySelector(".terminal-heading"),
        toolbar = e.querySelector(".terminal-workspace-toolbar");
      const button = toolbar.querySelector("[role=tab][aria-selected=true]"),
        row = button.closest(".workspace-tab");
      const visible = (node) => !!node?.getClientRects().length;
      const underlays = (node) => {
        const result = [];
        for (let p = node; p; p = p.parentElement)
          result.push(getComputedStyle(p).backgroundColor);
        return result.find((color) => color !== "rgba(0, 0, 0, 0)");
      };
      const transparent = (color) => color === "rgba(0, 0, 0, 0)";
      const shortMark = [row, ...row.querySelectorAll("*")].some((n) =>
        ["::before", "::after"].some((ps) => {
          const mark = getComputedStyle(n, ps),
            w = parseFloat(mark.width),
            h = parseFloat(mark.height);
          return (
            mark.content !== "none" &&
            w > 0 &&
            w < row.clientWidth &&
            h > 0 &&
            h <= 3 &&
            !transparent(mark.backgroundColor)
          );
        }),
      );
      return {
        title: visible(title),
        close: visible(row.querySelector(".workspace-tab-close")),
        icon: visible(button.querySelector("svg")),
        stripMatchesSurface:
          underlays(toolbar) === underlays(toolbar.parentElement),
        shortMark,
        text: button.textContent?.trim(),
        selectedColor: getComputedStyle(button).color,
        fullMark:
          parseFloat(getComputedStyle(row).borderBottomWidth) > 0 &&
          !transparent(getComputedStyle(row).borderBottomColor),
      };
    });
    assert.equal(state.text, "console", "selection retained");
    assert.ok(
      state.stripMatchesSurface,
      "the toolbar must not draw an independent bright strip",
    );
    assert.equal(
      state.title,
      !pinned,
      "Terminal heading only belongs to the standalone section",
    );
    assert.equal(
      state.close,
      !pinned,
      "close icon only belongs to the standalone tab",
    );
    assert.equal(
      state.icon,
      !pinned,
      "session icon only belongs to the standalone tab",
    );
    if (pinned)
      assert.ok(state.shortMark, "dock should mark only the active name");
    else
      assert.ok(
        state.fullMark,
        "standalone tabs retain the full active underline",
      );
    return state;
  }
  await checkReachable("default");
  await splitter.press("End");
  assert.equal(await splitter.getAttribute("aria-valuenow"), "65");
  await checkReachable("enlarged dock");
  for (let i = 0; i < 5; i++) await splitter.press("ArrowDown");
  await page.setViewportSize({ width: 960, height: 720 });
  await checkReachable("compact window");
  await splitter.press("Home");
  await checkReachable("smaller dock");
  const pinned = await checkPresentation(true);
  // Removing the close icon from the dock must not remove the action itself.
  await dockFrame
    .getByRole("tab", { selected: true })
    .click({ button: "right" });
  const closeTab = page.getByRole("menuitem", {
    name: /^(Close tab|Закрыть вкладку)$/i,
  });
  await closeTab.waitFor();
  assert.ok(
    await closeTab.isEnabled(),
    "dock tab can be closed via its context menu",
  );
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  const standalone = await checkPresentation(false);
  assert.notEqual(
    pinned.selectedColor,
    standalone.selectedColor,
    "pinned selection is neutral, standalone keeps the accent",
  );
  await page.getByRole("button", { name: "Project", exact: true }).click();
  await checkPresentation(true);
  console.log(
    "Project layout passed: file footer and EOF reachable at four sizes; pinned row and standalone tabs verified.",
  );
} finally {
  await browser?.close();
  await rm(temp, { recursive: true, force: true });
}
