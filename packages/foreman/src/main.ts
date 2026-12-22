#!/usr/bin/env -S bun --no-env-file
// --no-env-file: foreman runs from any folder, and bun would load that folder's
// .env into process.env, which every setup and verify child then inherits.
import { Repository } from "./repository.ts";
import { CliError, Command, Flag } from "effect/cli";
import { BunRuntime, BunServices } from "@effect/platform-bun";
import { Cause, Console, Effect, FileSystem, Layer, Logger, Runtime } from "effect";
import { Runs, store } from "tasks";
import { settingsLayer, Settings } from "./config.ts";
import { Paths } from "./paths.ts";
import { Registry, readLadder, readReviewers } from "./registry.ts";
import { breakLabel, holdLabel, resetsLabel, quotaJson, usedLabel } from "./format.ts";
import { Records } from "./records.ts";
import { accountsWithHolds, holdsOn, readWallHolds } from "./wall-hold.ts";
import { accountsOf, rungsOn } from "./ladder.ts";
import { spendsName } from "./account.ts";
import { Logins } from "./logins.ts";
import { breakOf, exhausted, freeAt, Quota } from "./quota.ts";
import { VERSION } from "./telemetry.ts";
import { doctorCommand } from "./doctor-command.ts";
import { ladderCommand } from "./ladder-command.ts";
import { modelsCommand } from "./models-command.ts";
import { reviewersCommand } from "./reviewers-command.ts";
import { stats } from "./stats.ts";
import { subcommands } from "./commands.ts";
import { pipelineCommand } from "./pipeline-command.ts";
import { compositeCommand } from "./composite-command.ts";
import { HcFleet } from "./hc.ts";
import { Prompts } from "./prompt.ts";
import { policyCommand } from "./policy-command.ts";
import { projectCommand } from "./project-command.ts";
import { pluginsCommand } from "./plugins-command.ts";
import { heavyCommand } from "./heavy-command.ts";
import { testRunCommand } from "./test-run-command.ts";
import { intakeCommand } from "./intake-command.ts";
import { linearCommand } from "./linear-auth.ts";
import {
  blocksCommand,
  burndownCommand,
  listCommand,
  logCommand,
  pruneCancelCommand,
  mergeQuestionCommand,
  answerCommand,
  pruneCandidatesCommand,
  queueCommand,
  runsCommand,
  showCommand,
} from "./store-commands.ts";
import { scheduleCommand } from "./schedule-command.ts";
import { services, storeServices } from "./host.ts";
import { serveCommand } from "./serve.ts";
import { quotaOn } from "./quota-reading.ts";

/**
 * The command line. `foreman serve` runs the dispatcher (`serve.ts`); every
 * other command here acts once on the same world and exits.
 */

/**
 * What every account behind the ladder has left, without starting anything.
 *
 * This is the question asked before starting the fleet: whether there is any
 * point today, and which rungs are stopped. While serve runs it reads the
 * published account; otherwise it probes directly.
 */
const json = Flag.Boolean("json").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Emit the report as JSON, every reset an absolute ISO instant"),
);

const quotaCommand = Command.make("quota", { json }, ({ json }) =>
  Effect.gen(function* () {
    const ladder = yield* readLadder;
    const reviewers = yield* readReviewers;
    const quota = yield* Quota;
    const settings = yield* Settings;
    const records = yield* Records;

    const rungsOf = (account: string) => rungsOn(ladder, account);
    const holds = yield* readWallHolds(
      records.closedSince,
      settings.wallHold,
      { ladder, reviewers },
      new Date(),
    );

    const readings = yield* Effect.forEach(
      accountsWithHolds(accountsOf(ladder, reviewers), holds),
      (spends) =>
        quota.usage(spends).pipe(
          Effect.map((usage) => ({ _tag: "usage", spends, usage }) as const),
          Effect.catchTag("QuotaError", (error) =>
            Effect.succeed({
              _tag: "unreadable",
              spends,
              detail: error.detail,
            } as const),
          ),
        ),
      { concurrency: "unbounded" },
    );

    if (json) {
      yield* Console.log(quotaJson(readings, rungsOf, settings.paceOf, holds));
      return;
    }

    for (const reading of readings) {
      if (reading._tag === "usage") {
        const resets = freeAt(reading.usage);
        const onBreak = breakOf(reading.usage, new Date(), settings.paceOf(reading.usage.account));
        const width = Math.max(...reading.usage.allowances.map((one) => one.window.length));
        yield* Console.log(
          [
            // The rungs are named only when the account stops them: that list
            // is what to move off it, and an account with room stops nothing.
            `${reading.usage.account}${reading.usage.plan === undefined ? "" : ` [${reading.usage.plan}]`}  ${exhausted(reading.usage) ? `OUT OF QUOTA — resets ${resets === undefined ? "unknown" : resetsLabel(resets)}  stops ${rungsOf(reading.usage.account).join(", ")}` : onBreak === undefined ? "ok" : breakLabel(onBreak)}`,
            ...reading.usage.allowances.map(
              (allowance) =>
                `    ${allowance.window.padEnd(width)}  ${usedLabel(allowance.usedPercent).padStart(4)} used   resets ${allowance.resetsAt === undefined ? "unknown" : resetsLabel(allowance.resetsAt)}`,
            ),
          ].join("\n"),
        );
      } else {
        // Unreadable is not spent. The dispatcher dispatches such a rung anyway,
        // unless a usage wall holds it (`readWallHolds`), and this must say the
        // same thing rather than read as a wall.
        const account = spendsName(reading.spends);
        const held = holdsOn(holds, account);
        if (held.length === 0) {
          yield* Console.log(`${account}  unreadable: ${reading.detail}`);
        }
        for (const hold of held) {
          yield* Console.log(`${account}  ${holdLabel(hold)}`);
        }
      }
    }
  }).pipe(
    Effect.provide(
      Layer.mergeAll(quotaOn(Quota.Default), settingsLayer, Registry.layerSql, Records.layer).pipe(
        Layer.provide(Paths.layer),
        Layer.provide(store),
        Layer.provide(Logins.layer),
      ),
    ),
  ),
).pipe(
  Command.withDescription(
    "Report how much of each account's allowance the ladder has left, and which rungs are stopped",
  ),
);

const statsCommand = Command.make("stats", {}, () => stats).pipe(
  Command.withDescription("Render the runs table as a self-contained HTML report of fleet metrics"),
);

/**
 * How to drive foreman by hand, for an agent coordinating a fleet. Printed
 * rather than installed as a skill file, so it ships with the binary it
 * describes and cannot fall behind it.
 */
const skill = Flag.Boolean("skill").pipe(
  Flag.withDefault(false),
  Flag.withDescription("Print how to drive foreman's lifecycle by hand, then exit"),
);

const printSkill = FileSystem.FileSystem.pipe(
  Effect.flatMap((fs) => fs.readFileString(`${import.meta.dirname}/skill.md`)),
  Effect.flatMap(Console.log),
);

const foreman = Command.make("foreman", { skill }, ({ skill }) =>
  Effect.gen(function* () {
    if (skill) return yield* printSkill;
    return yield* new CliError.ShowHelp({ commandPath: ["foreman"], errors: [] });
  }),
).pipe(
  Command.withSubcommands([
    serveCommand,
    quotaCommand,
    doctorCommand,
    Command.provide(
      ladderCommand,
      Layer.mergeAll(Registry.layerSql, settingsLayer).pipe(
        Layer.provideMerge(Runs.layer),
        Layer.provide(Logins.layer),
      ),
    ),
    Command.provide(modelsCommand, Registry.layer),
    Command.provide(reviewersCommand, Registry.layer),
    Command.provide(statsCommand, storeServices),
    Command.provide(
      queueCommand,
      Layer.mergeAll(quotaOn(Quota.Default), HcFleet, settingsLayer).pipe(
        Layer.provideMerge(storeServices),
      ),
    ),
    Command.provide(showCommand, storeServices),
    Command.provide(logCommand, storeServices),
    Command.provide(blocksCommand, storeServices),
    Command.provide(mergeQuestionCommand, storeServices),
    Command.provide(answerCommand, Layer.mergeAll(HcFleet).pipe(Layer.provideMerge(storeServices))),
    Command.provide(listCommand, storeServices),
    Command.provide(burndownCommand, storeServices),
    Command.provide(pruneCandidatesCommand, storeServices),
    Command.provide(pruneCancelCommand, storeServices),
    Command.provide(runsCommand, Layer.merge(storeServices, Repository.Default)),
    Command.provide(
      policyCommand,
      Layer.mergeAll(HcFleet, Prompts.Default).pipe(Layer.provideMerge(storeServices)),
    ),
    projectCommand,
    pluginsCommand,
    Command.provide(heavyCommand, Repository.Default),
    testRunCommand,
    intakeCommand,
    Command.provide(scheduleCommand, HcFleet),
    linearCommand,
    Command.provide(pipelineCommand(services), Layer.merge(Registry.layer, Paths.layer)),
    Command.provide(compositeCommand, Layer.merge(Registry.layer, Paths.layer)),
    ...subcommands(services),
  ]),
);

const cli = foreman.pipe(Command.run({ version: VERSION }));

// A refusal is logged on stderr, so stdout holds only what a command prints:
// a caller that parses --json, and the Foreman pane that shows the refusal,
// each read their own stream. runMain logs a failure outside every reference
// provided to the program, so the program logs it here and runMain does not.
const reported = cli.pipe(
  Effect.provide(BunServices.layer),
  Effect.tapCause((cause) =>
    Cause.hasInterruptsOnly(cause) || !Runtime.getErrorReported(Cause.squash(cause))
      ? Effect.void
      : Effect.logError(cause),
  ),
  Effect.provideService(Logger.LogToStderr, true),
  Effect.provide(Paths.layer),
);

BunRuntime.runMain(reported, { disableErrorReporting: true });
