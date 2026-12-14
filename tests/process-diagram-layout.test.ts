import dagre from "@dagrejs/dagre";
import { describe, expect, it } from "vitest";
import { prepareProcessDiagramLayout } from "../src/renderer/processes/ProcessDiagramLayout";

const chain = (length: number, prefix = "s") =>
  Array.from({ length: length - 1 }, (_, i): [string, string] => [
    prefix + i,
    prefix + (i + 1),
  ]);
function graph(edges: [string, string][]) {
  const g = new dagre.graphlib.Graph()
    .setGraph({
      rankdir: "LR",
      ranksep: 84,
      nodesep: 38,
      marginx: 39,
      marginy: 5,
    })
    .setDefaultEdgeLabel(() => ({}));
  for (const [a, b] of edges) {
    for (const id of [a, b]) g.setNode(id, { width: 205, height: 78 });
    g.setEdge(a, b);
  }
  dagre.layout(g);
  return g;
}
const size = { width: 1000, height: 620 };
describe("expanded Processes diagram layout", () => {
  it("keeps a short chain on one line even in a narrow viewport", () => {
    expect(
      prepareProcessDiagramLayout(graph(chain(3)))({ width: 260, height: 900 }),
    ).toBeNull();
  });
  it("uses larger cards in serpentine rows but restores LR on a wide, short viewport", () => {
    const g = graph(chain(18)),
      choose = prepareProcessDiagramLayout(g),
      layout = choose(size)!;
    expect(layout).not.toBeNull();
    expect(
      Math.min(size.width / layout.width, size.height / layout.height),
    ).toBeGreaterThan(size.width / g.graph().width!);
    const rowNumbers = [...layout.nodes.values()].map((n) => n.row);
    expect(Math.max(...rowNumbers)).toBeGreaterThan(0);
    for (const [a, b] of chain(18)) {
      const source = layout.nodes.get(a)!,
        dest = layout.nodes.get(b)!;
      expect(source.direction).toBe(source.row % 2 === 0 ? 1 : -1);
      const slot = layout.slot(a, b);
      expect(layout.edge(a, b).slot).toEqual(slot);
      expect(layout.edge(a, b).d).not.toContain("NaN");
      if (source.row === dest.row) {
        expect((dest.x - source.x) * source.direction).toBeGreaterThan(205);
        expect(slot.y).toBe(source.y);
      } else {
        expect(dest.row).toBe(source.row + 1);
        expect(dest.y).toBeGreaterThan(source.y);
        expect((slot.x - source.x) * source.direction).toBeGreaterThan(205 / 2);
        expect((slot.x - dest.x) * source.direction).toBeGreaterThan(205 / 2);
        expect(slot.y).toBeGreaterThan(source.y);
        expect(slot.y).toBeLessThan(dest.y);
      }
    }
    for (const [id, p] of layout.nodes) {
      expect(p.x - 102.5).toBeGreaterThanOrEqual(0);
      expect(p.x + 102.5).toBeLessThanOrEqual(layout.width);
      expect(p.y - 39).toBeGreaterThanOrEqual(0);
      expect(p.y + 39).toBeLessThanOrEqual(layout.height);
      if (id === "s0")
        expect(layout.slot(null, id).x).toBeLessThan(p.x - 102.5);
      if (id === "s17")
        expect((layout.slot(id, null).x - p.x) * p.direction).toBeGreaterThan(
          102.5,
        );
    }
    expect(choose({ width: 15000, height: 95 })).toBeNull();
    expect(choose(size)?.width).toBe(layout.width);
  });
  it("keeps the whole fork through the join, including a shortcut over intermediate ranks", () => {
    const g = graph([
      ...chain(6),
      ["s5", "fork"],
      ["fork", "short"],
      ["fork", "long1"],
      ["long1", "long2"],
      ["long2", "long3"],
      ["short", "join"],
      ["long3", "join"],
      ["join", "after0"],
      ...chain(8, "after"),
    ]);
    const result = prepareProcessDiagramLayout(g)(size)!;
    expect(result).not.toBeNull();
    const ids = ["fork", "short", "long1", "long2", "long3", "join"];
    expect(new Set(ids.map((id) => result.nodes.get(id)!.row)).size).toBe(1);
    expect(result.nodes.get("s0")!.row).not.toBe(
      result.nodes.get("after7")!.row,
    );
    for (const { v, w } of g.edges())
      expect(result.edge(v, w).d.length).toBeGreaterThan(0);
    expect(result.slot("fork", "short")).not.toEqual(
      result.slot("fork", "long1"),
    );
    expect(result.slot("short", "join")).not.toEqual(
      result.slot("long3", "join"),
    );
  });
  it("folds the prefix before a fork with multiple leaves, keeping both complete branches together", () => {
    const g = graph([
      ...chain(12),
      ["s11", "fork"],
      ["fork", "leaf"],
      ["fork", "deep0"],
      ...chain(4, "deep"),
    ]);
    const folded = prepareProcessDiagramLayout(g)(size);
    expect(folded).not.toBeNull();
    const n = folded!.nodes;
    expect(n.get("s0")!.row).toBeLessThan(n.get("fork")!.row);
    for (const id of ["leaf", "deep0", "deep1", "deep2", "deep3"])
      expect(n.get(id)!.row).toBe(n.get("fork")!.row);
  });

  it("folds a long suffix after a multi-root join without splitting either input", () => {
    const g = graph([
      ...chain(4, "deep"),
      ["deep3", "join"],
      ["other-root", "join"],
      ["join", "s0"],
      ...chain(12),
    ]);
    const folded = prepareProcessDiagramLayout(g)(size);
    expect(folded).not.toBeNull();
    const n = folded!.nodes;
    for (const id of ["other-root", "deep0", "deep1", "deep2", "deep3"])
      expect(n.get(id)!.row).toBe(n.get("join")!.row);
    expect(n.get("s11")!.row).toBeGreaterThan(n.get("join")!.row);
  });
  it("keeps insertion buttons independently clickable where two forks feed the same two joins", () => {
    const g = graph([
      ...chain(6),
      ["s5", "fork"],
      ["fork", "a"],
      ["fork", "b"],
      ["a", "c"],
      ["a", "d"],
      ["b", "c"],
      ["b", "d"],
      ["c", "join"],
      ["d", "join"],
      ["join", "t0"],
      ...chain(8, "t"),
    ]);
    const layout = prepareProcessDiagramLayout(g)(size)!;
    expect(layout).not.toBeNull();
    const slots = g.edges().map(({ v, w }) => {
      const { d, slot } = layout.edge(v, w);
      const points = d
        .split(/[ML]/)
        .slice(1)
        .map((s) => s.trim().split(/ +/).map(Number));
      const distance = Math.min(
        ...points.slice(1).map(([x, y], i) => {
          const [a, b] = points[i],
            dx = x - a,
            dy = y - b;
          const k = Math.max(
            0,
            Math.min(
              1,
              ((slot.x - a) * dx + (slot.y - b) * dy) /
                (dx * dx + dy * dy || 1),
            ),
          );
          return Math.hypot(slot.x - a - k * dx, slot.y - b - k * dy);
        }),
      );
      expect(distance).toBeLessThan(0.01);
      for (const n of layout.nodes.values())
        expect(
          Math.abs(slot.x - n.x) >= 102.5 + 9 ||
            Math.abs(slot.y - n.y) >= 39 + 9,
        ).toBe(true);
      return slot;
    });
    for (let i = 0; i < slots.length; i++)
      for (let j = i + 1; j < slots.length; j++)
        expect(
          Math.hypot(slots[i].x - slots[j].x, slots[i].y - slots[j].y),
        ).toBeGreaterThanOrEqual(20);
  });
  it("leaves undividable, disconnected or cyclic graphs unchanged", () => {
    const cases: [string, string][][] = [
      [
        ["a", "b"],
        ["a", "c"],
        ["b", "d"],
        ["c", "d"],
      ],
      [...chain(8), ["s0", "other-leaf"]],
      [...chain(8), ["z", "zz"]],
      [...chain(8), ["s4", "s1"]],
    ];
    for (const edges of cases)
      expect(prepareProcessDiagramLayout(graph(edges))(size)).toBeNull();
  });
});
