# The reactive dispatcher: inputs and their change signals

Status: proposal, for the operator's decisions at the end.
This is the design pass the rewrite waits on. It changes no code.

## The problem

The run loop in `src/dispatcher/service.ts` does this forever: run one tick,
then race a sleep of `pollInterval` against the wake queue. A tick reads every
input, acts, and publishes one `FleetState`. A change on disk therefore reaches
a reader after one sleep and one tick: 10 s plus about 6 s on the live machine.
The factory floor sees it 3 to 19 s late. Each `Factory` value is about
387 KB and the UI server sends it on every set of the readings ref, changed or not.

Terms, each defined once:

- **Input**: one source the dispatcher reads. Examples: the policy file, the
  task store, hc's terminals, one project's git checkout.
- **Reading**: the last value read from one input, with the time it was read.
- **Signal**: a cheap event that says an input changed. It carries no data.
- **Reaction**: what the dispatcher does after a signal: re-read the inputs
  that changed, recompute, publish, and (when the policy says `running`) act.
- **Tick**: today's reaction. It reads every input every time.
- **Safety poll**: a reaction on a long timer that re-reads every input, so a
  missed signal costs delay and never correctness.

## What a tick costs today (measured)

Measured on the live machine on 2026-12-08, when the project set came from
herdr-app's open spaces (it now comes from the policy registry, so the `hc
spaces` row and the per-space resolution below no longer occur): 33 open spaces, 21 projects, 38
live terminals, 38 claimed tasks, 1336 ready tasks, 884 placements. Each time
is the median of 8 runs of the same read in isolation, with `foreman serve`
running beside it (load about 1). Task store reads ran on a `.backup` copy of
the store. Nothing was written to the live store or to `~/.config/foreman`.

How the tick's time was found. The journal shows no tick timing: it shows
restarts only. `foreman.jsonl` shows none either, and there are no spans yet
(ts-f531a2). The only trace is `observedAt` in `state.json`: three values
15.8 s apart, which is 10 s of sleep plus a tick of 5.8 s. The rest comes from
timing each read in isolation, a CPU profile of one `foreman status` (a
one-shot command that runs the same observation), `strace -e execve` on that
command, and a sampler of `/proc/<serve pid>/task/*/children` over 34 s of the
live service (two ticks). The sampler undercounts very short processes, so its
counts are lower bounds.

A tick reads the world in three steps. `observe` runs twice (once before the
acting passes, once before `fill`). `interpret` runs once and adds the columns
a person reads. A quota probe runs beside `observe`.

| Input                                                             | How it is read                                                                                                                                                                                                                 | Calls per tick                            | Time per tick                                   |
| ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------- | ----------------------------------------------- |
| hc roster                                                         | two `hc connect` processes running `terminal.list` (foreman's terminals, then live ones), 50 ms each. The tick makes no per-terminal `hc get`.                                                                                 | 2 per `observe` = 4                       | 0.2 s                                           |
| hc terminals for power                                            | one more `terminal.list` in `interpret`                                                                                                                                                                                        | 1                                         | 0.06 s                                          |
| hc spaces                                                         | `doc.get herdr-app` through `hc connect`, 1 ms                                                                                                                                                                                 | 1 per project resolution                  | under 0.01 s                                    |
| Project set                                                       | one `git rev-parse --git-common-dir` per space (33), concurrent                                                                                                                                                                | 1 resolution per `observe` = 2            | 0.06 s                                          |
| **GitHub repo of each project (`repoOf`)**                        | **a full project resolution (33 `git rev-parse`) plus a full roster (2 `hc connect`) for each project, before it looks at its cache; some projects then run `gh repo view` again (the sampler saw it about 4 times per tick)** | **21 (once per project, in `interpret`)** | **about 2.7 s, derived: 21 x (28 ms + 102 ms)** |
| Checkout state                                                    | `git status --porcelain -z --untracked-files=all` and `git rev-parse HEAD` per project, 3 ms each                                                                                                                              | 21 projects x 2 `observe`                 | 0.18 s                                          |
| Checkout hold                                                     | `isFree`: `git symbolic-ref` and more, per project                                                                                                                                                                             | 21 x 2                                    | 0.05 s                                          |
| Branches                                                          | `git for-each-ref` per project, 6 ms each                                                                                                                                                                                      | 21 x 2                                    | 0.24 s                                          |
| Landing targets, branch merged checks                             | `git rev-parse --verify`, `for-each-ref --merged`, `rev-list`, `merge-tree` for a few projects and branches                                                                                                                    | a few dozen                               | not timed alone                                 |
| Task store: claimed tasks                                         | `records.claimedEverywhere`: `tracker.list({status, type})`, which reads every task row and filters by status after decoding (7985 tasks, 38 kept)                                                                             | 2                                         | 1.3 s (0.65 s each)                             |
| Task store: queue                                                 | `records.ready`, 1336 rows                                                                                                                                                                                                     | 2                                         | 0.08 s                                          |
| Task store: epics                                                 | `records.epicsOver`                                                                                                                                                                                                            | 2                                         | 0.2 s                                           |
| Task store: landed                                                | `records.landed` for each project                                                                                                                                                                                              | 21                                        | 0.11 s                                          |
| Task store: per worker                                            | `records.lookup` per roster worker                                                                                                                                                                                             | 38 x 2                                    | under 0.02 s                                    |
| Registry (ladder, reviewers)                                      | two small SQL reads in the same store                                                                                                                                                                                          | 1                                         | under 0.01 s                                    |
| Policy, pipelines, commands, prompts                              | local files                                                                                                                                                                                                                    | 2                                         | under 0.01 s                                    |
| Factory extras (UI server, after the tick)                        | `blockedTasks` (165 ms) and `heavyReading` (0.1 ms), per set of the readings ref                                                                                                                                               | per reading                               | 0.17 s                                          |
| Quotas                                                            | one probe per provider (HTTP, and `codex app-server`); `foreman quota` took 0.89 s, run once                                                                                                                                   | 1 per tick, forked beside `observe`       | 0.9 s, hidden behind `observe`                  |
| Power (`/proc`)                                                   | `machine.power`: one pass over `/proc`, PSS per counted process                                                                                                                                                                | 1                                         | 0.04 s                                          |
| Tick passes that act (settle, tidy, reclaim, recover, fire, fill) | git, hc and store writes, only when the policy is `running`                                                                                                                                                                    | 1                                         | not timed (no safe way to run them)             |

Sum of the timed rows: about 5.2 s, against a measured tick of about 5.8 s.
The sum leaves out the acting passes and the repeated `gh repo view` calls,
which were not timed. The rest is `dispatchFrom` over the queue and Effect
overhead.

What the numbers say:

1. **`repoOf` is the biggest single cost, and it is a bug.** In
   `src/github-tracker.ts` (`checkoutRepos`), the cache is looked up only after
   `ours` and `fleet.roster` have run. `interpret` calls it once for
   each project, in sequence. That is about 540 `git rev-parse` processes and
   40 `hc connect` processes per tick (sampler counts) for a result that never
   changes for a given checkout. It is about 45% of the tick.
2. **The cost is process spawns.** The CPU profile of one `foreman status`
   spends 2.7 s of 6.8 s CPU in `spawn` itself and a further 1.7 s in stream
   and child-process plumbing. A tick starts about 1000 child processes (sampled
   per tick: about 540 `git rev-parse`, 75 `git status`, 75 `git for-each-ref`,
   65 `hc connect`, 75 `git symbolic-ref`). Each spawn costs the main thread
   about 3 ms.
3. **The task store is the next cost, and it is also a cheap fix.**
   `claimedEverywhere` takes 0.65 s for 38 rows, while `ready` takes 38 ms for
   1336 rows. In `packages/tasks/src/store.ts`, `list` puts `project`, `type`,
   `parent` and labels in the SQL `WHERE` but filters `status` after decoding,
   "so an epic is listed under the status a reader is shown". For a task the
   stored status is the shown status, so `list({ status: "in_progress",
type: "task" })` decodes all 7985 task rows (4596 done, 937 canceled) to
   keep 38. Pushing `status` into the SQL for `type = 'task'` should cut it by
   most of 1.3 s per tick. Not changed or re-measured here; it is a hypothesis
   from the code, supported by the 562 ms the same query takes alone.
4. **hc and git per project are cheap.** One `terminal.list` call is 50 ms. `git status` is
   2 to 4 ms in every project. These are not the reason to rewrite, but
   they are the reason each reaction must read only what changed: 21 projects
   times several spawns each adds up to hundreds of spawns.
5. **Quotas and power do not matter to latency.** The probe runs beside
   `observe`. Power is 40 ms. They matter for cadence (below).
6. **The Factory value arrives about 3 s after its `observedAt`** (ts-62a9db
   log). `interpret` stamps `observedAt` before `repoOf`, the terminals read and
   power run, so most of that 3 s is the rest of `interpret`, mostly `repoOf`.
   `blockedTasks` is 165 ms and `heavyReading` is 0.1 ms, so they are not the
   cause. The UI server also sends the whole value on every set of the ref.

## Rules this changes

Each new rule below conflicts with text that stands today. Where the design
wins, the old text must be edited when the rewrite lands. Listed here so none is
missed.

1. **Quota is read every tick** (`docs/design/accounts.md`, "Read once per tick", and the
   comment in `reading.ts`: a running fleet probes every tick, so no dispatch is
   decided from a reading a tick kept). Decision 6 reads quota every 5 minutes.
   The design wins: the gate already treats unreadable as not spent, and a wall
   probes at once. Old text stands in `docs/design/accounts.md` "The allowance gate" and in `reading.ts`.
2. **Checkout state is read every tick** ("read every tick, so a project frees
   itself the moment the cause clears", `isFree`). Decision 5 polls dirty paths
   every 30 s. A dispatch re-reads the gate (rule 9 of decision 2), so the
   hold still clears and still guards. Old text stands in `docs/design/checkout.md`.
3. **"Foreman remembers nothing between ticks"** (`service.ts` doc comment,
   `AGENTS.md` "Status" and `docs/design/tick.md` "Schedules"). A kept reading is memory. It is a
   cache that the world rebuilds: it is empty at start and every input is
   re-read on the safety poll. The world is still authoritative. The comment
   and the sentence must say so.
4. **`observedAt` is when the dispatcher last read the world** (`docs/design/front-ends.md`,
   "Every reading carries `observedAt`"). It becomes the oldest `readAt` of
   the inputs a reading was built from, and each input carries its own.
5. **The pipeline simulator** says landings and checks "wait for the next tick,
   one poll interval after the tick before" (`pipeline-simulate.ts`,
   `docs/design/front-ends.md`). With signals a step waits for the next reaction,
   which is the debounce, not `pollSeconds`. The simulator's `pollSeconds`
   input then models only the safety poll. This is a change to the simulator,
   not only to a sentence.
6. **A command in another process does not wake the dispatcher** (`docs/design/tick.md`,
   "wake queue"). With a store signal it does, for anything it writes to the
   store, policy or pipelines. Only a git or working-tree change by hand waits
   for the poll.
7. **Landings are serialised by one fiber** stays true, and is rule 1 of
   decision 2.

## Decision 1: the per-input reading type

Options:

- A. One `Ref` per input, each holding that input's value and the time it was
  read. A pure function `interpret(readings)` builds the `FleetState`.
- B. One `Ref` holding the whole `Observation`, with a flag per field for
  whether it is stale.
- C. Keep one `observe` and make each part skip its work when a cache is fresh.

Recommendation: A. It is the shape the operator approved in ep-236a1b. B and C
keep one function that reads everything, which is the thing that makes a signal
unable to be narrow.

The inputs, and what each holds:

| Input       | Holds                                                                                                | Read by                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| `policy`    | policy, `policyError`                                                                                | `readPolicy`                                                |
| `drawings`  | pipelines, commands, instruction files                                                               | `readPipelines`, `readCommandKinds`, `prompts.instructions` |
| `store`     | ladder and reviewers, ready queue, claimed tasks, epics, landed rows, last run starts, blocked tasks | `Registry`, `Records`                                       |
| `terminals` | roster (all terminals with labels, status, `status_ms`)                                              | `fleet.roster`                                              |
| `git`       | per project: head, changes, held reason, branches, landing targets, worktree contents                | `Repository`                                                |
| `repos`     | the GitHub repo of each checkout                                                                     | `gh repo view`, read once per checkout and kept             |
| `quota`     | each provider's allowance                                                                            | `Quota`                                                     |
| `power`     | memory and per-terminal PSS                                                                          | `Machine`                                                   |

`interpret` today also reads: `records.landed`, `records.show` per branch,
`repository.holdsWork` per candidate, `repoOf`, `fleet.terminals` and
`machine.power`. Each of these moves into the input that owns it, so
`interpret` becomes a function of values and does no I/O. That is the main
cost of the rewrite and it is the part that must be reviewed.

Each reading carries its own `readAt`. The published reading keeps
`observedAt` as the oldest `readAt` among the inputs the reading was built
from, so "a working fleet and a wedged one look different" still holds. It also
carries `readAt` per input, which tells a reader which input is stale.

The pure part is also the testable part. A new `interpret` of
`(policy, drawings, store, terminals, git, repos, quota, power)` can be tested
with plain values.

## Decision 2: how a signal becomes a reaction

Rules:

1. One reaction runs at a time, on one fiber. Settle (landing, then checks),
   tidy, reclaim, recover, fire and fill keep their order and stay on that
   fiber. A signal never runs an acting pass itself. This keeps the rule in
   `AGENTS.md` that landings and checks are serialised by the dispatcher's one fiber.
2. A signal adds its input's name to a **pending set**. The reaction loop
   waits for the set to be non-empty.
3. **Debounce**: after the first signal, the loop waits 200 ms for more, but
   not more than 1 s after the first (so a steady stream cannot starve it).
   Then it takes the whole set at once.
4. **Minimum gap**: the loop waits at least 1 s after a reaction ends before it
   starts another. Task writes from the running agents (two or three slots) and from the
   operator, and hc `status` events, can arrive without pause; the gap caps the work at one reaction per second.
5. The reaction re-reads only the inputs in the set, concurrently, then
   interprets and publishes. If the policy is `running` it acts, using the
   readings it just built (a snapshot of immutable values).
6. **Acts say what they dirtied.** Each acting pass returns which inputs it
   changed (store, git, terminals). The reaction re-reads exactly those before
   `fill`, which replaces today's second `observe`. It does not wait for the
   file watcher to echo the dispatcher's own writes.
7. The safety poll puts every input in the set on a timer (decision 8).
8. An input that fails to read keeps its last reading, marked stale in its
   `readAt`. A stale reading is shown and never acted on: a pass that needs
   it (landing needs `git`, dispatch needs `terminals` and `store`) waits for
   a fresh read. This is today's fail-closed rule (a tracker that did not
   answer leaves the project set), applied per input.
9. **An act re-reads the gate that guards it.** A reading may be 30 s old
   (dirty paths) or 5 min old (quota). Before a dispatch into the operator's
   checkout, the act re-reads `changes` and `isFree` for that one project
   (about 3 ms), because a dispatch needs a clean tree and a stale reading
   could start an agent on a dirty one. Landing already asks the same
   question again inside `mergeBatch`. Quota is the exception (decision 6).
10. A reaction whose recomputed `FleetState` equals the published one publishes
    nothing (see decision 10).

Policy changes keep the fast path that exists now: the watcher publishes the
policy slice at once, then signals. With rule 5 the slice would instead go
through the reaction with a 200 ms debounce. The recommendation is to keep the
existing at-once publish of `policy` for the operator's click and let the
reaction do the rest.

## Decision 3: the task store's change signal

Options:

- A. Watch the directory `~/.tasks/` for changes to `tasks.db` and `tasks.db-wal`.
- B. Poll `PRAGMA data_version` on a connection, every 250 ms. It changes
  when another connection commits.
- C. A command: `tasks` tells the dispatcher after each write.

Evidence:

- The store is in WAL mode. Commits append to `tasks.db-wal`. The main file
  changes only at a checkpoint. A watch on `tasks.db` alone would miss most
  commits. The `-wal` file was 0 bytes right after a checkpoint, so a size
  check is not enough; a modify event is.
- `PRAGMA data_version` works. On a scratch copy, a read-only connection saw
  the value go 2, 3, 4 across two commits by another connection. A read costs
  about 2 microseconds (1000 reads in 2 ms).
- The commit rate on the live store was 0 in a quiet minute (60 s, 50 ms
  polling, read-only). That is one sample; the rate while agents work is
  not measured. The minimum gap in decision 2 bounds the work either way.
- A directory watch sees both kinds of commit. On a scratch copy in WAL mode,
  `inotifywait` showed `MODIFY tasks.db-wal` for each commit and `MODIFY
tasks.db` for a checkpoint.
- The `tasks` CLI is used by every agent and by hand. A command (C) would
  need every writer to call it, and any writer that forgot it would be missed.
  `docs/design/tick.md` says a command in another process does not wake the dispatcher
  and that the world is the only channel. C breaks that.
- The registry (ladder, reviewers) is in the same file, so its changes
  arrive through the same signal. The registry needs no input of its own:
  it is part of `store`, and ts-b49192 is already done in that shape.

Recommendation: A, as a watch on the directory filtered to the two file names.
It is the shape `watchPolicy` already uses, so there is one pattern for file
signals. A replaced file (restore from backup) is a create or move event on the
directory; that case was not tested. B is the fallback if inotify limits bite. In both, the
dispatcher's own writes also signal; the debounce and the "acts say what they
dirtied" rule absorb them, and a reaction that acts on nothing writes nothing,
so it does not loop.

Cost of the signal being coarse: any commit by any project wakes it, and the
store read is 0.8 s today. The first slice below makes that cheaper.

## Decision 4: what `hc events` gives, and what still needs `terminal.list`

Source: the ts-5573d3 report, plus a probe on 2026-12-08 on the live hc.

- `hc events --json` prints one snapshot line first (`seq`, and every matching
  terminal with labels, status, `status_ms`, `cwd`, `argv`), then one JSON
  line per fact change, then a `heartbeat` every 15 s. Observed fact types in
  the probe: `status`. The report lists `created`, `labels`, `foreground`,
  `finished` (with exit code and reason), `status`, `turn`, `title`, `removed`,
  `lost`, `restarted`, `keep`, `doc`. A slow subscriber gets a `missed` line
  and a fresh snapshot.
- Filters: `--terminal`, `--children-of`, `--label K=V`, `--doc NAME`.
  `--doc NAME` gives changes to an hc document. Foreman reads none: the
  project set is the registry in the policy file, not herdr-app's layout. With
  only `--doc`, the snapshot has no terminals.
- The fleet roster needs foreman's terminals and also live hand terminals
  (a task label and no fleet label). hc matches labels by equality only, so
  one `--label` filter cannot express "has `fm.task`". The stream must be
  unfiltered, or two streams are needed. The volume is low: four events in 30 s on a machine with 38 live
  terminals. In that probe, `--doc herdr-app` produced no `doc` event (the
  document did not change in the window), so the `doc` event is from the
  report, not observed.

Options:

- A. Use events as **signals only**. Any fact event for a terminal, and any
  `doc` event, puts `terminals` in the pending set. The reaction re-reads with
  the same `terminal.list` calls as today.
- B. Use events as **data**: fold each event into the roster.

Recommendation: A. The roster is built from a full terminal record
(`workersOf`), joined across foreman and hand terminals, and the report found
that a `keep` shell is a state `terminal.list` does not flag. Folding deltas
means a second implementation of that join, and a missed event gives a wrong
roster until the next snapshot. A costs about 100 ms per reaction for the
`terminal.list` calls and cannot drift. A burst of `status` events is one
reaction by the debounce.

What `terminal.list` still gives that events do not: the first read at start, the read
after a `missed`, the read after the events process restarts, and the safety
poll. The events process is one long-lived child. If it exits, restart it
after a short wait, and put `terminals` in the pending set when it comes back.

Cost: one fiber that spawns `hc events --json`, decodes lines, and offers a
signal; about 40 lines, plus a test on a scripted process spawner (as
`hc.wait.test.ts` does).

The reaction reads the roster with two `terminal.list` calls over `hc connect`
today (the CLI `hc ls` is a different, smaller view). Both
return the same server-side list; they can be one call with the hand-terminal
filter done in process. This saves 50 ms and is not needed first.

## Decision 5: git

Question: does anything signal a checkout change?

- Branch and ref changes: yes. `HEAD`, `refs/heads/**` and `packed-refs`
  change when a branch is cut, a commit lands, or the operator switches
  branch. Worktrees keep their `HEAD` in `.git/worktrees/<name>/`. A watch on
  `.git/HEAD`, `.git/refs/heads` and `.git/packed-refs` per project (21
  projects, three paths) signals these. This is inotify on a directory
  recursively; it needs the watcher to be recursive on Linux, and the inotify
  watch limit must hold (21 x a few dozen directories is far below the
  default). A landing the dispatcher itself makes also fires it.
- Uncommitted changes in a working tree: no. An edit to a file touches
  nothing under `.git`. Only a watch on the working tree itself would signal
  it, and that watches thousands of directories per project. Not worth it.
  `isFree` and `changes` decide whether a project is `dirty` or held, so they
  must be re-read on a timer.
- Foreman's own acts (a worktree created, a branch landed) are known to the
  dispatcher already: they are the "acts say what they dirtied" rule.

Recommendation: two lanes.

- A fast signal for refs, by watching `.git/HEAD` and `.git/refs` per project
  (if the recursive watch proves reliable; otherwise skip it). It re-reads that
  project's `branches`, `head` and `isFree` only.
- A timer for `changes` (dirty paths) per project: every 30 s, per project,
  staggered. Each read is 2 to 4 ms of git, but it is a process spawn, and 21
  of them at once is the burst seen in the profile.

And first: stop re-resolving the project set. `repoOf` and `observe` both
resolve it from scratch. Resolve it once per reaction from the policy file's
registry and cache `git rev-parse --git-common-dir` per folder for the
life of the process (a folder's checkout does not change). That alone removes
about 500 spawns per tick.

The `repos` input (`gh repo view`) needs no signal: read once per checkout and
keep it. Today a miss (no GitHub remote) may be re-asked; the cache must also
keep a "none" answer.

## Decision 6: quotas' cadence

Status: the five-minute cadence is built. `coding-plan-usage` reads each provider
when its reading is due, and a tick uses the reading there is
(`docs/design/accounts.md`, "The allowance gate"). The text below is the earlier
analysis.

Evidence: `docs/design/accounts.md` says an allowance moves on the order of hours. The tick
probes every provider on every tick (every 16 s today); one probe round takes
0.9 s and calls the network, and `codex app-server` is spawned each time. The
10 s poll was never the right cadence for it.

Options: every 60 s, every 5 min, or on demand only.

Recommendation: every 5 minutes, plus an immediate probe when a run ends
`walled` (a usage wall is the one fact that says the allowance changed) and
when the operator runs `foreman quota` against serve. The gate reads the last
reading, as it does now, and the reading carries its `readAt`. A probe never
blocks a reaction: it runs on its own fiber, writes its reading, and signals
`quota`. The gate already treats an unreadable provider as not spent, so a
stale reading cannot stop the fleet. The one exception is a usage wall on an
unreadable account, which holds it for a window (`docs/design/accounts.md`,
"A usage wall on an account with no readable quota holds the account").

## Decision 7: power (`/proc`) cadence

Evidence: `machine.power` costs 40 ms, reads `/proc`, and its figures are hints
that never gate a dispatch (`docs/design/front-ends.md`). It needs the terminals' process ids,
so it depends on the `terminals` reading.

Recommendation: its own timer, every 15 s, always on. A reader of
`state.json` (the herdr-app pane) cannot be detected, so the timer cannot wait
for a subscriber. The floor shows power on each line card (`factory.ts` puts
`reading.power` in the `Factory` value; `card.power` carries RAM and CPU), so
power stays in `Factory` and each power sample causes one `Factory` send. At
15 s that is 387 KB four times a minute, which is fine on a local socket. The
timer writes the `power` slice of the published reading and does not run
`interpret`. Power history samples (the graph) are taken on this timer, which
makes the graph's time axis honest; today they follow the tick.

This is the one input the published reading can take without a full
recompute, so it is also a first test of a sliced publish.

## Decision 8: the safety poll interval

The poll exists to catch a missed signal: a lost inotify event, an events
process that died, a one-shot command in another process that changed the
world by a route with no signal (a `git checkout` in a worktree, an edit to
a working tree).

Options: 60 s (the outline), 5 min, or per input.

Recommendation: per input, each as a timer that puts that input in the pending
set. `store` and `terminals` 60 s (they have signals, so the poll is a net).
`git` `changes` 30 s (it has no signal). `policy`, `drawings` 60 s (they have
signals). `quota` 5 min (decision 6). `power` 15 s (decision 7). The value is
a setting (`pollSeconds` stays as the base for the full poll), so
the operator can lengthen it. A full-poll reaction is the same code as any
other reaction with every input in the set; that is also how `tick` stays for
tests and one-shot commands.

Because the poll is the correctness path and signals are the speed path, a
test must prove each signal is not needed for correctness: run a world with
signals cut and see the poll still lands the change (decision 11).

## Decision 9: the registry (ts-b49192)

Already done in the shape this design needs: each tick reads the ladder and
reviewers from `Registry`, an unusable ladder holds every open project with a
reason, and nothing is cached. In the new shape it is part of the `store`
input: one signal (the store file), one small read. The operator-side decision
recorded there stands: an unusable ladder halts the whole tick except the
publish, landing included, because pipeline validation depends on rung offers.
A proposal to make validation independent of them is filed and is independent
of this design.

Nothing else is needed from the registry. Do not give it its own input or its
own signal: it is the same file.

## Decision 10: the published reading's size

Evidence: `state.json` is about 410 KB. By key: `placements` 300 KB (884 rows,
about 330 bytes each, from `column`, `gates`, `key`, `label`, `node`,
`parent`, `pr`, `project`, `runs`, `stands`, `startedAt`, `state`, `terminal`,
`url`, `via`), `rows` 70 KB, `power` 19 KB, `epics` 15 KB, `landed` 12 KB.
The `Factory` stream recomputes its value on every set of the readings ref and
sends it whole; a reading that did not change is still sent. The floor renders
in 28 ms and parses a value in 8 to 25 ms (ts-62a9db log), so the client side
is not the cost.

Options:

- A. Send the whole value, but only when it differs from the last one sent.
- B. Send a delta (a patch) per change.
- C. Split the stream by input: `power` on its own stream, placements per
  project.

Recommendation: A first. Once a reaction runs only when something changed,
and `power` is published every 15 s, the stream sends at most a few times a
minute plus once per real change. 387 KB a few times a minute over a local socket is
fine. The cheap dedupe is a structural equality check on the published value
before `SubscriptionRef.set`, excluding `observedAt` and `readAt`. B is a
contract change for the floor and the status page (they hold the last value
and would apply patches); do it only if the measured bandwidth hurts after A.
C is the natural cut if B is ever needed, because placements are 75% of the
size: send placements per project, since most reactions touch one project.

Power is part of the `Factory` value, so it changes the value every sample and
defeats the dedupe in A. That is why the power timer is 15 s. If the send rate
hurts, the clean cut is a separate stream for `power` (a contract change for
the floor), not removing it from `Factory`.

## Decision 11: how the integration tests drive events instead of ticks

Today `src/dispatcher.integration.test.ts` (about 5000 lines, about 160 cases)
builds a scripted world: fake `Fleet`, `Tracker`, `Repository`, `Records`
layers, then calls `dispatcher.tick` and asserts on the world and on the
published reading. Two cases drive `dispatcher.run` with a scripted
`codeMoved`.

Recommendation:

- `tick` stays, and means "a reaction with every input in the set". The 160
  existing cases do not change. This is the compatibility that is real
  (the safety poll and one-shot commands use it), not a shim.
- Add `react(inputs)`: one reaction for a given set. The signal sources are
  services: `Signals` with a `stream: Stream<InputName>`, built by the host
  from the file watchers and the hc events process. Tests provide a
  `Signals` layer backed by a `Queue` the test offers into.
- The loop is `Signals.stream` -> pending set -> debounce -> `react`. The
  debounce and the minimum gap use `Clock`, so the test uses `TestClock` and
  runs a burst deterministically.
- The new cases, each with a counting fake so "re-reads only that input" is
  checked as a call count:
  1. A `store` signal calls `Records` and does not call `fleet.roster` or any
     `Repository` method.
  2. A `terminals` signal calls the roster and does not call `Records.ready`.
  3. Ten signals inside 200 ms make one reaction.
  4. A signal during a reaction makes the next reaction after it, not a
     concurrent one (the fake blocks inside `settle`).
  5. An act that writes the store makes `fill` read the store again without a
     signal.
  6. With every `Signals` stream silent, the safety poll alone lands a change.
  7. A failed read of one input keeps its last reading and marks it stale; the
     other inputs still publish.
  8. A reaction that changes nothing publishes nothing.
- The watchers (`tasks.db` directory, `.git`, `hc events`) are I/O code and are
  thin by design: one function from a name to a stream. Test them on a scratch
  directory (a write fires one signal) and on a scripted process spawner (the
  `hc.wait.test.ts` pattern). The part that is hard to test without them is
  the recursive `.git` watch; it needs a real temporary repository.

This is the refactor that makes the I/O part testable: sources become a
`Signals` service, and the loop becomes a function of a stream.

## Which slice first

The tracer bullet is one thin path from a real change to the floor. Three
slices, in order. Each is useful alone.

**Slice 0: two bug fixes that shrink the tick (no signals).** They are bug
fixes, not part of the reactive design, and do not wait for its decisions.

- 0a. `repoOf` re-resolves the project set before it checks its cache.
  About 20 lines in `checkoutRepos` and its caller in `interpret`: check the
  per-directory cache first, and resolve the project set once per reading.
  Regression test: the number of `fleet.roster` and `checkoutOf` calls in one
  tick does not grow with the number of projects. Removes about 2.7 s and
  about 500 processes per tick.
- 0b. `list` in `packages/tasks/src/store.ts` filters `status` after decoding
  every task row. Push `status` into the `WHERE` for `type = 'task'`. A few
  lines plus a test that a list by status decodes only that status. Expected
  to remove most of 1.3 s per tick (decision-free; check by re-timing).
- Together the tick should fall from about 5.8 s to about 1.8 s, and the
  floor's lag from 3 to 19 s to about 2 to 12 s.

**Slice 1: signals wake the existing tick (the tracer bullet: one thin path
from a real change to the floor).**

- Build: the store-directory watch, the `hc events` fiber, a debounce of 200 ms
  and a minimum gap of 1 s, and a safety poll of 60 s. The reaction is still
  the whole tick. Reuse `nudge` as the signal sink; the pending set and
  `react(inputs)` come with slice 2.
- Cost: about 150 lines (two watchers, one process fiber, the debounce) and the
  tests in decision 11 that do not need `react` (cases 3, 4, 6).
- Gain: the 10 s sleep leaves the path. A change reaches the floor in the debounce plus
  one tick: about 0.2 s plus 2 to 3 s after slice 0 (the tick is then 2 to 3 s). Worst case
  falls from 19 s to about 3 to 4 s. The risk: while agents write the store (two or three slots,
  each logging often), ticks can run back to back at the minimum gap. Today's poll leaves 10 s between ticks, so a 1 s gap can raise the load
  tenfold. Slice 1 must ship with the gap and the dedupe of decision 10 (a
  reaction that changed nothing publishes nothing), or it makes the load worse.

**Slice 2: split the reading, tasks store first (ts-fd81a1, ts-843aec).**

- Build: the `Input<A>` module, `interpret` as a pure function, and the `store`
  input with its own re-read. Then `terminals`, then `git`.
- Cost: the largest by far. `interpret` and `observe` do I/O in ten places that
  must move. Plan one input per commit.
- Gain: a store change costs about 0.8 s instead of 3 s, and a terminals
  change about 0.2 s. This is the end state the operator approved.
- Why `store` first: it is the largest single read (0.8 s per read) and the
  signal that fires most.

I recommend slice 0 now (0a and 0b), slice 1 next as the tracer bullet, and slice 2 after the first two are
measured on the live machine: the speed they give may be enough that the
operator wants fewer inputs split.

## Decisions for the operator

1. Do slice 0 now (0a: `repoOf` cache order; 0b: filter task status in SQL),
   before and apart from the rest? Recommended: yes. 0b is in `packages/tasks`.
2. Reading type: one `Ref` per input with its own `readAt`, and `interpret`
   made a pure function (option A of decision 1)?
   Recommended: yes.
3. Debounce 200 ms (at most 1 s), minimum gap 1 s between reactions?
   Recommended: yes; make both settings.
4. The task store signal is a watch on `tasks.db` and `tasks.db-wal`, not a
   command from `tasks`?
   Recommended: yes.
5. `hc events` is a signal only, and the reaction re-reads with `terminal.list`?
   Recommended: yes.
6. Git: watch refs and `HEAD` per project, and poll dirty paths every 30 s?
   Recommended: yes, but the ref watch is optional and can wait for slice 2.
7. Quotas: probe every 5 minutes and on a usage wall, on their own fiber?
   Recommended: yes.
8. Power: its own 15 s timer, still part of the `Factory` value?
   Recommended: yes.
9. Safety poll per input: store and terminals 60 s, dirty paths 30 s, quota
   5 min, power 15 s? Recommended: yes.
10. Registry: no input of its own, part of `store`?
    Recommended: yes.
11. Accept the rule changes listed in "Rules this changes" (quota and dirty
    paths no longer read every tick; kept readings as a cache; simulator timing)?
    Recommended: yes, and edit the design record that holds the rule when each slice lands.
12. Published reading: send the whole value only when it changed; no deltas
    yet? Recommended: yes.
13. Tests: keep `tick` as "react with every input", add `react(inputs)` and a
    `Signals` service driven by a queue and `TestClock`?
    Recommended: yes.
14. Accept the rule changes listed in "Rules this changes" (quota and dirty
    paths no longer read every tick; kept readings as a cache; simulator timing)?
    Recommended: yes, and edit the design record that holds the rule when each slice lands.
15. Order: slice 0, then slice 1 (the tracer bullet), then slice 2 with the
    store input first?
    Recommended: yes.
16. Accept the rule changes listed in "Rules this changes" (quota and dirty
    paths no longer read every tick; kept readings as a cache; simulator timing)?
    Recommended: yes, and edit the design record that holds the rule when each slice lands.
