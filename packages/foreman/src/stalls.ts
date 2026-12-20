/**
 * Why each stage of a project's pipeline, and each fleet slot, is or is not
 * moving, as Factorio shows a machine's status. Folded from what the
 * dispatcher published, so no view decides a stall itself. Rules:
 * `docs/factory.md`, "Stalls".
 */
import type { SlotView, StageStalls, Stall } from "./factory-view.ts";
import type { Published, PublishedPlacement, Stage } from "./published-schema.ts";

/** Each stage's stall over one project's placements. */
export const stageStalls = (placements: ReadonlyArray<PublishedPlacement>): StageStalls => ({
  queue: stallOf("queue", placements),
  author: stallOf("author", placements),
  review: stallOf("review", placements),
  proof: stallOf("proof", placements),
  landing: stallOf("landing", placements),
});

/**
 * One stall per fleet slot, held slots first. A fleet over its limit shows
 * every live agent.
 */
export const slotStalls = (reading: Published): ReadonlyArray<SlotView> => {
  const agentSteps = reading.placements.filter(
    (placement) => placement.stage === "author" || placement.stage === "review",
  );
  const holders = [
    ...reading.agents.map((agent) => agent.task),
    ...agentSteps.flatMap((placement) => (moves(placement) ? [placement.key] : [])),
  ];
  const free = noPower(agentSteps) ?? held(agentSteps);
  const count = Math.max(reading.policy.slots, reading.agents.length);
  return Array.from({ length: count }, (_, index): SlotView => {
    const task = holders[index];
    return task === undefined ? { task: null, stall: free } : { task, stall: WORKING };
  });
};

const stallOf = (stage: Stage, placements: ReadonlyArray<PublishedPlacement>): Stall => {
  const at = placements.filter((placement) => placement.stage === stage);
  const handed = placements.filter(
    (placement) => placement.handedBy === stage && placement.stage !== stage,
  );
  // No task stands at the queue, so it works when one it handed on starts.
  const works =
    stage === "queue"
      ? handed.some(moves)
      : at.some(
          (placement) =>
            placement.state === "running" || placement.state === "ended" || moves(placement),
        );
  if (works) return WORKING;
  const powerless = noPower(at);
  if (powerless !== undefined) return powerless;
  const waits = handed.find((placement) => placement.step !== null && !moves(placement));
  if (waits?.stage != null) return { _tag: "output-full", waitsOn: waits.stage };
  return held(at);
};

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

const WORKING: Stall = { _tag: "working" };
