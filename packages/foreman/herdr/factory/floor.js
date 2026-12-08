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

// The terminal a double-click on a block jumps to: the agent's, when exactly
// one task at the block has a live agent. With several the click cannot say
// which, so the inspector lists them instead.
export const jumpOf = (tokens) => {
  const agents = tokens.filter((token) => token.terminal !== null);
  return agents.length === 1 ? agents[0].terminal : null;
};

const isIdle = (box) =>
  box.tokens.length === 0 && !box.outside && box.stopped.length === 0 && box.unreachable === null;
