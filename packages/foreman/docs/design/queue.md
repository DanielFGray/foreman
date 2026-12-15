# The queue: a task list, a work queue and one score

The task list is every ready task of the registered projects that take work,
in score order. It grants nothing: a task in the task list does not start
unless the operator put it, or its epic, in the work queue, or fallback takes
the top of the list.

The work queue is `policy.queue`, the operator's ordered list of task and epic
ids. A task entry is that task. An epic entry expands to its ready tasks in
score order, at the epic's place in the operator's order. An entry leaves the
queue when its task or epic is `done` or `canceled`, or is gone from the
tracker; the dispatcher drops it on the same single policy write path it uses
for drained projects. An entry the tracker cannot answer for is kept: an
unreadable grant is not a finished one. A task stays in the queue while it is
in progress, so the queue keeps showing what the operator granted until the
work finishes.

`foreman queue add|rm|move <id>` writes the work queue, and `foreman queue`
prints it apart from the task list. Queue writes go through `updatePolicy`, so
they refuse a fleet worker exactly as policy writes do. `foreman policy
fallback <n>` sets the fallback count.

The tick takes queued ready work first, in the operator's order. Only while no
queued task is ready may fallback fill up to `policy.fallback` slots (default
0, off) from the top of the task list, and only while the allowance gate
(`docs/design/accounts.md`) says quota is spare. A fallback slot is a task in
flight without a work-queue entry — its author, its review or its return for
another block — so the cap holds across ticks as well as within one. A task
that is queued always wins over fallback.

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

The old policy's `default`/`scopes` step modes and `next` list are gone. The
operator moves the live policy file over in one step at cutover: copy today's
`next` list into `queue`; replace `author: on` (and any scope entries) with
explicit `queue` entries, or set `fallback` to the number of slots the backlog
may use. That choice is the operator's; `foreman queue add` and `foreman policy
fallback` write it.
