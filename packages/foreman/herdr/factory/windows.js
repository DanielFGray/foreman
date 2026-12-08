// Floating windows that show a task's terminal over the floor.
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

// Where a picked agent shows, the layout's `factory_terminals` choice: a
// window over the floor, the layout's agent block beside the floor (`split`;
// the layout shows that block only while this is chosen), or its own space and
// tab. Both `split` and `tab` are herdr's `agent.focus`: an agent block shows
// the agent it chose.
export const PLACEMENTS = ["window", "split", "tab"];

export const placementOf = (options) =>
  PLACEMENTS.includes(options?.factory_terminals) ? options.factory_terminals : "window";

// The folder name the install guide links this mod under (docs/factory.md);
// the title bar inside each window is this mod with `part: "window"`.
const MOD = "factory";

// A terminal has one size: while a window shows an agent's terminal, the
// agent's own pane takes the window's size, so the window is sized for an
// agent's screen rather than a peek.
const WIDTH = 760;
const HEIGHT = 480;
const BAR = 28;

export const windowSpec = (token) => ({
  kind: "window",
  key: `${MOD}/${token.key}`,
  width: WIDTH,
  height: HEIGHT,
  layout: {
    type: "column",
    children: [
      {
        type: "block",
        size: { px: BAR },
        content: {
          mod: MOD,
          props: {
            part: "window",
            task: token.key,
            label: token.label,
            terminal: token.terminal,
          },
        },
      },
      { type: "block", content: { terminal: token.terminal } },
    ],
  },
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
