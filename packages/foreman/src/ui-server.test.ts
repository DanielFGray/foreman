import { DEFAULT_PACE } from "./quota.ts";
import { ModelCatalog } from "./model-candidates.ts";
import { DecisionJudge } from "./decision-judge.ts";
import { SqlClient } from "effect/sql";
import { afterAll, beforeEach, describe, expect, it, layer, test } from "@effect/vitest";
import { BunServices, BunSocket } from "@effect/platform-bun";
import {
  ConfigProvider,
  Deferred,
  Effect,
  Fiber,
  FileSystem,
  Layer,
  Option,
  Queue,
  Schedule,
  Stream,
  SubscriptionRef,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { RpcClient, RpcSerialization, RpcTest } from "effect/rpc";
import { Command } from "effect/cli";
import { ChildProcessSpawner } from "effect/process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings } from "./config.ts";
import { EMPTY_FLEET, Dispatcher } from "./dispatcher/index.ts";
import { Fleet, type Worker } from "./fleet.ts";
import { FleetError, PathsError, Refused } from "./errors.ts";
import { publishedOf } from "./published.ts";
import { pipelineCommand as pipelineCommandWith } from "./pipeline-command.ts";
import { Records } from "./records.ts";
import { Repository } from "./repository.ts";
import { ScratchStore, seed, spendsUnder, testLoginsLayer } from "./scratch-store.ts";
import { git } from "./git-fixture.ts";
import { Registry } from "./registry.ts";
import { taskQueue } from "./store-commands.ts";
import { UiContract } from "./ui-contract.ts";
import type { HudView } from "./hud-view.ts";
import { EVENT_REPLAY, type FleetEvent } from "./fleet-events.ts";
import { newRunFor } from "./run-record.ts";
import { type RunEvent, stepOf, type StepRules } from "./run-step.ts";
import { Tracker } from "./tracker.ts";
import { GRAPH_STATUSES } from "./pipeline-graph-view.ts";
import { blockedTasks, factoryOf } from "./factory.ts";
import type { TaskState } from "tasks/item";
import { Paths, resolve } from "./paths.ts";
import { offlineHost } from "./offline-host.ts";
import {
  buildPageAssets,
  admits,
  type Gate,
  ReadingsRef,
  resolvePageEntrypoint,
  serveGate,
  sharedFactory,
  uiHandlersLayer,
  uiRoutesLayer,
  uiHosts,
  uiServerOn,
} from "./ui-server.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";
import { HANG_GUARD, listening } from "./test-wait.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-ui-server-"));
const path = join(folder, "pipelines.json");
process.env["FOREMAN_PIPELINES"] = path;
process.env["XDG_CONFIG_HOME"] = folder;
process.env["FOREMAN_POLICY"] = join(folder, "policy.json");
process.env["FOREMAN_FLOOR_LAYOUT"] = join(folder, "floor-layout.json");
// The open space: a git checkout, so a one-shot read finds the project `actp`
// and gives its queued task a row. The suites' layer makes it a repository.
const checkout = join(folder, "actp");
mkdirSync(checkout);
writeFileSync(
  process.env["FOREMAN_POLICY"] ?? "",
  JSON.stringify({ projects: { actp: { checkout } } }),
);
afterAll(() => rmSync(folder, { recursive: true, force: true }));

const drafts = join(folder, "pipelines.draft.json");
beforeEach(() => {
  rmSync(path, { force: true });
  rmSync(drafts, { force: true });
});

/**
 * The seeded store, the registry over it, and the open space as a repository.
 * Every suite that reads the store runs inside one block over this layer, so
 * they share one store as they share the folder.
 */
const uiStore = Registry.layerSql.pipe(
  Layer.provideMerge(
    Layer.effectDiscard(
      Effect.all(
        [
          git(checkout, "init", "-q"),
          git(checkout, "commit", "-q", "--allow-empty", "-m", "initial"),
          seed(`
    INSERT INTO pools (pool, harness, provider_default) VALUES ('Pool', 'pi', 'prov');
    INSERT INTO models (model, provider, pool, harness, limit_scope) VALUES ('m1', 'prov', 'Pool', 'pi', 'pool');
    INSERT INTO ladder (rank, level, rung, model) VALUES (1, 1, 'cheap', 'm1');
    INSERT INTO items (id, project, type, title, status, parent_id) VALUES
      ('ep-g', 'graphp', 'epic', 'Graph epic', 'in_progress', NULL),
      ('ts-a', 'graphp', 'task', 'First', 'open', 'ep-g'),
      ('ts-b', 'graphp', 'task', 'Second', 'open', NULL),
      ('ts-d', 'graphp', 'task', 'Landed', 'done', NULL),
      ('ts-q', 'actp', 'task', 'Queued', 'open', NULL);
    INSERT INTO deps (item_id, depends_on) VALUES ('ts-b', 'ts-a'), ('ts-b', 'ts-d');
  `),
        ],
        { discard: true },
      ),
    ),
  ),
  Layer.provideMerge(ScratchStore.connected),
  Layer.provideMerge(testLoginsLayer),
  Layer.provideMerge(BunServices.layer),
);

/** A Fleet that answers spaces and refuses every other call — verbs under test do not dispatch. */
const fakeFleet = Layer.succeed(
  Fleet,
  Fleet.of({
    open: () => Effect.fail(new FleetError({ operation: "open", detail: "unused" })),
    attach: () => Effect.fail(new FleetError({ operation: "attach", detail: "unused" })),
    spawn: () => Effect.fail(new FleetError({ operation: "spawn", detail: "unused" })),
    roster: Effect.succeed([] as ReadonlyArray<Worker>),
    awaitTurn: () => Effect.void,
    sessionOf: () => Effect.succeedNone,
    say: () => Effect.void,
    screen: () => Effect.succeedNone,
    preview: () => Effect.succeed("preview"),
    intake: () => Effect.succeed({ address: "intake", started: true }),
    checkup: () => Effect.succeed({ address: "checkup", started: true }),
    focus: () => Effect.void,
    stop: () => Effect.void,
    close: () => Effect.void,
    notify: () => Effect.void,
    callerRole: Effect.succeed("operator"),
    terminals: Effect.succeed([]),
  }),
);

const fixedReadings = Layer.effect(
  ReadingsRef,
  SubscriptionRef.make(publishedOf(EMPTY_FLEET, Option.none())),
);

const testSettings = Layer.succeed(
  Settings,
  Settings.of({
    otlpEndpoint: "http://localhost:4318",
    pollInterval: 60,
    debounce: 200,
    minGap: 1000,
    staleAfter: 24,
    stallGrace: 5,
    idleGrace: 10,
    landedWindow: 7,
    wallHold: 24,
    attemptsPerLevel: 2,
    paceOf: () => DEFAULT_PACE,
  }),
);

/**
 * Handlers over the suites' store, fixed readings, and a fake Fleet. Records
 * and Settings cover Queue/simulate/graph; PipelineEdit under test only needs
 * the registry and files.
 */
const servicesFor = (paths: Layer.Layer<Paths, PathsError>) =>
  Layer.mergeAll(
    Records.layer,
    testSettings,
    Repository.Default,
    fakeFleet,
    offlineHost,
    ModelCatalog.fixed([]),
    DecisionJudge.layer,
  ).pipe(Layer.provideMerge(paths));
/** The handlers, with the services they run on beside them. */
const handlersOn = (paths: Layer.Layer<Paths, PathsError>) =>
  uiHandlersLayer.pipe(Layer.provideMerge(fixedReadings), Layer.provideMerge(servicesFor(paths)));
const suiteLayer = handlersOn(Paths.layer);

/**
 * Runs `effect` on handlers and services over `paths`, as a server over other
 * files would. They replace the suite's in the test's context too, because a
 * handler reads its services from its caller's context. The memo map is the
 * test's own: the suite has already built Records and Prompts over the default
 * Paths, and a handler builds Prompts per call through the current memo map,
 * so a shared map would hand the test those.
 */
const onPaths =
  (paths: Layer.Layer<Paths, PathsError>) =>
  <A, E, R>(effect: Effect.Effect<A, E, R>) =>
    effect.pipe(
      Effect.provide(handlersOn(paths)),
      Effect.provideServiceEffect(Layer.CurrentMemoMap, Layer.makeMemoMap),
    );

const pipelineCommand = pipelineCommandWith(
  Layer.effect(Dispatcher, Effect.die("ui tests do not run pipeline place")),
);

const change = {
  _tag: "Configure" as const,
  id: "author",
  setting: {
    kind: "agent" as const,
    role: "author" as const,
    model: "cheap",
    slots: undefined,
    vars: undefined,
  },
};

const pinned = {
  nodes: EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
    node.id === "author" ? { ...node, model: "cheap" } : node,
  ),
};

describe("admits", () => {
  const local = serveGate(7341);
  const pageAt = (origin: string): Gate => ({ ...local, origins: [origin] });

  test("accepts localhost Host and Origin for the listen port", () => {
    expect(admits(local, { host: "127.0.0.1:7341", origin: "http://127.0.0.1:7341" })).toBe(true);
    expect(admits(local, { host: "localhost:7341", origin: undefined })).toBe(true);
  });

  test("refuses a foreign Host or Origin", () => {
    expect(admits(local, { host: "example.com:7341", origin: undefined })).toBe(false);
    expect(admits(local, { host: "127.0.0.1:7341", origin: "http://example.com" })).toBe(false);
  });

  test("accepts a trusted page origin that is not the listen address", () => {
    const gate = pageAt("http://localhost:17341");
    expect(admits(gate, { host: "127.0.0.1:7341", origin: "http://localhost:17341" })).toBe(true);
    expect(admits(gate, { host: "127.0.0.1:7341", origin: "http://127.0.0.1:7341" })).toBe(false);
  });

  test("refuses another loopback port when only one page origin is trusted", () => {
    expect(
      admits(pageAt("http://127.0.0.1:17342"), {
        host: "127.0.0.1:7341",
        origin: "http://127.0.0.1:23315",
      }),
    ).toBe(false);
  });

  test("accepts a FOREMAN_UI_HOSTS name from its https page, with or without a port", () => {
    const gate = serveGate(7341, ["box.tailnet.ts.net", "box.tailnet.ts.net:8443"]);
    expect(admits(gate, { host: "box.tailnet.ts.net", origin: "https://box.tailnet.ts.net" })).toBe(
      true,
    );
    expect(
      admits(gate, { host: "box.tailnet.ts.net:8443", origin: "https://box.tailnet.ts.net:8443" }),
    ).toBe(true);
    expect(admits(gate, { host: "box.tailnet.ts.net", origin: undefined })).toBe(true);
  });

  test("refuses a rebound host from its own origin, and an extra name over http", () => {
    const gate = serveGate(7341, ["box.tailnet.ts.net"]);
    expect(admits(gate, { host: "evil.example", origin: "https://evil.example" })).toBe(false);
    expect(admits(gate, { host: "box.tailnet.ts.net", origin: "http://box.tailnet.ts.net" })).toBe(
      false,
    );
  });
});

describe("uiHosts", () => {
  const read = (value: string | undefined) =>
    Effect.gen(function* () {
      return yield* uiHosts;
    }).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnv({ env: value === undefined ? {} : { FOREMAN_UI_HOSTS: value } }),
        ),
      ),
    );

  it.effect("is empty when unset, and splits a comma list with spaces and empties dropped", () =>
    Effect.gen(function* () {
      expect(yield* read(undefined)).toEqual([]);
      expect(yield* read(" a.ts.net , ,b.ts.net:8443")).toEqual(["a.ts.net", "b.ts.net:8443"]);
    }),
  );
});

describe("sharedFactory", () => {
  const readingA = publishedOf(EMPTY_FLEET, Option.none());
  const readingB = publishedOf(EMPTY_FLEET, Option.some({ state: "paused" as const }));

  it.live("one computation per reading, shared by everyone who asks for it", () =>
    Effect.gen(function* () {
      let computes = 0;
      const shared = yield* sharedFactory((reading) =>
        Effect.gen(function* () {
          computes += 1;
          // fixed wait: holds the computation open so the second asker joins it
          yield* Effect.sleep("50 millis");
          return factoryOf(reading, []);
        }),
      );
      const both = yield* Effect.all([shared(readingA), shared(readingA)], { concurrency: 2 }).pipe(
        Effect.scoped,
      );
      expect(computes).toBe(1);
      expect(both[0]?.mode).toBe(both[1]?.mode);

      // A different reading computes, and the memo holds only the latest one, so
      // the first reading computes again.
      yield* shared(readingB).pipe(Effect.scoped);
      expect(computes).toBe(2);
      yield* shared(readingA).pipe(Effect.scoped);
      expect(computes).toBe(3);
    }),
  );

  it.live("a computation that fails ends the waiters, and the next asker computes again", () =>
    Effect.gen(function* () {
      let computes = 0;
      const shared = yield* sharedFactory(() =>
        Effect.gen(function* () {
          computes += 1;
          // fixed wait: holds the computation open so the second asker joins it
          yield* Effect.sleep("50 millis");
          return yield* new Refused({ detail: "the tracker did not answer" });
        }),
      );
      const failed = yield* Effect.all(
        [shared(readingA).pipe(Effect.exit), shared(readingA).pipe(Effect.exit)],
        {
          concurrency: 2,
        },
      ).pipe(Effect.scoped);
      expect(failed[0]?._tag).toBe("Failure");
      expect(failed[1]?._tag).toBe("Failure");
      // A computation that did not succeed is not memoised: the next asker
      // computes again instead of reading the same failure forever.
      const again = yield* shared(readingA).pipe(Effect.exit, Effect.scoped);
      expect(again._tag).toBe("Failure");
      expect(computes).toBe(2);
    }),
  );

  it.live("an asker that leaves mid-computation does not end the others' wait", () =>
    Effect.gen(function* () {
      let computes = 0;
      const shared = yield* sharedFactory((reading) =>
        Effect.gen(function* () {
          computes += 1;
          // fixed wait: the first asker leaves while this computation runs
          yield* Effect.sleep("200 millis");
          return factoryOf(reading, []);
        }),
      );
      const both = yield* Effect.gen(function* () {
        const first = yield* shared(readingA).pipe(Effect.forkChild);
        const second = yield* shared(readingA).pipe(Effect.forkChild);
        // fixed wait: lets the second asker join the first's computation
        yield* Effect.sleep("50 millis");
        yield* Fiber.interrupt(first);
        const third = yield* shared(readingA).pipe(Effect.forkChild);
        return yield* Effect.all([Fiber.join(second), Fiber.join(third)], { concurrency: 2 });
      }).pipe(Effect.scoped);
      expect(computes).toBe(1);
      expect(both[0]?.mode).toBe(both[1]?.mode);
    }),
  );
});

layer(uiStore, { excludeTestServices: true })((it) => {
  /** A folder for one test, removed when the test ends. */
  const scratchFolder = (prefix: string) =>
    Effect.flatMap(FileSystem.FileSystem, (fs) => fs.makeTempDirectoryScoped({ prefix }));

  /** The UI server on `port`, stopped when the test ends. */
  const serverOn = (port: number, options?: Parameters<typeof uiServerOn>[1]) =>
    Layer.launch(uiServerOn(port, options)).pipe(Effect.forkScoped);

  const listeningOn = (port: number) => listening(port);

  /** A client of the real server's WebSocket on `port`. */
  const socketClient = (port: number) =>
    RpcClient.layerProtocolSocket().pipe(
      Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${port}/rpc`)),
      Layer.provide(RpcSerialization.layerJson),
    );

  /**
   * A web handler for the UI routes behind `gate`, over the suite's handlers,
   * released when the test ends. The routes need the process spawner (`hc
   * attach` for /term): production's HttpRouter.serve supplies it per request,
   * and the handler here supplies the same service.
   */
  const routesBehind = (gate: Gate) =>
    Effect.gen(function* () {
      const services = yield* Effect.context<Layer.Success<typeof suiteLayer>>();
      const spawner = yield* Effect.context<ChildProcessSpawner.ChildProcessSpawner>();
      const { handler } = yield* Effect.acquireRelease(
        Effect.sync(() =>
          HttpRouter.toWebHandler(
            uiRoutesLayer(gate).pipe(
              Layer.provide(Layer.succeedContext(services)),
              Layer.provide(HttpServer.layerServices),
            ),
            { disableLogger: true },
          ),
        ),
        ({ dispose }) => Effect.promise(() => dispose()),
      );
      return (request: Request) => Effect.promise(() => handler(request, spawner));
    });

  const text = (response: Response) => Effect.promise(() => response.text());

  /**
   * A reading with one registered project, so a full factory differs from the
   * primed one by the blocked token `ts-b` the seeded store holds.
   */
  const graphpReading = () => ({
    ...publishedOf(EMPTY_FLEET, Option.none()),
    projects: ["graphp"].map((name) => ({
      name,
      directory: checkout,
      tracker: "tasks" as const,
      repo: null,
      unreachable: null,
    })),
  });

  /** The tracker that counts each read, so a test sees how many computations a reading costs. */
  const countedTracker = (reads: { list: number; dependencies: number }) =>
    Layer.effect(
      Tracker,
      Effect.gen(function* () {
        const inner = yield* Tracker;
        return Tracker.of({
          ...inner,
          list: (input) => {
            reads.list += 1;
            return inner.list(input);
          },
          dependencies: (project) => {
            reads.dependencies += 1;
            return inner.dependencies(project);
          },
        });
      }),
    );

  const reads = { list: 0, dependencies: 0 };
  it.layer(
    uiHandlersLayer.pipe(
      Layer.provideMerge(fixedReadings),
      // The counted tracker needs the inner one the services provide, and the
      // handlers must read through it, so it sits between them.
      Layer.provideMerge(countedTracker(reads)),
      Layer.provide(servicesFor(Paths.layer)),
    ),
  )("Factory stream shares one computation between clients", (it) => {
    it.effect("two concurrent Factory subscribers cost one computation of a reading", () =>
      Effect.gen(function* () {
        reads.list = 0;
        reads.dependencies = 0;
        const values = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          const readings = yield* ReadingsRef;
          yield* SubscriptionRef.set(readings, graphpReading());
          const first = client.Factory().pipe(Stream.take(2), Stream.runCollect);
          const second = client.Factory().pipe(Stream.take(2), Stream.runCollect);
          return yield* Effect.all([first, second], { concurrency: 2 }).pipe(
            Effect.timeout(HANG_GUARD),
          );
        }).pipe(Effect.scoped);
        expect(values[0]?.at(-1)?.boxes[0]?.tokens.some((token) => token.key === "ts-b")).toBe(
          true,
        );
        expect(values[1]?.at(-1)?.boxes[0]?.tokens.some((token) => token.key === "ts-b")).toBe(
          true,
        );
        expect(reads.list).toBe(1);
        expect(reads.dependencies).toBe(1);
      }),
    );
  });

  it.layer(suiteLayer)("UiContract handlers", (it) => {
    const runPipeline = (...args: ReadonlyArray<string>) =>
      Command.runWith(pipelineCommand, { version: "test" })(args);

    it.effect(
      "PipelineEdit through the contract and through foreman pipeline edit leave the same drafts file",
      () =>
        Effect.gen(function* () {
          writeFileSync(path, JSON.stringify({ pipelines: { amux: pinned }, composites: {} }));

          yield* runPipeline("edit", "amux", JSON.stringify(change));
          const fromCli = readFileSync(drafts, "utf8");
          rmSync(drafts, { force: true });

          yield* Effect.gen(function* () {
            const client = yield* RpcTest.makeClient(UiContract);
            yield* client.PipelineEdit({ project: "amux", change, flow: "across" });
          }).pipe(Effect.scoped);
          const fromContract = readFileSync(drafts, "utf8");

          expect(JSON.parse(fromContract)).toEqual(JSON.parse(fromCli));
        }),
    );

    const graphOf = (statuses?: ReadonlyArray<TaskState>) =>
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        return yield* client.PipelineGraph({
          project: "graphp",
          statuses: statuses ?? GRAPH_STATUSES,
        });
      }).pipe(Effect.scoped);

    it.effect("PipelineGraph shows open and claimed work unless statuses ask for more", () =>
      Effect.gen(function* () {
        const unfinished = yield* graphOf();
        expect(unfinished.items.map((item) => item.id).toSorted()).toEqual([
          "ep-g",
          "ts-a",
          "ts-b",
        ]);
        expect(unfinished.edges).toEqual([{ item: "ts-b", dependsOn: "ts-a" }]);

        const all = yield* graphOf(["open", "in_progress", "done"]);
        expect(all.items.map((item) => item.id).toSorted()).toEqual([
          "ep-g",
          "ts-a",
          "ts-b",
          "ts-d",
        ]);
        expect(all.edges.toSorted((a, b) => a.dependsOn.localeCompare(b.dependsOn))).toEqual([
          { item: "ts-b", dependsOn: "ts-a" },
          { item: "ts-b", dependsOn: "ts-d" },
        ]);
        const second = all.items.find((item) => item.id === "ts-b");
        expect(second?.waitsFor).toEqual(["ts-a"]);
        expect(second?.column).toBe(1);
      }),
    );

    it.effect(
      "blockedTasks lists the open tasks that wait for unfinished work, with those blockers",
      () =>
        Effect.gen(function* () {
          const blocked = yield* blockedTasks(["graphp"]);
          expect(
            blocked.map(({ key, waitsFor }) => ({ key, waitsFor: waitsFor.map((b) => b.key) })),
          ).toEqual([{ key: "ts-b", waitsFor: ["ts-a"] }]);
        }),
    );

    it.effect("FloorOrder saves the card order beside the config and FloorLayout reads it", () =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          const saved = yield* client.FloorOrder({ order: ["graphp", "tasks"] });
          expect(saved.order).toEqual(["graphp", "tasks"]);
          const layout = yield* client.FloorLayout().pipe(Stream.take(1), Stream.runHead);
          expect(Option.getOrThrow(layout).order).toEqual(["graphp", "tasks"]);
        }).pipe(Effect.scoped);
        expect(JSON.parse(readFileSync(join(folder, "floor-layout.json"), "utf8"))).toEqual({
          order: ["graphp", "tasks"],
          canvas: { projects: {}, terminals: {}, strips: {}, panels: { edges: {} } },
        });
      }),
    );

    it.effect("CanvasPlace sets and forgets the canvas's places and keeps the floor's order", () =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          const set = yield* client.CanvasPlace({
            projects: { graphp: { x: 10, y: 20 } },
            terminals: { "a@1": { x: 1, y: 2 }, "b@2": { x: 3, y: 4 } },
          });
          expect(set.canvas.terminals).toEqual({ "a@1": { x: 1, y: 2 }, "b@2": { x: 3, y: 4 } });
          const forgot = yield* client.CanvasPlace({
            projects: {},
            terminals: { "a@1": null },
            strips: { graphp: [{ cards: ["b@2"], width: "1" }] },
          });
          expect(forgot.canvas).toEqual({
            projects: { graphp: { x: 10, y: 20 } },
            terminals: { "b@2": { x: 3, y: 4 } },
            strips: { graphp: [{ cards: ["b@2"], width: "1" }] },
            panels: { edges: {} },
          });
          expect(forgot.order).toEqual(["graphp", "tasks"]);
        }).pipe(Effect.scoped);
      }),
    );

    it.effect("CanvasPlace applies one panel edit and FloorLayout reads the layout back", () =>
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          const moved = yield* client.CanvasPlace({
            projects: {},
            terminals: {},
            panels: [
              { _tag: "Move", key: "needs-you/list", to: { _tag: "Dock", edge: "right" } },
              { _tag: "EdgeSize", edge: "right", size: 0.3 },
            ],
          });
          const expected = {
            edges: { right: { size: 0.3, groups: [{ panels: ["needs-you/list"] }] } },
          };
          expect(moved.canvas.panels).toEqual(expected);
          const layout = yield* client.FloorLayout().pipe(Stream.take(1), Stream.runHead);
          expect(Option.getOrThrow(layout).canvas.panels).toEqual(expected);
          yield* client.CanvasPlace({
            projects: {},
            terminals: {},
            panels: [
              { _tag: "Move", key: "needs-you/list", to: { _tag: "Dock", edge: "left" } },
              { _tag: "EdgeSize", edge: "right", size: null },
            ],
          });
        }).pipe(Effect.scoped);
      }),
    );

    it.effect("PolicyPause, PolicyResume and PolicySlots write the policy file", () =>
      Effect.gen(function* () {
        const policyFile = join(folder, "policy.json");
        const stored = () =>
          JSON.parse(readFileSync(policyFile, "utf8")) as {
            mode?: string;
            slots?: number;
            projects?: Record<string, { paused?: boolean }>;
          };
        yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          expect((yield* client.PolicyPause({ project: Option.none() })).mode).toBe("paused");
          expect(stored().mode).toBe("paused");
          yield* client.PolicyDrain({});
          expect(stored().mode).toBe("draining");
          yield* client.PolicyResume({ project: Option.none() });
          expect(stored().mode).toBe("running");
          yield* client.PolicyPause({ project: Option.some("graphp") });
          expect(stored().projects?.["graphp"]?.paused).toBe(true);
          yield* client.PolicyResume({ project: Option.some("graphp") });
          expect((yield* client.PolicySlots({ count: 3 })).slots).toBe(3);
          expect(stored().slots).toBe(3);
        }).pipe(Effect.scoped);
      }),
    );

    it.effect("QueueAdd, QueueMove and QueueRemove write the work queue in the policy file", () =>
      Effect.gen(function* () {
        const policyFile = join(folder, "policy.json");
        const stored = () =>
          (JSON.parse(readFileSync(policyFile, "utf8")) as { queue?: string[] }).queue;
        yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          expect(yield* client.QueueAdd({ id: "ts-a" })).toEqual(["ts-a"]);
          expect(yield* client.QueueAdd({ id: "ts-b" })).toEqual(["ts-a", "ts-b"]);
          expect(yield* client.QueueMove({ id: "ts-b", position: 1 })).toEqual(["ts-b", "ts-a"]);
          expect(stored()).toEqual(["ts-b", "ts-a"]);
          expect(yield* client.QueueRemove({ id: "ts-b" })).toEqual(["ts-a"]);
          expect(stored()).toEqual(["ts-a"]);
          const refusal = yield* client
            .QueueMove({ id: "ts-nowhere", position: 1 })
            .pipe(Effect.flip);
          expect(refusal).toMatchObject({ _tag: "Refused" });
        }).pipe(Effect.scoped);
      }),
    );

    it.effect(
      "TaskAction runs a row action through a one-shot dispatcher, and refuses a key no row has",
      () =>
        Effect.gen(function* () {
          const refusal = yield* Effect.gen(function* () {
            const client = yield* RpcTest.makeClient(UiContract);
            return yield* client
              .TaskAction({ id: "ts-nowhere", action: { _tag: "retry" } })
              .pipe(Effect.flip);
          }).pipe(Effect.scoped);
          expect(refusal).toMatchObject({ _tag: "Refused" });
          expect(refusal.message).toContain("no row has that key");
          const probe = yield* Effect.gen(function* () {
            const client = yield* RpcTest.makeClient(UiContract);
            yield* client.TaskAction({
              id: "ts-q",
              action: { _tag: "complete", reason: "by hand" },
            });
            return yield* SqlClient.SqlClient.pipe(
              Effect.flatMap(
                (sql) => sql<{ status: string }>`SELECT status FROM items WHERE id = 'ts-q'`,
              ),
            );
          }).pipe(Effect.scoped);
          expect(probe.map((row) => row.status)).toEqual(["done"]);
        }),
    );

    it.effect(
      "ModelsWrite runs a ladder write and a reviewers write, and the registry holds both",
      () =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const client = yield* RpcTest.makeClient(UiContract);
            yield* client.ModelsWrite({
              write: { _tag: "LadderAdd", rung: "dear", model: "m1", place: { _tag: "Bottom" } },
            });
            yield* client.ModelsWrite({
              write: { _tag: "ReviewersAdd", model: "m1", thinking: null },
            });
          }).pipe(Effect.scoped);
          const held = yield* Effect.gen(function* () {
            const sql = yield* SqlClient.SqlClient;
            const ladder = yield* sql<{ rung: string; model: string }>`
        SELECT rung, model FROM ladder WHERE rung = 'dear'`;
            const reviewers = yield* sql<{ reviewer: string; model: string }>`
        SELECT reviewer, model FROM reviewers WHERE reviewer = 'm1'`;
            return { ladder, reviewers };
          }).pipe(Effect.scoped);
          expect(held.ladder).toEqual([{ rung: "dear", model: "m1" }]);
          expect(held.reviewers).toEqual([{ reviewer: "m1", model: "m1" }]);
        }),
    );

    it.effect("ModelsWrite returns Refused for a write that breaks a ladder rule", () =>
      Effect.gen(function* () {
        const refusal = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* client
            .ModelsWrite({
              write: { _tag: "LadderAdd", rung: "cheap", model: "m1", place: { _tag: "Bottom" } },
            })
            .pipe(Effect.flip);
        }).pipe(Effect.scoped);
        expect(refusal).toMatchObject({ _tag: "Refused" });
        expect(refusal.message).toContain("already on the ladder");
      }),
    );

    it.effect("Factory stream sends the factory of the fixed reading", () =>
      Effect.gen(function* () {
        const first = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* client.Factory().pipe(Stream.take(1), Stream.runHead);
        }).pipe(Effect.scoped);
        expect(Option.map(first, (factory) => factory.lanes[0])).toEqual(Option.some("blocked"));
      }),
    );

    it.effect(
      "Factory stream sends the floor at once, then the full factory with its blocked tokens",
      () =>
        Effect.gen(function* () {
          const values = yield* Effect.gen(function* () {
            const client = yield* RpcTest.makeClient(UiContract);
            const readings = yield* ReadingsRef;
            yield* SubscriptionRef.set(readings, graphpReading());
            return yield* client
              .Factory()
              .pipe(Stream.take(2), Stream.runCollect, Effect.timeout(HANG_GUARD));
          }).pipe(Effect.scoped);
          expect(values.length).toBe(2);
          // The first reading is the floor as the reading alone draws it: no blocked
          // tokens, so a page draws its boxes without waiting for the tracker.
          expect(values[0]?.boxes[0]?.tokens.some((token) => token.key === "ts-b")).toBe(false);
          expect(values[0]?.heavy.slots).toBeDefined();
          // The full factory follows, with the task that waits for an unfinished one.
          const blocked = values[1]?.boxes[0]?.tokens.find((token) => token.key === "ts-b");
          expect(blocked?.lane).toBe("blocked");
          expect(blocked?.waitsFor.map((waits) => waits.key)).toEqual(["ts-a"]);
        }),
    );

    it.effect("Factory stream sends two concurrent clients the same values", () =>
      Effect.gen(function* () {
        const values = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          const readings = yield* ReadingsRef;
          yield* SubscriptionRef.set(readings, graphpReading());
          const first = client.Factory().pipe(Stream.take(2), Stream.runCollect);
          const second = client.Factory().pipe(Stream.take(2), Stream.runCollect);
          return yield* Effect.all([first, second], { concurrency: 2 }).pipe(
            Effect.timeout(HANG_GUARD),
          );
        }).pipe(Effect.scoped);
        expect(JSON.stringify(values[0]?.at(-1))).toBe(JSON.stringify(values[1]?.at(-1)));
        expect(values[0]?.at(-1)?.boxes[0]?.tokens.some((token) => token.key === "ts-b")).toBe(
          true,
        );
      }),
    );

    it.effect("Doctor stream sends the checks `foreman doctor` prints", () =>
      Effect.gen(function* () {
        const first = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* client.Doctor().pipe(Stream.take(1), Stream.runHead);
        }).pipe(Effect.scoped);
        const checks = Option.getOrThrow(first);
        expect(checks.find((check) => check.name === "hc")?.ok).toBe(true);
        expect(checks.find((check) => check.name === "project")?.detail).toBe("actp");
        expect(checks.find((check) => check.name === "pipeline actp")).toMatchObject({
          ok: false,
          project: "actp",
        });
      }),
    );

    it.effect("Readings stream sends the fixed reading", () =>
      Effect.gen(function* () {
        const first = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* client.Readings().pipe(Stream.take(1), Stream.runHead);
        }).pipe(Effect.scoped);
        expect(Option.isSome(first)).toBe(true);
        if (Option.isSome(first)) {
          expect(first.value.version).toBeDefined();
          expect(first.value.dispatcher).toBeNull();
        }
      }),
    );
  });

  it.layer(suiteLayer)("UiContract over a WebSocket", (it) => {
    const runPipeline = (...args: ReadonlyArray<string>) =>
      Command.runWith(pipelineCommand, { version: "test" })(args);

    it.effect("PipelineEdit and Readings answer the page's client through the real server", () =>
      Effect.gen(function* () {
        const port = freePort();
        writeFileSync(path, JSON.stringify({ pipelines: { amux: pinned }, composites: {} }));
        yield* runPipeline("edit", "amux", JSON.stringify(change));
        const fromCli = readFileSync(drafts, "utf8");
        rmSync(drafts, { force: true });

        yield* serverOn(port, { page: false });
        yield* listeningOn(port);
        const first = yield* Effect.gen(function* () {
          const client = yield* RpcClient.make(UiContract);
          yield* client.PipelineEdit({ project: "amux", change, flow: "across" });
          return yield* client.Readings().pipe(Stream.take(1), Stream.runHead);
        }).pipe(Effect.scoped, Effect.provide(socketClient(port)), Effect.timeout(HANG_GUARD));
        expect(JSON.parse(readFileSync(drafts, "utf8"))).toEqual(JSON.parse(fromCli));
        expect(Option.isSome(first)).toBe(true);
      }),
    );

    it.effect(
      "Events sends a handoff, its review and a late landing to the page's client, live as on replay",
      () =>
        Effect.gen(function* () {
          yield* seed(
            `INSERT INTO items (id, project, type, title, status) VALUES
        ('ts-ws', 'evp', 'task', 'Handed off', 'open'),
        ('ts-busy', 'evp', 'task', 'Busy', 'open')`,
          );
          yield* stepped("ts-ws", [
            startOf("ts-ws", "author"),
            { _tag: "ExitNamed", exit: "done", commit: "c1", notes: Option.none() },
            { _tag: "HandedOff", role: "author", tip: "c1" },
          ]);
          const port = freePort();
          yield* serverOn(port, { page: false });
          /** `count` events from a new connection, after `then` runs. */
          const received = (
            count: number,
            then: Effect.Effect<void, unknown, Records | ReadingsRef> = Effect.void,
          ) =>
            Effect.gen(function* () {
              const client = yield* RpcClient.make(UiContract);
              const values = yield* Queue.make<FleetEvent>();
              yield* client.Events().pipe(
                Stream.runForEach((value) => Queue.offer(values, value)),
                Effect.forkScoped,
              );
              // The replay is the newest events the store holds, at most `EVENT_REPLAY`.
              const held = (yield* (yield* Records).newestEvents(EVENT_REPLAY)).length;
              const replay = yield* Effect.replicateEffect(Queue.take(values), held);
              yield* then;
              return [...replay, ...(yield* Effect.replicateEffect(Queue.take(values), count))];
            }).pipe(Effect.scoped, Effect.provide(socketClient(port)), Effect.timeout(HANG_GUARD));
          yield* listeningOn(port);
          const live = yield* received(
            2 + 102 + 1,
            Effect.gen(function* () {
              yield* stepped("ts-ws", [
                startOf("ts-ws", "review", "c1"),
                { _tag: "ExitNamed", exit: "approved", commit: "c1", notes: Option.none() },
                { _tag: "HandedOff", role: "review", tip: "c1" },
              ]);
              // More events than the replay holds land between the approval and the landing.
              yield* dispatchAndStop("ts-busy", 51);
              yield* stepped("ts-ws", [{ _tag: "Landed" }]);
              yield* nextReading(3);
            }),
          );
          const ours = live.filter((event) => event.subject.task === "ts-ws");
          expect(ours.map((event) => event.kind)).toEqual([
            "dispatched",
            "decided",
            "dispatched",
            "decided",
            "landed",
          ]);
          const ids = live.map((event) => event.id);
          expect(ids).toEqual([...ids].sort((a, b) => a - b));
          expect(new Set(ids).size).toBe(ids.length);
          // The landing is written when it lands, after the busy task's events,
          // not where the author run closed.
          expect(live.at(-1)).toMatchObject({ kind: "landed", subject: { task: "ts-ws" } });

          const replayed = yield* received(0);
          expect(replayed).toEqual(live.slice(-EVENT_REPLAY));
        }),
      30_000,
    );

    it.effect("stopping the server with a connected page completes and closes the socket", () =>
      Effect.gen(function* () {
        const port = freePort();
        const server = yield* serverOn(port);
        yield* listeningOn(port);
        // A page that keeps Readings open — the hang Bun's graceful stop had.
        const pageReading = yield* Deferred.make<void>();
        yield* Effect.gen(function* () {
          const client = yield* RpcClient.make(UiContract);
          yield* client.Readings().pipe(
            Stream.tap(() => Deferred.succeed(pageReading, undefined)),
            Stream.runDrain,
          );
        }).pipe(Effect.scoped, Effect.provide(socketClient(port)), Effect.forkScoped);
        yield* Deferred.await(pageReading);
        const probe = new WebSocket(`ws://127.0.0.1:${port}/rpc`);
        yield* Effect.promise(
          () =>
            new Promise<void>((resolve, reject) => {
              probe.addEventListener("open", () => resolve(), { once: true });
              probe.addEventListener("error", () => reject(new Error("probe failed to open")), {
                once: true,
              });
            }),
        );
        const closed = new Promise<number>((resolve) => {
          probe.addEventListener("close", () => resolve(probe.readyState), { once: true });
        });
        // The stop runs in a fiber of its own, so the guard ends the wait even
        // when the stop never ends.
        const stopping = yield* Fiber.interrupt(server).pipe(Effect.forkChild);
        const finished = yield* Fiber.join(stopping).pipe(
          Effect.as("stopped" as const),
          Effect.timeoutOrElse({
            duration: HANG_GUARD,
            orElse: () => Effect.succeed("hung" as const),
          }),
        );
        expect(finished).toBe("stopped");
        const state = yield* Effect.promise(() => closed).pipe(
          Effect.timeoutOrElse({ duration: HANG_GUARD, orElse: () => Effect.succeed(-1) }),
        );
        expect(state).toBe(WebSocket.CLOSED);
      }),
    );
  });

  it.layer(suiteLayer)("page assets", (it) => {
    it.effect("the page entry is found and built from a cwd outside the checkout", () =>
      Effect.gen(function* () {
        yield* Effect.acquireRelease(
          Effect.sync(() => {
            const before = process.cwd();
            process.chdir(tmpdir());
            return before;
          }),
          (before) => Effect.sync(() => process.chdir(before)),
        );
        expect(resolvePageEntrypoint()).toMatch(/foreman-ui\/src\/main\.tsx$/);
        const assets = yield* buildPageAssets;
        expect(assets.has("/")).toBe(true);
      }),
    );

    it.effect(
      "Bun.build page is served at every path that names no file, and a missing file is a 404",
      () =>
        Effect.gen(function* () {
          const port = freePort();
          yield* serverOn(port, { page: true });
          const get = (path: string) =>
            Effect.tryPromise(() =>
              fetch(`http://127.0.0.1:${port}${path}`, { headers: { host: `127.0.0.1:${port}` } }),
            );
          const home = yield* get("/").pipe(
            Effect.filterOrFail((response) => response.status === 200),
            // fixed wait: poll cadence while the page build runs; the retry ends at the first 200.
            Effect.retry(Schedule.spaced("100 millis")),
            Effect.timeout(HANG_GUARD),
          );
          const html = yield* text(home);
          expect(html).toContain('id="root"');
          expect(html).toContain("main.js");

          for (const path of ["/p/amux", "/models", "/no-such-page"]) {
            const page = yield* get(path);
            expect([path, page.status]).toEqual([path, 200]);
            expect(yield* text(page)).toContain('id="root"');
          }
          expect((yield* get("/missing.js")).status).toBe(404);
        }),
    );
  });

  it.layer(suiteLayer)("Origin and Host checks", (it) => {
    it.effect(
      "an upgrade with Origin http://example.com and a request with a foreign Host each get 403",
      () =>
        Effect.gen(function* () {
          const port = 7341;
          const serve = yield* routesBehind(serveGate(port));
          const foreignHost = yield* serve(
            new Request(`http://127.0.0.1:${port}/rpc`, {
              headers: { host: `example.com:${port}` },
            }),
          );
          expect(foreignHost.status).toBe(403);
          expect(yield* text(foreignHost)).toBe("");

          const foreignOrigin = yield* serve(
            new Request(`http://127.0.0.1:${port}/rpc`, {
              headers: {
                host: `127.0.0.1:${port}`,
                origin: "http://example.com",
                connection: "Upgrade",
                upgrade: "websocket",
                "sec-websocket-key": Buffer.from("foreman-ui-test").toString("base64"),
                "sec-websocket-version": "13",
              },
            }),
          );
          expect(foreignOrigin.status).toBe(403);
          expect(yield* text(foreignOrigin)).toBe("");
        }),
    );

    it.effect(
      "with one trusted page origin, another loopback port gets 403 on a request and an upgrade",
      () =>
        Effect.gen(function* () {
          const port = 7344;
          const trusted = "http://127.0.0.1:17342";
          const serve = yield* routesBehind({ ...serveGate(port), origins: [trusted] });
          const host = `127.0.0.1:${port}`;
          const plain = (origin: string) =>
            new Request(`http://${host}/rpc`, { headers: { host, origin } });
          const upgrade = (origin: string) =>
            new Request(`http://${host}/rpc`, {
              headers: {
                host,
                origin,
                connection: "Upgrade",
                upgrade: "websocket",
                "sec-websocket-key": Buffer.from("foreman-ui-test").toString("base64"),
                "sec-websocket-version": "13",
              },
            });
          const foreign = "http://127.0.0.1:23315";
          expect((yield* serve(upgrade(trusted))).status).not.toBe(403);
          expect((yield* serve(upgrade(foreign))).status).toBe(403);
          expect((yield* serve(plain(trusted))).status).not.toBe(403);
          expect((yield* serve(plain(foreign))).status).toBe(403);
        }),
    );
  });

  /**
   * Runs `stream` until its second value. The write runs after the first value:
   * a stream attaches its file watches before it sends the first value.
   */
  const secondValueAfter = <A, E, R, WriteError>(
    stream: Stream.Stream<A, E, R>,
    write: Effect.Effect<unknown, WriteError, never>,
  ) =>
    Effect.gen(function* () {
      const values = yield* Queue.make<A>();
      const fiber = yield* stream.pipe(
        Stream.runForEach((value) => Queue.offer(values, value)),
        Effect.forkScoped,
      );
      yield* Queue.take(values);
      yield* write;
      const second = yield* Queue.take(values).pipe(Effect.timeout(HANG_GUARD));
      yield* Fiber.interrupt(fiber);
      return second;
    });

  it.layer(suiteLayer)("the /term route's checks", (it) => {
    it.effect("refuses a foreign Origin with 403, and an address hc does not name with 400", () =>
      Effect.gen(function* () {
        const port = 7345;
        const trusted = "http://127.0.0.1:17343";
        const serve = yield* routesBehind({ ...serveGate(port), origins: [trusted] });
        const term = (origin: string, address: string) =>
          new Request(`http://127.0.0.1:${port}/term?t=${address}`, {
            headers: {
              host: `127.0.0.1:${port}`,
              origin,
              connection: "Upgrade",
              upgrade: "websocket",
              "sec-websocket-version": "13",
              "sec-websocket-key": Buffer.from("foreman-ui-test").toString("base64"),
            },
          });
        expect((yield* serve(term("http://example.com", "t1"))).status).toBe(403);
        expect((yield* serve(term(trusted, "bad name"))).status).toBe(400);
      }),
    );
  });

  it.layer(suiteLayer)("Pipeline and Queue streams", (it) => {
    it.effect("Pipeline sends again when the pipelines file changes", () =>
      Effect.gen(function* () {
        const second = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* secondValueAfter(
            client.Pipeline({ project: "amux", flow: "across" }),
            Effect.sync(() =>
              writeFileSync(path, JSON.stringify({ pipelines: { amux: pinned }, composites: {} })),
            ),
          );
        }).pipe(Effect.scoped);
        expect(second.drawn).toBe(true);
      }),
    );

    it.effect("Pipeline reads the same files it watches when Paths is injected", () =>
      Effect.gen(function* () {
        const injected = yield* scratchFolder("foreman-ui-paths-");
        const injectedPipelines = join(injected, "pipelines.json");
        const paths = Layer.succeed(Paths, {
          ...resolve(),
          configDirectory: injected,
          pipelines: injectedPipelines,
          drafts: join(injected, "pipelines.draft.json"),
        });
        const second = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* secondValueAfter(
            client.Pipeline({ project: "amux", flow: "across" }),
            Effect.sync(() =>
              writeFileSync(
                injectedPipelines,
                JSON.stringify({ pipelines: { amux: pinned }, composites: {} }),
              ),
            ),
          );
        }).pipe(Effect.scoped, onPaths(paths));
        expect(second.drawn).toBe(true);
      }),
    );

    it.effect("Pipeline sends nothing when a change leaves its project as it was", () =>
      Effect.gen(function* () {
        const injected = yield* scratchFolder("foreman-ui-paths-same-");
        const injectedPipelines = join(injected, "pipelines.json");
        const write = (pipelines: object) =>
          Effect.sync(() =>
            writeFileSync(injectedPipelines, JSON.stringify({ pipelines, composites: {} })),
          );
        writeFileSync(
          injectedPipelines,
          JSON.stringify({ pipelines: { amux: pinned }, composites: {} }),
        );
        const paths = Layer.succeed(Paths, {
          ...resolve(),
          configDirectory: injected,
          pipelines: injectedPipelines,
          drafts: join(injected, "pipelines.draft.json"),
        });
        const second = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* secondValueAfter(
            client.Pipeline({ project: "amux", flow: "across" }),
            write({ amux: pinned, other: pinned }).pipe(Effect.andThen(write({}))),
          );
        }).pipe(Effect.scoped, onPaths(paths));
        expect(second.drawn).toBe(false);
      }),
    );

    it.effect("PipelineEdit, Save and Discard read and write the injected files", () =>
      Effect.gen(function* () {
        const injected = yield* scratchFolder("foreman-ui-paths-edit-");
        const injectedPipelines = join(injected, "pipelines.json");
        const injectedDrafts = join(injected, "pipelines.draft.json");
        writeFileSync(
          injectedPipelines,
          JSON.stringify({ pipelines: { amux: pinned }, composites: {} }),
        );
        const paths = Layer.succeed(Paths, {
          ...resolve(),
          configDirectory: injected,
          pipelines: injectedPipelines,
          drafts: injectedDrafts,
        });
        const result = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          const edited = yield* client.PipelineEdit({
            project: "amux",
            change,
            flow: "across",
          });
          const draftAfterEdit = existsSync(injectedDrafts);
          const environmentAfterEdit = existsSync(drafts);
          const saved = yield* client.PipelineSave({ project: "amux" });
          const draftAfterSave =
            JSON.parse(readFileSync(injectedDrafts, "utf8")).drafts.amux !== undefined;
          const afterSave = yield* client.PipelineShow({ project: "amux", flow: "across" });
          yield* client.PipelineEdit({ project: "amux", change, flow: "across" });
          yield* client.PipelineDiscard({ project: "amux" });
          const afterDiscard = yield* client.PipelineShow({ project: "amux", flow: "across" });
          return {
            edited,
            draftAfterEdit,
            environmentAfterEdit,
            saved,
            draftAfterSave,
            afterSave,
            afterDiscard,
          };
        }).pipe(Effect.scoped, onPaths(paths));
        expect(result.edited.draft).not.toBeNull();
        expect(result.draftAfterEdit).toBe(true);
        expect(result.environmentAfterEdit).toBe(false);
        expect(result.saved).toBe("amux");
        expect(result.draftAfterSave).toBe(false);
        expect(result.afterSave.draft).toBeNull();
        expect(result.afterDiscard.draft).toBeNull();
      }),
    );

    it.effect("Pipeline reads instructions from the injected config directory", () =>
      Effect.gen(function* () {
        const injected = yield* scratchFolder("foreman-ui-paths-prompts-");
        const injectedPipelines = join(injected, "pipelines.json");
        mkdirSync(join(injected, "prompts"), { recursive: true });
        writeFileSync(join(injected, "prompts", "review-custom.md"), "Review the branch.");
        const drawing = {
          nodes: EXAMPLE_PIPELINES.worktree.nodes.map((node) =>
            node.id === "review" && node.kind === "agent"
              ? { ...node, instructions: "review-custom" }
              : node,
          ),
        };
        writeFileSync(
          injectedPipelines,
          JSON.stringify({ pipelines: { amux: drawing }, composites: {} }),
        );
        const paths = Layer.succeed(Paths, {
          ...resolve(),
          configDirectory: injected,
          pipelines: injectedPipelines,
          drafts: join(injected, "pipelines.draft.json"),
        });
        const shown = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* client.PipelineShow({ project: "amux", flow: "across" });
        }).pipe(Effect.scoped, onPaths(paths));
        expect(
          shown.problems.some((problem) => problem.includes("no readable instructions file")),
        ).toBe(false);
      }),
    );

    it.effect("Pipeline sends again when a contract edit changes the drafts file", () =>
      Effect.gen(function* () {
        const second = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* secondValueAfter(
            client.Pipeline({ project: "amux", flow: "across" }),
            client.PipelineEdit({ project: "amux", change, flow: "across" }),
          );
        }).pipe(Effect.scoped);
        expect(second.draft).not.toBeNull();
      }),
    );

    it.effect(
      "TaskGraph keeps fleet ranks, direct neighbors and completed work across readings",
      () =>
        Effect.gen(function* () {
          yield* Effect.gen(function* () {
            const client = yield* RpcTest.makeClient(UiContract);
            const readings = yield* ReadingsRef;
            const tracker = yield* Tracker;
            yield* seed(`
      INSERT INTO items (id,project,type,title,status,priority,created_at) VALUES
        ('ts-top','actp','task','First','open',1,'2020-01-01 00:00:00'),
        ('ts-low','actp','task','Later','open',3,'2020-01-01 00:00:00'),
        ('ts-tail','third','task','Tail','open',2,'2020-01-01 00:00:00');
      INSERT INTO deps (item_id,depends_on) VALUES
        ('ts-a','ts-top'), ('ts-tail','ts-a');
    `);
            const reading = {
              ...publishedOf(EMPTY_FLEET, Option.none()),
              projects: ["actp", "graphp", "third"].map((name) => ({
                name,
                directory: checkout,
                tracker: "tasks" as const,
                repo: null,
                unreachable: null,
              })),
            };
            yield* SubscriptionRef.set(readings, reading);
            const graph = (projects: string[]) =>
              client.TaskGraph({ projects }).pipe(Stream.runHead, Effect.map(Option.getOrThrow));
            const all = yield* graph([]);
            expect(all.find((t) => t.id === "ts-a")).toMatchObject({
              epic: "ep-g",
              blockedBy: ["ts-top"],
              dispatch: null,
            });
            expect(all.find((t) => t.id === "ep-g")?.children.open).toBe(1);
            expect(all.find((t) => t.id === "ts-d")).toMatchObject({
              status: "done",
              blocks: ["ts-b"],
            });
            const scoped = yield* graph(["actp"]);
            expect(scoped.filter((t) => t.project !== "actp").map((t) => t.id)).toEqual(["ts-a"]);
            expect(scoped.find((t) => t.id === "ts-top")?.blocks).toEqual(["ts-a"]);
            expect(scoped.find((t) => t.id === "ts-a")?.blocks).toEqual([]);
            const several = yield* graph(["third", "graphp"]);
            expect(several.filter((t) => t.project === "actp").map((t) => t.id)).toEqual([
              "ts-top",
            ]);
            expect(several.find((t) => t.id === "ts-tail")?.blockedBy).toEqual(["ts-a"]);
            const { taskList: queue } = yield* taskQueue({ project: Option.none() });
            const ranked = queue
              .map(({ id, score }, index) => ({ id, dispatch: { position: index + 1, score } }))
              .filter(({ id }) => id === "ts-top" || id === "ts-low");
            expect(ranked.map((t) => t.id)).toEqual(["ts-top", "ts-low"]);
            for (const { id, dispatch } of ranked) {
              expect(scoped.find((t) => t.id === id)?.dispatch).toEqual(dispatch);
            }
            const changed = yield* secondValueAfter(
              client.TaskGraph({ projects: ["actp"] }),
              tracker.claim("ts-top").pipe(Effect.andThen(SubscriptionRef.set(readings, reading))),
            );
            expect(changed.find((t) => t.id === "ts-top")).toMatchObject({
              status: "in_progress",
              dispatch: null,
            });
          }).pipe(Effect.scoped);
        }),
    );

    it.effect("Queue sends again when a reading changes", () =>
      Effect.gen(function* () {
        const second = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          const readings = yield* ReadingsRef;
          return yield* secondValueAfter(
            client.Queue({ project: "amux" }),
            SubscriptionRef.set(readings, publishedOf(EMPTY_FLEET, Option.none())),
          );
        }).pipe(Effect.scoped);
        expect(Array.isArray(second)).toBe(true);
      }),
    );
  });

  /** The ladder the event tests step against: one rung, never spent by stops. */
  const eventRules: StepRules = {
    ladder: [
      {
        name: "cheap",
        harness: "pi",
        level: 1,
        model: "m1",
        spends: spendsUnder("pi", "m1"),
        enabled: true,
        author: true,
        unmetered: false,
      },
    ],
    reviewers: [],
    attemptsPerLevel: 1000,
    pipeline: undefined,
  };

  /** An agent of task `id` in project `evp` starting at the block of its role. */
  const startOf = (id: string, role: "author" | "review", commit?: string): RunEvent => ({
    _tag: role === "author" ? "AuthorStarted" : "ReviewStarted",
    run: newRunFor({
      task: { id, title: id, project: "evp", labels: [] },
      branch: `foreman/${id}`,
      harness: "pi",
      model: "m1",
      rung: "cheap",
      spends: spendsUnder("pi", "m1"),
      role,
      node: role,
      commit,
    }),
  });

  /** Writes the rows `events` make on task `id`, one after another, as the dispatcher does. */
  const stepped = (id: string, events: ReadonlyArray<RunEvent>) =>
    Effect.gen(function* () {
      const records = yield* Records;
      for (const event of events) {
        const task = yield* records.show(id);
        yield* records.write(task, stepOf(task, event, eventRules).row);
      }
    });

  /** `pairs` dispatches of task `id` and their stops: two events each. */
  const dispatchAndStop = (id: string, pairs: number) =>
    stepped(
      id,
      Array.from({ length: pairs }, () => [
        startOf(id, "author"),
        { _tag: "Stopped", ending: "stopped" } as const,
      ]).flat(),
    );

  /**
   * Publishes a reading that differs from the last, so every stream reads again.
   * `terminals` places each named task's live agent in that terminal.
   */
  const nextReading = (n: number, terminals: Readonly<Record<string, string>> = {}) =>
    Effect.gen(function* () {
      const readings = yield* ReadingsRef;
      const base = publishedOf(
        EMPTY_FLEET,
        n % 2 === 0 ? Option.none() : Option.some({ state: "paused" as const }),
      );
      yield* SubscriptionRef.set(readings, {
        ...base,
        placements: Object.entries(terminals).map(([key, terminal]) => ({
          key,
          label: key,
          project: "evp",
          parent: null,
          node: "author",
          stands: "author",
          via: null,
          state: "running" as const,
          gates: [],
          column: "authoring" as const,
          stage: "author" as const,
          handedBy: null,
          step: null,
          url: null,
          pr: null,
          terminal,
          startedAt: null,
          runs: [],
        })),
      });
    });

  it.layer(suiteLayer)("Events stream", (it) => {
    it.effect(
      "a client gets the newest events at once, then every later one, once, in write order",
      () =>
        Effect.gen(function* () {
          const outcome = yield* Effect.gen(function* () {
            yield* seed(
              `INSERT INTO items (id, project, type, title, status) VALUES ('ts-ev', 'evp', 'task', 'Evented', 'open')`,
            );
            const client = yield* RpcTest.makeClient(UiContract);
            const records = yield* Records;
            const tracker = yield* Tracker;
            const next = (values: Queue.Queue<FleetEvent>) =>
              Queue.take(values).pipe(Effect.timeout(HANG_GUARD));
            const subscribe = Effect.gen(function* () {
              const values = yield* Queue.make<FleetEvent>();
              yield* client.Events().pipe(
                Stream.runForEach((value) => Queue.offer(values, value)),
                Effect.forkScoped,
              );
              return values;
            });

            // More history than the replay holds.
            yield* dispatchAndStop("ts-ev", 30);
            const first = yield* subscribe;
            const replay = yield* Effect.replicateEffect(next(first), EVENT_REPLAY);

            // Between two readings: more events than the replay holds, and a park
            // the operator answers before the next reading.
            yield* dispatchAndStop("ts-ev", 30);
            const parked = yield* records.show("ts-ev");
            yield* tracker.claim("ts-ev");
            yield* records.park(parked, "every rung has failed");
            yield* records.unpark("ts-ev");
            yield* nextReading(1, { "ts-ev": "term-7" });
            const live = yield* Effect.replicateEffect(next(first), 61);
            // A reading with nothing new sends nothing.
            yield* nextReading(2);
            const extra = yield* Queue.take(first).pipe(
              // fixed wait: nothing is to arrive, so there is no event to wait on; a late arrival only weakens the check.
              Effect.timeout("300 millis"),
              Effect.option,
            );

            const second = yield* subscribe;
            const later = yield* Effect.replicateEffect(next(second), EVENT_REPLAY);
            return {
              replay,
              live,
              extra,
              later,
              stored: yield* records.newestEvents(1000),
            };
          }).pipe(Effect.scoped);
          const plain = (events: ReadonlyArray<FleetEvent>) =>
            events.map(({ id, at, kind, text }) => ({ id, at, kind, text }));
          const logged = outcome.stored
            .filter((event) => event.task === "ts-ev")
            .map(({ id, at, kind, text }) => ({ id, at: at.toISOString(), kind, text }));
          expect(logged).toHaveLength(121);
          expect(plain(outcome.replay)).toEqual(logged.slice(60 - EVENT_REPLAY, 60));
          expect(plain(outcome.live)).toEqual(logged.slice(60));
          expect(outcome.live.at(-1)).toMatchObject({
            kind: "parked",
            subject: { task: "ts-ev", project: "evp", terminal: "term-7" },
            text: "every rung has failed",
          });
          expect(Option.isNone(outcome.extra)).toBe(true);
          // A client that connects later sees the same events, with the same ids and times.
          expect(plain(outcome.later)).toEqual(logged.slice(-EVENT_REPLAY));
        }),
    );
  });

  it.layer(suiteLayer)("Hud stream", (it) => {
    it.effect("sends the fleet's state at once, and again only when a reading changes it", () =>
      Effect.gen(function* () {
        const [first, second] = yield* Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          const readings = yield* ReadingsRef;
          const values = yield* Queue.make<HudView>();
          yield* client.Hud().pipe(
            Stream.runForEach((value) => Queue.offer(values, value)),
            Effect.forkScoped,
          );
          const first = yield* Queue.take(values);
          // An equal reading sends nothing, so the next value is the paused one.
          yield* SubscriptionRef.set(readings, publishedOf(EMPTY_FLEET, Option.none()));
          yield* SubscriptionRef.set(
            readings,
            publishedOf(EMPTY_FLEET, Option.some({ state: "paused" as const })),
          );
          const second = yield* Queue.take(values).pipe(Effect.timeout(HANG_GUARD));
          return [first, second] as const;
        }).pipe(Effect.scoped);
        expect(first).toMatchObject({ dispatcher: null, alerts: 0, taskTerminals: [] });
        expect(second.dispatcher).toEqual({ state: "paused" });
      }),
    );
  });
});

/**
 * A loopback port no process listens on now. The tests that start a real server
 * take one, because the fixed ports near 7341 are the live UI server's and the
 * plugin host's, and a client sent there talks to them instead.
 */
function freePort(): number {
  const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
  const { port } = probe;
  void probe.stop(true);
  if (port === undefined) throw new Error("a TCP probe has no port");
  return port;
}
