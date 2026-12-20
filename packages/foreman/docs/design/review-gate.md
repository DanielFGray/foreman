# The review gate

Status answers only the task's life. A review step stored as a status would keep one
fact twice, and the two could disagree. The step is derived from the last exit and
the drawing (`docs/agent-exits.md`, "Recording an exit").

A task is foreman's to review only if it has an author run, which foreman opens
when an agent actually starts. **Do not weaken this into "has a worker"** — the
worker can legitimately be absent while the run is not. Tasks that predate
foreman and have no branch behind them are not reviewed: a reviewer given no
diff invents one.

An open review run records that a reviewer was dispatched, so a vanished worker
behind one is a question for the operator rather than grounds for silently
launching another reviewer. Placement standing at the review block covers both
the author's completed handoff and the whole review run.

**An empty branch is unfinished work, except when it is a finding.** A backlog
outlives the code it describes: work goes in under another task's branch or by
hand, and the entry stays open. Every ending an author can reach there says
something false — committing invents work, and stopping is indistinguishable
from a crash, so the task climbs a rung and buys the same discovery again at a
dearer model until the ladder runs out at the operator. So the author ends its
run by naming its block's claim: the one exit the drawing declares `empty:
claim` (`already-done` in the example blueprints), and `reviewable` sends that
one empty branch to a reviewer. The meaning is the declared property, not the
name, so a renamed claim stays a claim. Validation allows one claim per author
block, and its route reaches a review before any other author or a park; a
check may stand between them.

A task labelled `research` is the second such branch: its deliverable is a report
in its own log, so it never has a diff to commit. That label is set when the task
is filed and survives a requeue, because it names the kind of work rather than
one attempt.

Both are claims, never approvals. "It is already done" is exactly what a model too
weak for a task would say to escape it, so the reviewer confirms the author's
claim against the trunk and a `research` report against its cited evidence, each
part by part, and its `approved` exit is what closes the task; a rejection
sends it back like any other. Landing needs no special case — an empty branch is
contained by any checkout, so `mergeBatch` answers `Present` and completes the task
without merging or verifying. The author run's ending and the `research` label
tell the causes of `Present` apart in the log. A new author run starts a new
lap, so a claim stops counting with no code that clears it, while `research`
names the work and stays.

Nothing skips review. A task's priority and its labels are written before anyone
has read the diff, so they cannot say whether the diff is worth reading — and
the work most likely to be filed as too small to check is the work an author is
most likely to have stubbed. An approving reviewer is the only thing that makes
a branch landable, and landing is the only code path that moves a
task's target for a local landing; a pull-request landing moves
the target on the remote instead. So no prompt gives an agent merge rights. A direct route is the operator's choice to let the author commit there,
and its `done` still waits for an approval.

The author critiques its own diff before handing off, reading `git diff` rather
than recalling its intent, because the intent is what wrote any mistake in there.
It catches the mechanical class — an unhandled case, a half-finished rename, a
test that never runs the new path. It cannot replace the reviewer: the transcript
that makes self-critique cheap is also where the anchoring lives, and a session
grading itself will not conclude that the model which wrote the code was too weak
for it, which is the evidence a rung climb needs.

The reviewer does not re-run the project's test suite. Foreman runs `verify`
either side of the merge, so repeating it changes no outcome, and several agents
on one machine each running a full suite slows every worker down for signal
already being collected. What the reviewer uniquely catches is a stub, or a test
weakened to get the suite green — neither of which is found by running tests,
since a green suite is what both produce. So it reads what the diff does to the
tests and runs only those covering the code it touched. The review prompt's workspace section renders
the project's `scripts/verify` into the prompt; a project with none has no landing
gate, and there the full run is the reviewer's after all.

**Two correction rounds, counted.** A reviewer sends mechanical findings with
`foreman correct`, which refuses a third round. A round is an author run of its
own (work `correction`) in a new terminal that resumes the author's harness
session. With a free slot the reviewer's run stays open while the round works.
With no free slot the round takes the reviewer's slot: the write that opens the
round closes the reviewer's run `released` (no verdict, no charge, not a failed
reviewer), and a fresh review runs after the round. The round's author names
`done` after it fixes, which ends the round's run and places no task: the
author's exit before the review still stands the task at the review. The count
is the lap's correction runs, so a new author starts at zero. A round is judged
like any author run: it stalls, walls or vanishes on its own pane, whatever the
reviewer's pane does. An independent second look before approving is asked for in
the review prompt and is not enforced: whether a finding is real is judgement, so
foreman asks for it in prose and records nothing about it.

**A reviewer that stops without naming an exit is the reviewer's failure, not the
author's.** The task stays `in_progress` at its review step, and its review run
ends `stopped`; `reviewerFor` then passes over every reviewer whose review in
this lap ended that way. No attempt is charged to the author. A reviewer stopped on a
usage wall ends `walled` and charges no rung. A reviewer whose approval a later
commit voided has not failed: the same reviewer may read the new tip. A
reviewer is no rung, so a review block may not draw `fails: self`.

**A review whose branch goes stale goes back to its author.** The trunk can move
after a branch passed the review gate, so the branch no longer merges. Foreman
does not hold it for a person: the settle step records `Conflicted` on the
task, as a landing conflict does (`docs/design/landing.md`), which closes the
review run `released` and reopens the task at the same rung. A reviewer still
reading is ended first, as the landing ends one before it records a rejection:
its verdict could no longer be applied, and the author takes the same worktree.
A verdict already named on the branch's tip (`judgedAt` in `src/lap.ts`) is
left to its own route: a return goes back to its author with the charge its
exit draws, and an approval goes to the landing, which records the conflict
itself, so the task is returned once.

The next author's catch-up merges the trunk in and resolves the conflicting
paths, then names `done`, and the task returns to review on the new tip.

**An author cannot hand on a branch that does not merge.** While the task's
branch conflicts with its target, `foreman exit` refuses an author every exit
whose route reaches a review or a land before any author or park (`handsOn`
in `src/pipeline.ts`), names the paths, and writes nothing. A return to the
queue and a route to a park stay open.
The author is still live and can merge; a review of that branch could never
land. So the return needs no bound of its own: each one follows a clean
handoff and then a landing that conflicts, which no author can cause alone.

**An author that stops on a conflicting branch parks the task.** An author
idle past the stall grace with no exit, whose branch still conflicts, parks
with the paths whatever its block's `stopped` says, and no rung is charged.
The conflict is the work outstanding, and a conflict says nothing about the
model, so a retry or a climb would buy the same stop again. This is the
operator's handoff for a conflict that needs a design decision: the author
logs the hunks with `foreman log` and stops. A vanished author still retries,
because a vanish says nothing about the branch. Work on the operator's branch
has no branch of its own and neither rule applies.

The cost: foreman cannot tell an author that stopped on a conflict it could
not resolve from one that stalled for another reason on a branch the trunk
overtook, so both park. Before this rule the second retried, and the next
author's catch-up merged the trunk in. A park reaches the operator at once,
where a retry would climb the ladder and buy the same stop at dearer models
until the ladder ran out at the operator anyway.

**Review state is the current lap's runs.** A lap is the task's latest author
run and every run after it. A new author run leaves the last lap's reviews
behind, so no transition clears review state, and no path can forget to.

The exit a reviewer names, the commit it holds for, and how a landing uses it:
`docs/pipeline-engine.md`, "A review passes one commit".
