import { Argument, CliError, Command, Flag } from "effect/cli";
import { Console, Effect, Layer, Match, Option, Schema } from "effect";
import { launchArguments } from "./harness.ts";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { catalogLayer } from "./model-advice-catalog.ts";
import { Paths } from "./paths.ts";
import { quotaOn } from "./quota-reading.ts";
import { NonNegativeTokenCount, runSuggest } from "./model-advice-run.ts";
import { Quota } from "./quota.ts";
import {
  addRow,
  changeRow,
  moveRow,
  type LadderRow,
  parseRows,
  readModels,
  readReviewers,
  readRows,
  readStatus,
  sizeSummary,
  renderRows,
  writeRows,
} from "./registry.ts";
import type { RungPlace, RungStatus } from "./models-board.ts";
import { RegistryError } from "./errors.ts";
import { reviewerJson } from "./reviewers-command.ts";

/**
 * `foreman ladder`: read and edit the registry's ladder.
 *
 * The ladder lives in a database, and a database is awkward to edit by hand.
 * `edit` hands it to your editor as a short list of objects, one per rung, and
 * applies what you save in one validated transaction, so reordering is moving a
 * block and a typo changes nothing. These commands touch only the ladder; the
 * models behind it are rows from `foreman models add`. The pane's verbs (list,
 * the root --json document, add, move, level, enable, disable, thinking) are
 * exported Effects the CLI and the coming UI contract both call.
 */

const json = Flag.Boolean("json").pipe(Flag.withDefault(false), Flag.withDescription("Emit JSON"));

/** The ladder by level: state, roles, trial record and launch arguments. */
export const ladderList = () => readStatus;

/**
 * Every rung in (level, rank) order with its level, every model, and the
 * reviewers as `foreman reviewers --json` prints them — one read for a front
 * end that draws both lists.
 */
export const ladderDocument = () =>
  Effect.gen(function* () {
    return {
      rungs: yield* readStatus,
      models: yield* readModels,
      reviewers: (yield* readReviewers).map(reviewerJson),
    };
  });

/** Add a rung at `place`. */
export const ladderAdd = (input: {
  readonly rung: string;
  readonly model: string;
  readonly thinking: Option.Option<string>;
  readonly enabled: boolean;
  readonly note: Option.Option<string>;
  readonly place: RungPlace;
}) =>
  Effect.gen(function* () {
    yield* addRow(
      {
        rung: input.rung,
        model: input.model,
        // The row stores `null` for no value; converted at the storage boundary.
        thinking: Option.getOrNull(input.thinking),
        enabled: input.enabled,
        author: true,
        unmetered: false,
        note: Option.getOrNull(input.note),
      },
      input.place,
    );
    return { rung: input.rung, place: input.place };
  });

/** Move a rung to a level of its own at `place`. */
export const ladderMove = (input: { readonly rung: string; readonly place: RungPlace }) =>
  Effect.gen(function* () {
    yield* moveRow(input.rung, input.place);
    return { rung: input.rung, place: input.place };
  });

/** Put a rung in a numbered level beside the rungs already there. */
export const ladderLevel = (input: { readonly rung: string; readonly level: number }) =>
  Effect.gen(function* () {
    yield* changeRow(input.rung, (row) => ({ ...row, level: input.level }));
    return { rung: input.rung, level: input.level };
  });

/** Let foreman dispatch a rung again. */
export const ladderEnable = (input: { readonly rung: string }) =>
  changeRow(input.rung, (row) => ({ ...row, enabled: true })).pipe(Effect.as(input.rung));

/** Stop dispatching a rung; it keeps its place so old failures still position. */
export const ladderDisable = (input: { readonly rung: string }) =>
  changeRow(input.rung, (row) => ({ ...row, enabled: false })).pipe(Effect.as(input.rung));

/**
 * Turn a rung's author role on or off without retiring it: it keeps its level
 * and rank, so the failures naming it still position the work above it.
 */
export const ladderAuthor = (input: { readonly rung: string; readonly on: boolean }) =>
  changeRow(input.rung, (row) => ({ ...row, author: input.on })).pipe(Effect.as(input.rung));

/**
 * Set the thinking level a rung starts at. `Option.none` clears it so the
 * harness's own default applies.
 */
export const ladderThinking = (input: {
  readonly rung: string;
  readonly thinking: Option.Option<string>;
}) =>
  Effect.gen(function* () {
    yield* changeRow(input.rung, (row) => ({
      ...row,
      thinking: Option.getOrNull(input.thinking),
    }));
    return { rung: input.rung, thinking: input.thinking };
  });

const list = Command.make("list", { json }, ({ json }) =>
  Effect.gen(function* () {
    const rows = yield* ladderList();
    if (json) return yield* Console.log(JSON.stringify(rows, null, 2));
    if (rows.length === 0)
      return yield* Console.log(
        "the ladder is empty: foreman models add <model> --harness <harness> --provider <provider>, then foreman ladder add <rung> <model>",
      );
    for (const row of rows) {
      const record =
        row.slices === 0
          ? "no trials"
          : `${row.succeeded}/${row.slices} landed, ${row.avgRounds ?? "?"} rounds avg`;
      const roles = `author ${row.author ? "on" : "off"}`;
      yield* Console.log(
        `${String(row.level).padStart(2)}  ${row.rung.padEnd(26)} ${row.state.padEnd(8)} ${roles}  ${row.model}  ${record}  ${launchHint(row)}`,
      );
    }
  }),
).pipe(
  Command.withDescription(
    "Print the ladder by level: state, roles, trial record and launch arguments",
  ),
);

/** Cost per landed slice by model and size: read it before starting a size a level up. */
const size = Command.make("size", {}, () =>
  Effect.gen(function* () {
    const rows = yield* sizeSummary;
    if (rows.length === 0) return yield* Console.log("no trials carry a size yet");
    for (const row of rows) yield* Console.log(JSON.stringify(row));
  }),
).pipe(Command.withDescription("Landed slices, rounds and cost per success, by model and size"));

/**
 * Where the registry and the world disagree: a rung whose model is absent from
 * `opencode models`, and a free opencode model no rung names.
 *
 * The free check compares against the ladder, not the model registry: a model
 * row with no rung is capacity foreman has not put to work, and reading the
 * whole registry as "named" hid every such row.
 */
export const driftFindings = (
  listed: ReadonlySet<string>,
  rungs: ReadonlyArray<Pick<RungStatus, "harness" | "state" | "rung" | "model">>,
): ReadonlyArray<string> => {
  const named = new Set(rungs.map((row) => row.model));
  return [
    ...rungs
      .filter(
        (row) => row.harness === "opencode" && row.state !== "disabled" && !listed.has(row.model),
      )
      .map((row) => `drift: rung ${row.rung} names ${row.model}, which opencode no longer lists`),
    ...[...listed]
      .filter((model) => /\bfree\b/.test(model) && !named.has(model))
      .map((model) => `candidate: ${model} is free in opencode and named by no rung`),
  ];
};

/**
 * An empty listing is a failed probe, not proof that every rung is gone, so it
 * stops the check instead of reporting every rung as drifted.
 */
const drift = Command.make("drift", {}, () =>
  Effect.gen(function* () {
    const probe = yield* Effect.promise(async () => {
      const process = Bun.spawn(["opencode", "models"], { stdout: "pipe", stderr: "pipe" });
      const [out, err] = await Promise.all([
        new Response(process.stdout).text(),
        new Response(process.stderr).text(),
      ]);
      return { code: await process.exited, out, err };
    });
    const listed = new Set(
      probe.out
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean),
    );
    if (probe.code !== 0 || listed.size === 0) {
      return yield* new RegistryError({
        detail: `\`opencode models\` listed nothing (exit ${probe.code}); run it again. ${probe.err.trim()}`,
      });
    }
    const findings = driftFindings(listed, yield* readStatus);
    yield* Console.log(findings.length ? findings.join("\n") : "no drift");
  }),
).pipe(Command.withDescription("Rungs opencode no longer lists, and free models no rung names"));

const edit = Command.make("edit", {}, () =>
  Effect.gen(function* () {
    const before = yield* readRows;
    const dir = mkdtempSync(join(tmpdir(), "foreman-ladder-"));
    const file = join(dir, "ladder.jsonc");
    try {
      writeFileSync(file, renderRows(before));
      const editor = process.env["VISUAL"] ?? process.env["EDITOR"] ?? "vi";
      const exit = yield* Effect.promise(
        () =>
          Bun.spawn(["sh", "-c", `${editor} "$1"`, "sh", file], {
            stdio: ["inherit", "inherit", "inherit"],
          }).exited,
      );
      if (exit !== 0) {
        return yield* new RegistryError({ detail: `${editor} exited ${exit}; ladder unchanged` });
      }
      const after = yield* Effect.try({
        try: () => parseRows(readFileSync(file, "utf8")),
        catch: (cause) => new RegistryError({ detail: `could not read your edit: ${cause}` }),
      });
      yield* writeRows(after);
      // The stored order, not the text's: a write sorts the rows by level.
      yield* Console.log(describeChange(before, yield* readRows));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }),
).pipe(Command.withDescription("Edit the ladder in $EDITOR; reorder, enable, add or drop rungs"));

const rung = Argument.String("rung").pipe(Argument.withDescription("A rung name"));

const model = Argument.String("model").pipe(
  Argument.withDescription("The rung's model; it must have a row in the models table"),
);
const above = Flag.String("above").pipe(
  Flag.withDescription("Put the rung just above this one"),
  Flag.optional,
);
const below = Flag.String("below").pipe(
  Flag.withDescription("Put the rung just below this one"),
  Flag.optional,
);
const disabled = Flag.Boolean("disabled").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Add it disabled"),
);
const into = Flag.Int("level").pipe(
  Flag.withDescription("Put the rung in this level, beside the rungs already there"),
  Flag.optional,
);
const note = Flag.String("note").pipe(Flag.withDescription("A note on the rung"), Flag.optional);
const thinkingFlag = Flag.String("thinking").pipe(
  Flag.withSchema(Schema.NonEmptyString),
  Flag.withDescription(
    "How hard it thinks, such as low, medium or high (default: no flag, so the harness's own default)",
  ),
  Flag.optional,
);

const add = Command.make(
  "add",
  { rung, model, thinking: thinkingFlag, above, below, level: into, disabled, note },
  (args) =>
    Effect.gen(function* () {
      const place = yield* placeOf(args);
      const result = yield* ladderAdd({
        rung: args.rung,
        model: args.model,
        thinking: args.thinking,
        enabled: !args.disabled,
        note: args.note,
        place,
      });
      yield* Console.log(`${result.rung}: added ${whereOf(result.place)}`);
    }),
).pipe(
  Command.withDescription(
    "Add a rung in a level of its own: just --above or --below a rung's level, or at the bottom (the cheapest place); or in --level n beside its rungs",
  ),
);

const move = Command.make("move", { rung, above, below }, (args) =>
  Effect.gen(function* () {
    const place = yield* placeOf({ ...args, level: Option.none() });
    const result = yield* ladderMove({ rung: args.rung, place });
    yield* Console.log(`${result.rung}: moved ${whereOf(result.place)}`);
  }),
).pipe(
  Command.withDescription(
    "Move a rung to a level of its own: just --above or --below a rung's level, or to the bottom (the cheapest place)",
  ),
);

const levelNumber = Argument.Int("level").pipe(
  Argument.withDescription(
    "The level: levels climb in number, and the rungs of one level are peers",
  ),
);

/**
 * Put a rung in a level. Rungs that share a level share the author work, and
 * one failure on any of them sends a task up a level.
 */
const level = Command.make("level", { rung, level: levelNumber }, (args) =>
  Effect.gen(function* () {
    const result = yield* ladderLevel({ rung: args.rung, level: args.level });
    yield* Console.log(`${result.rung}: level ${result.level}`);
  }),
).pipe(
  Command.withDescription("Put a rung in a level; the rungs of one level share the author work"),
);

const levelName = Argument.String("thinking").pipe(
  Argument.withSchema(Schema.NonEmptyString),
  Argument.withDescription(
    "How hard it thinks, such as low, medium or high; none passes no flag, so the harness's own default applies",
  ),
);

/**
 * Set the thinking level a rung's harness starts at. Each rung owns its level,
 * so two rungs of one model may think differently.
 */
const thinking = Command.make("thinking", { rung, thinking: levelName }, (args) =>
  Effect.gen(function* () {
    const level = args.thinking === "none" ? Option.none() : Option.some(args.thinking);
    const result = yield* ladderThinking({ rung: args.rung, thinking: level });
    yield* Console.log(`${result.rung}: thinking ${Option.getOrElse(level, () => "none")}`);
  }),
).pipe(
  Command.withDescription(
    "Set the thinking level a rung starts at, or none for the harness's own default",
  ),
);

/** The place the --above, --below and --level flags name; none is the bottom. */
const placeOf = (args: {
  readonly above: Option.Option<string>;
  readonly below: Option.Option<string>;
  readonly level: Option.Option<number>;
}): Effect.Effect<RungPlace, RegistryError> => {
  const places: ReadonlyArray<RungPlace> = [
    ...Option.toArray(args.above).map((rung) => ({ _tag: "Above", rung }) satisfies RungPlace),
    ...Option.toArray(args.below).map((rung) => ({ _tag: "Below", rung }) satisfies RungPlace),
    ...Option.toArray(args.level).map((level) => ({ _tag: "Level", level }) satisfies RungPlace),
  ];
  return places.length > 1
    ? Effect.fail(new RegistryError({ detail: "give one of --above, --below and --level" }))
    : Effect.succeed(places[0] ?? { _tag: "Bottom" });
};

const whereOf = (place: RungPlace) =>
  Match.valueTags(place, {
    Bottom: () => "to the bottom",
    Above: ({ rung }) => `above ${rung}`,
    Below: ({ rung }) => `below ${rung}`,
    Level: ({ level }) => `in level ${level}`,
  });

const toggle = (name: "enable" | "disable") =>
  Command.make(name, { rung }, (args) =>
    Effect.gen(function* () {
      const verb = name === "enable" ? ladderEnable : ladderDisable;
      const rung = yield* verb({ rung: args.rung });
      yield* Console.log(`${rung}: ${name}d`);
    }),
  ).pipe(
    Command.withDescription(
      name === "enable"
        ? "Let foreman dispatch a rung again"
        : "Stop dispatching a rung; it keeps its place so old failures still position",
    ),
  );

const switch_ = Argument.String("switch").pipe(Argument.withDescription("on or off"));

/**
 * Turn a rung's author role on or off without retiring it: it keeps its level
 * and rank, so the failures naming it still position the work above it.
 */
const author = Command.make("author", { rung, switch: switch_ }, (args) =>
  Effect.gen(function* () {
    if (args.switch !== "on" && args.switch !== "off") {
      return yield* new RegistryError({
        detail: `switch is on or off, not ${args.switch}`,
      });
    }
    yield* ladderAuthor({ rung: args.rung, on: args.switch === "on" });
    yield* Console.log(`${args.rung}: author ${args.switch}`);
  }),
).pipe(
  Command.withDescription("Turn a rung's author role on or off; it keeps its place either way"),
);

const catalog = Flag.String("catalog").pipe(
  Flag.withDescription("Local models.dev api.json path (offline / tests)"),
  Flag.optional,
);
const after = Flag.String("after").pipe(
  Flag.withDescription(
    "Only suggest rungs at a level above this rung's (escalation floor), as if it had failed the task",
  ),
  Flag.optional,
);
const optionalNonNeg = (name: string, description: string) =>
  Flag.Int(name).pipe(
    Flag.withSchema(NonNegativeTokenCount),
    Flag.withDescription(description),
    Flag.optional,
  );
const contextTokens = optionalNonNeg(
  "context-tokens",
  "Request context size for models.dev context price tiers",
);
const inputTokens = optionalNonNeg("input-tokens", "Uncached input tokens for the cost estimate");
const cacheReadTokens = optionalNonNeg(
  "cache-read-tokens",
  "Cache-read tokens for the cost estimate",
);
const cacheWriteTokens = optionalNonNeg(
  "cache-write-tokens",
  "Cache-write tokens for the cost estimate",
);
const outputTokens = optionalNonNeg("output-tokens", "Output tokens for the cost estimate");
const sizeFilter = Flag.Int("size").pipe(
  Flag.withSchema(Schema.Int.check(Schema.isGreaterThanOrEqualTo(1))),
  Flag.withDescription("Median token budget from trials with this size only"),
  Flag.optional,
);

/**
 * Read-only advice: the rung dispatch would pick (`authorFor`), with models.dev
 * list prices and current subscription windows beside each rung. Does not
 * dispatch or rewrite the ladder.
 */
const suggest = Command.make(
  "suggest",
  {
    json,
    catalog,
    after,
    contextTokens,
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    size: sizeFilter,
  },
  (args) =>
    runSuggest({
      json: args.json,
      catalogPath: args.catalog,
      after: args.after,
      contextTokens: args.contextTokens,
      inputTokens: args.inputTokens,
      cacheReadTokens: args.cacheReadTokens,
      cacheWriteTokens: args.cacheWriteTokens,
      outputTokens: args.outputTokens,
      size: args.size,
    }).pipe(
      Effect.tap((text) => Console.log(text)),
      Effect.asVoid,
      Effect.provide(
        Layer.mergeAll(quotaOn(Quota.Default), catalogLayer).pipe(Layer.provideMerge(Paths.layer)),
      ),
    ),
).pipe(
  Command.withDescription(
    "Show the rung dispatch would pick next for a size-1 task, with catalog list prices and current quotas (advisory only)",
  ),
);

/**
 * `foreman ladder --json`: every rung in (level, rank) order with its level,
 * every model, and the reviewers as `foreman reviewers --json` prints them, so
 * a front end draws the worker list and the reviewer list from one read.
 */
export const ladderCommand = Command.make("ladder", { json }, ({ json }) =>
  Effect.gen(function* () {
    if (!json) return yield* new CliError.ShowHelp({ commandPath: ["ladder"], errors: [] });
    yield* Console.log(JSON.stringify(yield* ladderDocument(), null, 2));
  }),
).pipe(
  Command.withDescription("Read and edit the model ladder in the registry"),
  Command.withSubcommands([
    list,
    size,
    drift,
    suggest,
    edit,
    add,
    toggle("enable"),
    toggle("disable"),
    author,
    move,
    level,
    thinking,
  ]),
);

/** One line per kind of change, so an edit's effect is read back before it is trusted. */
const describeChange = (
  before: ReadonlyArray<LadderRow>,
  after: ReadonlyArray<LadderRow>,
): string => {
  const names = (rows: ReadonlyArray<LadderRow>) => rows.map((row) => row.rung);
  const added = names(after).filter((name) => !names(before).includes(name));
  const dropped = names(before).filter((name) => !names(after).includes(name));
  const toggled = after.filter(
    (row) =>
      before.find((old) => old.rung === row.rung)?.enabled !== row.enabled &&
      !added.includes(row.rung),
  );
  const regrouped = after.flatMap((row) => {
    const old = before.find((other) => other.rung === row.rung)?.level;
    return old === undefined || old === row.level ? [] : [{ row, old }];
  });
  const rethought = after.flatMap((row) => {
    const old = before.find((other) => other.rung === row.rung);
    return old === undefined || old.thinking === row.thinking ? [] : [{ row, old: old.thinking }];
  });
  const kept = (rows: ReadonlyArray<LadderRow>, other: ReadonlyArray<LadderRow>) =>
    names(rows).filter((name) => names(other).includes(name));
  const moved = kept(before, after).join() !== kept(after, before).join();
  const lines = [
    ...(added.length ? [`added: ${added.join(", ")}`] : []),
    ...(dropped.length ? [`dropped: ${dropped.join(", ")}`] : []),
    ...toggled.map((row) => `${row.rung}: ${row.enabled ? "enabled" : "disabled"}`),
    ...regrouped.map(({ row, old }) => `${row.rung}: level ${old} → ${row.level}`),
    ...rethought.map(
      ({ row, old }) => `${row.rung}: thinking ${old ?? "none"} → ${row.thinking ?? "none"}`,
    ),
    ...(moved ? ["reordered"] : []),
  ];
  return lines.length ? lines.join("\n") : "ladder unchanged";
};

/**
 * The flags a coordinator starts a rung's harness with. opencode
 * starts through its TUI, so its hint is the picker search rather than a flag.
 */
const launchHint = (row: RungStatus): string => {
  if (row.harness === "cursor") return "auto picks model and effort";
  if (row.harness === "opencode") {
    const search = (row.model.split("/").pop() ?? row.model)
      .replace(/:free$/, "")
      .replaceAll("-", " ");
    return `TUI picker search "${search}"`;
  }
  return launchArguments({
    kind: row.harness,
    model: row.model,
    thinking: row.thinking ?? undefined,
  }).join(" ");
};
