// Where the factory floor draws everything, in pixels. Foreman decides what
// goes where (`src/factory.ts`: each box's column and row, each token's lane);
// this module only turns that into rectangles, so `bun test` runs it.
//
// A box is a row of lanes. Its tokens stack in their lane, STACK_COLUMNS
// across, up to STACK_MAX; past that the lane shows how many more. A box
// with no tokens draws as its header alone. A box outside the open spaces
// lists the tasks it holds instead of lanes.

export const LANE_WIDTH = 56;
export const TOKEN = 12;
export const TOKEN_GAP = 3;
export const STACK_COLUMNS = 3;
export const STACK_MAX = 12;
export const HEADER = 26;
export const LANE_LABEL = 16;
export const PAD = 8;
export const HOLD_LINE = 16;
export const COLUMN_GAP = 80;
export const ROW_GAP = 14;

export const LANE_NAMES = {
  blocked: "blocked",
  queue: "queue",
  "needs-you": "needs you",
  authoring: "authoring",
  review: "review",
  fixing: "fixing",
  landed: "landed",
};

// The floor: each box with its rectangle and its tokens' places, each link
// with its path, and the size of the whole.
export const floorOf = (factory) => {
  const width = boxWidth(factory.lanes);
  const tops = new Map();
  const boxes = [...factory.boxes]
    .sort((a, b) => a.column - b.column || a.row - b.row)
    .map((box) => {
      const y = tops.get(box.column) ?? 0;
      const height = boxHeight(box, factory.lanes);
      tops.set(box.column, y + height + ROW_GAP);
      return {
        box,
        x: box.column * (width + COLUMN_GAP),
        y,
        width,
        height,
        tokens: tokenPlaces(box, factory.lanes),
      };
    });
  const at = new Map(boxes.map((placed) => [placed.box.project, placed]));
  const links = factory.links.flatMap((link) => {
    const holder = at.get(link.to);
    const waiter = at.get(link.from);
    if (holder === undefined || waiter === undefined) return [];
    return [{ link, points: elbow(holder, waiter), width: Math.min(1 + link.count, 6) }];
  });
  return {
    boxes,
    links,
    width: Math.max(0, ...boxes.map((placed) => placed.x + placed.width)),
    height: Math.max(0, ...boxes.map((placed) => placed.y + placed.height)),
  };
};

export const boxWidth = (lanes) => PAD * 2 + lanes.length * LANE_WIDTH;

export const boxHeight = (box, lanes) => {
  if (box.outside) return HEADER + box.holds.length * HOLD_LINE + PAD;
  if (box.tokens.length === 0) return HEADER;
  const rows = Math.max(1, ...lanes.map((lane) => stackRows(box.tokens.filter((token) => token.lane === lane).length)));
  return HEADER + LANE_LABEL + rows * (TOKEN + TOKEN_GAP) + PAD;
};

// Each shown token's place inside its box, and each lane's count past STACK_MAX.
export const tokenPlaces = (box, lanes) => {
  const places = [];
  const more = [];
  lanes.forEach((lane, index) => {
    const tokens = box.tokens.filter((token) => token.lane === lane);
    const left = PAD + index * LANE_WIDTH;
    tokens.slice(0, STACK_MAX).forEach((token, k) => {
      places.push({
        token,
        x: left + (k % STACK_COLUMNS) * (TOKEN + TOKEN_GAP),
        y: HEADER + LANE_LABEL + Math.floor(k / STACK_COLUMNS) * (TOKEN + TOKEN_GAP),
      });
    });
    if (tokens.length > STACK_MAX) {
      more.push({
        lane,
        count: tokens.length - STACK_MAX,
        x: left,
        y: HEADER + LANE_LABEL + (STACK_MAX / STACK_COLUMNS) * (TOKEN + TOKEN_GAP),
      });
    }
  });
  return { places, more };
};

// Rows a lane of `count` tokens takes, with a row for the count past STACK_MAX.
const stackRows = (count) =>
  Math.ceil(Math.min(count, STACK_MAX) / STACK_COLUMNS) + (count > STACK_MAX ? 1 : 0);

// From the holder's right edge to the waiter's left edge, turning once halfway.
// A waiter left of its holder (a cycle) runs from the holder's left edge.
const elbow = (holder, waiter) => {
  const y1 = holder.y + HEADER / 2;
  const y2 = waiter.y + HEADER / 2;
  const x1 = waiter.x > holder.x ? holder.x + holder.width : holder.x;
  const x2 = waiter.x > holder.x ? waiter.x : waiter.x + waiter.width;
  const middle = (x1 + x2) / 2;
  return [
    [x1, y1],
    [middle, y1],
    [middle, y2],
    [x2, y2],
  ];
};
