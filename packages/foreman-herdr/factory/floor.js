// What the factory floor shows, in order. Foreman decides the order
// (`packages/foreman/src/factory.ts`: each box's column and row by the projects' dependencies);
// this module only orders the cards, so `bun test` runs it.
//
// Each project is one summary card (`card.js`); busy projects come first, then
// the idle ones: a project with no tokens and no trouble.

import { doingNow } from "./progress.js";

export const LANE_NAMES = {
  blocked: "blocked",
  queue: "queue",
  "needs-you": "needs you",
  authoring: "authoring",
  review: "review",
  fixing: "fixing",
  landed: "landed",
};

// The cards in floor order: those `saved` names (the operator's order,
// foreman's `FloorLayout.order`) first, in that order; then the busy projects
// by column then row, then the idle ones.
export const floorOrder = (factory, saved = []) => {
  const named = new Map(factory.boxes.map((box) => [box.project, box]));
  const first = saved.flatMap((project) => (named.has(project) ? [named.get(project)] : []));
  const ordered = [...factory.boxes]
    .filter((box) => !saved.includes(box.project))
    .sort((a, b) => a.column - b.column || a.row - b.row);
  return [...first, ...ordered.filter((box) => !isIdle(box)), ...ordered.filter(isIdle)];
};

// The terminals that are not a task's agent, grouped by project. A space
// belongs to the project whose checkout holds the space's folder (the deepest,
// when one holds another), or whose task's agent runs in it: a task's
// worktree can sit outside the checkout (herdr-app's worktree folder), and
// the box's tokens name their terminals. `byProject` maps a project name to
// its chips. A space in no project is an `unplaced` tile with its terminals
// as chips.
// `spaceIds` maps a project name to the ids of its spaces; an unplaced tile
// carries its space's id and folder. `skip` is the terminals the floor already shows as tokens. A chip is what the
// floor draws for one terminal: program, status, and the title and folder for
// its tooltip. A mod pane has no terminal and gets no chip.
export const handsOf = (boxes, spaces, panes, skip, agents = []) => {
  const skipped = new Set(skip);
  const agentAt = new Map(agents.map((agent) => [agent.address, agent]));
  const taskHome = new Map(
    boxes.flatMap((box) =>
      (box.tokens ?? []).flatMap((token) => (token.terminal ? [[token.terminal, box]] : [])),
    ),
  );
  const byProject = new Map();
  const spaceIds = new Map();
  const taskSpaceIds = new Map();
  const unplaced = [];
  const add = (map, key, items) => map.set(key, [...(map.get(key) ?? []), ...items]);
  for (const space of spaces) {
    const tabs = new Set(space.tabs.map((tab) => tab.id));
    const chips = panes
      .filter((pane) => pane.terminal !== null && tabs.has(pane.tab))
      .map((pane) => ({
        terminal: pane.terminal,
        pane: pane.pane,
        name: pane.name ?? agentAt.get(pane.terminal)?.title ?? pane.program.name,
        since: agentAt.get(pane.terminal)?.since ?? null,
        program: pane.program.name,
        icon: pane.program.icon,
        tint: pane.program.tint,
        status: pane.status,
        title: pane.title,
        // What its agent is doing now; empty for a plain shell.
        doing: pane.status === null ? "" : doingNow(pane.title, agentAt.get(pane.terminal)?.title),
        folder: pane.cwd ?? space.folder,
      }));
    // A space's folder is where it was opened and can name another project
    // entirely, so each terminal goes by its own live folder. The space's
    // folder places only a space with no terminals.
    const homes = new Set();
    const taskHomes = new Set();
    const left = [];
    let unplacedSpace = false;
    for (const chip of chips) {
      const checkout = checkoutOf(boxes, chip.folder);
      const home = checkout ?? taskHome.get(chip.terminal) ?? null;
      if (checkout !== null) homes.add(checkout.project);
      else if (home !== null) taskHomes.add(home.project);
      else unplacedSpace = true;
      if (skipped.has(chip.terminal)) continue;
      if (home === null) left.push(chip);
      else add(byProject, home.project, [chip]);
    }
    if (chips.length === 0) {
      const home = checkoutOf(boxes, space.folder);
      if (home !== null) homes.add(home.project);
    }
    for (const project of homes) add(spaceIds, project, [space.id]);
    for (const project of taskHomes)
      if (!homes.has(project)) add(taskSpaceIds, project, [space.id]);
    if (unplacedSpace || (chips.length === 0 && homes.size === 0 && taskHomes.size === 0))
      unplaced.push({
        key: space.id,
        name: space.name,
        chips: left,
        space: space.id,
        folder: space.folder,
      });
  }
  // A space held only by a task's agents comes after the project's own, so a
  // new terminal from the card opens in a space of the checkout when one is
  // open, never in a task's tab.
  for (const [project, ids] of taskSpaceIds) add(spaceIds, project, ids);
  return { byProject, spaceIds, unplaced };
};

// The herdr command that starts a terminal for `target` ({ project, folder,
// space }): a new tab in the project's open space, else a new space named for
// the project. `argv` is null for a shell. Neither takes focus.
export const startCommand = ({ project, folder, space }, argv) => {
  const base = { folder, focus: false, ...(argv === null ? {} : { argv }) };
  return space === null
    ? ["space.new", { name: project, ...base }]
    : ["tab.new", { space, ...base }];
};

// The deepest registered checkout that contains the terminal's folder.
export const checkoutOf = (boxes, folder) => {
  if (!folder) return null;
  let home = null;
  for (const box of boxes) {
    const directory = box.directory;
    if (!directory || (home !== null && directory.length <= home.directory.length)) continue;
    if (
      folder === directory ||
      folder.startsWith(directory.endsWith("/") ? directory : `${directory}/`)
    )
      home = box;
  }
  return home;
};

// Which alerts a card marks, by the scope the server gives each
// (`FactoryAlert.scope`): `lines` maps a project to the alerts that mark its
// card. Task- and floor-scope alerts mark nothing; the agent rail lists every
// alert regardless.
export const alertMarksOf = (alerts) => {
  const lines = new Map();
  for (const alert of alerts)
    if (alert.scope === "line" && alert.project !== null)
      lines.set(alert.project, [...(lines.get(alert.project) ?? []), alert]);
  return { lines };
};

// What needs the operator: foreman's alerts and every herdr agent in state
// `blocked` that the floor does not already show as a token (`skip` is the
// token terminals), the longest-waiting first.
export const needsYouOf = (alerts, agents, skip) => {
  const blocked = waitingAgents(agents, skip);
  return { alerts, agents: blocked, count: alerts.length + blocked.length };
};

// The herdr agents in state `blocked` that are no task's agent (`skip` holds
// the tasks' terminals), longest waiting first.
export const waitingAgents = (agents, skip) => {
  const skipped = new Set(skip);
  return agents
    .filter((agent) => agent.status === "blocked" && !skipped.has(agent.address))
    .map((agent) => ({
      terminal: agent.address,
      title: agent.title,
      space: agent.space_name,
      program: agent.program.name,
      since: agent.since,
    }))
    .sort((a, b) => (a.since ?? Infinity) - (b.since ?? Infinity));
};

// The task whose agent a double-click on a block shows: the one task at the
// block with a live agent. With several the click cannot say which, so the
// inspector lists them instead.
export const agentAt = (tokens) => {
  const agents = tokens.filter((token) => token.terminal !== null);
  return agents.length === 1 ? agents[0] : null;
};

export const isIdle = (box) =>
  box.tokens.length === 0 && box.stopped.length === 0 && box.unreachable === null;

// Only blocks that do their work through runs can back up for want of capacity.
const WORKING_KINDS = new Set(["agent", "check"]);

// The tokens at each block of the drawing, by block id. A token at a block
// inside an expanded composite stands at the composite; a blocked task, or one
// at no block of the drawing, stands at none.
export const tokensByBlock = (drawing, tokens) => {
  const blockOf = (node) => drawing.blocks.find((block) => shows(block, node))?.id;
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
// state; a running task is being worked), `time` (the p50 and p90 minutes of
// the runs that closed at the block itself, null for a composite or none) and
// `bottleneck`. The bottleneck is
// the agent or check block with the longest queue per unit of rate; a rate of
// zero counts as infinite and ties go to the earlier block. At most one.
export const blockStatsOf = (drawing, tokens, blocks) => {
  const byBlock = tokensByBlock(drawing, tokens);
  const stats = new Map(
    drawing.blocks.map((block) => [
      block.id,
      {
        perHour: blocks
          .filter((stat) => shows(block, stat.node))
          .reduce((sum, stat) => sum + stat.perHour, 0),
        waiting: (byBlock.get(block.id) ?? []).filter((token) => token.state === "waiting").length,
        time: blocks.find((stat) => stat.node === block.id)?.time ?? null,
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

// A token is TOKEN px square at zoom 1, GAP px from the next; a wire between
// two blocks holds BELT_MAX of them (`MIN_GAP` in `packages/foreman/src/pipeline-layout.ts`).
export const TOKEN = 12;
export const GAP = 3;
export const BELT_MAX = 4;
// How far the nearest queued token stands from the block it waits for.
const BELT_MARGIN = 4;

// The queues of waiting tokens, like items backed up on a belt in front of a
// machine. A token in state "waiting" that arrived by a wire the drawing has
// stands on that wire, at the block the wire enters (or the composite that
// covers it); every other token stays in its block's row. `belts` has one
// entry per wire, in the drawing's wire order: the first BELT_MAX tokens and
// how many more wait behind them. `rows` is `tokensByBlock` without the
// queued tokens.
export const beltsOf = (drawing, tokens) => {
  const rows = tokensByBlock(drawing, tokens);
  const queued = new Map();
  for (const [id, atBlock] of rows) {
    const block = drawing.blocks.find((candidate) => candidate.id === id);
    const staying = [];
    for (const token of atBlock) {
      const wire =
        token.state === "waiting" && token.via
          ? drawing.wires.find(
              (candidate) =>
                candidate.from === token.via.from &&
                candidate.port === token.via.port &&
                shows(block, candidate.to),
            )
          : undefined;
      if (wire === undefined) {
        staying.push(token);
      } else {
        queued.set(wire, { block: id, tokens: [...(queued.get(wire)?.tokens ?? []), token] });
      }
    }
    rows.set(id, staying);
  }
  const belts = drawing.wires
    .filter((wire) => queued.has(wire))
    .map((wire) => {
      const { block, tokens: all } = queued.get(wire);
      return {
        block,
        wire,
        tokens: all.slice(0, BELT_MAX),
        more: Math.max(0, all.length - BELT_MAX),
      };
    });
  return { belts, rows };
};

// The centres of the first `count` tokens of a belt, in drawing coordinates,
// nearest the block first. The wire's `points` are its corners, ending at the
// block; the line follows the wire back from that end, round its bends, and
// stops at the wire's start when the wire is too short.
export const beltSlots = (points, count) => {
  const legs = points.slice(1).map((to, k) => {
    const from = points[k];
    return { from, to, length: Math.abs(to[0] - from[0]) + Math.abs(to[1] - from[1]) };
  });
  const total = legs.reduce((sum, leg) => sum + leg.length, 0);
  return Array.from({ length: count }, (_, k) => {
    let left = Math.min(total, BELT_MARGIN + TOKEN / 2 + k * (TOKEN + GAP));
    for (let at = legs.length - 1; at >= 0; at--) {
      const { from, to, length } = legs[at];
      if (left <= length || at === 0) {
        const f = length === 0 ? 0 : left / length;
        return { x: to[0] + (from[0] - to[0]) * f, y: to[1] + (from[1] - to[1]) * f };
      }
      left -= length;
    }
    return { x: points[0][0], y: points[0][1] };
  });
};

// Whether a drawn block stands for pipeline node `node`: the block itself, or
// a composite whose expansion holds it.
export const shows = (block, node) => block.id === node || (block.covers?.includes(node) ?? false);
