// Exercise the real toolbar at different available pane widths, independently
// of window size and the widths of adjacent sidebars. Restore the pane for the caller.
import assert from "node:assert/strict";

const button = (root, name) => root.getByRole("button", { name, exact: true });

// Check the rendered control, not just its accessible label: that same label
// also matches a text button.
async function assertIconOnly(control) {
  assert.equal(
    (await control.innerText()).trim(),
    "",
    "No visible button caption",
  );
  assert.equal(
    await control.locator("svg:visible").count(),
    1,
    "One visible icon",
  );
}

export async function checkFileSave(pane, path) {
  const save = button(pane, "Save " + path);
  await assertIconOnly(save);
  assert.ok(await save.isDisabled(), "A clean file has nothing to save");
  assert.ok(
    await save.evaluate((el) => {
      const buttons = [
        ...el.closest("header").querySelectorAll("button"),
      ].filter((control) => control.getClientRects().length);
      const right = el.getBoundingClientRect().right;
      return (
        buttons[0] === el &&
        buttons
          .slice(1)
          .every((control) => control.getBoundingClientRect().left >= right - 1)
      );
    }),
    "Save is the first action on the left in this file header",
  );
  return save;
}

// Focus a real CodeMirror editing surface. The host border is in the page;
// the editor frame is inside its shadow root. Neither should change on click.
export async function checkProcessesYamlFocus(page, pane) {
  const source = pane.locator(".pw-source").first();
  const editor = source.locator(".yaml-code-editor");
  const editorFrame = () => editor.evaluate(host => {
    const cm = host.shadowRoot.querySelector(".cm-editor");
    const outer = getComputedStyle(host), inner = getComputedStyle(cm);
    return {
      border: outer.borderTopColor, shadow: outer.boxShadow,
      hostOutline: outer.outlineStyle, editorOutline: inner.outlineStyle,
    };
  });
  const idleFrame = await editorFrame();
  const content = editor.locator(".cm-content");
  await content.click();
  assert.ok(await content.evaluate(el => el === el.getRootNode().activeElement),
    "The caret is in the real YAML editor");
  assert.deepEqual(await editorFrame(), idleFrame,
    "Editing YAML should not add a focus frame around the editor or its host");

  // Tab/Shift+Tab in CodeMirror indent the document. Test normal keyboard
  // navigation on the header itself, without editing the file.
  await source.locator("header button:enabled:visible").first().focus();
  await page.keyboard.press("Tab");
  assert.ok(await source.locator("header").evaluate(el => {
    const focused = el.querySelector("button:focus-visible");
    if (!focused) return false;
    const style = getComputedStyle(focused);
    return style.outlineStyle !== "none" && parseFloat(style.outlineWidth) > 0;
  }), "Header actions retain visible keyboard focus");
}

export async function checkProcessesToolbar(page) {
  const pane = page.locator(".pw-workspace:visible"),
    toolbar = pane.locator(".pw-toolbar"),
    pickers = ["Pipeline", "Workflow", "Profile"].map((name) =>
      toolbar.getByRole("combobox", { name, exact: true }),
    ),
    modes = toolbar.getByRole("group", { name: "Process view", exact: true }),
    schema = button(modes, "Schema"),
    yaml = button(modes, "YAML"),
    assistant = button(toolbar, "Processes assistant"),
    refresh = button(toolbar, "Refresh"),
    expand = button(toolbar, "Expand all"),
    save = button(toolbar, "Save"),
    original = await pane.evaluate((el) => el.style.width);
  const setWidth = (w) =>
    pane.evaluate((el, value) => {
      el.style.width = value;
    }, w);
  try {
    await setWidth("1120px");
    const panel = await toolbar.boundingBox(),
      [p, w, r, view] = await Promise.all(
        [...pickers, modes].map((el) => el.boundingBox()),
      );
    assert.ok(
      Math.abs(p.x - panel.x) <= 24,
      "Pipeline starts at the left edge",
    );
    for (const [first, next] of [
      [p, w],
      [w, r],
    ]) {
      const gap = next.x - (first.x + first.width);
      assert.ok(
        Math.abs(first.y - next.y) < 2 && gap >= 0 && gap <= 16,
        `Adjacent pickers must share a row and stay together; gap was ${gap}px`,
      );
    }
    const actions = await toolbar.locator(".pw-toolbar-actions").boundingBox();
    assert.ok(
      panel.x + panel.width - actions.x - actions.width <= 24 &&
        view.x >= r.x + r.width,
      "The toolbar actions stay together on the right",
    );
    const sameRow = (first, second) =>
      Math.abs(first.y + first.height / 2 - second.y - second.height / 2) <= 2;
    const assistantPosition = async () => {
      assert.equal(await button(pane, "Processes assistant").count(), 1);
      const a = await assistant.boundingBox(),
        reload = await refresh.boundingBox();
      assert.ok(
        a && reload && sameRow(a, reload) && reload.x >= a.x + a.width - 1,
        "Refresh is to the right of the section assistant on the same row",
      );
      return a;
    };
    assert.equal(await expand.count(), 0, "Expand all is only offered in YAML");
    await assertIconOnly(save);
    const before = await assistantPosition();
    const origin = await toolbar.boundingBox();
    const originalAssistant = await assistant.elementHandle();
    try {
      await yaml.click();
      await checkProcessesYamlFocus(page, pane);
      const after = await assistantPosition();
      const nextOrigin = await toolbar.boundingBox();
      assert.ok(
        await assistant.evaluate((el, old) => el === old, originalAssistant),
        "Switching views keeps the same section assistant button",
      );
      assert.ok(
        Math.abs(after.x - nextOrigin.x - (before.x - origin.x)) <= 1 &&
          Math.abs(after.y - nextOrigin.y - (before.y - origin.y)) <= 1,
        "The section assistant stays in place when switching views: " +
          JSON.stringify({ before, origin, after, nextOrigin }),
      );
      const toggle = await expand.boundingBox();
      assert.ok(
        toggle &&
          sameRow(after, toggle) &&
          Math.min(
            Math.abs(toggle.x - after.x - after.width),
            Math.abs(after.x - toggle.x - toggle.width),
          ) <= 16,
        "Expand all is next to the assistant",
      );
      await expand.click();
      const restore = button(toolbar, "Restore");
      assert.equal(await restore.getAttribute("aria-expanded"), "true");
      assert.ok(
        await assistant.isVisible(),
        "Expanded YAML retains the section assistant",
      );
      await restore.click();
      assert.equal(await expand.getAttribute("aria-expanded"), "false");
      await schema.click();
    } finally {
      await originalAssistant.dispose();
    }

    for (const width of [610, 360]) {
      await setWidth(width + "px");
      const bounds = await toolbar.boundingBox(),
        inside = (box) =>
          box.x >= bounds.x - 1 &&
          box.x + box.width <= bounds.x + bounds.width + 1;
      const controls = await Promise.all(
        [...pickers, modes, save, assistant, refresh].map((el) =>
          el.boundingBox(),
        ),
      );
      assert.ok(
        controls.every(inside),
        "All controls fit without horizontal scrolling",
      );
      if (width === 360)
        assert.ok(
          controls[pickers.length].y >= controls[0].y + controls[0].height,
          "Controls wrap",
        );
      await pickers[0].focus();
      for (const picker of pickers) {
        assert.ok(
          await picker.evaluate((el) => el === document.activeElement),
          "Tab preserves source order",
        );
        await page.keyboard.press("ArrowDown");
        const list = toolbar.getByRole("listbox");
        await list.waitFor();
        const menu = await toolbar.locator(".pw-picker-menu").boundingBox(),
          trigger = await picker.boundingBox();
        assert.ok(inside(menu), "The open list stays inside the pane");
        const menuGap = menu.y - trigger.y - trigger.height;
        assert.ok(
          menuGap >= 0 && menuGap <= 10,
          "The list opens below its own trigger",
        );
        await page.keyboard.press("Escape");
        await page.keyboard.press("Tab");
      }
      assert.ok(
        await schema.evaluate((el) => el === document.activeElement),
        "View mode follows Profile",
      );
      await page.keyboard.press("Tab");
      await page.keyboard.press("Enter");
      assert.equal(await yaml.getAttribute("aria-pressed"), "true");
      await schema.click();
      assert.equal(await schema.getAttribute("aria-pressed"), "true");
    }
  } finally {
    await setWidth(original);
  }
}
