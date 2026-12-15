# Plugins: a tiny canvas core, and everything else a plugin

Status: decided with the operator on 2026-12-09. The plugin host
(`packages/foreman-plugins`) runs the tracer: the host core, the WireHost, the
server, `needs-you`, and the live authoring loop below. Mods, settings and
placement beyond the HUD are not built. The work is filed under the canvas
epic.

## Goal

foreman has three front ends: the Godot canvas
(`packages/foreman-canvas`), a herdr-app layout (`packages/foreman-herdr`,
which grows from the herdr mods), and the web Factory page
(`packages/foreman-ui`, served by the UI server). Each has a small core. Every
other feature is a plugin, written once and drawn by all three. A user, or an agent in one of the
front end's own terminals, writes a plugin, and it appears while they work.

- **One vocabulary, three renderers.** A tag lands in every renderer or in
  none, and a test compares each renderer's tags with the vocabulary. The web
  renderer (`packages/foreman-ui/src/plugin/web-renderer.ts`) turns each tag
  into DOM. Its `terminal` is an xterm.js card fed by the UI server's `/term`
  stream, and its `badge` is an element the card does not yet place.
- **Known limits of the web renderer.** Each one is a limit of the current
  code, not a rule:
  - A `badge` is a hidden element; a terminal card does not place it yet.
  - The web floor scrolls its region; it has no zoom or pan. The canvas
    floor's zoom has no web counterpart yet.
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
  each app's way: a `terminal` is a card on the canvas and opens or focuses
  the real pane in herdr.
- **Slots map to herdr places.** `hud.left`, `hud.right`, `hud.top` and
  `hud.bottom` dock on that edge of the herdr window; `hud.float` and `hud.overlay`
  are herdr overlays.
- **The floor becomes a view.** Its tags name things (region, block, token,
  belt, card), and the shared TypeScript view computes their positions. The
  canvas draws them in perspective; herdr draws them flat, beside the
  terminals, in place of its sidebar. The web page draws them flat too, from
  `projectFloor` in `packages/foreman/src/floor-view.ts`. Until herdr takes the
  shared view, herdr keeps its factory mod, and the canvas floor stays core
  GDScript.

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
  `foreman serve` and a server for canvas clients.
- **Mod**: a trusted GDScript scene or script that the canvas loads. A mod
  draws one Mount natively (see below). Mods are the Godot half of a plugin.
- **View**: an `effect/ui` component that a plugin shows on the canvas.
- **Vocabulary**: the closed set of element tags and props that a view may
  use. The canvas draws every tag in it.
- **WireHost**: the `effect/ui` `Host` that the plugin host gives to each view.
  It sends node operations to a canvas client in place of drawing them.
- **Mount**: `effect/ui`'s name for work that an element starts with its
  node. Here a Mount names native drawing that a mod may supply.
- **Slot**: a place on the canvas where a view's root goes.
- **Generation**: one loaded instance of a plugin. A reload makes a new one.

## Processes and wires

```
 canvas (Godot) ──ws 1: UI contract──▶ foreman serve (dispatcher, UI server)
      │                                     ▲
      └──ws 2: plugin contract──▶ plugin host ┘ (a client of serve's contract)
```

- The plugin host has its own systemd user unit, `foreman-plugins.service`.
  `foreman.service` names it in `Wants=`, so starting foreman starts both.
  serve restarts after every foreman commit that lands, and systemd stops
  every process in the unit's group when it does, so a child of serve cannot
  outlive the restart. Plugin state must not reset that often. The plugin
  host reconnects to serve when serve comes back.
- The canvas opens a second Effect RPC WebSocket straight to the plugin host,
  with the same JSON framing as `src/ui_client.gd`. serve does not forward
  plugin traffic.
- A plugin that hangs or crashes cannot stall the dispatcher, because they do
  not share a process.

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
event with the task's title from `Factory`'s tokens, and a row flies to its
task.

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
  `flow` (a row that wraps to the width the canvas gives it), `text`, `button`, `input`, `textarea`, `select`, `list`, `panel`, `terminal` (an hc terminal's
  card), `shapes` (a drawing of rectangles, lines and text), `key` (a key binding), `badge` (a figure on a terminal card), and the HUD's widgets: `meter` (a filled track with a label and a figure), `chip` (a framed word), `dot` (a status dot) and `line` (one list row: mark, lead, word, subject cut with an ellipsis, detail, figure). A widget's look is the canvas's: a plugin names its parts and colour roles, never sizes or colours, so no plugin draws one with `shapes`. It is declared with `View.Vocabulary` and `Component.withElements`,
  as `@effect/ui-opentui` declares OpenTUI's. Its layout rules are simple
  enough for Godot Containers and for herdr's gpui elements. The tree holds
  no Godot or herdr types, so both front ends draw the same vocabulary.
  - **A `text` may name a colour role** (`role`), and the canvas colours it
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
  canvas only applies patches to Godot nodes.
- **Props are data.** The vocabulary gives each prop a Schema, and the
  WireHost encodes props with it. A prop that cannot be encoded is a defect
  at the call site.
- **Events.** Handlers stay in the plugin host (`setEvents`), because a
  handler is an opaque value. The canvas sends `(node id, event name,
payload)`. The WireHost finds the handler and calls `dispatch`. An event for
  a node or generation that is gone is dropped.
- **One root per client.** The plugin host mounts each view once per canvas
  connection, with that connection's WireHost. Each client has its own view
  Model. State that clients share lives in a plugin service. A client that
  reconnects gets a fresh mount, which starts with a full patch.
- **Reload.** The plugin host core owns reload. A new generation of a plugin
  mounts its views again, so a view's Model starts fresh unless the plugin
  kept it in `kv` or a service. `effect/ui`'s own `hot` hook can later keep
  component Models across a reload. That hook runs only in development
  builds.
- **Tests.** `effect/ui/testing` (Story, Scene and TestHost) tests a view with
  no canvas. The WireHost's patch output is a pure function of host calls,
  with a test for each bug found.

The patch, event and Command Schemas are part of the plugin contract.
`tools/contract.ts` writes them to `contract/*.schema.json` beside the UI
contract, and the canvas decodes against them.

## Native drawing: a Mount and its fallback

An element may carry a Mount, for example `foreman.Belt`, together with plain
children as its fallback. The WireHost's `runsMounts` function sends the
Mount's `name` and its `args` (encoded with the tag's `props` Schemas) to the
client. A canvas with a mod for that name draws it natively and hides the
fallback. A canvas without one, or the herdr renderer, draws the fallback.
A native drawing reports back through the Mount's `send`, so a 3D object can
emit events.

A mod can replace only an element whose author put a Mount on it. On the TS
side, an `effect/ui` Feature already lets a Layer swap a component. Mount
names are namespaced by plugin (`plugin.Name`), so they do not collide.

## Placement

The canvas epic's rule decides the slot kind: anything about one project or
terminal is drawn in the world at that place; anything about the whole fleet,
or that needs the operator wherever the camera is, is fixed on screen.

- **HUD slots** are fixed on screen: left, right, top, bottom, float and
  overlay. They come first. `hud.float` holds panels that start floating over
  the floor; where a panel stands after that is the operator's, saved in the
  panel layout (`docs/design/panels.md`), and a view reads the size of its room
  from `canvas.room`.
- **World slots** are pinned to a project or a terminal card and move with
  the camera. They come second, with input and zoom level of detail for text.

A slot is named in the `Opened` frame. A HUD slot names one of the six.
A world slot is `world.project:<name>`, and stands at that project's place on
the floor: the canvas puts the view in the world, under the camera, at the
project's header band, and moves it when the box moves. Two views of one
project share the one place, standing one under the other in the order of
their ids as a HUD slot's views do, and a closed view leaves no empty place
behind.
A view in a world slot follows the project, so a card about a project belongs
there and not in a HUD panel: a panel shows the same card whatever the camera
is over, which is the fleet's view, not the project's.

A world view scales with the floor, as everything else about its project
does. The canvas draws it at a fixed number of floor units per pixel
(`FloorPlan.VIEW_SCALE`), so it keeps its place and its share of the
project's header at every zoom, and the project's layout never changes with
the camera. While the view is drawn too small to read, the canvas hides it
and the project's own name and stats stand in its place. The header band is
as tall as the view needs and at least as tall as the project's tower, and
the box is wide enough for the view, the Tidy button and the tower side by
side, so the view lies over neither the project's cards nor its tower.

A world view has no frame. A panel on the screen is a panel; a card standing
on the floor is not a box lying on the floor. Its text wears a halo of the
floor's colour instead, so it reads over a tower, a belt or a neighbour's
plate.

## Canvas Commands

The plugin host offers Commands that act on the client that drew the view:
`FocusTerminal`, `PanTo`, `PanToTask`, `PanToPoint`, `Attach` and `Select`. The WireHost forwards each
one to its client. A needs-you row uses `PanToTask`, `PanTo` or `FocusTerminal` to fly to what it names.

- `FocusTerminal(address)` flies to the terminal's card and gives it the
  keyboard. It does nothing for a terminal the floor has no card for.
- `Attach(address)` flies to the terminal's card. For a terminal the floor
  does not show yet, the canvas waits (one address, the latest) and flies
  there when `hc events` reports it. It never takes the keyboard.
- `PanToPoint(x, y)` moves the camera over a world point and keeps the zoom.
  The minimap uses it.

### The canvas's focus

The canvas tells the host which project the camera rests on: the `Focus` call
carries `{ project }`, a project name or null, and the canvas sends it when the
camera has been still over a project's box, and again when it reconnects. The
host keeps the latest value per client, and a view reads it as `canvas.focus`, a
`Stream<Option<string>>` that starts at the current value, so a view mounted late
still sees it. A view made with `viewFor(name, slot, title, (canvas) => component)`
follows its own client's focus; `viewOf` is the same with no canvas.

### The canvas's selection

The canvas keeps one selection and tells the host: a terminal's card (its
address), a task (its id and project), a project (its name), or nothing. The
call carries `{ selection }` (null for nothing) and is sent when the
selection changes, and again when the client reconnects. A view reads it as
`canvas.selection`, a `Stream<Option<Selectable>>` per client, like the focus.
A plugin sets it with the `Select` Command; the canvas applies it, and the host's
value changes only when the canvas answers with its own `Selection` call, so the
canvas is the one owner. The canvas refuses a card or project it does not have.
The arrow keys' selected card is this selection, not a second one. Panels that
follow it (a selection panel, lines from a selection to its dots and cards, the
task list) read the stream and need nothing else from the canvas.

A click on a pipeline dot selects its task, and so does a row of the tasks
list or a node of its graph (the tasks plugin sends `Select`). The `task-detail`
plugin follows the selection: while it is a task, the plugin draws the task's
fields in the right edge's list, each editable in place where the project's
tracker supports it, and its log, which it reads again every few seconds. It
draws no action button (a text field has its own save and revert, and there is
Fly to task), and nothing for any other selection. Every action on the task is a
command-card offer (below). A running task's row actions go as the contract's
`TaskAction`, sent over the plugin host's own connection to serve (the
`TaskActions` service of `foreman-client`), and `offers.test.ts` checks each
encodes to the JSON the herdr floor's action chips send. The status moves and the
dispatch are the tracker's writes (`TaskBoard.move`, `dispatch`), offered for any
task in the fleet's task graph: a move its status allows and its project's tracker
cannot make is greyed, and a dispatch past a step the policy holds says so and
asks for a second click. The detail panel is a
HUD view because it follows the selection, which is the operator's choice of
what to read wherever the camera is. Hovering a dot shows its title, id, step
and time in step; that tooltip is core, because no plugin element follows the
pointer over the floor.

### The canvas's floor and camera

Two more calls tell the host what the client's floor looks like, so a view can
draw or search it. `Floor` carries every project's box and every card on the
floor (address, project, title, rectangle), all in world units. The canvas
sends it when the layout changes, and again when it reconnects. `Camera`
carries the world rectangle on screen and the zoom, at most ten times a second
while the camera moves, and again when it reconnects. A view made with `viewFor`
reads them as `canvas.floor` (`Stream<Floor>`, empty until the client says) and
`canvas.camera` (`Stream<Option<Camera>>`), per client, like `canvas.focus`.
They are the canvas's state, not foreman's, so they are not part of the UI
contract.

### Key bindings

The `key` element binds a chord (`ctrl+k`, `escape`; modifiers in the order
`ctrl`, `alt`, `shift`, `meta`, then one key, matched exactly) and sends
`press`. It draws nothing, and the binding lives as long as the element does.
A view that shows only `key` elements leaves nothing on screen. The canvas
adds each chord to its keymap (`packages/foreman-canvas/src/keymap.gd`) as an
action named `plugin:<plugin/view>:<chord>`, so the operator rebinds it in
`keys.json` like any canvas key, including to a prefixed key
(`<prefix> k`). A plugin's action is tried before the canvas's own, so it
shadows a canvas key of the same chord. A bare binding fires only while no card
types (a card that has the keyboard gets every bare key); a prefixed one fires
while a card types too. While an input of the same view has the keyboard, the view's
bindings still fire for a key that types no character (Escape), or that holds
Ctrl, Alt or Meta, and not for a letter.

### Drawing

The `shapes` element has a size (`width`, `height`, in its own units) and a list
of shapes, each drawn in the order given:

- `Rect`: position, size, and a `fill` and a `stroke` that are colour roles of
  the canvas's theme (a role the theme lacks draws nothing).
- `Polyline`: `points` (`[x, y]` pairs), a `stroke` role and a `width` in
  screen pixels. Fewer than two points draw nothing.
- `Text`: one line at `x`, `y` (the top of its box; `align` says whether `x` is
  its left end, middle or right end), a `fill` role and a `size` in units.

The element is that big on screen, and sends `press` with the mouse position in
its own units, from its top-left corner. Its event is not `click`, which
belongs to `button`.

A `badge` element (`address`, `text`, `role`, `tip`) puts a figure on the card
of the terminal at `address`: the card draws `text` above its frame in the
colour `role`, and `tip` (lines of text) over the figure while the pointer is
over the card. It draws nothing in the view, and the figure goes when the element
does. The `power` plugin shows each terminal's RAM this way, so the rules that
grade it stay in TypeScript and the canvas only draws the answer.

### Rules shared with the herdr floor

A mod cannot load TypeScript or foreman's modules, so a rule that both the
herdr floor and a plugin need (`power.js`'s thresholds and sizes, `chart.js`'s
scales and folds) stays in the floor's folder as plain JavaScript with its
tests, and the plugin imports it through `foreman-herdr/power-rules` and
`foreman-herdr/chart-rules`. The canvas holds no copy.

### Input focus

An `input` or `textarea` with `autofocus` takes the keyboard once it is on the
canvas, so an overlay can type at once.

### Commands plugins offer

`context.command({ id, title, run })` offers an action the operator may run by
name. It is a contribution like a view: it reverts when the plugin stops, and a
reload swaps a plugin's commands at the commit. `context.commands` is the list
of every active plugin's commands, and a command's `run` answers an optional
canvas Command to issue to the client that ran it (the terminal it opened, to
fly to). The command palette lists them.

### The canvas's actions

The client publishes its keymap to the host with the `Actions` call: each
action's name, description, keys as the operator reads them (so a `keys.json`
rebinding shows), when it applies (`always`, `card`, `task`, `typing`) and
whether it works while a card types. The host keeps the latest table per
connection, and a view reads it as `canvas.actions`. A `RunAction` Command
runs an action by name on a selection: the one the operator saw when they
pressed the button or chose the row, so a selection that moves while the
command is on its way does not redirect it. A card action acts on that card,
and on nothing when the card is gone; a key acts on the card it always has
(the hovered card for pin and settle). The command card
(`plugins/command-card`, slot `hud.bottom`) draws a button per action that
acts on the selection (a card's or a task's); an action that always applies
acts on no selection and has no button. Its `?` button, or the `?` key, opens
the keys overlay (slot `hud.overlay`), which lists every binding as a table;
Escape closes it. The palette lists the same table. No key is described
anywhere else. Mouse gestures are published in the table with
`applies: "mouse"`, listed in the overlay and run nothing.

The command card is the one place actions live; a panel shows facts. A plugin
with actions on a task, card or project offers them through the `Offers`
service the card provides (`plugins/command-card/offers.ts`): each offer names
its target, whether it ends work (the first click arms it, the second runs
it) and whether it takes the operator's notes (the card then shows a notes
field), whether it is greyed (shown, and a click does nothing) and, optionally,
a `warn` the card reads at the first click: a line it shows while it asks for a
second click, or nothing to run at once. An offer's run answers the line the card shows and, when it asks the
canvas for more, a CanvasCommand the card issues (`Attach` for a terminal it
started). The card draws a button for each offer whose target is the
selection, beside the keymap's, and a `deselect` button while anything is
selected. `task-detail` offers the task row actions, the status moves and the dispatch; `open-terminal` offers "open
<program>" on a project; `power` offers to end an orphan
leftover (its folder was removed), on its task when the folder was a task's
worktree, else on its project; a heavy run ends by itself, and a running
leftover is its owner's to end. A plugin that offers actions waits while no command card is loaded,
so no action is reachable from anywhere but the card.

The `terminal` element holds a second card for its address inside the view's
slot, built from the canvas's card class and fed the same terminal records as
the floor. The input's `value` is not a controlled prop: the canvas keeps what
the operator typed until the plugin sets a different value.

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
- **The canvas's own settings** (terminal font face, reading size) must work
  with no plugin host running. So the canvas keeps their values itself,
  declares them to the host when it connects, and applies an edit that comes
  back as a `SetOption` Command. While it is connected, they are rows like any
  other.
- **The settings panel** is a plugin, like weechat's fset: one filterable list
  of every setting, core and plugin, edited in place.

## Mods

Mods are trusted GDScript scenes and scripts in
`$XDG_CONFIG_HOME/foreman/canvas-mods/`. Each mod claims one or more Mount
names. The canvas loads mods at start and loads a mod again when its file
changes.

## Live authoring

An agent in a canvas terminal writes a plugin, and the operator sees it at
once:

- The plugin host watches a development folder,
  `$XDG_CONFIG_HOME/foreman/plugins/`, and reloads a plugin when its files
  change. A plugin is `<name>/index.ts` or `<name>.ts`, and its `id` is
  `<name>`. The host creates the folder when it is missing.
- `foreman plugins status --json` lists each plugin's generation and state,
  and the error of a failed one, so the agent can read why its plugin did not
  load.
- `foreman plugins --skill` prints a skill that tells agents how to write a
  plugin and a view (`src/plugins-skill.md`, shipped like `foreman --skill`).
  It says plainly that mods are not built.
- A plugin worth keeping lands through the normal foreman pipeline (review,
  verify) into `packages/foreman-plugins/plugins/<name>/`, with its TS and
  GDScript together. Configuration names the plugins to load; a host with no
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
memory, so the answer is what the canvas shows, and there is no file to go
stale after a crash. A waiting row names each service it waits for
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
`DEFAULT_PLUGINS` (`src/configured.ts`): the HUD set the canvas README's "The
HUD's edges" lays out, with the services those plugins inject. A file, even
an empty list, decides alone, so an operator who wants fewer plugins writes
the file. A name is `foreman-client` (the plugin that owns the connection to
serve), `foreman-tracker` (tasks and quota), `foreman-ladder` (the ladder
editor's service) or a folder under `packages/foreman-plugins/plugins/`. A name that does not load is
a status row with the reason. Changing `plugins.json` takes effect at the next
host start.

## Agents as plugins

The first agent plugin drives agents in hc terminals: it starts an agent,
sends it a prompt and keys, and the canvas draws its terminal as a card. A
port of amux's in-process agent harness (an Effect AI agent loop with a chat
panel) comes later, as its own task.

The `open-terminal` plugin is the first step: it offers, on a selected project,
to start a shell or a bare harness (the kinds `foreman ladder --json` names) as
a plain hc terminal, in the project's herdr-app tab, then attaches its card. It does not
dispatch a task, so it needs no policy grant.

The `agent-attention` plugin follows `hc events` itself. It raises a desktop
notification and a sound when a terminal becomes blocked or finishes a turn the
operator has not seen (hc's `turn` above the terminal's `herdr.seen` label), and
provides the terminals that wait, oldest first, as the `Waiting` service.
`needs-you` folds them into its one list beside foreman's alerts: foreman's
alerts first in foreman's order, then the terminals oldest first (a
`FactoryAlert` has no time, so the two cannot share one order), and a task
alert whose agent's terminal waits is that terminal's row. A row only names
and flies: `PanToTask` for a task alert, `PanTo` for a line alert,
`FocusTerminal` for a terminal. The canvas keeps the marks on cards and projects, hiding a settled
card and the J key, because the vocabulary has no element that draws on a card.
Both sides read "needs the operator" from the same two hc fields; a
change to that rule changes `attention.ts` and `attention.gd`.

## What stays in the canvas core

Camera, input routing, the patch applier, the slot containers, and the mod
loader. The terminal cards and their level of detail, the production line,
CRT, the top bar, alerts, tooltips, the palette and minimap, the models board,
doctor checks, the tasks window, the pipeline editor and the history glance
are plugins. The palette (`plugins/palette`, Ctrl+K) and the minimap
(`plugins/minimap`) are built, on the key, drawing, floor and camera pieces above. Features that the core has today move out one task at a time,
the production line first: a plugin reads `Pipeline`, and a mod draws the
line.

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
slots with a button to take one away or add one, a meter per provider's quota,
and the heavy queue. Its rules are the herdr floor's (`foreman-herdr/chrome-rules`).
The buttons send the policy verbs through the `Fleet` service of `foreman-client`,
only on the operator's click.

## Where this differs from amux's design

amux's `ARCHITECTURE.md` planned three things this design does not use:

- A hand-made plain-data widget tree with its own diff. `effect/ui` with a
  WireHost replaces it.
- A component-kind broker, where clients report the kinds they draw and the
  daemon expands the rest. A Mount with a fallback replaces it.
- Downloading a plugin's UI code into each client. Only patches cross the
  wire.

## Open points

- Per-plugin grants for policy and project verbs.
- Whether `effect/ui`'s `hot` hook should keep view Models across a reload.
- `effect/ui` is marked `@stability unstable`. A breaking release changes the
  WireHost and the vocabulary.
