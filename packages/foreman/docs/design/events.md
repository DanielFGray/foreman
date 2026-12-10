# The fleet event stream

The `Events` stream of the UI contract (`src/ui-contract.ts`) tells a client
what happened in the fleet, with a time on each event. `Factory.alerts` is
current state only and carries no time, so a feed of what happened could not
be built from it.

## The event

| Field     | Meaning                                                                  |
| --------- | ------------------------------------------------------------------------ |
| `id`      | Names the record the event comes from. The same record has the same id.  |
| `at`      | ISO instant the record was written.                                      |
| `kind`    | One of `dispatched`, `returned`, `landed`, `parked`, `decided`, `wall`.  |
| `subject` | `task`, `project`, and `terminal`: the hc terminal of the task's live agent, or null. |
| `text`    | One line.                                                                |

## Source

The events come from records the dispatcher already writes. No second log
exists, and the task's free-text log is not parsed.

| Kind         | Record                                                                    |
| ------------ | ------------------------------------------------------------------------- |
| `dispatched` | A run with a rung and a start time: its start.                            |
| `wall`       | A run that closed with the ending `walled`.                               |
| `decided`    | A review run that closed on an exit: a reviewer's or the operator's verdict. |
| `landed`     | An author run that closed on an exit and that foreman landed (its outcome is `committed` or `answered`). |
| `returned`   | Any other author run that closed on an exit.                              |
| `parked`     | A park: a task handed to the operator, with its reason.                   |

`fleetEventsOf` (`src/fleet-events.ts`) is the whole mapping. It is a pure
function of the records.

Known limits:

- A run that ended with no exit and no wall (`stopped`, `vanished`, `released`,
  `canceled`) gives its `dispatched` event only.
- Landing writes no time of its own, so `landed` carries the run's close time.
- A park is deleted when the operator acts, so a resolved park leaves no event.
  A park written again replaces the earlier one and gives a new event.

## Replay window

When a client connects it gets the newest **50** events (`EVENT_REPLAY`),
oldest first. A feed shows a screenful, and 50 is enough to see what ran since
the operator last looked without sending the history. A run holds at most two
events, so the store reads every open run and the 50 runs that closed last;
that holds the newest 50 events of the runs. Parks are read the same way.

## Live events

The stream follows the readings, as `Factory` and `Hud` do: after each
reading it reads the records again and sends the events this client has not
been sent. The server keeps one set of sent ids per client; nothing persists
across connections, because the records are the history. Events are sent oldest
first within a reading. An event that falls outside the newest 50 before it is
sent is not sent.
