// What the window bar (`part: "bar"`, `chrome-bar.js`) shows and does, as
// plain functions so `bun test` runs them: the layout draws the window's own
// chrome (tab row, sidebar footer, status bar) in other mods, and the bar
// takes over the parts the operator still needs without them.

const PANELS = [
  { id: "files", label: "Files" },
  { id: "changes", label: "Changes" },
];

export const SAVE_HOLD_MS = 1000;

// Minimize, maximize and close, only where the system draws no window buttons
// (`window().buttons`); each is the herdr command of the same name.
export const windowButtons = (win) =>
  win?.buttons
    ? [
        { id: "minimize", glyph: "–", tip: "Minimize", command: "window.minimize" },
        {
          id: "maximize",
          glyph: win.maximized ? "❐" : "□",
          tip: win.maximized ? "Restore" : "Maximize",
          command: "window.maximize",
        },
        { id: "close", glyph: "×", tip: "Close window", command: "window.close" },
      ]
    : [];

const findNode = (node, id) => {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = findNode(child, id);
    if (found) return found;
  }
  return null;
};

// The panel buttons, from the layout tree: one per enabled panel
// (`shared("workspace.panels")`), none when the layout has no `panel` block
// holding a `panel-body` stack.
export const panelToggles = (root, enabled) => {
  const panel = findNode(root, "panel");
  const body = findNode(root, "panel-body");
  if (!panel || !body) return [];
  return PANELS.filter(({ id }) => enabled.includes(id)).map(({ id, label }) => ({
    id,
    label,
    on: !panel.hidden && body.active === id,
  }));
};

// Shows panel `id`, or hides the panel for `null`.
export const panelCommands = (id) =>
  id === null
    ? [["layout.hide", { id: "panel" }]]
    : [
        ["layout.select", { stack: "panel-body", child: id }],
        ["layout.show", { id: "panel" }],
      ];

// Remembers the shown panel per space. `state` is `{ space, pending }`; `shown`
// is the panel the layout shows now (or null), `stored` what was saved for
// `space`. Returns the next state and what to do: `apply` (a panel id or null)
// when the space just changed and its saved panel differs, `save` the value to
// store for `space`. A pending change holds saves until it shows or a second
// passes, so the layout's lag never overwrites the saved choice. A saved panel
// the layout cannot offer stays saved.
export const panelSync = (state, space, shown, stored, enabled, at) => {
  if (state.space !== space) {
    const switching = state.space !== undefined;
    const want = enabled.includes(stored) ? stored : null;
    if (switching && want !== shown)
      return { state: { space, pending: { want, until: at + SAVE_HOLD_MS } }, apply: want };
    return { state: { space, pending: null }, save: shown };
  }
  const { pending } = state;
  if (pending && pending.want !== shown && at < pending.until) return { state };
  const keep = shown === null && typeof stored === "string" && !enabled.includes(stored);
  return { state: { space, pending: null }, save: keep ? undefined : shown };
};

// An update is waiting: staged for restart, or available and not already
// downloading by itself.
export const updateReady = ({ app, mode }) =>
  Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading)));

// Where the shown space is: its machine ("This computer" when local) and the
// branch its checkout has out, when it has one.
export const whereText = (space) =>
  [space?.machine ?? "This computer", space?.branch].filter(Boolean).join(" · ");

export const clockText = (date) =>
  `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;

// The shared value the window bar's needs-you chip stamps with the time of a
// click, so the floor (another copy of this mod) filters to what needs you.
// One write per click: every write re-renders every mod.
export const NEEDS_YOU_ASKED = "factory.needs-you-asked";
// How long a stamp stays a request. A floor copy starts the first time it
// shows, so a floor the click itself showed must still honour the stamp; a
// stamp kept across a restart is long past this and is not answered.
export const NEEDS_YOU_FRESH_MS = 10_000;

// Whether the floor answers the stamp `asked`: newer than the last it
// answered, and fresh at `now`.
export const answersNeedsYou = (asked, answered, now) =>
  typeof asked === "number" && asked > answered && now - asked < NEEDS_YOU_FRESH_MS;

// The fleet as the window bar names it: the dispatcher's state, or why there
// is none to name. `connection` is the bar's socket state (`UiClient.run`),
// `hud` the last `Hud` value. `tone` names a theme colour.
export const fleetChip = (hud, connection) => {
  if (connection === "connecting")
    return { text: "connecting", tone: "muted", tip: "Connecting to foreman's UI server." };
  if (connection !== "live")
    return {
      text: "offline",
      tone: "blocked",
      tip: `Foreman's UI server does not answer (${connection}). It runs inside \`foreman serve\`.`,
    };
  if (hud === null)
    return { text: "waiting", tone: "muted", tip: "Waiting for foreman's first reading." };
  const dispatcher = hud.dispatcher;
  if (dispatcher === null)
    return {
      text: "no dispatcher",
      tone: "blocked",
      tip: "No dispatcher made this reading, so nothing is dispatched.",
    };
  switch (dispatcher.state) {
    case "failed":
      return {
        text: "failed",
        tone: "blocked",
        tip: `The dispatcher stopped: ${dispatcher.detail}. \`foreman serve\` starts it again.`,
      };
    case "running":
      return {
        text: "running",
        tone: "working",
        tip: "The fleet is running: foreman starts agents as slots come free.",
      };
    case "draining":
      return {
        text: "draining",
        tone: "idle",
        tip: "The fleet is draining: foreman finishes the work under way and starts nothing new. Resume it on the floor.",
      };
    case "paused":
      return {
        text: "paused",
        tone: "idle",
        tip: "The fleet is paused: foreman reads the world and starts nothing. Resume it on the floor.",
      };
    default:
      return {
        text: "unknown",
        tone: "muted",
        tip: `The dispatcher reported an unknown state (${String(dispatcher.state)}).`,
      };
  }
};

// What waits on the operator, counted as the floor counts it: foreman's
// alerts and `waiting`, the herdr agents in state `blocked` that are no
// task's agent (`waitingAgents` in `floor.js`).
export const needsYouChip = (hud, waiting) => {
  const count = hud.alerts + waiting;
  const parts = [
    ...(hud.alerts > 0 ? [`${hud.alerts} from foreman`] : []),
    ...(waiting > 0
      ? [`${waiting} ${waiting === 1 ? "agent waits" : "agents wait"} for an answer`]
      : []),
  ];
  return {
    count,
    text: `${count} need you`,
    tip: count === 0 ? "Nothing waits on you." : `${parts.join(", ")}. Click to show them on the floor.`,
  };
};

export const slotsChip = (hud) => ({
  text: `${hud.running} running / ${hud.slots} slots`,
  tip: "Agents foreman runs now, against the slots the policy allows. The floor changes the slots.",
});

// The commands that show the floor's block (the layout block of this mod with
// no `part`): one `layout.show` for each hidden node from the root down to
// it, the block included. None when all are shown or there is no floor.
// `layout()` leaves out what a layout option's `set` hides, so a floor hidden
// that way is not seen here.
export const showFloorCommands = (root) =>
  (floorPath(root) ?? [])
    .filter((node) => node.hidden)
    .map((node) => ["layout.show", { id: node.id }]);

// The nodes from `node` down to the floor's block, or null without one.
const floorPath = (node) => {
  if (node?.content?.mod === "factory" && node.content.props?.part === undefined) return [node];
  for (const child of node?.children ?? []) {
    const below = floorPath(child);
    if (below) return [node, ...below];
  }
  return null;
};
