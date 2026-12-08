import type { FileHandle } from "node:fs/promises";
import {
  OVERVIEW_PAGE_BYTES, type OverviewSearchResult, type OverviewPage,
  type OverviewPageAnchor, type OverviewSearchDirection,
} from "../shared/project-overview";
import { t } from "../shared/i18n";

const SCAN_BYTES = 256 * 1024;
// Each IPC checks at most this many candidate starts. Its own deadline still
// catches stuck storage; a healthy many-GiB search has no aggregate timeout.
const SEARCH_WINDOW_BYTES = 16 * 1024 * 1024;

async function fill(handle: FileHandle, buffer: Buffer, length: number, offset: number, signal?: AbortSignal) {
  let done = 0;
  while (done < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await handle.read(buffer, done, length - done, offset + done);
    if (!bytesRead) throw Error(t("host.theFileOrItsDirectoryChangedExternallyOpenTheDocument"));
    done += bytesRead;
  }
  signal?.throwIfAborted();
}

function floorBoundary(buffer: Buffer, index: number): number {
  if (index <= 0 || index >= buffer.length) return index;
  if (buffer[index] === 10 && buffer[index - 1] === 13) return index - 1;
  // Snap only valid continuation sequences; do not silently skip invalid bytes.
  if ((buffer[index] & 0xc0) === 0x80) {
    let start = index;
    while (start > 0 && index - start < 3 && (buffer[start] & 0xc0) === 0x80) start--;
    const lead = buffer[start], n = lead >= 0xc2 && lead <= 0xdf ? 2
      : lead >= 0xe0 && lead <= 0xef ? 3 : lead >= 0xf0 && lead <= 0xf4 ? 4 : 0;
    if (start < index && start + n > index) return start;
  }
  return index;
}

/** Only the requested window + a few boundary bytes; in particular EOF is a seek. */
export async function readTextPage(handle: FileHandle, size: number, offset: number, anchor: OverviewPageAnchor,
  decode: (bytes: Buffer) => string, signal?: AbortSignal): Promise<OverviewPage> {
  const begin = anchor === "start" ? offset : Math.max(0, offset - OVERVIEW_PAGE_BYTES);
  const finish = anchor === "end" ? offset : Math.min(size, offset + OVERVIEW_PAGE_BYTES);
  const base = Math.max(0, begin - 4), limit = Math.min(size, finish + 4);
  const bytes = Buffer.allocUnsafe(limit - base);
  await fill(handle, bytes, bytes.length, base, signal);
  const a = floorBoundary(bytes, begin - base), b = floorBoundary(bytes, finish - base);
  return {start: base + a, end: base + b, size, text: decode(bytes.subarray(a, b))};
}

/** Search candidate *start* offsets; overlap permits a literal to span chunks.
 * Results are byte offsets regardless of UTF-16 renderer string indices. */
export async function findText(handle: FileHandle, size: number, query: string, from: number,
  direction: OverviewSearchDirection, signal?: AbortSignal): Promise<OverviewSearchResult> {
  const needle = Buffer.from(query, "utf8");
  const chunk = Buffer.allocUnsafe(SCAN_BYTES + needle.length - 1);
  let cursor = from;
  const forward = direction === "forward";
  const stop = forward ? Math.min(size, from + SEARCH_WINDOW_BYTES) : Math.max(0, from - SEARCH_WINDOW_BYTES);
  while (forward ? cursor < stop : cursor > stop) {
    const start = forward ? cursor : Math.max(stop, cursor - SCAN_BYTES);
    const end = forward ? Math.min(stop, cursor + SCAN_BYTES) : cursor;
    const count = Math.min(size - start, end - start + needle.length - 1);
    await fill(handle, chunk, count, start, signal);
    const bytes = chunk.subarray(0, count);
    const i = forward ? bytes.indexOf(needle) : bytes.lastIndexOf(needle);
    if (i >= 0) return {start: start + i, end: start + i + needle.length};
    cursor = forward ? end : start;
  }
  return (forward ? stop === size : stop === 0) ? null : { resumeFrom: stop };
}
