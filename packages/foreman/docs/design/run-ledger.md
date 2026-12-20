# The run ledger: commits and model names

The `runs` table says which model did what work. Two further facts make it
answer "which model wrote this commit?" and "how much did one model cost?":
each author run records the commits it wrote, and a model has one name.

## Commits

`run_commits` holds one row per commit an author run wrote: the run, the
project, the commit, and its patch id (`git patch-id --stable`; absent for a
merge commit). The key is (project, commit), so a commit belongs to the first
run that recorded it, and a later run on the same branch cannot take it.

The run keeps where its range began in `runs.fork_point`. It is not
`runs.base`: `base` marks a direct author on the operator's checkout, and
placement reads an author run's base to decide where a task works. A range
start written there would move worktree tasks to the checkout. A land run's
`base` is the target's tip before its landing; it is read as the base of the
blocks after the land, never as a workspace.

### Correction rounds

A correction round is an author run of its own (work `correction`), so the
commits it writes are recorded on it: the ledger still answers which model wrote
a commit, when its handoff reads a range (untested for rounds). The round runs on the rung of the lap's author, and its run carries no
tokens, rounds or outcome. The lap's build run carries them, and the model views
leave correction runs out (`run_identity`), so a round adds no slice. The
`session` column holds the harness session of the lap's author, which a round
resumes (`docs/design/workers.md`).

### What a run records

A run records the commits between its fork point and its tip that were
committed at or after the run started. The start bounds the range because the
fork point can lie far behind the run: a kept branch holds an earlier author's
commits, and a direct task's base is its first author's. A commit by someone
else in the checkout during the run (the operator committing beside a direct
author) cannot be told apart by time and is credited to the run.

Every close of an author run records its range, whatever ended it: an exit, a
review start, a handoff, a vanished pane, a stop, a wall or a requeue. The
events that name a tip carry their own range (`rangeOf` in
`src/dispatcher/workspaces.ts`); `record` in `src/dispatcher/run-actions.ts`
fills the rest. A git failure is logged and the run closes without a range:
recording is a side record, and never blocks an exit.

A hand-launched run (`foreman runs record`) reads its worktree: the merge base
of HEAD with the branch the project's main checkout has out, then the commits
committed since the terminal started. That read fails once the work has landed:
the worktree is removed, or the branch was fast-forwarded and the merge base is
its tip. A run that closed `committed` as an author must have commits, so with
none to read, `record` writes nothing and refuses, naming `--range`. Any other
run records without commits and says why.

`--range <base>..<tip>` names the commits instead. It is read in the project's
checkout (the commits are there after a landing), resolved at that moment, and
bounded by the run's start like every other range. A hand batch has no run row
before its record, so nothing earlier can fix its range; the operator who lands
the batch names it.

`foreman runs attach <run> --range <base>..<tip>` gives an existing author run
its commits, with the same range rules. A hand-attached range is not exempt
from the ledger's rules: the run's start bounds it, and a commit another run
recorded stays with that run, so attach runs in landing order when batches
merged each other's branches. A run that already holds commits and a fork point
is refused, since a recorded range is not replaced. A fork point with no
commits is the mark of a record made after landing, and attach replaces it.

### Reading it

`foreman runs of <commit>` finds the run by hash, else by patch id, which a
rebase or a cherry-pick keeps. A squash keeps it only for a branch of one
commit. `foreman runs commits <run>` lists a run's commits and whether each
reached the target branch (the commit, an equivalent patch, or neither).

### Backfill

`foreman runs backfill` seeds `run_commits` for author runs recorded before
ranges were kept. Such a run stored only its tip, so it records that one
commit and no fork point. A stored commit older than the run is an inherited
tip, not the run's work, and is skipped and counted. The command is safe to
repeat.

## One name per model

A harness reports the model it ran under its own spelling (`sonnet`,
`claude-sonnet-5-5`), and the ledger would count them as separate models. The
canonical name is the `models` row the ladder launches; every other spelling is
a row of `aliases` pointing at it.

A spelling belongs to one harness. `aliases` is keyed by `(harness, alias)`, and
its harness is the target model's. The same name can be an alias in one harness
and a model of another: `claude-opus-5-5` is the claude harness's spelling of
`opus`, and antigravity's own model of that name. A seat is `(harness, model)`,
and a run's `kind` is its harness, so a run resolves its spelling in its own
harness only.

- `Runs.openRun` and `recordHandRun` file a run under the canonical name of its
  harness's alias, and keep the spelling in `runs.raw_model`.
- The views (`run_identity`, `run_cost`, `model_summary`, `size_summary`,
  `model_status`) read the canonical name through `run_identity.cmodel`, so a
  run stored under a spelling still counts for its model.
- `foreman models alias <spelling> <model>` makes the spelling an alias within
  the model's harness, rewrites the runs of that harness filed under it (keeping
  `raw_model`), and folds a models row of that spelling in the same harness into
  the target: each field the target lacks (catalog identity, notes) and its
  price move to the target. A models row of the spelling in another harness is
  left as it is. Two different values for one field are refused, and so is a
  spelling a rung or reviewer still launches. Everything is one transaction.
- Moving a price to the target applies it to every run of that model, including
  runs that had no price before; the command says so.
- `Registry.seatsNamed` resolves an alias within each harness, so a terminal
  launched under a spelling still finds its model. A name listed in two
  harnesses is two seats; a hand run takes the one whose harness program is its
  terminal's program (`seatOfHand`).
- A name is a model or an alias within one harness, never both: `models add`
  refuses an alias of its own harness only.
