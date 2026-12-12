/**
 * The Models page's board: what it shows from one read of the registry, and
 * the writes each drop on it sends. No I/O, so the page imports it.
 *
 * The columns, in the order the page stacks them as rows:
 * - one per ladder level that holds an enabled rung, cheapest first, with its
 *   enabled rungs in rank order. A level is labelled by its place, 1 up: the
 *   number the ladder stores only orders the levels, and has gaps. A level of
 *   disabled rungs only has no column: most stored levels hold one retired
 *   rung each.
 * - Reviewers.
 * - Available: every disabled rung, every model that no rung and no reviewer
 *   names, and the catalog candidates the operator's logins could run, not yet
 *   in the registry (a drop registers one first), in one group per catalog
 *   provider, providers by name.
 *
 * A drop names a zone, a column or the gap before level `at` (the gap at the
 * count of levels is the one after the last), and the writes it sends, in
 * order. A drop that enables a rung moves it first and enables it last, so a
 * refusal part way leaves it disabled; a drop that registers a candidate does
 * so first, so a refusal after leaves a registered model in Available.
 *
 * `packages/foreman-herdr/foreman/models-board.js` holds the same rules for the pane until the
 * pane retires.
 */

import { AccountView } from "./account.ts";
import { Schema as S } from "effect";

/** A rung as the registry reads it, with its trial record. */
export const RungStatus = S.Struct({
  rung: S.String,
  level: S.Int,
  harness: S.String,
  model: S.String,
  thinking: S.NullOr(S.String),
  enabled: S.Boolean,
  /** `retired`, `disabled`, or the model's derived `proven` / `trial`. */
  state: S.String,
  author: S.Boolean,
  slices: S.Int,
  succeeded: S.Int,
  avgRounds: S.NullOr(S.Finite),
  /** The account the rung spends, from its harness's login. */
  account: AccountView,
});
export type RungStatus = typeof RungStatus.Type;

/** One registered model with its harness. */
export const ModelEntry = S.Struct({
  model: S.String,
  harness: S.String,
  /** The catalog provider that names it, as `foreman models add --provider` stored it; not the account. */
  provider: S.String,
  /** The catalog identity (`provider/model`), which names the model across harnesses; null when none is recorded. */
  modelsDev: S.NullOr(S.String),
  retired: S.Boolean,
  /** The account a seat on this model spends, from its harness's login. */
  account: AccountView,
});
export type ModelEntry = typeof ModelEntry.Type;

export const BoardReviewer = S.Struct({
  name: S.String,
  model: S.String,
  harness: S.String,
  thinking: S.NullOr(S.String),
  /** The account the reviewer spends, from its harness's login. */
  account: AccountView,
});
export type BoardReviewer = typeof BoardReviewer.Type;

/** A catalog model the operator's logins could run, with what registering it needs. */
export const Candidate = S.Struct({
  /** The id `foreman models add` registers, in the harness's own naming. */
  model: S.String,
  harness: S.String,
  /** The catalog provider `foreman models add --provider` stores; not the account. */
  provider: S.String,
  /** Quota pool to create or join: the catalog's provider name. */
  pool: S.String,
  /** The catalog identity, `provider/model`. */
  modelsDev: S.String,
  /** The catalog's display name for the model. */
  name: S.String,
});
export type Candidate = typeof Candidate.Type;

/** One read of the registry: the ladder, the registered models and the reviewers. */
export const ModelBoard = S.Struct({
  rungs: S.Array(RungStatus),
  models: S.Array(ModelEntry),
  reviewers: S.Array(BoardReviewer),
});
export type ModelBoard = typeof ModelBoard.Type;

/**
 * Where a rung goes: in a level of its own just above or below a named rung's
 * level, or below the lowest level, which is the cheapest place; or into a
 * numbered level, beside the rungs already there. Adding one by appending a
 * row would put it above every paid rung.
 */
export const RungPlace = S.Union([
  S.TaggedStruct("Bottom", {}),
  S.TaggedStruct("Above", { rung: S.String }),
  S.TaggedStruct("Below", { rung: S.String }),
  S.TaggedStruct("Level", { level: S.Int }),
]);
export type RungPlace = typeof RungPlace.Type;

/**
 * One registry write a drop sends: each is one exported verb of
 * `foreman ladder`, `foreman reviewers` or `foreman models`. A null thinking
 * level passes no flag, so the harness's own default applies.
 */
export const ModelWrite = S.Union([
  S.TaggedStruct("LadderAdd", { rung: S.String, model: S.String, place: RungPlace }),
  S.TaggedStruct("LadderMove", { rung: S.String, place: RungPlace }),
  S.TaggedStruct("LadderLevel", { rung: S.String, level: S.Int }),
  S.TaggedStruct("LadderEnable", { rung: S.String }),
  S.TaggedStruct("LadderDisable", { rung: S.String }),
  S.TaggedStruct("LadderThinking", { rung: S.String, thinking: S.NullOr(S.String) }),
  S.TaggedStruct("ReviewersAdd", { model: S.String, thinking: S.NullOr(S.String) }),
  S.TaggedStruct("ReviewersRemove", { name: S.String }),
  S.TaggedStruct("ReviewersThinking", { name: S.String, thinking: S.NullOr(S.String) }),
  S.TaggedStruct("ModelsAdd", {
    model: S.String,
    harness: S.String,
    provider: S.String,
    pool: S.String,
    modelsDev: S.String,
  }),
]);
export type ModelWrite = typeof ModelWrite.Type;

/** A registered model or a catalog candidate that could run one catalog model. */
interface Route {
  readonly model: string;
  readonly harness: string;
  readonly provider: string;
  readonly modelsDev: string | null;
  readonly identity: string;
  readonly name?: string;
  readonly candidate?: Candidate;
}

export type Card =
  | {
      readonly kind: "rung";
      readonly key: string;
      readonly name: string;
      readonly model: string;
      readonly thinking: string | null;
      readonly rung: RungStatus;
    }
  | {
      readonly kind: "reviewer";
      readonly key: string;
      readonly name: string;
      readonly model: string;
      readonly thinking: string | null;
      readonly reviewer: BoardReviewer;
    }
  | {
      readonly kind: "model";
      readonly key: string;
      /** The catalog identity, or the model id when none is recorded. */
      readonly identity: string;
      readonly name: string;
      readonly model: string;
      readonly thinking: null;
      readonly harness: string;
      /** Set when the shown route is not registered yet. */
      readonly candidate: Candidate | undefined;
      /** Every harness the model could run in; `picks` chooses the shown one. */
      readonly routes: ReadonlyArray<Route>;
    };

export interface Group {
  readonly key: string;
  readonly label: string;
  readonly cards: ReadonlyArray<Card>;
}

export type Column =
  | {
      readonly kind: "level";
      readonly key: string;
      readonly label: string;
      readonly level: number;
      readonly cards: ReadonlyArray<Card>;
    }
  | {
      readonly kind: "reviewers";
      readonly key: "reviewers";
      readonly label: string;
      readonly cards: ReadonlyArray<Card>;
    }
  | {
      readonly kind: "available";
      readonly key: "available";
      readonly label: string;
      readonly groups: ReadonlyArray<Group>;
      readonly cards: ReadonlyArray<Card>;
    };

export type Zone =
  | { readonly kind: "gap"; readonly at: number }
  | { readonly kind: "column"; readonly key: string };

export interface Drop {
  readonly zone: Zone;
  readonly writes: ReadonlyArray<ModelWrite>;
}

/** The thinking levels a card's control steps through; null passes no flag. */
export const THINKING: ReadonlyArray<string | null> = [null, "low", "medium", "high"];

/** The level after `level`. A level outside the cycle, which only the command line sets, steps to none. */
export const nextThinking = (level: string | null): string | null =>
  THINKING[(THINKING.indexOf(level) + 1) % THINKING.length] ?? null;

/**
 * The board's columns. `picks` maps a model's identity to the index of the
 * route its card shows, for a model that runs in several harnesses.
 */
export const columnsOf = (
  board: ModelBoard,
  candidates: ReadonlyArray<Candidate> = [],
  picks: ReadonlyMap<string, number> = new Map(),
): ReadonlyArray<Column> => {
  const enabled = board.rungs.filter((rung) => rung.enabled);
  const levels = [...new Set(enabled.map((rung) => rung.level))].sort((a, b) => a - b);
  const seated = new Set([...board.rungs, ...board.reviewers].map((seat) => seat.model));
  return [
    ...levels.map((level, index): Column => ({
      kind: "level",
      key: `level:${level}`,
      label: `Level ${index + 1}`,
      level,
      cards: enabled.filter((rung) => rung.level === level).map(rungCard),
    })),
    {
      kind: "reviewers",
      key: "reviewers",
      label: "Reviewers",
      cards: board.reviewers.map((reviewer) => ({
        kind: "reviewer",
        key: `reviewer:${reviewer.name}`,
        name: reviewer.name,
        model: reviewer.model,
        thinking: reviewer.thinking,
        reviewer,
      })),
    },
    availableOf(board, seated, candidates, picks),
  ];
};

/**
 * Every drop `card` can make on `columns`, each with the writes it sends.
 * Dropping a card where it already stands sends nothing, so it is not listed.
 */
export const dropsOf = (
  card: Card,
  columns: ReadonlyArray<Column>,
  board: ModelBoard,
): ReadonlyArray<Drop> => {
  const levels = columns.flatMap((column) => (column.kind === "level" ? [column] : []));
  const home = columns.find((column) => column.cards.some((one) => one.key === card.key));
  const drops: Array<Drop> = [];
  if (card.kind === "rung" || card.kind === "model") {
    for (let at = 0; at <= levels.length; at++) {
      const place = gapPlace(levels, at, card);
      if (place !== undefined) {
        drops.push({ zone: { kind: "gap", at }, writes: placed(card, place, board) });
      }
    }
    for (const column of levels) {
      if (column !== home) {
        drops.push({
          zone: { kind: "column", key: column.key },
          writes: placed(card, { _tag: "Level", level: column.level }, board),
        });
      }
    }
  }
  if (card.kind === "rung" && card.rung.enabled) {
    drops.push({
      zone: { kind: "column", key: "available" },
      writes: [{ _tag: "LadderDisable", rung: card.name }],
    });
  }
  if (card.kind === "reviewer") {
    drops.push({
      zone: { kind: "column", key: "available" },
      writes: [{ _tag: "ReviewersRemove", name: card.name }],
    });
  }
  if (card.kind !== "reviewer" && !board.reviewers.some((one) => one.model === card.model)) {
    drops.push({
      zone: { kind: "column", key: "reviewers" },
      writes: registered(card, [
        { _tag: "ReviewersAdd", model: card.model, thinking: card.thinking },
      ]),
    });
  }
  return drops;
};

/** The write a card's thinking control sends: the next level in the cycle. A model card has no level of its own. */
export const thinkingWrite = (card: Card): ModelWrite | undefined => {
  const thinking = nextThinking(card.thinking);
  if (card.kind === "rung") return { _tag: "LadderThinking", rung: card.name, thinking };
  if (card.kind === "reviewer") return { _tag: "ReviewersThinking", name: card.name, thinking };
  return undefined;
};

/**
 * A new rung's name: its model's id, unless a rung has that name already, and
 * then the id with the first free `-2`, `-3`, ... after it. A rung's name is
 * the identity tasks record, so it is set once, here.
 */
export const rungNameFor = (model: string, rungs: ReadonlyArray<{ readonly rung: string }>) => {
  const taken = new Set(rungs.map((rung) => rung.rung));
  let name = model;
  for (let n = 2; taken.has(name); n++) name = `${model}-${n}`;
  return name;
};

/**
 * The Available column. A model is its catalog identity, so one model that
 * runs in several harnesses is one card; each harness it can run in is a
 * route (a registered one, or a catalog candidate). A route a rung or a
 * reviewer already uses is not offered.
 */
const availableOf = (
  board: ModelBoard,
  seated: ReadonlySet<string>,
  candidates: ReadonlyArray<Candidate>,
  picks: ReadonlyMap<string, number>,
): Column => {
  const known = new Set(board.models.map((one) => one.model));
  const routes: ReadonlyArray<Route> = [
    ...board.models
      .filter((one) => !one.retired && !seated.has(one.model))
      .map((one) => ({ ...one, identity: one.modelsDev ?? one.model })),
    ...candidates
      .filter((one) => !known.has(one.model))
      .map((one) => ({ ...one, identity: one.modelsDev, candidate: one })),
  ];
  const byIdentity = Map.groupBy(routes, (route) => route.identity);
  const models = [...byIdentity].map(([identity, list]): Card & { readonly provider: string } => {
    const route = list[(picks.get(identity) ?? 0) % list.length] ?? list[0]!;
    return {
      kind: "model",
      key: `model:${identity}`,
      identity,
      name: route.name ?? route.model,
      model: route.model,
      thinking: null,
      harness: route.harness,
      candidate: route.candidate,
      routes: list,
      provider: providerOfIdentity(identity, list),
    };
  });
  const disabled = board.rungs
    .filter((rung) => !rung.enabled)
    .map((rung) => ({
      card: rungCard(rung),
      provider: board.models.find((one) => one.model === rung.model)?.provider ?? "unknown",
    }));
  const providers = [
    ...new Set([...disabled.map((one) => one.provider), ...models.map((one) => one.provider)]),
  ].sort();
  const groups = providers.map((provider) => ({
    key: `available:${provider}`,
    label: provider,
    cards: [
      ...disabled.filter((one) => one.provider === provider).map((one) => one.card),
      ...models.filter((one) => one.provider === provider),
    ],
  }));
  return {
    kind: "available",
    key: "available",
    label: "Available",
    groups,
    cards: groups.flatMap((group) => group.cards),
  };
};

/** A model's catalog provider: from its identity, else the one its first route's row names. */
const providerOfIdentity = (identity: string, routes: ReadonlyArray<Route>): string =>
  identity.includes("/") && routes[0]?.modelsDev
    ? (identity.split("/")[0] ?? identity)
    : (routes[0]?.provider ?? "unknown");

const rungCard = (rung: RungStatus): Card => ({
  kind: "rung",
  key: `rung:${rung.rung}`,
  name: rung.rung,
  model: rung.model,
  thinking: rung.thinking,
  rung,
});

type LevelColumn = Extract<Column, { readonly kind: "level" }>;

/**
 * The place that puts a rung in a level of its own in the gap before level
 * column `at`: just below that column's level, or just above the last level
 * for the gap after it. With no level column, the bottom. The neighbour named
 * is never the dragged rung, and a gap beside a column that holds only the
 * dragged rung is no move at all, so it has no place.
 *
 * Just below the right-hand level, rather than just above the left-hand one,
 * puts the rung above every disabled rung between the two, so a task charged
 * on one of those still reaches it.
 */
const gapPlace = (
  levels: ReadonlyArray<LevelColumn>,
  at: number,
  card: Card,
): RungPlace | undefined => {
  if (levels.length === 0) return { _tag: "Bottom" };
  const others = (column: LevelColumn) => column.cards.filter((one) => one.key !== card.key);
  const alone = (column: LevelColumn | undefined) =>
    column !== undefined && others(column).length === 0;
  if (alone(levels[at]) || alone(levels[at - 1])) return undefined;
  const right = levels[at];
  if (right !== undefined) return { _tag: "Below", rung: others(right)[0]!.name };
  return { _tag: "Above", rung: others(levels[at - 1]!).at(-1)!.name };
};

/**
 * The writes that put `card` at `place`: a rung moves there (a numbered level
 * joins it, any other place is a level of its own), and a disabled one is
 * enabled after; a model becomes a rung there, named by `rungNameFor`, with no
 * thinking level.
 */
const placed = (card: Card, place: RungPlace, board: ModelBoard): ReadonlyArray<ModelWrite> => {
  if (card.kind === "model") {
    return registered(card, [
      { _tag: "LadderAdd", rung: rungNameFor(card.model, board.rungs), model: card.model, place },
    ]);
  }
  if (card.kind !== "rung") return [];
  const move: ModelWrite =
    place._tag === "Level"
      ? { _tag: "LadderLevel", rung: card.name, level: place.level }
      : { _tag: "LadderMove", rung: card.name, place };
  return card.rung.enabled ? [move] : [move, { _tag: "LadderEnable", rung: card.name }];
};

/**
 * `writes`, led by the `ModelsAdd` that registers the card's model when it is
 * a catalog candidate: a rung and a reviewer need a registry row for their
 * model first.
 */
const registered = (card: Card, writes: ReadonlyArray<ModelWrite>): ReadonlyArray<ModelWrite> => {
  if (card.kind !== "model" || card.candidate === undefined) return writes;
  const { model, harness, provider, pool, modelsDev } = card.candidate;
  return [{ _tag: "ModelsAdd", model, harness, provider, pool, modelsDev }, ...writes];
};
