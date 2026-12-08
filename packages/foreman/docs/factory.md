# The factory floor

The **factory floor** is a herdr-app mod (`herdr/factory/`) that shows every
project's work live, as tokens in the stages of a factory, and lets the
operator act on it. It is a client of the UI contract (`docs/web-ui.md`): it
holds none of foreman's state, and it shows the last `Factory` value it
received.

## Terms

- **box**: one project on the floor.
- **lane**: one stage inside a box: `blocked`, then the board columns
  (`queue`, `needs-you`, `authoring`, `review`, `fixing`, `landed`).
- **token**: one task, drawn as a small square in its lane. Its colour is its
  state: blocked, waiting, running, ended, parked, gone, idle or landed.
- **link**: tasks of one project that wait for tasks of another, with their
  count.
- **outside project**: a project that no open herdr-app space shows but that
  holds a blocker of a shown task. Its box lists the tasks it holds.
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

- **The floor.** The boxes flow in foreman's order and wrap at the pane's
  edge. A mod cannot read its own pane's width, so the layout engine places
  the boxes, and a link shows as a "waits for" line on the waiting box rather
  than as a drawn line. Idle projects share one line under the boxes.
  `herdr/factory/floor.js` sizes each box and places its tokens; `bun test`
  runs it.
- **Tokens move.** A token slides to its new place when its task changes
  lane, and pulses while its agent runs. A click selects it; the side panel
  then shows the task, what it waits for, and its actions.
- **A project's pipeline.** A click on a box's name opens the project's
  drawing from the `Pipeline` stream, with the project's tokens under the
  blocks they stand at. A token at a block inside an expanded composite stands
  under the composite. Tokens with no block stand in a strip above it.
- **The top bar** shows the dispatcher, pause or resume, running agents
  against slots with − and +, free memory, the reading's time, and the meters.
- **The side panel** shows the selected token and the alerts, each with its
  actions. An action that ends or discards work (`cancel`, `close`, `kill`,
  `complete`, `release`, `requeue-fresh`) asks for a second click.

## Connection

`herdr/factory/rpc.js` writes Effect RPC's JSON messages by hand, because a
mod cannot load foreman's modules. It connects to `ws://127.0.0.1:7341/rpc`
unless the layout's `url` prop names another, reconnects every 2 seconds, and
sends each open stream's request again on each new socket. A stream value
redraws through the context `init` received, which outlives every event
handler's.

## Install

The mod does not place itself (`mod.json`: `"place": "none"`). Link the
folder into herdr-app's mods folder and name it in a layout block:

```json
{ "id": "factory", "type": "block", "content": { "mod": "factory" } }
```
