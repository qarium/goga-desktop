/** Bounded, source-preserving line merge. A line includes its original
 * terminator, so unchanged regions survive byte for byte. No diff markers are
 * ever written and ambiguous repeated-line alignments require manual review. */
export type DraftMergeChunk =
  | { kind: "text"; text: string }
  | {
      kind: "conflict";
      line: number;
      base: string;
      mine: string;
      theirs: string;
    };
type Edit = { from: number; to: number; put: string[]; side: 0 | 1 };
const lines = (s: string) => s.match(/[^\n]*\n|[^\n]+$/g) ?? [];
function diff(base: string[], next: string[], side: 0 | 1): Edit[] {
  const n = base.length,
    m = next.length,
    w = m + 1,
    dp = new Uint16Array((n + 1) * w);
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--)
      dp[i * w + j] =
        base[i] === next[j]
          ? 1 + dp[(i + 1) * w + j + 1]
          : Math.max(dp[(i + 1) * w + j], dp[i * w + j + 1]);
  let i = 0,
    j = 0,
    active: Edit | undefined;
  const out: Edit[] = [];
  while (i < n || j < m) {
    if (i < n && j < m && base[i] === next[j]) {
      active = undefined;
      i++;
      j++;
      continue;
    }
    if (!active) {
      active = { from: i, to: i, put: [], side };
      out.push(active);
    }
    if (j < m && (i === n || dp[i * w + j + 1] >= dp[(i + 1) * w + j]))
      active.put.push(next[j++]);
    else active.to = ++i;
  }
  return out;
}
const touches = (a: Edit, b: Edit) => {
  if (a.from === a.to && b.from === b.to) return a.from === b.from;
  if (a.from === a.to) return b.from < a.from && a.from < b.to;
  if (b.from === b.to) return a.from < b.from && b.from < a.to;
  return a.from < b.to && b.from < a.to;
};
function rewrite(base: string[], start: number, end: number, edits: Edit[]) {
  let at = start,
    out = "";
  for (const edit of edits) {
    out += base.slice(at, edit.from).join("") + edit.put.join("");
    at = edit.to;
  }
  return out + base.slice(at, end).join("");
}
export function mergeDraftText(
  ancestor: string,
  mine: string,
  theirs: string,
): DraftMergeChunk[] {
  const text = (s: string): DraftMergeChunk[] => [{ kind: "text", text: s }];
  if (mine === theirs) return text(mine);
  if (ancestor === mine) return text(theirs);
  if (ancestor === theirs) return text(mine);
  const base = lines(ancestor),
    left = lines(mine),
    right = lines(theirs);
  const manual = (): DraftMergeChunk[] => [
    { kind: "conflict", line: 1, base: ancestor, mine, theirs },
  ];
  if (
    (base.length + 1) * (left.length + right.length + 2) > 300000 ||
    [base, left, right].some((v) => v.length > 1500)
  )
    return manual();
  const edits = [...diff(base, left, 0), ...diff(base, right, 1)].sort(
    (a, b) => a.from - b.from || a.to - b.to || a.side - b.side,
  );
  const repeats = new Map<string, number>();
  for (const s of base) repeats.set(s, (repeats.get(s) ?? 0) + 1);
  if (
    edits.some(
      (e) =>
        base.slice(e.from, e.to).some((s) => (repeats.get(s) ?? 0) > 1) ||
        e.put.some((s) => repeats.has(s)),
    )
  )
    return manual();
  const groups: Edit[][] = [];
  for (const e of edits) {
    const last = groups.at(-1);
    if (last?.some((x) => touches(e, x))) last.push(e);
    else groups.push([e]);
  }
  const chunks: DraftMergeChunk[] = [];
  let cursor = 0;
  for (const group of groups) {
    const start = group[0].from,
      end = Math.max(...group.map((e) => e.to));
    if (start < cursor) return manual();
    if (cursor < start)
      chunks.push({ kind: "text", text: base.slice(cursor, start).join("") });
    const l = group.filter((e) => e.side === 0),
      r = group.filter((e) => e.side === 1);
    const a = rewrite(base, start, end, l),
      b = rewrite(base, start, end, r);
    if (l.length && r.length && a !== b)
      chunks.push({
        kind: "conflict",
        line: start + 1,
        base: base.slice(start, end).join(""),
        mine: a,
        theirs: b,
      });
    else chunks.push({ kind: "text", text: l.length ? a : b });
    cursor = end;
  }
  if (cursor < base.length)
    chunks.push({ kind: "text", text: base.slice(cursor).join("") });
  return chunks;
}
