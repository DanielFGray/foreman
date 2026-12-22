/**
 * Fixed readings and a UI server Layer for `bun run dev` and the page tests.
 * Mirrors the fake Fleet / scratch store pattern in foreman's ui-server tests.
 */
import { BunServices } from "@effect/platform-bun";
import { Effect, Fiber, Layer, Option, Schema, SubscriptionRef } from "effect";
import { createServer } from "node:net";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EMPTY_FLEET } from "../../foreman/src/dispatcher/index.ts";
import { Fleet, type Worker } from "../../foreman/src/fleet.ts";
import { FleetError } from "../../foreman/src/errors.ts";
import { Settings } from "../../foreman/src/config.ts";
import { DEFAULT_PACE } from "../../foreman/src/quota.ts";
import { publishedOf } from "../../foreman/src/published.ts";
import type { Published, PublishedRow } from "foreman/published-schema";
import { Records } from "../../foreman/src/records.ts";
import { Paths } from "../../foreman/src/paths.ts";
import { Drawing } from "../../foreman/src/pipeline.ts";
import checkoutBlueprint from "../../foreman/examples/blueprints/checkout.json" with { type: "json" };
import { Repository } from "../../foreman/src/repository.ts";
import { seed, testLoginsLayer } from "../../foreman/src/scratch-store.ts";
import { Registry } from "../../foreman/src/registry.ts";
import { connectionAt } from "tasks";
import { ReadingsRef, serveGate, uiServerOn, type UiServerOptions } from "foreman/ui-server";
import { offlineHost } from "../../foreman/src/offline-host.ts";
import { ModelCatalog } from "../../foreman/src/model-candidates.ts";
import type { Candidate } from "foreman/models-board";

/** The pipelines file the fixture server starts with: amux runs the checkout example blueprint. */
const FIXTURE_PIPELINES = { amux: Schema.decodeUnknownSync(Drawing)(checkoutBlueprint) };

/** A free TCP port on 127.0.0.1. */
export const freePort = (): Promise<number> =>
  new Promise((resolve, reject) => {
    const server = createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      if (address === null || typeof address === "string") {
        server.close();
        reject(new Error("freePort: no address"));
        return;
      }
      const port = address.port;
      server.close((error) => (error ? reject(error) : resolve(port)));
    });
  });

/** Sample reading with two projects and one row, for the page and its tests. */
export const fixtureReading = (): Published => {
  const base = publishedOf(
    {
      ...EMPTY_FLEET,
      projects: [
        {
          name: "amux",
          directory: "/tmp/amux",
          verify: undefined,
          preview: undefined,
          removing: false,
        },
        {
          name: "foreman",
          directory: "/tmp/foreman",
          verify: undefined,
          preview: undefined,
          removing: false,
        },
      ],
    },
    Option.some({ state: "running" as const }),
  );
  return {
    ...base,
    rows: [
      fixtureRow("working", "ts-demo", "Wire the page", ["focus", "kill", "release"]),
      fixtureRow("attention", "ts-ask", "needs you  Land the page", ["adopt"]),
      fixtureRow("landed", "ts-old", "Read the store once", []),
    ],
    // One queued task the plan holds on a spent account, so the floor shows a stall.
    placements: [
      {
        key: "ts-spent",
        label: "Wait for the account",
        project: "amux",
        parent: null,
        node: "author",
        stands: "author",
        via: null,
        state: "waiting",
        gates: [],
        column: "queue",
        stage: "author",
        handedBy: "queue",
        step: {
          _tag: "no-power",
          accounts: ["openai subscription"],
          freeAt: "2026-12-19T03:00:00.000Z",
        },
        url: null,
        pr: null,
        terminal: null,
        startedAt: null,
        runs: [],
      },
    ],
  };
};

/** The catalog offers one model the registry lacks, and haiku, which it has. */
const FIXTURE_CANDIDATES: ReadonlyArray<Candidate> = [
  {
    model: "opencode-go/kimi-k3",
    harness: "opencode",
    provider: "opencode-go",
    pool: "OpenCode Go",
    modelsDev: "opencode-go/kimi-k3",
    name: "Kimi K3",
  },
  {
    model: "haiku",
    harness: "claude",
    provider: "anthropic",
    pool: "Anthropic",
    modelsDev: "anthropic/claude-haiku",
    name: "Claude Haiku",
  },
];

const fakeFleet = Layer.succeed(
  Fleet,
  Fleet.of({
    open: () => Effect.fail(new FleetError({ operation: "open", detail: "unused" })),
    attach: () => Effect.fail(new FleetError({ operation: "attach", detail: "unused" })),
    spawn: () => Effect.fail(new FleetError({ operation: "spawn", detail: "unused" })),
    roster: Effect.succeed([] as ReadonlyArray<Worker>),
    awaitTurn: () => Effect.void,
    terminals: Effect.succeed([]),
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
  }),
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

export type FixtureServer = {
  readonly port: number;
  readonly url: string;
  readonly reading: Published;
  /** Stops the Layer, then removes the scratch store and folder. */
  readonly interrupt: () => Promise<void>;
  /** Removes the scratch store and folder without stopping the Layer; for a process that is exiting. */
  readonly cleanup: () => void;
  readonly folder: string;
};

/**
 * Starts the UI server Layer on a free port with fixture readings and a scratch
 * store. The caller ends it with `interrupt`, or with `cleanup` when the process
 * exits.
 */
export const startFixtureServer = async (options?: {
  readonly port?: number;
  readonly trustedOrigins?: ReadonlyArray<string>;
  readonly page?: boolean;
  /** The reading the server holds; the fixture reading when absent. */
  readonly reading?: Published;
}): Promise<FixtureServer> => {
  const folder = mkdtempSync(join(tmpdir(), "foreman-ui-fixtures-"));
  process.env["FOREMAN_PIPELINES"] = join(folder, "pipelines.json");
  // amux has drawn the checkout pipeline, so a client has a drawing to show;
  // foreman has drawn none, so it runs the empty one.
  writeFileSync(join(folder, "pipelines.json"), JSON.stringify({ pipelines: FIXTURE_PIPELINES }));
  process.env["XDG_CONFIG_HOME"] = folder;
  process.env["FOREMAN_POLICY"] = join(folder, "policy.json");

  // The store lives in the fixture folder, so `cleanup` removes it with the rest.
  const store = connectionAt(join(folder, "store.db"));
  await Effect.runPromise(
    seed(`
      -- Two levels of enabled rungs with a disabled one between them, one
      -- reviewer, and haiku registered but seated nowhere, for the Models reads.
      INSERT INTO pools (pool, harness, provider_default) VALUES
        ('Pool', 'pi', 'prov'), ('Anthropic', 'claude', 'anthropic'), ('OpenAI', 'codex', 'openai');
      INSERT INTO models (model, provider, pool, harness, limit_scope, models_dev) VALUES
        ('m1', 'prov', 'Pool', 'pi', 'pool', NULL),
        ('sonnet', 'anthropic', 'Anthropic', 'claude', 'pool', 'anthropic/claude-sonnet'),
        ('opus', 'anthropic', 'Anthropic', 'claude', 'pool', 'anthropic/claude-opus'),
        ('haiku', 'anthropic', 'Anthropic', 'claude', 'pool', 'anthropic/claude-haiku'),
        ('gpt-6.1-sol', 'openai', 'OpenAI', 'codex', 'pool', 'openai/gpt-6.1-sol');
      INSERT INTO ladder (rank, level, rung, model, enabled, thinking) VALUES
        (1, 1, 'cheap', 'm1', 1, NULL), (2, 1, 'sonnet', 'sonnet', 1, 'low'),
        (3, 2, 'sol', 'gpt-6.1-sol', 0, NULL), (4, 3, 'strong', 'opus', 1, 'high');
      INSERT INTO reviewers (reviewer, model, thinking) VALUES ('opus', 'opus', 'high');
      INSERT INTO items (id, project, type, title, status, priority, parent_id) VALUES
        ('ep-graph', 'amux', 'epic', 'Draw the task graph', 'in_progress', 2, NULL),
        ('ts-g1', 'amux', 'task', 'Place each item one past its blockers', 'open', 1, 'ep-graph'),
        ('ts-g2', 'amux', 'task', 'Fold an epic into one card', 'open', 2, 'ep-graph'),
        ('ts-g3', 'amux', 'task', 'Send picked cards through', 'open', 2, NULL),
        ('ts-g4', 'amux', 'task', 'Read the store once', 'done', 2, NULL);
      INSERT INTO deps (item_id, depends_on) VALUES
        ('ts-g2', 'ts-g1'), ('ts-g3', 'ts-g2'), ('ts-g1', 'ts-g4');
      -- Closed runs over the last 40 days, for the metrics page. Every fifth is
      -- launched by hand, so it has no rung and no ending; every third reports
      -- no tokens, and only every fourth a billed cost, as the harnesses do.
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 160)
      INSERT INTO runs (project, task, slice, kind, pool, model, rung, work, started_at,
        closed_at, outcome, ending, active_minutes, input_tokens, output_tokens, actual_cost_usd)
      SELECT 'amux', 'ts-g' || (i % 4 + 1), 'fixture', 'pi', 'Pool',
        CASE i % 6 WHEN 0 THEN 'opus' WHEN 1 THEN 'sonnet' WHEN 2 THEN 'm1'
          WHEN 3 THEN 'gpt-6.1-sol' WHEN 4 THEN 'm1' ELSE 'haiku' END,
        CASE WHEN i % 5 = 0 THEN NULL WHEN i % 2 = 0 THEN 'cheap' ELSE 'strong' END,
        CASE WHEN i % 3 = 0 THEN 'review' ELSE 'build' END,
        datetime('now', printf('-%d minutes', i * 360 + 1 + (i * i * 7) % 90)),
        datetime('now', printf('-%d minutes', i * 360)),
        'committed',
        CASE WHEN i % 5 = 0 THEN NULL WHEN i % 7 = 0 THEN 'stopped' WHEN i % 11 = 0 THEN 'vanished'
          ELSE 'done' END,
        CASE WHEN i % 3 = 0 THEN NULL ELSE ((i * i * 7) % 90) * 0.6 END,
        CASE WHEN i % 3 = 0 THEN NULL ELSE 20000 + (i * 7919) % 400000 END,
        CASE WHEN i % 3 = 0 THEN NULL ELSE 1000 + (i * 31) % 9000 END,
        CASE WHEN i % 4 = 0 THEN 0.05 + ((i * 13) % 40) / 100.0 ELSE NULL END
      FROM n;
    `).pipe(Effect.provide(store)),
  );

  const reading = options?.reading ?? fixtureReading();
  const readings = Layer.effect(ReadingsRef, SubscriptionRef.make(reading));
  const services = Layer.mergeAll(
    Records.layer,
    testSettings,
    Repository.Default,
    fakeFleet,
    offlineHost,
    ModelCatalog.fixed(FIXTURE_CANDIDATES),
  ).pipe(
    Layer.provideMerge(Paths.layer),
    Layer.provideMerge(BunServices.layer),
    Layer.provideMerge(
      Registry.layerSql.pipe(Layer.provideMerge(store), Layer.provideMerge(testLoginsLayer)),
    ),
  );
  const handlers = Layer.mergeAll(readings, services);

  const port = options?.port ?? (await freePort());
  const gate = serveGate(port);
  const serverOptions: UiServerOptions = {
    gate: { ...gate, origins: options?.trustedOrigins ?? gate.origins },
    page: options?.page,
  };

  const fiber = Effect.runFork(
    Layer.launch(uiServerOn(port, serverOptions).pipe(Layer.provide(handlers))),
  );

  const url = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 20_000;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { headers: { host: `127.0.0.1:${port}` } });
      if (response.status === 200 || response.status === 404) break;
    } catch {
      // not listening yet (page build may still be running)
    }
    await new Promise((ready) => setTimeout(ready, 100));
  }

  const cleanup = () => rmSync(folder, { recursive: true, force: true });
  return {
    port,
    url,
    reading,
    folder,
    cleanup,
    interrupt: async () => {
      await Effect.runPromise(Fiber.interrupt(fiber));
      cleanup();
    },
  };
};

/** A row of the fixture reading in project amux. */
const fixtureRow = (
  view: PublishedRow["view"],
  key: string,
  label: string,
  actions: ReadonlyArray<string>,
): PublishedRow => ({
  view,
  key,
  label,
  detail: null,
  project: "amux",
  parent: null,
  epic: false,
  actions,
  queued: null,
  url: null,
  pr: null,
});
