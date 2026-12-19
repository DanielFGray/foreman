/**
 * Why each stage of a project's pipeline, and each fleet slot, is or is not
 * moving, as Factorio shows a machine's status. Folded from what the
 * dispatcher published: where each task stands (`stage`) and what the plan
 * does with it (`step`). The floor, the HUD and the herdr card draw these
 * values; none of them decides a stall itself. Rules: `docs/factory.md`,
 * "Stalls".
 */
import type { SlotView, StageStalls, Stall } from "./factory-view.ts";
import { STAGES, type Published, type PublishedPlacement, type Stage } from "./published-schema.ts";

/**
 * Each stage's stall over one project's placements. The first rule that
 * holds decides it:
 *
 * 1. `working`: a task runs at the stage, or the plan moves one there this
 *    tick. The queue works when the plan starts a task that never ran.
 * 2. `no-power`: a task at the stage waits on spent or paused accounts.
 * 3. `output-full`: a task the stage handed on waits, held, at a later stage.
 *    Work sent back to an earlier stage (a returned review, a failed check)
 *    does not fill the stage that sent it.
 * 4. `no-input`: otherwise, with the tasks held at the stage for other reasons.
 *
 * A stage of several blocks takes the first rule that holds for any of them,
 * so one working block makes the stage work.
 */
export const stageStalls = (placements: ReadonlyArray<PublishedPlacement>): StageStalls => ({
  queue: stallOf("queue", placements),
  author: stallOf("author", placements),
  review: stallOf("review", placements),
  proof: stallOf("proof", placements),
  landing: stallOf("landing", placements),
});

/**
 * One stall per fleet slot: each live agent's slot works, then each agent the
 * plan starts this tick takes a free one. The rest share one reason: no power
 * when an agent step waits on accounts, else no input with the agent steps
 * held for other reasons. A fleet over its limit shows every live agent.
 */
export const slotStalls = (reading: Published): ReadonlyArray<SlotView> => {
  const agentSteps = reading.placements.filter(
    (placement) => placement.stage === "author" || placement.stage === "review",
  );
  const holders = [
    ...reading.agents.map((agent) => agent.task),
    ...agentSteps.flatMap((placement) => (placement.step?._tag === "moves" ? [placement.key] : [])),
  ];
  const free = idleStall(agentSteps);
  const count = Math.max(reading.policy.slots, reading.agents.length);
  return Array.from({ length: count }, (_, index): SlotView => {
    const task = holders[index];
    return task === undefined ? { task: null, stall: free } : { task, stall: WORKING };
  });
};

const stallOf = (stage: Stage, placements: ReadonlyArray<PublishedPlacement>): Stall => {
  const at = placements.filter((placement) => placement.stage === stage);
  const works =
    stage === "queue"
      ? placements.some((placement) => from(placement) === "queue" && moves(placement))
      : at.some(
          (placement) =>
            placement.state === "running" || placement.state === "ended" || moves(placement),
        );
  if (works) return WORKING;
  const powerless = noPower(at);
  if (powerless !== undefined) return powerless;
  const handedOn = placements.find(
    (placement) =>
      from(placement) === stage &&
      placement.stage !== null &&
      STAGES.indexOf(placement.stage) > STAGES.indexOf(stage) &&
      placement.state === "waiting" &&
      placement.step !== null &&
      !moves(placement),
  );
  if (handedOn?.stage != null) return { _tag: "output-full", waitsOn: handedOn.stage };
  return held(at);
};

/** A slot's reason when no agent holds it. */
const idleStall = (agentSteps: ReadonlyArray<PublishedPlacement>): Stall =>
  noPower(agentSteps) ?? held(agentSteps);

/**
 * The tasks waiting on accounts, as one stall: every account named, in the
 * order first named, and the earliest instant one of the tasks can start.
 */
const noPower = (placements: ReadonlyArray<PublishedPlacement>): Stall | undefined => {
  const waits = placements.flatMap((placement) =>
    placement.step?._tag === "no-power" ? [placement.step] : [],
  );
  if (waits.length === 0) return undefined;
  // ISO instants from `toISOString` sort as text.
  const known = waits.flatMap((wait) => (wait.freeAt === null ? [] : [wait.freeAt])).sort();
  return {
    _tag: "no-power",
    accounts: [...new Set(waits.flatMap((wait) => wait.accounts))],
    freeAt: known[0] ?? null,
  };
};

const held = (placements: ReadonlyArray<PublishedPlacement>): Stall => {
  const whys = placements.flatMap((placement) =>
    placement.step?._tag === "held" ? [placement.step.why] : [],
  );
  return { _tag: "no-input", waiting: whys.length, why: whys[0] ?? null };
};

const moves = (placement: PublishedPlacement): boolean => placement.step?._tag === "moves";

/**
 * The stage that handed the task to where it stands: the stage of its last
 * closed run, or the queue for a task that never ran.
 */
const from = (placement: PublishedPlacement): Stage => {
  const last = placement.runs.findLast((run) => !run.open);
  return last === undefined ? "queue" : RUN_STAGE[last.role];
};

const RUN_STAGE: Record<PublishedPlacement["runs"][number]["role"], Stage> = {
  author: "author",
  review: "review",
  check: "proof",
  land: "landing",
};

const WORKING: Stall = { _tag: "working" };
