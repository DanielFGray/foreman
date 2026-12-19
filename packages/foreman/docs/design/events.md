# The fleet event stream

The `Events` stream of the UI contract (`src/ui-contract.ts`) tells a client
what happened in the fleet, each event with its time. `Factory.alerts` is
current state with no time, so a feed of what happened cannot be built from
it.

## The event

| Field     | Meaning                                                                                          |
| --------- | ------------------------------------------------------------------------------------------------ |
| `id`      | The event's place in the log. A later event has a higher id.                                     |
| `at`      | ISO instant the event was written.                                                               |
| `kind`    | One of `dispatched`, `decided`, `returned`, `landed`, `parked`, `wall`.                          |
| `subject` | `task`, `project`, and `terminal`: the hc terminal of the task's live agent, or null.            |
| `text`    | One line: what happened, naming neither the task nor the kind (`subject` and `kind` carry them). |

## Source: a log written with the step

The events are rows of the `fleet_events` table, in foreman's own records
beside the runs. A row is written once and never changed.

The runs and parks tables cannot be the source, because their rows change
after the fact. Landing sets the author run's outcome and writes no time, so
a landing read from the runs carries the time the author's run closed, and a
client connected before the landing and one connected after see different
kinds. The operator's answer deletes the park, so a park answered between two
readings leaves nothing to send.

Each pipeline step decides its events with its row: `feedOf` in
`src/run-step.ts` reads the `RunEvent` and the row `stepOf` made, and the row
carries the result as `feed`. `Records.write` appends the lines in the row's
transaction, before the row's tracker move, so for a tasks project an event
exists exactly when the writes it reports do. A GitHub or Linear move shares no
transaction with the records: when it fails after the records commit, the next
tick writes the step again, and its event with it.
`Records.park`, the one park outside the joint table (a park block, or a block
with no rung left), appends its `parked` event the same way, and
`Records.abandon` appends `returned` for an author whose agent never started,
whose task goes back to the queue. Its `dispatched` event stays: foreman did
dispatch it. A reviewer that never started leaves the task at review, so its
abandon writes nothing, and the next dispatch follows. Each event names
the task's project as the caller holds it, so a GitHub or Linear task, which
has no row in the local `items` table, has its events too.

| Kind         | Written by                                                                                                                                                                                                                                                                                                                       |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `dispatched` | An agent starts: `AuthorStarted`, `AuthorReplaced`, `ReviewStarted`.                                                                                                                                                                                                                                                             |
| `decided`    | An exit is named: by an author or a reviewer (`ExitNamed`), by a check (`Checked`), by the operator (`SentBack`).                                                                                                                                                                                                                |
| `returned`   | The task is sent back for more work: a reviewer's return (`ReviewReturned`), an author's exit into the queue (`Requeued`), a stop or stall the rung retries, a failed check, the operator's send-back, a conflict, a withdrawn pull request, a broken verification, the close of the task a blocked run waited on (`Unblocked`). |
| `landed`     | The task's work is in its target (`Landed`).                                                                                                                                                                                                                                                                                     |
| `wall`       | An agent stopped on its account's usage wall (`Walled`).                                                                                                                                                                                                                                                                         |
| `parked`     | The task is handed to the operator, or waits on a blocker an agent named (`HandedOff` of a blocked ending). It replaces `returned` when one row does both.                                                                                                                                                                       |

An agent's exit that sends the task back is two events: `decided` when the
exit is named, and `returned` when the step after it closes the run. A check's
and the operator's exits have no step after them, so their own row writes
both.

Not in the feed:

- The other writes outside the joint table: the operator's moves (release,
  kill, unassign, descend, unpark, adopt, diagnose), the tidy passes, settle's
  close of a task completed or canceled by hand. The
  kinds above name what the fleet does to a task; these are the operator's
  own acts, or turns inside one run.
- A climb by hand and an exit's handoff (`Climbed`, `HandedOff`) write runs
  and charges and are no event of their own: the exit was the decision. The
  handoff of a blocked ending parks the task, so it writes `parked`.
- Anything before the table existed. It starts empty; nothing is backfilled.

## Replay window

When a client connects it gets the newest **50** events (`EVENT_REPLAY`),
oldest first. A feed shows a screenful, and 50 covers what ran since the
operator last looked without sending the history.

## Live events

The stream follows the readings, as `Factory` and `Hud` do. The handler keeps
the id of the last event it sent this client. At each reading it sends every
event written after that id, with no limit, in id order. Ids order the events,
not times: the store's clock has whole seconds, so events in one second share a
time. A one-shot command in another process writes the same table, and the
reading its write causes sends it.

`terminal` is resolved when the event is sent, from that reading's placements:
it is where the task's agent is now, so a click flies there. An event sent for
a task with no live agent has none.

The log grows by a few rows per task step, as the runs table does; nothing
trims it.
