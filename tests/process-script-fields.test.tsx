// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  cleanup,
  render,
  fireEvent,
  screen,
  waitFor,
} from "@testing-library/react";
import { act } from "react";
import { EditorView } from "@codemirror/view";
import { FieldForm } from "../src/renderer/processes/ProcessSchemaForms";
import { setLocale } from "../src/shared/i18n";

beforeEach(() => {
  setLocale("en");
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it.each(["before_script", "after_script"])(
  "edits individual %s commands with syntax colors without flattening their YAML list",
  (key) => {
    const onApply = vi.fn();
    const { container } = render(
      <FieldForm
        scope="base"
        field={key}
        sourceValues={{
          [key]: ['if true; then echo "one"; fi', "echo two"],
        }}
        stageIds={[]}
        onApply={onApply}
      >
        {null}
      </FieldForm>,
    );
    const editors = [...container.querySelectorAll(".yaml-code-editor")].map(
      (host) => host.shadowRoot!,
    );
    expect(editors).toHaveLength(2);
    expect(editors[0].querySelector(".overview-keyword")?.textContent).toBe(
      "if",
    );
    const content = editors[1].querySelector<HTMLElement>(
      `[aria-label="${key} 2"]`,
    )!;
    const view = EditorView.findFromDOM(content)!;
    act(() =>
      view.dispatch({
        changes: { from: 0, to: view.state.doc.length, insert: 'echo "new"\n' },
      }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Apply" }));
    expect(onApply).toHaveBeenCalledWith(key, [
      'if true; then echo "one"; fi',
      'echo "new"\n',
    ]);
  },
);

it("preserves literal source, whitespace and markup-looking text with visible shell tokens", async () => {
  const { ProcessScriptPreview } =
    await import("../src/renderer/processes/ProcessScript");
  const source = '# local test\r\nif true; then echo "<b>{{ name }}</b>"; fi\n';
  const r = render(<ProcessScriptPreview value={source} />);
  expect(r.container.textContent).toBe(source);
  expect(
    r.container.querySelector(".overview-comment")?.textContent?.trim(),
  ).toBe("# local test");
  expect(r.container.querySelector(".overview-keyword")?.textContent).toBe(
    "if",
  );
  expect(r.container.querySelector(".overview-string")?.textContent).toContain(
    "<b>",
  );
  expect(r.container.querySelector("b")).toBeNull();
});

it("uses a Python shebang for both the display and editor, and edits the scalar without reformatting", async () => {
  const { ProcessScriptPreview } =
    await import("../src/renderer/processes/ProcessScript");
  const source = "#!/usr/bin/env -S python3 -u\nfor x in [1]:\n    print(x)\n";
  const onApply = vi.fn();
  const { container } = render(
    <>
      <ProcessScriptPreview value={source} />
      <FieldForm
        scope="base"
        field="script"
        sourceValues={{ script: source }}
        stageIds={[]}
        onApply={onApply}
      >
        {null}
      </FieldForm>
    </>,
  );
  const shadow = container.querySelector(".yaml-code-editor")!.shadowRoot!;
  await waitFor(() => {
    expect(
      container.querySelector(".ps-script-preview .overview-keyword")
        ?.textContent,
    ).toBe("for");
    expect(shadow.querySelector(".overview-keyword")?.textContent).toBe("for");
    expect(
      container.querySelector(".ps-script-preview .overview-punctuation")
        ?.textContent,
    ).toBe("[");
  });
  fireEvent.click(screen.getByRole("button", { name: "Apply" }));
  expect(onApply).toHaveBeenCalledWith("script", source);
});

it("shows an unrecognized interpreter as literal source", async () => {
  const { ProcessScriptPreview } =
    await import("../src/renderer/processes/ProcessScript");
  const source = "#!/bin/constructor\nif literal";
  const r = render(<ProcessScriptPreview value={source} />);
  expect(r.container.textContent).toBe(source);
  expect(r.container.querySelector("span")).toBeNull();
});
