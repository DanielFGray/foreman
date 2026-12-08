# The factory floor

The **factory floor** is a herdr-app mod (`herdr/factory/`) that shows every
project's work live: each project is a production line, its
pipeline drawing with a token per task at the block the task stands at. The
operator acts on it from there. It is a client of the UI contract (`docs/web-ui.md`): it
holds none of foreman's state, and it shows the last `Factory` value it
received.

## Terms

- **box**: one project in the `Factory` view, with its tokens.
- **line**: one busy project on the floor: its name, its trouble, the projects
  it waits for, and its pipeline drawing with its tokens.
- **lane**: a token's stage: `blocked`, then the board columns (`queue`,
  `needs-you`, `authoring`, `review`, `fixing`, `landed`).
- **token**: one task, drawn as a small square. Its colour is its state:
  blocked, waiting, running, ended, parked, gone, idle or landed.
- **link**: tasks of one project that wait for tasks of another, with their
  count.
- **outside project**: a project that no open herdr-app space shows but that
  holds a blocker of a shown task. Its line lists the tasks it holds.
- **idle project**: a project with no tokens and no trouble.

## What foreman decides

`src/factory.ts` gives the view from one reading; `src/factory-view.ts` holds
its Schemas. The UI server's `Factory` stream sends it again with each
reading.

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
- **Alerts** are what needs the operator: a failed dispatcher, a policy file
  error, stopped pipelines, unreachable trackers, and the attention rows.
- **Meters** are each account's usage windows.

## What the mod draws

- **The floor.** The lines flow in foreman's order and wrap at the pane's
  edge. A mod cannot read its own pane's width, so the layout engine places
  the lines, and a link shows as "waits for" on the waiting line rather than
  as a drawn line. Idle projects share one row under the lines.
  `herdr/factory/floor.js` picks the lines and the idle projects; `bun test`
  runs it.
- **A line's drawing** comes from a `Pipeline` stream the mod keeps open for
  each line's project, and stops when the project leaves the floor. Each token
  stands under the block it is at; a token at a block inside an expanded
  composite stands under the composite. Tokens with no block (blocked and
  landed tasks) stand in a strip above the drawing, blocked first
  (`herdr/factory/drawing.js`).
- **Zoom.** Ctrl+wheel or a pinch zooms the floor; a plain wheel scrolls it.
  GPUI has no transform that scales an element, so the drawing multiplies its
  own coordinates by the zoom.
- **Tokens move.** A token slides to its new place when its task moves, and
  pulses while its agent runs. A click selects it; the side panel then shows
  the task, what it waits for, and its actions.
- **The top bar** shows the dispatcher, pause or resume, running agents
  against slots with − and +, free memory, the reading's time, and the meters.
- **The side panel** shows the selected token and the alerts, each with its
  actions. An action that ends or discards work (`cancel`, `close`, `kill`,
  `complete`, `release`, `requeue-fresh`) asks for a second click.

## Connection

`herdr/factory/rpc.js` writes Effect RPC's JSON messages by hand, because a
mod cannot load foreman's modules. It connects to `ws://127.0.0.1:7341/rpc`
unless the layout's `url` prop names another, reconnects every 2 seconds, and
sends each open stream's request again on each new socket. It writes one message at a
time: herdr's socket stops when a write starts before the last one ends. A stream value
redraws through the context `init` received, which outlives every event
handler's.

## Install

The mod does not place itself (`mod.json`: `"place": "none"`). Link the
folder into herdr-app's mods folder and name it in a layout block:

```json
{ "id": "factory", "type": "block", "content": { "mod": "factory" } }
```
