# The tick

What a tick does, in what order, and what wakes it.

`modeOf` in `src/policy.ts` reads the fleet's mode out of the policy file
(`docs/design/state.md`, `docs/design/policy-scopes.md`). A `paused` tick reads
the world and publishes the reading, and writes nothing to the task store, git,
hc or the policy file — settle, tidy, reclaim and recover wait too. Stopping the
fleet must hold the world still while the operator looks at it. A `draining`
tick runs every pass as `running` does, but fill offers only continuing work
(`planFrom` in `src/dispatcher/plan.ts`).

`dispatchFrom` plans each tick's dispatches, landing results, checks and parks
together, from where each task stands in its project's pipeline. Steps run
automatically under the policy and the [landing rules](landing.md).
A slot is spent when a step runs. Author work comes
first from the work queue, in the operator's order; only while no queued task
is ready may fallback fill up to `policy.fallback` slots from the top of the
task list, and only while the allowance gate says quota is spare. The task
list itself grants nothing.

Each project has one proving fiber, owned by the dispatcher's scope
(`DispatcherState.proofs`). A local landing the tick reaches starts the proof
on that fiber and the tick moves on to the rest of the plan; it never waits
for a proof. The fiber hands its verdict back by task id and wakes the loop.
A later tick that lands the same task at the same approved commit reads the
verdict and acts on it: the hold, the return to the author, the completion.
While a project's fiber runs, no other landing of that project starts and
none of its check blocks run: they share the project's proving ground. The
proof's verification takes a heavy-queue slot. A
verdict for another commit, or for a task the plan no longer lands, is
dropped; the proof applies by compare-and-swap, so work that went in
unread is found in the target by the next landing. The queue, proof and
landing rules are in `docs/design/landing.md`. Batching is not built yet: a
proof takes one task.

The plan takes continuing work near the end of its pipeline first (fewest work
blocks left), then new work: the work queue in the operator's order, then
fallback in the task list's score order. It passes over each task a hold on its
route does not permit (its checkout is dirty, a project is paused, a review
branch conflicts). Which tasks may run at once is what `tasks ready` returns,
so the plan's blockers decide it, and restating that here would be a second,
weaker copy of the dependency graph.

When a task closes or is canceled, or an entry is gone from the tracker, the
dispatcher drops its work-queue entry. An entry the tracker cannot answer for
is kept: an unreadable grant is not a finished one. That is its only policy
write, beside dropping a drained project's registration, and keeps no count.

Foreman keeps one thing in process, in a `Ref`: why a task's last landing
attempt was held. A hold's reason lasts until the next landing attempt, or until
the plan stops landing the task. A dispatch failure is observed by trying, and
the trying is what must stop: the worktree that made `open` fail will still
exist next tick, so a retry learns nothing. Each failure is a line in the task's
own log, so any process derives the tally from the world, and a one-shot `retry`
(the CLI, or the dashboard's button) clears it with no serve restart. Two
identical failures in a row stop the task being offered and surface it as a
decision with the error on the row; retry is the row's one action, because
nothing else ends the run. A `retry`, or a dispatch that starts, ends the run; a
note does not, even one saying the cause remains. A different error restarts the
identical count but not the run: three failures of any text hold the task too.
That cap bounds the lines a run writes, because each line is a store write that
wakes the dispatcher, and an error whose text changes each try (a temp path, a
pid) would otherwise write a line per try without end. On GitHub and Linear a
reading counts from the latest comments the tracker's snapshot holds, so the
tally costs no read per task; the cap stays under that window, so a reading sees
it reached. Enough notes after a hold push its failure lines out of the window,
and the task is offered again until it fails back into a hold. While serve
runs, `foreman status` prints serve's published reading instead of taking its
own, so it carries the dispatcher's state.

The wake queue holds no state: it only ends the poll wait early. Three
things put a wake in it: `commanded` in the dispatcher's own process, a write to
the task store's database or write-ahead log (`src/signals.ts`), and a line of
`hc events` that changes a terminal's state, labels or existence
(`src/hc-events.ts`). So a one-shot command in another process that writes the
task store does wake the dispatcher; a command that changes only git or the
operator's files does not, and the safety poll (`pollSeconds`, default 60) reads
it. A burst of wakes settles for `debounceMillis` (default 200, at most 1 s) and
ticks start at least `minGapMillis` (default 1000) apart. A signal source that
fails to start is logged and left to the safety poll, and a lost signal costs
delay, never correctness.

## Order inside a tick

Settle (it applies completed landing results, then runs checks), tidy, reclaim,
recover, fire schedules, then fill — and **continuing work nearest the end is filled first**: the fewest
work blocks left among tasks already under way (landings, reviews, a returned
task's next block), then queued work in the operator's order, then fallback in
the task list's score order. A task awaiting review is nearly finished and is
blocking whatever depends on it, whereas an unclaimed task has not started
costing anything. Filling slots with new work while reviews pile up grows a
permanent tail of almost-done tasks.

## Schedules

A schedule is the operator's intention to repeat a pattern: it lives in the
policy file under `projects.<project>.schedules`, and a firing takes one of
two actions. The action is part of the shape, not a setting on it — the two
kinds decode as separate members of the `Schedule` union, and the fields of
the other action refuse to decode, so a hand-edited file that mixes them
fails the read instead of silently losing a command. The two cadences are a
union the same way: `every` takes one of `landed` and `cron`, and a file that
sets both fails the read instead of silently dropping one.

A filing schedule is `{ name, every: { landed: N }, title, labels, template }`
and files a task from a template once N distinct tasks have landed. Foreman
holds no code for any one pattern — a pattern such as a retro is a schedule
plus a template. Both `title` and `template` render `{{ project }}` and
`{{ since }}`; the template is an instructions file in `prompts/`, read through
`src/prompt.ts` so the operator's copy wins.

A command schedule is `{ name, every: { cron, from }, command, labels }` and
runs the command — a shell line, `sh -c` — in the project's checkout at the
cron time, through the machine's heavy queue, with the output captured. A
`landed` cadence files and a `cron` cadence runs: a clock time has no landed
work to count, and landings have no clock to read. `every` is the union of the two
kinds; `src/cron-time.ts` reads the 5-field cron expression in the machine's
local wall clock, lists, ranges, steps and the standard day rule among them.

Firing reads the world each running tick, after settle, for each managed
project and each of its schedules, and a paused project fires nothing.

A filing schedule's cadence is read from the world: `since` is the creation
time of the newest task labeled `schedule:<name>`, else the start of time; the
count is the distinct tasks whose author run closed `committed` or `answered`
at or after `since`, leaving out the schedule's own filings. When the count
reaches N and no task labeled `schedule:<name>` is open or in progress, one
task is filed with the rendered title, description and labels (plus
`schedule:<name>`). Filing spends nothing; the filed task waits for the work
queue or fallback like any task.

A command schedule's cadence is read from its ledger. The `schedule_firings`
table in the task store holds one row per firing attempt: written before the
command starts, the outcome recorded after it. The decision (`firingDue` in
`src/schedule-firing.ts`) reads the ledger, never memory, so a restart neither
re-fires the slot a recorded row covers nor skips the slot that passed while
the machine was off: the tick that finds missed slots fires once, for the
latest one, however many were missed. The slot itself is the latest minute the
expression names at or before now, walked back over real instants
(`slotAtOrBefore` in `src/cron-time.ts`), so a zone's spring-forward gap holds
no slot that morning and its fall-back hour holds the slot twice; a sparse
expression (February 29) is found across the years between. A cron expression
no calendar minute satisfies (`0 9 30 2 *`) is never due; the tick logs it
and moves on.

A new schedule waits for its next slot. `from` is the instant the schedule
starts, which `foreman schedule add` writes as the time it ran, and a slot
before it is not the schedule's to fire: `0 3 * * *` added at 14:00 first
fires at 3 o'clock the next morning. The ledger alone cannot tell "has never
fired" from "was off while slots passed", and `from` is what tells them
apart: a slot that passed after `from` while the machine was off is a missed
firing and runs once on the next tick. Adding a schedule again under the same
name renews `from`, so a changed cadence waits for its own next slot instead
of reading the old rows as missed ones. `from` is required, so a clock
schedule written by hand states when it starts.

An unfinished schedule-firing row has no recorded outcome. A boot can hand the
dead process's pid number to another process, and the ledger outlives the boot,
so the pid's liveness proves nothing: a firing is proven done only by its
recorded outcome, and the next tick runs the command once more. That is
at-least-once by choice: a firing that ran but
never proved it ran cannot be told from one that never ran, and skipping
either would let a firing vanish without a trace, which a cadence the
operator set must not do.

A passing firing files nothing. A failing one signs its output — the exit code
plus the first failing case's name when a recognised runner names one, else
the hash of the output (`failureSignature` in `src/schedule-failure.ts`) —
and the outcome is recorded before the report is filed, so a tracker that
refuses the filing costs the report, never the slot. The row holds what the
report needs — the signature's key, the first failing case, the output tail —
and the next tick files it from the row without running the command again.
The report finds the schedule's failure task the way a fresh failure does:
an open task labeled `schedule:<name>` carrying the same
`failure:<exit>:<key>` label logs the run and its output and moves on; any
other failure files one task with the signature on its label, the command,
and the tail of the output. The same failing command therefore keeps one
task, and a changed failure opens a new one; the operator's own labels on the
schedule ride along, and the row records the task the report landed on.

The same pass asks a project that keeps no `scripts/verify` for one, once, by
filing a task labeled `setup:verify` (docs/design/checkout.md).

## An idle fleet

A tick whose plan starts, lands and checks nothing, with no agent holding a
slot and the fleet not paused, finds the fleet idle (`idleOf` in
`src/dispatcher/idle.ts`). Every live agent holds a slot, including an agent
waiting at its prompt. A landing its last attempt held (`landingHolds`) is
tried again each tick but lands nothing until someone acts, so it does not
count as a landing (`startableIn`). The reason is one of three:

- queue empty: no live work-queue entry, no fallback work, and no task under
  way;
- nothing startable: something waits and the plan starts none of it. That is a
  live queue entry no ready task answers for (blocked, parked, failed or
  onboarding), a queued or fallback task the plan holds back, or a task under
  way that waits: a review held by a target error, or by a stale branch for the
  reading alone (settle returns it to its author the same tick,
  `docs/design/review-gate.md`), or a task between two blocks. A fallback task
  routed to a park block counts here while all accounts are spent. When an
  account has room, the next tick can park it for the operator;
- eligible accounts on break or spent: quota is the only remaining gate for
  every waiting task, or the fleet has no work and all accounts are resting or
  spent. The plan records each step that reaches the quota gate. The dispatcher
  checks known reset and break times with the same seat selection it uses to
  dispatch. The row gives the first known time when a waiting step can run, or
  the first account recovery when no work waits. A spent window with an unknown
  reset keeps its account walled in this estimate.

A claim made outside foreman waits for no block of foreman's, so it does not
count as work under way.

The dispatcher remembers when the idleness began (`idleSince` in
`DispatcherState`) and clears it on the first reading that is not idle.
Once it has lasted `idleGraceMinutes` (default 10), the reading carries
`FleetState.idle` and the attention view leads with one fleet-wide `idle` row.
The web dashboard and Herdr Foreman pane take their first complete reading as
a baseline. They announce a new idle row or a change in its reason. The row
label identifies the reason. The detail can change as the clock or queue moves.
The grace starts over when the dispatcher restarts. One-shot commands have no
idle start time.
