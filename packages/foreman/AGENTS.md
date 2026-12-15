# Working on foreman

The README says what foreman does. This file says how to work in this repository
and which traps are known. How the system behaves, and why, is in `docs/design/`
and `docs/`; the index is below.

Every session and every agent the fleet dispatches reads this file, so its length
is a cost paid on every turn. Keep rules here and design in the design records.
Record the constraint and the reason it exists, never the incident that revealed
it. No dates, no task ids as evidence, no counts, no proof-run narration.

## Status

The tree is one `Dispatcher` service over `Fleet`, `Tracker`, `Records` and
`Repository`. It runs in one place: `foreman serve` (`src/serve.ts`) builds it
through `src/host.ts` (`buildHost`), supervised, and restarts it after a failure.
A lock beside `state.json` keeps a second serve from starting. A systemd user
unit (`systemd/foreman.service`) starts serve at login. Every other command in
`src/main.ts` is one-shot.

Proven live: the author → review → merge pipeline end to end. The rig is in
`e2e/` — read `e2e/README.md` before running it.

- **The quota gate is unproven inside a tick.** Both probes are proven live
  through `foreman quota`, and the pass-over is proven by unit tests, but no
  dispatcher has yet declined to dispatch because of one. Watch a run at
  `foreman policy slots 1` against a spent account before trusting it to hold
  the fleet. Fallback starts only while `quotaSpare` says at least one account
  is neither spent nor on break.

## Where the design is

Read the record before you change the part it covers.

- The world, the operator's files and projects: `docs/design/state.md`.
- The tick, the wake queue and schedules: `docs/design/tick.md`.
- Policy scopes and what a started task runs: `docs/design/policy-scopes.md`.
- Pipelines, exits and placement: `docs/pipeline-engine.md`, `docs/agent-exits.md`.
- Run and task state: `docs/task-and-run-machines.md`, `docs/design/run-ledger.md`.
- Workers: roster, vanish, stall, settle: `docs/design/workers.md`.
- The operator's checkout, onboarding, worktree setup: `docs/design/checkout.md`.
- Workspace blocks: `docs/workspace-blocks.md`.
- The task list, work queue, fallback and score: `docs/design/queue.md`.
- The ladder and the registry: `docs/design/ladder.md`.
- Accounts and the allowance gate: `docs/design/accounts.md`.
- The review gate: `docs/design/review-gate.md`.
- Landing and the proving ground: `docs/design/landing.md`.
- Branches and the sweep: `docs/design/branches.md`.
- Ports and where to change foreman: `docs/design/ports.md`.
- Front ends, views and actions: `docs/design/front-ends.md`, `docs/web-ui.md`,
  `docs/factory.md`, `docs/attention.md`.
- The canvas: plugins in `docs/design/plugins.md`, panels in `docs/design/panels.md`.
- Command and composite blocks: `docs/command-blocks.md`, `docs/composite-blocks.md`.
- Trackers: `docs/issue-trackers.md`. Heavy runs: `docs/heavy.md`.
- Events: `docs/design/events.md`, `docs/design/reactive-dispatcher.md`.
- Harnesses and agent rules: `docs/design/harness-integrations.md`.

When you change a behaviour, edit the record that holds it. Do not copy it here.

## Where things live

- A new row action is an entry in `ACTIONS_LIST` (`src/view-names.ts`, with
  `KEY_ONLY_ACTIONS` when it takes only the key), the column tables in
  `src/view.ts`, a `perform<Action>` function in `src/actions.ts`, an exported
  verb in `src/commands.ts`, a line in `ACTION_HELP`, and a case in the UI
  server's `runRowAction` (`src/ui-server.ts`). Add a `RowAction` member to the
  contract when the action takes more than the key.
- A path that writes for a `RunEvent` builds the event and calls `stepOf`
  (`src/run-step.ts`); `Records.write` writes the row. It does not call the run,
  charge or status writes itself, so the tracer reads the same rules.
- `foreman --skill` prints `src/skill.md`, which is read at runtime like the
  prompts. Edit that file when the usage an agent reads changes.

## Traps

- **Do not run `foreman serve` to check that it starts.** It runs
  a dispatcher that reads your policy file and its registered projects, so it dispatches live
  agents against the real backlog within one tick wherever the policy allows,
  and the serve lock refuses it while the service runs. Typecheck instead; for a live run,
  follow `e2e/README.md`. A smoke test's tasks enter the live queue whenever its
  project is registered.
- **Durable state beyond foreman's own records and the operator's files is a
  wall.** Needing it means something the world should record is not being
  recorded; the fix belongs in hc, herdr-app or the tracker
  (`docs/design/state.md`).
- **A task is reviewed only if it has an author run.** Do not weaken this into
  "has a worker": the worker can be absent while the run is not
  (`docs/design/review-gate.md`).
- **Landing belongs to foreman, not the reviewer.** The reviewer names its
  exit with `foreman exit`. Foreman owns the clean-checkout gate, merge,
  verification and completing the task. A task foreman started runs its whole
  pipeline with no asks. No prompt gives an agent merge rights.
- **Settle, land and tick have no command.** The dispatcher's one fiber
  serialises landings and checks over one proving ground per project; a second
  process landing races it.
- **A worker files but never dispatches.** `foreman show`, `log`, `list` and
  `add` work for an agent. `foreman dispatch`, `add --dispatch`, and `policy`,
  `queue add|rm|move`, `schedule` and `project` writes refuse a caller whose hc
  terminal, or a terminal it was started from, carries the fleet label
  (`Fleet.inWorker`).
- **Every label foreman reads is `<kind>:<value>`.** Parse it with `kindOf` and
  `valueOf` in `src/records.ts`, nowhere else.
- **A new ordering rule goes in the queue score, not beside it** (`src/queue.ts`,
  `docs/design/queue.md`).
- **An agent in the operator's checkout may not run `stash`, `reset`,
  `checkout -- <file>` or `clean`.** Read `docs/design/checkout.md` before you
  change onboarding or the rules in `packages/agent-rules`.
- **A reader of stdout alone sees a refusal as success.** hc reports a
  failure on stderr with a non-zero exit. `exec` in `src/hc.ts` collects the
  exit code and both streams; a new adapter over a command line must too.
- **Module resolution breaks outside the project directory.** Scratch scripts
  that import `./src/*` must live in the repo root.
- **The live stores belong to the running fleet.** The dispatcher reads
  `~/.tasks/tasks.db` and `~/.config/foreman/`, so a test or one-shot command
  that writes them changes the live fleet. Write them only through
  `foreman log`, `foreman add` without `--dispatch`, and `foreman exit` for
  your own task. Otherwise point `TASKS_DB`, `FOREMAN_STATE`, `FOREMAN_POLICY`,
  `FOREMAN_PIPELINES`, `FOREMAN_COMMANDS` and `FOREMAN_CONFIG` at scratch paths. To read real data, copy the store first:
  `sqlite3 ~/.tasks/tasks.db ".backup <scratch>/tasks.db"`. `bun test`
  preloads `src/test-environment.ts`, which opens a test world
  (`src/test-world.ts`): its own hc server, scratch `FOREMAN_*`, `TASKS_DB` and
  XDG paths, and a run label on its Docker resources, all removed when the run
  ends. Wrap any other command that touches hc or Docker in
  `foreman test-run -- <command>`. A test that needs a specific file sets its
  own variable.
- **oxfmt runs from `packages/foreman`.** Its config is
  `packages/foreman/.oxfmtrc.json`.
- Edit `AGENTS.md`, not its `CLAUDE.md` symlink; a copy fails `agents-doc.test.ts`.
  A path or `` `symbol` in `path` `` this file names must exist; that test reads them back.
- **The operator's screen is live.** Leave herdr-app spaces, panes and focus
  alone.

## House rules

- Never patch around a wall. No flags, special cases, conversion shims, or
  parallel paths to make a broken design compile. Report a blocker instead.
- Use `tasks` for task tracking.
- Effect-TS throughout. Before writing a helper, cache, retry, queue, fiber manager or
  test fixture, use Effect's own module for it: `node_modules/effect/AGENTS.md` links an
  example per topic.
- Run tests with `./scripts/test-changed.sh` (repository root), not the full
  suite: it tests only the workspace packages changed since the merge-base with
  develop, and every package when a root file changed. The landing's
  `scripts/verify` still runs everything.
- Edit only this repository. When a sweep reaches another project the operator
  owns, list those files and file the work with `tasks -p <project> add`. A
  project the operator does not own gets no task of its own.
- **A gap in hc or herdr-app is a foreman task, not a workaround here.**
  Foreman builds on them but does not own them, so file nothing in their
  trackers. A workaround is a shim here that encodes what hc should have told
  us. Record the missing capability, not the symptom, in a foreman task, and
  mark the foreman work that waits on it as blocked by that task.
- Keep `Records` and `Repository` as they are: the runs and git are how foreman
  knows what happened, whatever the workflow.
- A new canvas feature is a plugin, not core GDScript (`docs/design/plugins.md`).
- Design goes in `docs/design/<topic>.md`. This file holds only how to work in the
  repo, with one-line pointers.
