import { FailureHelp } from "./assistant/FailureHelp";
import { t as tr } from "../shared/i18n";
import { useLocale } from "./useLocale";
import {
  createContext,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type CSSProperties,
  type RefObject,
} from "react";
import { createPortal } from "react-dom";
import "./TopicPickerPopup.css";

let activePopup: { close: () => void; release: () => Promise<void> } | null =
  null;
/** Electron admits one native overlay. Wait for its host acknowledgement, not
 * just React unmount, before replacing a selector with an operation error. */
export async function dismissActiveTopicPopup() {
  const active = activePopup;
  if (!active) return;
  active.close();
  await active.release();
}

export function hasNativeTopicPopup() {
  return (
    typeof window.goga?.setTopicPopupBounds === "function" &&
    typeof window.goga?.closeTopicPopup === "function" &&
    typeof window.goga?.onTopicPopupClosed === "function"
  );
}
const failureMessage = () =>
  tr("topics.couldNotOpenTheMenuOverThePanel");

// A native layer is necessary only above another native surface, not above
// completed-run output or ordinary React pages. Standalone hosts keep it on.
const NativeTopicPopupContext = createContext(true);
const AssistPopupContext = createContext<{ suspend(): Promise<void>; resume(): void } | null>(null);
export const useAssistPopup = () => useContext(AssistPopupContext);
export const NativeTopicPopupProvider = NativeTopicPopupContext.Provider;
export function useNativeTopicPopup() {
  return useContext(NativeTopicPopupContext) && hasNativeTopicPopup();
}

function popupBounds(
  anchor: RefObject<HTMLElement | null>,
  preferredWidth: number,
) {
  const rect = anchor.current?.getBoundingClientRect();
  const width = Math.max(1, Math.min(preferredWidth, window.innerWidth - 16));
  const x = Math.max(
    0,
    Math.min(Math.round((rect?.left ?? 8) - 8), window.innerWidth - width - 8),
  );
  const y = Math.max(
    0,
    Math.min(Math.round(rect?.bottom ?? 8), window.innerHeight - 48),
  );
  return { x, y, width, height: Math.max(1, window.innerHeight - y - 8) };
}

/** Only presentation moves into the same-origin native layer. React state and
 * every privileged call remain in the original, authenticated shell renderer. */
export function TopicPickerPopup({
  anchor,
  onClose,
  children,
  label = tr("topics.topicPicker"),
  width: preferredWidth = 436,
  domPortal = false,
}: {
  anchor: RefObject<HTMLElement | null>;
  onClose: () => void;
  children: ReactNode;
  label?: string;
  width?: number;
  domPortal?: boolean;
}) {
  useLocale();
  const nativeAvailable = useNativeTopicPopup();
  const [paused, setPaused] = useState(false);
  const [errorSuspended, setErrorSuspended] = useState(false);
  const [error, setError] = useState<{ text: string; id: string }>();
  const pausing = useRef(false);
  const releaseOwned = useRef<(() => Promise<void>) | null>(null);
  const native = nativeAvailable && !paused;
  const assistLayer = {
    suspend: async () => {
      pausing.current = true;
      // A failed launch already released its native view. Hide the exact
      // surviving alert, rather than mounting a new native launch on return.
      if (error) setErrorSuspended(true);
      else setPaused(true);
      try { await releaseOwned.current?.(); }
      catch (e) {
        pausing.current = false;
        setPaused(false);
        setErrorSuspended(false);
        throw e;
      }
    },
    resume: () => { pausing.current = false; setPaused(false); setErrorSuspended(false); },
  };
  const close = useRef(onClose);
  close.current = onClose;
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [styled, setStyled] = useState(false);
  const layer = useRef<{ id: string; alive: boolean; fail: () => void } | null>(
    null,
  );
  const position = () => popupBounds(anchor, preferredWidth);
  useLayoutEffect(() => {
    if (!native) return;
    const api = window.goga;
    const id = crypto.randomUUID();
    let disposed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const listeners: (() => void)[] = [];
    const off = api.onTopicPopupClosed!((closedId) => {
      if (!disposed && !pausing.current && closedId === id) close.current();
    });
    // React unmount only starts IPC cleanup. A replacement must keep the whole
    // release chain, including an intermediate menu cancelled before it opened.
    const previous = activePopup;
    previous?.close();
    const previousReleased = previous?.release();
    let released: Promise<void> | null = null;
    const release = () => {
      released ??= previousReleased
        ? previousReleased.then(() => api.closeTopicPopup!(id))
        : api.closeTopicPopup!(id);
      return released.finally(() => {
        // A failed menu still owns its visible error until it is dismissed.
        // Releasing only the native view must not let that error accumulate.
        if (activePopup === active && disposed) activePopup = null;
      });
    };
    const active = {
      close: () => {
        if (!disposed) {
          state.alive = false;
          close.current();
        }
      },
      release,
    };
    releaseOwned.current = release;
    activePopup = active;
    const state = {
      id,
      alive: true,
      fail: () => {
        if (disposed || !state.alive) return;
        state.alive = false;
        off();
        void release().catch(() => {});
        setContainer(null);
        setError({ text: failureMessage(), id });
      },
    };
    layer.current = state;
    setContainer(null);
    setStyled(false);
    setError(undefined);
    const open = () => {
      if (disposed || !state.alive) return;
      clearTimeout(timer);
      try {
        const bounds = position();
        const popup = window.open(
          "about:blank",
          `goga-topic-picker:${id}`,
          Object.entries(bounds)
            .map(([key, value]) => `${key}=${value}`)
            .join(","),
        );
        if (!popup) throw Error("Native popup denied");
        const doc = popup.document;
        doc.documentElement.lang = document.documentElement.lang || "ru";
        doc.documentElement.classList.add("topic-popup-document");
        doc.title = label;
        const links = [
          ...document.querySelectorAll<HTMLLinkElement>(
            'link[rel="stylesheet"]',
          ),
        ];
        // Constructed sheets cascade after ordinary links. Never mix the two:
        // if any sheet still needs a load, keep the whole original link order.
        const copyLoadedSheets = links.every(
          (source) =>
            source.sheet &&
            ![...source.sheet.cssRules].some((rule) => rule.type === 3),
        );
        let remaining = links.length;
        if (!remaining) setStyled(true);
        else timer = setTimeout(state.fail, 5000);
        for (const source of links) {
          // A long-lived shell can outlive a rebuild which removes its hashed
          // assets. Reuse the trusted CSS already loaded by that shell instead
          // of requesting the obsolete URL again. Each copy belongs to the child
          // document; baseURL preserves relative asset references and CSP stays
          // unchanged (no inline style text or additional script authority).
          const loadedSheet = source.sheet;
          if (copyLoadedSheets && loadedSheet) {
            const copy = new (
              popup as Window & typeof globalThis
            ).CSSStyleSheet({
              baseURL: source.href,
              media: source.media,
              disabled: loadedSheet.disabled,
            });
            copy.replaceSync(
              [...loadedSheet.cssRules].map((rule) => rule.cssText).join("\n"),
            );
            doc.adoptedStyleSheets = [...(doc.adoptedStyleSheets ?? []), copy];
            if (--remaining === 0) {
              clearTimeout(timer);
              setStyled(true);
            }
            continue;
          }
          // A genuinely pending sheet (or an unbundled @import) still needs its
          // normal load acknowledgement before revealing the native surface.
          const link = doc.createElement("link");
          link.rel = "stylesheet";
          link.href = source.href;
          const loaded = () => {
            if (disposed || !state.alive) return;
            if (--remaining === 0) {
              clearTimeout(timer);
              setStyled(true);
            }
          };
          link.addEventListener("load", loaded, { once: true });
          link.addEventListener("error", state.fail, { once: true });
          listeners.push(() => {
            link.removeEventListener("load", loaded);
            link.removeEventListener("error", state.fail);
          });
          doc.head.append(link);
        }
        const root = doc.createElement("div");
        root.className = "topic-context-native-root";
        root.style.setProperty(
          "--topic-popup-max-height",
          `${Math.max(1, bounds.height - 16)}px`,
        );
        doc.body.append(root);
        setContainer(root);
      } catch {
        state.fail();
      }
    };
    if (previousReleased) {
      timer = setTimeout(state.fail, 5000);
      void previousReleased.then(open, state.fail);
    } else open();
    return () => {
      disposed = true;
      if (releaseOwned.current === release) releaseOwned.current = null;
      state.alive = false;
      if (layer.current === state) layer.current = null;
      clearTimeout(timer);
      for (const remove of listeners) remove();
      off();
      void release().catch(() => {});
    };
  }, [native, anchor]);

  useLayoutEffect(() => {
    const state = layer.current;
    if (!container || !styled || !state?.alive) return;
    let last = "",
      ready = false,
      disposed = false,
      frame = 0;
    const readyDeadline = setTimeout(state.fail, 5000);
    const measure = () => {
      if (!state.alive || !ready || disposed) return;
      const bounds = position();
      bounds.height = Math.min(
        bounds.height,
        Math.max(1, Math.ceil(container.scrollHeight)),
      );
      const key = JSON.stringify(bounds);
      if (key === last) return;
      last = key;
      void window.goga.setTopicPopupBounds!(state.id, bounds).then(
        () => clearTimeout(readyDeadline),
        state.fail,
      );
    };
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    // Style load alone precedes layout/font settlement. Keep the native layer
    // hidden until the complete portal has its final first-frame geometry.
    container.getBoundingClientRect();
    Promise.resolve(container.ownerDocument.fonts?.ready)
      .then(() => {
        if (disposed || !state.alive) return;
        frame = window.requestAnimationFrame(() => {
          frame = window.requestAnimationFrame(() => {
            if (disposed || !state.alive) return;
            ready = true;
            measure();
            container
              .querySelector<HTMLElement>(
                '[role="combobox"], [role="menuitem"]:not(:disabled)',
              )
              ?.focus();
          });
        });
      })
      .catch(state.fail);
    return () => {
      disposed = true;
      clearTimeout(readyDeadline);
      window.cancelAnimationFrame(frame);
      observer.disconnect();
    };
  }, [container, styled]);

  if (paused) return null;
  const wrapped = <AssistPopupContext.Provider value={assistLayer}>{children}</AssistPopupContext.Provider>;
  if (!native)
    return domPortal ? (
      <DomTopicPickerPopup anchor={anchor} width={preferredWidth}>
        {wrapped}
      </DomTopicPickerPopup>
    ) : (
      wrapped
    );
  if (error)
    return createPortal(
      <div className="topic-popup-error" role="alert" style={errorSuspended ? { display: "none" } : undefined}>
        <p>{error.text}<FailureHelp owner={null} occurrenceId={error.id}
          diagnosticOperation="workspace.topic-picker.open" action={tr("assistantErrors.popup")}
          error={error.text} suspend={assistLayer.suspend} resume={assistLayer.resume}/></p>
        <button type="button" onClick={onClose}>{tr("topics.closeMenu")}</button>
      </div>,
      document.body,
    );
  return container ? createPortal(wrapped, container) : null;
}

/** Escape clipped header/retained ancestors without creating a native surface.
 * Interaction and ownership remain with the caller, just like the native portal. */
function DomTopicPickerPopup({
  anchor,
  width,
  children,
}: {
  anchor: RefObject<HTMLElement | null>;
  width: number;
  children: ReactNode;
}) {
  useLocale();
  const [bounds, setBounds] = useState(() => popupBounds(anchor, width));
  useLayoutEffect(() => {
    const place = () => {
      const next = popupBounds(anchor, width);
      setBounds((previous) =>
        Object.keys(next).every(
          (key) =>
            previous[key as keyof typeof next] ===
            next[key as keyof typeof next],
        )
          ? previous
          : next,
      );
    };
    place();
    window.addEventListener("resize", place);
    document.addEventListener("scroll", place, true);
    const observer =
      typeof ResizeObserver === "function" ? new ResizeObserver(place) : null;
    if (anchor.current) observer?.observe(anchor.current);
    return () => {
      window.removeEventListener("resize", place);
      document.removeEventListener("scroll", place, true);
      observer?.disconnect();
    };
  }, [anchor, width]);
  return createPortal(
    <div
      className="topic-context-dom-root"
      style={
        {
          position: "fixed",
          left: bounds.x,
          top: bounds.y,
          width: bounds.width,
          "--topic-popup-max-height": `${Math.max(1, bounds.height - 16)}px`,
        } as CSSProperties
      }
    >
      {children}
    </div>,
    document.body,
  );
}
