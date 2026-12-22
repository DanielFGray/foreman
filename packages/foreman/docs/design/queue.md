# The queue: a task list, a work queue and one score

The task list is every ready task of the registered projects that take work,
in score order. It grants nothing: a task in the task list does not start
unless the operator put it, or its epic, in the work queue, or fallback takes
the top of the list.

The work queue is `policy.queue`, the operator's ordered list of task and epic
ids. A task entry is that task. An epic entry expands to its ready tasks in
score order, at the epic's place in the operator's order. A task counts under
every epic above it, so an epic that holds another epic grants the whole
subtree; `epicChainsOf` in `src/queue.ts` reads each task's parent epics out to
the root. An entry leaves the
queue when its task or epic is `done` or `canceled`, or is gone from the
tracker; the dispatcher drops it on the same single policy write path it uses
for drained projects. An entry the tracker cannot answer for is kept: an
unreadable grant is not a finished one. A task stays in the queue while it is
in progress, so the queue keeps showing what the operator granted until the
work finishes.

`foreman queue add|rm|move <id>` writes the work queue, and `foreman queue`
prints it apart from the task list. Queue writes go through `updateQueue`, which
admits the operator and the morning checkup and refuses a fleet worker; the
table is in `docs/design/policy-scopes.md`, "Writes". `foreman policy
fallback <n>` sets the fallback count.

A fix for a red landing target (a task labelled `target:red`, which landing
files when a project's target fails its own verification) is granted without
an entry and leads the work queue: the red holds every landing in its project,
so every granted task waits on it. It is not a fallback slot.

The tick takes queued ready work first, in the operator's order. Only while no
queued task is ready may fallback fill up to `policy.fallback` slots (default
0, off) from the top of the task list, and only while the allowance gate
(`docs/design/accounts.md`) says quota is spare. A fallback slot is a task in
flight without a work-queue entry: its author, its review, or a claim waiting
between two blocks (its return for another block). Two kinds of claim hold no
slot: a claim made outside foreman, which runs no agent of foreman's, and a
task parked for the operator. The cap holds across ticks as well as within
one. A task that is queued always wins over fallback.

## The score

`src/queue.ts` ranks the task list by one continuous score: priority, minus a
bounded credit for waiting, minus a fixed credit for carrying the `bug` label,
minus a credit for how close the task's own epic is to done. Priority leads.
The three credits together stay below one priority band and below the project
rotation window, so a fresh priority-1 task always outranks a week-old
priority-2 bug, and rotation can never lift a lower priority above a higher one.
The defect credit exceeds the aging cap so a same-priority bug still beats a
task that has waited its full cap.

A task carrying the `target:red` label (`RED_TARGET_LABEL`) is the fix for a red
landing target. It is the one exception to priority leading: a red target holds
every landing in its project, so this is the one task whose completion unblocks
a whole fleet. Its credit is the whole priority range, so even a lowest-priority
fix scores below every other task by more than the rotation window.

The epic-completion credit is squared, not linear, in the fraction of the
epic's direct children that are done: `scoreOf` in `packages/tasks/src/rank.ts`
is negligible for most of an epic's life and becomes material only once it is
genuinely close to closed. Linear growth would let a half-finished epic
outrank unrelated priority-1 work.

The fraction comes from `epicsOver` in `src/records.ts`, which reads only the
epics a ready task sits under. `queueFrom` is the one split of ready work into
the work queue, the task list and the operator's parked column, and the tick,
`foreman queue` and the simulations all call it. New ordering rules belong in
that score, not beside it.

## Cutover from the old policy

The new code does not read the retired keys: `next`, the step modes `default`
and `scopes`, and a project's `steps`. A decoded policy keeps only the keys it
names, so any write under this code drops them. Writes happen on `foreman queue`
and `foreman policy` commands, and when the dispatcher drops a closed queue
entry or unregisters a drained project. So the file is edited by hand first:

1. Save a copy of the live policy file.
2. Edit the file by hand: copy `next` into `queue`, in its order.
3. Edit the file by hand to choose the fallback: add explicit `queue` entries
   for the epics and tasks the fleet may start, or set `fallback` to the number
   of slots the task list may use. That choice is the operator's. After step 4,
   `foreman queue add` and `foreman policy fallback` write either one.
4. Edit the file by hand: remove `next`, `default`, `scopes` and each project's
   `steps`. Keep `projects`, and the project pull-request and land settings.
5. Start the fleet on the new code.

Until step 3 is done the new code starts nothing: `queue` is empty and
`fallback` is 0.
