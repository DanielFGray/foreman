/** The plugin half against a stand-in for `foreman serve`: what a pane answers, with no page. */
import { BunHttpServer, BunServices } from "@effect/platform-bun";
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Fiber, Layer, Schedule, Stream, SubscriptionRef } from "effect";
import { HttpRouter, HttpServer } from "effect/http";
import { RpcGroup, RpcSerialization, RpcServer } from "effect/rpc";
import { definePlugin, Kernel, provide } from "trellis";
import { makePanes, makePaneStage, Panes } from "trellis/panes";
import { Factory, Pipeline } from "foreman/ui-contract";
import { box, factory, pipeline, token } from "./fixture.ts";
import floor from "./index.ts";

const place = definePlugin({
  id: "place",
  provide: [Panes],
  activate: () => Effect.flatMap(makePanes, (panes) => provide(Panes, panes)),
});

it.live("a pane reads as its project's floor, waits for a change, and takes no command", () =>
  Effect.gen(function* () {
    const readings = yield* SubscriptionRef.make(
      factory(box("site", []), box("shop", [token("a1", "queue")])),
    );
    const group = RpcGroup.make(Factory, Pipeline);
    yield* Layer.build(
      HttpRouter.serve(
        RpcServer.layerHttp({ group, path: "/rpc", protocol: "websocket" }).pipe(
          Layer.provide([
            RpcSerialization.layerJson,
            group.toLayer({
              Factory: () => SubscriptionRef.changes(readings),
              Pipeline: ({ project }) =>
                Stream.concat(Stream.make(pipeline(project)), Stream.never),
            }),
          ]),
        ),
        { disableLogger: true },
      ),
    );
    const origin = yield* HttpServer.addressFormattedWith(Effect.succeed);
    // The kernel's own settings are the plugins': they must not find the serve that runs here.
    const settings = ConfigProvider.layer(
      ConfigProvider.fromUnknown({ FOREMAN_SERVE_URL: `${origin.replace("http", "ws")}/rpc` }),
    );
    yield* Effect.gen(function* () {
      const kernel = yield* Kernel;
      const { commands } = yield* makePaneStage("/panes");
      yield* kernel.load(place);
      yield* kernel.load(floor);
      const shop = commands("foreman-floor", { project: "shop" });
      // The stage hears of a plugin a moment after it loads.
      const first = yield* shop.read.pipe(
        Effect.retry({
          while: ({ kind }) => kind === "missing",
          schedule: Schedule.spaced("20 millis"),
        }),
      );
      expect(first).toContain("block queue (source): 1 waiting");
      expect(yield* commands("foreman-floor", undefined).read).toContain("project site: no tasks");
      expect(yield* commands("foreman-floor", { project: "gone" }).read).toBe(
        "no project gone on the floor\nprojects: site, shop",
      );
      expect(yield* Effect.flip(commands("foreman-floor", { project: 1 }).read)).toMatchObject({
        kind: "refused",
      });
      expect(yield* Effect.flip(shop.send("land it"))).toMatchObject({ kind: "unsupported" });

      const waiting = yield* Effect.forkChild(shop.waitFor("a1 running in terminal t7"));
      yield* SubscriptionRef.set(
        readings,
        factory(box("site", []), box("shop", [token("a1", "author", "running", "t7")])),
      );
      yield* Fiber.join(waiting);
    }).pipe(Effect.provide(Kernel.layer.pipe(Layer.provide(settings))));
  }).pipe(
    Effect.scoped,
    Effect.provide(
      Layer.mergeAll(BunHttpServer.layer({ hostname: "127.0.0.1", port: 0 }), BunServices.layer),
    ),
  ),
);
