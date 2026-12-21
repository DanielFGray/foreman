# Intake sessions and forked agents

The operator opens a conversation with a model of their choice about one
project, or one task of it: to grill out a new feature, to diagnose a bug, or
to ask. When the conversation reaches agreement, the agent files the tasks and
asks the operator what to do with them: run now, queue, or just file. "Run now"
starts the author step of each filed task with the whole conversation. The
author writes the tests and makes them pass, and then the task goes through its
pipeline like any other author's work.

Every task an intake files keeps a pointer to the conversation, so every later
agent of the task can read it, on any harness. Where the harness can fork a
session, the author starts as a fork of the conversation instead: a warm start.

The same mechanism is a pipeline primitive. Any agent block can start as a
fork of an earlier block's agent, and a fan-out block runs several agents on
one tip at once.

This record builds on `docs/agent-exits.md` (agent blocks, exits, operator
instructions) and `docs/pipeline-engine.md` (placement, runs). It changes the
intake that `src/intake-command.ts` runs today (`docs/design/ladder.md`, "Intake
runs on a rung"; `docs/factory.md`, "Say").

## Terms

- **intake session**: an agent the operator starts on a project with
  `foreman intake`, in a mode, on a rung. It talks to the operator in its own
  hc terminal. It is not a fleet worker.
- **mode**: what the session is for: `grill` (a new feature), `diagnose` (a
  bug) or `ask`. Each mode is a prompt file.
- **intake run**: a closed run of work `intake` on a task the intake filed. Its
  `kind` and `session` name the intake's harness and session.
- **fork**: a new harness session that starts with a copy of another session's
  conversation. The source session does not change.
- **source**: the session a fork copies, or that a fresh agent reads: an intake
  session, or the session of an earlier agent run on the task.
- **pick-up**: the operator's agent skill that reads a session of any of the
  harnesses into the current one, by id.
- **fan-out**: a `fan` block that starts several agent or command runs, its
  lanes, on one task's tip at once. With a `join` block every lane must pass;
  without one, each lane acts alone.

## What the harnesses can do

A fork needs two things from a harness: a way to copy a session into a new one,
and the new session's id, so that foreman can record it.

| Harness  | Fork                                                                                                         | New id known                                             | Proved                                  |
| -------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- | --------------------------------------- |
| claude   | `claude --resume <source> --fork-session --session-id <new> <prompt>`                                        | at launch: foreman chooses it                            | yes                                     |
| codex    | `codex fork --no-daemon <launch arguments> <source> <prompt>`                                                | after launch: read back from the session store, as today | yes                                     |
| opencode | `opencode api --standalone session.fork --param sessionID=<source> -d '{}'`, then `opencode --session <new>` | before launch: the API call returns it                   | fork call yes; the fork's reply not yet |
| cursor   | no fork command known                                                                                        | —                                                        | no                                      |
| pi       | no fork command known                                                                                        | —                                                        | no                                      |

Facts behind the table, each from a throwaway session that was asked to keep
one word, then a fork that was asked for the word:

- **claude.** The fork answered from the source's conversation, and the source's
  session file did not change. The id given with `--session-id` became the
  fork's id. A fork launched in another folder works: the fork is stored under
  the new folder. So a fork can run in a task's worktree while its source ran
  elsewhere.
- **codex.** `codex fork <id>` with `--no-daemon` and `-m` started a new thread,
  "forked from" the source, that answered from it. Codex chose the new id.
  Only a fork in the source's own folder was proved.
- **opencode.** The command line has no fork verb. The server API has
  `session.fork`, and `opencode api --standalone session.fork --param
  sessionID=<id> -d '{}'` calls it through a private server. The answer holds
  the new session's id, and `opencode session list` shows the new session as a
  fork. `opencode --session <new id>` opens it. That the fork replies from the
  source's conversation is not proved yet.
- **cursor and pi.** Not probed. Foreman's code knows only `--resume` for each
  (`harnessLaunch` in `src/harness.ts`).

A harness **can fork** when a live fork of it was proved: today claude and
codex. Foreman keeps that list in one place beside `harnessLaunch`, and a
harness joins it when its fork is proved.

**A run that would fork, on a harness that cannot, starts fresh and reads the
source.** Its prompt names the source's harness and session id and tells the
agent to read it with pick-up before it starts. Nothing refuses and nothing
parks: a fork is only the faster start. A source
run with no recorded session gives the run nothing to read, and the run starts
fresh with a line in its prompt that says so.

## Every agent run records its session

Today only the lap's author records its session (`runs.session`), because only
a correction round resumes one (`keepSession` in `src/dispatcher/settle.ts`).
A fork, or a fresh agent that reads its source, can use any earlier run, so
every agent run records its session:

- **claude**: foreman chooses the id at spawn for every role (`freshSession`
  in `src/dispatcher/agents.ts` returns an id for each claude run, not only a
  fresh author). A fork's id is the `--session-id` foreman gives with
  `--fork-session`.
- **opencode fork**: the id the `session.fork` call returned, written at spawn.
- **codex, and opencode without a fork**: settle reads the id back
  (`Fleet.sessionOf`, `locateSession`) before it ends the terminal, for every
  role, not only `author`.

`sessionIdFromArgv` in `packages/sessions/src/find.ts` reads the first id flag
on a launch line. A claude fork's line names the source with `--resume` before
the fork's `--session-id`, so the reader must take `--session-id` when the line
has `--fork-session`. A `codex fork <id>` line names the source, so the reader
must not read the id after `fork`. Today it does not, because only `resume` is
read that way.

## Every agent of a filed task reads the intake

A task the intake filed has an intake run. The Task section of every agent
prompt for that task (`docs/agent-exits.md`, rule 6) names the intake's harness
and session id and tells the agent to read the conversation with pick-up: the
author, the reviewer, a correction round, a later lap, on any harness. A forked
author already holds the conversation, so its prompt leaves the line out.

The intake run is written by the foreman command that the session runs from its
terminal: `foreman add` for a task it files, and `foreman intake --task` for the
task it opens on. The command finds the session by the caller's hc terminal
(`HC_TERMINAL_ID`), whose labels name the intake and its session. An intake
run names no exit, counts in no lap and in no model statistics.

## Agent blocks: fresh or fork

An agent block has a `session` setting:

```jsonc
{ "kind": "agent", "id": "standards", "role": "review",
  "session": { "fork": "author" },          // absent: "fresh"
  "instructions": "standards", "exits": [ ... ] }
```

- `fresh` is the default and is what every block does today.
- `{ "fork": "<block id>" }` starts the run from the session of the newest run
  at that block on this task, in the current lap: as a fork where the source's
  harness can fork, else fresh, reading the source with pick-up.
- A forked block has no `model`. It runs on the source run's rung, so a fork is
  possible whenever the harness allows it. The drawing check refuses a `model`
  on a forked block.
- The prompt is made as for any block: the task, the workspace, this block's
  instructions and its exits. A fork receives it as its next message, so it
  reads it after the source's conversation. The spawn sets this block's role
  and block id in the agent's environment, so `foreman exit` ends this run,
  not the source's.
- The run is in the task's workspace, as any agent of the task is.

Validation: the source block is an agent block that stands before the forked
block on every path from a source to it. A fork from a block the task can reach
the forked block without passing is refused. So is a fork from a fan-out lane
(below).

A source on an account that has run out of allowance waits like any run on that
account. A drawn fork follows the break rule of its role: a forked author waits
for its account to end a break, like any author, and any other forked block
goes on through a break, like a reviewer (`docs/design/accounts.md`). The
author that "run now" starts ignores breaks (below).

A correction round still resumes the lap's author session. When the lap's
author was a fork, that is the fork's session.

## The intake session

`foreman intake` grows options. Without them it does what it does today:

```
foreman intake <project> [--task <id>] [--mode grill|diagnose|ask] [--rung <rung>] [words...]
```

- **Words only** send the words to the project's newest live intake session,
  or start one in `ask` mode on the policy's intake rung (today's behaviour,
  the floor's "say").
- **Any of `--task`, `--mode` or `--rung`** start a new session. A project may
  have several live sessions, one per conversation.
- **The rung** is `--rung`, else the policy's intake rung (`intakeRungOf`). The
  operator picks from the ladder, so any rung's harness, model and thinking
  level launch it (`intakeLaunch` in `src/hc.ts`).
- **The mode's prompt** is a file: `prompts/intake-grill.md`,
  `prompts/intake-diagnose.md`, `prompts/intake-ask.md`, looked up as every
  prompt is (`docs/agent-exits.md`, "Prompts"). `prompts/intake.md` becomes the
  shared part the three include. Placeholders: `{{ project }}`, and
  `{{ task }}` when `--task` is given.
- **`--task`** opens the session on a filed task. The session reads it, may
  rewrite its brief or file tasks under it, and "run now" starts that task.

**Session id.** `foreman intake` labels the terminal with the session id
(`fm.session`) as soon as it is known: at start for claude, which takes the id
foreman chooses; for the other harnesses, read back (`locateSession`) once the
harness has written the session of its first prompt.

**Where it runs.** A new session runs in a new worktree of the project with a
detached HEAD at the tip of the trunk, in the folder where foreman keeps the
project's worktrees, named for the session's terminal. It is not the operator's
checkout, for the reason in `docs/design/checkout.md`: an agent's git commands
take the checkout's index lock, which collides with a landing. A `diagnose`
session may run the tests and write a repro there. It never commits.

- The first task the session files gets its branch in that worktree:
  `foreman add` runs `git switch -c foreman/<task>` there, so a repro the
  session wrote stays in place. That task's author later works in this
  worktree: `Fleet.open` adopts the worktree git lists for the task's branch
  (`docs/workspace-blocks.md`), so it continues after the intake closes.
- Every other task it files gets its own worktree when its author starts, as
  usual.
- A `--task` session starts on `foreman/<task>`: in the worktree git lists for
  that branch when there is one, else in a new worktree on that branch.
- A session that files nothing leaves a detached worktree. The tick's tidy
  removes it as it removes any detached worktree whose name is no open task
  (`tidyDetached` in `src/dispatcher/maintenance.ts`): once it is clean and its
  commit is on a branch. Tidy spares any worktree in which a live hc terminal
  runs, so it never removes one under a live session.

**Breaks.** The operator chose to start the session now, so a break does not
hold it. The session starts on a rung whose account is on break, and the
picker shows each account's quota and break so the operator can choose. A rung
that is disabled, or an account with no allowance left, still refuses with the
reason, because no agent can run there. The intake's break check
(`refuseIfHeld` in `src/intake-command.ts`) changes accordingly.

## The ending: run now, queue, or just file

The mode prompts end the same way. The agent files the tasks (`foreman add`, as
today) and asks the operator with its question tool, recommended answer first:

- **Run now**: the agent runs `foreman dispatch <id>... --from-intake` from its
  own terminal.
- **Queue**: the agent runs `foreman queue add <id>...`. The tick starts each
  task's author later, from the ladder. The author reads the intake with
  pick-up.
- **Just file**: nothing more. The tasks are `open`.

"Run now" is the operator's answer, not the agent's choice. The prompt tells
the agent to run it only after that answer.

### `foreman dispatch --from-intake`

`foreman dispatch` starts a queued task's author now. It refuses a fleet
worker (`dispatchQueued`, `operatorOnly`). An intake terminal is not a fleet
worker. With `--from-intake`, for each task it names:

1. Finds the calling session from the caller's hc terminal, as `foreman add`
   does. A caller that is not an intake session is refused.
2. Places the task as a tick would. The walk must reach an agent block of role
   `author` as its first work block. Otherwise it refuses and names the block
   the task reaches.
3. Takes a slot like any hand dispatch. When no slot is free, it refuses with
   the count of live agents and the two ways on: start above the limit with
   `--over-limit`, or queue the task. The intake agent asks the operator which
   one, and runs it. `--over-limit` is accepted only with `--from-intake`.
4. Claims the task, makes its workspace as the drawing says, and opens an
   author run on the intake's rung. The ladder is not asked, and a break does
   not hold the run. Where the intake's harness can fork, the run is a fork of
   the intake session in the workspace, and `forked_from` records the source.
   Else it starts fresh and reads the intake with pick-up.
5. Hands each author the prompt for the author block.

One author per task. An intake that filed three tasks starts three authors,
each with the whole conversation and its own task. Each run is an ordinary
author run from then on: it names its exit, the review reads its tip, and a
correction round resumes its session. The ladder is skipped for this first
author run only: when a review returns the task, the next author starts from
the ladder as usual, and reads the intake with pick-up like every agent of the
task.

## The floor

The floor's say popup (`docs/factory.md`, "Say") gains the mode, the rung
picker and, from a task's card, the task. The picker lists the author-on rungs
with each account's used share and any break. Submitting runs `foreman intake`
with those options. The floor shows the new terminal where
`factory_terminals` says, as it does today.

## Fan-out

A **fan** block sends the task's tip to several lanes at once. Each lane is one
agent block or one command block, and each lane names its own exit. The drawing
sets the join rule by how it wires the lanes:

- **All must pass**: the fan names a **join** block, and every lane's exits are
  wired to it. The join waits until every lane has named an exit.
- **Each acts alone**: the fan names no join. Each lane's exits are wired to
  the blocks they lead to, as any agent's are.

```jsonc
{ "kind": "fan", "id": "reviews", "lanes": ["standards", "security"], "join": "reviews-join" }
{ "kind": "join", "id": "reviews-join",
  "exits": [ { "id": "passed", "to": "land-gate" },
             { "id": "returned", "to": "climb-gate", "fails": "author" } ] }
```

### Lanes

- A fan's `write` setting says whether its lanes may change files. It is
  `false` by default: every lane reads the same tip in the task's workspace, and
  the drawing check refuses an agent of role `author` as a lane.
- With `write: true`, each lane works in a worktree of its own, on a branch
  `foreman/<task>--<lane>` made at the tip. The fan needs a join, and the join
  says what it takes (below). The join removes the lane worktrees and branches
  when it decides.
- A lane may fork from a block before the fan. No block forks a lane.
- Each lane takes a slot. The fan starts the lanes that have a slot. A tick's
  fill starts a waiting lane as continuing work (`docs/design/tick.md`, "Order
  inside a tick").
- A lane is known by its block id, not its role: two lanes may both have the
  role `review`. Its terminal carries the block id beside the role, the spawn
  sets the block id in the agent's environment beside `FOREMAN_ROLE`, and
  `foreman exit` ends the open run at that block. Today's rule of one terminal
  per role becomes one terminal per block.
- A codex lane's session is read back as the newest codex session in its
  workspace since its terminal started. Two codex reading lanes that start
  together in one workspace cannot be told apart, so foreman records no session
  for either. Nothing needs it, because no block forks a lane.

### The join: all must pass

- A lane exit wired to a join declares `pass: true` or not, as exits declare
  `fails` and `empty` (`docs/agent-exits.md`).
- When every lane named a `pass` exit, the task leaves by `passed`. Otherwise
  it leaves by `returned`, and the findings of every lane that did not pass go
  to the author together, in one correction round or one return.
- Reading lanes: a commit while lanes run voids their exits, as any exit on a
  moved tip is void, and the lanes read the new tip.
- Writing lanes: the join's `take` setting says what reaches the task's branch
  when every lane passed. `merge` merges each lane's branch, in lane order; a
  conflict leaves by `returned`. `first` takes the branch of the lane that
  passed first and drops the others.

### Each acts alone

- The first lane exit moves the task.
- The other lanes run to the end as **reports**: when the task leaves the fan,
  foreman marks their runs as reports. A report's exit is logged on the task
  and moves nothing: placement reads no exit of a report run, and an open report
  run does not hold the task at its block.
- A lane may send a correction round with `foreman correct`. The other lanes'
  exits are then void on the new tip, and they read it again.
- A fan without a join has reading lanes only.

Placement: a task inside a fan is at each lane whose run is open, as a task
with a reviewer and a correction round open is today at its review. Validation
applies rule 5 of `docs/agent-exits.md` through the fan: a cycle through a fan
ends when the join's `returned`, or each lane's exit that leads back, has
`fails`, or a router after it counts.

## Changes to other records

Each of these texts describes what is built, so it changes with the code that
builds the change, not before.

- `docs/agent-exits.md`: rule 3 and "where the task is": placement skips the
  exits of report runs. Rule 6: the Task section names the intake session.
- `docs/pipeline-engine.md`, "Placement", steps 2 and 3: an open report run does
  not hold the task, and a report's exit does not place it.
- `docs/design/workers.md`: sessions recorded for every role, and one terminal
  per block instead of one per role.
- `docs/design/ladder.md`, "Intake runs on a rung": a break no longer refuses an
  intake.
- `docs/factory.md`, "Say": the session runs in a worktree of its own, not the
  checkout, and the popup gains the mode, the rung and the task.
- `docs/design/branches.md`, the sweep: lane branches are removed by their join,
  not by the sweep.
- `prompts/intake.md`: becomes the shared part of the mode prompts. "Never start
  an agent" and "never pass `--dispatch`" change: the agent runs
  `foreman dispatch --from-intake` when the operator answers "run now".
- `noFreeSlot` in `src/commands.ts`: "the operator's `slots` bounds every agent
  foreman starts" no longer holds once `--over-limit` exists.
- `tidyDetached` in `src/dispatcher/maintenance.ts`: spares a worktree in which
  a live terminal runs.
- The `runs` table (`packages/tasks/src/migrations.ts`): `work` gains `intake`.
