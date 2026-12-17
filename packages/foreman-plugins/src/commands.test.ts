import { describe, expect, it } from "@effect/vitest";
import { Effect, SubscriptionRef } from "effect";
import { definePlugin, makePluginHost, type PluginHost } from "./plugin-host.ts";
import { HANG_GUARD, waitFor } from "foreman/test-wait";

/** Runs `body` over a new plugin host, which closes when `body` ends. */
const withHost = <A>(body: (host: PluginHost) => Effect.Effect<A>) =>
  Effect.scoped(Effect.flatMap(makePluginHost, body)).pipe(Effect.timeout(HANG_GUARD));

/** A plugin whose generation `tag` offers one command, and fails after it when told to. */
const offering = (tag: string, fail = false) =>
  definePlugin({
    id: "offers",
    activate: (context) =>
      context
        .command({ id: tag, title: `command ${tag}`, run: Effect.succeedNone })
        .pipe(Effect.andThen(fail ? Effect.fail("broken edit") : Effect.void)),
  });

const listed = (host: PluginHost) =>
  host.commands.pipe(
    SubscriptionRef.get,
    Effect.map((all) => all.map((command) => `${command.plugin}/${command.id}`)),
  );

const active = (host: PluginHost) =>
  waitFor(
    Effect.map(host.status, (rows) => rows[0]?.phase === "active"),
    "the plugin to become active",
  );

describe("commands a plugin offers", () => {
  it.live("an active plugin's commands are listed, and unloading removes them", () =>
    Effect.gen(function* () {
      yield* withHost((host) =>
        Effect.gen(function* () {
          yield* host.load(offering("g0"));
          yield* active(host);
          expect(yield* listed(host)).toEqual(["offers/g0"]);
          yield* host.unload("offers");
          expect(yield* listed(host)).toEqual([]);
        }),
      );
    }),
  );

  it.live("a reload replaces the commands at the commit, and a failed one leaves them", () =>
    Effect.gen(function* () {
      yield* withHost((host) =>
        Effect.gen(function* () {
          yield* host.load(offering("g0"));
          yield* active(host);
          yield* host.load(offering("g1", true));
          expect(yield* listed(host)).toEqual(["offers/g0"]);
          yield* host.load(offering("g2"));
          expect(yield* listed(host)).toEqual(["offers/g2"]);
        }),
      );
    }),
  );
});
