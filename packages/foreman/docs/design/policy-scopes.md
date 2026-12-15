# Policy, its scopes and what a started task runs

A task foreman starts runs its whole pipeline — author, review, land (and a
pull-request landing's publish, review post and merge) — with no asks. The
policy has no per-step setting and no per-task scope; the work queue and
`fallback` are the only grant of new work.

## What a task needs to start

Admission is the work queue (`policy.queue`): task and epic ids in the
operator's order, the only grant of new work. Fallback (`policy.fallback`, 0
off) is the second way in: only while no queued task is ready, up to N slots
take the top of the task list while quota is spare. See `docs/design/queue.md`.

## What remains in the policy file

- `paused`: the fleet-level stop. A paused tick reads and publishes only.
- `slots`: how many agents may work at once.
- `heavy.slots`: how many heavy commands run at once.
- `fallback`: how many slots fallback may fill.
- `queue`: task and epic ids the operator granted, in order.
- `projects.<name>`: `checkout` (the registration), `removing` (drain),
  `paused` (the project-level stop), `tracker`, `linear`,
  `pullRequest` (the project's landing settings: how a pull-request landing
  posts its review, and what a PR closed without a merge does), `schedules`
  (recurring patterns), and `intake` (the ladder rung its intake agent runs on).
  The top-level `intake` is the fleet default for a project with none of its own.

A project or the fleet stays paused where it is set: a paused project takes
no step until resumed. The registration, tracker, `pullRequest` settings,
pipeline land settings (`how`, `onto`) and the operator's parks still work as
before.

`modeOf` has two states: `paused` when the fleet is paused, otherwise
`running`.

## Writes and the published shape

Every policy write goes through `updatePolicy`, which refuses a caller in a
fleet worker's terminal (`Fleet.inWorker`). That covers policy writes, queue
writes and schedules alike. The dispatcher's only write is cleanup of closed
or gone work-queue entries.

The published contract carries no per-task mode, ask or approve field. The
pipeline graph is a read of what waits for what, and the UI contract names no
step mode.
