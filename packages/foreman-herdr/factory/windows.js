// Floating windows that show a terminal over the floor: a task's agent (the
// rest of this header), or any other terminal (`terminalWindowSpec`).
//
// A window belongs to a task, not to a terminal: it shows the terminal of the
// task's live agent (`FactoryToken.terminal`, foreman's choice of role), so it
// moves from the author to the reviewer when the review starts, and it closes
// when the task lands or has no agent. The floor follows each reading and
// opens a window again, under the same key, when the terminal changes; herdr
// replaces a window opened under a key that is already open, in its place.
//
// Which tasks have a window is a herdr `shared` value (`WINDOWS_KEY`), a list
// of task keys: it outlives a restart, so the floor opens the windows again
// from the first reading, and the window's own title bar (another copy of this
// mod) removes its task when the operator closes it.

export const WINDOWS_KEY = "factory.windows";

// The terminals that have a window of their own (`terminalWindowSpec`), in a
// shared list beside it: herdr can list no open window, so the floor's tidy
// reads which are open here, and the window's title bar removes its terminal
// when the operator closes it.
export const TERMINAL_WINDOWS_KEY = "factory.terminal-windows";

// Where a picked terminal shows, the layout's `factory_terminals` choice: a
// window over the floor, the layout's agent block beside the floor (`split`;
// the layout shows that block only while this is chosen), its own space and
// tab (`tab`), or the layout's terminal block below the floor (`main`).
export const PLACEMENTS = ["window", "split", "tab", "main"];

export const placementOf = (options) =>
  PLACEMENTS.includes(options?.factory_terminals) ? options.factory_terminals : "window";

// How a terminal shows under `placement`: "window", "agent" (`agent.focus`,
// which an agent block and an agent's tab obey) or "main" (herdr's `pane.focus` on its model pane, which selects its space and tab).
// `task` is a task's agent; `agent` is any terminal whose program reports a
// status. The agent block shows agents only, so a shell falls back to a window.
// A task's agent under `tab` keeps `agent.focus`; every other terminal shows
// in main.
export const routeOf = (placement, { task, agent }) => {
  switch (placement) {
    case "split":
      return agent ? "agent" : "window";
    case "tab":
      return task ? "agent" : "main";
    case "main":
      return "main";
    default:
      return "window";
  }
};


// The folder name the install guide links this mod under (packages/foreman/docs/factory.md);
// the title bar inside each window is this mod with `part: "window"`.
const MOD = "factory";

// A terminal has one size: while a window shows an agent's terminal, the
// agent's own pane takes the window's size, so the window is sized for an
// agent's screen rather than a peek.
const WIDTH = 760;
const HEIGHT = 480;
const BAR = 28;

// The size every window opens at, for `tidyPlaces`.
export const WINDOW_SIZE = { width: WIDTH, height: HEIGHT };

const windowOf = (key, props, terminal, extra) => ({
  kind: "window",
  key: `${MOD}/${key}`,
  ...extra,
  width: WIDTH,
  height: HEIGHT,
  layout: {
    type: "column",
    children: [
      {
        type: "block",
        size: { px: BAR },
        content: { mod: MOD, props: { part: "window", ...props, terminal } },
      },
      { type: "block", content: { terminal } },
    ],
  },
});

// A task's window: keyed by task, listed in `WINDOWS_KEY`, followed.
export const windowSpec = (token) =>
  windowOf(token.key, { task: token.key, label: token.label }, token.terminal, {});

// A window on any other terminal (a shell, an agent started by hand): keyed by
// terminal and listed in `TERMINAL_WINDOWS_KEY`, not `WINDOWS_KEY`, so the
// floor never follows or closes it.
// herdr reopens it after a restart (`keep`), which is right for a window bound
// to one terminal; its title bar has no task (`task: null`).
export const terminalWindowSpec = ({ terminal, title }) =>
  windowOf(`terminal/${terminal}`, { task: null, label: title }, terminal, { keep: true });

// A project's pipeline editor (`pipeline-window.js`). Its key is per project,
// so opening it again brings the open one back in place, and herdr remembers
// where it was dropped. `url` is the UI server's, when the floor was given one;
// `task` is the task to select when the window opens.
export const pipelineSpec = (project, url, task) => ({
  mod: MOD,
  kind: "window",
  key: `pipeline-${project}`,
  props: {
    part: "pipeline",
    project,
    ...(url === undefined ? {} : { url }),
    ...(task === undefined ? {} : { task }),
  },
  // No width or height: the window takes its content's size, which the
  // content's grip changes (`resize.js`).
});

// A project's Tasks window (`tasks-window.js`), one per project like the
// pipeline's.
export const tasksSpec = (project, url) => ({
  mod: MOD,
  kind: "window",
  key: `tasks-${project}`,
  props: { part: "tasks", project, ...(url === undefined ? {} : { url }) },
  // Sized by its content, as the Pipeline window is.
});

// What the floor must do to its windows after a reading. `wanted` is the task
// keys that have a window; `shown` is the terminal this floor last opened for
// each, empty after a restart. `open` holds the tokens whose window must open
// (again); `close` the task keys whose window must close and be forgotten:
// a task that left the floor, landed or has no agent, and a shown window that
// is no longer wanted because its title bar closed it.
export const windowMoves = (wanted, shown, tokens) => {
  const byKey = new Map(tokens.map((token) => [token.key, token]));
  const open = [];
  const close = [];
  for (const key of wanted) {
    const token = byKey.get(key);
    if (token === undefined || token.lane === "landed" || token.terminal === null) close.push(key);
    else if (shown.get(key) !== token.terminal) open.push(token);
  }
  const wants = new Set(wanted);
  for (const key of shown.keys()) if (!wants.has(key)) close.push(key);
  return { open, close };
};

// Top-left places for `count` windows of `size` in a grid over `area`, row by
// row. The columns are as many as fit; when the rows would run past the area
// they overlap upward, never closer than a title bar, so every title bar stays
// reachable. A window wider than the area still gets one column at the margin.
export const tidyPlaces = (count, area, size, gap = 12) => {
  const columns = Math.max(1, Math.floor((area.width - gap) / (size.width + gap)));
  const rows = Math.ceil(count / columns);
  const fit = rows > 1 ? (area.height - 2 * gap - size.height) / (rows - 1) : size.height + gap;
  const rowStep = Math.max(BAR, Math.min(size.height + gap, fit));
  return Array.from({ length: count }, (_, i) => ({
    x: gap + (i % columns) * (size.width + gap),
    y: gap + Math.floor(i / columns) * rowStep,
  }));
};

// The Pipeline and Tasks windows size themselves (`resize.js`): the size each
// kind opens at, and the rule a drag of its grip follows.
export const MIN_SIZE = { width: 420, height: 260 };
export const DEFAULT_SIZES = {
  pipeline: { width: 1000, height: 640 },
  tasks: { width: 900, height: 560 },
};

// The size after the pointer moved from `from` to `to` during a drag that
// began at `start`, no smaller than MIN_SIZE.
export const sizeAfter = (start, from, to) => ({
  width: Math.max(MIN_SIZE.width, Math.round(start.width + to.x - from.x)),
  height: Math.max(MIN_SIZE.height, Math.round(start.height + to.y - from.y)),
});

// The size a `part` window opens at: the one remembered in `sizes` (the shared
// value, which may be anything), else the part's default.
export const rememberedSize = (sizes, part) => {
  const size = sizes !== null && typeof sizes === "object" ? sizes[part] : undefined;
  const valid =
    size !== null &&
    typeof size === "object" &&
    Number.isFinite(size.width) &&
    Number.isFinite(size.height);
  return valid
    ? { width: Math.max(MIN_SIZE.width, size.width), height: Math.max(MIN_SIZE.height, size.height) }
    : DEFAULT_SIZES[part];
};
