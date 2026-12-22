# Design records

How foreman behaves, and why. Paths are relative to `packages/foreman`. Read the
record before you change the part it covers, and when you change a behaviour,
edit the record that holds it.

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
- Plugins and panels: `docs/design/plugins.md`, `docs/design/panels.md`.
- The floor pane: `docs/design/floor.md`.
- Command and composite blocks: `docs/command-blocks.md`, `docs/composite-blocks.md`.
- Trackers: `docs/issue-trackers.md`. Heavy runs: `docs/heavy.md`,
  and on other machines `docs/design/remote-heavy.md`.
- Events: `docs/design/events.md`, `docs/design/reactive-dispatcher.md`.
- Harnesses and agent rules: `docs/design/harness-integrations.md`.
- The morning checkup: `docs/design/checkup.md`.
- Answering a question from a recorded operator decision: `docs/design/chief-of-staff.md`.
- Intake sessions, forked agent blocks and fan-out: `docs/design/intake.md`.
