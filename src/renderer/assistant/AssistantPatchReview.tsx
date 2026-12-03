import { ChevronLeft, ChevronRight, Maximize2, Minimize2 } from "lucide-react";
import { useMemo, useState } from "react";
import { t } from "../../shared/i18n";
import { useLocale } from "../useLocale";
import type { PatchReview, PatchReviewFile, PatchReviewLine } from "./patch-review";
import "./assistant-patch-review.css";

const FILE_PAGE_SIZE = 24;
const DIFF_PAGE_SIZE = 200;
const RAW_PAGE_SIZE = 12_000;
const statuses = {
  modified: { symbol: "M", label: "assistant.patchStatusModified" },
  added: { symbol: "A", label: "assistant.patchStatusAdded" },
  deleted: { symbol: "D", label: "assistant.patchStatusDeleted" },
  renamed: { symbol: "R", label: "assistant.patchStatusRenamed" },
} as const;

const countsLabel = ({ added, removed }: { added: number; removed: number }) =>
  `${t("assistant.patchAddedLines", { count: added })}, ${t("assistant.patchRemovedLines", { count: removed })}`;

function Counts({ added, removed }: { added: number; removed: number }) {
  return (
    <span className="assistant-patch-counts" aria-hidden="true">
      <span>+{added}</span>
      <span>−{removed}</span>
    </span>
  );
}

export function AssistantPatchExpand({ expanded, onToggle, controls }: {
  expanded: boolean;
  onToggle(): void;
  controls: string;
}) {
  useLocale();
  const Icon = expanded ? Minimize2 : Maximize2;
  return (
    <button
      className="assistant-patch-expand"
      type="button"
      aria-expanded={expanded}
      aria-controls={controls}
      onClick={onToggle}
    >
      <Icon size={14} aria-hidden="true" />
      {t(expanded ? "assistant.patchCompact" : "assistant.patchExpand")}
    </button>
  );
}

function Pages({ label, page, pageCount, start, end, total, onPage }: {
  label: string;
  page: number;
  pageCount: number;
  start: number;
  end: number;
  total: number;
  onPage(page: number): void;
}) {
  if (pageCount <= 1) return null;
  return (
    <nav className="assistant-patch-pages" aria-label={label}>
      <span role="status">{t("assistant.patchPageRange", { start, end, total })}</span>
      <div>
        <button
          type="button"
          aria-label={t("assistant.patchPreviousPage")}
          disabled={page === 0}
          onClick={() => onPage(page - 1)}
        ><ChevronLeft size={14} aria-hidden="true" /></button>
        <button
          type="button"
          aria-label={t("assistant.patchNextPage")}
          disabled={page + 1 >= pageCount}
          onClick={() => onPage(page + 1)}
        ><ChevronRight size={14} aria-hidden="true" /></button>
      </div>
    </nav>
  );
}

function DiffRow({ line }: { line: PatchReviewLine }) {
  return (
    <div className={`assistant-patch-row assistant-patch-row-${line.kind}`}>
      <span className="assistant-patch-number" aria-hidden="true" title={line.oldLine?.toString()}>{line.oldLine}</span>
      <span className="assistant-patch-number" aria-hidden="true" title={line.newLine?.toString()}>{line.newLine}</span>
      <span className="assistant-patch-symbol">{line.kind === "added" ? "+" : line.kind === "removed" ? "−" : ""}</span>
      <code className="assistant-patch-code">{line.text}</code>
    </div>
  );
}

function FileDiff({ file, id, expanded }: { file: PatchReviewFile; id: string; expanded: boolean }) {
  const [page, setPage] = useState(0);
  const total = useMemo(() => file.hunks.reduce((count, hunk) => count + 1 + hunk.lines.length, 0), [file]);
  const start = page * DIFF_PAGE_SIZE;
  const end = Math.min(start + DIFF_PAGE_SIZE, total);
  // Slice the intersecting hunks without making a second copy of the whole diff.
  // If a page starts mid-hunk, retain that hunk's header for context.
  let offset = 0;
  const shown = [];
  for (const hunk of file.hunks) {
    const header = offset;
    offset += hunk.lines.length + 1;
    if (header >= end) break;
    if (offset <= start) continue;
    const first = Math.max(0, start - header - 1);
    const last = end - header - 1;
    shown.push(
      <div className="assistant-patch-block" key={header}>
        <div className="assistant-patch-hunk">{hunk.header}</div>
        {hunk.lines.slice(first, last).map((line, index) => <DiffRow key={first + index} line={line} />)}
      </div>,
    );
  }
  return (
    <>
      <div
        key={page}
        id={id}
        className="assistant-patch-diff"
        data-expanded={expanded}
        role="region"
        aria-label={t("assistant.patchFileChanges", { path: file.path })}
        tabIndex={0}
      >
        {shown.length ? shown : <p className="assistant-patch-no-text">{t("assistant.patchNoTextChanges")}</p>}
      </div>
      <Pages
        label={t("assistant.patchDiffPages")}
        page={page}
        pageCount={Math.ceil(total / DIFF_PAGE_SIZE)}
        start={start + 1}
        end={end}
        total={total}
        onPage={setPage}
      />
    </>
  );
}

function RawPatch({ raw }: { raw: string }) {
  const [open, setOpen] = useState(false);
  return (
    <details className="assistant-patch-raw" onToggle={(event) => setOpen(event.currentTarget.open)}>
      <summary>{t("assistant.patchRaw")}</summary>
      {open && <RawPatchContent raw={raw} />}
    </details>
  );
}

function RawPatchContent({ raw }: { raw: string }) {
  const [page, setPage] = useState(0);
  const bounds = useMemo(() => {
    // Bound each raw page, prefer a line boundary, and never split a Unicode
    // surrogate pair. Concatenating the pages yields the exact supplied text.
    const offsets = [0];
    for (let start = 0; start < raw.length;) {
      let end = Math.min(start + RAW_PAGE_SIZE, raw.length);
      if (end < raw.length) {
        const lineBreak = raw.slice(start, end).lastIndexOf("\n");
        if (lineBreak !== -1) end = start + lineBreak + 1;
        else if (/[\uD800-\uDBFF]/.test(raw[end - 1])) end--;
      }
      offsets.push(end);
      start = end;
    }
    return offsets;
  }, [raw]);
  const visiblePage = Math.min(page, Math.max(0, bounds.length - 2));
  return (
    <>
      <pre
        key={visiblePage}
        className="assistant-patch-raw-text"
        role="region"
        aria-label={t("assistant.patchRawContent")}
        tabIndex={0}
      >{raw.slice(bounds[visiblePage], bounds[visiblePage + 1])}</pre>
      <Pages
        label={t("assistant.patchRawPages")}
        page={visiblePage}
        pageCount={bounds.length - 1}
        start={visiblePage + 1}
        end={visiblePage + 1}
        total={bounds.length - 1}
        onPage={setPage}
      />
    </>
  );
}

export function AssistantPatchReview({ patch, expanded, id }: {
  patch: PatchReview;
  expanded: boolean;
  id: string;
}) {
  useLocale();
  const [selection, setSelection] = useState(0);
  const selected = Math.min(selection, patch.files.length - 1);
  const page = Math.floor(Math.max(selected, 0) / FILE_PAGE_SIZE);
  const start = page * FILE_PAGE_SIZE;
  const end = Math.min(start + FILE_PAGE_SIZE, patch.files.length);
  const file = patch.files[selected];
  return (
    <section className="assistant-patch-review" aria-label={t("assistant.patchChangedFiles")}>
      <div className="assistant-patch-summary">
        <strong>{t("assistant.patchChangedFiles")} <span>{patch.files.length}</span></strong>
        <div role="group" aria-label={`${t("assistant.patchWholePatch")}: ${countsLabel(patch)}`}>
          <Counts added={patch.added} removed={patch.removed} />
        </div>
      </div>
      <ul key={page} className="assistant-patch-files" aria-label={t("assistant.patchChangedFiles")}>
        {patch.files.slice(start, end).map((entry, index) => {
          const number = start + index;
          const status = statuses[entry.status];
          const path = entry.previousPath ? `${entry.previousPath} → ${entry.path}` : entry.path;
          return (
            <li key={number}>
              <button
                className="assistant-patch-file"
                type="button"
                aria-label={`${path} · ${t(status.label)} · ${countsLabel(entry)}`}
                aria-pressed={selected === number}
                aria-controls={id}
                onClick={() => setSelection(number)}
              >
                <span className={`assistant-patch-file-status assistant-patch-file-${entry.status}`} aria-hidden="true">{status.symbol}</span>
                <code className="assistant-patch-path" dir="ltr">{path}</code>
                <Counts added={entry.added} removed={entry.removed} />
              </button>
            </li>
          );
        })}
      </ul>
      <Pages
        label={t("assistant.patchFilePages")}
        page={page}
        pageCount={Math.ceil(patch.files.length / FILE_PAGE_SIZE)}
        start={start + 1}
        end={end}
        total={patch.files.length}
        onPage={(value) => setSelection(value * FILE_PAGE_SIZE)}
      />
      {file && <FileDiff key={selected} file={file} id={id} expanded={expanded} />}
      <RawPatch raw={patch.raw} />
    </section>
  );
}
