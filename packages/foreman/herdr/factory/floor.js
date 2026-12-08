// What the factory floor shows, in order. Foreman decides the order
// (`src/factory.ts`: each box's column and row by the projects' dependencies);
// this module only picks the lines and folds the rest, so `bun test` runs it.
//
// Each busy project is one production line: its pipeline drawing with its
// tokens on it (`drawing.js`). A link between projects shows on the waiting
// line as "waits for <project> (n)". A project with no tokens and no trouble
// is idle: it gets no line, only its name in the idle list.

export const LANE_NAMES = {
  blocked: "blocked",
  queue: "queue",
  "needs-you": "needs you",
  authoring: "authoring",
  review: "review",
  fixing: "fixing",
  landed: "landed",
};

export const floorOf = (factory) => {
  const ordered = [...factory.boxes].sort((a, b) => a.column - b.column || a.row - b.row);
  return {
    lines: ordered
      .filter((box) => !isIdle(box))
      .map((box) => ({
        box,
        waitsFor: factory.links
          .filter((link) => link.from === box.project)
          .map((link) => ({ project: link.to, count: link.count })),
      })),
    idle: ordered.filter(isIdle).map((box) => box.project),
  };
};

// Which alerts the floor marks where they stand, by the scope the server
// gives each (`FactoryAlert.scope`): `tasks` maps a token's key to its alerts,
// `lines` a project to the alerts that mark its line header. Floor-scope
// alerts mark nothing; the side panel lists every alert regardless.
export const alertMarksOf = (alerts) => {
  const tasks = new Map();
  const lines = new Map();
  const add = (map, key, alert) => map.set(key, [...(map.get(key) ?? []), alert]);
  for (const alert of alerts) {
    if (alert.scope === "task" && alert.key !== null) add(tasks, alert.key, alert);
    else if (alert.scope === "line" && alert.project !== null) add(lines, alert.project, alert);
  }
  return { tasks, lines };
};

// The terminal a double-click on a block jumps to: the agent's, when exactly
// one task at the block has a live agent. With several the click cannot say
// which, so the inspector lists them instead.
export const jumpOf = (tokens) => {
  const agents = tokens.filter((token) => token.terminal !== null);
  return agents.length === 1 ? agents[0].terminal : null;
};

const isIdle = (box) =>
  box.tokens.length === 0 && !box.outside && box.stopped.length === 0 && box.unreachable === null;

// Only blocks that do their work through runs can back up for want of capacity.
const WORKING_KINDS = new Set(["agent", "check"]);

// The tokens at each block of the drawing, by block id. A token at a block
// inside an expanded composite stands at the composite; a blocked task, or one
// at no block of the drawing, stands at none.
export const tokensByBlock = (drawing, tokens) => {
  const blockOf = (node) =>
    drawing.blocks.find((block) => block.id === node || block.covers?.includes(node))?.id;
  const byBlock = new Map();
  for (const token of tokens) {
    const block = token.node === null || token.lane === "blocked" ? undefined : blockOf(token.node);
    if (block === undefined) continue;
    byBlock.set(block, [...(byBlock.get(block) ?? []), token]);
  }
  return byBlock;
};

// Each drawn block's production numbers, by block id: `perHour` (the BlockStats
// at the block or at a block it covers), `waiting` (tokens in the waiting
// state; a running task is being worked) and `bottleneck`. The bottleneck is
// the agent or check block with the longest queue per unit of rate; a rate of
// zero counts as infinite and ties go to the earlier block. At most one.
export const blockStatsOf = (drawing, tokens, blocks) => {
  const byBlock = tokensByBlock(drawing, tokens);
  const stats = new Map(
    drawing.blocks.map((block) => [
      block.id,
      {
        perHour: blocks
          .filter((stat) => stat.node === block.id || block.covers?.includes(stat.node))
          .reduce((sum, stat) => sum + stat.perHour, 0),
        waiting: (byBlock.get(block.id) ?? []).filter((token) => token.state === "waiting").length,
        bottleneck: false,
      },
    ]),
  );
  let worst;
  let worstLoad = 0;
  for (const block of drawing.blocks) {
    const stat = stats.get(block.id);
    if (!WORKING_KINDS.has(block.kind) || stat.waiting === 0) continue;
    const load = stat.perHour === 0 ? Infinity : stat.waiting / stat.perHour;
    if (worst === undefined || load > worstLoad) {
      worst = stat;
      worstLoad = load;
    }
  }
  if (worst !== undefined) worst.bottleneck = true;
  return stats;
};
