# foreman canvas

An infinite canvas of every live hc terminal, grouped into one box per
project, with each project's pipeline drawn as a production line:
its tasks ride the line as tokens, and each task's agents form a deck on its dot. Zoom out to see the whole machine, and zoom in to watch any
terminal live. It is a client of foreman's UI contract, beside the herdr
factory floor. Built with Godot 4.7. Each terminal is drawn by
[godotty](https://github.com/ingur/godotty), a GDExtension over Ghostty's VT
engine.

```sh
scripts/canvas [-- --url=ws://…/rpc]
scripts/test          # pure tests, contract and wire checks, then display tests under xvfb-run
scripts/bench <recording.jsonl> [--workload=flood|stream|idle]   # frame time on the GPU, in a headless weston
scripts/sweep <out.json> [--headless]   # frame time over a scripted pan and zoom of the live floor, read only
tools/record.ts recordings/fleet.jsonl 15   # record the streams for the replay test
tools/contract.ts     # rewrite contract/*.schema.json after the contract changes
```

Requires `godot` (4.7+), `hc` and `gh` on PATH, `bun` for the tools, and
`weston` for the bench and the sweep. A running `foreman serve` feeds the production line.

The terminals are drawn by a fork of godotty whose Terminal takes `palette`,
`foreground_color`, `background_color` and `cursor_color`. A fresh checkout
builds it once with `GODOTTY_SRC=<the fork's checkout> scripts/build-godotty`
(or the checkout as an argument). That script runs `cargo build --release` in
the fork, which needs Rust and Zig 0.15.2 on PATH (no other Zig builds ghostty),
unless the fork's release build is newer than its sources. It copies the
library and addon files to `addons/godotty`, which is not checked in, records
the library's hash and the fork's commit in `addons/godotty/.built-from`, and
registers the extension with Godot. It does nothing when that install is the
fork's current build. `scripts/canvas` and `scripts/test` run it first, so with
`GODOTTY_SRC` set they follow the fork; without it they refuse an addon that is
not a fork build.

## How it works

- **The contract.** `src/ui_client.gd` speaks Effect RPC's JSON over a
  WebSocket to `foreman serve`, sending the same messages as the herdr floor's
  `rpc.js` (`scripts/check-wire` compares them). It reads the `Factory` stream
  and one `Pipeline` stream per Factory box (it stops a box's stream when the
  box leaves), and decodes each value on a thread
  against `contract/*.schema.json`, which `tools/contract.ts` writes from
  foreman's own Schemas. The canvas keeps only each stream's latest value.
- **The line.** foreman lays out the pipeline (each block's box) and places
  each task (its token's `node`). `src/line.gd` places tokens in their
  blocks and matches agents to dots. `src/ground.gd` draws blocks and wires.
  `src/tower.gd` draws the tokens and their agent decks above each block.
  Every line is drawn at one scale, `Line.SCALE` floor units per foreman
  pixel, so one pipeline is the same size in every project and reads at the
  zoom that fits its project; a project's box is at least as wide as its line,
  and its cards stand under the line. Every block's id shows once the block is
  as wide on screen as the id, so a far line is its shapes alone and its ids
  appear as the camera nears. A stack's height counts its tokens whatever the
  line's scale, so heights compare work across projects.
- **The floor is isometric, and flattens when you come close.** At the overview
  and floor zoom bands (below zoom 0.2) the floor is one isometric transform on
  the `Ground` node; it eases to flat, top-down, between zoom 0.2 and 0.25 (the
  live band) and stays flat for live and 1:1, so a terminal is never skewed
  where it is read or typed into (`Bands.tilt`, `Bands.floor_transform`). The
  camera works in the flat plane the transform makes of the floor, and Godot
  inverts the transform for picking. What stands up from the floor is drawn in
  the flat plane as one mesh (`src/towers.gd`), nearer towers painted over
  farther ones, so it costs one draw call however many stand: a stack of tokens at each
  block (`120 * log2(1 + tokens)` high, so foreman's queue is the tallest
  thing on the floor), and a tower per project that is higher with more to do
  (idle, done, working, needs you; a running task counts as working). The
  heights are `src/heights.gd`; `src/floor_scene.gd` is the data every tower,
  belt and label is drawn from. Heights show only as far as the floor is tilted;
  flat, a project's tower is its footprint in its state's colour.
- **A project's header.** A band along the top of the box
  (`FloorPlan.PROJECT_HEADER`, or taller for a tall world view) holds, from the
  left, the project's name or its world view, the Tidy button, and the
  project's tower (`FloorPlan.tower_rect`), each in its own place, so none
  draws over another at any zoom. A press on the tower goes to the card that
  needs the operator there, if one does; tilted, it also selects the project.
- **One spacing.** Projects stand `FloorPlan.PROJECT_GAP` apart, flowed or
  dropped. `scripts/floor-shot <dir>` shoots a fixed floor of eight projects
  (the whole floor, one project, its line up close, a one-card project, and
  the floor with the pointer over one project) and fails when a project's
  tower, line, cards or world view overlap, or two labels touch.
- **Belts between projects.** `Factory.links` (`{from, to, count}`: `from`
  waits for `to`) are belts on the floor from the producing region to the
  waiting one, as wide as the number of waits (`src/links.gd`). Only the belts
  of the project under the pointer are drawn: a straight belt crosses the
  projects between its ends, so the floor shows one project's links at a time.
- **Text never draws over text.** Names, stats rows, block ids, task ids and the
  names of cards that are not live are placed by `src/labels.gd` in screen
  pixels, highest priority first; a label that would touch one already placed
  is dropped. A project's name and stats row stand at the left of its header.
  A plugin's world view (a `world.project:<name>` slot, such as the
  dashboard's project card) stands in the same place and scales with the
  floor (`FloorPlan.VIEW_SCALE` floor units per pixel), as the rest of the
  project does. It is placed by the same rule, at a priority just above its
  project's name: a placed view stands in for that project's name and stats
  labels. While a view is drawn too small to read (below `VIEW_LEAST` of its
  size, in `canvas.gd`) it takes no place, and the name and stats stand in
  for it. Two views of one project stand one under the other, and their text
  wears a halo of the floor's colour. A message the client
  decodes after its connection dropped is not handed over: the canvas let go
  of every view at the drop, and a late `Opened` would stand up a card that no
  later frame updates or closes.

- **Plugins.** A second socket, `--plugins-url=` (default `ws://127.0.0.1:7342/rpc`), runs the same client against the plugin host. Its `Views` stream feeds `src/plugins.gd`, which keeps one node tree per view (`src/plugin_view.gd`) as Controls in a fixed HUD slot, sends the operator's events (click, input and textarea change, input submit, list and select choice) back as `Event` calls, and runs the plugin's Commands: `PanTo` flies the camera to a project, `FocusTerminal` to a terminal's card with the keyboard on it, `Attach` to a card, waiting for a terminal the floor does not show yet. A `terminal` element in a view holds a card (`src/card.gd`) for its address, fed by the canvas's terminals. With no host listening the canvas runs as before and says so. `scripts/check-wire` compares the plugin requests with rpc.js.
- **The HUD's edges.** The screen's edges belong to the plugins: the left and the right hold lists, the top and the bottom hold panels. Layout: the top bar is the RAM meter, then the fleet bar, which leads with the buttons that open the ladder and the tasks panel (each plugin lists its panel on the bar's `Panels` board), with the canvas's status below the views; the left edge is `needs-you` (the panels of an edge stand in the order of the panel layout, and the unlisted ones after them by key); a panel on a side edge or a float wears a title bar with a Move to button (a menu: Left, Right, Float) and, when its plugin gave a `close` effect, a × that runs it; the panel last pressed is the active one and wears an outline (`<prefix> m`, `<prefix> n` and `<prefix> shift+r` open its menu, pass to the next panel and reset the layout); the operator drags the title to a side edge to dock it there (a band shows on each edge while it is held; Escape cancels), and a plain release anywhere else floats it: a float stands over the floor, its title bar moves it, its border and corners resize it (at least 160x96, inside the window), a press brings it to the front, and its place is kept as shares of the window in the same layout; a panel in `hud.float` starts floating, and while a card is zoomed the floats hide. Each panel is told the size of its room (`Room`, sent when a hold ends and when the layout or window settles), so a view lays out to the room it has; the right edge is the alert feed and the panels while they are open (ladder, power), and the selected task's detail panel (`task-detail`) while a task is selected; the bottom edge is the minimap and the command card. Per-project facts stand on the floor, at the project or the token; list rows only name and fly; actions are only on the command card. The canvas shows connection problems, a prefix key waiting, work to visit with J, and how to leave a zoomed or typing terminal. This text stands below the top bar's views when there is something to show. Notes to read now (a font size just changed, keys.json's bad entries) stand under it, and leave when they no longer hold. The `hud.top` slot gives each view the full width of the bar. A view whose root is a `flow` wraps its groups at that width. The status sits below the views, and the bar takes the height of its contents. Every slot has a rect of its own, computed from the window, and no two overlap (`plugins.gd slot_rects`): the left and right lists are 400 px wide until the operator drags the grip on a list's inner side (between 240 px and 40% of the window; a double click puts 400 back; each width is kept as a share of the window in foreman's floor layout, with the panels' places), and stand between the top and bottom bars; their texts and buttons wrap to that width and a select cuts its text to it, something else that cannot shrink (a graph) scrolls sideways, and they scroll down, because a list is as long as the operator's projects. The bottom strip gives text panels and flows a share of its width, and keeps fixed-size drawings at their own width. It takes at most a third of the window's height. A wide scrollbar shows when a list continues past its slot. Every view docked in a list wears the HUD's one frame (the `panel` fill, a 1 px `border`, radius 6, padding 14), and its type comes from one scale (`fonts.gd`: title 16 bold in `text_bright`, body 14 in `text`, label 12, figures in the mono face); both live in one Theme the slots carry (`PluginView.hud_theme`), so a plugin names roles and never sizes or colours. The widgets `meter`, `chip`, `dot` and `line` are drawn here too: a meter's fill turns from calm (`status_done`) to working at 60% and to blocked at 85% unless its plugin names a role; a line's subject takes the room its row has left and ends with an ellipsis by default. A line with `wrap` uses as many rows as its subject needs. `scripts/hud-shot` shoots the default HUD set over a fixed fleet at 1920x1080, 1280x800 and 960x1080 and fails when two parts overlap or a text runs out of its panel. A `text` may name a colour role (`role`), and the canvas colours it with it, so a card's figure wears the colour of the state it stands for; a role the theme lacks leaves the text as it was. A `button` holds text, not elements, so a row of figures and a button are siblings; it wears a quiet frame (a 1 px `border`, filled `raised` under the pointer), so it reads as something to click. A button given `keys` is a command cell: framed, 220 px wide, its keys in the figure face before its text, which is cut with an ellipsis, so a `flow` of cells (the command card) stands as a grid.

- **Opening a terminal.** The kept plugin `open-terminal` (`packages/foreman-plugins/plugins/open-terminal`, listed in `plugins.json`) offers, while a project is selected (click its header on the floor), an "open <program>" button on the command card for a shell and each harness; the palette offers the same as "open <program> in <project>". It runs `hc run --bg --no-parent` in the project's folder as a plain terminal, so it is no foreman dispatch and carries no `fm.*` label, and it labels the terminal with the `herdr.space` and `herdr.tab` of the project's first local terminal that has them, so herdr-app shows it beside the others; a project with no such terminal gets new ids. Then it issues `Attach`, and the canvas flies to the card once the terminal appears. It is a plugin, not core, because it needs only the vocabulary and the Commands the canvas already has. The harness list is the distinct `harness` kinds of `foreman ladder --json`, read once when the plugin activates (the plugin host runs where foreman does, so the canvas holds no list of its own; the contract's `Factory` stream carries no harness names); a foreman that does not answer leaves the shell alone. A kind starts bare, with the harness's own model: `foreman reviewers --json` would add a model, but only for reviewer seats.

- **Projects and places.** A project's box always wraps its cards, wherever
  they are dragged, with its name in a header above the topmost. Dragging a
  card's title bar moves the card; dragging the project's header moves the
  project and its cards. Projects flow left to right and wrap to the window's
  shape. Inside a project, its cards stand in a strip (below).
  Where the operator placed a
  project (its origin) or a card (its offset from that origin) is foreman's, in
  the `canvas` part of its `FloorLayout`: the canvas reads the `FloorLayout`
  stream and sends `CanvasPlace` when a drag ends, so the places survive a
  restart and follow the operator to another window, and the canvas keeps none
  on disk. A card's place is keyed by its address and creation time, so a
  later terminal at the same address starts in the strip; the canvas has foreman
  forget the places of terminals that are gone. Dragging a card floats it: it
  leaves the strip, which closes up, and it pins its project where it stands,
  so the box does not follow the flow meanwhile. Tidy (the button in a placed
  project's header, or T for every project) forgets the places, so the floats
  return to the strip and the projects flow again; the strip's order stays. A card on the production line stands where the line
  puts it, so its title bar moves the project. With no foreman, a drag lasts
  until the canvas connects and foreman's layout replaces it.
- **Project regions.** Project regions never
  intersect. Placed projects claim their places first, in name order; one
  whose place an earlier one holds (it grew into it, or both were placed on
  one spot) stands at the free place nearest its own. A project that is not
  placed then flows into the first free place (`FloorPlan.arrange`). A drag
  offers only free places, so it previews where it will land and drops there:
  a region stands on the grid at the place nearest the hand that clears every
  other region (`FloorPlan.nearest_free`), and a card stands at the grid place
  nearest the hand where its region, grown to wrap it, still clears every
  other region; with none near, the card stays where it last stood. Nothing
  else is pushed. A terminal card's place is an offset inside its project, so
  a card dragged out of its project stands where the operator put it, and its
  region wraps it.

- **One feed.** `hc events --json` gives a snapshot of every live terminal and
  then an event per change (`src/hc_feed.gd`). `src/terminals.gd` folds those
  lines into the terminal map.
- **Watch, type, resize.** A card that goes live runs
  `hc attach --observe <address>` in a godotty Terminal. Clicking a live
  card's screen restarts it as a plain `hc attach`, and keys go to that card
  only. Esc goes to the terminal; Shift+Esc, or a click anywhere else, goes
  back to watching. Typing never resizes: the card is the terminal's own grid.
- **The strip.** A project's cards that stand on no line and float nowhere
  stand in a strip of columns, left to right, as niri tiles windows
  (`FloorPlan.strip_columns`). A column holds one or more roots, top to bottom,
  each with its sub-agents under it. Every root starts in a column of its own
  after the saved ones, in `FloorPlan.flow_order`. Shift+Left and Shift+Right
  move the selected card's column; Comma and Period take a card that stands
  alone into the column on that side, or put a card that shares its column out
  into a column of its own on that side; V floats the selected card where it
  stands, or puts a float back in the strip. A column is as wide as its cards
  until the operator gives it a width: R cycles it through a third, a half
  and two thirds of the window, and M gives it the whole width or takes the
  width back. A column with a width holds each of its cards at the grid that
  share of the window gives at the zoom where the font is drawn 1:1, its cards
  sharing the window's height (`FloorPlan.strip_grids`); that wins over a
  corner drag, and follows the window when it changes size. Another client
  resizing one of those terminals wins, as with any hold: the column lets go
  of its width. A new terminal of the selected card's project opens right of
  its column. Each strip action saves the project's whole strip, as columns
  of terminal keys with their widths, in the `strips` of foreman's
  `FloorLayout`; a key whose terminal is gone is skipped. On the
  tilted floor each column of two or more cards is a deck
  (`FloorPlan.arrange_family` with `deck`): its cards lie at the column's place,
  each `DECK_STEP` past the one below; the top card is one that needs the
  operator, else the latest active (`FloorPlan.deck_order`); a count stands at
  the deck's corner, and only the top card's name shows. A region keeps its
  flat size when the floor tilts, so regions do not move between the bands.
  On the flat floor the column stacks again.
- **Task decks.** A drawn dot holds the terminal its token names, terminals
  whose `fm.task` names the task, and their sub-agents. A hand terminal
  returns to the strip when the dot goes away. The top agent needs attention
  or, if none does, was active most recently. Click the dot or its deck to
  open the cards beside it, top agent first. Zoom and type as on any card.
  Esc or a click elsewhere closes them. Opening a deck saves no positions.
  A new request for attention opens the deck automatically. J and a
  press on the project's tower take you to the waiting card. The open row
  follows changes of agent and closes when the last agent leaves.
- **One selection.** The canvas keeps one selection, shared with the plugin host: a card (the arrow keys), a task (a click on a pipeline dot), a project (a plugin's `Select` Command), or nothing. It sends each change as a `Selection` call and again when the plugin host connects; a plugin reads it as `canvas.selection`. Hovering a dot shows its task's title, id, step and time in step; clicking it selects the task, and so does a row of the tasks list or a node of its graph; the `task-detail` plugin (`packages/foreman-plugins/plugins/task-detail`, in the right HUD slot) then shows its fields, editable in place, and its log, and the command card offers its row actions. The dot under the pointer is `Line.token_at`, over the positions the towers draw now. The tooltip is core code: the plugin vocabulary has no element that follows the pointer over the floor; the detail panel is a plugin in a HUD slot because world slots are not built.
- **Keys move between cards.** The arrow keys, when nobody is typing, select
  the nearest card in that direction and fly to it (`FloorPlan.neighbour`: the
  card's own project first, then any; a card in line beats a nearer one off to
  the side). With no selection the first arrow selects the card nearest the
  middle of the view. Enter types into the selected card. While typing every
  key but Shift+Esc, Ctrl+Shift+arrow and the font keys goes to the program;
  the chords are the canvas's because a shell or an editor does not bind
  them. Selecting, like grouping, is core code: the plugin vocabulary has no
  key binding.
- **The keymap.** Every key is an action of one table (`src/keymap.gd`: name, default keys, description), which the matching, the plugin host (it publishes the table as `published`, with when each action applies, so the command card and the palette list the same keys) and a settings panel to come all read. A binding is a chord (`f`, `shift+escape`, `ctrl+equal`) or the prefix and a chord (`<prefix> f`). The prefix is an action too, ctrl+a by default: it waits for a key, as in tmux, ends the wait when none comes (1.5 s) or when a key it has nothing for is pressed, and pressed twice types a real Ctrl+A into the card that types. A prefixed binding works while a card types. A bare binding works only while none does, except the actions the table marks `typing` (Shift+Esc, Ctrl+Shift+arrow, the font keys), which stay the canvas's so the operator can leave a card or resize while it types. A plugin's `key` element adds an action named `plugin:<plugin/view>:<chord>` whose default is its chord, so it is rebound the same way, and it works bare only while no card types. The matching is `Keymap.resolve`, a pure function, and the canvas only holds the pending prefix and runs the action it names. The HUD shows a pending prefix. The canvas has no key help line of its own: the kept plugin `command-card` (`packages/foreman-plugins/plugins/command-card`) shows a button for each action that acts on the selection, and its `?` button or the `?` key opens the keys overlay: every binding and mouse gesture, as a table. It is in the default plugin list; a `plugins.json` that leaves it out, or no plugin host, leaves the canvas with no key help.
- **keys.json.** The operator's changes are in `$XDG_CONFIG_HOME/foreman/keys.json` (default `~/.config/foreman/keys.json`), read by the canvas itself at start, with no plugin host. It is a flat object of action name to a binding or a list of bindings; `[]` unbinds, and only bindings that differ from the defaults belong in it (`Keymap.diff` makes that object). An entry that is not valid (an unknown action, a key that does not parse, a prefix that is itself prefixed) is a note on the HUD and its action keeps its default. Two actions on one key are not an error: a plugin's wins over the canvas's, then the table's order.

  ```json
  { "prefix": "ctrl+b", "fit": ["<prefix> f", "home"], "crt": [], "plugin:palette/palette:ctrl+k": "<prefix> k" }
  ```

- **A resized card holds its grid.** hc has no call that sets a terminal's
  size; a terminal takes the size of its newest attached client and of the one
  that last typed, and a client that detaches hands the size back. So a card
  resized by its corner attaches plainly at the new grid, and that attach never
  detaches while the card holds: off screen it draws nothing, a new grid
  resizes it in place, and typing only moves the keyboard focus. The grid is
  kept in `user://layout.json` (the canvas's only durable file besides the font
  size in `user://settings.json`), under the terminal's address and creation
  time, so a later terminal at the same address starts at its own size. When another client sizes the
  terminal, such as a herdr-app pane the operator typed in, the card lets go
  and follows the terminal again. A client is "another" when hc reports a grid
  the card never held during this hold: hc's reports arrive in order but late,
  so a report of the card's own earlier size (a zoom's, after the zoom ended)
  is not one.
- **Zoom.** `<prefix> z` (`zoom_card`) zooms the card that types, else the
  selected one, as tmux zooms a pane. The card's terminal takes the grid that
  fills the window under the top bar, and the camera stands at 1:1 with the
  card's corner under the bar. The edge lists, their grips and the bottom
  strip hide; the top bar, its status (which says `zoomed`), the notes and the
  overlay stay. The zoom wins over a column width and a hold, and it is not
  saved, so a restart ends it. A window or font change fits the card again.
  `<prefix> z` again puts back the card's size (at the font size now), its
  place, the camera and the HUD. A card that followed its terminal is then
  held at its old grid, because only a plain attach sizes the terminal back.
  The zoom ends without a hold when the card leaves the floor or another
  client sizes its terminal.
- **Close.** The × in a title bar runs `hc kill` and `hc rm`. When the
  terminal runs an agent, or its foreground program is not the one it
  started (a shell running a command), the first click only arms the × for
  three seconds.
- **Exact grids.** An observer drawn at another size wraps or crops the screen
  hc sends it. So each card is exactly the terminal's `cols × rows` in godotty
  cells (`src/cell.gd`), and `tests/probe.gd` checks those metrics against
  the built godotty.
- **Level of detail.** A card goes live when one cell is at least 5 screen
  pixels tall, nearest the centre first, at most 12 at a time (`src/bands.gd`).
  godotty draws glyphs at its font size alone (a SubViewport's scale only
  stretches the bitmap), so a live card renders at the largest font size whose
  cell is no taller than a cell's height on screen and, once the camera has
  settled, draws the texture one texel per screen pixel, at the window's
  content scale (`Bands.render_font`). A font cannot change on a running
  Terminal, so the card builds a second one beside the live one and swaps
  them. Cell sizes per font are a measured table in `src/cell.gd`. A card
  that is not live shows its program's name in its status colour.
- **Font size.** A terminal's cell against the floor is the cell of the font
  size (`Cell.cell_px`): Ctrl+= and Ctrl+- step the size, Ctrl+0 returns it
  to 14. Each card keeps its size and takes the grid that fits it at the new
  font (`Cell.grid_for`), so a larger font shows fewer columns and rows; the
  card holds that grid like a corner drag does, so the program inside reflows.
  The size a card keeps is that of its first change, so stepping up and back
  returns its grid. A corner drag, a close, or another client sizing the
  terminal ends the keep. The status shows the size, and a note shows the
  keys for a few seconds after it changes. It is kept in `user://settings.json`. A corner drag
  is capped at the grid that fits the window at the font size.
- **Snap and hug.** Once the camera has been still for a moment it eases (about
  the middle of the window) to the nearest zoom at which some font's cell
  height is the world cell's height on screen exactly (`Bands.snap_zoom`). There
  the card draws its terminal one texel per pixel and its rows fill the card
  exactly; cell widths are not proportional to heights, so the frame is drawn
  around the text it shows (`Card.frame_size`), not at the layout's width.
  Zooms beyond the smallest and largest font's keep the zoom they have.
- **Attention.** `src/attention.gd` (pure) and `src/attention_desk.gd` (the node) show what needs the operator. A terminal's state is the program's own report (hc's `status`); a project's is its most urgent terminal's, blocked > done > working > idle (`error` ranks with blocked). A card that needs you (blocked, error, or a `done` the operator has not seen) gets a frame in its state's colour, and its project gets a count beside its name, an outline, and a tower in the state's colour. hc counts a `turn` each time a status leaves `working`, and herdr-app keeps the last turn the operator saw in the terminal's `herdr.seen` label; a `done` above it is unseen, and a seen one reads as `idle`, as in herdr-app. The canvas writes the label (`hc label <t> herdr.seen=<turn>`) when the operator types into a card or arrives at it with J. The kept plugin `agent-attention` (`packages/foreman-plugins/plugins/agent-attention`) raises a desktop notification and a sound when a terminal becomes blocked or done, and hands the waiting terminals to `needs-you`, which lists them in the left HUD slot below foreman's alerts, oldest first, one row per card that flies to it. To mute either channel, edit `$XDG_CONFIG_HOME/foreman/options.json` (default `~/.config/foreman/options.json`) beside `plugins.json`. For example, `{"alerts.notifications": true, "alerts.sounds": false}` keeps notifications and silences sounds. Each omitted option defaults to true. Foreman reads the file for each alert. An invalid file mutes both channels until corrected. The waiting list and marks stay visible. J cycles through every card that needs you and every task with a Factory alert whose agent has no card that does, oldest first (a card's time is hc's `status_ms`; an alert has none, so it counts from when the canvas first saw it), flying to each. Alt+S settles the hovered card away (the command card's button settles the card that was selected when it was pressed) (it keeps running, off the floor) until it needs the operator, then it comes back; the settled set is kept in `user://layout.json`. The marks, the seen label, settling and J are core code: the plugin vocabulary has no element that draws on a card or project, hides a card or binds a key.
- **Sub-agents.** `hc run` records the terminal that started another as its `parent`. Outside task decks, a terminal whose parent is on the floor stands in its parent's strip column, under it, indented, in the parent's project, and the strip gives the parent the room for them (`FloorPlan.arrange_family`: it places the roots with `FloorPlan.arrange`, then stands the sub-agents under them, so moving a parent carries its column). A card says `of <parent>` in its title bar. A sub-agent stands alone as a root when it is pinned, when its parent is absent or settled, when the operator placed it (drag it out; Tidy brings it back), and when parents loop.
- **Pin.** P pins the hovered card, or unpins it (the command card's button acts on the card that was selected when it was pressed). A pin is the `herdr.pinned` label on the terminal, the one herdr-app's `terminal.pin` writes (any non-empty value is a pin; hc reports it back), so both screens show the same pins and the canvas keeps none of its own; it lasts as long as the terminal. A pinned card starts at the front of its project's strip (the operator's strip order, once saved, wins), shows `pinned` in its title bar, stays on the floor when the operator settles (Alt+S does nothing to it), and stands alone when it is a sub-agent.
- **Peek.** Ctrl+click an hc address in a live card's screen (`t7`, `t1b`, `machine/t7`, of a live terminal) and the camera flies to that terminal's card, as herdr-app's Ctrl+click opens a peek. A settled card comes back first. godotty gives no text of its screen, so the canvas reads it with `hc read --json` (off the main thread) and finds the address under the cell (`src/screen_link.gd`). A typing card's terminal still gets the click. A card scrolled into its history shows rows that `hc read`'s screen does not have, and a wide character shifts the columns after it, so a click there can miss. All three are core code: the plugin vocabulary has no world slot to stand a card in a column, no element that draws on a card or binds a key, and no pointer event on a terminal's screen.
- **Theme.** `src/theme.gd` holds every colour as a named role: the card and
  floor roles, the 16 ANSI colours with foreground, background and cursor, and
  the semantic roles (status, token state, block kind, typing, close) that name
  one of those. Floor code asks `Colours.role("name")`; `tests/run.gd` fails on
  a colour literal elsewhere in `src/`. Each card sets its Terminal's `palette`,
  `foreground_color`, `background_color` and `cursor_color` from the theme
  before the terminal starts, so a program's colour reset returns to them.
- **CRT.** Press C. `src/crt.gdshader` adds curvature, scanlines tied to the
  terminal's rows, colour fringing and a vignette. It works on the whole
  screen image because the screen is a texture.

## Tasks panel

The default plugin list has `tasks`, `foreman-client` and
`foreman-tracker`; a `plugins.json` must name all three (it no longer names
`task-list` or `tech-tree`). The `tasks` plugin is one floating panel that shows the
fleet's tasks as a **List** or as a **Graph**; the top bar's **tasks** button opens
and closes it. It shows the camera's project, and **Projects** pins more or shows
them all; the numbers after `#` are positions in the fleet queue, so filtering can
leave gaps.

The two views share one filter (search, status, label, priority, epic, hide done)
and one selection. A click on a row or a node only selects the task; its edit form
stands below the view: title, description, definition of done, priority, labels,
(status moves and dispatch are command-card buttons). **Fly to task**
selects it on the floor and moves to its pipeline dot, or to its project when it
has no dot. The form stays until the task detail panel takes it over.

In the graph, **Epic lanes** runs from prerequisites on the left to dependent
tasks on the right. **Priority** puts prerequisites above their dependents and
sorts each depth from high to low priority. Select **Ready queue** for dispatch
order. Use the arrows to move the view and **Center** to return to the ready
tasks. Hover over a node for its title and status.

The panel floats over the floor. Drag its title bar to move it, drag its border or
corner to resize it, and drop it on a side edge to dock it there; a press on it
brings it to the front. It lays itself out to the width it has.

To capture the two views with sample data, set `TASKS_SCREENSHOTS` to an
existing absolute directory and run `bun tools/hud-check.ts`.

## Controls

Keys below are the defaults of the keymap; `keys.json` rebinds any of them.

| Input                          | Does                                    |
| ------------------------------ | --------------------------------------- |
| wheel, shift+wheel, two-finger | pan (shift: sideways), except over a typing card's screen, where they scroll the terminal's history |
| ctrl+wheel, pinch, ctrl + two-finger | zoom about the pointer, over a typing card too |
| drag on a typing card's screen | select text (the terminal does it); the selection is copied to the primary selection |
| ctrl+shift+C / ctrl+shift+V    | copy the selection, paste, in a typing card |
| shift+PageUp / PageDown / Home / End | scroll the typing card's history by a page, to the top, to the bottom |
| mouse on a typing card's screen | goes to the program when it asks for mouse reports (shift selects text instead) |
| drag empty floor, middle drag  | pan                                     |
| hold W, A, S, D                | pan while the floor has the keyboard   |
| drag a title bar               | move the card                           |
| drag a project's header        | move the project and its cards          |
| Tidy in a header, T            | forget the places: floats return to the strip, projects flow again |
| shift+left / shift+right       | move the selected card's column along its strip |
| , / .                          | take the selected card into the column on the left / right, or put it out into a column of its own |
| V                              | float the selected card, or put a float back in its strip |
| R / M                          | the selected card's column: next width (1/3, 1/2, 2/3 of the window) / the whole width, or back to its cards' width |
| drag a card's corner           | resize the terminal                     |
| × in a title bar               | close the terminal (twice for running work) |
| click a live card's screen     | type into it                            |
| arrow keys                     | select the nearest card that way (its own project's first, then any) and fly to it; a framed card is the selected one |
| Enter                          | type into the selected card             |
| Shift+Esc, click elsewhere     | stop typing                             |
| ctrl+shift+arrow (typing)      | stop typing and select the card that way |
| hover a pipeline dot           | tooltip: the task's title, id, step, time in step |
| click a pipeline dot           | select the task and toggle its agent cards |
| double-click a card            | fly to it                               |
| double-click the floor, F, Esc | close agent cards and see everything                          |
| J                              | fly to the next card or task that needs you, oldest first; wraps |
| Alt+S, shift+S                     | settle the hovered card away; bring every settled card back |
| P                              | pin or unpin the hovered card           |
| ctrl+click an hc address in a card's screen | fly to that terminal's card |
| C                              | CRT look                                |
| + / - / 1                      | zoom in, out, 100%                      |
| `<prefix> m`                   | open the Move to menu of the active panel (Left, Right, Float) |
| `<prefix> n`                   | make the next panel the active one      |
| `<prefix> shift+r`             | reset the panel layout to the defaults  |
| ctrl+= / ctrl+- / ctrl+0       | font size up, down, reset: each card keeps its size and changes its rows and columns, the camera stays |

A terminal that changes size sends a `size` event. Its card then rebuilds at
the new grid.

The wheel rule: while the pointer is over the screen of the card you are
typing into, the wheel scrolls that terminal (or, in a program that asks for
mouse reports or the alternate screen's scroll keys, reaches the program); over
anything else, including the title bar and other cards, it pans the canvas, and
Ctrl+wheel zooms it everywhere. Left, middle and right buttons on a typing
card's screen go to its terminal, and a press that began there keeps the mouse
until released, so a selection can be dragged past the card's edge. A click on
a card that is not yet typing only starts typing.

A typing card's history is what scrolled off its screen while it was
attached: starting to type re-attaches, and a terminal's older history stays
in hc (`hc read --lines`).

## Not yet

- Searching a terminal's history with a find bar: godotty's Terminal has no
  search, and no call to read its scrollback text or to move its viewport to a
  row or highlight a match.
