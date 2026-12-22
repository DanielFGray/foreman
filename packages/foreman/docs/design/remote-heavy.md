# Heavy runs on other machines

Status: designed, not built. `docs/heavy.md` describes what runs today.

Test suites and builds, not agents, fill the control host's memory. So `foreman
heavy` sends a run to another machine when one can take it. Agents, their
worktrees and the task store stay on the control host, and a machine that
disappears costs one rerun, never a lost agent.

## Terms

- **Run machine**: another machine that `hc machine ls` lists and the operator's
  configuration names as a place for heavy runs.
- **Test image**: a container image with the exact tools a project's suite needs.
  The project keeps its definition in its own repository.
- **Memory limit**: the most memory one remote run may use.

## Where a run goes

A run goes to a run machine when all of these hold. Otherwise it takes a slot on
the control host, as today.

1. The project has a test image.
2. The run is not a landing's proof, and the caller did not pass `--local`.
3. A run machine is connected and holds no other heavy run.
4. The command's largest recorded peak fits that run's memory limit. A command
   with no recorded peak runs on the control host first, which records one.

The memory limit is the smaller of 3 GB and the machine's available memory less a
reserve of 0.5 GB, read when the run starts. So a machine with little free memory
takes only small runs, and its other services keep their share.

A run machine is preferred over a free local slot: the aim is to free the
control host's memory for agents, not only to take the overflow.

## What a remote run does

1. Sends the tree that `Repository.treeOf` names: committed files with
   uncommitted and untracked edits, and no ignored file. Secrets kept in ignored
   files therefore never leave the control host.
2. Builds the test image on the machine when its definition changed.
3. Runs the command in a container with the memory limit and no swap, at a lower
   CPU and disk weight than the machine's services, and not as root.
4. Streams the output, and exits with the command's status.
5. Removes the container and the copy, also after an interrupt. A run first
   removes what an earlier, cut run left on that machine.

The record in `heavy_runs` names the machine. The first output line names it too,
so a reader of a failure knows where it happened.

## What a result means

- **Green** counts as a green run on the control host: `foreman heavy` does not
  repeat that command on that tree. A landing's proof is the exception. It runs
  on the control host and does not reuse a remote pass, so a difference between
  machines shows before the work lands.
- **Red** is a failure of the command. Foreman does not repeat it. The caller can
  run it again with `--local`.
- **No result** (the connection dropped, the machine ran out of disk, or the run
  reached its memory limit) says nothing about the code. Foreman runs the command
  once on the control host and says why.

A project gets its test image in the repository only after its whole suite passed
in that image on a run machine.

## Rejected

- Agents on the other machines first: an agent needs the task store, which only
  the control host has until tasks move into knowledgebase, and it takes about a
  fifth of the memory of a test run.
- The tools installed on each machine: projects need different versions of the
  same tool, and each change would be a system rebuild.
