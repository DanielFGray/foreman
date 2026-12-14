# The queue: one score

`src/queue.ts` ranks ready work by a single continuous score: priority, minus a
bounded credit for waiting, minus a fixed credit for carrying the `bug` label,
minus a credit for how close the task's own epic is to done, minus a larger
credit for the one task that makes a red landing target green again. All three
credits are derived from the aging cap rather than tuned, and the defect credit
deliberately exceeds it — a backlog states priority in three coarse bands, so
nearly everything lands in one band where age alone decides, and age is the
order work was filed, not what it is.

A task carrying the `target:red` label (`RED_TARGET_LABEL`) is the fix for a red
landing target, and its credit is four defect credits: a red target holds every
landing in its project, so this is the one task whose completion unblocks a whole
fleet, and four defect credits clear the lowest score any other non-chosen task
can reach with room to spare.

A task listed in the policy's `next` takes a credit past every other term, one
rotation window apart, so the operator's order leads and the project rotation
cannot reorder it.

New rules belong in that score, not beside it. A second sort key ahead of it
would have to restate what the score already says about priority and age, and the
project rotation reads the score to decide which tasks are close enough to
interleave.

**The epic-completion credit is squared, not linear**, in the fraction of the
epic's direct children that are done: `scoreOf` in `packages/tasks/src/rank.ts`
is negligible for most of an epic's life and only becomes material once it is
genuinely close to closed, ceilinged at the same value as the defect credit so
finishing an epic's last task competes exactly like a fresh bug report rather
than needing a constant tuned against nothing. Linear growth would let a
freshly-half-finished epic already outrank unrelated priority-1 work, which is
"any epic wins" rather than "push the close one over the line".

The fraction comes from `epicsOver` in `src/records.ts`, which reads only the epics
a ready task sits under. `queueFrom` is the one split of ready work into the
queue and the operator's column, and both the tick and `foreman queue` call it.
