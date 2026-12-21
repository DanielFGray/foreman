# Landing: the merge queue

This record describes the merge-queue design. The per-project proving fiber
and batching of local merge landings are built; task-worktree proof is pending.
A single landing is a batch of one: both run through `Repository.mergeBatch`.
A local landing is proved on a disposable worktree before it is applied. Each
project has one proving fiber. The tick reads its results; it does not run
proofs or wait for a running proof. This lets the tick keep dispatching while a
project's verification runs. Project fibers do not prove at the same time: each
proof's verification takes a slot of the machine's heavy queue
(`Repository.heavy`). A project's check blocks wait while its proving fiber
runs, because both use the project's one proving ground.

## Batches

When a project's proving fiber is free, it takes every approved branch waiting
at the land step that could land now, up to four, in queue order. It does not
wait to fill a batch. The queue is derived from tasks at their land step;
foreman stores no second queue. A `target:red` task is proved alone and first.
A fast-forward landing is proved alone: it leaves no merge commit of its own,
so the target's one move for a batch would not name its landing.

A branch could land now when its tip is still the approved commit, its
protected patch is empty or approved, and its protection was read against the
same target tip as the batch's. Choosing a batch only reads the other branches.
A branch that cannot land now is left out, and the rest go on. Its own landing
records why it waits, so a protected patch parks its task once.
A proof takes the landing that starts it and the ones the tick has not
reached yet. A landing the tick already settled, or one whose verdict waits to
be read, stays out: its verdict may have returned it to its author.

Each branch merges by the commit the reviewer approved, never by the branch
name. A branch that fails a checkout gate or the operator's uncommitted paths
is held alone; the others go on. A branch that conflicts with the target is
rejected; one that conflicts only with an earlier branch of the batch is held
for the next proof. A branch the target already contains is present. A branch
that an earlier branch of the batch already contains lands with that branch's
merge commit: it is held when that merge is held, and lands when it lands.

A batch creates one merge commit for each task that brings work of its own, in
order, then runs one verify
on the complete merged tree. The current per-project proving ground serves
batches until task-worktree proof is implemented. Then the first task's
worktree is the proving ground, and the other branches merge on top. If that
task has no worktree, landing creates a fresh one for the batch and removes
it afterward. A setup failure holds the project because verification could
not run.

The target must still be at the base used by the proof before foreman applies
the result. If it moved, the result is stale and the queue proves again against
the new tip. The target fast-forwards to the exact commit that passed
verification, or its ref moves to that commit when no checkout has the target
checked out.

The operator may still commit to the target by hand. Such a commit moves the
tip and requires a new proof. A pull-request landing uses the forge's required
checks instead of this local proof.

## A red batch

Foreman confirms a failing batch twice. It then verifies the target alone to
separate a red target from a branch failure. A target must fail twice to be
named red; a target that fails once and then passes is treated as green. A
merged tree that fails once and then passes is a flake: it holds the branch
whose merge brought it, as below. A red
target holds the batch and preserves its approvals. The target's failure is
surfaced, and foreman files one `target:red` task for the project if no
unfinished fix task exists. While the target stays at that red commit and
the fix task is unfinished, ordinary landings hold without another proof.
Moving the target or closing the fix task clears the hold. The next proof
can establish whether the target is still red.

A landing whose proof is under way keeps the red-target hold on its row only
while the target is still at the tip recorded red: that answer needs no suite
run, `land` clears the row's hold at its start, and the tick that reads the
verdict is not the tick that restates it. A proof running on a target that has
moved, or on a healthy one, writes no hold: a hold means the landing waits for
someone to act, and a running proof is a step, so it must not count as held or
idle.

When the target passes alone, the failure belongs to the batch, and foreman
charges it as landing the branches one at a time would. It halves the batch to
find the first branch whose merge turns the passing branches before it red.
That branch returns to its author with the output of the proof it failed. The
rest are proved again without it, and the search repeats while they fail. So
every branch that breaks verify returns, and every other branch lands, in the
same proof. Two branches that pass alone and fail together cost the later one:
the earlier one lands, and the later one no longer passes on the target. Every
proof of a red batch on a green target lands or returns at least one branch.

The target is verified alone once per batch. After it passes, a merged tree
that fails twice is charged to its branches without another run of the target.
A proof that gives no clear answer is charged the same way: the branch whose
merge stops the passing ones from passing is held alone, with its approval,
and the others go on. A red target is the one verdict that holds every branch.
A `target:red` task remains a single-task batch and returns to its author if
its merged tree remains red.

## The target's gate

The commits own the gate, not the operator's checkout. Whether a gate exists,
and which one, is read from the target's tip and from the merged commit.

- Neither has `scripts/verify`: the merge itself is the gate, and the task log
  says so.
- Only the merged commit has one (the batch introduces it): it must pass. It has
  no target to be red on.
- Both have the same one: it runs once on the merged tree.
- They differ, or the batch deletes it: the merged tree must pass the merged
  copy, then the target's copy. Each run starts from a reset and cleaned copy
  of the exact merged commit, so nothing the first run changed reaches the
  second. The target's copy is checked out over the gate path for its run.

The target's copy is judged against the target like any verify: when it fails
on the merged tree and on the target, the target is red and the batch is not
charged. A green run on record answers a run only when it is for the tree
actually judged: heavy runs of a landing are recorded against the proving
ground. Package-level verify scripts are read from the merged tree.

A verification must give a clear pass or failure. Foreman retries a run that
does not answer; two runs without a verdict hold the branch whose merge brought them. A timeout, launch
failure, signal, or unknown result is not a pass and is not evidence that the
target is red.

## Landing contracts

A content conflict and an operational hold have different outcomes. An unmerged
index entry identifies a conflict; Git exit codes alone also cover operational
failures and cannot distinguish them. An unreadable index or another Git failure
holds the landing. A conflict returns the branch to its author and drops its
approval. A hold retains the approval and leaves the task at the land step. A
refusal to apply an already proved commit is an operational hold.

Before checking whether the target checkout is clean, landing checks whether the
target already contains the branch. If it does, the task can finish without a
merge or proof, even while the target is held red. For a route with checks
after landing, foreman recovers the landed commit and the previous target
tip. A merge on the target's first-parent line that brought the branch in
names them, which separates the tasks of one batch. Otherwise the target's
reflog names them. If it cannot recover the move, it holds to
avoid running checks against the wrong base. A
claim or report that brought no commits into the target completes at landing.
Landing waits for the reviewer to stop before removing the worktree.

After a local merge, foreman pushes the target to the configured private forge.
It first validates every effective push URL, including push URL and rewrite
rules, and refuses public hosts or a missing remote. A push failure occurs
after the merge: the task stays landed and attention shows the forge is behind
until a later push succeeds. Pull-request landings are not pushed here.

## Papercuts

An author may fix a small papercut it finds in the task's repository: one
`fix(<scope>): ...` commit of about 30 lines or fewer, with no new behaviour and
no design choice. A papercut in another project is a task filed there, not a
change here. The author records the fix as its own task, filed `proposed` so it
is not dispatched before the work it rides on lands, carrying the labels
`papercut`, `fixed-in:<task>` and `fix:<sha>`; the task names the work whose
branch holds the fix and the commit that makes it.

Landing settles the `fixed-in:<task>` papercuts of a task whose work has landed.
A fix is in the landed range when its commit is an ancestor of the approved tip
and no commit after it reverses the fix's changed lines. Reversal compares
zero-context patches, so a commit that changed a nearby line does not hide the
revert. A kept fix completes the papercut. A reverted fix opens the papercut,
with a log line saying the reviewer reverted it, so the work becomes its own
task. A papercut never holds a landing: a settlement that fails is logged and
the landing stands.

The reviewer judges a papercut like the rest of the diff. A wrong or too-large
one is reverted in place as a review fix and does not return the main task.

## Protected paths

Each project can put one glob per line in its root `protected-paths` file.
Blank lines and lines starting with `#` are ignored. Foreman reads this
file at the task branch's landing target. An absent file supplies no globs.
The file itself is always protected, including when a branch first adds it.
A rename counts as deleting one path and adding another.

Before a merge or pull-request publish, foreman compares the task tip with
its merge base with the target. It parks the task if that patch touches a
protected path. The park releases the claim and preserves the route and
review verdict. Its attention row and task log show the exact tip and the
protected patch. A local proof must start at the target commit used for
the protection check. For a pull request, foreman reads the base branch from
the forge and uses its current remote tip. GitHub binds the merge request
to the approved head. The forge controls concurrent updates to its base.

The operator approves the displayed park by its unique identifier. The
approval writes a closed operator run naming the shown tip and patch, claims
the task again and removes the park. The dispatcher resumes the route on
its next tick. The existing review rules still apply if the tip moved.
The approval applies to the same target branch while the protected patch
stays identical. Every landing evaluates the current
target's globs and compares the resulting patch, so changes to either the
target or task branch that change that patch require another approval.

To return the work, the operator logs what to change and uses `return` on
the displayed park. This removes the protected hold. Fleet patches go back to the author queue.
Submitted patches park for the operator, as with other returns. A returned park discards its protected approval. Approval and return
refuse a stale park identifier and are operator-only.

The coordinator proposed continuation intervention for return. Continuation
dispatches immediately and leaves the park set. Return instead records the
decision and lets the usual queue assign an author. The coordinator also
proposed comparing protected files between the approved and new tips. That
would miss some changes to the patch caused by the target moving or its
globs changing. Compare the displayed protected patch with the current one.

This protected-path decision is an exception to the automatic landing rule
in `AGENTS.md` (Traps). A gate block still runs without operator approval.

## Older records

This design takes precedence over the tick-owned proof rule in
`AGENTS.md` (Traps), `docs/design/reactive-dispatcher.md`,
`docs/design/front-ends.md`, `docs/command-blocks.md`, and
`docs/pipeline-engine.md`. Those records still describe the tick as the one
fiber that proves; the proof now runs on the project's proving fiber.

`docs/command-blocks.md` also assumes every landing has a review and runs
only the approved commit's gate. For local landings, the target's gate rule
above takes precedence. [Submit](#submit) supersedes that review assumption
and the default review in `docs/task-and-run-machines.md`.

## Submit

`foreman submit <branch>` records an author run and puts the branch into the
landing queue without review. `--review` opts in to review. This is the path
for work from a person or an agent session outside the fleet to enter the same
pipeline. Run it from the registered repository or one of its linked
worktrees. Use `--task <id>` to take on an existing open or proposed task.
Without it,
Foreman files a task. Foreman copies the submitted commit to `foreman/<id>`
and records the local landing target as its upstream. The source branch stays
available for the author to edit.

The closed author run records the submitted commit and its commit range. Its
rung is empty, so a return charges no model and the reviewer can use any
eligible seat. The route keeps its command checks and landing gates.

A submitted patch takes no correction round, because no fleet author holds its
session. The reviewer approves a clean patch, and may commit trivia first: its
approval names the new tip, as for any task. Every exit that would give the
work back to an author (`returnsToAuthor` in `src/pipeline.ts`), a failed
check, and a returned or failed landing park the patch for the operator with
the findings. So does a task branch that moved after a submission with no
review: the handoff to the land no longer names its tip.

To take a parked patch up, submit again with the same task id, or use
`foreman intervene` to give it to a fleet author. A new submission moves
`foreman/<id>` only when nothing is lost: the branch holds the last submitted
commit, or commits the new patch already contains. Foreman removes a clean
worktree that still has the branch out, and refuses while one holds
uncommitted work. To land what the task branch itself holds, such as a
reviewer's commits, submit `foreman/<id>` with `--task <id>`.

An approved task remains at its land step while its batch waits or proves. A
successful landing completes it or continues its pipeline after the land step.
