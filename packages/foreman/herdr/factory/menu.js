// The right-click menus of the floor, as data. An item is `{ id, label, act,
// confirm? }`; the menu popup (`menu-view.js`) draws them and runs `act`. Items
// travel as overlay props, so they hold no functions. `confirm`, when present,
// is the text the item shows after its first click; a second click runs it.
import { formatAge } from "./power.js";
import { answerable } from "./question.js";

// How long a state has lasted ("3m", "1h"), empty when herdr gives no time.
export const ageText = (since, now) => (since === null ? "" : formatAge(Math.max(0, now - since)));

// The menu of a terminal chip (`handsOf` in `floor.js`).
// A question the agent waits on (`pending`, `question.js`) comes first, with a
// item per option when one click can answer it.
export const chipMenu = (chip, pending) => {
  const target = { terminal: chip.terminal, title: chip.title, status: chip.status };
  return [
    ...questionItems(chip.terminal, target, pending),
    { id: "show", label: "show", act: { do: "show", chip: target } },
    { id: "window", label: "move to a window", act: { do: "window", chip: target } },
    {
      id: "rename",
      label: "rename",
      act: { do: "rename", command: "pane.rename", args: { pane: chip.pane }, current: chip.name },
    },
    {
      id: "end",
      label: "end",
      confirm: `end ${chip.name}? ends the terminal`,
      act: { do: "run", command: "terminal.kill", args: { terminal: chip.terminal } },
    },
  ];
};

const questionItems = (terminal, chip, pending) => {
  if (pending === undefined || pending === null) return [];
  const one = pending.questions[0];
  const text = one.question.length > 40 ? `${one.question.slice(0, 39)}…` : one.question;
  return [
    { id: "question", label: `? ${text}`, act: { do: "none" } },
    ...(answerable(pending)
      ? one.options.map((option, index) => ({
          id: `answer:${index}`,
          label: `answer: ${option.label}`,
          act: { do: "answer", terminal, chip, pending, index },
        }))
      : []),
  ];
};

// The menu of a task token: its accept card (`evidence-view.js`). `url` is the
// UI server's, which the card's popup connects to.
export const tokenMenu = (token, url) => [
  {
    id: "evidence",
    label: "evidence",
    act: {
      do: "evidence",
      task: { key: token.key, label: token.label, actions: token.actions },
      url,
    },
  },
];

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

// The menu of a line header or a tile. `project` is null for a tile that is no
// project's; only a project can start a new space, in its `folder`.
export const spaceMenu = ({ project, folder, spaces }) => {
  const named = (verb, row) => (spaces.length > 1 ? `${verb} ${row.name}` : verb);
  const run = (command, args) => ({ do: "run", command, args });
  return [
    ...spaces.map((row) => ({
      id: `select:${row.id}`,
      label: named("select", row),
      act: run("space.select", { id: row.id }),
    })),
    ...spaces.map((row) => ({
      id: `rename:${row.id}`,
      label: named("rename", row),
      act: { do: "rename", command: "space.rename", args: { id: row.id }, current: row.name },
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
    ...spaces.map((row) => ({
      id: `close:${row.id}`,
      label: named("close", row),
      confirm: `close ${row.name}? ends its ${row.terminals} terminal${row.terminals === 1 ? "" : "s"}`,
      act: run("space.close", { id: row.id }),
    })),
  ];
};
