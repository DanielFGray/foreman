# The factory floor

The **factory floor** is a herdr-app mod (`packages/foreman-herdr/factory/`) that shows every
project's work live: each project is a summary card. A project's pipeline,
with a dot per task at the block the task stands at, opens in a window of its
own. The operator acts on the floor from there. It is a client of the UI contract (`docs/web-ui.md`): it
holds none of foreman's state, and it shows the last `Factory` value it
received.

## Terms

- **Getting started card**: drawn above the floor's cards, outside their scroll
  area, while a fleet-level check of
  `foreman doctor` fails (the `Doctor` stream, `docs/web-ui.md`), and gone when
  they all pass. One block per failing check: the problem, its fix command with
  a copy button, and a resume button when the fleet is paused. A check about
  one project is left to that project's card. `packages/foreman-herdr/factory/setup.js` picks the lines.

- **box**: one project in the `Factory` view, with its tokens.
- **summary card**: a card for one project with its name, task count, RAM badge, a belt of task counts per step, led by `blocked` (tasks waiting for
  other tasks, its tooltip naming what each waits for) and `queued`, where a
  click on a step selects its first task; an action row with the terminal chips, start, intake, Tasks and pipeline; landed per hour and the hours to clear the waiting tasks;
  needs-you and stuck counts with the project's top finding; RAM and CPU.
- **lane**: a token's stage: `blocked`, then the board columns (`queue`,
  `needs-you`, `authoring`, `review`, `fixing`, `landed`).
- **token**: one task, drawn as a dot in the project's pipeline window. Its
  colour is its state:
  blocked, waiting, running, ended, parked, gone, idle or landed.
- **link**: tasks of one project that wait for tasks of another, with their
  count.
- **idle project**: a project with no tokens and no trouble.

## What foreman decides

`src/factory.ts` gives the view from one reading; `src/factory-view.ts` holds
its Schemas. The UI server's `Factory` stream sends it again with each
reading. A new connection first gets the floor the reading alone draws - the
placed tokens and the heavy queue, no blocked tokens and no changes - and the
full factory of each reading follows, computed once per reading and shared by
every connected client, so no client waits twice for the same trackers and
git reads (`scripts/first-reading.ts` measures the wait).

- **Tokens** come from the reading's placements (lane = board column, node =
  the block the task stands at), its landed rows, and the blocked tasks.
- **Blocked tasks** are the one thing a reading leaves out, because the
  dispatcher never places them. `blockedTasks` reads them from each project's
  tracker: each open task with an unfinished dependency. A tracker that
  cannot be read gives no blocked tasks for its project. A blocked task that
  the reading also places stands where it is placed.
- **Actions** of a token are the actions of the reading's row with the same
  key, so the floor offers what the CLI offers.
- **Order.** `placeGraph` puts the boxes in columns and rows by the links
  between projects, so a project stands after the projects it waits for.
- **Stalls** say why each stage of a project's line, and each fleet slot, is
  or is not moving: one reason each (`src/stalls.ts`). The stages are `queue`,
  `author`, `review`, `proof` and `landing`; a placement's stage is its
  block's kind and role (an agent block is `author` or `review`, a command
  block `proof`, a land or done block `landing`). The stages group blocks
  for display; their order is not the route, because a drawing may put a
  check before a review or after a land. The queue is no block: a task stands
  at its first block from the start, and the queue is the stage of the source
  that took it. Which stage handed a task to the block it waits at comes from
  its placement (`handedBy`, set by `place`): the stage of the source that
  took it, or of the block whose exit moved it on. An exit that `fails` a
  rung sends work back, so a task it placed at a block was handed on by no
  stage; one it returned to the queue is the queue's to hand on again. The
  reasons come from the
  dispatcher's own plan, not a second judgement: each tick `planFrom` records
  why it takes no step for each candidate it skips (`Plan.waits`), and
  `stepsOf` (`src/dispatcher/steps.ts`) turns that into one step per offered
  task, which the reading publishes on its placement. A step moves; or it
  waits for power, naming the accounts of the seats this task waits on and
  the first instant the dispatcher's own seat choice could start it
  (`quotaFreesAt`; unknown for a usage wall); or another rule holds it, in
  the plan's words. The seats are the seat choice's own answer for the task
  (`seatAt`'s `Waiting`), carried through `candidatesFrom` and the plan's
  wait: the rungs at or above the task's start level and its failures, or the
  reviewers that have not failed it on this lap, each spent, on break, or on
  an account the task's own agent stopped on a usage wall, which no reading
  shows. An account whose return would not start the task is not named. The
  plan records which quota rule made the task wait: its block's own seat
  choice, or the fleet's gate that starts fallback work only while some
  account has room, which names every stopped account. A block whose seat
  choice waits on no seat is held: no seat it may draw. A pull-request
  landing whose review is posted and whose merge waits (required checks
  pending, or a merge state GitHub does not merge) is held with that reason:
  the landing and the step read one decision (`openLandingOf`). A paused fleet or
  project holds every task, and a draining fleet holds each new start, in
  the words of `holdNotice`. A stage is
  the first of these that holds:
  - `working`: a task at the stage runs, has ended and waits to settle, or
    moves this tick (the queue works when a task it handed on moves).
  - `no-power`: a task at the stage waits for power; the accounts of all such
    tasks, and the earliest return.
  - `output-full`: a task this stage handed on waits at a block of another
    stage, held or without power; `waitsOn` names that stage. Work sent
    back to a block, such as a returned review or a check that fails its
    author, fills no stage; work returned to the queue fills the queue.
  - `no-input`: otherwise; with the count of tasks held at the stage and the
    first reason, or none.

  A single paced reviewer therefore shows `working` when the plan dispatches
  it as the only seat that can read, because the plan did. Slots are the
  policy's fleet slots (`slotStalls`): each live agent holds one, then each
  agent the plan starts this tick; every free slot shares one reason, no power
  when an agent step waits for power, else no input. The web floor draws every
  stage and every slot (`stallText` in `src/floor-view.ts`); the herdr card
  says, in the same words (`packages/foreman-herdr/factory/stalls.js`), each
  stage that has work or a reason, leaves out a stage with no input and nothing
  held, and colours the ones that hold work back; the herdr floor's top bar says
  how many slots are free and why, or that all work, and each slot's task or
  reason in its tooltip.
- **Alerts** are what needs the operator: a failed dispatcher, a policy file
  error, stopped pipelines, unreachable trackers, and the attention rows.
- **Meters** are each account's usage windows.
- **Power** is RAM, as a `power` value (`src/power-view.ts`; pure rules in
  `src/power.ts`; read by `Machine.power` in `src/machine.ts`, once per
  reading). `Fleet.terminals` lists every live terminal of this host, foreman's
  and the operator's, with the pids its tree starts from. One pass over
  `/proc` gives each terminal's tree, counting each process once in the
  nearest terminal above it. Memory is PSS (`smaps_rollup`; RSS where that is
  unreadable); CPU is the change in `utime + stime` since the previous reading,
  so it is null on a Machine's first reading. A terminal rolls up to its task
  (the `fm.task` label, else the task worktree its folder is) and to its project
  (the checkout, task worktree or verify checkout that holds its folder), so the
  view gives a total for each project, each token and each terminal chip.
  **Leftovers** are processes in no live terminal's tree whose folder is a
  project checkout or a foreman worktree, with their size, project, task, age
  and kind: `orphan` (its folder was removed, so ending it is safe), `heavy` (a
  heavy run that holds a slot, or a child of one: it ends by itself) or
  `running` (anything else, such as a service or the plugin host: only its
  owner can say it is done); they count in their project's and task's totals.
  **Machine** gives the total RAM (with `availableMemory` beside it), the memory pressure averages
  (`some` and `full` over 10 s, the brownout signal), the load average, and
  the share of all cores busy since the previous reading (`cpu`, from the
  `cpu` line of `/proc/stat`; null on the first reading).
  **History** keeps used memory and pressure at 5 s, 1 min, 10 min and 1 h
  steps, 60 points each, in the Machine's own process memory: a measurement, so
  a restart starts empty. **Kills** are the kernel's OOM kills of the last
  hour, read from the kernel log once a minute, with the project, task and
  terminal of a process an earlier reading saw (`how: "seen"`), else by name
  only (`how: "name only"`, and those fields are unknown); null when the log
  cannot be read. Power is null when `/proc` or the multiplexer cannot be read.
  It is a hint, never a dispatch gate.

## What the mod draws

- **The floor.** The cards flow in one order through columns that fill the
  floor's width (`places.js`): as many columns as fit at 340 px times the
  zoom, widened so they fill the width exactly, each card into the shortest
  column, so a short card leaves no gap under it. The order is the
  operator's (foreman's `FloorLayout.order`, saved with `FloorOrder`), then
  the busy projects, then the idle ones. A drag moves a card in that order:
  a line shows where it will go, before or after the nearest card. A layout
  file written when cards had free places reads those places in reading
  order. `arrange` computes every card's place, and the floor draws each
  card absolutely there, so the drawing, the minimap, dragging and scrolling
  read one layout. Only
  registered projects are cards. Idle projects are cards with no step line or
  flow. Spaces in no project appear as tiles above the project cards. The floor draws no pipeline, so a
  link between projects ("waits for") and a block's out-of-quota state show
  nowhere on it.
- **Cards.** `card.js` holds the pure data (`beltOf`, `cardOf`); `card-view.js`
  draws it. Under the header, one line of text names each step that holds
  tasks, in drawing order, with its count ("11 queued · 2 author"); a step
  with none is left out, and a card with no busy step has no line. Flow reuses
  `blockStatsOf` and `clearsInHours` (`findings.js`); the power reading has no
  per-project history, so the card shows figures only.
  - _The action row_ comes at the bottom. Its icons carry a tooltip and an accessibility label each
    (`iconButton` in `parts.js`; the Lucide icons are in `packages/foreman-herdr/factory/icons`,
    see its `NOTICE`). After the terminal chips and start button, the speech bubble is "say" (see Say below). The tree
    icon opens the project's Tasks window (see "The Tasks window"). The pencil
    opens the project's pipeline window (tasks and editing); for a project
    with no pipeline the window offers `+ source` to start drawing one.
  - _The start button_ is a plus icon after the terminal chips. See "Terminals
    start and end".
  - The `Pipeline` streams stay open for every project, because the belt and
    the findings read the drawings.
    `packages/foreman-herdr/factory/floor.js` orders the cards (`floorOrder`); `bun test` runs it.
    A summary card is a retained nested view (`card-entity.js`), because herdr-app
    gives one render 50 ms and builds a nested view apart from its parent with a
    budget of its own. The floor holds one card per project and mounts it; it never
    builds one in `render`. `syncCards` (`main.js`) computes each card's props
    (`cardPropsOf`, `card-props.js`: its data, terminals, filter dimming, badges,
    previews, ages, zoom, theme stamp, open start menu), creates the card with
    `cx.new`, pushes changed props with `set_props` (`cardMoves` decides which),
    and releases the card of a project that left. It runs from the `Factory`
    stream handler, and 30 ms after any floor render, because herdr-app's live
    data (agents, panes, theme) and every floor state change rebuild only the
    floor. A card draws only from its props. A handler that runs under a card
    notifies the floor through `redraw`, since a card's own `cx.notify` redraws
    only that card.
- **A project's drawing** comes from a `Pipeline` stream the mod keeps open for
  each project on the floor, and stops when the project leaves it. The pipeline
  window draws it, with the tokens as dots. A waiting
  token queues on the wire it arrived by, like items on a belt in front of a
  machine. Each token carries that wire as `via` (the `from` and `port` of a
  wire that enters its block). The line starts at the block and runs back
  along the wire, round its bends. It shows four tokens, nearest the block
  first, then a "+n" label for the rest. Every other token stands under the
  block it is at: a running task, a task with no wire, or one whose wire the
  drawing lacks. A token at a block inside an expanded composite stands at the
  composite. Tokens with no block (blocked and landed tasks) stand in a strip
  above the drawing, blocked first. The gap between blocks is wide enough for
  four tokens (`MIN_GAP` in `src/pipeline-layout.ts`). A block's rate label
  still counts every waiting token at it, queued or not
  (`packages/foreman-herdr/factory/drawing.js`, `floor.js`).
- **Agent rail and strip** (`agent-strip.js`, `agent-rail-view.js`,
  `agent-strip-view.js`). One list model (`agentRailModel`) feeds two
  densities:
  - _Side rail_ (`part: "rail"`): collapsible vertical list of every terminal
    `agents()` lists across local and remote machines, its live child helpers,
    and unlisted harness terminals. Shows program icon, `space · tab`, remote
    machine, foreman project/task/model, time in status (`AgentInfo.since`),
    pins (via `terminal.pin`), and helper sub-agent trees. Groups by urgency
    (`Needs you` / `Done` / `Working` / `Idle`) or by space (synced through
    `shared("agents.sort")`) and publishes the focusable stepping order with
    `setAgentOrder` for `alt-up`/`alt-down`. Collapsing resizes the
    `agent-rail` layout block through `layout.resize`.
  - _Top-bar strip_ (`agent-strip-view.js`): collapsed horizontal icon view of
    the same model. Hover shows name, `space · tab`, machine, project, task
    title, model, time in status (`AgentInfo.since`), and status.
  Left-click focuses the pane in place (`focusAgent`, falling back to
  `terminal.peek` for pane-less helpers). In the expanded rail, a waiting
  agent's row opens its card and its Open button focuses the terminal.
  Right-click opens the terminal menu.
- **Terminal chips** (`handsOf` in `packages/foreman-herdr/factory/floor.js`).
  Terminals in the agent strip leave the chip row. Other terminals appear in
  the action row of the project whose deepest checkout contains their live
  folder. A space whose terminal is a task's agent belongs to the task's
  project wherever its worktree is, after the project's own spaces.
  Other terminals outside a checkout appear on their space's tile. Each
  chip shows status, name, time in state when known, and a RAM badge. Hover
  shows the title, folder and any available preview. Click opens the
  terminal where `factory_terminals` says (`routeOf`).
- **Right-click menus** (`menu.js` builds the items as data, `menu-view.js`
  draws them). herdr has no menu API for a mod, so a right-click opens a
  `popup` overlay at the pointer that is another copy of this mod
  (`part: "menu"`), with the items as props. An item with a confirm text asks
  on its first click and runs on its second. A terminal's menu
  (`openTerminalMenu` in `show.js`, the same for chips, the top-bar strip and
  the rail) leads with the question a waiting Claude Code agent asks, read
  from hc as the menu opens, so no copy of the mod keeps question state for
  another. A chip's menu: show (by the
  placement rule), move to a window, rename (`pane.rename`, through a text
  input in the popup) and end (`terminal.kill`, with confirm). A card's
  and a tile's menu (`openSpaceMenu` in `show.js`, shared with space headers in
  the agent rail when grouped by space and with the active-space chip in the
  window bar) has, for each space of the card or tile: select (`space.select`,
  omitted when `omitSelect` is set for the already-active space), rename
  (`space.rename`) and close (`space.close`, whose confirm says it ends the
  space's terminals); and, for a project, a new space in its checkout
  (`space.new`, without taking focus). Before opening, `openSpaceMenu` runs a
  bounded `git rev-parse` probe on each space's live folder (and on the card's
  or tile's folder when registering an unhandled tile or when a project has no
  open spaces yet), so a slow remote machine cannot hold the menu. For any
  space or project inside a git repository, the menu adds `new worktree` and
  `open worktree`; for a linked worktree space, it also adds `remove worktree`.
  Each worktree item opens herdr-app's shipped `worktree` dialog
  (`mod: "worktree"`, props `{ space, action }`, or `{ folder, action }` for a
  project with no open space), which creates, opens or removes linked
  worktrees. The factory keeps no copy of its rules (root, folder layout,
  branch slug, remove checks), so herdr-app stays their one owner.
  The menu also edits the project registry through the UI contract (the popup
  holds its own connection, as the accept card does). A tile in no project,
  whose folder is a git checkout's root (`git rev-parse --show-toplevel`),
  has "register as a project": `ProjectAdd` with that path and no tracker, so
  `add` takes the checkout's GitHub remote. When it fails with `NoTracker`,
  the popup shows the text and one item per tracker (tasks, github, linear)
  that repeats the call with it; any other refusal is shown as text. The
  popup picks follow-ups by the failing error's `_tag` (`causeError` in
  `reason.js` keeps it). A project's menu has "stop handling this project"
  (with a confirm): `ProjectRemove` with mode `refuse`. While work is under
  way it fails with `WorkUnderWay`; the popup shows the text and offers
  "drain" (mode `drain`: no new work, the registration drops when none is
  left). A call that succeeds shows what it did and closes.
  `menu.js` holds the rules (`spaceMenu`, `refusedItems`, `doneText`).
  (`packages/foreman-herdr/factory/power.js` holds the rules, `power-panel.js` the drawing;
  `bun test` runs the rules). Sizes all go through `formatBytes` ("340M",
  "1.2G").
  - _Badges_: a figure on each card's header and hand-terminal chip,
    grey below a tenth of the machine, warm to a quarter, hot above. Hovering a
    badge shows the terminal's CPU and top processes; a card's
    badge adds its terminals and leftovers.
  - _The meter_ is in the window bar (see "The window bar"): the machine's
    CPU with a sparkline of its recent readings (`CPU_POINTS` in `power.ts`,
    one bar per reading, warm from 75%), RAM used over total, the 1-minute
    load, and the grid state from memory pressure: `brownout` when `some`
    reaches 10%, `blackout` when `full` reaches 5% (both show the "no power"
    icon). The tooltip says each in words (`meterOf` in `power.js`). The CPU
    points are `Power.machine.cpuHistory`, kept by the same `Machine` sampler
    that reads CPU for the power reading, so the bar and the Power section
    never sample twice. The Power section keeps the memory and pressure graph.
    Without a power reading or a free-memory figure there is no meter.
  - _The Power section_ of the agent rail
    has the history graph (used memory against the machine, and `some`
    pressure; a toggle picks the 5 s, 1 min, 10 min or 1 h level), the
    leftovers, the consumers (projects, tasks, terminals with their top
    processes) and the kernel's recent OOM kills. A leftover is a process in no
    terminal's tree. The rail lists those of 256 MiB or more with the "no input"
    icon (`LEFTOVER_MIN_BYTES`: a smaller one is not worth a click). Its `end`
    button arms on a right-click, the next click runs
    `kill` through the mod's `exec`, only while the pid still carries the name
    it was read with. Foreman never ends a leftover itself.
  - _Findings_ gain `hog` (a task or project holding 30% of the machine, or the
    top consumer while the grid is under pressure) and `leftover`; a click on
    either opens the Power section. The icons are `packages/foreman-herdr/factory/icons/*.svg`.
- **Terminals start and end on the floor.** A plus icon ("Start a shell or
  agent in this project") follows the chips in each card's action row, and sits in the
  header of each tile with a folder. A click opens a row of choices: `shell` and
  each installed agent (`knownAgents`), and the plus becomes a cross that closes
  it. A choice starts in the project's folder as a new tab of the
  project's open space (`tab.new`), or as a new space named for the project when
  it has none (`space.new`); neither takes focus (`startCommand`, `handsOf`'s
  `spaceIds`). A chip's `end` is in its menu. The top bar's `tidy` opens every open window again
  in a grid over the floor (`tidyPlaces`). herdr cannot list open windows, so a
  terminal window is listed in the shared value `factory.terminal-windows`: a
  chip's click adds its terminal, the window's `×` removes it, and tidy drops a
  terminal that ended.
- **Zoom.** When Herdr focuses an agent in a project, that project's card
  fills the floor width above the one-line cards of the other projects.
  Unplaced space tiles stay above the cards. The belt highlights the step
  that holds the agent's task. Under the belt and the action row are three
  tabs (`packages/foreman-herdr/factory/card-tabs.js` folds their data,
  `card-tabs-view.js` draws it). The floor keeps the last tab picked for every
  project and starts on Agent.
  - _Agent_: the task's title, current step and model, its runs newest first
    (rung, work, ending, wall reason, rounds; a landed author run reads
    `landed`), and up to four recent task log lines, all from
    `foreman show --json`.
  - _Project_: the project's alerts from the `Factory` value (parks, agents
    waiting on an answer, protected holds), each with the actions the side
    panel offers; then its work-queue entries, then the first three other
    tasks of `foreman queue --json --project` in score order. A task granted
    through a queued epic has no place of its own, so it counts as a task-list
    task.
  - _History_: from `foreman runs --project --json` over the last 30 days, the
    latest five landings (when, which rung) and, per rung, its author runs,
    how many landed and their mean rounds. Each run's `role` and `landed`
    come in the JSON, by the tasks package's `roleOf` and `landedOf`; a
    landing's time is when the author's run closed.
  The Project and History tabs are read only while a card is zoomed and that
  tab shows, at most every 10 seconds. An agent with no task still expands
  its project's card, and its Agent tab says it has no task. Focusing a
  non-agent keeps the view. Click empty floor or press Escape while the floor
  has the keyboard to return to the overview. Ctrl+wheel or a pinch scales
  the overview. A plain wheel scrolls it.
- **Navigation.** While the floor holds the keyboard (click it): Shift+1 fits
  every card in the view, Shift+2 fills the view with the selected token's
  card, F follows the selected token (each reading keeps its card in sight; a
  "following" chip in the top bar stops it), Escape stops following. A manual
  scroll or zoom, or a new selection, also stops it. A token is selected from
  the switcher or by stepping with N; the floor itself draws no tokens. A mod
  can read neither an element's place nor set a scroll offset, so the floor
  measures each card's size, packs the cards itself (`arrange` in `places.js`,
  over `masonry` in `view.js`) and scrolls by revealing an
  invisible anchor at the computed rectangle. A minimap in the floor's corner
  shows every card and the view; a click on it scrolls there. It hides when the
  view shows the whole floor.
- **The switcher.** While the floor holds the keyboard, `/` or Ctrl+K opens a
  card under the top bar with a text field over every task token, herdr agent
  that is not a task's, other terminal and space, ranked by `fuzzyRank` (each
  word of the query is a subsequence of the item's text; prefix and word-start
  hits and runs score higher). A row gives the kind, name, project, status and
  time in state. Up and Down move, Enter shows the pick as a click on its chip or
  token would (`routeOf`; a space is selected), Escape closes. While the field
  has text, everything the matches do not light is dimmed and the floor scrolls
  to the best match's card. `packages/foreman-herdr/factory/triage.js` holds the pure parts.
- **Editing is in a window per project** (`packages/foreman-herdr/factory/pipeline-window.js`).
  The pencil icon on a card opens that project's pipeline
  window: a floating window (`part: "pipeline"`, key `pipeline-<project>`, so
  opening it again brings the open one back in place and herdr remembers where
  it was dropped). It is another copy of the mod with its own connection,
  `Pipeline` stream and `Desk` (`desk.js`; the floor's desk only holds the
  readings the cards use). The window draws the pipeline with a dot per task.
  It opens fitted to show the whole drawing; Ctrl+wheel, a pinch, or the
  title bar's −, percent (fit) and + buttons zoom it, and it scrolls. A block
  is moved by dragging it: the release sends a `Move` draft edit, saved or
  discarded with the others. A
  click on a block selects it and an inspector column shows the block's
  settings, exits and instructions, and the tasks at it; the drawing shows a "+"
  on each wire and the editor's prompt (`packages/foreman-herdr/factory/editor.js`). Shift-click
  picks blocks for a composite, and a drag moves a block. Each change goes to
  the project's draft through `PipelineEdit`, and a draft shows save and
  discard. A composite opened from the pipeline is edited the same way through
  the `Composite` verbs. A project with no blocks starts
  from `+ source` in its window. The window takes no keyboard
  when it opens, and only its title bar drags it: its body stops every press.
- **A card answers what an agent waits on.** Claude Code reports its state to
  its terminal (OSC 7501, the Program Status Protocol), and `hc get` keeps the
  report. For each blocked or errored Claude Code agent the rail reads that
  status and shows a card when you expand the agent. The right-click menu
  reads the status again when it opens. There are three kinds of card.
  - `question`: `answer: <question> (<A> · <B>)`. A click on an option presses
    down once per option above it, then Enter, which submits a lone question.
    One of several questions, and multi-select, are answered in the terminal.
  - `permission`: `approve <tool>: <target>` (an approval card). The status
    carries no options, so the card reads the dialog's numbered lines from the
    screen (Yes / Yes, and always allow / No, as Claude draws them) and presses
    the same keys. It also refuses unless the cursor stands on option 1.
  - `stopped`: a turn that ended on an API error reports `state: "error"` with
    the error text in `msg`; a login error reports `kind: "auth"` (or `/login`
    in the text). The card has one button, Continue, which sends the message
    `continue`. A login error has no Continue, only the terminal. The card only
    shows: foreman's own workers are stopped by the dispatcher after
    `stallGraceMinutes`, and the rail never presses Continue itself.

  The keys go only while the terminal's screen shows the ask (`refusal`): the
  question and every option, or the permission's target and exactly its
  options, or the error text. Otherwise the card says why and the menu shows
  the terminal.

  A sent answer is checked (`deliveryOf`). Five seconds after it, if the agent
  still waits in the same wait and the screen still shows the ask, the card
  turns red with Retry. If the screen moved on, the rail reads the ask again.
  Ten minutes after the send an unarrived answer expires: the card says "not
  delivered" and shows its options again. The menu popup (a separate copy of
  the mod) sends without this check.

- **A double-click shows the agent.** A token's `terminal` is the hc terminal
  of its task's live agent: the role its block runs, else the author's
  (`terminalOf` in `src/fleet.ts`). A double-click on a block in the pipeline
  window where exactly one task has an agent, shows that agent where the layout's
  `factory_terminals` choice says (Settings > Look): in a floating window over
  the floor (the default), in the layout's agent block beside the floor
  (`split`), in its own space and tab (`tab`), or in the layout's terminal block
  below the floor (`main`). `split` and `tab` run herdr-app's `agent.focus`; an
  agent block shows the agent it chose. `main` runs `pane.focus` on
  the terminal's pane, which selects its space and tab. The selected task inspector's
  `agent` button does the same for the selected token (the pipeline window's
  inspector has one for each task at the selected block); with any choice but `window`, a `window` button beside it
  opens the window instead.
- **A task's window follows the task.** The window is a title bar (this mod,
  `part: "window"`) above the task's terminal. When the task's terminal
  changes (the review starts) the floor opens it again on the new terminal in
  the same place, and it closes when the task lands, leaves the floor or has no
  agent. herdr's shared value `factory.windows` lists the tasks with a window,
  so the windows open again after a restart. The title bar's `dock` closes the
  window and runs `agent.focus`, so the agent shows in the agent block or its
  tab; `×` closes the window (`packages/foreman-herdr/factory/windows.js`). A terminal has one
  size, so while a window shows it the agent's own pane takes the window's
  size.
  A chip's window is bound to its terminal, not to a task: it is keyed
  `factory/terminal/<address>`, is not in `factory.windows`, is not followed,
  and herdr opens it again after a restart (`keep`). Its title bar shows the
  terminal's live title, has no `tab` button, and `×` closes only the window
  (`terminalWindowSpec`).
- **A hover shows an agent's last turns, else its screen.** Hovering a terminal
  chip asks `AgentHistory` for the agent's last 4 turns (the
  session history, `docs/web-ui.md`) and adds them to the tooltip, one line each,
  labelled `asked`, `reported` or `note` and cut to fit (`glance.js`). Each
  terminal's answer is kept 4 seconds before the call is made again. While the
  call is pending, and when it answers null (no session found), the tooltip
  shows the screen instead: the hover also reads the terminal once (`hc read`)
  and takes the last 8 non-blank lines. The selected token's side-panel detail shows the last 16 lines in a
  monospace box and re-reads every 2 seconds while the token stays selected;
  no other token is polled, and a read waits for the last of its kind. `screen.js`
  strips ANSI escapes and cuts the lines.
- **Each block shows its rate and its queue.** Under the production tab's
  range, a block shows the runs that closed at it per hour and the tokens
  waiting at it (`blockStatsOf` in `packages/foreman-herdr/factory/floor.js`). A composite
  sums the blocks it covers. The bottleneck of a line is the agent or check
  block whose queue would take longest to clear at its rate, a queue at a
  block with no rate the longest. Gates and landings record no runs, so their
  rate says nothing, and they are never the bottleneck. The queue is counted
  from the live tokens, so a label agrees with the tokens under it. A block
  with a recorded run time also shows its p50 after the rate ("2.1/h · 8m"),
  from the runs that closed at the block itself, failed ones too.
- **Findings.** The agent rail lists what the production numbers say, one
  sentence each ("verify in foreman takes 8 min (p90 14 min): 2.5 h over 12
  runs; 3 tasks wait"). The total is the measured time of the block's runs in
  the production tab's range (`RunTime.total`), so a check's total is the time
  tasks spent waiting on it. `findingsOf` in `packages/foreman-herdr/factory/findings.js` decides
  what is true (a check with a p50 of 5 min or more, a bottleneck with at
  least two tasks waiting, a rung that failed a quarter of five or more ended
  runs) and returns data; `findingText` only phrases it. A click on a finding
  about a block opens that project's pipeline window.
- **The Tasks window.** The tree icon on a card opens the project's Tasks
  window (`packages/foreman-herdr/factory/tasks-window.js`), a tech tree of its open and
  in-progress tasks. The window is another copy of the mod with its own
  connection. It calls `PipelineGraph` for the tree and asks again whenever a
  task enters, leaves or moves on the project's `Factory` tokens
  (`tokensSignature`). `layoutOf` (`tech-tree.js`, pure, run by `bun test`)
  places each task as a node at the server's column and row, packed to close
  the gaps the epics leave, and joins each node by a line to every task it
  waits for. An epic that has tasks in the graph is a coloured frame round
  them, not a node. A task that waits for others is locked and drawn dim. A
  task in progress glows and names its step, taken from the floor's token with
  the task's key (`token.node`, else its lane); a click on that step opens the
  project's pipeline window with that task's block selected. With no open task
  the window says how to add one.
  The step name on an in-progress node is the link to the pipeline window.
  Tasks have no step modes: the graph is a read of what waits for what and
  where each task stands. The work queue and fallback are the only grant of
  new work.
- **Window sizes.** herdr-app has no resize for a floating window, and sizes
  one to its content when its spec names no size. So the pipeline and Tasks
  windows carry their own size (`packages/foreman-herdr/factory/resize.js`): the grip in the
  bottom-right corner changes it, no smaller than 420 by 260, and the last
  size of each kind is kept in shared state (`factory.windowSizes`) for the
  next window of that kind.
- **The production tab.** The top bar switches between the floor and the
  production tab (`packages/foreman-herdr/factory/production.js`, pure geometry in
  `chart.js`). Tasks are the items, blocks the machines, and models spend
  tokens and money as fuel. Production rows are what each kind of step turned
  out over the range (authored, reviewed, checked, landed) and the waste
  (runs that ended stopped, vanished or walled); consumption rows are what
  each model spent, as cost, tokens or minutes. A click puts a row on the
  graph; a picked step row shows its parts and its run time (p50, p90, total), and
  the waste row its split by rung. The range, who launched the runs and the
  project are filters. Foreman folds the
  runs (`src/production.ts`, the `Production` verb; `src/production-view.ts`
  holds the Schemas), and the mod only draws. The mod asks again on each
  filter change and every minute, on either page, because the block labels
  read the same answer.
- **Requests go one at a time per draft** (`packages/foreman-herdr/factory/requests.js`), in
  the order the operator made them, so each edit acts on the drawing the one
  before it left. While one waits, only its answers move the drawing; a stream
  frame may have been read before or after the waiting edit. A refused edit
  drops the edits and saves made on top of it.
- **Say** (`say.js`, `say-view.js`). The speech-bubble icon on a project card
  ("Add work: tell this project's intake agent what needs doing.") opens a small
  popup titled "Add work to <project>" with a text input and no picker; the
  top bar's "say" button opens the popup with a project picker that starts on
  the selected token's project, else the first project. Submitting runs `foreman intake <project> <words>`
  (`src/intake-command.ts`), which sends the words into the project's live
  intake agent, or starts one in its checkout (`Fleet.intake`; the rung is the
  policy's intake rung, the instructions are `prompts/intake.md`), and prints
  its hc terminal. The floor then shows that terminal where `factory_terminals`
  says (`showTerminal`). The agent interviews the operator in its own terminal
  and files tasks at `open`; it never dispatches. Its terminal carries
  `fm.intake=<project>` and neither the fleet nor the task label, so the roster
  never reads it as a worker.
- **The top bar** holds the floor's own controls, each as wide as its longest
  label: the floor and production tabs, the needs-you, working and idle
  counts, pause or resume, the say button, the slot count with − and + (the
  window bar shows how many run), tidy, and stop following. The status follows in one strip that
  clips at the right edge: a lost connection, the last action's result, the reading's time, what the floor follows. A
  status that changes never moves a control. The fleet's state and the
  machine meter are in the window bar, which every space shows.
- **Plan usage** (`usage-bar.js`) is herdr-app's `usage` mod copied into
  this mod (Apache-2.0; `usage/` holds its unchanged probes, service and
  formatting, and is left out of the lint). It lives in the window bar
  (`chrome-bar.js`), which every foreman layout has in every space, because
  quotas belong to the machine's accounts, not to the floor. The bar's copy
  reads each
  signed-in agent service itself (Claude, Codex, OpenCode, Cursor; an
  optional `usage.json` in the app folder picks them), every 30 seconds, and
  publishes the snapshot through `shared("factory.usage")`. The window bar shows
  a segment per service with numbers, closest to a limit first, and a refresh
  button. A click on a segment opens its popup (`part: "usage"`): each window
  with what is left, its reset, a tick where an even spend would stand and
  the pace, then balances and sections, a refresh (the `factory.refresh`
  command) and the service's dashboard. This reading is the bar's own;
  foreman's quota gate reads the accounts separately (the factory stream's
  `meters`), and the two can differ.
- **Alert icons.** A `line`-scope alert (a stopped pipeline, an unreachable
  tracker, a held project) puts a red "!" on the project's card header; a
  `task` or `floor` alert has no icon. The tooltip gives the reason, and a
  click opens the project's pipeline window. The agent rail lists every
  alert with its actions (`alertMarksOf` in `packages/foreman-herdr/factory/floor.js`).
- **The window bar** (`part: "bar"`, `packages/foreman-herdr/factory/chrome-bar.js`) replaces the
  layout's title strip, tab row's panel toggles, sidebar footer buttons and clock.
  A mod element cannot be a window drag region, so the bar is its own block of
  the layout with `window_drag: true`, above the floor block; the gap between its
  two groups takes the press and drags the window, and each button stops its
  press. The left group has the Files and Changes toggles (the layout's `panel`
  block; none when it has none; the shown panel is remembered per space in the
  mod's `localStorage`), the palette button and the settings button, with a dot
  while an update waits. The right group has the fleet, the plan usage
  segments (see "Plan usage"), the shown space's machine and branch
  (`whereText`, a button that opens the active space's menu via `openSpaceMenu`
  on click or right-click), the wall clock and, only where `window().buttons`
  says the system draws none, minimize, maximize and close. `chrome.js` holds
  the pure parts.
  - _The fleet_ comes from foreman's `Hud` stream (`docs/web-ui.md`), over the
    bar's own connection to the UI server, not the floor's `Factory` stream
    and not a shared value: every `setShared` re-renders every mod, too often
    for a value that changes with each reading. It shows a state chip
    (`running`, `draining`, `paused`, `failed`, `no dispatcher`; `connecting`,
    `offline` while the UI server does not answer, and `waiting` before its
    first value), the needs-you count, running agents against slots, and the
    machine meter. Each has a tooltip in plain words (`fleetChip`,
    `needsYouChip`, `slotsChip`). While the connection is down only the state
    chip shows, so no old value reads as current. The bar connects where its
    own `url` prop says, so a layout that gives the floor block a `url` gives
    the bar block the same one.
  - _The needs-you count_ is the floor's: the `Hud`'s alert count plus every
    herdr agent in state `blocked` whose terminal is none of the `Hud`'s task
    terminals (`waitingAgents` in `floor.js`). A click stamps the shared value
    `factory.needs-you-asked` with the time (one write per click), and shows
    each hidden node from the layout's root down to the floor's block
    (`showFloorCommands`). The floor reads the stamp when it draws and, while
    the stamp is under 10 seconds old and newer than the last it answered
    (`answersNeedsYou`), filters to the needs-you group on the floor tab, as
    its own needs-you button does; it sets the filter rather than toggling
    it. The age rule lets a floor that the click first showed answer it, and
    keeps a stamp saved before a restart from answering again. `layout()`
    leaves out what a layout option hides, so a floor hidden by an option
    stays hidden. A layout with no floor block has nothing to show, so the
    click does nothing there.
- **Needs you** counts foreman's alerts and every herdr agent in state
  `blocked` that is no token's agent (`needsYouOf` in `packages/foreman-herdr/factory/floor.js`).
  The top bar shows it with the working and idle counts (`triageOf` in
  `triage.js`; a task's agent counts once, and `done` counts as idle), and the
  window bar shows the same count in every space. A click
  on a count dims everything but that group's cards and chips, the same dimming
  as the switcher; a second click clears it. With the floor focused, N selects
  and scrolls to the next agent of the group (need-you when none is chosen) and
  Enter shows it; Escape clears the group. The agent rail shows each
  blocked agent with a one-line summary of its question or alert. Clicking
  the row expands its card with answer keys and task actions. Open shows the
  terminal directly. Alerts without a rail agent have their own Needs you
  rows, including an Open button when the task has a terminal.
- **The selected-task inspector** shows the selected token, its terminal and
  actions. Its hide button hides it until a selection changes. The agent rail
  shows the result of its own actions and the floor's status strip shows the
  result of floor actions. An action that ends or discards work
  (`cancel`, `close`, `kill`, `complete`, `release`, `requeue-fresh`)
  asks for a second click.

## Connection

`packages/foreman-herdr/factory/rpc.js` writes Effect RPC's JSON messages by hand, because a
mod cannot load foreman's modules. It connects to `ws://127.0.0.1:7341/rpc`
unless the layout's `url` prop names another, reconnects every 2 seconds, and
sends each open stream's request again on each new socket. It writes one message at a
time: herdr's socket stops when a write starts before the last one ends. It
also closes when a read ends while a write is in flight; then a call waiting
for its answer fails though foreman applied it, and the streams show the true
state after the reconnect. A stream value
redraws through the context `init` received, which outlives every event
handler's.

## Install

The mod does not place itself (`mod.json`: `"place": "none"`). Link the
folder into herdr-app's mods folder and name it in a layout block:

```json
{ "id": "factory", "type": "block", "content": { "mod": "factory" } }
```

A layout that drops its own title strip puts the window bar above the floor, in
a block that drags the window (root `"titlebar": "none"`):

```json
{
  "id": "factory-bar",
  "type": "block",
  "size": { "px": 32 },
  "window_drag": true,
  "content": { "mod": "factory", "props": { "part": "bar" } }
}
```

The shipped layout places the collapsible agent rail inside `sheet` in
`foreman-left.json`. Other layouts can mount the same block:

```json
{
  "id": "agent-rail",
  "type": "block",
  "size": { "px": 260 },
  "min": 44,
  "max": 420,
  "content": { "mod": "factory", "props": { "part": "rail" } }
}
```

To keep the rest of a layout (the spaces and agents lists, tabs, pane
headers), clone the layout and put the floor in a column above its terminal
block, so a divider between them sets the floor's height. A key bound to
`layout.toggle` with the block's id (`"layout.toggle:factory"` in
`keys.json`) shows and hides it.

To show a picked agent beside the floor, put the floor block in a row with an
agent block, hidden, and declare the placement choice at the layout's root;
choosing "Beside the floor" shows the block. Add `main` to the choices to show
a terminal in the layout's terminal block:

```json
"options": {
  "factory_terminals": {
    "kind": "choice", "label": "Factory terminals", "default": "window",
    "choices": [
      { "value": "window", "label": "Window" },
      { "value": "split", "label": "Beside the floor" },
      { "value": "tab", "label": "Its tab" },
      { "value": "main", "label": "Terminal below" }
    ],
    "set": { "split": { "factory-agent": { "hidden": false } } }
  }
}
```

```json
{
  "id": "factory-row",
  "type": "row",
  "children": [
    { "id": "factory", "type": "block", "size": { "weight": 3 }, "content": { "mod": "factory" } },
    {
      "id": "factory-agent",
      "type": "block",
      "size": { "weight": 2 },
      "hidden": true,
      "content": { "agent": "focused" }
    }
  ]
}
```

### Floor only, or floor above main

The layout, not the mod, says whether a terminal block shows below the floor.
The mod reads only the `factory_terminals` choice; `main` there needs a terminal
block that shows the active tab (`{ "tab": "active" }`).

Floor only: the floor is the whole work area. Keep `window` (or `split`) as the
choice; a chip opens a window.

```json
{
  "id": "work-body",
  "type": "column",
  "children": [{ "id": "factory", "type": "block", "content": { "mod": "factory" } }]
}
```

Floor above main: the floor sits over a terminal block, and a divider between
them sets the floor's height. A layout option can hide the terminal block, so
one layout serves both; `set` changes a block's `hidden` by id:

```json
"options": {
  "factory_main": {
    "kind": "switch", "label": "Terminal below the floor", "default": true,
    "set": { "off": { "main": { "hidden": true } } }
  }
}
```

```json
{
  "id": "center",
  "type": "column",
  "children": [
    { "id": "factory", "type": "block", "size": { "weight": 3 }, "content": { "mod": "factory" } },
    { "id": "main", "type": "block", "size": { "weight": 2 }, "content": { "tab": "active" } }
  ]
}
```

A layout holds one block that shows a given terminal. herdr-app sizes a
terminal to the block it is drawn in, so the same terminal in two blocks of
different sizes (an agent block beside the floor and a terminal block below
it) is resized back and forth on every frame. Use either the agent block
(`split`) or the terminal block (`main`), not both.

### The terminal block above or beside the floor

Layout options change looks and sizes but not structure, so each placement of
the terminal block is its own layout, picked in Settings > Look. Above: list
`main` before the floor in the column. Beside: put the floor and `main` in a
row under the window bar, in either order for left or right:

```json
{
  "id": "center",
  "type": "column",
  "children": [
    {
      "id": "factory-bar",
      "type": "block",
      "size": { "px": 32 },
      "window_drag": true,
      "content": { "mod": "factory", "props": { "part": "bar" } }
    },
    {
      "id": "factory-split",
      "type": "row",
      "children": [
        {
          "id": "factory",
          "type": "block",
          "size": { "weight": 3 },
          "content": { "mod": "factory" }
        },
        { "id": "main", "type": "block", "size": { "weight": 2 }, "content": { "tab": "active" } }
      ]
    }
  ]
}
```
