import type { Provider } from "./dispatcher/model.ts";
import { accountOf, isEnabled, mayAuthor, type Seat } from "./ladder.ts";
import type { ProjectPipeline } from "./pipeline-file.ts";
import type { AgentNode } from "./pipeline.ts";
import { exhausted, freeAt } from "./quota.ts";
import { drawnBy, type Seats } from "./reviewers.ts";

/** An agent block that cannot run now: every seat it may use is on a spent account or one on break. */
export interface StarvedBlock {
  readonly project: string;
  readonly node: string;
  /** The role the block runs: `author` for an author block, `review` for a reviewer block. */
  readonly role: AgentNode["role"];
  /** The spent or paused accounts that stop its seats, in the order its seats name them. */
  readonly accounts: ReadonlyArray<string>;
  /**
   * The instant the earliest of those accounts can pay again: its spent windows
   * have reset and its break has ended. Null when one of them has no known reset.
   */
  readonly freeAt: Date | null;
}

/**
 * The agent blocks whose every seat is stopped by an account that is spent
 * or on break (`Provider.onBreak`).
 *
 * The stop is the seats the dispatcher's pick passes over, so unmetered seats
 * and unreadable accounts are never in it. The seats of a block
 * are the ones its model rule may draw: the enabled author rungs for `ladder`,
 * the enabled author rung it names, every reviewer for `reviewers`, or the one
 * reviewer it names. A block with no seat is a drawing problem, not a wallet's.
 */
export const starvedBlocks = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  seats: Seats,
  providers: ReadonlyArray<Provider>,
): ReadonlyArray<StarvedBlock> => {
  const stopped = stoppedSeats(providers);
  return [...pipelines].flatMap(([project, found]) =>
    found._tag !== "Runs"
      ? []
      : found.pipeline.nodes.flatMap((node): ReadonlyArray<StarvedBlock> => {
          if (node.kind !== "agent") return [];
          const drawn = seatsOf(seats, node);
          const spent = node.role === "author" ? stopped.author : stopped.review;
          if (drawn.length === 0 || !drawn.every((seat) => spent.has(seat.name))) return [];
          const accounts = [...new Set(drawn.map(accountOf))];
          return [
            {
              project,
              node: node.id,
              role: node.role,
              accounts,
              freeAt: earliestFree(accounts, providers),
            },
          ];
        }),
  );
};

/** The seats of every account that is spent or on break, by role. */
const stoppedSeats = (providers: ReadonlyArray<Provider>) => {
  const stops = providers.filter(
    (provider) => exhausted(provider) || provider.onBreak !== undefined,
  );
  return {
    author: new Set(stops.flatMap((provider) => provider.rungs)),
    review: new Set(stops.flatMap((provider) => provider.reviewers)),
  };
};

/**
 * When an account can pay again: the later of its spent windows' reset and
 * its break's end. Unknown when a spent window has no reset.
 */
const payAgain = (provider: Provider): Date | undefined => {
  const reset = exhausted(provider) ? freeAt(provider) : undefined;
  if (exhausted(provider) && reset === undefined) return undefined;
  const until = provider.onBreak?.until;
  if (reset === undefined) return until;
  return until !== undefined && until > reset ? until : reset;
};

/**
 * The earliest `payAgain` among the named accounts. An account that is not in
 * `providers`, or that has no known return, makes the answer unknown.
 */
const earliestFree = (
  accounts: ReadonlyArray<string>,
  providers: ReadonlyArray<Provider>,
): Date | null => {
  let earliest: Date | null = null;
  for (const account of accounts) {
    const provider = providers.find((found) => found.account === account);
    const free = provider === undefined ? undefined : payAgain(provider);
    if (free === undefined) return null;
    if (earliest === null || free < earliest) earliest = free;
  }
  return earliest;
};

const seatsOf = (seats: Seats, block: AgentNode): ReadonlyArray<Seat> =>
  block.role === "review"
    ? drawnBy(seats.reviewers, block.model)
    : seats.ladder.filter(
        (rung) =>
          isEnabled(rung) &&
          mayAuthor(rung) &&
          (block.model === "ladder" || rung.name === block.model),
      );
