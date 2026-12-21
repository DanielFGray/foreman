# Pipelines: foreman runs a wired graph of blocks

A **pipeline** is the flow each project runs. It is a graph of **blocks**
(nodes) joined by **wires**. The dispatcher places each task in the graph and
runs the block where the task stands. A project with no pipeline runs the
**empty pipeline** (`EMPTY_PIPELINE`): no block, so it takes no task, and it is
valid. The operator builds each project's pipeline from blocks, in the page or
with `foreman pipeline edit`, or copies an example blueprint
(`examples/blueprints/`) into the pipelines file and edits it. Foreman knows no
pipeline and applies none by default.

The executors do the work inside a block: dispatching an agent into the task's
worktree, reading how its run ended, landing, usage walls, trials and teardown.
The pipeline decides which block a task takes next.

## Where things live

| Question                                 | Answered by                                                                   |
| ---------------------------------------- | ----------------------------------------------------------------------------- |
| What does this project's flow look like? | its entry in `pipelines.json` beside the policy file, else the empty pipeline |
| Where is this task in it?                | derived every tick by `place` from the task's facts                           |
| Which block did it last leave?           | a fact: the exit its last named run named, and the commit it was named on     |
| May this step run for this task?         | yes: steps run automatically, subject to the landing contracts                |

The pipeline is operator intention. It lives in its own file, `pipelines.json`
(`$FOREMAN_PIPELINES` overrides), in the policy file's directory. The dispatcher
watches that directory, because writes replace a file by rename, so one watch
sees a change to either file. Both files are written through `rewrite` in
`src/shared-file.ts`.

A task's position is not stored. `place` replays the graph from the source with
the task's **facts** each tick: status, priority, epic, size, the rungs that
failed it, its attempts, and the exits it named. The ladder works the same way:
it reads `failed-by` evidence and stores no next rung. A run's `node` and its
exit record a fact, the exit that the agent at that block named. If the operator
deletes the block or the exit, the run places nothing and the task starts at its
source again.

## Exits

An agent or a check ends its run by naming an **exit**. Each exit is a wire to
the block that comes next, or to `queue`. An agent names its exit with
`foreman exit <task> <name>`. foreman names a check's `passed` or `failed`. A
run that stops with no exit has a **process ending**: `stopped`, `vanished`,
`walled`, `released` or `canceled`.

An exit to `queue` is a **return**. It releases the task to the queue and keeps
the evidence the task earned (`failed-by`, `attempt`). The task then re-enters
at a source, and routers send it on by that evidence.

The doctrine is that a task records what failed it, never what runs next. The
exit is evidence of what the agent said. Its wire is read from the drawing as
it is now, so an edit to the wire moves the task.

An exit may wire back to an earlier block, so the graph may hold a cycle.
Validation refuses a cycle that cannot end. In the worktree example, a returned
review follows a cycle through the `climb` gate to the next author, and keeps
the claim and the workspace. See "The worktree example, drawn with exits" in
`agent-exits.md`. A saved pipeline keeps its drawn returns to the queue.

## Blocks

| Kind      | Props                                                                                                                                                                 | Forward            | Runs                                                                                                                                                                                                                                                                                                                   |
| --------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| source    | `filter`                                                                                                                                                              | `next`             | Ready tasks in queue order that match the filter. A task enters the first source that matches.                                                                                                                                                                                                                         |
| router    | `routes: [{when, to}]`, `else`                                                                                                                                        | per route          | Instant. The first route whose filter matches. A command block may also choose a route when the choice needs a process.                                                                                                                                                                                                |
| gate      | `step`                                                                                                                                                                | `next`             | A structural marker before a work block. Gates name the pipeline's steps. No policy mode is needed.                                                                                                                                                                                                                    |
| branch    | —                                                                                                                                                                     | `next`             | Instant. Makes `foreman/<id>` from the trunk tip when the first agent is dispatched. git records it as passed.                                                                                                                                                                                                         |
| worktree  | —                                                                                                                                                                     | `next`             | Instant. Puts the task's branch in a directory of its own. Without one, agents work in the operator's checkout. See `docs/workspace-blocks.md`.                                                                                                                                                                        |
| agent     | `role`, `model`, `slots?`, `stopped?`, `session?` (designed)                                                                                                          | `exits`            | A work block. Dispatches an agent and waits for it to name an exit or stop.                                                                                                                                                                                                                                            |
| command   | `of` (a command kind), `set` (its parameters), `exits: [{id, name, to, fails?, empty?}]`                                                                              | `exits` by id      | A work block. Runs a command's command (`docs/command-blocks.md`). The built-in `check` command runs the task's branch tip in the project's proving ground. Takes no fleet slot.                                                                                                                                       |
| fan       | `lanes` (agent or command block ids), `join?`, `write?`                                                                                                               | each lane          | Designed, not built. A work block. Starts every lane on the task's tip at once; each lane names its own exit. With a join, all must pass; without one, each lane acts alone and the rest finish as reports. `write: true` gives each lane a worktree of its own and needs a join (`docs/design/intake.md`, "Fan-out"). |
| join      | `exits`: `passed`, `returned`; `take?`: `merge` or `first`                                                                                                            | `exits` by id      | Designed, not built. Instant. Waits until every lane of its fan named an exit; `passed` when each was a `pass` exit. For writing lanes, `take` says which lane branches reach the task's branch.                                                                                                                       |
| land      | `how?`: `merge` (default), `fast-forward` or `pull-request`; `onto?`: the branch it lands on, absent for the branch the checkout has out; `exits?`: none, or `landed` | (ends), or `exits` | A work block. Lands the approved commit on `onto`. With no exits this completes the task. With its `landed` exit the route goes on past it (see "After a land").                                                                                                                                                       |
| done      | —                                                                                                                                                                     | (ends)             | A work block. Completes a task that has no branch: its commits are already on the operator's branch.                                                                                                                                                                                                                   |
| park      | —                                                                                                                                                                     | (ends)             | Parks the task for the operator (a row in `parks`).                                                                                                                                                                                                                                                                    |
| composite | `of`, `prefix`, `set`, `exits: [{id, to}]`                                                                                                                            | `exits` by id      | An instance of a saved composite definition. Expansion replaces it with the definition's blocks before every reader runs, validates, places or traces (`docs/composite-blocks.md`).                                                                                                                                    |

A **work block** runs something and takes time: agent, command, land, done,
and the designed fan. Sources, routers, gates, branches, worktrees and the
designed join decide at once. A composite is not a work block: readers see
only its expansion.

### How each work block ends a run

| Block              | Advances when                                                                                                        | Returns when                                                                                                                      |
| ------------------ | -------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| author agent       | the author names `done` or its claim (`already-done`). The task stays `in_progress`, and placement follows the exit. | it stops with no exit, or hands back an empty branch (`stopped: retry`: an attempt, and `failed-by` once the rung is spent)       |
| review agent       | the reviewer names `approved` and the branch tip is still the commit it named                                        | the reviewer names `returned` (`fails: author`: `failed-by` the author's rung)                                                    |
| land               | the merge lands: the task is done, or with a `landed` exit it stays claimed and placement walks on from that exit    | a conflict (no evidence) or broken verification (`climb`)                                                                         |
| done               | the approval holds for the task's tip (the checkout's HEAD, or the commit the task landed as), and the task is done  | —                                                                                                                                 |
| command of `check` | `passed`: `command` exits 0 on the task's tip, or fails at the commit its work started from as well                  | `failed`: `command` fails twice on the tip and passes where the work started (`fails: author`, with the output in the task's log) |
| other command      | the exit its command names: a status, or the first line of stdout (`docs/command-blocks.md`, section 2)              | the same rule, wired by the operator                                                                                              |

This table is the example blueprints' wiring. An operator may wire any exit to any block
or to `queue`. An exit with `fails: author` charges the rung of the task's last
author run. An exit with `fails: self` charges the author block's own rung.

A stop with no exit follows the agent block's `stopped`. `retry` (the default)
keeps the task at the block, so a reviewer that stops while another reviewer
is left tries again on that one. `park` parks the task. An author that stops
while its branch conflicts with its target parks whatever `stopped` says, and
`foreman exit` refuses it an exit that hands the branch on until it merges
(`docs/design/review-gate.md`). A usage wall, an agent
waiting on a person's answer and a dirty checkout are not endings: the task stays at the block. When
every rung has failed, or no reviewer is left, the task parks.

Any agent but a correction round may instead name a blocked ending,
`blocked-<reason>`, which no drawing declares: the task parks with the reason
and the agent's notes, and nothing is charged or counted (`docs/agent-exits.md`,
"Blocked").

The run that named the exit is the record: its `node`, its exit and the commit
it was named on.

### A review passes one commit

`foreman exit` records the commit the exit was named on. That is the task's tip
on its route: the branch tip, or the checkout's HEAD on a direct route. It
writes the exit and that commit to the run and moves the status the exit
implies in one transaction. The exit may carry notes, which the run stores and
`foreman show` prints. A second exit in the same run replaces the first, notes
included. The exit
holds only while the tip is still that commit. A correction round needs no
special case: the reviewer names its exit after the round, on the new tip. A
commit after the review opened (the author's, a repair's, or the operator's by
hand) places the task at the review block again. Nothing clears a label to make
that happen.

Land checks the tip once more, then merges the recorded commit by its id, never
the branch name. A pull-request land merges with `--match-head-commit`, and the
task completes when foreman reads the pull request merged. So what lands is exactly what the reviewer read. If the tip has
moved, the task goes back to the review block. Landing the older commit would
close the task and strand the newer one.

`Held` keeps an `approved` exit. The tip has not moved, so the exit still holds.

### After a land

A land that declares its `landed` exit does not end the route. When the work
lands, foreman writes a **land run** (work `land`) in the same transaction as
the landed event: the land's block, the exit `landed`, the commit the target
now stands at (the merge commit, or the approved commit after a fast-forward
or a pull-request merge) and its base, the target's tip before the landing. The
task stays `in_progress`, its workspace is taken down, and placement walks on
from the exit like any other.

From then on the land run is the task's tip and base. A check after the land
runs on the landed commit, judged against the target before the landing. A
done after the land completes the task while the approval holds for that tip,
which never moves, so other work landing on the target does not void it. A
park after the land parks the task. The land run also counts as committed
work, so the task needs no branch: a pull-request landing drops the branch at
once.

A route after a land reaches only command blocks, dones and parks. It reaches
no agent, land, branch or worktree, and it does not return to the queue: the
work is already in the target, and nothing can take it back out. A land with no
exits ends the route and completes the task, as before. So does a landing that
moved no target, a confirmed claim or a research report: nothing came in for
the blocks after the land to check (`docs/design/landing.md`).

### A command of `check` passes one commit

A command block of the `check` command runs its command where landing runs verify: in the project's proving
ground, checked out at the task's tip: the branch tip, or after a land the commit
the task landed as. It judges exactly that commit and writes
to no tree that a person or an agent uses. A failure is retried once, as a
flake. Then the command runs where the branch was cut from its trunk. A command
red there too says nothing about the branch, so the check passes with a note in
the task's log. A ground that is not ready, or a tip that moved while the command
ran, records nothing. A later tick checks again.

The command runs inside the tick, as verify does. A slow command delays
everything else that tick does, once per commit at each check.

The check records a run with the commit it ran on and the exit `passed` or
`failed`. The run names no model, and the views about models leave it out. Like
a review's exit, the check holds only while the branch tip is still that commit.
A later commit places the task at the check again.

A command block has no policy step and no gate of its own: drawing it is the
permission (`docs/command-blocks.md`, section 1).

### Models

`model` is, for an author, `ladder` or a rung name that may author (pinned).
`ladder` takes the lowest level above every level with a rung the task failed,
and inside that level the author-on rung whose run started least recently.
A pinned author block with a `failed-by` for its rung has no rung left, so the
task parks.

For a reviewer, `model` is `reviewers` or one reviewer's name. `reviewers` takes
the reviewer whose last review started longest ago. It skips a reviewer on a
spent account, and it prefers a model other than the author's. A reviewer that
stopped this lap with no verdict is passed over. With none left, the task parks.

The drawing check refuses a name that is no reviewer. It also refuses `ladder`
on a reviewer block and `reviewers` on an author block. A router in front of a
block sends a task elsewhere. `slots` caps how many of the block's tasks run at
once, inside the fleet's `slots`.

### Filters

A filter is a list of terms. All must match. A `-` in front negates a term.
Filters read facts. They never read label strings, except `label:<name>`, which
reads a label a person set.

- `label:<name>`: a person set the label (for example `research`).
- `epic:<id>`: the task's parent epic.
- `failed`: any rung failed it. `failed:<rung>`: that rung did.
- `exit:<name>`: the task's last exit was `<name>`.
- `size`, `priority`, `attempts` or `exits:<name>` compared with `<=`, `>=` or
  `=` to a whole number. `size` is 1 when unset. `exits:<name>` counts the times
  the task named that exit since it last left a source. A return counts as
  leaving.
- `exit:<block>/<name>` and `exits:<block>/<name>` read only the exits named at
  `<block>`, so two instances of one composite are told apart
  (`composite-blocks.md`).

## Loose ends

The operator builds a pipeline from blocks: place a block, then wire it. So a
drawing may hold **loose ends**: outputs wired to nothing. An output is a
block's `next`, a router's `else` or one of its routes, or an exit. Each
target is optional in the drawing, in the pipelines file and in a draft alike.

A block with at least one loose end is **idle**. An idle block takes no task in,
and the rest of the pipeline runs:

- The walk stops before an idle block. The task is `Idle` there, with the
  block and its loose outputs. It takes no step: an open task is not claimed
  and gets no branch or worktree, and a claimed task keeps its claim and its
  workspace: neither the stall stop nor the stale release takes it. The
  reading says which output to wire.
- An agent already running at a block that goes idle keeps running. When it
  names an exit, the next tick places the task by that exit as usual; a loose
  exit leaves the task `Idle` at the block that named it.
- A router idles when any of its outputs is loose, not only the route a task
  would take, so a router's state does not depend on the task.
- A composite instance idles when one of its exits is loose. Inside a
  definition, a loose end idles the block that holds it, in every instance.
- A source with a loose `next` takes no task. A pipeline with no source, the
  empty pipeline among them, is valid and takes no task.

A loose end is never a problem: it does not stop the pipeline or its save.
Wiring the output wakes the block on the next tick. Idleness is derived from
the drawing on every tick (`looseEnds` in `src/pipeline.ts`), never stored.

So a pipeline is built from nothing one valid drawing at a time. `Place` puts
a block of any kind by its id, with every output loose; `Rejoin` wires an
output; `AddSource` adds a source, loose when the drawing has no block to join.
`Remove` takes a block out and wires each wire into it to where the block led,
or leaves it loose. An edit that names a block, a way out or a definition the
drawing lacks is refused (`src/pipeline-edit.ts`).

## Placement

`place(pipeline, task)` is a pure function:

1. Start at the first source whose filter matches the task. No match: the task
   is not in this pipeline.
2. A task with an open agent run is **at** that run's block: `ended` when the
   run named an exit, else `running`. Settle closes an ended run once the
   agent's pane is idle. The next tick places the task where the exit leads.
3. Otherwise take the task's last named exit, find its id on its block in the
   drawing as it is now, and walk from its wire. An open task, a return or no
   exit at all: walk from the source. A missing block or exit is `ExitGone`, a
   decision for the operator.
4. Walk forward. At an idle block, stop: the task is `Idle` before it (see
   "Loose ends"). At a router, follow the first matching route. At a gate,
   remember the gate. Stop at the first work block. The task is **at** that
   block, `waiting`. The remembered gates decide when it may start. The walk has
   a step bound, so a cycle of routers cannot hang it.
5. **An exit holds for the commit it was named on.** When the walk reaches a
   land or a done, or the exit was named at a command block, and the tip is not that
   commit, the exit is void. The task is placed by the exit before it. So a
   commit after `approved` places the task at the review again. A task that
   landed on a route that goes on has the commit it landed as for its tip (its
   land run), so an exit named after the land holds.
   A land or a command block is always `waiting`. Each runs inside one tick and leaves
   no open run.
6. A park ends the walk with the task parked.

## The tick

The passes keep their order and their reasons. Only a running fleet acts, and
settle comes before fill.

1. **Read.** The pipeline comes with the policy.
2. **Settle.** For each owned task, classify the run's end (`phaseOf`, the merge
   result). An advance closes the run. A return does the release bookkeeping and
   releases the task. The landings and command runs the last plan holds run here, one
   at a time, landings first: they share the project's proving ground.
3. **Plan.** Place every queued and owned task. A task `waiting` at a work block
   is a candidate. Candidates are taken nearest to the end first (fewest work
   blocks left), then the work queue in the operator's order, then fallback
   from the top of the task list. So reviews come before new work, in any
   graph.
4. **Fill**, **tidy**, **reclaim** and **recover** run after the plan.

## Runs

The `runs` table records each agent run, each check and each land run. Each row is one run. A
run opens when foreman dispatches its agent and closes when settle sees it end.
Facts about what a run did come from its row. No label records them.

- `node`: the pipeline block the run ran at.
- `commit`: for an agent run, the commit its exit was named on, or the branch tip
  when it closed. For a check, the tip it ran on. For a land run, the commit the
  target stands at after the landing.
- `base`: for a land run, the target's tip before the landing.
- `ending`: how the run stopped. An agent's exit name, or a process ending. For a
  check, `passed` or `failed`. For a land run, `landed`.
- `outcome`: what became of the run's work: `committed`, `dropped`,
  `handed-off` or `answered`. Settle maps the ending to an outcome when the run
  closes. Landing sets the lap's author run to `committed`, or to `answered` for
  research.
- `rounds`: the correction rounds the run received. A statistic for the model
  views; the round limit counts the lap's correction runs.
- `work`: `build`, `research`, `review`, `check`, `land`, or `correction`. A
  correction run records the author's response to a reviewer. Its exit leaves
  the task at the review block. Model statistics count this work on the
  build or research run that started the lap. Designed, not built (`docs/design/intake.md`): `intake`,
  a closed run on a task an intake session filed, whose `kind` and `session`
  name the conversation that every later agent of the task reads. It names no
  exit and counts in no lap.
- `session`: the harness session id, for the lap's author. Foreman assigns it at
  spawn for claude; for the other harnesses it is read from the harness's
  session store at the handoff. Designed, not built (`docs/design/intake.md`):
  every agent run records its session, so that a later block can fork it, and a
  forked run records the session it started from in `forked_from`.

### The lap

A **lap** starts at the latest build or research run and includes every run
after it. The review facts read only the current lap:

- `reviewedBy`: the lap's open review run.
- `reviewFailedBy`: the lap's review runs that ended with no verdict.
- `authoredBy`: the rung of the run that started the lap.

A new build or research run starts a new lap, so the last lap's reviews fall
out of scope.
No code clears them.

### The verdict

An agent states how its run ended with `tasks verdict <task>
approved|returned|already-done`. The command writes the ending on the task's
open run of the matching work, and makes the status change that goes with it in
the same transaction:

- `approved` and `returned` apply to a review run. `returned` reopens the task
  when its wire goes to the queue. Otherwise the task stays `in_progress`, and
  placement reads the step from the exit.
- `already-done` applies to an author run. The task stays `in_progress` at the
  review step.
- A second verdict on the same run overwrites the first.

A verdict cannot change a closed run. Settle closes the run, so no open run
remains to take it.

### Writes

- Dispatch an author: open an author run with its rung, model, pool and node.
- Dispatch a reviewer: open a review run with `commit` set to the branch tip.
- A spawn that fails deletes the open run in the same transaction that releases
  the task. The agent never ran, so the run never happened.
- A correction round (`foreman correct`) opens an author run with work
  `correction` in a new terminal that resumes the lap's author session, and adds
  one to the `rounds` statistic of the lap's author run. The reviewer's run stays
  open, except on a full fleet: the same write closes it `released` and the round
  takes its slot.
- Settle closes the run and keeps the agent's ending if the agent wrote one.
  Otherwise settle writes its own. An author run that hands off records the tip
  as `commit`.
- Landing sets the lap's author run outcome in the transaction that completes
  the task. A landing on a route that goes on writes a land run, closed, in the
  same transaction, and completes nothing.
- `foreman unassign <id>` closes an open review run that no reviewer is
  behind, as `released`. It charges no rung.

Run reads and writes live in `packages/tasks/src/runs.ts`. The store's CLI
commands and the dispatcher share them.

### Labels that remain

The ladder reads these labels. They answer which rungs may author next:

- `failed-by:<rung>`, `attempt:<rung>:<n>` and `walled:<provider>`.

An operator corrects them by hand (`clearFailure`, and a pin, which marks every
rung below it failed). No run stands behind a correction, because the runs table
is the model registry that `model_summary` reads. A row written for a correction
would count as a run.

These labels record a fact a person sets. Foreman reads them, and no run writes
them:

- `needs-you`, `diagnosing:<intent>`, `research`, `onboard`, `size:<n>`, `bug`.

## Validation

A pipeline that fails validation is not run. The reading says why, and the
project takes no step. It never falls back to another pipeline, because
running a flow the operator did not draw is worse than stopping.

- Block kinds and props as above, including `composite`. A block id holds no
  `/`, which separates a block from its port in wires and filters. Pinned
  rungs are on the ladder. Validation runs on the expansion: an unknown
  definition, an unwired exit, a missing parameter or a recursion is a problem
  of that project only.
- Every wired output ends at a block or `queue`; a loose one ends nowhere and
  idles its block. A block no source reaches takes no task, and is no
  problem. From every block, some route reaches a land with no exits, a done, a
  park or a loose end: a fully wired trap with no way out is a problem.
- An agent block declares at least one exit. Exit names are unique on their
  block, match `[a-z-]+`, and are not process endings. A command block's exits
  are its command's, id and name alike; a wired id the command does not declare
  is a problem. `fails: self` is refused on a command, because a command has no
  rung. A review block refuses `fails: self` too, because a reviewer is no
  rung.
- Every lap of every cycle can end. Each lap passes an exit that has `fails`, or
  a router that leaves on a count that grows each lap (`exits:<name>>=N` or
  `attempts>=N`). A smaller loop inside a cycle that passes neither is a problem,
  even when the larger cycle charges. A cycle through no work block is a problem.
  A cycle through an idle block is none: the walk stops at that block.
- A router filter that counts an exit (`exit:<name>` or `exits:<name>>=N`)
  names an exit some block declares, or a process ending. With a block
  (`exits:<block>/<name>>=N`), that block exists and declares it. A count with a
  block grows each lap only when that block is on the cycle. A rename or a removal
  that leaves the filter counting nothing is a problem.
- Every path to a land or a done passes a review agent after its last author.
  With the reviewers taken out of the graph, no land or done is reachable from a
  source or an author.
- A path from a branch ends at a land or a park, never at a done it reaches
  without passing a land. Work on a branch must land. A worktree or a land needs
  a branch before it on every path.
- A land declares no exit, or only `landed`, with no `fails` and no `empty`.
  A route after a land reaches no agent, land, branch or worktree, and returns
  nothing to the queue (see "After a land").
  No branch or worktree stands after an agent or a command.
- Every agent has a gate on each path into it. So does every land and done,
  except a done that only a land reaches: the land's gates already stand before
  it.
  Gates are structural markers naming steps; they do not hold a task for a
  policy mode. With the gates taken out, and the walk halted at each work
  block, no work block but a command is reachable from a source or from the
  work block before it. A command block has no gate: drawing it is the
  permission.
- Every path to a command block of the `check` command passes an author first. A
  check before any author runs on a branch with no work. A check is not a
  review, so a land after a check still needs a review after its last author.
- A command block names a command in the commands file. Every exit it wires is one
  the command declares, with the command's name, and every exit the command
  declares is held by the block (an unwired exit stays as a loose end). Every
  parameter the command requires is set, and a command with no command of its own
  has a `command` parameter set. An `outside` command that does not say whether a
  retry is safe (`idempotent`) is refused. An `outside` block before a land that
  can still undo its report draws a withholding warning, apart from the
  problems; the warning does not refuse the drawing (`docs/command-blocks.md`,
  sections 3 and 4).
- A drawing with `kind: "check"` is refused with the replacement named: a
  `command` block with `of: "check"`. There is no conversion.
- A pull-request land (`how: pull-request`) keeps its structural `publish` and
  `land` gate markers on every path into it after the last agent or command;
  the landing itself pushes, opens, reviews and merges, subject to [protected paths](design/landing.md#protected-paths). A change of
  a land's `how` brings or removes these markers with it in one change
  (`configure` in `src/pipeline-belt.ts`).
- Every land that a branch block reaches names the same `onto`. An absent `onto`
  counts as one target, because the branch block cuts the task's branch from that
  target. An `onto` that is empty, or names a `foreman/` branch, is a problem
  (`docs/workspace-blocks.md`, rule 5).

These are reachability checks with `effect/Graph`. The same graph finds cycles and
draws the pipeline as Mermaid (`foreman pipeline show`).

## The example blueprints

Foreman ships three drawings in `examples/blueprints/` to copy by hand, and
runs none of them unless the operator copies one into the pipelines file
(`examples/blueprints/README.md`). Tests read the files, so an example cannot
rot: each decodes as a `Drawing` and expands with no problems
(`src/example-blueprints.test.ts`). They differ in where the agents work, which
is the blocks between the source and the router:

- `checkout.json`: `branch`, the operator's checkout on the task's branch.
- `worktree.json`: `branch → worktree`, a worktree on the task's branch.
- `direct.json`: no workspace block. It ends at `done` in place of `land`.

The other two end at a land that merges onto the checkout's branch. A land set
to `pull-request` takes a publish gate between its land gate and itself, which
`foreman pipeline edit` adds with the change of `how`.

```
source(all) → workspace blocks
  → router: failed      → gate(climb)
            attempts>=1 → gate(climb)
            else        → gate(author)
gate(author), gate(climb) → agent(author, ladder)
  → gate(review) → agent(review, above)
  → gate(land) → [gate(publish), pull-request only] → land
```

The router is a `RouterNode` in `src/pipeline.ts`, drawn as a block. A conflict
returns with no evidence. So the router reads the same labels as before, and the
policy step that holds the retry is unchanged.
