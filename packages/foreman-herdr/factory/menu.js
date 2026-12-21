// The right-click menus of the floor, as data. An item is `{ id, label, act,
// confirm? }`; the menu popup (`menu-view.js`) draws them and runs `act`. Items
// travel as overlay props, so they hold no functions. `confirm`, when present,
// is the text the item shows after its first click; a second click runs it.
import { formatAge } from "./power.js";
import { PROJECT_COLORS } from "./move-pane.js";

export const ITEM_HEIGHT = 26;
const PAD = 12;
const RENAME_HEIGHT = 70;
const REFUSAL_HEIGHT = 110;

// The popup's size for a menu of `count` items. A menu with a project call
// (`calls`) has room for a refusal's text and the items that follow it.
export const menuSize = (count, calls = false) => ({
  width: calls ? 340 : 260,
  height: Math.max(RENAME_HEIGHT, count * ITEM_HEIGHT + PAD + 22) + (calls ? REFUSAL_HEIGHT : 0),
});

// How long a state has lasted ("3m", "1h"), empty when herdr gives no time.
export const ageText = (since, now) => (since === null ? "" : formatAge(Math.max(0, now - since)));

// The menu of a terminal chip (`handsOf` in `floor.js`).
// A question the agent waits on (`ask`, `question.js`) comes first.
export const chipMenu = (chip, ask) => {
  const target = { terminal: chip.terminal, title: chip.title, status: chip.status };
  return [
    ...questionItems(chip.terminal, target, ask),
    { id: "show", label: "show", act: { do: "show", chip: target } },
    { id: "window", label: "move to a window", act: { do: "window", chip: target } },
    ...(chip.pane === null ? [] : [{
      id: "rename",
      label: "rename",
      act: { do: "rename", command: "pane.rename", args: { pane: chip.pane }, current: chip.name },
    }]),
    {
      id: "end",
      label: "end",
      confirm: `end ${chip.name}? ends the terminal`,
      act: { do: "run", command: "terminal.kill", args: { terminal: chip.terminal } },
    },
  ];
};

const MARK = { question: "?", permission: "!", stopped: "x" };

// The ask (a question, an approval or a stop), then one item per option. Whether a click can answer it is
// read from the screen when the item runs (`sendAnswer`), and a refusal shows
// the terminal instead.
const questionItems = (terminal, chip, ask) => {
  if (ask === undefined || ask === null) return [];
  const text = ask.question.length > 40 ? `${ask.question.slice(0, 39)}…` : ask.question;
  return [
    { id: "question", label: `${MARK[ask.kind] ?? "?"} ${text}`, act: { do: "none" } },
    ...ask.options.map((label, index) => ({
      id: `answer:${index}`,
      label: ask.kind === "question" ? `answer: ${label}` : label,
      act: { do: "answer", terminal, chip, ask, index },
    })),
  ];
};

// The wanted spaces that still exist, with the count of terminals each holds.
export const spaceRows = (ids, spaces, panes) =>
  ids.flatMap((id) => {
    const space = spaces.find((one) => one.id === id);
    if (space === undefined) return [];
    const tabs = new Set(space.tabs.map((tab) => tab.id));
    return [
      {
        id,
        name: space.name,
        terminals: panes.filter((pane) => pane.terminal !== null && tabs.has(pane.tab)).length,
      },
    ];
  });

// The trackers a project can keep its tasks in (`TRACKERS` in `packages/foreman/src/policy.ts`).
export const TRACKERS = ["tasks", "github", "linear"];

// The registry calls (`ProjectAdd`, `ProjectRemove`) an item makes: `act.do ===
// "project"`. The popup sends them over its own UI connection (`menu-view.js`).
//
// Registers the checkout at `path`. It names no tracker, so `ProjectAdd` takes
// the checkout's GitHub remote or refuses.
const registerItem = (path) => ({
  id: "register",
  label: "register as a project",
  act: { do: "project", tag: "ProjectAdd", payload: { path } },
});

// Removes project `name`; `ProjectRemove` refuses while work is under way, and
// `refusedItems` then offers the drain.
const unregisterItem = (name) => ({
  id: "unregister",
  label: "stop handling this project",
  confirm: `stop handling ${name}? its tracker, pipeline and tasks stay`,
  act: { do: "project", tag: "ProjectRemove", payload: { name, mode: "refuse" } },
});

// What a refused project call leaves in the popup: the refusal's text, then
// the way on that its error `tag` names. `NoTracker` (an add that could infer
// no tracker): one item per tracker. `WorkUnderWay` (a removal with work in the
// project): a drain, which takes no new work and drops the project when none is
// left. Any other refusal is its text alone.
export const refusedItems = (act, text, tag) => {
  const { payload } = act;
  const note = { id: "refused", label: text, act: { do: "none" } };
  if (act.tag === "ProjectAdd" && tag === "NoTracker")
    return [
      note,
      ...TRACKERS.map((tracker) => ({
        id: `tracker:${tracker}`,
        label: `register with ${tracker}`,
        act: { do: "project", tag: act.tag, payload: { ...payload, tracker } },
      })),
    ];
  if (act.tag === "ProjectRemove" && tag === "WorkUnderWay")
    return [
      note,
      {
        id: "drain",
        label: "drain: take no new work, stop handling it when done",
        act: { do: "project", tag: act.tag, payload: { ...payload, mode: "drain" } },
      },
    ];
  return [note];
};

// What a successful project call says, for the operator.
export const doneText = (tag, result) =>
  tag === "ProjectAdd"
    ? `registered ${result.name} (${result.tracker})`
    : result.outcome === "Draining"
      ? `${result.name} drains: no new work, and it drops when none is left`
      : `${result.name} is no longer handled`;

export const colourItems = (space) =>
  PROJECT_COLORS.map((colour) => ({
    id: `colour:${colour}`,
    label: colour,
    act: { do: "colour", space, colour },
  }));

// The menu of a line header, a tile, a space header, or the active-space chip.
// `project` is null for a tile or space that is no project's; only a project
// can start a new space, in its `folder`, and only a project can be
// unregistered. `checkout` is the tile's folder when it is a git checkout
// (null otherwise): only a tile in no project registers it.
// Each space row may carry `git: "main" | "linked" | null`; `git` covers a
// repo with no open spaces yet.
export const spaceMenu = ({
  project = null,
  folder = null,
  checkout = null,
  git = null,
  omitSelect = false,
  spaces,
}) => {
  const named = (verb, row) => (spaces.length > 1 ? `${verb} ${row.name}` : verb);
  const run = (command, args) => ({ do: "run", command, args });
  const repoSpace = spaces.find((row) => row.git === "main" || row.git === "linked") ?? null;
  const worktreeTarget =
    repoSpace !== null
      ? { space: repoSpace.id }
      : (git === "main" || git === "linked") && folder !== null
        ? { folder }
        : null;
  const linkedSpaces = spaces.filter((row) => row.git === "linked");
  return [
    ...(omitSelect
      ? []
      : spaces.map((row) => ({
          id: `select:${row.id}`,
          label: named("select", row),
          act: run("space.select", { id: row.id }),
        }))),
    ...spaces.map((row) => ({
      id: `rename:${row.id}`,
      label: named("rename", row),
      act: { do: "rename", command: "space.rename", args: { id: row.id }, current: row.name },
    })),
    // The home space ("~") has no colour: `colorsFor` skips it.
    ...spaces
      .filter((row) => row.name !== "~")
      .map((row) => ({
        id: `colour:${row.id}`,
        label: named("colour", row),
        act: { do: "colours", space: row.id },
      })),
    ...(project !== null && folder !== null
      ? [
          {
            id: "new",
            label: "new space here",
            act: run("space.new", { name: project, folder, focus: false }),
          },
        ]
      : []),
    ...(worktreeTarget !== null
      ? [
          {
            id: "worktree:new",
            label: "new worktree",
            act: { do: "worktree", ...worktreeTarget, action: "new" },
          },
          {
            id: "worktree:open",
            label: "open worktree",
            act: { do: "worktree", ...worktreeTarget, action: "open" },
          },
        ]
      : []),
    ...linkedSpaces.map((row) => ({
      id: `worktree:remove:${row.id}`,
      label: named("remove worktree", row),
      act: { do: "worktree", space: row.id, action: "remove" },
    })),
    ...spaces.map((row) => ({
      id: `close:${row.id}`,
      label: named("close", row),
      confirm: `close ${row.name}? ends its ${row.terminals} terminal${row.terminals === 1 ? "" : "s"}`,
      act: run("space.close", { id: row.id }),
    })),
    ...(project === null && checkout !== null ? [registerItem(checkout)] : []),
    ...(project !== null ? [unregisterItem(project)] : []),
  ];
};
