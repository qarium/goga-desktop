// @vitest-environment jsdom
import { beforeEach, afterEach, expect, it, vi } from "vitest";
import { initializeAFM } from "../src/main/afm-preferences";
import { observeAFMLinks } from "../src/main/afm-links";
import { AFM_EMBEDDED_STYLE } from "../src/main/afm-style";
const enabled = "afm-notifications-enabled";
const origin = window.location.origin;
let cleanup: (() => void) | undefined;
function init(
  permission: string | null = "granted",
  expected = origin,
  main = true,
) {
  if (permission === null) vi.stubGlobal("Notification", undefined);
  else
    vi.stubGlobal("Notification", { permission, requestPermission: vi.fn() });
  cleanup = initializeAFM(window, expected, main);
}
beforeEach(() => {
  localStorage.clear();
  document.documentElement.dataset.theme = "light";
});
afterEach(() => {
  cleanup?.();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});
it("initializes actual granted preference synchronously before AFM initial state", () => {
  init();
  expect(localStorage.getItem(enabled)).toBe("1");
  expect(Notification.requestPermission).not.toHaveBeenCalled();
});
it.each(["denied", "default", null])(
  "never leaves false enabled for %s",
  (permission) => {
    localStorage.setItem(enabled, "1");
    init(permission);
    expect(localStorage.getItem(enabled)).toBeNull();
  },
);
it("manual disable remains off on reload; manual enable stays on", () => {
  init();
  cleanup?.();
  localStorage.removeItem(enabled);
  init();
  expect(localStorage.getItem(enabled)).toBeNull();
  cleanup?.();
  localStorage.setItem(enabled, "1");
  init();
  expect(localStorage.getItem(enabled)).toBe("1");
});
it("a fresh isolated run defaults on again after consent", () => {
  init();
  cleanup?.();
  localStorage.removeItem(enabled);
  localStorage.clear();
  init();
  expect(localStorage.getItem(enabled)).toBe("1");
});
it("denied does not consume first granted initialization", () => {
  init("denied");
  cleanup?.();
  init("granted");
  expect(localStorage.getItem(enabled)).toBe("1");
});
it.each([
  ["https://other.test", true],
  [origin, false],
])("does nothing for untrusted origin or subframe", (expected, main) => {
  localStorage.setItem("afm-mode", "light");
  init("granted", expected as string, main as boolean);
  expect(localStorage.getItem(enabled)).toBeNull();
  expect(localStorage.getItem("afm-mode")).toBe("light");
  expect(document.documentElement.dataset.theme).toBe("light");
});
it("overwrites saved light before AFM restore and keeps dark through reload", async () => {
  localStorage.setItem("afm-mode", "light");
  init();
  expect(localStorage.getItem("afm-mode")).toBe("dark");
  expect(document.documentElement.dataset.theme).toBe("dark");
  document.documentElement.dataset.theme = "light";
  await Promise.resolve();
  expect(document.documentElement.dataset.theme).toBe("dark");
  cleanup?.();
  localStorage.setItem("afm-mode", "light");
  init();
  expect(document.documentElement.dataset.theme).toBe("dark");
});
it("teardown stops delayed theme mutations", async () => {
  init();
  cleanup?.();
  document.documentElement.dataset.theme = "light";
  await Promise.resolve();
  expect(document.documentElement.dataset.theme).toBe("light");
});
it("hides only the embedded header's Files action, branding, theme and bell", () => {
  document.body.innerHTML = `
    <header id="header" class="global-header">
      <div class="gh-left"><div class="gh-mark">Logo</div><div class="gh-wordmark">Wordmark</div><div class="gh-flow">Flow</div></div>
      <div class="gh-right header-actions">
        <div class="gh-theme-seg" role="group" aria-label="Theme mode"><button>Light</button></div>
        <button id="bell">Bell</button>
        <button class="icon-btn gh-files-btn" aria-label="Open project files">Files</button>
        <button id="agent">Agent</button><span id="status">Online</span><div id="metrics">Metrics</div>
      </div>
    </header>
    <section class="feed-composer"><button aria-label="Attach">Attach</button></section>
    <section role="menu"><button role="menuitem">Reference project file</button></section>`;
  const display = (selector: string) => getComputedStyle(document.querySelector(selector)!).display;
  // Standalone AFM does not receive Desktop's stylesheet.
  expect(display("button.gh-files-btn")).not.toBe("none");
  const style = document.createElement("style");
  style.textContent = AFM_EMBEDDED_STYLE;
  document.body.appendChild(style);
  for (const selector of [".gh-mark", ".gh-wordmark", ".gh-theme-seg", "#bell", "button.gh-files-btn"])
    expect(display(selector)).toBe("none");
  for (const selector of [".gh-flow", ".gh-right", "#agent", "#status", "#metrics", "[aria-label=Attach]", "[role=menuitem]"])
    expect(display(selector)).not.toBe("none");
});

it("captures only user-activated external links, including dynamically rendered AFM Markdown", () => {
  const listeners = vi.spyOn(window, "addEventListener");
  const open = vi.fn();
  try {
    cleanup = observeAFMLinks(window, origin, open);
    document.body.innerHTML =
      '<a target="_blank" rel="noopener" href="https://example.test/report?a=1&amp;b=2#results"><strong>Report</strong></a>';
    const link = document.querySelector("a")!;
    // Like the feed focus tests, simulate the capture observation: JSDOM
    // cannot generate isTrusted events with dispatchEvent().
    function activate(type: string, button: number, isTrusted = true) {
      const preventDefault = vi.fn();
      const capture = listeners.mock.calls.find(([name, , capture]) => name === type && capture === true)!;
      (capture[1] as EventListener)({
        type, button, isTrusted, preventDefault,
        composedPath: () => [link.firstElementChild, link, document.body, document, window],
      } as unknown as MouseEvent);
      return preventDefault;
    }
    activate("click", 0, false);
    activate("auxclick", 2);
    expect(open).not.toHaveBeenCalled();
    expect(activate("click", 0)).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledExactlyOnceWith("https://example.test/report?a=1&b=2#results");
    link.removeAttribute("target");
    expect(activate("auxclick", 1)).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledTimes(2);
    link.href = "#section";
    expect(activate("click", 0)).not.toHaveBeenCalled();
    link.href = "file:///tmp/private";
    expect(activate("click", 0)).toHaveBeenCalledOnce();
    expect(open).toHaveBeenCalledTimes(2);
  } finally {
    listeners.mockRestore();
  }
});

it("pagehide disconnects initialization observers when view is closed", async () => {
  init();
  window.dispatchEvent(new Event("pagehide"));
  document.documentElement.dataset.theme = "light";
  await Promise.resolve();
  expect(document.documentElement.dataset.theme).toBe("light");
});
it("handles a document root created after preload without waiting for DOMContentLoaded", async () => {
  const root = document.documentElement;
  document.removeChild(root);
  try {
    init();
    root.dataset.theme = "light";
    document.appendChild(root);
    await Promise.resolve();
    expect(root.dataset.theme).toBe("dark");
  } finally {
    if (!document.documentElement) document.appendChild(root);
  }
});
it("storage failure does not break dark mode or expose false notification state", () => {
  const set = vi.spyOn(Storage.prototype, "setItem").mockImplementation(() => {
    throw Error("blocked");
  });
  try {
    expect(() => init()).not.toThrow();
    expect(document.documentElement.dataset.theme).toBe("dark");
  } finally {
    set.mockRestore();
  }
});
