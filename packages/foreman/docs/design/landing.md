# Landing: the merge queue

A local landing is proved on a disposable worktree before it is applied. Each
project has one proving fiber. The tick reads its results; it does not run
proofs or wait for a running proof. This lets the tick keep dispatching while a
project's verification runs. Project fibers do not prove at the same time: each
proof takes its turn through the machine's heavy queue.

## Batches

When a project's proving fiber is free, it takes every approved branch waiting
at the land step, up to four, in queue order. It does not wait to fill a batch.
The queue is derived from tasks at their land step; foreman stores no second
queue. A `target:red` task is proved alone and first.

A batch creates one merge commit for each task, in order, then runs one verify
on the complete merged tree. The first task's worktree is the proving ground;
the other branches are merged on top of it. With the design in
`docs/design/checkout.md`, an available task worktree already has dependencies
installed. If no task worktree is available, landing creates a fresh worktree
for the batch and removes it after.

The target must still be at the base used by the proof before foreman applies
the result. If it moved, the result is stale and the queue proves again against
the new tip. The target advances to the exact commit that passed verification.
Operator commits can therefore require another proof. A pull-request landing
uses the forge's required checks instead of this local proof. Foreman does not
stop the coordinator from making commits to the target by hand.

## A red batch

Foreman confirms a failing batch twice. It then verifies the target alone to
separate a red target from a branch failure. A target that is red holds the
batch. The target's failure is surfaced, and foreman files one `target:red`
task for the project if no unfinished fix task exists.

When the target passes alone, foreman splits the batch and proves its halves to
find the longest passing prefix. That prefix lands. The first failing branch
returns to its author with that branch's output. A `target:red` task remains a
single-task batch and returns to its author if its merged tree remains red.

## The target's gate

The project's own `scripts/verify` from the target runs on the merged tree.
When a batch changes `scripts/verify`, the merged tree must pass both the
target's verify and the changed verify from the batch. Package-level verify
scripts are read from the merged tree. No verify command means the merge itself
is the gate.

A verification must give a clear pass or failure. Foreman retries a run that
does not answer; two runs without a verdict hold the batch. A timeout, launch
failure, signal, or unknown result is not a pass and is not evidence that the
target is red.

## Submit

`foreman submit <branch>` records an author run and puts the branch into the
landing queue without review. `--review` opts in to review. This is the path
for work from a person or an agent session outside the fleet to enter the same
pipeline. The coordinator submits branches instead of committing them to the
target by hand.

An approved task remains at its land step while its batch waits or proves. A
successful landing completes it or continues its pipeline after the land step.
Pull-request landings and operator commits keep their existing behavior; an
operator commit moves the target and makes any proof against the old tip stale.
