import { describe, expect, it, test } from "@effect/vitest";
import { type Spends, spendsAccount } from "./account.ts";
import { Clock, Duration, Effect, Exit, Fiber } from "effect";
import { TestClock } from "effect/testing";
import {
  antigravityUsageFrom,
  boundedBy,
  claudeUsageFrom,
  exhausted,
  freeAt,
  breakOf,
  activeBreak,
  goUsageFrom,
  pacedSeats,
  quotaSpare,
  DEFAULT_PACE,
  windowBreak,
  QuotaError,
  cachedFor,
  makeUsageCache,
  type Allowance,
  type Usage,
  windowName,
} from "./quota.ts";

const GO = spendsAccount({ vendor: "opencode", login: "go" });

const usage = (allowances: Usage["allowances"]): Usage => ({
  account: "opencode go",
  plan: undefined,
  allowances,
});

const at = (iso: string) => new Date(iso);

describe("exhausted", () => {
  test("an account with room in every window has room", () => {
    expect(
      exhausted(
        usage([
          { window: "rolling", usedPercent: 0, resetsAt: at("2026-08-20T00:00:00Z") },
          { window: "weekly", usedPercent: 29, resetsAt: at("2026-08-24T00:00:00Z") },
        ]),
      ),
    ).toBe(false);
  });

  test("one window at its limit stops the account", () => {
    // The shortest spent window is what the next request meets. A monthly
    // allowance already spent does not become spendable because the rolling
    // hour is empty, so any window at 100% is the whole answer.
    expect(
      exhausted(
        usage([
          { window: "rolling", usedPercent: 0, resetsAt: at("2026-08-20T00:00:00Z") },
          { window: "monthly", usedPercent: 100, resetsAt: at("2026-09-05T00:00:00Z") },
        ]),
      ),
    ).toBe(true);
  });

  test("an account nothing could be read for is not treated as spent", () => {
    // An unreachable usage endpoint is foreman's own network trouble. Reading
    // silence as "no allowance left" would stop the fleet on it, which is the
    // opposite of what the gate is for.
    expect(exhausted(usage([]))).toBe(false);
  });
});

describe("freeAt", () => {
  test("cannot give a reset while a spent window has no reset time", () => {
    expect(
      freeAt(
        usage([
          { window: "weekly", usedPercent: 100, resetsAt: new Date("2026-12-16T00:00:00Z") },
          { window: "monthly", usedPercent: 100, resetsAt: undefined },
        ]),
      ),
    ).toBeUndefined();
  });

  test("waits out the last window to reset, not the first", () => {
    // Room returns only when every spent window has reset. Reporting the
    // earliest would promise a fleet that is still stopped.
    expect(
      freeAt(
        usage([
          { window: "weekly", usedPercent: 100, resetsAt: at("2026-08-24T00:00:00Z") },
          { window: "monthly", usedPercent: 100, resetsAt: at("2026-09-05T00:00:00Z") },
        ]),
      ),
    ).toEqual(at("2026-09-05T00:00:00Z"));
  });

  test("ignores when a window with room resets", () => {
    expect(
      freeAt(
        usage([
          { window: "rolling", usedPercent: 0, resetsAt: at("2026-12-01T00:00:00Z") },
          { window: "weekly", usedPercent: 100, resetsAt: at("2026-08-24T00:00:00Z") },
        ]),
      ),
    ).toEqual(at("2026-08-24T00:00:00Z"));
  });

  test("an account with room has no reset to wait for", () => {
    expect(
      freeAt(usage([{ window: "weekly", usedPercent: 4, resetsAt: undefined }])),
    ).toBeUndefined();
  });
});

describe("windowName", () => {
  test("puts the length back on a window codex names only by rank", () => {
    // "primary" is a week on one plan and a day on another, so the rank alone
    // is nothing an operator can plan around.
    expect(windowName("primary", 10080)).toBe("primary (1w)");
    expect(windowName("secondary", 1440)).toBe("secondary (1d)");
    expect(windowName("primary", 300)).toBe("primary (5h)");
  });

  test("leaves a window whose length was not stated alone", () => {
    expect(windowName("primary", undefined)).toBe("primary");
  });
});

describe("boundedBy", () => {
  it.live("a probe that never answers fails as unreadable once its time is up", () =>
    Effect.gen(function* () {
      const exit = yield* Effect.gen(function* () {
        const fiber = yield* Effect.forkChild(
          boundedBy(
            Duration.seconds(30),
            () => Effect.never,
          )(spendsAccount({ vendor: "openai", login: "subscription" })),
        );
        yield* TestClock.adjust(Duration.seconds(30));
        return yield* Fiber.await(fiber);
      }).pipe(Effect.provide(TestClock.layer()));
      expect(exit).toEqual(
        Exit.fail(
          new QuotaError({
            account: "openai subscription",
            detail: "no answer in 30s",
            permanent: false,
          }),
        ),
      );
    }),
  );
});

describe("quota probe cache", () => {
  const healthy = usage([
    { window: "monthly", usedPercent: 29, resetsAt: at("2036-01-01T00:00:00Z") },
  ]);
  const refusal = new QuotaError({
    account: "opencode go",
    detail: "the usage endpoint answered 429",
    permanent: false,
  });

  /** A probe that counts its calls and answers with the next of `answers`, the last one repeating. */
  const counting = (answers: ReadonlyArray<Effect.Effect<Usage, QuotaError>>) => {
    let calls = 0;
    return {
      probe: () =>
        Effect.suspend(() => {
          const answer = answers[Math.min(calls, answers.length - 1)] as Effect.Effect<
            Usage,
            QuotaError
          >;
          calls += 1;
          return answer;
        }),
      calls: () => calls,
    };
  };

  const reads = (
    probe: (spends: Spends) => Effect.Effect<Usage, QuotaError>,
    steps: ReadonlyArray<{ readonly account?: Spends; readonly after: Duration.Duration }>,
  ) =>
    Effect.gen(function* () {
      const cache = yield* makeUsageCache((_name, account) =>
        probe(
          account === "openai subscription"
            ? spendsAccount({ vendor: "openai", login: "subscription" })
            : GO,
        ),
      );
      const read = cachedFor(cache);
      const seen: Array<Exit.Exit<Usage, QuotaError>> = [];
      for (const step of steps) {
        seen.push(yield* Effect.exit(read(step.account ?? GO)));
        yield* TestClock.adjust(step.after);
      }
      return seen;
    }).pipe(Effect.provide(TestClock.layer()));

  const tick = { after: Duration.seconds(10) };

  it.live("a refused provider is not asked again until the interval has passed", () =>
    Effect.gen(function* () {
      const { probe: next, calls } = counting([Effect.fail(refusal), Effect.succeed(healthy)]);
      const probe = () => next();
      const seen = yield* reads(probe, [tick, tick, tick]);
      expect(calls()).toBe(1);
      expect(seen).toEqual([Exit.fail(refusal), Exit.fail(refusal), Exit.fail(refusal)]);
    }),
  );

  it.live("asks again once the interval has passed", () =>
    Effect.gen(function* () {
      const { probe, calls } = counting([Effect.fail(refusal), Effect.succeed(healthy)]);
      const seen = yield* reads(probe, [{ after: Duration.minutes(2) }, tick]);
      expect(calls()).toBe(2);
      expect(seen[1]).toEqual(Exit.succeed(healthy));
    }),
  );

  it.live("a healthy reading stays cached until its interval expires", () =>
    Effect.gen(function* () {
      const { probe, calls } = counting([Effect.succeed(healthy)]);
      yield* reads(probe, [tick, tick, tick]);
      expect(calls()).toBe(1);
    }),
  );

  it.live("a successful reading is kept for its interval", () =>
    Effect.gen(function* () {
      const { probe, calls } = counting([Effect.succeed(healthy)]);
      const seen = yield* Effect.gen(function* () {
        const cache = yield* makeUsageCache((_name, _account) => probe());
        const cached = cachedFor(cache);
        const first = yield* cached(GO);
        yield* TestClock.adjust(Duration.minutes(4));
        const second = yield* cached(GO);
        yield* TestClock.adjust(Duration.minutes(1));
        const third = yield* cached(GO);
        return [first, second, third];
      }).pipe(Effect.provide(TestClock.layer()));
      expect(calls()).toBe(2);
      expect(seen[0]).toEqual(seen[1]);
      expect(seen[1]).toEqual(seen[2]);
    }),
  );

  it.live("a spent reading stays cached only until its provider reset", () =>
    Effect.gen(function* () {
      let calls = 0;
      const { result, calls: total } = yield* Effect.gen(function* () {
        const now = yield* Clock.currentTimeMillis;
        const spent = usage([
          { window: "monthly", usedPercent: 100, resetsAt: new Date(now + 60_000) },
        ]);
        const cache = yield* makeUsageCache(() =>
          Effect.sync(() => (++calls === 1 ? spent : healthy)),
        );
        const read = cachedFor(cache);
        const first = yield* read(GO);
        yield* TestClock.adjust(Duration.seconds(59));
        const second = yield* read(GO);
        yield* TestClock.adjust(Duration.seconds(1));
        const third = yield* read(GO);
        return { result: [first, second, third], calls };
      }).pipe(Effect.provide(TestClock.layer()));
      expect(total).toBe(2);
      expect(result.map(exhausted)).toEqual([true, true, false]);
    }),
  );

  it.live("a refusal holds only the account that was refused", () =>
    Effect.gen(function* () {
      const { probe, calls } = counting([Effect.fail(refusal), Effect.succeed(healthy)]);
      const seen = yield* reads(probe, [
        tick,
        { account: spendsAccount({ vendor: "openai", login: "subscription" }), after: tick.after },
      ]);
      expect(calls()).toBe(2);
      expect(seen[1]).toEqual(Exit.succeed(healthy));
    }),
  );
});

describe("pace", () => {
  const HOUR = 3_600_000;
  const now = new Date("2026-01-01T12:00:00Z");
  /** A window of `hours`, `elapsed` of the way through, `used` percent spent. */
  const window = (hours: number, elapsed: number, used: number) => ({
    window: "w",
    usedPercent: used,
    minutes: hours * 60,
    resetsAt: new Date(now.getTime() + hours * HOUR * (1 - elapsed)),
  });

  const over = (allowance: Allowance) => windowBreak(allowance, now, DEFAULT_PACE) !== undefined;

  test("a window spending faster than the clock is over pace", () => {
    expect(over(window(5, 0.5, 60))).toBe(true);
    expect(over(window(5, 0.5, 40))).toBe(false);
  });

  test("a window exactly on pace is not over it", () => {
    expect(over(window(5, 0.5, 50))).toBe(false);
  });

  test("the first 10% of an allowance is free whatever the clock says", () => {
    expect(DEFAULT_PACE).toEqual({ freeSharePercent: 10, marginPercent: 0 });
    // 5% of the window has passed: 9% used is inside the floor, 12% is over it.
    expect(over(window(168, 0.05, 9))).toBe(false);
    expect(over(window(168, 0.05, 10))).toBe(false);
    expect(over(window(168, 0.05, 12))).toBe(true);
  });

  test("a window is judged from its start, with no warm-up", () => {
    expect(over(window(5, 0.02, 11))).toBe(true);
    expect(over(window(5, 0.2, 21))).toBe(true);
    expect(over(window(5, 0.2, 19))).toBe(false);
  });

  test("a window with no known length or reset has no pace", () => {
    expect(over({ ...window(5, 0.5, 90), minutes: undefined })).toBe(false);
    expect(over({ ...window(5, 0.5, 90), resetsAt: undefined })).toBe(false);
  });

  test("a window already past its reset is never over pace below the wall", () => {
    expect(over({ ...window(5, 0.5, 99), resetsAt: new Date(now.getTime() - 1) })).toBe(false);
  });

  test("the break ends when the elapsed fraction reaches the used fraction", () => {
    const week = window(168, 0.05, 12);
    const start = (week.resetsAt as Date).getTime() - 168 * HOUR;
    expect(windowBreak(week, now, DEFAULT_PACE)?.until.getTime()).toBe(start + 0.12 * 168 * HOUR);
    // At that instant the window is on pace again.
    const later = new Date(start + 0.12 * 168 * HOUR);
    expect(windowBreak(week, later, DEFAULT_PACE)).toBeUndefined();
  });

  test("over pace exactly when usage exceeds the elapsed fraction, across windows", () => {
    for (const hours of [5, 24, 168]) {
      for (let e = 0.15; e <= 1; e += 0.05) {
        for (let used = 0; used < 100; used += 5) {
          // The boundary itself is float-fuzzy: the property holds a hair either side.
          if (Math.abs(used - e * 100) < 0.01) continue;
          expect(over(window(hours, e, used))).toBe(used > Math.max(e * 100, 10));
        }
      }
    }
  });

  test("an account is on break until the latest end over its windows that are over pace", () => {
    const short = window(5, 0.5, 60);
    const long = window(168, 0.5, 80);
    const found = breakOf(usage([short, long, window(24, 0.5, 20)]), now, DEFAULT_PACE);
    expect(found?.windows).toHaveLength(2);
    expect(found?.until).toEqual(windowBreak(long, now, DEFAULT_PACE)?.until);
    expect(
      breakOf(usage([window(5, 0.5, 10), window(168, 0.5, 20)]), now, DEFAULT_PACE),
    ).toBeUndefined();
  });

  test("a margin keeps an account a few points over its clock off break", () => {
    // Half through the window, 53% used: 3 points over pace.
    const spend = window(5, 0.5, 53);
    expect(windowBreak(spend, now, DEFAULT_PACE)).toBeDefined();
    expect(windowBreak(spend, now, { ...DEFAULT_PACE, marginPercent: 3 })).toBeUndefined();
    expect(windowBreak(spend, now, { ...DEFAULT_PACE, marginPercent: 2 })).toBeDefined();
    // The break still ends when the clock catches the spend, margin or not.
    expect(windowBreak(spend, now, { ...DEFAULT_PACE, marginPercent: 2 })?.until).toEqual(
      windowBreak(spend, now, DEFAULT_PACE)?.until,
    );
  });

  test("a larger free share lets an early burst through", () => {
    const burst = window(168, 0.05, 20);
    expect(windowBreak(burst, now, DEFAULT_PACE)).toBeDefined();
    expect(windowBreak(burst, now, { ...DEFAULT_PACE, freeSharePercent: 25 })).toBeUndefined();
  });

  test("an unreadable account (no windows) is not on break", () => {
    expect(breakOf(usage([]), now, DEFAULT_PACE)).toBeUndefined();
  });

  test("an unreadable reading carries a previously known break only until its end", () => {
    const known = breakOf(usage([window(5, 0.5, 80)]), now, DEFAULT_PACE);
    expect(activeBreak(known, now)).toEqual(known);
    expect(activeBreak(known, new Date(now.getTime() + 8 * 24 * 60 * 60_000))).toBeUndefined();
    expect(activeBreak(undefined, now)).toBeUndefined();
  });

  test("pacedSeats collects the seats of accounts on break only", () => {
    const onBreak = breakOf(usage([window(5, 0.5, 80)]), now, DEFAULT_PACE);
    const hot = { onBreak, rungs: ["a"], reviewers: ["ra"] };
    const cool = { onBreak: undefined, rungs: ["b"], reviewers: ["rb"] };
    expect(pacedSeats([hot, cool])).toEqual({ author: new Set(["a"]), review: new Set(["ra"]) });
  });
});

describe("goUsageFrom", () => {
  const goReading = {
    usage: {
      rolling: { status: "ok", percent: 21, resetsAt: "2026-12-15T01:49:37.000Z" },
      weekly: { status: "ok", percent: 31, resetsAt: "2026-12-21T00:00:00.000Z" },
      monthly: { status: "ok", percent: 58, resetsAt: "2027-01-07T16:33:50.000Z" },
    },
  };

  const read = (body: unknown) => goUsageFrom("opencode go", body);

  it.live("today's reading puts the monthly window about 23% into its 31-day cycle, on break", () =>
    Effect.gen(function* () {
      // The window is the month from 7 Dec 16:33:50Z to 7 Jan 16:33:50Z; at
      // 22:52:58Z on 14 Dec about 23% of it has passed, while 58% is spent.
      const found = breakOf(yield* read(goReading), new Date("2026-12-14T22:52:58Z"), DEFAULT_PACE);
      const monthly = found?.windows.find((one) => one.window === "monthly");
      expect(monthly?.usedPercent).toBe(58);
      expect(monthly?.elapsedPercent).toBeCloseTo(23.43, 1);
    }),
  );

  it.live("every window carries the length opencode's Go page states", () =>
    Effect.gen(function* () {
      expect((yield* read(goReading)).allowances.map((one) => [one.window, one.minutes])).toEqual([
        ["rolling", 300],
        ["weekly", 10080],
        ["monthly", 31 * 24 * 60],
      ]);
    }),
  );

  it.live("the monthly length follows the billing month, not a fixed 30 days", () =>
    Effect.gen(function* () {
      // 7 Feb to 7 Mar is 28 days, so the same percent spent is a different pace.
      const february = {
        usage: {
          monthly: { status: "ok", percent: 58, resetsAt: "2027-03-07T16:33:50.000Z" },
        },
      };
      expect((yield* read(february)).allowances[0]?.minutes).toBe(28 * 24 * 60);
    }),
  );

  it.live("a window whose length opencode does not state stays unpaced", () =>
    Effect.gen(function* () {
      const unknown = {
        usage: { daily: { status: "ok", percent: 90, resetsAt: "2026-12-15T00:00:00.000Z" } },
      };
      const found = yield* read(unknown);
      expect(found.allowances[0]?.minutes).toBeUndefined();
      expect(breakOf(found, new Date("2026-12-14T22:52:58Z"), DEFAULT_PACE)).toBeUndefined();
    }),
  );
});

describe("claudeUsageFrom", () => {
  const read = (status: number, body: unknown) =>
    Effect.exit(claudeUsageFrom("anthropic", "max", status, body));

  it.live("a reply with windows reads as the account's allowances", () =>
    Effect.gen(function* () {
      const exit = yield* read(200, {
        five_hour: { utilization: 32, resets_at: "2036-01-01T00:00:00Z" },
        seven_day: { utilization: 12, resets_at: null },
      });
      expect(Exit.isSuccess(exit) && exit.value.allowances.map((one) => one.window)).toEqual([
        "five_hour",
        "seven_day",
      ]);
    }),
  );

  it.live("a reply with no window is a transient failure, not room", () =>
    Effect.gen(function* () {
      for (const body of [{}, { five_hour: null, seven_day: null }, { error: "overloaded" }]) {
        const exit = yield* read(200, body);
        expect(Exit.isFailure(exit) && String(exit.cause)).toContain("no windows");
      }
    }),
  );

  it.live("an error status is a transient failure that names the status", () =>
    Effect.gen(function* () {
      const exit = yield* read(429, { five_hour: { utilization: 1 } });
      expect(Exit.isFailure(exit) && String(exit.cause)).toContain("answered 429");
    }),
  );

  it.live("an expired token is permanent", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(claudeUsageFrom("anthropic", "max", 401, {}));
      expect(failure).toMatchObject({ _tag: "QuotaError", permanent: true });
    }),
  );
});

describe("antigravityUsageFrom", () => {
  const sample = {
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              {
                id: "gemini-weekly",
                window: "weekly",
                remaining_fraction: 0.98,
                reset_time: "2026-12-26T15:49:44Z",
              },
              {
                id: "gemini-5h",
                window: "5h",
                remaining_fraction: 0.93,
                reset_time: "2026-12-19T20:49:44Z",
              },
            ],
          },
          {
            name: "Claude and GPT models",
            buckets: [
              { id: "3p-weekly", window: "weekly", remaining_fraction: 1 },
              { id: "3p-5h", window: "5h", remaining_fraction: 1 },
            ],
          },
        ],
      },
    },
  };

  it.live("maps each quota group independently with weekly and 5h window lengths", () =>
    Effect.gen(function* () {
      const gemini = yield* antigravityUsageFrom("google gemini", "gemini", sample);
      expect(gemini.allowances.map((one) => one.window)).toEqual(["weekly", "5h"]);
      expect(gemini.allowances.map((one) => one.minutes)).toEqual([10080, 300]);
      expect(gemini.allowances[0]?.usedPercent).toBeCloseTo(2, 5);
      expect(gemini.allowances[0]?.resetsAt).toEqual(new Date("2026-12-26T15:49:44Z"));
      expect(gemini.allowances[1]?.usedPercent).toBeCloseTo(7, 5);

      const thirdParty = yield* antigravityUsageFrom("google claude-gpt", "claude-gpt", sample);
      expect(thirdParty.allowances).toEqual([
        { window: "weekly", minutes: 10080, usedPercent: 0, resetsAt: undefined },
        { window: "5h", minutes: 300, usedPercent: 0, resetsAt: undefined },
      ]);
      // Unused buckets omit reset_time and never put the account on break.
      expect(breakOf(thirdParty, new Date("2026-12-19T16:00:00Z"), DEFAULT_PACE)).toBeUndefined();
    }),
  );

  it.live("fails transiently when the requested group is absent", () =>
    Effect.gen(function* () {
      const failure = yield* Effect.flip(
        antigravityUsageFrom("google claude-gpt", "claude-gpt", {
          command: { name: "usage", data: { groups: [] } },
        }),
      );
      expect(failure).toMatchObject({ _tag: "QuotaError", permanent: false });
    }),
  );
});

describe("quotaSpare with wall holds", () => {
  const row = (rungs: string[], held: string[]) => ({
    allowances: [],
    onBreak: undefined,
    rungs,
    reviewers: [],
    holds: held.length === 0 ? [] : [{ rungs: held, reviewers: [] }],
  });

  test("an account whose every seat is held is not spare", () => {
    expect(quotaSpare([row(["paid"], ["paid"])])).toBe(false);
  });

  test("an account whose seats are all unmetered is held by the seats its hold names", () => {
    expect(quotaSpare([row([], ["free"])])).toBe(false);
  });

  test("a hold on part of an account's seats leaves the rest spare", () => {
    expect(quotaSpare([row(["paid"], ["free"])])).toBe(true);
  });

  test("another account with room keeps the fleet spare", () => {
    expect(quotaSpare([row([], ["free"]), row(["haiku"], [])])).toBe(true);
  });
});
