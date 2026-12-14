// Render real production styles in Chromium, without opening Electron, a project or an account.
// Optional argument: the renderer CSS from an already built app.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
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
  ["chat draft", '<div class="assistant-writing"><textarea></textarea></div>'],
  ["question answer", '<div class="assistant-user-question"><textarea></textarea></div>'],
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
    absWorkingDir: root, bundle: true, write: false, jsx: "automatic", loader: { ".css": "empty" },
    define: { "process.env.NODE_ENV": '"production"' },
    stdin: { resolveDir: root, loader: "tsx", contents: `
      import { useState } from "react";
      import { flushSync } from "react-dom";
      import { createRoot } from "react-dom/client";
      import { SearchablePicker } from "./src/renderer/SearchablePicker";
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
    ` },
  });
  await page.addScriptTag({ content: pickerFixture.outputFiles[0].text });
  const app = "settings-panel structured-settings", project = "project-settings-panel";
  const selectors = [
    ["language", app, "interface-language-settings"],
    ["connection", app, "assistant-connection-form"],
    ["profile", project, "project-settings-section"],
    ["tool", project, "tool-controls"],
    ["browser", app, "demo-engine-edit", true],
    ["year", project, "history-controls", "history-year-picker"],
  ];
  async function settingsSelector([, panel, context, picker], disabled = false) {
    await page.evaluate(() => window.unmountPicker());
    const control = picker ? '<div data-picker></div>' :
      `<label>Choice<select ${disabled ? "disabled" : ""}><option>One</option><option>Two</option></select></label>`;
    await install(`<section class="${panel}"><div class="${context}">${control}</div>
      <p class="error" role="alert">Could not save</p></section>`);
    if (picker) await page.evaluate(args => window.renderPicker(...args), [disabled, picker === true ? "" : picker]);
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
      if (method === "keyboard") await page.keyboard.press("Tab");
      else await page.mouse.down(); // Inspect pointer focus before mouseup opens the picker.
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
        if (method === "pointer") await page.mouse.up();
      }
      if (method === "keyboard") {
        await page.keyboard.press("ArrowDown");
        if (picker) {
          await main.getByRole("searchbox").waitFor();
          await page.keyboard.press("ArrowDown");
          await page.keyboard.press("ArrowDown");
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
