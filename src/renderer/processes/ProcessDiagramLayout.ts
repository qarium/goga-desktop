type Point = { x: number; y: number };
type Size = { width: number; height: number };
export type FoldedDiagram = Size & {
  nodes: ReadonlyMap<string, Point & { row: number; direction: 1 | -1 }>;
  edge(from: string, to: string): { d: string; slot: Point };
  slot(after: string | null, before: string | null): Point;
};
interface Geometry {
  graph(): {
    width?: number;
    height?: number;
    marginx?: number;
    marginy?: number;
  };
  nodes(): string[];
  node(id: string): Point & Size;
  edges(): { v: string; w: string }[];
  edge(edge: { v: string; w: string }): { points?: readonly Point[] };
}
type Span = {
  first: number;
  last: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
};
type Candidate = Size & { rows: Span[] };
type Route = { d: string; slot: Point };
const GAP = 66,
  SLOT = 25,
  END_GAP = 4;
const unchanged = () => null;
const middle = (a: Point, b: Point): Point => ({
  x: (a.x + b.x) / 2,
  y: (a.y + b.y) / 2,
});
const svg = (points: Point[]) =>
  points.map((p, i) => (i === 0 ? "M" : "L") + p.x + " " + p.y).join(" ");
const merge = (row: Span, block: Span) => {
  row.last = block.last;
  row.right = block.right;
  row.top = Math.min(row.top, block.top);
  row.bottom = Math.max(row.bottom, block.bottom);
};

// Space the 19px insertion controls independently of how many edges share a
// port. Keep every handle on its own real edge, never on top of a card.
function insertionPositions() {
  type Box = { left: number; right: number; top: number; bottom: number };
  const bins = new Map<string, Box[]>(),
    cell = (n: number) => Math.floor(n / 128);
  const reserve = (p: Point, halfWidth: number, halfHeight: number) => {
    const b = {
      left: p.x - halfWidth,
      right: p.x + halfWidth,
      top: p.y - halfHeight,
      bottom: p.y + halfHeight,
    };
    for (let x = cell(b.left); x <= cell(b.right); x++)
      for (let y = cell(b.top); y <= cell(b.bottom); y++) {
        const key = x + ":" + y;
        if (!bins.has(key)) bins.set(key, []);
        bins.get(key)!.push(b);
      }
  };
  const free = (p: Point) =>
    !(bins.get(cell(p.x) + ":" + cell(p.y)) ?? []).some(
      (b) => b.left < p.x && p.x < b.right && b.top < p.y && p.y < b.bottom,
    );
  return {
    reserve,
    place: (preferred: Point, route: Point[]) => {
      let p = preferred;
      if (!free(p)) {
        const segments = route
          .slice(1)
          .map((b, i) => ({
            a: route[i],
            b,
            length: Math.hypot(b.x - route[i].x, b.y - route[i].y),
          }))
          .sort((a, b) => b.length - a.length);
        search: for (const { a, b, length } of segments) {
          if (!length) continue;
          for (let offset = 0; offset <= length / 2; offset += 10) {
            for (const k of offset === 0
              ? [0.5]
              : [0.5 - offset / length, 0.5 + offset / length]) {
              const q = { x: a.x + (b.x - a.x) * k, y: a.y + (b.y - a.y) * k };
              if (free(q)) {
                p = q;
                break search;
              }
            }
          }
        }
      }
      reserve(p, 21, 21);
      return p;
    },
  };
}

/** The graph is the already-laid-out LR graph. Measure the alternatives once;
 * resizing compares bounding boxes, and only the winning layout is routed. */
export function prepareProcessDiagramLayout(
  graph: Geometry,
): (available: Size) => FoldedDiagram | null {
  const ids = graph.nodes(),
    original = graph.graph();
  if (ids.length <= 3 || !original.width || !original.height) return unchanged;
  const buckets = new Map<number, string[]>();
  for (const id of ids) {
    const { x, y } = graph.node(id);
    if (!Number.isFinite(x) || !Number.isFinite(y)) return unchanged;
    if (!buckets.has(x)) buckets.set(x, []);
    buckets.get(x)!.push(id);
  }
  const cols = [...buckets.keys()]
    .sort((a, b) => a - b)
    .map((x) => buckets.get(x)!);
  const rank = new Map<string, number>();
  const bands: Span[] = cols.map((group, i) => {
    const band = {
      first: i,
      last: i,
      left: Infinity,
      right: -Infinity,
      top: Infinity,
      bottom: -Infinity,
    };
    for (const id of group) {
      rank.set(id, i);
      const n = graph.node(id);
      band.left = Math.min(band.left, n.x - n.width / 2);
      band.right = Math.max(band.right, n.x + n.width / 2);
      band.top = Math.min(band.top, n.y - n.height / 2);
      band.bottom = Math.max(band.bottom, n.y + n.height / 2);
    }
    return band;
  });
  const ins = new Map<string, number>(),
    outs = new Map<string, number>();
  const frontier = new Int32Array(cols.length),
    edges = graph.edges();
  for (const e of edges) {
    const a = rank.get(e.v)!,
      b = rank.get(e.w)!;
    if (!(a < b)) return unchanged; // cycle, self edge, or unsupported rank layout
    frontier[a]++;
    frontier[b]--;
    outs.set(e.v, (outs.get(e.v) ?? 0) + 1);
    ins.set(e.w, (ins.get(e.w) ?? 0) + 1);
    if (b - a > 1) {
      // Dagre can route a shortcut outside the card bounds. The whole edge
      // belongs to one atomic block; include its bypass lane in that block.
      for (const p of graph.edge(e).points ?? []) {
        bands[a].top = Math.min(bands[a].top, p.y - 12);
        bands[a].bottom = Math.max(bands[a].bottom, p.y + 12);
      }
    }
  }
  // Treat extra roots/leaves as connected to virtual entry/exit nodes:
  // a legal seam has every root on its left and every leaf on its right.
  // Between these bounds each weak component must contribute an edge, so a
  // disconnected graph cannot falsely yield a single-edge frontier.
  let lastRoot = 0,
    firstLeaf = cols.length - 1;
  for (const id of ids) {
    if (!ins.has(id)) lastRoot = Math.max(lastRoot, rank.get(id)!);
    if (!outs.has(id)) firstLeaf = Math.min(firstLeaf, rank.get(id)!);
  }
  const blocks: Span[] = [];
  let active = 0,
    current: Span | null = null;
  for (let i = 0; i < cols.length; i++) {
    if (!current) current = { ...bands[i] };
    else merge(current, bands[i]);
    active += frontier[i];
    // A boundary must be crossed by exactly one edge across the entire DAG,
    // not merely by one edge between neighbouring ranks.
    if (
      i === cols.length - 1 ||
      (i >= lastRoot &&
        i < firstLeaf &&
        active === 1 &&
        cols[i].length === 1 &&
        cols[i + 1].length === 1 &&
        outs.get(cols[i][0]) === 1 &&
        ins.get(cols[i + 1][0]) === 1)
    ) {
      blocks.push(current);
      current = null;
    }
  }
  if (blocks.length === 1) return unchanged;

  const xGutter = Math.max(39, original.marginx ?? 0),
    yGutter = Math.max(5, original.marginy ?? 0);
  const min = blocks.reduce((v, b) => Math.max(v, b.last - b.first + 1), 1),
    max = cols.length - 1;
  const widths = new Set<number>();
  // Examine every width for ordinary diagrams. For very large graphs cover
  // small widths exactly and the remaining range at most 8% apart.
  for (
    let k = min;
    k <= max;
    k = cols.length <= 192 || k < 96 ? k + 1 : Math.ceil(k * 1.08)
  )
    widths.add(k);
  widths.add(max);
  const candidates: Candidate[] = [];
  for (const capacity of widths) {
    const rows: Span[] = [];
    for (const block of blocks) {
      const row = rows[rows.length - 1];
      if (row && block.last - row.first + 1 <= capacity) merge(row, block);
      else rows.push({ ...block });
    }
    if (rows.length < 2) continue;
    const width =
      2 * xGutter + rows.reduce((v, r) => Math.max(v, r.right - r.left), 0);
    const height =
      2 * yGutter +
      (rows.length - 1) * GAP +
      rows.reduce((v, r) => v + r.bottom - r.top, 0);
    candidates.push({ width, height, rows });
  }

  function draw(candidate: Candidate): FoldedDiagram {
    const { width, height, rows } = candidate;
    const nodes = new Map<string, Point & { row: number; direction: 1 | -1 }>();
    const transforms: ((p: Point) => Point)[] = [];
    let y = yGutter;
    rows.forEach((r, row) => {
      const direction = row % 2 === 0 ? 1 : -1;
      const originX = direction === 1 ? xGutter : width - xGutter,
        originY = y;
      const map = (p: Point) => ({
        x: originX + direction * (p.x - r.left),
        y: originY + (p.y - r.top),
      });
      transforms.push(map);
      for (let col = r.first; col <= r.last; col++)
        for (const id of cols[col])
          nodes.set(id, { ...map(graph.node(id)), row, direction });
      y += r.bottom - r.top + GAP;
    });
    const terminalSlot = (id: string, after: boolean) => {
      const n = nodes.get(id)!;
      return {
        x:
          n.x +
          n.direction * (after ? 1 : -1) * (graph.node(id).width / 2 + SLOT),
        y: n.y,
      };
    };
    const handles = insertionPositions();
    for (const [id, n] of nodes) {
      const { width: w, height: h } = graph.node(id);
      handles.reserve(n, w / 2 + 10, h / 2 + 10);
      if (!ins.has(id)) handles.reserve(terminalSlot(id, false), 21, 21);
      if (!outs.has(id)) handles.reserve(terminalSlot(id, true), 21, 21);
    }
    const routes = new Map<string, Map<string, Route>>();
    for (const e of edges) {
      const a = nodes.get(e.v)!,
        b = nodes.get(e.w)!;
      const start = {
        x: a.x + (a.direction * graph.node(e.v).width) / 2,
        y: a.y,
      };
      const end = {
        x: b.x - b.direction * (graph.node(e.w).width / 2 + END_GAP),
        y: b.y,
      };
      let points: Point[], slot: Point;
      if (a.row !== b.row) {
        const x = a.direction === 1 ? width - xGutter + SLOT : xGutter - SLOT;
        points = [start, { x, y: start.y }, { x, y: end.y }, end];
        slot = { x, y: (start.y + end.y) / 2 };
      } else {
        const long = rank.get(e.w)! - rank.get(e.v)! > 1;
        const lane = long
          ? (graph.edge(e).points ?? []).slice(1, -1).map(transforms[a.row])
          : [];
        const firstX = lane[0]?.x ?? (a.x + b.x) / 2;
        const lastX = lane[lane.length - 1]?.x ?? firstX;
        points = [
          start,
          { x: firstX, y: start.y },
          ...lane,
          { x: lastX, y: end.y },
          end,
        ];
        if (lane.length > 1) slot = lane[Math.floor(lane.length / 2)];
        else if ((outs.get(e.v) ?? 0) > 1)
          slot = middle(points[points.length - 2], end);
        else if ((ins.get(e.w) ?? 0) > 1) slot = middle(start, points[1]);
        else slot = middle(points[1], points[points.length - 2]);
      }
      if (!routes.has(e.v)) routes.set(e.v, new Map());
      routes
        .get(e.v)!
        .set(e.w, { d: svg(points), slot: handles.place(slot, points) });
    }
    const edge = (from: string, to: string) => routes.get(from)!.get(to)!;
    return {
      width,
      height,
      nodes,
      edge,
      slot: (after, before) => {
        if (after !== null && before !== null) return edge(after, before).slot;
        const id = after ?? before;
        if (id === null) return { x: xGutter, y: yGutter };
        return terminalSlot(id, after !== null);
      },
    };
  }
  let last: Candidate | null = null,
    layout: FoldedDiagram | null = null;
  return ({ width, height }) => {
    if (!(width > 0 && height > 0)) return null;
    let best: Candidate | null = null,
      scale = Math.min(width / original.width!, height / original.height!);
    for (const c of candidates) {
      const next = Math.min(width / c.width, height / c.height);
      if (
        next > scale + 1e-9 ||
        (Math.abs(next - scale) < 1e-9 &&
          best !== null &&
          c.rows.length < best.rows.length)
      ) {
        best = c;
        scale = next;
      }
    }
    if (!best) return null;
    if (best !== last) {
      layout = draw(best);
      last = best;
    }
    return layout;
  };
}
