import type { AccountView } from "./account.ts";
import { Argument, Command, Flag } from "effect/cli";
import { Console, Effect, Match, Option } from "effect";
import {
  ladderAdd,
  ladderDisable,
  ladderEnable,
  ladderLevel,
  ladderMove,
  ladderThinking,
} from "./ladder-command.ts";
import type { ModelWrite } from "./models-board.ts";
import { reviewersAdd, reviewersRemove, reviewersThinking } from "./reviewers-command.ts";
import { ModelCatalog } from "./model-candidates.ts";
import { addAlias, addModel, readModels } from "./registry.ts";

/**
 * `foreman models`: seed and list the registry's models table.
 *
 * A cold store has a schema and no rows. Ladder and reviewer commands need a
 * model row first, so this is the bootstrap step before either.
 */
export const modelsCommand = Command.make(
  "models",
  { json: Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Emit JSON")) },
  ({ json }) =>
    Effect.gen(function* () {
      const models = yield* readModels;
      if (json) return yield* Console.log(JSON.stringify(models, null, 2));
      if (models.length === 0) return yield* Console.log("there are no models");
      for (const entry of models) {
        const state = entry.retired ? " (retired)" : "";
        yield* Console.log(
          `${entry.model}  ${entry.harness}  ${accountLine(entry.account)}${state}`,
        );
      }
    }),
).pipe(
  Command.withDescription("List the models the registry knows"),
  Command.withSubcommands([add(), alias(), candidates()]),
);

/** The account a model's seats spend, or who holds its login and why that login was unread. */
const accountLine = (account: AccountView): string =>
  account.unreadable === null ? account.name : `${account.name} unread: ${account.unreadable}`;

/** Register a model; its pool is created when it does not exist yet. */
export const modelsAdd = (input: {
  readonly model: string;
  readonly harness: string;
  readonly provider: string;
  readonly pool: string;
  readonly limitScope: "pool" | "model";
  readonly modelsDev: Option.Option<string>;
}) => addModel(input).pipe(Effect.as(input.model));

/**
 * Sends one write a Models board drop names, through the verb the CLI runs
 * for it, with the CLI's defaults: a new rung is enabled with no note, a new
 * reviewer is named by its model and bills the account its model names, and a
 * registered candidate's allowance is its pool's.
 */
export const modelsWrite = (write: ModelWrite) =>
  Match.valueTags(write, {
    LadderAdd: ({ rung, model, place }) =>
      ladderAdd({
        rung,
        model,
        thinking: Option.none(),
        enabled: true,
        note: Option.none(),
        place,
      }).pipe(Effect.asVoid),
    LadderMove: (input) => ladderMove(input).pipe(Effect.asVoid),
    LadderLevel: (input) => ladderLevel(input).pipe(Effect.asVoid),
    LadderEnable: (input) => ladderEnable(input).pipe(Effect.asVoid),
    LadderDisable: (input) => ladderDisable(input).pipe(Effect.asVoid),
    LadderThinking: ({ rung, thinking }) =>
      ladderThinking({ rung, thinking: Option.fromNullOr(thinking) }).pipe(Effect.asVoid),
    ReviewersAdd: ({ model, thinking }) =>
      reviewersAdd({
        name: model,
        model,
        thinking: Option.fromNullOr(thinking),
      }).pipe(Effect.asVoid),
    ReviewersRemove: (input) => reviewersRemove(input).pipe(Effect.asVoid),
    ReviewersThinking: ({ name, thinking }) =>
      reviewersThinking({ name, thinking: Option.fromNullOr(thinking) }).pipe(Effect.asVoid),
    ModelsAdd: ({ modelsDev, ...rest }) =>
      modelsAdd({ ...rest, limitScope: "pool", modelsDev: Option.some(modelsDev) }).pipe(
        Effect.asVoid,
      ),
  });

/**
 * `foreman models alias`: another spelling of one model, within the model's
 * harness. A harness reports the model it ran under its own name (`sonnet`,
 * `claude-sonnet-5-5`), and the records count one model by one name.
 */
function alias() {
  return Command.make(
    "alias",
    {
      spelling: Argument.String("spelling").pipe(
        Argument.withDescription("The other name the harness reports, as in runs.model"),
      ),
      model: Argument.String("model").pipe(
        Argument.withDescription("The listed model it spells: the name its rung launches"),
      ),
    },
    ({ spelling, model }) =>
      Effect.gen(function* () {
        const { rewritten, carried } = yield* addAlias(spelling, model);
        yield* Console.log(`${spelling} is now ${model}: ${rewritten} runs filed under it`);
        if (carried.length > 0) yield* Console.log(`carried to ${model}: ${carried.join(", ")}`);
      }),
  ).pipe(
    Command.withDescription(
      "Make a spelling another name for a listed model within its harness, and file that harness's runs recorded under it under the model",
    ),
  );
}

function add() {
  return Command.make(
    "add",
    {
      model: Argument.String("model").pipe(
        Argument.withDescription("The exact harness id, such as opencode/claude-sonnet-5"),
      ),
      harness: Flag.String("harness").pipe(
        Flag.withDescription("The program that runs it: claude, codex, cursor, opencode, pi, …"),
      ),
      provider: Flag.String("provider").pipe(
        Flag.withDescription(
          "The catalog provider that names the model (herd's identity); the account it spends is read from the harness's login",
        ),
      ),
      pool: Flag.String("pool").pipe(
        Flag.withDescription("Quota pool name; created when it does not exist yet"),
      ),
      limitScope: Flag.Literals("limit-scope", ["pool", "model"]).pipe(
        Flag.optional,
        Flag.withDescription("Whether the allowance is the pool's or the model's (default: pool)"),
      ),
      modelsDev: Flag.String("models-dev").pipe(
        Flag.optional,
        Flag.withDescription("The models.dev identity, `provider/model`, for catalog prices"),
      ),
    },
    ({ model, harness, provider, pool, limitScope, modelsDev }) =>
      Effect.gen(function* () {
        yield* modelsAdd({
          model,
          harness,
          provider,
          pool,
          limitScope: Option.getOrElse(limitScope, (): "pool" | "model" => "pool"),
          modelsDev,
        });
        yield* Console.log(`${model}: added (${harness}, pool ${pool})`);
      }),
  );
}

/**
 * Models the operator could register: the models.dev catalog, kept to the
 * accounts they are signed in to (`readLogins`) and minus the registry's own.
 * Each row carries the flags `models add` takes.
 */
function candidates() {
  return Command.make(
    "candidates",
    {
      json: Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Emit JSON")),
      catalog: Flag.String("catalog").pipe(
        Flag.optional,
        Flag.withDescription("Local models.dev api.json path (offline / tests)"),
      ),
    },
    ({ json, catalog }) =>
      Effect.gen(function* () {
        const registered = new Set((yield* readModels).map((entry) => entry.model));
        const found = (yield* (yield* ModelCatalog).candidates).filter(
          (one) => !registered.has(one.model),
        );
        if (json) return yield* Console.log(JSON.stringify(found, null, 2));
        if (found.length === 0) return yield* Console.log("there are no candidates");
        for (const one of found) yield* Console.log(`${one.model}  ${one.harness}  ${one.pool}`);
      }).pipe(Effect.provide(ModelCatalog.from(catalog))),
  ).pipe(
    Command.withDescription(
      "List catalog models the operator's logins could run and the registry lacks",
    ),
  );
}
