# Panels: dock, stack, tab, float and floor panels on the canvas

Status: proposed. The operator reads this before the build starts. The
operator's answers and the coordinator's decisions are under "Decisions"; no
question is open. A council reviewed this record once, and its findings are
built in.

## Units

Every length in this record is one of three:

- **Canvas unit**: the unit of a `Control`'s size and of `get_viewport_rect()`.
  A device pixel is a canvas unit times `_screen_scale()` (`canvas.gd`), the
  window's content scale. The record says "px" for a canvas unit; the HUD's
  numbers today (240, 400) are canvas units.
- **Floor unit**: the unit of a position on the floor. A floor panel's control
  is built in floor units, so a floor panel's content is laid out in them, and
  the camera's zoom and `_screen_scale()` come on top, as for a card.
- **Share**: a fraction of the window, in canvas units, so the same saved
  number fits a window of any size or content scale. A saved HUD size is a
  share, as `StripColumn.width` is a share of the window
  (`floor-layout.ts`).

No saved HUD length and no `Room` is in device pixels, and none is divided by
the zoom.

## Goal

Every HUD panel moves the way an IDE's tool windows move. The operator drags
a panel's title bar to a screen edge to dock it, or drops it elsewhere to
float it. A "Move to" menu does the same from the keyboard. Panels on one edge
stack with dividers, and panels can share one place as tabs. A panel dragged
onto the floor stands in the world, and pans and zooms with it. The layout
survives a canvas restart. When the camera flies to a terminal, it fits the
terminal into the screen area that the docked panels leave free.

Today's slots become the default places. A plugin says where its panel starts;
the operator says where it is.

## Terms

- **Panel**: a plugin view that the operator can move. A view is a panel when
  its slot is a panel slot (below). A panel has a frame with a title bar that
  the canvas draws.
- **Place**: where a panel is now. One of: docked on an edge, floating, or on
  the floor.
- **Edge**: one of the four sides of the window: `left`, `right`, `top`,
  `bottom`. The top edge stands below the top bar.
- **Group**: the panels that share one position on an edge. A group of one
  panel shows that panel. A group of more than one shows them as tabs, one at
  a time.
- **Stack**: the groups on one edge, in order along the edge, with a divider
  between each two.
- **Floating panel**: a panel at a rectangle on the screen, over the floor and
  over the docked panels.
- **Floor panel**: a panel at a rectangle in the world. It moves and zooms
  with the camera, like a terminal card.
- **Layout**: every panel's place, the order of the stacks, the shown tab of
  each group, the share of each group, the size of each edge, and each floor
  panel's home (the HUD place it left).
- **Panel key**: the name that identifies a panel across restarts:
  `<plugin id>/<view name>`. The view id (`<plugin>/<view>#<n>`) changes on
  every mount; the key does not. The keymap already names plugin actions this
  way (`plugins.gd`, `key_actions`).
- **Free rect**: the screen rectangle that the top bar and the docked edges
  leave free. Floating panels do not reduce it.

## Which views are panels

| Slot                                             | What it is                                                    | A panel? |
| ------------------------------------------------ | ------------------------------------------------------------- | -------- |
| `hud.bar` (today `hud.top`)                      | The top bar: full width, fixed                                | No       |
| `hud.left`, `hud.right`, `hud.top`, `hud.bottom` | Docked on that edge by default                                | Yes      |
| `hud.float` (new)                                | Floating by default                                           | Yes      |
| `hud.overlay`                                    | A modal view: the palette, the keys table, the production tab | No       |
| `world.project:<name>`                           | Text that stands at a project on the floor                    | No       |

So the needs-you list, the task list, the alert feed, the ladder editor, the
task graph, the minimap, the task detail panel and the command card become panels. The
top bar, the overlays and the project views stay where they are.

The slot `hud.top` is renamed `hud.bar`, because "top" now names an edge that
panels dock on (coordinator's decision). Two views use it today (`top-bar`, `power`).

The RAM panel is drawn today inside the `power` view in the top bar, under its
meter (`plugins/power/index.ts`). It becomes a view of its own, a panel whose
default slot is `hud.right`, and the meter view stays in the bar. The two views
share the plugin's one open state, as the tasks panel and its top-bar button do.

A view that draws nothing (only `key` elements, or a closed panel's empty
stack) shows no frame and takes no room. This is today's rule
(`plugin_view.gd`, `_apply_ops`), and the layout keeps it: a group whose panels
all draw nothing takes no room on its edge, and an edge with nothing shown
takes no room in the window. The panel keeps its place in the layout, so it
opens where it was.

## Who owns what

| Part              | Owns                                                                                                                                                         | Why                                                                                               |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Plugin            | The content, the title, the default slot, and whether the panel is open                                                                                      | It knows what the panel says and when it is useful                                                |
| Plugin host       | Carries the key, title, default slot and close handler to each canvas client; runs the close handler                                                         | It is the only process that holds both the plugin and the client                                  |
| HUD core (canvas) | Every place, the drag, the drop targets, the Move to menu, the dividers, the tabs, the floats, the floor panels, the free rect, and sending each layout edit | A drag needs an answer each frame, and the camera and the label placer read the result each frame |
| `foreman serve`   | Applies each layout edit to the layout in the floor layout file and sends the result to each canvas                                                          | It already keeps the canvas's floor places there, and many windows write it                       |

The epic asks which part of docking must live in the HUD core, because a new
canvas feature is a plugin by default (`packages/foreman/AGENTS.md`, House rules).
`plugins.md` already lists the camera, input routing and the slot containers
as core. Docking is those three: it routes pointer input, it decides where the
slot containers stand, and the camera reads its result.

Rejected: a plugin that owns the layout. A drag would send each pointer move
to the plugin host and wait for a patch, which is too slow for a drag that
follows the pointer. The camera would also wait on the host for the free rect.

Rejected: each plugin owns its own place, as the task graph does today with
its `floating` prop and its Dock button. Every plugin would repeat the same
code, and the canvas could not compute the free rect from places it does not
know. JetBrains does the same split: a plugin declares only a default anchor
(`anchor`, `secondary` in `plugin.xml`), and the user moves the window
[SDK].

The view learns its room, not its place. The plugin contract says "the
renderer interprets, the view does not ask" (`plugins.md`), and most content
follows that: a `flow` wraps to the width it gets, so the task graph's
`floating` branch for its filters (`row` when floating, `stack` when docked)
becomes a `flow`. But the task graph also lays out its drawing and sizes its
text box to a width it picks from `floating` (900 or 426 units,
`plugins/tasks/layout.ts`, `width`), and a laid-out graph cannot wrap. So
the canvas tells each panel's view the size of the room its place gives: the
content width and height, sent when a drag, a divider, a grip, a float resize,
a floor resize or a window resize ends. The view reads it as `canvas.room`, as
it reads `canvas.camera`. The view never learns whether it is docked, floating
or on the floor: the room is the only fact its content needs.

Room is the size of the panel's content control in the control's own unit: a
canvas unit for a HUD panel, a floor unit for a floor panel (see "Units"). It
holds no zoom and no `_screen_scale()`, so a floor panel's room does not change
while the camera zooms, and the view lays out once. A floor panel's graph keeps
the proportions the operator sees at any zoom.

Rejected: a place stream (docked on which edge, floating, floor). A view would
branch on the kind of place, which is the proxy the task graph uses now, and
two places of the same size would draw differently.

## Placing a panel

### Docked

An edge holds a stack of groups. Left and right stack top to bottom; top and
bottom stack left to right. The top and bottom edges span the window's width,
and the left and right edges stand between them, as the bottom strip and the
side lists do today (`plugins.gd`, `slot_rects`). No two edges overlap, so the
HUD test's overlap check (`tests/hud.gd`) stays true for docked panels.

- **Edge size**: the edge's thickness, saved as a share of the window's width
  (a side) or height (top, bottom) and drawn in canvas units. The operator sets
  it with the grip on the edge's inner side, as for the side lists today. It
  is clamped, after the share is applied, as today: a side between 240 px and
  40% of the window width (`edge_within`); the top and bottom edges at most a
  third of the window height each. An edge the operator never sized takes
  today's default: 400 px for a side, its content's height for the top and
  bottom. A share, not a length, because the layout file is one for every
  window, and windows differ in size.
- **Share**: a group's part of the edge's length, as a fraction, so a window
  resize keeps the proportions. A group has no share until the operator drags
  a divider next to it.
- **Stack order**: the order of the groups in the layout.
- **Shown tab**: the panel a group shows. A panel that starts to draw (it
  opens) becomes its group's shown tab.

A panel whose key the layout does not list stands at its default slot, in a
group of its own after the listed groups of that edge, in the order of the
keys. This is the rule the canvas already uses for terminals in no strip
column (`floor-layout.ts`, `StripColumn`).

How long each group is along its edge, from the groups that show something:

1. A group with no share takes its content's length, but no more than an equal
   part of the edge (the edge's length divided by the number of groups shown).
2. The groups with a share split the length that is left, in proportion to
   their shares.
3. Length that no group takes stays empty, and the floor shows through it, as
   below a short side list today.

Each group scrolls inside its own rectangle, so a long task list does not push
the alert feed off the edge. On the bottom edge the same rule runs along the
width: the minimap, whose drawing has a fixed size, takes its content's width.
A divider drag gives a share to the two groups it touches, from their lengths
at that moment.

The canvas computes every rectangle (each edge, each group in it, the free
rect) in one pure function of the window, the top bar's height, the layout and
which panels draw something. This grows today's `slot_rects`. Each group's
rectangle holds the shown panel's frame; the other panels of the group are not
in the tree. A group of two or more panels draws a Godot `TabBar` as its title
bar. The dividers are grips like the edge grips (`plugins.gd`, `Grip`).

Rejected: Godot's `SplitContainer` for a stack and `TabContainer` for a group.
Both manage their children's visibility, and the canvas already sets a view's
`visible` on every patch (a view that draws nothing hides). The prototype
below shows the two fight: hiding a group in a `SplitContainer` resets the
other dividers to an equal split, and showing a panel in a `TabContainer` makes
it the shown tab. A closed panel is the common case (the ladder editor, the
task graph, the task detail panel with no selection). A `SplitContainer` offset is also
relative to a default split computed from minimum sizes and expand flags
[Godot SplitContainer], so a share would need converting on each layout.

### Floating

A floating panel has a rectangle on the screen: position and size, saved as
shares of the window (x and w of its width, y and h of its height) and drawn in
canvas units, so the layout file holds for windows of any size. It stands over
the floor and over the docked edges. The last panel the operator pressed stands
in front, and that order is not saved: a restart shows the floats in layout
order. A window resize clamps a float back inside the window, at a minimum size
of 160 by 96 canvas units. Floats get a layer of their own; they no longer share the overlay
slot's centring container with the modal overlays, as the task graph's float
does today (`plugins.gd`, `_place_panel`).

A panel that floats takes, at first, the size it had where it was. The
operator resizes it by its edges and corners. Content larger than the
rectangle scrolls.

### On the floor

A floor panel has a rectangle in floor units: position and size, as a terminal
card's place is kept. A floor panel is the same for every window, because the
floor is. See "Floor panels" below.

## Moving a panel

### Drag

The title bar is canvas chrome, not plugin content. It holds the title, the
Move to button and, when the plugin gave a close handler, a close button. In a
group of tabs, the tab strip is the title bar, and each tab drags its own
panel.

1. A press on the title bar, then a move of more than a few pixels, starts the
   drag. The panel leaves its place at once, the stack closes up, and the
   panel follows the pointer at its float size. Its controls are moved, not
   rebuilt, so the view's state and event bindings stay (`_place_panel`
   already does this).
2. While the drag lasts, each edge shows a highlight band. The target under
   the pointer is brighter:
   - Near an edge, or over a docked edge's panels: dock on that edge. Over a
     group's first or second half along the edge, a line shows where the panel
     goes in the stack.
   - Over a group's title bar or tab strip: join that group as a tab.
   - Anywhere else: float there on a plain release, or go on the floor if
     Shift is held on release (the operator's answer). The preview shows which:
     a float's outline, or a floor outline in the floor's colour, and it
     changes while Shift goes down or up.
3. Release applies the target. Escape cancels: the panel goes back to where it
   was.

While a panel is dragged, a `FloorLayout` value that arrives (another window
saved an edit) is held, not applied: applying it would put the dragged panel
back in a place, as `_on_layout` already holds off during a card drag
(`_move_started`). On release the canvas sends the edit and drops the held
value, because the edit's own `FloorLayout` carries every edit serve has
applied, the other window's included. On Escape the canvas applies the held
value. A release that changes nothing counts as Escape. The same guard holds
for a divider drag, a grip drag and a float or floor resize; one flag covers
them all (`_panel_drag`).

One pure function finds the target from the pointer, the edge rectangles and
the layout. One pure function applies an edit to a layout. Both are GDScript
with no nodes, so the HUD tests check every target and move without a window.
This is the deep part of the build: a small interface (`target at a point`,
`apply an edit`, `rects for a window`) with the rules behind it.

The apply rule exists twice, because two processes must apply an edit: the
canvas applies it at once, so a release shows its result with no wait and
offline, and serve applies it to the saved layout (see "Where the layout is
saved"). Two languages cannot share one function, so they share one fixture
file instead (see "One fixture for both languages").

The drag uses pointer capture in the title bar, as the edge grips already do
(`plugins.gd`, `Grip`). Rejected: Godot's control drag and drop
(`_get_drag_data`, `_drop_data`). Two of the three targets (float and floor)
are not controls, and the Control reference does not say what a release over
no accepting control does [Godot Control]. The canvas would need an invisible
drop control over the whole window during each drag, only to find the
pointer's position.

### Move to

The Move to button opens a menu on the panel:

- Left, Right, Top, Bottom: dock at the end of that edge.
- Tab with: a submenu of the docked groups; join one as a tab.
- Float: float at the rectangle the panel has now.
- Floor: go on the floor at the nearest free place to the free rect's centre
  (`nearest_free`, with the floor panels counted as taken).
- HUD (on a floor panel only): go back to the last HUD place the panel had
  (coordinator's decision, as JetBrains' "Restore" does), that is, its
  `home` in the layout. A panel with no `home` goes to its default slot.

The menu offers the targets the build has so far; a slice that adds a target
adds its entry.

The menu is a Godot `PopupMenu`, which takes the arrow keys, Enter and Escape.
For the keyboard, the **active panel** is the panel the operator last pressed,
or the one whose control has keyboard focus; it shows a focus outline. Two
canvas actions reach it: one opens the active panel's Move to menu, one makes
the next panel active. A third action resets the layout to the defaults, like
JetBrains' "Restore Default Layout" [Layouts]. The keys are bound in
`keys.json` like every canvas action, and the keys table lists them. The
defaults are `<prefix> m` (`panel_move_to`), `<prefix> n` (`panel_next`) and
`<prefix> shift+r` (`panels_reset`). "Next" walks the shown panels: the edge
panels in layout order, then the floats. A panel that draws nothing is not
shown, so it is never active. The menu offers Left, Right and Float; Float keeps
the rectangle the panel has.

### Divider resize

Dragging a divider between two groups moves share from one to the other, and
the release sends two `share` edits. The grip on an edge's inner side sets the edge
size, as today. A double click on
a grip puts the default back, as today.

## Where the layout is saved

The layout is saved in foreman's floor layout file, beside the places of the
canvas's projects and cards: a new `panels` part of `CanvasLayout`
(`packages/foreman/src/floor-layout.ts`). The canvas reads it from the
`FloorLayout` stream. It does not send a whole layout back: it sends the edits
that a drag, a divider drag, a grip drag or a Move to made (below).

| Field                   | Content                                                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edges.<edge>.size`     | Edge size, a share of the window's width (side) or height (top, bottom); absent for the default                                                                                                |
| `edges.<edge>.groups[]` | In stack order: `panels` (keys, in tab order), `shown` (a key), `share` (a fraction of the edge's length)                                                                                      |
| `floating.<key>`        | `x`, `y`, `w`, `h`, as shares of the window                                                                                                                                                    |
| `floor.<key>`           | `x`, `y`, `w`, `h` in floor units                                                                                                                                                              |
| `home.<key>`            | For a floor panel: the HUD place it left, either `{ edge, before? }` (the edge, and the key of the panel it stood before; none means the end) or `{ float }` (the rectangle, as in `floating`) |

A key must have one place. The Schema decode makes the layout canonical: a key
listed twice keeps its first place, in the order edges (left, right, top,
bottom), floating, floor, and empty groups are dropped; a `home` for a key not
on the floor is dropped, and a `home` that names a `before` key no longer in
that edge's stack means the end of the edge. Serve sends only a canonical
layout, so the canvas never meets a panel in two places.

A panel the layout does not list stands on its default edge, each in a group of
its own after the listed groups, in key order. So the end a drop docks at is the
end of the listed groups: a panel docked on an edge stands before the unlisted
panels that default there, until each of those has a place of its own. A drop
that must land after or between named panels is the `before` of a later slice.

### The wire: one edit per panel

`CanvasEdit.panels` is a list of edits, not a layout. Each edit changes one
panel, one edge or one divider, and serve applies the list in order, in one
write, to the layout it holds, with the same rule the canvas used:

| Edit                       | Meaning                                                                                                                                                                                                                                                                                                                                                                                 |
| -------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `move <key> to <target>`   | Take the key out of its place and put it at the target: `dock <edge> before <key>` or `at end`, `tab <key>` (join that key's group), `float <rect>`, `floor <rect>` or `hud` (back to its `home`). The `home` is written when the key leaves a HUD place for the floor, and is deleted when it returns. A move of a key to the kind of place it is in, with a rect, resizes or moves it |
| `edge <edge> size <share>` | Set an edge's size                                                                                                                                                                                                                                                                                                                                                                      |
| `share <key> <fraction>`   | Set the share of the group that holds the key. A divider drag sends two of them                                                                                                                                                                                                                                                                                                         |
| `shown <key>`              | Make the key its group's shown tab                                                                                                                                                                                                                                                                                                                                                      |
| `reset`                    | Clear the whole panel layout; every panel stands at its default again                                                                                                                                                                                                                                                                                                                   |

A target names a neighbour by key, not by an index, so an edit still means what
the operator saw when another window changed the stack between the drag and the
save: a neighbour that is gone falls back to the end of the edge. Two windows
that move different panels never overwrite each other. Two that move the same
panel are ordered by arrival at serve, and the later one wins.

Rejected: sending the whole panel layout in each edit. It makes the last
window to release win over every other window's edits since it last read the
layout, and with the layout shared by every window, that loses edits.

Rejected: serve as the only place that applies an edit, with the canvas waiting
for the echo. A release would snap back for a round trip, and the canvas would
have no layout offline. The cost accepted: the rule exists in TypeScript and in
GDScript, and the fixture below keeps them equal.

A key whose plugin is not loaded stays in the layout. A plugin that reloads,
or a plugin host that restarts, then finds its panels where they were. The
reset action is how the operator clears the layout.

A reconnect to the plugin host mounts every view again with a new view id.
Its `Opened` frame carries the panel key, so the canvas places it by the key,
where it was.

The edge widths in `user://settings.json` (`edges`) move into the layout. The
settings file keeps only the font size. The canvas reads no `edges` key after
the change.

Rejected: `user://settings.json`, which keeps the edge widths now. It is per
machine. Floor panels stand among projects whose places foreman keeps for every
window, so a floor panel's place must be kept in the same file, or a project
moved in one window lands under a panel placed in another. One file for every
place also means a panel moving from the HUD to the floor changes one record,
not two. The cost, for the HUD parts (edges, floats): windows of different
sizes share them, which is why they are saved as shares and clamped in each
window.

Rejected: the plugin host's `kv`. It is not built, it is per plugin, and the
layout is the canvas's, not a plugin's.

With no foreman running, the canvas uses the defaults, applies each edit
itself, and keeps the result until foreman's layout arrives, as for the floor
places today.

### One fixture for both languages

The apply rule and the canonical decode are written twice (TypeScript in
serve, GDScript in the canvas), and the target rule once more in GDScript. One
file, `packages/foreman-canvas/tests/fixtures/panel-layout.json`, holds the
cases, and both suites read it, as `plugin-vocabulary.json` is read by both
the HUD tests and `vocabulary-story.test.ts`:

- `decode`: a layout as written, and the canonical layout it must become
  (duplicate keys, empty groups, a stale `home`). Read by the TypeScript
  suite on the Schema decode, and by the GDScript suite on the canvas's read
  of the same value.
- `apply`: a layout, one edit, and the layout after it (each target kind, a
  vanished neighbour, `reset`, `home` written and cleared). Read by both
  suites.
- `target`: a window, a layout, which panels draw something, a pointer and a
  Shift state, and the target found, as the edit it would send. Only the
  GDScript suite reads this part, because finding a target is geometry that
  only the canvas does; the expected edit of each case is itself an `apply`
  input, so a target and its effect stay tied to one file.

A rule changed in one language fails the other language's suite until the
fixture is changed.

## The free rect and camera focus

The HUD core computes the free rect each time it lays out the edges: the
window, minus the top bar, minus each edge that shows something, minus the gap
the HUD keeps around its panels. It is derived from the layout and the
window, and nothing stores it. The edges' rectangles already come from one
function (`slot_rects`, whose `notes` rectangle is nearly this rectangle now),
and the free rect comes from the same function.

The canvas reads it in every camera flight, not only terminal focus, because
`fit` serves them all (`fly_to_card`, `pan_to_project`, `pan_to_task`, the fit
key):

- `fit` sizes the zoom from the free rect's size, not the window's, in the
  same tilt loop.
- It aims the camera so the rectangle's centre stands at the free rect's
  centre, with `_pos_holding`, which already places a world point at a chosen
  screen point.
- A minimap click (`PanToPoint`) puts the point at the free rect's centre.
- The project the camera rests on (the `Focus` call) is the one under the free
  rect's centre, not the window's.

The camera does not move when the free rect changes. A panel opens or closes
often (the task detail panel opens on each selection), and a camera that moved with it
would jump. The next flight uses the new rect.

A zoomed card (a card that fills the window) is unchanged: the edges hide
while it is zoomed, so its free rect is the window below the top bar, which
`_frame_zoomed` already uses.

The `Camera` call still sends the whole window's world rectangle, because the
minimap shows what is on screen, also under a panel. Floating panels do not
change the free rect (coordinator's call, recorded in the epic).

## Floor panels

A floor panel is a panel the operator put on the floor. It is not a project
view (`world.project:<name>`): it belongs to no project or terminal, it keeps
its frame and title bar, and it zooms with the camera.

- **Where it is drawn**: in the flat plane under the camera
  (`$Flat/PluginWorld`, where project views stand today), at the flat point of
  its floor position (`flat_of`). It is not scaled by `1 / zoom`, as project
  views are, so it grows and shrinks with the zoom like a card. It stands
  upright under the tilt, as project views do; only its position follows the
  tilted floor. Its control is built in floor units (see "Units").
- **Input**: its controls take the mouse directly. Godot gives GUI input to
  controls before the canvas's `_unhandled_input`, which pans and drags the
  floor, and a control under a zoomed camera takes clicks at its drawn place
  (prototype below).
- **Pan and zoom**: it moves with the floor; nothing extra.
- **Move**: drag its title bar. The pointer's motion is turned into floor units
  with `screen_to_world`. A drag that ends near a screen edge docks it, as
  from a float.
- **Resize**: drag its edges or corners, in floor units, as a card's grip
  resizes a card. Its room (see "The plugin API") changes in floor units and
  is sent when the resize ends.
- **Small zoom**: when its text would be too small to read, it draws only its
  title, as a card shows less at a small zoom.
- **Labels**: the floor's label placer treats it as an occupied box, as it
  treats live cards (`_live_boxes`), so project names do not draw over it.
- **The `Floor` call** lists floor panels with the cards, so a plugin such as
  the minimap can draw them. This comes last in the floor slice.

### Floor space

A floor panel takes floor space, and projects flow around it (the operator's
answer). Two places in the floor code decide where a region may stand, and
both count floor panels:

- `FloorPlan.arrange` (`floor_plan.gd`) starts with its `taken` list empty,
  then adds each pinned project, then each flowed one. It gets a new argument,
  the rectangles of the floor panels that draw something, and starts `taken`
  with them. A pinned project whose saved spot lies on a panel is moved off it
  by `nearest_free`, as it is today when two pinned projects meet, and a
  flowed project skips it in `_first_free`. A panel is placed first, so it
  never moves for a project; the project's saved spot is not changed, only
  where it is drawn.
- `_other_regions` (`canvas.gd`), the list a project drag or a card drag avoids
  (`nearest_free`), adds the same rectangles, except the panel being dragged.
  A panel's own drag and drop uses the same list with the project boxes, so
  a drag offers only free places.

A closed floor panel (it draws nothing) is left out of both lists. It releases
its space at once, and projects flow into it; there is no hidden hole. When it
opens again it stands at its saved point and the projects flow around it again
(coordinator's ruling). A project that had settled there moves, as a pinned
project does for any new occupant. This shift happens when the panel opens, so
the plugins of floor panels should open on the operator's action, not on a
timer.

## The plugin API and the contract

What changes for plugins:

- **Slots.** `hud.top` becomes `hud.bar`. New: `hud.top` (the top edge) and
  `hud.float`. The panel slots (`hud.left`, `hud.right`, `hud.top`,
  `hud.bottom`, `hud.float`) name a default place.
- **A view's spec** gains `title` (required for a panel slot: the title bar,
  the tab and the Move to menu show it, even while the panel draws nothing)
  and an optional `close` effect. `viewOf` and `viewFor` take `title` after
  the name and slot, and `close` as an optional last argument.
- **`Opened`** carries `key`, `title` and `closable` beside `view` and `slot`.
- **Close.** The title bar's close button sends a `close` event on node 0. The
  plugin host runs the spec's `close`, which sets the plugin's own open state.
  Plugins remove their own Close and Dock buttons (tasks panel, ladder editor).
  The top bar's `Panels` board stays: its buttons open panels.
- **Vocabulary.** The `panel` element loses `floating`. Its `title` stays: a
  heading inside the content. A plugin whose root panel repeats the frame's
  title drops it.
- **Width.** The canvas gives a panel the width of its place: a side edge's
  size, its group's length on the top or bottom edge, or a float's or floor
  panel's own width (`_view_width` gains that case).
- **Room.** A new client call, `Room`, carries one view's content width and
  height when its place or size settles, in the control's own unit (canvas
  unit on the HUD, floor unit on the floor; never scaled by zoom or
  `_screen_scale()`; see "Units"). The host keeps the latest per view, and a
  view made with `viewFor` reads it as `canvas.room`
  (`Stream<Option<Room>>`, none until the client says). The task graph lays
  out its drawing to it in place of `floating`.
- **UI contract.** `CanvasLayout` gains `panels`; `CanvasEdit` gains `panels`,
  a list of per-key edits (see "The wire"), not a layout.
- **herdr.** The layout is the canvas's. A herdr renderer places each panel by
  its default slot: an edge slot on that edge, `hud.float` as an overlay,
  `hud.bar` on the top edge. herdr-app keeps its own pane layout.

What changes in `plugins.md`:

1. "Slots map to herdr places": the new slot names, and that herdr uses the
   default.
2. "Placement": a HUD slot names a panel's default place; the canvas owns the
   place after that. Points to this record.
3. "A slot is named in the `Opened` frame": the slot is the default; the frame
   also carries the key, the title and `closable`.
4. "A world view has no frame" and "keeps its size on the screen": these hold
   for project views only. A floor panel has a frame and zooms.
5. "Anything about the whole fleet ... is fixed on screen": this is where a
   fleet panel starts. The operator may put it on the floor, and a floor
   panel takes floor space.
6. The vocabulary line for `panel`: no `floating`.
7. The `top-bar` paragraph: a panel shows in its place only while open; its
   close button is on its frame.
8. "What stays in the canvas core": the slot containers become the panel
   layout (docking, drag, tabs, floats, floor panels, the free rect).
9. "The canvas's floor and camera": the `Room` call and `canvas.room` join
   `Floor` and `Camera`. "The renderer interprets, the view does not ask" gains
   its one exception: a view may read the size of its room, never its place.

The canvas README's "The HUD's edges" also changes: the edge widths are kept
in the floor layout, not `settings.json`; the bottom strip is a panel edge;
the overlap check covers docked panels and leaves floats out.

## Where this differs from JetBrains

JetBrains tool windows [Tool windows] are the model for docking, Move to, the
default layout and resizing by the window's border. Two parts differ:

- **Tabs.** A JetBrains tool window has content tabs inside one window
  [Tool windows, SDK]. Here, a group puts separate panels, from separate
  plugins, under one tab strip. This is the operator's design ("panels can
  also be grouped into tabs").
- **Stacks.** A JetBrains side holds two groups, primary and secondary, and
  one window of each shows at a time [SDK]. Here, an edge stacks any number of
  groups, each with a divider.

JetBrains also has unpinned and undocked modes (a docked window that hides or
overlaps the editor) [View modes]. This design has no such modes: a panel is
docked, floating or on the floor.

## Build slices

Each slice lands alone and leaves the canvas working. The order puts the
operator's own use first: the tasks panel floats by default, and a plain
release floats, so floating comes before the extra edges, stacks and tabs.

1. **Tracer: drag to the other side, saved.** The plugin host sends the panel
   key and title in `Opened`. The canvas draws a title bar, with the title
   only, on the side-edge panels (no close button yet, so a plugin's own Close
   button was not doubled); a drag moves a panel to the end of the left or right
   edge. The layout part of the floor layout file, its canonical decode, the
   `move` edit on both sides and the fixture's `decode` and `apply` parts are
   built, and the canvas reads the layout back at start. The side edge sizes
   move from `settings.json` into it as shares. The `_panel_drag` guard is
   built here. Drop targets: the two side edges only; a release elsewhere
   cancels.
2. **Free rect and camera focus.** The free rect from the edge rectangles;
   `fit`, `PanToPoint` and the `Focus` project use it. It needs only today's
   edges, so it can go in beside slice 1.
3. **Floating** (built). `hud.float`, the float layer, a plain release that floats,
   moving and resizing a float, front order, the `Room` call, `move ... float`
   edits. The `panel` element's `floating` prop goes; the task graph lays out
   to its room. The tasks panel (List and Graph in one panel) needs this
   slice, because it floats by default.
4. **Move to, keyboard and the close button** (built). The menu (with the targets that
   exist so far), the active panel, the three canvas actions (open the menu,
   next panel, reset the layout, with the `reset` edit), the frame's close
   button and the spec's `close`. Plugins drop their own Close buttons in the
   same slice.
5. **Top and bottom edges.** `hud.top` becomes `hud.bar`; the top edge is new;
   the bottom strip's views become panels, the minimap and command card among
   them; all four edges have a grip.
6. **Stacks and dividers.** Group rectangles from the pure rect function, a
   scroll per group, divider grips (`share` edits), shares saved, the insert
   target and its line.
7. **Tabs.** Groups of more than one panel under a `TabBar`, the join-a-group
   target, the shown tab (`shown` and `tab` edits).
8. **Floor panels.** Shift on release, Move to Floor and HUD (`home`), placing,
   drawing, moving, resizing, small zoom, the floor space lists, the label
   placer, then the `Floor` call.

**The tasks panel** (built, on slice 3): one plugin, `tasks`, replaces the task
list and the task graph. A List/Graph switch sits over one set of tasks (the
task graph the fleet publishes), one filter and one selection. It shows the
camera's project and the projects the operator pins, or every project when
neither names a known one. A row or a node only selects: it sends `Select`, and
the canvas's selection, which a dot on the floor sets as well, opens the task
detail panel. It floats by default and starts open; the top bar's button and
the frame's close button close it. Its panel key is `tasks/tasks`; a saved layout that names the old
`task-list/task-list` or `tech-tree/tech-tree` keys keeps them, and no panel
claims them.

**The task detail panel** (built): the plugin `task-detail`, slot `hud.right`,
panel key `task-detail/task-detail`. It follows `canvas.selection` and draws
only while the selection is a task, so a panel with no task takes no room. Each
field the project's tracker supports (`TaskBoard.supports`) is edited in place
and saved on its own; one the tracker cannot change is greyed, and the panel
says so. It reads the task again when the fleet's task graph changes it, and
reads the log every few seconds. The frame's close button hides it (the
plugin's own open state) and leaves the canvas's selection; picking a task
shows it again. Every action on the task (the status moves, the dispatch, and
a running task's kill, reject and intervene) is on the command card: the detail
panel offers them to it (`task-detail/offers.ts`) and draws no button for them.
A status move the tracker cannot make is greyed there.

Slice 2 is the camera-focus build task, slice 8 the floor-panel build task, and
slices 1 and 3 to 7 the panel-system build task. Each slice adds HUD tests for
the targets and moves it adds and extends the fixture. The before and after
screenshots at 960x1080 and 1920x1080 that the panel-system task asks for are
taken at its last slice.

## Godot facts, proved

A throwaway prototype on the installed Godot 4.7.2 (the canvas targets 4.7,
`project.godot`) proved these facts. It is not kept.

- One `VSplitContainer` with three children and `split_offsets = [200, 500]`
  in a 900 px tall container gave the children 200, 288 and 388 px, with two
  draggers (`get_drag_area_controls`). It splits any number of children.
- Three expanding children split 292 px each at `split_offsets = [0, 0]`;
  `[-100, 100]` gave 192, 492 and 192. So an offset is relative to the default
  split, not a position.
- Hiding the middle child left one dragger, gave the other two 444 px each and
  read `split_offsets` as `[0]`: the operator's split was gone while the child
  was hidden. Showing it again brought `[-100, 100]` back.
- In a `TabContainer` of three, with the second tab shown, setting the first
  child's `visible` from outside made the first tab the shown one. So a view
  that hides and shows itself on each patch would switch the group's tab.
- A child moved with `reparent` from one `TabContainer` to another becomes the
  second container's tab, with its title.
- A `Button` under a `Node2D` in a 800x600 viewport, seen through a
  `Camera2D` at zoom 0.5, drew at half size (200x100 became 100x50) and took a
  pushed click at its drawn place. So a floor panel zooms with the camera and
  takes input with no routing by the canvas.

## Sources

- [Tool windows] JetBrains, "Tool windows",
  https://www.jetbrains.com/help/idea/tool-windows.html, and "Arrange tool
  windows", https://www.jetbrains.com/help/idea/manipulating-the-tool-windows.html:
  moving by dragging the header or stripe button, Move to, resizing by the
  border, tool window tabs.
- [View modes] JetBrains, "Tool window view modes",
  https://www.jetbrains.com/help/idea/viewing-modes.html.
- [Layouts] JetBrains, "Tool window layouts",
  https://www.jetbrains.com/help/idea/tool-window-layouts.html: save a layout,
  restore the default.
- [SDK] JetBrains, IntelliJ Platform SDK, "Tool Windows",
  https://plugins.jetbrains.com/docs/intellij/tool-windows.html: `anchor`
  (left, right, bottom) and `secondary`; primary and secondary groups; content
  tabs.
- [Godot SplitContainer] https://docs.godotengine.org/en/stable/classes/class_splitcontainer.html:
  `split_offsets`, `drag_ended`, `clamp_split_offset`.
- [Godot TabContainer] https://docs.godotengine.org/en/stable/classes/class_tabcontainer.html:
  `drag_to_rearrange_enabled`, `tabs_rearrange_group`, `switch_on_drag_hover`.
- [Godot Control] https://docs.godotengine.org/en/stable/classes/class_control.html:
  `_get_drag_data`, `_can_drop_data`, `_drop_data`, `force_drag`.

The Godot pages document 4.8; each fact this record uses from them was checked
against 4.7.2 by the prototype or by the class list that 4.7.2 prints with
`--doctool`.

## Decisions

The operator answered two questions and asked for a council review. The
coordinator decided the rest, from
the operator's words in the epic. The operator may overturn any of them.

The operator's:

1. **Float or floor on release.** A plain release floats the panel. Shift held
   on release puts it on the floor, and the preview shows which. Move to
   offers both.
2. **A floor panel takes floor space**, so projects flow around it ("Floor
   space").
3. **A council reviews this record before the build.** It did once; its
   findings are built in.

The coordinator's:

4. **One layout for every canvas window**, in the floor layout file, not one
   per machine. The HUD parts are shares, so windows of other sizes read them.
5. **The minimap and the command card are panels too**, from the operator's
   words "all panels should be easily movable". Only the top bar and the
   overlays stay fixed.
6. **Move to HUD returns to the last HUD place**, as JetBrains does. The
   layout keeps it as `home`.
7. **The camera does not re-centre when the free rect changes.** The next
   flight uses the new rect.
8. **`hud.top` is renamed `hud.bar`**, and `hud.top` then names the top edge.
9. **A closed floor panel releases its floor space**, and a reopened one stands
   at its saved point. (Ruling made on the council's finding.)
10. **Layout edits are per key**, with the guard and the fixture above (council
    finding, confirmed by the coordinator).
