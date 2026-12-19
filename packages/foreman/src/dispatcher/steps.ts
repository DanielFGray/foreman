import { NO_SEATS, seatAt } from "../agent-rung.ts";
import { accountOf, isEnabled, mayAuthor, type Seat } from "../ladder.ts";
import type { AgentNode } from "../pipeline.ts";
import { exhausted } from "../quota.ts";
import { drawnBy, type Seats } from "../reviewers.ts";
import { quotaFreesAt } from "./idle.ts";
import type { Plan, Provider } from "./model.ts";

/**
 * What one reading's plan does with a task it was offered.
 *
 * - `Moves`: the plan starts, checks or lands it this tick.
 * - `NoPower`: every seat its block may draw is on an account that is spent
 *   or on break. `accounts` names those accounts, and `freeAt` is the first
 *   instant the dispatcher's own seat choice would start it (`quotaFreesAt`),
 *   absent when no known reset or break end does.
 * - `Held`: another rule of the plan holds it, and `why` says which.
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
  for (const [id, wait] of plan.waits) {
    if (wait._tag === "Held") {
      steps.set(id, wait);
      continue;
    }
    const { task, block, fallback } = wait;
    // A block whose seats could not run even on accounts with room waits on
    // the operator's ladder, not on a wallet.
    if (block !== undefined && seatAt(seats, block, task, NO_SEATS, NO_SEATS)._tag !== "Dispatch") {
      steps.set(id, { _tag: "Held", why: `${block.id} has no seat it may draw` });
      continue;
    }
    steps.set(id, {
      _tag: "NoPower",
      accounts: stoppedAccounts(block === undefined ? [] : seatsOf(seats, block), providers),
      freeAt: quotaFreesAt(providers, seats, [{ task, block, fallback }]),
    });
  }
  return steps;
};

const MOVES: Step = { _tag: "Moves" };

/**
 * The accounts among `drawn`'s that are spent or on break, in the order the
 * seats name them. With no block to draw for, every such account.
 */
const stoppedAccounts = (
  drawn: ReadonlyArray<Seat>,
  providers: ReadonlyArray<Provider>,
): ReadonlyArray<string> => {
  const stopped = providers
    .filter((provider) => exhausted(provider) || provider.onBreak !== undefined)
    .map((provider) => provider.account);
  if (drawn.length === 0) return stopped;
  return [...new Set(drawn.map(accountOf))].filter((account) => stopped.includes(account));
};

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
