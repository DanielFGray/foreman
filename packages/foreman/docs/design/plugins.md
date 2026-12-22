# Plugins: a tiny core, and everything else a plugin

Status: decided with the operator on 2026-12-09. The plugin host
(`packages/foreman-plugins`) runs the host core, the WireHost, the server, the
bundled plugins, and the live authoring loop below. Today only the Factory web
page (`packages/foreman-ui`, `#floor`) connects to the plugin host, rendering
every vocabulary tag in its `.hud` column (`packages/foreman-ui/src/plugin/hud.ts`);
`packages/foreman-herdr` does not connect to the plugin host yet. Settings and
placement beyond the HUD column are not built. The work is filed under the
web-floor epic.

The vocabulary, the WireHost and the web renderer come from trellis, a plugin
kernel that knows nothing of foreman (`vendor/`). A program that runs plugins on
trellis can also run foreman's: `packages/foreman-plugins/trellis` holds the
connection to `foreman serve` and the top bar as such plugins. They share
their code with the plugins of this host, which are not moved yet. A program
that draws no floor has no use for the floor's Commands, so a trellis panel
issues none.

## Goal

foreman has two front ends: a herdr-app layout (`packages/foreman-herdr`,
which grows from the herdr mods) and the web Factory page
(`packages/foreman-ui`, served by the UI server). Each has a small core. Every
other feature is a plugin, written once and drawn by both. A user, or an agent in one of the
front end's own terminals, writes a plugin, and it appears while they work.

- **One vocabulary, two renderers.** A tag lands in every renderer or in
  none, and a test compares each renderer's tags with the vocabulary. The web
  renderer (`trellis/panels/dom`) turns each tag
  into DOM. Its `terminal` is an xterm.js card fed by the UI server's `/term`
  stream, and its `badge` is an element the card does not yet place.
- **Known limits of the web renderer and HUD client.** Each one is a limit of
  the current code (`packages/foreman-ui/src/plugin/`), not a rule:
  - A `badge` is a hidden element; a terminal card does not place it yet.
  - The web floor scrolls its region; it has no zoom or pan yet.
  - `hud.ts` ignores `Command` frames (`PanTo`, `PanToTask`, `PanToPoint`,
    `FocusTerminal`, `Attach`, `Select`, `RunAction`), and does not send
    `Focus`, `Selection`, `Floor`, `Camera`, `Room` or `Actions` RPCs yet.
    Those capabilities remain in `PluginContract` and the host serves them, but
    neither remaining front end implements them yet.
  - Every opened view mounts into the `.hud` column with `data-slot`; docked
    edges, draggable floats, floor panels and `world.project:<name>` placement
    are not implemented yet.
  - The HUD needs the plugin host on the page's own hostname, at the plugin
    port. A page opened under a name that does not reach a loopback-only host
    draws no HUD.
  - A terminal card needs the UI server on the page's origin for `/term`.
- **The web page admits only its own origin to the plugin host.** The host
  admits the exact origin of the Factory page and refuses any other `Origin`,
  so a plugin host reached from another page answers 403. The page reaches the
  host at the page's own hostname on the plugin port, so a page opened by a
  remote name can reach a host bound to loopback only when that name resolves
  to the host.
- **The renderer interprets, the view does not ask.** A view never learns
  which app draws it. A tag whose meaning differs between the apps is drawn
  each app's way: a `terminal` is an xterm.js card on the Factory web page and
  opens or focuses the real pane in herdr.
- **Slots map to herdr places.** `hud.left`, `hud.right`, `hud.top` and
  `hud.bottom` dock on that edge of the herdr window; `hud.float` and `hud.overlay`
  are herdr overlays.
- **The floor becomes a view.** Its tags name things (region, block, token,
  belt, card), and the shared TypeScript view computes their positions. Herdr
  draws them flat, beside the terminals, in place of its sidebar. The web page
  draws them flat too, from
  `projectFloor` in `packages/foreman/src/floor-view.ts`. Until herdr takes the
  shared view, herdr keeps its factory mod.

The design takes its plugin ideas from amux (a terminal multiplexer that
foreman's author built before hc), and its rendering from `effect/ui`.

Before this design, a command-block kind was also called a plugin
(`docs/command-blocks.md`). It is renamed to a **command**, defined in
`commands.json`, so that "plugin" has one meaning.

Terms, each defined once:

- **Plugin**: a trusted TypeScript module that the plugin host loads. It
  declares the services it needs (`inject`) and the services it may publish
  (`provide`).
- **Plugin host**: the Bun process that runs plugins. It is a client of
  `foreman serve` and a server for front-end clients.
- **View**: an `effect/ui` component that a plugin shows on a front end.
- **Vocabulary**: the closed set of element tags and props that a view may
  use. Every plugin client draws every tag in it.
- **WireHost**: the `effect/ui` `Host` that the plugin host gives to each view.
  It sends node operations to a connected client in place of drawing them.
- **Slot**: a place on the front end where a view's root goes.
- **Generation**: one loaded instance of a plugin. A reload makes a new one.

## Processes and wires

```
 front end ──ws 1: UI contract──▶ foreman serve (dispatcher, UI server)
      │                                     ▲
      └──ws 2: plugin contract──▶ plugin host ┘ (a client of serve's contract)
```

- The plugin host has its own systemd user unit, `foreman-plugins.service`.
  `foreman.service` names it in `Wants=`, so starting foreman starts both.
  serve restarts after every foreman commit that lands, and systemd stops
  every process in the unit's group when it does, so a child of serve cannot
  outlive the restart. Plugin state must not reset that often. The plugin
  host reconnects to serve when serve comes back.
- The front end opens a second Effect RPC WebSocket straight to the plugin host,
  with the same JSON framing as the UI server (`src/ui-serialization.ts`). serve does not forward
  plugin traffic.
- A plugin that draws cannot stall the dispatcher, because they do not share a
  process.
- serve loads the plugins that read coding-plan usage (`coding-plan-usage`,
  packed in `vendor/`) on a trellis kernel of its own, and no others. They run
  in the dispatcher's process, so three limits stand between a bad reader and a
  tick: a reader that fails is a plugin status, not a failure of serve; a read
  has 30 seconds; and `Quota` waits at most 35 seconds for a reading, then calls
  the account unreadable ("The allowance gate" in `docs/design/accounts.md`). A
  reader that never yields the thread would still stop serve. A changed reader
  takes effect when serve restarts, as all of serve's code does.

## The plugin host core

The plugin host core is a port of amux's plugin host. It applies the Cordis
model (Shi, Zhang and Cui, _A Programming Paradigm for Spatiotemporal
Composability_, arXiv 2608.25512):

- **Revertible effects.** Every contribution a plugin makes returns its own
  undo. In Effect terms, a contribution is a finalizer in the plugin's scope.
  Unloading a plugin closes its scope, which reverts its contributions in
  reverse order (paper §3.1).
- **Reactive coeffects.** A plugin activates when every service it injects
  has a provider. It deactivates when one goes away (§3.2). A provider stays
  readable while its dependents tear down (§4.2, L-Unload).
- **Failure is a state.** A plugin whose activation fails stays failed with
  its error. It retries only when its code or configuration changes (§4.4).
- **Stage beside, then commit.** A reload runs the new generation beside the
  old one, and it becomes visible only when it activated. A failed reload
  never shows. This is amux's design, and it is safer for a UI than the
  paper's swap-then-roll-back (§5.2.2, Alg. 10).

Port from amux's `packages/amux/src/plugin/` on its `develop` branch:
`host.ts` (lifecycle, the operation queue, dependents-first teardown,
prepare/publish/discard), the service slots in `services.ts`, `stale.ts` and
`last-good.ts` (module reload and the last good copy), `compat.ts` (engine
range, renamed to `engines.foreman`) and `kv.ts`. Rewrite
`contributions.ts` without solid-js: the committed generation map is an
Effect `SubscriptionRef`. Leave the amux workspace tags, `ui-announcement.ts`
and the OpenTUI parts behind.

Fix three gaps that amux has:

1. **Withdraw deactivates.** Today a provider that withdraws a service while
   it stays loaded leaves its dependents running
   (`services.dependentsOf` has no production caller). A withdrawal must
   deactivate every plugin whose committed view named that provider.
2. **Cycles are reported.** A dependency cycle leaves plugins waiting forever
   in silence. The host reports a cycle at load from the declarations alone
   (§6.5).
3. **kv persists.** `ctx.kv` writes to a file, so panel state outlives a
   plugin-host restart.

## Foreman as services

Each part of serve's contract that plugins use is a service key in the plugin
host: for example the `Factory` and `Pipeline` streams, and the project,
policy and task calls. One provider owns the RPC connection behind those
keys. When the connection drops, the provider withdraws its keys, and the
plugins that inject them deactivate and wait. When serve comes back, they
activate again. This is the paper's remote provider (§6.2): every remote
interface is asynchronous and can be cancelled.

`foreman-client` provides `Factory`, `TaskGraphs`, `FleetEvents` (the
contract's `Events` stream: each subscription replays the newest events,
then follows), `FleetPolicy` (the `policy` of the contract's `Readings`,
read-only), `Production`, `TaskActions` and `Fleet`. The top bar shows
`FleetPolicy`'s fleet-wide mode for each step as a chip coloured by the mode. The `alert-feed`
plugin lists `FleetEvents` on the right edge, newest first, one line per
event with the task's title from `Factory`'s tokens, and clicking a row emits
`PanToTask` for that task.

The `foreman-tracker` plugin provides `Tracker`, the task board (`src/task-board.ts`).
The plugin host builds foreman's own services in its process, as a one-shot `foreman`
command does, and the board reads and writes through them, so every write goes through
`ProjectTracker`, which routes by project to the project's tracker. `supports(project)`
says which fields and status moves that project's tracker can make; it is read off the
adapter's own methods, so no second list can drift. A dispatch through the board is the
verb `foreman dispatch` runs: the operator's override, which does not obey a pause.
`hold(task)` names the pause it would override (read with the dispatcher's own
`holdOf`), and the tasks panel shows it, then asks to confirm before dispatching a
paused task or project. The
board builds a one-shot Dispatcher per call, as the UI server's row actions do.

The `foreman-ladder` plugin provides `LadderEditor`, the ladder board (`src/ladder-board.ts`),
in the same way over the task store. It reads what `foreman ladder --json` prints and writes
through the exported verbs of `foreman ladder` and `foreman reviewers`; the two edits those
commands leave to `ladder edit` (drop a rung, swap two levels) go through `writeRows`, the
write `ladder edit` applies. Every write validates the whole ladder, so a refusal reaches the
panel with the verb's own words. The `ladder-editor` plugin draws it, and opens from its
button in the top bar and from a palette command. A panel that opens from the top bar docks in
its edge list only while open: the plugin keeps one open state (a `SubscriptionRef`) that the
panel and any palette command share, and lists it on the top bar's `Panels` board
(`plugins/top-bar/panels.ts`). The top bar draws one button per panel inside its own flow, so
the buttons wrap with the bar and take no width from it. The closed panel draws an empty stack,
which leaves no frame.

An action that changes foreman (pause, set the slots or fallback, file a task, send keys to a
terminal) leaves the boundary of what the host can undo (§6.1). Unloading the
plugin that sent it does not revert it.

## Authority

Plugins have full trust for now: the plugin host may call every verb in
serve's contract. This includes plugins an agent wrote and loaded live, so an
agent-written plugin can change foreman policy. Per-plugin grants come later:
policy and project verbs will need a grant that the operator writes in
configuration.

## Plugin UI: `effect/ui` over a WireHost

A view is an `effect/ui` component: Schemas for its props, Model, messages and
events, with pure `init`, `update` and `view`. Commands run its side effects.
`@effect/ui-opentui` shows the pattern for a host that is not a browser: its
own vocabulary, Host and Commands, under one component model with `Html`.

- **The vocabulary** is foreman's own, small and closed: `stack`, `row`,
  `flow` (a row that wraps to the width the client gives it), `text`, `button`, `input`, `textarea`, `select`, `list`, `panel`, `terminal` (an hc terminal's
  card), `shapes` (a drawing of rectangles, lines and text), `key` (a key binding), `badge` (a figure on a terminal card), and the HUD's widgets: `meter` (a filled track with a label and a figure), `chip` (a framed word), `dot` (a status dot) and `line` (one list row: mark, lead, word, subject cut with an ellipsis, detail, figure). A widget's look is the client's: a plugin names its parts and colour roles, never sizes or colours, so no plugin draws one with `shapes`. It is declared with `View.Vocabulary` and `Component.withElements`,
  as `@effect/ui-opentui` declares OpenTUI's. Its layout rules are simple
  enough for herdr's gpui elements. The tree holds
  no herdr types, so both front ends draw the same vocabulary.
  - **A `text` may name a colour role** (`role`), and the client colours it
    with it: the theme's roles, so a card's figure wears the colour of the
    state it stands for. A role the theme lacks leaves the text as it was, so
    a plugin naming one does not blank a card. A `button` holds text, not
    elements, so a row of figures and a clickable label are siblings, not
    parent and child. A button given `keys` is a command cell: framed, of one
    width, its keys before its text, so a `flow` of cells stands as a grid.
- **The WireHost** implements `effect/ui`'s `Host<Node>`. The Host API is
  synchronous and asks for `parentOf` and `nextOf`. So the WireHost keeps a
  copy of the node tree, with an id for each node. It queues one operation per
  call (create, set text, set prop, insert before, remove) and sends the queue
  as one patch on `commit`. The `effect/ui` renderer computes the diff; the
  front end only applies patches to its own nodes.
- **Props are data.** The vocabulary gives each prop a Schema, and the
  WireHost encodes props with it. A prop that cannot be encoded is a defect
  at the call site.
- **Events.** Handlers stay in the plugin host (`setEvents`), because a
  handler is an opaque value. The client sends `(node id, event name,
  payload)`. The WireHost finds the handler and calls `dispatch`. An event for
  a node or generation that is gone is dropped.
- **One root per client.** The plugin host mounts each view once per client
  connection, with that connection's WireHost. Each client has its own view
  Model. State that clients share lives in a plugin service. A client that
  reconnects gets a fresh mount, which starts with a full patch.
- **Reload.** The plugin host core owns reload. A new generation of a plugin
  mounts its views again, so a view's Model starts fresh unless the plugin
  kept it in `kv` or a service. `effect/ui`'s own `hot` hook can later keep
  component Models across a reload. That hook runs only in development
  builds.
- **Tests.** `effect/ui/testing` (Story, Scene and TestHost) tests a view with
  no client. The WireHost's patch output is a pure function of host calls,
  with a test for each bug found.

The patch, event and Command Schemas are part of the plugin contract
(`packages/foreman-plugins/src/contract.ts`).

## Placement

The slot kind separates fleet-wide views from project-pinned views: anything
about one project or terminal belongs in a world slot (`world.project:<name>`);
anything about the whole fleet, or that needs the operator regardless of focus,
belongs in a HUD slot.

- **HUD slots** are `hud.left`, `hud.right`, `hud.top`, `hud.bottom`,
  `hud.float` and `hud.overlay`. Where a panel stands after its default slot is
  governed by the panel layout rules (`docs/design/panels.md`), and a view can
  read its room size from `canvas.room`.
- **World slots** (`world.project:<name>`) are pinned to a project on a floor
  view in the protocol.

**Current client behaviour:** on the Factory web page (`packages/foreman-ui`),
every `Opened` frame mounts in the `.hud` column with `data-slot` set to the
frame's slot. Edge docking, floating panels, floor panels and
`world.project:<name>` placement are not implemented in `packages/foreman-ui`
yet, and `packages/foreman-herdr` does not connect to the plugin host yet.

## Client Commands and state streams

The plugin contract (`packages/foreman-plugins/src/contract.ts`) retains a set
of client Commands and client-to-host state RPCs. The plugin host serves and
tests all of them per connection, and bundled plugins use them. **Current
client behaviour:** neither remaining front end implements them yet.
`packages/foreman-ui/src/plugin/hud.ts` returns immediately on every `Command`
frame and sends only `Views` and `Event`; `packages/foreman-herdr` does not
open a plugin-host connection yet. The sections below describe the retained
protocol contract and how the host and plugins use it.

### Commands (`CanvasCommand`)

The plugin host forwards each Command emitted from a view's `update` to the
client that mounted the view: `FocusTerminal`, `PanTo`, `PanToTask`,
`PanToPoint`, `Attach`, `Select` and `RunAction`. For example, a `needs-you`
row emits `PanToTask`, `PanTo` or `FocusTerminal`.

- `FocusTerminal(address)`: intended to navigate to the terminal's card (or
  pane) and give it keyboard focus.
- `Attach(address)`: intended to navigate to the terminal's card, waiting for
  it to appear if not shown yet, without taking keyboard focus.
- `PanTo(project)`, `PanToTask(project, id)` and `PanToPoint(x, y)`: intended
  to navigate a floor view to a project, a task or a world point. The minimap
  plugin emits `PanToPoint`.

### Client focus (`Focus` / `canvas.focus`)

In the protocol, a client reports which project is in focus via the `Focus` RPC
(`{ project }`, a project name or null). The host keeps the latest value per
client, exposed to `viewFor(name, slot, title, (canvas) => component)` as
`canvas.focus` (`Stream<Option<string>>`, starting with the latest value);
`viewOf` is the same without client streams. Until a client sends `Focus`, the
stream stays `Option.none()`.

### Client selection (`Selection` / `Select` / `canvas.selection`)

In the protocol, a client keeps one selection — a terminal card (`Card`), a
task (`Task`), a project (`Project`) or nothing (`null`) — and reports changes
via the `Selection` RPC. The host exposes it per client as `canvas.selection`
(`Stream<Option<Selectable>>`). A plugin requests a change with the `Select`
Command; the client owns the selection and updates the host by replying with
`Selection`. Until a client sends `Selection`, the stream stays `Option.none()`.

The `task-detail` plugin follows `canvas.selection`: while it is a task, the
plugin draws the task's fields in `hud.right`, each editable in place where the
project's tracker supports it, and its log, which it reads again every few
seconds. Every action on the task is a command-card offer (below). A running
task's row actions go as the contract's `TaskAction`, sent over the plugin
host's own connection to serve (the `TaskActions` service of `foreman-client`),
and `offers.test.ts` checks each encodes to the JSON the herdr floor's action
chips send. The status moves and the dispatch are the tracker's writes
(`TaskBoard.move`, `dispatch`), offered for any task in the fleet's task graph:
a move its status allows and its project's tracker cannot make is greyed, and a
dispatch past a step the policy holds says so and asks for a second click.

### Client floor and camera (`Floor`, `Camera` / `canvas.floor`, `canvas.camera`)

Two protocol RPCs let a floor client publish its geometry to plugins that draw
or search it (such as `plugins/minimap`). `Floor` carries project boxes and
terminal cards (`{ projects, cards }`) in world units; `Camera` carries the
visible world rectangle and zoom (`{ view, zoom }`). The host exposes them per
client as `canvas.floor` (`Stream<Floor>`) and `canvas.camera`
(`Stream<Option<Camera>>`). They are client state, not foreman state, so they
live on `PluginContract` rather than the UI contract. Neither remaining client
sends `Floor` or `Camera` yet; until one does, `canvas.floor` stays empty and
`canvas.camera` stays `Option.none()`.

### Key bindings

The `key` element binds a chord (`ctrl+k`, `escape`; modifiers in the order
`ctrl`, `alt`, `shift`, `meta`, then one key, matched exactly) and sends
`press`. It draws nothing, and the binding lives as long as the element does.
In `trellis/panels/dom`, each `key` listens on
`document` `keydown` and skips events whose target is inside `[data-terminal]`.

### Drawing

The `shapes` element has a size (`width`, `height`, in its own units) and a list
of shapes, each drawn in the order given:

- `Rect`: position, size, and a `fill` and a `stroke` that are colour roles of
  the client's theme (a role the theme lacks draws nothing).
- `Polyline`: `points` (`[x, y]` pairs), a `stroke` role and a `width` in
  screen pixels. Fewer than two points draw nothing.
- `Text`: one line at `x`, `y` (the top of its box; `align` says whether `x` is
  its left end, middle or right end), a `fill` role and a `size` in units.

The element is that big on screen, and sends `press` with the mouse position in
its own units, from its top-left corner. Its event is not `click`, which
belongs to `button`.

A `badge` element (`address`, `text`, `role`, `tip`) carries a figure for the
card of the terminal at `address`. It draws nothing in the view, and the figure
goes when the element does. The `power` plugin emits each terminal's RAM this
way, keeping the grading rules in TypeScript. In `packages/foreman-ui`, `badge`
currently renders as a hidden element and terminal cards do not display it yet.

### Rules shared with the herdr floor

A rule that both the
herdr floor and a plugin need (`power.js`'s thresholds and sizes, `chart.js`'s
scales and folds) stays in the floor's folder as plain JavaScript with its
tests, and the plugin imports it through `foreman-herdr/power-rules` and
`foreman-herdr/chart-rules`. No other front end holds a copy.

### Input focus

An `input` or `textarea` with `autofocus` sets `autofocus` on the rendered
control when it mounts.

### Commands plugins offer

`context.command({ id, title, run })` offers an action the operator may run by
name. It is a contribution like a view: it reverts when the plugin stops, and a
reload swaps a plugin's commands at the commit. `context.commands` is the list
of every active plugin's commands, and a command's `run` answers an optional
protocol `CanvasCommand` to issue to the client that ran it. The command
palette lists them.

### Client actions (`Actions` / `RunAction` / `canvas.actions`)

In the protocol, a client can publish its keymap to the host with the `Actions`
RPC (each action's name, description, keys, when it applies, and whether it
works while typing), exposed as `canvas.actions`, and a plugin can invoke one
with `RunAction`. Neither remaining client sends `Actions` or handles
`RunAction` yet.

The command card (`plugins/command-card`, slot `hud.bottom`) is the one place
plugin actions live; a panel shows facts. A plugin with actions on a task, card
or project offers them through the `Offers` service the card provides
(`plugins/command-card/offers.ts`): each offer names its target, whether it
ends work (the first click arms it, the second runs it) and whether it takes
the operator's notes (the card then shows a notes field), whether it is greyed
(shown, and a click does nothing) and, optionally, a `warn` the card reads at
the first click: a line it shows while it asks for a second click, or nothing
to run at once. An offer's run answers the line the card shows and, when it
asks the client for more, a `CanvasCommand` the card issues (`Attach` for a
terminal it started). The card draws a button for each offer whose target is
the selection, beside any published client actions, and a `deselect` button
while anything is selected. `task-detail` offers the task row actions, the
status moves and the dispatch; `open-terminal` offers "open <program>" on a
project; `power` offers to end an orphan leftover (its folder was removed), on
its task when the folder was a task's worktree, else on its project; a heavy
run ends by itself, and a running leftover is its owner's to end. A plugin that
offers actions waits while no command card is loaded, so no action is reachable
from anywhere but the card.

The `terminal` element renders an xterm.js terminal card fed by `/term` on the
Factory web page (and maps to a real pane in herdr). The input's `value` is not
a controlled prop: the renderer keeps what the operator typed until the plugin
sets a different value.

## Settings

A setting is declared once, as a value, after amux's options vocabulary: a
dotted name, a kind (a number with bounds, a boolean, a string, or an enum
with its values), a default and a description. That one declaration gives the
value's type, the check a hand-edited file goes through, the row the settings
panel draws and what ←/→ does to it. The name's prefix is its section, and a
plugin's names start with its id.

- **The options service** in the plugin host holds every declaration and
  value. Plugins declare theirs as a revertible contribution, so unloading a
  plugin removes its rows. The host writes only changed values, to
  `$XDG_CONFIG_HOME/foreman/options.json`.
- **The settings panel** is a plugin, like weechat's fset: one filterable list
  of every setting, core and plugin, edited in place.

## Live authoring

An agent in a terminal of a front end writes a plugin, and the operator sees
it at once:

- The plugin host watches a development folder,
  `$XDG_CONFIG_HOME/foreman/plugins/`, and reloads a plugin when its files
  change. A plugin is `<name>/index.ts` or `<name>.ts`, and its `id` is
  `<name>`. The host creates the folder when it is missing.
- `foreman plugins status --json` lists each plugin's generation and state,
  and the error of a failed one, so the agent can read why its plugin did not
  load.
- `foreman plugins --skill` prints a skill that tells agents how to write a
  plugin and a view (`src/plugins-skill.md`, shipped like `foreman --skill`).
- A plugin worth keeping lands through the normal foreman pipeline (review,
  verify) into `packages/foreman-plugins/plugins/<name>/`. Configuration names the plugins to load; a host with no
  configuration loads the default HUD set.

### The reload

The host core owns reload (`makePluginHost`). Loading an id that is already
loaded is a reload:

1. The new generation activates beside the running one. What it provides and
   shows waits in the staged entry; nothing of it is visible.
2. If it activates, it commits: its views replace the old generation's in one
   update of the host's views, the old generation stops, and then its provided
   services are published. The dependents of a service the old generation
   provided restart, because that service had a holder that left.
3. If it fails, its scope closes, which discards what it made. The running
   generation stays active and `status` carries the error as `loadError`.
   `error` stays the running generation's own, `null` while it is healthy.
4. A new generation that injects a service nobody provides cannot be staged
   against anything. It replaces the old one at once and waits like a fresh
   load.

Reloads, loads and unloads run one at a time. An edit that never produced a
definition (the module does not import, or its default export is not a plugin,
or its `id` is not its name) calls `reportLoadFailure`: the same `loadError`,
and a row with no generation when nothing ever loaded.

### The development folder's loader

Bun caches a module by path, and for the files it imports as well, so a changed
file would not be read again. Each generation is therefore copied into a fresh
folder in a temporary directory, with a `node_modules` of links to the host's
`effect`, `foreman` and `foreman-plugins`. A plugin imports
`foreman-plugins/plugin`; resolution from the config folder would otherwise
fail or fetch a second Effect, whose services the host would not recognise. A
pass runs after a burst of file events (debounced), compares a hash of each
plugin's files with the last pass, and loads, reloads or unloads the
difference. A saved file that did not change loads nothing.

### Where status comes from

`foreman plugins status` asks the plugin host on its own RPC socket
(`127.0.0.1:7342`, `Status` in the plugin contract). The host answers from
memory, so the answer matches what the host serves to connected clients, and
there is no file to go stale after a crash. A waiting row names each service it
waits for
(`waitingFor`), with the loaded plugin that declares it, or none: a plugin
whose provider is not loaded and one whose provider has not connected yet
read differently. The schema and the client live in `packages/foreman`
(`src/plugin-status.ts`) because the command is a `foreman` command and
`foreman-plugins` depends on `foreman`. A host that is not running is a
refusal on stderr and a non-zero exit.

### Which plugins load

The host loads the names in `$XDG_CONFIG_HOME/foreman/plugins.json`
(`{ "plugins": ["foreman-client", "needs-you"] }`) once at start, and every
plugin in the development folder. With no such file it loads
`DEFAULT_PLUGINS` (`packages/foreman-plugins/src/configured.ts`): the default
HUD set, with the services those plugins inject. A file, even
an empty list, decides alone, so an operator who wants fewer plugins writes
the file. A name is `foreman-client` (the plugin that owns the connection to
serve), `foreman-tracker` (tasks and quota), `foreman-ladder` (the ladder
editor's service) or a folder under `packages/foreman-plugins/plugins/`. A name that does not load is
a status row with the reason. Changing `plugins.json` takes effect at the next
host start.

## Agents as plugins

The first agent plugin drives agents in hc terminals: it starts an agent,
sends it a prompt and keys, and the front end draws its terminal as a card (or
pane in herdr). A port of amux's in-process agent harness (an Effect AI agent
loop with a chat panel) comes later, as its own task.

The `open-terminal` plugin is the first step: it offers, on a selected project,
to start a shell or a bare harness (the kinds `foreman ladder --json` names) as
a plain hc terminal, in the project's herdr-app tab, then emits `Attach` for
the opened terminal. It does not
dispatch a task, so it needs no policy grant.

The `agent-attention` plugin follows `hc events` itself. It raises a desktop
notification and a sound when a terminal becomes blocked or finishes a turn the
operator has not seen (hc's `turn` above the terminal's `herdr.seen` label), and
provides the terminals that wait, oldest first, as the `Waiting` service.
`needs-you` folds them into its one list beside foreman's alerts: foreman's
alerts first in foreman's order, then the terminals oldest first (a
`FactoryAlert` has no time, so the two cannot share one order), and a task
alert whose agent's terminal waits is that terminal's row. A row names the item
and emits a protocol Command (`PanToTask` for a task alert, `PanTo` for a line
alert, `FocusTerminal` for a terminal; client handling of `Command` frames is
not implemented in `packages/foreman-ui` or `packages/foreman-herdr` yet).
Drawing the marks on cards and projects is the floor's job, because the
vocabulary has no element that draws on a card. The rule for "needs the
operator" reads two hc fields and lives in `attention.ts` alone.

## Built plugins

The palette (`plugins/palette`, Ctrl+K) and the minimap (`plugins/minimap`)
are plugins on the key, drawing, floor and camera pieces above.

The `power` plugin (`plugins/power`) is the floor's RAM view: a machine meter
and a bar of the RAM in use in `hud.top`, the meter opening a panel
(history, the leftover processes, and what each line, task and terminal
holds), and a `badge` per terminal card. Ending an orphan leftover is a
command-card offer that runs the floor's own guarded `kill` command on the
plugin host's machine. The `production` plugin (`plugins/production`) is the
floor's production tab as an overlay, over the `Production` call that
`foreman-client` provides as a service; Alt+P or the palette shows it. The
`top-bar` plugin (`plugins/top-bar`) is the fleet in `hud.top` beside the power
meter: the dispatcher's state, a pause or resume button, running agents against
slots with a button to take one away or add one, and the heavy queue. It draws
no quota: herdr-web's bottom bar shows every plan the machine is signed in to. Its rules are the herdr floor's (`foreman-herdr/chrome-rules`).
The buttons send the policy verbs through the `Fleet` service of `foreman-client`,
only on the operator's click.

## Where this differs from amux's design

amux's `ARCHITECTURE.md` planned three things this design does not use:

- A hand-made plain-data widget tree with its own diff. `effect/ui` with a
  WireHost replaces it.
- A component-kind broker, where clients report the kinds they draw and the
  daemon expands the rest. Not used: the WireHost sends one patch format to
  every client, so no client needs a kind list.
- Downloading a plugin's UI code into each client. Only patches cross the
  wire.

## Open points

- Per-plugin grants for policy and project verbs.
- Whether `effect/ui`'s `hot` hook should keep view Models across a reload.
- `effect/ui` is marked `@stability unstable`. A breaking release changes the
  WireHost and the vocabulary.
