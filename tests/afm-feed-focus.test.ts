// @vitest-environment jsdom
import { afterEach, expect, it, vi } from "vitest";
import { initializeAFMFeedFocus } from "../src/main/afm-feed-focus";

const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const disposers: (() => void)[] = [];
afterEach(() => {
  for (const stop of disposers.splice(0)) stop();
  vi.restoreAllMocks();
  document.body.replaceChildren();
});

function mount() {
  const header = document.createElement("div");
  header.className = "workspace-header";
  header.innerHTML =
    '<span class="workspace-header-actions"><button type="button" class="feed-focus-toggle" aria-pressed="false"><i></i></button></span>';
  const button = header.querySelector("button")!;
  button.onclick = () =>
    button.setAttribute("aria-pressed", String(!pressed(button)));
  document.body.append(header);
  return { header, button };
}
const pressed = (button: HTMLElement) =>
  button.getAttribute("aria-pressed") === "true";
function start(initial = true) {
  const listeners = vi.spyOn(window, "addEventListener");
  const onChoice = vi.fn();
  const stop = initializeAFMFeedFocus(window, { initial, onChoice });
  disposers.push(stop);
  // JSDOM cannot dispatch trusted hardware events. Deliver only the capture observation;
  // AFM's actual result is still asserted through a real DOM mutation and the observer.
  function capture(type: "click" | "keydown", fields: object) {
    const registration = listeners.mock.calls.find(
      ([name, , capture]) => name === type && capture === true,
    )!;
    (registration[1] as EventListener)({
      isTrusted: true,
      target: document.body,
      defaultPrevented: false,
      ...fields,
    } as unknown as Event);
  }
  return { stop, onChoice, capture };
}

it("defaults a new run on when the native stage action appears and restores it after an answer or pause", async () => {
  const { onChoice } = start();
  let stage = mount();
  await tick();
  expect(pressed(stage.button)).toBe(true);
  stage.button.setAttribute("aria-pressed", "false");
  await tick();
  expect(pressed(stage.button)).toBe(true);
  stage.header.remove();
  document.body.innerHTML = '<button class="retry">Retry failed stage</button>';
  const retry = vi.fn();
  document.querySelector("button")!.onclick = retry;
  await tick();
  expect(retry).not.toHaveBeenCalled();
  stage = mount();
  await tick();
  expect(pressed(stage.button)).toBe(true);
  expect(onChoice).not.toHaveBeenCalled();
});

it("retains explicit click off through remounts, and can remember explicit re-enable", async () => {
  let { header, button } = mount();
  const { onChoice, capture } = start();
  await tick();
  expect(pressed(button)).toBe(true);
  capture("click", {
    target: button.firstChild,
    composedPath: () => [button.firstChild, button, header],
  });
  button.click();
  await tick();
  expect(pressed(button)).toBe(false);
  expect(onChoice.mock.calls).toEqual([[false]]);
  header.remove();
  ({ header, button } = mount());
  await tick();
  expect(pressed(button)).toBe(false);
  capture("click", { target: button, composedPath: () => [button, header] });
  button.click();
  await tick();
  expect(pressed(button)).toBe(true);
  expect(onChoice.mock.calls).toEqual([[false], [true]]);
});

it("recognizes AFM-handled F and Escape only with a confirmed native toggle", async () => {
  const { button } = mount();
  const { onChoice, capture } = start(false);
  await tick();
  expect(pressed(button)).toBe(false);
  capture("keydown", { code: "KeyF", key: "f", defaultPrevented: false });
  await tick();
  expect(onChoice).not.toHaveBeenCalled();
  // The same event is observed on capture and examined again after AFM handles it.
  function nativeKey(key: string, code: string) {
    let handled = false;
    const registration = vi
      .mocked(window.addEventListener)
      .mock.calls.find(([name, , cap]) => name === "keydown" && cap === true)!;
    (registration[1] as EventListener)({
      key,
      code,
      target: document.body,
      isTrusted: true,
      get defaultPrevented() {
        return handled;
      },
    } as unknown as KeyboardEvent);
    handled = true;
    button.setAttribute("aria-pressed", String(!pressed(button)));
  }
  nativeKey("f", "KeyF");
  await tick();
  expect(pressed(button)).toBe(true);
  nativeKey("Escape", "Escape");
  await tick();
  expect(pressed(button)).toBe(false);
  button.closest(".workspace-header")!.remove();
  const next = mount();
  await tick();
  expect(pressed(next.button)).toBe(false);
  expect(onChoice.mock.calls).toEqual([[true], [false]]);
});

it("does not attribute typed, modified, or menu-consumed shortcuts, or synthetic clicks, to the user", async () => {
  const { button } = mount();
  const { capture, onChoice } = start();
  const input = document.createElement("textarea");
  document.body.append(input);
  input.focus();
  for (const fields of [
    { code: "KeyF", key: "f", target: input },
    { code: "KeyF", key: "f", ctrlKey: true },
    { code: "Escape", key: "Escape", defaultPrevented: true },
    { code: "Escape", key: "Escape", isComposing: true },
  ]) {
    capture("keydown", fields);
    button.setAttribute("aria-pressed", "false");
    await tick();
    expect(pressed(button)).toBe(true);
  }
  button.click();
  await tick();
  expect(pressed(button)).toBe(true);
  expect(document.activeElement).toBe(input);
  expect(onChoice).not.toHaveBeenCalled();
});

it("does not change layouts behind an open modal; waits for modal dismissal and for a usable button", async () => {
  const modal = document.createElement("dialog");
  modal.open = true;
  document.body.append(modal);
  const { button } = mount();
  start();
  await tick();
  expect(pressed(button)).toBe(false);
  button.disabled = true;
  modal.open = false;
  await tick();
  expect(pressed(button)).toBe(false);
  button.disabled = false;
  await tick();
  expect(pressed(button)).toBe(true);
});

function assistantDialog() {
  const overlay = document.createElement("div");
  overlay.innerHTML = '<div role="dialog" aria-modal="true"></div>';
  document.body.append(overlay);
  return overlay;
}

it("starts in Focus with the closed AFM Assistant still mounted", async () => {
  const assistant = assistantDialog();
  assistant.hidden = true;
  assistant.setAttribute("aria-hidden", "true");
  assistant.setAttribute("inert", "");
  const { button } = mount();
  const { onChoice } = start();
  await tick();
  expect(pressed(button)).toBe(true);
  expect(onChoice).not.toHaveBeenCalled();
});

it.each([
  ["hidden", ""],
  ["aria-hidden", "true"],
  ["inert", ""],
])(
  "waits behind an open Assistant but reconciles when its ancestor becomes %s",
  async (attribute, value) => {
    const assistant = assistantDialog();
    const { button } = mount();
    start();
    await tick();
    expect(pressed(button)).toBe(false);
    assistant.setAttribute(attribute, value);
    await tick();
    expect(pressed(button)).toBe(true);
  },
);

it("ignores lookalikes, malformed or unresponsive controls, without click loops", async () => {
  const other = document.createElement("button");
  other.className = "feed-focus-toggle";
  other.setAttribute("aria-pressed", "false");
  other.onclick = vi.fn();
  document.body.append(other);
  const { button, header } = mount();
  button.setAttribute("aria-pressed", "mixed");
  button.onclick = vi.fn();
  start();
  await tick();
  expect(button.onclick).not.toHaveBeenCalled();
  button.setAttribute("aria-pressed", "false");
  await tick();
  expect(button.onclick).toHaveBeenCalledTimes(1);
  header.append(document.createElement("i"));
  await tick();
  expect(button.onclick).toHaveBeenCalledTimes(1);
  expect(other.onclick).not.toHaveBeenCalled();
});

it("does not rescan the document on streaming feed mutations and stops after disposal", async () => {
  const { stop } = start();
  const scan = vi.spyOn(document, "querySelector");
  for (let i = 0; i < 6; i++) {
    document.body.append(document.createElement("p"));
    await tick();
  }
  expect(scan).not.toHaveBeenCalled();
  const { button } = mount();
  await tick();
  expect(pressed(button)).toBe(true);
  stop();
  button.setAttribute("aria-pressed", "false");
  await tick();
  expect(pressed(button)).toBe(false);
});

it("disposal cancels an in-flight gesture and cannot reactivate when the document is restored", async () => {
  const { button, header } = mount();
  const { stop, onChoice, capture } = start();
  await tick();
  capture("click", { target: button, composedPath: () => [button, header] });
  stop();
  button.click();
  window.dispatchEvent(
    new PageTransitionEvent("pageshow", { persisted: true }),
  );
  await tick();
  expect(pressed(button)).toBe(false);
  expect(onChoice).not.toHaveBeenCalled();
});
