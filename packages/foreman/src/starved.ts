import type { Provider } from "./dispatcher/model.ts";
import { isEnabled, mayAuthor, providerOf, type Seat } from "./ladder.ts";
import type { ProjectPipeline } from "./pipeline-file.ts";
import type { AgentNode } from "./pipeline.ts";
import { walledSeats } from "./quota.ts";
import { drawnBy, type Seats } from "./reviewers.ts";

/** An agent block that cannot run now: every seat it may use is on a spent account. */
export interface StarvedBlock {
  readonly project: string;
  readonly node: string;
  /** The spent accounts that stop its seats, in the order its seats name them. */
  readonly accounts: ReadonlyArray<string>;
}

/**
 * The agent blocks whose every seat is walled by a spent account.
 *
 * The wall is `walledSeats`, the set the dispatcher's pick passes over, so
 * unmetered seats and unreadable accounts are never in it. The seats of a block
 * are the ones its model rule may draw: the enabled author rungs for `ladder`,
 * the enabled author rung it names, every reviewer for `reviewers`, or the one
 * reviewer it names. A block with no seat is a drawing problem, not a wallet's.
 */
export const starvedBlocks = (
  pipelines: ReadonlyMap<string, ProjectPipeline>,
  seats: Seats,
  providers: ReadonlyArray<Provider>,
): ReadonlyArray<StarvedBlock> => {
  const walled = walledSeats(providers);
  return [...pipelines].flatMap(([project, found]) =>
    found._tag !== "Runs"
      ? []
      : found.pipeline.nodes.flatMap((node): ReadonlyArray<StarvedBlock> => {
          if (node.kind !== "agent") return [];
          const drawn = seatsOf(seats, node);
          const spent = node.role === "author" ? walled.author : walled.review;
          if (drawn.length === 0 || !drawn.every((seat) => spent.has(seat.name))) return [];
          const accounts = [...new Set(drawn.map(providerOf))].filter(
            (account): account is string => account !== undefined,
          );
          return [{ project, node: node.id, accounts }];
        }),
  );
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
