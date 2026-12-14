# Branches: the third source of truth

Every other column comes from the task store, which stops mentioning a branch the
moment its task is closed, reclaimed or deleted — while the commits stay. So
`Repository.branches` reads foreman's refs directly and answers three questions
off one read per project, each against the branch it lands on, its upstream (a
branch with none, or whose target git lacks, answers neither):

- **`merged`** — the target already contains the tip, so the ref is free to delete.
- **`empty`** — the tip is still on the target's first-parent line, and the
  branch's reflog says it was created at that tip, so nothing was ever
  committed on this branch.
- Neither — the branch holds work its target has not taken.

An empty upstream does not prevent `branches` from reading the refs: it reports
the branch with a target error. If the branch read itself fails, the project is
held unreadable and no partial branch list is used to settle work. In
particular, a handoff whose branch might be empty stays in place until git can
answer. A checked-out `foreman/*` branch with no upstream still holds its
project busy, and the hold names the missing target.

**`merged` cannot stand in for `empty`.** An author run proves foreman authored
a branch; it does not prove the author wrote anything, and an agent can run
`foreman exit <task> done` having committed nothing. Asking only "is this branch unmerged" and
reading "no" as "nothing was committed" hands finished, merged work back to the
queue as empty. A merge landing keeps the first-parent line to the commits the
checkout held before any branch touched it, but a fast-forward landing puts the
branch's own commits on it. So `createdAt` reads the oldest reflog entry of the
branch: a tip on the line that moved since the branch was created holds work. A
branch whose reflog is gone reads as work: an unknown creation is no evidence
that nothing was committed, and a reviewer reading an empty diff costs less than
finished work handed back as empty.

The sweep is not a step inside landing. Every tick, in every project, the
dispatcher deletes refs that are `merged` **and** whose task is absent from
the queue, the claims or the review list **and** whose task the store, asked
again at delete time, reports closed or gone — so a branch merged by hand disappears
the same way a landed one does. The re-ask is needed because the lists are
read at different moments: a dispatch landing between them leaves a fresh,
empty (so "merged") branch in none of them. All halves are required: sweeping on `merged`
alone deletes the branch of a task still under review, which is the evidence the
next tick needs to tell work from nothing. `--delete` without `--force` is the
backstop, since git refuses to drop commits the checkout does not have. A clean
linked worktree still holding the merged branch is removed first, so a landing
whose teardown failed does not leave the branch pinned forever; one with
uncommitted or untracked work refuses, and the branch waits.

What is left over is **unreviewed**, and `isUnread` is the whole rule: unmerged,
and its task in no status that still reaches an agent. `open` and `in_progress`
both end with the branch read — the queue resumes it, a claim is worked or
reclaimed, a review reads it — so a queued task with commits behind it is not
abandoned but next in line, and the queue already works oldest first.
Listing those names the ordinary case as an exception, and dispatching a
reviewer at one reads a diff its author is half way through.

`recover` then works the list off without the operator, one per tick, oldest
first: `submit` on the longest-waiting one, and the review pass dispatches. No
counter is needed, because submitting the oldest is what makes the next tick
see a different oldest. **Only `done` is recovered.** It says somebody meant to
keep the work, so unmerged commits mean a landing that stopped part way — which
is foreman's own doing and foreman's to correct. A `canceled` task is a decision
a person made, and an automatic review spends a rung relitigating it; a deleted
one has no id to dispatch against. Both are shown, and `adopt` submits one by hand.
