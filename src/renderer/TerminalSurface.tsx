import { t as msg } from "../shared/i18n";
import { useLocale } from "./useLocale";
import { useLayoutEffect, useRef } from "react";
import type { ScopeRef } from "../shared/context";
import type { TerminalAPI } from "../shared/terminal-control";
import type { TerminalSessionRef } from "../shared/terminal";

const ariaModal =
  ':is([role="dialog"], [role="alertdialog"])[aria-modal="true"]';
function hasShellModal(document: Document): boolean {
  for (const dialog of document.querySelectorAll<HTMLElement>(
    `dialog[open], ${ariaModal}`,
  )) {
    if (dialog instanceof HTMLDialogElement) {
      if (!dialog.open) continue;
      if (dialog.matches(":modal")) return true;
    }
    if (
      dialog.matches(ariaModal) &&
      !dialog.closest('[hidden], [inert], [aria-hidden="true"]') &&
      (dialog.checkVisibility?.({ visibilityProperty: true }) ?? true)
    )
      return true;
  }
  return false;
}

/** Placeholder geometry only. The live xterm belongs to a separate native renderer. */
export function TerminalSurface(props: {
  api: TerminalAPI;
  enabled?: boolean;
  /** A dock follows navigation without transferring keyboard input from the current page. */
  preserveFocus?: boolean;
  /** Single-use explicit user intent, tied to the current terminal owner. */
  focusRequest?: {pending: boolean};
  visible?: boolean;
  scope: ScopeRef;
  revision: string;
  tabId: string;
  session: TerminalSessionRef;
  onError(message: string): void;
}) {
  useLocale();
  const root = useRef<HTMLDivElement>(null),
    report = useRef(props.onError);
  report.current = props.onError;
  const revision = useRef(props.revision);
  revision.current = props.revision;
  const scopeKey = JSON.stringify(props.scope);
  // Hiding belongs to the owning context/visibility lifetime. A tab swap uses
  // the existing host-granted screen atomically, including its input lease.
  useLayoutEffect(() => {
    if (props.visible === false) return;
    return () => {
      void props.api.request({ kind: "hide" }).catch(() => {});
    };
  }, [props.api, props.visible, scopeKey]);
  useLayoutEffect(() => {
    const document = root.current?.ownerDocument;
    if (props.visible === false || !document) return;
    let live = true,
      modalOpen = false,
      previous = "",
      measurement = 0;
    const hide = () => props.api.request({ kind: "hide" }).catch(() => {});
    const measure = () => {
      if (!live || modalOpen || !root.current) return;
      const box = root.current.getBoundingClientRect();
      const x = Math.max(0, Math.ceil(box.x)),
        y = Math.max(0, Math.ceil(box.y));
      const width = Math.min(Math.floor(box.width), window.innerWidth - x),
        height = Math.min(Math.floor(box.height), window.innerHeight - y);
      if (width <= 0 || height <= 0) {
        ++measurement;
        previous = "";
        void hide();
        return;
      }
      const bounds = { x, y, width, height },
        key = JSON.stringify(bounds);
      if (key === previous) return;
      previous = key;
      const order = ++measurement;
      const target = {
        scope: props.scope,
        revision: revision.current,
        tabId: props.tabId,
        ref: {
          sessionId: props.session.sessionId,
          generation: props.session.generation,
        },
        bounds,
      };
      const presentation = { ...target, ...(props.preserveFocus || props.focusRequest?.pending ? { preserveFocus: true as const } : {}) };
      void props.api
        .request({ kind: "activate", ...presentation })
        .then(async (activated) => {
          if (!live || order !== measurement || props.enabled === false) return;
          if (!activated) await props.api.request({ kind: "show", ...presentation });
          // Only focus a presented screen, not a shell being created or a stale tab.
          if (live && order === measurement && props.focusRequest?.pending) {
            props.focusRequest.pending = false;
            await props.api.request({ kind: "activate", ...target, takeFocus: true });
          }
        })
        .catch(() => {
          if (live && order === measurement) {
            void hide();
            report.current(
              msg("workspace.couldNotDisplayTheTerminalSwitchTabsOrRefreshThe"),
            );
          }
        });
    };
    const syncModal = () => {
      const blocked = hasShellModal(document);
      if (blocked === modalOpen) return;
      modalOpen = blocked;
      if (blocked) {
        ++measurement;
        previous = "";
        void hide();
      } else {
        measure();
      }
    };
    // The terminal is a sibling WebContentsView, above even HTML's top layer.
    // Preserve the live session, but release its presentation while any shell
    // modal is open (including dialogs outside the terminal workspace).
    const modalObserver = new MutationObserver(syncModal);
    modalObserver.observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: [
        "open",
        "role",
        "aria-modal",
        "aria-hidden",
        "hidden",
        "inert",
        "class",
        "style",
      ],
    });
    syncModal();
    const observer =
      typeof ResizeObserver === "undefined"
        ? undefined
        : new ResizeObserver(measure);
    // A centered max-width surface can move without changing its own size
    // (e.g. sidebar collapse). Ancestor resizes must update the native bounds too.
    for (
      let node: HTMLElement | null = root.current;
      node;
      node = node.parentElement
    )
      observer?.observe(node);
    window.addEventListener("resize", measure);
    window.addEventListener("scroll", measure, true);
    measure();
    return () => {
      live = false;
      modalObserver.disconnect();
      observer?.disconnect();
      window.removeEventListener("resize", measure);
      window.removeEventListener("scroll", measure, true);
    };
  }, [
    props.api,
    props.enabled,
    props.preserveFocus,
    props.focusRequest,
    props.visible,
    scopeKey,
    props.tabId,
    props.session.sessionId,
    props.session.generation,
  ]);
  return (
    <div className="terminal-surface" ref={root} aria-label={msg("workspace.terminalScreen")} />
  );
}
