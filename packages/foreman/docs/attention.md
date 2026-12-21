# Attention: the sources and the merged list

Status: the interface and the merge are built (`src/attention.ts`). No source
is wired to them yet.

## Why

What needs the operator comes from several places: the tracker's blocked tasks,
the gates, the questions, the proposals, and the terminals. Each place reads its
own state. The operator needs one list in one order. An adapter per place
streams its whole current list, and a pure merge puts the latest list of every
place into that order.

Trackers (`src/tracker.ts`) and code hosts (`src/github.ts`) are the adapters'
neighbours: a source reads the same world they do, and never writes to it.

## The item

An `AttentionItem` has these fields:

| Field       | Type                                                | Meaning                                                            |
| ----------- | --------------------------------------------------- | ------------------------------------------------------------------ |
| `key`       | string                                              | Identifies the item across readings. Unique within its source.     |
| `kind`      | `blocked`, `error`, `gate`, `question`, `proposals` | What the operator is asked to do.                                  |
| `reason`    | string                                              | One line for the operator.                                         |
| `since`     | number                                              | When the item began, ms since the epoch.                           |
| `project?`  | string                                              | The project the item belongs to, when it belongs to one.           |
| `task?`     | string                                              | The task the item concerns, whatever `open` points at.             |
| `terminal?` | string                                              | The terminal the item concerns, whatever `open` points at.         |
| `open`      | `terminal`, `task` or `url` target                  | Where the operator goes to act. Each carries only its own address. |
| `priority`  | `1`, `2` or `3`                                     | Questions only. 1 is the most urgent, as in the tasks store.       |

`open` is where the operator goes, a tagged union because a `url` target has an
`href` to hold. `task` and `terminal` say what the item is about, and may differ
from `open`: a blocked terminal that works on a task opens the terminal and
still carries the task's id.

`merge` returns each item with the `source` that gave it, so two sources that
use the same `key` stay distinct.

A `proposals` item is one row per project for all of its proposed tasks. Its
`reason` holds the count, such as `3 proposals`; the item has no count field,
because no rule orders or acts on the number.

## The order

`merge` sorts by these rules, in turn:

1. Group. `blocked` and `error` share group 0. Then `gate` (1), `question` (2),
   and `proposals` (3) last.
2. Within a question's group, lower `priority` first.
3. Then older `since` first. This ranks blocked and error oldest first, and gates
   oldest first.
4. Then `source`, then `key`, so the same readings always give the same list.

## Sources and failure

A source is `{ name, items }`, where `items` is a stream of its whole current
list. Each element replaces the source's previous list. A source fails with an
`AttentionFailure`, which holds one line of text (`message`; any `Error` fits).
The failure ends the stream and becomes one failed reading (`readingsOf`).

`merge` takes the latest reading of each source:

- A list contributes its items.
- A failed reading contributes no items, and adds one `problem` with the
  source's name and message.

The other sources are unaffected. The caller keeps the latest reading per
source and passes them all to `merge` each time one changes. `merge` orders
items by the rules above and returns problems in the order of the readings.

## Not in this design

- The terminal source. `packages/foreman-plugins/plugins/agent-attention` already
  reads hc terminals into `blocked` and `done` rows. It keeps its own shape until
  it is adapted to this item.
- The `attention` view (`rowsForView` in `src/view.ts`), shown as Needs you in
  the web UI (`docs/web-ui.md`). It orders the dispatcher's own exceptional
  rows by its own rule. Those rows become the gate source; the view keeps its
  shape until then.
- Wiring a source to a running stream. The merge is a function of latest
  readings; the caller that runs the streams decides how often to merge.
