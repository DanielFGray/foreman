// Rules of the pane header (`pane-view.js`): what a pane is called, where it
// is, the ink that reads on its program's background, and the right-click
// menu. Adapted from the sheet-pane mod of herdr-app, as copied into the
// herdr-dfg layout set (Apache-2.0; see NOTICE).

// The name a pane shows. A program that sets no title leaves its terminal
// address ("t16") as the title, and an address is not a name.
export const paneName = (p) => {
  const title = p.title && p.title !== p.terminal && !/^t\d+$/.test(p.title) ? p.title : null;
  return p.name || ((p.program?.agent || p.program?.shell) && p.program.name) || title || p.program?.name || "terminal";
};

// A folder under the home folder reads as "~".
export const folderOf = (cwd, home) => {
  if (!cwd) return "";
  return cwd === home ? "~" : cwd.startsWith(`${home}/`) ? `~${cwd.slice(home.length)}` : cwd;
};

// Ink for a header drawn over a program's own background: black or white,
// whichever has the higher contrast, with the text tints derived from it.
export const headerInk = (theme, background) => {
  const rgb = [1, 3, 5].map((i) => Number.parseInt(background.slice(i, i + 2), 16));
  const linear = (channel) => {
    const srgb = channel / 255;
    return srgb <= 0.04045 ? srgb / 12.92 : ((srgb + 0.055) / 1.055) ** 2.4;
  };
  const light = 0.2126 * linear(rgb[0]) + 0.7152 * linear(rgb[1]) + 0.0722 * linear(rgb[2]);
  const black = (light + 0.05) / 0.05;
  const white = 1.05 / (light + 0.05);
  const ink = black >= white ? 0 : 255;
  const mix = (weight) =>
    `#${rgb.map((channel) => Math.round(channel + (ink - channel) * weight).toString(16).padStart(2, "0")).join("")}`;
  const foreground = mix(1);
  return {
    ...theme,
    foreground,
    muted: foreground,
    dim: mix(0.78),
    hover: mix(0.12),
    accent: foreground,
    working: foreground,
    blocked: foreground,
    done: foreground,
  };
};

// The right-click menu of a pane, as items for `menu-view.js`. `inTab` is false
// for a terminal shown outside a tab (a layout block, a window): it has no pane
// to split, zoom or close. `terminal` is null for a mod pane (a mod's own pane
// has no terminal), so the items that act on a terminal are left out: a move or
// a right-click routed to a missing terminal would act on another one.
// `parent` is the name of the terminal a kept sub-agent can go back under.
export const paneMenu = ({ pane, terminal, name, inTab, toProgram = false, parent = null }) => [
  ...(inTab
    ? [
        { id: "rename", label: "Rename", act: { do: "rename", command: "pane.rename", args: { pane }, current: name } },
        { id: "split-right", label: "Split right", act: { do: "run", command: "pane.split", args: { direction: "right", pane } } },
        { id: "split-down", label: "Split down", act: { do: "run", command: "pane.split", args: { direction: "down", pane } } },
        { id: "zoom", label: "Zoom", act: { do: "run", command: "pane.zoom", args: { pane } } },
      ]
    : []),
  ...(inTab && terminal ? [{ id: "move", label: "Move to space…", act: { do: "move", terminal, pane } }] : []),
  ...(terminal
    ? [
        {
          id: "right-click",
          label: toProgram ? "Use Herdr right-click menu" : "Send right-clicks to pane",
          act: { do: "run", command: "terminal.right_click", args: { terminal, to: toProgram ? "menu" : "program" } },
        },
      ]
    : []),
  ...(parent && terminal
    ? [{ id: "send-back", label: `Send back to ${parent}`, act: { do: "run", command: "terminal.park", args: { terminal } } }]
    : []),
  ...(inTab ? [{ id: "close", label: "Close pane", act: { do: "run", command: "pane.close", args: { pane } } }] : []),
];
