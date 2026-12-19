# The ladder: a task records what failed it

The rung is chosen at the moment of dispatch, from what is configured, enabled,
author-on and funded then — `authorFor` in `src/ladder.ts`. What the task
durably carries is evidence: a charge per rung that was tried and was not
enough (`failuresOf`). The ladder is an ordered list of levels, and the rungs
of one level are peers: one charge on any of them puts the whole level below
the task. A task starts at the bottom level when its `size:N` is 1 or 2; a
larger task, or one with no size label, starts at the lowest level above the
bottom that has an enabled rung able to author, so the bottom rungs see only
small work (`startFloorFor`). With no such level, every task starts at the
bottom. The author comes from the lowest level above every charged level and
at or above that start, and inside it the available author-on rung whose last run started longest ago
takes the turn, so peers share the work. The last starts are read from the
runs once per tick, per role, and each dispatch of the tick counts as a start,
so one tick's free slots spread over the level and over the reviewers. The
ladder decides only who writes; who reads is the reviewers' list. `foreman
ladder level <rung> <n>` groups rungs into a level; `ladder move` puts a rung
in a level of its own, and so does `ladder add` unless `--level` names one to
join. `foreman ladder author <rung> on|off`
keeps a rung out of the author pick without retiring it.

A task that named its next model would be a pointer into the ladder, and the
ladder outlives no task: remove a rung and every task holding its name
becomes work no rung can take, which reads as a backlog full of decisions
waiting on a person. Evidence cannot rot that way — it describes what happened,
which stays true however the ladder is edited afterwards.

- **A retired rung stays listed with `enabled: false`.** It keeps its level and
  rank, so the failures naming it still position the work above it, and nothing
  dispatches it. Deleting the entry removes the model from the rating, so its
  failures do not position the work.
- **`Waiting` and `Yours` are different answers.** No rung with room is a fact
  about a wallet that an allowance reset clears by itself, so the task stays in
  the queue, marked; every configured rung having failed it is a fact about the
  work, and only a person can answer that. Collapsing them asks the operator to
  decide something no decision changes.
- **A park is the one durable way into the operator's column.** Only foreman
  writes one, when a block parks a task or no reviewer is left. Everything else
  there is derived, so it clears itself when a rung is added or an account
  resets. `descend` takes back the park, and in the same call the charges at
  the highest charged level when those would still leave the task in the
  operator's column; after that it takes back one level per call. A [protected landing](landing.md#protected-paths) takes approval or
  return because the operator decides on a specific patch. Work that is not ready for an agent is a `draft`, not a park.
- **Every label foreman reads is `<kind>:<value>`** (`size:N`,
  `diagnosing:<intent>`). Rung names contain hyphens, so only a separator no
  name holds can be split without guessing. `kindOf` and `valueOf` in
  `src/records.ts` are the whole parser.

## The ladder is the registry's

`src/registry.ts` reads the `ladder` and
`models` tables of the task store (`TASKS_DB`, else `~/.tasks/tasks.db`),
through the SqlClient the process shares with `Records`; `config.jsonc` has no
ladder. The tick reads the ladder and reviewers again on every pass, so `foreman
ladder disable` takes effect on the next one with no restart. A store with no
rungs, or with none enabled, holds every open project with the reason on its
held row, and dispatches nothing; there is no fallback ladder, because a
fallback is a second ladder that can drift. The model row carries the harness.
Its `provider` is the model's catalog provider only, never an account. Each
ladder row and each reviewer row carries its own thinking level, and
`launchArguments` in `src/harness.ts` turns it into the harness's flag; the
model has none, so a seat's level has one source. An absent level passes no
flag, and the harness's own default applies. Each ladder row stores its `level`
and its `rank`, and readers sort by (level, rank). Every ladder write (`foreman
ladder edit`, `move`, `add`, `level`, `thinking`) validates the whole ladder,
rewrites the ranks from that order, and writes it in one transaction. The
reviewers are the `reviewers` table, apart from the ladder: each row is a name,
a model and its own thinking level, so a model is a rung, a reviewer, both or
neither, and one model can be a low-thinking rung and a high-thinking reviewer.
A review run records the reviewer's name in the run's `rung` column, and the
run's role says which list the name is in (`seatOf` in `src/reviewers.ts`), so a
reviewer may share a rung's name. `foreman reviewers add|remove|thinking`
changes the list, and `foreman reviewers --json` prints each reviewer with its
harness, account and `launchArguments`. `foreman ladder --json` prints the
rungs, every model and the reviewers in one read, for a front end that draws
both lists.

## Intake runs on a rung

`foreman intake` starts its agent on a rung, not on a model name. The rung is
the policy's `intake` for the project, else the fleet's top-level `intake`;
`foreman policy intake <rung> [--project <project>]` sets either. The rung's
harness, model and thinking level launch the agent (`intakeLaunch` in
`src/hc.ts`), so any harness a rung can name works, and the rung is read from
the registry when an agent starts. A rung that is disabled, or whose account is
spent or on break, refuses to start a new agent, with the reason, rather than
waiting: the operator asked now. Words for a live intake agent are sent whatever
the rung's state, since the rung is read only on a start. No rung named refuses
with the command that names one. Code: `startSeat` and `heldDetail` in
`src/intake-command.ts`.
