/**
 * The UI server Layer: HTTP on 127.0.0.1, the contract's handlers on a
 * WebSocket route, Origin and Host checks, and the page's Bun.build outputs
 * served from memory (`docs/web-ui.md`).
 *
 * Handlers call the pipeline and composite verb functions; they hold no logic
 * of their own. The gate is an input of this Layer: serve passes its own
 * address and the names in `FOREMAN_UI_HOSTS`; page tests pass vitest's
 * browser-page origin.
 */
import { readAlerts } from "./alerts.ts";
import { doctorNow } from "./doctor-command.ts";
import { agentHistory } from "./agent-history.ts";
import { productionView } from "./production-command.ts";
import { ladderDocument } from "./ladder-command.ts";
import { ModelCatalog } from "./model-candidates.ts";
import { modelsWrite } from "./models-command.ts";
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import {
  Config,
  Context,
  Deferred,
  Effect,
  FileSystem,
  Layer,
  Option,
  Ref,
  Stream,
  SubscriptionRef,
} from "effect";
import { SqlClient } from "effect/sql";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcServer } from "effect/rpc";
import { layerUiSerialization } from "./ui-serialization.ts";
import { fileURLToPath } from "node:url";
import { dirname } from "node:path";
import {
  compositeDiscard,
  compositeEdit,
  compositePrompt,
  compositeSave,
  compositeShow,
} from "./composite-command.ts";
import { taskGraph } from "./task-graph.ts";
import { queueRowsOf } from "./host.ts";
import {
  pipelineDiscard,
  pipelineEdit,
  pipelineGraph,
  pipelineInstructions,
  pipelinePrompt,
  pipelineSave,
  pipelineShow,
  pipelineSimulate,
  pipelineTrace,
} from "./pipeline-command.ts";
import { policyDrain, policyPause, policyResume, policySlots } from "./policy-command.ts";
import { addToWorkQueue, moveInWorkQueue, removeFromWorkQueue } from "./store-commands.ts";
import { projectAdd, projectList, projectRemove } from "./project-command.ts";
import {
  taskAdopt,
  taskClose,
  taskComplete,
  taskDescend,
  taskProtectionDecision,
  taskFocus,
  taskIntervene,
  taskKill,
  taskOnboard,
  taskPreview,
  taskCancel,
  taskRelease,
  taskRequeueFresh,
  taskRetry,
  taskOverrule,
  taskTakeOver,
  taskUnassign,
} from "./commands.ts";
import type { RowAction } from "./ui-contract.ts";
import { Dispatcher } from "./dispatcher/index.ts";
import { PageBuildError } from "./errors.ts";
import { Paths } from "./paths.ts";
import { termRoute } from "./terminal-stream.ts";
import { blockedTasks, factoryOf, hudOf, sameFactory } from "./factory.ts";
import type { FactoryView } from "./factory-view.ts";
import { canvasPlace, floorOrder, readFloorLayout } from "./floor-layout-file.ts";
import { taskEvidence } from "./task-evidence.ts";
import { changeSummaries, taskChanges, taskDiff } from "./task-changes.ts";
import { heavyReading } from "./heavy-queue.ts";
import { EVENT_REPLAY, type FleetEvent } from "./fleet-events.ts";
import { type LoggedEvent, Records } from "./records.ts";
import { type Published } from "./published-schema.ts";
import { UiContract } from "./ui-contract.ts";

/** Default listen port when `FOREMAN_UI_PORT` is unset. */
export const DEFAULT_UI_PORT = 7341;

/** The WebSocket path the page opens for the contract. */
export const UI_RPC_PATH = "/rpc" as const;

/**
 * Process-lifetime readings the Readings and Queue streams read. Serve builds
 * one and provides it beside this Layer; tests fill it with fixed values.
 */
export class ReadingsRef extends Context.Service<
  ReadingsRef,
  SubscriptionRef.SubscriptionRef<Published>
>()("foreman/ReadingsRef") {}

/** `FOREMAN_UI_PORT` through Config, default 7341. */
export const uiPort = Config.Int("FOREMAN_UI_PORT").pipe(Config.withDefault(DEFAULT_UI_PORT));

/**
 * Extra names the page is reached by, such as a Tailscale name, from
 * `FOREMAN_UI_HOSTS`: comma separated, each exactly as the browser sends it in
 * `Host` (`box.tailnet.ts.net`, or `box.tailnet.ts.net:8443` off port 443).
 */
export const uiHosts = Config.String("FOREMAN_UI_HOSTS").pipe(
  Config.map((list) =>
    list
      .split(",")
      .map((name) => name.trim())
      .filter((name) => name !== ""),
  ),
  Config.withDefault<ReadonlyArray<string>>([]),
);

/**
 * What the server admits: the `Host` values a request may name, and the
 * `Origin` values a browser page may send.
 */
export type Gate = {
  readonly hosts: ReadonlySet<string>;
  readonly origins: ReadonlyArray<string>;
};

/**
 * The gate serve uses: its listen address under both loopback names, over
 * http, and each extra name over https. An extra name is reached through a
 * proxy such as `tailscale serve`, which serves only https.
 */
export const serveGate = (port: number, names: ReadonlyArray<string> = []): Gate => ({
  hosts: new Set([`127.0.0.1:${port}`, `localhost:${port}`, ...names]),
  origins: [
    `http://127.0.0.1:${port}`,
    `http://localhost:${port}`,
    ...names.map((name) => `https://${name}`),
  ],
});

/**
 * Whether the gate admits a request. Missing Origin is admitted (navigation
 * and non-browser clients); the Host check covers them.
 */
export const admits = (
  gate: Gate,
  headers: { readonly host: string | undefined; readonly origin: string | undefined },
): boolean =>
  headers.host !== undefined &&
  gate.hosts.has(headers.host) &&
  (headers.origin === undefined || gate.origins.includes(headers.origin));

/** 403 with no body for a foreign Host or Origin. */
const refuse = HttpServerResponse.empty({ status: 403 });

/**
 * Global middleware: every request and WebSocket upgrade the gate does not
 * admit gets 403 with no body.
 */
export const gateMiddleware = (gate: Gate) =>
  HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return admits(gate, { host: request.headers.host, origin: request.headers.origin })
          ? yield* httpEffect
          : refuse;
      }),
    { global: true },
  );

/** The tags of failures no page can answer (see infraAsDefects). */
const INFRA_TAGS: ReadonlyArray<string> = [
  "PlatformError",
  "SchemaError",
  "SqlError",
  "RegistryError",
];

const isInfra = <E>(
  error: E,
): error is Extract<
  E,
  { readonly _tag: "PlatformError" | "SchemaError" | "SqlError" | "RegistryError" }
> =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  typeof error._tag === "string" &&
  INFRA_TAGS.includes(error._tag);

/**
 * Failures no page can answer: a file the OS would not open, a store that
 * would not answer, a stored file that fails to decode. They end the call as
 * a defect. The refusals a verb names stay in the contract as their tagged
 * errors, the ones the CLI prints.
 */
const infraAsDefects = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(Effect.catchIf(isInfra<E>, (error) => Effect.die(error)));

/**
 * Handlers for the contract: streams and verbs. Each verb handler only calls
 * the matching exported Effect function.
 */
export const uiHandlersLayer = UiContract.toLayer(
  Effect.gen(function* () {
    const readings = yield* ReadingsRef;
    const catalog = yield* ModelCatalog;
    const records = yield* Records;
    const fullFactory = yield* sharedFactory((reading) =>
      Effect.all([
        blockedTasks(reading.projects.map((project) => project.name)),
        heavyReading(reading.policy.heavy.slots),
        changeSummaries(reading),
      ]).pipe(
        Effect.map(([blocked, heavy, changes]) => factoryOf(reading, blocked, heavy, changes)),
      ),
    );
    return UiContract.of({
      Readings: () =>
        SubscriptionRef.changes(readings).pipe(
          Stream.map((reading) => ({ ...reading, alerts: readAlerts() })),
        ),
      TaskGraph: ({ projects }) =>
        SubscriptionRef.changes(readings).pipe(
          Stream.mapEffect((reading) => infraAsDefects(taskGraph(reading.projects, projects))),
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        ),
      Factory: () => factoryChanges(readings, fullFactory),
      Hud: () =>
        SubscriptionRef.changes(readings).pipe(
          Stream.map(hudOf),
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        ),
      Events: () =>
        Stream.suspend(() => {
          // The id of the last event this client was sent: the replay sets
          // it, and each reading sends every event written after it.
          let last: number | undefined;
          return SubscriptionRef.changes(readings).pipe(
            Stream.mapEffect((reading) =>
              (last === undefined
                ? records.newestEvents(EVENT_REPLAY)
                : records.eventsAfter(last)
              ).pipe(
                Effect.map((logged) => {
                  last = logged.at(-1)?.id ?? last ?? 0;
                  return logged.map((event) => sentEvent(event, reading));
                }),
              ),
            ),
            Stream.flattenIterable,
          );
        }),
      Doctor: () =>
        SubscriptionRef.changes(readings).pipe(
          Stream.mapEffect(() => infraAsDefects(doctorNow)),
          Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
        ),
      AgentHistory: (payload) => agentHistory(payload),
      FloorLayout: () => floorLayoutChanges,
      FloorOrder: (payload) => infraAsDefects(floorOrder(payload)),
      CanvasPlace: (payload) => infraAsDefects(canvasPlace(payload)),
      Pipeline: (payload) => pipelineChanges(payload.project, payload.flow),
      Queue: (payload) =>
        SubscriptionRef.changes(readings).pipe(
          Stream.mapEffect(() => infraAsDefects(queueRowsOf(Option.some(payload.project)))),
        ),
      PipelineShow: (payload) => infraAsDefects(pipelineShow(payload)),
      PipelineEdit: (payload) => infraAsDefects(pipelineEdit(payload)),
      PipelineSave: (payload) => infraAsDefects(pipelineSave(payload)),
      PipelineDiscard: (payload) => infraAsDefects(pipelineDiscard(payload)),
      PipelineInstructions: (payload) =>
        infraAsDefects(pipelineInstructions({ name: payload.name, text: payload.text })),
      PipelinePrompt: (payload) => infraAsDefects(pipelinePrompt(payload)),
      PipelineTrace: (payload) => infraAsDefects(pipelineTrace(payload)),
      PipelineSimulate: (payload) => infraAsDefects(pipelineSimulate(payload)),
      PipelineGraph: (payload) => infraAsDefects(pipelineGraph(payload)),
      Production: (payload) => infraAsDefects(productionView(payload)),
      Models: () => infraAsDefects(ladderDocument()),
      ModelsCandidates: () => catalog.candidates,
      ModelsWrite: (payload) => infraAsDefects(modelsWrite(payload.write)),
      PolicyPause: (payload) => infraAsDefects(policyPause(payload)),
      PolicyResume: (payload) => infraAsDefects(policyResume(payload)),
      PolicyDrain: () => infraAsDefects(policyDrain()),
      PolicySlots: (payload) => infraAsDefects(policySlots(payload)),
      QueueAdd: (payload) => infraAsDefects(addToWorkQueue(payload.id)),
      QueueRemove: (payload) => infraAsDefects(removeFromWorkQueue(payload.id)),
      QueueMove: (payload) => infraAsDefects(moveInWorkQueue(payload.id, payload.position)),
      ProjectList: () => infraAsDefects(projectList),
      ProjectAdd: (payload) => infraAsDefects(projectAdd(payload)),
      ProjectRemove: (payload) =>
        infraAsDefects(projectRemove(payload)).pipe(Effect.provide(Dispatcher.Default)),
      TaskAction: (payload) =>
        infraAsDefects(runRowAction(payload.id, payload.action)).pipe(
          Effect.provide(Dispatcher.Default),
        ),
      TaskEvidence: (payload) =>
        SubscriptionRef.get(readings).pipe(
          Effect.flatMap((reading) => infraAsDefects(taskEvidence(payload, reading))),
        ),
      TaskChanges: (payload) =>
        SubscriptionRef.get(readings).pipe(
          Effect.flatMap((reading) => infraAsDefects(taskChanges(payload, reading))),
        ),
      TaskDiff: (payload) =>
        SubscriptionRef.get(readings).pipe(
          Effect.flatMap((reading) => infraAsDefects(taskDiff(payload, reading))),
        ),
      CompositeShow: (payload) => infraAsDefects(compositeShow(payload)),
      CompositeEdit: (payload) => infraAsDefects(compositeEdit(payload)),
      CompositeSave: (payload) => infraAsDefects(compositeSave(payload)),
      CompositeDiscard: (payload) => infraAsDefects(compositeDiscard(payload)),
      CompositePrompt: (payload) => infraAsDefects(compositePrompt(payload)),
    });
  }),
);

/**
 * A logged event as the `Events` stream sends it: its subject's terminal is
 * the one the task's live agent holds in this reading, so a client flies to
 * where the task is now.
 */
const sentEvent = (event: LoggedEvent, reading: Published): FleetEvent => ({
  id: event.id,
  at: event.at.toISOString(),
  kind: event.kind,
  subject: {
    task: event.task,
    project: event.project,
    terminal:
      reading.placements.find((placement) => placement.key === event.task)?.terminal ?? null,
  },
  text: event.text,
});

/**
 * The Factory stream: a first reading at once, then the full factory of every
 * reading. The first reading is the floor as the reading alone draws it — the
 * placed tokens and the heavy queue, no blocked tokens and no changes — so a
 * page draws its boxes without waiting for the tracker and git reads the
 * full factory needs; the shared computation fills those in.
 */
const factoryChanges = <E, R>(
  readings: SubscriptionRef.SubscriptionRef<Published>,
  full: (reading: Published) => Effect.Effect<FactoryView, E, R>,
): Stream.Stream<FactoryView, E, R | SqlClient.SqlClient> =>
  Stream.concat(
    Stream.fromEffect(
      SubscriptionRef.get(readings).pipe(
        Effect.flatMap((reading) =>
          heavyReading(reading.policy.heavy.slots).pipe(
            Effect.map((heavy) => factoryOf(reading, [], heavy, new Map())),
          ),
        ),
      ),
    ),
    SubscriptionRef.changes(readings).pipe(Stream.mapEffect(full), Stream.changesWith(sameFactory)),
  ).pipe(Stream.changesWith(sameFactory));

/**
 * The Factory computation every subscriber reads: the first to ask for a
 * reading computes it, and everyone else who asks for the same reading reads
 * that one result, whatever their connection. The memo holds only the entry
 * most recently asked for, so readings that are no longer current cost no
 * memory, and a subscriber that holds an older reading keeps the Deferred it
 * waits on.
 *
 * The computation runs detached from the asking fiber, so a subscriber that
 * leaves mid-computation cannot end the others' wait; only the process's end
 * does. A computation that did not succeed is not memoised: the waiters read
 * its failure, and the next asker for the reading computes again.
 */
export const sharedFactory = <E, R>(
  compute: (reading: Published) => Effect.Effect<FactoryView, E, R>,
): Effect.Effect<(reading: Published) => Effect.Effect<FactoryView, E, R>, never, R> =>
  Effect.gen(function* () {
    type Entry = Deferred.Deferred<FactoryView, E>;
    const memo = yield* Ref.make(new Map<Published, Entry>());
    return (reading) =>
      Ref.modify(memo, (held): [readonly [Entry, boolean], Map<Published, Entry>] => {
        const found = held.get(reading);
        if (found !== undefined) return [[found, false], new Map([[reading, found]])];
        const deferred = Deferred.makeUnsafe<FactoryView, E>();
        return [[deferred, true], new Map([[reading, deferred]])];
      }).pipe(
        Effect.flatMap(([deferred, mine]) =>
          mine
            ? Effect.forkDetach(
                compute(reading).pipe(
                  Effect.onExit((exit) =>
                    exit._tag === "Success"
                      ? Deferred.done(deferred, exit)
                      : Ref.update(memo, (held) => {
                          if (held.get(reading) !== deferred) return held;
                          const next = new Map(held);
                          next.delete(reading);
                          return next;
                        }).pipe(Effect.andThen(Deferred.done(deferred, exit))),
                  ),
                ),
              ).pipe(
                Effect.asVoid,
                Effect.flatMap(() => Deferred.await(deferred)),
              )
            : Deferred.await(deferred),
        ),
      );
  });

/**
 * The FloorLayout stream: the layout at once, then again when its folder
 * changes. A reading equal to the last one sent is not sent again, since one
 * write fires several events and the folder holds other files.
 */
const floorLayoutChanges = Stream.unwrap(
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const paths = yield* Paths;
    const read = infraAsDefects(readFloorLayout);
    const dir = dirname(paths.floorLayout);
    yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.ignore);
    const changes = fs.watch(dir).pipe(
      Stream.orDie,
      Stream.mapEffect(() => read),
    );
    return Stream.merge(Stream.fromEffect(read), changes).pipe(
      Stream.changesWith((a, b) => JSON.stringify(a) === JSON.stringify(b)),
    );
  }),
);

/**
 * The Pipeline stream: one show at once, then again when the pipelines file,
 * drafts file or instructions folder changes. The watches are attached before
 * the first show is sent, so a write made while the show runs is still seen.
 */
const pipelineChanges = (project: string, flow: "across" | "down") =>
  Stream.unwrap(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const paths = yield* Paths;
      const show = infraAsDefects(pipelineShow({ project, flow }));
      // The folders of the pipelines, drafts and commands files: create each
      // so the watch can attach, then merge their events into one pulse stream.
      // The files are shared by every project, and one write fires several
      // events, so a reading equal to the last one sent is not sent again.
      const dirs = [
        ...new Set([dirname(paths.pipelines), dirname(paths.drafts), dirname(paths.commands)]),
      ];
      for (const dir of dirs) {
        yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.ignore);
      }
      const changes = Stream.mergeAll(
        dirs.map((dir) => fs.watch(dir).pipe(Stream.orDie)),
        { concurrency: "unbounded" },
      ).pipe(Stream.mapEffect(() => show));
      return Stream.merge(Stream.fromEffect(show), changes).pipe(Stream.changes);
    }),
  );

/**
 * Options for {@link uiServerOn}: the gate, and whether to Bun.build and serve
 * the page.
 */
export type UiServerOptions = {
  /** Default: {@link serveGate} for the port, with no extra names. */
  readonly gate?: Gate;
  /** When false, skip the page build (contract-only tests). Default true. */
  readonly page?: boolean;
};

/** Built page files keyed by URL path (`/`, `/main.js`, …). */
export type PageAssets = ReadonlyMap<
  string,
  { readonly body: Uint8Array; readonly contentType: string }
>;

/**
 * Page bundle entry, located from this module's own file so the result does
 * not depend on the caller's cwd. The page tests load this module through
 * vitest, whose cwd is the test package, not the foreman checkout.
 */
export const resolvePageEntrypoint = (): string =>
  fileURLToPath(new URL("../../foreman-ui/src/main.tsx", import.meta.url));

const CONTENT_TYPES: Record<string, string> = {
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".svg": "image/svg+xml",
  ".map": "application/json",
};

const contentTypeOf = (path: string): string => {
  const dot = path.lastIndexOf(".");
  return (dot >= 0 ? CONTENT_TYPES[path.slice(dot)] : undefined) ?? "application/octet-stream";
};

/**
 * Runs `Bun.build` on the page entry for the browser target. A failed build
 * fails this Effect so the UI server Layer stops; the dispatcher is separate.
 */
export const buildPageAssets: Effect.Effect<PageAssets, PageBuildError> = Effect.tryPromise({
  try: async () => {
    const result = await Bun.build({
      entrypoints: [resolvePageEntrypoint()],
      target: "browser",
      format: "esm",
      minify: false,
      sourcemap: "none",
    });
    if (!result.success) {
      const messages = result.logs.map((log) => log.message ?? String(log)).join("\n");
      throw new PageBuildError({ detail: `foreman-ui Bun.build failed:\n${messages}` });
    }
    const assets = new Map<string, { readonly body: Uint8Array; readonly contentType: string }>();
    let mainJs = "/main.js";
    let mainCss: string | undefined;
    for (const output of result.outputs) {
      const bytes = new Uint8Array(await output.arrayBuffer());
      const base = output.path.split(/[/\\]/).at(-1) ?? "main.js";
      const urlPath = `/${base}`;
      assets.set(urlPath, { body: bytes, contentType: contentTypeOf(urlPath) });
      if (base.endsWith(".js") && !base.endsWith(".js.map")) mainJs = urlPath;
      if (base.endsWith(".css")) mainCss = urlPath;
    }
    const cssLink = mainCss === undefined ? "" : `<link rel="stylesheet" href="${mainCss}"/>`;
    const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8"/>
<meta name="viewport" content="width=device-width, initial-scale=1"/>
<title>Foreman</title>
${cssLink}
</head>
<body>
<div id="root"></div>
<script type="module" src="${mainJs}"></script>
</body>
</html>
`;
    const htmlBytes = new TextEncoder().encode(html);
    assets.set("/", { body: htmlBytes, contentType: "text/html; charset=utf-8" });
    assets.set("/index.html", { body: htmlBytes, contentType: "text/html; charset=utf-8" });
    return assets;
  },
  catch: (cause) =>
    cause instanceof PageBuildError
      ? cause
      : new PageBuildError({ detail: cause instanceof Error ? cause.message : String(cause) }),
});

/**
 * Serves built page assets, and the page itself at every other path that names
 * no file, where the page's router takes over and answers a path it has no
 * route for. A missing file is a 404.
 */
export const pageRoutesLayer = (assets: PageAssets) =>
  HttpRouter.add("GET", "*", (request) => {
    // Bun's request.url is the path (e.g. `/main.js`), not an absolute URL.
    const path = request.url.split("?")[0] ?? request.url;
    const asset = assets.get(path) ?? (isPageRoute(path) ? assets.get("/") : undefined);
    if (asset === undefined) {
      return Effect.succeed(HttpServerResponse.empty({ status: 404 }));
    }
    return Effect.succeed(
      HttpServerResponse.uint8Array(asset.body, {
        contentType: asset.contentType,
        headers: { "cache-control": "no-store" },
      }),
    );
  });

/**
 * Routes: the contract on a WebSocket at `/rpc`, and the Origin/Host gate.
 * Callers provide `uiHandlersLayer` (and its services) and this Layer provides
 * the HTTP router wiring.
 */
export const uiRoutesLayer = (gate: Gate) =>
  Layer.mergeAll(
    RpcServer.layerHttp({ group: UiContract, path: UI_RPC_PATH, protocol: "websocket" }),
    termRoute,
    // Global middleware is itself a Layer (route middleware would use `.layer`).
    gateMiddleware(gate),
  ).pipe(Layer.provide(layerUiSerialization));

/**
 * One Layer: listen on `127.0.0.1` at `FOREMAN_UI_PORT` (default 7341), serve
 * the contract over WebSocket, refuse a Host or Origin outside the gate
 * (`FOREMAN_UI_HOSTS` adds names), and serve the page's Bun.build outputs.
 * Requires `ReadingsRef`, handler services, and the services the verbs need.
 * `foreman serve` provides this beside supervise.
 */
export const uiServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const port = yield* uiPort;
    return uiServerOn(port, { gate: serveGate(port, yield* uiHosts) });
  }),
);

/** A path the page's router answers: its last segment names no file. */
const isPageRoute = (path: string) => !(path.split("/").at(-1) ?? "").includes(".");

/**
 * Builds the UI server Layer for an already-known port (tests pick a free one
 * so they do not collide with a live serve on 7341).
 *
 * Stop uses `@effect/platform-bun`'s patched `server.stop(true)` so an open
 * page WebSocket does not hold the Layer open (see patches/ and web-ui.md).
 * Page tests pass a gate whose origin is vitest's page.
 */
export const uiServerOn = (port: number, options?: UiServerOptions) => {
  const gate = options?.gate ?? serveGate(port);
  const withPage = options?.page !== false;
  return Layer.unwrap(
    Effect.gen(function* () {
      const routes = withPage
        ? Layer.mergeAll(uiRoutesLayer(gate), pageRoutesLayer(yield* buildPageAssets))
        : uiRoutesLayer(gate);
      return HttpRouter.serve(routes.pipe(Layer.provide(uiHandlersLayer)), {
        disableLogger: true,
      }).pipe(
        Layer.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port })),
        Layer.provide(BunServices.layer),
      );
    }),
  );
};

/** The CLI verb for a row action, so `TaskAction` and `foreman <action> <id>` share one path. */
const runRowAction = (id: string, action: RowAction) =>
  Effect.gen(function* () {
    switch (action._tag) {
      case "complete":
        return yield* Effect.asVoid(taskComplete({ id, reason: action.reason }));
      case "kill":
        return yield* Effect.asVoid(taskKill({ id, reason: action.reason }));
      case "intervene":
        return yield* Effect.asVoid(taskIntervene({ id, how: action.how, rung: action.rung }));
      case "overrule":
        return yield* Effect.asVoid(taskOverrule({ id }));
      case "retry":
        return yield* Effect.asVoid(taskRetry({ id }));
      case "release":
        return yield* Effect.asVoid(taskRelease({ id }));
      case "requeueFresh":
        return yield* Effect.asVoid(taskRequeueFresh({ id }));
      case "cancel":
        return yield* Effect.asVoid(taskCancel({ id }));
      case "close":
        return yield* Effect.asVoid(taskClose({ id }));
      case "takeOver":
        return yield* Effect.asVoid(taskTakeOver({ id }));
      case "focus":
        return yield* Effect.asVoid(taskFocus({ id }));
      case "approve":
      case "return":
        return yield* taskProtectionDecision({ id, decision: action._tag, hold: action.hold });
      case "descend":
        return yield* Effect.asVoid(taskDescend({ id }));
      case "unassign":
        return yield* Effect.asVoid(taskUnassign({ id }));
      case "onboard":
        return yield* Effect.asVoid(taskOnboard({ id }));
      case "adopt":
        return yield* Effect.asVoid(taskAdopt({ id }));
      case "preview":
        return yield* Effect.asVoid(taskPreview({ id }));
    }
  });
