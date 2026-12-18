export const afmLinkChannel = "goga:afm-open-link";

/** Only explicit web destinations may leave a pipeline. Check again in main:
 * neither the document nor the IPC argument is a trusted OS command. */
export function externalAFMLink(value: unknown, origin: string): string | null {
  if (typeof value !== "string" || value.length > 4096 ||
      !/^https?:\/\/[^/\\]/i.test(value) ||
      /[\\\s\u0000-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/u.test(value))
    return null;
  try {
    const url = new URL(value);
    if (!url.hostname || url.username || url.password || url.origin === origin ||
        url.href.length > 4096) return null;
    return url.href;
  } catch {
    return null;
  }
}

/** Capture real link activations, including Enter and middle click, in the
 * isolated world. Never infer intent from a popup or a navigation request. */
export function observeAFMLinks(win: Window, origin: string, open: (url: string) => void) {
  function activate(event: MouseEvent) {
    if (!event.isTrusted || event.defaultPrevented || win.location.origin !== origin ||
        event.button !== (event.type === "auxclick" ? 1 : 0)) return;
    const link = event.composedPath().find(
      (node): node is HTMLAnchorElement => node instanceof HTMLAnchorElement && node.hasAttribute("href"),
    );
    if (!link || link.origin === origin) return;
    event.preventDefault();
    if (link.hasAttribute("download")) return;
    const url = externalAFMLink(link.href, origin);
    if (url) open(url);
  }
  win.addEventListener("click", activate, true);
  win.addEventListener("auxclick", activate, true);
  return () => {
    win.removeEventListener("click", activate, true);
    win.removeEventListener("auxclick", activate, true);
  };
}
