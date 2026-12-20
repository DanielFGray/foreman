import { Array as Arr, Context, Effect, Layer, Option, Order, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { store } from "tasks";
import type { Rung } from "./ladder.ts";
import type { Reviewer } from "./reviewers.ts";
import type { ModelEntry, RungPlace, RungStatus } from "./models-board.ts";
import { Refused, RegistryError } from "./errors.ts";
import { accountView, routeOf, spendsOf } from "./account.ts";
import { Logins } from "./logins.ts";

/**
 * The model registry: the ladder, and the facts about each model on it.
 *
 * It is the `ladder` and `models` tables of the task store (`TASKS_DB`, else
 * `~/.tasks/tasks.db`), reached through the `SqlClient` the process shares with
 * the task layer, so the order of the models, their launch settings and the
 * record of how each one fared live in one file. Foreman reads the ladder from
 * it on every start and refuses to run without it: a second copy of the order
 * in a config file is a copy that can disagree.
 *
 * Models themselves (harness, pool) are rows the task store's migrations
 * define and the operator seeds with `foreman models add`. This module edits
 * the ladder, which is the part an operator reorders, enables and disables,
 * and the reviewers, the list a review block takes its reader from: a model
 * may be a rung, a reviewer, both or neither, and each rung and reviewer
 * states its own thinking level.
 *
 * `Registry` is the service. The free effects below it (`readLadder`,
 * `writeRows`, ...) are `Registry.use` over its members, for callers that
 * want one read without naming the service.
 */

/**
 * One ladder row as an operator edits it. The list is sorted by (level, rank),
 * and a write takes the rank from the position in the list.
 */
export interface LadderRow {
  readonly rung: string;
  readonly level: number;
  readonly model: string;
  readonly enabled: boolean;
  readonly author: boolean;
  readonly unmetered: boolean;
  readonly note: string | null;
  /** The rung's thinking level; null passes no flag, so the harness's default applies. */
  readonly thinking: string | null;
}

/** A reviewer as `foreman reviewers add` states it. */
export interface NewReviewer {
  readonly name: string;
  readonly model: string;
  /** No flag, so the harness's own default, when absent. */
  readonly thinking: Option.Option<string>;
}

/** A model as `foreman models add` states it. */
export interface NewModel {
  readonly model: string;
  readonly harness: string;
  /** The catalog provider that names the model (herd's identity); never the account it spends. */
  readonly provider: string;
  readonly pool: string;
  readonly limitScope: "pool" | "model";
  /** The catalog identity (`provider/model`), when the model has one. */
  readonly modelsDev: Option.Option<string>;
}

const PoolNameRow = Schema.Struct({ pool: Schema.String });

/** SQLite keeps a flag as 0 or 1; a row that holds anything else is a defect. */
const EditableRow = Schema.Struct({
  rung: Schema.String,
  level: Schema.Int,
  model: Schema.String,
  enabled: Schema.BooleanFromBit,
  author: Schema.BooleanFromBit,
  unmetered: Schema.BooleanFromBit,
  note: Schema.OptionFromNullOr(Schema.String),
  thinking: Schema.OptionFromNullOr(Schema.String),
});

const RungRow = Schema.Struct({
  rung: Schema.String,
  level: Schema.Int,
  model: Schema.String,
  enabled: Schema.BooleanFromBit,
  author: Schema.BooleanFromBit,
  unmetered: Schema.BooleanFromBit,
  harness: Schema.String,
  thinking: Schema.OptionFromNullOr(Schema.String),
  retired: Schema.BooleanFromBit,
});

const StatusRow = Schema.Struct({
  rung: Schema.String,
  level: Schema.Int,
  harness: Schema.String,
  model: Schema.String,
  thinking: Schema.OptionFromNullOr(Schema.String),
  enabled: Schema.BooleanFromBit,
  author: Schema.BooleanFromBit,
  retired: Schema.BooleanFromBit,
  status: Schema.String,
  slices: Schema.Finite,
  succeeded: Schema.Finite,
  avg_rounds: Schema.OptionFromNullOr(Schema.Finite),
});

const ModelRow = Schema.Struct({
  model: Schema.String,
  harness: Schema.String,
  provider: Schema.String,
  models_dev: Schema.NullOr(Schema.String),
  retired: Schema.BooleanFromBit,
});

const ModelIdRow = Schema.Struct({ model: Schema.String });
const FoldRow = Schema.Struct({
  model: Schema.String,
  models_dev: Schema.NullOr(Schema.String),
  notes: Schema.NullOr(Schema.String),
});
const PriceRow = Schema.Struct({
  model: Schema.String,
  source: Schema.String,
  input: Schema.NullOr(Schema.Number),
  output: Schema.NullOr(Schema.Number),
  cache_read: Schema.NullOr(Schema.Number),
  cache_write: Schema.NullOr(Schema.Number),
});
const AliasRow = Schema.Struct({ alias: Schema.String, model: Schema.String });
const SeatRow = Schema.Struct({ seat: Schema.String });
const TargetRow = Schema.Struct({
  harness: Schema.String,
  models_dev: Schema.NullOr(Schema.String),
  notes: Schema.NullOr(Schema.String),
});

const PoolRow = Schema.Struct({ pool: Schema.String, harness: Schema.String });

/** One seat that runs a model name: the harness that lists it, and its pool. */
export type SeatName = typeof PoolRow.Type;

const ReviewerRow = Schema.Struct({
  reviewer: Schema.String,
  model: Schema.String,
  thinking: Schema.OptionFromNullOr(Schema.String),
  harness: Schema.String,
});

const ReviewerNameRow = Schema.Struct({ reviewer: Schema.String });

/** The size summary view's columns are the view's to name, so its rows stay loose. */
const SummaryRow = Schema.Record(Schema.String, Schema.Unknown);

/** Decodes the rows a query answered; a row the schema refuses is a defect. */
const rowsOf =
  <A, I>(schema: Schema.Codec<A, I>) =>
  (rows: ReadonlyArray<unknown>) =>
    Schema.decodeUnknownEffect(Schema.Array(schema))(rows).pipe(Effect.orDie);

export class Registry extends Context.Service<Registry>()("Registry", {
  make: Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const logins = yield* Logins;

    /** Each seat's account: its route, read against the logins the routes need. */
    const withSpends = <A extends { readonly harness: string; readonly model: string }>(
      seats: ReadonlyArray<A>,
    ) =>
      Effect.gen(function* () {
        const routes = seats.map(routeOf);
        const reading = yield* logins.of(routes);
        return seats.map((seat, index) => ({ seat, spends: spendsOf(routes[index]!, reading) }));
      });

    /**
     * The ladder, cheapest level first, with each rung's harness from its model.
     * A rung whose model is retired reads as disabled: retirement is how a model
     * leaves for quality, and it must leave dispatch with it.
     */
    const readLadder = Effect.gen(function* () {
      const rungs = yield* sql`SELECT l.rung, l.level, l.model, l.enabled, l.author,
            l.unmetered, l.thinking, m.harness, m.retired
       FROM ladder l JOIN models m USING (model)
      ORDER BY l.level, l.rank`.pipe(Effect.flatMap(rowsOf(RungRow)));
      return (yield* withSpends(rungs)).map(({ seat: row, spends }): Rung => ({
        name: row.rung,
        harness: row.harness,
        level: row.level,
        model: row.model,
        spends,
        enabled: row.enabled && !row.retired,
        author: row.author,
        unmetered: row.unmetered,
        thinking: Option.getOrUndefined(row.thinking),
      }));
    }).pipe(storeStep("reading the ladder"));

    /** The ladder joined to `model_status`, for `foreman ladder` to print. */
    const readStatus = Effect.gen(function* () {
      const rows =
        yield* sql`SELECT l.rung, l.level, s.harness, s.model, l.thinking, l.enabled, l.author,
            s.retired, s.status, s.slices, s.succeeded, s.avg_rounds
       FROM ladder l JOIN model_status s USING (model) ORDER BY l.level, l.rank`.pipe(
          Effect.flatMap(rowsOf(StatusRow)),
        );
      return (yield* withSpends(rows)).map(({ seat: row, spends }): RungStatus => ({
        rung: row.rung,
        level: row.level,
        harness: row.harness,
        model: row.model,
        thinking: Option.getOrNull(row.thinking),
        enabled: row.enabled,
        state: row.retired ? "retired" : row.enabled ? row.status : "disabled",
        author: row.author,
        slices: row.slices,
        succeeded: row.succeeded,
        avgRounds: Option.getOrNull(row.avg_rounds),
        account: accountView(spends),
      }));
    }).pipe(storeStep("reading the ladder's record"));

    /** Every model the registry knows, by model id. */
    const readModels = Effect.gen(function* () {
      const rows =
        yield* sql`SELECT model, harness, provider, retired, models_dev FROM models ORDER BY model`.pipe(
          Effect.flatMap(rowsOf(ModelRow)),
        );
      return (yield* withSpends(rows)).map(
        ({ seat: { models_dev, ...row }, spends }): ModelEntry => ({
          ...row,
          modelsDev: models_dev,
          account: accountView(spends),
        }),
      );
    }).pipe(storeStep("reading the models"));

    /**
     * Every seat that runs the model name: one per harness that lists it, or
     * spells it as an alias. The same name in two harnesses is two seats, and a
     * caller picks one by the harness that launched the run.
     */
    const seatsNamed = (model: string) =>
      Effect.gen(function* () {
        return yield* sql`SELECT m.harness, m.pool FROM models m WHERE m.model = ${model}
          UNION
          SELECT m.harness, m.pool FROM aliases a
            JOIN models m ON m.model = a.model AND m.harness = a.harness
          WHERE a.alias = ${model}`.pipe(Effect.flatMap(rowsOf(PoolRow)));
      }).pipe(storeStep("reading the models"));

    /**
     * The reviewers, by name. A reviewer whose model is retired is left out: it
     * is never dispatched, and a drawing pinned to it does not run.
     */
    const readReviewers = Effect.gen(function* () {
      const rows = yield* sql`SELECT r.reviewer, r.model, r.thinking, m.harness
       FROM reviewers r JOIN models m USING (model)
      WHERE m.retired = 0 ORDER BY r.reviewer`.pipe(Effect.flatMap(rowsOf(ReviewerRow)));
      return (yield* withSpends(rows)).map(({ seat: row, spends }): Reviewer => ({
        name: row.reviewer,
        harness: row.harness,
        model: row.model,
        spends,
        // A reviewer has no allowance switch: the account's reading describes it.
        unmetered: false,
        thinking: Option.getOrUndefined(row.thinking),
      }));
    }).pipe(storeStep("reading the reviewers"));

    /** The failure for a reviewer name that is not listed: it names the ones that are. */
    const noReviewer = (name: string) =>
      Effect.gen(function* () {
        const names = yield* sql`
          SELECT reviewer FROM reviewers ORDER BY reviewer`.pipe(
          Effect.flatMap(rowsOf(ReviewerNameRow)),
        );
        return yield* new Refused({
          detail: `no reviewer ${name}; reviewers: ${names.map((one) => one.reviewer).join(", ") || "none"}`,
        });
      });

    /**
     * Adds a model. Creates its pool when missing, and refuses a model id that
     * is already listed. A cold store needs this before any ladder rung.
     */
    const addModel = (entry: NewModel) =>
      Effect.gen(function* () {
        const taken = yield* sql`
          SELECT model FROM models WHERE model = ${entry.model}`.pipe(
          Effect.flatMap(rowsOf(ModelIdRow)),
        );
        if (taken.length > 0) {
          return yield* new Refused({
            detail: `model ${entry.model} is already listed`,
          });
        }
        const spells = yield* sql`SELECT model FROM aliases
          WHERE harness = ${entry.harness} AND alias = ${entry.model}`.pipe(
          Effect.flatMap(rowsOf(ModelIdRow)),
        );
        if (spells.length > 0) {
          return yield* new Refused({
            detail: `${entry.model} is an alias of ${spells[0]?.model} in ${entry.harness}; a name is a model or an alias within one harness, not both`,
          });
        }
        yield* sql.withTransaction(
          Effect.gen(function* () {
            const pools = yield* sql`
              SELECT pool FROM pools WHERE pool = ${entry.pool}`.pipe(
              Effect.flatMap(rowsOf(PoolNameRow)),
            );
            if (pools.length === 0) {
              yield* sql`INSERT INTO pools (pool, harness, provider_default)
                VALUES (${entry.pool}, ${entry.harness}, ${entry.provider})`;
            }
            yield* sql`INSERT INTO models (model, provider, pool, harness, limit_scope, models_dev)
              VALUES (${entry.model}, ${entry.provider}, ${entry.pool},
                      ${entry.harness}, ${entry.limitScope}, ${Option.getOrNull(entry.modelsDev)})`;
          }),
        );
      }).pipe(storeStep("adding a model"));

    /**
     * Makes `alias` another spelling of `model`, within the model's harness: the
     * runs that harness filed under it are rewritten to the model's one name,
     * keeping the spelling in `raw_model`, and runs written later are filed under
     * it too (`Runs.openRun`). The same spelling in another harness is left
     * alone: it names that harness's own model. The target is the name the
     * ladder and reviewers launch, so a spelling that a rung or reviewer still
     * names is refused: point them at the target first. A models row of the
     * spelling in the same harness is folded into the target: each field the
     * target lacks (catalog identity, notes) and its price are carried over, and
     * the row is removed, so one name is not both a model and an alias within
     * that harness. Two different values for one field are a conflict and are
     * refused: the operator says which stands. Every check and every write is
     * one transaction, so a refusal changes nothing. Answers what moved.
     */
    const addAlias = (alias: string, model: string) =>
      sql
        .withTransaction(
          Effect.gen(function* () {
            if (alias === model) {
              return yield* new Refused({ detail: `${alias} cannot be an alias of itself` });
            }
            const targets =
              yield* sql`SELECT harness, models_dev, notes FROM models WHERE model = ${model}`.pipe(
                Effect.flatMap(rowsOf(TargetRow)),
              );
            const target = targets[0];
            if (target === undefined) {
              return yield* new Refused({
                detail: `${model} has no row in the models table; an alias names a listed model`,
              });
            }
            const { harness } = target;
            const aliases =
              yield* sql`SELECT alias, model FROM aliases WHERE harness = ${harness}`.pipe(
                Effect.flatMap(rowsOf(AliasRow)),
              );
            if (aliases.some((row) => row.alias === model)) {
              return yield* new Refused({
                detail: `${model} is itself an alias; name the model it spells`,
              });
            }
            const existing = aliases.find((row) => row.alias === alias);
            if (existing !== undefined && existing.model !== model) {
              return yield* new Refused({
                detail: `${alias} is already an alias of ${existing.model}`,
              });
            }
            if (aliases.some((row) => row.model === alias)) {
              return yield* new Refused({
                detail: `${alias} is the target of another alias; alias those to ${model} first`,
              });
            }
            const spelling = yield* sql`SELECT model, models_dev, notes FROM models
              WHERE model = ${alias} AND harness = ${harness}`
              .pipe(Effect.flatMap(rowsOf(FoldRow)))
              .pipe(Effect.map((rows) => rows[0]));
            const carried: Array<string> = [];
            if (spelling !== undefined) {
              const seats = yield* sql`
                SELECT rung AS seat FROM ladder WHERE model = ${alias}
                UNION ALL SELECT reviewer AS seat FROM reviewers WHERE model = ${alias}`.pipe(
                Effect.flatMap(rowsOf(SeatRow)),
              );
              if (seats.length > 0) {
                return yield* new Refused({
                  detail: `${alias} is still the model of ${seats.map((row) => row.seat).join(", ")}; move them to ${model} first`,
                });
              }
              if (
                spelling.models_dev !== null &&
                target.models_dev !== null &&
                spelling.models_dev !== target.models_dev
              ) {
                return yield* new Refused({
                  detail: `${alias} names ${spelling.models_dev} in the catalog and ${model} names ${target.models_dev}; clear one before aliasing`,
                });
              }
              if (target.models_dev === null && spelling.models_dev !== null) {
                yield* sql`UPDATE models SET models_dev = ${spelling.models_dev} WHERE model = ${model}`;
                carried.push(`catalog identity ${spelling.models_dev}`);
              }
              if (target.notes === null && spelling.notes !== null) {
                yield* sql`UPDATE models SET notes = ${spelling.notes} WHERE model = ${model}`;
                carried.push("notes");
              }
              const prices = yield* sql`SELECT model, source, input, output, cache_read, cache_write
                FROM prices WHERE model IN (${alias}, ${model})`.pipe(
                Effect.flatMap(rowsOf(PriceRow)),
              );
              const spent = prices.find((row) => row.model === alias);
              const kept = prices.find((row) => row.model === model);
              if (spent !== undefined && kept !== undefined) {
                const { model: _a, ...theirs } = spent;
                const { model: _b, ...ours } = kept;
                if (JSON.stringify(theirs) !== JSON.stringify(ours)) {
                  return yield* new Refused({
                    detail: `${alias} and ${model} both have a price and the prices differ; remove one before aliasing`,
                  });
                }
                yield* sql`DELETE FROM prices WHERE model = ${alias}`;
              } else if (spent !== undefined) {
                yield* sql`UPDATE prices SET model = ${model} WHERE model = ${alias}`;
                carried.push(`price (now applies to every run of ${model})`);
              }
              yield* sql`DELETE FROM models WHERE model = ${alias} AND harness = ${harness}`;
            }
            yield* sql`INSERT OR IGNORE INTO aliases (harness, alias, model) VALUES (${harness}, ${alias}, ${model})`;
            const rewritten = yield* sql`UPDATE runs
              SET raw_model = coalesce(raw_model, model), model = ${model}
              WHERE model = ${alias} AND kind = ${harness} RETURNING id`;
            return { rewritten: rewritten.length, carried };
          }),
        )
        .pipe(storeStep("adding an alias"));

    /** Adds a reviewer. Its model must have a row, and its name must be new. */
    const addReviewer = (reviewer: NewReviewer) =>
      Effect.gen(function* () {
        const model = yield* sql`
          SELECT model FROM models WHERE model = ${reviewer.model}`.pipe(
          Effect.flatMap(rowsOf(ModelIdRow)),
        );
        if (model.length === 0) {
          return yield* new Refused({
            detail: `model "${reviewer.model}" has no row in the models table`,
          });
        }
        const taken = yield* sql`
          SELECT reviewer FROM reviewers WHERE reviewer = ${reviewer.name}`.pipe(
          Effect.flatMap(rowsOf(ReviewerNameRow)),
        );
        if (taken.length > 0) {
          return yield* new Refused({
            detail: `reviewer ${reviewer.name} is already listed`,
          });
        }
        yield* sql`INSERT INTO reviewers (reviewer, model, thinking)
          VALUES (${reviewer.name}, ${reviewer.model}, ${Option.getOrNull(reviewer.thinking)})`;
      }).pipe(storeStep("adding a reviewer"));

    /**
     * Sets the thinking level the reviewer named `name` starts at; none passes no
     * flag, so the harness's own default applies. Fails naming the reviewers there
     * are when there is no such reviewer.
     */
    const setReviewerThinking = (name: string, thinking: Option.Option<string>) =>
      Effect.gen(function* () {
        const changed = yield* sql`
          UPDATE reviewers SET thinking = ${Option.getOrNull(thinking)}
           WHERE reviewer = ${name} RETURNING reviewer`.pipe(
          Effect.flatMap(rowsOf(ReviewerNameRow)),
        );
        if (changed.length === 0) return yield* noReviewer(name);
      }).pipe(storeStep("setting a reviewer's thinking level"));

    /** Removes the reviewer named `name`, or fails naming the reviewers there are. */
    const removeReviewer = (name: string) =>
      Effect.gen(function* () {
        const removed = yield* sql`
          DELETE FROM reviewers WHERE reviewer = ${name} RETURNING reviewer`.pipe(
          Effect.flatMap(rowsOf(ReviewerNameRow)),
        );
        if (removed.length === 0) return yield* noReviewer(name);
      }).pipe(storeStep("removing a reviewer"));

    /** Landed slices, rounds and cost per success, by model and size. */
    const sizeSummary = Effect.gen(function* () {
      return (yield* sql`
        SELECT * FROM size_summary ORDER BY size, cost_per_success_usd`.pipe(
        Effect.flatMap(rowsOf(SummaryRow)),
      )) as ReadonlyArray<Record<string, unknown>>;
    }).pipe(storeStep("reading the size summary"));

    /** The ladder as editable rows, for `foreman ladder` and its editor. */
    const readRows = Effect.gen(function* () {
      const rows = yield* sql`SELECT rung, level, model, enabled, author, unmetered, note, thinking
       FROM ladder ORDER BY level, rank`.pipe(Effect.flatMap(rowsOf(EditableRow)));
      return rows.map((row): LadderRow => ({
        ...row,
        note: Option.getOrNull(row.note),
        thinking: Option.getOrNull(row.thinking),
      }));
    }).pipe(storeStep("reading the ladder rows"));

    /**
     * Replaces the ladder with these rows, sorted by level; inside a level they
     * keep the order given.
     *
     * Rung names are the identity tasks record, so a renamed rung is a different
     * rung, and a task that recorded the other name positions nothing. Ranks are
     * rewritten from the sorted list, so the stored rank is the order of the rows
     * by (level, rank). Everything is validated before anything is written, and
     * the write is one transaction, so a bad edit leaves the ladder unchanged.
     */
    const writeRows = (rows: ReadonlyArray<LadderRow>) =>
      Effect.gen(function* () {
        const known = new Set(
          (yield* sql`SELECT model FROM models`.pipe(Effect.flatMap(rowsOf(ModelIdRow)))).map(
            (row) => row.model,
          ),
        );
        const problems = [
          ...(rows.length === 0 ? ["the ladder needs at least one rung"] : []),
          ...rows.flatMap((row, index) =>
            rows.findIndex((other) => other.rung === row.rung) !== index
              ? [`rung "${row.rung}" appears twice`]
              : [],
          ),
          ...rows
            .filter((row) => !known.has(row.model))
            .map(
              (row) =>
                `rung "${row.rung}" names model "${row.model}", which has no row in the models table`,
            ),
          ...rows
            .filter((row) => !Number.isSafeInteger(row.level))
            .map((row) => `rung "${row.rung}" has level ${row.level}, which is not an integer`),
          ...(rows.some((row) => row.enabled) ? [] : ["every rung is disabled"]),
        ];
        if (problems.length > 0) return yield* new Refused({ detail: problems.join("; ") });

        yield* sql.withTransaction(
          Effect.gen(function* () {
            yield* sql`DELETE FROM ladder`;
            yield* Effect.forEach(
              Arr.sort(
                rows,
                Order.mapInput(Order.Number, (row: LadderRow) => row.level),
              ),
              (row, index) =>
                sql`INSERT INTO ladder(rank, level, rung, model, enabled, author, unmetered, note, thinking)
                VALUES (${index + 1}, ${row.level}, ${row.rung}, ${row.model}, ${row.enabled ? 1 : 0},
                        ${row.author ? 1 : 0}, ${row.unmetered ? 1 : 0}, ${row.note}, ${row.thinking})`,
              { discard: true },
            );
          }),
        );
      }).pipe(storeStep("writing the ladder"));

    /** Adds `row` to the ladder at `place`, in one validated write. */
    const addRow = (row: Omit<LadderRow, "level">, place: RungPlace) =>
      Effect.gen(function* () {
        const rows = yield* readRows;
        if (rows.some((other) => other.rung === row.rung)) {
          return yield* new Refused({ detail: `rung ${row.rung} is already on the ladder` });
        }
        yield* writeRows(yield* placed(rows, row, place));
      });

    /** Moves a rung to `place`, which gives it a new level; nothing else about it changes. */
    const moveRow = (rung: string, place: RungPlace) =>
      Effect.gen(function* () {
        const rows = yield* readRows;
        const row = yield* rowOf(rows, rung);
        if ((place._tag === "Above" || place._tag === "Below") && place.rung === rung) {
          return yield* new Refused({ detail: `${rung} cannot move next to itself` });
        }
        const rest = rows.filter((other) => other.rung !== rung);
        yield* writeRows(yield* placed(rest, row, place));
      });

    /** Rewrites one rung with `change`, in one validated write. */
    const changeRow = (rung: string, change: (row: LadderRow) => LadderRow) =>
      Effect.gen(function* () {
        const rows = yield* readRows;
        yield* rowOf(rows, rung);
        yield* writeRows(rows.map((row) => (row.rung === rung ? change(row) : row)));
      });

    return {
      readLadder,
      readStatus,
      readModels,
      seatsNamed,
      addModel,
      addAlias,
      readReviewers,
      addReviewer,
      setReviewerThinking,
      removeReviewer,
      sizeSummary,
      readRows,
      writeRows,
      addRow,
      moveRow,
      changeRow,
    } as const;
  }),
}) {
  /**
   * The registry over a `SqlClient` and `Logins` the caller provides, so
   * services share one connection and one tick's login reading.
   */
  static readonly layerSql = Layer.effect(this, this.make);

  /** Default registry: `Registry` over the process's shared connection and this machine's logins. */
  static readonly layer = Registry.layerSql.pipe(
    Layer.provideMerge(store),
    Layer.provideMerge(Logins.layer),
  );
}

/** The ladder, cheapest level first, with each rung's harness from its model. */
export const readLadder = Registry.use((registry) => registry.readLadder);

/** The ladder joined to `model_status`, for `foreman ladder` to print. */
export const readStatus = Registry.use((registry) => registry.readStatus);

/** Every model the registry knows, by model id. */
export const readModels = Registry.use((registry) => registry.readModels);

/** Adds a model, creating its pool when missing. */
export const addModel = (entry: NewModel) => Registry.use((registry) => registry.addModel(entry));

/** Makes `alias` another spelling of `model`, and files its runs under `model`. */
export const addAlias = (alias: string, model: string) =>
  Registry.use((registry) => registry.addAlias(alias, model));

/** The reviewers, by name; a reviewer whose model is retired is left out. */
export const readReviewers = Registry.use((registry) => registry.readReviewers);

/** Adds a reviewer. Its model must have a row, and its name must be new. */
export const addReviewer = (reviewer: NewReviewer) =>
  Registry.use((registry) => registry.addReviewer(reviewer));

/** Sets a reviewer's thinking level; none passes no flag. */
export const setReviewerThinking = (name: string, thinking: Option.Option<string>) =>
  Registry.use((registry) => registry.setReviewerThinking(name, thinking));

/** Removes the reviewer named `name`, or fails naming the reviewers there are. */
export const removeReviewer = (name: string) =>
  Registry.use((registry) => registry.removeReviewer(name));

/** Landed slices, rounds and cost per success, by model and size. */
export const sizeSummary = Registry.use((registry) => registry.sizeSummary);

/** The ladder as editable rows, for `foreman ladder` and its editor. */
export const readRows = Registry.use((registry) => registry.readRows);

/** Replaces the ladder with these rows, validated, in one transaction. */
export const writeRows = (rows: ReadonlyArray<LadderRow>) =>
  Registry.use((registry) => registry.writeRows(rows));

/** Adds `row` to the ladder at `place`, in one validated write. */
export const addRow = (row: Omit<LadderRow, "level">, place: RungPlace) =>
  Registry.use((registry) => registry.addRow(row, place));

/** Moves a rung to `place`, which gives it a new level. */
export const moveRow = (rung: string, place: RungPlace) =>
  Registry.use((registry) => registry.moveRow(rung, place));

/** Rewrites one rung with `change`, in one validated write. */
export const changeRow = (rung: string, change: (row: LadderRow) => LadderRow) =>
  Registry.use((registry) => registry.changeRow(rung, change));

/** The row named `rung`, or a failure that lists the rungs there are. */
const rowOf = (rows: ReadonlyArray<LadderRow>, rung: string) => {
  const row = rows.find((other) => other.rung === rung);
  return row === undefined
    ? Effect.fail(
        new Refused({
          detail: `no rung ${rung}; rungs: ${rows.map((other) => other.rung).join(", ")}`,
        }),
      )
    : Effect.succeed(row);
};

/**
 * `rows` with `row` put at `place`. A `Level` place joins that level, ranked
 * last in it. Any other place is a level of its own: it takes the level the
 * place names, and every level from there up moves up one to make room. The
 * level a moved rung leaves may stay empty, which orders nothing.
 */
const placed = (rows: ReadonlyArray<LadderRow>, row: Omit<LadderRow, "level">, place: RungPlace) =>
  Effect.gen(function* () {
    if (place._tag === "Level") return [...rows, { ...row, level: place.level }];
    const level =
      place._tag === "Bottom"
        ? (rows[0]?.level ?? 1)
        : (yield* rowOf(rows, place.rung)).level + (place._tag === "Above" ? 1 : 0);
    return [
      ...rows.map((other) => (other.level >= level ? { ...other, level: other.level + 1 } : other)),
      { ...row, level },
    ];
  });

/** Parses the editor's text: a JSONC array of rows, with comments allowed. */
export const parseRows = (text: string): ReadonlyArray<LadderRow> => {
  const raw: unknown = Bun.JSONC.parse(text);
  return Schema.decodeUnknownSync(Schema.Array(RowFile))(raw).map((row) => ({
    rung: row.rung,
    level: row.level,
    model: row.model,
    enabled: row.enabled,
    author: row.author,
    unmetered: row.unmetered,
    note: row.note ?? null,
    thinking: row.thinking ?? null,
  }));
};

/** The editor's text: one object per rung, so a reorder is moving a block. */
export const renderRows = (rows: ReadonlyArray<LadderRow>): string =>
  [
    "// The ladder, cheapest level first. `level` groups the rungs: levels climb in",
    "// number, and the rungs of one level share the author work. Inside a level,",
    "// order is the rank; move a block to re-rank it.",
    "// A rung's name is what tasks record: renaming one makes a new rung.",
    "// `model` must already have a row in the registry's models table.",
    "// `thinking` is the level the rung's harness is started at; a rung without",
    "// one passes no flag, so the harness's own default applies.",
    "// `author: false` keeps a rung out of the author pick without retiring it.",
    "[",
    ...rows.map(
      (row) =>
        "  " +
        JSON.stringify({
          rung: row.rung,
          level: row.level,
          model: row.model,
          thinking: row.thinking ?? undefined,
          enabled: row.enabled,
          ...(row.author ? {} : { author: false }),
          ...(row.unmetered ? { unmetered: true } : {}),
          ...(row.note ? { note: row.note } : {}),
        }) +
        ",",
    ),
    "]",
    "",
  ].join("\n");

const RowFile = Schema.Struct({
  rung: Schema.NonEmptyString,
  level: Schema.Int,
  model: Schema.NonEmptyString,
  thinking: Schema.optional(Schema.NullOr(Schema.NonEmptyString)),
  enabled: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  author: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(true))),
  unmetered: Schema.Boolean.pipe(Schema.withDecodingDefault(Effect.succeed(false))),
  note: Schema.optional(Schema.NullOr(Schema.String)),
});

/**
 * What a store failure says, for a message an operator reads.
 *
 * A `SqlError` stringifies as "Failed to execute statement" alone; the
 * database's own words (a lock, a missing table) are on its `reason.cause`.
 */
export function reasonOf(error: unknown): string {
  const cause = (error as { reason?: { cause?: unknown } } | null)?.reason?.cause;
  if (cause instanceof Error) return cause.message;
  return cause === undefined ? String(error) : String(cause);
}

/**
 * Turns a store failure into a `RegistryError` that names the step it came
 * from. A `RegistryError` from a step inside passes through, and so does a
 * `Refused`: a write that breaks a ladder rule is the operator's to fix, not a
 * store that failed, so a page shows it as an answer.
 */
export const storeStep =
  (step: string) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.catchIf(isStoreFailure, (cause) =>
        Effect.fail(new RegistryError({ detail: `${step} in the task store: ${reasonOf(cause)}` })),
      ),
    );

const isStoreFailure = <E>(error: E): error is Exclude<E, RegistryError | Refused> =>
  !(error instanceof RegistryError || error instanceof Refused);

/** The seats that run a model name, one per harness; a spelling that is an alias answers for its model. */
export const seatsNamed = (model: string) => Registry.use((registry) => registry.seatsNamed(model));
