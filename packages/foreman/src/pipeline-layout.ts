// Where a pipeline drawing puts each block and wire. Sizes follow from
// what each block shows (`sizeOf`), so the renderer measures nothing: a
// column is as wide as its widest block, a row as tall as its tallest, and a
// wire's route is a list of points that the view draws as a path.
import {
  type DrawnNode,
  type Drawing as PipelineDrawing,
  type Landing,
  positionsOf,
  facingsOf,
  type Facing,
  type Pipeline,
  QUEUE,
  splitTarget,
} from "./pipeline.ts";
import { coversOf } from "./composite.ts";
import { type Composites, exitsOf } from "./pipeline.ts";
import {
  type Belt,
  type BeltStub,
  type BeltWire,
  beltOf,
  type Cell,
  type Port,
  type Wire,
} from "./pipeline-belt.ts";
import type { DrawingView, Flow } from "./pipeline-view.ts";

export interface Box {
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
}

export type Point = readonly [number, number];

export interface PlacedWire {
  /** The wire, or a stub off a way out that ends at no block: `to` is then the queue, or none for a loose end. */
  readonly wire: Omit<BeltWire, "to"> & { readonly to: string | undefined };
  /** The corners of the wire's route, from the block it leaves to the block it enters. */
  readonly points: ReadonlyArray<Point>;
  /** Where the wire's label sits, and how wide it may draw there. */
  readonly anchor: Point;
  readonly room: number;
  /** Where an editor's "+" sits, to put a block on the wire: on the anchor across, beside the label down. */
  readonly plus: Point;
}

export interface Layout {
  readonly width: number;
  readonly height: number;
  /** Grid tracks: the widths of the columns with the gaps between them, and the same for rows. */
  readonly columnTracks: ReadonlyArray<number>;
  readonly rowTracks: ReadonlyArray<number>;
  readonly boxes: ReadonlyMap<string, Box>;
  readonly wires: ReadonlyArray<PlacedWire>;
  /** The side each block's exits leave from; absent in a belt layout, where every block faces the flow. */
  readonly facings?: ReadonlyMap<string, Facing>;
}

/**
 * A pipeline as a renderer draws it; the JSON shape is `DrawingView`. A
 * drawing the operator has positioned lays its blocks out freely; one with no
 * stored position is laid out by its belt, so an old file and a block an edit
 * just added still draw.
 */
export const drawingOf = (pipeline: PipelineDrawing, flow: Flow): DrawingView => {
  const layout = freeLayoutOf(pipeline, flow) ?? layoutOf(beltOf(pipeline), flow);
  return {
    flow,
    width: layout.width,
    height: layout.height,
    blocks: pipeline.nodes.flatMap((node) => {
      const box = layout.boxes.get(node.id);
      return box === undefined
        ? []
        : [
            {
              id: node.id,
              kind: node.kind,
              icon: KIND_ICON[node.kind],
              summary: summaryOf(node),
              facing: layout.facings?.get(node.id) ?? (flow === "down" ? "down" : "right"),
              ...(facingsOf(pipeline)[node.id] === undefined ? {} : { turned: true }),
              ...box,
            },
          ];
    }),
    wires: layout.wires.map(({ wire, points, anchor, plus }) => ({
      from: wire.from,
      port: wire.port,
      ...(wire.to === undefined ? {} : { to: wire.to }),
      label: wire.label,
      ...(wire.entry === undefined ? {} : { entry: wire.entry }),
      back: wire.back,
      points,
      anchor,
      plus,
    })),
  };
};

export const PAD = 12;
/** The gap between two lanes, which a lane wire runs down the middle of. */
const LANE_GAP = 40;
/** Along the flow between blocks; a wire holds 4 queued tokens (15px each on the factory floor) plus margins. */
const MIN_GAP = 74;
const STAGGER = 11;
/** How far apart a block's exits leave it when a flow runs across, enough for a label above each. */
const EXIT_SPACING = 30;
/** How deep the row of labels is that sits under a layer when the flow runs down. */
const LABEL_ROW = 20;
const LABEL_MAX = 84;
/** The '+' an editor draws on a wire, and the room it needs beside a label. */
const PLUS = 14;
const PLUS_ROOM = PLUS + 4;
/** How far apart the return lanes run past the last lane, one per back wire. */
const RETURN_SPACING = 10;
/** How far a return to the queue runs out from its exit before it ends. */
const RETURN_STUB = 28;

/**
 * How big a block draws before its exits widen it: gates and routers are chips,
 * the rest are cards. It is at least as wide as its kind's least width and as
 * what it shows: its id on the title row beside the kind's icon, a gate's mode
 * chip and a task count, and on a card its summary line. The renderer clips a
 * block to its box, so a box sized by kind alone cuts a long id short.
 */
export const sizeOf = (node: Cell["node"]): { readonly w: number; readonly h: number } => {
  const least = leastSizeOf(node.kind);
  const title =
    BLOCK_PAD * 2 +
    TITLE_ICON +
    TITLE_GAP +
    textWidth(node.id, TITLE_CHAR) +
    (node.kind === "gate" ? TITLE_GAP + MODE_CHIP : 0) +
    TITLE_GAP +
    TASK_COUNT;
  const summary = least.h >= CARD_H ? BLOCK_PAD * 2 + textWidth(summaryOf(node), SUMMARY_CHAR) : 0;
  return { w: Math.max(least.w, title, Math.min(summary, SUMMARY_MAX)), h: least.h };
};

/** A block's padding on each side, and the parts of its title row the pane draws beside the id. */
const BLOCK_PAD = 6;
const TITLE_ICON = 12;
const TITLE_GAP = 4;
/** A gate's mode chip, wide enough for its longest mode, `ask`. */
const MODE_CHIP = 24;
/** A task count of up to three digits. */
const TASK_COUNT = 18;
/** The width of one character of the 12px semibold title and of the 10px summary, rounded up so a measured line is never cut. */
const TITLE_CHAR = 6.8;
const SUMMARY_CHAR = 6;
/** A summary longer than this is cut instead of widening its card: a long filter or command would push every column apart. */
const SUMMARY_MAX = 200;
/** A block at least this tall is a card, which draws its summary under its title. */
const CARD_H = 40;

const textWidth = (text: string, perChar: number): number => Math.ceil(text.length * perChar);

const leastSizeOf = (kind: Cell["node"]["kind"]): { readonly w: number; readonly h: number } => {
  switch (kind) {
    case "source":
      return { w: 100, h: 44 };
    case "agent":
    case "command":
    case "check":
    case "park":
    case "composite":
      return { w: 114, h: 44 };
    case "land":
    case "done":
      return { w: 72, h: 44 };
    case "branch":
    case "worktree":
    case "router":
      return { w: kind === "router" ? 88 : 72, h: 28 };
    case "gate":
      return { w: 88, h: 28 };
  }
};

/** The width of a wire's label, which the gap before the next column must have room for. */
export const labelWidth = (label: string): number =>
  label === "" ? 0 : Math.min(LABEL_MAX, Math.ceil(label.length * 5.8) + 6);

/** A box in the flow's own axes: `a` runs the way work moves, `b` runs across the lanes. */
interface Span {
  readonly a: number;
  readonly b: number;
  readonly la: number;
  readonly lb: number;
}

/** A belt measured out in the flow's own axes: where each layer and lane starts and how big it is. */
interface Grid {
  readonly belt: Belt;
  readonly down: boolean;
  readonly cellOf: ReadonlyMap<string, Cell>;
  readonly laneWires: ReadonlyArray<Wire>;
  readonly spans: ReadonlyMap<string, Span>;
  readonly layerStart: ReadonlyArray<number>;
  readonly layerLength: ReadonlyArray<number>;
  readonly gap: ReadonlyArray<number>;
  readonly laneStart: ReadonlyArray<number>;
  readonly laneWidth: ReadonlyArray<number>;
  readonly laneGap: ReadonlyArray<number>;
}

/**
 * Lays a belt out in the flow's own axes and turns them into x and y at the
 * end. A belt column is a layer the work passes through, and a belt row is a
 * lane beside the others. A layer is as long as its longest block, a lane as
 * wide as its widest, and a block is wide enough for its exits to leave it
 * side by side.
 *
 * The flows differ only where labels go, because a label's text always runs
 * across the page. Across, a label sits above the level stretch that leaves
 * its block, so the gap after a layer must be as long as its widest label.
 * Down, the labels of a layer sit in one row just under it, each on its own
 * exit, so exits stand a label's width apart; a lane wire's label sits on the
 * lane, so the gap between two lanes must be as wide as the labels there.
 */
export const layoutOf = (belt: Belt, flow: Flow): Layout => {
  const grid = gridOf(belt, flow === "down");
  const { down, layerLength, gap, laneStart, laneWidth, laneGap } = grid;
  const trackOf = (sizes: ReadonlyArray<number>, gaps: ReadonlyArray<number>) =>
    sizes.flatMap((size, index) => (index < sizes.length - 1 ? [size, gaps[index]!] : [size]));
  const last = belt.rows - 1;
  const wires = [
    ...belt.wires.flatMap((wire, index) => placedWireOf(grid, wire, index)),
    ...belt.stubs.flatMap((stub) => placedStubOf(grid, stub)),
  ];
  // The drawing holds every block and every wire, a back wire's return lane included.
  const reach = (axis: 0 | 1) =>
    Math.max(0, ...wires.flatMap(({ points }) => points.map((point) => point[axis] + PAD)));
  const along =
    (grid.layerStart[belt.columns - 1] ?? PAD) + (layerLength[belt.columns - 1] ?? 0) + PAD;
  const beside = (laneStart[last] ?? PAD) + (laneWidth[last] ?? 0) + (laneGap[last] ?? 0) / 2 + PAD;
  const alongTracks = trackOf(layerLength, gap);
  const besideTracks = trackOf(laneWidth, laneGap);
  const width = Math.max(down ? beside : along, reach(0));
  const height = Math.max(down ? along : beside, reach(1));
  return {
    width,
    height,
    columnTracks: down ? besideTracks : alongTracks,
    rowTracks: down ? alongTracks : besideTracks,
    boxes: new Map(
      [...grid.spans].map(([id, { a, b, la, lb }]) => [
        id,
        down ? { x: b, y: a, w: lb, h: la } : { x: a, y: b, w: la, h: lb },
      ]),
    ),
    wires,
  };
};

/** The room a freely placed wire leaves between a block and its first turn. */
const FREE_TURN = 16;
/** The gap between two back wires' lanes, and between the blocks and the first lane. */
const FREE_LANE_GAP = 12;
const FREE_LANE_START = 20;
/** How far a way out that ends at no block runs before it stops. */
const FREE_STUB = 28;

/** One way out of a block: its port, the word it shows, and where it leads, if anywhere. */
interface WayOut {
  readonly port: Port;
  readonly label: string;
  readonly to: string | undefined;
}

/** Every way out of a block, in the order it declares them, a return included. */
const waysOut = (node: DrawnNode): ReadonlyArray<WayOut> => {
  switch (node.kind) {
    case "source":
    case "gate":
    case "branch":
    case "worktree":
      return [{ port: "next", label: "", to: node.next }];
    case "agent":
    case "command":
    case "check":
    case "land":
      return exitsOf(node).map((exit) => ({
        port: `exit:${exit.name}` as const,
        label: exit.name,
        to: exit.to,
      }));
    case "composite":
      return node.exits.map((exit) => ({
        port: `exit:${exit.id}` as const,
        label: exit.id,
        to: exit.to,
      }));
    case "router":
      return [
        ...node.routes.map((route, at) => ({ port: at, label: route.when, to: route.to })),
        { port: "else" as const, label: "else", to: node.else },
      ];
    case "done":
    case "park":
      return [];
  }
};

/**
 * A drawing the operator has put blocks in, laid out where they stand: each
 * block with a stored position at it, and each without one where its belt
 * put it. Each block faces a side, and its exits leave from that side: the
 * side the operator turned it to, else the side toward the blocks its forward
 * wires lead to, so a row that runs back the other way, as in an S, needs no
 * extra step. A wire enters its target by the side that faces it, turning at
 * most twice; one that runs back, or has no side facing it, takes a lane
 * below (across) or beside (down) the blocks. Nothing here is stored but the
 * positions and turns: the rest follows from the blocks and their exits.
 *
 * Nothing when the drawing stores no position and no turn, so every reader
 * that should keep the belt layout keeps it.
 */
export const freeLayoutOf = (pipeline: PipelineDrawing, flow: Flow): Layout | undefined => {
  const positions = positionsOf(pipeline);
  const turned = facingsOf(pipeline);
  // A stale entry for a block the drawing no longer has is no position at all.
  if (
    !pipeline.nodes.some(
      (node) => positions[node.id] !== undefined || turned[node.id] !== undefined,
    )
  ) {
    return undefined;
  }
  const down = flow === "down";
  const belt = beltOf(pipeline);
  const fallback = layoutOf(belt, flow);
  const boxes = new Map(
    pipeline.nodes.flatMap((node) => {
      const box = fallback.boxes.get(node.id);
      if (box === undefined) return [];
      const at = positions[node.id];
      return [[node.id, at === undefined ? box : { ...box, x: at.x, y: at.y }] as const];
    }),
  );
  const facings = facingsIn(belt, boxes, turned, down ? "down" : "right");
  const exits = new Map(pipeline.nodes.map((node) => [node.id, waysOut(node)] as const));
  const exitPoint = (id: string, port: Port): Point | undefined => {
    const box = boxes.get(id);
    const ways = exits.get(id) ?? [];
    const at = ways.findIndex((way) => way.port === port);
    if (box === undefined || at < 0 || ways.length === 0) return undefined;
    return onSide(box, facings.get(id) ?? "right", (at + 1) / (ways.length + 1));
  };
  const source = pipeline.nodes.find((node) => node.kind === "source");
  // The side a wire that runs back enters by, as the belt layout draws it.
  const backEntry = (id: string): Point | undefined => {
    if (id === QUEUE) {
      const box = source === undefined ? undefined : boxes.get(source.id);
      return box === undefined
        ? undefined
        : down
          ? [box.x, box.y + box.h / 2]
          : [box.x + box.w / 2, box.y];
    }
    const box = boxes.get(splitTarget(id)[0]);
    return box === undefined
      ? undefined
      : down
        ? [box.x + box.w / 2, box.y]
        : [box.x, box.y + box.h / 2];
  };
  const maxAcross = Math.max(
    PAD,
    ...[...boxes.values()].map((box) => (down ? box.x + box.w : box.y + box.h)),
  );
  const backRoute = (
    out: Point,
    facing: Facing,
    into: Point,
    lane: number,
  ): ReadonlyArray<Point> => {
    const laneAt = maxAcross + FREE_LANE_START + FREE_LANE_GAP * lane;
    const [dx, dy] = STEP[facing];
    const clear: Point = [out[0] + dx * FREE_TURN, out[1] + dy * FREE_TURN];
    return down
      ? [
          out,
          clear,
          [laneAt, clear[1]],
          [laneAt, into[1] - FREE_TURN],
          [into[0], into[1] - FREE_TURN],
          into,
        ]
      : [
          out,
          clear,
          [clear[0], laneAt],
          [Math.max(0, into[0] - FREE_TURN), laneAt],
          [Math.max(0, into[0] - FREE_TURN), into[1]],
          into,
        ];
  };
  let backs = 0;
  const wires: Array<PlacedWire> = [];
  for (const wire of belt.wires) {
    const out = exitPoint(wire.from, wire.port);
    const facing = facings.get(wire.from) ?? "right";
    const target = wire.to === QUEUE ? undefined : boxes.get(splitTarget(wire.to)[0]);
    const ahead =
      wire.back || out === undefined || target === undefined
        ? undefined
        : routeAhead(out, facing, target);
    const into = ahead === undefined ? backEntry(wire.to) : undefined;
    if (out === undefined || (ahead === undefined && into === undefined)) continue;
    const back = ahead === undefined;
    const points = dedupe(ahead ?? backRoute(out, facing, into!, backs++));
    const label = down ? middleOfLongest(points) : anchorOf(points).anchor;
    wires.push({
      wire: { ...wire, back },
      points,
      anchor: label,
      room: down ? 0 : anchorOf(points).room,
      plus: label,
    });
  }
  for (const stub of belt.stubs) {
    const out = exitPoint(stub.from, stub.port);
    if (out === undefined) continue;
    const [dx, dy] = STEP[facings.get(stub.from) ?? "right"];
    const end: Point = [out[0] + dx * FREE_STUB, out[1] + dy * FREE_STUB];
    const points = [out, end];
    const middle: Point = [(out[0] + end[0]) / 2, (out[1] + end[1]) / 2];
    wires.push({
      wire: { from: stub.from, port: stub.port, to: stub.to, label: stub.label, back: false },
      points,
      anchor: middle,
      room: FREE_STUB,
      plus: middle,
    });
  }
  return {
    facings,
    width: Math.max(
      PAD,
      ...[...boxes.values()].map((box) => box.x + box.w + PAD),
      ...wires.flatMap(({ points }) => points.map(([x]) => x + PAD)),
    ),
    height: Math.max(
      PAD,
      ...[...boxes.values()].map((box) => box.y + box.h + PAD),
      ...wires.flatMap(({ points }) => points.map(([, y]) => y + PAD)),
    ),
    columnTracks: [],
    rowTracks: [],
    boxes,
    wires,
  };
};

const gridOf = (belt: Belt, down: boolean): Grid => {
  const cellOf = new Map(belt.cells.map((cell) => [cell.node.id, cell]));
  const lengths = new Map(belt.cells.map((cell) => [cell.node.id, lengthsOf(belt, cell, down)]));
  const lengthOf = (cell: Cell) => lengths.get(cell.node.id)!;
  const laneWires = belt.wires.filter((wire) => onLane(belt, cellOf, wire));

  const layerLength = Array.from({ length: belt.columns }, (_, column) =>
    Math.max(
      0,
      ...belt.cells.filter((cell) => cell.column === column).map((cell) => lengthOf(cell).la),
    ),
  );
  const laneWidth = Array.from({ length: belt.rows }, (_, row) =>
    Math.max(0, ...belt.cells.filter((cell) => cell.row === row).map((cell) => lengthOf(cell).lb)),
  );
  const laneGap = laneWidth.map((_, row) =>
    Math.max(
      LANE_GAP,
      ...(down ? laneWires : [])
        .filter((wire) => laneIndexOf(cellOf, wire) === row)
        .map((wire) => labelWidth(wire.label) + 16),
    ),
  );
  const gap = layerLength.map((_, column) =>
    down ? gapDown(belt, column, laneWires) : gapAcross(belt, column, cellOf),
  );
  const startsOf = (sizes: ReadonlyArray<number>, gaps: ReadonlyArray<number>) =>
    sizes.reduce<Array<number>>(
      (starts, size, index) => [
        ...starts,
        index === 0 ? PAD : starts[index - 1]! + sizes[index - 1]! + gaps[index - 1]!,
      ],
      [],
    );
  const layerStart = startsOf(layerLength, gap);
  const laneStart = startsOf(laneWidth, laneGap);
  const spans = new Map(
    belt.cells.map((cell): [string, Span] => {
      const { la, lb } = lengthOf(cell);
      return [
        cell.node.id,
        {
          a: layerStart[cell.column]! + (layerLength[cell.column]! - la) / 2,
          b: laneStart[cell.row]! + (laneWidth[cell.row]! - lb) / 2,
          la,
          lb,
        },
      ];
    }),
  );
  return {
    belt,
    down,
    cellOf,
    laneWires,
    spans,
    layerStart,
    layerLength,
    gap,
    laneStart,
    laneWidth,
    laneGap,
  };
};

/** A block's lengths in the flow's axes, wide enough across for each of several exits to have its slot. */
const lengthsOf = (
  belt: Belt,
  cell: Cell,
  down: boolean,
): { readonly la: number; readonly lb: number } => {
  const { w, h } = sizeOf(cell.node);
  const leaving = wiresLeaving(belt, cell.node.id);
  const exits = leaving.length > 1 ? leaving.reduce((sum, wire) => sum + slotOf(wire, down), 0) : 0;
  return down ? { la: h, lb: Math.max(w, exits) } : { la: w, lb: Math.max(h, exits) };
};

/** A block's exits, wires and returns alike, so each keeps its own slot along the block. */
const wiresLeaving = (belt: Belt, id: string): ReadonlyArray<BeltStub | Wire> => [
  ...belt.wires.filter((wire) => wire.from === id),
  ...belt.stubs.filter((stub) => stub.from === id),
];

/**
 * The room an exit takes across its block: down, its label stands on the exit
 * with its "+" beside it, so their widths.
 */
const slotOf = (exit: { readonly label: string }, down: boolean) =>
  down
    ? Math.max(EXIT_SPACING, labelWidth(exit.label) + 12 + (exit.label === "" ? 0 : PLUS_ROOM))
    : EXIT_SPACING;

/**
 * The stub a way out that ends at no block draws: its slot leads out to a
 * short run, so the way out has a handle to drag.
 */
const placedStubOf = (grid: Grid, ret: BeltStub): ReadonlyArray<PlacedWire> => {
  const { down, spans } = grid;
  const span = spans.get(ret.from);
  if (span === undefined) return [];
  const b0 = exitOf(grid, ret, span);
  const edge = span.a + span.la;
  const at = (a: number): Point => (down ? [b0, a] : [a, b0]);
  const middle = at(edge + RETURN_STUB / 2);
  return [
    {
      wire: { from: ret.from, port: ret.port, to: ret.to, label: ret.label, back: false },
      points: [at(edge), at(edge + RETURN_STUB)],
      anchor: middle,
      room: RETURN_STUB,
      plus: middle,
    },
  ];
};

/** A wire runs on a lane when a block stands in its own row between its two ends. */
const onLane = (belt: Belt, cellOf: ReadonlyMap<string, Cell>, wire: Wire) => {
  const from = cellOf.get(wire.from);
  const to = cellOf.get(wire.to);
  return (
    from !== undefined &&
    to !== undefined &&
    belt.cells.some(
      (cell) => cell.column > from.column && cell.column < to.column && cell.row === to.row,
    )
  );
};

/** The gap a lane wire runs in: the one before its row when it climbs to an earlier row, else the one after. */
const laneIndexOf = (cellOf: ReadonlyMap<string, Cell>, wire: Wire) => {
  const from = cellOf.get(wire.from)!;
  return cellOf.get(wire.to)!.row < from.row ? from.row - 1 : from.row;
};

/**
 * A wire's route from its exit to the middle of the block it enters, turning
 * just before the next layer. A lane wire turns onto its lane there instead,
 * and off it just before the layer it enters.
 */
const placedWireOf = (grid: Grid, wire: BeltWire, index: number): ReadonlyArray<PlacedWire> => {
  const { belt, down, cellOf, spans, layerStart, layerLength, gap, laneStart, laneWidth, laneGap } =
    grid;
  const from = cellOf.get(wire.from);
  const to = cellOf.get(wire.to);
  const fromSpan = spans.get(wire.from);
  const toSpan = spans.get(wire.to);
  if (from === undefined || to === undefined || fromSpan === undefined || toSpan === undefined)
    return [];
  const b0 = exitOf(grid, wire, fromSpan);
  const b1 = toSpan.b + toSpan.lb / 2;
  const out: Point = [fromSpan.a + fromSpan.la, b0];
  const into: Point = [toSpan.a, b1];
  const k = belt.wires
    .filter((other) => cellOf.get(other.from)?.column === from.column)
    .indexOf(wire);
  // The start of the next layer, or where it would start after the last one.
  const next = layerStart[from.column]! + layerLength[from.column]! + gap[from.column]!;
  const a1 = next - 12 - STAGGER * (k % 4);
  const a2 = layerStart[to.column]! - 12 - STAGGER * (index % 3);
  const lane = grid.laneWires.includes(wire);
  const laneB =
    (to.row < from.row
      ? laneStart[from.row]! - laneGap[from.row - 1]! / 2
      : laneStart[from.row]! + laneWidth[from.row]! + laneGap[from.row]! / 2) +
    ((index % 3) - 1) * 5;
  // A back wire runs out past the last lane, back along a return lane of its
  // own, and in again just before the layer it enters.
  const last = belt.rows - 1;
  const returnB =
    laneStart[last]! +
    laneWidth[last]! +
    laneGap[last]! / 2 +
    5 +
    RETURN_SPACING * (belt.wires.filter((other) => other.back).indexOf(wire) + 1);
  const route: ReadonlyArray<Point> = wire.back
    ? [out, [a1, b0], [a1, returnB], [a2, returnB], [a2, b1], into]
    : lane
      ? [out, [a1, b0], [a1, laneB], [a2, laneB], [a2, b1], into]
      : [out, [a1, b0], [a1, b1], into];
  const points = dedupe(route.map(([a, b]) => (down ? [b, a] : [a, b])));
  if (!down) {
    const across = anchorOf(points);
    // Across, a label sits above its stretch, so the "+" hangs just under it.
    const [x, y] = across.anchor;
    const plus: Point = wire.label === "" ? middleOfLongest(points) : [x, y + PLUS / 2 + 2];
    return [{ wire, points, ...across, plus }];
  }
  if (lane) {
    const middle = (a1 + a2) / 2;
    return [
      {
        wire,
        points,
        anchor: [laneB, middle],
        room: laneGap[laneIndexOf(cellOf, wire)]! - 16,
        plus: [laneB, middle + (wire.label === "" ? 0 : LABEL_ROW)],
      },
    ];
  }
  const row = layerStart[from.column]! + grid.layerLength[from.column]! + LABEL_ROW / 2;
  const half = labelWidth(wire.label) / 2;
  return [
    {
      wire,
      points,
      anchor: [b0, row],
      room: labelWidth(wire.label),
      plus: [half === 0 ? b0 : b0 + half + 4 + PLUS / 2, row],
    },
  ];
};

/** Where a wire leaves its block across the flow: the middle of its slot, with the slots centred on the block. */
const exitOf = (grid: Grid, exit: Pick<Wire, "from" | "port">, span: Span): number => {
  const siblings = wiresLeaving(grid.belt, exit.from);
  const slots = siblings.map((other) => slotOf(other, grid.down));
  const at = siblings.findIndex((other) => other.port === exit.port);
  const sum = (sizes: ReadonlyArray<number>) => sizes.reduce((total, size) => total + size, 0);
  return span.b + (span.lb - sum(slots)) / 2 + sum(slots.slice(0, at)) + slots[at]! / 2;
};

/**
 * Across, the gap after a layer holds the widest label of the wires that leave
 * it: those that go on to a later layer, and the back wires.
 */
const gapAcross = (belt: Belt, column: number, cellOf: ReadonlyMap<string, Cell>): number => {
  const leaving = belt.wires.filter(
    (wire) =>
      cellOf.get(wire.from)?.column === column &&
      (wire.back || (cellOf.get(wire.to)?.column ?? -1) > column),
  );
  return Math.max(
    MIN_GAP,
    ...leaving.map((wire) => labelWidth(wire.label) + 18 + STAGGER * (leaving.length - 1)),
  );
};

/**
 * Down, the gap after a layer holds the row of labels, then the staggered
 * turns of the wires that leave the layer and of the lane wires that enter
 * the next, so no turn runs through a label.
 */
const gapDown = (belt: Belt, column: number, laneWires: ReadonlyArray<Wire>): number => {
  const columnOf = new Map(belt.cells.map((cell) => [cell.node.id, cell.column]));
  const leaving = belt.wires.filter((wire) => columnOf.get(wire.from) === column).length;
  const entering = belt.wires.flatMap((wire, index) =>
    laneWires.includes(wire) && columnOf.get(wire.to) === column + 1 ? [index % 3] : [],
  );
  const stagger = Math.max(Math.min(leaving - 1, 3), ...entering, 0);
  return Math.max(MIN_GAP, LABEL_ROW + 16 + STAGGER * stagger);
};

/** One step out of a block's side, in drawing coordinates. */
const STEP: Record<Facing, Point> = { right: [1, 0], down: [0, 1], left: [-1, 0], up: [0, -1] };

/** How far past a block's edge a wire must start before it counts as ahead of it. */
const AHEAD = 8;

const centreOf = (box: Box): Point => [box.x + box.w / 2, box.y + box.h / 2];

/** The point `along` (0 to 1) of the way down or across `box`'s side `facing`. */
const onSide = (box: Box, facing: Facing, along: number): Point => {
  switch (facing) {
    case "right":
      return [box.x + box.w, box.y + box.h * along];
    case "left":
      return [box.x, box.y + box.h * along];
    case "down":
      return [box.x + box.w * along, box.y + box.h];
    case "up":
      return [box.x + box.w * along, box.y];
  }
};

/**
 * The side each block faces: the one the operator turned it to, else the one
 * toward the middle of the blocks its forward wires lead to, else `flow`'s.
 * A wire that runs back (a review sending work to its author) does not turn
 * its block, so a loop still reads as a line with a return under it.
 */
const facingsIn = (
  belt: Belt,
  boxes: ReadonlyMap<string, Box>,
  turned: Readonly<Record<string, Facing>>,
  flow: Facing,
): ReadonlyMap<string, Facing> =>
  new Map(
    [...boxes].map(([id, box]) => {
      const stored = turned[id];
      if (stored !== undefined) return [id, stored] as const;
      const [cx, cy] = centreOf(box);
      let [sx, sy] = [0, 0];
      for (const wire of belt.wires) {
        if (wire.from !== id || wire.back || wire.to === QUEUE) continue;
        const target = boxes.get(splitTarget(wire.to)[0]);
        if (target === undefined) continue;
        const [tx, ty] = centreOf(target);
        sx += tx - cx;
        sy += ty - cy;
      }
      if (sx === 0 && sy === 0) return [id, flow] as const;
      // A tie goes to the flow's own axis.
      const level = flow === "down" ? Math.abs(sx) > Math.abs(sy) : Math.abs(sx) >= Math.abs(sy);
      const facing: Facing = level ? (sx > 0 ? "right" : "left") : sy > 0 ? "down" : "up";
      return [id, facing] as const;
    }),
  );

/**
 * The route from an exit at `out`, leaving its block toward `facing`, into
 * `target` by the side that faces it: straight on into the near side with
 * one jog when the target lies ahead along the exit's axis, else round one
 * corner into the target's top, bottom or flank when its middle lies ahead.
 * Nothing when the target is behind the exit: that wire takes the back lane.
 */
const routeAhead = (out: Point, facing: Facing, target: Box): ReadonlyArray<Point> | undefined => {
  const [dx, dy] = STEP[facing];
  const level = dy === 0;
  // In the exit's own axes: `a` runs the way the exit leaves, `b` across it.
  const a = (point: Point) => (level ? point[0] * dx : point[1] * dy);
  const point = (along: number, across: number): Point =>
    level ? [along * dx, across] : [across, along * dy];
  const [oa, ob] = [a(out), level ? out[1] : out[0]];
  const nearA = level
    ? dx > 0
      ? target.x
      : -(target.x + target.w)
    : dy > 0
      ? target.y
      : -(target.y + target.h);
  const [ca, cb] = level
    ? [a(centreOf(target)), centreOf(target)[1]]
    : [a(centreOf(target)), centreOf(target)[0]];
  if (nearA > oa + AHEAD) {
    const middle = (oa + nearA) / 2;
    return [out, point(middle, ob), point(middle, cb), point(nearA, cb)];
  }
  if (ca <= oa + AHEAD) return undefined;
  const [low, high] = level ? [target.y, target.y + target.h] : [target.x, target.x + target.w];
  if (low > ob + AHEAD) return [out, point(ca, ob), point(ca, low)];
  if (high < ob - AHEAD) return [out, point(ca, ob), point(ca, high)];
  return undefined;
};

const dedupe = (points: ReadonlyArray<Point>): ReadonlyArray<Point> =>
  points.filter(
    (point, index) =>
      index === 0 || point[0] !== points[index - 1]![0] || point[1] !== points[index - 1]![1],
  );

/**
 * The label and "+" sit mid-stretch on the longest level stretch that is not
 * the last, so two wires into one block keep apart. Stretches that run right
 * come first; a wire that only runs left (a row of an S drawn back the other
 * way) uses those, and one with no level stretch takes the middle of its
 * longest.
 */
const anchorOf = (
  points: ReadonlyArray<Point>,
): { readonly anchor: Point; readonly room: number } => {
  const level = (rightward: boolean) =>
    points.flatMap((point, index): ReadonlyArray<{ readonly from: Point; readonly to: Point }> => {
      const next = points[index + 1];
      if (next === undefined || next[1] !== point[1]) return [];
      if (rightward) return next[0] > point[0] ? [{ from: point, to: next }] : [];
      return next[0] < point[0] ? [{ from: next, to: point }] : [];
    });
  const right = level(true);
  const stretches = right.length > 0 ? right : level(false);
  if (stretches.length === 0) return { anchor: middleOfLongest(points), room: 0 };
  const candidates = stretches.length > 1 ? stretches.slice(0, -1) : stretches;
  const best = candidates.reduce((one, other) =>
    other.to[0] - other.from[0] > one.to[0] - one.from[0] ? other : one,
  );
  return {
    anchor: [(best.from[0] + best.to[0]) / 2, best.from[1]],
    room: best.to[0] - best.from[0],
  };
};

const middleOfLongest = (points: ReadonlyArray<Point>): Point => {
  const length = (i: number) =>
    Math.abs(points[i + 1]![0] - points[i]![0]) + Math.abs(points[i + 1]![1] - points[i]![1]);
  const longest = points
    .slice(1)
    .reduce((best, _point, i) => (length(i) > length(best) ? i : best), 0);
  const [a, b] = [points[longest]!, points[longest + 1] ?? points[longest]!];
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
};

/** The room between a block and the inspector floating beside it. */
const BESIDE_GAP = 12;

/**
 * Where a panel `panelWidth` wide floats beside a block on a drawing `width`
 * wide: right of the block when it fits there, else left of it, else under
 * it, pressed against the drawing's right edge. The panel takes no width of
 * its own, so the drawing is laid out as if it were not there.
 */
export const besideOf = (box: Box, width: number, panelWidth: number): Point => {
  const right = box.x + box.w + BESIDE_GAP;
  if (right + panelWidth <= width) return [right, box.y];
  const left = box.x - BESIDE_GAP - panelWidth;
  if (left >= 0) return [left, box.y];
  return [Math.max(0, Math.min(box.x, width - panelWidth)), box.y + box.h + BESIDE_GAP];
};

/** How each kind of block is marked on its card and in the palette. */
export const KIND_ICON: Record<DrawnNode["kind"], string> = {
  source: "⇥",
  router: "⑂",
  gate: "◧",
  agent: "⚙",
  command: "✓",
  check: "✓",
  land: "⤓",
  park: "⏸",
  branch: "⎇",
  worktree: "▤",
  done: "✔",
  // Drawings may still hold instances; the engine pipeline never does.
  composite: "▣",
};

/** A wire's way out in words: `next`, `else`, or `route n` counted from one. */
export const portName = (wire: Pick<Wire, "port">): string =>
  typeof wire.port === "number"
    ? `route ${wire.port + 1}`
    : wire.port.startsWith("exit:")
      ? wire.port.slice("exit:".length)
      : wire.port;

const LAND_VERB: Record<Landing, string> = {
  merge: "merges",
  "fast-forward": "fast-forwards",
  "pull-request": "opens a pull request",
};

/** A block's settings in a few words, for its card. */
export const summaryOf = (node: DrawnNode): string => {
  switch (node.kind) {
    case "source":
      return node.filter === "" ? "every task" : node.filter;
    case "router":
      return node.routes.length === 1 ? "1 route" : `${node.routes.length} routes`;
    case "gate":
      return `holds for ${node.step}`;
    case "agent":
      return `${node.role} · ${node.model}${node.slots === undefined ? "" : ` ×${node.slots}`}`;
    case "command": {
      const command = node.set["command"];
      return typeof command === "string" && command !== ""
        ? `runs ${command}`
        : `the ${node.of} command`;
    }
    case "check":
      return node.command === "" ? "names no command" : `runs ${node.command}`;
    case "branch":
      return "cuts foreman/<id> from trunk";
    case "worktree":
      return "a directory of its own";
    case "land":
      return `${LAND_VERB[node.how ?? "merge"]}${node.onto === undefined ? "" : ` onto ${node.onto}`}`;
    case "done":
      return "completes";
    case "park":
      return "waits for you";
    case "composite":
      return node.of;
  }
};

/**
 * A drawing as written: each composite instance one block, with the expanded
 * ids it covers and every exit by the definition's name (a return to the queue
 * has no wire to read it from), and each of its wires labelled by that name. A
 * page that cannot load foreman's modules draws instances, and edits their
 * exits, from this alone. It serves a pipeline and a definition's blocks alike.
 */
export const writtenDrawingOf = (
  pipeline: PipelineDrawing,
  composites: Composites,
  flow: Flow,
): DrawingView => {
  const layout = drawingOf(pipeline, flow);
  const covers = coversOf(pipeline, composites);
  return {
    ...layout,
    blocks: layout.blocks.map((block) => {
      const ids = covers.get(block.id);
      const instance = pipeline.nodes.find((node) => node.id === block.id);
      if (instance?.kind !== "composite")
        return ids === undefined ? block : { ...block, covers: ids };
      const named = composites[instance.of]?.exits ?? [];
      const exits = instance.exits.map((exit) => ({
        id: exit.id,
        name: named.find((one) => one.id === exit.id)?.name ?? exit.id,
        to: exit.to,
      }));
      const entries = (composites[instance.of]?.entries ?? []).map((entry, at) => ({
        id: entry.id,
        name: entry.name,
        target: at === 0 ? instance.id : `${instance.id}/${entry.id}`,
      }));
      return { ...block, ...(ids === undefined ? {} : { covers: ids }), exits, entries };
    }),
    wires: layout.wires.map((wire) => {
      const from = pipeline.nodes.find((node) => node.id === wire.from);
      if (from?.kind !== "composite") return wire;
      const exitId =
        typeof wire.port === "string" && wire.port.startsWith("exit:")
          ? wire.port.slice("exit:".length)
          : undefined;
      const name =
        exitId === undefined
          ? undefined
          : composites[from.of]?.exits.find((exit) => exit.id === exitId)?.name;
      return name === undefined ? wire : { ...wire, label: name };
    }),
  };
};
