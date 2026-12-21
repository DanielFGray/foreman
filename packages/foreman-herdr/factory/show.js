// Shows a terminal that is not a task's agent. The floor and its menu popup
// (`menu-view.js`) are separate copies of the mod, so both call these.
import { agents, exec, layoutOptions, openOverlay, panes, run, setShared, shared, spaces } from "herdr";
import { chipMenu, menuSize, spaceMenu, spaceRows } from "./menu.js";
import { PROJECT_COLORS } from "./move-pane.js";
import { asksQuestions } from "./question.js";
import { readAsk } from "./question-send.js";
import { probeCheckout, spaceFolder } from "./checkout.js";
import {
  placementOf,
  routeOf,
  terminalWindowSpec,
  TERMINAL_WINDOWS_KEY,
  windowSpec,
  WINDOWS_KEY,
} from "./windows.js";

// A shared list of keys (`windows.js`), empty when unset.
export const listOf = (key) => {
  const keys = shared(key);
  return Array.isArray(keys) ? keys : [];
};

// Shows a terminal ({ terminal, title, status }) where the layout's placement
// choice says; only an agent can show in the agent block.
export const showTerminal = (chip) => {
  switch (routeOf(placementOf(layoutOptions()), { task: false, agent: chip.status !== null })) {
    case "main":
      return showInMain(chip.terminal) || windowTerminal(chip);
    case "agent":
      return run("agent.focus", { terminal: chip.terminal });
    default:
      return windowTerminal(chip);
  }
};

// Shows a task's agent where the layout's placement choice says. A window
// stays beside the task (`WINDOWS_KEY`), so the floor follows it.
export const showTaskAgent = (token) => {
  const route = routeOf(placementOf(layoutOptions()), { task: true, agent: true });
  if (route === "agent") return run("agent.focus", { terminal: token.terminal });
  if (route === "main" && showInMain(token.terminal)) return true;
  const wanted = listOf(WINDOWS_KEY);
  if (!wanted.includes(token.key)) setShared(WINDOWS_KEY, [...wanted, token.key]);
  return openOverlay(windowSpec(token));
};

// `pane.focus` on the model pane selects its space and tab; the terminal form
// would prefer a floor window that shows the same terminal. A terminal that no
// pane holds, such as a background worker, cannot show in main: false says so,
// and the caller shows it in a window instead.
export const showInMain = (terminal) => {
  const pane = panes().find((one) => one.terminal === terminal);
  if (pane === undefined) return false;
  run("pane.focus", { pane: pane.pane });
  return true;
};

// Focuses an agent's pane directly in place;
// falls back to peeking a helper terminal that has no pane.
export const focusAgent = (agent) => {
  if (agent.pane) return run("pane.focus", { pane: agent.pane });
  return run("terminal.peek", { terminal: agent.terminal });
};

// Shows a terminal in a window, and lists it in the shared
// `TERMINAL_WINDOWS_KEY` so a tidy finds it (`windows.js`).
export const windowTerminal = (chip) => {
  const listed = listOf(TERMINAL_WINDOWS_KEY);
  if (!listed.includes(chip.terminal)) setShared(TERMINAL_WINDOWS_KEY, [...listed, chip.terminal]);
  openOverlay(terminalWindowSpec(chip));
};

// Opens a right-click menu (`menu.js`) as a popup at the pointer; the popup is
// another copy of this mod (`menu-view.js`).
export const openMenu = (title, items, url) => {
  menusAsked += 1;
  const calls = items.some((item) => item.act.do === "project");
  // A colour item swaps the menu's rows for the picker's, one per colour
  // (`menu-view.js`), so the popup is sized for the longer list.
  const picks = items.some((item) => item.act.do === "colours");
  const rows = picks ? Math.max(items.length, PROJECT_COLORS.length) : items.length;
  openOverlay({
    mod: "factory",
    kind: "popup",
    props: { part: "menu", title, items, url: calls ? url : undefined },
    ...menuSize(rows, calls),
  });
};

// Counts menus opened or asked for. Module scope is shared by every copy of
// this mod, so any later menu, in the rail or the floor, outdates a terminal
// menu still reading its ask. A count cannot be left set by a read herdr
// cancels, as a busy flag could.
let menusAsked = 0;

// Opens the right-click menu of a terminal ({ terminal, name, ... }). An agent
// that waits on a person (`asksQuestions`) gets its question first, read from
// hc as the menu opens: the floor, the top bar and the rail all open it this
// way, so no copy of the mod keeps question state for another to trust. A read
// that ends after any later menu opens nothing, so a slow read (a remote
// agent's) cannot open its menu over the newer one. Resolves when done.
export const openTerminalMenu = async (chip) => {
  const asked = ++menusAsked;
  const agent = agents().find((one) => one.address === chip.terminal);
  const ask =
    agent !== undefined && asksQuestions(agent) ? await readAsk(chip.terminal).catch(() => null) : null;
  if (asked === menusAsked) openMenu(chip.name, chipMenu(chip, ask));
};

// Upper bound on git probes before opening a space menu so a slow remote
// machine cannot stall select, rename, or close.
export const SPACE_PROBE_TIMEOUT_MS = 1500;

// Opens a space menu (`spaceMenu`) after probing git checkout state for each
// space (and for `folder` when registering an unhandled tile or acting on a
// project with no open spaces yet). Uses `menusAsked` so a slow remote probe
// cannot open over a newer menu.
export const openSpaceMenu = async ({
  title,
  project = null,
  folder = null,
  ids = [],
  url,
  omitSelect = false,
}) => {
  const asked = ++menusAsked;
  const allSpaces = spaces();
  const allPanes = panes();
  const baseRows = spaceRows(ids, allSpaces, allPanes);
  const spaceById = new Map(allSpaces.map((space) => [space.id, space]));

  const probedRows = await Promise.all(
    baseRows.map(async (row) => {
      const space = spaceById.get(row.id);
      const cwd = spaceFolder(space, allPanes);
      const repo = await probeCheckout(exec, cwd, space?.machine ?? null, SPACE_PROBE_TIMEOUT_MS);
      return { ...row, git: repo?.kind ?? null };
    }),
  );

  let checkout = null;
  let folderGit = null;
  if (folder !== null && (project === null || probedRows.length === 0)) {
    const repo = await probeCheckout(exec, folder, null, SPACE_PROBE_TIMEOUT_MS);
    folderGit = repo?.kind ?? null;
    if (project === null && repo !== null && repo.top === folder) checkout = folder;
  }

  if (asked !== menusAsked) return;
  openMenu(
    title,
    spaceMenu({
      project,
      folder,
      checkout,
      git: folderGit,
      omitSelect,
      spaces: probedRows,
    }),
    url,
  );
};
