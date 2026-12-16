// Only opened by smoke-assistant.mjs with a freshly-created disposable profile.
const {
  app,
  BrowserWindow,
  WebContentsView,
  ipcMain,
  session,
} = require("electron");
const { join } = require("node:path");
const { writeFileSync } = require("node:fs");
const root = process.env.ASSIST_SMOKE_DIR;
if (
  !root ||
  !require("node:path").basename(root).startsWith("goga-assistant-smoke-") ||
  process.env.HOME !== join(root, "home") ||
  process.env.TMPDIR !== join(root, "temp")
)
  throw Error("Isolated profile required");
app.setPath("userData", join(root, "profile"));
app.disableHardwareAcceleration();
app.on("window-all-closed", () => {});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const surfaces = new Map();
ipcMain.handle("fixture:surface", (event, kind, bounds) => {
  const row = surfaces.get(event.sender.id);
  if (
    !row ||
    event.senderFrame !== event.sender.mainFrame ||
    !["terminal", "dashboard"].includes(kind)
  )
    throw Error("Invalid synthetic surface");
  if (kind === "terminal" && bounds === null) {
    if (row.kind === kind) row.view.setVisible(false);
    return;
  }
  if (
    !bounds ||
    !["x", "y", "width", "height"].every(
      (k) =>
        Number.isSafeInteger(bounds[k]) && bounds[k] >= 0 && bounds[k] < 32768,
    )
  )
    throw Error("Invalid synthetic surface");
  row.kind = kind;
  row.view.setBounds(bounds);
  row.view.setVisible(true);
});
async function exercise(win, locale) {
  const wc = win.webContents,
    j = (code) => wc.executeJavaScript(code);
  const until = async (code, maxMs = 3200) => {
    let x;
    for (let i = 0; i < Math.ceil(maxMs / 40); i++) {
      x = await j(code);
      if (x) return x;
      await sleep(40);
    }
    throw Error("Timeout: " + code);
  };
  const click = async (expr) => {
    await until("Boolean(" + expr + ")");
    await j("(" + expr + ").click()");
  };
  const btn = (key) =>
    '[...document.querySelectorAll("button")].find(b=>(b.getAttribute("aria-label")||b.innerText)===fixtureI18n(' +
    JSON.stringify(key) +
    ")&&!b.disabled&&b.getBoundingClientRect().width)";
  await win.loadFile(join(root, "index.html"), { query: { locale } });
  await until(`(() => {
    const a=document.querySelector(".assistant-header"), n=document.querySelector(".notifications-anchor");
    if(!a||!n||a.nextElementSibling!==n) return false;
    const r=a.getBoundingClientRect(), b=n.getBoundingClientRect(), css=getComputedStyle(a);
    return Math.abs(b.left-r.right-8)<1 && r.height===32 && css.fontSize==="13px" &&
      css.backgroundColor!=="rgba(0, 0, 0, 0)" && !!a.querySelector("svg");
  })()`);
  await click('document.querySelector("[data-error]")');
  await click(btn("assistantErrors.diagnose"));
  await until(
    'Boolean(document.querySelector(".assistant-owner-layer")) && !document.querySelector("dialog").open',
  );
  await click(btn("assistant.cancel"));
  await until(
    'document.querySelector("dialog").open && !document.querySelector(".assistant-dock")',
  );
  await click(btn("assistantErrors.diagnose"));
  if ((await j("fixtureWrites.length")) !== 0)
    throw Error("Unexpected send before confirming the workspace switch");
  await click(btn("assistant.switch"));
  await until(
    'document.querySelector(".cm-content")?.textContent.includes("visible-a") && fixtureWrites.length===1 && document.querySelector(".assistant-message.assistant")?.innerText.includes("Synthetic response")',
  );
  if (!await j(`(() => {
    const prompt = JSON.parse(fixtureWrites[0]);
    return prompt.diagnosticRef === fixtureDiagnosticRef &&
      prompt.question === fixtureI18n("assistantErrors.diagnosePrompt") &&
      !/do-not-send|Simulated conflict|Update A/.test(fixtureWrites[0]);
  })()`)) throw Error("Expected only the verified diagnostic reference, not local error data");
  await click(btn("assistant.details"));
  await until('document.querySelector("dialog").open');
  await click(
    '[...document.querySelectorAll("button")].find(b=>b.innerText==="Dismiss fixture")',
  );
  await click(btn("assistantPlaces.pipelineCatalogAssistant"));
  await until('document.querySelector(".assistant-transcript > .assistant-help-message:last-child .assistant-pipeline-hint-title")?.textContent===fixtureI18n("assistantPlaces.pipelineCatalogTitle")');
  await click(btn("assistantPlaces.document"));
  await until('document.querySelector(".assistant-transcript > .assistant-help-message:last-child .assistant-pipeline-hint-title")?.textContent==="development.yml"');
  await until(
    'document.querySelector(".assistant-attachments")?.innerText.includes(".goga/pipelines/development.yml:1")',
  );
  await click(
    '[...document.querySelectorAll(".assistant-attachments .assistant-context-badge-open")].find(s=>s.textContent.includes("development.yml"))',
  );
  await until(
    'document.querySelector(".assistant-attachments")?.innerText.includes("visible-a") && !document.querySelector(".assistant-attachments").innerText.includes("private-other-line")',
  );
  await click('document.querySelector("[data-workspace=b]")');
  await until(
    "document.querySelector('.cm-content')?.textContent.includes('visible-b') && !!document.querySelector('.assistant-dock') && !document.querySelector('.assistant-attachments .assistant-context-badge-open')",
  );
  await click('document.querySelector("[data-workspace=a]")');
  await until(
    'document.querySelector(".cm-content")?.textContent.includes("visible-a") && document.querySelector(".assistant-attachments")?.innerText.includes("development.yml")',
  );
  if ((await j("fixtureWrites.length")) !== 1) throw Error("A passive hint sent a prompt");
  const typeQuestion = (value) => j(`(() => {
    const field = document.querySelector(".assistant-dock textarea");
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(field,${JSON.stringify(value)});
    field.dispatchEvent(new Event("input",{bubbles:true}));
  })()`);
  await typeQuestion("Remember this synthetic discussion");
  await click(btn("assistant.send"));
  await until('document.querySelectorAll(".assistant-message.assistant").length === 2 && fixtureWrites.length === 2 && fixtureWrites[1].includes("visible-a") && !fixtureWrites[1].includes("private-other-line")');
  await click(btn("assistantPlaces.pipelineCatalogAssistant"));
  await until('!!document.querySelector(".assistant-transcript > .assistant-help-message:last-child .assistant-pipeline-hint-title")');
  await typeQuestion("Decline a synthetic pipeline");
  await click(btn("assistant.send"));
  await until(btn("project.createFile"));
  if (await j('!!document.querySelector(".assistant-compose .assistant-history-reset")'))
    throw Error("A reset panel is still pinned below a file proposal");
  const questionsBeforeReject = await j("fixtureWrites.length");
  await click(btn("assistant.rejectAction"));
  await until('document.querySelector(".assistant-proposal-outcome")?.textContent.includes("fixture-draft.yml")');
  if (await j('!!document.querySelector(".assistant-proposal-name")') ||
      await j("fixtureWrites.length") !== questionsBeforeReject) throw Error("Reject did not just retire the proposal");
  await click(btn("assistantPlaces.pipelineCatalogAssistant"));
  await typeQuestion("Unsent follow-up");
  const hint = 'document.querySelector(".assistant-transcript > .assistant-help-message:last-child .assistant-pipeline-hint")';
  const hintButton = hint + '?.querySelector(".assistant-history-reset button")';
  const headerButton = key =>
    '[...document.querySelectorAll(".assistant-heading button")].find(b=>b.getAttribute("aria-label")===fixtureI18n(' + JSON.stringify(key) + '))';
  const clearHeader = headerButton("assistant.clear"), undoHeader = headerButton("assistant.clearUndo");
  const countdownLabel = seconds => `fixtureI18n("assistant.clearUndo")+" · "+fixtureI18n("assistant.clearSeconds",{seconds:${seconds}})`;
  const containsMessage = text =>
    `[...document.querySelectorAll(".assistant-message.user")].some(m=>m.textContent.includes(${JSON.stringify(text)}))`;
  const rememberAndClear = async () => {
    await until(hintButton + '?.getAttribute("aria-label")===fixtureI18n("assistant.clear")');
    await j(`window.fixtureResetOrigin = { hint: ${hint}, button: ${hintButton} };
      fixtureResetOrigin.button.scrollIntoView({block:"nearest"});
      fixtureResetOrigin.button.click(); void 0`);
  };
  const sameHint = hint + '===fixtureResetOrigin.hint';
  const hintCountdown = seconds => `(${sameHint}) && (${hintButton})===fixtureResetOrigin.button &&
    fixtureResetOrigin.button.checkVisibility() && !fixtureResetOrigin.button.disabled &&
    fixtureResetOrigin.button.innerText.trim()===(${countdownLabel(seconds)}) &&
    (${undoHeader})?.innerText.trim()===(${countdownLabel(seconds)})`;
  const oldMessage = containsMessage("Remember this synthetic discussion");

  // Cancel inside the same catalog card. A matching label elsewhere in the dock is not enough.
  await rememberAndClear();
  await until(hintCountdown(5));
  await until(hintCountdown(4));
  if (await j('!!document.querySelector(".assistant-confirm")') || !await j(oldMessage))
    throw Error("Clear unexpectedly replaced the conversation");
  await click(hintButton);
  await until(`(${sameHint}) && (${hintButton})===fixtureResetOrigin.button &&
    fixtureResetOrigin.button.innerText.trim()===fixtureI18n("assistant.clear") && ${oldMessage}`);

  // A send dismisses the file hint, not the ticket: header Undo keeps both conversations.
  await click(btn("assistantPlaces.document"));
  await until('document.querySelector(".assistant-transcript > .assistant-help-message:last-child .assistant-pipeline-hint-title")?.textContent==="development.yml"');
  await rememberAndClear();
  await until(hintCountdown(5));
  await typeQuestion("First question after reset");
  await click(btn("assistant.send"));
  const newMessage = containsMessage("First question after reset");
  await until(`!(${hint}) && (${undoHeader}) && ${newMessage}`);
  await click(undoHeader);
  await until(`!(${hint}) && (${clearHeader}) && ${oldMessage} && ${newMessage}`);

  // The header trash clears both messages without entering the Undo window.
  await click(clearHeader);
  await until(`!(${undoHeader}) && !(${oldMessage}) && !(${newMessage})`);

  // Expiry in place: the old transcript and Undo retire; the empty file hint and unsent draft stay.
  await typeQuestion("Temporary file history");
  await click(btn("assistant.send"));
  await until(containsMessage("Temporary file history"));
  await click(btn("assistant.close"));
  await click(btn("assistantPlaces.document"));
  await until('document.querySelector(".assistant-transcript > .assistant-help-message:last-child .assistant-pipeline-hint-title")?.textContent==="development.yml"');
  await typeQuestion("Unsent follow-up");
  await rememberAndClear();
  for (const seconds of [5, 4, 3, 2, 1]) await until(hintCountdown(seconds));
  await until(`(${sameHint}) && !(${hintButton}) && !(${undoHeader}) &&
    !document.querySelector(".assistant-message:not(.assistant-help-message)") && document.querySelector(".assistant-dock textarea")?.value==="Unsent follow-up"`);
  // UI time only: an in-memory deterministic reply excludes model, process and network latency.
  const times = await j(`(async () => {
    const frame = () => new Promise(resolve => requestAnimationFrame(resolve));
    async function visible(fn) { for (let i=0;i<90;i++) { await frame(); if (fn()) return; } throw Error("Timed UI fixture not ready"); }
    const click = key => [...document.querySelectorAll(".assistant-dock button")].find(b=>(b.getAttribute("aria-label")||b.innerText)===fixtureI18n(key)&&!b.disabled).click();
    const t=[];
    for(let i=0;i<3;i++){
      click("assistant.close");
      await visible(()=>!document.querySelector(".assistant-dock"));
      const a=performance.now();
      document.querySelector(".assistant-header").click();
      const field=()=>document.querySelector(".assistant-composer textarea, .assistant-dock textarea");
      await visible(()=>field()&&!field().disabled);
      const openMs=performance.now()-a, txt=field();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,"value").set.call(txt,"Synthetic question "+i);
      txt.dispatchEvent(new Event("input",{bubbles:true}));
      await visible(()=>!document.querySelector(".assistant-footer .primary")?.disabled);
      const n=document.querySelectorAll(".assistant-message.assistant").length, b=performance.now();
      click("assistant.send");
      await visible(()=>document.querySelectorAll(".assistant-message.assistant").length>n);
      t.push([Math.round(openMs),Math.round(performance.now()-b)]);
    }
    return t;
  })()`);
  console.log(
    "Isolated renderer latency [open, send] ms",
    win.getContentSize(),
    JSON.stringify(times),
  );
  const ok = await j(
    "(()=>{const r=document.querySelector('.assistant-dock textarea').getBoundingClientRect();return r.left>=0&&r.right<=innerWidth+1&&r.top>=0&&r.bottom<=innerHeight+1})()",
  );
  if (!ok) throw Error("Composer outside viewport");
  for (const mode of ["dashboard", "terminal"]) {
    const native = surfaces.get(wc.id);
    await click(btn("assistant.close"));
    await until('!document.querySelector(".assistant-dock")');
    await click('document.querySelector("[data-mode=' + mode + ']")');
    const bounds = async (test, visible = true) => {
      for (let i = 0; i < 80; i++) {
        const r = native.view.getBounds();
        if (native.kind === mode && native.view.getVisible() === visible && test(r)) return r;
        await sleep(35);
      }
      throw Error(
        "Native view has incorrect bounds: " +
          mode +
          " " +
          JSON.stringify(native.view.getBounds()),
      );
    };
    const wide = await bounds(
      (b) => b.width > win.getContentSize()[0] - 320 && b.height > 40,
    );
    await click('document.querySelector(".assistant-header")');
    await until('Boolean(document.querySelector(".assistant-dock"))');
    const left = await j(
      "document.querySelector('.assistant-dock').getBoundingClientRect().left",
    );
    const shrunk = await bounds(
      (b) => b.x + b.width <= left + 1 && b.width < wide.width,
    );
    if (shrunk.width < 220) throw Error("Native content collapsed");
    await click(btn("assistant.close"));
    await click('document.querySelector("[data-workspace=b]")');
    await click('document.querySelector("[data-error]")');
    await click(btn("assistantErrors.diagnose"));
    await until(
      'Boolean(document.querySelector(".assistant-owner-layer section"))',
    );
    const ownerButtons = await j(
      "Math.min(...[...document.querySelectorAll('.assistant-owner-layer button')].map(e=>e.getBoundingClientRect().left))",
    );
    // A modal hides the terminal surface, while the dashboard resizes around it.
    if (mode === "terminal") await bounds(() => true, false);
    else await bounds((b) => b.x + b.width <= ownerButtons && b.width < wide.width);
    await click(btn("assistant.cancel"));
    await until('document.querySelector("dialog").open');
    await click(
      '[...document.querySelectorAll("button")].find(b=>b.innerText==="Dismiss fixture")',
    );
    if (mode === "terminal") await bounds((b) => b.width === wide.width);
    await click('document.querySelector(".assistant-header")');
    await until('Boolean(document.querySelector(".assistant-dock"))');
  }
}
(async () => {
  try {
    await app.whenReady();
    app.dock?.hide();
    session.defaultSession.webRequest.onBeforeRequest((d, cb) =>
      cb({ cancel: !d.url.startsWith("file:") && !d.url.startsWith("data:") }),
    );
    for (const [w, h, loc] of [
      [920, 700, "ru"],
      [1100, 720, "ru"],
      [1440, 900, "en"],
    ]) {
      const win = new BrowserWindow({
        width: w,
        height: h,
        show: false,
        webPreferences: {
          preload: join(__dirname, "preload.cjs"),
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
        },
      });
      win.webContents.on("console-message", (_event, details) => {
        if (details.level === "error") console.error(details.message);
      });
      const view = new WebContentsView({
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false,
        },
      });
      win.contentView.addChildView(view);
      view.setVisible(false);
      view.setBackgroundColor("#172032");
      await view.webContents.loadURL("data:text/plain,Temporary%20surface");
      surfaces.set(win.webContents.id, { view, kind: "none" });
      await exercise(win, loc);
      writeFileSync(
        join(root, "verified-" + w + "-" + loc + ".png"),
        (await win.webContents.capturePage()).toPNG(),
      );
      const id = win.webContents.id;
      win.destroy();
      surfaces.delete(id);
      if (!view.webContents.isDestroyed()) view.webContents.close();
      console.log(
        w +
          "×" +
          h +
          " " +
          loc +
          ": native dialog/return/owner handoff, redacted context, unsaved selection, topic isolation, in-place clear/countdown/Undo, header reset and native dashboard/terminal bounds passed",
      );
    }
    app.exit(0);
  } catch (e) {
    console.error(e);
    app.exit(1);
  }
})();
