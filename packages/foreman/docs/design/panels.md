# Panels: dock, stack, tab, float and floor panels

Status: proposed. This record states the rules for moving HUD panels. Parts of
it are not built: the rules are the target. The clients that draw the floor
must apply these rules; the record names no client's code.

## Units

Every length in this record is one of three:

- **Layout unit**: the unit of a HUD panel's size. A device pixel is a layout
  unit times the window's content scale. The record says "px" for a layout unit.
- **Floor unit**: the unit of a position on the floor. A floor panel's content
  is laid out in floor units, and the camera's zoom scales it, as for a card.
- **Share**: a fraction of the window, so one saved number fits a window of
  any size or content scale.

No saved HUD length and no room size is in device pixels, and none is divided
by the zoom.

## Goal

Every HUD panel moves the way an IDE's tool windows move. The operator drags a
panel's title bar to a screen edge to dock it, or drops it elsewhere to float
it. A "Move to" menu does the same from the keyboard. Panels on one edge stack
with dividers, and panels can share one place as tabs. A panel dragged onto the
floor stands in the world, and pans and zooms with it. The layout survives a
restart. When the camera flies to a terminal, it fits the terminal into the
screen area that the docked panels leave free.

A plugin says where its panel starts (its default slot); the operator says
where it is.

## Terms

- **Panel**: a plugin view in a panel slot (below). A panel has a frame with a
  title bar that the front end draws.
- **Place**: where a panel is now: docked on an edge, floating, or on the floor.
- **Edge**: one of the four sides of the window: `left`, `right`, `top`,
  `bottom`. The top edge stands below the top bar.
- **Group**: the panels that share one position on an edge. A group of one
  panel shows that panel. A group of more than one shows them as tabs, one at a
  time.
- **Stack**: the groups on one edge, in order along the edge, with a divider
  between each two.
- **Floating panel**: a panel at a rectangle on the screen, over the floor and
  over the docked panels.
- **Floor panel**: a panel at a rectangle in the world. It moves and zooms with
  the camera, like a terminal card.
- **Layout**: every panel's place, the order of the stacks, the shown tab of
  each group, the share of each group, the size of each edge, and each floor
  panel's home (the HUD place it left).
- **Panel key**: the name that identifies a panel across restarts:
  `<plugin id>/<view name>`. The view id changes on every mount; the key does not.
- **Free rect**: the screen rectangle that the top bar and the docked edges
  leave free. Floating panels do not reduce it.

## Which views are panels

| Slot                                             | What it is                                                    | A panel? |
| ------------------------------------------------ | ------------------------------------------------------------- | -------- |
| `hud.bar`                                        | The top bar: full width, fixed                                | No       |
| `hud.left`, `hud.right`, `hud.top`, `hud.bottom` | Docked on that edge by default                                | Yes      |
| `hud.float`                                      | Floating by default                                           | Yes      |
| `hud.overlay`                                    | A modal view: the palette, the keys table, the production tab | No       |
| `world.project:<name>`                           | Text that stands at a project on the floor                    | No       |

The needs-you list, the task list, the alert feed, the ladder editor, the task
graph, the minimap, the task detail panel and the command card are panels. The
top bar, the overlays and the project views stay where they are.

The slot `hud.bar` names the top bar, so `hud.top` names the top edge, where
panels dock.

A view that draws nothing (only `key` elements, or a closed panel's empty
stack) shows no frame and takes no room. A group whose panels all draw nothing
takes no room on its edge, and an edge with nothing shown takes no room in the
window. The panel keeps its place in the layout, so it opens where it was.

## Who owns what

| Part            | Owns                                                                                                                                                         | Why                                                                                               |
| --------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------- |
| Plugin          | The content, the title, the default slot, and whether the panel is open                                                                                      | It knows what the panel says and when it is useful                                                |
| Plugin host     | Carries the key, title, default slot and close handler to each client; runs the close handler                                                                | It is the only process that holds both the plugin and the client                                  |
| Front end       | Every place, the drag, the drop targets, the Move to menu, the dividers, the tabs, the floats, the floor panels, the free rect, and sending each layout edit | A drag needs an answer each frame, and the camera and the label placer read the result each frame |
| `foreman serve` | Applies each layout edit to the layout in the floor layout file and sends the result to each client                                                          | It keeps the floor's places there, and many windows write it                                      |

Rejected: a plugin that owns the layout. A drag would send each pointer move to
the plugin host and wait for a patch, which is too slow for a drag that follows
the pointer. The camera would also wait on the host for the free rect.

Rejected: each plugin owns its own place. Every plugin would repeat the same
code, and no front end could compute the free rect from places it does not
know. JetBrains makes the same split: a plugin declares only a default anchor
(`anchor`, `secondary` in `plugin.xml`), and the user moves the window
[SDK].

The view learns its room, not its place. The plugin contract says "the renderer
interprets, the view does not ask" (`plugins.md`). A `flow` wraps to the width it
gets, but a laid-out drawing (the task graph's, for one) cannot wrap. So the
front end tells each panel's view the size of the room its place gives: the
content width and height, sent when a drag, a divider, a grip, a float resize,
a floor resize or a window resize ends. The view reads it as `room`. The view
never learns whether it is docked, floating or on the floor: the room is the
only fact its content needs.

The room is the size of the panel's content in its own unit: a layout unit for
a HUD panel, a floor unit for a floor panel. It holds no zoom, so a floor
panel's room does not change while the camera zooms, and the view lays out once.

Rejected: a place stream (docked on which edge, floating, floor). A view would
branch on the kind of place, and two places of the same size would draw
differently.

## Placing a panel

### Docked

An edge holds a stack of groups. Left and right stack top to bottom; top and
bottom stack left to right. The top and bottom edges span the window's width,
and the left and right edges stand between them. No two edges overlap, so the
docked panels never overlap each other.

- **Edge size**: the edge's thickness, saved as a share of the window's width
  (a side) or height (top, bottom) and drawn in layout units. The operator sets
  it with the grip on the edge's inner side. It is clamped after the share is
  applied: a side between 240 px and 40% of the window width; the top and bottom
  edges at most a third of the window height each. An edge the operator never
  sized takes the default: 400 px for a side, its content's height for the top
  and bottom. A share, not a length, because one layout serves windows of any size.
- **Share**: a group's part of the edge's length, as a fraction, so a window
  resize keeps the proportions. A group has no share until the operator drags a
  divider next to it.
- **Stack order**: the order of the groups in the layout.
- **Shown tab**: the panel a group shows. A panel that starts to draw (it opens)
  becomes its group's shown tab.

A panel whose key the layout does not list stands at its default slot, in a
group of its own after the listed groups of that edge, in key order.

How long each group is along its edge, from the groups that show something:

1. A group with no share takes its content's length, but no more than an equal
   part of the edge (the edge's length divided by the number of groups shown).
2. The groups with a share split the length that is left, in proportion to
   their shares.
3. Length that no group takes stays empty, and the floor shows through it.

Each group scrolls inside its own rectangle, so a long list does not push the
panel beside it off the edge. On the bottom edge the same rule runs along the
width. A divider drag gives a share to the two groups it touches, from their
lengths at that moment.

Each group's rectangle holds the shown panel's frame; the other panels of the
group are not in the tree. A group of two or more panels draws a tab bar as its
title bar. The dividers are grips like the edge grips.

### Floating

A floating panel has a rectangle on the screen: position and size, saved as
shares of the window (x and w of its width, y and h of its height). It stands
over the floor and over the docked edges. The last panel the operator pressed
stands in front; that order is not saved. A window resize clamps a float back
inside the window, at a minimum size of 160 by 96 layout units. Floats stand in
a layer of their own, apart from the modal overlays.

A panel that floats takes, at first, the size it had where it was. The operator
resizes it by its edges and corners. Content larger than the rectangle scrolls.

### On the floor

A floor panel has a rectangle in floor units: position and size, as a terminal
card's place is kept. A floor panel is the same for every window, because the
floor is. See "Floor panels" below.

## Moving a panel

### Drag

The title bar is front-end chrome, not plugin content. It holds the title, the
Move to button and, when the plugin gave a close handler, a close button. In a
group of tabs, the tab strip is the title bar, and each tab drags its own panel.

1. A press on the title bar, then a move of more than a few pixels, starts the
   drag. The panel leaves its place at once, the stack closes up, and the panel
   follows the pointer at its float size. Its controls are moved, not rebuilt,
   so the view's state and event bindings stay.
2. While the drag lasts, each edge shows a highlight band. The target under the
   pointer is brighter:
   - Near an edge, or over a docked edge's panels: dock on that edge. Over a
     group's first or second half along the edge, a line shows where the panel
     goes in the stack.
   - Over a group's title bar or tab strip: join that group as a tab.
   - Anywhere else: float there on a plain release, or go on the floor if Shift
     is held on release. The preview shows which, and changes while Shift goes
     down or up.
3. Release applies the target. Escape cancels: the panel goes back to where it was.

While a drag, a divider drag, a grip drag or a float or floor resize lasts, a
layout update that arrives from serve is held, not applied: applying it would
move the panel being dragged back. On release the front end sends its edit and
drops the held update, because the edit's own result carries every edit serve
has applied, the other windows' included. On Escape the front end applies the
held update. A release that changes nothing counts as Escape.

In this design, two pure functions hold the rules: one finds the drop target
from the pointer, the edge rectangles and the layout, and one applies an edit
to a layout. Today only `applyPanelEdit` (`packages/foreman/src/panel-layout.ts`)
is implemented and tested; the pointer-target function is proposed for the
client drag implementation.

### Move to

The Move to button opens a menu on the panel:

- Left, Right, Top, Bottom: dock at the end of that edge.
- Tab with: a submenu of the docked groups; join one as a tab.
- Float: float at the rectangle the panel has now.
- Floor: go on the floor at the nearest free place to the free rect's centre,
  with the floor panels counted as taken.
- HUD (on a floor panel only): go back to the last HUD place the panel had, its
  `home` in the layout, as JetBrains' "Restore" does. A panel with no `home`
  goes to its default slot.

The menu takes the arrow keys, Enter and Escape.

For the keyboard, the **active panel** is the panel the operator last pressed,
or the one whose control has keyboard focus; it shows a focus outline. Three
actions reach it: open the active panel's Move to menu, make the next panel
active, and reset the layout to the defaults, like JetBrains' "Restore Default
Layout" [Layouts]. "Next" walks the shown panels: the edge panels in layout
order, then the floats. A panel that draws nothing is never active. The menu
offers Left, Right and Float; Float keeps the rectangle the panel has.

### Divider resize

Dragging a divider between two groups moves share from one to the other, and
the release sends two `share` edits. The grip on an edge's inner side sets the
edge size. A double click on a grip restores the default.

## Where the layout is saved

The layout is saved in foreman's floor layout file, beside the places of the
projects and cards: a `panels` part of the canvas layout
(`packages/foreman/src/floor-layout.ts`). A client reads it from the
`FloorLayout` stream. It does not send a whole layout back: it sends the edits
that a drag, a divider drag, a grip drag or a Move to made (below).

| Field                   | Content                                                                                                                                                                                        |
| ----------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `edges.<edge>.size`     | Edge size, a share of the window's width (side) or height (top, bottom); absent for the default                                                                                                |
| `edges.<edge>.groups[]` | In stack order: `panels` (keys, in tab order), `shown` (a key), `share` (a fraction of the edge's length)                                                                                      |
| `floating.<key>`        | `x`, `y`, `w`, `h`, as shares of the window                                                                                                                                                    |
| `floor.<key>`           | `x`, `y`, `w`, `h` in floor units                                                                                                                                                              |
| `home.<key>`            | For a floor panel: the HUD place it left, either `{ edge, before? }` (the edge, and the key of the panel it stood before; none means the end) or `{ float }` (the rectangle, as in `floating`) |

A key has one place. The decode makes the layout canonical: a key listed twice
keeps its first place, in the order edges (left, right, top, bottom), floating,
floor; empty groups are dropped; a `home` for a key not on the floor is dropped;
and a `home` that names a `before` key no longer in that edge's stack means the
end of the edge. Serve sends only a canonical layout, so no client meets a panel
in two places.

A panel the layout does not list stands on its default edge, each in a group of
its own after the listed groups, in key order. So a drop that docks at an end
lands after the listed groups of that edge.

### The wire: one edit per panel

The panel edit is a list of edits, not a layout. Each edit changes one panel,
one edge or one divider, and serve applies the list in order, in one write, to
the layout it holds:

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

Rejected: sending the whole panel layout in each edit. The last window to
release would win over every other window's edits since it last read the
layout, and that loses edits.

A key whose plugin is not loaded stays in the layout. A plugin that reloads, or
a plugin host that restarts, then finds its panels where they were. The reset
action is how the operator clears the layout.

A reconnect to the plugin host mounts every view again with a new view id. Its
`Opened` frame carries the panel key, so the client places it by the key.

Rejected: the edge sizes in per-machine settings. A floor panel stands among
projects whose places foreman keeps for every window, so a floor panel's place
must be kept in the same file, or a project moved in one window lands under a
panel placed in another. One file for every place also means a panel moving
from the HUD to the floor changes one record, not two. The cost for the HUD
parts (edges, floats): windows of different sizes share them, which is why they
are saved as shares and clamped in each window.

Rejected: the plugin host's `kv`. It is per plugin, and the layout belongs to the
operator's windows, not to a plugin.

With no `foreman serve` running, a client applies each edit itself and keeps the
result until foreman's layout arrives.

### Current coverage

`packages/foreman/src/panel-layout.ts` currently implements `PanelLayout` and
`applyPanelEdit` for `left`/`right` docked edges, edge `size`, `floating`
rectangles and `Reset`, tested against
`packages/foreman/tests/fixtures/panel-layout.json` in
`packages/foreman/src/panel-layout.test.ts` (canonical decode of duplicate keys
and empty groups/edges, plus `Dock`, `Float`, `EdgeSize` and `Reset` edits).
`top`/`bottom` edges, `tab`, `share`, `shown`, `floor` and `home` are proposed
additions in this record and are not in the schema or fixture yet.

## The free rect and camera focus

The free rect is computed each time the edges are laid out: the window, minus
the top bar, minus each edge that shows something, minus the gap the HUD keeps
around its panels. It is derived from the layout and the window, and nothing
stores it. The edges' rectangles and the free rect come from one function of
the window, the top bar's height, the layout and which panels draw something.

Every camera flight uses it, not only terminal focus:

- The zoom is sized from the free rect's size, not the window's.
- The camera aims so the rectangle's centre stands at the free rect's centre.
- A minimap click puts the point at the free rect's centre.
- The project the camera rests on is the one under the free rect's centre, not
  the window's.

The camera does not move when the free rect changes. A panel opens or closes
often, and a camera that moved with it would jump. The next flight uses the new
rect.

A zoomed card (a card that fills the window) hides the edges, so its free rect
is the window below the top bar.

The camera's world rectangle stays the whole window's, because the minimap
shows what is on screen, also under a panel. Floating panels do not change the
free rect.

## Floor panels

A floor panel is a panel the operator put on the floor. It is not a project view
(`world.project:<name>`): it belongs to no project or terminal, it keeps its
frame and title bar, and it zooms with the camera.

- **Where it is drawn**: in the flat plane under the camera, at the flat point
  of its floor position. It grows and shrinks with the zoom like a card. Unlike a
  project view, it is not hidden when its text is too small to read; at a small
  zoom it draws only its title. It stays upright under the tilt; only its
  position follows the tilted floor. Its content is laid out in floor units.
- **Input**: its controls take the mouse directly, before the floor's own pan
  and drag.
- **Pan and zoom**: it moves with the floor; nothing extra.
- **Move**: drag its title bar. The pointer's motion is turned into floor units.
  A drag that ends near a screen edge docks it, as from a float.
- **Resize**: drag its edges or corners, in floor units, as a card's grip
  resizes a card. Its room changes in floor units and is sent when the resize ends.
- **Labels**: the label placer treats it as an occupied box, so project names do
  not draw over it.
- **The floor's list** of places and panels lists floor panels with the cards,
  so a plugin such as the minimap can draw them.

### Floor space

A floor panel takes floor space, and projects flow around it. Two parts of the
floor placement count floor panels:

- The placement starts with its `taken` list empty, then adds each pinned
  project, then each flowed one. The rectangles of the floor panels that draw
  something start `taken`. A pinned project whose saved spot lies on a panel is
  moved off it to the nearest free place, and a flowed project skips it. A panel
  is placed first, so it never moves for a project; the project's saved spot is
  not changed, only where it is drawn.
- The list of regions that a project drag or a card drag avoids adds the same
  rectangles, except the panel being dragged. A panel's own drag uses the same
  list with the project boxes, so a drag offers only free places.

A closed floor panel (it draws nothing) is left out of both lists. It releases
its space at once, and projects flow into it. When it opens again it stands at
its saved point and the projects flow around it again. A project that had
settled there moves, as a pinned project does for any new occupant. This shift
happens when the panel opens, so a floor panel's plugin should open on the
operator's action, not on a timer.

## The plugin API

What changes for plugins:

- **Slots.** `hud.top` names the top edge and `hud.bar` names the top bar. The
  panel slots (`hud.left`, `hud.right`, `hud.top`, `hud.bottom`, `hud.float`)
  name a default place.
- **A view's spec** gains `title` (required for a panel slot: the title bar, the
  tab and the Move to menu show it, even while the panel draws nothing) and an
  optional `close` effect.
- **`Opened`** carries `key`, `title` and `closable` beside `view` and `slot`.
- **Close.** The title bar's close button sends a `close` event. The plugin host
  runs the spec's `close`, which sets the plugin's own open state. A plugin does
  not draw its own Close button for a panel. The top bar's panel buttons stay:
  they open panels.
- **Vocabulary.** The `panel` element has no `floating` prop. Its `title` stays:
  a heading inside the content. A plugin whose root panel repeats the frame's
  title drops it.
- **Width.** A panel gets the width of its place: a side edge's size, its group's
  length on the top or bottom edge, or a float's or floor panel's own width.
- **Room.** The front end sends one view's room, its content width and height,
  when its place or size settles, in the view's own unit. The host keeps the
  latest per view. A view reads it as a stream that starts empty until the
  front end says. A laid-out drawing sizes itself to the room.
- **Layout edits.** The layout gains a `panels` part, and a panel edit is a list
  of per-key edits (see "The wire"), not a whole layout.
- **Non-HUD clients.** A client that is not the floor places each panel by its
  default slot: an edge slot on that edge, `hud.float` as an overlay, `hud.bar`
  on the top edge. Its own pane layout stays its own.

The plugin contract's rule "the renderer interprets, the view does not ask"
(`plugins.md`) gains one exception: a view may read the size of its room, never
its place.

## Where this differs from JetBrains

JetBrains tool windows [Tool windows] are the model for docking, Move to, the
default layout and resizing by the window's border. Two parts differ:

- **Tabs.** A JetBrains tool window has content tabs inside one window
  [Tool windows, SDK]. Here, a group puts separate panels, from separate
  plugins, under one tab strip. This is the operator's design: panels can be
  grouped into tabs.
- **Stacks.** A JetBrains side holds two groups, primary and secondary, and one
  window of each shows at a time [SDK]. Here, an edge stacks any number of
  groups, each with a divider.

JetBrains also has unpinned and undocked modes (a docked window that hides or
overlaps the editor) [View modes]. This design has no such modes: a panel is
docked, floating or on the floor.

## Decisions

The operator's:

1. **Float or floor on release.** A plain release floats the panel. Shift held
   on release puts it on the floor, and the preview shows which. Move to offers
   both.
2. **A floor panel takes floor space**, so projects flow around it.
3. **All panels should be easily movable.** The minimap and the command card are
   panels too. Only the top bar and the overlays stay fixed.

The rest:

4. **One layout for every window**, in the floor layout file, not one per
   machine. The HUD parts are shares, so windows of other sizes read them.
5. **Move to HUD returns to the last HUD place**, as JetBrains does. The layout
   keeps it as `home`.
6. **The camera does not re-centre when the free rect changes.** The next flight
   uses the new rect.
7. **A closed floor panel releases its floor space**, and a reopened one stands
   at its saved point.
8. **Layout edits are per key.** `PanelLayout` and `applyPanelEdit` cover
   `left`/`right` docking, `floating`, edge `size` and `Reset` today; the
   in-flight drag guard and the remaining edit kinds (`tab`, `share`, `shown`,
   `floor`, `home`) are proposed for the client implementation.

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
