import { QUEUE } from "./pipeline.ts";
import { Option } from "effect";
import { addRoute, beltOf, rejoin } from "./pipeline-belt.ts";
import { insertedOn, COMMAND_KINDS, EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { describe, expect, it } from "@effect/vitest";
import {
  besideOf,
  type Box,
  drawingOf,
  labelWidth,
  layoutOf,
  type Point,
} from "./pipeline-layout.ts";

const branched = () => {
  const withRoute = addRoute(EXAMPLE_PIPELINES.worktree, "retry", "size>=3");
  return insertedOn(withRoute, { from: "retry", port: 2 }, "gate", undefined, {}, COMMAND_KINDS)
    .pipeline;
};

/** The review's approval led back to the start gate: a second back wire beside the returned one. */
const looped = () =>
  Option.getOrThrow(
    rejoin(EXAMPLE_PIPELINES.worktree, { from: "review", port: "exit:approved" }, "start"),
  );

const crosses = (a: Point, b: Point, box: Box): boolean => {
  const [x0, x1] = [Math.min(a[0], b[0]), Math.max(a[0], b[0])];
  const [y0, y1] = [Math.min(a[1], b[1]), Math.max(a[1], b[1])];
  return x1 > box.x && x0 < box.x + box.w && y1 > box.y && y0 < box.y + box.h;
};

describe("layoutOf", () => {
  for (const [name, pipeline, flow] of [
    ["worktree example", EXAMPLE_PIPELINES.worktree, "across"],
    ["branched", branched(), "across"],
    ["worktree example", EXAMPLE_PIPELINES.worktree, "down"],
    ["branched", branched(), "down"],
    ["looped", looped(), "across"],
    ["looped", looped(), "down"],
  ] as const) {
    it(`${name}, ${flow}: no wire runs through a block`, () => {
      const layout = layoutOf(beltOf(pipeline), flow);
      for (const { wire, points } of layout.wires) {
        for (const [id, box] of layout.boxes) {
          points
            .slice(1)
            .forEach((point, index) =>
              expect(
                crosses(points[index]!, point, box),
                `${wire.from}→${wire.to} runs through ${id}`,
              ).toBe(false),
            );
        }
      }
    });

    it(`${name}, ${flow}: no two wires put their label or their "+" at one place`, () => {
      const { wires } = layoutOf(beltOf(pipeline), flow);
      for (const at of [
        wires.map(({ anchor }) => anchor.join(",")),
        wires.map(({ plus }) => plus.join(",")),
      ])
        expect(new Set(at).size).toBe(at.length);
    });

    it(`${name}, ${flow}: a back wire runs past every block on a return lane of its own`, () => {
      const layout = layoutOf(beltOf(pipeline), flow);
      // The axis across the flow: y when it runs across, x when it runs down.
      const b = flow === "down" ? 0 : 1;
      const farthest = Math.max(
        ...[...layout.boxes.values()].map((box) =>
          flow === "down" ? box.x + box.w : box.y + box.h,
        ),
      );
      const lanes = layout.wires
        .filter(({ wire }) => wire.back)
        .map(({ points }) => Math.max(...points.map((point) => point[b])));
      expect(lanes.length).toBeGreaterThan(0);
      for (const lane of lanes) {
        expect(lane).toBeGreaterThan(farthest);
        expect(lane).toBeLessThan(flow === "down" ? layout.width : layout.height);
      }
      expect(new Set(lanes).size).toBe(lanes.length);
    });

    // The boxes the Foreman pane draws: a label is a 14px row centred on
    // its anchor when the flow runs down, and sits above the line across;
    // a "+" is 14px square on its point.
    it(`${name}, ${flow}: no "+" covers a label, another "+" or a block`, () => {
      const layout = layoutOf(beltOf(pipeline), flow);
      const square = ([x, y]: Point, size: number): Box => ({
        x: x - size / 2,
        y: y - size / 2,
        w: size,
        h: size,
      });
      const labels = layout.wires
        .filter(({ wire }) => wire.label !== "")
        .map(({ wire, anchor: [x, y] }) => {
          const w = labelWidth(wire.label);
          return {
            name: `label ${wire.label}`,
            box: {
              x: x - w / 2,
              y: flow === "down" ? y - 7 : y - 14,
              w,
              h: flow === "down" ? 14 : 13,
            },
          };
        });
      const pluses = layout.wires.map(({ wire, plus }) => ({
        name: `+ ${wire.from}/${wire.port}`,
        box: square(plus, 14),
      }));
      const blocks = [...layout.boxes].map(([id, box]) => ({ name: id, box }));
      const overlaps = (a: Box, b: Box) =>
        a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
      for (const plus of pluses)
        for (const other of [...labels, ...pluses, ...blocks])
          if (other !== plus)
            expect(overlaps(plus.box, other.box), `${plus.name} covers ${other.name}`).toBe(false);
    });
  }

  // Eleven blocks in ten columns, 40px more between layers than a bare wire needs so a wire queues 4 tokens, each as wide as its id and what sits beside it.
  // Each agent exit is a labelled wire, and the author's `already-done` label widens its gap.
  // The factory floor queues waiting tokens along a wire, back from the block it enters:
  // 4 tokens of 15px, plus a margin at each end.
  it("every forward wire is long enough to queue 4 tokens", () => {
    const layout = layoutOf(beltOf(EXAMPLE_PIPELINES.worktree), "across");
    for (const { wire, points } of layout.wires) {
      if (wire.back || wire.to === undefined || wire.to === QUEUE) continue;
      const length = points
        .slice(1)
        .reduce(
          (sum, [x, y], i) => sum + Math.abs(x - points[i]![0]) + Math.abs(y - points[i]![1]),
          0,
        );
      expect(length, `${wire.from}/${wire.port}`).toBeGreaterThanOrEqual(70);
    }
  });

  it("the example pipeline fits in about 1870px", () => {
    const layout = layoutOf(beltOf(EXAMPLE_PIPELINES.worktree), "across");
    expect(layout.width).toBeLessThan(1900);
  });
});

describe("besideOf", () => {
  const box: Box = { x: 100, y: 40, w: 100, h: 44 };

  it("floats a panel right of the block when it fits there", () => {
    expect(besideOf(box, 600, 300)).toEqual([212, 40]);
  });

  it("floats it left of a block near the drawing's right edge", () => {
    expect(besideOf({ ...box, x: 500 }, 600, 300)).toEqual([188, 40]);
  });

  it("floats it under the block when neither side has room, inside the drawing", () => {
    expect(besideOf(box, 350, 300)).toEqual([50, 96]);
  });
});

describe("drawingOf", () => {
  it("draws every block once, at its layout box, and survives JSON unchanged", () => {
    const pipeline = branched();
    const drawing = drawingOf(pipeline, "across");
    const layout = layoutOf(beltOf(pipeline), "across");
    expect(drawing.blocks.map((block) => block.id).sort()).toEqual(
      pipeline.nodes.map((node) => node.id).sort(),
    );
    for (const block of drawing.blocks) {
      const { x, y, w, h } = block;
      expect({ x, y, w, h }).toEqual(layout.boxes.get(block.id)!);
    }
    expect(JSON.parse(JSON.stringify(drawing))).toEqual(drawing);
  });

  it("draws a return to the queue as a stub that starts on its exit's edge", () => {
    const placed = rejoin(
      EXAMPLE_PIPELINES.worktree,
      { from: "review", port: "exit:approved" },
      QUEUE,
    ).pipe(
      Option.map((pipeline) => drawingOf(pipeline, "across")),
      Option.flatMap((drawing) =>
        Option.all({
          block: Option.fromNullishOr(drawing.blocks.find((one) => one.id === "review")),
          stub: Option.fromNullishOr(
            drawing.wires.find((wire) => wire.from === "review" && wire.port === "exit:approved"),
          ),
        }),
      ),
      Option.map(({ block, stub }) => {
        const [start] = stub.points;
        return {
          to: stub.to,
          points: stub.points.length,
          onEdge: start?.[0] === block.x + block.w,
          alongBlock: start !== undefined && start[1] >= block.y && start[1] <= block.y + block.h,
        };
      }),
    );
    expect(placed).toEqual(Option.some({ to: QUEUE, points: 2, onEdge: true, alongBlock: true }));
  });
});

describe("a land whose route goes on", () => {
  const onward = {
    nodes: [
      ...EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
        node.kind === "land"
          ? { ...node, exits: [{ id: "landed", name: "landed", to: "deployed" }] }
          : node,
      ),
      { kind: "done" as const, id: "deployed" },
    ],
  };

  it("draws its landed exit as a wire, in a belt layout and a positioned one", () => {
    for (const pipeline of [onward, { ...onward, positions: { deployed: { x: 2100, y: 40 } } }]) {
      const drawing = drawingOf(pipeline, "across");
      const land = drawing.blocks.find((block) => block.id === "land")!;
      const wire = drawing.wires.find((one) => one.from === "land" && one.port === "exit:landed")!;
      expect(wire.to).toBe("deployed");
      expect(wire.points[0]![0]).toBe(land.x + land.w);
    }
  });
});

describe("a drawing the operator positioned", () => {
  const positioned = {
    ...EXAMPLE_PIPELINES.checkout,
    positions: { climb: { x: 300, y: 260 } },
  };

  it("draws a positioned block where it stands, and every other block where its belt put it", () => {
    const free = drawingOf(positioned, "across");
    const belt = drawingOf(EXAMPLE_PIPELINES.checkout, "across");
    const climb = free.blocks.find((block) => block.id === "climb")!;
    expect([climb.x, climb.y]).toEqual([300, 260]);
    for (const id of ["queue", "author", "review"]) {
      const moved = free.blocks.find((block) => block.id === id)!;
      const stayed = belt.blocks.find((block) => block.id === id)!;
      expect([moved.x, moved.y], id).toEqual([stayed.x, stayed.y]);
    }
  });

  it("draws each wire from its exit dot to the target's input", () => {
    const drawing = drawingOf(positioned, "across");
    const review = drawing.blocks.find((block) => block.id === "review")!;
    const landGate = drawing.blocks.find((block) => block.id === "land-gate")!;
    const wire = drawing.wires.find(
      (one) => one.from === "review" && one.port === "exit:approved",
    )!;
    const [x, y] = wire.points[0]!;
    expect(x).toBe(review.x + review.w);
    expect(y).toBeGreaterThanOrEqual(review.y);
    expect(y).toBeLessThanOrEqual(review.y + review.h);
    expect(wire.points.at(-1)).toEqual([landGate.x, landGate.y + landGate.h / 2]);
  });

  it("lays a positioned drawing out down as well as across", () => {
    const drawing = drawingOf(positioned, "down");
    const climb = drawing.blocks.find((block) => block.id === "climb")!;
    const landGate = drawing.blocks.find((block) => block.id === "land-gate")!;
    expect([climb.x, climb.y]).toEqual([300, 260]);
    const wire = drawing.wires.find(
      (one) => one.from === "review" && one.port === "exit:approved",
    )!;
    expect(wire.points.at(-1)).toEqual([landGate.x + landGate.w / 2, landGate.y]);
  });

  it("draws a wire that runs back against the flow as a back wire", () => {
    const drawing = drawingOf(positioned, "across");
    // review stands right of the climb gate its returned exit leads to.
    const returned = drawing.wires.find(
      (wire) => wire.from === "review" && wire.port === "exit:returned",
    )!;
    expect(returned.back).toBe(true);
    expect(returned.points.length).toBeGreaterThan(4);
  });

  it("draws a drawing with no stored position exactly as the belt lays it out", () => {
    const belt = drawingOf(EXAMPLE_PIPELINES.checkout, "across");
    expect(drawingOf({ ...EXAMPLE_PIPELINES.checkout, positions: {} }, "across")).toEqual(belt);
    // A position left for a block the drawing no longer has changes nothing.
    expect(
      drawingOf({ ...EXAMPLE_PIPELINES.checkout, positions: { gone: { x: 9, y: 9 } } }, "across"),
    ).toEqual(belt);
  });
});

describe("an S drawing", () => {
  // The checkout example in two rows: left to right up to the author, then
  // down, then right to left back under it.
  const snake = {
    ...EXAMPLE_PIPELINES.checkout,
    positions: {
      queue: { x: 0, y: 0 },
      branch: { x: 160, y: 8 },
      retry: { x: 320, y: 0 },
      start: { x: 480, y: 0 },
      climb: { x: 480, y: 120 },
      author: { x: 680, y: 0 },
      "review-gate": { x: 680, y: 300 },
      review: { x: 440, y: 290 },
      "land-gate": { x: 220, y: 300 },
      land: { x: 40, y: 292 },
    },
  };
  const drawing = drawingOf(snake, "across");
  const block = (id: string) => drawing.blocks.find((one) => one.id === id)!;
  const wire = (from: string, port: string | number) =>
    drawing.wires.find((one) => one.from === from && one.port === port)!;

  it("runs the second row right to left with no back wire, each exit facing the block it leads to", () => {
    expect(drawing.wires.filter((one) => one.back).map((one) => `${one.from} ${one.port}`)).toEqual(
      ["review exit:returned"],
    );
    expect(
      ["queue", "author", "review-gate", "review", "land-gate"].map((id) => block(id).facing),
    ).toEqual(["right", "down", "left", "left", "left"]);
  });

  it("enters each block by the side that faces the wire", () => {
    const author = block("author");
    const reviewGate = block("review-gate");
    const down = wire("author", "exit:done");
    expect(down.points[0]![1]).toBe(author.y + author.h);
    expect(down.points.at(-1)).toEqual([reviewGate.x + reviewGate.w / 2, reviewGate.y]);
    const review = block("review");
    expect(wire("review-gate", "next").points.at(-1)).toEqual([
      review.x + review.w,
      review.y + review.h / 2,
    ]);
  });

  it("labels a wire that runs only left on its own stretch, not off its ends", () => {
    const approved = wire("review", "exit:approved");
    const landGate = block("land-gate");
    const review = block("review");
    expect(approved.anchor[0]).toBeGreaterThan(landGate.x + landGate.w);
    expect(approved.anchor[0]).toBeLessThan(review.x);
  });

  it("a turned block's exits leave from the side it was turned to, whatever its wires", () => {
    const turned = drawingOf({ ...snake, facings: { author: "up" } }, "across");
    const author = turned.blocks.find((one) => one.id === "author")!;
    expect([author.facing, author.turned]).toEqual(["up", true]);
    const done = turned.wires.find((one) => one.from === "author" && one.port === "exit:done")!;
    expect(done.points[0]![1]).toBe(author.y);
    expect(block("author").turned).toBeUndefined();
  });

  it("a turn alone, with no position, lays the belt's blocks out where the belt put them", () => {
    const belt = drawingOf(EXAMPLE_PIPELINES.checkout, "across");
    const turned = drawingOf(
      { ...EXAMPLE_PIPELINES.checkout, facings: { review: "down" } },
      "across",
    );
    expect(turned.blocks.map(({ id, x, y }) => [id, x, y])).toEqual(
      belt.blocks.map(({ id, x, y }) => [id, x, y]),
    );
    expect(turned.blocks.find((one) => one.id === "review")!.facing).toBe("down");
  });
});

describe("a block's size", () => {
  const blockOf = (pipeline: typeof EXAMPLE_PIPELINES.worktree, id: string) =>
    drawingOf(pipeline, "down").blocks.find((block) => block.id === id)!;
  const renamed = (from: string, to: string) => ({
    nodes: EXAMPLE_PIPELINES.worktree.nodes.map((node) => {
      const named = node.id === from ? { ...node, id: to } : node;
      return "next" in named && named.next === from ? { ...named, next: to } : named;
    }),
  });

  it("widens with its id, so the renderer never cuts a long one", () => {
    const short = blockOf(EXAMPLE_PIPELINES.worktree, "start");
    const long = blockOf(renamed("start", "start-for-authors"), "start-for-authors");
    expect(long.w).toBeGreaterThan(short.w);
    expect(long.w - short.w).toBeGreaterThanOrEqual("start-for-authors".length - "start".length);
  });

  it("keeps a gate's mode chip and a three-digit count beside the id", () => {
    const gate = blockOf(EXAMPLE_PIPELINES.worktree, "review-gate");
    const plain = blockOf(EXAMPLE_PIPELINES.worktree, "worktree");
    // Both ids are about as long, but only the gate draws a mode chip.
    expect(gate.w).toBeGreaterThan(plain.w + 20);
  });

  it("names a pull-request landing on its card", () => {
    const pipeline = {
      nodes: EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
        node.kind === "land" ? { ...node, how: "pull-request" as const } : node,
      ),
    };
    expect(blockOf(pipeline, "land").summary).toBe("opens a pull request");
  });
});
