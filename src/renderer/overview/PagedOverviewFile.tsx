import {
  useCallback, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref,
} from "react";
import { ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, Search, X } from "lucide-react";
import type { DesktopAPI } from "../../shared/bridge";
import type { ScopeRef } from "../../shared/context";
import { t } from "../../shared/i18n";
import type { OverviewPage, OverviewMatch, OverviewPageAnchor, OverviewSearchDirection } from "../../shared/project-overview";
import { preparationErrorMessage } from "../preparation-error";
import { readWithSignalUsing } from "../read-request";
import { useLocale } from "../useLocale";
import { IconButton } from "./OverviewIconButton";
import "./PagedOverviewFile.css";

export interface PagedOverviewCommands { find(): void }
interface Props {
  api: DesktopAPI; scope: ScopeRef; path: string; size: number; version: string;
  active?: boolean; commands?: Ref<PagedOverviewCommands>;
}
interface View {
  page: OverviewPage; align: "top" | "bottom" | "match" | "keep"; match: OverviewMatch | null;
}

export function PagedOverviewFile(props: Props) {
  // The old bytes, query, hit and pending I/O belong to precisely one version in one workspace.
  return props.active === false ? null : <PagedSession
    key={JSON.stringify([props.scope, props.path, props.version, props.size])} {...props}
  />;
}

function PagedSession({ api, scope, path, size, version, commands }: Props) {
  const locale = useLocale();
  const [owner] = useState(scope);
  const input = useRef<HTMLInputElement>(null);
  const source = useRef<HTMLPreElement>(null);
  const mark = useRef<HTMLElement>(null);
  const current = useRef<AbortController | null>(null);
  const [view, setView] = useState<View | null>(null);
  const [query, setQuery] = useState("");
  const [pending, setPending] = useState<"page" | "search" | null>(null);
  const [notice, setNotice] = useState<"missing" | "wrapped" | null>(null);
  const [error, setError] = useState("");
  const focusFind = () => { input.current?.focus(); input.current?.select(); };
  useImperativeHandle(commands, () => ({ find: focusFind }), []);

  const run = useCallback(async (kind: "page" | "search", work: (signal: AbortSignal) => Promise<void>) => {
    current.current?.abort();
    const request = new AbortController();
    current.current = request;
    setPending(kind);
    setError("");
    setNotice(null);
    try { await work(request.signal); }
    catch (e) { if (!request.signal.aborted) setError(preparationErrorMessage(e)); }
    finally {
      if (current.current === request) { current.current = null; setPending(null); }
    }
  }, []);
  const read = useCallback((signal: AbortSignal, offset: number, anchor: OverviewPageAnchor) =>
    readWithSignalUsing(api, signal, "readOverviewPage", owner, path, version, offset, anchor),
  [api, owner, path, version]);
  const go = useCallback((offset: number, anchor: OverviewPageAnchor, align: "top" | "bottom" = "top") =>
    run("page", async signal => {
      const page = await read(signal, offset, anchor);
      if (!signal.aborted) setView({ page, match: null, align });
    }), [read, run]);
  useEffect(() => {
    void go(0, "start");
    return () => { current.current?.abort(); current.current = null; };
  }, [go]);
  useLayoutEffect(() => {
    const pane = source.current;
    if (!pane || !view || view.align === "keep") return;
    if (view.align === "match" && mark.current) {
      const hit = mark.current.getBoundingClientRect();
      const bounds = pane.getBoundingClientRect();
      pane.scrollTop += hit.top - bounds.top - (pane.clientHeight - hit.height) / 2;
      if (hit.left < bounds.left || hit.right > bounds.right)
        pane.scrollLeft += hit.left - bounds.left - 12;
    } else {
      pane.scrollLeft = 0;
      pane.scrollTop = view.align === "bottom" ? pane.scrollHeight : 0;
    }
  }, [view]);

  function find(direction: OverviewSearchDirection) {
    if (!query) return;
    const edge = direction === "forward" ? 0 : size;
    const from = view?.match
      ? view.match.start + (direction === "forward" ? 1 : 0)
      : edge;
    void run("search", async signal => {
      const lookup = async (offset: number): Promise<OverviewMatch | null> => {
        // Each bounded scan gets its own deadline; the full-file search can keep
        // going for as long as necessary. Never wrap or report "not found" on a cursor.
        while (!signal.aborted) {
          const result = await readWithSignalUsing(api, signal, "searchOverviewFile", owner, path, version, query, offset, direction);
          if (signal.aborted) return null;
          if (!result || !("resumeFrom" in result)) return result;
          const next = result.resumeFrom;
          if (!Number.isSafeInteger(next) || next < 0 || next > size ||
            (direction === "forward" ? next <= offset : next >= offset))
            throw new Error(t("overview.pagedSearchStalled"));
          offset = next;
        }
        return null;
      };
      let match = await lookup(from);
      if (signal.aborted) return;
      const wrap = !match && from !== edge;
      if (wrap) match = await lookup(edge);
      if (signal.aborted) return;
      if (!match) { setNotice("missing"); return; }
      const existing = view?.page;
      const page = existing && existing.start <= match.start && existing.end >= match.end
        ? existing : await read(signal, Math.max(0, match.start - 4096), "start");
      if (signal.aborted) return;
      setView({ page, match, align: "match" });
      if (wrap) setNotice("wrapped");
    });
  }
  const page = view?.page;
  const updateQuery = (value: string) => {
    if (pending === "search") current.current?.abort();
    setQuery(value);
    setView(v => v?.match ? { ...v, match: null, align:"keep" } : v);
    setNotice(null);
    setError("");
  };
  const number = (v: number) => v.toLocaleString(locale);
  let content: ReactNode = page?.text;
  if (view?.match && page) {
    // IPC addresses bytes; DOM text uses UTF-16 offsets. Decode only the displayed slice.
    const bytes = new TextEncoder().encode(page.text);
    const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
    const from = view.match.start - page.start, to = view.match.end - page.start;
    content = <>{decoder.decode(bytes.subarray(0, from))}<mark ref={mark}>{decoder.decode(bytes.subarray(from, to))}</mark>{decoder.decode(bytes.subarray(to))}</>;
  }
  return <section className="ov-paged" onKeyDown={e => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") {
      e.preventDefault(); e.stopPropagation(); focusFind();
    }
  }}>
    <div className="ov-paged-bar">
      <div className="ov-paged-nav">
        <IconButton label={t("overview.pagedStart")} onClick={() => void go(0, "start")}><ChevronsLeft size={16}/></IconButton>
        <IconButton label={t("overview.pagedPrev")} disabled={!page?.start} onClick={() => page && void go(page.start, "end")}><ChevronLeft size={16}/></IconButton>
        <span className="ov-paged-range">{page ? t("overview.pagedBytes", {
          start: number(page.start + 1), end: number(page.end), total: number(size),
        }) : t("overview.pagedPreview")}</span>
        <IconButton label={t("overview.pagedNext")} disabled={!page || page.end >= size} onClick={() => page && void go(page.end, "start")}><ChevronRight size={16}/></IconButton>
        <IconButton label={t("overview.pagedEnd")} onClick={() => void go(size, "end", "bottom")}><ChevronsRight size={16}/></IconButton>
      </div>
      <div className="ov-paged-find text-field-shell" role="search">
        <Search size={14} aria-hidden="true"/>
        <input ref={input} type="search" value={query} maxLength={1024}
          aria-label={t("overview.pagedFind")} placeholder={t("overview.pagedFind")} title={t("overview.pagedFindHint")}
          onChange={e => updateQuery(e.target.value)} onKeyDown={e => {
            if (e.key === "Enter" && !e.nativeEvent.isComposing) { e.preventDefault(); find(e.shiftKey ? "backward" : "forward"); }
            if (e.key === "Escape") { e.preventDefault(); if (pending === "search") current.current?.abort(); source.current?.focus(); }
          }}/>
        <IconButton label={t("overview.pagedPrevMatch")} disabled={!query || pending === "search"} onClick={() => find("backward")}><ChevronLeft size={15}/></IconButton>
        <IconButton label={t("overview.pagedNextMatch")} disabled={!query || pending === "search"} onClick={() => find("forward")}><ChevronRight size={15}/></IconButton>
        {pending === "search" && <IconButton label={t("overview.cancel")} onClick={() => current.current?.abort()}><X size={15}/></IconButton>}
      </div>
    </div>
    {(pending || notice) && <div className="ov-paged-notice" role="status">{pending === "search" ? t("overview.pagedSearching")
      : pending === "page" ? t("overview.loading") : notice === "missing" ? t("overview.pagedNoMatch") : t("overview.pagedWrapped")}</div>}
    {error && <div className="ov-paged-error" role="alert">{error}</div>}
    <pre className="ov-paged-source" data-editor-surface="" ref={source} tabIndex={0} aria-label={path} onKeyDown={e => {
      if (e.key === "End" || (e.metaKey && e.key === "ArrowDown")) { e.preventDefault(); void go(size, "end", "bottom"); }
      if (e.key === "Home" || (e.metaKey && e.key === "ArrowUp")) { e.preventDefault(); void go(0, "start"); }
    }}>{content}</pre>
  </section>;
}
