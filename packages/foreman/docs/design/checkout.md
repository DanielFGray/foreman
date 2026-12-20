# The operator's checkout, onboarding and worktree setup

## The operator's checkout is shared, so it is asked about

Every task with a local landing ends by landing on its target, the branch its
land's `onto` names, else the branch the project's main checkout has out, and a
direct task commits there from the start: the checkout is the one the operator
edits in. A pull-request landing merges into the target on the remote instead, and the
operator's checkout takes it by its own pull. `Repository.isFree` is the dispatch gate: a project it answers `Held`
for is **held**, and `fill` passes over its tasks in both the review and the
author pass. It is read every tick, so a project frees itself the moment the
cause clears.

The held state carries the reason, not just the name. `isFree` returns a
`Clean`/`Held` verdict (`Hold`) whose `detail` names which of the causes holds
the project: a detached HEAD, a checkout foreman cannot read (the dispatcher's
catch, not the probe's), or a registered checkout missing from disk. The landing gates return the same
verdict, so the dispatch gate and the landing
never disagree about why a checkout is busy. The held row shows it, and it is
what the operator reads to tell a hold that clears itself from one that never
does.

Under git, uncommitted work holds only the landings that write the same paths,
untracked files included, because a fast-forward refuses to overwrite either.
`mergeBatch` asks that per branch, before the proof and again after a refused
fast-forward. Holding the whole project on any edit would stop the fleet for as
long as the operator works.

A checkout with no branch is held: a branch cut there would record no target,
and `git merge` into a detached `HEAD` succeeds while the operator's branch stays
put. "Free to work against" means there is a branch for the
work to land on.

A target is fixed when the task's branch is cut: the branch block records it as
the branch's git upstream, and the landing, the pull request's base, the
reviewer's base and the sweep all read that upstream, so a drawing edit applies
only to branches cut after it. With no `onto` the branch records the branch the
checkout has out. A branch with no upstream has no target and no fallback: its
landing holds (`noBranch`, naming the branch), and the sweep reads it as work.
A target the checkout has out is fast-forwarded
there. A target out nowhere is moved by a compare-and-swap of its ref
(`update-ref <ref> <proved> <old tip>`), which writes no file, so no dirty path
holds it. A target that does not exist holds the project (`noBranch`, naming it),
at dispatch and at landing.

An unreadable repository counts as held — foreman cannot merge into a checkout it
cannot read either.

The dispatch gate cannot be the only gate, because a tree can go dirty in the
hours between an agent starting and its branch being ready. `Repository.mergeBatch`
asks the same question again before it proves anything (only the already-merged
check in `docs/design/landing.md` comes first) and returns `Held`: the landing is not attempted, the
`approved` exit stays on the run, and a later tick lands it. No prompt is involved,
because no agent merges.

In a worktree, agents stay out of that checkout entirely. `git` commands there
refresh the index, which collides with a landing mid-merge and leaves
`index.lock` behind; foreman's own reads set `GIT_OPTIONAL_LOCKS=0`, and every
agent is launched with it (`agentEnv` in `src/fleet.ts`), but an agent's writes
still take the lock. `Repository.base` resolves a branch's fork point so a
reviewer can diff `<base>..HEAD` inside its own worktree. A route with no
worktree and onboarding are the exceptions, and in each the project is held for
everything else while the agent is there.

## Onboarding salvages the operator's checkout

A held project is unheld by salvaging what is in it. `Dispatcher.onboard` files a
task in that project, calls `Fleet.attach` for a worker on the checkout
itself, and runs `prompts/onboard.md` at the top rung. Reading abandoned work and
inferring what somebody meant is the judgement cheap models are worst at, and
this runs once per project rather than once per task.

The `onboard` action is offered only for a `dirty` hold, the one cause salvage
addresses. A checkout held for a missing landing target has a clean
tree, so the offer would spend the run discovering nothing is there; the held
row says what to fix instead.

- **`Fleet.attach`, not `Fleet.open`.** The work exists only in that checkout. A
  worktree would hand the agent a copy of the last commit — the one state that
  contains none of what it was sent to find.
- **`Worker.worktree` decides teardown.** It is set only when the worker's
  directory differs from its `fm.repo` checkout, read back from the terminals
  every tick, and `close` removes nothing for a worker whose `worktree` is
  unset. So an attached worker's directory stays the operator's. Deriving it from
  foreman's memory is how you eventually delete somebody's work.
- **The `onboard` label keeps it out of the queue.** The queue is work the fleet
  may start by itself, and this stands in a directory a person is using. The
  label survives a failed attempt, and `retry` routes it back through
  `dispatchOnboard` rather than sending an author into a worktree.

`packages/agent-rules` refuses `stash`, `reset`, `checkout -- <file>` and
`clean` in the operator's checkout for a harness with an adapter (opencode now),
and the prompt forbids them by name for the rest. The prompt ends by returning
the operator's branch to its previous tip. Read it before changing anything
about this path.

## Foreman does the deterministic part

Where a step has one right answer, foreman runs it. Where it needs judgement, the
answer is to make dispatching an agent easy — not to make foreman guess. A step
with one right answer, written as prose in a prompt, is the worst of both: it
costs tokens every dispatch, a cheap model can skip it, and the failure it causes
gets charged to the task rather than to the setup.

`scripts/worktree-setup` is that split made concrete. A worktree does not
share the checkout's installed dependencies, so `setUp` runs the script
before every dispatch and refuses to hand over a worktree whose setup failed —
that failure is the project's or the machine's, never the task's.

- **The project records the command, not the config.** A checked-in script is a
  fact about the project foreman reads back like every other, and a project that
  gains one is picked up with no config edit. Absent is a valid answer.
- **It runs before every dispatch**, not only into a worktree foreman just made,
  because nothing in the world says "this directory is already set up" and
  foreman does not remember it. So the script must be safe to re-run — which a
  package manager's install already is, and which a clone needs a guard to
  become. Re-running is also what repairs a half-written worktree.
- **The prompts close the loop.** An agent that repairs a worktree by hand is
  told to add the missing step to the script and commit it. That is the ratchet:
  every hand repair converts one non-deterministic step into a deterministic one,
  and the next agent arrives in a worktree that already builds instead of solving
  the same puzzle on its own task's budget.

## A project keeps its own `scripts/verify`

Foreman knows nothing of a project's typecheck, lint or test tools. Its check
before and after a landing, and the one heavy run the agent rules queue, is the
project's own `scripts/verify`. A landing reads the script from the target and
from the merged commit (docs/design/landing.md, "The target's gate"), and a
project whose commits have none lands on git's exit code alone.
`Repository.scriptsOf` reads the checkout's copy into `Project.verify` for the
agents' prompts and for this request: when the checkout has no such script, the
dispatcher's `requestVerifies` pass (after
settle, in `src/dispatcher/maintenance.ts`) files one task in it, labeled
`setup:verify`, asking for a script that runs the project's own typecheck, lint
and tests. The label makes the request once-only: a task carrying it in any
status, canceled included, means the project was asked, and a refusal is not
nagged. A removing or paused project is not asked.

Rules on an agent's shell commands live in `packages/agent-rules`, one pure
judge each harness adapter calls (docs/design/harness-integrations.md).
