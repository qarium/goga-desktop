// Render real production styles in Chromium, without opening Electron, a project or an account.
// Optional argument: the renderer CSS from an already built app.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { Sparkles } from "lucide-react";
import { build } from "esbuild";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../", import.meta.url));
const compiled = process.argv[2] ? await readFile(process.argv[2], "utf8") : (
  await build({
    absWorkingDir: root, entryPoints: ["src/renderer/index.tsx"], outdir: "out",
    bundle: true, jsx: "automatic", write: false, logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
  })
).outputFiles.find(f => f.path.endsWith(".css")).text;

// These controls have their own input + outer frame. Read the real class list
// so removing the shared shell opt-in in one component actually breaks this test.
async function searchShell(file, className, parent = "") {
  const tsx = await readFile(new URL("../src/renderer/" + file, import.meta.url), "utf8");
  const classes = [...tsx.matchAll(/className="([^"]+)"/g)].map(m => m[1])
    .find(list => list.split(/\s+/).includes(className));
  assert.ok(classes, file + ": search wrapper not found");
  return `<div class="${parent}"><div class="${classes}"><input></div></div>`;
}
// The fixture contains only markup; wrappers correspond to the real controls
// and their component-specific selectors. No alternative test theme is added.
const fields = [
  ["plain", "<input>"],
  ...["text", "search", "email", "password", "url", "tel", "number"]
    .map(type => [type, `<input type="${type}">`]),
  ["connection settings", '<div class="assistant-connection-form"><input type="password"></div>'],
  ["project creation", '<div class="creation-field"><input></div>'],
  ["invalid project name", '<div class="creation-field"><input aria-invalid="true"></div>'],
  ["stage name", '<div class="ps-identity"><label><input></label></div>'],
  ["demo URL", '<div class="demo-page-address"><div class="demo-address-field"><input class="demo-page-url"></div></div>'],
  ["project files search", await searchShell("overview/ProjectOverview.tsx", "ov-search"), ".ov-search"],
  ["paged file search", await searchShell("overview/PagedOverviewFile.tsx", "ov-paged-find"), ".ov-paged-find"],
  ["specifications search", await searchShell("ProjectSpecifications.tsx", "spec-search", "specifications-view"), ".spec-search"],
  ["process picker search", await searchShell("processes/ProcessesWorkspacePicker.tsx", "pw-picker-search"), ".pw-picker-search"],
];
const chatFields = [
  ["chat draft", '<div class="assistant-writing"><div class="assistant-skill-command-input"><textarea></textarea></div></div>'],
  ["question answer", '<div class="assistant-user-question"><div class="assistant-question-custom"><textarea></textarea></div></div>'],
];
const browser = await chromium.launch();
try {
  const page = await browser.newPage({ viewport: { width: 1200, height: 880 } });
  await page.setContent('<!doctype html><html lang="en"><head></head><body><header>Reference</header><main></main></body></html>');
  await page.addStyleTag({ content: compiled });
  const main = page.locator("main");
  const install = html => main.evaluate((e, markup) => { e.innerHTML = markup; }, html);
  const tick = () => page.evaluate(() => new Promise(r => requestAnimationFrame(() => requestAnimationFrame(r))));
  function style(element) {
    return element.evaluate(el => {
      const s = getComputedStyle(el);
      return {
        outline: s.outlineStyle === "none" || s.outlineWidth === "0px" ? null : s.outline,
        border: [s.borderTop, s.borderLeft, s.borderBottom, s.borderRight],
        shadow: s.boxShadow, color: s.color,
        paint: [s.backgroundColor, s.backgroundImage],
      };
    });
  }
  const errors = [];
  // The selected connection can be longer than the whole dock. Its menu and
  // all actions stay reachable without pushing the close button off-screen.
  const longName = "Claude · " + "Internal assistant connection ".repeat(8);
  const connectionIcon = renderToStaticMarkup(createElement(Sparkles, {size: 16, "aria-hidden": true}));
  const headingFixture = await build({
    absWorkingDir: root, bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" }, logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import { createRoot } from "react-dom/client";
      import { AssistantHeader, AssistantProvider } from "./src/renderer/assistant/AssistantContext";
      import { setLocale } from "./src/shared/i18n";
      setLocale("en");
      window.goga = {assistant: {
        listConnections: async () => [["first",${JSON.stringify(longName)}],["next","Codex"],["long-alt","Very wide WWW ".repeat(24)]]
          .map(([id,name]) => ({id,name,agent:"codex",envKeys:[]})),
        open: async (_owner,id) => ({handle:id,generation:0,messages:[]}),
        permissions: async () => [], saveComposer: async () => {},
      }};
      const view = createRoot(document.querySelector("[data-heading-fixture]"));
      view.render(<AssistantProvider owner={null} label="Home" screen="home" settings={()=>{}} navigate={(_a,_b,decline)=>decline()}>
        <AssistantHeader />
      </AssistantProvider>);
      window.unmountHeading = () => { view.unmount(); delete window.goga; };
    ` },
  });
  await install('<div data-heading-fixture></div>');
  await page.addScriptTag({content: headingFixture.outputFiles[0].text});
  await main.locator("button.assistant-header").click();
  const picker = main.getByRole("combobox", {name: "Connection"});
  await picker.getByRole("option", {name:"Codex"}).waitFor({state:"attached"});
  for (const width of [300, 380]) {
    await main.locator(".assistant-dock").evaluate((dock, w) => { dock.style.width = w + "px"; }, width);
    await picker.selectOption("first");
    const fits = await picker.evaluate(select => {
      const header = select.closest("header"), items = [select, ...header.querySelectorAll(":scope > button")];
      return items.every((el, i) => {
        const rect = el.getBoundingClientRect();
        return rect.width > 0 && rect.left >= header.getBoundingClientRect().left &&
          rect.right <= (items[i + 1] || header).getBoundingClientRect()[i + 1 < items.length ? "left" : "right"];
      });
    });
    assert.ok(fits, "long connection name overlaps an action at " + width);
    const longBox = await picker.boundingBox();
    // A base-select's anonymous label can paint outside its own bounding
    // box. Changing only that label may not change ANY pixel to the right
    // of its text area (the arrow, separator and adjacent header buttons).
    const header = main.locator(".assistant-heading"), headBox = await header.boundingBox();
    const rightPadding = await picker.evaluate(el => parseFloat(getComputedStyle(el).paddingRight));
    const stripeX = Math.ceil(longBox.x + longBox.width - rightPadding);
    // Ignore antialiasing of the rounded outline itself: measure through the
    // text line, not the top/bottom corners.
    const clip = {x: stripeX, y: Math.floor(longBox.y) + 4,
      width: Math.floor(headBox.x + headBox.width) - stripeX, height: Math.floor(longBox.height) - 8};
    const stripe = async () => {
      await tick();
      const png = await page.screenshot({clip, scale: "css", animations: "disabled"});
      return page.evaluate(async data => {
        const img = new Image(); img.src = "data:image/png;base64," + data;
        await img.decode();
        const canvas = document.createElement("canvas");
        canvas.width = img.width; canvas.height = img.height;
        const ctx = canvas.getContext("2d"); ctx.drawImage(img, 0, 0);
        return Array.from(ctx.getImageData(0, 0, img.width, img.height).data);
      }, png.toString("base64"));
    };
    await page.mouse.move(0, 0);
    const previous = await stripe();
    await picker.selectOption("long-alt");
    assert.equal((await picker.boundingBox()).width, longBox.width, "both long names should hit the width limit");
    const alternate = await stripe();
    assert.ok(previous.every((c, i) => Math.abs(c - alternate[i]) < 12),
      "connection name paints over the arrow or adjacent actions at " + width + "px");
    await picker.selectOption("first");
    await picker.click({position: {x: 38, y: longBox.height / 2}});
    const choice = main.getByRole("option", {name: "Codex"});
    await choice.click();
    assert.equal(await picker.inputValue(), "next", "the label should open the connection menu");
    const shortBox = await picker.boundingBox();
    await picker.click({position: {x: shortBox.width - 14, y: shortBox.height / 2}});
    await choice.waitFor({state: "visible"});
    await page.keyboard.press("Escape");
    assert.equal(await picker.inputValue(), "next", "dismissal from the arrow area changed connection");
    await picker.focus();
    await page.keyboard.press("Tab");
    assert.ok(await header.locator(":scope > button").first().evaluate(button => document.activeElement === button),
      "the arrow area inserted a second tab stop before the header actions");
    await picker.press("Space");
    await choice.waitFor({state: "visible"});
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    assert.equal(await picker.inputValue(), "first", "keyboard selection did not change the connection");
    await picker.selectOption("next");
    await picker.evaluate(select => select.blur());
    await page.mouse.move(0, 0);
    await tick();
    // With base-select, the native anonymous label can be top-aligned inside
    // a perfectly centered element. Bounding boxes alone miss this regression.
    const png = await picker.screenshot({scale: "css"});
    const { offsets, outlined, divider, arrows } = await picker.evaluate(async (select, data) => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const {data: pixels} = ctx.getImageData(0, 0, canvas.width, canvas.height);
      const colors = (x, y) => pixels.subarray((y * canvas.width + x) * 4, (y * canvas.width + x) * 4 + 3);
      const background = colors(Math.floor(canvas.width / 2), 2);
      function inkCenter(start, end) {
        let top = Infinity, bottom = -1;
        for (let y = 2; y < canvas.height - 2; y++) for (let x = start; x < end; x++) {
          if (colors(x, y).some((value, i) => Math.abs(value - background[i]) > 64)) {
            top = Math.min(top, y); bottom = Math.max(bottom, y);
          }
        }
        return bottom === -1 ? null : (top + bottom + 1) / 2;
      }
      const css = getComputedStyle(select), rect = select.getBoundingClientRect();
      const left = Math.round(parseFloat(css.paddingLeft)), right = canvas.width - Math.round(parseFloat(css.paddingRight));
      const action = select.closest("header").querySelector(":scope > button").getBoundingClientRect();
      const axis = action.y + action.height / 2 - rect.y;
      const offsets = [inkCenter(2, left), inkCenter(left, right), inkCenter(right, canvas.width - 2)]
        .map(center => center === null ? null : center - axis);
      // Sample the resting frame and divider as painted (not just whether
      // a selector declares a border). Exclude the rounded corners and text.
      const w = canvas.width, h = canvas.height;
      const distinct = (a, b) => a.some((v, i) => Math.abs(v - b[i]) >= 8);
      const cx = Math.floor(w / 2), cy = Math.floor(h / 2);
      const outlined = [
        [[cx, 0], [cx, 3]], [[cx, h - 1], [cx, h - 4]],
        [[0, cy], [3, cy]], [[w - 1, cy], [w - 4, cy]],
      ].every(([[x, y], [ix, iy]]) => distinct(colors(x, y), colors(ix, iy)));
      let divider = -1;
      for (let x = Math.max(right - 3, cx); x < w - 14; x++) {
        let stroke = 0;
        for (let y = 3; y < h - 3; y++)
          if (distinct(colors(x,y), colors(x-2,y)) && distinct(colors(x,y), colors(x+2,y))) stroke++;
        if (stroke >= h / 2) { divider = x; break; }
      }
      // One chevron gives one continuous span of ink, not a second native
      // arrow alongside it. Ignore the frame and the separator itself.
      let arrows = 0, lastInk = false;
      for (let x = Math.max(right, divider + 2); x < w - 3; x++) {
        const ink = inkCenter(x, x + 1) !== null;
        if (ink && !lastInk) arrows++;
        lastInk = ink;
      }
      return { offsets, outlined, divider, arrows };
    }, png.toString("base64"));
    assert.ok(outlined, "connection picker has no visible idle frame at " + width + "px");
    assert.ok(divider > 0, "the arrow area is not visually separated from the connection name at " + width + "px");
    assert.equal(arrows, 1, "the connection picker should show exactly one arrow at " + width + "px");
    for (const [i, mark] of ["sparkle", "Codex", "chevron"].entries())
      assert.ok(offsets[i] !== null && Math.abs(offsets[i]) <= 1.5,
        mark + " is missing or off the header row by " + offsets[i] + " CSS px at " + width + "px");
  }
  await page.evaluate(() => window.unmountHeading());
  // Transcript padding scrolls away. General chat's label must clear the
  // nearest *visible text*, even when history opens scrolled to the latest reply.
  for (const general of [true, false]) for (const count of [1, 60]) {
    const context = general ? '<div class="assistant-general-context"><svg width="13" height="13" aria-hidden="true"></svg>General chat</div>' : "";
    const messages = '<article class="assistant-message"><header class="assistant-message-heading"><small>Assistant</small></header><p>Synthetic reply</p></article>'.repeat(count);
    await install(`<aside class="assistant-dock" style="width:325px;height:370px"><header class="assistant-heading"><div class="assistant-heading-picker">${connectionIcon}<select><option>Claude</option></select></div></header>${context}<section class="assistant-transcript">${messages}</section><div class="assistant-compose-shell"><div class="assistant-writing"><textarea rows="2"></textarea></div></div></aside>`);
    for (const atEnd of [false, true]) {
      const m = await main.locator(".assistant-transcript").evaluate((pane, follow) => {
        pane.scrollTop = follow ? pane.scrollHeight : 0;
        const rect = pane.getBoundingClientRect();
        const textBounds = node => {
          const range = document.createRange(); range.selectNodeContents(node);
          return range.getBoundingClientRect();
        };
        const context = pane.parentElement.querySelector(".assistant-general-context");
        const labelBottom = context && Math.max(textBounds(context.lastChild).bottom, context.querySelector("svg").getBoundingClientRect().bottom);
        const lines = [...pane.querySelectorAll("small,p")].map(el => textBounds(el.firstChild));
        const visible = lines.filter(r => r.bottom > rect.top && r.top < rect.bottom);
        return {
          gap: context && Math.max(rect.top, visible[0].top) - labelBottom,
          headerEnd: pane.parentElement.querySelector("header").getBoundingClientRect().bottom,
          paneTop: rect.top, paneEnd: rect.bottom,
          firstLine: lines[0].top, lastLine: lines.at(-1).bottom, scrollTop: pane.scrollTop,
        };
      }, atEnd);
      if (general) assert.ok(m.gap >= 6, "general label almost touches history: " + m.gap + "px");
      else assert.equal(m.paneTop, m.headerEnd, "project or topic chat reserves an empty context row");
      if (!atEnd) assert.ok(m.firstLine >= m.paneTop, "first history row clipped at the start");
      if (atEnd) assert.ok(m.lastLine <= m.paneEnd, "latest reply clipped at the end");
      if (atEnd && count > 1) assert.ok(m.scrollTop > 0, "fixture did not exercise scrolled history");
    }
  }
  for (const [label, markup] of chatFields) {
    await install(markup);
    const field = main.locator("textarea"), idle = await style(field);
    for (const method of ["keyboard", "pointer"]) {
      if (method === "keyboard") await page.keyboard.press("Tab"); else await field.click();
      assert.ok(await field.evaluate(e => e === document.activeElement), label + " cannot be focused");
      assert.deepEqual(await style(field), idle, label + " should keep its background and border");
      await page.keyboard.type("a");
      await field.evaluate(e => e.blur());
    }
    assert.equal(await field.inputValue(), "aa", label + " should remain editable");
  }
  for (const [label, markup, wrapper] of fields) {
    try {
      await install(markup);
      const field = main.locator("input, textarea");
      const surface = wrapper ? main.locator(wrapper) : field;
      // Rest the pointer outside the field: a hover-only decoration is not focus feedback.
      await page.mouse.move(0, 0);
      const rest = await style(surface);
      for (const method of ["keyboard", "pointer"]) {
        if (method === "pointer") await field.hover();
        const idle = await style(surface), inputIdle = await style(field);
        if (method === "keyboard") await page.keyboard.press("Tab"); else await field.click();
        await tick();
        assert.equal(await field.evaluate(e => e === document.activeElement), true, label + " is not focused");
        const focused = await style(surface), inner = await style(field);
        assert.equal(inner.outline, null, label + " field outline");
        assert.equal(focused.outline, null, label + " surface outline");
        assert.deepEqual(focused.border, idle.border, label + " surface border");
        assert.deepEqual(inner.border, inputIdle.border, label + " input border");
        assert.equal(focused.shadow, idle.shadow, label + " surface shadow");
        assert.equal(inner.shadow, inputIdle.shadow, label + " input shadow");
        assert.notDeepEqual(focused.paint, idle.paint, label + " needs visible background feedback");
        if (wrapper) assert.deepEqual(inner.paint, inputIdle.paint, label + " should tint the control only once");
        await field.evaluate(e => e.blur());
        await page.mouse.move(0, 0);
        await tick();
        assert.deepEqual(await style(surface), rest, label + " should restore the idle style");
      }
    } catch (e) { errors.push(label + ": " + e.message); }
  }
  await install('<pre class="ov-paged-source" data-editor-surface tabindex="0">large file</pre>');
  const paged = main.locator("pre"), pagedIdle = await style(paged);
  await page.keyboard.press("Tab");
  assert.ok(await paged.evaluate(e => e === document.activeElement));
  assert.deepEqual(await style(paged), pagedIdle, "the large-file editor should not acquire a focus frame");
  // Editing document content must not make the whole writing surface flash.
  for (const wrap of ["ps-dialog", "assistant-merge-draft", ""]) {
    await install(`<div class="${wrap}"><textarea data-editor-surface></textarea></div>`);
    const editor = main.locator("textarea"), idle = await style(editor);
    assert.ok(idle.border.every(side => side.startsWith("0px")), "editor has a decorative border");
    await page.keyboard.press("Tab");
    assert.ok(await editor.evaluate(e => e === document.activeElement));
    assert.deepEqual(await style(editor), idle, "editor should not change on keyboard focus");
    await editor.evaluate(e => e.blur());
    await editor.click();
    assert.deepEqual(await style(editor), idle, "editor should not change on pointer focus");
    await page.keyboard.type("test");
    assert.equal(await editor.inputValue(), "test");
  }
  for (const markup of ["<button>Save</button>", '<input type="checkbox">', "<select><option>Current</option></select>"]) {
    await install(markup);
    const control = main.locator("button, input, select");
    await page.keyboard.press("Tab");
    assert.ok((await style(control)).outline, markup + " lost its keyboard outline");
  }
  await install('<div class="creation-field"><input><input aria-invalid="true"></div>');
  assert.notDeepEqual((await style(main.locator("input").first())).border,
    (await style(main.locator("input").last())).border, "must still distinguish invalid input");
  await install("<input disabled>");
  const disabled = main.locator("input"), idle = await style(disabled);
  await disabled.evaluate(e => e.focus());
  assert.equal(await disabled.evaluate(e => e === document.activeElement), false);
  assert.deepEqual(await style(disabled), idle);
  // A computed gradient could still be transparent or as bright as the old
  // teal ring. Measure actual pixels away from the text, border and caret.
  await install("<input>");
  const plain = main.locator("input");
  const box = await plain.boundingBox();
  const clip = { x: Math.floor(box.x + box.width * .75), y: Math.floor(box.y + box.height / 2), width: 1, height: 1 };
  async function sample() {
    const png = await page.screenshot({ clip });
    return page.evaluate(async data => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const context = document.createElement("canvas").getContext("2d");
      context.drawImage(image, 0, 0);
      return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
    }, png.toString("base64"));
  }
  const before = await sample();
  await page.keyboard.press("Tab");
  const after = await sample();
  const delta = Math.max(...before.map((c, i) => Math.abs(c - after[i])));
  assert.ok(delta >= 6 && delta <= 9, `expected a subtle background, rgb ${before} -> ${after}`);
  // Settings contain both native selects and the shared searchable picker.
  // Mount the latter so arrows, return focus and the option list use its real handlers.
  const pickerFixture = await build({
    absWorkingDir: root, bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" }, logLevel: "silent",
    define: { "process.env.NODE_ENV": '"production"' },
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import { useState } from "react";
      import { flushSync } from "react-dom";
      import { createRoot } from "react-dom/client";
      import { SearchablePicker } from "./src/renderer/SearchablePicker";
      import { InterfaceLanguageSettings } from "./src/renderer/InterfaceLanguageSettings";
      import { SettingsSelect } from "./src/renderer/SettingsSelect";
      import { AssistantSettings } from "./src/renderer/assistant/AssistantSettings";
      import { setLocale } from "./src/shared/i18n";
      let root;
      function Picker({ disabled, className }) {
        const [value, setValue] = useState("One");
        return <SearchablePicker entries={["One", "Two"]} value={value} onChange={setValue}
          label="Choice" placeholder="" emptyLabel="" searchLabel="Search" searchPlaceholder=""
          listLabel="Choices" disabled={disabled} className={className} />;
      }
      window.renderPicker = (disabled, className) => {
        root = createRoot(document.querySelector("[data-picker]"));
        flushSync(() => root.render(<Picker disabled={disabled} className={className} />));
      };
      window.unmountPicker = () => root?.unmount();
      window.renderSettingsSelect = disabled => {
        root = createRoot(document.querySelector("[data-picker]"));
        flushSync(() => root.render(<label>Choice<SettingsSelect disabled={disabled}>
          <option>One</option><option>Two</option>
        </SettingsSelect></label>));
      };
      window.renderConnections = () => {
        setLocale("en");
        const label = "long-account-".repeat(6) + "@example.invalid";
        const model = { id: "fixture", name: "LongModelName".repeat(7) };
        window.goga = { assistant: {
          listConnections: async () => [],
          listChatGPTAccounts: async () => [{id:"test", label, linked:true}, {id:"old", label:"Offline", linked:false}],
          signInChatGPTAccount: async () => {},
          listChatGPTModels: async () => [{...model, reasoningEfforts:["high"]}],
          listClaudeNativeAccounts: async () => [{id:"test", email:label, state:"connected"}],
          listClaudeNativeModels: async () => [{...model, efforts:["high"]}],
        } };
        root = createRoot(document.querySelector("[data-picker]"));
        flushSync(() => root.render(<AssistantSettings />));
      };
      window.renderLanguage = () => {
        setLocale("en");
        window.savedLanguages = [];
        window.goga = {setInterfaceLanguage: async tag => {window.savedLanguages.push(tag); return tag;}};
        root = createRoot(document.querySelector("[data-picker]"));
        flushSync(() => root.render(<InterfaceLanguageSettings />));
      };
    ` },
  });
  await page.addScriptTag({ content: pickerFixture.outputFiles[0].text });
  async function checkMenu(control, name) {
    assert.equal(await control.evaluate(e => getComputedStyle(e).appearance), "base-select",
      name + " opens a Desktop picker rather than the macOS option menu");
    await control.click();
    await control.locator("option").first().waitFor({state:"visible"});
    const themed = await control.evaluate(e => {
      const popup = getComputedStyle(e, "::picker(select)");
      const reference = getComputedStyle(document.querySelector(".searchable-menu"));
      return getComputedStyle(e, "::picker-icon").display === "none" &&
        ["backgroundColor", "color", "borderTopColor", "borderRadius", "boxShadow"]
          .every(key => popup[key] === reference[key]);
    });
    assert.ok(themed, name + " shares the Desktop menu surface and uses just one arrow");
    assert.ok(await control.evaluate(e => Array.from(e.options).every(o => o.scrollWidth <= o.clientWidth)),
      name + " should wrap long menu options");
  }
  for (const width of [1000, 280]) {
    await install(`<section class="settings-panel" style="width:${width}px; padding:0"><div data-picker></div><div class="searchable-menu" hidden></div></section>`);
    await page.evaluate(() => window.renderLanguage());
    const picker = main.getByRole("combobox", { name: "Language" });
    assert.ok((await picker.boundingBox()).width <= Math.min(width, 380));
    await checkMenu(picker, "Language");
    await main.getByRole("option", { name: "Русский" }).click();
    const translated = main.getByRole("combobox", {name:"Язык"});
    await translated.waitFor();
    await translated.press("Space");
    await main.getByRole("option", {name:"English"}).waitFor({state:"visible"});
    await page.keyboard.press("Home");
    await page.keyboard.press("Escape");
    assert.equal(await translated.inputValue(), "ru", "Escape does not save a highlighted option");
    await translated.press("Space");
    await page.keyboard.press("Home");
    await page.keyboard.press("Enter");
    await picker.waitFor();
    assert.deepEqual(await page.evaluate(() => window.savedLanguages), ["ru", "en"]);
    await page.evaluate(() => window.unmountPicker());
  }
  // Exercise all nine selects in the actual connection editor, including dynamic account options.
  for (const width of [720, 280]) {
    await install(`<section class="settings-panel structured-settings" style="width:${width}px;padding:0"><div data-picker></div><div class="searchable-menu" hidden></div></section>`);
    await page.evaluate(() => window.renderConnections());
    await main.getByRole("button", {name:"Add connection"}).click();
    const field = name => main.getByRole("combobox", {name, exact:true});
    const agent = field("Agent"), mode = field("Connection mode");
    for (const account of ["ChatGPT account", "Claude Code account"]) {
      if (account === "Claude Code account") {
        await agent.selectOption("claude");
        await mode.selectOption("claude-account");
      }
      await field("Model").selectOption("fixture");
      for (const name of [account, "Model", "Reasoning effort"]) {
        const control = field(name);
        await checkMenu(control, name);
        await page.keyboard.press("Escape");
        assert.ok(await control.evaluate(e => e.scrollWidth <= e.clientWidth), name + " overflows its field");
      }
    }
    await checkMenu(agent, "Agent");
    await page.keyboard.press("Escape");
    await checkMenu(mode, "Connection mode");
    await mode.locator('option[value="claude-custom"]').click();
    const method = field("Authentication method");
    await checkMenu(method, "Authentication method");
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    assert.equal(await method.inputValue(), "bearer");
    await page.evaluate(() => { window.unmountPicker(); delete window.goga; });
  }
  const app = "settings-panel structured-settings", project = "project-settings-panel";
  const selectors = [
    ["language", app, "interface-language-settings"],
    ["connection", app, "assistant-connection-form"],
    ["profile", project, "project-settings-section"],
    ["tool", project, "tool-controls"],
    ["browser", app, "demo-engine-edit", true],
    ["year", project, "history-controls", "history-year-picker"],
  ];
  async function settingsSelector([name, panel, context, picker], disabled = false) {
    await page.evaluate(() => window.unmountPicker());
    const styled = name === "connection" || name === "language";
    const control = picker || styled ? '<div data-picker></div>' :
      `<label>Choice<select ${disabled ? "disabled" : ""}><option>One</option><option>Two</option></select></label>`;
    await install(`<section class="${panel}"><div class="${context}">${control}</div>
      <p class="error" role="alert">Could not save</p></section>`);
    if (picker) await page.evaluate(args => window.renderPicker(...args), [disabled, picker === true ? "" : picker]);
    if (styled) await page.evaluate(disabled => window.renderSettingsSelect(disabled), disabled);
    return main.getByRole("combobox");
  }
  async function selectorPaint(control) {
    // Check the rendered fill AND the arrow: a computed image URL can still
    // be covered, repeated, or positioned outside the control.
    const png = await control.screenshot({ animations: "disabled" });
    return page.evaluate(async data => {
      const image = new Image();
      image.src = "data:image/png;base64," + data;
      await image.decode();
      const canvas = document.createElement("canvas");
      canvas.width = image.width; canvas.height = image.height;
      const ctx = canvas.getContext("2d");
      ctx.drawImage(image, 0, 0);
      const mid = Math.floor(image.height / 2);
      const fill = [...ctx.getImageData(Math.floor(image.width * .6), mid, 1, 1).data].slice(0, 3);
      const strip = ctx.getImageData(image.width - 30, mid - 7, 25, 15).data;
      const arrow = strip.some((v, i) => i % 4 === 0 && v > fill[0] + 35);
      return { fill, arrow };
    }, png.toString("base64"));
  }
  for (const fixture of selectors) {
    const [label, , , picker] = fixture;
    for (const method of ["keyboard", "pointer"]) {
      const control = await settingsSelector(fixture), alert = main.getByRole("alert");
      await page.mouse.move(0, 0);
      if (method === "pointer") await control.hover();
      const rest = await selectorPaint(control), idle = await style(control);
      const invalid = await style(alert);
      assert.ok(rest.arrow, label + " missing idle arrow");
      let mouseDown = false;
      if (method === "keyboard") await page.keyboard.press("Tab");
      else {
        await page.mouse.down();
        mouseDown = true;
        // A base-select moves focus to its selected option on pointerdown.
        // Check its closed trigger after native dismissal restores focus.
        if (await control.evaluate(e => getComputedStyle(e).appearance === "base-select" && e.matches(":open"))) {
          await page.mouse.up();
          mouseDown = false;
          await page.keyboard.press("Escape");
        }
      }
      try {
        assert.ok(await control.evaluate(e => e === document.activeElement), label + " not focused by " + method);
        const focused = await style(control), active = await selectorPaint(control);
        assert.equal(focused.outline, null, label + " " + method + " outline");
        assert.deepEqual(focused.border, idle.border, label + " focus changed border");
        assert.equal(focused.shadow, idle.shadow, label + " focus added a shadow");
        assert.ok(active.arrow, label + " lost its arrow");
        // Blend the foreground (#e4ebf6) over the current (including hover)
        // background. Allow one channel step for browser color quantization.
        const expected = rest.fill.map((v, i) => Math.round(v * .965 + [228, 235, 246][i] * .035));
        assert.ok(active.fill.every((v, i) => Math.abs(v - expected[i]) <= 1),
          `${label} ${method} expected 3.5% tint: ${rest.fill} -> ${expected}, saw ${active.fill}`);
        assert.ok(await alert.isVisible(), label + " hid the validation message");
        assert.deepEqual(await style(alert), invalid, label + " repainted the validation message");
      } finally {
        if (mouseDown) await page.mouse.up();
      }
      if (method === "keyboard") {
        await page.keyboard.press("ArrowDown");
        if (picker) {
          await main.getByRole("searchbox").waitFor();
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("Enter");
        } else if (await control.evaluate(e => getComputedStyle(e).appearance === "base-select")) {
          if (!await control.evaluate(e => e.matches(":open"))) await control.press("Space");
          await page.keyboard.press("End");
          await page.keyboard.press("Enter");
        } else if (await control.evaluate(e => e.matches(":open"))) {
          // macOS delegates arrows to a system popup outside the page. Verify
          // that ArrowDown opened it, then select by native keyboard typeahead.
          await page.keyboard.press("t");
        }
        assert.equal(await control.evaluate(e => e.value), "Two", label + " cannot select with the keyboard");
      } else await page.keyboard.press("Escape");
      await control.evaluate(e => e.blur());
      assert.deepEqual((await selectorPaint(control)).fill, rest.fill, label + " retained its focus tint");
    }
    const disabled = await settingsSelector(fixture, true), idle = await style(disabled);
    await disabled.hover(); await page.mouse.down(); await page.mouse.up();
    await disabled.evaluate(e => e.focus());
    await page.keyboard.press("Tab");
    assert.ok(!(await disabled.evaluate(e => e === document.activeElement)), label + " disabled control took focus");
    assert.deepEqual(await style(disabled), idle, label + " disabled control was highlighted");
  }
  // Buttons, checkboxes, and items inside a settings picker are NOT selector triggers.
  for (const markup of ['<button>Save</button>', '<input type="checkbox">',
    '<div class="searchable-menu"><div role="listbox"><button role="option">One</button></div></div>']) {
    await install(`<section class="${app}">${markup}</section>`);
    await page.keyboard.press("Tab");
    assert.ok((await style(main.locator("button, input"))).outline, markup + " lost its settings outline");
  }
  // System high-contrast palettes may suppress gradients entirely; a keyboard
  // user should still get a real focus indicator in this mode.
  await page.emulateMedia({ forcedColors: "active" });
  await install("<textarea></textarea>");
  await page.keyboard.press("Tab");
  assert.ok((await style(main.locator("textarea"))).outline, "system high-contrast focus disappeared");
  for (const [label, markup] of chatFields) {
    await install(markup);
    await page.keyboard.press("Tab");
    assert.ok((await style(main.locator("textarea"))).outline, label + " lost its high-contrast focus");
  }
  for (const fixture of selectors) {
    const control = await settingsSelector(fixture);
    await page.keyboard.press("Tab");
    assert.ok((await style(control)).outline, fixture[0] + " lost its high-contrast focus");
  }
  assert.deepEqual(errors, [], "Text field focus regressions");
  console.log(`Verified ${fields.length} text fields and ${selectors.length} settings selectors with mouse and Tab, composite backgrounds, validation, disabled and non-text controls, and system high contrast. Field pixels: rgb(${before}) -> rgb(${after}).`);
} finally {
  await browser.close();
}
