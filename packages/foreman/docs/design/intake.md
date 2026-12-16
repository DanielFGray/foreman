# Intake sessions and forked agents

The operator opens a conversation with a model of their choice about one
project, or one task of it: to grill out a new feature, to diagnose a bug, or
to ask. When the conversation reaches agreement, the agent files the tasks and
asks the operator what to do with them: run now, queue, or just file. "Run now"
forks the conversation into the author step of each filed task. The fork has
everything the operator and the agent agreed. It writes the tests and makes
them pass, and then the task goes through its pipeline like any other author's
work.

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
  hc terminal. It is not a fleet worker and holds no task.
- **mode**: what the session is for: `grill` (a new feature), `diagnose` (a
  bug) or `ask`. Each mode is a prompt file.
- **fork**: a new harness session that starts with a copy of another session's
  conversation. The source session does not change.
- **source**: the session a fork copies: an intake session, or the session of
  an earlier agent run on the task.
- **fan-out**: a `fan` block that starts several agent or command runs, its
  lanes, on one task's tip at once. With a `join` block every lane must pass;
  without one, each lane acts alone.

## What the harnesses can do

A fork needs two things from a harness: a way to copy a session into a new one,
and the new session's id, so that foreman can record it.

| Harness  | Fork                                                                                                         | New id known                                             | Proved                                        |
| -------- | ------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------- | --------------------------------------------- |
| claude   | `claude --resume <source> --fork-session --session-id <new> <prompt>`                                        | at launch: foreman chooses it                            | yes                                           |
| codex    | `codex fork --no-daemon <launch arguments> <source> <prompt>`                                                | after launch: read back from the session store, as today | yes                                           |
| opencode | `opencode api --standalone session.fork --param sessionID=<source> -d '{}'`, then `opencode --session <new>` | before launch: the API call returns it                   | fork call yes; the fork's reply not yet       |
| cursor   | no fork command known                                                                                        | —                                                        | no                                            |
| pi       | no fork command known                                                                                        | —                                                        | no                                            |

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
harness joins it when its fork is proved. Every other harness **cannot fork**.
Foreman does not degrade a fork into a fresh start: an operator who drew a
fork, or chose "run now", asked for the conversation, and a fresh agent without
it is different work. So (an open question, below, may change this):

- "Run now" is not offered by an intake session whose rung cannot fork. The
  session offers queue or file.
- The drawing check refuses a fork from a block pinned to a rung that cannot
  fork.
- A fork whose source ran on a harness that cannot fork, which only a `ladder`
  block can produce, parks the task with that reason.

## Every agent run records its session

Today only the lap's author records its session (`runs.session`), because only
a correction round resumes one (`keepSession` in `src/dispatcher/settle.ts`).
A fork can copy any earlier block, so every agent run records its session:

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

## Agent blocks: fresh or fork

An agent block has a `session` setting:

```jsonc
{ "kind": "agent", "id": "standards", "role": "review",
  "session": { "fork": "author" },          // absent: "fresh"
  "instructions": "standards", "exits": [ ... ] }
```

- `fresh` is the default and is what every block does today.
- `{ "fork": "<block id>" }` starts the run as a fork of the session of the
  newest run at that block on this task, in the current lap.
- A forked block has no `model`. Its model is the source run's model, on the
  same harness and account. The drawing check refuses a `model` on a forked
  block.
- The prompt is made as for any block (`docs/agent-exits.md`, rule 6): the
  task, the workspace, this block's instructions and its exits. The fork
  receives it as its next message, so it reads it after the source's
  conversation. The spawn sets this block's role and block id in the agent's
  environment, so `foreman exit` ends this run, not the source's.
- The fork runs in the task's workspace, as any agent of the task does.

Validation:

- The source block is an agent block that stands before the forked block on
  every path from a source to it. A fork from a block the task can reach the
  forked block without passing is refused. So is a fork from a fan-out lane
  (below).
- The source block is not pinned to a rung that cannot fork.

At run time, a source run with no recorded session parks the task with the
reason, for the same reason a fork is never degraded into a fresh start. A
source on an account that has run out of allowance waits like any run on that
account. A drawn fork follows the break rule of its role: a forked author
waits for its account to end a break, like any author, and any other forked
block goes on through a break, like a reviewer (`docs/design/accounts.md`). A
fork the operator started with "run now" ignores breaks (below).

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
  rewrite its brief or file tasks under it, and "run now" forks into that task.

**Where it runs.** A new session runs in a new worktree of the project, on a
branch of its own (`intake/<terminal>`) made at the tip of the trunk. It is not
the operator's checkout, for the reason in `docs/design/checkout.md`: an
agent's git commands take the checkout's index lock, which collides with a
landing. A `diagnose` session may run the tests and write a repro there. It
never commits. The tick's tidy step removes the worktree, with any files left in
it, and its branch once the session's terminal is gone. The branch sweep does
not, because it reads only task branches (`docs/design/branches.md`). The mode
prompts tell the agent to put anything worth keeping, such as a repro, in the
brief of the task it files.

The branch is not a filed task's branch. git checks a branch out in one
worktree only, so a session that held a task's branch would stop that task's
workspace from being made while the session lives. The fork does not need the
intake's worktree: a fork runs in its task's own workspace, and claude was
proved to fork across folders. A repro the session wrote reaches the fork as
conversation and through the brief, and the fork writes it again as a test.

**Breaks.** The operator chose to start the session now, so a break does not
hold it. The session starts on a rung whose account is on break, and the
picker shows each account's quota and break so the operator can choose. A rung
that is disabled, or an account with no allowance left, still refuses with the
reason, because no agent can run there. The intake's break check
(`refuseIfHeld` in `src/intake-command.ts`) changes accordingly.

**Session id.** The intake's session is recorded on its terminal as the label
`fm.session`. Foreman writes it at start for claude, which takes the id
foreman chooses. For the other harnesses, which choose their own id, foreman
reads it back (`locateSession`) when "run now" needs it.

## The ending: run now, queue, or just file

The mode prompts end the same way. The agent files the tasks (`foreman add`, as
today) and asks the operator with its question tool, recommended answer first:

- **Run now**: the agent runs `foreman dispatch <id>... --fork` from its own
  terminal.
- **Queue**: the agent runs `foreman queue add <id>...`. The tick starts each
  task's author later, fresh, from the ladder.
- **Just file**: nothing more. The tasks are `open`.

"Run now" is the operator's answer, not the agent's choice. The prompt tells
the agent to run it only after that answer.

### `foreman dispatch --fork`

`foreman dispatch` starts a queued task's author now. It refuses a fleet
worker (`dispatchQueued`, `operatorOnly`). An intake terminal is not a fleet
worker. With `--fork`, for each task it names:

1. Finds the calling session: the caller's hc terminal (`HC_TERMINAL_ID`) has
   `fm.intake`, and its `fm.session` label, or the session read back from the
   terminal, is the source. A caller that is not an intake session, or one with
   no session, is refused.
2. Refuses when the intake's harness cannot fork.
3. Places the task as a tick would. The walk must reach an agent block of role
   `author` as its first work block. Otherwise it refuses and names the block
   the task reaches.
4. Takes a slot like any hand dispatch. When no slot is free, it refuses with
   `noFreeSlot` (`src/commands.ts`): the operator's `slots` bounds every agent
   foreman starts. The intake session stays live, so the operator can run now
   again later, or queue.
5. Claims the task, makes its workspace as the drawing says, and opens an
   author run on the intake's rung, with the source session forked into the
   workspace. The ladder is not asked, and a break does not hold the run. The
   run's `forked_from` records the source session.
6. Hands each fork the prompt for the author block, after the conversation.

One fork per task. An intake that filed three tasks starts three forks, each
with the whole conversation and its own task. Each run is an ordinary author
run from then on: it names its exit, the review reads its tip, and a correction
round resumes the fork's session. A review that returns the task ends the lap,
and the next author starts fresh from the ladder, which then climbs from the
intake's rung, as it climbs from any rung the lap's author used. This record
reads "the ladder is skipped" as the first author run only; an open question,
below, asks the operator.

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
  wired to it. The join waits until every lane has named an exit on the same
  tip.
- **Each acts alone**: the fan names no join. Each lane's exits are wired to
  the blocks they lead to, as any agent's are.

```jsonc
{ "kind": "fan", "id": "reviews", "lanes": ["standards", "security"], "join": "reviews-join" }
{ "kind": "join", "id": "reviews-join",
  "exits": [ { "id": "passed", "to": "land-gate" },
             { "id": "returned", "to": "climb-gate", "fails": "author" } ] }
```

Lanes:

- Every lane reads the same tip. A lane is a reader: the drawing check refuses
  an agent of role `author` in a lane, because two agents that write in one
  workspace edit over each other (`docs/design/workers.md`, "One terminal per
  role").
- A lane may fork from a block before the fan. No block forks a lane.
- Each lane takes a slot. The fan starts the lanes that have a slot. A tick's
  fill starts a waiting lane as continuing work (`docs/design/tick.md`, "Order
  inside a tick").
- A lane is known by its block id, not its role: two lanes may both have the
  role `review`. Its terminal carries the block id beside the role, the spawn
  sets the block id in the agent's environment beside `FOREMAN_ROLE`, and
  `foreman exit` ends the open run at that block. Today's rule of one terminal
  per role becomes one terminal per block.
- A codex lane's session is read back as the newest codex session in the
  workspace since its terminal started. Two codex lanes that start together
  in one workspace cannot be told apart, so foreman records no session for
  either. Nothing needs it, because no block forks a lane.

The join (all must pass):

- A lane exit wired to a join declares `pass: true` or not, as exits declare
  `fails` and `empty` (`docs/agent-exits.md`).
- When every lane named a `pass` exit, the task leaves by `passed`. Otherwise
  it leaves by `returned`, and the findings of every lane that did not pass go
  to the author together, in one correction round or one return.
- A commit while lanes run voids their exits, as any exit on a moved tip is
  void, and the lanes read the new tip.

Each acts alone:

- The first lane exit moves the task. Foreman ends the other lanes' runs as
  `released`, with no charge.
- A lane may send a correction round with `foreman correct`. The other lanes'
  exits are then void on the new tip, and they read it again.

Placement: a task inside a fan is at each lane whose run is open, as a task
with a reviewer and a correction round open is today at its review. Validation
applies rule 5 of `docs/agent-exits.md` through the fan: a cycle through a fan
ends when the join's `returned`, or each lane's exit that leads back, has
`fails`, or a router after it counts.

## Changes to other records

- `docs/agent-exits.md`, Blocks: the `session` setting.
- `docs/pipeline-engine.md`, Blocks: `fan` and `join`; Runs: `session` for every
  agent run, and `forked_from`.
- `docs/design/workers.md`: sessions recorded for every role, and one terminal
  per block instead of one per role.
- `docs/design/ladder.md`, "Intake runs on a rung": a break no longer refuses an
  intake.
- `docs/factory.md`, "Say": the session runs in a worktree of its own, not the
  checkout, and the popup gains the mode, the rung and the task.
- `prompts/intake.md`: becomes the shared part of the mode prompts. "Never start
  an agent" and "never pass `--dispatch`" change: the agent runs
  `foreman dispatch --fork` when the operator answers "run now".

Each of these texts describes what is built, so it changes with the code that
builds the change, not before.

## Open questions

Each is a `question` task under the intake epic, with an edge to the work it
gates. Until one is answered, the record's text above stands.

- **Run now with no free slot.** The record refuses, as every hand dispatch
  does. The other choice starts the forks above the slot limit, as breaks are
  passed.
- **Writers in a fan-out lane.** The record allows readers only. The other
  choice gives each writing lane a worktree of its own, and a join that picks
  or merges branches.
- **The `each` join.** The record ends the other lanes when one lane's exit
  leaves the fan. The other choice lets them finish as a report that moves
  nothing.
- **A fork from a harness that cannot fork.** The record refuses or parks. The
  other choice starts the agent fresh, with the source's conversation, or a
  summary of it, in the prompt. Until opencode's fork is proved, this decides
  whether "run now" works on most of the ladder.
- **"The ladder is skipped".** The record skips it for the first author run
  only. The other choice keeps every later author of the task on the intake's
  rung.
- **The intake's branch.** The record gives the session a branch of its own.
  The other choice puts a `--task` session on that task's branch, and runs that
  task's fork in the intake's worktree.

Proving the fork of opencode, cursor and pi is a task, not a question: a
harness joins the fork list only when a live fork of it was proved.
