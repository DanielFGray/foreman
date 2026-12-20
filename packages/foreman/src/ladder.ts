import { Array as Arr, Order, Schema as S } from "effect";
import { spendsName, type Spends } from "./account.ts";

/**
 * The models foreman may use, as an ordered list of levels, cheapest first.
 *
 * A level holds any number of rungs, and the rungs of one level are peers that
 * share the author work: an author is the least recently started affordable
 * rung of the lowest level the task may take. The array holds every rung,
 * sorted by (level, rank); rank is the order inside a level and breaks ties.
 * There are no price or power numbers to drift out of step with the list. A
 * task that fails a rung records that failure, and one failure on any rung of
 * a level sends the task up a level. A rung's `author` switch takes it out of
 * the author pick without changing the order.
 *
 * The ladder decides only who writes. A review block reads from the
 * reviewers, a list of its own (`src/reviewers.ts`).
 *
 * A task never names the model that runs next. It records which models have
 * already failed it, and the rung is chosen here from what is available —
 * so retiring a model, or spending its allowance, moves work onto the next one
 * that can take it instead of stranding it. Above the last level is the
 * operator, who sits outside the array: a rung with no harness and no model is
 * a different kind of thing, and an explicit entry invites putting a person in
 * the middle, where every task below them would stall behind somebody asleep.
 */
export type Ladder = ReadonlyArray<Rung>;

/**
 * A model foreman launches as an agent: a ladder rung, which writes, or a
 * reviewer (`src/reviewers.ts`), which reads. The launch, the run record and
 * the account read only these fields.
 */
export interface Seat {
  /** How this entry is named in labels, in the runs it records, and on the dashboard. */
  readonly name: string;

  /** The harness kind: the program that runs (see `harnessLaunch`). */
  readonly harness: string;

  /**
   * The model this entry runs. Each harness is told in the way it accepts one —
   * `--model` for claude and codex, a private-server config for opencode — and
   * that mapping lives in `src/harness.ts`, not here. Absent means the
   * harness picks, which is what a rung named after a harness rather than a
   * model wants.
   */
  readonly model: string | undefined;

  /**
   * The account whose allowance this entry spends, derived from the login its
   * harness holds (`routeOf`, `spendsOf` in `src/account.ts`), or the login that
   * could not be read. Quota belongs to an account rather than to a rung, so
   * this is what several entries share when they draw on one plan.
   */
  readonly spends: Spends;

  /**
   * Whether the account's allowance says nothing about this entry's room.
   * False means the allowance describes it.
   *
   * A model served on promotional access — a launch give-away, a partner's
   * sponsored endpoint — draws on a pool other than the one the account's
   * percentage measures. Walling such a rung on that percentage is the one false
   * wall there is: it passes over work the account can still pay for, and the
   * task then waits for a reset that does not free that pool.
   *
   * Stated rather than derived, because only the operator knows which models a
   * provider is currently sponsoring. Getting it wrong in this direction is the
   * safe one: a metered rung left out is dispatched on an empty account and
   * meets the wall itself.
   */
  readonly unmetered: boolean;

  /**
   * How hard the model thinks, such as `low` or `medium`. Each rung and each
   * reviewer states its own, so two entries of one model may think
   * differently. The adapter turns it into the flag the harness takes. Absent,
   * or on a harness with no such flag, no flag is passed and the harness's own
   * default applies.
   */
  readonly thinking?: string | undefined;
}

/** One rung of the ladder: a seat that writes, at a level. */
export interface Rung extends Seat {
  /**
   * The level this rung stands at. Levels climb in number, and the rungs of one
   * level are peers. An integer the operator sets (`foreman ladder level`).
   */
  readonly level: number;

  /**
   * Whether foreman may dispatch this rung.
   *
   * A retired model stays in the ladder, disabled, so it keeps its level: the
   * failures it recorded still say "cheaper than the level above was not
   * enough", which is the whole of what a rung means. Deleting the entry
   * drops the model from the rating, and the failures naming it stop
   * positioning anything.
   */
  readonly enabled: boolean;

  /**
   * Whether this rung may author.
   *
   * Independent of `enabled`: a model that must never write keeps `author:
   * false` without being retired. The `ladder` model rule and a pin to this
   * rung both require it on.
   */
  readonly author: boolean;
}

/** Whether foreman may dispatch a rung: everything but a retirement. */
export const isEnabled = (rung: Rung): boolean => rung.enabled;

/** Whether this rung may take an author block (`ladder` or a pin). */
export const mayAuthor = (rung: Rung): boolean => rung.author;

/** Whether this entry's room is described by the allowance of its account. */
export const isMetered = (seat: Seat): boolean => !seat.unmetered;

/** The quota scope a usage wall stops: a metered account or an unmetered workspace pool. */
export const UsageWallScope = S.Union([
  S.TaggedStruct("Account", { account: S.String }),
  S.TaggedStruct("Workspace", { account: S.String }),
]);
export type UsageWallScope = typeof UsageWallScope.Type;

export const usageWallScopeOf = (seat: Seat): UsageWallScope =>
  seat.unmetered
    ? { _tag: "Workspace", account: accountOf(seat) }
    : { _tag: "Account", account: accountOf(seat) };

/** The seats a recorded wall stops, matching the wall's actual scope. */
export const seatsOnWall = (
  seats: ReadonlyArray<Seat>,
  scope: UsageWallScope,
): ReadonlyArray<Seat> =>
  scope._tag === "Account"
    ? seats.filter((seat) => isMetered(seat) && accountOf(seat) === scope.account)
    : seats.filter((seat) => !isMetered(seat) && accountOf(seat) === scope.account);

export const usageWallLabel = (scope: UsageWallScope): string =>
  scope._tag === "Account" ? scope.account : `${scope.account} free workspace`;

/**
 * Which rung authors next, and why there is none when there is none.
 *
 * `Waiting` and `Yours` are different answers and must not be collapsed. A
 * rung nobody can pay for is a fact about a wallet that an allowance reset
 * clears by itself, so the task waits in the queue; a ladder whose every rung
 * has already failed the task is a fact about the work, and only a person can
 * answer it.
 */
export type Choice =
  | { readonly _tag: "Dispatch"; readonly rung: Rung }
  | {
      readonly _tag: "Waiting";
      /** The rungs on a spent account that the task would take once the account has room. */
      readonly walled: ReadonlyArray<string>;
      /** The rungs the task would take, held back because their account is on break (`paced`). Empty when none is. */
      readonly onBreak: ReadonlyArray<string>;
    }
  | { readonly _tag: "Yours" };

/**
 * The latest run start of each rung, by rung name: the turn order inside a
 * level. A rung with no entry has never started, and so takes the first turn.
 */
export type LastStarts = ReadonlyMap<string, Date>;

/**
 * The rung that writes the code next: from the lowest level above every level
 * that has failed this task, the affordable rung that started least recently.
 *
 * `failures` is what the task durably records. A failure naming a rung absent
 * from the config cannot be positioned and so constrains nothing — dropping
 * that model from the config takes it out of the rating.
 *
 * `walled` names the rungs whose account is spent. They are unavailable rather
 * than failed: nothing about an allowance is evidence about a model, so the
 * search steps over them without the task recording anything, and the ordinary
 * rung is chosen again once the account has room.
 *
 * `size` is the task's `size:N` label, or `undefined` when it has none. It sets
 * the start level (`startFloorFor`); a failure can only raise the floor above it.
 *
 * `lastStarts` orders the rungs of one level, so its peers take turns. Empty,
 * the order is the rank, which keeps a one-shot reader deterministic.
 *
 * `drawn` names the accounts this same tick has already dispatched an author
 * on, and is a preference rather than a wall. Every free slot in one tick reads
 * the same allowances, so without it a tick's whole burst draws on the cheapest
 * funded account until that account dies mid-round — which is a fact about the
 * wallet, answered by the next reading, not by which model happened to be first
 * in the list.
 *
 * `paced` names the rungs whose account is on break (`breakOf`): its spend is
 * ahead of its clock. A rung on that set starts no new work. When every peer of
 * the lowest level is on it the answer is `Waiting`, and a higher level is
 * never reached to get round the break. A break is the account's own pace, not
 * evidence about a model, so the task records nothing and the ordinary rung is
 * chosen again once the clock has caught up.
 *
 * It can never turn a `Dispatch` into a `Waiting`: when every affordable rung
 * draws on an account already spent this tick, the first affordable rung in
 * turn order is taken anyway. An account that has room is never called spent,
 * and a rung whose account cannot be named is never treated as drawn on.
 */
export const authorFor = (
  ladder: Ladder,
  failures: ReadonlyArray<string>,
  size: number | undefined,
  walled: ReadonlySet<string> = new Set(),
  drawn: ReadonlySet<string> = new Set(),
  lastStarts: LastStarts = new Map(),
  paced: ReadonlySet<string> = new Set(),
): Choice => {
  const floor = Math.max(startFloorFor(ladder, size), floorFor(ladder, failures));
  const candidates = ladder.filter(
    (candidate) => candidate.level >= floor && isEnabled(candidate) && mayAuthor(candidate),
  );
  const affordable = Arr.sort(
    candidates.filter((candidate) => !walled.has(candidate.name)),
    turnOrder(lastStarts),
  );
  const peers = affordable.filter((candidate) => candidate.level === affordable[0]?.level);
  const onPace = peers.filter((candidate) => !paced.has(candidate.name));
  if (peers[0] !== undefined && onPace.length === 0) {
    const level = peers[0].level;
    return {
      _tag: "Waiting",
      walled: candidates
        .filter((candidate) => walled.has(candidate.name) && candidate.level <= level)
        .map((candidate) => candidate.name),
      onBreak: peers.map((candidate) => candidate.name),
    };
  }
  const undrawn = (candidate: Rung) => !drawn.has(accountOf(candidate));
  const rung =
    onPace.find(undrawn) ??
    affordable.find((candidate) => undrawn(candidate) && !paced.has(candidate.name)) ??
    onPace[0];
  if (rung !== undefined) return { _tag: "Dispatch", rung };
  return candidates.length === 0
    ? { _tag: "Yours" }
    : { _tag: "Waiting", walled: candidates.map((candidate) => candidate.name), onBreak: [] };
};

/**
 * Level first, then the least recently started, then rank. The sort is stable
 * and the ladder is in rank order, so rank needs no key of its own.
 */
const turnOrder = (lastStarts: LastStarts): Order.Order<Rung> =>
  Order.combine(
    Order.mapInput(Order.Number, (rung: Rung) => rung.level),
    leastRecentFirst(lastStarts),
  );

/** The seat whose last run started longest ago first; one that never started before all. */
export const leastRecentFirst = (lastStarts: LastStarts): Order.Order<Seat> =>
  Order.mapInput(
    Order.Number,
    (seat: Seat) => lastStarts.get(seat.name)?.getTime() ?? Number.NEGATIVE_INFINITY,
  );

/**
 * The lowest level a task may start at, from its `size:N` label. Size 1 and 2
 * start at the bottom level. A larger task, or one with no size (`undefined`),
 * starts at the lowest level above the bottom that has a rung able to author,
 * so the bottom rungs see only small work. When no such level exists, every
 * task starts at the bottom: a start level with nothing to author is a park,
 * which is worse than a small task on a cheap rung.
 */
export const startFloorFor = (ladder: Ladder, size: number | undefined): number => {
  const bottom = ladder[0]?.level ?? 0;
  if (size !== undefined && size <= 2) return bottom;
  const above = ladder
    .filter((rung) => rung.level > bottom && isEnabled(rung) && mayAuthor(rung))
    .map((rung) => rung.level);
  return above.length === 0 ? bottom : Math.min(...above);
};

/**
 * The lowest level an author may take after the task's failures: one above the
 * highest level that has failed this task, else the bottom level.
 *
 * Levels, not names, so a failure on a retired rung still holds the work
 * above its level as long as that rung keeps its place in the config. One
 * failure on any rung of a level puts every rung of that level below the floor.
 */
export const floorFor = (ladder: Ladder, failures: ReadonlyArray<string>): number =>
  failures.reduce((floor, failure) => {
    const level = levelOf(ladder, failure);
    return level === undefined ? floor : Math.max(floor, level + 1);
  }, ladder[0]?.level ?? 0);

/** Where a rung sits in the order of the array, or nothing for one the config has dropped. */
export const rankOf = (ladder: Ladder, name: string): number | undefined => {
  const rank = ladder.findIndex((rung) => rung.name === name);
  return rank < 0 ? undefined : rank;
};

/** The level a rung stands at, or nothing for one the config has dropped. */
export const levelOf = (ladder: Ladder, name: string): number | undefined =>
  ladder.find((rung) => rung.name === name)?.level;

/**
 * The names of the rungs at the named rung's level, the named rung among them.
 * Only the named rung for one the config has dropped: it has no level left to
 * share.
 */
export const levelPeers = (ladder: Ladder, name: string): ReadonlyArray<string> => {
  const level = levelOf(ladder, name);
  return level === undefined
    ? [name]
    : ladder.filter((rung) => rung.level === level).map((rung) => rung.name);
};

/**
 * The highest-ranked rung a task records as having failed it. It stands at the
 * highest failed level, the level the operator's correction takes back.
 *
 * Unrecognised names are skipped rather than guessed at: a failure that cannot
 * be positioned is not holding the task anywhere, so removing it would correct
 * nothing.
 */
export const highestFailure = (
  ladder: Ladder,
  failures: ReadonlyArray<string>,
): string | undefined =>
  failures.reduce<{ name: string; rank: number } | undefined>((highest, failure) => {
    const rank = rankOf(ladder, failure);
    if (rank === undefined) return highest;
    return highest === undefined || rank > highest.rank ? { name: failure, rank } : highest;
  }, undefined)?.name;

/**
 * Whether a level with this many stopped attempts is spent, so the task
 * records the failure and moves up a level.
 *
 * An agent that stops without finishing says nothing about its model — a
 * crash, a timeout and a usage wall all end the same way — so the first
 * `attemptsPerLevel - 1` stops retry the level, each on the rung whose turn it
 * is, and the one that reaches `attemptsPerLevel` fails the rung that ran it.
 * Judgements never count: a reviewer sending work back, or a branch that broke
 * verification, fails the rung on the strength of the verdict alone.
 */
export const levelSpent = (attempts: number, attemptsPerLevel: number): boolean =>
  attempts >= attemptsPerLevel;

/** The rungs foreman may dispatch, in rating order — what a chooser offers. */
export const dispatchable = (ladder: Ladder): ReadonlyArray<Rung> => ladder.filter(isEnabled);

/** How an empty ladder tells the operator to seed the registry. */
export const EMPTY_LADDER =
  "the ladder table has no rungs; seed one with `foreman models add <model> --harness <kind> --provider <id> --pool <name>`, then `foreman ladder add <rung> <model>`, then `foreman reviewers add <model>`";

/**
 * Why this ladder cannot dispatch, or undefined when it can. Checked on every
 * tick, because the ladder is edited while the fleet runs.
 *
 * A duplicate name makes both "the next rung up" and "which rung failed this
 * task" ambiguous, and the second is durable: tasks record rung names, so a
 * name that means two things corrupts work already filed. A ladder of nothing
 * but retired rungs has ranks and no models, so every task would resolve to
 * the operator.
 */
export const ladderProblem = (ladder: Ladder): string | undefined => {
  if (ladder.length === 0) return EMPTY_LADDER;
  const duplicate = ladder.find(
    (rung, index) => ladder.findIndex((other) => other.name === rung.name) !== index,
  );
  if (duplicate) {
    return `two rungs are named "${duplicate.name}" — rung names are how tasks record which models have failed them, so they must be unique`;
  }
  if (dispatchable(ladder).length === 0) {
    return "every rung in the registry is disabled — a retired rung keeps its place so old failures still position, but at least one rung must be dispatchable";
  }
  return undefined;
};

/** The name of the account a seat spends: the key its allowance, its walls and its spread use. */
export const accountOf = (seat: Seat): string => spendsName(seat.spends);

/**
 * Every distinct account the ladder and the reviewers draw on, which is what
 * to ask about.
 *
 * Dispatchable rungs only: a retired rung keeps its place so failures naming
 * it still position, but nothing will ever spend its account again, and an
 * allowance nothing can spend stays off the list.
 *
 * Metered seats only, for the same reason and the same way: an account whose
 * every seat is fed by a promotional pool is asked nothing, because no reading
 * of it could stop a dispatch. It is probed once per tick, so this saves a
 * request per tick rather than tidying a list.
 */
export const accountsOf = (
  ladder: Ladder,
  reviewers: ReadonlyArray<Seat> = [],
): ReadonlyArray<Spends> => [
  ...new Map(
    [...dispatchable(ladder), ...reviewers]
      .filter(isMetered)
      .map((seat) => [accountOf(seat), seat.spends] as const),
  ).values(),
];

/**
 * The rungs a spent account stops: the dispatchable ones on it whose room that
 * allowance describes.
 */
export const rungsOn = (ladder: Ladder, account: string): ReadonlyArray<string> =>
  seatsOn(dispatchable(ladder), account);

/**
 * The seats a spent account stops: those on it whose room that allowance
 * describes.
 *
 * An unmetered seat is left out even though it draws on the same account. The
 * reading is about the metered pool, and a seat fed by a promotional one has
 * room whatever the pool says — so including it would stop work the account can
 * still do.
 */
export const seatsOn = (seats: ReadonlyArray<Seat>, account: string): ReadonlyArray<string> =>
  seats.filter((seat) => accountOf(seat) === account && isMetered(seat)).map((seat) => seat.name);
