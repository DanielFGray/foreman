// `tabLabel` and `hiddenTabs` are adapted from herdr-app's `sheet-tabs` mod
// (Apache License 2.0: http://www.apache.org/licenses/LICENSE-2.0; see NOTICE).

// Drops a leading status glyph while keeping a leading bracket or quote, and
// strips the `[ ! ] ` / `[ . ] ` prefix.
const cleanTitle = (s) =>
  (s ?? "").replace(/^[^\p{L}\p{N}\p{Ps}\p{Pi}]+/u, "").replace(/^\[ [!.] \] /, "").trim();

// The pane that speaks for `tab`: the first agent pane in it, else its first
// pane, else null.
export const tabLead = (tab, panes) =>
  panes.find((pane) => pane.tab === tab.id && pane.program?.agent) ??
  panes.find((pane) => pane.tab === tab.id) ??
  null;

// A tab herdr named (unnamed, or after its program) follows its agent's live
// title; a name the operator gave stays.
export const tabLabel = (tab, lead) => {
  const prog = lead?.program?.name;
  const base = tab.named ? tab.name : (prog ?? "Terminal");
  if (!lead?.program?.agent) return base;
  const live = cleanTitle(lead.title);
  // cleanTitle would strip a path's leading ~ or /, so test with only the status glyph gone.
  const path = /^[~/]|^[A-Za-z]:\\/.test((lead.title ?? "").replace(/^[^\p{L}\p{N}~/]+/u, ""));
  const telling =
    live &&
    live !== lead.terminal &&
    live !== prog &&
    !path &&
    !live.includes("@") &&
    live.toLowerCase() !== lead.program.key;
  return (tab.name === prog || !tab.named) && telling ? live : base;
};

// The right-click menu of a tab, as items for `menu-view.js`.
export const tabMenu = (tab, spaceId, name) => [
  {
    id: "rename",
    label: "rename",
    act: { do: "rename", command: "tab.rename", args: { id: tab.id }, current: name },
  },
  {
    id: "new",
    label: "new tab",
    act: { do: "run", command: "tab.new", args: spaceId ? { space: spaceId } : {} },
  },
  {
    id: "close",
    label: "close",
    confirm: `close ${name}?`,
    act: { do: "run", command: "tab.close", args: { id: tab.id } },
  },
];

// Tabs at least partly scrolled out of view on each side, nearest first.
// `gap` is the space the row puts between neighbouring tabs.
// A missing measurement means the caller must keep the previous result until layout finishes.
export const hiddenTabs = (tabs, widths, offsetX, viewWidth, gap = 0) => {
  const left = [];
  const right = [];
  if (viewWidth <= 0) return { left, right };
  let x = 0;
  for (const tab of tabs) {
    const w = widths.get(tab.id);
    if (w === undefined) return null;
    if (x < offsetX - 1) left.unshift(tab.id);
    else if (x + w > offsetX + viewWidth + 1) right.push(tab.id);
    x += w + gap;
  }
  return { left, right };
};

// Overflow popup items for `menu-view.js`, selecting the picked tab.
export const overflowMenu = (ids, tabs, panes) =>
  ids.flatMap((id) => {
    const tab = tabs.find((one) => one.id === id);
    if (!tab) return [];
    const name = tabLabel(tab, tabLead(tab, panes));
    return [
      {
        id: `select-${tab.id}`,
        label: tab.zoomed ? `${name} Z` : name,
        act: { do: "run", command: "tab.select", args: { id: tab.id } },
      },
    ];
  });

// The 1-based target index for `tab.move` when dragging `fromId` onto `toId`,
// or null when there is nothing to move.
export const moveIndex = (tabs, fromId, toId) => {
  if (!fromId || !toId || fromId === toId) return null;
  const from = tabs.findIndex((tab) => tab.id === fromId);
  const to = tabs.findIndex((tab) => tab.id === toId);
  if (from === -1 || to === -1) return null;
  return to + 1;
};

// Mouse-wheel direction to tab navigation command.
export const wheelAction = (deltaY) => {
  if (deltaY >= 1) return "tab.prev";
  if (deltaY <= -1) return "tab.next";
  return null;
};

export const newSwipe = () => ({ acc: 0, steps: 0, at: -Infinity, last: -Infinity });

// One tab per wheel notch (`event.delta_lines`). A touchpad or smooth-scrolling
// mouse sends many small pixel events per gesture: the first tab takes 20 px,
// each next 60 px, at most one switch per 100 ms so each shows. A pause over
// 250 ms, a `started` phase or a turn starts a new gesture. Returns the
// command to run or null; `swipe` (from `newSwipe`) is updated in place.
export const wheelStep = (swipe, event, now) => {
  if (event.delta_lines?.y) return wheelAction(Math.sign(event.delta_lines.y));
  const dy = event.delta.y;
  if (event.touch_phase === "started" || now - swipe.at > 250 || dy * swipe.acc < 0) {
    swipe.acc = 0;
    swipe.steps = 0;
  }
  swipe.at = now;
  swipe.acc += dy;
  const need = swipe.steps ? 60 : 20;
  if (Math.abs(swipe.acc) < need || now - swipe.last < 100) return null;
  swipe.acc -= Math.sign(swipe.acc) * need;
  swipe.steps++;
  swipe.last = now;
  return wheelAction(Math.sign(dy));
};

// Changes when tabs come, go, reorder or the selection moves: the cue to
// re-measure overflow even when no element changed size.
export const tabShape = (tabs) =>
  `${tabs.map((tab) => tab.id)}|${tabs.find((tab) => tab.active)?.id ?? ""}`;

// Names the active tab and its place in the row; a change means the row must
// scroll to it, also when a move kept the id but changed the index.
export const activeKey = (tabs) => {
  const index = tabs.findIndex((tab) => tab.active);
  return index < 0 ? null : `${tabs[index].id}@${index}`;
};
