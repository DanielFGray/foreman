# Front ends: the pane, one-shot commands and the views

## Front ends

The operator's screen has two front ends:

- **herdr-app (`packages/foreman-herdr`)**: the factory floor mod
  (`packages/foreman-herdr/factory/`, `docs/factory.md`) is a client of the UI
  contract over the UI server's WebSocket; the Foreman pane
  (`packages/foreman-herdr/foreman/`), described below, reads `state.json` and
  runs `foreman` commands.
- **Factory web app (`packages/foreman-ui`)**: served by `foreman serve` for a
  browser (`docs/web-ui.md`). Its default view is the status page (dashboard);
  `#floor` draws one project's floor from `projectFloor` beside the plugin HUD
  served by `packages/foreman-plugins`.

Both front ends share the plugin design (`packages/foreman/docs/design/plugins.md`,
where a new floor feature is a plugin rather than core renderer code) and the
panel layout rules (`packages/foreman/docs/design/panels.md`). Today only the
Factory web app's `#floor` view connects to the plugin host.
`foreman plugins --skill` prints `src/plugins-skill.md`, the plugin-authoring
skill; `foreman plugins status` asks the plugin host's socket.

`foreman serve` writes every reading to `state.json` (`src/published.ts`).
Each placement carries its stage, the stage that handed it on, and the step
the dispatcher's plan took or withheld for it this tick (`docs/factory.md`,
"Stalls"), and the reading lists
the live agents that hold fleet slots, so every front end draws stalls from
one reading. A change to that shape bumps `PUBLISHED_VERSION` and the pane's
`VERSION`; serve reads back a file of another version as the empty reading.
The herdr-app Foreman pane (`packages/foreman-herdr/foreman/main.js`) shows the project of the shown space. It
reads `state.json`, and reads the queue and a task's record through
`foreman queue` and `foreman show` (`src/store-commands.ts`). Its Pipeline view
draws the `drawing` that `foreman pipeline show --json` prints, laid out by
`src/pipeline-layout.ts`, because a mod cannot load foreman's modules. Its
`--flow` is `down` in a pane taller than it is wide, else `across`. It edits a
project's draft through `foreman pipeline edit`, `save` and `discard`, and the
block kinds, steps, roles and landings it offers are the `choices` in that JSON.
An exit wired into a block that reaches it back is a back wire, laid out on a
return lane past every block and drawn dashed. While the operator edits an agent
block, the pane edits its instructions through `foreman pipeline instructions`
and shows the prompt the block sends a pretend task from `foreman pipeline
prompt`, which renders through `Prompts.agent` as `foreman prompt` does.
`foreman pipeline trace <project> --json` walks a pretend task through the
draft with the events a front end chose, from scratch on each call
(`src/pipeline-trace.ts`). It folds the dispatcher's own rows over a task held
in memory, and after each event prints the placement, the route so far and the
events the block offers next, so a front end shows what the dispatcher would do
without a copy of its rules. The pane's simulate controls
(`packages/foreman-herdr/foreman/simulate.js`) call it after each choice and after each
change to the draft. `foreman pipeline simulate <project> --json` plays the
project's ready and claimed tasks through its draft and through the pipeline it
runs, on one seed, so the pane can compare the two and animate the draft
(`src/pipeline-simulate.ts`). After each event it plans with the dispatcher's
own `candidatesFrom` and `planFrom` and folds the trace's events; only each
run's outcome and minutes, and each check's result, are drawn, from the runs
table's rates per rung, blended toward the role's pool (`src/run-rates.ts`).
Landings and checks wait for the next tick, as in the fleet: the simulation
spaces ticks by the poll interval (the fleet ticks sooner when the task store or
hc changes). Each frame holds only the tasks that moved, so the
board at a frame is the fold of the frames up to it. Its `assumes` names every
fact it does not read from the world. The pane's fleet controls
(`packages/foreman-herdr/foreman/fleet.js`) call it on demand and after each change to
the draft, and draw the frames on the board up to a time the operator picks. Both act through
`foreman <action> <id>` and `foreman policy`. Neither runs `tasks`. `state.json`
is a view, not a memory: nothing in foreman decides from it. Serve reads it
back once at start, only to show the last reading in the UI until its first
tick ends.

`src/view.ts` is a total function from a reading (`FleetState`) to rows and the
actions each row takes, with no renderer, which is why its test is plain
assertions. `src/actions.ts` holds one `perform<Action>` function per action,
which turns that action on a row into a dispatcher command, and
`src/commands.ts` exposes each action as an exported verb and a subcommand. A
new action is an entry in `ACTIONS_LIST` (`src/view-names.ts`, with
`KEY_ONLY_ACTIONS` when it takes only the key), the column tables in
`src/view.ts`, a `perform<Action>` function in `src/actions.ts`, an exported
verb in `src/commands.ts`, a line in `ACTION_HELP`, and a case in the UI
server's `runRowAction` (`src/ui-server.ts`), with a `RowAction` member in the
contract when it takes more than the key.

A one-shot command runs `Dispatcher.read` — a tick's observation, acting on
nothing — then finds the row its id keys. It does not talk to the dispatcher:
the world and the operator's two files are the only channels, so what it changes
the dispatcher reads on its next tick. `foreman status` is the exception while
serve runs: it prints serve's published reading, so it carries the dispatcher's
state. A task-store write starts that tick within the debounce; a change to git
alone waits for the safety poll. **Settle, land and tick have no command.**
Landings and checks are serialised by the dispatcher's one fiber over one
proving ground per project, checks after the landings; a second process landing
races it.

Agents read, log and file tasks with `foreman show <id>`, `foreman log <id> -`,
`foreman list -p <project>` and `foreman add`, which route through
`ProjectTracker`. A worker files but
never dispatches: starting agents is the operator's, so `foreman dispatch` and
`foreman add --dispatch` refuse a caller whose hc terminal, or a terminal it
was started from, is not the operator (`Fleet.callerRole`), and `add` refuses before it files. `foreman policy`,
`schedule` and `project` writes refuse every caller but the operator; `foreman
queue add|rm|move` also admits the checkup (`docs/design/policy-scopes.md`, "Writes").

`foreman --skill` prints `src/skill.md`, read at runtime like the prompts, so
the usage an agent reads ships with the binary it describes.

## The views

The views are queue, working, review, landed, quota and attention (`VIEWS`).

The quota view is the accounting behind the fleet: every account the ladder
draws on, spent or healthy or unreadable, each window with its own percent and
reset. The label names the state when the state is news — `out of quota`,
`unreadable` — and is otherwise just the account, because an account with room
is the ordinary case. The spent ones also sit in attention as the last row: a
fleet that has stopped dispatching must say so without being searched for, and
the row there is the same one, carrying the rungs it stops — the answer to
"what do I move off this account". A quota row takes no action, because the
fix is moving a task onto another account's rung, and that action lives on the
task in the queue.

The web queue section and the herdr Tasks detail strip offer the same work-queue
writes, `queue it`, `unqueue`, `up` and `down`, as `QueueAdd`, `QueueRemove` and
`QueueMove` (web) and `foreman queue add|rm|move` (herdr). A row's `queued` is its
one-based place in the work queue, null for any other row.

`foreman queue` lists the operator's work queue apart from the task list: the
work queue in the operator's order (task and epic entries), then the task list
of every ready task in score order, with a mark on tasks the work queue covers.
Each epic with a queued task leads as a row just before the first of its tasks
(`queueRows`), not as a view of its own, because an epic is read to decide what
the queue under it should do next. An epic row takes no action: it has no
branch and no worker. The queue commands are `foreman queue add|rm|move <id>`;
the work queue is the only grant of new work, and fallback is the policy's
`fallback` slot count.

Attention leads with one fleet idle row after the grace period. The row gives
the reason and, when known and relevant, the first account recovery time.
See [An idle fleet](tick.md#an-idle-fleet) for the conditions and notices.

The other exceptional states appear in urgency order: decisions
(vanished workers, failed dispatches, lost exits and returned landings), yours, stale reviews
(a branch the trunk overtook under review: the row lasts one tick, until settle returns the task to its author),
unreviewed branches, orphaned workers, held projects, and last the spent
accounts. Protected landings wait in attention with the other parks. Each row
keeps its source kind, so
combining their display does not combine their actions.

Every reading carries `observedAt`, when the dispatcher last read the world. A
running tick publishes its reading and _then_ works, so its age tells a reader what the
fleet is doing: seconds mean a fleet whose world is changing, up to the poll interval (60 s by
default) a quiet one; minutes beyond that mean a tick is inside something long, usually a landing running a test suite. Without
it a working fleet and a wedged one look identical. The same reading carries
`availableMemory` and `power` (what each terminal, task and project line holds
in PSS, leftover processes in checkouts, memory pressure and recent OOM kills),
from Linux `/proc`. The figures are hints, never a dispatch gate; `slots` still
meters concurrency.

Each source kind allows only the actions that make sense there, and `rowFor`
finds no row for an action the row cannot take, so `runAction` refuses it.
A task has no step mode. The policy's queue fallback count is written with
`foreman policy fallback <n>`. Decisions are named from the task's
status, except the kinds whose cause names them (a failed dispatch, a lost exit,
a returned landing): only the status — neither claimed nor under review — marks a
worker as residue.

The two corrections follow the records, not the views. `descend` forgives the
charges at the highest charged level, because a charge is only ever as good as
the evidence that wrote it and a bug, an OOM or a killed run all write one
nothing earned; one level per call, so the floor drops one level, and with
nothing charged there is nothing to take back. A forgiven charge
stays in the table, marked, so the history keeps it. `unassign` ends
an open review run no reviewer is behind, as `released`, which charges no rung —
the world records whether a reviewer was dispatched, not whether it is still
alive, so only the operator can say the run is stale. Both write exactly what foreman itself would have written.

`intervene` acts rather than silently editing a rung. Continue stops the live role,
preserves its worktree and uncommitted edits, and dispatches the rung the
operator names. Diagnose and Review are offered only where git or a surviving
worktree proves an attempt left work. Committed Review uses the review agent and its exits
pipeline; uncommitted Review and Diagnose run a chosen diagnostic agent, which
may fix trivia and logs findings before foreman resumes the original rung.
An intervention on a parked task takes back the park once its agent starts:
it is the operator's answer, and a task still parked reads as the operator's,
so the run's exit would never be acted on and its agent would keep a slot.
An intervention that adds an agent needs a free fleet slot. Replacing a task's
live agent needs no free slot, even above capacity: the intervention stops the
task's live panes before starting their replacement.
`diagnosing:*` is the durable marker that makes this survive a restart; no
in-process intervention state exists.

An ordinary park takes no answer action. A task waits there because a question about it is
unanswered, and one action to requeue it would hand the next agent that same
question — the failure the column exists to prevent. A task there for the
durable reason leaves when the operator writes the decision into it and runs
`descend`, which removes the park; one there because evidence exhausted the ladder leaves
when a rung is added or a failure is taken back. The two corrections do reach it,
since a task parked at the operator is exactly the sort of rung that can turn out
not to have been earned.

A [protected landing](landing.md#protected-paths) shows the protected patch in
attention and takes `approve` or `return`. Both actions submit the identifier
from the displayed row so a stale screen cannot answer a later park.
