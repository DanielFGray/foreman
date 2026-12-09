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
