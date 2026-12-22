# The morning checkup

The checkup is one Claude agent that takes the operator through what the fleet
needs from them. It is the first part of a chief-of-staff role: that role owns
the operator's attention, and dispatch and queue rules stay foreman's.
`prompts/checkup.md` holds its order, its timebox and what it may do with an
answer.

## When it starts

A resume of a drained or paused fleet, without `--project`, writes the mode and
then starts the checkup, whoever resumes: `foreman policy resume` from a timer
or a shell, the Foreman pane, or the UI server. A morning timer that runs that
command therefore needs no second unit. A resume of a running fleet changes
nothing and starts none.

The write comes first. A checkup that cannot start fails the resume with the
reason, so a timer's unit shows the failure, and the fleet is running all the
same. Nothing tries again that day: the fleet is no longer held.

## One a day

The terminal is labelled `fm.checkup=<local day>`. A terminal of that day on
record, finished ones included, means no second checkup. hc's record is the
memory: removing the day's terminal lets the next resume start another.

## The terminal

It runs Claude, because the backlog holds private data, in foreman's checkout,
in that checkout's space. It has no task, so it holds no slot and settle
never ends it. It may set the work queue under the caller rules in
[Policy scopes](policy-scopes.md#writes-and-the-published-shape).

The checkup relies on PATH to select the operator's version of `foreman`.
A different version could rewrite the policy file with a different schema.

## Needs you

While it is blocked on a question, the `needs-you` plugin lists it first.

A question that an earlier answer covers is answered before the operator sees
it, and the checkup reports it with the chance to overrule
(`docs/design/chief-of-staff.md`).

## The burn-down

The checkup opens with `foreman burndown --json` (`src/burndown.ts`), a read of
the tracker and the run ledger. The counts cover the last day. The days to empty
use the last 14 days' landing and filing rates, because one day's rates swing too
far to forecast from. Closed and landed tasks are dated by the time they closed,
so a later note or edit does not count them again.

The read fails when one tracker does not answer: a total that silently lacks a
project reads as a whole one. The checkup then reports the message and goes on.

## Duplicate questions

Several tasks can each file a question about one choice. The checkup merges them
before it asks, so the operator decides once. The agent judges sameness, because
the questions are worded by different authors and share few words, and a wrong
merge gives a task an answer to another question. The rule is strict for that
reason (`prompts/checkup.md`).

`foreman merge-question <duplicate> <kept>` makes the writes
(`src/merge-question.ts`). Each waiting task moves to the kept question and gets
a log entry that names it, so its next agent finds the answer. The duplicate is
canceled with a pointer. The writes are one transaction, and the store refuses a
later block on a canceled question, so an agent cannot attach to the duplicate
and go on unheld. The duplicate and the waiting tasks may be in other projects
than the kept question. The command works for the tasks tracker only: the GitHub
and Linear reads list one project's edges, so a move would release the tasks
they miss.

The merge happens at the checkup. A question that reaches the operator before
then, from an agent's question tool, is not merged.

## The prune batch

The batch is read, not remembered. `foreman prune-candidates` lists the
unclaimed tasks of the registered projects whose last activity is at least
`PRUNE_IDLE_DAYS` old, at most `PRUNE_BATCH` of them
(`src/prune-candidates.ts`). Activity is the later of a task's last update and
its newest log entry. `foreman prune-cancel` holds a write to the same registry
and the same idle rule, and refuses a task claimed or touched since the read.

So the checkup records each answer as a log entry on the task. A kept task gets
a `kept:` entry with the reason, which moves its last activity to the day of the
answer and keeps it out of the batch for another idle period. Without that entry
the next day's batch would offer the same task again.

`prune-cancel` cancels first and logs the reason second. A log is activity, so a
reason logged before a cancel that fails would leave the task too fresh to
cancel. `Tracker` offers the two writes as separate calls, so the command is
safe to repeat: on a canceled task that lacks the reason, it adds the reason.
