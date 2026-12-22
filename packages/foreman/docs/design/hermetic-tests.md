# Hermetic test runs

A test run must not touch the operator's live state: the hc core that holds the
operator's terminals, the stores the fleet reads, or Docker resources another
run owns. It must also leave nothing behind, whether the run passes, fails,
or is stopped by a deadline.

## The world

A run's world is made by `openWorld` (`packages/foreman/src/test-world.ts`):

- **An hc core of its own.** `HC_SESSION` names the core a client reaches
  (`test-<id>`). Every `hc` the run starts, and every `hc events` the run
  follows, goes to that core. The operator's core is not reached, so the
  operator's front ends and the agent-attention notifications, which follow the
  operator's core, see no run terminals. The run's core is stopped at close,
  which ends its terminals.
- **Scratch for every writable location.** `TMPDIR`, `XDG_CONFIG_HOME`,
  `XDG_DATA_HOME` and `XDG_STATE_HOME` point into one scratch folder. So does
  `HOME`, which is the scratch itself: a tool that finds its files through
  `HOME` then finds them in the world, and a path foreman reads from `HOME`
  is never the operator's. Every path foreman reads from `HOME` or the XDG
  folders is then inside the world, and a test can check that.
- **The operator's browsers stay reachable.** Playwright looks for its
  browsers under `HOME`, so moving `HOME` alone would hide them.
  `PLAYWRIGHT_BROWSERS_PATH` names the operator's installed browsers
  (the operator's value, else `~/.cache/ms-playwright`), read before `HOME`
  moves. A run reads them and installs nothing.
- **The operator's store variables are removed**: `FOREMAN_POLICY`,
  `FOREMAN_PIPELINES`, `FOREMAN_DRAFTS`, `FOREMAN_COMMANDS`, `FOREMAN_CONFIG`,
  `FOREMAN_FLOOR_LAYOUT` and `FOREMAN_STATE`. A dispatched agent carries them
  from its operator, and a child of `foreman test-run` would otherwise read the
  operator's stores. Vitest's global setup skips its own removal under
  `test-run`, so the world's environment carries the removal for both entry points.
- **A git config of its own.** `GIT_CONFIG_GLOBAL` names a scratch config that
  holds only a test identity, and `GIT_CONFIG_NOSYSTEM` drops the system one.
  The operator's configs can run hooks on every commit, and a hook that cannot
  start inside the world refuses every commit a test makes.
- **Variables that point at the operator's terminal are removed**:
  `HC_TERMINAL_ID`, `HC_TERMINAL_SOCKET` and `HC_SCOPE`. A run's terminals are
  not children of the terminal that started the run.
- **A run label.** `FOREMAN_TEST_RUN` holds the run id. Test code that starts
  Docker resources adds `--label foreman.test-run=$FOREMAN_TEST_RUN`
  (`RUN_LABEL`).

`closeWorld` tears the world down in this order, and each step runs even when
an earlier one failed:

1. Stop the run's hc core. A session that never started is not an error.
   The function refuses any session whose name is not `test-…`.
2. Remove the labeled Docker containers (`rm -fv`), then the labeled networks.
   Before removing the containers it reads their named volume mounts.
3. Remove the labeled volumes, and the mounted named volumes that did not
   exist when the world opened. A named volume that existed before is kept,
   even when the run mounted it, because it belongs to someone else.
4. Remove the scratch folder and confirm it is gone.

Every step that fails is returned as one line. A leftover makes the run fail.

## Two entry points

- **vitest**: `packages/foreman/src/vitest-world.ts` (vitest's global setup)
  opens a world before the first test file and closes it after the last. A
  run already inside `foreman test-run` uses that run's world.
- **`foreman test-run -- <command>`** (`src/test-run-command.ts`): opens a
  world, runs the command in it, and closes the world when the command ends.
  A SIGTERM to `foreman test-run` ends the command (SIGTERM, then SIGKILL after
  5 s), then closes the world. The exit status is the command's; a leftover
  with a passing command makes it 1.

## What is not covered

- A Docker volume or container created by a process outside the run's
  containers is not attributed to the run. A test must start its Docker
  resources with the run label.
- A root-owned file a container wrote into scratch makes the scratch removal
  fail; the failure is reported, not retried with privileges.
