/**
 * The shared service composition for the dispatcher and one-shot commands.
 * The dispatcher probes usage; one-shot commands read its published usage.
 *
 * The dispatcher has one way to run: inside `foreman serve` (`serve.ts`), which
 * builds a `Host` in a scope, runs its `run` supervised, and writes each
 * reading to `state.json`.
 */
import { ModelCatalog } from "./model-candidates.ts";
import { BunServices } from "@effect/platform-bun";
import { Array as Arr, Context, Effect, Layer, Option } from "effect";
import { SqlClient } from "effect/sql";
import { fileURLToPath } from "node:url";
import { settingsLayer, Settings } from "./config.ts";
import { DecisionJudge } from "./decision-judge.ts";
import { Dispatcher, EMPTY_FLEET, type FleetState } from "./dispatcher/index.ts";
import { Fleet } from "./fleet.ts";
import { HcFleet } from "./hc.ts";
import { logging } from "./log.ts";
import { Records } from "./records.ts";
import { store } from "tasks";
import { projectSet } from "./projects.ts";
import { Prompts } from "./prompt.ts";
import { Paths } from "./paths.ts";
import { publishedOf, publishedQueue } from "./published.ts";
import { readPolicy } from "./policy-file.ts";
import { Machine } from "./machine.ts";
import { breakLabel, holdLabel } from "./format.ts";
import { spendsName } from "./account.ts";
import { accountsWithHolds, holdsOn, readWallHolds } from "./wall-hold.ts";
import { breakOf, pacedSeats, Quota, walledSeats } from "./quota.ts";
import { authorFor, accountsOf, rungsOn } from "./ladder.ts";
import { epicChainsOf, queueEntriesOf, queueFrom } from "./queue.ts";
import { Registry, readLadder, readReviewers } from "./registry.ts";
import { Logins } from "./logins.ts";
import { Repository } from "./repository.ts";
import { RepositoryError } from "./errors.ts";
import { Signals } from "./signals.ts";
import { telemetry } from "./telemetry.ts";
import { quotaOn } from "./quota-reading.ts";

/**
 * Every service the dispatcher and the one-shot commands read.
 *
 * hc is the only multiplexer foreman speaks to. Swapping `HcFleet` for another
 * adapter is the whole swap. The base set supplies Dispatcher with every port
 * it cannot build itself.
 *
 * `telemetry` reads the endpoint out of the same `Settings` the rest of the set
 * is given, so it is provided that layer rather than merged beside it; one
 * reference means the config is still built once. It sets the tracer, and
 * `logging` replaces the logger, for whatever this layer is provided to — which
 * is why a host provides it to the dispatcher alone and not to the whole
 * process. DevTools must come *before* the tracing layers, or it patches a
 * different tracer than the one foreman uses.
 *
 * `store` is the one connection to the task store: Records, the registry in
 * `Settings` and run recording all read it, and a layer value is built once.
 */
const servicesOn = <QE, QR>(quota: Layer.Layer<Quota, QE, QR>) =>
  Layer.provideMerge(
    Dispatcher.Default,
    Layer.mergeAll(
      HcFleet,
      settingsLayer,
      Registry.layerSql,
      Records.layer,
      Prompts.Default,
      quota,
      Machine.Default,
      Repository.Default,
      DecisionJudge.layer,
      Signals.live,
      logging(),
      telemetry.pipe(Layer.provide(settingsLayer)),
    ).pipe(Layer.provideMerge(Paths.layer), Layer.provideMerge(Logins.layer)),
  ).pipe(Layer.provideMerge(BunServices.layer), Layer.provide(store));

/** One-shot CLI commands read the running serve's published quota. */
export const services = servicesOn(quotaOn(Quota.Default));

/** The supervised dispatcher follows the providers' readings itself. */
const hostServices = servicesOn(Quota.Default);

/** What `foreman project add` needs: git, to read a checkout and its remote, and the multiplexer, to tell a worker's terminal from the operator's. */
export const projectServices = Layer.merge(Repository.Default, HcFleet);

/** What the store reads need: the task store, and the policy's registry for the queue's projects. */
export const storeServices = Layer.mergeAll(Records.layer, settingsLayer, Registry.layerSql).pipe(
  Layer.provideMerge(Paths.layer),
  Layer.provideMerge(BunServices.layer),
  Layer.provideMerge(store),
  Layer.provide(Logins.layer),
);

/**
 * What `foreman intake` needs: the store's registry, the quota reading that
 * refuses a held rung, the multiplexer and the instructions.
 */
export const intakeServices = Layer.mergeAll(
  quotaOn(Quota.Default),
  HcFleet,
  Prompts.Default,
  settingsLayer,
).pipe(Layer.provideMerge(storeServices));

/**
 * Services the UI server's handlers need for the life of serve. No long-lived
 * Dispatcher: a second one would race the supervised one. A row action builds a
 * one-shot Dispatcher for its call from these services, as `foreman <action>`
 * does in its own process. Lives as long as the process, so a
 * dispatcher restart does not tear the page's sockets down. `store` is
 * provideMerged so SqlClient and Registry stay visible to verb Effects that
 * yield them (the page tests build the same shape).
 */
export const uiServicesOn = <E, R, QE, QR, SE, SR, LE, LR>(
  fleet: Layer.Layer<Fleet, E, R>,
  quota: Layer.Layer<Quota, QE, QR>,
  sql: Layer.Layer<SqlClient.SqlClient, SE, SR>,
  logins: Layer.Layer<Logins, LE, LR>,
) =>
  Layer.mergeAll(
    Records.layer,
    settingsLayer,
    fleet,
    Repository.Default,
    Prompts.Default,
    quota,
    Machine.Default,
    DecisionJudge.layer,
    Registry.layerSql,
    ModelCatalog.Default,
  ).pipe(
    Layer.provideMerge(Paths.layer),
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(sql),
    Layer.provideMerge(logins),
  );

/** The UI services over hc, serve's published quota and this machine's logins. */
export const uiServices = uiServicesOn(HcFleet, quotaOn(Quota.Default), store, Logins.layer);

/**
 * The work queue and the task list for one project or for every registered
 * project that takes work, with the epics they fall under.
 *
 * `queueFrom` is the tick's own split, so this and a tick cannot disagree,
 * with one exception: a task whose dispatches keep failing is held out by the
 * tally in its log, which this read does not take.
 */
export const queueOf = (project: Option.Option<string>) =>
  Effect.gen(function* () {
    const records = yield* Records;
    const paths = yield* Paths;
    const { policy } = yield* readPolicy(paths.policy);
    const projects = Option.match(project, {
      onSome: (name) => [name],
      onNone: () =>
        projectSet(policy)
          .filter((registered) => !registered.removing)
          .map(({ name }) => name),
    });
    const ready = yield* records.ready(project);
    const epics = yield* records.epicsOver(ready);
    const entries = yield* queueEntriesOf(policy.queue, records.lookup);
    const chains = yield* epicChainsOf(ready, records.lookup, entries);
    const split = queueFrom({
      ready,
      ladder: yield* readLadder,
      projects,
      epics,
      failed: new Set(),
      entries,
      chains,
      now: new Date(),
    });
    return { ...split, entries, epics, policy };
  });

/**
 * Why no author starts, when the break of an account or a usage wall's hold
 * holds the next one back: one line naming each account on break or hold, its
 * end and the reason. Empty when nothing is held. An account foreman cannot
 * read has no break, but a usage wall holds it (`readWallHolds`).
 *
 * The same reading and the same `authorFor` as a tick, so the line and the
 * tick agree. It reads the registry and run history without a fleet.
 */
export const breakNotes = Effect.gen(function* () {
  const ladder = yield* readLadder;
  // A wall a reviewer hit holds the account's author seats too, and only the
  // reviewers resolve a review run to its account.
  const reviewers = yield* readReviewers;
  const quota = yield* Quota;
  const settings = yield* Settings;
  const records = yield* Records;
  const now = new Date();
  const holds = yield* readWallHolds(
    records.closedSince,
    settings.wallHold,
    { ladder, reviewers },
    now,
  );
  const accounts = yield* Effect.forEach(
    accountsWithHolds(accountsOf(ladder), holds),
    (spends) =>
      quota.usage(spends).pipe(
        Effect.map((usage) => ({
          ...usage,
          rungs: rungsOn(ladder, usage.account),
          reviewers: [],
          onBreak: breakOf(usage, now, settings.paceOf(usage.account)),
          holds: holdsOn(holds, usage.account),
        })),
        // A hold stands without a reading: its account has no usage to read.
        Effect.catch(() =>
          Effect.succeed({
            account: spendsName(spends),
            plan: undefined,
            allowances: [],
            rungs: rungsOn(ladder, spendsName(spends)),
            reviewers: [],
            onBreak: undefined,
            holds: holdsOn(holds, spendsName(spends)),
          }),
        ),
      ),
    { concurrency: "unbounded" },
  );
  // The bottom level holds the size-1 and size-2 starts, so a break there stops those. A
  // larger or unlabeled task may still start above it, which the note does not claim.
  const next = authorFor(
    ladder,
    [],
    1,
    walledSeats(accounts).author,
    new Set(),
    new Map(),
    pacedSeats(accounts).author,
  );
  if (next._tag !== "Waiting") return [];
  return accounts.flatMap(({ account, onBreak, rungs, holds: held }) => [
    ...(onBreak !== undefined && rungs.some((rung) => next.onBreak.includes(rung))
      ? [`no author starts: ${account} ${breakLabel(onBreak, now)}`]
      : []),
    ...held
      .filter((hold) => hold.rungs.some((rung) => next.walled.includes(rung)))
      .map((hold) => `no author starts: ${account} ${holdLabel(hold, now)}`),
  ]);
});

/**
 * The ready work as the rows `foreman queue --json` prints and the page draws:
 * the work queue first in the operator's order, then the rest of the task
 * list in score order.
 */
export const queueRowsOf = (project: Option.Option<string>) =>
  queueOf(project).pipe(
    Effect.map(({ queue, taskList, epics, policy }) => {
      const queued = new Set(queue.map(({ id }) => id));
      const ordered = [...queue, ...taskList.filter(({ id }) => !queued.has(id))];
      return publishedQueue(ordered, epics, policy.queue);
    }),
  );

/**
 * Builds the services in the caller's scope and hands back one dispatcher with
 * the reads a host serves beside it. Closing the scope releases them; the
 * host builds a new one to start again after a failure.
 *
 * `run` and `queue` carry the built services with them, so the logger and
 * tracer foreman sets apply to them and to nothing else in the host.
 */
export const buildHost = Effect.gen(function* () {
  const context = yield* Layer.build(hostServices);
  const dispatcher = Context.get(context, Dispatcher);
  const repository = Context.get(context, Repository);
  const headOfCode = repository.head(import.meta.dirname).pipe(Effect.option);
  if (loadedCommit === undefined) {
    const head = yield* headOfCode;
    if (Option.isSome(head)) loadedCommit = head.value;
  }
  const codeMoved = codeMovedFrom(repository, loadedCommit, import.meta.dirname);
  return {
    /** Each reading of the world, replaced whole. */
    state: dispatcher.state,
    /**
     * Ticks until interrupted, until a tick fails, or until the checkout this
     * process loaded foreman from has a new commit whose setup succeeded. It
     * returns only in the last case, and the host then starts a new process
     * on the new code.
     */
    run: dispatcher.run(codeMoved).pipe(Effect.provideContext(context)),
    /** Asks for a reading now, after a command changed the world. */
    wake: dispatcher.wake,
    /** The ranked queue for one project or every open one, as published rows. */
    queue: (project: Option.Option<string>) =>
      queueRowsOf(project).pipe(Effect.provideContext(context)),
  };
});

export type Host = Effect.Success<typeof buildHost>;

/**
 * True only when the checkout at `directory` has moved past `loaded` and that
 * checkout's setup has succeeded on the new commit. A landing can move HEAD and
 * still leave dependencies on the older lockfile; exiting before setup would
 * make the service restart onto a tree that cannot run. A setup failure fails
 * the effect so supervise logs and publishes it, and the process stays on the
 * code it already loaded until a later tick's setup passes.
 */
const codeMovedFrom = (
  repository: Repository["Service"],
  loaded: string | undefined,
  directory: string,
): Effect.Effect<boolean, RepositoryError> =>
  Effect.gen(function* () {
    const head = yield* repository.head(directory).pipe(Effect.option);
    if (loaded === undefined || Option.isNone(head) || head.value === loaded) return false;
    if (!(yield* repository.differs(directory, loaded, head.value, SERVED))) return false;
    const checkout = yield* repository.checkoutOf(directory);
    if (checkout === undefined) return true;
    const setup = yield* repository.setup(checkout);
    if (setup !== undefined && !setup.passed) {
      return yield* new RepositoryError({
        directory: checkout,
        detail: `checkout setup failed:\n${setup.output}`,
      });
    }
    return true;
  });

/**
 * The paths whose change moves serve onto new code: the whole checkout but
 * the herdr mods, which herdr-app loads and serve never runs, and Markdown,
 * which serve either never reads or reads at each use (the prompts, the
 * skill). A restart drops every UI connection, so a commit to a mod or a doc
 * alone must not cause one.
 */
const SERVED = [
  ":/",
  `:(exclude)${fileURLToPath(new URL("../../foreman-herdr", import.meta.url))}`,
  ":(exclude,glob)**/*.md",
];

/**
 * The commit of foreman's checkout when this process first built a host:
 * the code the process runs. Kept per process, not per host, because a
 * host built again after a failure still runs the code the process loaded.
 */
let loadedCommit: string | undefined;

/**
 * What a host publishes while the dispatcher is down: its last reading if it
 * made one, marked failed with why. Before any reading there is no fleet to
 * show, but the policy file can still be read, so the operator sees what the
 * fleet would do once it starts again.
 */
export const publishedFailure = (last: Option.Option<FleetState>, detail: string) =>
  Effect.gen(function* () {
    const paths = yield* Paths;
    const state = yield* Option.match(last, {
      onSome: (state) => Effect.succeed(state),
      onNone: () =>
        readPolicy(paths.policy).pipe(
          Effect.map(({ policy, error }) => ({ ...EMPTY_FLEET, policy, policyError: error })),
        ),
    });
    return publishedOf(state, Option.some({ state: "failed", detail }));
  });
