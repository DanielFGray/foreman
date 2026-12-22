import { describe, expect, it } from "@effect/vitest";
import { Deferred, Effect, Schema } from "effect";
import { PRODUCTION } from "foreman-herdr/production-fixture";
import { ProductionView, type ProductionQuery } from "foreman/production-view";
import { drawn } from "../../src/panel-fixture.ts";
import { ProductionPanel } from "./index.ts";
import { quiet } from "foreman/test-wait";

/** Lets every fiber the last step woke run; no clock is involved, so load cannot cut it short. */
const settle = quiet();
const fixture = Schema.decodeUnknownSync(ProductionView)(PRODUCTION);

type Answer = Effect.Effect<ProductionView, string>;

/** The panel over an `ask` that records its queries and answers from `answers` in order. */
const mounted = (answers: ReadonlyArray<Answer>) =>
  Effect.gen(function* () {
    const queries: Array<ProductionQuery> = [];
    const page = yield* drawn(
      ProductionPanel((query) =>
        Effect.suspend(() => {
          queries.push(query);
          return answers[queries.length - 1] ?? Effect.succeed(fixture);
        }),
      ),
    );
    yield* settle;
    return {
      ...page,
      queries,
      click: (label: string) => page.click(label).pipe(Effect.andThen(settle)),
      choose: (select: number, index: number) =>
        Effect.sync(() => page.elements("select")[select]?.send("select", { index })).pipe(
          Effect.andThen(settle),
        ),
    };
  });

describe("the production panel", () => {
  it.live("asks once when a page opens it, and lists the rows", () =>
    Effect.gen(function* () {
      const tab = yield* mounted([]);
      expect(tab.queries).toEqual([{ range: "24h", launcher: "all", project: null }]);
      expect(tab.texts()).toContain(
        "[x]  landed  " +
          fixture.steps.find((s) => s.item === "landed")?.total +
          "  " +
          `${fixture.steps.find((s) => s.item === "landed")?.perHour.toFixed(1)}/h`,
      );
      expect(tab.texts()).toContain("production");
      expect(tab.texts()).toContain("consumption");
    }),
  );

  it.live("a range, launcher or project change asks again; a measure change does not", () =>
    Effect.gen(function* () {
      const tab = yield* mounted([]);
      yield* tab.choose(0, 3);
      yield* tab.choose(1, 1);
      yield* tab.choose(2, 1);
      expect(tab.queries.at(-1)).toEqual({ range: "7d", launcher: "foreman", project: "foreman" });
      const asked = tab.queries.length;
      yield* tab.choose(3, 1);
      expect(tab.queries).toHaveLength(asked);
    }),
  );

  it.live("an answer to an older question than the latest is dropped", () =>
    Effect.gen(function* () {
      const slow = yield* Deferred.make<ProductionView, string>();
      const stale = Schema.decodeUnknownSync(ProductionView)({
        ...PRODUCTION,
        projects: ["stale-project"],
      });
      const tab = yield* mounted([Deferred.await(slow), Effect.succeed(fixture)]);
      yield* tab.choose(0, 1);
      yield* Deferred.succeed(slow, stale);
      yield* settle;
      // The picker still names the newer answer's projects, not the stale one's.
      const offered = JSON.stringify(tab.elements("select").map(({ props }) => props["options"]));
      expect(offered).toContain(fixture.projects[0]);
      expect(offered).not.toContain("stale-project");
    }),
  );

  it.live("a failure shows its reason and keeps the last answer", () =>
    Effect.gen(function* () {
      const tab = yield* mounted([Effect.succeed(fixture), Effect.fail("serve is away")]);
      yield* tab.choose(0, 1);
      expect(tab.texts()).toContain("production: serve is away");
      expect(tab.texts()).toContain("production");
    }),
  );

  it.live("clicking a row toggles its pick", () =>
    Effect.gen(function* () {
      const tab = yield* mounted([]);
      const landed = tab.texts().find((line) => line.startsWith("[x]  landed")) ?? "";
      yield* tab.click(landed);
      expect(tab.texts().some((line) => line.startsWith("[ ]  landed"))).toBe(true);
    }),
  );
});
