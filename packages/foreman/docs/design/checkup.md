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
