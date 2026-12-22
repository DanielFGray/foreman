# The heavy queue

`foreman heavy [--label <text>] -- <command> [args...]` runs a heavy command (a
project's verify, a full test suite, a large build) only when the machine has a
slot for it, and otherwise waits in line. It exists because memory is one pool
shared by every project and every agent on the machine: two heavy runs started
together can exhaust it, and the kernel then kills one of them. A run that
waits is never killed for lack of memory.

It works without `foreman serve`. Its state is lock files, and its records go
to foreman's own database.

## Terms

- **slot**: one place a heavy run may hold. There are N of them; N is the
  policy's `heavy.slots` (default 1).
- **ticket**: a file a waiter writes to take its place in line.
- **holder**: the facts about the run that holds a slot (working directory,
  process id, start time, command, label).
- **scope**: a cgroup the command runs in, made with `systemd-run --user
--scope`, so the kernel's own `memory.peak` measures the whole process tree.

## The slot rule

N comes from the policy file (`heavy: { slots: N }`). The operator changes it
with `foreman policy heavy-slots <n>`; nothing else writes it. A waiter reads N
again at each attempt, so a change applies to runs already waiting. Lowering N
does not stop a run that holds a slot above the new N; it only keeps that slot
from being taken again.

Each slot is a lock file under `${XDG_RUNTIME_DIR:-/tmp}`, taken with `flock`
without waiting. A child process (`flock` over a shell that waits on its
stdin) holds the lock. The lock ends when foreman closes the pipe or dies, and
the command never inherits the lock's descriptor, so a process the command
leaves running does not keep the slot.

When a slot starts, foreman reads the CPUs allowed to its own process and splits
that set into N disjoint shares, where N is the current slot count. It starts
the command with `taskset` on that slot's share. Child processes inherit this
scheduler affinity, so runtimes such as Bun, Node and Go size their worker pools
to the share. The assignment stays fixed for the run; idle slot CPUs stay idle.
The host must have at least as many allowed CPUs as slots. If it does not,
foreman reports an assignment error instead of starting an unpinned command.

Order is first in, first out. A waiter writes a ticket
(`foreman-heavy/queue/<millisecond stamp>-<pid>-<random>`) before its first
attempt, and only the oldest ticket whose process lives may try the slots. A
newcomer cannot pass a waiter, and a ticket of a dead process is skipped and
removed. The random suffix keeps tickets unique when several runs share one
process (check blocks inside `foreman serve`).

While it waits, a run prints to stderr its position and what holds each slot
(working directory, pid, start time, command, label), once, and again when
either changes.

## Nested calls

A heavy call inside a command that holds a slot runs at once, with no ticket,
no scope and no record. The command's environment carries `FOREMAN_HEAVY_HELD=1`
(and `HEAVY_RUN_LOCK_HELD=1`, below). A second scope would move the inner
processes out of the outer cgroup and the outer peak would read too low.

## Coexistence with the stopgap script

The operator's `heavy` script holds `${XDG_RUNTIME_DIR}/heavy-run.lock`. Slot 0
is that file. So a run of either holds slot 0 against the other, and with N=1
the two exclude each other exactly. With N above 1, slots 1 and up are
foreman's alone. A foreman run that holds slot 0 also writes the script's
`heavy-run.lock.holder` line, so the script's waiters say who holds it, and it
sets `HEAVY_RUN_LOCK_HELD=1` so a script call inside it runs at once. Foreman
honours that variable on entry the same way it honours its own. Foreman reads
the script's holder line for slot 0 when the lock is held by the script. Remove
the rule when the script is retired.

## Measuring the peak

The command runs as `systemd-run --user --scope --quiet -p MemoryAccounting=yes
--unit=foreman-heavy-<id> -- <command>`; `--scope` runs the command in place,
so stdio, the exit code and signals pass through. The scope's `memory.peak`
file is found from the unit name, and read every 250 ms and once more at exit,
keeping the largest, because the scope is removed when its last process exits.
Whether the user's service manager can make a scope is probed by running one,
not guessed from an exit code (which is the command's). Without one the command
runs directly and its peak is recorded as null.

The process exits with the command's status (a signal's 128 plus its number).
An interrupt ends the command with SIGTERM.

## Records

Every run that holds a slot writes one row to `heavy_runs` in the task store's
database, which foreman uses for its other records: start and end, exit status,
wall and waiting minutes, peak bytes (null with no scope), the tree and prefix it ran on
(a row without a prefix is never reused),
whether it is a reuse (below), working directory,
the project (the checkout holding the directory), the task (when the directory
is a foreman task's worktree), the command and the label. A failed write is
logged and never changes the command's exit status. Unlike the runs, charges and
parks, a heavy run belongs to no task unless it ran in one's worktree, so its
`task` is optional.

## Reusing a green run

A run is not repeated on a tree it already passed on. Before it takes a ticket,
`foreman heavy` builds the **tree** of its working directory: git's tree hash of
the committed files with uncommitted and untracked edits applied (ignored files
left out), made through a temporary index so the checkout's own index is never
written (`Repository.treeOf`). Each run records that tree and its **prefix**,
the directory's path within its checkout (`git rev-parse --show-prefix`). One
tree holds many directories, so a green run counts only for the same prefix:
`bun run test:unit` in one package says nothing about another's. When the last
real run of the same command on the same tree and prefix, in a checkout of the
same repository, exited 0, the new run
prints when and where it passed, records a row with `reused = 1`, and exits 0
without waiting for a slot. A red last run always runs again, so a flaky pass
cannot hide a later failure. `--force` runs the command anyway. A nested call
(inside a held slot) never reuses.

`./scripts/verify` and `scripts/verify` count as one command. The landing's
verify asks the same question of the merged tree in the proving ground: when
the trunk has not moved, that tree equals the branch's, so a branch whose
author ran verify on it lands without a second run. The flake retry and the
baseline run apply only to a run that happened, never to a reuse.

A reuse row ran nothing: `recentHeavyRuns`, and so the floor's estimates,
read only rows with `reused = 0`.

## What the floor reads

`heavyReading` (`src/heavy-queue.ts`) reads the holders and the tickets, and
`recentHeavyRuns` the records; `viewOf` (`src/heavy.ts`) joins them into the
`heavy` field of the `Factory` view: `{ slots, running, waiting, commands }`.
`commands` gives each command's newest runs as a count, the p50 wall time and
the largest peak, which is what the operator reads before raising N. A holder
or waiter whose process is dead is left out. The reading comes with each
published reading, not on its own timer.

## Check blocks

A check block with `heavy: true` runs its command through the same queue code
inside the dispatcher (no `foreman heavy` process): it takes a ticket, waits
for a slot, and runs each execution of the command (the first, the flake retry,
the baseline) in the scope with the held-slot environment. See
`docs/command-blocks.md`.

## Known limits

- A command that leaves a process running after foreman is killed with SIGKILL
  keeps running outside any slot; the slot is released as soon as foreman dies.
- The peak is sampled, not trapped: growth in the last 250 ms before the scope
  vanishes can be missed.
- Only this host is covered. `docs/design/remote-heavy.md` is the design for more.
