// How the factory floor sizes each box, in pixels. Foreman decides the order
// (`src/factory.ts`: each box's column and row by the projects' dependencies)
// and each token's lane; this module only turns that into sizes and places,
// so `bun test` runs it.
//
// The boxes flow left to right in that order and wrap at the pane's edge: a
// mod cannot read its pane's width, so the layout engine places them. A link
// between projects shows as a line on the waiting box, "waits for <project>",
// since a drawn line needs both ends' places.
//
// A box is a row of lanes. Its tokens stack in their lane, STACK_COLUMNS
// across, up to STACK_MAX; past that the lane shows how many more. A box
// outside the open spaces lists the tasks it holds instead of lanes. A project
// with no tokens and no trouble is idle: it gets no box, only its name in the
// idle line.

export const LANE_WIDTH = 56;
export const TOKEN = 12;
export const TOKEN_GAP = 3;
export const STACK_COLUMNS = 3;
export const STACK_MAX = 12;
export const HEADER = 26;
export const LANE_LABEL = 16;
export const PAD = 8;
export const LINE = 16;

export const LANE_NAMES = {
  blocked: "blocked",
  queue: "queue",
  "needs-you": "needs you",
  authoring: "authoring",
  review: "review",
  fixing: "fixing",
  landed: "landed",
};

// The floor: the boxes in order, each with its size, its tokens' places and
// the projects it waits for, and the names of the idle projects.
export const floorOf = (factory) => {
  const ordered = [...factory.boxes].sort((a, b) => a.column - b.column || a.row - b.row);
  const shown = ordered.filter((box) => !isIdle(box));
  return {
    boxes: shown.map((box) => {
      const waitsFor = factory.links
        .filter((link) => link.from === box.project)
        .map((link) => ({ project: link.to, count: link.count }));
      return {
        box,
        waitsFor,
        width: boxWidth(factory.lanes),
        height: boxHeight(box, factory.lanes) + waitsFor.length * LINE,
        tokens: tokenPlaces(box, factory.lanes, waitsFor.length * LINE),
      };
    }),
    idle: ordered.filter(isIdle).map((box) => box.project),
  };
};

const isIdle = (box) =>
  box.tokens.length === 0 && !box.outside && box.stopped.length === 0 && box.unreachable === null;

export const boxWidth = (lanes) => PAD * 2 + lanes.length * LANE_WIDTH;

export const boxHeight = (box, lanes) => {
  if (box.outside) return HEADER + box.holds.length * LINE + PAD;
  if (box.tokens.length === 0) return HEADER;
  const rows = Math.max(1, ...lanes.map((lane) => stackRows(box.tokens.filter((token) => token.lane === lane).length)));
  return HEADER + LANE_LABEL + rows * (TOKEN + TOKEN_GAP) + PAD;
};

// Each shown token's place inside its box, and each lane's count past
// STACK_MAX, with the lanes starting `top` below the header.
export const tokenPlaces = (box, lanes, top) => {
  const places = [];
  const more = [];
  lanes.forEach((lane, index) => {
    const tokens = box.tokens.filter((token) => token.lane === lane);
    const left = PAD + index * LANE_WIDTH;
    tokens.slice(0, STACK_MAX).forEach((token, k) => {
      places.push({
        token,
        x: left + (k % STACK_COLUMNS) * (TOKEN + TOKEN_GAP),
        y: top + HEADER + LANE_LABEL + Math.floor(k / STACK_COLUMNS) * (TOKEN + TOKEN_GAP),
      });
    });
    if (tokens.length > STACK_MAX) {
      more.push({
        lane,
        count: tokens.length - STACK_MAX,
        x: left,
        y: top + HEADER + LANE_LABEL + (STACK_MAX / STACK_COLUMNS) * (TOKEN + TOKEN_GAP),
      });
    }
  });
  return { places, more };
};

// Rows a lane of `count` tokens takes, with a row for the count past STACK_MAX.
const stackRows = (count) =>
  Math.ceil(Math.min(count, STACK_MAX) / STACK_COLUMNS) + (count > STACK_MAX ? 1 : 0);
