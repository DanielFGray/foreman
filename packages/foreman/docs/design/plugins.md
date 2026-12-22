# Plugins: foreman's panels, in any program that runs trellis

Status: built. foreman's panels and services are plugins of trellis, a plugin
kernel that knows nothing of foreman (`vendor/`). foreman has no plugin host of
its own: a program that runs trellis plugins, such as a web client for hc
terminals, loads the files in `packages/foreman-plugins/plugins/` and shows
their panels beside its terminals.

trellis's `docs/design/kernel.md` says how a plugin starts, waits, stops and
reloads, and what a panel is. This record holds what foreman adds.

## Goal

A feature of foreman's screen is a plugin. An edit to a plugin shows in the open
window, with no restart and no reload of the page.

- **The program owns the window.** It decides what a slot looks like, which
  panels a person has open, and how a terminal is shown. A plugin names a slot
  and colour roles, never a size or a colour.
- **serve runs no plugin that draws.** A plugin that hangs or crashes takes the
  program that runs it with it, so a panel can never stop the dispatcher.
- **serve runs the coding-plan usage readers** (`coding-plan-usage`, packed in
  `vendor/`) on a kernel of its own, because the dispatcher decides on what they
  read. A reader that fails is a plugin status, not a failure of serve. A read
  has 30 seconds, and `Quota` waits at most 35 seconds for one, then calls the
  account unreadable ("The allowance gate" in `docs/design/accounts.md`). A
  reader that never yields the thread would still stop serve. A changed reader
  takes effect when serve restarts, as all of serve's code does.
- **The floor is a pane, not a panel.** It takes a place in the layout beside the
  terminals (`packages/foreman-floor`, `docs/design/floor.md`).
- **herdr-app runs no plugins.** Its mods (`packages/foreman-herdr`) cannot load
  trellis. They share rules with the plugins (below), not panels.

Before this design, a command-block kind was also called a plugin
(`docs/command-blocks.md`). It is a **command**, defined in `commands.json`, so
that "plugin" has one meaning.

## The plugins

Each is a folder under `packages/foreman-plugins/plugins/`. The program's own
configuration names the ones to run. A plugin whose service nobody provides
waits, and draws nothing.

These provide a service and draw nothing:

| Plugin            | Provides                                                                                                      |
| ----------------- | ------------------------------------------------------------------------------------------------------------- |
| `foreman-client`  | `Factory`, `TaskGraphs`, `FleetEvents`, `FleetPolicy`, `Production`, `TaskActions`, `Fleet`: serve's contract |
| `foreman-tracker` | `Tracker`: the task board (`src/task-board.ts`)                                                               |
| `foreman-ladder`  | `LadderEditor`: the ladder board (`src/ladder-board.ts`)                                                      |
| `selection`       | `Selection`: what the operator selected                                                                       |
| `waiting`         | `Waiting`: the agents that need the operator, oldest first                                                    |

These draw a panel, or act:

| Plugin           | Slot               | Shows                                                                   |
| ---------------- | ------------------ | ----------------------------------------------------------------------- |
| `top-bar`        | `top`              | The dispatcher's state, pause and drain, the slots, the heavy queue     |
| `power`          | `top`, `right`     | A memory meter, and on demand what holds the memory                     |
| `needs-you`      | `left`             | foreman's alerts, then the terminals that wait                          |
| `dashboard`      | `left`             | A card for each project with work under way                             |
| `command-card`   | `right`            | The actions on what is selected; also provides `Offers`                 |
| `task-detail`    | `right`            | The selected task: its fields, each edited in place, and its log        |
| `alert-feed`     | `right`, on demand | What happened in the fleet, newest first                                |
| `ladder-editor`  | `right`, on demand | The ladder and the reviewers                                            |
| `tasks`          | `float`, on demand | The projects' tasks, as a list or a graph                               |
| `production`     | `overlay`, Alt+P   | What the fleet produced and spent                                       |
| `open-terminal`  | none               | Offers and palette entries that start a shell or a harness in a project |
| `palette`        | none               | Palette entries that select a project or a task                         |
| `desktop-alerts` | none               | A desktop notification and a sound for a terminal that waits            |

`desktop-alerts` is for a program that does not alert the operator itself. With
one that does, each alert comes twice.

## foreman as services

One plugin owns the connection to serve. When the connection drops,
`foreman-client` withdraws its services, and the plugins that inject them stop
and wait: their panels leave the window. When serve comes back they start again.

`foreman-tracker` and `foreman-ladder` build foreman's own services in the
program's process, as a one-shot `foreman` command does:

- Every write of a task goes through `ProjectTracker`, which routes by project to
  the project's tracker. `supports(project)` says which fields and status moves
  that tracker can make. It is read off the adapter's own methods, so no second
  list can drift.
- A dispatch through the board is the verb `foreman dispatch` runs: the
  operator's override, which does not obey a pause. `hold(task)` names the pause
  it would override, read with the dispatcher's own `holdOf`, so the card can say
  it and ask for a second click. The board builds a one-shot Dispatcher for each
  call, as the UI server's row actions do.
- The ladder board writes through the exported verbs of `foreman ladder` and
  `foreman reviewers`. The two edits those commands leave to `ladder edit` (drop
  a rung, swap two levels) go through `writeRows`, the write `ladder edit`
  applies. Every write validates the whole ladder, so a refusal reaches the panel
  with the verb's own words.

`activate` must end within the kernel's limit, and plugins start one at a time.
So a plugin that needs a slow command, such as the harness list of
`open-terminal`, runs it when its answer is first wanted.

An action that changes foreman (pause, set the slots, file a task, send keys to
a terminal) is not undone when its plugin stops.

## Selection and actions

A **selection** is a project or a task. There is one, held by the `selection`
plugin, for every panel and every open page. A click on a row or a card sets it.
`task-detail` and `command-card` follow it, and `tasks` shows the project that
was selected last, with the projects the operator pinned.

**A panel shows facts; the command card holds the actions.** A plugin with
actions on a task or a project adds a function to `Offers`
(`packages/foreman-plugins/src/offers.ts`) that answers the actions for one
selection. An offer says:

- whether it ends work: the first click arms it, the second runs it;
- whether it takes the operator's notes: the card then shows a field;
- whether it is greyed: shown, and a click does nothing;
- optionally a `warn`, which the card reads at the first click: a line to show
  while it asks for a second, or nothing to run at once.

Its run answers a line for the card and, when it started a terminal, the address,
which the card opens on the page that asked (`ShowTerminal`). A plugin that
offers actions waits while no command card is loaded.

A plugin is asked only about the selection, never about the whole fleet: a fleet
has thousands of tasks, and the program that runs the plugins also serves
terminals.

`task-detail` offers the task row actions (`TaskAction`, as the herdr floor's
chips send them), the status moves and the dispatch. `open-terminal` offers
"open <program>" on a project. `power` offers to end an orphan leftover, whose
folder was removed: on its task when the folder was a task's worktree, else on
its project. A heavy run ends by itself, and a running leftover is its owner's
to end.

## What needs the operator

`waiting` follows `hc events` once for every page. A terminal waits when it is
blocked, or when it finished a turn the operator has not seen (hc's `turn` above
the terminal's `herdr.seen` label). The rule is in `src/attention.ts` alone.

`needs-you` folds those terminals into one list with foreman's alerts: the alerts
first in foreman's order, then the terminals oldest first, because a
`FactoryAlert` has no time. A task alert whose agent's terminal waits is that
terminal's row.

## Rules shared with the herdr floor

A rule that both the herdr floor and a plugin need stays in the floor's folder as
plain JavaScript with its tests, and the plugin imports it: the memory thresholds
(`foreman-herdr/power-rules`), the chart scales and folds
(`foreman-herdr/chart-rules`), the top bar's words (`foreman-herdr/chrome-rules`).

## Authority

A plugin has full trust: it may call every verb in serve's contract, and it runs
with the rights of the program that loads it. Grants for each plugin are not
built.

## Writing one

`foreman plugins --skill` prints `src/plugins-skill.md`, which tells an agent how
to write a plugin that uses foreman's services. A plugin worth keeping lands
through the normal pipeline into `packages/foreman-plugins/plugins/<name>/`.

## Not built

- **Settings.** The plan: a setting is declared once, as a value: a dotted name
  whose prefix is its plugin, a kind (a number with bounds, a boolean, a string,
  or an enum with its values), a default and a description. That gives the
  value's type, the check on a hand-edited file and the row a settings panel
  draws.
- **A map of the fleet.** `plugins/minimap/map.ts` keeps the geometry of one, for
  a view that has a place for it.
- **A list of the plugins that wait, and for what.** A failure is in the
  program's log; a plugin that waits is silent.
- **Agents as plugins.** `open-terminal` starts agents by hand. An agent loop
  inside a plugin is not started.
- Grants for policy and project verbs.
