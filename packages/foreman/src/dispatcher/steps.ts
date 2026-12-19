import { taskWalls } from "../agent-rung.ts";
import { isEnabled, mayAuthor, usageWallLabel, usageWallScopeOf, type Seat } from "../ladder.ts";
import type { AgentNode } from "../pipeline.ts";
import { exhausted, pacedSeats, walledSeats } from "../quota.ts";
import { drawnBy, type Seats } from "../reviewers.ts";
import { quotaFreesAt } from "./idle.ts";
import type { Plan, Provider } from "./model.ts";

/**
 * What one reading's plan does with a task it was offered. `freeAt` is the
 * first instant the dispatcher's own seat choice would start the task
 * (`quotaFreesAt`), absent when no known reset or break end does.
 */
export type Step =
  | { readonly _tag: "Moves" }
  | {
      readonly _tag: "NoPower";
      readonly accounts: ReadonlyArray<string>;
      readonly freeAt: Date | undefined;
    }
  | { readonly _tag: "Held"; readonly why: string };

/**
 * The step of every task the plan was offered, by task id. A task the plan
 * was not offered (it runs, it is parked, or no queue holds it) has none.
 *
 * A landing the last attempt held is tried again every tick and held the
 * same way until someone acts (`startableIn`), so it is `Held` with that
 * attempt's reason, not `Moves`.
 */
export const stepsOf = (
  plan: Plan,
  landingHolds: ReadonlyMap<string, string>,
  seats: Seats,
  providers: ReadonlyArray<Provider>,
): ReadonlyMap<string, Step> => {
  const steps = new Map<string, Step>();
  for (const { task } of [...plan.dispatches, ...plan.checks]) steps.set(task.id, MOVES);
  for (const { task } of plan.lands) {
    const why = landingHolds.get(task.id);
    steps.set(task.id, why === undefined ? MOVES : { _tag: "Held", why });
  }
  const walled = walledSeats(providers);
  const paced = pacedSeats(providers);
  for (const [id, wait] of plan.waits) {
    if (wait._tag === "Held") {
      steps.set(id, wait);
      continue;
    }
    const { task, block, fallback } = wait;
    const own =
      block === undefined
        ? []
        : stoppedAccounts(
            seatsOf(seats, block),
            taskWalls(seats, task, walled)[block.role],
            paced[block.role],
          );
    // Fallback work whose own seats could run waits on the fleet: no account has room to spare.
    const accounts =
      own.length === 0 && fallback
        ? providers.filter(stopped).map((provider) => provider.account)
        : own;
    steps.set(
      id,
      accounts.length === 0
        ? {
            _tag: "Held",
            why:
              block === undefined
                ? "no account has room for fallback work"
                : `${block.id} has no seat it may draw`,
          }
        : {
            _tag: "NoPower",
            accounts,
            freeAt: quotaFreesAt(providers, seats, [{ task, block, fallback }]),
          },
    );
  }
  return steps;
};

const MOVES: Step = { _tag: "Moves" };

const stopped = (provider: Provider): boolean =>
  exhausted(provider) || provider.onBreak !== undefined;

/**
 * The accounts that stop seats of `drawn`, in the order the seats name them.
 * The sets are the dispatcher's own: `walled` holds the seats on a spent
 * account and those the task's agents stopped on a usage wall, `paced` those
 * on an account on break.
 */
const stoppedAccounts = (
  drawn: ReadonlyArray<Seat>,
  walled: ReadonlySet<string>,
  paced: ReadonlySet<string>,
): ReadonlyArray<string> => [
  ...new Set(
    drawn
      .filter((seat) => walled.has(seat.name) || paced.has(seat.name))
      .map((seat) => usageWallLabel(usageWallScopeOf(seat))),
  ),
];

/** The seats a block's model rule may draw: enabled author rungs, or the reviewers it names. */
const seatsOf = (seats: Seats, block: AgentNode): ReadonlyArray<Seat> =>
  block.role === "review"
    ? drawnBy(seats.reviewers, block.model)
    : seats.ladder.filter(
        (rung) =>
          isEnabled(rung) &&
          mayAuthor(rung) &&
          (block.model === "ladder" || rung.name === block.model),
      );
