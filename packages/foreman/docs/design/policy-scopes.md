# Policy, its scopes and what a started task runs

The pipeline runs automatically under the policy. A
[protected landing](landing.md#protected-paths) waits for the operator's
decision on its patch. The work queue and `fallback` are the only grant of
new work.

## What a task needs to start

Admission is the work queue (`policy.queue`): task and epic ids in the
operator's order, the only grant of new work. Fallback (`policy.fallback`, 0
off) is the second way in: only while no queued task is ready, up to N slots
take the top of the task list while quota is spare. See `docs/design/queue.md`.

## What remains in the policy file

- `mode`: the fleet's mode, one of `running`, `draining` or `paused` (see
  "The fleet's mode" below). One field, so no two flags can disagree.
- `slots`: how many agents may work at once.
- `heavy.slots`: how many heavy commands run at once.
- `fallback`: how many slots fallback may fill.
- `questionWaitMinutes`: how long a live agent may stay blocked on a question
  before foreman parks its task as a decision, counted from when the agent
  became blocked (default 60; see `docs/agent-exits.md`, "Blocked").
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

## The fleet's mode

- `running`: every tick step runs and fill starts queued and fallback work.
- `draining`: fill takes only work already under way: a review to land, a
  returned task at its author, a claimed task waiting at its block. The queue
  and fallback start nothing, so the fleet empties and then idles. Settle,
  tidy, reclaim, recover and the account probes run as in `running`.
  Settle also parks every agent blocked on a question at once, rather than
  after `questionWaitMinutes`, so a draining fleet does not sit on a question
  nobody will answer.
- `paused`: a tick reads and publishes only (`docs/design/tick.md`).

`foreman policy drain` sets `draining`; `foreman policy pause` sets `paused`;
`foreman policy resume` returns either to `running`. A draining fleet with
nothing left is idle on purpose, so it raises no idle alarm.

## Writes and the published shape

Every policy write goes through `updatePolicy` or `updateQueue` in
`src/policy-file.ts`. Each names the callers it admits, and the check runs
before the file is read, so a refused write leaves the file as it was.

To determine the caller's role, Foreman checks the terminal and each
parent that hc reports.

- A fleet terminal with `fm.checkup` and neither `fm.task` nor `fm.role` grants
  the checkup role to itself and its helpers.
- Any other fleet terminal in the chain makes the caller a worker. This takes
  precedence even if a task agent adds the checkup label to its terminal.
- With no fleet terminal in the chain, the caller is the operator.

This check relies on hc's labels and parent links. A terminal with no reported
parent has no record of the caller that started it.

| Write | Admits |
| --- | --- |
| `updatePolicy`: slots, mode, fallback, schedules, project registration | operator |
| `updateQueue`: `foreman queue add`, `rm`, `move` | operator, checkup |
| `foreman answer` (`docs/design/chief-of-staff.md`) | operator, checkup |

Writes outside the policy file are gated where they start: `dispatch`,
`add --dispatch`, `submit` and a protected-landing decision admit the operator
only, and `foreman answer` refuses a worker. The checkup's other grants (close a question, open or cancel a proposal,
descend a park, merge a question, prune a batch) have no caller gate in foreman:
they are task store writes through `tasks`, `foreman merge-question` and
`foreman prune-cancel`, and `foreman descend` runs through the dispatcher's
action without one. A worker can reach those too. That is a gap, not a grant.

The published contract carries no per-task mode, ask or approve field. The
pipeline graph is a read of what waits for what, and the UI contract names no
step mode.
