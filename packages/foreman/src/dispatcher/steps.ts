import { usageWallLabel, usageWallScopeOf } from "../ladder.ts";
import { routedCommit } from "../lap.ts";
import { openLandingOf } from "../pull-request-landing.ts";
import { exhausted } from "../quota.ts";
import type { Seats } from "../reviewers.ts";
import { quotaFreesAt } from "./idle.ts";
import type { Plan, PlannedLanding, Provider } from "./model.ts";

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
  for (const land of plan.lands) {
    const why = landingHolds.get(land.task.id) ?? mergeWait(land);
    steps.set(land.task.id, why === undefined ? MOVES : { _tag: "Held", why });
  }
  for (const [id, wait] of plan.waits) {
    if (wait._tag === "Held") {
      steps.set(id, wait);
      continue;
    }
    const { task, block, fallback } = wait;
    // The seats are the dispatcher's own answer for this task, so the floor
    // names the accounts whose return starts it and no other.
    const accounts =
      wait.seats === undefined
        ? providers.filter(stopped).map((provider) => provider.account)
        : [...new Set(wait.seats.map((seat) => usageWallLabel(usageWallScopeOf(seat))))];
    steps.set(
      id,
      accounts.length === 0
        ? {
            _tag: "Held",
            why:
              block !== undefined && wait.seats !== undefined
                ? `${block.id} has no seat it may draw`
                : "no account has room for fallback work",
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

/**
 * What an open pull request's merge waits for, when the landing does nothing
 * else this tick. A landing that still posts its review moves.
 */
const mergeWait = ({ task, pullRequest }: PlannedLanding): string | undefined => {
  const approved = routedCommit(task);
  if (pullRequest?.reading._tag !== "Open" || approved === undefined) return undefined;
  const step = openLandingOf(pullRequest.reading, approved);
  return step._tag === "Waits" && !step.review ? step.why : undefined;
};

const stopped = (provider: Provider): boolean =>
  exhausted(provider) || provider.onBreak !== undefined;
