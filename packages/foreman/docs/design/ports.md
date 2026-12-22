# Ports and where to change foreman

`Fleet` (`src/fleet.ts`) is the whole multiplexer surface. `HcFleet` in
`src/hc.ts` is one implementation; another multiplexer would be a second, not a
rewrite.

`Tracker` (`src/tracker.ts`) is the whole task-tracker surface, in tracker
terms: tasks, their status moves, labels and logs. `ProjectTracker` there
routes each call to the adapter of the project's tracker, chosen with
`foreman policy tracker` (docs/issue-trackers.md); `TasksTracker`, over the
`tasks` package, `githubTracker` (`src/github-tracker.ts`), over `gh`, and
`linearTracker` (`src/linear-tracker.ts`), over Linear's GraphQL API, are
built. `Records` (`src/records.ts`) holds foreman's
own records beside it: the runs, the charges, the parks and the fleet events, keyed by task id,
and the heavy runs, keyed by command.
For a tasks project, a records write that goes with a status move shares one
transaction with it, which holds only while both run on one store connection;
`Records.layer` builds them that way. A GitHub or Linear project writes the
records first, then the move (`docs/issue-trackers.md`, section 1). The writes a pipeline event makes are one
row of the joint table: `stepOf` in `src/run-step.ts` decides the row from the
task and the rules alone, and `Records.write` writes it. A path that writes
for one of its `RunEvent`s builds the event and calls `stepOf`; it does not
call the run, charge or status writes itself, so the tracer reads the same
rules. The moves no `RunEvent` covers are listed under "Not in the table" in
`docs/task-and-run-machines.md`.

`TaskBoard` (`src/task-board.ts`) is the tracker for front ends: it reads and
writes a project's tasks through `ProjectTracker`, says which fields and status
moves each project's tracker supports (from the adapter's own methods), and
dispatches through `dispatchQueued`, as `foreman dispatch` does. The plugin
`foreman-tracker` provides it to plugins as the Tracker service.

`Repository` (`src/repository.ts`) answers what foreman needs to know about a
project's git checkout.

`Quota` (`src/quota.ts`) answers what an account has left of its allowance. It
asks no provider itself: the `coding-plan-usage` plugins do.
`Logins` (`src/logins.ts`) answers which login each harness holds. Nothing
above `src/logins.ts` runs a login status command.

## Forking for your own workflow

To change how foreman works, edit one of these.

| To change                           | Edit                                                                                                                                                                                                            |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| where tasks come from               | write a `Tracker` (`src/tracker.ts`); `TasksTracker` is the example                                                                                                                                             |
| where agents run                    | write a `Fleet` (`src/fleet.ts`); `HcFleet` in `src/hc.ts` is the example                                                                                                                                       |
| the steps a task goes through       | the project's drawing, built from blocks on the page or with `foreman pipeline edit`, or copied from an example blueprint (`examples/blueprints/`) (an undrawn project runs `EMPTY_PIPELINE` and takes no task) |
| what an agent is told               | the files in `~/.config/foreman/prompts/`                                                                                                                                                                       |
| which models run, and in what order | the ladder, with `foreman ladder edit` (`src/registry.ts`)                                                                                                                                                      |
| which models review                 | the reviewers, with `foreman reviewers add` and `remove` (`src/registry.ts`)                                                                                                                                    |
| what runs without asking            | the work queue (`policy.queue`) and fallback (`policy.fallback`); the pipeline runs under the [landing rules](landing.md)                                                                                                          |

Keep `Records` and `Repository` as they are: the runs and git are how foreman
knows what happened, whatever the workflow.
