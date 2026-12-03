/** N5: explicit, disposable Electron UI acceptance. Not imported by product main.
 * Real App/preloads/IPC/navigation/store/native views; no HostService instance,
 * Goga/Git/Docker/terminal/OS notification/native trash, or user-directory access.
 */
import {
  app,
  BrowserWindow,
  ipcMain,
  nativeImage,
  type WebContents,
  type WebContentsView,
} from "electron";
import { mkdirSync, writeFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import http from "node:http";
import { EventEmitter } from "node:events";
import assert from "node:assert/strict";
import { NotificationCenter } from "../src/host/notifications/store";
import {
  registerNotificationIPC,
  NotificationNavigation,
} from "../src/main/notification-ipc";
import { NotificationDelivery } from "../src/main/notification-delivery";
import { registerIPC } from "../src/main/ipc";
import { DashboardViews } from "../src/main/views";
import { TopicPopup } from "../src/main/topic-popup";
import {
  worktreeContextRef,
  type WorktreeRecord,
} from "../src/shared/worktrees";
import type { Run } from "../src/shared/types";
import type { NotificationInput } from "../src/shared/notifications";

const repo = realpathSync(process.env.GOGA_NOTIFICATIONS_REPO ?? ".");
const root = realpathSync(process.env.GOGA_NOTIFICATIONS_QA ?? ".");
assert.equal(
  path.dirname(root),
  path.join(repo, "work/notifications-acceptance"),
);
assert(path.basename(root).startsWith("run-"));
assert.equal(process.env.HOME, path.join(root, "home"));
assert.equal(realpathSync(process.env.HOME!), path.join(root, "home"));
for (const [key, sub] of [
  ["userData", "profile"],
  ["sessionData", "session"],
  ["crashDumps", "crashes"],
] as const) {
  mkdirSync(path.join(root, sub), { recursive: true, mode: 0o700 });
  app.setPath(key, path.join(root, sub));
}
app.setAppLogsPath(path.join(root, "logs"));
app.setName("Goga disposable notifications N5");
app.on("window-all-closed", () => {});
// This separate acceptance process owns every WebContents here. Keep surfaces
// unthrottled and show only its disposable test window for normal native focus/blur.
app.on("web-contents-created", (_event, contents) =>
  contents.setBackgroundThrottling(false),
);
const started = Date.now();
const report: any = {
  passed: false,
  isolation: {
    disposableHome: true,
    ownDisposableTestWindow: true,
    productionApp: true,
    productionShellPreload: true,
    productionAFMPreload: true,
    productionIPC: true,
    productionNotificationNavigation: true,
    productionNotificationStore: true,
    productionNativeViews: true,
    syntheticService: true,
    loopbackAFM: true,
    fakeNotifications: true,
    fakeDock: true,
    realGoga: 0,
    realGit: 0,
    realDocker: 0,
    realTrash: 0,
    realOSBanners: 0,
    realDockCalls: 0,
  },
  screenshotReadiness:
    "Loaded DOM, stylesheets and fonts; two identical measured layout samples; two real animation-frame callbacks only on shown visible surfaces; bounded real compositor capture from the normally shown separate disposable test window.",
  screenshotMethod:
    "Honest measured-bounds composition of captured production shell and visible native child surfaces, in actual native child stacking order; individual unmodified captures are retained. Synthetic AFM only, not a screenshot of a real pipeline.",
  states: [],
  checks: [],
  fakeDock: [],
  fakeNotices: [],
  windowEvents: [],
  visibleFrameGates: [],
  serviceCalls: [],
  errors: [],
};
let win: BrowserWindow | undefined;
let views: DashboardViews | undefined;
let popup: TopicPopup | undefined;
let delivery: NotificationDelivery | undefined;
const servers: http.Server[] = [];
let unsubscribe: (() => void) | undefined;
const channels: string[] = [];
const ipc = {
  handle(name: string, fn: any) {
    channels.push(name);
    ipcMain.handle(name, fn);
  },
};
const writeReport = () =>
  writeFileSync(
    path.join(root, "RESULT.json"),
    JSON.stringify({ ...report, elapsedMs: Date.now() - started }, null, 2),
  );
const checkpoint = (phase: string) => {
  report.phase = phase;
  writeFileSync(
    path.join(root, "PROGRESS.json"),
    JSON.stringify(
      {
        phase,
        elapsedMs: Date.now() - started,
        states: report.states.length,
        checks: report.checks.length,
      },
      null,
      2,
    ),
  );
};
async function bounded<T>(
  promise: Promise<T>,
  why: string,
  timeout = 4000,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(
          () => reject(Error(`Bounded operation timed out: ${why}`)),
          Math.max(1, timeout),
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}
const evaluate = (
  target: WebContents,
  code: string,
  why = "renderer evaluation",
) => bounded(target.executeJavaScript(code, true), why);
const capture = (target: WebContents) =>
  bounded(
    target.capturePage(undefined, { stayHidden: true, stayAwake: true }),
    "capture own disposable acceptance surface",
  );
const cleanupWindow = () => {
  unsubscribe?.();
  unsubscribe = undefined;
  delivery?.dispose();
  delivery = undefined;
  popup?.dispose();
  popup = undefined;
  views?.dispose();
  views = undefined;
  if (win && !win.isDestroyed()) win.destroy();
  win = undefined;
  for (const channel of channels.splice(0)) ipcMain.removeHandler(channel);
};
let stopping = false;
async function finish(code: number) {
  if (stopping) return;
  stopping = true;
  clearTimeout(budget);
  // Preserve diagnostics before closing any native surface or server.
  writeReport();
  try {
    cleanupWindow();
  } catch (e) {
    report.errors.push(String(e));
    code = 1;
    report.passed = false;
  }
  for (const server of servers) server.closeAllConnections();
  try {
    await bounded(
      Promise.all(
        servers.map(
          (server) =>
            new Promise<void>((resolve) => server.close(() => resolve())),
        ),
      ),
      "close only own fixture servers",
      1500,
    );
  } catch (error) {
    report.errors.push(String(error));
    report.passed = false;
    code = 1;
  }
  writeReport();
  app.exit(code);
}
const budget = setTimeout(() => {
  report.errors.push("Internal 80 s acceptance budget exhausted");
  void finish(1);
}, 80_000);
process.on("SIGTERM", () => {
  report.errors.push("Own acceptance process received SIGTERM");
  void finish(1);
});
process.on("SIGINT", () => {
  report.errors.push("Own acceptance process received SIGINT");
  void finish(1);
});
process.on("exit", (code) => {
  if (!stopping) {
    report.passed = false;
    report.errors.push(`Unexpected acceptance process exit: ${code}`);
  }
  writeReport();
});
writeReport();
async function wait(
  fn: () => Promise<unknown> | unknown,
  why: string,
  timeout = 6500,
) {
  checkpoint(`wait: ${why}`);
  const deadline = Math.min(started + 78_000, Date.now() + timeout);
  while (Date.now() < deadline) {
    if (
      await bounded(
        Promise.resolve().then(fn),
        `probe: ${why}`,
        Math.min(2000, deadline - Date.now()),
      )
    )
      return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw Error(`Timed out: ${why}`);
}
const check = (name: string, width: number, data?: unknown) =>
  report.checks.push({ name, width, ...(data === undefined ? {} : { data }) });
const shellURL = pathToFileURL(path.join(repo, "dist/index.html")).href;
// Footer opt-in is a legitimate checkbox, not a notification filter. Use the
// exact same forbidden-filter selector in native and regular popup documents.
const notificationFilterSelector =
  '[aria-label="Фильтр уведомлений"],.notification-filter,.notifications-panel select,.notifications-panel [role="combobox"],.notifications-heading select,.notifications-heading [role="combobox"],.titlebar select,.titlebar [role="combobox"]';
const afmHTML = `<!doctype html><html lang="ru"><meta charset="utf-8"><title>Synthetic AFM — N5</title><style>
*{box-sizing:border-box}body{margin:0;background:#0b1321;color:#e3eaf4;font:13px/1.5 -apple-system,BlinkMacSystemFont,sans-serif}button{font:inherit;color:inherit}.global-header{display:flex;justify-content:space-between;padding:22px 26px;border-bottom:1px solid #2b3a52;background:#111d2e}.gh-left{display:flex;align-items:center;gap:16px}.gh-wordmark{color:#19c9bb;font-size:24px}.gh-flow{border-left:1px solid #2b3a52;padding-left:16px}.gh-flow h1{font-size:20px;margin:0}.gh-flow p{color:#95a9c2;margin:4px 0 0;font-size:12px}.gh-right{display:flex;gap:8px}.gh-right button{background:#152135;border:1px solid #2b3a52;border-radius:6px}.layout{display:grid;grid-template-columns:170px minmax(0,1fr);padding:26px;gap:24px}.stages{border-right:1px solid #2b3a52;padding-right:16px}.eyebrow{font-size:10px;letter-spacing:2px;color:#95a9c2;margin-bottom:14px}.stage-row{border:1px solid transparent;border-radius:7px;background:none;text-align:left;width:100%;padding:13px 10px;margin-bottom:8px;color:#95a9c2}.stage-item.active .stage-row{background:#152135;color:#19c9bb;border-color:#2b3a52}.stage-row small{display:block;color:#95a9c2;font-size:10px}.feed nav{display:flex;gap:22px;color:#19c9bb;padding-bottom:13px;border-bottom:1px solid #2b3a52}.note{padding:18px;border:1px solid #2b3a52;border-radius:8px;background:#131e30;margin-top:22px}.note p{color:#95a9c2;margin-bottom:0}.fixture{font-size:10px;color:#95a9c2;margin-top:18px}.state{color:#efbf70;font-size:11px;align-self:center}input{background:#0b1321;border:1px solid #2b3a52;color:#e3eaf4;border-radius:6px;padding:10px;width:100%}
</style><header id="header" class="global-header"><div class="gh-left"><span class="gh-wordmark">Goga</span><div class="gh-flow"><h1 id="flow">refinement</h1><p>Проработка архитектуры проекта</p></div></div><div class="gh-right header-actions"><span class="state">Ожидает решения</span><button id="bell">AFM bell must be hidden</button><button aria-label="Enable desktop notifications">AFM notifications must be hidden</button></div></header><div class="layout"><aside class="stages"><div class="eyebrow">СТАДИИ</div><div class="stage-item active" data-stage-id="discover"><button class="stage-row">✓ discover<small>Проработка решения</small></button></div><div class="stage-item" data-stage-id="worker"><button class="stage-row">◉ worker<small>Выполнение задачи</small></button></div><div class="stage-item" data-stage-id="accept-result"><button class="stage-row">○ accept-result<small>Проверка результата</small></button></div></aside><section class="feed"><nav><span>Лента выполнения</span><span style="color:#95a9c2">Артефакты</span></nav><div class="note"><strong id="stage-title">discover · Проработка решения</strong><p>Нужен ваш ответ, чтобы продолжить работу.</p><p><input aria-label="Синтетический ответ" placeholder="Ваш ответ…" readonly></p></div><p class="fixture">Синтетический Dashboard для приёмки. Процессы и конвейеры не запускаются.</p></section></div><script>document.querySelectorAll('.stage-item').forEach(row=>row.querySelector('button').addEventListener('click',()=>{document.querySelectorAll('.stage-item').forEach(r=>r.classList.remove('active'));row.classList.add('active');document.querySelector('#stage-title').textContent=row.dataset.stageId+' · Стадия открыта';}));</script></html>`;

function compose(
  base: Electron.NativeImage,
  overlays: { image: Electron.NativeImage; bounds: Electron.Rectangle }[],
  width: number,
  height: number,
) {
  // Captures may be Retina: normalize to the measured CSS-pixel content geometry.
  const pixels = base.resize({ width, height }).toBitmap();
  for (const { image, bounds: b } of overlays) {
    const layer = image.resize({ width: b.width, height: b.height }).toBitmap();
    for (let y = 0; y < b.height && b.y + y < height; y++)
      for (let x = 0; x < b.width && b.x + x < width; x++) {
        const s = (y * b.width + x) * 4,
          d = ((b.y + y) * width + b.x + x) * 4;
        const alpha = layer[s + 3] / 255;
        // Electron's bitmap is premultiplied BGRA. Preserve the captured pixels.
        for (let c = 0; c < 3; c++)
          pixels[d + c] = Math.min(
            255,
            Math.round(layer[s + c] + pixels[d + c] * (1 - alpha)),
          );
        pixels[d + 3] = Math.round(layer[s + 3] + pixels[d + 3] * (1 - alpha));
      }
  }
  return nativeImage.createFromBitmap(pixels, { width, height });
}

void app.whenReady().then(async () => {
  try {
    const fakeOrigins: string[] = [];
    for (const pipeline of ["refinement", "editor", "bugfix"]) {
      const fixtureHTML = afmHTML.replace(
        'id="flow">refinement',
        `id="flow">${pipeline}`,
      );
      const server = http.createServer((req, res) => {
        if (
          req.method !== "GET" ||
          !["/", "/favicon.ico"].includes(
            new URL(req.url!, "http://127.0.0.1").pathname,
          )
        ) {
          res.writeHead(404);
          res.end();
          return;
        }
        res.writeHead(200, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
          "Content-Security-Policy":
            "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:; connect-src 'none'",
        });
        res.end(fixtureHTML);
      });
      servers.push(server);
      await new Promise<void>((resolve) =>
        server.listen(0, "127.0.0.1", resolve),
      );
      const address = server.address();
      assert(address && typeof address !== "string");
      fakeOrigins.push(`http://127.0.0.1:${address.port}/`);
    }
    for (const [width, height] of [
      [1320, 900],
      [1024, 768],
      [920, 700],
    ]) {
      const projects = ["goga", "prettyplay", "swax"].map((name) => ({
        id: name,
        name,
        path: path.join(root, `synthetic-${width}/projects`, name),
      }));
      for (const project of projects)
        mkdirSync(project.path, { recursive: true });
      const definitions = [
        ["refinement", "goga", "architecture", "a"],
        ["editor", "goga", "support-afm-assistants", "b"],
        ["bugfix", "goga", "fix-schema-ignore", "c"],
        ["api-tests", "prettyplay", "web-tests", "d"],
      ];
      const owners: WorktreeRecord[] = definitions.map(
        ([pipeline, projectId, topic, char]) => ({
          projectId,
          year: "2026",
          topic,
          branch: topic,
          contextId: `ctx-${char.repeat(64)}`,
          revision: "00000000-0000-4000-8000-000000000001",
          storageKind: "clone",
          repositoryKey: char.repeat(64),
          projectPath: projects.find((p) => p.id === projectId)!.path,
          gitCommonDir: path.join(
            root,
            `synthetic-${width}/clones`,
            topic,
            ".git",
          ),
          path: path.join(root, `synthetic-${width}/clones`, topic),
          ownership: "managed",
          state: "ready",
        }),
      );
      const runs: Run[] = definitions.map(
        ([pipeline, projectId, topic], index) => ({
          id: `qa-${width}-${pipeline}`,
          kind: "pipeline",
          projectId,
          pipeline,
          pipelineName: pipeline,
          pipelineDescription: "Синтетический запуск для приёмки уведомлений",
          topic,
          branch: topic,
          context: {
            ...worktreeContextRef(owners[index]),
            path: owners[index].path,
            repositoryKey: owners[index].repositoryKey,
          },
          status: index === 3 ? "exited" : "running",
          ...(index === 3
            ? {
                output: {
                  text: "Синтетический завершённый конвейер api-tests. Все проверки завершены.\nНикакие процессы не запускались.",
                  truncated: false,
                },
                endedAt: "2026-11-02T10:12:00.000Z",
              }
            : {
                url: fakeOrigins[index],
                dashboardOpened: true,
              }),
          workflow: null,
          profile: null,
          startedAt: "2026-11-02T10:00:00.000Z",
        }),
      );
      const storeDir = path.join(root, `state-${width}`);
      const center = new NotificationCenter(storeDir);
      await center.initialize();
      const input = (
        index: number,
        id: string,
        kind: NotificationInput["kind"],
        stageId?: string,
      ): NotificationInput => ({
        id,
        runId: runs[index].id,
        projectId: runs[index].projectId,
        context: worktreeContextRef(owners[index]),
        pipeline: runs[index].pipeline,
        topic: runs[index].topic,
        branch: runs[index].branch,
        kind,
        ...(stageId ? { stageId } : {}),
        occurredAt: new Date(Date.now() - (3 - index) * 120000).toISOString(),
      });
      win = new BrowserWindow({
        width,
        height,
        useContentSize: true,
        show: false,
        webPreferences: {
          preload: path.join(repo, "dist-electron/preload.cjs"),
          partition: `notifications-shell-${width}`,
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          webSecurity: true,
          allowRunningInsecureContent: false,
          webviewTag: false,
          backgroundThrottling: false,
        },
      });
      const lifecycle: NodeJS.EventEmitter = win;
      for (const event of ["show", "hide", "focus", "blur", "closed"] as const)
        lifecycle.on(event, () =>
          report.windowEvents.push({
            width,
            event,
            elapsedMs: Date.now() - started,
          }),
        );
      const wc = win.webContents;
      wc.session.setPermissionCheckHandler(() => false);
      wc.session.setPermissionRequestHandler((_c, _p, cb) => cb(false));
      wc.session.on("will-download", (event) => event.preventDefault());
      wc.session.webRequest.onBeforeRequest((details, cb) =>
        cb({
          cancel:
            !details.url.startsWith(
              pathToFileURL(path.join(repo, "dist/")).href,
            ) && !/^(?:about:blank|data:|blob:)/.test(details.url),
        }),
      );
      wc.on("will-navigate", (event) => event.preventDefault());
      wc.on("will-attach-webview", (event) => event.preventDefault());
      wc.on("console-message", (_event: any, ...args: any[]) => {
        const d =
          typeof args[0] === "object"
            ? args[0]
            : { level: args[0], message: args[1] };
        if (d.level === "error" || d.level === 3)
          report.errors.push(String(d.message));
      });
      wc.on("render-process-gone", (_event, details) =>
        report.errors.push(`Shell renderer gone: ${details.reason}`),
      );
      const send = (channel: string, value: unknown) => {
        if (!wc.isDestroyed()) wc.send(`goga:${channel}`, value);
      };
      views = new DashboardViews(
        win,
        (id) => send("focus-run", id),
        (id, error) => {
          report.errors.push(`Dashboard ${id}: ${error}`);
          send("view-error", { id, error });
        },
      );
      popup = new TopicPopup(win, shellURL);
      const serviceAPI: Record<string, (...args: any[]) => any> = {
        listProjects: () => projects,
        runs: () => runs,
        listTopicContexts: (projectId) =>
          owners.filter((o) => o.projectId === projectId),
        resolveTopicContext: (ref) => {
          const owner = owners.find(
            (o) => o.contextId === ref.contextId && o.revision === ref.revision,
          );
          assert(owner, "Known synthetic context required");
          return owner;
        },
        selectTopicContext: () => {},
        readTopicCatalog: (projectId, year) => ({
          projectId,
          year,
          entries: owners
            .filter((o) => o.projectId === projectId)
            .map((o) => ({ topic: o.topic, branch: o.branch, remote: false })),
          currentTopic: null,
        }),
        readProjectBranches: (projectId) => ({
          projectId,
          branches: ["main"],
          localBranches: ["main"],
        }),
        readGitSummary: (scope) => ({
          scope,
          branch: typeof scope === "string" ? "main" : scope.branch,
          changedFiles: 0,
          conflicts: 0,
        }),
        listOverviewDirectory: (_scope, p) => ({
          path: p,
          entries: [],
          truncated: false,
        }),
        readOverviewSchema: () => [],
        readProjectSettings: () => ({
          value: { executable: "goga-disabled-fixture", profile: "", env: [] },
          version: "fixture-settings",
          profiles: [],
        }),
        discover: () => ({
          pipelines: [],
          topics: [],
          currentBranch: "main",
          baseRef: "main",
          branches: ["main"],
          workflows: [],
          profiles: [],
        }),
        listProjectProfiles: () => [],
        listProjectTools: () => [],
        listProjectPipelines: () => [],
        listProjectWorkflows: () => [],
        listWorkflowSuggestions: () => [],
      };
      const service = new Proxy(
        {},
        {
          get(_target, property) {
            return (...args: any[]) => {
              const method = String(property);
              report.serviceCalls.push({ width, method });
              if (!serviceAPI[method])
                throw Error(`Forbidden synthetic-service operation: ${method}`);
              return serviceAPI[method](...args);
            };
          },
        },
      );
      registerIPC(ipc, {
        service: service as any,
        settings: {
          listSettings: () => ({ configExists: true, profiles: [] }),
          readSettings: () => ({
            text: "# In-memory N5 fixture only\n",
            version: "fixture",
          }),
          saveSettings: () => {
            throw Error("Settings writes forbidden");
          },
        } as any,
        window: win,
        shellURL,
        topicPopup: popup,
        choose: async () => {
          throw Error("User directories forbidden");
        },
        select: (id) => views!.select(id),
        viewport: (bounds) => views!.setViewport(bounds),
        confirmClose: async () => false,
        stop: async () => {
          throw Error("Real process operations forbidden");
        },
      });
      const stageAcks: any[] = [];
      const navigation = new NotificationNavigation({
        center,
        runs: () => runs,
        isSelected: (id) => views!.isSelected(id),
        cancelStage: () => views!.cancelStageNavigation(),
        focusStage: async (id, stage) => {
          const selected = await views!.focusStage(id, stage);
          stageAcks.push({
            id,
            stage,
            selected,
            unreadAtAck: center.snapshot().unreadCount,
          });
          return selected;
        },
      });
      registerNotificationIPC(ipc, {
        center,
        navigation,
        window: win,
        shellURL,
      });
      class FakeNotice extends EventEmitter {
        show() {
          report.fakeNotices.push({ width, action: "show" });
        }
        close() {
          report.fakeNotices.push({ width, action: "close" });
        }
      }
      delivery = new NotificationDelivery({
        create: (options) => {
          report.fakeNotices.push({
            width,
            action: "create",
            id: options.id,
            title: options.title,
          });
          return new FakeNotice();
        },
        badge: (count) => report.fakeDock.push({ width, count }),
        open: (id) => send("open-notification", id),
        isViewing: (id) => views!.isSelected(id),
        find: (id) => center.find(id),
        onError: (error) => report.errors.push(error),
      });
      unsubscribe = center.onChanged((snapshot, added) => {
        delivery!.update(snapshot, added);
        send("notifications", snapshot);
      });
      await center.add(input(3, "tests-completed-1", "run-finished"));
      await center.add(
        input(2, "bugfix-result-1", "stage-failed", "accept-result"),
      );
      await center.add(input(1, "editor-question-1", "question", "worker"));
      assert.equal(center.snapshot().unreadCount, 3);
      await Promise.all(
        runs.filter((r) => r.url).map((r) => views!.ensure(r.id, r.url!)),
      );
      const js = (code: string) => evaluate(wc, code, "shell evaluation");
      const settleLayout = async (target = wc) => {
        // Read actual loaded DOM/CSS/font geometry twice. The own test window is
        // shown normally so native popup focus/blur matches ordinary interaction;
        // capture is bounded and must return a real compositor frame.
        let previous = "";
        await wait(
          async () => {
            const signature = await evaluate(
              target,
              `(async()=>{
            if(document.readyState==='loading')return null;
            await document.fonts?.ready;
            if([...document.querySelectorAll('link[rel="stylesheet"]')].some(link=>!link.sheet))return null;
            const root=document.querySelector('.topic-context-native-root')||document.body;
            if(!root||!root.getClientRects().length)return null;
            const nodes=[root,...document.querySelectorAll('.notification-bell,.notifications-panel,.notification-event,.stage-item.active')];
            return JSON.stringify({width:innerWidth,height:innerHeight,nodes:nodes.map(node=>{const r=node.getBoundingClientRect();return {x:r.x,y:r.y,width:r.width,height:r.height,scrollWidth:node.scrollWidth,scrollHeight:node.scrollHeight,text:node.textContent}})});
          })()`,
              "loaded DOM and layout geometry",
            );
            if (!signature) return false;
            const stable = signature === previous;
            previous = signature;
            return stable;
          },
          "surface loaded and geometry stable",
          4000,
        );
      };
      const children = () =>
        win!.contentView.children.filter(
          (v) =>
            "webContents" in v && (v as WebContentsView).webContents !== wc,
        ) as WebContentsView[];
      const visibleFrameGate = async (target = wc) => {
        assert(
          win && win.isVisible() && !win.isMinimized(),
          "Frame gate requires the shown own test window",
        );
        if (target !== wc)
          assert(
            children().some(
              (view) => view.webContents === target && view.getVisible(),
            ),
            "Frame gate must not wait on a hidden native layer",
          );
        checkpoint(
          `two visible frames: ${target === wc ? "shell" : "native child"}`,
        );
        const frames = await evaluate(
          target,
          "new Promise(resolve=>requestAnimationFrame(first=>requestAnimationFrame(second=>resolve({first,second,visibility:document.visibilityState}))))",
          "two real animation frames on visible acceptance surface",
        );
        assert(
          Number.isFinite(frames.first) && frames.second > frames.first,
          "Two distinct renderer frame timestamps required",
        );
        report.visibleFrameGates.push({
          width,
          surface: target === wc ? "shell" : "native child",
          ...frames,
        });
      };
      const panelWC = () =>
        children().find(
          (v) => v.getVisible() && v.webContents.getURL() === "about:blank",
        )?.webContents ?? wc;
      const button = (name: string) =>
        `[...document.querySelectorAll('button')].find(e=>e.getClientRects().length&&(e.getAttribute('aria-label')===${JSON.stringify(name)}||e.textContent.trim()===${JSON.stringify(name)}))`;
      const click = async (name: string, target = wc) => {
        await wait(
          () =>
            evaluate(
              target,
              `!!(${button(name)})&&!(${button(name)}).disabled`,
              `button ready: ${name}`,
            ),
          name,
        );
        checkpoint(`click dispatch: ${name}`);
        if (target === wc) {
          await evaluate(
            target,
            `(${button(name)}).click()`,
            `shell click: ${name}`,
          );
        } else {
          // A native portal click can synchronously destroy its own JS context.
          // Its executeJavaScript completion is NOT an action acknowledgement.
          // Dispatch once, never await that doomed context; subsequent assertions
          // wait for real host/store/navigation outcomes, not for this promise.
          void target
            .executeJavaScript(`(${button(name)}).click()`, true)
            .catch((error) => {
              if (!target.isDestroyed())
                report.errors.push(
                  `Native click dispatch failed: ${name}: ${String(error)}`,
                );
            });
          if (name === "Закрыть уведомления")
            await wait(
              () => target.isDestroyed() || !popup!.isOpen,
              "native notification popup closed",
            );
        }
      };
      const bell = async () => {
        await js("document.querySelector('.notification-bell').click()");
        await wait(
          () =>
            evaluate(
              panelWC(),
              "document.querySelectorAll('.notification-event').length>=3",
              "notification panel mounted",
            ),
          "notification panel mounted",
        );
        await settleLayout(panelWC());
      };
      const expectCount = async (count: number) => {
        await wait(
          () =>
            js(
              `document.querySelector('.notification-bell')?.getAttribute('aria-label')===${JSON.stringify(`Уведомления: ${count} непрочитанных`)}`,
            ),
          `unread ${count}`,
        );
        assert.equal(center.snapshot().unreadCount, count);
        assert.equal(
          report.fakeDock.filter((d: any) => d.width === width).at(-1).count,
          count ? String(count) : "",
        );
      };
      const shot = async (name: string) => {
        checkpoint(`screenshot: ${name}`);
        await settleLayout();
        const native = children().filter(
          (v) => v.getVisible() && !v.webContents.isDestroyed(),
        );
        for (const child of native) await settleLayout(child.webContents);
        await visibleFrameGate(wc);
        const base = await capture(wc);
        const prefix = `${name}-${width}x${height}`;
        writeFileSync(path.join(root, `${prefix}-shell.png`), base.toPNG());
        const overlays = [];
        for (let i = 0; i < native.length; i++) {
          await visibleFrameGate(native[i].webContents);
          const image = await capture(native[i].webContents);
          const bounds = native[i].getBounds();
          writeFileSync(
            path.join(root, `${prefix}-native-${i}.png`),
            image.toPNG(),
          );
          overlays.push({ image, bounds });
        }
        const geometry = await evaluate(
          panelWC(),
          `(()=>{const rect=e=>{if(!e)return null;const r=e.getBoundingClientRect();return{x:r.x,y:r.y,width:r.width,height:r.height,right:r.right,bottom:r.bottom}};const p=document.querySelector('.notifications-panel');return {viewport:{width:innerWidth,height:innerHeight},panel:rect(p),filterPresent:!!document.querySelector(${JSON.stringify(notificationFilterSelector)}),optIn:p?{count:p.querySelectorAll('.notifications-footer input[type="checkbox"]').length,checked:p.querySelector('.notifications-footer input[type="checkbox"]')?.checked,label:p.querySelector('.notifications-footer label')?.textContent}:null,horizontalOverflow:document.documentElement.scrollWidth>innerWidth+1,panelScrollWidth:p?.scrollWidth,panelClientWidth:p?.clientWidth,panelScrollHeight:p?.scrollHeight,panelClientHeight:p?.clientHeight,events:[...document.querySelectorAll('.notification-event')].map(e=>({rect:rect(e),text:e.textContent,copyClipped:e.querySelector('.notification-event-copy').scrollWidth>e.querySelector('.notification-event-copy').clientWidth+1})),controls:[...document.querySelectorAll('.notifications-panel button,.notifications-panel input')].map(e=>({label:e.getAttribute('aria-label')||e.textContent,rect:rect(e)}))}})()`,
          "notification panel geometry",
        );
        const shellGeometry = await js(
          `(()=>{const r=e=>{const b=e.getBoundingClientRect();return{x:b.x,y:b.y,width:b.width,height:b.height,right:b.right,bottom:b.bottom}};return{viewport:{width:innerWidth,height:innerHeight},overflow:document.documentElement.scrollWidth>innerWidth+1,bell:r(document.querySelector('.notification-bell')),badges:[...document.querySelectorAll('.project-notification-badge')].map(e=>({label:e.getAttribute('aria-label'),rect:r(e)})),bellIconOnly:!!document.querySelector('.notification-bell svg')&&/^\\s*\\d*\\s*$/.test(document.querySelector('.notification-bell').textContent),filterPresent:!!document.querySelector(${JSON.stringify(notificationFilterSelector)})}})()`,
        );
        const nativeBounds = overlays.map((o) => o.bounds);
        writeFileSync(
          path.join(root, `${prefix}.png`),
          compose(base, overlays, width, height).toPNG(),
        );
        const state = {
          name,
          width,
          height,
          composedPNG: `${prefix}.png`,
          nativeOverlay: !!popup!.isOpen,
          windowState: { visible: win!.isVisible(), focused: win!.isFocused() },
          nativeBounds,
          geometry,
          shellGeometry,
          snapshot: center.snapshot(),
        };
        writeFileSync(
          path.join(root, `${prefix}.json`),
          JSON.stringify(state, null, 2),
        );
        report.states.push(state);
        assert(!shellGeometry.overflow, "Shell horizontal overflow");
        assert(
          shellGeometry.bellIconOnly,
          "Header uses bell icon and counter only",
        );
        for (const { rect } of shellGeometry.badges)
          assert(
            rect.width > 0 &&
              rect.height > 0 &&
              rect.x >= 0 &&
              rect.right <= width &&
              rect.bottom <= height,
            "Project badge visible and unclipped",
          );
        assert(
          !shellGeometry.filterPresent,
          "No notification filter in header",
        );
        assert(
          shellGeometry.bell.x >= 0 &&
            shellGeometry.bell.right <= width &&
            shellGeometry.bell.bottom <= height,
          "Header bell fits",
        );
        for (const b of nativeBounds)
          assert(
            b.x >= 0 &&
              b.y >= 0 &&
              b.x + b.width <= width &&
              b.y + b.height <= height,
            "Native surface fits content",
          );
        if (geometry.panel) {
          assert(
            !geometry.filterPresent,
            "No filter in native or regular notification panel document",
          );
          assert.equal(
            geometry.optIn?.count,
            1,
            "Exactly one system-notification footer opt-in",
          );
          assert(
            geometry.optIn.label.includes("Системные уведомления"),
            "Footer checkbox retains its explicit system-notification purpose",
          );
          assert.equal(
            geometry.optIn.checked,
            center.snapshot().systemEnabled,
            "Footer opt-in matches actual persisted setting",
          );
          const p = geometry.panel;
          assert(
            p.x >= 0 &&
              p.y >= 0 &&
              p.right <= geometry.viewport.width + 1 &&
              p.bottom <= geometry.viewport.height + 1,
            "Notification panel unclipped",
          );
          assert(!geometry.horizontalOverflow);
          assert(geometry.panelScrollWidth <= geometry.panelClientWidth + 1);
          assert(geometry.events.every((e: any) => !e.copyClipped));
          for (const c of geometry.controls)
            assert(
              c.rect.width > 0 && c.rect.height > 0,
              `Control visible: ${c.label}`,
            );
        }
      };
      await win.loadURL(shellURL);
      await wait(
        () =>
          js(
            "document.querySelectorAll('.project-button').length===3&&!!document.querySelector('.notification-bell')",
          ),
        "production App ready",
      );
      checkpoint("show only own separate disposable test window normally");
      win.show();
      assert(
        win.isVisible(),
        "Own disposable acceptance window shown normally",
      );
      await visibleFrameGate(wc);
      send("focus-run", runs[0].id);
      await wait(
        () => views!.isSelected(runs[0].id),
        "synthetic refinement Dashboard selected",
      );
      await expectCount(3);
      assert.equal(
        await js(
          "document.querySelector('.project-notification-badge[aria-label=\"Уведомления проекта goga: 2\"]')!==null&&document.querySelector('.project-notification-badge[aria-label=\"Уведомления проекта prettyplay: 1\"]')!==null",
        ),
        true,
      );
      const refinement = children().find(
        (v) => v.webContents.getURL() === fakeOrigins[0],
      )!;
      assert.equal(
        await evaluate(
          refinement.webContents,
          "getComputedStyle(document.querySelector('#bell')).display==='none'&&getComputedStyle(document.querySelector('[aria-label=\"Enable desktop notifications\"]')).display==='none'",
        ),
        true,
      );
      await shot("initial-dashboard");
      await bell();
      assert(popup.isOpen, "Real native TopicPopup above live Dashboard");
      assert.equal(
        children()
          .filter((v) => v.getVisible())
          .at(-1)
          ?.webContents.getURL(),
        "about:blank",
        "Native popup is the top visible native child",
      );
      assert.equal(
        center.snapshot().unreadCount,
        3,
        "Opening list does not mark read",
      );
      await shot("initial-list-native");
      check(
        "initial 3 = goga 2 + prettyplay 1; no implicit read; native overlay",
        width,
      );
      await click("Закрыть уведомления", panelWC());
      await click("Свернуть боковую панель");
      await shot("collapsed-project-badges");
      assert.equal(
        await js(
          "document.querySelector('.app-shell').classList.contains('sidebar-collapsed')&&document.querySelectorAll('.project-notification-badge').length===2",
        ),
        true,
      );
      await click("Развернуть боковую панель");
      await bell();
      await click(
        "Открыть уведомление: Нужен ваш ответ, goga, editor",
        panelWC(),
      );
      await expectCount(2);
      assert(center.find("editor-question-1")?.readAt);
      assert(views.isSelected(runs[1].id));
      const editor = children().find(
        (v) => v.webContents.getURL() === fakeOrigins[1],
      )!;
      assert.equal(
        await evaluate(
          editor.webContents,
          "document.querySelector('.stage-item.active').dataset.stageId",
        ),
        "worker",
      );
      assert.deepEqual(stageAcks, [
        { id: runs[1].id, stage: "worker", selected: true, unreadAtAck: 3 },
      ]);
      await shot("question-worker-read-2");
      check(
        "question click selects exact native stage before durable read",
        width,
        stageAcks,
      );
      await bell();
      await click("Отметить bugfix прочитанным", panelWC());
      await expectCount(1);
      assert(center.find("bugfix-result-1")?.readAt);
      await shot("explicit-read-1");
      await click("Отметить все прочитанными", panelWC());
      await expectCount(0);
      assert(center.snapshot().records.every((n) => n.readAt));
      assert.equal(
        await js(
          "document.querySelectorAll('.project-notification-badge,.run-unread-marker,.notification-bell .notification-count').length",
        ),
        0,
      );
      await shot("read-all-0");
      check("explicit read then read-all zero every counter and marker", width);
      await click("Закрыть уведомления", panelWC());
      send("focus-run", runs[3].id);
      await wait(
        () =>
          js(
            "document.body.textContent.includes('Синтетический завершённый конвейер api-tests')",
          ),
        "completed output mounted",
      );
      await wait(
        () => !views!.isSelected(runs[1].id),
        "completed output hides native Dashboard",
      );
      await bell();
      assert(!popup.isOpen, "Completed output uses normal React overlay");
      assert.equal(panelWC(), wc);
      await shot("completed-output-normal-overlay");
      check(
        "completed pipeline output retains ordinary in-shell notification overlay",
        width,
      );
      await js("document.querySelector('.notifications-footer input').click()");
      await wait(
        () => center.snapshot().systemEnabled,
        "fake system delivery enabled via production IPC",
      );
      await center.add(
        input(1, "editor-paused-after-read-all", "paused", "worker"),
      );
      await expectCount(1);
      assert(
        center.snapshot().records.filter((n) => n.readAt === null).length === 1,
      );
      assert(center.find("editor-paused-after-read-all")?.readAt === null);
      assert(
        report.fakeNotices.some(
          (n: any) => n.width === width && n.action === "show",
        ),
      );
      await shot("new-event-after-read-all-1");
      const reloaded = new NotificationCenter(storeDir);
      await reloaded.initialize();
      assert.deepEqual(
        reloaded.snapshot(),
        center.snapshot(),
        "Independent NotificationCenter load preserves durable read states",
      );
      check(
        "new event after read-all unread; fake notice and fake Dock; independent store reload durable",
        width,
        {
          unread: reloaded.snapshot().unreadCount,
          oldRead: reloaded
            .snapshot()
            .records.filter((n) => n.id !== "editor-paused-after-read-all")
            .every((n) => !!n.readAt),
        },
      );
      cleanupWindow();
    }
    assert.equal(report.errors.length, 0, "No renderer/host errors");
    report.passed = true;
    await finish(0);
  } catch (error) {
    report.errors.push(error instanceof Error ? error.stack : String(error));
    writeReport();
    if (win && !win.isDestroyed()) {
      try {
        writeFileSync(
          path.join(root, "failure-shell.png"),
          (await capture(win.webContents)).toPNG(),
        );
      } catch {}
    }
    await finish(1);
  }
});
