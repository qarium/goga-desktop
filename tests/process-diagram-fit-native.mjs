// Real Electron geometry: the drawing must fit the pane, not the outer window.
// Read the displayed card, connector and insertion-button bounds, not CSS transforms.
import assert from "node:assert/strict";

function stages(size) {
  const rows = [{ name: "start", parents: [] }];
  if (size === "small")
    return [...rows, { name: "finish", parents: ["start"] }];
  const next = (name, parents = [rows.at(-1).name]) =>
    rows.push({ name, parents });
  if (size === "long") {
    for (let i = 1; i <= 14; i++) next("n" + i);
    next("finish");
    return rows;
  }
  if (size === "mixed") {
    for (const name of ["pre1", "pre2", "pre3", "pre4", "fork"]) next(name);
    next("laneA");
    next("laneB", ["fork"]);
    next("join", ["laneA", "laneB"]);
    for (const name of ["post1", "post2", "post3", "post4", "finish"])
      next(name);
    return rows;
  }
  let prev = ["start"];
  for (let level = 0; level < 6; level++) {
    const next = Array.from(
      { length: 6 },
      (_, lane) => `stage_${level}_${lane}`,
    );
    next.forEach((name, i) =>
      rows.push({ name, parents: [prev[i % prev.length]] }),
    );
    prev = next;
  }
  return [...rows, { name: "finish", parents: prev }];
}

export function fixturePipeline(size) {
  return (
    "name: Diagram fixture\n---\n" +
    stages(size)
      .map(
        ({ name, parents }) =>
          `- name: ${name}\n  title: Stage ${name}\n  prompt: Inspect\n` +
          (size === "long" ? "" : `  depends_on: [${parents.join(", ")}]`),
      )
      .join("\n")
  );
}

async function visualBounds(pane) {
  return pane.evaluate(async (el) => {
    // ResizeObserver and the renderer may need a frame each.
    for (let i = 0; i < 3; i++)
      await new Promise((done) => requestAnimationFrame(done));
    const rect = el.getBoundingClientRect();
    const cards = [...el.querySelectorAll(".ps-stage-node")];
    const edges = [...el.querySelectorAll("path[marker-end]")];
    const controls = [...el.querySelectorAll(".ps-drop-slot")];
    const nodes = cards.map((card) => ({
      id: card.querySelector(".ps-node-title b").textContent,
      rect: card.getBoundingClientRect(),
    }));
    // Read the actual curve and transform into the same display coordinates
    // as the cards. A scaled-down SVG detached from the HTML cards is not a fit.
    const ports = edges.map((path) => {
      const matrix = path.getScreenCTM();
      const from = path.getPointAtLength(0).matrixTransform(matrix);
      const to = path
        .getPointAtLength(path.getTotalLength())
        .matrixTransform(matrix);
      const atPort = (point) => {
        for (const side of ["left", "right"]) {
          const node = nodes.find(({ rect }) => {
            const tolerance = Math.max(2, rect.width * 0.035);
            return (
              Math.abs(point.y - (rect.top + rect.height / 2)) <= tolerance &&
              Math.abs(point.x - rect[side]) <= tolerance
            );
          });
          if (node) return { id: node.id, side };
        }
        return { id: "?", side: "?" };
      };
      return [atPort(from), atPort(to)];
    });
    const links = ports.map(([a, b]) => a.id + "→" + b.id).sort();
    const bounds = [...cards, ...edges, ...controls].map((node) =>
      node.getBoundingClientRect(),
    );
    return {
      width: rect.width,
      height: rect.height,
      left: Math.min(...bounds.map((b) => b.left)) - rect.left,
      right: rect.right - Math.max(...bounds.map((b) => b.right)),
      top: Math.min(...bounds.map((b) => b.top)) - rect.top,
      bottom: rect.bottom - Math.max(...bounds.map((b) => b.bottom)),
      overflow: [
        el.scrollWidth - el.clientWidth,
        el.scrollHeight - el.clientHeight,
      ],
      screenBottom: window.innerHeight - rect.bottom,
      screenRight: window.innerWidth - rect.right,
      ports,
      drawnWidth:
        Math.max(...bounds.map((b) => b.right)) -
        Math.min(...bounds.map((b) => b.left)),
      nodeWidth: cards[0].getBoundingClientRect().width,
      centers: Object.fromEntries(
        nodes.map(({ id, rect: r }) => [
          id,
          { x: r.left + r.width / 2, y: r.top + r.height / 2 },
        ]),
      ),
      nodes: cards.length,
      edges: edges.length,
      links,
    };
  });
}

function assertFits(g, size) {
  const graph = stages(size);
  assert.equal(g.nodes, graph.length);
  assert.equal(
    g.edges,
    graph.reduce((n, s) => n + s.parents.length, 0),
  );
  assert.deepEqual(
    g.links,
    graph
      .flatMap((s) => s.parents.map((parent) => parent + "→" + s.name))
      .sort(),
    "Every visible connector must meet the correct scaled stage ports",
  );
  const evidence = JSON.stringify(g);
  assert.ok(
    Math.min(g.top, g.left, g.bottom, g.right) >= 7,
    size + " graph/links/insertion controls lack a visible margin: " + evidence,
  );
  assert.ok(
    Math.abs(g.left - g.right) <= 5 && Math.abs(g.top - g.bottom) <= 5,
    size + " drawing not centered: " + evidence,
  );
  assert.ok(
    Math.max(...g.overflow) <= 1 &&
      Math.min(g.screenBottom, g.screenRight) >= -1,
    size + " clipped pane or unnecessary scroll: " + evidence,
  );
}

function checkTopology(g, size, mustFold = false) {
  const { centers: c } = g;
  const sameRow = (a, b) => Math.abs(c[a].y - c[b].y) < 2;
  if (size === "small") {
    assert.ok(
      sameRow("start", "finish") && c.finish.x > c.start.x,
      "A short chain should remain on one readable line",
    );
  }
  if (size === "long") {
    let sawReverse = false,
      turns = 0;
    for (const [from, to] of g.ports) {
      if (sameRow(from.id, to.id)) {
        const reverse = c[from.id].x > c[to.id].x;
        sawReverse ||= reverse;
        assert.deepEqual(
          [from.side, to.side],
          reverse ? ["left", "right"] : ["right", "left"],
          "Arrows should follow the reading direction on row " +
            from.id +
            " → " +
            to.id,
        );
      } else {
        turns++;
        assert.ok(
          c[to.id].y > c[from.id].y,
          "Sequential rows must flow downward",
        );
        assert.equal(
          from.side,
          to.side,
          "A turn should connect two ports on the same side",
        );
      }
    }
    if (mustFold)
      assert.ok(
        turns && sawReverse,
        "A long chain must continue in the opposite direction on the next row",
      );
  }
  if (size === "mixed") {
    assert.ok(sameRow("fork", "join"), "The fork and join must stay together");
    assert.ok(
      Math.abs(c.laneA.x - c.laneB.x) < 2 && !sameRow("laneA", "laneB"),
      "Parallel branches should be at the same rank on distinct lanes",
    );
    assert.ok(
      (c.fork.x - c.laneA.x) * (c.join.x - c.laneA.x) < 0,
      "Branch lanes must stay between fork and join",
    );
    if (mustFold)
      assert.ok(
        ["start", "pre1", "post4", "finish"].some((id) => !sameRow(id, "fork")),
        "A wide mixed pipeline must still wrap the linear prefix and/or tail",
      );
  }
  if (size === "large") {
    assert.ok(
      sameRow("start", "finish"),
      "Do not cut inside six parallel lanes",
    );
    for (let lane = 0; lane < 6; lane++) {
      for (let level = 1; level < 6; level++) {
        const prev = "stage_" + (level - 1) + "_" + lane,
          cur = "stage_" + level + "_" + lane;
        assert.ok(
          c[cur].x > c[prev].x && sameRow(prev, cur),
          "A parallel lane must not be cut or sent backward through another row: " +
            cur,
        );
      }
    }
  }
}

async function dragOnReverseRow(page, pane) {
  await page.setViewportSize({ width: 980, height: 680 });
  await page
    .getByRole("button", { name: "Expand Diagram", exact: true })
    .click();
  const g = await visualBounds(pane);
  const [from, to] = g.ports.find(
    ([a, b]) => a.side === "left" && b.side === "right",
  );
  const body = page.locator("body");
  const card = (id) =>
    pane
      .locator(".ps-stage-node")
      .filter({
        has: page
          .locator(".ps-node-title b")
          .filter({ hasText: new RegExp("^" + id + "$") }),
      });
  // The incoming side of an RTL card is its right half. Move a nonadjacent
  // stage there with a real pointer gesture, not a programmatic drop event.
  const ids = stages("long").map((r) => r.name);
  const moving = ids.find((id) => id !== from.id && id !== to.id);
  const r = await card(to.id).boundingBox();
  await card(moving).dragTo(card(to.id), {
    targetPosition: {
      x: Math.floor(r.width * 0.76),
      y: Math.floor(r.height * 0.55),
    },
  });
  const source = JSON.parse(await page.locator("#source").textContent());
  const expected = ids.filter((id) => id !== moving);
  expected.splice(expected.indexOf(to.id), 0, moving);
  assert.deepEqual(
    Array.from(source.pipeline.text.matchAll(/^- name: (\w+)$/gm), (m) => m[1]),
    expected,
    "Dropping on the right half of an RTL stage should insert before it",
  );
  assert.equal(await body.getAttribute("data-edit-count"), "1");
}

export async function verifyDiagramFit(page) {
  const origin = page.url();
  const viewport = page.viewportSize();
  const pane = page.locator('[data-kind="process-graph"]');
  try {
    for (const size of ["small", "long", "mixed", "large"]) {
      await page.setViewportSize({ width: 980, height: 680 });
      const url = new URL(origin);
      url.searchParams.set("fit", size);
      await page.goto(url.href);
      await pane.locator(".ps-stage-node").first().waitFor();
      const compact = await visualBounds(pane);
      const priorScroll =
        size === "large"
          ? await pane.evaluate(async (el) => {
              el.scrollLeft = 120;
              await new Promise((done) => requestAnimationFrame(done));
              return el.scrollLeft;
            })
          : 0;
      if (size === "large")
        assert.ok(priorScroll > 0, "Compact large graph scrolls");
      const turn = page.getByRole("button", {
        name: "Expand Diagram",
        exact: true,
      });
      await turn.click();
      const full = await visualBounds(pane);
      if (size === "long")
        assert.ok(
          Object.values(full.centers).some(
            (p) => Math.abs(p.y - full.centers.start.y) > 3,
          ),
          "Expand should wrap a linear 16-stage pipeline, not shrink the entire chain into one row",
        );
      assertFits(full, size);
      checkTopology(full, size, true);
      const singleRowLimit =
        (full.width * compact.nodeWidth) / compact.drawnWidth;
      if (size === "long" || size === "mixed") {
        assert.ok(
          full.nodeWidth > singleRowLimit * 1.2,
          "Wrapping must make the cards visibly larger than the entire unwrapped graph: " +
            JSON.stringify({ size, singleRowLimit, actual: full.nodeWidth }),
        );
      } else
        assert.ok(
          size === "small"
            ? full.nodeWidth > compact.nodeWidth + 1
            : full.nodeWidth < compact.nodeWidth - 1,
          "Expand should scale " +
            size +
            " graph, not only the container: " +
            JSON.stringify({ compact, full }),
        );
      // A sidebar can change just the available workspace, without firing a
      // window resize. Exercise that separately from resizing the whole window.
      const workspace = page.locator("#available-workspace");
      await workspace.evaluate((el) => {
        el.style.width = "630px";
      });
      const withSidebar = await visualBounds(pane);
      assertFits(withSidebar, size);
      checkTopology(withSidebar, size);
      assert.ok(
        size === "long" || size === "mixed"
          ? withSidebar.width < full.width
          : withSidebar.nodeWidth < full.nodeWidth - 1,
        "Fit must follow the available pane width, even when the window size is unchanged",
      );
      await workspace.evaluate((el) => {
        el.style.removeProperty("width");
      });
      for (const v of [
        { width: 610, height: 720 },
        { width: 1230, height: 390 },
      ]) {
        await page.setViewportSize(v);
        const resized = await visualBounds(pane);
        assertFits(resized, size);
        checkTopology(resized, size);
        assert.ok(
          size === "long" || size === "mixed"
            ? Math.abs(full.height - resized.height) > 1 ||
                Math.abs(full.width - resized.width) > 1
            : Math.abs(full.nodeWidth - resized.nodeWidth) > 1,
          "Fit must react to resize: " + JSON.stringify({ full, resized }),
        );
      }
      await pane.getByRole("button", { name: /^finish Stage finish/ }).click();
      assert.equal(
        await pane
          .getByRole("button", { name: /^finish Stage finish/ })
          .getAttribute("aria-pressed"),
        "true",
      );
      await page.keyboard.press("Escape");
      await turn.waitFor();
      const restored = await visualBounds(pane);
      assert.equal(
        await pane.evaluate((el) => el.scrollLeft),
        priorScroll,
        "Escape restores the compact graph's former position",
      );
      assert.ok(
        Math.abs(restored.nodeWidth - compact.nodeWidth) < 1,
        size + " graph retains its normal card size after Escape",
      );
      assert.equal(
        await page.locator("body").getAttribute("data-edit-count"),
        null,
      );
      assert.equal(
        JSON.parse(await page.locator("#source").textContent()).pipeline.text,
        fixturePipeline(size),
        "Layout changes and stage selection must never rewrite the source file",
      );
      if (size === "long") await dragOnReverseRow(page, pane);
      console.log(
        "Diagram fit:",
        JSON.stringify({
          size,
          nodes: full.nodes,
          edges: full.edges,
          viewport: [full.width, full.height],
          nativeCardWidth: compact.nodeWidth,
          fittedCardWidth: full.nodeWidth,
          singleRowLimit: Math.round(singleRowLimit * 10) / 10,
        }),
      );
    }
  } finally {
    await page.setViewportSize(viewport ?? { width: 980, height: 750 });
    await page.goto(origin);
  }
}
