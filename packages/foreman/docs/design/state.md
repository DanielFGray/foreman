# State: the world and the operator's files

What foreman reads back from the world each tick, which few things it keeps itself, and how a project is registered.

The world is authoritative for the state of the work, not the process. A
dispatcher whose memory is authoritative loses the fleet on every restart: tasks
stay claimed, agents keep running, and nothing can tell foreman's own work from
a claim made by hand.

| Question                          | Answered by                                                                                                                                                                                                                            |
| --------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What am I working on?             | the worktree git has registered for `foreman/<task-id>`                                                                                                                                                                                |
| Who authored this branch?         | the rung of the task's latest author run                                                                                                                                                                                               |
| Is a reviewer assigned?           | an open review run in the task's current lap                                                                                                                                                                                           |
| Where is this task?               | where the exit its last run named leads in the drawing, looked up by the exit's id, while the tip is the commit that exit was named on; a decision for the operator when the drawing lacks that exit                                   |
| Has a reviewer accepted it?       | its last exit is `approved`, and the tip is the commit it was named on                                                                                                                                                                 |
| Which rung comes next?            | from the lowest level above every level with a rung charged with failing the task, the configured, enabled, author-on, funded rung that started a run least recently, off the accounts its runs ended `walled` on since it last landed |
| Which reviewer reads it?          | from the reviewers its review block draws, the one that started a review least recently, off a spent account and off every reviewer that stopped this lap with no verdict, preferring a model other than the author's                  |
| How many tries has this rung had? | its author runs on the rung that ended `stopped` or `vanished` since the rung's last charge                                                                                                                                            |
| Is this one waiting on a person?  | every configured rung has failed it, or it has a park                                                                                                                                                                                  |
| Is this task mine to review?      | it has an author run                                                                                                                                                                                                                   |
| Is this worker mine?              | the `fm.fleet` label marks foreman's, and `fm.task` beside it a worker (the checkup has none); a foreman terminal's `fm.repo` checkout scopes it; a hand terminal (`fm.task` only) is read and never acted on                                                                                   |
| Which projects are in play?       | `projects.<name>.checkout` in the policy file, minus a project marked `removing` for new work                                                                                                                                          |
| Is this project free to work in?  | `git` in its checkout                                                                                                                                                                                                                  |

Every tick reads all of it back, so a restart re-adopts its live workers
instead of orphaning them.

The policy file (`src/policy-file.ts`, Schemas and pure rules in `src/policy.ts`),
the pipelines file (`src/pipeline-file.ts`), the drafts file beside it
(`src/pipeline-draft.ts`), the commands file beside them (`src/command-kinds-file.ts`,
Schemas and pure rules in `src/command-kinds.ts`) and the instructions files in
`prompts/` beside them (`src/prompt.ts`) are the only durable things foreman
holds, because nothing in the world records the operator's intention. The
policy holds `mode` (`running`, `draining` or `paused`), `slots`, `fallback` (how many slots may take the top of
the task list while no queued task is ready and quota is spare), `queue` (the
work queue: task and epic ids in the operator's order, the only grant of new
work; the dispatcher drops an entry once its task or epic is done, canceled or
gone), and `projects`: a project's `checkout` and `removing` registration, its
own `paused`, `tracker`, `linear`, `pullRequest` landing settings and
`schedules` (recurring patterns filed from a template on a cadence). A paused
project takes no step; slots stay fleet-wide, and an agent block's `slots`
caps the tasks with an open run of foreman's at that block; a claim made
outside foreman takes none. `foreman policy`, `foreman queue`, `foreman
schedule` and the Foreman pane write it through `updatePolicy`. `updatePolicy`
refuses a caller whose hc terminal, or a terminal it was started from, carries
the fleet label (`Fleet.inWorker`), because any write, even a no-op change,
re-encodes the file in the caller's schema. That includes queue writes. The
dispatcher's own write passes because `serve` is not a worker terminal. The
dispatcher reads it every pass, and writes only to drop a closed or gone
work-queue entry and a drained project's registration. It is a file, not
process state, because a restart of the host is not an operator. The
dispatcher also watches the file and publishes a change at once, outside the
tick, because a tick can take seconds and the operator's click should show in
the reading before it ends.

The operator moves a policy file in the retired shape over by hand, in the
order `docs/design/queue.md` gives: the new code drops the retired keys on its
first write.
The pipelines file holds each project's pipeline (`docs/pipeline-engine.md`); it
sits in the policy file's directory, and both are written through `rewrite` in
`src/shared-file.ts`. The drafts file (`pipelines.draft.json`, beside it) holds
the pipeline the operator is still drawing for a project, with the drawn
pipeline the draft began from. The files are `{ pipelines, composites }` and `{ drafts, composites }`:
the composite definitions sit beside the pipelines, and definition drafts beside
the project drafts (`docs/composite-blocks.md`). The commands file
(`{ commands }`, beside them) holds the named command-block kinds a pipeline may
name (`docs/command-blocks.md`); a file with no `check` entry still runs the
built-in check. A pipelines file that does not decode stops every project. A
definition that decodes but fails expansion or validation stops only the
projects that use it. A draft may not run yet, so the
dispatcher never reads it. `foreman pipeline edit` changes it one `PipelineChange`
(`src/pipeline-edit.ts`) at a time, and `foreman pipeline save` checks it and
writes it through the same `runPipeline` as `set`, refusing when the drawn
pipeline changed since the draft began. `foreman pipeline trace` reads the
draft, else the drawn pipeline, else the empty one, and writes nothing.
`foreman pipeline simulate` reads the draft and the pipeline the project runs,
and writes nothing.
`foreman pipeline prompt` renders an agent block of the draft, else of the
drawn pipeline, else of the empty one, for a pretend task, and writes nothing.
`foreman pipeline instructions` prints an instructions file, or writes the
operator's copy in `prompts/`, which the next dispatch reads.

**Durable state beyond the policy, pipelines, drafts, commands and instructions
files and foreman's own records is a wall.** Foreman's own records are what it writes about its
runs, in its database beside the task store: the runs, the charges (a rung
charged with failing a task), the parks (a task waiting for the operator)
and the fleet events (the feed of what each step did, written with its row and
never changed, `docs/design/events.md`), keyed by task id, so a tracker carries only task state; and the heavy runs
(`docs/heavy.md`), keyed by command with an optional task, because a heavy
command run by hand belongs to no task and its time and peak memory are what
the queue's estimates read. The runs ledger's commits and model names: docs/design/run-ledger.md. Needing any other state
means something the world should record is not being recorded, and the fix
belongs in hc, herdr-app or the tracker.

## Projects are registered

The config lists no projects. A project is registered in the policy file:
`projects.<name>.checkout` is the absolute path of its git checkout, and the
name is also its tasks project (`src/projects.ts`, `foreman project
add|remove|list`). Every registered project takes new work whether or not a
herdr-app space is open, except one marked `removing`, which drains: no new
work, and the tick drops its registration once no task and no foreman worker
is left in it (`src/dispatcher/drain.ts`). A registered project whose checkout
is gone from disk is held, and the row names the path. A project that is not
registered is not read: its tasks are not queued, and its workers stand
outside the roster, so foreman neither settles nor stops them. `project
remove` refuses while work is under way unless `--stop` ends its foreman
agents or `--drain` marks it. Removal clears only `checkout` and `removing`;
the tracker, forge, pipeline, schedules and tasks stay. `add` never guesses a
tracker: `--tracker`, else a GitHub remote, else it refuses. A project's `forge` names
a git remote, by name, that a landing pushes its target to (`landing.md`). A project's verify command is its own
`scripts/verify`, and its preview command is its own `scripts/preview`:
`foreman preview <task>` runs it in a task's worktree, in the hc terminal
`preview-<task>`, which carries no fleet label, so the roster never reads it as
an agent.
