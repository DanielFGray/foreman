/**
 * The first-reading probe: how long a fresh client waits for the Factory
 * stream's first value, and where that time goes.
 *
 * `bun scripts/first-reading.ts wire [port]` connects to a running
 * `foreman serve` on 127.0.0.1 and times the first Factory reading over the
 * contract's WebSocket, as a page's client does. Read-only.
 *
 * `bun scripts/first-reading.ts parts` times the pieces of the reading the
 * live serve published, with the task store copied first so nothing writes
 * the live fleet's store: `blockedTasks` whole and per project,
 * `heavyReading`, `changeSummaries` whole and per project, `factoryOf`, and
 * the encode. Read-only: every call reads.
 *
 * `bun scripts/first-reading.ts local` serves the same reading from this
 * checkout's UI server on a private port and times a fresh client's first two
 * Factory readings against it: the floor the reading alone draws, then the
 * full factory. Read-only: the handlers the measurement calls only read, and
 * the task store is a copy.
 */
import { BunServices, BunSocket } from "@effect/platform-bun";
import { Effect, Layer, Option, Schedule, Stream, SubscriptionRef } from "effect";
import { Fiber } from "effect";
import { RpcClient, RpcSerialization } from "effect/rpc";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { store } from "tasks";
import { blockedTasks, factoryOf, sameFactory } from "../src/factory.ts";
import { Records } from "../src/records.ts";
import { Registry } from "../src/registry.ts";
import { Repository } from "../src/repository.ts";
import { Paths } from "../src/paths.ts";
import { Logins } from "../src/logins.ts";
import { ProjectTracker } from "../src/tracker.ts";
import { changeSummaries, changesOfTask, DIFF_LIMIT, pipelineIn } from "../src/task-changes.ts";
import { heavyReading } from "../src/heavy-queue.ts";
import { pipelinesNow } from "../src/pipeline-check.ts";
import { sendable } from "../src/ui-serialization.ts";
import type { Published } from "../src/published-schema.ts";
import { UiContract } from "../src/ui-contract.ts";
import { ReadingsRef, uiServerOn } from "../src/ui-server.ts";
import { uiServices } from "../src/host.ts";

const port = Number(process.argv[3] ?? 7341);
const mode = process.argv[2] ?? "wire";

const ms = (millis: number) => `${(millis / 1000).toFixed(3)} s`;

const wire = Effect.gen(function* () {
  const clientLayer = RpcClient.layerProtocolSocket().pipe(
    Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${port}/rpc`)),
    Layer.provide(RpcSerialization.layerJson),
  );
  yield* Effect.gen(function* () {
    const started = Date.now();
    const client = yield* RpcClient.make(UiContract);
    const first = yield* client.Factory().pipe(Stream.take(1), Stream.runHead);
    const waited = Date.now() - started;
    if (Option.isNone(first)) {
      console.log(`wire: no Factory reading arrived`);
      return;
    }
    console.log(
      `wire: first Factory reading in ${ms(waited)}; ` +
        `body ~${JSON.stringify(first.value).length} bytes`,
    );
  }).pipe(Effect.scoped, Effect.provide(clientLayer));
});

/**
 * The reading the live serve published: its last state.json. The probe times
 * the pieces of exactly the reading a fresh client would be sent.
 */
const readingOf = (paths: Paths["Service"]): Published =>
  JSON.parse(readFileSync(paths.published, "utf8")) as Published;

/** `tasks.db` copied into a scratch folder, so no process writes the live store. */
const copiedStore = (): string => {
  const scratch = mkdtempSync(join(tmpdir(), "foreman-first-reading-"));
  const target = join(scratch, "tasks.db");
  const status = Bun.spawnSync([
    "sqlite3",
    process.env["TASKS_DB"] ?? join(homedir(), ".tasks", "tasks.db"),
    `.backup ${target}`,
  ]);
  if (status.exitCode !== 0) {
    console.error(String(status.stderr));
    process.exit(1);
  }
  return target;
};

const wipeScratch = (file: string) => rmSync(join(file, ".."), { recursive: true, force: true });

/** Whether the server on `port` answers an HTTP request yet. */
const listening = (port: number) =>
  Effect.tryPromise(() => fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(500) }));

/** A client's first two Factory readings, with the wait before each. */
const firstTwo = (port: number) =>
  Effect.gen(function* () {
    const started = Date.now();
    const client = yield* RpcClient.make(UiContract);
    const waits: number[] = [];
    const values = yield* client.Factory().pipe(
      Stream.tap(() =>
        Effect.sync(() => {
          waits.push(Date.now() - started);
        }),
      ),
      Stream.take(2),
      Stream.runCollect,
      Effect.timeout("120 seconds"),
    );
    return { waits, values };
  }).pipe(
    Effect.scoped,
    Effect.provide(
      RpcClient.layerProtocolSocket().pipe(
        Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${port}/rpc`)),
        Layer.provide(RpcSerialization.layerJson),
      ),
    ),
  );

const timed = <A, E, R>(label: string, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> =>
  Effect.gen(function* () {
    const at = Date.now();
    const value = yield* effect;
    console.log(`parts: ${label}: ${ms(Date.now() - at)}`);
    return value;
  });

const top = (rows: ReadonlyArray<readonly [string, number, ...unknown[]]>, count = 8) =>
  [...rows]
    .sort((a, b) => b[1] - a[1])
    .slice(0, count)
    .map((row) => row.join(" "))
    .join(", ");

const parts = (reading: Published) =>
  Effect.gen(function* () {
    const projects = reading.projects.map((project) => project.name);
    console.log(
      `parts: ${projects.length} projects, ${reading.placements.length} placements, ` +
        `${reading.rows.length} rows (state.json of ${reading.observedAt})`,
    );

    // blockedTasks, whole and per project
    yield* timed("blockedTasks (all projects)", blockedTasks(projects));
    const perProject = yield* Effect.forEach(projects, (project) =>
      Effect.gen(function* () {
        const at = Date.now();
        yield* blockedTasks([project]);
        return [project, Date.now() - at] as const;
      }),
    );
    console.log(`parts: blockedTasks per project (ms): ${top(perProject)}`);

    yield* timed("heavyReading", heavyReading(reading.policy.heavy.slots));

    // changeSummaries, whole (its own loop, concurrency 4 over every placement)
    yield* timed("changeSummaries (all placements)", changeSummaries(reading));

    // changeSummaries per project, timing the same steps its loop takes
    const records = yield* Records;
    const file = yield* pipelinesNow;
    const perProjectChanges = yield* Effect.forEach(projects, (project) =>
      Effect.gen(function* () {
        const placements = reading.placements.filter((placement) => placement.project === project);
        const checkout = reading.projects.find((found) => found.name === project)?.directory;
        if (checkout === undefined) return [project, 0, placements.length] as const;
        const at = Date.now();
        yield* Effect.forEach(
          placements,
          (placement) =>
            Effect.gen(function* () {
              const task = yield* records.lookup(placement.key);
              if (Option.isNone(task)) return;
              yield* changesOfTask(task.value, checkout, pipelineIn(Option.some(file), project));
            }).pipe(Effect.orElseSucceed(() => undefined)),
          { concurrency: 4 },
        );
        return [project, Date.now() - at, placements.length] as const;
      }),
    );
    const changeTotal = perProjectChanges.reduce((sum, [, t]) => sum + t, 0);
    console.log(
      `parts: changeSummaries per project (ms, placements): ` +
        top([...perProjectChanges].map(([name, t, count]) => [name, t, `(${count})`] as const)),
    );
    console.log(`parts: changeSummaries summed over projects: ${ms(changeTotal)}`);

    const heavy = yield* heavyReading(reading.policy.heavy.slots);
    const view = yield* timed(
      "factoryOf (pure)",
      Effect.sync(() => factoryOf(reading, [], heavy, new Map())),
    );
    const encodeAt = Date.now();
    const text = JSON.stringify(sendable(view));
    console.log(
      `parts: encode (sendable + stringify): ${ms(Date.now() - encodeAt)}; ${text.length} bytes` +
        ` (diff limit ${DIFF_LIMIT})`,
    );
    console.log(`parts: sameFactory self-check: ${sameFactory(view, view)}`);
  });

/**
 * One build of the tracker, records and git layers over the copied store: the
 * shapes serve builds, so the timings are the ones a reading costs.
 */
const probeLayer = Layer.mergeAll(
  ProjectTracker,
  Records.layer,
  Repository.Default,
  Registry.layerSql,
).pipe(
  Layer.provideMerge(Paths.layer),
  Layer.provideMerge(BunServices.layer),
  Layer.provideMerge(store),
  Layer.provideMerge(Logins.layer),
);

/** The UI server of this checkout, over the reading the live serve published. */
const localServerLayer = (reading: Published, localPort: number) =>
  uiServerOn(localPort, { page: false }).pipe(
    Layer.provideMerge(Layer.effect(ReadingsRef, SubscriptionRef.make(reading))),
    Layer.provideMerge(uiServices),
  );

const local = Effect.gen(function* () {
  const copied = copiedStore();
  const paths = yield* Paths;
  process.env["TASKS_DB"] = copied;
  const reading = readingOf(paths);
  const localPort = 20000 + Math.floor(Math.random() * 20000);
  const server = yield* Layer.launch(localServerLayer(reading, localPort)).pipe(Effect.forkChild);
  yield* Effect.retry(listening(localPort), Schedule.spaced("100 millis")).pipe(
    Effect.timeout("30 seconds"),
  );
  const first = yield* firstTwo(localPort);
  console.log(
    `local: first client: reading 1 in ${ms(first.waits[0] ?? 0)}, reading 2 in ` +
      `${ms(first.waits[1] ?? 0)}; bodies ` +
      `~${first.values.map((value) => JSON.stringify(value).length).join(" and ")} bytes`,
  );
  // A second client joins the server the first one warmed: the same reading
  // must not compute again.
  const second = yield* firstTwo(localPort);
  console.log(
    `local: second client on the warm server: reading 1 in ${ms(second.waits[0] ?? 0)}, ` +
      `reading 2 in ${ms(second.waits[1] ?? 0)}`,
  );
  yield* Fiber.interrupt(server).pipe(Effect.ignore);
  yield* Effect.sync(() => wipeScratch(copied));
});

const main: Effect.Effect<void, unknown> =
  mode === "wire"
    ? wire
    : mode === "local"
      ? local.pipe(Effect.provide(Layer.mergeAll(Paths.layer, BunServices.layer)))
      : Effect.gen(function* () {
          const paths = yield* Paths;
          const copied = copiedStore();
          process.env["TASKS_DB"] = copied;
          const reading = readingOf(paths);
          yield* parts(reading).pipe(Effect.provide(probeLayer));
          yield* Effect.sync(() => wipeScratch(copied));
        }).pipe(Effect.provide(Layer.mergeAll(Paths.layer, BunServices.layer)));

await Effect.runPromise(main);
