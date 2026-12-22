# The floor pane

The floor shows one project's line: its blocks, the tasks at each block, and the
live terminals of the agents at work. It is a pane plugin, in
`packages/foreman-floor`. Any program that runs trellis plugins and offers
`trellis/panes` can open it. The program draws the terminals; the plugin draws
everything else.

## Parts

- **Plugin half** (`src/index.ts`, `src/serve.ts`): a client of `foreman serve`.
  It reads the `Factory` and `Pipeline` streams, joins them with `projectFloor`
  (`packages/foreman/src/floor-view.ts`), and gives the page one stream of
  `FloorState` (`src/contract.ts`) through the pane's `http` relay. Its client
  has these two streams and no other call, so a floor cannot change the fleet.
  `FOREMAN_SERVE_URL` names the serve to read.
- **Page half** (`src/page.ts`, `src/draw.ts`, `src/page.css`): draws a
  `FloorState` in the element the program gives it.

Both halves reload alone when their files change. The page half keeps its camera
in `sessionStorage`, so a reload shows the same part of the floor.

## One pane, one project

The pane's properties name the project: `{ "project": "shop" }`. With no name it
shows the first project foreman lists. A name foreman does not know shows a
message and the projects to pick from. The picker writes the properties through
`setProps`, so the pane shows the same project when it opens again.

When serve does not answer, the floor stays as it last was, under a line that
says so, and the plugin connects again on its own.

## Placement

`projectFloor` gives the blocks and wires their places. Below the line stands one
card for each terminal, in the order of the line, joined to its block by a wire
(`src/placement.ts`). A block names its first three tasks and counts the rest;
work under way comes first. A click on the block lists all of them.

## Camera

One CSS transform moves the whole floor (`src/camera.ts`), so a frame of a drag
or a zoom costs the same however much stands on it.

- Drag, or two fingers, moves the floor. The wheel or a pinch zooms at the
  pointer. A double click fills the pane with a card, or shows all of the floor.
- Above zoom 0.25 the floor is flat, so text and terminals are straight. Below
  0.2 it is isometric and each block stands as high as it has tasks. Between
  them the tilt follows the zoom.
- The terminal that has the keyboard also has the wheel and the pointer.
  Everywhere else they are the camera's.

## Terminals

The program's `terminal(address)` gives each card its terminal, at the size its
program has; the card scales it. At most 12 run at once: those in view and large
enough to see, nearest the middle first. A terminal starts and stops only when
the camera rests. It stops at a smaller zoom than the one it starts at, so a
camera at the limit does not start and stop it again and again. One that has the
keyboard keeps running.

## Commands

`read` gives the floor as text (`floorText` in `src/floor-state.ts`): the counts,
each slot, each stage and why it waits, then each block that holds tasks, with
ten tasks at most and the address of each terminal. An agent uses that address
with the program's terminal commands. `wait` for a text waits until the floor
says it. The floor refuses `send`, `keys` and `interrupt`: it has no input of its
own.
