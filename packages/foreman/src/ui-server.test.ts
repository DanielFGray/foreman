import { ModelCatalog } from "./model-candidates.ts";
import { SqlClient } from "effect/sql";
import { afterAll, beforeEach, describe, expect, test } from "bun:test";
import { BunServices, BunSocket } from "@effect/platform-bun";
import {
  ConfigProvider,
  Effect,
  Fiber,
  Layer,
  ManagedRuntime,
  Option,
  Queue,
  Stream,
  SubscriptionRef,
} from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { RpcClient, RpcSerialization, RpcTest } from "effect/rpc";
import { Command } from "effect/cli";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Settings } from "./config.ts";
import { EMPTY_FLEET, Dispatcher } from "./dispatcher/index.ts";
import { Fleet, type Worker } from "./fleet.ts";
import { FleetError, PathsError } from "./errors.ts";
import { publishedOf } from "./published.ts";
import { pipelineCommand as pipelineCommandWith } from "./pipeline-command.ts";
import { Records } from "./records.ts";
import { Repository } from "./repository.ts";
import { scratchStore, seed } from "./scratch-store.ts";
import { UiContract } from "./ui-contract.ts";
import type { HudView } from "./hud-view.ts";
import type { FleetEvent } from "./fleet-events.ts";
import { Runs } from "tasks";
import { GRAPH_STATUSES } from "./pipeline-graph-view.ts";
import { blockedTasks } from "./factory.ts";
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
  uiHandlersLayer,
  uiRoutesLayer,
  uiHosts,
  uiServerOn,
} from "./ui-server.ts";
import { EXAMPLE_PIPELINES } from "./pipeline-fixture.ts";

const folder = mkdtempSync(join(tmpdir(), "foreman-ui-server-"));
const path = join(folder, "pipelines.json");
process.env["FOREMAN_PIPELINES"] = path;
process.env["XDG_CONFIG_HOME"] = folder;
process.env["FOREMAN_POLICY"] = join(folder, "policy.json");
process.env["FOREMAN_FLOOR_LAYOUT"] = join(folder, "floor-layout.json");
const store = scratchStore();
// The open space: a git checkout, so a one-shot read finds the project `actp`
// and gives its queued task a row.
const checkout = join(folder, "actp");
mkdirSync(checkout);
writeFileSync(
  process.env["FOREMAN_POLICY"] ?? "",
  JSON.stringify({ projects: { actp: { checkout } } }),
);
for (const args of [
  ["init", "-q"],
  [
    "-c",
    "user.email=foreman@test",
    "-c",
    "user.name=foreman",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "initial",
  ],
]) {
  Bun.spawnSync(["git", "-C", checkout, ...args]);
}
afterAll(() => {
  rmSync(folder, { recursive: true, force: true });
  store.cleanup();
});
const drafts = join(folder, "pipelines.draft.json");
beforeEach(() => {
  rmSync(path, { force: true });
  rmSync(drafts, { force: true });
});

await Effect.runPromise(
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
  `).pipe(Effect.provide(store.layer)),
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
    say: () => Effect.void,
    screen: () => Effect.succeedNone,
    preview: () => Effect.succeed("preview"),
    intake: () => Effect.succeed({ address: "intake", started: true }),
    focus: () => Effect.void,
    stop: () => Effect.void,
    close: () => Effect.void,
    notify: () => Effect.void,
    inWorker: Effect.succeed(false),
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
    coachWindow: 60,
    stallGrace: 5,
    intakeModel: "opus",
    landedWindow: 7,
    attemptsPerLevel: 2,
  }),
);

/**
 * Handlers over a temporary store, fixed readings, and a fake Fleet. Records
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
  ).pipe(
    Layer.provideMerge(paths),
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(store.registry),
  );
const services = servicesFor(Paths.layer);
const handlersOn = (paths: Layer.Layer<Paths, PathsError>) =>
  uiHandlersLayer.pipe(Layer.provideMerge(fixedReadings), Layer.provide(servicesFor(paths)));
const handlers = handlersOn(Paths.layer);

const suiteLayer = Layer.mergeAll(handlers, services);

/**
 * The handlers and the store, built once for a describe block and released
 * after it. Each sibling `Effect.provide(handlers)` would otherwise build a
 * second store, opening SQLite and running every migration again.
 */
const suiteRuntime = () => {
  const runtime = ManagedRuntime.make(suiteLayer);
  afterAll(() => runtime.dispose());
  return runtime;
};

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
    Effect.runSync(
      Effect.gen(function* () {
        return yield* uiHosts;
      }).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromEnv({ env: value === undefined ? {} : { FOREMAN_UI_HOSTS: value } }),
          ),
        ),
      ),
    );

  test("is empty when unset, and splits a comma list with spaces and empties dropped", () => {
    expect(read(undefined)).toEqual([]);
    expect(read(" a.ts.net , ,b.ts.net:8443")).toEqual(["a.ts.net", "b.ts.net:8443"]);
  });
});

describe("UiContract handlers", () => {
  const runtime = suiteRuntime();
  const runPipeline = (...args: ReadonlyArray<string>) =>
    runtime.runPromise(Command.runWith(pipelineCommand, { version: "test" })(args));

  test("PipelineEdit through the contract and through foreman pipeline edit leave the same drafts file", async () => {
    writeFileSync(path, JSON.stringify({ pipelines: { amux: pinned }, composites: {} }));

    await runPipeline("edit", "amux", JSON.stringify(change));
    const fromCli = readFileSync(drafts, "utf8");
    rmSync(drafts, { force: true });

    await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        yield* client.PipelineEdit({ project: "amux", change, flow: "across" });
      }).pipe(Effect.scoped),
    );
    const fromContract = readFileSync(drafts, "utf8");

    expect(JSON.parse(fromContract)).toEqual(JSON.parse(fromCli));
  });

  const graphOf = (statuses?: ReadonlyArray<TaskState>) =>
    runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        return yield* client.PipelineGraph({
          project: "graphp",
          statuses: statuses ?? GRAPH_STATUSES,
        });
      }).pipe(Effect.scoped),
    );

  test("PipelineGraph shows open and claimed work unless statuses ask for more", async () => {
    const unfinished = await graphOf();
    expect(unfinished.items.map((item) => item.id).toSorted()).toEqual(["ep-g", "ts-a", "ts-b"]);
    expect(unfinished.edges).toEqual([{ item: "ts-b", dependsOn: "ts-a" }]);

    const all = await graphOf(["open", "in_progress", "done"]);
    expect(all.items.map((item) => item.id).toSorted()).toEqual(["ep-g", "ts-a", "ts-b", "ts-d"]);
    expect(all.edges.toSorted((a, b) => a.dependsOn.localeCompare(b.dependsOn))).toEqual([
      { item: "ts-b", dependsOn: "ts-a" },
      { item: "ts-b", dependsOn: "ts-d" },
    ]);
    const second = all.items.find((item) => item.id === "ts-b");
    expect(second?.waitsFor).toEqual(["ts-a"]);
    expect(second?.column).toBe(1);
  });

  test("blockedTasks lists the open tasks that wait for unfinished work, with those blockers", async () => {
    const blocked = await runtime.runPromise(blockedTasks(["graphp"]));
    expect(
      blocked.map(({ key, waitsFor }) => ({ key, waitsFor: waitsFor.map((b) => b.key) })),
    ).toEqual([{ key: "ts-b", waitsFor: ["ts-a"] }]);
  });

  test("PolicySet and PolicyClear write the policy file the dispatcher reads", async () => {
    const policyFile = join(folder, "policy.json");
    const scopeIds = (text: string) =>
      Object.keys((JSON.parse(text) as { scopes: Record<string, unknown> }).scopes ?? {});
    await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        const set = yield* client.PolicySet({
          step: "author",
          mode: "on",
          project: Option.none(),
          scope: Option.some("ep-g"),
        });
        expect(Object.keys(set.scopes)).toEqual(["ep-g"]);
        expect(scopeIds(readFileSync(policyFile, "utf8"))).toEqual(["ep-g"]);
        const cleared = yield* client.PolicyClear({ scope: "ep-g", step: Option.none() });
        expect(cleared.scopes).toEqual({});
      }).pipe(Effect.scoped),
    );
    expect(scopeIds(readFileSync(policyFile, "utf8"))).toEqual([]);
  });

  test("FloorPlace saves card places beside the config and FloorLayout reads them", async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        const saved = yield* client.FloorPlace({ places: [{ project: "graphp", x: 40, y: 20 }] });
        expect(saved.cards).toEqual({ graphp: { x: 40, y: 20 } });
        const layout = yield* client.FloorLayout().pipe(Stream.take(1), Stream.runHead);
        expect(Option.getOrThrow(layout).cards).toEqual({ graphp: { x: 40, y: 20 } });
      }).pipe(Effect.scoped),
    );
    expect(JSON.parse(readFileSync(join(folder, "floor-layout.json"), "utf8"))).toEqual({
      cards: { graphp: { x: 40, y: 20 } },
      canvas: { projects: {}, terminals: {} },
    });
  });

  test("CanvasPlace sets and forgets the canvas's places and keeps the floor's cards", async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        const set = yield* client.CanvasPlace({
          projects: { graphp: { x: 10, y: 20 } },
          terminals: { "a@1": { x: 1, y: 2 }, "b@2": { x: 3, y: 4 } },
        });
        expect(set.canvas.terminals).toEqual({ "a@1": { x: 1, y: 2 }, "b@2": { x: 3, y: 4 } });
        const forgot = yield* client.CanvasPlace({ projects: {}, terminals: { "a@1": null } });
        expect(forgot.canvas).toEqual({
          projects: { graphp: { x: 10, y: 20 } },
          terminals: { "b@2": { x: 3, y: 4 } },
        });
        expect(forgot.cards).toEqual({ graphp: { x: 40, y: 20 } });
      }).pipe(Effect.scoped),
    );
  });

  test("PolicyPause, PolicyResume and PolicySlots write the policy file", async () => {
    const policyFile = join(folder, "policy.json");
    const stored = () =>
      JSON.parse(readFileSync(policyFile, "utf8")) as {
        paused?: boolean;
        slots?: number;
        projects?: Record<string, { paused?: boolean }>;
      };
    await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        expect((yield* client.PolicyPause({ project: Option.none() })).paused).toBe(true);
        expect(stored().paused).toBe(true);
        yield* client.PolicyResume({ project: Option.none() });
        expect(stored().paused).toBe(false);
        yield* client.PolicyPause({ project: Option.some("graphp") });
        expect(stored().projects?.["graphp"]?.paused).toBe(true);
        yield* client.PolicyResume({ project: Option.some("graphp") });
        expect((yield* client.PolicySlots({ count: 3 })).slots).toBe(3);
        expect(stored().slots).toBe(3);
      }).pipe(Effect.scoped),
    );
  });

  test("TaskAction runs a row action through a one-shot dispatcher, and refuses a key no row has", async () => {
    const refusal = await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        return yield* client
          .TaskAction({ id: "ts-nowhere", action: { _tag: "retry" } })
          .pipe(Effect.flip);
      }).pipe(Effect.scoped),
    );
    expect(refusal).toMatchObject({ _tag: "Refused" });
    expect(refusal.message).toContain("no row has that key");
    const probe = await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        yield* client.TaskAction({ id: "ts-q", action: { _tag: "complete", reason: "by hand" } });
        return yield* SqlClient.SqlClient.pipe(
          Effect.flatMap(
            (sql) => sql<{ status: string }>`SELECT status FROM items WHERE id = 'ts-q'`,
          ),
        );
      }).pipe(Effect.scoped),
    );
    expect(probe.map((row) => row.status)).toEqual(["done"]);
  });

  test("ModelsWrite runs a ladder write and a reviewers write, and the registry holds both", async () => {
    await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        yield* client.ModelsWrite({
          write: { _tag: "LadderAdd", rung: "dear", model: "m1", place: { _tag: "Bottom" } },
        });
        yield* client.ModelsWrite({
          write: { _tag: "ReviewersAdd", model: "m1", thinking: null },
        });
      }).pipe(Effect.scoped),
    );
    const held = await runtime.runPromise(
      Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const ladder = yield* sql<{ rung: string; model: string }>`
          SELECT rung, model FROM ladder WHERE rung = 'dear'`;
        const reviewers = yield* sql<{ reviewer: string; model: string }>`
          SELECT reviewer, model FROM reviewers WHERE reviewer = 'm1'`;
        return { ladder, reviewers };
      }).pipe(Effect.scoped),
    );
    expect(held.ladder).toEqual([{ rung: "dear", model: "m1" }]);
    expect(held.reviewers).toEqual([{ reviewer: "m1", model: "m1" }]);
  });

  test("ModelsWrite returns Refused for a write that breaks a ladder rule", async () => {
    const refusal = await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        return yield* client
          .ModelsWrite({
            write: { _tag: "LadderAdd", rung: "cheap", model: "m1", place: { _tag: "Bottom" } },
          })
          .pipe(Effect.flip);
      }).pipe(Effect.scoped),
    );
    expect(refusal).toMatchObject({ _tag: "Refused" });
    expect(refusal.message).toContain("already on the ladder");
  });

  test("Factory stream sends the factory of the fixed reading", async () => {
    const first = await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        return yield* client.Factory().pipe(Stream.take(1), Stream.runHead);
      }).pipe(Effect.scoped),
    );
    expect(Option.map(first, (factory) => factory.lanes[0])).toEqual(Option.some("blocked"));
  });

  test("Doctor stream sends the checks `foreman doctor` prints", async () => {
    const first = await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        return yield* client.Doctor().pipe(Stream.take(1), Stream.runHead);
      }).pipe(Effect.scoped),
    );
    const checks = Option.getOrThrow(first);
    expect(checks.find((check) => check.name === "hc")?.ok).toBe(true);
    expect(checks.find((check) => check.name === "project")?.detail).toBe("actp");
    expect(checks.find((check) => check.name === "pipeline actp")).toMatchObject({
      ok: false,
      project: "actp",
    });
  });

  test("Readings stream sends the fixed reading", async () => {
    const first = await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        return yield* client.Readings().pipe(Stream.take(1), Stream.runHead);
      }).pipe(Effect.scoped),
    );
    expect(Option.isSome(first)).toBe(true);
    if (Option.isSome(first)) {
      expect(first.value.version).toBeDefined();
      expect(first.value.dispatcher).toBeNull();
    }
  });
});

describe("UiContract over a WebSocket", () => {
  const runtime = suiteRuntime();
  const runPipeline = (...args: ReadonlyArray<string>) =>
    runtime.runPromise(Command.runWith(pipelineCommand, { version: "test" })(args));

  test("PipelineEdit and Readings answer the page's client through the real server", async () => {
    const port = freePort();
    writeFileSync(path, JSON.stringify({ pipelines: { amux: pinned }, composites: {} }));
    await runPipeline("edit", "amux", JSON.stringify(change));
    const fromCli = readFileSync(drafts, "utf8");
    rmSync(drafts, { force: true });

    const server = runtime.runFork(Layer.launch(uiServerOn(port, { page: false })));
    try {
      await new Promise((ready) => setTimeout(ready, 300));
      const clientLayer = RpcClient.layerProtocolSocket().pipe(
        Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${port}/rpc`)),
        Layer.provide(RpcSerialization.layerJson),
      );
      const first = await runtime.runPromise(
        Effect.gen(function* () {
          const client = yield* RpcClient.make(UiContract);
          yield* client.PipelineEdit({ project: "amux", change, flow: "across" });
          return yield* client.Readings().pipe(Stream.take(1), Stream.runHead);
        }).pipe(Effect.scoped, Effect.provide(clientLayer), Effect.timeout("10 seconds")),
      );
      expect(JSON.parse(readFileSync(drafts, "utf8"))).toEqual(JSON.parse(fromCli));
      expect(Option.isSome(first)).toBe(true);
    } finally {
      await Effect.runPromise(Fiber.interrupt(server));
    }
  });

  test("stopping the server with a connected page completes and closes the socket", async () => {
    const port = freePort();
    const server = runtime.runFork(Layer.launch(uiServerOn(port)));
    // A page that keeps Readings open — the hang Bun's graceful stop had.
    const page = Effect.runFork(
      Effect.gen(function* () {
        const client = yield* RpcClient.make(UiContract);
        yield* client.Readings().pipe(Stream.runDrain);
      }).pipe(
        Effect.scoped,
        Effect.provide(
          RpcClient.layerProtocolSocket().pipe(
            Layer.provide(BunSocket.layerWebSocket(`ws://127.0.0.1:${port}/rpc`)),
            Layer.provide(RpcSerialization.layerJson),
          ),
        ),
      ),
    );
    try {
      await Effect.runPromise(Effect.sleep("500 millis"));
      const probe = new WebSocket(`ws://127.0.0.1:${port}/rpc`);
      await new Promise<void>((resolve, reject) => {
        probe.addEventListener("open", () => resolve(), { once: true });
        probe.addEventListener("error", () => reject(new Error("probe failed to open")), {
          once: true,
        });
      });
      const closed = new Promise<number>((resolve) => {
        probe.addEventListener("close", () => resolve(probe.readyState), { once: true });
      });
      const finished = await Promise.race([
        Effect.runPromise(Fiber.interrupt(server)).then(() => "stopped" as const),
        new Promise<"hung">((resolve) => setTimeout(() => resolve("hung"), 3000)),
      ]);
      expect(finished).toBe("stopped");
      expect(
        await Promise.race([closed, new Promise<number>((r) => setTimeout(() => r(-1), 1000))]),
      ).toBe(WebSocket.CLOSED);
    } finally {
      await Effect.runPromise(Fiber.interrupt(page).pipe(Effect.ignore));
      await Effect.runPromise(Fiber.interrupt(server).pipe(Effect.ignore));
    }
  });
});

describe("page assets", () => {
  const runtime = suiteRuntime();

  test("the page entry is found and built from a cwd outside the checkout", async () => {
    const before = process.cwd();
    process.chdir(tmpdir());
    try {
      expect(resolvePageEntrypoint()).toMatch(/foreman-ui\/src\/main\.tsx$/);
      const assets = await runtime.runPromise(buildPageAssets);
      expect(assets.has("/")).toBe(true);
    } finally {
      process.chdir(before);
    }
  });

  test("Bun.build page is served at every path that names no file, and a missing file is a 404", async () => {
    const port = freePort();
    const server = runtime.runFork(Layer.launch(uiServerOn(port, { page: true })));
    try {
      const deadline = Date.now() + 20_000;
      let home: Response | undefined;
      while (Date.now() < deadline) {
        try {
          home = await fetch(`http://127.0.0.1:${port}/`, {
            headers: { host: `127.0.0.1:${port}` },
          });
          if (home.status === 200) break;
        } catch {
          // build still running
        }
        await new Promise((ready) => setTimeout(ready, 100));
      }
      expect(home?.status).toBe(200);
      const html = await home!.text();
      expect(html).toContain('id="root"');
      expect(html).toContain("main.js");

      const get = (path: string) =>
        fetch(`http://127.0.0.1:${port}${path}`, { headers: { host: `127.0.0.1:${port}` } });
      for (const path of ["/p/amux", "/models", "/no-such-page"]) {
        const page = await get(path);
        expect([path, page.status]).toEqual([path, 200]);
        expect(await page.text()).toContain('id="root"');
      }
      expect((await get("/missing.js")).status).toBe(404);
    } finally {
      await Effect.runPromise(Fiber.interrupt(server));
    }
  });
});

describe("Origin and Host checks", () => {
  // Each test awaits `runtime.context()` before `toWebHandler`, so the shared
  // memoMap already holds the handlers under the runtime's scope; the web
  // handler's own `dispose` then releases only what it built.
  const runtime = suiteRuntime();

  test("an upgrade with Origin http://example.com and a request with a foreign Host each get 403", async () => {
    const port = 7341;
    await runtime.context();
    const { handler, dispose } = HttpRouter.toWebHandler(
      uiRoutesLayer(serveGate(port)).pipe(
        Layer.provide(handlers),
        Layer.provide(HttpServer.layerServices),
      ),
      { disableLogger: true, memoMap: runtime.memoMap },
    );
    try {
      const foreignHost = await handler(
        new Request(`http://127.0.0.1:${port}/rpc`, {
          headers: { host: `example.com:${port}` },
        }),
      );
      expect(foreignHost.status).toBe(403);
      expect(await foreignHost.text()).toBe("");

      const foreignOrigin = await handler(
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
      expect(await foreignOrigin.text()).toBe("");
    } finally {
      await dispose();
    }
  });

  test("with one trusted page origin, another loopback port gets 403 on a request and an upgrade", async () => {
    const port = 7344;
    const trusted = "http://127.0.0.1:17342";
    await runtime.context();
    const { handler, dispose } = HttpRouter.toWebHandler(
      uiRoutesLayer({ ...serveGate(port), origins: [trusted] }).pipe(
        Layer.provide(handlers),
        Layer.provide(HttpServer.layerServices),
      ),
      { disableLogger: true, memoMap: runtime.memoMap },
    );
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
    try {
      expect((await handler(upgrade(trusted))).status).not.toBe(403);
      expect((await handler(upgrade(foreign))).status).toBe(403);
      expect((await handler(plain(trusted))).status).not.toBe(403);
      expect((await handler(plain(foreign))).status).toBe(403);
    } finally {
      await dispose();
    }
  });
});

/**
 * Runs `stream` until its second value. The write runs after the first value
 * and a short wait, so the file watches are attached before the change lands.
 */
const secondValueAfter = <A, E, R>(
  stream: Stream.Stream<A, E, R>,
  write: Effect.Effect<unknown, unknown, never>,
) =>
  Effect.gen(function* () {
    const values = yield* Queue.make<A>();
    const fiber = yield* stream.pipe(
      Stream.runForEach((value) => Queue.offer(values, value)),
      Effect.forkScoped,
    );
    yield* Queue.take(values);
    yield* Effect.sleep("300 millis");
    yield* write;
    const second = yield* Queue.take(values).pipe(Effect.timeout("5 seconds"));
    yield* Fiber.interrupt(fiber);
    return second;
  });

describe("Pipeline and Queue streams", () => {
  const runtime = suiteRuntime();

  test("Pipeline sends again when the pipelines file changes", async () => {
    const second = await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        return yield* secondValueAfter(
          client.Pipeline({ project: "amux", flow: "across" }),
          Effect.sync(() =>
            writeFileSync(path, JSON.stringify({ pipelines: { amux: pinned }, composites: {} })),
          ),
        );
      }).pipe(Effect.scoped),
    );
    expect(second.drawn).toBe(true);
  });

  test("Pipeline reads the same files it watches when Paths is injected", async () => {
    const injected = mkdtempSync(join(tmpdir(), "foreman-ui-paths-"));
    const injectedPipelines = join(injected, "pipelines.json");
    try {
      const paths = Layer.succeed(Paths, {
        ...resolve(),
        configDirectory: injected,
        pipelines: injectedPipelines,
        drafts: join(injected, "pipelines.draft.json"),
      });
      const second = await Effect.runPromise(
        Effect.gen(function* () {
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
        }).pipe(Effect.scoped, Effect.provide(handlersOn(paths))),
      );
      expect(second.drawn).toBe(true);
    } finally {
      rmSync(injected, { recursive: true, force: true });
    }
  });

  test("Pipeline sends nothing when a change leaves its project as it was", async () => {
    const injected = mkdtempSync(join(tmpdir(), "foreman-ui-paths-same-"));
    const injectedPipelines = join(injected, "pipelines.json");
    const write = (pipelines: object) =>
      Effect.sync(() =>
        writeFileSync(injectedPipelines, JSON.stringify({ pipelines, composites: {} })),
      );
    try {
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
      const second = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* secondValueAfter(
            client.Pipeline({ project: "amux", flow: "across" }),
            write({ amux: pinned, other: pinned }).pipe(
              Effect.andThen(Effect.sleep("300 millis")),
              Effect.andThen(write({})),
            ),
          );
        }).pipe(Effect.scoped, Effect.provide(handlersOn(paths))),
      );
      expect(second.drawn).toBe(false);
    } finally {
      rmSync(injected, { recursive: true, force: true });
    }
  });

  test("PipelineEdit, Save and Discard read and write the injected files", async () => {
    const injected = mkdtempSync(join(tmpdir(), "foreman-ui-paths-edit-"));
    const injectedPipelines = join(injected, "pipelines.json");
    const injectedDrafts = join(injected, "pipelines.draft.json");
    try {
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
      const result = await Effect.runPromise(
        Effect.gen(function* () {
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
        }).pipe(Effect.scoped, Effect.provide(handlersOn(paths))),
      );
      expect(result.edited.draft).not.toBeNull();
      expect(result.draftAfterEdit).toBe(true);
      expect(result.environmentAfterEdit).toBe(false);
      expect(result.saved).toBe("amux");
      expect(result.draftAfterSave).toBe(false);
      expect(result.afterSave.draft).toBeNull();
      expect(result.afterDiscard.draft).toBeNull();
    } finally {
      rmSync(injected, { recursive: true, force: true });
    }
  });

  test("Pipeline reads instructions from the injected config directory", async () => {
    const injected = mkdtempSync(join(tmpdir(), "foreman-ui-paths-prompts-"));
    const injectedPipelines = join(injected, "pipelines.json");
    try {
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
      const shown = await Effect.runPromise(
        Effect.gen(function* () {
          const client = yield* RpcTest.makeClient(UiContract);
          return yield* client.PipelineShow({ project: "amux", flow: "across" });
        }).pipe(Effect.scoped, Effect.provide(handlersOn(paths))),
      );
      expect(
        shown.problems.some((problem) => problem.includes("no readable instructions file")),
      ).toBe(false);
    } finally {
      rmSync(injected, { recursive: true, force: true });
    }
  });

  test("Pipeline sends again when a contract edit changes the drafts file", async () => {
    const second = await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        return yield* secondValueAfter(
          client.Pipeline({ project: "amux", flow: "across" }),
          client.PipelineEdit({ project: "amux", change, flow: "across" }),
        );
      }).pipe(Effect.scoped),
    );
    expect(second.draft).not.toBeNull();
  });

  test("Queue sends again when a reading changes", async () => {
    const second = await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        const readings = yield* ReadingsRef;
        return yield* secondValueAfter(
          client.Queue({ project: "amux" }),
          SubscriptionRef.set(readings, publishedOf(EMPTY_FLEET, Option.none())),
        );
      }).pipe(Effect.scoped),
    );
    expect(Array.isArray(second)).toBe(true);
  });
});

describe("Events stream", () => {
  const runtime = suiteRuntime();

  test("replays the recorded events at once, then sends each new one once", async () => {
    const [first, second] = await runtime.runPromise(
      Effect.gen(function* () {
        const client = yield* RpcTest.makeClient(UiContract);
        const readings = yield* ReadingsRef;
        const runs = yield* Runs;
        const run = {
          project: "p",
          task: "ts-1",
          slice: "a slice",
          kind: "pi",
          pool: "Pool",
          model: "m1",
          rung: "cheap",
          node: "author",
          work: "build" as const,
        };
        const id = yield* runs.openRun(run);
        const values = yield* Queue.make<FleetEvent>();
        yield* client.Events().pipe(
          Stream.runForEach((value) => Queue.offer(values, value)),
          Effect.forkScoped,
        );
        const first = yield* Queue.take(values).pipe(Effect.timeout("5 seconds"));
        // A reading that changes no record sends nothing; the next value is the close.
        yield* SubscriptionRef.set(readings, publishedOf(EMPTY_FLEET, Option.none()));
        yield* runs.closeRun(id, { ending: "done" });
        yield* SubscriptionRef.set(
          readings,
          publishedOf(EMPTY_FLEET, Option.some({ state: "paused" as const })),
        );
        const second = yield* Queue.take(values).pipe(Effect.timeout("5 seconds"));
        return [first, second] as const;
      }).pipe(Effect.scoped),
    );
    expect(first).toMatchObject({ kind: "dispatched", subject: { task: "ts-1", project: "p" } });
    expect(second).toMatchObject({ kind: "returned", subject: { task: "ts-1" } });
  });
});

describe("Hud stream", () => {
  const runtime = suiteRuntime();

  test("sends the fleet's state at once, and again only when a reading changes it", async () => {
    const [first, second] = await runtime.runPromise(
      Effect.gen(function* () {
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
        yield* Effect.sleep("300 millis");
        yield* SubscriptionRef.set(
          readings,
          publishedOf(EMPTY_FLEET, Option.some({ state: "paused" as const })),
        );
        const second = yield* Queue.take(values).pipe(Effect.timeout("5 seconds"));
        return [first, second] as const;
      }).pipe(Effect.scoped),
    );
    expect(first).toMatchObject({ dispatcher: null, alerts: 0, taskTerminals: [] });
    expect(second.dispatcher).toEqual({ state: "paused" });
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
