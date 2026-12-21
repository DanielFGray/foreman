# foreman

A dispatcher for a fleet of coding agents. It watches the agents running in your
multiplexer, and whenever one stops, it claims the next ready task and hands it
over. You stop being the thing that moves work from the backlog into a pane.

```
   tasks                 foreman                  herdr
   task store            dispatcher               workspaces you can watch
   ready / claim  <----  poll, claim, prompt ---> worktree, agent, prompt
                         settle, reclaim          roster, focus, close, notify
```

> **Status:** compiles and has focused unit tests. The author → review → merge
> pipeline has been proven live once, end to end, at `--slots 1` against a
> scratch project; see `AGENTS.md` before running it unattended.

## Foreman remembers nothing

What foreman is doing is written in the world, not in the process. Every tick
reads it back: the workspaces herdr is showing, the statuses and labels the task store is
holding, the branches git has. Nothing important lives only in memory.

That is what makes it survivable. Kill foreman mid-flight and restart it, and it
re-adopts its live workers instead of orphaning them — a task with a
`foreman/<task-id>` workspace is being worked on, by definition, whoever started
it. It also means anything else can read the same picture: `herdr workspace list`
and `tasks list` together tell you everything foreman knows.

## What one tick does

1. **Settle.** Every worker that stopped gets resolved by re-reading its task,
   never by interpreting the agent's output. Landed means notify and close the
   workspace. Unfinished means log why, return the task to the queue with the
   agent's own notes attached, and free the slot. Blocked means notify you and
   change nothing — approvals stay human.
2. **Tidy.** Foreman's merged branches are deleted from every project. `-d`
   refuses anything the checkout does not already have, so only redundant refs
   go.
3. **Reclaim.** A claim with no live worker and no activity for a day goes back
   to the queue. Ownership decides this, not age: a task with a live workspace
   is never touched.
4. **Fill.** Reviews first, then the work queue in the operator's order, then
   fallback from the top of the task list. A task awaiting review is nearly
   finished and is blocking whatever depends on it; an unclaimed task has not
   started costing anything yet.

## What the fleet may do by itself

The work queue is the only grant of new work. `policy.queue` is an ordered
list of task and epic ids; a task entry is that task, and an epic entry
expands to its ready tasks in score order. An entry leaves when its task or
epic is done or canceled, or is gone. `foreman queue add|rm|move <id>` writes
the queue, and `foreman queue` prints the work queue apart from the task list.
Queue writes refuse a fleet worker exactly as policy writes do.

The task list is every ready task in score order, and grants nothing. When no
queued task is ready, fallback may fill up to `policy.fallback` slots (default
0, off) from the top of the task list, and only while the allowance gate says
quota is spare. Priority leads the score: age, bug and epic credits stay below
one priority band, so a fresh p1 outranks a week-old p2 bug.

Foreman asks no permission to move a started task from author to review to land.
An agent may still ask an operator decision live and wait for the answer. The work
queue and `fallback` are the only grant of new work.

```json
{
  "mode": "running",
  "slots": 3,
  "fallback": 0,
  "queue": ["ts-abcd", "ep-1234"]
}
```

The policy's `mode` says whether a tick acts at all:

- **running**: Each tick settles, tidies, reclaims, recovers and fills.
- **draining**: As running, but fill starts no queued or fallback task. Work
  already under way (a review to land, a returned task) finishes, then the
  fleet idles. An agent waiting on a question is parked at once, so the fleet
  does not wait on a question nobody will answer.
- **paused**: The tick reads the world and publishes the reading, and writes
  nothing: no task-store change, no git change, no workspace opened, stopped
  or closed, no policy change.

Change it with `foreman policy` (`drain`, `pause`, `resume`, `slots <n>`,
`fallback <n>`, `tracker`, `pull-request`, `heavy-slots <n>`), `foreman queue`, or the
Foreman pane. Both write the file the same way, and the dispatcher reads it on
every tick. A `resume` of a drained or paused fleet also starts the day's
checkup agent (`docs/design/checkup.md`). With no file the fleet is running with an empty queue and fallback
0, so nothing starts. A file that does not decode pauses the fleet, and the
Foreman pane shows why.

The cutover from the retired policy keys is ordered: save the file, copy `next`
into `queue`, choose explicit queue entries or `fallback: N`, then remove the
retired keys. See `docs/design/queue.md`.

`foreman dispatch` and `foreman add --dispatch` ignore pauses but not `slots`:
each starts the author you asked for when a slot is free, and refuses when the
busy agents already fill the limit, so `slots` bounds every agent foreman
starts. They are the operator's: each refuses a caller in a fleet worker's
terminal, and a worker files with `foreman add` alone.

The poll interval is how long foreman waits to notice something nobody told it
about.

A fresh agent per attempt and review, rather than long-lived workers fed task
after task: no context bleeds between stages or unrelated projects. The author
runs in the task workspace's own pane; only a reviewer splits a second pane
beside it.

## Driving it by hand

Every dashboard key is also a subcommand, and so are the steps an agent
coordinator needs: `foreman status`, `foreman dispatch <id>`, `foreman wait
<id>`, `foreman watch <id> --json`, and `foreman prompt author|review <id>`.
The one-shot commands read the world once and exit. You can use them with or
without the dispatcher running.

`foreman watch` prints the task's first state. It prints one newline-delimited
JSON (NDJSON) line for each state change. It exits when the task returns, is
canceled, or is done. Each line includes the step, active model or rung, hc
terminal and attach command when present, approval command, last exit, caller
reference, and timestamp. `foreman --skill` prints the command reference.

To file a task and start its author in one command, pipe the brief in:

```sh
foreman add "<title>" -p <project> -l size:2 --ref <caller-id> -d - --dispatch [--rung <name>] <<'EOF'
<the brief>
EOF
```

It prints the id, then the rung it started the author on and how to wait on
it. When no author starts, it says why; the task stays filed, and the refusal
names its id.
`--ref` stores a caller's identifier as the `ref:<text>` task label.
`foreman show <id> --json` and every watch line include it as
`callerReference`.

## Projects you are working in

You share each project's checkout with the fleet: every task ends by landing
on the branch it has out, unless the pipeline names another branch (below). Your uncommitted edits hold only the landings that would write the
same files. Such a landing waits, named in the dashboard, until you commit or
stash those files. Work elsewhere in the checkout lands around you, and your
edits stay as they were.

A checkout with no branch is held, because a landing has nothing to move: that
is a detached `HEAD`.

The held row says which cause it is. An uncommitted change clears itself; a
missing landing target never does, and needs a hand-run command instead.

### Onboarding a held project

A held project can be handed to an agent instead of waiting for you. Pick it in
the dashboard and foreman files a task in that project, opens a workspace on the
checkout itself, and sends the top rung in to salvage what is there.

It reads the diff and names what the work was doing, runs the project's own
typecheck, tests and linter, and decides each untracked file — a new module the
edits import comes along, scratch output stays. What it keeps is committed to
`foreman/<task-id>`, and then your branch goes back to the commit you left it
on, with a clean tree. The work is one `git checkout` away and your history is
untouched.

The summary lands on the task: what the change was doing, how far it got, what
passes, what it took and what it left. Anything broken becomes its own task in
that project, so the fleet repairs it as ordinary work with review, rather than
one unreviewed agent both salvaging and fixing. The project rejoins the queue as
soon as the tree is clean.

Onboarding runs when you ask, for a held project whose checkout holds
uncommitted work — foreman cannot tell a checkout you stepped away from a
fortnight ago from one you are typing in this minute, and you can. A checkout
held for a missing branch has nothing to salvage, so the dashboard says what to
fix instead of offering the run. The task carries an `onboard` label so the
queue never starts one on its own.

Where else an agent works is the project's pipeline: in your checkout on the
task's branch, in a worktree of its own under
`~/.herdr/worktrees/`, or directly on your branch, as its
workspace blocks say. A task branch starts at the tip of the branch it lands on. In a
worktree, the author prompt forbids touching the main checkout or switching
branches.
Landing is foreman's own work, not an agent's, so no prompt anywhere hands out
merge rights. Your tree can go dirty hours after dispatch: foreman re-reads it at
landing time and leaves the finished branch waiting for a tick that finds it
clean.

## One workspace per task

Dispatching a task opens a herdr workspace labelled `foreman/<task-id>`, holding
a git worktree on a branch of the same name. That durable label identifies the
work; ephemeral agents use valid names derived from their pane because herdr
agent names cannot contain `/`.

The author runs in the workspace's own pane, so one task is one pane and there
is no blank shell beside the worker; the reviewer opens a fresh split in the
same workspace, against the same worktree. A pane whose agent has settled is
closed, not left standing: an idle opencode process keeps its model resident at
around 0.7 GiB, so a fleet that never closed one would run out of memory long
before it ran out of slots. The author's pane is the one exception, kept for a
short window after it hands off so a reviewer can send one mechanical finding
back to the session that wrote the code — it closes when that window expires,
or when the review answers. The worktree and anything uncommitted in it outlive
the pane, so the next role picks up where the last one stopped, and the
workspace closes when its last pane does.

A fresh worktree holds committed files only. Before each dispatch, foreman
runs the project's `scripts/worktree-setup` there when the project has one,
and refuses a worktree whose setup failed. Before `foreman serve` exits for a
restart on a new commit, it runs the same script on the operator's checkout.
If setup fails, serve publishes the failure and keeps running its loaded code.
The script must be safe to run again.

The branch outlives the workspace only as long as it is the only copy of the
work. Every tick deletes foreman's merged branches from each project, so a
landed one goes as soon as its worktree is out of the way — the merge commit
already records it. A rejected or abandoned branch stays, because `git branch
-d` refuses to drop commits the checkout does not have. Nothing decides this
from memory: it is read off the refs each time, so a branch you merge by hand is
cleaned up the same way.

## Unreviewed branches

Work can end up sitting on a branch with nobody on the way to read it. A task
gets reclaimed, or climbs a rung and goes back to the queue, or is closed or
deleted outright — and its commits stay exactly where the author left them.
Every column in the dashboard reads from the task store, which stops mentioning that
branch the moment its task moves on, so the commits go quiet rather than
missing, which is worse. The worst case is the quietest: a task back in the
queue with seven commits behind it looks like ordinary unstarted work, and the
author eventually sent to it resumes the work rather than reading it.

Foreman therefore asks git directly for its own branches the checkout has not
taken, and sets aside every task that still reaches an agent on its own. A task
in the queue with commits behind it is not abandoned — it is next in line, and
the queue already works oldest first. The same goes for a claim at any step
of its pipeline. A queue row does not show the branch, because
`foreman queue` reads the task store only; a parked row under Needs you shows
it as `resume`.

What is left has fallen out of every mechanism foreman has: a task marked done
whose branch never landed, one canceled with commits still on it, one deleted
outright. Foreman works that list off itself, one per tick, oldest first, with
no keypress — but only the **done** ones. Those say somebody meant to keep the
work, so unmerged commits mean a landing that stopped part way, which is
foreman's own doing to correct. A cancellation is a decision a person made, and
an automatic review would spend a rung relitigating it; a deleted task has no id
to dispatch against. Both are shown under **Attention**, and `s` submits one by
hand.

A reviewer then reads the diff and either approves it, landing it through the
same gate as anything else, or returns it with findings. Nobody can judge
abandoned commits from the outside, and that judgement is what a review is.

A branch whose task was deleted outright is listed and left alone. Workspaces,
prompts and merges are all addressed by task id, so there is nothing left to
dispatch against — that one is yours to recover by hand.

## When a worker vanishes

herdr reports an empty workspace the same way whether the agent exited cleanly
or you closed the pane to take over yourself. It cannot tell those apart, so
foreman does not guess. The task stays claimed and the dashboard asks you:
retry, hand it back to the queue, or take it over.

A workspace whose task is neither claimed nor under review is residue — a
dispatch that failed after opening it — and the dashboard offers `c` to close
it. The task itself is left alone: a done or canceled task must not be
reopened, and a queued one is dispatched again into a fresh workspace.

A task whose dispatch fails twice with the same error, or three times with any
errors, stops being offered and appears under **Attention** as a dispatch
failure, with the latest error on the row.
Fix the cause, then run `foreman retry <id>` or press the row's retry button.
The retry ends the count, which is kept in the task's log, and the task is
offered again. The dispatcher needs no restart.

A task whose last exit or block is absent from the drawing appears under
**Attention** as `exit gone`, with the reason. The run records the exit id, and
the drawing must contain that exit to determine the next step. Release the task
to the queue or intervene. Renaming an exit keeps its tasks where they were.

Absence is an unknown, not evidence of failure. Escalation needs real evidence.

## Review

An author commits to its branch and names an exit (`foreman exit <task> done`),
which places the task at the next block the drawing wires that exit to — review,
in the example blueprints. The task stays `in_progress`; its step is the block's
name, not a status.

Only tasks foreman authored are reviewed. A task with no author run has no
branch behind it — no diff to read, and nothing to merge. Foreman opens an
author run when an agent actually starts, and that run is what marks the task
as its own.

The branch must also hold a commit. An agent can name `done` having written
nothing, and the run alone would send a second agent to read an empty diff.
Foreman asks git for the branches carrying commits the checkout does not have,
and a handoff missing from that list goes straight back to the queue with a log
line saying so. Nothing committed is unfinished work, whatever the status says.

Two empty branches are worth a reviewer. The first is the author that found the
trunk already does what the task asks. A backlog outlives the code it describes,
and an author sent to an entry like that has nothing it can honestly write —
committing anything invents work, and stopping reads as a crash, which costs a
rung and buys the same discovery again at a dearer model. So it records the
finding by naming its block's claim, the exit the drawing declares `empty:
claim` (`already-done` in the example blueprints). The second is a task labelled
`research`, whose deliverable is a report in its own log — a measurement or an
investigation — and never a diff. Neither is an approval: the reviewer confirms the
author's claim against the trunk and a `research` report against its cited
evidence, part by part, and only its `approved` closes the task — with nothing
merged and nothing verified, because there is nothing to merge. A claim the
reviewer cannot confirm is returned like any other work.

When a reviewer starts, foreman opens a review run. Placement at the review
block covers both the author's completed handoff and the whole review run; an
open review run is what says a reviewer was dispatched, so a vanished worker
behind one is a question for the operator. The matching agent pane is labelled
`foreman-<role>`, so old settled output cannot mask the current role's state.

The world records that a reviewer was dispatched, not whether it is still alive.
A task that is open in the queue with a `review-by:*` label and no live reviewer
behind it has a stale label, and only you can say so: the dashboard's `u` clears
it — the same `tasks unlabel` foreman runs when a review ends.

A reviewer arrives with no sunk cost in the implementation, which is the point.
It may fix trivia in place; anything substantive goes back to the queue with the
findings logged, and the branch stays put so the next agent continues from it.
A papercut the author filed as its own `fix(...)` commit is judged like the rest
of the diff: a wrong or too-large one is reverted in place, and landing opens
the papercut as its own task. On approval the reviewer names the exit `approved`
on the tip it read. Foreman then checks
the shared checkout again, proves the merge, applies it, and marks the task done.
A dirty checkout leaves the approval waiting for a later tick; a conflicting
merge is returned to the queue. The reviewer needs neither merge nor completion
rights.

Proving happens somewhere disposable: a scratch checkout of the project under
`$XDG_DATA_HOME/foreman/verify/`, reset to your current tip. The merge is made
there and the project's `verify` command runs there, so no test suite ever runs
in a directory you are working in, and nothing has to be undone in yours when
one fails. What then lands in your checkout is that same commit, fast-forwarded
onto, so you get the exact tree that was verified, and only if your tip has not
moved meanwhile.

A land block can name the branch it lands onto with `onto`, such as `develop`;
without it, work lands on the branch your checkout has out when the task's
branch is cut. The task's branch is
cut from the tip of that branch, and git records it as the branch's upstream, so
the target is fixed when the branch is cut: a later edit to the drawing applies
to branches cut after it. A target your checkout has out is fast-forwarded as
above. A target it does not have out is moved by its ref alone
(`git update-ref`, only while it still points where the proof started), so your
files, your branch and your uncommitted edits are untouched, and none of them
holds the landing. A pull-request landing opens its pull request against the
target. A target that does not exist holds the project, and the held row names
it. A route in your checkout with no worktree needs the target out there, or the
project is held with a row that names both branches.

A land block's `how` is merge, fast-forward or pull-request, and its `onto`
names the branch it lands on; with no `onto`, a task lands on the branch your
checkout has out. A pull-request landing takes a `publish` gate as well as a
`land` gate. Changing a land's `how` in the editor or
with `foreman pipeline edit` adds or takes out the publish gate in the same
change, so the draft stays valid.

A branch that turns a green project red never lands, and the task goes back to
the queue carrying the failure output — the next author's whole job is that
output. A failed run is repeated once on the same merged tree first: a pass on
the retry is a flake, not a defect, and the branch lands verified. A failure
that reproduces is the branch's, and `verify` then runs a second time on the
pre-merge tree to establish whether it was red already — only after a confirmed
failure, since that is the only time the question is live. A project that was
already red still takes the merge, because one broken test would otherwise hold
every task in the fleet. A project names the command by keeping an executable
`scripts/verify`; without one, a landing rests on the merge alone. Each project script
(`verify`, `worktree-setup`, `preview`) has no extension and may be in any language: its
`#!` line picks the interpreter, as in a git hook. It must be executable: one without the
executable bit fails, and that failure holds the landing.

The reviewers are a list of their own, apart from the ladder: the ladder says
who writes, and the reviewers say who reads. A reviewer is a model with its own
thinking level and account, so one model can be a cheap rung that thinks little
and a reviewer that thinks hard. A review block takes the reviewer whose last
review started longest ago, skipping a reviewer on a spent account, and
prefers a model other than the author's, because a different model has
different blind spots. A reviewer that stops with no verdict is passed over for
that task; when none is left, the task parks. Every branch is reviewed: no priority and no label routes work
around the reviewer, because a task's own estimate of how small it is arrives
before anybody has read the diff.

A re-dispatch replaces the `by:` label rather than adding to it: the question the
reviewer asks is who wrote the code on this branch now, not who has ever touched
the task.

## The ladder

Every model foreman may use is one ordered list of levels, cheapest level first.
A level holds one rung or several, and the rungs of one level are peers that
share the author work: the author is the rung of the level whose last run
started longest ago, so one tick with several free slots spreads them over the
level. One failure on any rung of a level sends the task up a level. There are
no price or power numbers to drift out of step with the list: "who tries next"
is the next level. The ladder decides only who writes; who reads is the
reviewers' list (see "Reviewers" below).

The ladder is the `ladder` table of the model registry, which lives in the task
store (`~/.tasks/tasks.db`; `$TASKS_DB` points elsewhere). Foreman reads it at start and refuses to run without it: a second
copy of the order in a config file would be a copy that can disagree. Each rung
is a name, a model, a thinking level, and flags; the model's row in the `models`
table says which harness runs it. Foreman passes the rung's level at launch
(`--effort` for claude, `-c model_reasoning_effort=` for codex, `--thinking` for
pi; opencode and cursor take no flag). A rung with no level passes no flag, so
the harness's own default applies. Two rungs of one model may think at
different levels.

An empty store is created and migrated on first open. Seed it before serve:

```
foreman models add <model> --harness <kind> --provider <id> --pool <name>
foreman ladder add <rung> <model> [--thinking L]
foreman reviewers add <model>
```

```
foreman models [--json]        # models the registry knows
foreman models add <model> --harness <kind> --provider <id> --pool <name>
                               # [--limit-scope pool|model]
                               # create the pool when missing; run before ladder add
foreman ladder list            # print the ladder by level: state, trial record, launch arguments
foreman ladder size            # landed slices and cost per success, by model and size
foreman ladder drift           # rungs opencode does not list; free models with no rung names
foreman ladder suggest [--json] [--catalog PATH] [--after RUNG] [--size N]
                               # [--context-tokens N] [--input-tokens N]
                               # [--cache-read-tokens N] [--cache-write-tokens N]
                               # [--output-tokens N]
                               # the rung dispatch would pick next, with models.dev
                               # list prices and current subscription quotas (no dispatch)
foreman ladder edit            # edit it in $EDITOR
foreman ladder add <rung> <model> [--thinking L] [--above R | --below R | --level N] [--disabled] [--note N]
                               # add a rung in a level of its own next to R, or at the bottom;
                               # --level N puts it in level N beside its rungs
foreman ladder thinking <rung> <level|none>
                               # set the level a rung starts at; none passes no flag
foreman ladder disable <rung>  # stop dispatching a rung, keeping its place
foreman ladder enable <rung>
foreman ladder author <rung> on|off  # keep a rung out of the author pick, keeping its place
foreman ladder level <rung> <n>  # put a rung in level n; rungs of one level are peers
foreman ladder move <rung> [--above R | --below R]
                               # give a rung a level of its own next to R, or at the bottom
```

`suggest` is advisory only. It does not change rung order or dispatch anyone.
Its recommendation is the rung `authorFor` would dispatch next, from the same
ladder, the same spent accounts and the same last starts; `--after` adds that
rung's failure. Price does not change the pick. It prices a four-part token
budget (uncached input, cache read, cache write, output) from the median of
recorded trials (optionally filtered with `--size`), or from the token flags when
you pass them, against exact `models.models_dev` identities in the models.dev
catalog (`--catalog` for a local `api.json`). Subscription remaining percentages
and reset times are shown as observed facts, never as dollars or predicted runs.
Unknown price, quota or billing stays visibly unknown. An `unmetered` rung is not
walled by a spent account allowance.

`edit` opens one JSON object per rung, cheapest level first. Each carries its
`level`; inside a level, reordering is moving a block. To move a rung to another
level, edit its `level`: the text order does not change a level. The result is
validated (known models, unique names, integer levels, at least one rung on) and
written in one transaction, so a typo changes nothing. A rung may carry
`unmetered` and `note`.

A rung's `model` must already have a row in `models`; add that row with
`foreman models add`.

A rung spends the account its harness's login holds: foreman asks the
harness's own status command (`claude auth status`, `codex login status`,
`opencode auth list`), so nobody states it (`docs/design/accounts.md`). An
opencode `claude-agent/...` model spends the claude login. `foreman quota` reports what each account has
left and which rungs are stopped, and a rung whose account is spent is stepped
over — a peer in its level that can pay takes the work, else the next level, and if none can the task waits
in the queue with nothing recorded against it, because an empty allowance says
nothing about the work or the model.

`enabled` defaults to true. Disabling a rung retires it without deleting it,
which keeps its place: the failures already recorded against it still position
every task that earned its way past it.

A task names no rung. What foreman records is evidence: a charge for each rung
that was tried and was not enough, and the runs that ended without an exit,
which count the retries. Foreman picks the author at dispatch — from the lowest
level above every level with a rung recorded as having failed this task, the rung
that is in the ladder, enabled and funded, and started a run least recently. So a rung disabled in the registry, or an account with
nothing left, moves work along instead of stranding it.

A failure is written on real evidence only: a reviewer sent the work back, the
branch would not land, or the level has been spent by `attemptsPerLevel`
attempts that ended without finishing, counted across its peers. An agent that
merely stopped unfinished has said nothing about its model — a crash, a timeout
and a usage wall all end the same way — so nothing is recorded and the level is
tried again, on the peer whose turn it is. The evidence lives
in foreman's database rather than in its memory, because a dispatch days later,
after a restart, is exactly what reads it. To start a task above a level you know
is not enough, intervene and continue on the rung you want: that charges every
rung of every level below it. A launch on a rung (`foreman dispatch --rung`)
runs that rung once and charges nothing.

Which rung runs is derived at dispatch, never inherited from which slot happened
to be free.

### Reviewers

The reviewers are the `reviewers` table of the same registry: each has a name,
a model with a row in `models` and an optional thinking level (absent passes no
flag). It spends the account its harness's login holds
(`docs/design/accounts.md`). A review block drawn with the rule `reviewers` takes one
from the whole list; a block drawn with one reviewer's name takes only that
one. `foreman reviewers --json` prints the same list for other tools.

```
foreman reviewers [--json]     # each reviewer with its harness, account and launch arguments
foreman reviewers add <model> [--name N] [--thinking low|medium|high]
foreman reviewers remove <name>
foreman reviewers thinking <name> <level|none>
                               # set the level a reviewer starts at; none passes no flag
```

A review run records the reviewer's name where an author run records its
rung's, so a reviewer may share a rung's name.

### Intervening in stuck work

`e` opens an intervention menu for the selected task. Continue stops any live
role, preserves its worktree and uncommitted edits, asks which configured rung
should take over, and dispatches it immediately. Diagnose and Review appear only
when a branch or surviving worktree proves there is work to inspect. A committed
branch enters formal review; uncommitted Review and Diagnose run a chosen agent
that may fix trivia and logs findings before Foreman resumes the original rung.

The diagnostic lifecycle is durable. Its `diagnosing:*` task label and labelled
agent pane survive a Foreman restart; no intervention depends on process memory.

### The top of the ladder is you

Above the last configured rung is the operator. You are not an entry in the
array: a rung with no harness and no model is a different kind of thing, and an
explicit entry would invite putting a person in the middle, where every task
below them would stall.

A task reaches you two ways. Its recorded failures leave no rung above them,
meaning nothing configured could finish it — a task the best model could not do
should stop, not cycle. Or a block parks it: the drawing routes it to a park,
an agent stopped at a block drawn `stopped: park`, or no reviewer is left. Work
that was never specified is a `draft` (`tasks draft <task>`), which keeps it out
of the queue: dispatching it once to discover that wastes a run.

It waits under dashboard **Attention**, and foreman notifies you, the same
as for a blocked worker — a task that arrives at you silently waits forever. The
column takes no answer key. That is the design: a key to put the task back would
hand the next agent the same unanswered question. Write the decision into the
task with `tasks append`, then press `x` (`foreman descend <task>`), in that
order. The next author reads the answer in the description.

`x` takes back one thing that put the task here: its park, otherwise the
charges at its highest charged level. Evidence is only ever as good as the run that wrote it,
and a bug or a killed run can charge a rung that never earned it, so the
operator takes it back. The charge stays in foreman's database, marked
forgiven.

## The queue

One global `tasks ready`, restricted to the registered projects after the task store has
applied dependency gates. Tasks are highest priority first, with ties broken by
rotating between projects — otherwise one project holding a hundred priority-1
tasks would own the entire fleet until it ran dry.

Two things bend that order. Waiting earns a task a bounded amount of urgency, so
low-priority work is not starved forever but cannot displace new urgent work
either. And anything labelled `bug` enters holding more credit than waiting can
ever earn, so defects lead their priority band on arrival: a backlog filed
almost entirely at one priority otherwise sorts by age alone, which dispatches
defects in the order they were discovered, behind whatever feature batch was
entered first.

Some ready tasks never enter the queue. One that is parked, or one every rung
has failed, waits under Needs you; one labelled `onboard` is held for the
project's onboarding. A task whose dispatches keep failing is held out until
`foreman retry`; the count is kept in the task's log.
One function, `queueFrom` in `src/queue.ts`, makes this split for both the
dispatcher and `foreman queue`.

The queue is not in `state.json`. The Foreman pane runs
`foreman queue --project <name> --json`. It reads only the task store and
the policy file, with no agent roster and no branch checks, so it answers in
under a second.

## Configuration

`~/.config/foreman/config.jsonc`, or `$FOREMAN_CONFIG`. Comments and trailing
commas are allowed — Bun's loader parses `.jsonc`, so the config can explain
itself. The extension is what enables that; a file named `.json` is parsed
strictly.

```jsonc
{
  "slots": 3,
  // How many attempts one level gets, across its peers, before an unfinished
  // task climbs to the next. A crash, a timeout or a usage wall says nothing
  // about the model, so the first attemptsPerLevel - 1 retry the level; a
  // reviewer rejection or a branch that will not land climbs at once and
  // spends none of it.
  "attemptsPerLevel": 2,
  // A tick runs when the task store or hc changes, and at least this often
  // otherwise. A burst of changes settles for debounceMillis, and two ticks
  // start at least minGapMillis apart.
  "pollSeconds": 60,
  "debounceMillis": 200,
  "minGapMillis": 1000,
  "staleAfterHours": 24,
  "landedWindowDays": 7,
  // When an account counts as ahead of its clock and goes on break: over pace
  // is usedPercent > max(elapsedPercent + marginPercent, freeSharePercent).
  // "default" covers every account; "accounts" overrides either number for one
  // account, keyed by the name `foreman quota` prints. Shown values are the
  // defaults.
  "pacing": {
    "default": { "freeSharePercent": 10, "marginPercent": 0 },
    "accounts": { "anthropic subscription": { "marginPercent": 5 } },
  },
}
```

The config file lists no projects. The projects are the ones you register in
the policy file, each with the absolute path of its git checkout:

```
foreman project add ~/build/app          # name = folder name; tracker from its GitHub remote
foreman project add ~/build/lib --tracker tasks
foreman project list
foreman project remove app               # refuses while work is under way
foreman project remove app --drain       # takes no new work; the registration drops when nothing is left
foreman project remove app --stop        # ends the project's foreman agents, then removes it
```

`add` never guesses a tracker: `--tracker` sets it, else a GitHub remote gives
`github`, else the command refuses and names `tasks|github|linear`. Removal
clears only the checkout and the drain mark: the project's tracker, pipeline,
schedules and tasks stay. A registered project whose checkout is gone from
disk is held, and its row names the path. An open herdr-app space does not
enroll a project, and closing one does not stop it.

Opencode agents may not edit under the parent of a project's checkout (sibling
projects share that parent wherever you keep them). `$FOREMAN_CHECKOUTS` sets
that deny root when the default is wrong.

## The log

Every dispatch, reclaim, return and climb is appended as one JSON object per
line to `$XDG_STATE_HOME/foreman/foreman.jsonl`, or `$FOREMAN_LOG`. The pane
scrolls and dies with the session; the questions worth asking about an unattended
fleet — why this task went to that model, why a claim was released, what happened
at 3am — are all asked long afterwards.

```bash
jq -r 'select(.level == "WARN")' ~/.local/state/foreman/foreman.jsonl
```

The jsonl log outlives the session but not the task. So each assignment is also
appended to the task's own task history with its role and agent kind, and with
the model when the agent integration reports one — the record travels with the
task, which is what makes attempts comparable once it lands.

Worktrees live under `~/.herdr/worktrees/<repo>/foreman-<task>` (set
`FOREMAN_WORKTREES` to move the root), out of the repository — an in-tree
worktree would mean editing `.gitignore` in every project foreman touches. That
is where herdr-app's worktree mod puts its own, so both tools, editors and file
pickers find the same checkouts. `<repo>` is the folder name of the project's
checkout, which can differ from the project's name; the second part is the
branch `foreman/<task>` with each run of characters outside `[A-Za-z0-9._-]`
replaced by `-`. A worktree made before this layout stays at
`$XDG_DATA_HOME/foreman/worktrees/<project>/<task>` until its task closes;
foreman finds a task's worktree by its branch, so it keeps working. The proving
checkout stays at `$XDG_DATA_HOME/foreman/verify/<project>`.

## Running it

`foreman serve` runs the dispatcher, supervised. A failure is logged, shown in
the Foreman pane as `failed`, and the dispatcher starts again
after a pause that doubles from a second up to a minute. After each reading
serve writes `state.json`. It holds a lock (`serve.lock`, beside `state.json`)
for its life, so a second serve refuses to start. When foreman's own checkout
gets a new commit, serve exits, and its service starts it on the new code.

A systemd user unit runs serve at login and starts it again when it stops. It
runs through a login shell, so its PATH is the one your shell has, which must
hold every program the dispatcher runs: `tasks`, `hc`, `git`, `gh` and each
rung's harness. From this package directory, install it with a drop-in that
points at the clone:

```bash
mkdir -p ~/.config/systemd/user/foreman.service.d
printf '[Service]\nWorkingDirectory=%s\n' "$PWD" > ~/.config/systemd/user/foreman.service.d/cwd.conf
mkdir -p ~/.config/systemd/user/foreman-plugins.service.d
printf '[Service]\nWorkingDirectory=%s\n' "$(cd ../foreman-plugins && pwd)" > ~/.config/systemd/user/foreman-plugins.service.d/cwd.conf
systemctl --user link "$PWD/systemd/foreman-plugins.service"
systemctl --user link "$PWD/systemd/foreman.service"
systemctl --user enable --now foreman.service
journalctl --user -u foreman -f   # its log
```

`foreman.service` names `foreman-plugins.service` in `Wants=`, so starting
serve starts the plugin host (`packages/foreman-plugins`). The plugin host is a
unit of its own so that serve's restarts, which stop every process in serve's
unit, leave it running; it reconnects when serve comes back. Link the plugin
unit before enabling serve: systemd ignores a `Wants=` it cannot find, without
an error.

A command you run in another process does not wake serve: serve reads its
change on the next poll. The rest of the command line is one-shot commands:

```bash
bun src/main.ts policy slots 1  # one agent at a time, to watch a change land
bun src/main.ts status          # one reading, printed
```

### Intake

`foreman intake <project> [words...]` hands what you want done to the project's
intake agent: a rung of the ladder, started in the project's checkout with that
rung's harness, model and thinking level (instructions in
`prompts/intake.md`). Choose the rung with `foreman policy intake <rung>`
(fleet default) or `foreman policy intake <rung> --project <project>`. Intake
refuses to start when the rung is disabled, or when its account is spent or on
break, and names the reason. It interviews you in its own terminal, then files
tasks at `open` with `foreman add` and never dispatches. A live intake terminal
of the project (label `fm.intake`) is sent the words instead of a new agent
starting. Its terminal has no fleet or task label, so the dispatcher never
reads it as a worker. The factory floor offers it as a "say" button on each
project card and in the top bar.

### Heavy commands

`foreman heavy [--label <text>] [--force] -- <command> [args...]` runs a heavy command (a
project's verify, a full test suite, a large build) when the machine has a slot
for it, and otherwise waits in line, printing its position and what runs
ahead. Every project and every agent on the machine can use it, so heavy runs
wait for each other instead of being killed for lack of memory. It exits with
the command's status and records the run's time and peak memory. A command
that last passed on the same tree (uncommitted edits included) does not run
again: it prints when it passed and exits 0; `--force` runs it anyway.
`foreman policy heavy-slots <n>` sets how many may run at once (default 1).
Design: `docs/heavy.md`.

What it starts by itself is the policy's to say; see above.

foreman opens workspaces in the session it is running in, so serve must
reach that hc server.

### The factory floor and the status page

serve also runs the UI server at `http://127.0.0.1:7341` (`FOREMAN_UI_PORT`
sets the port). The server listens on this machine only, and it refuses a
request that names a host it does not know. This stops a web page from
reaching it through DNS rebinding.

Two clients use it:

- **The factory floor**, a herdr-app mod in `packages/foreman-herdr/factory/`: every
  project as a summary card (its pipeline and editing open in a window), live,
  with the fleet controls, the quota meters
  and what needs you. Ctrl+wheel zooms it. Install the mods and the layouts into herdr-app's home and put it in a layout:

  ```bash
  packages/foreman-herdr/scripts/install-mods
  ```

  A layout block shows it with `"content": { "mod": "factory" }`; the `url`
  prop names another UI server.

- **The status page**, served at the address above: the fleet, the rows that
  need you with their actions, and one line per project.

The page can dispatch agents and land code, and it has no login. To use it
from a phone, reach it through [Tailscale](https://tailscale.com), which admits
only your own devices:

1. Serve the page over HTTPS to your tailnet:

   ```bash
   tailscale serve --bg --https=7443 http://127.0.0.1:7341
   ```

   `tailscale serve status` prints the address, for example
   `https://box.tailnet.ts.net:7443`.

2. Tell serve to accept that name, exactly as the address writes it (with no
   port when you serve on 443), in a drop-in for the unit:

   ```bash
   printf '[Service]\nEnvironment=FOREMAN_UI_HOSTS=box.tailnet.ts.net:7443\n' \
     > ~/.config/systemd/user/foreman.service.d/hosts.conf
   systemctl --user daemon-reload && systemctl --user restart foreman.service
   ```

   `FOREMAN_UI_HOSTS` takes several names, separated by commas.

3. Open the address on any device in your tailnet.

## Ports

`Fleet` (`src/fleet.ts`) is the whole multiplexer surface: open a task's
workspace, spawn an agent in it, read the roster, focus, close, notify.
`HerdrFleet` implements it over the herdr CLI. An amux plugin is a second
implementation, not a rewrite.

`Tracker` (`src/tracker.ts`) is the whole task-tracker surface. Another tracker
is another implementation of it; foreman's own records (`src/records.ts`) stay
in foreman's store. `docs/design/ports.md` lists
what to edit for another workflow.
