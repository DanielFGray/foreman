# Harness integrations

Foreman learns what an agent does from the agent's hc terminal: the status
the harness reports, and the screen. Each harness also has an extension
surface that can report facts directly and enforce rules in code. This
record says which facts and rules each harness gives foreman, and through
which mechanism.

## The matrix

One row per integration, one column per harness. A cell is "yes: the
mechanism", "partial: what is missing" or "no".

| Integration                                                                                                                                                                                                         | opencode                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | Claude Code                                                                                                                                                                                                                                                                                                                                                                         | Codex                                                                                                                                                                                                                                                                     | Antigravity (`agy`)                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Terminal status (`state`, `app`, `kind`, `title`, `msg`)                                                                                                                                                            | yes: `state`, `app`, the session `title`, and `kind` and `msg` seen live (`kind` and `msg` while blocked)                                                                                                                                                                                                                                                                                                                                                                        | partial: `state`, `app`, `kind` and `msg` seen live (`kind` and `msg` while blocked); `title` never seen                                                                                                                                                                                                                                                                            | partial: `state` and `app` seen live; `kind`, `msg` and `title` not seen. A question wait reports `working`, not `blocked`                                                                                                                                                | yes: `state`, `app`, `title`, `kind` and `msg` seen live (`kind` and `msg` while blocked)                                                                                                                                                                                                                                                               |
| Extension loaded per launch, inert outside a worker                                                                                                                                                                 | yes: the `plugin` list in `OPENCODE_CONFIG_CONTENT` names `packages/opencode`; it does nothing without `FOREMAN_TASK`                                                                                                                                                                                                                                                                                                                                                            | partial: `--settings` carries `statusLine` (`src/claude-statusline.ts`) and turn hooks (see `foreman turn`), both inert without `FOREMAN_TASK`                                                                                                                                                                                                                                      | not built: hooks in a config passed at launch                                                                                                                                                                                                                             | not supported per launch: `agy` loads hooks from `~/.gemini/config/hooks.json` or `.agents/hooks.json`, not `--settings`                                                                                                                                                                                                                                |
| Agent shell environment (`GIT_OPTIONAL_LOCKS=0`, `FOREMAN_TASK`, `FOREMAN_ROLE`)                                                                                                                                    | yes: the launch environment; its shells inherit it (seen live)                                                                                                                                                                                                                                                                                                                                                                                                                   | yes: the launch environment, which its Bash tool inherits (`foreman exit` already relies on it); a SessionStart hook writing `CLAUDE_ENV_FILE` is not needed                                                                                                                                                                                                                        | yes: the launch environment; `shell_environment_policy` inherits everything by default (read from source)                                                                                                                                                                 | yes: the launch environment; `run_command` inherits it                                                                                                                                                                                                                                                                                                  |
| Usage wall                                                                                                                                                                                                          | yes: the plugin reads `session.execution.failed`, whose `error.type` names the limit, and runs `foreman wall`                                                                                                                                                                                                                                                                                                                                                                    | partial: a Stop hook fires on a normal end of a turn (an API error fires StopFailure instead) and carries no reason, so a wall and a finished turn look the same to it; the screen shows the wall text, which foreman matches                                                                                                                                                       | partial: as Claude Code: the Stop hook carries no reason, and the screen shows the wall text                                                                                                                                                                              | yes: `packages/agent-rules/src/agy-hook.ts` Stop hook checks `terminationReason` (`MAX_TOKEN_BUDGET_EXCEEDED` or quota `ERROR`) and runs `foreman wall`                                                                                                                                                                                                 |
| Agent rules on shell commands (a project's `scripts/verify` queued; test output kept before it is filtered; bun projects use bun; no headless agents; for a foreman worker, `git push` and reverting verbs refused) | yes: the plugin's `tool` hook `execute.before` judges each shell call with `agent-rules`; it replaces the input with the queued command, or throws, and the agent reads the reason as the tool's error (seen live). A release is put to the operator with `context.permission.assert` (read from the bundle, not run live); a decline throws. It applies in every session that loads the plugin; the operator's own config must name it to cover sessions foreman did not launch | yes: `packages/agent-rules/src/claude-hook.ts`, a PreToolUse hook on Bash that calls the same `judge`: `permissionDecision: "deny"` or `"ask"` with the reason, or `updatedInput` with the queued command and no decision. The operator registers it in their own settings; foreman does not load it per launch. A release prompt seen live, also past an allow rule for `git push` | possible, not built: a PreToolUse hook can answer `permissionDecision: "deny"` with a reason, or `updatedInput` with `permissionDecision: "allow"`, which Codex applies to the call (read from source: `hooks/src/engine/output_parser.rs`, `core/src/tools/registry.rs`) | yes: `packages/agent-rules/src/agy-hook.ts`, a PreToolUse hook on `run_command` calling `judge`: `decision: "deny"` or `"force_ask"` with `reason`, or `overwrite: { CommandLine }`. Registered in `~/.gemini/config/hooks.json` or `.agents/hooks.json`; requires `--mode auto --sandbox` (not `--dangerously-skip-permissions`, which disables hooks) |
| Tokens and cost per run                                                                                                                                                                                             | yes: the plugin keeps each session's latest `session.usage.updated` totals, sums them, and runs `foreman usage` after each execution ends. A step adds only to its own session's totals, and a fork starts at 0, so a subagent's session is summed without counting twice (read from source: `session/projector.ts`). A $0 route still counts tokens (seen live, one session)                                                                                                    | possible, not built: the session transcript records each assistant message's `usage`; a Stop hook could sum it and run `foreman usage`                                                                                                                                                                                                                                              | possible, not built: the rollout file records `token_count` events with running totals; a hook or a reader at settle could report the last one                                                                                                                            | yes: `packages/agent-rules/src/agy-hook.ts` Stop hook sums `PLANNER_RESPONSE` token counts from `transcriptPath` and runs `foreman usage --cost 0`                                                                                                                                                                                                      |

## The agent's environment

`agentEnv` in `src/fleet.ts` is the environment every agent is launched
with: `FOREMAN_ROLE`, `FOREMAN_TASK`, `FOREMAN_RUN` (the run it was launched
for, which fences its writes: `docs/design/workers.md`), `GIT_OPTIONAL_LOCKS=0`,
and `FOREMAN_CHECKOUT` when the task has a checkout. Each harness
passes its environment on to the shells it runs, so one launch variable
reaches every command of every harness, and no plugin hook repeats it.
`GIT_OPTIONAL_LOCKS=0` keeps an agent's read-only git from taking
`index.lock` in a checkout that a landing writes.

An unattended agent must not wait on a permission prompt, so each launch sets
what its harness would otherwise ask (`harnessLaunch` in `src/harness.ts`).
agy runs every role, reviewers included, in `--mode auto`: its plan mode asks
before each command. agy keeps `--sandbox`, because it runs hooks only with
it, and its session settings trust the worktree and allow reads outside it,
which a linked worktree's `.git` file and the skills need. agy asks before it
reads any path named `.git`, also in a trusted folder, so the settings carry an
allow rule for the worktree's own `.git`. No harness
launches a reviewer read-only: a reviewer commits valid uncommitted work and
fixes trivia in place (`prompts/review.md`).

## The agent rules

`packages/agent-rules` is the one list of rules foreman holds every agent to
on the shell, as a pure function: `judge(command, where)` answers `Run`,
`Rewrite` (the command to run instead), `Ask` (the reason the operator reads
before the command may run) or `Deny` (the reason to show). A
command the agent already queues with `foreman heavy` is not queued again,
and the command after its `--` is judged like any other. It
imports nothing from a harness, so a Claude Code or Codex PreToolUse hook can
call it as opencode's plugin does.

Two kinds of session reach it. A **worker** is a session foreman launched: it
has a task (`FOREMAN_TASK`). Any other session is the operator's own. The
rules that hold for every agent apply to both; the worker's git rules apply
only to a worker, because the operator's own session pushes when the operator
asks.

Every session:

- A project's `scripts/verify` is queued through `foreman heavy --label
<name>-verify`; the name is the task, or the directory's name outside a
  worker. It is the only heavy run foreman recognises: foreman knows nothing
  of a project's test tools, so `bun test`, `npm run build`, `tsc`, `cargo`
  and `test-changed.sh` run as they are, and the project's own `scripts/verify`
  is where its typecheck, lint and tests meet. A command line with several
  commands is queued whole, in `sh -c`. Verdict: rewrite. A project with no
  `scripts/verify` is asked for one (docs/design/checkout.md).
- A pipeline that runs tests (`bun test`, `bun run test`, `cargo test`,
  `go test`, `vitest`, `jest`, `pytest`, `scripts/verify`; whole or targeted)
  and then reaches `grep`, `rg`, `tail` or `head` with no `tee` between is
  refused, and the reason shows the form `... 2>&1 | tee ./test-result.log |
tail -6`. A filter on anything else (`tail -f app.log`, `git log | head`) is
  no test's and runs, so the test run is what tells the two apart. Verdict:
  deny, because a rewrite would have to invent a log file in the project.
- In a bun project (`bunProject`: the nearest lockfile upward is `bun.lock` or
  `bun.lockb`), `npm`, `pnpm` and `yarn` are refused for what bun does too, and
  so are `npx`, `pnpx` and `node <file>` or `node -e`. Their registry commands
  (`npm publish`, `npm view`, `npm whoami`) and `node --version` run, since bun
  has no twin for them. Verdict: deny with the bun commands to use, because
  npm's flags and verbs do not map one to one onto bun's. The check reads the
  directory the call starts in; a `cd` inside the command does not change it.
- A headless agent (`claude -p`, `pi -p`, `agy -p`, `codex exec`, `opencode run`) is
  refused, and the reason says to start it in an hc terminal. Verdict: deny.

A worker only:

- `git push` is refused everywhere: foreman lands, the operator publishes.
- `git stash`, `reset`, `clean` and `checkout -- <path>` are refused in the
  operator's checkout, which the launch names in `FOREMAN_CHECKOUT`, also when
  the agent reaches it with `cd` or `git -C`. In the agent's own worktree they
  run.

The parse splits words and the operators `&&`, `||`, `;`, `|`, `|&` and `&`
outside quotes, keeps which commands are piped together, and leaves out
redirections. A command built at run time escapes it; the prompts carry what
the parse cannot see.

A **release** is asked, in every session, a worker's included (a worker's
`git push` is already denied, and a denial wins over an ask; an ask wins over a
rewrite, so a queued run in the same line runs unqueued once approved). The
operator's rule is in their global instructions: a push of `main` or `master`
(named in a refspec, or the current branch when none is named), a push to a
public remote (github.com, gitlab.com, codeberg.org, bitbucket.org), a release
tag (`refs/tags/...`, `tag <name>`, `--tags`, `--follow-tags`), `--all` and
`--mirror`, `gh pr create`, `gh release create`, and `npm`, `pnpm`, `yarn`,
`bun` or `cargo publish`. A `--dry-run` runs. A push of any other branch to a
private remote runs. A production deploy has no shell form to recognise.
What only git knows (the branch, the push URL of each remote, the remote a bare
push uses) comes in through `Where.git`, a lookup by directory that the adapter
fills with `repoOf`; the judge asks per directory because a command can `cd` or
`git -C` elsewhere. Claude Code answers `permissionDecision: "ask"`; opencode
puts the request to `permission.assert`.

Not built: the rule that a delegate in a shared checkout runs no `git add`,
`commit`, `checkout`, `restore`, `stash`, `reset` or `apply`. Nothing in a
session says it is a delegate: a delegate, the coordinator and the operator
launch the same way, and the coordinator must run those verbs. The rule needs
a signal from the launch, such as the herd launch prefixing the agent's
command with `env HERD_ROLE=delegate`, that the adapter would pass to `judge`.

## Tokens and cost

`foreman usage <task> --input --output --reasoning --cache-read --cache-write
--cost` writes the caller's run's totals to the runs table's token and cost
columns, the ones a hand-recorded run fills; `foreman show` prints the total
tokens and the cost of each run. Each report replaces the last, so a lost one
is made good by the next. It lands on the latest run of the role that
carries a lap's totals, open or closed on an ending its agent named, because
the harness reports after the agent's last turn and settle may close the run
first. A report from a run foreman took from its agent (a process ending, or
a newer row of its role) fails and changes nothing
(`docs/design/workers.md`, "An agent's writes name its run"). The cost is what
the harness reports: 0 on a subscription, with the tokens still counted.

## Loading the plugin

Foreman's opencode launch passes its config in `OPENCODE_CONFIG_CONTENT`
(`opencodeConfig` in `src/harness.ts`), and that config's `plugin` list names
the absolute path of `packages/opencode`. opencode loads it for that session
only, so nothing is installed and foreman never writes the operator's own
opencode config. A session the operator starts by hand loads it only when the
operator's config names the same path in its `plugin` list.

The launch sets `FOREMAN_TASK` and `FOREMAN_ROLE` (`src/hc.ts`). The plugin
reads `FOREMAN_TASK` once at setup. Without it, the plugin hooks the shell
rules and nothing else: no usage or wall report, because there is no run to
write it on. A session that loads the plugin twice (the operator's config and
the launch's) runs the shell hook twice; the second pass sees the queued
command or the same refusal, so the verdict does not change.

opencode 2.x loads plugins through its V2 API (a default export of
`{ id, setup }`); the host supplies the hooks and the event stream, and the
plugin imports no opencode package.

## The channel: a fact on the caller's open run

A harness extension tells foreman a fact by running a `foreman` command in the
worker, the way an agent names its exit. The command finds the task's open
run of the caller's role (`FOREMAN_ROLE`) and writes the fact on it. It does
not close the run and moves no status: settle still decides how the run ends,
from the fact and from what the terminal shows. A write to the task store
wakes the dispatcher, so the next tick reads it.

A fact lasts as long as its run. Settle closes the run, and the next run
starts with no fact, so nothing has to clear it and a stale fact cannot leak
into a later attempt. A command with no open run of the caller's role writes
nothing and fails, so a fact cannot land on another role's run.

Reading the plugin's output from hc instead would put the fact in the screen
or the status record, which the harness owns and redraws.

### `foreman turn`

`foreman turn ended|started <task>` records when the caller's open run last
ended its turn (`turn_ended_at`), or clears it when the next turn starts. Like
`foreman wall`, it is fenced by `FOREMAN_RUN` and `FOREMAN_ROLE`, lasts only
while the run is open, and never closes the run or moves the task.

Claude Code ships three hooks per launch (`Stop` -> `ended`, `StopFailure` ->
`ended` plus an error line in the task log, `UserPromptSubmit` -> `started`, in
`src/claude-turn-hook.ts`). Settle stalls a run only while hc reports the pane not working and the pane has
been idle past the grace; a recorded `turn_ended_at` must be past it too: hc's status comes from the agent's own
terminal codes, and `Stop` fires while background work runs. opencode and codex
wait until their turn-start events are verified.

### `foreman wall`

`foreman wall <task> <reason>` records that the caller's run stopped on its
account's usage limit. The reason is the harness's own words, such as
`provider.free-limit: Free usage limit reached`.

The plugin decides what is a wall, because the words are opencode's: the
error types `provider.free-limit`, `provider.go-limit`,
`provider.budget-limit`, `provider.model-budget-limit`, `provider.quota` and
`provider.chatgpt-limit`. `provider.rate-limit` is a throttle that opencode
retries itself, so it is no wall.

The report is a child process the plugin waits for, so it lands only while
opencode keeps running. The TUI that foreman launches stays open after the
failure. `opencode run` exits at once and loses the report, so a launch in
that mode would have no wall but the screen.

Settle reads a recorded wall before the screen (`onUsageWall`). The account
is the stopped rung's (`accountOf`), as for a wall read off the screen, and
the run ends `walled` through the same hand-off. A recorded wall also ends
the stall grace at once: the grace waits for an operator who may steer an
idle pane, and the harness has already said the run cannot go on.

## Terminal status

Every harness above writes its own status to the terminal as an OSC 7501
record, and hc keeps the last one per terminal (`status` in `terminal.list`).
A harness reports `blocked` only for the waits it names: Codex reports
`working` while it waits on a question (see "Question tools").
`AgentStatus` in `src/hc.ts` decodes every field the record has: `state`
(idle, working, done, blocked or error), `app`, `kind` (permission, question
or auth, only while blocked), `title`, `msg` and `progress`. Each pane of a
worker carries the words as its `report` (`src/fleet.ts`).

A blocked agent holds its slot until a person answers it, so the attention
view lists it as a `blocked` row, and the row's detail says what it asks
(`askOf`): the kind, then the message. A harness that reports neither still
gets the row, with "waiting for input".

This needs no plugin, so it is the base the plugins build on: a plugin adds
only a fact the status cannot carry.

## Question tools

A harness asks a person a question through its own tool. The table names
that tool and what hc reports while the question waits, from a live probe of
each harness. A plain `hc send` is refused while the agent is blocked; `--force`
types the text anyway.

|                           | opencode               | Claude Code                      | Codex (plan mode)                              | Antigravity (`agy`, plan mode)                 |
| ------------------------- | ---------------------- | -------------------------------- | ---------------------------------------------- | ---------------------------------------------- |
| Question tool             | `question`             | `AskUserQuestion`                | `request_user_input_async`                     | `ask_question`                                 |
| hc `state` while it waits | `blocked`              | `blocked`                        | `working`                                      | `blocked`                                      |
| hc `kind` while it waits  | `question`             | `question`                       | none                                           | `question`                                     |
| hc `msg`                  | `Input needs response` | `answer: <question> (<options>)` | none                                           | `<question>`                                   |
| Options in the hc report  | no                     | yes                              | no                                             | no                                             |
| Answer by keys            | picks the option       | picks the option                 | `shift+left` opens the question, then picks it | picks the option                               |
| Typed answer (`--force`)  | the text is the answer | the text is the answer           | the text is sent as a follow-up and answers    | the first option is taken, the text is ignored |

opencode and Antigravity also report a `title`. It is the session title, set
once per session, so it does not name the question that waits.

Codex reports `working` while it waits on a question, so foreman's attention
view lists no `blocked` row for a Codex question, and the floor shows no card.
A Codex agent outside plan mode was not probed; it parks as today until its
question tool is known.

The floor's question card exists only for Claude Code. Foreman knows the keys
that answer a Claude Code question (`down` once per option above the one
picked, then `enter`) and no other harness's, so it builds the card for Claude
Code agents alone. A question from any other harness gets no card and no
answer buttons.
