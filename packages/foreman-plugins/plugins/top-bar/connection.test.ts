/** Foreman's top bar on a trellis kernel, against a serve that goes away and comes back. */
import { expect, it } from "@effect/vitest";
import { ConfigProvider, Effect, Fiber, Layer, Option, Stream, SubscriptionRef } from "effect";
import { waitFor } from "foreman/test-wait";
import { contributions, definePlugin, Kernel, provide } from "trellis";
import { type Panel, Panels } from "trellis/panels";
import { fakeServe, reading } from "../../src/serve-fixture.ts";
import foremanClient from "../foreman-client/index.ts";
import topBar from "./index.ts";

// Far from the port of foreman serve: a live one may be listening there.
const SERVE_PORT = 17443;

const place = definePlugin({
  id: "place",
  provide: [Panels],
  activate: () => Effect.flatMap(contributions<Panel>(), (table) => provide(Panels, table)),
});

it.live("the bar shows while serve answers, and waits while it does not", () =>
  Effect.gen(function* () {
    const kernel = yield* Kernel;
    const shown = yield* SubscriptionRef.make<ReadonlyArray<string>>([]);
    yield* kernel.service(Panels).pipe(
      Stream.switchMap(
        Option.match({ onNone: () => Stream.make([]), onSome: ({ changes }) => changes }),
      ),
      Stream.runForEach((panels) =>
        SubscriptionRef.set(
          shown,
          panels.map(({ owner, value }) => `${owner.id}/${value.name}`),
        ),
      ),
      Effect.forkScoped,
    );
    const shows = (...keys: ReadonlyArray<string>) =>
      waitFor(
        Effect.map(SubscriptionRef.get(shown), (now) => now.join() === keys.join()),
        `the panels to be [${keys.join()}]`,
      );

    yield* Effect.forEach([topBar, foremanClient, place], kernel.load);
    const serve = Effect.forkChild(Layer.launch(fakeServe(SERVE_PORT, reading([]))));
    const first = yield* serve;
    yield* shows("top-bar/bar");

    yield* Fiber.interrupt(first);
    yield* shows();
    expect((yield* kernel.status).find(({ id }) => id === "top-bar")).toMatchObject({
      phase: "waiting",
      waitingFor: [{ service: "foreman/Factory" }, { service: "foreman/Fleet" }],
    });

    yield* serve;
    yield* shows("top-bar/bar");
  }).pipe(
    Effect.provide(
      // A plugin reads its settings from the kernel's context.
      Kernel.layer.pipe(
        Layer.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ FOREMAN_SERVE_URL: `ws://127.0.0.1:${SERVE_PORT}/rpc` }),
          ),
        ),
      ),
    ),
  ),
);
