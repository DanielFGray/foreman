import { Effect, Option } from "effect";
import { type Ladder, levelPeers, type Seat } from "../ladder.ts";
import { Fleet, labelFor, type AgentRole, type SpawnOptions, type Worker } from "../fleet.ts";
import type { AgentNode } from "../pipeline.ts";
import { attemptsOf, type Item, Records } from "../records.ts";
import { openRunOf } from "../run-fence.ts";
import type { AgentRole as Role } from "../fleet.ts";
import { newRunFor } from "../run-record.ts";
import { spendsName } from "../account.ts";

/**
 * The task-log line a kill writes: the attempt note, plus the operator's
 * reason when one was given.
 *
 * Absence is carried as absence, so a kill with no reason writes the bare
 * attempt line, and a blank one writes it too — only real text earns a suffix.
 */
export const killLogLine = (reason: Option.Option<string>): string => {
  const note = Option.getOrElse(reason, () => "").trim();
  const suffix = note === "" ? "" : `: ${note}`;
  return `foreman: operator killed this attempt${suffix}`;
};

/** A rung, as the multiplexer needs it: which program, and which model inside it. */
export const spawnAs = (
  rung: Seat,
  prompt: string,
  role: AgentRole,
  launch: Pick<SpawnOptions, "run" | "session"> = {},
): SpawnOptions => ({
  kind: rung.harness,
  model: rung.model,
  thinking: rung.thinking,
  prompt,
  role,
  run: launch.run,
  session: launch.session,
  account: spendsName(rung.spends),
});

/**
 * The id of the open run of `role` that a record just opened for `taskId`.
 * The agent is launched for this id, so its own writes are fenced to it. Dies
 * when no run is open, since the spawn would then have no run to name.
 */
export const openRunStarted = (records: Records["Service"], taskId: string, role: Role) =>
  Effect.gen(function* () {
    const item = yield* records.show(taskId);
    const run = openRunOf(item.runs, role);
    if (run === undefined) {
      return yield* Effect.die(`${taskId} has no open ${role} run after its start was recorded`);
    }
    return run;
  });

/**
 * The session id foreman chooses for a fresh author, for a harness that takes
 * one at launch (claude). The others pick their own, and settle reads it back
 * at the author's handoff (`Fleet.sessionOf`).
 */
export const freshSession = (rung: Seat): string | undefined =>
  rung.harness === "claude" ? crypto.randomUUID() : undefined;

/** The run row for an agent about to start on this task at `block`. */
export const runFor = (
  task: Item,
  rung: Seat,
  block: AgentNode,
  commit?: string,
  base?: string,
  session?: string,
  correction?: boolean,
) =>
  newRunFor({
    task,
    branch: labelFor(task.id),
    harness: rung.harness,
    model: rung.model,
    rung: rung.name,
    spends: rung.spends,
    role: block.role,
    node: block.id,
    commit,
    base,
    session,
    correction,
  });

/** The span attributes for the run of `task` on `rung` in `role`. */
export const runAttributes = (
  task: Pick<Item, "id" | "project" | "labels" | "runs" | "charges">,
  rung: Seat,
  role: AgentRole,
  ladder: Ladder,
) => ({
  task: task.id,
  project: task.project,
  rung: rung.name,
  model: rung.model ?? rung.harness,
  role,
  // A reviewer has no level, so its attempt counts its own runs alone.
  attempt: attemptsOf(task, role === "author" ? levelPeers(ladder, rung.name) : [rung.name]) + 1,
  labels: task.labels.join(","),
});

/** Annotates the current span with the run's attributes. */
export const instrumentRun = <A, E, R>(
  task: Pick<Item, "id" | "project" | "labels" | "runs" | "charges">,
  rung: Seat,
  role: AgentRole,
  ladder: Ladder,
  effect: Effect.Effect<A, E, R>,
) => {
  const attributes = runAttributes(task, rung, role, ladder);
  return effect.pipe(Effect.tap(() => Effect.annotateCurrentSpan(attributes)));
};

/**
 * Ends every agent on a task's workspace.
 *
 * Nothing ends a settled agent but closing it, so it holds its model's memory
 * for as long as the pane exists, and a pane already carrying a role is never
 * dispatched into again. All roles, not the one the labels call active: an
 * author outlives its handoff, so author and reviewer are legitimately live at
 * once and naming a single role from the task store would guess wrong exactly
 * when both exist.
 */
export const makeAgents = Effect.gen(function* () {
  const fleet = yield* Fleet;

  const stopAgents = (worker: Worker | undefined) =>
    worker?.owner === "foreman"
      ? Effect.forEach([...worker.roles.keys()], (role) => fleet.stop(worker, role), {
          discard: true,
        })
      : Effect.void;

  return { stopAgents };
});
