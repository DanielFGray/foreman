# Workers: roster, vanish, stall and settle

How foreman finds its workers in the world, and what each way a worker can end means.

## One workspace per task

The task's route says where it works (`docs/workspace-blocks.md`): the
operator's checkout, or a worktree of its own when the project's pipeline
draws a `worktree` block.

`foreman/<task-id>` is the git branch. Each of the task's agents runs in an hc
terminal labelled with the task (`fm.task`) and its role (`fm.role`), in
`src/hc.ts`. The branch is the durable identity other processes read.

The worktree, not the terminals, is where the work lives. Terminals come and go,
and a person can close one, while the worktree and branch survive. `Fleet.open`
therefore resolves in order: a worker already running for the task, else a
worktree git still has registered for the branch, else creating both. Teardown
reads git's record of the branch too, so a worktree whose agents already ended is
removed rather than orphaned.

The roster is every foreman terminal with a task label on the hc server (the
checkup terminal has none, `docs/design/checkup.md`), plus every live terminal
with a task label and no fleet label. `ours` in `src/dispatcher/fleet-state.ts` keeps the workers whose `fm.repo` checkout is a managed
project, so ownership is settled before the store is asked anything.

A terminal with `fm.task` and no `fm.fleet` is a hand worker: foreman reads it as the task's worker and never acts on it.

The checkout, not the task's project. The task's project answers the same
question right up until the task is deleted — which is exactly when ownership
needs an answer — and asking it means one `tasks show` per worker on the
machine before knowing whether any of them is this dispatcher's. A worker with
no `fm.repo` checkout has nothing to be scoped by and is nobody's.

What survives that scope and the store then denies is an **orphan**: a
worker whose task was deleted under it. No column shows it, no slot counts
it and no tick will dispatch into it, so it is surfaced in attention with one
action, `close`. Not swept, because the worktree may hold uncommitted work and no
task remains to say what it was. This is why `Records.lookup` answers `Option`
rather than failing: "there is no such task" is a fact about the world, while a
store that would not answer says nothing at all and must leave the worker
alone. `Records.show` is `lookup` with the absent case made an error, for the
callers that already know the task exists.

## A vanished worker is not a verdict

A role is `gone` when its terminal has exited, or when the live terminal runs a
program other than the one foreman started: herdr-app puts a shell in place of
an agent killed by a signal (`stateOf` in `src/hc.ts`). That covers an agent
that exited cleanly **and** one a human closed to take over, and nothing tells
them apart, so foreman does not try. Treating it as failure means closing an
agent to stop a run spends money on the next rung.

A vanished author's task returns to the queue at the same level, and its
worktree is kept so the next author continues from it; the vanish counts as an
attempt, never a charge. A vanished reviewer is a **decision** in `FleetState`,
surfaced in attention: the task stays claimed at review until the operator
answers. Settle handles a vanish once, while the task is claimed; a queued
task's kept worktree also reads as a gone worker, and waits for its next
author. After
`staleAfterHours` of no activity the claim is released with a log line — only a
claim foreman's own agent made, which its author run records. A claim made by
hand or by another session is its owner's to give up: foreman cannot tell an
abandoned one from one whose owner is away. So such a claim shows as working, with
how long it has been idle, and is never a decision: its work sits on that
session's own branch, which no foreman answer would continue.

The retry action starts a fresh author where one vanished. It records the
replacement before the spawn, so the new agent is launched for its own run
("An agent's writes name its run"). When that agent does not start, the new run
is taken back and the vanished run stays closed `vanished`: the task returns to
the queue with a `returned` event in the feed, which is where settle leaves a
vanished author.

A lost exit is a decision too. A run stores the id of the exit it named, and a
rename changes only the name, so a rename leaves the task where it was. When
the drawing lacks the stored exit, or its block, the run says where the
task went and the drawing cannot say where that leads now. Placing the task
from its source would read the gap as evidence that the work must start over.
So placement answers `ExitGone`, and the task is published in attention with
the reason and the answers `release` and `intervene`. Nothing reclaims it, and
it holds its claim until the operator answers.

Absence is an unknown, not evidence. A task climbs a rung on real evidence only:
a reviewer sending work back, a branch that broke the project's verification, or
a level spent by `attemptsPerLevel` `stopped` endings. A branch that merely would
not **merge** is none of them: every author cuts from the trunk's tip, so a
branch whose tip has not moved fast-forwards and cannot conflict — a conflict
therefore means the trunk moved afterwards, which no model is stronger at
avoiding. It returns to the queue at the same rung, with the conflicting paths
on its log, and the ordinary attempt count still bounds a task that cannot
get past it. While its approved branch stands and git or the pull request still
shows why it will not land, the task is also a `landing returned` decision, in
any registered project, whether or not a space is open on it. A project that
is not registered is not in the reading, and the task is not listed. The mark is
derived, not stored: `requeueFresh` deletes the branch and worktree, which voids
the approval and leaves plain queued work; `cancel` does that and cancels the
task; `intervene` sends an author to the branch. The two deletes read the task again
and refuse, changing nothing, once it is claimed or an agent works on it, or
while the checkout has the branch out on a dirty tree. An agent that merely stopped without
finishing has said nothing about its model — a crash and a timeout end the same
way — so the task stays at the level and is tried again, on the peer whose turn
it is. The count of those endings is the task's runs on any rung of the level
that ended `stopped` or `vanished` since the last charge on one of them
(`attemptsOf` over `levelPeers`), so a dispatch days later reads the same
number, and a level of several peers is not tried more often than a level of
one.

An agent whose pane is idle without an exit is not stopped until it has sat
idle for `stallGraceMinutes` (default 5). For a harness that reports its own
turn hooks (Claude Code's `Stop`, `StopFailure` and
`UserPromptSubmit` hooks via `src/claude-turn-hook.ts` and `foreman turn`),
the run's recorded `turn_ended_at` is a second clock, cleared when the next
turn starts. A turn-end report alone is not idleness: Claude Code's `Stop`
fires while a background job still runs. So the agent is stalled only when hc
reads its pane as idle for the grace and its report, when it has one, is older
than the grace too. hc takes
working and idle from the terminal codes the agent itself emits, so that status
is an agent report, not a read of the screen. A turn that ends on an API error
fires `StopFailure`, not `Stop`; the hook records it as an ended turn and logs
the error on the task. A user interrupt (Esc) fires no `Stop` and no
`StopFailure`, only the next `UserPromptSubmit` (probed on Claude Code 2.1);
the run then has no report, and the pane's idle time (`status_ms`) stands in
for it, so an interrupted run stalls after the grace like any idle pane. A `Stop` hook that
blocks continues the turn without `UserPromptSubmit`, so the first report
stands through the continuation. A run with no report, such as a harness
without verified turn-start events, counts only from the time hc reports for
the last turn (`status_ms`). An
agent whose directory holds a heavy command, running, waiting for a slot, or
ended inside the window, is not stalled: it is waiting on that command
(`docs/heavy.md`). A harness that stopped mid-task and an
agent that forgot its exit look like this, and the window lets the operator
steer the pane by hand: typing starts a new turn, which resets the count. Past
the window foreman stops the pane and keeps the worktree when it holds work, so
the next author is told to continue from it, as after a vanished pane; only an
empty worktree is removed. A harness that reports no status (cursor-agent)
reads as working and never reaches this.

A usage wall is the one stop that says something, and it says it about the
account, not the model. A harness plugin reports it on the run with `foreman
wall` (opencode: `packages/opencode`), and settle reads that first and ends the
run without the stall grace; otherwise each harness's wall text is listed in
`src/harness.ts`, read from the screen of the stopped author, and matched only
at the foot of it. The run ends `walled`, which is no attempt and no charge, and
the next author skips that account (`walledBy`). Landing the task ends the wall.

## One terminal per role

Two roles run agents: `author` and `review`. A check block records a run of
role `check`, which runs a command, not an agent. Each runs in its own hc terminal
labelled `fm.role`, and a worker's `roles` map is read back from those labels
every tick (`workersOf` in `src/hc.ts`), not from foreman's memory. Every agent
of a task shares one herdr-app tab, so a reviewer opens beside the author it
reads (`placementOf`).

**Only work in progress refuses a spawn.** A role that is `working` or
`blocked` rejects a second agent, because two agents in one worktree edit over
each other. A _settled_ pane does not: it has stopped and edits nothing. It still
holds a slot (below), so the next seat waits one tick while settle ends it.

So a terminal already carrying a role is never reused, not even by the same
role. The replacement starts first and the spent terminal is ended after; that
order is what ends the settled agent inside it.

**A settled agent is ended at the settle, not at the next dispatch.** It is
editing nothing and will never work another turn, but it still holds its model's
resident memory — enough of it that a full fleet exhausts this machine. So
`slots` counts live agents: every role pane that is not `gone`, busy or idle at
its prompt. Each settle path that has already written its record to the store
ends with `stopAgents`: the reviewer that returned work, the reviewer that
stopped without an exit, the reviewer waiting out a held project, and every live
agent of a task that waits at a gate between blocks. An agent that named an exit
is ended once its pane is idle, and the next tick places its task where the exit
leads. That includes the author: its terminal ends at its handoff, with no wait.
For dispatch and landing, a role whose newest run named an exit or closed is
settled whatever its pane reports (`scopeRoster`): foreman's run record decides,
because a harness can keep reporting `working` after its run ended.

**A correction round resumes the author's session in a new terminal.** The round
needs a slot. With a free slot, the reviewer keeps its own and the round runs
beside it. With no free slot, the round takes the reviewer's slot: the
reviewer's findings are logged to the task, one write closes the reviewer's
run with no exit and no charge and opens the round's, the round starts, and the
reviewer's pane stops last. The pane is the terminal that runs `foreman
correct`, so it cannot stop first: for the moment between the round's start and
that stop, the fleet holds one agent over its slots. Once that write lands the
command stops the pane whether or not its later steps fail. The write comes
before the round starts, so the round's agent is launched for its run
("An agent's writes name its run"). A round whose agent does not start takes
its run back; a reviewer whose slot it took is released by then, with its
findings in the log, and a fresh review follows. A review follows the
round as a new run. A reviewer holding no slot, with the fleet full, gets a
refusal and returns the task (`returned` charges the author's rung).

The author's terminal is gone, so the harness session carries its context.
Each author run stores its session id (`runs.session`). Foreman assigns it at
spawn for claude (`--session-id`). For opencode, codex and cursor-agent the
harness picks the id, and settle reads it from the harness's session store
(`Fleet.sessionOf`, `locateSession`) before it ends the terminal; that read picks
the newest session in the worktree, a heuristic. `foreman correct` then starts the
round with the harness's resume flag (`--resume`, `codex resume`, `--session`).
A harness whose id could not be read starts the round fresh: the prompt carries
the findings and tells the author to read `git log`, `git diff` and the task log.
Only claude's resume is proven by hand; the others' flags come from their `--help`.
While a round runs, settle judges the round author's pane, not the reviewer's, for
stall, wall and vanish (`roleAtWork`).

Ending a task's last terminal is the intended end of that. The worktree and its
uncommitted edits outlive it, and `Fleet.open` re-adopts them.

The one settle deliberately not ended is a **vanished** worker, which has no
running agent to end.

## An agent's writes name its run

Each agent is launched for one run: the store id of the run foreman opened
for it. The id reaches the agent twice: as the terminal's `fm.run` label, and
as `FOREMAN_RUN` in its environment. Foreman reads it to identify the caller
when an agent or its hooks write to the run.

Foreman ends an agent's terminal when its run closes, and a correction round
is a run of its own in a new terminal. So an agent at work always holds an open
run, and a write from a closed run comes from an agent foreman no longer runs:
a holder that resumed, or one behind a link that came back. One write follows a
run's close by design: a harness reports its totals after the agent's last
turn, and settle may close the run first. `standingOf` in `src/run-fence.ts`
reads where a run stands from the task's runs:

| The named run                                                           | Standing | exit, wall, log | usage   |
| ----------------------------------------------------------------------- | -------- | --------------- | ------- |
| open                                                                    | open     | land            | lands   |
| closed on an ending its agent named (`isNamed`), the newest of its role | finished | refused         | lands   |
| closed with a process ending (`released`, `vanished`, `stopped`, …)     | taken    | refused         | refused |
| closed, with a newer row of its role, however it ended                  | taken    | refused         | refused |

So a requeued, vanished or replaced agent changes nothing, with or without a
successor run, and a repeated exit after its run closed is a no-op. An open
run always stands open: foreman closes a run before it opens the one that
replaces it, so a newer row beside an open run is one foreman did not open (a
hand-recorded run), and it does not take the open run.

A finished run keeps only its usage, until a newer run of its role opens. An
ending the agent named is an exit or a blocked ending; both end the agent's
own work, so its harness's last totals belong to the run.

A correction round holds its own run and is launched for it, beside the open
review that sent it. The round is a newer author run, so the lap's first run
is taken from then on. The round resumes the lap's session, and the harness
reports that session's totals, so the round's usage is fenced on the round's
run and lands on the run that carries the lap (`carrying` in
`packages/tasks/src/runs.ts`).

Each write is checked where it is written, so a run that was replaced after
the command read the task never receives it:

- `exit`: the step carries the run it was decided against, and the store's
  statement writes only while that run is open (`recordExit` in
  `packages/tasks/src/runs.ts`). The row's status move and feed lines are in
  the same transaction, so a refused exit writes none of them. The command
  reads a failed write again and answers as for a closed run.
- `wall` and `usage`: the named run is part of the statement that writes it
  (`recordWall`, `recordUsage`).
- `log`: the runs are read and the note written in one transaction
  (`Records.logFromRun`). A tracker on another service shares no transaction
  with the runs; there a run taken during the one request can leave its note.

`log` is fenced only for the agent's own task (`FOREMAN_TASK`). A note on
another task carries no run's authority: any caller may leave one, as a
person's shell may, and it changes no run.

Each refused write leaves one line in the task's log that names the write, the
run and why, never the write's text: `foreman: ignored the log note from run 1:
author run 3 replaced it`. The command then fails with the same words on
stderr, so a harness plugin or an agent reading the exit code never takes the
write as made.

A caller with no `FOREMAN_RUN` (a person's shell, a hand-started agent) is not
fenced: its exit and wall land on the open run of its role, and its usage on
the role's latest run. A `FOREMAN_RUN` that is not a whole positive number is
refused, not read as no run. A diagnostic intervention's agent is launched
with no run, because foreman records none for it and releases the task's runs
first: its exit and wall find no open run, and its usage lands as an unnamed
caller's does.

Not built: the agents' own pushes with a lease, and stopping a terminal whose
`fm.run` names a taken run after a reconnect. Agents never push, and foreman
has no reconnect event; both wait on the remote machine work.
