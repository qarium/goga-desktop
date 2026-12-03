// Desktop remembers the user's choice, not AFM's transient layout during a stage transition.
// No scripting bridge, AFM state access, shortcut replay or changes to stage data.
const HEADER = ".workspace-header";
const TOGGLE =
  ":scope > .workspace-header-actions > button.feed-focus-toggle[aria-pressed]";
const MODAL = 'dialog[open], [aria-modal="true"]';
const INACTIVE = '[hidden], [inert], [aria-hidden="true"]';

function isBlockingDialog(element: Element): boolean {
  // AFM keeps the Assistant dialog mounted even when its portal is closed.
  return (
    element.isConnected && element.matches(MODAL) && !element.closest(INACTIVE)
  );
}

function findBlockingDialog(doc: Document): Element | null {
  for (const element of doc.querySelectorAll(MODAL))
    if (isBlockingDialog(element)) return element;
  return null;
}

type Gesture = {
  button: HTMLButtonElement;
  before: boolean;
  key?: KeyboardEvent;
};

export function initializeAFMFeedFocus(
  win: Window & typeof globalThis,
  preference: { initial: boolean; onChoice: (enabled: boolean) => void },
): () => void {
  const doc = win.document;
  let wanted = preference.initial;
  let active = false;
  let header: Element | null = null;
  let requested: HTMLButtonElement | null = null;
  let blocker: Element | null = null;
  let gesture: Gesture | null = null;
  let timer: number | undefined;

  function forgetGesture() {
    gesture = null;
    win.clearTimeout(timer);
    timer = undefined;
  }

  function control(): HTMLButtonElement | null {
    if (!header?.isConnected) return null;
    const controls = header.querySelectorAll<HTMLButtonElement>(TOGGLE);
    if (controls.length !== 1) return null;
    const value = controls[0].getAttribute("aria-pressed");
    return value === "true" || value === "false" ? controls[0] : null;
  }

  function reconcile() {
    if (!active) return;
    const button = control();
    if (!button) {
      requested = null;
      blocker = null;
      forgetGesture();
      return;
    }
    const actual = button.getAttribute("aria-pressed") === "true";
    if (gesture && gesture.button !== button) forgetGesture();
    if (gesture) {
      // AFM handles F/Escape itself. A typed F or Escape that merely closes a
      // menu is not an opt-out: the *same* native control must have toggled.
      if (
        actual === gesture.before ||
        (gesture.key && !gesture.key.defaultPrevented)
      )
        return;
      wanted = actual;
      forgetGesture();
      preference.onChoice(wanted);
    }
    if (actual === wanted || button.disabled) {
      requested = null;
      blocker = null;
      return;
    }
    if (requested === button) return; // Unknown/unresponsive AFM: do not click repeatedly.
    blocker = findBlockingDialog(doc);
    if (blocker) return;
    requested = button;
    button.click(); // The native action preserves AFM's keyboard/scroll behavior.
  }

  function track(button: HTMLButtonElement, key?: KeyboardEvent) {
    forgetGesture();
    gesture = {
      button,
      before: button.getAttribute("aria-pressed") === "true",
      key,
    };
    // React commits discrete inputs by the end of this turn. Never associate
    // an unanswered key with a later, unrelated question/status update.
    timer = win.setTimeout(() => {
      reconcile();
      forgetGesture();
      reconcile();
    }, 0);
  }

  function click(event: MouseEvent) {
    if (!active || !event.isTrusted) return;
    const button = control();
    if (button && !button.disabled && event.composedPath().includes(button))
      track(button);
  }

  function keydown(event: KeyboardEvent) {
    if (
      !active ||
      !event.isTrusted ||
      event.defaultPrevented ||
      event.isComposing ||
      event.repeat
    )
      return;
    const f =
      event.code === "KeyF" &&
      !event.altKey &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.shiftKey;
    if (!f && event.key !== "Escape") return;
    if (
      f &&
      event.target instanceof win.Element &&
      event.target.closest(
        'textarea,input,select,[role="textbox"],[contenteditable]:not([contenteditable="false"])',
      )
    )
      return;
    const button = control();
    if (
      !button ||
      button.disabled ||
      (!f && button.getAttribute("aria-pressed") !== "true") ||
      findBlockingDialog(doc)
    )
      return;
    track(button, event);
  }

  // Inspect AFM state only inside its small stage toolbar. Feed/terminal updates
  // elsewhere in the document never trigger a whole-document rescan.
  const toolbar = new win.MutationObserver((changes) => {
    // React may acknowledge our click and reset Focus in the same commit
    // (e.g. a resolved question). An observed transition *from* the requested
    // state also proves it was reached, even if the current value is off again.
    if (
      requested &&
      changes.some(
        (change) =>
          change.target === requested &&
          change.attributeName === "aria-pressed" &&
          change.oldValue === String(wanted),
      )
    )
      requested = null;
    reconcile();
  });
  function bind(next: Element | null) {
    toolbar.disconnect();
    header = next;
    requested = null;
    if (next)
      toolbar.observe(next, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeOldValue: true,
        attributeFilter: ["aria-pressed", "class", "disabled"],
      });
    reconcile();
  }
  const tree = new win.MutationObserver((records) => {
    if (header?.isConnected) {
      if (blocker && !isBlockingDialog(blocker)) reconcile();
      return;
    }
    // A replaced toolbar can already exist elsewhere in this commit. Otherwise
    // inspect only newly inserted subtrees, not the entire loading/failed view.
    if (header) {
      bind(doc.querySelector(HEADER));
      return;
    }
    for (const record of records) {
      for (const node of record.addedNodes) {
        if (!(node instanceof win.Element) || !node.isConnected) continue;
        const next = node.matches(HEADER) ? node : node.querySelector(HEADER);
        if (next) {
          bind(next);
          return;
        }
      }
    }
  });

  // The preload owns document lifecycle and recreates this controller with
  // the latest run preference when a cached or reloaded document returns.
  active = true;
  tree.observe(doc, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ["open", "aria-modal", "hidden", "aria-hidden", "inert"],
  });
  win.addEventListener("click", click, true);
  win.addEventListener("keydown", keydown, true);
  bind(doc.querySelector(HEADER));
  return () => {
    active = false;
    tree.disconnect();
    toolbar.disconnect();
    forgetGesture();
    header = requested = blocker = null;
    win.removeEventListener("click", click, true);
    win.removeEventListener("keydown", keydown, true);
  };
}
