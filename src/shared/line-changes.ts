/** One-based lines in the live document. Deletions mark a gap, not a deleted row. */
export type LineChange = {
  line: number;
  kind: "added" | "modified" | "deleted-before" | "deleted-after";
};

// A small file in bytes can still contain hundreds of thousands of blank lines.
const maxLines = 100_000;
const maxPairs = 200_000;

function lines(text: string) {
  const rows = text.split(/\r?\n/, maxLines + 2);
  if (rows.at(-1) === "") rows.pop();
  return rows;
}

type Match = { old: number; now: number; previous?: Match };

// Sparse longest common subsequence. Visit matches in reverse for each new
// row so it can only extend a chain ending on an earlier row.
function matches(a: string[], b: string[], start: number, endA: number, endB: number) {
  const positions = new Map<string, number[]>();
  for (let i = endA - 1; i >= start; i--) {
    const list = positions.get(a[i]);
    if (list) list.push(i);
    else positions.set(a[i], [i]);
  }
  const best: Match[] = [];
  const limit = Math.floor(maxPairs / (endB - start));
  for (let now = start; now < endB; now++) {
    const candidates = positions.get(b[now]);
    if (!candidates) continue;
    if (candidates.length > limit) {
      // For very common lines only extend the longest chain greedily.
      // Scanning all pairs of blank lines would take quadratic time.
      const previous = best.at(-1);
      const last = previous?.old ?? start - 1;
      let lo = 0,
        hi = candidates.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (candidates[mid] > last) lo = mid + 1;
        else hi = mid;
      }
      if (lo) best.push({ old: candidates[lo - 1], now, previous });
      continue;
    }
    for (const old of candidates) {
      let lo = 0,
        hi = best.length;
      while (lo < hi) {
        const mid = (lo + hi) >>> 1;
        if (best[mid].old < old) lo = mid + 1;
        else hi = mid;
      }
      if (best[lo]?.old !== old) best[lo] = { old, now, previous: best[lo - 1] };
    }
  }
  const anchors: Match[] = [];
  for (let match = best.at(-1); match; match = match.previous) anchors.push(match);
  return anchors.reverse();
}

/** Offsets count complete lines from zero, not CodeMirror's synthetic final row. */
export interface LineHunk {
  a: number;
  b: number;
  old: string[];
  now: string[];
  eol?: boolean;
  addLF?: boolean;
}

export function lineHunks(base: string, current: string): LineHunk[] {
  if (base === current) return [];
  const a = lines(base),
    b = lines(current);
  if (a.length > maxLines || b.length > maxLines) return [];
  let start = 0,
    endA = a.length,
    endB = b.length;
  while (start < endA && start < endB && a[start] === b[start]) start++;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const result: LineHunk[] = [];
  let fromA = start,
    fromB = start;
  function block(toA: number, toB: number) {
    // Reclaim repeated lines adjacent to the anchors after the bounded pass.
    while (fromA < toA && fromB < toB && a[fromA] === b[fromB]) {
      fromA++;
      fromB++;
    }
    while (toA > fromA && toB > fromB && a[toA - 1] === b[toB - 1]) {
      toA--;
      toB--;
    }
    if (toA !== fromA || toB !== fromB)
      result.push({ a: fromA, b: fromB, old: a.slice(fromA, toA), now: b.slice(fromB, toB) });
  }
  if (start < endA && start < endB) {
    for (const { old, now } of matches(a, b, start, endA, endB)) {
      block(old, now);
      fromA = old + 1;
      fromB = now + 1;
    }
  }
  block(endA, endB);
  if (base.endsWith("\n") !== current.endsWith("\n")) {
    const last = result.at(-1);
    if (last && last.b + last.now.length === b.length) {
      last.eol = true;
      last.addLF = current.endsWith("\n");
    } else if (b.length) {
      result.push({
        a: a.length - 1,
        b: b.length - 1,
        old: a.slice(-1),
        now: b.slice(-1),
        eol: true,
        addLF: current.endsWith("\n"),
      });
    }
  }
  return result;
}

export function hunkMarkers(hunk: LineHunk, length: number): LineChange[] {
  const markers: LineChange[] = [];
  const { b, old, now } = hunk;
  for (let i = 0; i < now.length; i++) {
    if (i >= old.length || old[i] !== now[i] || hunk.eol)
      markers.push({ line: b + i + 1, kind: i < old.length ? "modified" : "added" });
  }
  if (old.length > now.length) {
    const end = b + now.length;
    markers.push(
      end < length || !length
        ? { line: end + 1, kind: "deleted-before" }
        : { line: end, kind: "deleted-after" },
    );
  }
  return markers;
}

export function lineChanges(base: string, current: string): LineChange[] {
  const length = lines(current).length;
  return lineHunks(base, current).flatMap((h) => hunkMarkers(h, length));
}

// Each physical row owns its separator. A staged insertion/deletion can move
// EOF to the opposite side of a selected block, even without overlapping it.
const rows = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
const ending = (row?: string) => row?.match(/\r?\n$/)?.[0] ?? "";
function spliceRows(
  target: string,
  at: number,
  count: number,
  source: string,
  start: number,
  take: number,
) {
  const dst = rows(target),
    src = rows(source);
  const before = dst.slice(0, at),
    insert = src.slice(start, start + take),
    after = dst.slice(at + count);
  // Appending after an unterminated line needs the source separator. If a
  // previously final line now precedes a staged suffix, keep the suffix apart.
  if (at && take && !ending(before.at(-1))) before[at - 1] += ending(src[start - 1]) || "\n";
  if (take && after.length && !ending(insert.at(-1)))
    insert[take - 1] += ending(dst[at + count - 1]) || "\n";
  if (!after.length) {
    const last = take ? insert : before;
    const eof = ending((start + take === src.length ? src : dst).at(-1));
    if (last.length && !!ending(last.at(-1)) !== !!eof)
      last[last.length - 1] = last[last.length - 1].replace(/\r?\n$/, "") + eof;
  }
  return before.join("") + insert.join("") + after.join("");
}

export function applyLineHunk(
  base: string,
  current: string,
  h: LineHunk,
  direction: "commit" | "rollback",
) {
  return direction === "commit"
    ? spliceRows(base, h.a, h.old.length, current, h.b, h.now.length)
    : spliceRows(current, h.b, h.now.length, base, h.a, h.old.length);
}

/** Map the same HEAD interval to an independent index. An overlapping staged
 * version is not implicit permission to replace it with the visible version. */
export function applyIndexHunk(
  base: string,
  staged: string,
  current: string,
  h: LineHunk,
  direction: "commit" | "rollback",
): string | null {
  if (staged === base)
    return direction === "commit" ? applyLineHunk(base, current, h, direction) : staged;
  if (staged === current)
    return direction === "rollback" ? applyLineHunk(base, current, h, direction) : staged;
  const stagedHunks = lineHunks(base, staged);
  // No displayed blocks can mean either an EOL-only difference or a document
  // beyond the comparison budget. Never guess offsets in the latter case.
  if (!stagedHunks.length && staged.replace(/\r\n/g, "\n") !== base.replace(/\r\n/g, "\n"))
    return null;
  let at = h.a;
  for (const s of stagedHunks) {
    if (
      s.a === h.a &&
      h.old.length === s.old.length &&
      s.now.length === h.now.length &&
      s.now.every((line, i) => line === h.now[i]) &&
      s.addLF === h.addLF
    ) {
      if (applyLineHunk(base, staged, s, "commit") !== applyLineHunk(base, current, h, "commit"))
        return null;
      return direction === "commit" ? staged : applyLineHunk(base, staged, s, "rollback");
    }
    if (s.a + s.old.length <= h.a && s.a !== h.a) at += s.now.length - s.old.length;
    else if (s.a < h.a + h.old.length || s.a === h.a) return null;
  }
  if (direction === "rollback") return staged;
  const original = rows(base),
    target = rows(staged);
  // A hidden, staged CRLF conversion inside the selected rows is also user
  // data. The only implicit separator change allowed is at a moved EOF.
  for (let i = 0; i < h.old.length; i++) {
    const a = original[h.a + i],
      b = target[at + i];
    if (a === b) continue;
    if (
      a === undefined ||
      b === undefined ||
      (h.a + i + 1 === original.length) === (at + i + 1 === target.length) ||
      !!ending(a) === !!ending(b) ||
      a.replace(/\r?\n$/, "") !== b.replace(/\r?\n$/, "")
    )
      return null;
  }
  const merged = spliceRows(staged, at, h.old.length, current, h.b, h.now.length);
  // An unterminated empty final row has no representation. Refuse ambiguous
  // combinations rather than silently dropping that row from the index.
  return rows(merged).length === target.length - h.old.length + h.now.length ? merged : null;
}
