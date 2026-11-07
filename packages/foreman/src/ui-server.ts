/**
 * The UI server Layer: HTTP on this machine only, the contract's handlers on a
 * WebSocket route, Origin and Host checks, and the page's Bun.build outputs
 * served from memory (`docs/web-ui.md`).
 *
 * Handlers call the verb functions; they hold no logic of their own. The
 * trusted page origin is an input of this Layer: serve passes its own address;
 * page tests pass vitest's browser-page origin.
 */
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import {
  Config,
  Context,
  Effect,
  FileSystem,
  Layer,
  Option,
  Stream,
  SubscriptionRef,
} from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import { RpcSerialization, RpcServer } from "effect/rpc";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import {
  taskAdopt,
  taskApprove,
  taskClose,
  taskComplete,
  taskDescend,
  taskDispatch,
  taskFocus,
  taskIntervene,
  taskKill,
  taskOnboard,
  taskPreview,
  taskRelease,
  taskRetry,
  taskTakeOver,
  taskUnassign,
} from "./commands.ts";
import {
  compositeDiscard,
  compositeEdit,
  compositePrompt,
  compositeSave,
  compositeShow,
} from "./composite-command.ts";
import { queueRowsOf } from "./host.ts";
import {
  ladderAdd,
  ladderDisable,
  ladderDocument,
  ladderEnable,
  ladderLevel,
  ladderList,
  ladderMove,
  ladderThinking,
} from "./ladder-command.ts";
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
import {
  policyGrant,
  policyPause,
  policyResume,
  policyRevoke,
  policySet,
  policySlots,
} from "./policy-command.ts";
import { PageBuildError } from "./errors.ts";
import { draftsPath, pipelinesPath, resolve } from "./paths.ts";
import { type Published } from "./published-schema.ts";
import { reviewersAdd, reviewersRemove, reviewersThinking } from "./reviewers-command.ts";
import { taskShow } from "./store-commands.ts";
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

/** Host values this server accepts for the given listen port. */
export const allowedHosts = (port: number): ReadonlySet<string> =>
  new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

/**
 * Origins serve trusts by default: its own listen address under both names.
 * Page tests pass the origin of vitest's browser page instead.
 */
export const serveOrigins = (port: number): ReadonlyArray<string> => [
  `http://127.0.0.1:${port}`,
  `http://localhost:${port}`,
];

/**
 * Whether a request's Host and Origin are allowed for this listen port.
 * Missing Origin is allowed (non-browser clients); a foreign Origin or Host is not.
 * `trustedOrigins` is the exact trusted page origin set the Layer was given.
 */
export const localRequest = (
  port: number,
  headers: { readonly host: string | undefined; readonly origin: string | undefined },
  trustedOrigins: ReadonlyArray<string> = serveOrigins(port),
): boolean => {
  const host = headers.host;
  if (host === undefined || !allowedHosts(port).has(host)) return false;
  const origin = headers.origin;
  return origin === undefined || trustedOrigins.includes(origin);
};

/** 403 with no body for a foreign Host or Origin. */
const refuse = HttpServerResponse.empty({ status: 403 });

/**
 * Global middleware: every request and WebSocket upgrade must name this
 * machine's listen address, and when Origin is present it must be one of the
 * trusted page origins. Returns 403 with no body otherwise.
 */
export const localOnlyMiddleware = (port: number, trustedOrigins: ReadonlyArray<string>) =>
  HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        return localRequest(
          port,
          {
            host: request.headers.host,
            origin: request.headers.origin,
          },
          trustedOrigins,
        )
          ? yield* httpEffect
          : refuse;
      }),
    { global: true },
  );

/** The tags of failures no page can answer (see infraAsDefects). */
const INFRA_TAGS: ReadonlyArray<string> = ["PlatformError", "SchemaError", "SqlError"];

const isInfra = <E>(
  error: E,
): error is Extract<E, { readonly _tag: "PlatformError" | "SchemaError" | "SqlError" }> =>
  typeof error === "object" &&
  error !== null &&
  "_tag" in error &&
  typeof error._tag === "string" &&
  INFRA_TAGS.includes(error._tag);

/**
 * Failures no page can answer: a file the OS would not open, a store that
 * would not answer, a stored file that no longer decodes. They end the call as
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
    return UiContract.of({
      Readings: () => SubscriptionRef.changes(readings),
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
      CompositeShow: (payload) => infraAsDefects(compositeShow(payload)),
      CompositeEdit: (payload) => infraAsDefects(compositeEdit(payload)),
      CompositeSave: (payload) => infraAsDefects(compositeSave(payload)),
      CompositeDiscard: (payload) => infraAsDefects(compositeDiscard(payload)),
      CompositePrompt: (payload) => infraAsDefects(compositePrompt(payload)),
      PolicySet: (payload) => infraAsDefects(policySet(payload)),
      PolicyPause: (payload) => infraAsDefects(policyPause(payload)),
      PolicyResume: (payload) => infraAsDefects(policyResume(payload)),
      PolicySlots: (payload) => infraAsDefects(policySlots(payload)),
      PolicyGrant: (payload) => infraAsDefects(policyGrant(payload)),
      PolicyRevoke: (payload) => infraAsDefects(policyRevoke(payload)),
      LadderList: () => infraAsDefects(ladderList()),
      LadderDocument: () => infraAsDefects(ladderDocument()),
      LadderAdd: (payload) => infraAsDefects(ladderAdd(payload)),
      LadderMove: (payload) => infraAsDefects(ladderMove(payload)),
      LadderLevel: (payload) => infraAsDefects(ladderLevel(payload)),
      LadderEnable: (payload) => infraAsDefects(ladderEnable(payload)),
      LadderDisable: (payload) => infraAsDefects(ladderDisable(payload)),
      LadderThinking: (payload) => infraAsDefects(ladderThinking(payload)),
      ReviewersAdd: (payload) => infraAsDefects(reviewersAdd(payload)),
      ReviewersRemove: (payload) => infraAsDefects(reviewersRemove(payload)),
      ReviewersThinking: (payload) => infraAsDefects(reviewersThinking(payload)),
      TaskShow: (payload) => infraAsDefects(taskShow(payload)),
      TaskDispatch: (payload) => infraAsDefects(taskDispatch(payload)),
      TaskComplete: (payload) => infraAsDefects(taskComplete(payload)),
      TaskRetry: (payload) => infraAsDefects(taskRetry(payload)),
      TaskRelease: (payload) => infraAsDefects(taskRelease(payload)),
      TaskClose: (payload) => infraAsDefects(taskClose(payload)),
      TaskTakeOver: (payload) => infraAsDefects(taskTakeOver(payload)),
      TaskFocus: (payload) => infraAsDefects(taskFocus(payload)),
      TaskKill: (payload) => infraAsDefects(taskKill(payload)),
      TaskIntervene: (payload) => infraAsDefects(taskIntervene(payload)),
      TaskDescend: (payload) => infraAsDefects(taskDescend(payload)),
      TaskUnassign: (payload) => infraAsDefects(taskUnassign(payload)),
      TaskOnboard: (payload) => infraAsDefects(taskOnboard(payload)),
      TaskAdopt: (payload) => infraAsDefects(taskAdopt(payload)),
      TaskApprove: (payload) => infraAsDefects(taskApprove(payload)),
      TaskPreview: (payload) => infraAsDefects(taskPreview(payload)),
    });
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
      const show = infraAsDefects(pipelineShow({ project, flow }));
      // Pipelines file, drafts file and prompts folder: create each directory
      // so the watch can attach, then merge their events into one pulse stream.
      const dirs = [
        ...new Set([
          dirname(pipelinesPath()),
          dirname(draftsPath()),
          join(resolve().configDirectory, "prompts"),
        ]),
      ];
      for (const dir of dirs) {
        yield* fs.makeDirectory(dir, { recursive: true }).pipe(Effect.ignore);
      }
      const changes = Stream.mergeAll(
        dirs.map((dir) => fs.watch(dir).pipe(Stream.orDie)),
        { concurrency: "unbounded" },
      ).pipe(Stream.mapEffect(() => show));
      return Stream.merge(Stream.fromEffect(show), changes);
    }),
  );

/**
 * Options for {@link uiServerOn} / {@link uiRoutesLayer}: the trusted page
 * origin(s) and whether to Bun.build and serve the page.
 */
export type UiServerOptions = {
  readonly trustedOrigins?: ReadonlyArray<string>;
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

/** Serves built page assets; unknown paths fall through to the SPA shell at `/`. */
export const pageRoutesLayer = (assets: PageAssets) =>
  HttpRouter.add("GET", "*", (request) => {
    // Bun's request.url is the path (e.g. `/main.js`), not an absolute URL.
    const path = request.url.split("?")[0] ?? request.url;
    const asset =
      assets.get(path) ?? (path.startsWith("/p/") || path === "/" ? assets.get("/") : undefined);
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
export const uiRoutesLayer = (
  port: number,
  trustedOrigins: ReadonlyArray<string> = serveOrigins(port),
) =>
  Layer.mergeAll(
    RpcServer.layerHttp({ group: UiContract, path: UI_RPC_PATH, protocol: "websocket" }),
    // Global middleware is itself a Layer (route middleware would use `.layer`).
    localOnlyMiddleware(port, trustedOrigins),
  ).pipe(Layer.provide(RpcSerialization.layerJson));

/**
 * One Layer: listen on `127.0.0.1` at `FOREMAN_UI_PORT` (default 7341), serve
 * the contract over WebSocket, refuse foreign Host and Origin, and serve the
 * page's Bun.build outputs. Requires `ReadingsRef`, handler services, and the
 * services the verbs need.
 */
export const uiServerLayer = Layer.unwrap(
  Effect.gen(function* () {
    const port = yield* uiPort;
    return uiServerOn(port);
  }),
);

/**
 * Builds the UI server Layer for an already-known port (tests pick a free one
 * so they do not collide with a live serve on 7341).
 *
 * Stop uses `@effect/platform-bun`'s patched `server.stop(true)` so an open
 * page WebSocket does not hold the Layer open (see patches/ and web-ui.md).
 * `trustedOrigins` defaults to the server's own address; page tests pass
 * vitest's page origin.
 */
export const uiServerOn = (port: number, options?: UiServerOptions) => {
  const trustedOrigins = options?.trustedOrigins ?? serveOrigins(port);
  const withPage = options?.page !== false;
  return Layer.unwrap(
    Effect.gen(function* () {
      const routes = withPage
        ? Layer.mergeAll(
            uiRoutesLayer(port, trustedOrigins),
            pageRoutesLayer(yield* buildPageAssets),
          )
        : uiRoutesLayer(port, trustedOrigins);
      return HttpRouter.serve(routes.pipe(Layer.provide(uiHandlersLayer)), {
        disableLogger: true,
      }).pipe(
        Layer.provide(BunHttpServer.layer({ hostname: "127.0.0.1", port })),
        Layer.provide(BunServices.layer),
      );
    }),
  );
};
