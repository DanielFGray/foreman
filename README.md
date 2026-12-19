# foreman

foreman dispatches coding agents across a task backlog. You draw a pipeline of
blocks: where tasks come from, where an agent works, who writes the code, who
reviews it, and how it lands. You grant work in the work queue
(`foreman queue add <task or epic>`), or let fallback take the top of the task
list within spare quota. foreman then moves each started task through its whole
pipeline. When an agent stops, foreman reads the result, records it and starts
the next step.

![The pipeline of the foreman project](docs/screenshots/pipeline.png)

Each block in the drawing is one step:

- **queue**: the ready tasks, which come from a tracker.
- **branch** and **worktree**: where the agent works.
- **retry**: a router. A task with an earlier attempt goes to the `climb`
  gate, and a new task goes to the `start` gate.
- **start**, **climb**, **review-gate** and **land-gate**: structural gates
  naming the steps; whatever foreman starts runs its whole pipeline with no
  asks.
- **author** and **review**: agents. A model ladder picks the model for each
  run.
- **land**: merges the branch.

The labels on the wires are the exits that each agent can name when it ends
its run, for example `done`, `already-done`, `approved` and `returned`.

> **Status:** foreman runs its own development every day, on one machine.
> Expect sharp edges, and read `packages/foreman/AGENTS.md` before you run it
> unattended.

## The Foreman pane

foreman runs as a background service (`foreman serve`). The Foreman pane is a
[herdr-app](https://herdr.dev) mod that shows what it does, and it lets you
change it. The screenshots on this page are the pane on this repository's own
backlog.

### Tasks

The board puts each task in a column: Queue, Needs you, Authoring, Review,
Fixing and Landed. Click a card to see its runs and the commands it takes.

![The task board](docs/screenshots/tasks-board.png)

The graph puts each task after the tasks that block it. Grant work with
`foreman queue add`, and list the work queue apart from the task list with
`foreman queue`.

![The task graph](docs/screenshots/tasks-graph.png)

### Simulate

**simulate** traces one task through the drawing. Choose an exit at each agent
to see the next block, the next model and the next gate, before a real agent
spends tokens.

![A simulated task at the review block](docs/screenshots/simulate.png)

### Models

The model ladder. Each level holds one or more rungs (a model in a harness),
cheapest level first. A task starts on the lowest level, and a failure sends it
up one level. Drag a rung to another level to move it, onto Available to turn
it off, or onto Reviewers to make it a reviewer.

![The model ladder](docs/screenshots/models.png)

## Workflows

A project starts with an empty pipeline and takes no task until you build one
from blocks, in the herdr-app Foreman pane's Pipeline view or with
`foreman pipeline edit`. Foreman ships example blueprints to copy by hand
(`packages/foreman/examples/blueprints`: worktree, checkout, direct).
`foreman pipeline show <project>` prints the one it runs.

Tasks come from a tracker that you choose for each project:

```sh
foreman policy tracker tasks                                   # the local task store (the default)
foreman policy tracker github                                 # the issues of the project's GitHub repo
foreman policy tracker linear --team ENG --linear-project Web # a Linear project
```

## What is in this repository

| Folder | What it holds |
| --- | --- |
| [`packages/foreman`](packages/foreman) | The dispatcher and its command line. |
| [`packages/foreman-herdr`](packages/foreman-herdr) | The herdr-app mods: the factory floor and the Foreman pane. |
| [`packages/tasks`](packages/tasks) | `tasks`, the command line of the local task store. |

## Running it

foreman needs [Bun](https://bun.sh), git, and herdr's `hc` (it runs each agent
in an `hc` terminal). It also needs `gh` for GitHub.

```sh
bun install
cd packages/foreman
# Empty store: add a model, a rung, and a reviewer before serve.
bun src/main.ts models add opencode/deepseek-v4-pro \
  --harness opencode --provider opencode --pool 'OpenCode Zen'
bun src/main.ts ladder add cheap opencode/deepseek-v4-pro --thinking medium
bun src/main.ts reviewers add opencode/deepseek-v4-pro
bun src/main.ts status          # one reading of every project, printed
bun src/main.ts serve           # the dispatcher
```

To run the dispatcher at login, install its systemd user unit from this package
directory (a drop-in sets `WorkingDirectory` to wherever you cloned):

```sh
cd packages/foreman
mkdir -p ~/.config/systemd/user/foreman.service.d
printf '[Service]\nWorkingDirectory=%s\n' "$PWD" > ~/.config/systemd/user/foreman.service.d/cwd.conf
mkdir -p ~/.config/systemd/user/foreman-plugins.service.d
printf '[Service]\nWorkingDirectory=%s\n' "$(cd ../foreman-plugins && pwd)" > ~/.config/systemd/user/foreman-plugins.service.d/cwd.conf
systemctl --user link "$PWD/systemd/foreman-plugins.service"
systemctl --user link "$PWD/systemd/foreman.service"
systemctl --user enable --now foreman.service
```

`foreman.service` names `foreman-plugins.service` in `Wants=`, so starting
foreman starts the plugin host (`packages/foreman-plugins`), which serves
plugin views to front-end clients on `127.0.0.1:7342`. Link the plugin unit first:
systemd ignores a `Wants=` it cannot find, without an error.

To add the pane to herdr-app:

```sh
packages/foreman-herdr/scripts/install-mods   # links both mods into $HERDR_APP_HOME/mods
herdr-app do pane.split '{"direction":"right","mod":"foreman"}'
```

Run `bun src/main.ts doctor` before the first `serve`. It lists what still stops
the first dispatch (config, hc, a rung and a reviewer, a project with a drawn
pipeline, a paused policy) and prints the command that fixes each one.

The fleet starts nothing by itself until the operator puts work in the queue or
sets fallback: see
[What the fleet may do by itself](packages/foreman/README.md#what-the-fleet-may-do-by-itself).

## More

- [`packages/foreman/README.md`](packages/foreman/README.md): how the dispatcher
  works: ticks, the policy, workspaces, review, the ladder and the queue.
- [`packages/foreman-herdr/README.md`](packages/foreman-herdr/README.md): each
  view of the pane.
- [`packages/foreman/docs/`](packages/foreman/docs): design records for the
  pipeline engine, agent exits, workspace blocks and issue trackers.
