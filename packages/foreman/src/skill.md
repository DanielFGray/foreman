---
name: foreman
description: Drive foreman's task lifecycle by hand — queue work, dispatch a task, wait for it, read its prompt, act on any row, and set what the fleet may do by itself — from a shell. Use when coordinating agents on a project foreman manages.
---

# Foreman by hand

Foreman moves tasks through agents in herdr workspaces. Each task gets
its own git worktree and branch, `foreman/<task-id>`. One task goes through
these steps:

1. **Queue.** The task is ready in the task store and the operator granted it in the work queue (`foreman queue add`), or fallback takes it when no queued task is ready and quota is spare.
2. **Author.** An agent works in the task's worktree, commits, and names its exit.
3. **Review.** An agent one rung up reads the diff and names its exit with `foreman exit <id> approved` or `foreman exit <id> returned`, with its findings as the exit's notes (`foreman exit <id> returned -`, findings on stdin).
4. **Land.** Foreman proves the merge in a scratch checkout, runs the project's verify command, merges, and marks the task done in its tracker. A pull-request landing opens a pull request instead, and merges it once its required checks pass.

Every command below reads the world (the task store, herdr, git) once, does one thing,
and exits. Foreman keeps no state between runs. So you can run these commands
while `foreman serve` runs the dispatcher: it reads your
change on its next tick and continues the task from there. With the dispatcher
stopped or paused, nothing reviews or lands the task for you. Whatever foreman
starts runs its whole pipeline (author, review, land). A protected landing
waits for the operator.

## Commands

Run `foreman <command> --help` for the options.

| Command                                                                                                         | Does                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| --------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `foreman queue [--project P] [--json]`                                                                          | Prints the work queue apart from the task list: the operator's task and epic grants in order, then every ready task in score order                                                                                                                                                                                                                                                                                                                   |
| `foreman queue add <id>`                                                                                        | Adds a task or epic to the work queue; the work queue is the only grant of new work                                                                                                                                                                                                                                                                                                                                                                  |
| `foreman queue rm <id>`                                                                                         | Removes a task or epic from the work queue                                                                                                                                                                                                                                                                                                                                                                                                           |
| `foreman queue move <id> <position>`                                                                            | Moves a work-queue entry to a one-based position                                                                                                                                                                                                                                                                                                                                                                                                     |
| `foreman show <id> [--json]`                                                                                    | Prints one task with its definition of done, caller reference and log                                                                                                                                                                                                                                                                                                                                                                                |
| `foreman log <id> <message\|->`                                                                                 | Appends to the task's log in its project's tracker; `-` reads stdin. An agent's note on its own task fails, and leaves one line naming the refusal, once foreman has closed its run                                                                                                                                                                                                                                                                  |
| `foreman blocks <first> <second>`                                                                               | Records that the second task waits for the first; both must be in one tracker                                                                                                                                                                                                                                                                                                                                                                        |
| `foreman list -p <project> [--json]`                                                                            | Prints every task of a project from its tracker, any status                                                                                                                                                                                                                                                                                                                                                                                          |
| `foreman burndown [-p <project>] [--json]`                                                                      | Prints tasks filed, closed (done or canceled) and landed in the last day, the open count, and days to empty at the last 14 days' landing and filing rates. `never` (`daysToEmpty: null` in JSON) means filing keeps up with or outruns landing. A task closed before the local store recorded closure times is dated at its last change then. With no `-p` it covers every project, and it fails, naming the project, when a tracker does not answer |
| `foreman merge-question <duplicate> <kept>`                                                                     | Moves the tasks that wait for a duplicate question onto an open one and cancels the duplicate, with a pointer. Tasks tracker only. After a failure, run it again                                                                                                                                                                                                                                                                                     |
| `foreman answer <question> <answer\|->`                                                                         | Records the operator's answer to a question and closes it; later questions that name the same choice are answered from it. Operator or checkup only                                                                                                                                                                                                                                                                                                  |
| `foreman overrule <id>`                                                                                         | Reopens a question foreman answered from an earlier decision                                                                                                                                                                                                                                                                                                                                                                                         |
| `foreman prune-candidates [--json]`                                                                             | Prints the next prune batch: unclaimed, long-idle tasks of the registered projects, oldest first. Writes nothing                                                                                                                                                                                                                                                                                                                                     |
| `foreman prune-cancel <id> --reason <text>`                                                                     | Cancels one prune-batch task and logs the reason on it; refuses a task claimed or touched since the read. After a failure, run it again                                                                                                                                                                                                                                                                                                              |
| `foreman runs -p <project> [--since <iso>] [--work <work>] [--notes] [--json]`                                  | Prints closed runs oldest first, with notes indented; `--notes` keeps only runs that carry notes                                                                                                                                                                                                                                                                                                                                                     |
| `foreman submit <branch> [--task <id>] [--review]`                                                              | Submits a local branch for landing and prints its task id. Use `--review` to request review first. Only the operator can submit.                                                                                                                                                                                                                                                                                                                     |
| `foreman add "<title>" -p <project> [-l L]... [-d <text>\|-] [--ref TEXT] [--proposed] [--dispatch [--rung R]]` | Files a task and prints its id; `--ref` stores a caller reference as `ref:<text>`; `--proposed` holds it out of ready work; `--dispatch` starts its author                                                                                                                                                                                                                                                                                           |
| `foreman intake <project> [words...]`                                                                           | Starts the project's intake agent, or sends it the words, and prints its terminal; it asks you, then files tasks                                                                                                                                                                                                                                                                                                                                     |
| `foreman schedule list [project] [--json]`                                                                      | Prints the schedules in the policy file                                                                                                                                                                                                                                                                                                                                                                                                              |
| `foreman schedule add <project> <name> --every-landed N --title <t> --template <file> [--label L]...`           | Adds or replaces a schedule that files a task from a template after N landings                                                                                                                                                                                                                                                                                                                                                                       |
| `foreman schedule add <project> <name> --cron "0 9 * * 1-5" --command <sh> [--label L]...`                      | Adds or replaces a schedule that runs a command at a cron time (local clock) through foreman heavy; a failure files one task, deduplicated by signature                                                                                                                                                                                                                                                                                              |
| `foreman schedule remove <project> <name>`                                                                      | Removes one schedule of a project                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `foreman project list [--json]`                                                                                 | Prints the registered projects, their trackers and checkouts                                                                                                                                                                                                                                                                                                                                                                                         |
| `foreman project add <path> [--name N] [--tracker tasks                                                         | github                                                                                                                                                                                                                                                                                                                                                                                                                                               | linear]`                                                                                      | Registers a git checkout; the tracker comes from a GitHub remote when not given, else it is required |
| `foreman project remove <name> [--stop                                                                          | --drain]`                                                                                                                                                                                                                                                                                                                                                                                                                                            | Removes a project from the registry; refuses while work is under way unless one flag is given |
| `foreman status [--json]`                                                                                       | Prints every row and the commands each takes; `--json` is the shape written to `state.json`                                                                                                                                                                                                                                                                                                                                                          |
| `foreman exit <id> <exit> [notes\|-]`                                                                           | Names the exit that ends the agent's run, with the notes the next agent reads in `foreman show`; `-` reads stdin. Refuses an author's exit that hands on a branch conflicting with its target. `blocked-<reason>` (decision, prerequisite, stale-brief, environment) parks the task with no attempt counted. An exit from an agent whose run foreman has closed or replaced fails and changes nothing                                                |
| `foreman dispatch <id> [--rung R]`                                                                              | Starts a ready task's author now, when a slot is free                                                                                                                                                                                                                                                                                                                                                                                                |
| `foreman wait <id> [--role R]`                                                                                  | Blocks until the task's agents (or one role) name an exit, block, are stopped or vanish, then prints its status                                                                                                                                                                                                                                                                                                                                      |
| `foreman wait <id> --settled`                                                                                   | Blocks until the task is dispatched (if queued) and leaves the pipeline (landed, back in the queue, canceled), then prints how and why; wakes on task store writes                                                                                                                                                                                                                                                                                   |
| `foreman watch <id> --json [--interval N]`                                                                      | Prints one JSON line at start and after each state change; exits when the task leaves the pipeline (done, canceled, or back in the queue)                                                                                                                                                                                                                                                                                                            |
| `foreman say <id> [--role R] <text>`                                                                            | Sends a message to a task's live agent                                                                                                                                                                                                                                                                                                                                                                                                               |
| `foreman correct <id> <findings>`                                                                               | Starts an author run (two rounds at most). With no free slot it takes the reviewer's slot; refused only if the reviewer holds none, then return the task with findings                                                                                                                                                                                                                                                                               |
| `foreman prompt author\|review <id>`                                                                            | Prints the prompt foreman sends that role                                                                                                                                                                                                                                                                                                                                                                                                            |
| `foreman quota`                                                                                                 | Prints what each account has left                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `foreman policy <subcommand>`                                                                                   | Prints or changes what the dispatcher may do without you                                                                                                                                                                                                                                                                                                                                                                                             |
| `foreman heavy [--label T] [--force] -- <command...>`                                                           | Runs a heavy command (a gate, a full test suite, a large build) when the machine has a slot; waits in line otherwise. Exits with the command's status                                                                                                                                                                                                                                                                                                |
| `foreman ladder [edit\|enable\|disable\|suggest]`                                                               | Prints, checks (`drift`, `size`), advises (`suggest`), or edits the model ladder                                                                                                                                                                                                                                                                                                                                                                     |
| `foreman pipeline <subcommand>`                                                                                 | Reads, checks and edits each project's pipeline and its draft                                                                                                                                                                                                                                                                                                                                                                                        |
| `foreman composite edit\|save\|discard\|show <name>`                                                            | Edits a composite definition as a draft of its own; save checks every project that uses it                                                                                                                                                                                                                                                                                                                                                           |

Each row action is a command that takes the id of a row in `foreman status`:

`retry`, `release`, `requeue-fresh`, `cancel`, `close`, `take-over`, `focus`, `descend`,
`unassign`, `onboard`, `adopt`, `complete --reason`, `kill [--reason]`,
`intervene --how continue|diagnose|review [--rung R]`.

A command that does not apply to the row says which commands do.

## What you do that foreman cannot

Foreman runs every step that has one right answer. These need judgement, so they
are yours, before `foreman dispatch`, `foreman add --dispatch` or the dispatcher's tick takes the task:

- **Slice.** One task is work one agent can finish and one verify run can
  prove. Record each prerequisite as `foreman blocks <first> <second>`:
  `foreman queue` reads edges, never the text of a description.
- **Size.** Label every task `size:1` (one file or rule), `size:2` (one
  package) or `size:3` (crosses packages); larger is allowed. Foreman writes
  it into the run rows, which is how the record learns which rung each size
  needs. Sizes 1 and 2 may start on the bottom rung; an unlabeled task or a
  larger one starts a level higher.
- **Brief.** Write the task so a stranger can do it from `foreman show <id>`:
  the goal, the files in scope, the design decisions you already made, and a
  definition of done with checkable facts.
- **Decide first.** An agent given an open design question decides it without
  telling you. Answer it in the task, or file it with `-l question`.
- **Answer what parks.** A parked task, or one every rung has failed, waits
  for you. Write the decision into the task, then run `foreman descend <id>`.
  File work that is not ready for an agent as a `draft`.

## Use

- Pick work with `foreman queue` (the task list is ranked; the work queue is what grants work), grant a task or epic with `foreman queue add`, start work with `foreman dispatch`, and run
  `foreman wait` in the background; `foreman wait <id> --settled` returns when
  the task lands or comes back, so you never poll `tasks show` in a loop. The ladder chooses the model, so you do
  not choose launch flags.
- File and start new work in one command, with the brief on stdin:

  ```sh
  foreman add "<title>" -p <project> -l size:2 -d - --dispatch <<'EOF'
  <goal, files in scope, decisions, definition of done>
  EOF
  ```

  It prints the id, then the `foreman wait` command. Use it only for a task
  with no prerequisites: a `foreman blocks` edge needs the task to exist, and
  the author is already running by then. A refused dispatch says why no author
  started, leaves the task filed and names its id; start it later with
  `foreman dispatch <id>`.

- When `wait` returns, read the result with `foreman show <id>`. A task
  `in_progress` at a review step goes to a reviewer on the dispatcher's next
  tick.
- When an attempt is stuck, use `intervene`. Do not open the worktree and
  edit it yourself.
- `foreman policy` sets what the dispatcher does without you: `drain` (finish
  the work under way, start nothing new), `pause`, `resume` (back to running;
  from paused or draining it also starts the day's checkup agent),
  `slots <n>`, `fallback <n>` (default 0, off: how many slots may
  take the top of the task list only while no queued task is ready and quota is
  spare), `tracker`, `pull-request` and `heavy-slots`. `pause`, `resume` and
  `pull-request` take `--project <name>` for one project. The dispatcher reads
  the file on its next tick. A paused fleet writes nothing at all.
  `foreman dispatch` and `foreman add --dispatch` ignore the pause, but not
  `slots`: each starts the author you asked for when a slot is free, and
  refuses when the live agents already fill the limit. `foreman dispatch` and
  `foreman add --dispatch` refuse a caller in a fleet worker's terminal or the
  checkup's: workers file, you dispatch. Queue writes
  (`foreman queue add|rm|move`) are the one policy write the checkup may make;
  a fleet worker is refused them, as every policy write.
- A schedule files a task from a template on a cadence, or runs a command at a
  cron time. Enable the shipped retro with
  `foreman schedule add <project> retro --every-landed 5 --title "Retro: {{ project }} since {{ since }}" --template retro.md --label research`.
  The filed task waits in the task list for the work queue or fallback; the retro agent reads
  `foreman runs -p <project> --since <iso> --work review --notes` and files
  proposed edits with `foreman add -p <project> --proposed`. A clock schedule
  runs its command in the project's checkout through the heavy queue and files
  a task only when it fails: `foreman schedule add <project> nightly --cron "0 9 * * *" --command "make test"`.
  The first firing is the next slot after adding, and a missed firing runs once
  on the next tick. Give a cadence and one action;
  the two actions refuse each other's flags.
- A protected landing exposes its patch and hold identifier in `foreman status`.
  The operator runs `foreman approve <id> --hold <hold>` or logs what to change
  and runs `foreman return <id> --hold <hold>`.
- Foreman gives each task its own worktree. Shared-checkout multi-agent
  coordination is outside this skill.
- Run every heavy command through `foreman heavy -- <command>`: a project's
  verify or gate, a full test suite, a large build or type-check. Machine
  memory is shared by every agent, and a heavy run that starts beside others
  can be killed for lack of it. `foreman heavy` runs the command at once when
  a slot is free, and otherwise waits in line and prints who runs ahead of
  you. It exits with the command's own status. A heavy call inside a command
  that already holds a slot runs at once. A command whose last run on this
  exact tree (uncommitted edits included) passed does not run again: it prints
  when and where it passed and exits 0. `--force` repeats it, for a suspected
  flake. A targeted run (one test file, one
  package) does not need it. The operator sets the slot count with
  `foreman policy heavy-slots <n>`; you do not.
