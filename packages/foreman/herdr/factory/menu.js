// The right-click menus of the floor, as data. An item is `{ id, label, act,
// confirm? }`; the menu popup (`menu-view.js`) draws them and runs `act`. Items
// travel as overlay props, so they hold no functions. `confirm`, when present,
// is the text the item shows after its first click; a second click runs it.
import { formatAge } from "./power.js";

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
