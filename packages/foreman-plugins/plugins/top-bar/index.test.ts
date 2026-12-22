import { describe, expect, it } from "@effect/vitest";
import { Effect, Stream } from "effect";
import type { FactoryView } from "foreman/factory-view";
import { HEAVY } from "foreman-herdr/heavy-fixture";
import { TaskActionFailed, type FleetControl } from "../../src/foreman-client.ts";
import { drawn } from "../../src/panel-fixture.ts";
import { TopBar } from "./index.ts";
import { quiet } from "foreman/test-wait";

/** Lets every fiber the last step woke run; no clock is involved, so load cannot cut it short. */
const settle = quiet();

const reading = (over: Partial<FactoryView> = {}) =>
  ({
    dispatcher: { state: "running" },
    mode: "running",
    slots: 3,
    running: 2,
    meters: [
      {
        account: "anthropic subscription",
        plan: null,
        unreadable: null,
        windows: [
          { window: "5h", usedPercent: 41.6, resetsAt: null },
          { window: "7d", usedPercent: 12, resetsAt: null },
        ],
      },
      { account: "codex login", plan: null, unreadable: "codex is not signed in", windows: [] },
    ],
    heavy: HEAVY,
    ...over,
  }) as unknown as FactoryView;

/** Mounts the bar over one reading until the test's scope closes; `calls` collects the verbs the operator's clicks sent. */
const mounted = (view: FactoryView, refuse?: string) =>
  Effect.gen(function* () {
    const calls: Array<string> = [];
    const verb = (name: string) =>
      refuse === undefined
        ? Effect.sync(() => void calls.push(name))
        : Effect.fail(new TaskActionFailed({ detail: refuse }));
    const fleet: FleetControl = {
      pause: verb("pause"),
      resume: verb("resume"),
      drain: verb("drain"),
      setSlots: (count) => verb(`slots ${count}`),
    };
    const bar = yield* drawn(TopBar({ factory: Stream.make(view), fleet }));
    yield* settle;
    return {
      ...bar,
      calls,
      meters: () => bar.elements("meter").map(({ props }) => props),
      click: (label: string) => bar.click(label).pipe(Effect.andThen(settle)),
    };
  });

describe("the top bar", () => {
  it.live("it names the dispatcher, the slots, each account's meter and the heavy queue", () =>
    Effect.gen(function* () {
      const bar = yield* mounted(reading());
      expect(bar.texts()).toContain("fleet running");
      expect(bar.elements("dot").map(({ props }) => props["role"])).toEqual(["status_working"]);
      const meters = bar.meters();
      expect(meters.map((meter) => [meter["label"], meter["value"], meter["figure"]])).toEqual([
        ["slots", 2 / 3, "2/3"],
        ["anthropic subscription", expect.closeTo(0.416), "42% · 12%"],
        ["codex login", null, "codex is not signed in"],
        [
          "heavy",
          HEAVY.running.length / HEAVY.slots,
          `${HEAVY.running.length}/${HEAVY.slots} · ${HEAVY.waiting.length} waiting`,
        ],
      ]);
      // The slots and the heavy queue fill with work, which is no warning; a
      // quota is coloured by the canvas from how full it is.
      expect(meters.map((meter) => meter["role"])).toEqual([
        "status_working",
        "",
        "",
        "status_working",
      ]);
      expect(String(meters[1]?.["tip"])).toContain("5h 42% used");
    }),
  );

  it.live("nothing is sent until the operator clicks, and each click sends one verb", () =>
    Effect.gen(function* () {
      const bar = yield* mounted(reading());
      expect(bar.calls).toEqual([]);
      yield* bar.click("pause");
      yield* bar.click("+");
      yield* bar.click("−");
      expect(bar.calls).toEqual(["pause", "slots 4", "slots 2"]);
    }),
  );

  it.live("drain sends one request and a draining fleet offers pause and resume", () =>
    Effect.gen(function* () {
      const running = yield* mounted(reading());
      yield* running.click("drain");
      expect(running.calls).toEqual(["drain"]);

      const draining = yield* mounted(
        reading({ mode: "draining", dispatcher: { state: "draining" } }),
      );
      expect(draining.texts()).toContain("fleet draining");
      expect(draining.texts()).not.toContain("drain");
      expect(draining.texts()).toContain("pause");
      yield* draining.click("resume");
      expect(draining.calls).toEqual(["resume"]);
    }),
  );

  it.live("a paused fleet offers resume, and the slot count never goes under one", () =>
    Effect.gen(function* () {
      const bar = yield* mounted(
        reading({ mode: "paused", slots: 1, dispatcher: { state: "paused" } }),
      );
      expect(bar.texts()).toContain("fleet paused");
      yield* bar.click("resume");
      yield* bar.click("−");
      expect(bar.calls).toEqual(["resume"]);
    }),
  );

  it.live("a verb foreman refuses shows its reason", () =>
    Effect.gen(function* () {
      const bar = yield* mounted(reading(), "the policy file is unreadable");
      yield* bar.click("pause");
      expect(bar.texts()).toContain("the policy file is unreadable");
    }),
  );
});
