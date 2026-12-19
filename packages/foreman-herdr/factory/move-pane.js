// Rules of the move-pane overlay (`move-pane-view.js`): which spaces a pane can
// move to, how its terminal is labelled into the target tab, and the avatar
// colour of each space. Adapted from the move-pane mod of the herdr-dfg
// layout set, which has no upstream.

// The theme colours a space's avatar can take, in the order a new space gets them.
export const PROJECT_COLORS = ["ansi6", "ansi3", "ansi4", "ansi5", "ansi2", "ansi1"];

// "box/t8" -> its machine, or null when the address is local.
export const machineOf = (address) => {
  const at = address.indexOf("/");
  return at < 0 ? null : address.slice(0, at);
};

// Labels and records use local ids on the terminal's machine; the app shows
// remote ids with their machine prefix.
export const localId = (id, machine) => (machine && id.startsWith(`${machine}/`) ? id.slice(machine.length + 1) : id);

// The hc call that labels a terminal into a space and tab. `on` names the machine
// whose hc must run it, or null for this machine's hc. Labels live on that core,
// so a remote pane's labels are written by the hc running there.
export const labelArgs = (machine, terminal, space, tab) => ({
  on: machine,
  args: ["label", localId(terminal, machine), `herdr.space=${localId(space, machine)}`, `herdr.tab=${localId(tab, machine)}`],
});

// The spaces a pane can move to: on the same machine, not its own space, and
// matching the filter typed so far.
export const movableSpaces = (spaces, { machine, sourceSpaceId, filter }) => {
  const query = filter.toLowerCase();
  return spaces.filter(
    (s) => (s.machine ?? null) === machine && s.id !== sourceSpaceId && s.name.toLowerCase().includes(query),
  );
};

// The terminal and pane a move acts on. An explicit pane must carry its own
// terminal: a mod pane has none, and the focused terminal is never a fallback
// for it, or the move would take another pane's terminal.
export const moveTarget = ({ terminal, pane }, panes, focusedTerminal) => {
  if (pane) {
    const term = terminal ?? panes.find((x) => x.pane === pane)?.terminal ?? null;
    return term ? { terminal: term, pane } : { error: "That pane has no terminal to move." };
  }
  const term = terminal ?? focusedTerminal ?? null;
  if (!term) return { error: "No terminal is focused." };
  const found = panes.find((x) => x.terminal === term)?.pane ?? null;
  return found ? { terminal: term, pane: found } : { error: "That terminal has no pane to move." };
};

// The tab a move lands in: the named one, else the space's active tab, else its
// first. A named tab the space does not have gives null.
export const pickTab = (space, tabId) => {
  if (tabId) return space.tabs.find((t) => t.id === tabId) ?? null;
  return space.tabs.find((t) => t.active) ?? space.tabs[0] ?? null;
};

// Each space's avatar colour, keyed by space id. A saved colour stays while its
// space exists; a space without one takes the theme colour fewest spaces use,
// in space order, so every mod that reads this store agrees. `changed` says the
// store must be written back. The home space ("~") has no colour.
export const colorsFor = (spaces, saved) => {
  const ids = new Set(spaces.map((s) => s.id));
  const colors = Object.fromEntries(Object.entries(saved).filter(([id]) => ids.has(id)));
  let changed = Object.keys(colors).length !== Object.keys(saved).length;
  for (const s of spaces) {
    if (colors[s.id] || s.name === "~") continue;
    const uses = (c) => Object.values(colors).filter((v) => v === c).length;
    colors[s.id] = PROJECT_COLORS.reduce((best, c) => (uses(c) < uses(best) ? c : best));
    changed = true;
  }
  return { colors, changed };
};
