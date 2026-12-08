// Run on the before/after production builds with the same Electron and Chrome.
// Only an isolated HOME, throw-away project and private loopback ports are used.
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import http from "node:http";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { once } from "node:events";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
const require = createRequire(import.meta.url);
const repo = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const build = await fs.realpath(process.argv[2] || repo);
const output = process.argv[3];
const engine = process.argv[4];
if (engine && !["embedded", "system"].includes(engine))
  throw Error("Unknown engine");
if (!output)
  throw Error(
    "Usage: node scripts/bench-demo-frames.mjs <built-app-root> <result.json> [embedded|system]",
  );
const { _electron, chromium } = require(
  process.env.GOGA_SMOKE_PLAYWRIGHT_CORE || "playwright-core",
);
const html = `<!doctype html><meta charset="utf-8"><title>Frame latency fixture</title>
<style>*{box-sizing:border-box}body{padding:0;margin:0;height:200000px;background:repeating-linear-gradient(0deg,#ddd 0px,#eee 17px,#999 18px)}
i{position:fixed;top:1%;width:12%;height:15%}#click{left:1%;background:rgb(32,224,32)}#wheel{left:16%}h1{position:fixed;top:20%;font:22px system-ui}</style>
<i id="click"></i><i id="wheel"></i><h1>Scroll and click response</h1>
<script>let n=0; document.addEventListener("click",()=>{document.querySelector("#click").style.background=++n%2?"rgb(224,32,32)":"rgb(32,224,32)";});
function sync(){let v=Math.floor(scrollY/16)%64;document.querySelector("#wheel").style.background="rgb("+[v%4,(v>>2)%4,(v>>4)%4].map(d=>32+d*64)+")"}sync(); addEventListener("scroll",sync);</script>`;
const tmp = await fs.mkdtemp(
  path.join(await fs.realpath(os.tmpdir()), "goga-frame-bench-"),
);
const childPath = (name) => path.join(tmp, name);
const home = childPath("home"),
  data = childPath("desktop"),
  bin = path.join(home, ".local/bin");
const env = {
  HOME: home,
  CFFIXED_USER_HOME: home,
  GOGA_DESKTOP_DATA_DIR: data,
  TMPDIR: childPath("temp"),
  PATH: bin + ":/usr/bin:/bin:/usr/sbin:/sbin",
  LANG: "en_US.UTF-8",
  LC_ALL: "en_US.UTF-8",
  XDG_CONFIG_HOME: path.join(home, "config"),
  XDG_CACHE_HOME: path.join(home, "cache"),
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_TERMINAL_PROMPT: "0",
  GIT_ASKPASS: "/usr/bin/false",
  SSH_ASKPASS: "/usr/bin/false",
};
const server = http.createServer((_q, r) => {
  r.writeHead(200, {
    "content-type": "text/html; charset=utf-8",
    "cache-control": "no-store",
  });
  r.end(html);
});
const reserve = net.createServer();
let app, panel;
const listen = async (s) => {
  s.listen(0, "127.0.0.1");
  await once(s, "listening");
  return s.address().port;
};
const n = 24;
try {
  for (const d of [
    data,
    bin,
    env.TMPDIR,
    path.join(home, ".goga"),
    childPath("project/.goga"),
  ])
    await fs.mkdir(d, { recursive: true, mode: 0o700 });
  await fs.writeFile(path.join(bin, "goga"), "#!/bin/sh\nexit 1\n", {
    mode: 0o700,
  });
  await fs.writeFile(path.join(home, ".goga/config.yml"), "{}\n");
  await fs.writeFile(childPath("project/.goga/config.yml"), "{}\n");
  await fs.writeFile(
    path.join(data, "projects.json"),
    JSON.stringify([
      {
        id: "bench-project",
        name: "Frame benchmark",
        path: childPath("project"),
      },
    ]),
  );
  const port = await listen(reserve);
  await new Promise((r) => reserve.close(r));
  await fs.writeFile(
    path.join(data, "demonstrations.json"),
    JSON.stringify({ port, ...(engine && { engine }) }),
  );
  const fixture = "http://127.0.0.1:" + (await listen(server)) + "/";
  app = await _electron.launch({
    executablePath: require("electron"),
    args: [
      "--user-data-dir=" + data,
      "--no-first-run",
      "--use-mock-keychain",
      "--disable-background-networking",
      build,
    ],
    cwd: tmp,
    env,
    timeout: 25000,
  });
  assert.deepEqual(
    await app.evaluate(({ app }) => [
      app.getPath("userData"),
      process.env.HOME,
    ]),
    [data, home],
  );
  panel = await app.firstWindow();
  panel.setDefaultTimeout(10000);
  await app.evaluate(({ BrowserWindow }) =>
    BrowserWindow.getAllWindows()[0].setSize(1280, 800),
  );
  await panel
    .locator("button.project-button")
    .filter({ hasText: "Frame benchmark" })
    .click();
  await panel.getByRole("button", { name: "Запустить", exact: true }).click();
  await panel.getByRole("menuitem", { name: /^Начать демонстрацию/ }).click();
  const addr = panel.getByRole("textbox", {
    name: "Адрес страницы",
    exact: true,
  });
  await addr.fill(fixture);
  await addr.press("Enter");
  const browser = await chromium.connectOverCDP("http://127.0.0.1:" + port);
  const page = browser.contexts()[0].pages()[0];
  await page.waitForURL(fixture);
  // Our only browser CDP read is metadata. Input below always traverses the Desktop UI.
  const meta = {
    ...(engine && { engine }),
    chrome: browser.version(),
    electron: await app.evaluate(() => process.versions.electron),
    viewport: await page.evaluate(() => [
      innerWidth,
      innerHeight,
      devicePixelRatio,
    ]),
  };
  if (engine) {
    assert.equal(
      await panel.evaluate(
        async () => (await window.goga.demoState()).shows[0]?.engine,
      ),
      engine,
    );
    assert.equal(
      await page.evaluate(() => navigator.userAgent.includes("Electron/")),
      engine === "embedded",
    );
  }
  const surface = panel.locator("canvas.demo-frame.is-ready");
  await surface.waitFor();
  await surface.evaluate((el) => {
    const off = document.createElement("canvas");
    off.width = 1;
    off.height = 1;
    const ctx = off.getContext("2d", { willReadFrequently: true });
    const marker = (type) => {
      ctx.drawImage(
        el,
        Math.floor(el.width * (type === "click" ? 0.06 : 0.21)),
        Math.floor(el.height * 0.06),
        1,
        1,
        0,
        0,
        1,
        1,
      );
      return Array.from(ctx.getImageData(0, 0, 1, 1).data.slice(0, 3))
        .map((c) => Math.max(0, Math.min(3, Math.round((c - 32) / 64))))
        .join("");
    };
    window.__probe = { el, marker, started: 0 };
    for (const method of ["click", "wheel"])
      el.addEventListener(
        method,
        () => {
          if (window.__probe.armed !== method) return;
          window.__probe.armed = null;
          window.__probe.started = performance.now();
        },
        { capture: true, passive: true },
      );
  });
  await panel.waitForFunction(
    () =>
      window.__probe.marker("click") === "030" &&
      window.__probe.marker("wheel") === "000",
  );
  const report = {
    ...meta,
    renderer: [
      await panel.evaluate(() => innerWidth),
      await panel.evaluate(() => innerHeight),
    ],
    canvas: await surface.evaluate((e) => [e.width, e.height]),
    mainSHA256: createHash("sha256")
      .update(await fs.readFile(path.join(build, "dist-electron/index.cjs")))
      .digest("hex"),
    fixtureSHA256: createHash("sha256").update(html).digest("hex"),
    samples: { click: [], wheel: [] },
  };
  if (engine) {
    assert.deepEqual(
      report.viewport,
      [1100, 578, 2],
      "CSS viewport/DPR changed: comparisons would be invalid",
    );
    assert.deepEqual(
      report.canvas,
      [2200, 1156],
      "Lower resolution must never be reported as a speedup",
    );
  }
  let seed = 12121;
  const jitter = () => {
    seed = (seed * 48271) % 2147483647;
    return 125 + (seed % 700);
  };
  await surface.hover();
  for (let i = 0; i < n; i++)
    for (const type of ["click", "wheel"]) {
      await sleep(jitter());
      await panel.evaluate((type) => {
        const p = window.__probe;
        p.armed = type;
        p.started = 0;
        p.base = p.marker(type);
        p.delta = null;
        const end = performance.now() + 3500;
        const sample = () => {
          if (p.started && p.marker(type) !== p.base)
            p.delta = performance.now() - p.started;
          else if (performance.now() < end) requestAnimationFrame(sample);
          else p.delta = -1;
        };
        requestAnimationFrame(sample);
      }, type);
      if (type === "click") await surface.click();
      else await panel.mouse.wheel(0, 128);
      await panel.waitForFunction(() => window.__probe.delta !== null, null, {
        timeout: 4000,
      });
      const elapsed = await panel.evaluate(() => window.__probe.delta);
      assert(elapsed > 0, `No visible ${type} response, sample ${i}`);
      report.samples[type].push(Math.round(elapsed * 10) / 10);
    }
  // Same synthetic 60Hz wheel source on both builds, actual canvas pixel change
  // sampled once per animation frame. Count distinct visible scroll states, not IPCs.
  await sleep(850);
  const scrollBefore = await page.evaluate(() => scrollY);
  report.burst = await panel.evaluate(
    () =>
      new Promise((resolve) => {
        const { el, marker } = window.__probe,
          r = el.getBoundingClientRect(),
          start = performance.now();
        const context = el.getContext("2d"),
          draw = context.drawImage;
        let submittedFrames = 0;
        context.drawImage = function (...args) {
          const result = draw.apply(this, args);
          submittedFrames++;
          return result;
        };
        let count = 0,
          events = 0,
          last = marker("wheel");
        const timer = setInterval(() => {
          events++;
          el.dispatchEvent(
            new WheelEvent("wheel", {
              deltaY: 16,
              clientX: r.left + r.width / 2,
              clientY: r.top + r.height / 2,
              bubbles: true,
              cancelable: true,
            }),
          );
        }, 1000 / 60);
        function loop() {
          let value = marker("wheel");
          if (value !== last) {
            last = value;
            count++;
          }
          const durationMs = performance.now() - start;
          if (durationMs < 4000) requestAnimationFrame(loop);
          else {
            clearInterval(timer);
            context.drawImage = draw;
            resolve({
              events,
              submittedFrames,
              distinctUpdates: count,
              durationMs: Math.round(durationMs),
              visibleUpdatesPerSec:
                Math.round((count * 10000) / durationMs) / 10,
            });
          }
        }
        requestAnimationFrame(loop);
      }),
  );
  report.burst.actualScrollPx =
    (await page.evaluate(() => scrollY)) - scrollBefore;
  assert(report.burst.actualScrollPx > 0 && report.burst.submittedFrames > 0);
  const q = (a, p) => [...a].sort((x, y) => x - y)[Math.ceil(a.length * p) - 1];
  report.summary = Object.fromEntries(
    Object.entries(report.samples).map(([k, a]) => [
      k,
      { n: a.length, p50ms: q(a, 0.5), p95ms: q(a, 0.95) },
    ]),
  );
  await fs.writeFile(output, JSON.stringify(report, null, 2) + "\n");
  console.log(
    JSON.stringify({ summary: report.summary, burst: report.burst, meta }),
  );
} finally {
  try {
    if (app) {
      if (panel)
        await panel
          .evaluate(async () => {
            for (const s of (await window.goga.demoState()).shows)
              if (s.scope === "bench-project")
                await window.goga.demoExecute({
                  action: "stop",
                  showId: s.showId,
                });
          })
          .catch(() => {});
      const child = app.process();
      if (child.exitCode === null && child.signalCode === null) {
        const ended = once(child, "exit").catch(() => {}),
          timer = setTimeout(() => child.kill("SIGKILL"), 6500);
        timer.unref();
        void app
          .evaluate(({ app }) => {
            setTimeout(() => app.exit(0), 20);
          })
          .catch(() => {});
        await ended;
        clearTimeout(timer);
      }
    }
  } finally {
    server.closeAllConnections();
    if (server.listening) await new Promise((r) => server.close(r));
    if (reserve.listening) await new Promise((r) => reserve.close(r));
    await fs.rm(tmp, {
      recursive: true,
      force: true,
      maxRetries: 5,
      retryDelay: 160,
    });
  }
}
