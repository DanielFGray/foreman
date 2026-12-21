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
in that checkout's space. It carries `fm.fleet` and no `fm.task`: it is
foreman's agent, so `Fleet.inWorker` refuses it what only the operator writes,
and it is no task's worker, so it holds no slot and settle never ends it.

## Needs you

While it is blocked on a question, the `needs-you` plugin lists it first.

## The prune batch

The batch is read, not remembered. `foreman prune-candidates` lists the
unclaimed tasks of the registered projects whose last activity is 30 days old
or more. Activity is the later of a task's last update and its newest log entry.

So the checkup records each answer as a log entry on the task. A canceled task
is canceled by `foreman prune-cancel`, which logs its reason and then cancels
it, and refuses a task claimed or touched since the read. A kept task gets a
`kept:` log entry with the reason, which moves its last activity to the day of
the answer and keeps it out of the batch for 30 more days. Without that entry
the next day's batch would offer the same task again.
