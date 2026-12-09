import { describe, expect, test } from "bun:test";
import { layoutOf, nodeStateOf, NODE, tokenIndex, tokensSignature } from "./tech-tree.js";

const item = (id, column, row, extra = {}) => ({
  id,
  title: `title ${id}`,
  type: "task",
  status: "open",
  priority: 2,
  parent: null,
  column,
  row,
  waitsFor: [],
  modes: [],
  ...extra,
});
const graph = (items, edges = []) => ({ project: "p", items, edges, steps: [], heldSteps: [] });
const tok = (key, lane, node = null, state = "running") => ({ key, lane, node, state });

describe("layoutOf", () => {
  test("places a node by column and row", () => {
    const { nodes } = layoutOf(graph([item("a", 0, 0), item("b", 1, 0), item("c", 1, 1)]));
    const at = (id) => nodes.find((node) => node.item.id === id);
    expect(at("b").x).toBeGreaterThan(at("a").x + NODE.width);
    expect(at("c").y).toBeGreaterThan(at("b").y + NODE.height);
    expect(at("a").y).toBe(at("b").y);
  });

  test("a line runs from the prerequisite's right edge to the task's left edge", () => {
    const { nodes, links } = layoutOf(
      graph(
        [item("a", 0, 0), item("b", 1, 0, { waitsFor: ["a"] })],
        [{ item: "b", dependsOn: "a" }],
      ),
    );
    const [link] = links;
    const [a, b] = nodes;
    expect(link.points[0]).toEqual([a.x + a.width, a.y + a.height / 2]);
    expect(link.points.at(-1)).toEqual([b.x, b.y + b.height / 2]);
  });

  test("a line to an item that is not a node is dropped", () => {
    const { links } = layoutOf(graph([item("b", 1, 0)], [{ item: "b", dependsOn: "gone" }]));
    expect(links).toEqual([]);
  });

  test("an epic with tasks is a frame around them, and its slot is packed away", () => {
    const epic = item("e", 0, 0, { type: "epic" });
    const out = layoutOf(
      graph([epic, item("a", 0, 1, { parent: "e" }), item("b", 1, 0, { parent: "e" })]),
    );
    expect(out.nodes.map((node) => node.item.id)).toEqual(["a", "b"]);
    const [frame] = out.frames;
    expect(frame.epic.id).toBe("e");
    expect(frame.hue).toMatch(/^ansi\d+$/);
    for (const node of out.nodes) {
      expect(node.x).toBeGreaterThan(frame.x);
      expect(node.x + node.width).toBeLessThan(frame.x + frame.width);
      expect(node.y).toBeGreaterThan(frame.y);
      expect(node.y + node.height).toBeLessThan(frame.y + frame.height);
    }
    // Packed: the first drawn column is the picture's first column.
    expect(out.nodes[0].x).toBeLessThan(frame.x + 20);
  });

  // herdr's theme has no colour by an invented name, and a frame drawn with
  // one failed the whole window ("expected a string, got nil").
  test("every epic frame takes a colour the theme has, stable per epic", () => {
    const epics = Array.from({ length: 12 }, (_, i) => `ep-${i}`);
    const items = epics.flatMap((id, i) => [
      item(id, 0, i * 2, { type: "epic" }),
      item(`${id}-t`, 0, i * 2 + 1, { parent: id }),
    ]);
    const first = layoutOf(graph(items)).frames;
    expect(first).toHaveLength(12);
    for (const frame of first) expect(frame.hue).toMatch(/^ansi([1-9]|1[0-4])$/);
    const again = layoutOf(graph(items.slice(2))).frames;
    for (const frame of again)
      expect(frame.hue).toBe(first.find((f) => f.epic.id === frame.epic.id).hue);
  });

  test("an epic with no task in the graph stays a node", () => {
    const out = layoutOf(graph([item("e", 0, 0, { type: "epic" })]));
    expect(out.nodes).toHaveLength(1);
    expect(out.frames).toEqual([]);
  });

  test("an epic's tasks stand together in a column", () => {
    const out = layoutOf(
      graph([
        item("e", 0, 0, { type: "epic" }),
        item("a", 1, 0, { parent: "e" }),
        item("x", 1, 1),
        item("b", 1, 2, { parent: "e" }),
      ]),
    );
    const order = out.nodes.map((node) => node.item.id);
    expect(order.indexOf("x")).toBeGreaterThan(order.indexOf("b"));
  });

  test("an empty graph has no nodes", () => {
    expect(layoutOf(graph([]))).toMatchObject({ nodes: [], links: [], frames: [] });
  });
});

describe("nodeStateOf", () => {
  test("a task waiting for another is locked", () => {
    expect(nodeStateOf(item("a", 0, 0, { waitsFor: ["z"] }), undefined).locked).toBe(true);
    expect(nodeStateOf(item("a", 0, 0), undefined).locked).toBe(false);
  });

  test("an in-progress task names the block its token stands at", () => {
    const state = nodeStateOf(item("a", 0, 0, { status: "in_progress" }), tok("a", "review", "r"));
    expect(state).toMatchObject({ active: true, step: "r" });
  });

  test("a token at no block names its lane; no token names nothing", () => {
    expect(nodeStateOf(item("a", 0, 0), tok("a", "queue")).step).toBe("queue");
    expect(nodeStateOf(item("a", 0, 0, { status: "in_progress" }), undefined).step).toBeNull();
  });

  test("a scope deciding one of the item's steps marks the node scoped", () => {
    expect(nodeStateOf(item("a", 0, 0, { modes: [] }), undefined).scoped).toBe(false);
    expect(
      nodeStateOf(item("a", 0, 0, { modes: [{ step: "author", mode: "on", scope: "ep" }] }), undefined)
        .scoped,
    ).toBe(true);
  });
});

describe("tokens", () => {
  test("the signature ignores order and state, and notices a move", () => {
    expect(tokensSignature([tok("a", "queue"), tok("b", "review", "r")])).toBe(
      tokensSignature([tok("b", "review", "r", "waiting"), tok("a", "queue")]),
    );
    expect(tokensSignature([tok("a", "queue")])).not.toBe(
      tokensSignature([tok("a", "authoring", "author")]),
    );
  });

  test("index by key", () => {
    expect(tokenIndex([tok("a", "queue")]).get("a").lane).toBe("queue");
  });
});
